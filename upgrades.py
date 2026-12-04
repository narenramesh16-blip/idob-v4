"""Additional paper-desk controls and historical analysis."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
import csv
import io
import json
import math
import os
import re
import threading
import time
from urllib.parse import urlencode

from engine import BODY_RULE, ENTRY_RULE, WICK_RULE, END, IST, LEVERAGE, MINUTE, SQUARE_OFF, DEFAULT_RULES, confirm_rules, exit_levels, advance, candles, entry_slots, scan, session_open, settle_cutoff, start_trade


INDICES = {"NIFTY 50": ("NSE", "40000001"), "SENSEX": ("BSE", "")}


# Rates are stored as percentages (e.g. 0.025 means 0.025%).
FEE_FIELDS = (
    ("brokerage", "Brokerage", "%", "Each executed fill", 0.1),
    ("brokerage_min", "Brokerage minimum", "₹", "Per executed fill", 2),
    ("brokerage_max", "Brokerage maximum", "₹", "Per executed fill", 20),
    ("stt", "STT", "%", "Sell value", 0.025),
    ("exchange", "Exchange", "%", "Buy + sell turnover", 0.00307),
    ("sebi", "SEBI", "%", "Buy + sell turnover", 0.0001),
    ("stamp", "Stamp duty", "%", "Buy value", 0.003),
    ("ipft", "IPFT", "%", "Buy + sell turnover", 0.0000001),
    ("gst", "GST", "%", "Brokerage + exchange + SEBI + IPFT", 18),
)
DEFAULT_FEE_RATES = {key: rate for key, _, _, _, rate in FEE_FIELDS}


def charges(trade, rates=DEFAULT_FEE_RATES):
    entry = trade["entry"] * trade["quantity"]
    exit_value = (trade.get("exit") or 0) * trade["quantity"]
    buy, sell = (entry, exit_value) if trade["side"] == "Long" else (exit_value, entry)
    turnover = buy + sell
    brokerage = sum(min(rates["brokerage_max"], max(rates["brokerage_min"], value * rates["brokerage"] / 100))
                    for value in (buy, sell) if value)
    exchange, sebi, ipft = (turnover * rates[key] / 100 for key in ("exchange", "sebi", "ipft"))
    parts = {"Brokerage": brokerage, "STT": sell * rates["stt"] / 100, "Exchange": exchange,
             "SEBI": sebi, "Stamp duty": buy * rates["stamp"] / 100, "IPFT": ipft,
             "GST": rates["gst"] / 100 * (brokerage + exchange + sebi + ipft)}
    return {name: round(value, 2) for name, value in parts.items()}


def public_trade(trade, rates=DEFAULT_FEE_RATES):
    row = {key: value for key, value in trade.items() if key not in ("marks", "code", "next_minute")}
    row["charges"] = charges(trade, rates)
    row["fees"] = round(sum(row["charges"].values()), 2)
    row["net"] = round(trade.get("pnl", 0) - row["fees"], 2)
    return row


class DeskUpgrades:
    def confirmed_rules(self, body):
        try:
            return confirm_rules(body)
        except ValueError as exc:
            raise self.error_type(str(exc)) from None

    def upgrade_state(self):
        return {
            "trade_history": {day: [self.priced_trade(t, day) for t in trades.values()]
                              for day, trades in self.trade_history.items()},
            "market_indices": dict(self.market_indices), "index_error_extra": self.index_error_extra,
            "benchmark_history": dict(self.benchmark_history),
            "lab": [self.priced_trade(t, t["day"], "lab") for t in self.lab.values()],
            "replay": self.replay_with_fees(), "fee_default": self.fee_default,
            "performance_reports": self.performance_reports, "fee_fields": FEE_FIELDS, "fee_rates": self.fee_rates,
            "replay_group_daily": self.replay_group_daily(),
            "replay_rules": {item["day"]: item.get("signal_rule", WICK_RULE) for item in self.replay_history},
            "replay_settings": {item["day"]: item.get("rules", DEFAULT_RULES) for item in self.replay_history},
            "replay_body": {item["day"]: [self.replay_group_stats(group, item["day"], False)
                            for group in item["groups"]] for item in self.replay_history if item.get("wick_baseline")},
            "replay_baseline": {item["day"]: [self.replay_group_stats(group, item["day"], False)
                                  for group in item.get("wick_baseline", [])] for item in self.replay_history},
            "membership": {f"NIFTY {n}": rows for n, (_, rows) in self.market.constituents.items() if n in (50, 100, 200)},
        }

    def priced_trade(self, trade, day, scope="paper"):
        row = public_trade(trade, self.fee_rates)
        key = trade.get("id") if scope == "lab" else day + "/" + trade["symbol"]
        override = self.fee_overrides.get(scope, {}).get(key)
        fill_count = 1 + (trade.get("exit") is not None)
        if override is not None or self.fee_default is not None:
            total = override if override is not None else round(self.fee_default * fill_count, 2)
            row.update(charges={"Custom": total}, fees=total, net=round(trade.get("pnl", 0) - total, 2))
        row["fee_override"] = override
        return row

    def net_metrics_input(self, trade, priced):
        entry_only = {key: value for key, value in trade.items() if key != "exit"}
        entry_fee = self.priced_trade(entry_only, self.day)["fees"]
        marks = [[trade["entry_minute"], -entry_fee]]
        marks.extend([minute, round(gross - entry_fee, 2)] for minute, gross in trade["marks"])
        if trade.get("exit") is not None:
            marks.append([trade["exit_minute"], priced["net"]])
        return dict(trade, pnl=priced["net"], marks=marks)

    def paper_calendar(self):
        calendar = dict(self.calendar)
        sessions = dict(self.trade_history)
        if self.trades:
            sessions[self.day] = self.trades
        for day, trades in sessions.items():
            calendar[day] = round(sum(self.priced_trade(t, day)["net"] for t in trades.values()), 2)
        return calendar

    def change_fee_rates(self, body):
        values = body.get("rates")
        if values is None:
            rates = dict(DEFAULT_FEE_RATES)
        else:
            if not isinstance(values, dict) or values.keys() != DEFAULT_FEE_RATES.keys():
                raise self.error_type("Enter all charge rates.")
            rates = {}
            for key, label, unit, _, _ in FEE_FIELDS:
                value = values[key]
                cap = 100 if unit == "%" else 1_000_000
                if type(value) not in (int, float) or not 0 <= value <= cap:
                    raise self.error_type(f"Enter a valid rate for {label}.")
                rates[key] = value
            if rates["brokerage_min"] > rates["brokerage_max"]:
                raise self.error_type("Brokerage minimum cannot exceed the maximum.")
        prior = self.fee_rates
        self.fee_rates = rates
        try:
            self.save()
        except OSError:
            self.fee_rates = prior
            raise

    def change_fees(self, action, body):
        amount = body.get("amount")
        if amount is not None and (type(amount) not in (int, float) or not 0 <= amount <= 1_000_000):
            raise self.error_type("Enter a charge from ₹0 to ₹10,00,000.")
        if amount is not None:
            amount = round(amount, 2)
        prior_default, prior_overrides = self.fee_default, self.fee_overrides
        if action == "fee_default":
            self.fee_default = amount
        else:
            scope, day, identifier = body.get("scope"), body.get("day"), body.get("key")
            if not isinstance(day, str) or not isinstance(identifier, str):
                raise self.error_type("Select a recorded trade.")
            if scope == "paper":
                trades = self.trades if day == self.day else self.trade_history.get(day, {})
                found = identifier in trades
            elif scope == "lab":
                found = identifier in self.lab and self.lab[identifier]["day"] == day
            elif scope == "replay":
                found = any(replay.get("day") == day and any(
                    t["symbol"] == identifier for group in replay.get("groups", []) for t in group["trades"])
                    for replay in [self.replay, *self.replay_history])
            else:
                found = False
            if not found:
                raise self.error_type("The selected trade could not be found.")
            key = identifier if scope == "lab" else day + "/" + identifier
            updates = dict(self.fee_overrides.get(scope, {}))
            if amount is None:
                updates.pop(key, None)
            else:
                updates[key] = amount
            self.fee_overrides = dict(self.fee_overrides, **{scope: updates})
        try:
            self.save()
        except OSError:
            self.fee_default, self.fee_overrides = prior_default, prior_overrides
            raise

    def benchmark_return(self, day):
        closes = self.benchmark_history
        current = closes.get(day)
        previous = closes.get(max((key for key in closes if key < day), default=""))
        if day == self.day:
            quote = self.market_indices.get("NIFTY 50", {})
            previous = quote.get("previous") or previous
            bars = quote.get("bars", [])
            current = (bars[-1]["c"] if bars else quote.get("price")) or current
        return round((current / previous - 1) * 100, 4) if current and previous else None

    def save_performance(self, body):
        day, group = body.get("day"), body.get("group")
        try:
            if date.fromisoformat(day).isoformat() != day or day > self.day:
                raise ValueError
        except (TypeError, ValueError):
            raise self.error_type("Choose a valid performance date.") from None
        if group not in (*self.universes, "All", "Manual", "Unrecorded group"):
            raise self.error_type("Choose a paper trading group.")
        key = day + "/" + group
        trades = self.trades if day == self.day else self.trade_history.get(day, {})
        selected = [self.priced_trade(t, day) for t in trades.values()
                    if group == "All" or t.get("universe", "Unrecorded group") == group]
        if not selected:
            raise self.error_type("No paper trades to save for that date and group.")
        previous = self.performance_reports
        report = {"day": day, "group": group, "trades": selected, "benchmark": self.benchmark_return(day),
                  "saved": datetime.now(IST).isoformat(timespec="seconds")}
        self.performance_reports = dict(previous, **{key: report})
        try:
            self.save()
        except OSError:
            self.performance_reports = previous
            raise

    def adopt_saved_catch(self):
        saved = next((item for item in self.replay_history if item["day"] == self.day), None)
        if (not saved or saved.get("signal_rule") != BODY_RULE
                or saved.get("entry_rule") != ENTRY_RULE
                or saved.get("rules", DEFAULT_RULES) != self.rules):
            return False
        group = next((g for g in saved["groups"] if g["name"] == self.universe), None)
        if not group or not group["size"] or group["missing"] or group["estimated"] or group["warning"]:
            return False
        if self.universe == "Custom" and set(group["symbols"]) != set(self.custom):
            return False
        restored = {}
        for trade in group["trades"]:
            row = {key: value for key, value in trade.items() if key not in ("charges", "fees", "net", "fee_override")}
            exit_minute = row["exit_minute"]
            row.update(mode="Catch-up", universe=self.universe, next_minute=exit_minute,
                       marks=row.get("marks") or [[exit_minute, row["pnl"]]], code=row.get("code", ""))
            restored[row["symbol"]] = row
        self.trades = {**restored, **self.trades}
        self.catch_day = self.day
        self.calendar.setdefault(self.day, 0.0)
        self.daily_capital.setdefault(self.day, {"invested": 0.0, "peak": 0.0})
        self.progress = f"Today's catch-up complete. {len(self.trades)} paper trades."
        self.error = ""
        self.save()
        return True

    def replay_group_daily(self):
        return {replay["day"]: [self.replay_group_stats(group, replay["day"]) for group in replay["groups"]]
                for replay in self.replay_history}

    def replay_group_stats(self, group, day, use_journal=True):
        journal = self.trades if day == self.day else self.trade_history.get(day, {})
        trades = []
        for replay in group["trades"]:
            recorded = journal.get(replay["symbol"], {})
            if (use_journal and recorded.get("mode") == "Catch-up" and recorded.get("universe") == group["name"]
                    and recorded.get("signal_rule") == replay.get("signal_rule")
                    and recorded.get("entry_minute") == replay.get("entry_minute")
                    and recorded.get("rules", DEFAULT_RULES) == replay.get("rules", DEFAULT_RULES)):
                trades.append(self.priced_trade(recorded, day))
            else:
                trades.append(self.priced_trade(replay, day, "replay"))
        total = round(sum(t["net"] for t in trades), 2)
        margin = sum(t["margin"] for t in trades)
        return {"name": group["name"], "count": len(trades), "net": total,
                "return": round(100 * total / margin, 4) if margin else None,
                "wins": sum(t["net"] > 0 for t in trades), "losses": sum(t["net"] < 0 for t in trades),
                "charges": round(sum(t["fees"] for t in trades), 2), "missing": group["missing"],
                "win_rate": round(100 * sum(t["net"] > 0 for t in trades) / len(trades), 2) if trades else None}

    def replay_with_fees(self):
        if not self.replay.get("groups"):
            return self.replay
        day = self.replay["day"]
        return {**{key: value for key, value in self.replay.items() if key != "wick_baseline"},
                "groups": [dict(group, trades=[self.priced_trade(t, day, "replay")
                           for t in group["trades"]]) for group in self.replay["groups"]]}

    def index_loop(self):
        while True:
            try:
                self.refresh_indices()
            except (self.error_type, OSError, ValueError) as exc:
                with self.lock:
                    self.index_error_extra = str(exc)
            time.sleep(7)

    def refresh_indices(self):
        with self.lock:
            day, token, version = self.day, self.token, self.version
            now = int(time.time() * 1000)
            if day != self.today() or not token or not self.feed:
                return
            in_session = now >= session_open(day) and date.fromisoformat(day).weekday() < 5
            skip_indices = (not in_session and self.benchmark_day == day
                            or bool(self.market_indices) and all(row.get("final") for row in self.market_indices.values()))
        if skip_indices:
            self.refresh_membership(token, day)
            return
        with self.lock:
            old = dict(self.market_indices)
        if day not in self.market.index_master:
            raw = self.market.get("https://api.indstocks.com/market/instruments?source=index", token)
            master = {(r[0].strip().upper(), r[1].strip().upper()): r[2].strip()
                      for r in csv.reader(io.StringIO(raw)) if len(r) >= 3 and r[2].strip().isdecimal()}
            self.market.index_master = {day: master}
        master = self.market.index_master[day]
        values, used_codes = {}, {}
        start = session_open(day)
        finish = min(now, start + END * MINUTE)
        for name, (exchange, fallback) in INDICES.items():
            identifier = master.get((exchange, name)) or master.get((exchange, "BSE " + name)) or fallback
            override = os.environ.get("INDSTOCKS_" + name.replace(" ", "_") + "_CODE")
            if name == "NIFTY 50":
                override = override or os.environ.get("INDSTOCKS_NIFTY_CODE")
            known = old.get(name, {}).get("code")
            if not known and name == "NIFTY 50":
                known = self.market.index_code.get(day)
            candidates = [override] if override else list(dict.fromkeys(filter(None, [
                known, f"{exchange}_{identifier}" if identifier else None,
                f"{'NIDX' if exchange == 'NSE' else 'BIDX'}_{identifier}" if identifier else None,
            ])))
            for code in candidates:
                try:
                    if not in_session:
                        used_codes[name] = code
                        break
                    query = urlencode({"scrip-codes": code})
                    try:
                        response = json.loads(self.market.get("https://api.indstocks.com/market/quotes/full?" + query, token))
                        quote = response.get("data", {}).get(code, {})
                    except self.error_type as exc:
                        if exc.code in (401, 403):
                            raise
                        quote = {}
                    if not quote.get("live_price"):
                        try:
                            quote["live_price"] = self.market.last_prices(token, [code]).get(code)
                        except self.error_type as exc:
                            if exc.code in (401, 403):
                                raise
                    series = old.get(name, {}).get("bars", [])
                    series_map = {bar["minute"]: bar for bar in series}
                    lower = start + max(0, series[-1]["minute"] - 1) * MINUTE if series else start
                    if lower < finish:
                        raw = self.market.bars(token, [code], lower, finish)
                        completed = min(END, (now - start) // MINUTE)
                        series_map.update({m: bar for m, bar in candles(raw.get(code, []), start, finish).items() if m < completed})
                    ltp, previous = quote.get("live_price"), quote.get("prev_close")
                    ltp = ltp if type(ltp) in (float, int) and math.isfinite(ltp) and ltp > 0 else None
                    previous = previous if type(previous) in (float, int) and math.isfinite(previous) and previous > 0 else None
                    if not ltp and not series_map:
                        continue
                    if previous is None:
                        previous = old.get(name, {}).get("previous")
                    if previous is None and not old.get(name):
                        lower_day = date.fromisoformat(day) - timedelta(days=10)
                        try:
                            history = self.market.bars(token, [code], session_open(lower_day.isoformat()) - 555 * MINUTE,
                                                       start - 555 * MINUTE, "1day")
                            valid = [(int(row["ts"]), float(row["c"])) for row in history.get(code, [])
                                     if datetime.fromtimestamp(int(row["ts"]), IST).date().isoformat() < day]
                            if valid:
                                fallback_close = max(valid)[1]
                                if math.isfinite(fallback_close) and fallback_close > 0:
                                    previous = fallback_close
                        except (self.error_type, ValueError, TypeError, KeyError, OverflowError):
                            pass
                    ordered = [bar for _, bar in sorted(series_map.items())]
                    values[name] = {"price": ltp, "previous": previous, "bars": ordered,
                                    "received": int(time.time() * 1000), "code": code, "final": now >= start + END * MINUTE}
                    used_codes[name] = code
                    break
                except self.error_type as exc:
                    if exc.code in (401, 403):
                        raise
        benchmark = {}
        if self.benchmark_day != day and used_codes.get("NIFTY 50"):
            code = used_codes["NIFTY 50"]
            earliest = min([day, *self.trade_history, *self.calendar])
            lower = date.fromisoformat(earliest) - timedelta(days=10)
            upper = date.fromisoformat(day)
            while lower < upper:
                end = min(lower + timedelta(days=365), upper)
                try:
                    raw = self.market.bars(token, [code], session_open(lower.isoformat()) - 555 * MINUTE,
                                           session_open(end.isoformat()) - 555 * MINUTE, "1day")
                    for bar in raw.get(code, []):
                        try:
                            key = datetime.fromtimestamp(int(bar["ts"]), IST).date().isoformat()
                            close = float(bar["c"])
                            if key < day and math.isfinite(close) and close > 0:
                                benchmark[key] = close
                        except (KeyError, ValueError, TypeError, OverflowError):
                            continue
                except self.error_type as exc:
                    if exc.code in (401, 403):
                        raise
                lower = end
        with self.lock:
            if version != self.version or day != self.day or not self.feed:
                return
            self.market_indices.update(values)
            nifty = self.market_indices.get("NIFTY 50")
            closes = benchmark or self.benchmark_history
            if nifty and not nifty["previous"] and closes:
                nifty["previous"] = closes[max(closes)]
            self.index_error_extra = "" if values else "No index quotes returned yet."
            if benchmark:
                self.benchmark_history.update(benchmark)
                self.benchmark_day = day
            if nifty and nifty["final"] and nifty["bars"]:
                self.benchmark_history[day] = nifty["bars"][-1]["c"]
                self.save()
            elif benchmark:
                self.save()
        self.refresh_membership(token, day)

    def refresh_membership(self, token, day):
        now = time.monotonic()
        if now < self.membership_retry:
            return
        self.membership_retry = now + 300
        for name in ("NIFTY 50", "NIFTY 100", "NIFTY 200"):
            size = self.universes[name]
            if self.market.constituents.get(size, (None,))[0] == day:
                continue
            try:
                self.market.resolve(token, day, name, [])
            except self.error_type as exc:
                if exc.code in (401, 403):
                    return

    def number_field(self, body, key, maximum=100_000_000):
        value = body.get(key)
        if type(value) not in (int, float) or not 0 < value <= maximum:
            raise self.error_type(f"Enter a valid positive {key}.")
        return value

    def paper_action(self, action, body, fill):
        symbol = str(body.get("symbol", "")).strip().upper()
        if not self.symbol_pattern.fullmatch(symbol):
            raise self.error_type("Enter a valid NSE symbol.")
        now = int(time.time() * 1000)
        minute = int((now - session_open(self.day)) // MINUTE)
        if action == "manual_exit":
            trade = self.trades.get(symbol)
            if not trade or trade["status"] != "Open":
                raise self.error_type("This trade is already closed or missing.")
            updated = dict(trade, status="Manual Exit", exit=fill, exit_minute=minute, exit_at=now, last_price=fill)
            updated["pnl"] = round((fill - trade["entry"]) * trade["quantity"] * (1 if trade["side"] == "Long" else -1), 2)
            updated["marks"] = [*trade["marks"], [minute, updated["pnl"]]]
            self.replace_trade(symbol, updated)
            return
        if not self.scan_window(self.day, now) or not self.feed:
            raise self.error_type("Enable the live feed during the paper session to enter.")
        if symbol in self.trades:
            raise self.error_type("A paper trade already exists for this symbol today.")
        code = self.market.equities.get(self.day, {}).get(symbol)
        if not code:
            raise self.error_type("Symbol unavailable in the NSE equity instrument master. Load the live feed first.")
        self.quote_symbols[symbol] = code
        shares = self.number_field(body, "quantity", 1_000_000)
        side = body.get("side")
        if shares != int(shares) or side not in ("Long", "Short"):
            raise self.error_type("Choose a side and a whole share quantity.")
        notional = round(fill * shares, 2)
        margin = notional / LEVERAGE
        if self.profile.get("capital") is not None:
            days = {d: v for d, v in self.paper_calendar().items() if d < self.day}
            equity = self.summarize(days, self.profile, self.day)["equity"]
            existing = [self.priced_trade(t, self.day) for t in self.trades.values()]
            available = equity + sum(t["net"] for t in existing if t["status"] != "Open") - sum(
                t["margin"] + t["fees"] for t in existing if t["status"] == "Open")
            if margin > available:
                raise self.error_type(f"Paper buying power is short by ₹{margin - available:,.2f} in margin. Adjust quantity or paper capital.")
        direction = 1 if side == "Long" else -1
        rules = self.confirmed_rules(body)
        target, stop = exit_levels(fill, direction, rules)
        row = dict(symbol=symbol, side=side, breakout=None, entry_minute=minute, entry=fill,
                   quantity=int(shares), target=target, stop=stop, rules=rules, notional=notional, margin=margin)
        trade = start_trade(row, code, "Manual Entry")
        trade.update(next_minute=minute + 1, entry_at=now, universe=self.universe if symbol in self.rows else "Manual")
        self.replace_trade(symbol, trade)

    def replace_trade(self, symbol, trade):
        previous = self.trades.get(symbol)
        self.trades[symbol] = trade
        try:
            self.save()
        except OSError:
            if previous is None:
                del self.trades[symbol]
            else:
                self.trades[symbol] = previous
            raise self.error_type("Could not save the paper trade.") from None

    def lab_action(self, action, body):
        now = int(time.time() * 1000)
        if action == "lab_exit":
            key = body.get("id")
            row = self.lab.get(key)
            if not row or row.get("exit_at"):
                raise self.error_type("This Lab trade is already closed or missing.")
            fill = self.number_field(body, "exit")
            pnl = round((fill - row["entry"]) * row["quantity"] * (1 if row["side"] == "Long" else -1), 2)
            self.lab[key] = dict(row, exit=fill, exit_at=now, pnl=pnl, status="Manual Exit")
        else:
            symbol = str(body.get("symbol", "")).upper()
            side = body.get("side")
            if symbol not in self.rows or side not in ("Long", "Short"):
                raise self.error_type("Select a stock and side from the Lab.")
            if any(t["symbol"] == symbol and not t.get("exit_at") for t in self.lab.values()):
                raise self.error_type("The Lab already has an open record for this symbol.")
            if body.get("confirmed") is not True:
                raise self.error_type("Confirm the trial target and stop first.")
            entry, target, stop = [self.number_field(body, key) for key in ("entry", "target", "stop")]
            quantity = self.number_field(body, "quantity", 1_000_000)
            if not (stop < entry < target if side == "Long" else target < entry < stop):
                raise self.error_type("The target and stop must be on opposite, correct sides of the entry.")
            if quantity != int(quantity):
                raise self.error_type("Enter a whole share quantity.")
            from uuid import uuid4
            key = uuid4().hex
            row = None
            self.lab[key] = dict(id=key, symbol=symbol, side=side, entry=entry, target=target, stop=stop,
                                 quantity=int(quantity), day=self.day, entry_at=now, status="Monitoring")
        try:
            self.save()
        except OSError:
            if row is None:
                self.lab.pop(key)
            else:
                self.lab[key] = row
            raise self.error_type("Could not save the Lab record.") from None

    def monitor_lab(self, now, symbols, prices):
        changed = False
        for trade in self.lab.values():
            if trade["status"] != "Monitoring" or trade["day"] != self.day:
                continue
            fill = prices.get(symbols.get(trade["symbol"]))
            if fill is None:
                continue
            long = trade["side"] == "Long"
            if (fill >= trade["target"] if long else fill <= trade["target"]):
                status = "Target Hit"
            elif (fill <= trade["stop"] if long else fill >= trade["stop"]):
                status = "Stop Hit"
            else:
                continue
            trade.update(status=status, trigger_price=fill, trigger_at=now)
            changed = True
        if changed:
            self.save()

    def queue_replay(self, body):
        rules = self.confirmed_rules(body)
        if self.replay.get("running"):
            raise self.error_type("A replay is already running.")
        key = body.get("day")
        try:
            selected = date.fromisoformat(key)
            if key != selected.isoformat() or key > self.day or selected.weekday() >= 5:
                raise ValueError
            if key == self.day and time.time() * 1000 < session_open(key) + SQUARE_OFF * MINUTE:
                raise ValueError
        except (ValueError, TypeError):
            raise self.error_type("Choose a completed weekday session.") from None
        groups = body.get("groups")
        if not isinstance(groups, list) or not groups or any(
                not isinstance(group, str) or group not in self.universes for group in groups):
            raise self.error_type("Choose at least one supported group.")
        groups = list(dict.fromkeys(groups))
        custom = list(dict.fromkeys(re.findall(r"[^\s,]+", str(body.get("custom", "")).upper())))
        if "Custom" in groups and (not 1 <= len(custom) <= 500 or not all(self.symbol_pattern.fullmatch(s) for s in custom)):
            raise self.error_type("Enter 1–500 valid Custom symbols.")
        if not self.token:
            raise self.error_type("Verify the Indstocks access token before replaying.")
        self.replay = {"running": True, "day": key, "message": "Resolving stock groups…", "groups": []}
        threading.Thread(target=self.run_replay, args=(self.token, self.day, key, groups, custom, rules), daemon=True).start()

    def run_replay(self, token, reference, day, groups, custom, rules=DEFAULT_RULES):
        try:
            mappings = {group: self.market.resolve(token, reference, group, custom) for group in groups}
            symbols = {symbol: code for mapping, _ in mappings.values() for symbol, code in mapping.items() if code}
            codes = sorted(set(symbols.values()))
            chunks = [codes[i:i + 5] for i in range(0, len(codes), 5)]
            start = session_open(day)
            def fetch(batch, from_minute, to_minute):
                return self.market.bars(token, batch, start + from_minute * MINUTE, start + to_minute * MINUTE)
            def load(pool, batches, lower, upper):
                output = {}
                finish = start + upper * MINUTE
                jobs = [pool.submit(fetch, chunk, lower, upper) for chunk in batches]
                for job in as_completed(jobs):
                    try:
                        output.update({code: candles(raw, start, finish) for code, raw in job.result().items()})
                    except self.error_type as exc:
                        if exc.code in (401, 403):
                            for pending in jobs:
                                pending.cancel()
                            raise
                return output
            slots = entry_slots(rules)
            opening_limit = slots[-1] + 1
            with ThreadPoolExecutor(max_workers=5) as pool:
                openings = load(pool, chunks, 0, opening_limit)
                setups = {
                    rule: {symbol: scan(symbol, openings.get(code, {}), opening_limit, rule, rules)
                           for symbol, code in symbols.items()}
                    for rule in (BODY_RULE, WICK_RULE)
                }
                qualified_codes = sorted({symbols[symbol] for rows in setups.values()
                                          for symbol, row in rows.items() if row["status"] == "Qualified"})
                with self.lock:
                    self.replay["message"] = f"Checking exits for {len(qualified_codes)} qualifying symbols…"
                exits = load(pool, [qualified_codes[i:i + 5] for i in range(0, len(qualified_codes), 5)], slots[0], SQUARE_OFF)

            def groups_for(rule):
                rows = setups[rule]
                trades = {}
                for symbol, row in rows.items():
                    if row["status"] != "Qualified":
                        continue
                    code = symbols[symbol]
                    history = {**openings.get(code, {}), **exits.get(code, {})}
                    trade = start_trade(row, code, "Historical replay")
                    advance(trade, history, SQUARE_OFF)
                    settle_cutoff(trade, history)
                    trades[symbol] = trade
                return [{"name": group, "size": len(mapping), "symbols": list(mapping),
                         "signals": sum(rows.get(s, {}).get("side") is not None for s in mapping),
                         "missing": sum(not all(i in openings.get(code, {}) for i in range(rules["range_minutes"])) for code in mapping.values()),
                         "estimated": sum("estimated" in trades[s]["status"] for s in mapping if s in trades),
                         "warning": warning, "trades": [trades[s] for s in mapping if s in trades]}
                        for group, (mapping, warning) in mappings.items()]

            result = {"day": day, "groups": groups_for(BODY_RULE), "wick_baseline": groups_for(WICK_RULE),
                      "signal_rule": BODY_RULE, "entry_rule": ENTRY_RULE, "rules": rules, "message": "Replay complete. Body-close and wick rules used the same candles."}
            with self.lock:
                self.replay = result
                self.replay_history = [result, *[r for r in self.replay_history if r["day"] != day]][:10]
                self.save()
        except (self.error_type, OSError, ValueError) as exc:
            with self.lock:
                self.replay = {"day": day, "groups": [], "message": str(exc)}
