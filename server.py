"""Local, single-user Opening Bell dashboard. Python 3.10+, no dependencies."""
import argparse
import concurrent.futures
import csv
import io
from html import escape, unescape
import json
import math
import os
from pathlib import Path
import re
import threading
from uuid import uuid4
import time
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler

from engine import IST, MINUTE, END, SQUARE_OFF, DEFAULT_RULES, confirm_rules, session_open, candles, entry_slots, scan, start_trade, advance, settle_cutoff, metrics
from performance import summarize
from upgrades import DEFAULT_FEE_RATES, DeskUpgrades

ROOT = Path(__file__).resolve().parent
BROKER = "https://api.indstocks.com"
PRICE_STREAM = "wss://ws-prices.indstocks.com/api/v1/ws/prices"
FILL_QUOTE_MS = 2000
UNIVERSES = {"NIFTY 50": 50, "NIFTY 100": 100, "NIFTY 200": 200, "NIFTY 500": 500, "Custom": None}
SYMBOL = re.compile(r"[A-Z0-9][A-Z0-9&._-]{0,39}")


class DataError(Exception):
    def __init__(self, message, code=0):
        super().__init__(message)
        self.code = code


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Market:
    def __init__(self):
        self.rate_lock = threading.Lock()
        self.next_request = 0
        self.constituents = {}
        self.equities = {}
        self.index = {}
        self.index_code = {}
        self.index_master = {}
        self.names = {}
        self.stock_links = {}
        self.resolve_lock = threading.Lock()

    def get(self, url, token=None):
        headers = {"User-Agent": "OpeningBell/1.0", "Accept": "*/*"}
        if token:
            headers["Authorization"] = token
        for attempt in range(2):
            if token:
                with self.rate_lock:
                    wait = max(0, self.next_request - time.monotonic())
                    time.sleep(wait)
                    self.next_request = time.monotonic() + .26
            try:
                opener = build_opener(NoRedirect()) if token else build_opener()
                with opener.open(Request(url, headers=headers), timeout=10) as response:
                    return response.read(16_000_000).decode("utf-8-sig")
            except HTTPError as error:
                if error.code == 429 and attempt == 0:
                    retry = error.headers.get("Retry-After", "2")
                    delay = min(60, max(2, int(retry))) if retry.isdecimal() else 2
                    with self.rate_lock:
                        self.next_request = max(self.next_request, time.monotonic() + delay)
                    time.sleep(delay)
                    continue
                msg = ("Indstocks rejected the token or its permissions."
                       if token and error.code in (401, 403)
                       else f"{'Indstocks' if token else 'NSE Indices'} returned HTTP {error.code}.")
                raise DataError(msg, error.code) from None
            except (URLError, TimeoutError, OSError, UnicodeError):
                raise DataError(f"{'Indstocks' if token else 'NSE Indices'} is unreachable.") from None

    def bars(self, token, codes, start, end, interval="1minute"):
        path = urlencode({"scrip-codes": ",".join(codes), "start_time": start, "end_time": end})
        try:
            body = json.loads(self.get(f"{BROKER}/market/historical/{interval}?{path}", token))
        except (ValueError, TypeError):
            raise DataError("Indstocks returned unreadable candle data.") from None
        if not isinstance(body, dict) or body.get("success") is not True or not isinstance(body.get("data"), dict):
            raise DataError("Indstocks did not return a candle response.")
        return {code: row.get("candles") or [] for code, row in body["data"].items()
                if isinstance(row, dict) and isinstance(row.get("candles"), list)}

    def last_prices(self, token, codes):
        query = urlencode({"scrip-codes": ",".join(codes)})
        try:
            payload = json.loads(self.get(f"{BROKER}/market/quotes/ltp?{query}", token))
        except (ValueError, TypeError):
            raise DataError("Indstocks returned unreadable LTP data.") from None
        if not isinstance(payload, dict) or payload.get("status") != "success" or not isinstance(payload.get("data"), dict):
            raise DataError("Indstocks did not return a quote response.")
        prices = {}
        for code in codes:
            row = payload["data"].get(code)
            price = row.get("live_price") if isinstance(row, dict) else None
            if type(price) in (int, float) and 0 < price and math.isfinite(price):
                prices[code] = price
        return prices

    def verify(self, token, day, now):
        # Verify the same protected endpoint the dashboard uses, even before the market opens.
        midnight = session_open(day) - (9 * 60 + 15) * MINUTE
        self.bars(token, ["NSE_2885"], midnight, max(midnight + 1, now))

    def resolve(self, token, day, universe, custom):
        with self.resolve_lock:
            return self.resolve_locked(token, day, universe, custom)

    def resolve_locked(self, token, day, universe, custom):
        if day not in self.equities:
            raw = self.get(f"{BROKER}/market/instruments?source=equity", token)
            mapping, names = {}, {}
            for row in csv.DictReader(io.StringIO(raw)):
                identifier = row.get("SECURITY_ID", "").strip()
                symbol = row.get("TRADING_SYMBOL", "").strip().upper()
                if row.get("EXCH") == "NSE" and row.get("SERIES") == "EQ" and identifier.isdecimal():
                    mapping[symbol] = "NSE_" + identifier
                    names[symbol] = row.get("CUSTOM_SYMBOL", "").strip()
            if not mapping:
                raise DataError("Indstocks equity instrument master is empty.")
            self.names = names
            self.equities = {day: mapping}
        if universe == "Custom":
            symbols = custom
        else:
            size = UNIVERSES[universe]
            if self.constituents.get(size, (None,))[0] != day:
                path = f"ind_nifty{size}list.csv"
                for url in (f"https://www.niftyindices.com/IndexConstituent/{path}",
                            f"https://www.nseindia.com/content/indices/{path}",
                            f"https://nsearchives.nseindia.com/content/indices/{path}"):
                    try:
                        raw = self.get(url)
                        companies = {row["Symbol"].strip().upper(): row.get("Company Name", "").strip()
                                     for row in csv.DictReader(io.StringIO(raw)) if row.get("Symbol", "").strip()}
                        parsed = sorted(companies)
                        if len(parsed) < size:
                            raise DataError("NSE constituent list is incomplete.")
                    except DataError as exc:
                        last_error = exc
                        continue
                    self.names.update({symbol: name for symbol, name in companies.items() if name})
                    self.constituents[size] = (day, parsed)
                    break
                else:
                    cached = self.constituents.get(size)
                    if not cached:
                        raise last_error
                    return self.map_symbols(cached[1], day), f"Using NSE constituent list from {cached[0]}."
            symbols = self.constituents[size][1]
        return self.map_symbols(symbols, day), ""

    def map_symbols(self, symbols, day):
        return {symbol: self.equities[day].get(symbol) for symbol in symbols}

    def indmoney_stock(self, symbol):
        """Use the public stock directory and confirm the NSE symbol before redirecting."""
        if symbol in self.stock_links:
            return self.stock_links[symbol]
        root = "https://www.indmoney.com"
        name = self.names.get(symbol, "").strip() or symbol
        words = lambda value: re.findall(r"[a-z0-9]+", unescape(value).lower().replace("&", " and "))
        tokens = words(name)
        while tokens and tokens[-1] in ("ltd", "limited", "eq"):
            tokens.pop()
        if not tokens:
            return None
        base = "-".join(tokens)
        candidates = [f"/stocks/{base}-share-price", f"/stocks/{base}-ltd-share-price"]
        def verify(candidate):
            try:
                html = self.get(root + candidate)
            except DataError:
                return False
            visible = unescape(re.sub(r"<[^>]+>", " ", html))
            return bool(nse_label.search(visible))

        nse_label = re.compile(r"\bNSE(?:\s*:\s*|\s+)" + re.escape(symbol) + r"(?![A-Z0-9&._-])", re.I)
        for candidate in candidates:
            if verify(candidate):
                self.stock_links[symbol] = root + candidate
                return self.stock_links[symbol]
        if tokens[0][0].isalpha():
            directory = f"{root}/stocks/all-stocks/{tokens[0][0]}"
            try:
                listed = set(re.findall(r'href="(/stocks/[a-z0-9-]+-share-price)"', self.get(directory)))
            except DataError:
                return None
            root_slug = "/stocks/" + base
            alternatives = sorted(path for path in listed if path.startswith(root_slug + "-"))
            for candidate in alternatives[:6]:
                if candidate not in candidates and verify(candidate):
                    self.stock_links[symbol] = root + candidate
                    return self.stock_links[symbol]
        return None

    def nifty(self, token, day, start, end, now):
        if day not in self.index:
            raw = self.get(f"{BROKER}/market/instruments?source=index", token)
            identifier = next((line[2].strip() for line in csv.reader(io.StringIO(raw))
                               if len(line) >= 3 and line[0].strip() == "NSE"
                               and line[1].strip().upper() == "NIFTY 50"
                               and line[2].strip().isdecimal()), "40000001")
            self.index = {day: identifier}
        override = os.environ.get("INDSTOCKS_NIFTY_CODE")
        identifier = self.index[day]
        probes = [override] if override else [f"NSE_{identifier}", f"NIDX_{identifier}", "NIDX_26000", "NSE_26000"]
        known = self.index_code.get(day)
        latest = max(start, min(end, start + END * MINUTE) - 35 * MINUTE)
        for code in ([known] if known else list(dict.fromkeys(probes))):
            try:
                result = candles(self.bars(token, [code], latest, end).get(code, []), start, now)
            except DataError as error:
                if error.code == 400 and not override:
                    continue
                raise
            completed = [bar for minute, bar in sorted(result.items()) if start + (minute + 1) * MINUTE <= now]
            if completed:
                self.index_code = {day: code}
                return completed[-20:]
        return []


class Desk(DeskUpgrades):
    error_type = DataError
    universes = UNIVERSES
    symbol_pattern = SYMBOL
    summarize = staticmethod(summarize)
    def __init__(self, path):
        self.path = path
        self.market = Market()
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.token = ""
        self.feed = self.active = False
        self.entry_from = END
        self.rules = dict(DEFAULT_RULES)
        self.pending = ""
        self.busy = ""
        self.error = self.index_error = ""
        self.last = self.progress = ""
        self.version = 0
        self.rows, self.index_bars, self.buffers = {}, [], {}
        self.scan_until = {}
        self.quote_symbols, self.quotes = {}, {}
        self.quote_error = ""
        self.quote_stream_connected = False
        self.universe, self.custom = "NIFTY 50", []
        self.calendar, self.trades, self.profile, self.daily_capital = {}, {}, {}, {}
        self.day = self.today()
        self.trade_history, self.lab, self.benchmark_history = {}, {}, {}
        self.replay_history, self.replay, self.market_indices = [], {}, {}
        self.fee_default, self.fee_overrides, self.performance_reports = None, {}, {}
        self.fee_rates = dict(DEFAULT_FEE_RATES)
        self.live_day = self.catch_day = ""
        self.index_error_extra = ""
        self.benchmark_day = ""
        self.membership_retry = 0
        if path.exists():
            old = json.loads(path.read_text())
            self.rules = confirm_rules({"confirmed": True, "rules": old.get("rules", DEFAULT_RULES)})
            self.calendar = old.get("calendar", {})
            self.daily_capital = old.get("daily_capital", {})
            self.profile = old.get("performance_profile", {})
            self.live_day = old.get("live_day", "")
            self.catch_day = old.get("catch_day", "")
            self.fee_default = old.get("fee_default")
            self.fee_rates.update(old.get("fee_rates", {}))
            self.fee_overrides = old.get("fee_overrides", {})
            self.performance_reports = old.get("performance_reports", {})
            self.universe, self.custom = old.get("universe", "NIFTY 50"), old.get("custom", [])
            self.trade_history = old.get("trade_history", {})
            self.lab = old.get("lab", {})
            self.replay_history = old.get("replay_history", [])
            self.replay = self.replay_history[0] if self.replay_history else {}
            self.benchmark_history = old.get("benchmark_history", {})
            if old.get("day") and old.get("day") != self.day and old.get("trades"):
                previous = old["trades"]
                for trade in previous.values():
                    settle_cutoff(trade, {})
                self.trade_history[old["day"]] = previous
                self.calendar[old["day"]] = metrics(previous.values())["pnl"]
            if old.get("day") == self.day:
                self.trades = old.get("trades", {})
            self.save()
        threading.Thread(target=self.loop, daemon=True).start()
        threading.Thread(target=self.quote_loop, daemon=True).start()
        threading.Thread(target=self.stream_quotes, daemon=True).start()
        threading.Thread(target=self.index_loop, daemon=True).start()

    @staticmethod
    def today():
        return datetime.now(IST).date().isoformat()

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.trades:
            daily = metrics(self.trades.values())
            self.calendar[self.day] = daily["pnl"]
            self.daily_capital[self.day] = {"invested": daily["invested"], "peak": daily["peak"]}
        content = {"day": self.day, "trades": self.trades, "calendar": self.calendar, "daily_capital": self.daily_capital,
                   "universe": self.universe, "custom": self.custom, "performance_profile": self.profile,
                   "trade_history": self.trade_history, "lab": self.lab, "replay_history": self.replay_history,
                   "benchmark_history": self.benchmark_history, "fee_default": self.fee_default,
                   "fee_overrides": self.fee_overrides, "performance_reports": self.performance_reports,
                   "fee_rates": self.fee_rates, "rules": self.rules, "live_day": self.live_day, "catch_day": self.catch_day}
        temp = self.path.with_suffix(".tmp")
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
            json.dump(content, file, separators=(",", ":"))
        temp.replace(self.path)

    def rollover(self):
        day = self.today()
        if day != self.day:
            self.close_due()
            if self.trades:
                self.trade_history[self.day] = self.trades
            self.day = day
            self.market_indices, self.index_error_extra = {}, ""
            self.membership_retry = 0
            self.trades, self.rows, self.buffers, self.scan_until = {}, {}, {}, {}
            self.index_bars = []
            self.quote_symbols, self.quotes, self.quote_error = {}, {}, ""
            self.pending = self.progress = self.last = self.error = self.index_error = ""
            self.entry_from = 0 if self.active else END
            self.save()

    def close_due(self):
        if time.time() * 1000 < session_open(self.day) + SQUARE_OFF * MINUTE:
            return
        self.active = False
        changed = False
        for symbol, trade in self.trades.items():
            changed = settle_cutoff(trade, self.buffers.get(symbol, {})) or changed
        if changed:
            self.save()

    def state(self):
        with self.lock:
            self.rollover()
            trades = sorted(self.trades.values(), key=lambda t: (t["entry_minute"], t["symbol"]))
            journal = [self.priced_trade(trade, self.day) for trade in trades]
            summary = metrics(self.net_metrics_input(trade, priced) for trade, priced in zip(trades, journal))
            calendar = self.paper_calendar()
            result = {"day": self.day, "verified": bool(self.token), "feed": self.feed,
                      "active": self.active, "busy": self.busy, "pending": bool(self.pending),
                      "error": self.error, "index_error": self.index_error, "last": self.last,
                      "progress": self.progress, "universe": self.universe, "custom": self.custom,
                      "calendar": calendar, "trades": journal, "index": list(self.index_bars),
                      "scanner": list(self.rows.values()), "metrics": summary,
                      **self.quote_snapshot(),
                      "quote_session": self.quote_window(self.day, time.time() * 1000),
                      "scan_can_start": self.scan_window(self.day, time.time() * 1000),
                      "take_profit": self.rules["tp_bps"] / 10_000, "rules": dict(self.rules), "square_off": SQUARE_OFF,
                      "daily_capital": dict(self.daily_capital),
                      "performance": summarize(calendar, self.profile, self.day)}
            result.update(self.upgrade_state())
            result["catch_today"] = self.catch_today_state(time.time() * 1000)
            result["scanner"] = [dict(row, name=self.market.names.get(row["symbol"], "")) for row in result["scanner"]]
            result["replay_dates"] = [item["day"] for item in self.replay_history]
            return result

    def catch_today_state(self, now):
        if self.pending or self.busy == "Catching up today":
            return "running"
        if self.live_day == self.day or any(t.get("mode") in ("Live", "Manual Entry") for t in self.trades.values()):
            return "live"
        if self.catch_day == self.day:
            return "complete"
        if date.fromisoformat(self.day).weekday() >= 5:
            return "no_session"
        if now < session_open(self.day) + SQUARE_OFF * MINUTE:
            return "waiting"
        return "ready" if self.token else "token"

    def apply_rules(self, rules):
        if self.rules != rules:
            if self.active or self.pending or self.busy == "Catching up today":
                raise DataError("Pause the paper session or wait for Catch-Up before changing settings.")
            previous = self.rules
            self.rules = rules
            try:
                self.save()
            except OSError:
                self.rules = previous
                raise
            self.version += 1
            self.rows, self.scan_until = {}, {}

    def control(self, body):
        action = body.get("action")
        if action == "verify":
            token = body.get("token")
            if not isinstance(token, str) or not 8 <= len(token.strip()) <= 4000 or any(c.isspace() for c in token.strip()):
                raise DataError("Enter a valid-looking Indstocks access token.")
            token = token.strip()
            now = int(time.time() * 1000)
            self.market.verify(token, self.today(), now)
            with self.lock:
                self.version += 1
                self.token = token
                self.quotes = {}
                self.error = self.quote_error = ""
                self.wake.set()
            return
        if action in ("manual_enter", "manual_exit"):
            self.manual_fill(action, body)
            return
        with self.lock:
            self.rollover()
            if action == "fee_rates":
                self.change_fee_rates(body)
                return
            if action in ("fee_default", "fee_trade"):
                self.change_fees(action, body)
                return
            if action == "save_performance":
                self.save_performance(body)
                return
            if action in ("lab_enter", "lab_exit"):
                self.lab_action(action, body)
                return
            if action == "replay":
                self.queue_replay(body)
                return
            if action == "load_replay":
                saved = next((r for r in self.replay_history if r["day"] == body.get("day")), None)
                if self.replay.get("running") or saved is None:
                    raise DataError("This saved replay is currently unavailable.")
                self.replay = saved
                return
            if action in ("capital", "cash_flow", "remove_cash_flow"):
                self.update_profile(action, body)
                return
            if action == "universe":
                universe = body.get("universe")
                if not isinstance(universe, str) or universe not in UNIVERSES:
                    raise DataError("Choose a supported universe.")
                value = body.get("custom", "")
                if not isinstance(value, str) or len(value) > 22000:
                    raise DataError("Enter up to 500 NSE cash symbols.")
                custom = list(dict.fromkeys(re.split(r"[\s,]+", value.upper().strip()))) if value.strip() else []
                if universe == "Custom" and (not 1 <= len(custom) <= 500 or not all(SYMBOL.fullmatch(s) for s in custom)):
                    raise DataError("Enter 1–500 NSE symbols separated by commas or spaces.")
                if self.active or self.busy or self.pending:
                    raise DataError("Pause the paper session and wait for the current scan before changing the universe.")
                self.universe = universe
                if universe == "Custom":
                    self.custom = custom
                self.version += 1
                self.rows, self.scan_until = {}, {}
                self.membership_retry = 0
                self.quote_symbols, self.quotes, self.quote_error = {}, {}, ""
                self.save()
            elif action == "feed_off":
                self.feed = False
                self.active = False
                self.version += 1
                self.pending = self.progress = self.quote_error = ""
            elif action == "pause":
                self.active = False
            elif action in ("feed_on", "start", "scan_live", "catch"):
                if not self.token:
                    raise DataError("Verify your Indstocks token first.")
                if action == "feed_on":
                    self.feed = True
                elif action in ("start", "scan_live"):
                    rules = self.confirmed_rules(body)
                    now = time.time() * 1000
                    if action == "scan_live":
                        if not self.scan_window(self.day, now):
                            raise DataError("Scan live is available from 09:15 until paper square-off at 15:15 IST.")
                        if self.busy == "Catching up today" or self.pending:
                            raise DataError("Wait for today's catch-up to finish.")
                    elif not self.feed:
                        raise DataError("Enable the live feed before starting the paper session.")
                    self.apply_rules(rules)
                    self.feed = True
                    if not self.active:
                        current = (now - session_open(self.day)) / MINUTE
                        self.entry_from = max(0, math.ceil(current))
                        self.active = True
                        if 0 <= self.entry_from < SQUARE_OFF and self.scan_window(self.day, now):
                            self.live_day = self.day
                            self.save()
                else:
                    status = self.catch_today_state(time.time() * 1000)
                    if status != "ready":
                        raise DataError({
                            "running": "Today's Catch-Up is running.",
                            "live": "Today's paper session ran live.",
                            "complete": "Today's Catch-Up is already in the Trade Journal.",
                            "waiting": "Today's Catch-Up opens after 15:15 IST.",
                            "no_session": "There is no regular session today.",
                        }.get(status, "Today's Catch-Up is unavailable."))
                    self.apply_rules(self.confirmed_rules(body))
                    if not self.adopt_saved_catch():
                        self.pending = self.day
            else:
                raise DataError("Unknown action.")
        self.wake.set()

    def update_profile(self, action, body):
        current = self.profile
        flows = list(current.get("flows", []))
        if action == "remove_cash_flow":
            remaining = [entry for entry in flows if entry["id"] != body.get("id")]
            if len(remaining) == len(flows):
                raise DataError("Cash flow entry was already removed.")
            next_profile = dict(current, flows=remaining)
        else:
            key = body.get("day")
            try:
                if not isinstance(key, str) or date.fromisoformat(key).isoformat() != key or key > self.day:
                    raise ValueError
                raw = body["amount"]
                if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not 0.01 <= raw <= 1_000_000_000:
                    raise ValueError
                amount = round(raw, 2)
            except (ValueError, TypeError, KeyError, OverflowError):
                raise DataError("Enter a valid date through today and a positive amount from ₹0.01 to ₹100 crore.") from None
            if action == "capital":
                if any(entry["day"] < key for entry in flows):
                    raise DataError("Choose a start date on or before the earliest cash flow.")
                next_profile = {"capital": amount, "start": key, "flows": flows}
            else:
                if not current or key < current["start"]:
                    raise DataError("Set starting capital and choose a cash-flow date from that start date through today.")
                kind = body.get("kind")
                if kind not in ("deposit", "withdrawal"):
                    raise DataError("Select deposit or withdrawal.")
                if len(flows) >= 200:
                    raise DataError("The paper ledger holds up to 200 cash flows.")
                entry = {"id": uuid4().hex, "day": key, "amount": amount if kind == "deposit" else -amount}
                next_profile = dict(current, flows=sorted([*flows, entry], key=lambda item: item["day"]))
        self.profile = next_profile
        try:
            self.save()
        except OSError:
            self.profile = current
            raise DataError("Could not save the paper capital ledger.") from None

    @staticmethod
    def quote_window(day, now):
        start = session_open(day)
        return date.fromisoformat(day).weekday() < 5 and start <= now < start + END * MINUTE

    def scan_window(self, day, now):
        return self.quote_window(day, now) and now < session_open(day) + SQUARE_OFF * MINUTE

    def quote_snapshot(self):
        with self.lock:
            return {"day": self.day, "quote_epoch": self.version, "quotes": dict(self.quotes), "quote_error": self.quote_error,
                    "quote_stream": self.quote_stream_connected}

    def quote_context(self):
        with self.lock:
            day, version, token = self.day, self.version, self.token
            context = (day, version, token)
            if not self.quote_context_valid(context):
                return context, {}
            symbols = dict(self.quote_symbols)
            symbols.update({t["symbol"]: t["code"] for t in self.trades.values() if t["status"] == "Open"})
            equity = self.market.equities.get(day, {})
            symbols.update({t["symbol"]: equity[t["symbol"]] for t in self.lab.values()
                            if t["status"] == "Monitoring" and t["day"] == day and t["symbol"] in equity})
            return context, symbols

    def quote_context_valid(self, context):
        day, version, token = context
        return (bool(token) and self.feed and day == self.day == self.today() and self.version == version
                and self.quote_window(day, time.time() * 1000))

    def publish_quotes(self, context, symbols, prices, received, source, timestamp=None):
        with self.lock:
            if not self.quote_context_valid(context):
                return
            accepted = {}
            for symbol, code in symbols.items():
                if code not in prices:
                    continue
                previous = self.quotes.get(symbol)
                if previous and ((source == "stream" and timestamp < (previous.get("timestamp") or 0)) or
                                 (source == "snapshot" and (timestamp or received) < previous["received"])):
                    continue
                value = prices[code]
                self.quotes[symbol] = {"price": value, "received": received, "source": source,
                                       "timestamp": timestamp if source == "stream" else None, "stream_at": received if source == "stream"
                                       else (previous or {}).get("stream_at", 0),
                                       "move": value - previous["price"] if previous else 0}
                accepted[code] = value
            if accepted:
                self.quote_error = ""
                self.monitor_lab(received, symbols, accepted)

    def quote_loop(self):
        while True:
            started = time.monotonic()
            try:
                self.refresh_quotes()
            except (OSError, ValueError):
                with self.lock:
                    self.quote_error = "Could not update the quote view."
            time.sleep(max(.05, 1 - (time.monotonic() - started)))

    def refresh_quotes(self):
        context, symbols = self.quote_context()
        with self.lock:
            if self.quote_stream_connected:
                cutoff = int(time.time() * 1000) - 3000
                symbols = {s: c for s, c in symbols.items() if self.quotes.get(s, {}).get("stream_at", 0) < cutoff}
        if not symbols:
            return
        try:
            requested = int(time.time() * 1000)
            prices = self.market.last_prices(context[2], sorted(set(symbols.values())))
        except DataError as exc:
            with self.lock:
                if self.quote_context_valid(context) and not self.quote_stream_connected:
                    self.quote_error = str(exc)
            return
        received = int(time.time() * 1000)
        if received - requested <= FILL_QUOTE_MS:
            self.publish_quotes(context, symbols, prices, received, "snapshot", requested)

    def stream_quotes(self):
        try:
            import websocket
        except ImportError:
            return
        while True:
            context, symbols = self.quote_context()
            if not symbols:
                time.sleep(1)
                continue
            connection = None
            try:
                connection = websocket.create_connection(PRICE_STREAM, timeout=4, header={"Authorization": context[2]})
                connection.settimeout(.5)
                with self.lock:
                    self.quote_stream_connected = True
                subscribed = set()
                targets = {}
                last_update = last_ping = 0
                while True:
                    now = time.monotonic()
                    if now - last_update >= 1:
                        current, symbols = self.quote_context()
                        if current != context or not symbols:
                            break
                        targets = {code.split("_", 1)[-1]: (symbol, code) for symbol, code in symbols.items()}
                        wanted = {code.replace("_", ":", 1) for code in symbols.values()}
                        for action, codes in (("unsubscribe", subscribed - wanted), ("subscribe", wanted - subscribed)):
                            if codes:
                                connection.send(json.dumps({"action": action, "mode": "ltp", "instruments": sorted(codes)}))
                        subscribed, last_update = wanted, now
                    if now - last_ping >= 25:
                        connection.ping()
                        last_ping = now
                    try:
                        packet = json.loads(connection.recv())
                        if isinstance(packet, str):
                            packet = json.loads(packet)
                    except (websocket.WebSocketTimeoutException, ValueError, TypeError):
                        continue
                    if not isinstance(packet, dict) or packet.get("mode") != "ltp":
                        continue
                    target = targets.get(str(packet.get("instrument")).split(":")[-1])
                    timestamp = packet.get("timestamp")
                    value = (packet.get("data") or {}).get("ltp")
                    received = int(time.time() * 1000)
                    if (target and type(timestamp) is int and session_open(context[0]) <= timestamp <= received + 1000
                            and type(value) in (int, float) and math.isfinite(value) and value > 0):
                        symbol, code = target
                        self.publish_quotes(context, {symbol: code}, {code: value}, received, "stream", timestamp)
            except (websocket.WebSocketException, OSError, ValueError, TypeError, AttributeError):
                pass
            finally:
                with self.lock:
                    self.quote_stream_connected = False
                if connection:
                    try:
                        connection.close(timeout=.5)
                    except (OSError, websocket.WebSocketException):
                        pass
            time.sleep(2)

    def manual_fill(self, action, body):
        if action == "manual_enter":
            self.confirmed_rules(body)
        symbol = str(body.get("symbol", "")).strip().upper()
        if not SYMBOL.fullmatch(symbol):
            raise DataError("Enter a valid NSE symbol.")
        with self.lock:
            self.rollover()
            context = (self.day, self.version, self.token)
            if not self.quote_context_valid(context):
                raise DataError("Enable the live feed during the market session to enter or exit.")
            if action == "manual_enter" and not self.scan_window(self.day, time.time() * 1000):
                raise DataError("The entry window is closed.")
            trade = self.trades.get(symbol)
            if action == "manual_exit" and (not trade or trade["status"] != "Open"):
                raise DataError("This trade is already closed or missing.")
            if action == "manual_enter" and trade:
                raise DataError("A paper trade already exists for this symbol today.")
            code = trade["code"] if trade else self.market.equities.get(self.day, {}).get(symbol)
            if not code:
                raise DataError("Symbol unavailable in the NSE equity instrument master. Load the live feed first.")
            self.quote_symbols[symbol] = code
            quote = self.quotes.get(symbol, {})
            timestamp = quote.get("timestamp")
            now = int(time.time() * 1000)
            fill = quote["price"] if quote.get("source") == "stream" and timestamp and now - timestamp <= FILL_QUOTE_MS else None
        if fill is None:
            requested = int(time.time() * 1000)
            fill = self.market.last_prices(context[2], [code]).get(code)
            received = int(time.time() * 1000)
            if fill is None or received - requested > FILL_QUOTE_MS:
                raise DataError("A fresh quote could not be confirmed. Try again.")
            timestamp = requested
        with self.lock:
            if not self.quote_context_valid(context) or time.time() * 1000 - timestamp > FILL_QUOTE_MS:
                raise DataError("The quote is stale or the session changed. Try again.")
            self.paper_action(action, body, fill)
            self.wake.set()

    def refresh_delay(self):
        with self.lock:
            now = int(time.time() * 1000)
            if self.feed and self.token and self.scan_window(self.day, now):
                elapsed = now - session_open(self.day)
                if any(-8000 <= elapsed - slot * MINUTE < MINUTE for slot in entry_slots(self.rules)):
                    return 1
        return 8

    def loop(self):
        while True:
            self.wake.wait(self.refresh_delay())
            self.wake.clear()
            with self.lock:
                version = self.version
            try:
                self.refresh()
            except (DataError, OSError, ValueError) as exc:
                with self.lock:
                    if version == self.version:
                        self.error = str(exc) if isinstance(exc, DataError) else "Could not update the paper desk."
                        if isinstance(exc, DataError) and exc.code in (401, 403):
                            self.token = ""
                            self.feed = self.active = False
                            self.pending = ""
            finally:
                with self.lock:
                    try:
                        self.close_due()
                    except OSError:
                        self.error = "Could not save the square-off journal."
                    self.busy = ""

    def refresh(self):
        with self.lock:
            self.rollover()
            if not self.token or not (self.feed or self.pending):
                return
            day, token, version = self.day, self.token, self.version
            catch = self.pending == day
            self.pending = ""
            self.busy = "Catching up today" if catch else "Refreshing candles"
            universe, custom = self.universe, list(self.custom)
            opening_limit = entry_slots(self.rules)[-1] + 1
        now = int(time.time() * 1000)
        start = session_open(day)
        completed = min(END, (now - start) // MINUTE)
        if now <= start:
            with self.lock:
                self.progress = "Waiting for the 09:15 IST market open."
            return
        end = min(now, start + END * MINUTE)
        trade_end = min(end, start + SQUARE_OFF * MINUTE)
        trade_completed = min(completed, SQUARE_OFF)
        # Keep the latest index view independent of equity-list or equity-candle availability.
        try:
            index_bars = self.market.nifty(token, day, start, end, now)
            index_error = "" if index_bars else "Today's index candles are unavailable."
        except DataError as error:
            if error.code in (401, 403):
                raise
            index_bars, index_error = [], str(error)
        with self.lock:
            if day != self.today() or version != self.version:
                return
            if not catch and self.active and self.scan_window(day, now) and self.live_day != day:
                self.live_day = day
                self.save()
            if index_bars:
                self.index_bars = index_bars
                self.last = datetime.now(IST).strftime("%H:%M:%S")
            self.index_error = index_error
        try:
            mapping, notice = self.market.resolve(token, day, universe, custom)
        except DataError as error:
            if error.code in (401, 403):
                raise
            mapping, notice = {}, str(error)
        with self.lock:
            if day != self.today() or version != self.version:
                return
            watched = {s: c for s, c in mapping.items() if c}
            if watched:
                self.quote_symbols.update(watched)
            for symbol in mapping.keys() - watched.keys():
                self.rows[symbol] = {"symbol": symbol, "status": "Symbol absent from Indstocks NSE EQ"}
            openings = {s: c for s, c in watched.items()
                        if catch or self.scan_until.get(s, -1) < min(opening_limit, completed)}
            open_positions = {s: trade["code"] for s, trade in self.trades.items() if trade["status"] == "Open"}
            # Existing qualifying signals can be caught up even if their scan window was cached.
            qualified = {s: c for s, c in watched.items() if self.rows.get(s, {}).get("status") == "Qualified"}
            if notice or not self.progress.startswith(("Today's catch-up", "Catch-up finished")):
                self.progress = notice or f"{len(watched)} equity instruments resolved."
        errors = self.fetch_batches(openings, token, day, version, start,
                                    min(end, start + opening_limit * MINUTE), now, completed, catch, True)
        with self.lock:
            if day != self.today() or version != self.version:
                return
            if catch:
                qualified.update({s: c for s, c in watched.items()
                                  if self.rows.get(s, {}).get("status") == "Qualified"})
            open_positions.update({s: trade["code"] for s, trade in self.trades.items()
                                   if trade["status"] == "Open"})
            if not catch and not self.active and completed < SQUARE_OFF:
                open_positions = {s: c for s, c in open_positions.items() if self.trades[s].get("mode") == "Manual Entry"}
            if catch:
                for symbol, code in qualified.items():
                    if symbol not in self.trades and self.rows.get(symbol, {}).get("status") == "Qualified":
                        self.trades[symbol] = dict(start_trade(self.rows[symbol], code, "Catch-up"), universe=universe)
                        open_positions[symbol] = code
            oldest = min((self.trades[s]["next_minute"] for s in open_positions), default=trade_completed)
        if open_positions and oldest < trade_completed:
            errors += self.fetch_batches(open_positions, token, day, version, start, trade_end, now, trade_completed,
                                         catch, False, start + oldest * MINUTE)
        with self.lock:
            if day != self.today() or version != self.version:
                return
            self.close_due()
            self.error = " ".join(dict.fromkeys(errors)) or notice
            if catch:
                gaps = errors or notice or not watched or any(
                    any(word in row["status"] for word in ("incomplete", "missing", "absent"))
                    for row in self.rows.values()
                )
                self.progress = (f"Catch-up finished with data gaps. {len(self.trades)} paper trades."
                                 if gaps else f"Today's catch-up complete. {len(self.trades)} paper trades.")
                if not gaps and completed >= SQUARE_OFF:
                    self.catch_day = self.day
                    self.calendar.setdefault(self.day, 0.0)
                    self.daily_capital.setdefault(self.day, {"invested": 0.0, "peak": 0.0})
            elif not self.progress.startswith(("Today's catch-up", "Catch-up finished")):
                self.progress = notice or f"{len(watched)} equity instruments resolved."
            if openings and not errors:
                self.last = datetime.now(IST).strftime("%H:%M:%S")
            if self.trades or catch:
                self.save()

    def fetch_batches(self, mapping, token, day, version, start, end, now, completed,
                      catch, opening, query_start=None):
        if not mapping:
            return []
        query_start = start if query_start is None else query_start
        if query_start >= end:
            return []
        entries = list(mapping.items())
        batches = [entries[i:i + 5] for i in range(0, len(entries), 5)]
        errors = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            futures = {pool.submit(self.market.bars, token, [c for _, c in batch], query_start, end): batch
                       for batch in batches}
            for future in concurrent.futures.as_completed(futures):
                try:
                    raw = future.result()
                except DataError as error:
                    if error.code in (401, 403):
                        for waiting in futures:
                            waiting.cancel()
                        raise
                    errors.append(str(error))
                    continue
                with self.lock:
                    if day != self.today() or version != self.version:
                        for waiting in futures:
                            waiting.cancel()
                        return errors
                    changed = False
                    for symbol, code in futures[future]:
                        available = self.buffers.setdefault(symbol, {})
                        updates = candles(raw.get(code, []), start, now)
                        # Cache completed bars only. The forming bar can supply its open,
                        # but its partial close must not confirm a later breakout.
                        available.update({minute: bar for minute, bar in updates.items() if minute < completed})
                        if opening:
                            forming = updates.get(completed)
                            scan_bars = {**available, completed: forming} if forming else available
                            row = scan(symbol, scan_bars, completed, rules=self.rules)
                            self.rows[symbol] = row
                            incomplete = any(word in row["status"] for word in ("incomplete", "missing", "Awaiting entry"))
                            # At a late start or on a holiday, retry data gaps without continually polling 500 stocks.
                            if not incomplete or completed >= 45:
                                self.scan_until[symbol] = min(completed, entry_slots(self.rules)[-1] + 1)
                            if row["status"] == "Qualified" and symbol not in self.trades:
                                if catch or (self.active and row["entry_minute"] >= self.entry_from):
                                    self.trades[symbol] = dict(start_trade(row, code, "Catch-up" if catch else "Live"), universe=self.universe)
                                    changed = True
                        if symbol in self.trades and (self.active or catch or
                                                      (not opening and (completed >= SQUARE_OFF or self.trades[symbol].get("mode") == "Manual Entry"))):
                            trade = self.trades[symbol]
                            previous_minute = trade["next_minute"]
                            advance(trade, available, completed)
                            changed = changed or previous_minute != trade["next_minute"]
                            if trade["status"] == "Open" and trade["next_minute"] < completed and not opening:
                                errors.append("Some open positions are waiting for missing one-minute candles.")
                    if changed:
                        self.save()
        return errors


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        return

    def send_data(self, payload, kind, status=200):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; "
                         "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        self.end_headers()
        self.wfile.write(payload)

    def json(self, body, status=200):
        self.send_data(json.dumps(body, allow_nan=False).encode(), "application/json; charset=utf-8", status)

    def hostname_allowed(self):
        port = self.server.server_port
        return self.headers.get("Host") in (f"127.0.0.1:{port}", f"localhost:{port}")

    def do_GET(self):
        if not self.hostname_allowed():
            return self.json({"error": "Open the dashboard at its loopback address."}, 403)
        if self.path == "/api/state":
            return self.json(self.server.desk.state())
        if self.path == "/api/quotes":
            return self.json(self.server.desk.quote_snapshot())
        target = urlsplit(self.path)
        if target.path == "/stock-page":
            symbol = parse_qs(target.query).get("symbol", [""])[0]
            if not SYMBOL.fullmatch(symbol):
                return self.json({"error": "Invalid NSE symbol."}, 400)
            location = self.server.desk.market.indmoney_stock(symbol)
            if location:
                self.send_response(302)
                self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            fallback = ('<!doctype html><title>Find stock in INDmoney</title><h1>' + escape(symbol) +
                        '</h1><p>A direct INDmoney page could not be verified for this stock.</p>'
                        '<p><a href="https://www.indmoney.com/stocks/all-stocks">Open the INDmoney stock directory</a></p>')
            return self.send_data(fallback.encode(), "text/html; charset=utf-8", 404)
        assets = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
                  "/app.js": ("app.js", "text/javascript"), "/desk.js": ("desk.js", "text/javascript")}
        if self.path in assets:
            name, kind = assets[self.path]
            return self.send_data((ROOT / "static" / name).read_bytes(), kind + "; charset=utf-8")
        return self.json({"error": "Page not found."}, 404)

    def do_POST(self):
        host = self.headers.get("Host")
        if (not self.hostname_allowed() or self.headers.get("Origin") not in (None, f"http://{host}")
                or self.headers.get("X-Opening-Bell") != "1"):
            return self.json({"error": "Request must originate from the dashboard."}, 403)
        if self.path != "/api/control":
            return self.json({"error": "Page not found."}, 404)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 25000 or self.headers.get_content_type() != "application/json":
                raise ValueError
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError
            self.server.desk.control(body)
        except DataError as error:
            return self.json({"error": str(error)}, 400)
        except (TypeError, ValueError, UnicodeError):
            return self.json({"error": "Invalid request."}, 400)
        except OSError:
            return self.json({"error": "Could not update the local journal."}, 500)
        return self.json(self.server.desk.state())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data", type=Path, default=ROOT / "data" / "journal.json")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.desk = Desk(args.data)
        print(f"Opening Bell  ·  http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
