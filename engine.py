"""Opening-range rules shared by live processing and today's catch-up."""
from datetime import datetime, timezone, timedelta
from math import floor, isfinite

IST = timezone(timedelta(hours=5, minutes=30))
MINUTE = 60_000
END = 375
SQUARE_OFF = 360  # 15:15 IST, measured from the 09:15 market open
DEFAULT_RULES = {"range_minutes": 15, "tp_bps": 60, "sl_bps": 30}
STOP_BPS = (30, 35, 40, 45, 50)
ENTRY_RULE = "next_candle_open"
BREAKOUT_OFFSETS = (3, 6, 9)
BODY_RULE = "body_close"
WICK_RULE = "wick"
TAKE_PROFIT = .006
LEVERAGE = 5


def session_open(day):
    return int(datetime.fromisoformat(day + "T09:15:00+05:30").timestamp() * 1000)


def candles(raw, start, until):
    """Map valid, same-session INDstocks candles by opening minute."""
    result = {}
    for bar in raw:
        try:
            ts = int(bar["ts"]) * 1000
            minute, offset = divmod(ts - start, MINUTE)
            if offset or not 0 <= minute < END or ts >= until:
                continue
            o, h, low, c = (float(bar[key]) for key in ("o", "h", "l", "c"))
            if not all(isfinite(p) and p > 0 for p in (o, h, low, c)):
                continue
            if not low <= min(o, c) <= max(o, c) <= h:
                continue
            v = max(0, int(bar.get("v") or 0))
        except (KeyError, ValueError, TypeError, OverflowError):
            continue
        result[minute] = {"minute": minute, "o": o, "h": h, "l": low, "c": c, "v": v}
    return result


def quantity(price):
    if price <= 0 or price > 2000:
        return 0
    if price > 1250:
        return LEVERAGE
    margin_budget = 2000 if price < 800 else 2500
    return floor(margin_budget * LEVERAGE / price)


def confirm_rules(body):
    rules = body.get("rules")
    if body.get("confirmed") is not True or not isinstance(rules, dict):
        raise ValueError("Confirm the opening range, take profit and stop loss first.")
    if any(type(rules.get(key)) is not int for key in DEFAULT_RULES):
        raise ValueError("Enter valid opening range, TP and SL settings.")
    if (rules["range_minutes"] not in (15, 30) or rules["sl_bps"] not in STOP_BPS
            or not 1 <= rules["tp_bps"] <= 9999):
        raise ValueError("Choose a supported opening range and SL, and enter a TP from 0.01% to 99.99%.")
    return {key: rules[key] for key in DEFAULT_RULES}


def exit_levels(price, direction, rules):
    return (round(price * (1 + direction * rules["tp_bps"] / 10_000), 4),
            round(price * (1 - direction * rules["sl_bps"] / 10_000), 4))


def entry_slots(rules):
    return tuple(rules["range_minutes"] + offset for offset in BREAKOUT_OFFSETS)


def scan(symbol, bars, completed, rule=BODY_RULE, rules=DEFAULT_RULES):
    row = {"symbol": symbol, "status": "Awaiting opening range"}
    opening_end = rules["range_minutes"]
    if completed < opening_end:
        return row
    opening = [bars.get(i) for i in range(opening_end)]
    if any(bar is None for bar in opening):
        return dict(row, status="Opening data incomplete")
    high = max(bar["h"] for bar in opening)
    low = min(bar["l"] for bar in opening)
    row.update(high=high, low=low, opening_green=opening[-1]["c"] > opening[0]["o"], status="Watching for break")
    for check in entry_slots(rules):
        if completed < check:
            return row
        group = [bars.get(i) for i in range(check - 3, check)]
        if any(bar is None for bar in group):
            return dict(row, status="Breakout data incomplete")
        close = group[-1]["c"]
        if rule == WICK_RULE:
            up = max(bar["h"] for bar in group) > high
            down = min(bar["l"] for bar in group) < low
        else:
            up, down = close > high, close < low
        if up and down:
            return dict(row, status="Two-sided break • skipped", breakout=check,
                        volume=sum(bar["v"] for bar in group))
        if up or down:
            direction = 1 if up else -1
            row.update(side="Long" if up else "Short", breakout=check, entry_minute=check,
                       volume=sum(bar["v"] for bar in group), signal_close=close, signal_rule=rule, rules=rules,
                       status="Awaiting entry candle")
            entry = bars.get(check)
            if entry is None:
                if completed > check:
                    row["status"] = "Entry candle missing"
                return row
            price = entry["o"]
            row["entry"] = price
            qty = quantity(price)
            if not qty:
                return dict(row, status="Above ₹2,000 • skipped")
            notional = qty * price
            target, stop = exit_levels(price, direction, rules)
            return dict(row, quantity=qty, notional=notional, margin=notional / LEVERAGE,
                        target=target, stop=stop, status="Qualified")
    return dict(row, status="No breakout")


def start_trade(row, code, mode):
    trade = {key: row[key] for key in (
        "symbol", "side", "breakout", "entry_minute", "entry", "quantity", "target", "stop", "notional", "margin"
    )}
    return dict(trade, code=code, mode=mode, signal_rule=row.get("signal_rule"), rules=row.get("rules", DEFAULT_RULES),
                marks=[], pnl=0.0, next_minute=row["entry_minute"], status="Open")


def advance(trade, bars, completed):
    if trade["status"] != "Open":
        return
    long = trade["side"] == "Long"
    target, stop = trade["target"], trade["stop"]
    for minute in range(trade["next_minute"], min(completed, SQUARE_OFF)):
        bar = bars.get(minute)
        if bar is None:
            break
        o, high, low, c = (bar[key] for key in ("o", "h", "l", "c"))
        stop_gap = o <= stop if long else o >= stop
        target_gap = o >= target if long else o <= target
        stop_hit = low <= stop if long else high >= stop
        target_hit = high >= target if long else low <= target
        reason, price, event = None, c, minute + 1
        if stop_gap:
            reason, price, event = "Stop loss", o, minute
        elif target_gap:
            reason, price, event = "Take profit", target, minute
        elif stop_hit:
            reason, price = "Stop loss", stop
        elif target_hit:
            reason, price = "Take profit", target
        elif minute == SQUARE_OFF - 1:
            reason = "15:15 square-off"
        trade["pnl"] = round((price - trade["entry"]) * trade["quantity"] * (1 if long else -1), 2)
        trade["marks"].append([event, trade["pnl"]])
        trade.update(next_minute=minute + 1, last_price=price)
        if reason:
            trade.update(status=reason, exit=price, exit_minute=event)
            break


def settle_cutoff(trade, bars):
    """Close remaining paper positions at the cutoff, including during a feed gap."""
    if trade["status"] != "Open":
        return False
    advance(trade, bars, SQUARE_OFF)
    if trade["status"] != "Open":
        return True
    latest = max((minute for minute in bars if trade["entry_minute"] <= minute < SQUARE_OFF), default=-1)
    side = 1 if trade["side"] == "Long" else -1
    marks = [mark for mark in trade["marks"] if mark[0] <= SQUARE_OFF]
    mark_minute, mark_pnl = marks[-1] if marks else (0, 0.0)
    price = trade["entry"]
    if latest >= 0 and latest + 1 >= mark_minute:
        price = bars[latest]["c"]
    elif marks:
        price = (trade.get("last_price", price) if trade["next_minute"] <= SQUARE_OFF
                 else round(price + side * mark_pnl / trade["quantity"], 4))
    pnl = round((price - trade["entry"]) * trade["quantity"] * side, 2)
    trade["marks"] = [*marks, [SQUARE_OFF, pnl]]
    trade.update(status="15:15 square-off • estimated", exit_minute=SQUARE_OFF, exit=price, pnl=pnl,
                 last_price=price, next_minute=SQUARE_OFF)
    return True


def metrics(trades):
    trades = list(trades)
    opened = [trade for trade in trades if trade["status"] == "Open"]
    closed = [trade for trade in trades if trade["status"] != "Open"]
    changes, margin_changes = {}, {}
    for trade in trades:
        entry = trade["entry_minute"]
        margin_changes[entry] = margin_changes.get(entry, 0) + trade["margin"]
        if "exit_minute" in trade:
            exit_at = trade["exit_minute"]
            margin_changes[exit_at] = margin_changes.get(exit_at, 0) - trade["margin"]
        previous = 0
        for minute, pnl in trade["marks"]:
            changes[minute] = changes.get(minute, 0) + pnl - previous
            previous = pnl
    pnl = running_margin = peak = 0
    chart = [[0, 0]]
    for minute, delta in sorted(changes.items()):
        pnl += delta
        chart.append([minute, round(pnl, 2)])
    for _, delta in sorted(margin_changes.items()):
        running_margin += delta
        peak = max(running_margin, peak)
    return {
        "pnl": round(sum(trade["pnl"] for trade in trades), 2),
        "realized": round(sum(trade["pnl"] for trade in closed), 2),
        "trades": len(trades), "closed": len(closed), "open": len(opened),
        "wins": sum(trade["pnl"] > 0 for trade in closed),
        "margin": round(sum(trade["margin"] for trade in opened), 2),
        "invested": round(sum(trade["margin"] for trade in trades), 2),
        "peak": round(peak, 2), "chart": chart,
    }
