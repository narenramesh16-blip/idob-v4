"use strict";

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat("en-IN", {style: "currency", currency: "INR", minimumFractionDigits: 2});
const number = new Intl.NumberFormat("en-IN");
const dayFormat = new Intl.DateTimeFormat("en-CA", {timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"});
const clockFormat = new Intl.DateTimeFormat("en-GB", {timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"});
const dateDisplay = new Intl.DateTimeFormat("en-IN", {timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", year: "numeric"});
const monthFormat = new Intl.DateTimeFormat("en-IN", {timeZone: "UTC", month: "long", year: "numeric"});

const localDay = () => {
  const parts = Object.fromEntries(dayFormat.formatToParts(new Date()).map(({type, value}) => [type, value]));
  return [parts.year, parts.month, parts.day].join("-");
};

const emptyMetrics = {pnl: 0, realized: 0, trades: 0, closed: 0, wins: 0, open: 0, margin: 0, peak: 0, chart: [[0, 0]]};
let state = {day: localDay(), metrics: emptyMetrics, trades: [], calendar: {}, scanner: [], index: [], universe: "NIFTY 50", custom: []};
let online = false;
let inRequest = false;
let awaiting = "";
let universeDirty = false;
let followToday = true;
let month = new Date(state.day.slice(0, 7) + "-01T00:00:00Z");
let selection = {from: state.day, to: state.day};
let toast;
let page = "overview";
let focusJournal = false;
const pages = ["overview", "journal", "scanner", "paper", "feed", "charges", "performance", "replay", "lab"];

const entities = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"};
const escapeHTML = (value) => String(value).replace(/[&<>"']/g, (character) => entities[character]);
const price = (value) => value == null ? "—" : money.format(value);
const plain = (value) => value == null ? "—" : number.format(value);
const sign = (value) => value > 0 ? "positive" : value < 0 ? "negative" : "";
const minuteLabel = (minute) => minute == null ? "—" :
  String(Math.floor((555 + minute) / 60)).padStart(2, "0") + ":" + String((555 + minute) % 60).padStart(2, "0");

function tick() {
  const now = new Date();
  $("clock").textContent = clockFormat.format(now);
  $("clock-date").textContent = dateDisplay.format(now);
  if (localDay() !== state.day) {
    const day = localDay();
    setState({...state, day, metrics: emptyMetrics, trades: [], scanner: [], index: [], quotes: {}, quote_error: ""});
  }
}

function navigate() {
  const [target, query] = window.location.hash.slice(1).split("?", 2);
  const nextPage = pages.includes(target) ? target : "overview";
  if (page !== nextPage) {
    document.querySelector(".workspace").scrollTop = 0;
    if (window.matchMedia("(max-width: 720px)").matches) {
      document.querySelector(".sidebar").classList.remove("expanded");
      $("sidebar-menu").setAttribute("aria-expanded", "false");
    }
  }
  page = nextPage;
  if (page === "journal" && query) {
    const day = new URLSearchParams(query).get("date");
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && day <= state.day) {
      setSelection(day, day, day === state.day, true);
    }
  }
  if (page !== "journal" && $("trade-dialog").open) $("trade-dialog").close();
  for (const section of document.querySelectorAll(".page")) section.hidden = section.id !== page;
  for (const link of document.querySelectorAll("[data-page]")) {
    if (link.dataset.page === page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  render();
  if (focusJournal && page === "journal") {
    $("journal-heading").focus();
    focusJournal = false;
  }
}

let quoteRequest = false;
async function pollQuotes() {
  if (!online || !state.feed || !state.quote_session || quoteRequest || awaiting) return;
  quoteRequest = true;
  try {
    const response = await window.openingBellRequest("/api/quotes");
    if (!response.ok) return;
    const next = await response.json();
    if (next.day === state.day && next.quote_epoch === state.quote_epoch) {
      for (const [symbol, quote] of Object.entries(next.quotes)) {
        if (quote.received >= (state.quotes?.[symbol]?.received ?? 0)) {
          (state.quotes ??= {})[symbol] = quote;
        }
      }
      state.quote_error = next.quote_error;
      state.quote_stream = next.quote_stream;
      if (page === "scanner") renderScanner();
      if (page === "journal") window.renderOpeningBellWatch?.();
    }
  } catch {
    // The full-state refresh continues to report connectivity changes.
  } finally {
    quoteRequest = false;
  }
}

function notice(message, failed = false) {
  const box = $("notice");
  box.textContent = message;
  box.classList.toggle("failed", failed);
  box.hidden = false;
  clearTimeout(toast);
  toast = setTimeout(() => { box.hidden = true; }, 5500);
}

function setState(next) {
  if (next.day !== localDay()) return;
  if (followToday && next.day !== state.day) {
    selection = {from: next.day, to: next.day};
    month = new Date(next.day.slice(0, 7) + "-01T00:00:00Z");
  }
  if (next.day !== state.day && $("trade-dialog").open) $("trade-dialog").close();
  if (next.day === state.day && next.quote_epoch === state.quote_epoch && next.quotes && state.quotes) {
    for (const [symbol, quote] of Object.entries(state.quotes)) {
      if (quote.received > (next.quotes[symbol]?.received ?? 0)) next.quotes[symbol] = quote;
    }
  }
  state = next;
  render();
}

async function poll() {
  if (inRequest || awaiting) return;
  inRequest = true;
  try {
    const response = await window.openingBellRequest("/api/state", {cache: "no-store"});
    if (!response.ok) throw new Error("Server unavailable");
    const next = await response.json();
    if (!awaiting) {
      online = true;
      setState(next);
    }
  } catch {
    online = false;
    render();
  } finally {
    inRequest = false;
  }
}

const actionMessages = {
  verify: "Indstocks token verified.",
  feed_on: "Live candle polling enabled.",
  feed_off: "Live feed disabled. Paper session paused.",
  start: "Paper session started.",
  scan_live: "Live scan started. Qualifying paper trades will enter automatically.",
  pause: "Paper session paused.",
  catch: "Today’s catch-up queued.",
  universe: "Scanner universe updated.",
  capital: "Paper starting capital saved.",
  cash_flow: "Simulated cash flow added.",
  remove_cash_flow: "Cash flow removed.",
  fee_default: "Default charges saved.",
  fee_trade: "Trade charges updated.",
  fee_rates: "Charge rates saved.",
  save_performance: "Performance report saved."
};

const defaultRules = {range_minutes: 15, tp_bps: 60, sl_bps: 30};
const currentRules = () => state.rules ?? defaultRules;
const entrySlots = (rules = currentRules()) => [3, 6, 9].map(offset => rules.range_minutes + offset);
const rulesLabel = (rules) => "09:15–" + minuteLabel(rules.range_minutes) + " · TP " +
  (rules.tp_bps / 100).toFixed(2) + "% · SL " + (rules.sl_bps / 100).toFixed(2) + "%";

let riskRequest = null;
function confirmRisk(action, details) {
  const dialog = $("risk-dialog");
  if (dialog.open) return Promise.resolve(false);
  const rules = currentRules();
  $("risk-range").value = rules.range_minutes;
  $("risk-tp").value = rules.tp_bps / 100;
  $("risk-sl").value = rules.sl_bps;
  $("risk-title").textContent = {
    start: "Confirm paper session settings", scan_live: "Confirm live scan settings",
    catch: "Confirm Catch-Up settings", replay: "Confirm simulation settings"
  }[action];
  $("risk-range").onchange();
  dialog.showModal();
  return new Promise(resolve => { riskRequest = {action, details, resolve}; });
}

$("risk-range").onchange = () => {
  $("risk-entry-times").textContent = "Entry windows: " +
    entrySlots({range_minutes: Number($("risk-range").value)}).map(minuteLabel).join(", ") + " IST";
};
$("risk-dialog").addEventListener("close", () => {
  if (riskRequest && !$("risk-dialog").open) {
    riskRequest.resolve(false);
    riskRequest = null;
  }
});
$("risk-form").onsubmit = async event => {
  event.preventDefault();
  if (!riskRequest) return;
  const {action, details, resolve} = riskRequest;
  riskRequest = null;
  const rules = {range_minutes: Number($("risk-range").value),
    tp_bps: Math.round(Number($("risk-tp").value) * 100), sl_bps: Number($("risk-sl").value)};
  $("risk-dialog").close();
  resolve(await control(action, {...details, confirmed: true, rules}));
};

async function control(action, details = {}) {
  if (awaiting) return;
  if (["start", "scan_live", "catch", "replay"].includes(action) && details.confirmed !== true) {
    return confirmRisk(action, details);
  }
  awaiting = action;
  render();
  try {
    const response = await window.openingBellRequest("/api/control", {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Opening-Bell": "1"},
      body: JSON.stringify({action, ...details})
    });
    const next = await response.json();
    if (!response.ok) throw new Error(next.error || "The request could not be completed.");
    online = true;
    if (action === "universe") universeDirty = false;
    if (action === "verify") $("token").value = "";
    if (action === "cash_flow") $("flow-amount").value = "";
    setState(next);
    notice(actionMessages[action] || "Saved.");
    return true;
  } catch (error) {
    notice(error.message || "Could not reach the dashboard server.", true);
    return false;
  } finally {
    awaiting = "";
    render();
    poll();
  }
}

function render() {
  const working = Boolean(awaiting) || !online;
  const catching = state.pending || state.busy === "Catching up today";
  const latest = state.index.at(-1);
  const now = clockFormat.format(new Date());
  const activeMarket = now >= "09:15:00" && now < "15:30:00";
  const minuteNow = Number(now.slice(0, 2)) * 60 + Number(now.slice(3, 5));
  const fresh = activeMarket && latest && minuteNow - (555 + latest.minute) <= 3;
  const feedText = !online ? "Server disconnected" : !state.verified ? "Feed disconnected" :
    !state.feed ? "Feed paused" : fresh ? "Live · Indstocks" : activeMarket ? "Waiting for candles" : "Feed on · Outside session";
  $("feed-pill").textContent = feedText;
  $("scanner").classList.toggle("is-working", Boolean(state.busy));
  $("paper").classList.toggle("is-working", Boolean(state.active || catching));
  $("feed").classList.toggle("is-working", Boolean(state.feed));
  $("feed-link").classList.toggle("is-working", Boolean(online && state.feed && fresh));
  $("feed-dot").className = "small-dot" + (online && state.feed && fresh ? " green" : "");
  $("token-state").textContent = state.verified ? "Token verified" : "Token unverified";
  $("feed-state").textContent = feedText;
  $("feed-on").disabled = working || !state.verified || state.feed;
  $("feed-off").disabled = working || !state.feed;
  $("paper-start").disabled = working || !state.feed || state.active || catching;
  $("scan-live").disabled = working || !state.verified || state.scan_can_start !== true || state.active || catching;
  $("scan-live").textContent = state.active ? "Live scan armed" : "Scan live";
  $("scan-pause").hidden = !state.active;
  $("scan-pause").disabled = working;
  const rules = currentRules();
  const rangeClose = minuteLabel(rules.range_minutes);
  const lastEntry = minuteLabel(entrySlots(rules).at(-1));
  $("scanner-range-label").textContent = rulesLabel(rules) + " · checks " +
    entrySlots(rules).map(slot => minuteLabel(slot - 1)).join(", ") + " IST";
  $("scan-auto-note").textContent = !state.verified ? "Verify your Indstocks token first." :
    state.scan_can_start == null ? "Restart the server to enable one-click live scanning." :
    state.active && now < rangeClose + ":00" ? "Live scan armed · Waiting for the range to close at " + rangeClose + " IST." :
    state.active && now <= lastEntry + ":00" ? "Live scan armed · Qualifying breakouts take paper trades automatically." :
    state.active ? "Opening entry window ended · Monitoring open paper positions." :
    !state.scan_can_start ? "Scan live is available from 09:15 until paper square-off at 15:15 IST." :
    "Scan live enables the feed and automatically takes qualifying paper trades.";
  $("paper-pause").disabled = working || !state.active;
  $("execution-cutoff").textContent = state.square_off == null && online ? "15:30 IST · restart to update" : "15:15 IST";
  $("execution-target").textContent = (rules.tp_bps / 100).toFixed(2) + "% / " + (rules.sl_bps / 100).toFixed(2) + "%";
  $("paper-state").textContent = catching ? "Catching up today" : state.active ? "Paper session running" : "Paper session paused";
  $("paper-help").textContent = state.error || (catching || state.progress?.includes("catch-up") || state.progress?.startsWith("Catch-up") ? state.progress :
    state.active ? "The server is processing eligible entries and open positions." :
    "Enable the live feed to start automated paper trading. A verified token is enough to catch up today.");
  $("verify").disabled = working;
  $("verify").textContent = awaiting === "verify" ? "Verifying…" : "Verify token";
  $("feed-detail").textContent = state.last ? "Last successful data refresh at " + state.last + " IST." :
    state.feed ? "Waiting for today’s first candle refresh." : "Enable polling to fetch today’s candles from Indstocks.";
  $("index-note").textContent = state.index_error || (latest ? "Latest completed candle at " + minuteLabel(latest.minute) + " IST" : "Latest completed candles for today");
  $("scan-state").textContent = state.error || (catching ? "Catching up today · " : "") +
    (state.progress || (state.verified ? "Enable the live feed or catch up today to load the scanner." : "Verify an Indstocks token to load the scanner."));
  $("apply-universe").disabled = working || state.active || catching || Boolean(state.busy);
  $("apply-universe").title = state.active ? "Pause the paper session before changing the universe." : "";
  if (!universeDirty) {
    $("universe").value = state.universe;
    if (document.activeElement !== $("custom-symbols")) $("custom-symbols").value = state.custom.join(", ");
  }
  $("custom-field").hidden = $("universe").value !== "Custom";
  if (page === "overview") renderOverview();
  if (page === "journal") renderJournal();
  if (page === "scanner") renderScanner();
  if (page === "paper") renderPositions();
  if (page === "feed") renderIndex();
  window.renderDeskUpgrades?.();
}

function table(id, columns, rows, message, detail = "", tradeLinks = false) {
  const container = $(id);
  const head = columns.map((label) => "<th scope='col'>" + escapeHTML(label) + "</th>").join("");
  const cells = rows.length
    ? rows.map((row) => "<tr>" + row.map((value, index) => {
      const cell = Array.isArray(value) ? value : [value, ""];
      const label = escapeHTML(cell[0] ?? "—");
      const content = cell[2] ?? (tradeLinks && index === 0
        ? "<button type='button' class='symbol-button' data-trade='" + label + "' aria-label='View " + label + " trade'>" + label + " <span aria-hidden='true'>↗</span></button>"
        : label);
      return "<td class='" + cell[1] + "'>" + content + "</td>";
    }).join("") + "</tr>").join("")
    : "<tr><td colspan='" + columns.length + "'><div class='empty'><strong>" + escapeHTML(message) + "</strong>" +
      (detail ? "<span>" + escapeHTML(detail) + "</span>" : "") + "</div></td></tr>";
  const html = "<table><thead><tr>" + head + "</tr></thead><tbody>" + cells + "</tbody></table>";
  if (container.dataset.rendered !== html) {
    container.innerHTML = html;
    container.dataset.rendered = html;
    if (container.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      container.animate([{opacity: .72}, {opacity: 1}], {duration: 190, easing: "ease-out"});
    }
  }
}

function renderOverview() {
  const m = state.metrics;
  $("metric-pnl").textContent = price(m.pnl);
  $("metric-pnl").className = sign(m.pnl);
  $("metric-realized").textContent = price(m.realized) + " realized";
  $("metric-trades").textContent = plain(m.trades);
  $("metric-closed").textContent = plain(m.closed) + " closed today";
  $("metric-win").textContent = m.closed ? (100 * m.wins / m.closed).toFixed(1) + "%" : "—";
  $("metric-margin").textContent = price(m.invested ?? state.trades.reduce((sum, trade) => sum + invested(trade), 0));
  $("metric-peak").textContent = price(m.peak) + " peak · " + price(m.margin) + " open";
  $("metric-open").textContent = plain(m.open);
  $("overview-sub").textContent = catchingText() || "Opening range breakout · " + state.universe + " · NSE cash";
  $("chart-empty").hidden = m.trades > 0;
  $("today-trades-link").href = "#journal?date=" + state.day;
  renderCalendar();
  drawChart();
  renderPerformance();
}

const journalSort = {
  recent: (a, b) => b.entry_minute - a.entry_minute,
  oldest: (a, b) => a.entry_minute - b.entry_minute,
  profit: (a, b) => b.pnl - a.pnl,
  loss: (a, b) => a.pnl - b.pnl,
  symbol: (a, b) => a.symbol.localeCompare(b.symbol)
};

const formatDay = (date) => dateDisplay.format(new Date(date + "T12:00:00Z"));
const entryValue = (trade) => trade.notional ?? trade.entry * trade.quantity;
const exitValue = (trade) => trade.exit == null ? null : trade.exit * trade.quantity;
const invested = (trade) => trade.margin ?? entryValue(trade) / 5;
const returnOnMargin = (trade) => invested(trade) > 0 ? scalePercent(trade.pnl / invested(trade)) : "—";
const unleveragedReturn = (trade) => entryValue(trade) > 0 ? scalePercent(trade.pnl / entryValue(trade)) : "—";
const recordedTarget = (trade) => trade.target != null && trade.entry > 0 ?
  scalePercent(Math.abs(trade.target - trade.entry) / trade.entry) : "—";
const capitalFor = (day) => day === state.day && state.trades.length ?
  {invested: state.metrics.invested ?? state.trades.reduce((sum, trade) => sum + invested(trade), 0), peak: state.metrics.peak} :
  state.daily_capital?.[day];

function renderJournal() {
  $("date-from").max = $("date-to").max = state.day;
  const previous = $("date-from").value + "/" + $("date-to").value;
  $("date-from").value = selection.from;
  $("date-to").value = selection.to;
  const rangeChanged = previous !== selection.from + "/" + selection.to;
  const oneDate = selection.from === selection.to;
  const includesToday = selection.from <= state.day && selection.to >= state.day;
  $("journal-scope").textContent = oneDate ? formatDay(selection.from) :
    formatDay(selection.from) + " – " + formatDay(selection.to);
  const entries = Object.entries(state.calendar).filter(([day]) => selection.from <= day && day <= selection.to);
  entries.sort(([a], [b]) => b.localeCompare(a));
  const total = entries.reduce((sum, [, pnl]) => sum + pnl, 0);
  $("range-result").textContent = entries.length ? "Session P&L " + price(total) + " · " + entries.length + " recorded " +
    (entries.length === 1 ? "day" : "days") : "No P&L recorded for this selection.";
  $("range-result").className = "range-result " + sign(total);
  const capital = entries.map(([day]) => capitalFor(day)).filter(Boolean);
  const known = capital.length;
  $("range-capital").textContent = known ? "Capital invested " + price(capital.reduce((sum, day) => sum + day.invested, 0)) +
    " · Peak concurrent margin " + price(Math.max(...capital.map((day) => day.peak))) +
    (known < entries.length ? " · " + known + " of " + entries.length + " days with capital data" : "") :
    entries.length ? "Capital data unavailable for this date selection." : "";
  $("daily-summaries").hidden = oneDate || !entries.length;
  if (rangeChanged) $("daily-summaries").open = false;
  const daily = entries.map(([day, pnl]) => "<a href='#journal?date=" + day + "'><span>" + escapeHTML(formatDay(day)) +
    "<small>" + (capitalFor(day) ? "Invested " + escapeHTML(price(capitalFor(day).invested)) : "Capital unavailable") +
    "</small></span><strong class='" + sign(pnl) + "'>" + escapeHTML(price(pnl)) + "</strong></a>").join("");
  if ($("daily-list").dataset.rendered !== daily) {
    $("daily-list").innerHTML = daily;
    $("daily-list").dataset.rendered = daily;
  }

  const trades = window.journalRangeTrades?.() ?? (includesToday ? state.trades : []);
  const closed = trades.filter((trade) => trade.status !== "Open");
  $("journal-totals").hidden = !oneDate || !trades.length;
  $("journal-filters").hidden = !trades.length;
  $("journal-margin").textContent = price(trades.reduce((sum, trade) => sum + invested(trade), 0));
  $("journal-peak").textContent = price(capitalFor(selection.from)?.peak) + " peak concurrent margin";
  $("journal-entry-value").textContent = price(trades.reduce((sum, trade) => sum + entryValue(trade), 0));
  $("journal-exit-value").textContent = price(closed.reduce((sum, trade) => sum + (exitValue(trade) ?? 0), 0));
  const realized = closed.reduce((sum, trade) => sum + (trade.net ?? trade.pnl), 0);
  $("journal-realized").textContent = price(realized);
  $("journal-realized").className = sign(realized);

  const query = $("journal-search").value.trim().toUpperCase();
  const side = $("journal-side").value;
  const status = $("journal-status").value;
  const visible = trades.filter((trade) => trade.symbol.includes(query) && (side === "all" || trade.side === side) &&
    (status === "all" || (status === "open" ? trade.status === "Open" : trade.status !== "Open")));
  visible.sort((a, b) => journalSort[$("journal-sort").value](a, b) || a.symbol.localeCompare(b.symbol));
  $("journal-count").textContent = visible.length + " of " + trades.length + " trades";
  const itemized = $("journal-charge-columns").checked;
  const headers = ["Symbol", "Date", "Side", "Shares", "Entry time", "Entry price", "Capital invested", "Entry value", "Target", "Stop", "Exit time", "Exit price", "Exit value", "Gross P&L", ...(itemized ? (window.feeColumns?.() ?? []) : []), "Charges", "Net P&L", "Unleveraged return", "5× margin return", "Status", "Actions"];
  const rows = (trades) => trades.map((t) => [[t.symbol, "", window.journalTradeLink?.(t)], t.day ?? state.day,
      [t.side, t.side === "Long" ? "positive" : "negative"], plain(t.quantity),
      window.deskTradeTime?.(t, "entry") ?? minuteLabel(t.entry_minute), price(t.entry), price(invested(t)),
      price(entryValue(t)), price(t.target), price(t.stop), window.deskTradeTime?.(t, "exit") ?? minuteLabel(t.exit_minute),
      price(t.exit), price(exitValue(t)), [price(t.pnl), sign(t.pnl)], ...(itemized ? (window.feeAmounts?.(t) ?? []) : []), window.feeCell?.(t) ?? price(t.fees), [price(t.net), sign(t.net)],
      [unleveragedReturn(t), sign(t.pnl)], [returnOnMargin(t), sign(t.pnl)], t.status,
      ["", "", [window.paperRowActions?.(t), window.journalBrokerLink?.(t)].filter(Boolean).join(" ")]]);
  const supportedSlots = [18, 19, 21, 22, 24, 25, 33, 34, 36, 37, 39, 40];
  const scheduled = trade => supportedSlots.includes(trade.entry_minute) &&
    (trade.breakout === trade.entry_minute || trade.breakout === trade.entry_minute - 1);
  const relevantSlots = entrySlots();
  const recordedSymbols = new Set(state.trades.map(trade => trade.symbol));
  const signals = includesToday && status === "all" ? state.scanner.filter(row => row.status === "Qualified"
    && !recordedSymbols.has(row.symbol) && row.symbol.includes(query) && (side === "all" || row.side === side)) : [];
  for (const slot of supportedSlots) {
    const recorded = rows(visible.filter(t => scheduled(t) && t.entry_minute === slot));
    const unrecorded = signals.filter(row => row.entry_minute === slot).map(row => [
      row.symbol, state.day, row.side, plain(row.quantity), minuteLabel(slot), price(row.entry),
      price(row.margin), price(row.notional), price(row.target), price(row.stop), "—", "—", "—", "—",
      ...(itemized ? (window.feeColumns?.() ?? []).map(() => "—") : []), "—", "—", "—", "—",
      "Qualified signal", ["", "", window.journalBrokerLink?.(row)]
    ]);
    $("journal-window-" + slot).hidden = !relevantSlots.includes(slot) && !recorded.length && !unrecorded.length;
    table("journal-" + slot, headers, [...recorded, ...unrecorded], "No trades in this window");
    window.renderJournalBrokerWindow?.(slot, includesToday);
  }
  const other = visible.filter(t => !scheduled(t));
  $("journal-other-wrap").hidden = !other.length;
  table("journal-other", headers, rows(other), "No manual or other entries");
  const dialog = $("trade-dialog");
  if (dialog.open) {
    const trade = visible.find((item) => item.symbol === dialog.dataset.symbol && (item.day ?? state.day) === dialog.dataset.day);
    if (trade) renderTradeDetail(trade);
    else dialog.close();
  }
}

function renderTradeDetail(trade) {
  const isOpen = trade.status === "Open";
  $("trade-title").textContent = trade.symbol + " · " + trade.side;
  $("trade-subtitle").textContent = trade.status + " · " + trade.mode + " paper trade" +
    (trade.status.includes("estimated") ? " · Last available pre-cutoff mark" : "");
  const rows = [
    ["Breakout time", minuteLabel(trade.breakout)], ["Entry time", window.deskTradeTime?.(trade, "entry") ?? minuteLabel(trade.entry_minute)],
    ["Entry price per share", price(trade.entry)], ["Shares", plain(trade.quantity)],
    ["Capital invested (5× margin)", price(invested(trade))], ["Entry value", price(entryValue(trade))],
    ["Recorded target", price(trade.target) + " (" + recordedTarget(trade) + ")"], ["Stop", price(trade.stop)],
    [isOpen ? "Last mark per share" : "Exit price per share", price(isOpen ? trade.last_price : trade.exit)],
    isOpen ? ["Marked position value", price(trade.last_price == null ? null : trade.last_price * trade.quantity)]
      : ["Exit value", price(exitValue(trade))],
    ["Exit time", window.deskTradeTime?.(trade, "exit") ?? minuteLabel(trade.exit_minute)],
    ["Holding time", trade.exit_minute == null ? "—" : (trade.exit_minute - trade.entry_minute) + " min"],
    [isOpen ? "Unrealized P&L" : "Realized P&L", price(trade.pnl), sign(trade.pnl)],
    ...(window.feeDetailRows?.(trade) ?? []),
    ["Charges", price(trade.fees), "", window.feeCell?.(trade)?.[2]], ["Net P&L", price(trade.net)],
    ["Unleveraged return", unleveragedReturn(trade), sign(trade.pnl)],
    ["5× margin return", returnOnMargin(trade), sign(trade.pnl)]
  ];
  const html = "<dl class='rule-list'>" + rows.map(([label, value, tone = "", markup]) => "<div><dt>" +
    escapeHTML(label) + "</dt><dd class='" + tone + "'>" + (markup ?? escapeHTML(value)) + "</dd></div>").join("") + "</dl>";
  if ($("trade-detail").dataset.rendered !== html) {
    $("trade-detail").innerHTML = html;
    $("trade-detail").dataset.rendered = html;
  }
}

function catchingText() {
  if (state.busy === "Catching up today" || state.pending) return "Running today’s catch-up";
  return (state.progress || "").match(/^(Today's catch-up|Catch-up finished)/) ? state.progress : "";
}

function renderCalendar() {
  $("calendar-month").textContent = monthFormat.format(month);
  const year = month.getUTCFullYear(), mo = month.getUTCMonth();
  const length = new Date(Date.UTC(year, mo + 1, 0)).getUTCDate();
  const blanks = (month.getUTCDay() + 6) % 7;
  const parts = ["M", "T", "W", "T", "F", "S", "S"].map((day) => "<span class='weekday'>" + day + "</span>");
  for (let n = 0; n < blanks; n++) parts.push("<span></span>");
  for (let n = 1; n <= length; n++) {
    const key = new Date(Date.UTC(year, mo, n)).toISOString().slice(0, 10);
    const total = state.calendar[key];
    const status = total == null ? "" : total > 0 ? "green" : total < 0 ? "red" : "flat";
    const end = key === selection.from || key === selection.to;
    const inside = selection.from < key && key < selection.to;
    const label = key + (total == null ? "" : " · " + price(total));
    parts.push("<button type='button' data-date='" + key + "' title='" + escapeHTML(label) +
      "' aria-label='" + escapeHTML(label) + "' aria-pressed='" + (end || inside) + "' class='" +
      (end ? "selected" : inside ? "in-range" : "") + "'" +
      (key === state.day ? " aria-current='date'" : "") + (key > state.day ? " disabled" : "") + ">" + n +
      (status ? "<i class='small-dot " + status + "'></i>" : "") + "</button>");
  }
  const html = parts.join("");
  if ($("calendar").dataset.rendered !== html) {
    const focused = $("calendar").contains(document.activeElement) ? document.activeElement.dataset.date : "";
    $("calendar").innerHTML = html;
    $("calendar").dataset.rendered = html;
    if (focused) $("calendar").querySelector("[data-date='" + focused + "']")?.focus();
  }
}

function renderScanner() {
  const query = $("scanner-search").value.trim().toUpperCase();
  const mode = $("scanner-filter").value;
  const trades = new Map(state.trades.map((trade) => [trade.symbol, trade]));
  const rows = state.scanner.filter((row) => row.symbol.includes(query) &&
    (mode === "all" || (mode === "signals" && row.breakout != null) || (mode === "traded" && trades.has(row.symbol))));
  rows.sort((a, b) => Number(b.breakout != null) - Number(a.breakout != null) || a.symbol.localeCompare(b.symbol));
  const quotes = state.quotes || {};
  const now = Date.now();
  const quoteLive = online && state.feed && state.quote_session && !state.quote_error;
  const largest = Math.max(0, ...Object.values(quotes).map((quote) => quote.received));
  $("quote-note").textContent = state.quote_session == null ? "Restart the server to enable scanner LTP." :
    !online ? "Server disconnected · showing last received prices" :
    !state.feed ? "Live feed off · enable it for scanner LTP" :
    !state.quote_session ? "Outside market hours · showing last received prices" :
    state.quote_error ? state.quote_error : largest && now - largest < 2000 ?
      (state.quote_stream ? "Streaming" : "Snapshot fallback") + " · last update " + clockFormat.format(largest) + " IST" :
      "Waiting for a fresh Indstocks quote after screening.";
  table("scanner-table", ["Symbol", "LTP", "Quote received (IST)", "Range high", "Range low", "Direction", "Breakout", "Entry time", "Volume", "Entry", "Shares", "Position value", "Margin used", "Target", "Stop", "Status"],
    rows.map((r) => {
      const trade = trades.get(r.symbol);
      const quote = quotes[r.symbol];
      const fresh = quote && quoteLive && (window.openingBellQuoteAge?.(quote) ?? now - quote.received) < 2000;
      const received = quote ? clockFormat.format(quote.received) : null;
      const status = quote && !fresh ? (state.feed && state.quote_session ? "Stale" : "Last") : "";
      const marker = fresh && quote.move ? (quote.move > 0 ? " ↑" : " ↓") : "";
      return [r.symbol, [price(quote?.price) + marker, fresh ? sign(quote.move) : "quote-muted"],
        received ? (status ? status + " · " : "") + received + " · " + Math.floor((window.openingBellQuoteAge?.(quote) ?? now - quote.received) / 1000) + "s" : "—",
        price(r.high), price(r.low), [r.side || "—", r.side === "Long" ? "positive" : r.side === "Short" ? "negative" : ""],
        minuteLabel(r.breakout), minuteLabel(r.entry_minute), plain(r.volume), price(trade?.entry ?? r.entry),
        plain(trade?.quantity ?? r.quantity), price(trade?.notional ?? r.notional), price(trade?.margin ?? r.margin),
        price(trade?.target ?? r.target), price(trade?.stop ?? r.stop), trade?.status || r.status];
    }), state.scanner.length ? "No symbols match the filters" : "No scanner data available",
    state.scanner.length ? "" : "Verify the token and enable the feed or use today’s catch-up.");
}

function renderPositions() {
  table("positions-table", ["Symbol", "Side", "Entry time", "Qty", "Entry", "Last mark", "Target", "Stop", "Margin", "Charges", "Unrealized net P&L", "Actions"],
    state.trades.filter((t) => t.status === "Open").map((t) => [t.symbol, [t.side, t.side === "Long" ? "positive" : "negative"],
      minuteLabel(t.entry_minute), plain(t.quantity), price(t.entry), price(t.last_price), price(t.target), price(t.stop),
      price(t.margin), window.feeCell?.(t) ?? price(t.fees), [price(t.net ?? t.pnl), sign(t.net ?? t.pnl)], ["", "", window.paperRowActions?.(t) ?? ""]]), "No open paper positions");
}

function renderIndex() {
  table("index-table", ["IST candle open", "Open", "High", "Low", "Close", "Volume"],
    [...state.index].reverse().map((bar) => [minuteLabel(bar.minute), plain(bar.o), plain(bar.h), plain(bar.l), plain(bar.c), bar.v ? plain(bar.v) : "—"]),
    "No NIFTY 50 candles available", "The table fills when Indstocks returns completed candles for today.");
}

let historyMode = "pnl";
let historyIndex = null;
let profileStamp;
const historyCanvas = $("history-chart");
const dayMs = 86400000;
const compactMoney = new Intl.NumberFormat("en-IN", {style: "currency", currency: "INR", notation: "compact", maximumFractionDigits: 1});
const scalePercent = (value) => value == null ? "—" :
  Math.abs(value) >= 1e12 ? (value.toExponential(1).replace(/e\+?(\d+)$/, (_, exponent) => "e+" + (Number(exponent) + 2))) + "%" :
    (value * 100).toLocaleString("en-IN", {minimumFractionDigits: 2, maximumFractionDigits: 2}) + "%";

function performanceData() {
  if (state.performance) return state.performance;
  // An already running server can still supply daily totals before its Python process restarts.
  const days = Object.entries(state.calendar).sort(([a], [b]) => a.localeCompare(b));
  let total = 0;
  const series = days.map(([day, pnl]) => [day, total += pnl]);
  return {pnl: total, sessions: days.length, suggested_start: days[0]?.[0] || state.day, pnl_series: series,
    winning_days: days.filter(([, pnl]) => pnl > 0).length, losing_days: days.filter(([, pnl]) => pnl < 0).length,
    best: days.reduce((top, item) => !top || item[1] > top[1] ? item : top, null), flows: []};
}

function renderPerformance() {
  const p = performanceData();
  const configured = p.capital != null;
  const busy = !online || Boolean(awaiting) || !state.performance;
  $("hero-status").textContent = state.active ? "Paper session running" : "Paper session paused";
  $("hero-value").textContent = price(configured ? p.equity : p.pnl);
  $("hero-value").className = "hero-value" + (!configured && p.pnl < 0 ? " negative" : "");
  $("hero-basis").textContent = configured ? "Marked paper equity · " + price(p.pnl) + " net P&L" : "Cumulative net P&L";
  $("hero-capital").textContent = configured ? "Manage paper capital" : "Set paper capital";
  $("performance-window").textContent = configured
    ? formatDay(p.start) + " – " + formatDay(state.day) + " · " + p.elapsed + " calendar " + (p.elapsed === 1 ? "day" : "days")
    : "Set starting capital to calculate account returns.";
  const elapsedText = !configured ? "Set paper capital" : p.elapsed === 0 ? "Available from the next calendar day" :
    p.elapsed < 30 ? "Annualized from only " + p.elapsed + (p.elapsed === 1 ? " day" : " days") : "";
  $("xirr-note").textContent = configured && p.elapsed && p.xirr == null ? "No unique annualized rate found" :
    elapsedText || "Annualized money-weighted return";
  $("cagr-note").textContent = p.nonpositive ? "Requires positive paper equity" :
    elapsedText || "Annualized cash-flow-adjusted growth";
  for (const [id, value] of [["return", p.return], ["xirr", p.xirr], ["cagr", p.cagr], ["drawdown", p.drawdown]]) {
    const element = $("performance-" + id);
    element.textContent = scalePercent(value);
    element.className = sign(value);
  }
  $("performance-days").textContent = plain(p.sessions);
  $("performance-wins").textContent = plain(p.winning_days);
  $("performance-losses").textContent = plain(p.losing_days);
  $("performance-best").textContent = p.best ? price(p.best[1]) : "—";
  $("performance-best").className = sign(p.best?.[1]);
  $("days-note").textContent = p.best ? "Best day · " + formatDay(p.best[0]) : "Daily P&L will appear here";
  $("history-equity").disabled = !configured;
  if (!configured) historyMode = "pnl";
  $("history-pnl").setAttribute("aria-pressed", String(historyMode === "pnl"));
  $("history-equity").setAttribute("aria-pressed", String(historyMode === "equity"));
  $("history-title").textContent = historyMode === "equity" ? "Paper equity" : "Cumulative paper P&L";

  $("capital-help").textContent = online && !state.performance
    ? "Restart the local server to enable paper capital and the 0.6% target."
    : configured ? "Net cash funded " + price(p.funded) + ". Deposits and withdrawals are applied at the start of their IST date."
      : "Enter the paper balance you started with and its date.";
  $("capital-date").max = $("flow-date").max = state.day;
  $("flow-date").min = p.start || "";
  if (!$("flow-date").value || $("flow-date").value < $("flow-date").min || $("flow-date").value > state.day) {
    $("flow-date").value = state.day;
  }
  const nextStamp = [p.capital, p.start || p.suggested_start].join("/");
  if (profileStamp !== nextStamp) {
    if (document.activeElement !== $("capital-amount")) $("capital-amount").value = p.capital ?? "";
    if (document.activeElement !== $("capital-date")) $("capital-date").value = p.start || p.suggested_start;
    profileStamp = nextStamp;
  }
  $("capital-save").disabled = busy;
  $("flow-save").disabled = busy;
  $("cash-flow-section").hidden = !configured;
  const flows = (p.flows || []).slice().reverse();
  const flowHtml = flows.length ? "<table><thead><tr><th scope='col'>Date</th><th scope='col'>Type</th><th scope='col'>Amount</th><th scope='col'>Action</th></tr></thead><tbody>" +
    flows.map((flow) => "<tr><td>" + escapeHTML(formatDay(flow.day)) + "</td><td>" + (flow.amount > 0 ? "Deposit" : "Withdrawal") +
      "</td><td>" + escapeHTML(price(Math.abs(flow.amount))) + "</td><td><button class='flow-remove' type='button' data-flow='" +
      escapeHTML(flow.id) + "'" + (busy ? " disabled" : "") + ">Remove</button></td></tr>").join("") + "</tbody></table>" :
    "<p>No additional cash flows.</p>";
  if ($("cash-flow-list").dataset.rendered !== flowHtml) {
    $("cash-flow-list").innerHTML = flowHtml;
    $("cash-flow-list").dataset.rendered = flowHtml;
  }
  drawHistory();
}

let historyGeometry;
function drawHistory() {
  const width = historyCanvas.clientWidth, height = historyCanvas.clientHeight;
  if (!width || page !== "overview") return;
  const ratio = window.devicePixelRatio || 1;
  if (historyCanvas.width !== Math.round(width * ratio) || historyCanvas.height !== Math.round(height * ratio)) {
    historyCanvas.width = Math.round(width * ratio);
    historyCanvas.height = Math.round(height * ratio);
  }
  const ctx = historyCanvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const data = performanceData();
  const points = (historyMode === "equity" ? data.equity_series : data.pnl_series) || [];
  $("history-tip").hidden = true;
  $("history-empty").hidden = Boolean(points.length);
  historyGeometry = undefined;
  if (!points.length) return;

  const left = 56, right = width - 14, top = 13, bottom = height - 25;
  const dates = points.map(([day]) => Date.parse(day));
  const amounts = points.map(([, amount]) => amount);
  const min = Math.min(...amounts), max = Math.max(...amounts);
  const pad = Math.max(1, (max - min) * .16);
  const yMin = min - pad, yMax = max + pad;
  const start = dates[0], span = Math.max(dayMs, dates.at(-1) - start);
  const x = (i) => points.length === 1 ? (left + right) / 2 : left + (dates[i] - start) / span * (right - left);
  const y = (value) => bottom - (value - yMin) / (yMax - yMin) * (bottom - top);
  historyGeometry = {points, x};
  ctx.font = "10px monospace";
  ctx.textAlign = "right";
  ctx.fillStyle = "#94a398";
  ctx.strokeStyle = "#263027";
  ctx.lineWidth = 1;
  for (const amount of [yMin, (yMin + yMax) / 2, yMax]) {
    ctx.beginPath(); ctx.moveTo(left, y(amount)); ctx.lineTo(right, y(amount)); ctx.stroke();
    ctx.fillText(compactMoney.format(amount), left - 5, y(amount) + 3);
  }
  ctx.textAlign = "center";
  const marks = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  for (const i of marks) {
    if (i > 0 && i < points.length - 1 && Math.min(x(i) - x(0), x(points.length - 1) - x(i)) < 62) continue;
    ctx.fillText(points[i][0].slice(5), Math.min(right - 10, x(i)), height - 5);
  }
  const color = historyMode === "pnl" && amounts.at(-1) < 0 ? "#ff858e" : "#53e6a2";
  const line = () => {
    ctx.beginPath();
    amounts.forEach((amount, i) => { if (i) ctx.lineTo(x(i), y(amount)); else ctx.moveTo(x(i), y(amount)); });
  };
  if (points.length > 1) {
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, color + "42"); gradient.addColorStop(1, color + "05");
    line();
    ctx.lineTo(x(points.length - 1), bottom); ctx.lineTo(x(0), bottom); ctx.closePath();
    ctx.fillStyle = gradient; ctx.fill();
    line(); ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
  }
  const i = historyIndex == null ? points.length - 1 : Math.min(historyIndex, points.length - 1);
  ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x(i), y(amounts[i]), 4, 0, Math.PI * 2); ctx.fill();
  if (historyIndex != null) {
    const tip = $("history-tip");
    tip.textContent = formatDay(points[i][0]) + " · " + price(amounts[i]);
    tip.style.left = Math.max(0, Math.min(width - 196, x(i) + 7)) + "px";
    tip.style.top = Math.max(0, y(amounts[i]) - 30) + "px";
    tip.hidden = false;
  }
}

function inspectHistory(event) {
  if (!historyGeometry) return;
  const {points, x} = historyGeometry;
  const clicked = event.clientX - historyCanvas.getBoundingClientRect().left;
  historyIndex = points.reduce((nearest, _, i) => Math.abs(clicked - x(i)) < Math.abs(clicked - x(nearest)) ? i : nearest, 0);
  drawHistory();
}

historyCanvas.addEventListener("click", inspectHistory);
historyCanvas.addEventListener("pointermove", (event) => { if (event.pointerType === "mouse") inspectHistory(event); });
historyCanvas.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") { historyIndex = null; drawHistory(); } });
historyCanvas.addEventListener("keydown", (event) => {
  if (!historyGeometry) return;
  if (event.key === "Escape") historyIndex = null;
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    const last = historyGeometry.points.length - 1;
    historyIndex = Math.min(last, Math.max(0, (historyIndex ?? (event.key === "ArrowLeft" ? last + 1 : -1)) +
      (event.key === "ArrowLeft" ? -1 : 1)));
  } else return;
  drawHistory();
});
new ResizeObserver(drawHistory).observe(historyCanvas);

$("hero-capital").onclick = () => {
  $("capital-settings").open = true;
  $("capital-settings").scrollIntoView({behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start"});
};
$("history-pnl").onclick = () => { historyMode = "pnl"; historyIndex = null; renderPerformance(); };
$("history-equity").onclick = () => { historyMode = "equity"; historyIndex = null; renderPerformance(); };
$("capital-form").onsubmit = (event) => {
  event.preventDefault();
  control("capital", {amount: Number($("capital-amount").value), day: $("capital-date").value});
};
$("cash-flow-form").onsubmit = (event) => {
  event.preventDefault();
  control("cash_flow", {amount: Number($("flow-amount").value), day: $("flow-date").value, kind: $("flow-kind").value});
};
$("cash-flow-list").addEventListener("click", (event) => {
  const id = event.target.closest("[data-flow]")?.dataset.flow;
  if (id) control("remove_cash_flow", {id});
});

const canvas = $("pnl-chart");
let hover = null;
let chartPinned = false;
let geometry;

function drawChart() {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || page !== "overview") return;
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const ctx = canvas.getContext("2d");
  const points = state.metrics.chart;
  const left = 52, right = width - 12, top = 15, bottom = height - 25;
  const allY = points.map((point) => point[1]);
  const high = Math.max(0, ...allY), low = Math.min(0, ...allY);
  const padding = Math.max(5, (high - low) * .14);
  const yMax = high + padding, yMin = low - padding;
  const x = (m) => left + m / 375 * (right - left);
  const y = (pnl) => bottom - (pnl - yMin) / (yMax - yMin) * (bottom - top);
  geometry = {left, right};
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.font = "10px monospace";
  ctx.lineWidth = 1;
  const axes = state.metrics.trades ? [yMax, (yMax + yMin) / 2, yMin] : [yMax, 0, yMin];
  for (const label of axes) {
    const py = y(label);
    ctx.strokeStyle = "#263027";
    ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
    ctx.fillStyle = "#94a398";
    ctx.textAlign = "right";
    ctx.fillText("₹" + Math.round(label), left - 6, py + 3);
  }
  ctx.textAlign = "center";
  const ticks = width < 460 ? [0, 135, 255, 375] : [0, 75, 150, 225, 300, 375];
  for (const m of ticks) ctx.fillText(minuteLabel(m), Math.max(left, Math.min(right - 10, x(m))), height - 5);
  $("chart-tooltip").hidden = true;
  if (points.length < 2) return;
  const path = () => {
    ctx.beginPath();
    points.forEach(([m, pnl], i) => { if (i === 0) ctx.moveTo(x(m), y(pnl)); else ctx.lineTo(x(m), y(pnl)); });
  };
  const color = state.metrics.pnl < 0 ? "#ff858e" : "#53e6a2";
  const fade = ctx.createLinearGradient(0, top, 0, bottom);
  fade.addColorStop(0, color + "40"); fade.addColorStop(1, color + "00");
  path();
  ctx.lineTo(x(points.at(-1)[0]), bottom); ctx.lineTo(left, bottom); ctx.closePath();
  ctx.fillStyle = fade; ctx.fill();
  path(); ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
  if (hover != null) {
    const [m, pnl] = points.reduce((nearest, point) => Math.abs(point[0] - hover) < Math.abs(nearest[0] - hover) ? point : nearest);
    ctx.strokeStyle = "#50675a";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x(m), top); ctx.lineTo(x(m), bottom); ctx.stroke();
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x(m), y(pnl), 4, 0, Math.PI * 2); ctx.fill();
    const tooltip = $("chart-tooltip");
    tooltip.textContent = minuteLabel(m) + " · " + price(pnl);
    tooltip.style.left = Math.max(3, Math.min(width - 122, x(m) + 7)) + "px";
    tooltip.style.top = Math.max(0, y(pnl) - 30) + "px";
    tooltip.hidden = false;
  }
}

function chartPointer(event) {
  if (!geometry) return;
  const {left, right} = geometry;
  hover = (event.clientX - canvas.getBoundingClientRect().left - left) / (right - left) * 375;
  drawChart();
}

canvas.addEventListener("pointermove", (event) => { if (!chartPinned && event.pointerType !== "touch") chartPointer(event); });
canvas.addEventListener("pointerleave", () => { if (!chartPinned) { hover = null; drawChart(); } });
canvas.addEventListener("click", (event) => { chartPinned = true; chartPointer(event); });
canvas.addEventListener("keydown", (event) => {
  const points = state.metrics.chart;
  if (points.length < 2) return;
  if (event.key === "Escape") {
    chartPinned = false;
    hover = null;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    chartPinned = true;
    const next = event.key === "ArrowLeft" ? points.findLast(([m]) => m < (hover ?? Infinity)) :
      points.find(([m]) => m > (hover ?? -Infinity));
    hover = (next || (event.key === "ArrowLeft" ? points[0] : points.at(-1)))[0];
  } else return;
  drawChart();
});
canvas.addEventListener("blur", () => { chartPinned = false; hover = null; drawChart(); });
new ResizeObserver(drawChart).observe(canvas);

function setSelection(from, to, follow = false, moveMonth = false) {
  if (!from || !to) return;
  from = from > state.day ? state.day : from;
  to = to > state.day ? state.day : to;
  selection = {from: from < to ? from : to, to: from < to ? to : from};
  followToday = follow;
  if (moveMonth) month = new Date(selection.from.slice(0, 7) + "-01T00:00:00Z");
}

function applySelection(from, to, follow = false) {
  setSelection(from, to, follow, true);
  // Replace the calendar deep link as the user edits its range.
  if (location.hash !== "#journal") history.replaceState(null, "", "#journal");
  renderJournal();
}

function openJournalDate(day) {
  $("journal-search").value = "";
  $("journal-side").value = $("journal-status").value = "all";
  focusJournal = true;
  const hash = "#journal?date=" + day;
  if (location.hash === hash) navigate();
  else location.hash = hash;
}

let calendarAnimation;
function moveMonth(delta) {
  month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + delta, 1));
  renderCalendar();
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  calendarAnimation?.cancel();
  calendarAnimation = $("calendar").animate(
    [{opacity: .42, transform: "translateX(" + (delta * 6) + "px)"}, {opacity: 1, transform: "translateX(0)"}],
    {duration: 170, easing: "ease-out"}
  );
}

$("calendar").addEventListener("click", (event) => {
  const day = event.target.closest("[data-date]")?.dataset.date;
  if (day) openJournalDate(day);
});
$("month-prev").onclick = () => moveMonth(-1);
$("month-next").onclick = () => moveMonth(1);
$("range-today").onclick = () => applySelection(state.day, state.day, true);
$("date-from").onchange = () => applySelection($("date-from").value, selection.to);
$("date-to").onchange = () => applySelection(selection.from, $("date-to").value);
$("today-trades-link").onclick = (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  openJournalDate(state.day);
};
$("journal-search").oninput = renderJournal;
$("journal-charge-columns").onchange = renderJournal;
for (const id of ["journal-side", "journal-status", "journal-sort"]) $(id).onchange = renderJournal;
$("journal-table").addEventListener("click", (event) => {
  const button = event.target.closest("[data-trade]");
  if (!button) return;
  const trade = (window.journalRangeTrades?.() ?? state.trades).find((item) => item.symbol === button.dataset.trade &&
    (item.day ?? state.day) === (button.dataset.day ?? state.day));
  if (!trade) return;
  const dialog = $("trade-dialog");
  dialog.dataset.symbol = trade.symbol;
  dialog.dataset.day = trade.day ?? state.day;
  renderTradeDetail(trade);
  dialog.showModal();
});
$("print-page").onclick = () => window.print();
$("print-detail").onclick = () => window.print();
$("feed-link").onclick = () => { location.hash = "feed"; };
$("universe").onchange = () => { universeDirty = true; $("custom-field").hidden = $("universe").value !== "Custom"; };
$("custom-symbols").oninput = () => { universeDirty = true; };
$("universe-form").onsubmit = (event) => {
  event.preventDefault();
  control("universe", {universe: $("universe").value, custom: $("custom-symbols").value});
};
$("token-form").onsubmit = (event) => { event.preventDefault(); control("verify", {token: $("token").value.trim()}); };
for (const button of document.querySelectorAll("[data-action]")) button.onclick = () => control(button.dataset.action);
$("scanner-search").oninput = renderScanner;
$("scanner-filter").onchange = renderScanner;
window.addEventListener("hashchange", navigate);
navigate();
tick();
poll();
setInterval(tick, 1000);
setInterval(poll, 2500);
setInterval(pollQuotes, 1000);
