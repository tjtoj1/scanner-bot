#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_exit_quote.mjs — the exit's own bid/ask, quote age and worst-case
// P&L in outcomes_lab.jsonl. OBSERVATION ONLY.
//
// Three things are being asserted, in this order of importance:
//   1. none of it can reach a decision, a gate, an order or a threshold;
//   2. a missing or unusable quote records null, never a guess and never
//      a 0 that would read as "the quote was fresh";
//   3. the arithmetic is the conservative pairing the brief asked for —
//      ASK paid at entry, BID received at exit, the real STOP fill in
//      place of the bid when there is one.
//
// logTrade and the helpers are lifted out of scan_lab.js BY TEXT and run
// with fs stubbed and the clock frozen, so what is tested is the shipped
// code. grab() throws when a regex stops matching, so a drifting source
// fails loudly instead of passing vacuously.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import { execFileSync } from "node:child_process";

const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("scan_lab.js", "utf8"));
// PINNED, not read from origin/main: this suite compares the new record
// against the shape before the change, so it needs the file as it was.
// 7b7e125a is the commit this change was made against.
const BASE_SHA = "7b7e125a";
const BASE = lf(execFileSync("git", ["show", `${BASE_SHA}:scan_lab.js`],
  { encoding: "utf8", maxBuffer: 1 << 28 }));
const CODE = SRC.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");

const grab = (re, what, text = SRC) => {
  const m = text.match(re);
  if (!m) throw new Error(`extraction failed (${what}) — the source no longer matches this regex`);
  return m[0];
};

let pass = 0, fail = 0;
const check = (name, ok, got, want) => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "✔" : "✖"} ${name}`);
  if (!ok) {
    console.log(`      got:  ${typeof got === "string" ? got : JSON.stringify(got)}`);
    console.log(`      want: ${typeof want === "string" ? want : JSON.stringify(want)}`);
  }
};

const RE = {
  stamp:   /function quoteStamp\(t\) \{[\s\S]*?\n\}/,
  age:     /function quoteAgeSec\(t, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  worst:   /function worstCasePnlOrNull\(pos, exitLegs, exitFill, reason\) \{[\s\S]*?\n\}/,
  logT:    /function logTrade\(pos, symbol, exitPremium, reason, fillSource, exitStockPrice, exitFill = null, exitLegs = null\) \{[\s\S]*?\n\}/,
  legs:    /async function getQuoteLegs\(optSym\) \{[\s\S]*?\n\}/,
  close:   /async function closePosition\(state, symbol, pos, exitPremium, reason, fillSource, skipSell = false\) \{[\s\S]*?\n\}/,
  monitor: /async function monitorPosition\(state, strategy, symbol\) \{[\s\S]*?\n\}\n/,
};

const FROZEN = Date.parse("2026-12-10T18:30:40Z");

// logTrade and its two helpers, with fs stubbed and the clock frozen.
// `Date` is passed in as a PARAMETER named Date, because declaring a
// local const Date inside the body that reads the global Date is a
// temporal-dead-zone error.
function mk() {
  const written = [];
  const fsStub = { readFileSync: () => "", appendFileSync: (_f, l) => written.push(l) };
  const FrozenDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [FROZEN])); }
    static now() { return FROZEN; }
  };
  const fn = new Function("fs", "getToday", "Date", `
${grab(RE.stamp, "quoteStamp")}
${grab(RE.age, "quoteAgeSec")}
${grab(RE.worst, "worstCasePnlOrNull")}
${grab(RE.logT, "logTrade")}
return { logTrade, quoteStamp, quoteAgeSec, worstCasePnlOrNull };
`)(fsStub, () => "2026-12-10", FrozenDate);
  return { ...fn, written };
}

// A position as scanEntry leaves it: entry ask captured, a real entry
// fill, three contracts.
const POS = () => ({
  signal: "CALL", optionSymbol: "SPY261210C00725000", strike: 725,
  entryPremium: 1.00, qty: 3, entryTime: 1796000000000, msgId: null,
  ladder1: false, ladder2: false, stopPct: null, peakPct: 4.2,
  stopOrderId: "stop-1", hardStopPrice: 0.65,
  entryConditions: { x: 1 }, strategyVersion: 1,
  entryFillPrice: 1.04, entryFillConfirmed: true,
  fillSourceEntry: "entry_order", entryFilledAt: null,
  entryBid: 0.95, entryAsk: 1.05, entrySpreadPct: 10.0,
});
const LEGS = (bid, ask, t) => ({ bid, ask, mid: (bid + ask) / 2, t: t ?? null });
const rec = (m, { pos = POS(), exitPremium = 1.20, reason = "ladder_stop",
                  fillSource = "order_fill", exitStockPrice = 726.1,
                  exitFill = null, exitLegs = null } = {}) => {
  m.written.length = 0;
  m.logTrade(pos, "SPY", exitPremium, reason, fillSource, exitStockPrice, exitFill, exitLegs);
  return m.written.length ? JSON.parse(m.written[0]) : null;
};

console.log("════════════════════════════════════════════════════════════");
console.log(" test_exit_quote — exit bid/ask, quote age, worst-case P&L");
console.log(`  base: ${BASE_SHA}`);
console.log("════════════════════════════════════════════════════════════");

// ── 1) OBSERVATION ONLY: none of it can reach a decision ─────────────
console.log("\n── 1) it cannot reach a decision, a gate or an order ──");
{
  const worst = grab(RE.worst, "worstCasePnlOrNull");
  const age = grab(RE.age, "quoteAgeSec");
  const stamp = grab(RE.stamp, "quoteStamp");
  for (const [label, body] of [["worstCasePnlOrNull", worst], ["quoteAgeSec", age], ["quoteStamp", stamp]]) {
    check(`${label} places no order and makes no request`,
      !/alpaca\(|fetch|\/orders|getQuote|getBars/.test(body), "reaches out", "pure");
    check(`${label} writes nothing`,
      !/appendFileSync|writeFileSync|saveState/.test(body), "writes", "pure");
    check(`${label} reads no threshold or strategy parameter`,
      !/strategy|params|volumeMultiplier|tradeBudget|STOP_|LIMIT|MAX_|PROFIT_FLOOR/.test(body),
      "reads strategy state", "clean");
  }
  // The results are written and never read back.
  check("no branch anywhere is taken on worstCasePnl",
    !/if \([^\n]*worstCasePnl/.test(CODE) && !/worstCasePnl\s*[<>=]/.test(CODE),
    "branched on", "write-only");
  check("no branch anywhere is taken on exitBid / exitAsk / exitQuoteAgeSec",
    !/if \([^\n]*\b(exitBid|exitAsk|exitQuoteAgeSec|exitSpreadPct)\b/.test(CODE),
    "branched on", "write-only");
  // The captured legs must not gate anything either — including whether
  // the trade gets logged at all, which would silently drop records.
  check("the logTrade call is UNCONDITIONAL — exitLegs cannot gate it",
    /\n  logTrade\(pos, symbol, exitPremium, reason, fillSource, exitStockPrice, exitFill, exitLegs\);\n/.test(SRC),
    "the call is conditional", "unconditional");
  check("exitLegs never appears in a condition inside closePosition",
    !/if \([^\n)]*\bexitLegs\b/.test(grab(RE.close, "closePosition"))
    && !/\bexitLegs\b[^\n]*\?[^\n]*:/.test(grab(RE.close, "closePosition").replace(/^.*exitLegs = .*$/gm, "")),
    "used as a condition", "only passed along");
  check("closePosition's own early returns are unchanged in number",
    (grab(RE.close, "closePosition").match(/\n    return;\n/g) || []).length
    === (grab(RE.close, "closePosition@base", BASE).match(/\n    return;\n/g) || []).length,
    "an exit path moved", "unchanged");
  check("each of the five fields appears exactly once in the file",
    ["exitBid:", "exitAsk:", "exitSpreadPct:", "exitQuoteAgeSec:", "worstCasePnl:"]
      .every(f => (CODE.split(f).length - 1) === 1),
    ["exitBid:", "exitAsk:", "exitSpreadPct:", "exitQuoteAgeSec:", "worstCasePnl:"]
      .map(f => [f, CODE.split(f).length - 1]), "one each");
  // monitorPosition is the hot loop; it must be untouched.
  check("monitorPosition() is byte-identical to the base — the monitor loop is untouched",
    grab(RE.monitor, "monitor") === grab(RE.monitor, "monitor@base", BASE),
    "changed", "identical");
  check("the pnl and pnlPct lines are byte-identical to the base",
    /const pnlPct = \(exitPremium - pos\.entryPremium\) \/ pos\.entryPremium \* 100;/.test(SRC)
    && /const pnl = Math\.round\(\(exitPremium - pos\.entryPremium\) \* pos\.qty \* 100\);/.test(SRC),
    "changed", "identical");
}

// ── 2) ONE fetch, and only when a position is closing ────────────────
console.log("\n── 2) one fetch at exit, after the sell, never per cycle ──");
{
  const close = grab(RE.close, "closePosition");
  check("exactly one getQuoteLegs call in closePosition",
    (close.match(/getQuoteLegs\(/g) || []).length === 1, (close.match(/getQuoteLegs\(/g) || []).length, 1);
  check("…and no new endpoint was introduced: it reuses getQuoteLegs",
    (SRC.match(/options\/quotes\/latest/g) || []).length
    === (BASE.match(/options\/quotes\/latest/g) || []).length,
    (SRC.match(/options\/quotes\/latest/g) || []).length,
    (BASE.match(/options\/quotes\/latest/g) || []).length);
  check("monitorPosition itself never fetches legs",
    !/getQuoteLegs\(/.test(grab(RE.monitor, "monitor")), "fetches", "does not");
  // Ordering: the sell POST must come BEFORE the legs capture, so the
  // sell is never delayed by a quote round-trip.
  const sellAt = close.indexOf('side: "sell"');
  const legsAt = close.indexOf("getQuoteLegs(");
  check("the sell order is placed BEFORE the legs are captured",
    sellAt > -1 && legsAt > sellAt, { sellAt, legsAt }, "sell first");
  check("…and the exit-fill lookup also precedes it, as it already did",
    close.indexOf("getSellFill(") < legsAt, "after", "before");
  check("the capture is wrapped so a throw costs a null field, not the close",
    /try \{ exitLegs = await getQuoteLegs\(pos\.optionSymbol\); \}\n *catch \(e\) \{[^\n]*non-fatal/.test(close),
    "unguarded", "guarded");
  check("getQuoteLegs still returns null on a bad or missing quote",
    /if \(!q \|\| !Number\.isFinite\(q\.ap\) \|\| !Number\.isFinite\(q\.bp\) \|\| q\.ap <= 0\) return null;/
      .test(grab(RE.legs, "legs")), "filter changed", "unchanged");
}

// ── 3) the quote stamp and its age ───────────────────────────────────
console.log("\n── 3) the quote's own age, or null — never 0 ──");
{
  const a = mk();
  check("a usable RFC3339 stamp is kept verbatim",
    a.quoteStamp("2026-12-10T18:30:00Z") === "2026-12-10T18:30:00Z");
  check("a missing stamp is null", a.quoteStamp(undefined) === null && a.quoteStamp(null) === null);
  check("a non-string stamp is null", a.quoteStamp(12345) === null && a.quoteStamp({}) === null);
  check("an unparsable stamp is null", a.quoteStamp("not a date") === null);

  check("age of a 40-second-old quote is 40",
    a.quoteAgeSec("2026-12-10T18:30:00Z", FROZEN) === 40,
    a.quoteAgeSec("2026-12-10T18:30:00Z", FROZEN), 40);
  check("age of a 15-minute-old quote is 900 — what a delayed feed would show",
    a.quoteAgeSec("2026-12-10T18:15:40Z", FROZEN) === 900,
    a.quoteAgeSec("2026-12-10T18:15:40Z", FROZEN), 900);
  check("a missing stamp gives NULL, not 0",
    a.quoteAgeSec(undefined, FROZEN) === null && a.quoteAgeSec(null, FROZEN) === null,
    a.quoteAgeSec(undefined, FROZEN), null);
  check("an unparsable stamp gives null too", a.quoteAgeSec("nope", FROZEN) === null);
  check("the default clock is used when none is passed",
    typeof a.quoteAgeSec("2026-12-10T18:30:00Z") === "number");
}

// ── 4) the four quote fields on the record ───────────────────────────
console.log("\n── 4) exitBid / exitAsk / exitSpreadPct / exitQuoteAgeSec ──");
{
  const a = mk();
  const r = rec(a, { exitLegs: LEGS(1.18, 1.22, "2026-12-10T18:30:00Z") });
  check("exitBid is the bid", r.exitBid === 1.18, r.exitBid, 1.18);
  check("exitAsk is the ask", r.exitAsk === 1.22, r.exitAsk, 1.22);
  check("exitSpreadPct is (ask-bid)/mid as a percentage, 3 decimals",
    r.exitSpreadPct === 3.333, r.exitSpreadPct, 3.333);
  check("exitQuoteAgeSec is the quote's own age in seconds",
    r.exitQuoteAgeSec === 40, r.exitQuoteAgeSec, 40);

  // No legs at all — the whole block is null, nothing invented.
  const n = rec(a, { exitLegs: null });
  check("no quote ⇒ all four are null",
    n.exitBid === null && n.exitAsk === null && n.exitSpreadPct === null && n.exitQuoteAgeSec === null,
    { b: n.exitBid, a: n.exitAsk, s: n.exitSpreadPct, g: n.exitQuoteAgeSec }, "all null");
  check("…and the fields still EXIST, so a reader can tell null from absent",
    "exitBid" in n && "exitAsk" in n && "exitSpreadPct" in n && "exitQuoteAgeSec" in n);

  // Legs present, stamp absent: prices recorded, age unknown.
  const s = rec(a, { exitLegs: LEGS(1.18, 1.22, null) });
  check("a quote with no stamp still records the prices",
    s.exitBid === 1.18 && s.exitAsk === 1.22, { b: s.exitBid, a: s.exitAsk });
  check("…but its age is null, NOT 0", s.exitQuoteAgeSec === null, s.exitQuoteAgeSec, null);

  // Degenerate mid cannot produce Infinity or NaN.
  const z = rec(a, { exitLegs: { bid: 0, ask: 0, mid: 0, t: null } });
  check("a zero mid gives a null spread, not Infinity",
    z.exitSpreadPct === null, z.exitSpreadPct, null);
  const bad = rec(a, { exitLegs: { bid: NaN, ask: 1.2, mid: 1.1, t: null } });
  check("a non-finite bid gives null, not NaN",
    bad.exitBid === null && bad.exitSpreadPct === null, { b: bad.exitBid, s: bad.exitSpreadPct });
  // JSON.stringify writes NaN as `null`, so a round-tripped record CANNOT
  // tell a guarded null from an unguarded NaN. These three assert the
  // guards in the source itself, which is the only place the difference
  // is visible.
  check("exitBid is guarded by Number.isFinite, so a NaN bid cannot be written",
    /exitBid: exitLegs && Number\.isFinite\(exitLegs\.bid\) \? exitLegs\.bid : null,/.test(SRC),
    "unguarded", "guarded");
  check("exitAsk is guarded the same way",
    /exitAsk: exitLegs && Number\.isFinite\(exitLegs\.ask\) \? exitLegs\.ask : null,/.test(SRC),
    "unguarded", "guarded");
  check("exitSpreadPct requires a finite mid ABOVE zero before dividing",
    /Number\.isFinite\(exitLegs\.mid\) && exitLegs\.mid > 0\n *\? \+\(\(exitLegs\.ask - exitLegs\.bid\) \/ exitLegs\.mid \* 100\)\.toFixed\(3\) : null,/
      .test(SRC), "divides unguarded", "guarded");
  check("…and all three legs are checked finite before the division",
    /exitSpreadPct: exitLegs && Number\.isFinite\(exitLegs\.bid\) && Number\.isFinite\(exitLegs\.ask\)\n *&& Number\.isFinite\(exitLegs\.mid\)/
      .test(SRC), "partial", "all three");
}

// ── 5) worstCasePnl — the conservative pairing ───────────────────────
console.log("\n── 5) worstCasePnl: ask in, bid out ──");
{
  const a = mk();
  // bid 1.18 out, ask 1.05 in, 3 contracts ⇒ (1.18-1.05)*3*100 = 39
  const r = rec(a, { exitLegs: LEGS(1.18, 1.22, "2026-12-10T18:30:00Z") });
  check("bid out minus ask in, times qty times 100",
    r.worstCasePnl === 39, r.worstCasePnl, 39);
  check("…and it is BELOW the reported pnl, which is mid-to-mid",
    r.worstCasePnl < r.pnl, { worst: r.worstCasePnl, reported: r.pnl }, "worst < reported");

  // A real STOP fill replaces the bid.
  const stop = { price: 1.10, confirmed: true, source: "stop_order", filledAt: null };
  const rs = rec(a, { reason: "alpaca_stop", exitFill: stop, exitLegs: LEGS(1.18, 1.22, null) });
  check("a confirmed STOP fill is used instead of the bid",
    rs.worstCasePnl === Math.round((1.10 - 1.05) * 3 * 100), rs.worstCasePnl, 15);
  // A sell_order fill is deliberately NOT used — the brief said stop fill.
  const sell = { price: 1.10, confirmed: true, source: "sell_order", filledAt: null };
  const rv = rec(a, { exitFill: sell, exitLegs: LEGS(1.18, 1.22, null) });
  check("a confirmed sell_order fill is NOT used — the bid is, per the brief",
    rv.worstCasePnl === 39, rv.worstCasePnl, 39);
  // An unconfirmed stop fill is not trusted.
  const unconf = { price: 1.10, confirmed: false, source: "stop_order", filledAt: null };
  const ru = rec(a, { reason: "alpaca_stop", exitFill: unconf, exitLegs: LEGS(1.18, 1.22, null) });
  check("an UNCONFIRMED stop fill falls back to the bid",
    ru.worstCasePnl === 39, ru.worstCasePnl, 39);

  // All-or-nothing.
  check("no exit quote and no stop fill ⇒ null",
    rec(a, { exitLegs: null }).worstCasePnl === null);
  const noAsk = POS(); noAsk.entryAsk = null;
  check("no entryAsk ⇒ null (older trades have none)",
    rec(a, { pos: noAsk, exitLegs: LEGS(1.18, 1.22, null) }).worstCasePnl === null);
  const zeroAsk = POS(); zeroAsk.entryAsk = 0;
  check("a zero entryAsk ⇒ null, not a free trade",
    rec(a, { pos: zeroAsk, exitLegs: LEGS(1.18, 1.22, null) }).worstCasePnl === null);
  check("an *_est reason ⇒ null, because its exitPremium is invented",
    rec(a, { reason: "alpaca_stop_est", exitLegs: LEGS(1.18, 1.22, null) }).worstCasePnl === null);
  const badQty = POS(); badQty.qty = 0;
  check("a zero qty ⇒ null", rec(a, { pos: badQty, exitLegs: LEGS(1.18, 1.22, null) }).worstCasePnl === null);
  const zeroBid = POS();
  check("a zero bid ⇒ null, not a total loss priced at zero",
    rec(a, { pos: zeroBid, exitLegs: { bid: 0, ask: 0.02, mid: 0.01, t: null } }).worstCasePnl === null);

  // A loss, to be sure the sign is right.
  const loss = rec(a, { exitPremium: 0.70, exitLegs: LEGS(0.68, 0.72, null) });
  check("a losing exit gives a negative worst case",
    loss.worstCasePnl === Math.round((0.68 - 1.05) * 3 * 100), loss.worstCasePnl, -111);
  check("…and it is worse than the reported pnl",
    loss.worstCasePnl < loss.pnl, { worst: loss.worstCasePnl, reported: loss.pnl }, "worse");
}

// ── 6) the record is PURELY additive ────────────────────────────────
console.log("\n── 6) every old field is byte-for-byte what it was ──");
{
  const now = mk();
  const old = (() => {
    const written = [];
    const fsStub = { readFileSync: () => "", appendFileSync: (_f, l) => written.push(l) };
    const FrozenDate = class extends Date {
      constructor(...a) { super(...(a.length ? a : [FROZEN])); }
      static now() { return FROZEN; }
    };
    const RE_OLD = /function logTrade\(pos, symbol, exitPremium, reason, fillSource, exitStockPrice, exitFill = null\) \{[\s\S]*?\n\}/;
    const fn = new Function("fs", "getToday", "Date",
      `${grab(RE_OLD, "logTrade@base", BASE)}\nreturn logTrade;`)(fsStub, () => "2026-12-10", FrozenDate);
    return { logTrade: fn, written };
  })();

  const args = [POS(), "SPY", 1.20, "ladder_stop", "order_fill", 726.1,
                { price: 1.19, confirmed: true, source: "sell_order", filledAt: null }];
  now.written.length = 0; old.written.length = 0;
  now.logTrade(...args, LEGS(1.18, 1.22, "2026-12-10T18:30:00Z"));
  old.logTrade(...args);
  const rNew = JSON.parse(now.written[0]), rOld = JSON.parse(old.written[0]);

  const changed = Object.keys(rOld).filter(k => JSON.stringify(rOld[k]) !== JSON.stringify(rNew[k]));
  check(`no field the OLD version wrote changed (${Object.keys(rOld).length} fields)`,
    changed.length === 0, changed, []);
  const added = Object.keys(rNew).filter(k => !(k in rOld));
  check("exactly five fields were added, in order",
    added.join(",") === "exitBid,exitAsk,exitSpreadPct,exitQuoteAgeSec,worstCasePnl",
    added, ["exitBid", "exitAsk", "exitSpreadPct", "exitQuoteAgeSec", "worstCasePnl"]);
  check("the old serialisation is a literal PREFIX of the new one",
    now.written[0].startsWith(old.written[0].replace(/\}\n?$/, "")),
    "not a prefix", "a prefix");
  check("barClock is still there and still true", rNew.barClock === true);
  check("the base record had none of the five",
    added.every(k => !(k in rOld)) && !/exitBid|worstCasePnl/.test(BASE), "present in base", "absent");
}

// ── 7) nothing else in scan_lab.js moved ────────────────────────────
console.log("\n── 7) no threshold and no other rule moved ──");
{
  for (const [label, re] of [
    ["DEFAULT_STRATEGY", /const DEFAULT_STRATEGY = \{[\s\S]*?\n\};/],
    ["PARAM_BOUNDS", /const PARAM_BOUNDS = \{[\s\S]*?\n\};/],
    ["the session gates", /function marketOpenUtc\(\)[\s\S]*?function isPastLastEntry\(\)[^\n]*\n/],
    ["calcQty()", /function calcQty\([\s\S]*?\n\}/],
    ["alpaca()", /async function alpaca\([\s\S]*?\n\}/],
    ["getQuote()", /async function getQuote\(optSym\) \{[\s\S]*?\n\}/],
    ["snapQuoteLegs()", /async function snapQuoteLegs\(optSym\) \{[\s\S]*?\n\}/],
    ["getOwnedQty()", /async function getOwnedQty\(optionSymbol\) \{[\s\S]*?\n\}/],
    ["fillFromOrder()", /async function fillFromOrder\(orderId, expectedQty, timeoutMs, okSource\) \{[\s\S]*?\n\}/],
    ["the equity guard merge", /function mergeEquityGuard\(a = \{\}, b = \{\}\) \{[\s\S]*?\n\}/],
    ["getTodayRealizedDay()", /function getTodayRealizedDay\(\) \{[\s\S]*?\n\}/],
    ["closedBarsOnly()", /function closedBarsOnly\(bars, nowMs = Date\.now\(\), tf = "15Min"\) \{[\s\S]*?\n\}/],
  ]) {
    check(`${label} byte-identical to ${BASE_SHA}`,
      grab(re, label) === grab(re, `${label}@base`, BASE), "changed", "identical");
  }
  check("getQuote() still returns only the mid, so no caller's meaning changed",
    /return q \? \(q\.ap \+ q\.bp\) \/ 2 : null;/.test(grab(/async function getQuote\(optSym\) \{[\s\S]*?\n\}/, "gq")),
    "changed", "mid only");
  check("getQuoteLegs() bid/ask/mid are unchanged; only `t` was added",
    /return \{ bid: q\.bp, ask: q\.ap, mid: \(q\.ap \+ q\.bp\) \/ 2, t: quoteStamp\(q\.t\) \};/
      .test(grab(RE.legs, "legs")), "changed", "t only");
  check("no order path changed: the POST bodies are byte-identical",
    (SRC.match(/alpaca\("\/orders", "POST"/g) || []).length
    === (BASE.match(/alpaca\("\/orders", "POST"/g) || []).length,
    "order paths moved", "unchanged");
}

// ── 8) scope ─────────────────────────────────────────────────────────
console.log("\n── 8) scope ──");
{
  // Measured from the branch's own non-merge commits, so a state commit
  // landing on main after the branch was cut changes nothing.
  const MERGE_BASE = execFileSync("git", ["merge-base", "HEAD", "origin/main"],
    { encoding: "utf8" }).trim();
  const changed = [...new Set(
    execFileSync("git", ["log", "--no-merges", "--name-only", "--pretty=format:",
      `${MERGE_BASE}..HEAD`], { encoding: "utf8", maxBuffer: 1 << 28 })
      .split("\n").map(s => s.trim()).filter(Boolean))].sort();
  const RUNNER = lf(fs.readFileSync("runner.js", "utf8"));
  const STATE_SET = new Set(
    ((RUNNER.match(/const STATE_FILES = \[[\s\S]*?\n\];/) || [""])[0]
      .match(/"([^"]+)"/g) || []).map(s => s.slice(1, -1)));
  const isRunnerState = f => STATE_SET.has(f)
    || /^(state_|outcomes_|signals_|daypeak_|market_context|report_state|strategy_)[\w-]*\.(json|jsonl)$/.test(f);

  const allowed = new Set(["scan_lab.js", "test_exit_quote.mjs"]);
  // A test suite is never a production file, so the list of suite NAMES
  // does not belong here: each new suite made this check fail with rot
  // rather than a finding. main adopted this predicate in 1ad81f14; this
  // suite came from a branch cut before that and is brought in line now.
  // The production list stays explicit and short.
  const isTestSuite = f => /^test_[\w-]+\.mjs$/.test(f);
  const stray = changed.filter(f => !allowed.has(f) && !isTestSuite(f) && !isRunnerState(f));
  check("scan_lab.js is the only production file touched", stray.length === 0, stray, []);
  check("v21, WVAD and shadow_b.js are untouched",
    !changed.includes("scan_v21.js") && !changed.includes("scan_wvad.js")
    && !changed.includes("shadow_b.js"),
    changed.filter(f => /^(scan_v21|scan_wvad|shadow_b)\./.test(f)), []);
  check("runner.js and the workflows are untouched",
    !changed.includes("runner.js") && !changed.some(f => f.startsWith(".github/")),
    changed.filter(f => f === "runner.js" || f.startsWith(".github/")), []);
  check("the branch's own commits touched no state or outcomes file",
    !changed.some(isRunnerState), changed.filter(isRunnerState), []);
  const landed = changed.length === 0;
  check("the scope is measured from the branch's own commits, not from main's tip",
    landed || changed.every(f => allowed.has(f) || isTestSuite(f) || isRunnerState(f)),
    changed, landed ? "merged — nothing left to measure" : "only this branch's files");
}

console.log("\n════════════════════════════════════════════════════════════");
console.log(` passed ${pass} | failed ${fail}`);
console.log("════════════════════════════════════════════════════════════\n");
process.exit(fail ? 1 : 0);
