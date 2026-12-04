"use strict";

const groupNames = ["NIFTY 50", "NIFTY 100", "NIFTY 200"];
const COLORS = ["#80ed91", "#75c7ff", "#efb274", "#d4a6ff"];
const watchList = new Set();
let frozenOrder = [];
let ticketMode;
let ticketSetup;
let comparing = false;
const percentText = (value) => value == null ? "—" : value.toFixed(2) + "%";
const net = (trade) => trade.net ?? trade.pnl;
const allTrades = () => [
  ...Object.entries(state.trade_history ?? {}).flatMap(([day, trades]) => trades.map(t => ({...t, day}))),
  ...state.trades.map(t => ({...t, day: state.day}))
];
window.journalRangeTrades = () => allTrades().filter(t => selection.from <= t.day && t.day <= selection.to);

function tradeTime(trade, type) {
  if (trade[type + "_at"]) return clockFormat.format(trade[type + "_at"]);
  return minuteLabel(trade[type + "_minute"]);
}

window.deskTradeTime = tradeTime;
window.journalTradeLink = (trade) => '<button type="button" class="symbol-button" data-trade="' +
  escapeHTML(trade.symbol) + '" data-day="' + escapeHTML(trade.day ?? state.day) + '">' +
  escapeHTML(trade.symbol) + ' <span aria-hidden="true">↗</span></button>';

function actionButton(kind, value, label) {
  return '<button type="button" data-desk="' + kind + '" data-value="' + escapeHTML(value) + '">' + label + '</button>';
}

let feeTarget = null;
let performanceToday = false;
let autoCatchDay = "";

function feeCell(trade, scope = "paper", day = trade.day ?? state.day) {
  const key = scope === "lab" ? trade.id : trade.symbol;
  return ["", "", '<button type="button" class="fee-inline" data-fee-scope="' + scope +
    '" data-fee-day="' + escapeHTML(day) + '" data-fee-key="' + escapeHTML(key) +
    '" title="Edit charges for ' + escapeHTML(trade.symbol) + '">' + price(trade.fees) + '</button>'];
}
window.feeCell = feeCell;

function openFeeEditor(target) {
  const {scope, day, key} = target;
  const trade = scope === "paper" ? allTrades().find(t => t.day === day && t.symbol === key)
    : scope === "lab" ? state.lab?.find(t => t.id === key)
    : scope === "replay" ? state.replay?.groups?.flatMap(g => g.trades).find(t => t.symbol === key) : null;
  if (scope !== "default" && !trade) return notice("This trade is unavailable.", true);
  const amount = scope === "default" ? state.fee_default : trade.fee_override ?? trade.fees;
  feeTarget = target;
  $("fee-title").textContent = scope === "default" ? "Default charges per fill" : "Charges · " + trade.symbol;
  $("fee-help").textContent = scope === "default" ?
    "Set ₹0 for zero charges. A custom default applies to existing and future fills without an override." :
    "Enter the total for this trade. It stays fixed if the trade is still open and later exits.";
  $("fee-reset-label").textContent = scope === "default" ? "Use itemized charges" : "Use the default calculation";
  $("fee-reset").checked = scope === "default" && amount == null;
  $("fee-amount").value = amount ?? "";
  $("fee-amount").disabled = $("fee-reset").checked;
  $("fee-dialog").showModal();
}

window.paperRowActions = (trade) => (trade.day && trade.day !== state.day ? "" :
  trade.status === "Open" ? actionButton("manual_exit", trade.symbol, "Exit") : "");

function summary(trades) {
  const closed = trades.filter(t => t.status !== "Open");
  const winning = closed.filter(t => net(t) > 0);
  const losing = closed.filter(t => net(t) < 0);
  const total = closed.reduce((sum, t) => sum + net(t), 0);
  const margin = closed.reduce((sum, t) => sum + invested(t), 0);
  return {wins: winning.length, losses: losing.length, total,
    profit: winning.reduce((sum, t) => sum + net(t), 0),
    loss: losing.reduce((sum, t) => sum + net(t), 0),
    fees: trades.reduce((sum, t) => sum + (t.fees ?? 0), 0),
    rate: closed.length ? winning.length * 100 / closed.length : null,
    returns: margin ? total * 100 / margin : null
  };
}

function lineChart(id, title, series, caption = "", format = percentText) {
  const active = series.filter(line => line.points.length);
  const keys = [...new Set(active.flatMap(line => line.points.map(([key]) => key)))].sort((a, b) =>
    typeof a === "number" ? a - b : a.localeCompare(b));
  const points = active.flatMap(line => line.points.map(([, value]) => value));
  let content = "<p class='muted'>" + escapeHTML(caption || "Waiting for data.") + "</p>";
  if (points.length) {
    const low = Math.min(0, ...points);
    const high = Math.max(0, ...points);
    const positions = new Map(keys.map((key, index) => [key, 45 + index * 523 / Math.max(1, keys.length - 1)]));
    const y = (v) => 145 - (v - low) / (high - low || 1) * 127;
    const grid = [];
    for (let step = 0; step <= 4; step++) {
      const value = low + (high - low || 1) * step / 4;
      if (value > high && low === high && step) continue;
      grid.push('<path d="M45 ' + y(value) + 'H568" stroke="#354036"/><text x="42" y="' + (y(value) + 3) +
        '" text-anchor="end">' + escapeHTML(format(value)) + '</text>');
    }
    const traces = active.map((line) => {
      const coords = line.points.map(([key, value]) => [positions.get(key), y(value)]);
      const circles = line.points.map(([key, value], index) => '<circle cx="' + coords[index][0] + '" cy="' +
        coords[index][1] + '" r="' + (coords.length > 40 ? 1.4 : 3) + '" fill="' + line.color + '"><title>' +
        escapeHTML(line.name + " · " + (typeof key === "number" ? minuteLabel(key) : key) + " · " +
        format(value) + (line.counts?.get(key) ? " · " + line.counts.get(key) + " trades" : "")) + '</title></circle>');
      return '<polyline points="' + coords.map(pair => pair.join(",")).join(" ") +
        '" stroke="' + line.color + '" stroke-width="2" fill="none"/>' + circles.join("");
    }).join("");
    const xLabels = [...new Set([0, Math.floor((keys.length - 1) / 2), keys.length - 1])].map(index => {
      const key = keys[index];
      return '<text x="' + positions.get(key) + '" y="164" text-anchor="' +
        (index === 0 ? "start" : index === keys.length - 1 ? "end" : "middle") + '">' +
        escapeHTML(typeof key === "number" ? minuteLabel(key) : key) + '</text>';
    }).join("");
    content = '<svg viewBox="0 0 575 174" role="img" aria-label="' + escapeHTML(title) +
      '" font-size="11" fill="#abb7ac">' + grid.join("") + traces + xLabels + '</svg><div class="chart-key">' +
      active.map(line => '<span><b style="color:' + line.color + '">●</b> ' + escapeHTML(line.name) + '</span>').join("") +
      '</div><p class="chart-caption">' + escapeHTML(caption) + '</p>';
  }
  htmlIfChanged(id, '<div class="mini-chart"><h2>' + escapeHTML(title) + '</h2>' + content + '</div>');
}

function htmlIfChanged(id, html) {
  const node = $(id);
  if (node.dataset.rendered !== html) {
    node.dataset.rendered = html;
    node.innerHTML = html;
  }
}

function renderMarket(id) {
  const indices = state.market_indices || {};
  htmlIfChanged(id, ["NIFTY 50", "SENSEX"].map(name => {
    const quote = indices[name];
    const value = quote?.price;
    const change = quote?.previous && value ? (value / quote.previous - 1) * 100 : null;
    const time = quote && value != null ? clockFormat.format(quote.received) + " IST" : "";
    const status = !value ? (state.quote_session ? "Awaiting LTP" : "Outside live session") :
      (!state.feed || !state.quote_session || Date.now() - quote.received > 90000 ? "Last quote" : "Live");
    return '<div class="market-quote"><strong>' + name + '</strong><span>' + plain(value) + '</span><span class="' +
      sign(change) + '">' + percentText(change) + '</span><small>' + status + (time ? " · " + time : "") + '</small></div>';
  }).join(""));
}

function overviewAnalysis() {
  renderMarket("overview-market");
  const list = state.trades;
  const stats = summary(list);
  const metrics = [
    ["Winning trades", stats.wins, price(stats.profit) + " net"],
    ["Losing trades", stats.losses, price(stats.loss) + " net"],
    ["Total charges", price(stats.fees), "Executed paper fills", true],
    ["Net realized P&L", price(stats.total), price(list.filter(t => t.status === "Open")
      .reduce((sum, t) => sum + net(t), 0)) + " open after entry charges"]
  ];
  htmlIfChanged("overview-costs", metrics.map(([label, value, detail, editable]) =>
    '<article class="card metric"><span>' + escapeHTML(label) + '</span><strong>' +
    (editable ? '<a href="#charges?date=' + state.day + '" title="Review and edit charges">' + escapeHTML(value) + ' ✎</a>' : escapeHTML(value)) +
    '</strong><small>' + escapeHTML(detail) + '</small></article>').join(""));
  const daily = Map.groupBy ? Map.groupBy(allTrades(), t => t.day) :
    allTrades().reduce((map, t) => map.set(t.day, [...(map.get(t.day) || []), t]), new Map());
  const dates = [...daily.keys()].sort().filter(day => summary(daily.get(day)).rate != null);
  const counts = new Map(dates.map(day => [day, daily.get(day).filter(t => t.status !== "Open").length]));
  lineChart("win-trend", "Daily win rate", [{name: "Net win rate", color: COLORS[0], counts,
    points: dates.map(day => [day, summary(daily.get(day)).rate])}], "Based on closed paper trades after charges.");
  const close = {...state.benchmark_history};
  const current = state.market_indices?.["NIFTY 50"];
  if (current?.bars?.length) close[state.day] = current.bars.at(-1).c;
  const profile = state.performance ?? {};
  const first = dates.find(day => day >= (profile.start ?? ""));
  const prior = Object.keys(close).sort().filter(day => day < first).at(-1);
  if (!prior || !profile.capital) {
    lineChart("benchmark-chart", "Strategy return vs Nifty 50", [],
      "Set paper starting capital and enable the feed to load the Nifty 50 comparison.");
    return;
  }
  const strategy = [[prior, 0]];
  const benchmark = [[prior, 0]];
  let growth = 1;
  let balance = profile.capital;
  const timeline = [...new Set([...dates.filter(day => day >= profile.start), ...Object.keys(close).filter(day => day >= first),
    ...(profile.flows ?? []).map(flow => flow.day)])].sort();
  for (const day of timeline) {
    const recorded = daily.get(day);
    balance += (profile.flows ?? []).filter(f => f.day === day).reduce((sum, f) => sum + f.amount, 0);
    const pnl = recorded ? summary(recorded).total : 0;
    if (balance <= 0 || balance + pnl <= 0) break;
    growth *= (balance + pnl) / balance;
    if (!Number.isFinite(growth)) break;
    balance += pnl;
    if (day >= first) strategy.push([day, (growth - 1) * 100]);
    if (close[day] && day >= first) benchmark.push([day, (close[day] / close[prior] - 1) * 100]);
  }
  lineChart("benchmark-chart", "Strategy return vs Nifty 50", [
    {name: "Net strategy", color: COLORS[0], points: strategy},
    {name: "Nifty 50", color: COLORS[1], points: benchmark}
  ], "Paper return adjusts for dated cash flows. Older sessions without trade details are excluded from net strategy return.");
}

const feeCategories = ["Brokerage", "STT", "Exchange", "SEBI", "Stamp duty", "IPFT", "GST", "Custom"];
window.feeColumns = () => feeCategories.map(label => label + " (₹)");
window.feeAmounts = trade => feeCategories.map(label => price(trade.charges?.[label]));
const feeRateLabel = (value, unit) => unit === "₹" ? price(value) :
  value.toLocaleString("en-IN", {maximumFractionDigits: 10}) + "%";
window.feeDetailRows = trade => feeCategories.map(label => {
  const field = state.fee_fields?.find(([, name]) => name === label);
  const suffix = field && state.fee_rates?.[field[0]] != null && trade.charges?.[label] != null ?
    " · " + feeRateLabel(state.fee_rates[field[0]], field[2]) + " of " + field[3].toLowerCase() : "";
  return [label + suffix, price(trade.charges?.[label])];
});

function renderFeeRates() {
  const fields = state.fee_fields ?? [];
  const rates = state.fee_rates ?? {};
  const controls = fields.map(([key, label, unit, basis]) => [
    label,
    ["", "", '<input type="number" required min="0" max="' + (unit === "%" ? 100 : 1000000) +
      '" step="' + (unit === "%" ? "any" : "0.01") + '" aria-label="' + escapeHTML(label + " (" + unit + ")") +
      '" name="' + escapeHTML(key) + '" value="' + escapeHTML(rates[key]) + '">'],
    unit, basis
  ]);
  table("fee-rates-table", ["Category", "Rate", "Unit", "Applied to"], controls, "Restart the dashboard server to edit category rates.");
}

function renderCharges() {
  const input = $("charges-day");
  input.max = state.day;
  if (!input.value) input.value = state.day;
  const trades = allTrades().filter(t => t.day === input.value);
  renderFeeRates();
  $("charges-total").textContent = price(summary(trades).fees) + " total charges";
  $("fee-basis").textContent = state.fee_default == null ? "Default: itemized charges using the rates above." :
    "Default: " + price(state.fee_default) + " per executed fill.";
  table("charges-table", ["Stock", ...window.feeColumns(), "Total (₹)", "Gross P&L", "Net P&L"],
    trades.map(t => [t.symbol, ...window.feeAmounts(t), feeCell(t), price(t.pnl), price(net(t))]),
    "No trade-level charges for this session");
}

window.openingBellQuoteAge = quote => Math.max(0, Date.now() - (quote.timestamp ?? quote.received));

function watchDirection(row, filter) {
  if (filter !== "Auto") return filter;
  if (row.side) return row.side;
  const long = Math.abs(gapFor(row, "Long") ?? Infinity);
  const short = Math.abs(gapFor(row, "Short") ?? Infinity);
  return short < long ? "Short" : "Long";
}

function gapFor(row, side) {
  const value = state.quotes?.[row.symbol];
  const level = side === "Long" ? row.high : row.low;
  return value?.price && level && state.feed && state.quote_session && window.openingBellQuoteAge(value) < 2000 ?
    (side === "Long" ? level - value.price : value.price - level) / level * 100 : null;
}

function renderWatch() {
  const filter = $("watch-side").value;
  const sideFor = row => watchDirection(row, filter);
  const symbol = $("watch-search").value.trim().toUpperCase();
  const group = $("watch-universe").value;
  const members = state.membership?.[group] || [];
  const max = Number($("watch-price").value) || Infinity;
  const maxGap = $("watch-gap").value === "" ? Infinity : Number($("watch-gap").value);
  const sort = $("watch-sort").value;
  const rows = state.scanner.filter(r => r.high != null &&
    r.symbol.includes(symbol) && (!group || members.includes(r.symbol)) &&
    (max === Infinity || (state.quotes?.[r.symbol]?.price ?? Infinity) <= max) &&
    (maxGap === Infinity || Math.abs(gapFor(r, sideFor(r)) ?? Infinity) <= maxGap));
  const sorting = {
    gap: (a, b) => Math.abs(gapFor(a, sideFor(a)) ?? Infinity) - Math.abs(gapFor(b, sideFor(b)) ?? Infinity),
    price: (a, b) => (state.quotes?.[a.symbol]?.price ?? Infinity) - (state.quotes?.[b.symbol]?.price ?? Infinity),
    symbol: (a, b) => a.symbol.localeCompare(b.symbol)
  };
  rows.sort((a, b) => {
    if ($("watch-freeze").checked) {
      const rank = (r) => frozenOrder.indexOf(r.symbol) < 0 ? Infinity : frozenOrder.indexOf(r.symbol);
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
    }
    return sorting[sort](a, b) || a.symbol.localeCompare(b.symbol);
  });
  if (!$("watch-freeze").checked) frozenOrder = rows.map(r => r.symbol);
  const clock = clockFormat.format(new Date());
  const close = minuteLabel(currentRules().range_minutes);
  const firstCheck = minuteLabel(entrySlots()[0] - 1);
  const finalCheck = minuteLabel(entrySlots().at(-1) - 1);
  $("watch-state").textContent = clock < close ? "Waiting for the " + close + " IST opening range." :
    clock < firstCheck ? "First breakout window · " + close + "–" + firstCheck + " IST" :
    clock < finalCheck ? "Monitoring the remaining breakout windows through " + finalCheck + " IST." :
    "Opening-range breakout windows ended at " + finalCheck + " IST.";
  table("watch-table", ["Watchlist", "Stock", "LTP", "Quote age", "Breakout level", "Gap %", "Status", "Paper entry"],
    rows.map(r => {
      const side = sideFor(r);
      const gap = gapFor(r, side);
      const quote = state.quotes?.[r.symbol];
      const age = quote ? Math.floor(window.openingBellQuoteAge(quote) / 1000) + "s" : "—";
      const confirmed = r.side === side && r.breakout != null;
      const checked = watchList.has(r.symbol) ? " checked" : "";
      return [["", "", '<input type="checkbox" aria-label="Shortlist ' + escapeHTML(r.symbol) + '" data-watch="' +
        escapeHTML(r.symbol) + '"' + checked + '>'], r.symbol, price(quote?.price), age,
      price(side === "Long" ? r.high : r.low), percentText(gap),
      confirmed ? "Signal Confirmed · " + r.status : gap == null ? "Waiting for fresh LTP · " + r.status :
        r.status !== "Watching for break" ? r.status : gap < 0 ? side + " level crossed · awaiting close" : "Approaching " + side,
      ["", "", actionButton("manual_enter", r.symbol, "Enter")]];
    }), group && !members.length ? "Waiting for index membership" : "No stocks match the breakout watch filters");
}

function performanceGroups(trades) {
  const names = [...groupNames, "NIFTY 500"];
  for (const name of ["Custom", "Manual", "Unrecorded group"]) {
    if (trades.some(t => (t.universe ?? "Unrecorded group") === name)) names.push(name);
  }
  return names.map(name => ({name, trades: trades.filter(t => (t.universe ?? "Unrecorded group") === name)}));
}

const comparisonColumns = ["Group", "Trades", "Wins", "Losses", "Profit", "Loss", "Charges", "Net P&L", "Return on margin", "Win rate"];
function comparisonRows(groups) {
  return groups.map(({name, trades}) => {
    const s = summary(trades);
    return [name, trades.length, s.wins, s.losses, price(s.profit), price(s.loss), price(s.fees),
      [price(s.total), sign(s.total)], percentText(s.returns), percentText(s.rate)];
  });
}

function detailRows(groups, scope = "paper", editable = true) {
  return groups.flatMap(group => group.trades.map(t => [group.name, t.day ?? group.day, t.symbol, t.side,
    tradeTime(t, "entry"), price(t.entry), t.quantity, price(t.target), price(t.stop), tradeTime(t, "exit"),
    price(t.exit), price(t.pnl), editable ? feeCell(t, scope, t.day ?? group.day) : price(t.fees), [price(net(t)), sign(net(t))], t.status]));
}
const detailHeaders = ["Group", "Date", "Stock", "Side", "Entry IST", "Entry", "Qty", "TP", "SL", "Exit IST", "Exit", "Gross P&L", "Charges", "Net P&L", "Status"];

function dateBenchmark(day) {
  const closes = state.benchmark_history ?? {};
  const previousDay = Object.keys(closes).filter(key => key < day).sort().at(-1);
  const quote = day === state.day ? state.market_indices?.["NIFTY 50"] : null;
  const previous = quote?.previous ?? closes[previousDay];
  const current = quote?.bars?.at(-1)?.c ?? quote?.price ?? closes[day];
  return previous && current ? (current / previous - 1) * 100 : null;
}

function lastReplayDay() {
  const now = new Date();
  let day = new Date(Date.parse(state.day));
  if (clockFormat.format(now) < "15:15:00") day.setUTCDate(day.getUTCDate() - 1);
  while (day.getUTCDay() === 0 || day.getUTCDay() === 6) day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

function renderUniverseComparison(byDay) {
  const input = $("performance-group-day");
  input.max = state.day;
  const history = state.replay_group_daily ?? {};
  if (!input.value && online) {
    const available = [...new Set([...Object.keys(history), ...byDay.keys()])].sort();
    input.value = available.at(-1) ?? lastReplayDay();
  }
  const day = input.value;
  const selected = new Date(day + "T00:00:00Z");
  const valid = Boolean(day && day <= lastReplayDay() && selected.getUTCDay() % 6 !== 0);
  const replay = state.replay ?? {};
  const pending = replay.running === true;
  const groups = history[day] ?? (byDay.get(day) ? performanceGroups(byDay.get(day)).filter(g => g.trades.length)
    .map(group => {
      const totals = summary(group.trades);
      return {name: group.name, count: group.trades.length, wins: totals.wins, losses: totals.losses,
        net: totals.total, return: totals.returns, charges: totals.fees, win_rate: totals.rate};
    }) : []);
  $("run-performance-comparison").disabled = !online || !state.verified || !valid || pending || Boolean(awaiting);
  $("performance-group-status").textContent = pending ? (replay.message || "Running group comparison…") :
    groups.length ? (history[day] ? (state.replay_rules?.[day] === "body_close" ? "Body-close replay for " : "Saved wick-rule replay for ") + day + (state.replay_settings?.[day] ? " · " + rulesLabel(state.replay_settings[day]) : "") : "Recorded paper groups for " + day) :
    replay.day === day && replay.message ? replay.message :
    !state.verified ? "Verify your token in Market Feed to compare a completed session." :
    !valid ? "Choose a completed weekday session to run the comparison." :
    "Run a comparison to load Nifty 50, 100, 200 and 500 for this date.";

  const max = Math.max(.001, ...groups.map(group => Math.abs(group.return ?? 0)));
  const bars = groups.map(group => {
    const rate = group.return;
    return '<div class="comparison-bar"><strong>' + escapeHTML(group.name) + '</strong><span class="comparison-track">' +
      (rate == null ? "" : '<span class="value-bar' + (rate < 0 ? ' loss' : '') + '" style="width:' +
        Math.round(Math.abs(rate) / max * 100) + '%"></span>') +
      '</span><span class="' + sign(rate) + '">' + percentText(rate) + '</span></div>';
  }).join("");
  htmlIfChanged("performance-group-chart", bars ?
    '<div class="comparison-bars"><p class="chart-caption">Net return on margin</p>' + bars + '</div>' : "");
  $("performance-group-table").hidden = !groups.length;
  table("performance-group-table", ["Group", "Trades", "Wins", "Losses", "Charges", "Net P&L", "Return on margin", "Win rate", "Missing symbols"],
    groups.map(group => [group.name, group.count, group.wins, group.losses, price(group.charges),
      [price(group.net), sign(group.net)], percentText(group.return),
      percentText(group.win_rate ?? null), group.missing ?? "—"]), "No group results yet");
  renderRuleComparison("performance-rule-table", day);
}

function renderRuleComparison(id, day) {
  const previous = state.replay_baseline?.[day] ?? [];
  const current = state.replay_body?.[day] ?? state.replay_group_daily?.[day] ?? [];
  $(id).hidden = !previous.length;
  if (!previous.length) return;
  const rows = previous.flatMap(wick => {
    const body = current.find(group => group.name === wick.name);
    if (!body) return [];
    return [[body.name, wick.count, body.count, body.count - wick.count, percentText(wick.win_rate),
      percentText(body.win_rate), price(wick.net), price(body.net), price(body.net - wick.net)]];
  });
  table(id, ["Rule comparison", "Wick trades", "Body-close trades", "Change", "Wick win rate", "Body-close win rate",
    "Wick net", "Body-close net", "Net difference"], rows, "No matched replay groups");
}

function performancePeriod(day, period) {
  if (period === "day") return day;
  const date = new Date(day + "T00:00:00Z");
  const dayOfMonth = date.getUTCDate();
  if (period === "month") return day.slice(0, 7);
  if (period === "month-day") return day.slice(-2);
  if (period === "month-week") return "Week " + Math.ceil(dayOfMonth / 7);
  if (period === "weekday") {
    const weekdays = ["7 Sun", "1 Mon", "2 Tue", "3 Wed", "4 Thu", "5 Fri", "6 Sat"];
    return weekdays[date.getUTCDay()];
  }
  date.setUTCDate(dayOfMonth - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function renderPerformancePatterns(trades) {
  const period = $("performance-period").value || "day";
  const groups = new Map();
  for (const trade of trades) {
    if (trade.status === "Open") continue;
    const key = performancePeriod(trade.day, period);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(trade);
  }
  const points = [...groups].sort(([left], [right]) => left.localeCompare(right))
    .map(([key, list]) => ({key, count: list.length, ...summary(list)}));
  const counts = new Map(points.map(({key, count}) => [key, count]));
  lineChart("performance-win-chart", "Win rate", [{name: "Win rate", color: COLORS[0], counts,
    points: points.map(row => [row.key, row.rate])}], "Wins divided by closed trades in each period.");
  lineChart("performance-profit-chart", "Net P&L", [{name: "Net P&L", color: COLORS[1], counts,
    points: points.map(row => [row.key, row.total])}], "Profit and loss after charges.", price);
  table("performance-pattern-table", ["Period", "Closed trades", "Wins", "Losses", "Win rate", "Net P&L"],
    points.map(row => [row.key, row.count, row.wins, row.losses, percentText(row.rate), [price(row.total), sign(row.total)]]),
    "No closed paper trades in this view");
}

function renderGroupPerformance() {
  const all = allTrades();
  const byDay = new Map();
  for (const trade of all) {
    if (!byDay.has(trade.day)) byDay.set(trade.day, []);
    byDay.get(trade.day).push(trade);
  }
  const today = byDay.get(state.day) ?? [];
  const recorded = Object.keys(state.calendar).sort();
  const dates = performanceToday ? [state.day] : recorded;
  const daily = dates.map(day => ({day, trades: byDay.get(day) ?? [], benchmark: dateBenchmark(day)}));
  $("performance-history").hidden = !performanceToday;
  $("performance-summary-heading").textContent = performanceToday ? "Today’s performance" : "Daily performance";
  renderUniverseComparison(byDay);
  renderPerformancePatterns(performanceToday ? today : all);
  $("group-note").textContent = performanceToday && !today.length && !recorded.includes(state.day) ?
    "Today has no recorded paper session. Completed Catch-Up trades appear here automatically." :
    "Returns use deployed margin on closed paper trades. Nifty 50 shows change from the previous close.";
  const columns = ["Session", "Trades", "Wins", "Losses", "Charges (₹)", "Net realized P&L (₹)", "Return on margin", "Win rate", "Nifty 50"];
  table("group-table", columns, daily.map(({day, trades, benchmark}) => {
    const stats = summary(trades);
    const known = Boolean(trades.length || state.calendar[day] === 0);
    const pnl = known ? stats.total : state.calendar[day];
    return [day, known ? trades.length : "—", known ? stats.wins : "—", known ? stats.losses : "—",
      price(known ? stats.fees : null), [price(pnl), sign(pnl)], percentText(stats.returns),
      percentText(stats.rate), percentText(benchmark)];
  }), "No recorded paper sessions");
  if (performanceToday) {
    const chart = today.length ? state.metrics.chart : [];
    lineChart("performance-comparison", "Today’s net paper P&L", [{name: "Paper P&L", color: COLORS[0], points: chart}],
      "Live and Catch-Up sessions appear here after they are recorded.", price);
    return;
  }
  const series = [
    {name: "Paper return on margin", color: COLORS[0], points: daily.flatMap(({day, trades}) => {
      const rate = summary(trades).returns;
      return rate == null ? [] : [[day, rate]];
    })},
    {name: "Nifty 50 benchmark", color: COLORS[1], points: daily.filter(row => row.benchmark != null).map(row => [row.day, row.benchmark])},
  ];
  lineChart("performance-comparison", "Daily paper return vs Nifty 50", series,
    "Includes days recorded live or through Catch-Up.");
}

const catchMessage = {
  ready: "Today’s Catch-Up is available.",
  running: "Catching up today. Results will appear in Overview, Performance, and Trade Journal.",
  live: "Today’s live paper session is in the Trade Journal.",
  complete: "Today’s Catch-Up is in the Trade Journal.",
  waiting: "Today’s Catch-Up opens after 15:15 IST.",
  no_session: "No regular session today.",
  token: "Verify your token in Market Feed to catch up today."
};

function renderCatchToday() {
  const status = state.catch_today;
  const message = status === "ready" && state.error && autoCatchDay === state.day ? state.error : catchMessage[status];
  for (const button of document.querySelectorAll(".catch")) {
    const performanceView = button.id === "performance-catch";
    button.disabled = !online || Boolean(awaiting) || (status !== "ready" &&
      !(performanceView && ["live", "complete", "running"].includes(status)));
    button.textContent = performanceView && ["live", "complete"].includes(status) ? "Today’s performance" :
      status === "running" ? "↻ Catching up today…" : "↻ Catch up today";
    if (button.id === "journal-catch" || button.id === "replay-catch") button.hidden = status === "live";
    button.title = message ?? "Restart the dashboard server to enable today’s Catch-Up.";
  }
  for (const id of ["performance-catch-status", "journal-catch-status", "replay-catch-status"]) {
    $(id).textContent = message ?? "Start the updated dashboard server for today’s Catch-Up.";
  }
  if (page === "performance" && online && !awaiting && status === "ready" && autoCatchDay !== state.day) {
    autoCatchDay = state.day;
    setTimeout(() => {
      if (page === "performance" && state.catch_today === "ready") control("catch");
      else autoCatchDay = "";
    }, 0);
  }
}

function fillSelect(id, values, placeholder) {
  const input = $(id);
  const prior = input.value;
  htmlIfChanged(id, '<option value="">' + placeholder + '</option>' + values.map(value =>
    '<option>' + escapeHTML(value) + '</option>').join(""));
  if (values.includes(prior)) input.value = prior;
}

function renderReplay() {
  const replay = state.replay ?? {};
  const day = $("replay-day");
  const beforeCutoff = clockFormat.format(new Date()) < "15:15:00";
  const yesterday = new Date(Date.parse(state.day) - 86400000).toISOString().slice(0, 10);
  day.max = beforeCutoff ? yesterday : state.day;
  if (!day.value) {
    day.value = day.max;
    while (new Date(day.value + "T00:00:00Z").getUTCDay() % 6 === 0) {
      day.value = new Date(Date.parse(day.value) - 86400000).toISOString().slice(0, 10);
    }
  }
  const recent = [];
  for (let offset = 0; offset < 30; offset++) {
    const d = new Date(Date.parse(day.max) - offset * 86400000);
    const key = d.toISOString().slice(0, 10);
    if (d.getUTCDay() % 6 !== 0 && !Object.hasOwn(state.calendar, key)) recent.push(key);
  }
  fillSelect("missed-days", recent, "Recent weekdays without paper trades");
  fillSelect("saved-replays", state.replay_dates ?? [], "Choose a saved replay");
  $("simulate").disabled = Boolean(replay.running || !state.verified || awaiting);
  const groups = replay.groups || [];
  $("compare-replay").disabled = groups.length < 2 || replay.running;
  $("compare-replay").textContent = comparing ? "Show first group" : "Compare";
  $("replay-status").textContent = (replay.day ? replay.day + " · " : "") + (replay.rules ? rulesLabel(replay.rules) + " · " : "") +
    (replay.message ?? (state.verified ? "Choose a date and one or more stock groups." : "Verify your Indstocks token in Market Feed."));
  const shown = comparing ? groups : groups.slice(0, 1);
  table("replay-table", [...comparisonColumns, "Signals", "Missing opening data", "Estimated exits"],
    comparisonRows(shown).map((row, i) => [...row, shown[i].signals,
      shown[i].missing + " / " + shown[i].size, shown[i].estimated]), "No replay results yet");
  const union = new Set(groups.flatMap(group => group.symbols));
  const shared = groups.reduce((sum, group) => sum + group.size, 0) - union.size;
  const warnings = [...new Set(shown.map(group => group.warning).filter(Boolean))];
  $("replay-overlap").textContent = [...(groups.length > 1 ?
    ["Overlap across groups: " + shared + " repeated memberships. Groups run independently."] : []), ...warnings].join(" ");
  table("replay-trades", detailHeaders, detailRows(shown.map(group => ({...group, day: replay.day})), "replay"), "No simulated trades");
  renderRuleComparison("replay-rule-table", replay.running ? null : replay.day);
}

// Direct stock links verified against INDmoney's Nifty 50 constituents and NSE labels.
const stockPages = new Map([
  ["ADANIENT","adani-enterprises-ltd"],
  ["ADANIPORTS","adani-ports-and-special-economic-zone-ltd"],
  ["APOLLOHOSP","apollo-hospitals-enterprise-ltd"],
  ["ASIANPAINT","asian-paints-ltd"],
  ["AXISBANK","axis-bank-ltd"],
  ["BAJAJ-AUTO","bajaj-auto-ltd"],
  ["BAJAJFINSV","bajaj-finserv-ltd"],
  ["BAJFINANCE","bajaj-finance-ltd"],
  ["BEL","bharat-electronics-ltd"],
  ["BHARTIARTL","bharti-airtel-ltd"],
  ["BSE","bse-ltd"],
  ["CIPLA","cipla-ltd"],
  ["COALINDIA","coal-india-ltd"],
  ["DRREDDY","dr-reddys-laboratories-ltd"],
  ["EICHERMOT","eicher-motors-ltd"],
  ["ETERNAL","eternal-ltd"],
  ["GRASIM","grasim-industries-ltd"],
  ["HCLTECH","hcl-technologies-ltd"],
  ["HDFCBANK","hdfc-bank-ltd"],
  ["HDFCLIFE","hdfc-life-insurance-company-ltd"],
  ["HINDALCO","hindalco-industries-ltd"],
  ["HINDUNILVR","hindustan-unilever-ltd"],
  ["ICICIBANK","icici-bank-ltd"],
  ["INDIGO","interglobe-aviation-ltd"],
  ["INFY","infosys-ltd"],
  ["ITC","itc-ltd"],
  ["JIOFIN","jio-financial-services-ltd"],
  ["JSWSTEEL","jsw-steel-ltd"],
  ["KOTAKBANK","kotak-mahindra-bank-ltd"],
  ["LT","larsen-and-toubro-ltd"],
  ["M&M","mahindra-and-mahindra-ltd"],
  ["MARUTI","maruti-suzuki-india-ltd"],
  ["MAXHEALTH","max-healthcare-institute-ltd"],
  ["NESTLEIND","nestle-india-ltd"],
  ["NTPC","ntpc-ltd"],
  ["ONGC","oil-and-natural-gas-corpn-ltd"],
  ["POWERGRID","power-grid-corporation-of-india-ltd"],
  ["RELIANCE","reliance-industries-ltd"],
  ["SBILIFE","sbi-life-insurance-company-ltd"],
  ["SBIN","state-bank-of-india"],
  ["SHRIRAMFIN","shriram-finance-ltd"],
  ["SUNPHARMA","sun-pharmaceutical-industries-ltd"],
  ["TATACONSUM","tata-consumer-products-ltd"],
  ["TATASTEEL","tata-steel-ltd"],
  ["TCS","tata-consultancy-services-ltd"],
  ["TECHM","tech-mahindra-ltd"],
  ["TITAN","titan-company-ltd"],
  ["TMPV","tata-motors-passenger-vehicles-ltd"],
  ["TRENT","trent-ltd"],
  ["ULTRACEMCO","ultratech-cement-ltd"]
]);
const brokerDirectory = "https://www.indmoney.com/stocks/all-stocks";

function brokerUrl(symbol) {
  const slug = stockPages.get(symbol);
  return slug ? "https://www.indmoney.com/stocks/" + slug + "-share-price" : null;
}

function brokerLink(row) {
  const symbol = escapeHTML(row.symbol);
  const url = brokerUrl(row.symbol);
  if (url) return '<a class="button" href="' + url + '" target="_blank" rel="noopener noreferrer">Open in INDstocks</a>';
  return actionButton("broker_open", symbol, "Open in INDstocks") + " " + actionButton("copy_symbol", symbol, "Copy symbol");
}

window.journalBrokerLink = brokerLink;
window.renderOpeningBellWatch = renderWatch;

const journalSlots = new Map();
window.renderJournalBrokerWindow = (slot, includesToday) => {
  const stocks = new Set();
  if (includesToday) {
    const qualifies = row => row.entry_minute === slot && (row.breakout === slot || row.breakout === slot - 1);
    state.scanner.filter(row => row.status === "Qualified" && qualifies(row)).forEach(row => stocks.add(row.symbol));
    state.trades.filter(qualifies).forEach(row => stocks.add(row.symbol));
  }
  journalSlots.set(slot, [...stocks]);
  const button = document.querySelector('[data-broker-window="' + slot + '"]');
  button.disabled = !stocks.size;
  button.textContent = stocks.size ? "Open all " + stocks.size + " qualified trades" : "Open all qualified trades";
};

async function openBrokerTabs(symbols) {
  const opened = [];
  const blocked = [];
  for (const symbol of symbols) {
    // Reserve tabs from the click before any asynchronous lookup.
    const tab = window.open("", "_blank");
    if (!tab) {
      blocked.push(symbol);
      continue;
    }
    tab.opener = null;
    const url = brokerUrl(symbol);
    if (url) {
      tab.location.replace(url);
      opened.push({symbol, tab, direct: true});
    } else if (!window.openingBellStockPages) {
      tab.location.replace("/stock-page?symbol=" + encodeURIComponent(symbol));
      opened.push({symbol, tab, direct: true});
    } else {
      tab.document.title = symbol + " · INDmoney";
      tab.document.body.textContent = "Looking up " + symbol + " in INDmoney…";
      opened.push({symbol, tab, direct: false});
    }
  }
  if (blocked.length) {
    $("broker-popup-message").textContent = "Opened " + opened.length + " of " + symbols.length +
      " tabs. Your browser blocked the rest. Open the remaining stocks individually.";
    htmlIfChanged("broker-popup-list", blocked.map(symbol => '<li><strong>' + escapeHTML(symbol) +
      '</strong> ' + brokerLink({symbol}) + '</li>').join(""));
    if (!$("broker-popup-dialog").open) $("broker-popup-dialog").showModal();
  }
  const lookup = opened.filter(item => !item.direct);
  if (!lookup.length) return;
  let links = {};
  try {
    links = await window.openingBellStockPages(lookup.map(item => item.symbol));
  } catch {
    // Leave the symbol and the manual lookup visible in each reserved tab.
  }
  for (const {tab, symbol} of lookup) {
    if (tab.closed) continue;
    const url = links?.[symbol];
    if (typeof url === "string" && /^https:\/\/www\.indmoney\.com\/stocks\/[a-z0-9-]+-share-price$/.test(url)) {
      tab.location.replace(url);
      continue;
    }
    tab.document.body.textContent = "Could not verify an INDmoney page for " + symbol + ". ";
    const link = tab.document.createElement("a");
    link.href = brokerDirectory;
    link.textContent = "Find " + symbol + " in INDmoney";
    tab.document.body.append(link);
  }
}

function renderLab() {
  const search = $("lab-search").value.trim().toUpperCase();
  const trades = state.lab || [];
  const setups = state.scanner.filter(r => r.symbol.includes(search) && r.side && r.breakout != null);
  table("lab-setups", ["Symbol", "Side", "Signal IST", "Planned entry IST", "Entry", "Qty", "Target", "Stop", "LTP", "Broker", "Record"],
    setups.map(r => {
      const direction = r.side === "Long" ? 1 : -1;
      const entry = r.entry;
      const recorded = trades.some(t => t.symbol === r.symbol && !t.exit_at);
      return [r.symbol, r.side, minuteLabel(r.breakout), minuteLabel(r.entry_minute), price(entry),
        plain(r.quantity), price(r.target ?? (entry ? entry * (1 + direction * currentRules().tp_bps / 10000) : null)),
        price(r.stop ?? (entry ? entry * (1 - direction * currentRules().sl_bps / 10000) : null)), price(state.quotes?.[r.symbol]?.price),
        ["", "", brokerLink(r)], ["", "", recorded ? "Recorded" : actionButton("lab_enter", r.symbol, "Record Trial Entry")]];
    }), "No breakout setups yet");
  table("lab-trades", ["Date", "Symbol", "Side", "Entry IST", "Entry", "Qty", "Entry value", "Target", "Stop",
    "Status", "Trigger IST", "Trigger price", "Exit IST", "Exit", "Exit value", "Gross P&L", "Charges", "Net P&L", "Holding time", "Action"],
    [...trades].reverse().map(t => [t.day, t.symbol, t.side, tradeTime(t, "entry"), price(t.entry), t.quantity,
      price(t.entry * t.quantity), price(t.target), price(t.stop), t.status, t.trigger_at ? clockFormat.format(t.trigger_at) : "—", price(t.trigger_price),
      tradeTime(t, "exit"), price(t.exit), price(t.exit == null ? null : t.exit * t.quantity),
      price(t.pnl), feeCell(t, "lab"), price(t.net), t.exit_at ? Math.floor((t.exit_at - t.entry_at) / 60000) + " min" : "—",
      ["", "", t.exit_at ? "" : actionButton("lab_exit", t.id, "Mark Exited")]]), "No recorded Lab trades");
}

function openTicket(mode, value = "") {
  ticketMode = mode;
  ticketSetup = mode === "lab_enter" ? state.scanner.find(r => r.symbol === value) :
    mode === "lab_exit" ? (state.lab || []).find(t => t.id === value) : null;
  if (mode !== "manual_enter" && !ticketSetup) return;
  $("ticket-form").reset();
  $("ticket-title").textContent = mode === "lab_enter" ? "Record trial entry" :
    mode === "lab_exit" ? "Record trial exit" : "Enter paper trade";
  $("ticket-symbol").value = ticketSetup?.symbol || value;
  $("ticket-symbol").readOnly = mode !== "manual_enter";
  $("ticket-side").value = ticketSetup?.side || state.scanner.find(r => r.symbol === value)?.side || "Long";
  $("ticket-side").disabled = mode !== "manual_enter";
  $("ticket-quantity").value = ticketSetup?.quantity || 1;
  $("ticket-quantity-label").hidden = mode === "lab_exit";
  $("ticket-side-label").hidden = mode === "lab_exit";
  const rules = ticketSetup?.rules ?? currentRules();
  $("ticket-risk").hidden = mode === "lab_exit";
  $("ticket-tp").required = mode !== "lab_exit";
  $("ticket-tp").value = rules.tp_bps / 100;
  $("ticket-sl").value = rules.sl_bps;
  $("ticket-levels").hidden = mode !== "lab_enter";
  $("ticket-exit-label").hidden = mode !== "lab_exit";
  $("ticket-save").textContent = mode === "lab_exit" ? "Save fill" : "Confirm TP and SL & enter";
  for (const field of ["entry", "target", "stop"]) {
    $("same-" + field).disabled = !ticketSetup?.entry;
    $("same-" + field).checked = Boolean(ticketSetup?.entry);
  }
  syncTicket();
  $("desk-ticket").showModal();
}

function syncTicket() {
  if (ticketMode === "lab_enter" && ticketSetup) {
    const side = ticketSetup.side === "Long" ? 1 : -1;
    if ($("same-entry").checked) $("ticket-entry").value = ticketSetup.entry;
    const entry = Number($("ticket-entry").value);
    if ($("same-target").checked) {
      $("ticket-target").value = entry ? (entry * (1 + side * Number($("ticket-tp").value) / 100)).toFixed(4) : "";
    }
    if ($("same-stop").checked) {
      $("ticket-stop").value = entry ? (entry * (1 - side * Number($("ticket-sl").value) / 10000)).toFixed(4) : "";
    }
    for (const field of ["entry", "target", "stop"]) $("ticket-" + field).readOnly = $("same-" + field).checked;
  }
  const quote = state.quotes?.[$("ticket-symbol").value.trim().toUpperCase()];
  const qty = Number($("ticket-quantity").value);
  $("ticket-estimate").textContent = ticketMode === "manual_enter" ?
    (quote && state.feed && state.quote_session && window.openingBellQuoteAge(quote) < 2000 ?
      "LTP " + price(quote.price) + " · Estimated value " + price(quote.price * qty) +
        " · Simulated 5× margin " + price(quote.price * qty / 5) :
      "A fresh quote is required. Submitting will request a quote for an untracked symbol.") :
    ticketMode === "lab_enter" ? "Check the recorded fill and levels before saving." : "";
}

$("ticket-form").oninput = syncTicket;
$("ticket-form").onsubmit = async (event) => {
  event.preventDefault();
  const payload = {symbol: $("ticket-symbol").value.trim().toUpperCase(), side: $("ticket-side").value,
    quantity: Number($("ticket-quantity").value)};
  if (ticketMode !== "lab_exit") {
    payload.confirmed = true;
    payload.rules = {range_minutes: currentRules().range_minutes,
      tp_bps: Math.round(Number($("ticket-tp").value) * 100), sl_bps: Number($("ticket-sl").value)};
  }
  if (ticketMode === "lab_enter") {
    for (const field of ["entry", "target", "stop"]) payload[field] = Number($("ticket-" + field).value);
  }
  if (ticketMode === "lab_exit") {
    payload.id = ticketSetup.id;
    payload.exit = Number($("ticket-exit").value);
  }
  if (await control(ticketMode, payload)) $("desk-ticket").close();
};

$("new-paper").onclick = () => openTicket("manual_enter");
$("charges-day").onchange = renderCharges;
$("fee-rates-form").onsubmit = (event) => {
  event.preventDefault();
  const entries = new FormData(event.target);
  if (!state.fee_fields?.length) return;
  control("fee_rates", {rates: Object.fromEntries([...entries].map(([key, value]) => [key, Number(value)]))});
};
$("reset-fee-rates").onclick = () => control("fee_rates", {rates: null});

$("performance-group-day").onchange = renderGroupPerformance;
$("performance-period").onchange = renderGroupPerformance;
$("run-performance-comparison").onclick = () => control("replay", {
  day: $("performance-group-day").value, groups: ["NIFTY 50", "NIFTY 100", "NIFTY 200", "NIFTY 500"]
});
$("performance-history").onclick = () => {
  performanceToday = false;
  renderGroupPerformance();
};
$("fee-settings").onclick = () => openFeeEditor({scope: "default"});
$("fee-reset").onchange = () => { $("fee-amount").disabled = $("fee-reset").checked; };
$("fee-form").onsubmit = async (event) => {
  event.preventDefault();
  const amount = $("fee-reset").checked ? null : Number($("fee-amount").value);
  if (await control(feeTarget.scope === "default" ? "fee_default" : "fee_trade", {...feeTarget, amount})) {
    $("fee-dialog").close();
  }
};
$("lab-search").oninput = renderLab;
for (const id of ["watch-search", "watch-side", "watch-universe", "watch-price", "watch-gap", "watch-sort", "watch-freeze"]) {
  $(id).oninput = renderWatch;
}
$("watch-table").onchange = (event) => {
  const symbol = event.target.dataset.watch;
  if (!symbol) return;
  if (event.target.checked) watchList.add(symbol);
  else watchList.delete(symbol);
  renderWatch();
};
$("copy-watch").onclick = async () => {
  if (!watchList.size) return notice("Select at least one symbol.", true);
  const list = [...watchList].join(", ");
  try {
    await navigator.clipboard.writeText(list);
    notice(watchList.size + " NSE symbols copied.");
  } catch {
    window.prompt("Copy selected NSE symbols", list);
  }
};
$("missed-days").onchange = (event) => {
  if (event.target.value) $("replay-day").value = event.target.value;
};
$("saved-replays").onchange = (event) => {
  if (event.target.value) {
    comparing = false;
    $("replay-day").value = event.target.value;
    control("load_replay", {day: event.target.value});
  }
};
$("replay-form").onsubmit = (event) => {
  event.preventDefault();
  comparing = false;
  control("replay", {day: $("replay-day").value, groups: new FormData(event.target).getAll("group"),
    custom: $("replay-custom").value});
};
$("compare-replay").onclick = () => { comparing = !comparing; renderReplay(); };

document.addEventListener("click", (event) => {
  const fee = event.target.closest("[data-fee-scope]");
  if (fee) {
    openFeeEditor({scope: fee.dataset.feeScope, day: fee.dataset.feeDay, key: fee.dataset.feeKey});
    return;
  }
  const slot = event.target.closest("[data-broker-window]");
  if (slot) {
    openBrokerTabs(journalSlots.get(Number(slot.dataset.brokerWindow)) ?? []);
    return;
  }
  const button = event.target.closest("[data-desk]");
  if (!button) return;
  const {desk, value} = button.dataset;
  if (desk === "broker_open") openBrokerTabs([value]);
  else if (desk === "manual_exit") control(desk, {symbol: value});
  else if (desk === "copy_symbol") {
    const show = () => window.prompt("Copy NSE symbol", value);
    if (navigator.clipboard) navigator.clipboard.writeText(value).then(() => notice(value + " copied.")).catch(show);
    else show();
  } else openTicket(desk, value);
});

function setSidebar(expanded) {
  document.querySelector(".sidebar").classList.toggle("expanded", expanded);
  $("sidebar-menu").setAttribute("aria-expanded", expanded);
}
try { setSidebar(localStorage.getItem("opening-bell-sidebar") === "expanded"); } catch {}
$("sidebar-menu").onclick = () => {
  const expanded = $("sidebar-menu").getAttribute("aria-expanded") === "false";
  setSidebar(expanded);
  try { localStorage.setItem("opening-bell-sidebar", expanded ? "expanded" : "collapsed"); } catch {}
};
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !$("desk-ticket").open) setSidebar(false);
});
document.querySelectorAll(".catch").forEach(button => {
  button.onclick = () => {
    if (button.id === "performance-catch") {
      performanceToday = true;
      $("performance-group-day").value = state.day;
      renderGroupPerformance();
    }
    if (button.id === "journal-catch") applySelection(state.day, state.day, true);
    if (state.catch_today === "ready") {
      autoCatchDay = state.day;
      control("catch");
    }
  };
});

const renderDeskUpgrades = () => {
  if (page === "overview") overviewAnalysis();
  if (page === "scanner") renderMarket("scanner-market");
  if (page === "journal") renderWatch();
  if (page === "charges") {
    const requested = new URLSearchParams(window.location.hash.split("?")[1]).get("date");
    if (requested && $("charges-day").dataset.requested !== requested) {
      $("charges-day").dataset.requested = requested;
      $("charges-day").value = requested;
    }
    if (!requested) delete $("charges-day").dataset.requested;
    renderCharges();
  }
  renderCatchToday();
  if (page === "performance") renderGroupPerformance();
  if (page === "replay") renderReplay();
  if (page === "lab") renderLab();
  if ($("desk-ticket").open) syncTicket();
};
window.renderDeskUpgrades = renderDeskUpgrades;
render();
