#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_lab_closed_bar.mjs — LAB decides on a CLOCK-closed bar.
//
// scan_lab.js used to call the last bar in the response "the currently-
// forming bar" and drop it. The feed releases each bar 15 minutes after
// its stamp, which for a 15-minute bar is the moment it closes, so the
// response has no forming bar to drop and the drop cost a full bar.
// Measured over 558 signals in signals_lab.jsonl, the gap from the used
// bar's close to loggedAt never once fell below 15.01 minutes.
//
// Everything here is lifted out of scan_lab.js BY TEXT and run against a
// FROZEN CLOCK, because the whole change is about what the clock says.
// grab() throws when a regex stops matching, so a drifting source fails
// loudly instead of passing vacuously. The old implementation is lifted
// from origin/main the same way, so the equivalence section compares the
// two real functions and not a paraphrase of either.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import { execFileSync } from "node:child_process";

const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("scan_lab.js", "utf8"));
// PINNED, not read from origin/main. This suite compares the clock-based
// filter against the positional drop it replaced, so it needs the file as
// it was BEFORE the change. Reading origin/main worked only while the
// change was unmerged; the moment it landed, "the old code" became the
// new code and every such comparison inverted. aae0b8f2 is the commit
// this change was made against — the same treatment as the pinned
// BASE_SHA in test_combo_policy, test_daily_stop, test_effective_pnl,
// test_entry_fill and test_signal_shadow.
const BASE_SHA = "aae0b8f23fa743302358a2a0346394686835a38c";
const BASE = lf(execFileSync("git", ["show", `${BASE_SHA}:scan_lab.js`],
  { encoding: "utf8", maxBuffer: 1 << 28 }));
const CODE = SRC.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");

const grab = (re, what, text = SRC) => {
  const m = text.match(re);
  if (!m) throw new Error(`extraction failed (${what}) — the source no longer matches this regex`);
  return m[0];
};

// ─── SCOPE, MEASURED FROM THE BRANCH ITSELF ──────────────────────────
// The files this branch's OWN commits changed, from the point where it
// diverged from main. Diffing against origin/main's tip breaks the moment
// the runner pushes a state commit: those commits live on main and not
// here, so every state file they touch shows up as "changed by us".
// --no-merges also means merging origin/main into this branch contributes
// nothing, so the check keeps passing however far main has moved.
const MERGE_BASE = execFileSync("git", ["merge-base", "HEAD", "origin/main"],
  { encoding: "utf8" }).trim();
const branchOwnFiles = () => [...new Set(
  execFileSync("git", ["log", "--no-merges", "--name-only", "--pretty=format:",
    `${MERGE_BASE}..HEAD`], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\n").map(s => s.trim()).filter(Boolean))].sort();

// The files runner.js syncs to GitHub every cycle, read OUT OF runner.js
// so this list cannot drift from the real one, plus a shape rule for any
// state or log file added later without this suite being updated.
const RUNNER = lf(fs.readFileSync("runner.js", "utf8"));
const RUNNER_STATE_FILES = new Set(
  ((RUNNER.match(/const STATE_FILES = \[[\s\S]*?\n\];/) || [""])[0]
    .match(/"([^"]+)"/g) || []).map(s => s.slice(1, -1)));
const isRunnerState = f => RUNNER_STATE_FILES.has(f)
  || /^(state_|outcomes_|signals_|daypeak_|market_context|report_state|strategy_)[\w-]*\.(json|jsonl)$/.test(f);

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
  closed:  /const BAR_TF_MIN = \d+;[\s\S]*?\nfunction closedBarsOnly\([\s\S]*?\n\}/,
  today:   /function getToday\(\) \{[^\n]*\}/,
  ema:     /function computeEMA\(values, period\) \{[\s\S]*?\n\}/,
  rsi:     /function computeRSI\(closes, period = 14\) \{[\s\S]*?\n\}/,
  vwap:    /function computeVWAP\(bars\) \{[\s\S]*?\n\}/,
  signal:  /function computeSignal\(bars, params\) \{[\s\S]*?\n\}/,
  regime:  /function computeRegime\(bars, params\) \{[\s\S]*?\n\}/,
  sigCode: /const SIG_DECISION_CODE     = \{[^\n]*\};/,
  sigKey:  /function sigKey\(snap, decision, reason\) \{[\s\S]*?\n\}/,
  sigSeen: /function sigSeenHas\(state, snap, decision, reason\) \{[\s\S]*?\n\}/,
  logSig:  /function logSignal\(state, snap, decision, reason\) \{[\s\S]*?\n\}/,
  getBars: /async function getBars\(symbol, tf = "15Min", daysBack = 5\) \{[\s\S]*?\n\}/,
  watch:   /const BAR_SEEN = new Map\(\);[\s\S]*?\nfunction noteDecisionBar\([\s\S]*?\n\}/,
};

// December 2026 ⇒ New York is EST (UTC-5), so 09:30 NY is 14:30Z and a
// 15-minute bar stamped T closes at T+15m.
const T0   = Date.parse("2026-12-08T14:30:00Z");   // 09:30 NY
const STEP = 15 * 60 * 1000;
const iso  = ms => new Date(ms).toISOString();
const at   = i => iso(T0 + i * STEP);

// A rising series, then one bar that breaks out on heavy volume. Built so
// the LAST element is always the breakout, whatever length is sliced off.
const BARS = [];
for (let i = 0; i < 9; i++) {
  const base = 100 + i;
  BARS.push({ t: at(i), o: base, h: base + 0.5, l: base - 0.5, c: base, v: 1000 });
}
// index 8 is the breakout bar: well above the prior highs, volume ×20
BARS[8] = { t: at(8), o: 108, h: 120, l: 107.5, c: 119, v: 20000 };
// index 7 is a milder but still valid breakout, so dropping index 8 also
// yields a signal — the two eras must differ in WHICH bar, not in whether
// a signal exists at all.
BARS[7] = { t: at(7), o: 107, h: 113, l: 106.5, c: 112, v: 18000 };

const PARAMS = { emaFast: 2, emaSlow: 3, breakoutLookback: 2, volAvgLookback: 2, volumeMultiplier: 1.3 };

// The lifted module, with `Date` frozen at `nowMs`. Passed in as a
// PARAMETER named Date, because declaring a local const Date inside the
// body that reads the global Date is a temporal-dead-zone error.
function api(nowMs, { from = SRC } = {}) {
  const FrozenDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [nowMs])); }
    static now() { return nowMs; }
  };
  const appended = [];
  const fsStub = { appendFileSync: (f, line) => appended.push({ f, line }) };
  const body = `
${from === SRC ? grab(RE.closed, "closed", from) : ""}
${grab(RE.today, "getToday", from)}
${grab(RE.ema, "ema", from)}
${grab(RE.rsi, "rsi", from)}
${grab(RE.vwap, "vwap", from)}
${grab(RE.signal, "signal", from)}
${grab(RE.regime, "regime", from)}
${grab(RE.sigCode, "sigCode", from)}
const SIG_SEEN_CAP = 120;
const SIGNALS_FILE = "signals_lab.jsonl";
${grab(RE.sigKey, "sigKey", from)}
${grab(RE.sigSeen, "sigSeenHas", from)}
${grab(RE.logSig, "logSignal", from)}
${from === SRC ? grab(RE.watch, "watch", from) : ""}
return { computeSignal, computeRegime, computeVWAP, computeRSI, computeEMA,
         sigKey, sigSeenHas, logSignal,
         ${from === SRC
           ? "closedBarsOnly, barDurationMs, BAR_MS, BAR_TF_MIN,"
             + " noteDecisionBar, barSeenLoad, barSeenFlush, BAR_SEEN,"
           : ""} };
`;
  const mod = new Function("Date", "fs", "console", body)(FrozenDate, fsStub, console);
  return { ...mod, appended };
}

console.log("════════════════════════════════════════════════════════════");
console.log(" test_lab_closed_bar — LAB decides on a clock-closed bar");
console.log(`  base: ${BASE_SHA.slice(0, 12)}`);
console.log("════════════════════════════════════════════════════════════");

// ── 1) the shared filter, and the exact boundary (ج) ──────────────────
console.log("\n── 1) the boundary is stamp + one timeframe (ج) ──");
{
  const a = api(T0);
  const one = [BARS[0]];                       // stamped 14:30:00Z
  const closeMs = T0 + STEP;                   // 14:45:00Z

  check("(c) at EXACTLY stamp + 15 minutes the bar is closed",
    a.closedBarsOnly(one, closeMs).length === 1, a.closedBarsOnly(one, closeMs).length, 1);
  check("(c) one second EARLIER it is not",
    a.closedBarsOnly(one, closeMs - 1000).length === 0, a.closedBarsOnly(one, closeMs - 1000).length, 0);
  check("(c) one millisecond earlier it is not either",
    a.closedBarsOnly(one, closeMs - 1).length === 0, a.closedBarsOnly(one, closeMs - 1).length, 0);
  check("(c) one second later it still is",
    a.closedBarsOnly(one, closeMs + 1000).length === 1);
  check("the timeframe is 15 minutes", a.BAR_TF_MIN === 15 && a.BAR_MS === 900000,
    { min: a.BAR_TF_MIN, ms: a.BAR_MS }, { min: 15, ms: 900000 });
  check("a 5Min timeframe is measured against 5 minutes, not 15",
    a.barDurationMs("5Min") === 300000
    && a.closedBarsOnly(one, T0 + 300000, "5Min").length === 1
    && a.closedBarsOnly(one, T0 + 299000, "5Min").length === 0,
    a.barDurationMs("5Min"), 300000);
  check("an unknown timeframe falls back to the 15-minute default",
    a.barDurationMs("weird") === a.BAR_MS, a.barDurationMs("weird"), a.BAR_MS);

  // Hostile input must not throw: a bad stamp is not closed, it is absent.
  check("a bar with no stamp is dropped, not thrown on",
    a.closedBarsOnly([{ c: 1 }], closeMs).length === 0);
  check("a bar with an unparsable stamp is dropped",
    a.closedBarsOnly([{ t: "not a date", c: 1 }], closeMs).length === 0);
  check("a non-array is an empty result, not a throw",
    a.closedBarsOnly(null, closeMs).length === 0 && a.closedBarsOnly(undefined).length === 0);
  check("order is preserved oldest-first",
    a.closedBarsOnly(BARS, T0 + 99 * STEP).map(b => b.t).join() === BARS.map(b => b.t).join());
  check("the filter is idempotent — applying it twice changes nothing",
    a.closedBarsOnly(a.closedBarsOnly(BARS, T0 + 5 * STEP), T0 + 5 * STEP).length
    === a.closedBarsOnly(BARS, T0 + 5 * STEP).length);
  check("…and a LATER clock on an already-filtered array adds nothing",
    a.closedBarsOnly(a.closedBarsOnly(BARS, T0 + 5 * STEP), T0 + 99 * STEP).length
    === a.closedBarsOnly(BARS, T0 + 5 * STEP).length,
    "grew", "unchanged");
}

// ── 2) a DELAYED feed: the last bar is closed and IS used (أ) ─────────
console.log("\n── 2) delayed feed: the last closed bar is used (أ) ──");
{
  // What the live feed actually hands over: bars 0..8 released, the
  // newest (index 8, stamped 16:30Z) released at 16:45Z = its own close.
  // No partial bar exists in the response at all.
  const delivered = BARS.slice(0, 9);
  const nowMs = T0 + 9 * STEP + 40 * 1000;   // 16:45:40Z — 40s after release
  const a = api(nowMs);
  const o = api(nowMs, { from: BASE });

  const sNew = a.computeSignal(delivered, PARAMS);
  const sOld = o.computeSignal(delivered, PARAMS);

  check("(a) every delivered bar is closed by the clock",
    a.closedBarsOnly(delivered).length === 9, a.closedBarsOnly(delivered).length, 9);
  check("(a) the NEW code decides on the newest closed bar",
    sNew && sNew.barTime === at(8), sNew && sNew.barTime, at(8));
  check("(a) the OLD code decided on the one before it",
    sOld && sOld.barTime === at(7), sOld && sOld.barTime, at(7));
  check("(a) that is one whole 15-minute bar of staleness removed",
    Date.parse(sNew.barTime) - Date.parse(sOld.barTime) === STEP,
    (Date.parse(sNew.barTime) - Date.parse(sOld.barTime)) / 60000, 15);
  check("(a) the signal bar's close is the newest close available",
    sNew.lastClose === BARS[8].c, sNew.lastClose, BARS[8].c);
  check("(a) and the volume is that bar's volume",
    sNew.lastVolume === BARS[8].v, sNew.lastVolume, BARS[8].v);
  check("(a) both eras do produce a signal — the difference is WHICH bar",
    !!sNew.signal && !!sOld.signal, { now: sNew.signal, old: sOld.signal }, "both set");
  // The lag the production log measured, reproduced: the old code's
  // decision bar had closed a full bar before the new code's.
  const lagOld = (nowMs - (Date.parse(sOld.barTime) + STEP)) / 60000;
  const lagNew = (nowMs - (Date.parse(sNew.barTime) + STEP)) / 60000;
  check("(a) old lag from the used bar's close is over 15 minutes",
    lagOld > 15, +lagOld.toFixed(2), "> 15");
  check("(a) new lag is under one minute",
    lagNew < 1, +lagNew.toFixed(2), "< 1");
}

// ── 3) a REAL-TIME feed: the forming bar is ignored (ب) ───────────────
console.log("\n── 3) real-time feed: the forming bar is ignored (ب) ──");
{
  // A feed that DOES hand over a partial bar for the interval in
  // progress: bars 0..8, and index 8 is still forming because the clock
  // has not reached its close.
  const delivered = BARS.slice(0, 9);
  const nowMs = T0 + 8 * STEP + 3 * 60 * 1000;  // 3 minutes into bar 8
  const a = api(nowMs);

  check("(b) the forming bar is not counted as closed",
    a.closedBarsOnly(delivered).length === 8, a.closedBarsOnly(delivered).length, 8);
  check("(b) …and it is specifically the last one that is excluded",
    a.closedBarsOnly(delivered).every(b => b.t !== at(8)), "index 8 present", "index 8 excluded");
  const sNew = a.computeSignal(delivered, PARAMS);
  check("(b) the signal bar is the last CLOSED bar, not the forming one",
    sNew && sNew.barTime === at(7), sNew && sNew.barTime, at(7));
  check("(b) the forming bar's close never reaches the signal",
    sNew.lastClose === BARS[7].c && sNew.lastClose !== BARS[8].c, sNew.lastClose, BARS[7].c);

  // (هـ) EQUIVALENCE: when the feed does return a forming bar, the new
  // code and the old code see the same set and must agree exactly.
  const o = api(nowMs, { from: BASE });
  const sOld = o.computeSignal(delivered, PARAMS);
  check("(e) with a forming bar present, new and old computeSignal agree EXACTLY",
    JSON.stringify(sNew) === JSON.stringify(sOld), JSON.stringify(sNew), JSON.stringify(sOld));
  check("(e) …including the EMAs",
    sNew.emaFast === sOld.emaFast && sNew.emaSlow === sOld.emaSlow,
    { f: sNew.emaFast, s: sNew.emaSlow }, { f: sOld.emaFast, s: sOld.emaSlow });
  check("(e) …the breakout window",
    sNew.breakoutHigh === sOld.breakoutHigh && sNew.breakoutLow === sOld.breakoutLow,
    { h: sNew.breakoutHigh, l: sNew.breakoutLow }, { h: sOld.breakoutHigh, l: sOld.breakoutLow });
  check("(e) …the volume ratio",
    sNew.volRatio === sOld.volRatio, sNew.volRatio, sOld.volRatio);
  check("(e) …and the regime", sNew.regime === sOld.regime, sNew.regime, sOld.regime);
  check("(e) computeRegime agrees too",
    a.computeRegime(delivered, PARAMS) === o.computeRegime(delivered, PARAMS),
    a.computeRegime(delivered, PARAMS), o.computeRegime(delivered, PARAMS));

  // Fed EXACTLY the same closed bars, with no forming bar at all, the new
  // function must reproduce the old function's arithmetic bar for bar.
  const closedOnly = BARS.slice(0, 8);
  const later = api(T0 + 99 * STEP);
  const olderPlusForming = api(T0 + 99 * STEP, { from: BASE });
  const sA = later.computeSignal(closedOnly.concat([{ ...BARS[8] }]), PARAMS);
  const sB = olderPlusForming.computeSignal(closedOnly.concat([{ ...BARS[8] }]), PARAMS);
  check("(e) same 8 closed bars + a 9th: new(clock) and old(positional) differ",
    sA.barTime !== sB.barTime, { now: sA.barTime, old: sB.barTime }, "different");
  check("(e) …because the 9th is closed by then, which is the whole point",
    sA.barTime === at(8) && sB.barTime === at(7), { now: sA.barTime, old: sB.barTime },
    { now: at(8), old: at(7) });
}

// ── 4) the same bar never signals twice (د) ───────────────────────────
console.log("\n── 4) the same bar does not signal twice (د) ──");
{
  const nowMs = T0 + 9 * STEP + 40 * 1000;
  const a = api(nowMs);
  const delivered = BARS.slice(0, 9);
  const sig = a.computeSignal(delivered, PARAMS);
  const snap = { day: "2026-12-08", symbol: "SPY", signal: sig.signal, barTime: sig.barTime };
  const state = {};

  check("(d) the first write is accepted",
    a.logSignal(state, snap, "taken", null) === true);
  check("(d) the SAME bar is refused on a second evaluation",
    a.logSignal(state, snap, "taken", null) === false, "written twice", "deduped");
  check("(d) …and refused on a third",
    a.logSignal(state, snap, "taken", null) === false);
  check("(d) exactly one record was appended",
    a.appended.length === 1, a.appended.length, 1);
  check("(d) the dedupe key is the bar's own time",
    a.sigKey(snap, "taken", null).includes(new Date(sig.barTime).toISOString().slice(11, 16)),
    a.sigKey(snap, "taken", null), "contains the bar's HH:MM");
  check("(d) sigSeenHas reports it without marking it again",
    a.sigSeenHas(state, snap, "taken", null) === true && a.appended.length === 1);

  // Across cycles: ten evaluations of the same closed bar, one record.
  const b = api(nowMs);
  const st2 = {};
  for (let i = 0; i < 10; i++) {
    const s = b.computeSignal(delivered, PARAMS);
    b.logSignal(st2, { day: "2026-12-08", symbol: "SPY", signal: s.signal, barTime: s.barTime }, "taken", null);
  }
  check("(d) ten cycles on one closed bar ⇒ one record",
    b.appended.length === 1, b.appended.length, 1);
  check("(d) …and one key in the seen set",
    st2._sigSeen.keys.length === 1, st2._sigSeen.keys.length, 1);

  // A genuinely NEW bar is a different key and must get through. This is
  // the other half of the dedupe: the fix moves the signal bar forward by
  // one, and that must not be mistaken for a repeat of the previous one.
  const nextMs = T0 + 10 * STEP + 40 * 1000;
  const c = api(nextMs);
  const st3 = {};
  const s8 = c.computeSignal(BARS.slice(0, 9), PARAMS);
  c.logSignal(st3, { day: "2026-12-08", symbol: "SPY", signal: s8.signal, barTime: at(7) }, "taken", null);
  c.logSignal(st3, { day: "2026-12-08", symbol: "SPY", signal: s8.signal, barTime: at(8) }, "taken", null);
  check("(d) two DIFFERENT bars give two records",
    c.appended.length === 2, c.appended.length, 2);
  check("(d) …with different keys",
    st3._sigSeen.keys[0] !== st3._sigSeen.keys[1], st3._sigSeen.keys, "two distinct keys");
}

// ── 5) one source for the indicators and the signal bar ──────────────
console.log("\n── 5) every consumer draws from the same filter ──");
{
  // The user's requirement: the EMAs, the average volume, the breakout
  // window and the signal bar must not be able to come from different
  // sets. Structurally, that means every consumer calls the one filter.
  for (const [label, re] of [
    ["computeSignal", RE.signal],
    ["computeRegime", RE.regime],
    ["computeVWAP",   RE.vwap],
  ]) {
    const body = grab(re, label);
    check(`${label} goes through closedBarsOnly`,
      /closedBarsOnly\(/.test(body), "does not", "does");
    check(`${label} has no positional drop of its own`,
      !/bars\.slice\(0, -1\)/.test(body) && !/todayBars\.slice\(0, -1\)/.test(body),
      "still drops by position", "clock only");
  }
  check("getBars filters at the fetch, so one cycle sees one set",
    /closedBarsOnly\(JSON\.parse\(text\)\.bars \|\| \[\], Date\.now\(\), tf\)/.test(grab(RE.getBars, "getBars")),
    "unfiltered", "filtered");
  check("the entry snapshot's RSI uses the same filter",
    /const closedBars = closedBarsOnly\(bars\);\n  const vwapAtEntry = computeVWAP\(bars\);/.test(SRC),
    "different source", "same source");
  check("closedBarsOnly is defined exactly once",
    (CODE.match(/function closedBarsOnly\(/g) || []).length === 1);
  check("the only surviving positional drop is the breakout window",
    (CODE.match(/\.slice\(0, -1\)/g) || []).length === 1
    && /const priorBars = closedBars\.slice\(0, -1\);/.test(CODE),
    (CODE.match(/\.slice\(0, -1\)/g) || []).length, 1);

  // VWAP and computeSignal used to disagree on the FIRST bar of the day:
  // computeVWAP kept a lone bar (`length > 1 ? ... : todayBars`) while
  // computeSignal dropped it. Now both read the same closed set.
  // 10:00:30 NY — bars 0 (14:30Z) and 1 (14:45Z) have both closed.
  const nowMs = Date.parse("2026-12-08T15:00:30Z");
  const a = api(nowMs);
  const o = api(nowMs, { from: BASE });
  const oneBarToday = [BARS[0]];
  check("one closed bar today: the new VWAP uses it",
    a.computeVWAP(oneBarToday) !== null, a.computeVWAP(oneBarToday), "a number");
  const twoBars = [BARS[0], BARS[1]];
  check("two closed bars today: the new VWAP uses BOTH",
    a.computeVWAP(twoBars) !== a.computeVWAP(oneBarToday),
    "same as one bar", "both bars");
  check("…where the old VWAP silently used only the first of the two",
    o.computeVWAP(twoBars) === o.computeVWAP(oneBarToday),
    "old used both", "old used one");
  check("so VWAP and the signal bar now agree on what is closed",
    a.computeVWAP(twoBars) !== o.computeVWAP(twoBars), "unchanged", "fixed");
}

// ── 6) the barClock marker ────────────────────────────────────────────
console.log("\n── 6) records are marked barClock: true ──");
{
  const nowMs = T0 + 9 * STEP + 40 * 1000;
  const a = api(nowMs);
  const sig = a.computeSignal(BARS.slice(0, 9), PARAMS);
  a.logSignal({}, { day: "2026-12-08", symbol: "SPY", signal: sig.signal, barTime: sig.barTime }, "taken", null);
  const rec = JSON.parse(a.appended[0].line);
  check("a signal record carries barClock: true", rec.barClock === true, rec.barClock, true);
  check("…and still carries barTime and loggedAt",
    !!rec.barTime && !!rec.loggedAt, { barTime: rec.barTime, loggedAt: rec.loggedAt });
  check("…and still carries the decision and reason",
    rec.decision === "taken" && rec.reason === null, { d: rec.decision, r: rec.reason });
  check("the follow-up record carries it too",
    /barClock: true,\n        \}\) \+ "\\n"\);/.test(SRC)
    || /elapsedSec[\s\S]{0,200}?barClock: true,/.test(SRC), "absent", "present");
  // barClock is no longer the final field: the exit-quote observation
  // block was appended after it on obs/quote-timestamps. Both are still
  // required to sit after entrySpreadPct, and in that order, so earlier
  // records stay a literal prefix of the shape.
  check("the outcomes record carries it, after entrySpreadPct",
    /entrySpreadPct: pos\.entrySpreadPct \?\? null,\n(?:[^\n]*\n)*?      barClock: true,\n/.test(SRC),
    "not appended after entrySpreadPct", "appended after it");
  check("barClock appears in exactly four records (signal, follow-up, outcome, bar_revised)",
    (CODE.match(/barClock: true,/g) || []).length === 4,
    (CODE.match(/barClock: true,/g) || []).length, 4);
  // barAgeSec is set in scanEntry's snapshot literal, which this harness
  // does not run, so it is checked structurally plus on its arithmetic.
  check("barAgeSec sits in the snapshot, right after barTime",
    /day: getToday\(\), symbol, signal: sig\.signal, barTime: sig\.barTime,\n(?:[^\n]*\n)*?    barAgeSec: Number\.isFinite\(Date\.parse\(sig\.barTime\)\)\n/.test(SRC),
    "absent or misplaced", "present");
  check("barAgeSec measures from the bar's CLOSE, not its stamp",
    /Math\.round\(\(snapDt\.getTime\(\) - \(Date\.parse\(sig\.barTime\) \+ BAR_MS\)\) \/ 1000\)/.test(SRC),
    "measured from the stamp", "from the close");
  check("…and is null rather than NaN on an unparsable stamp",
    /barAgeSec: Number\.isFinite\(Date\.parse\(sig\.barTime\)\)\n[\s\S]{0,160}?: null,/.test(SRC),
    "NaN possible", "null");
  {
    // The same arithmetic, on a bar stamped 16:30Z decided at 16:45:40Z:
    // close is 16:45:00Z, so the age is 40 seconds.
    const barT = at(8), decidedAt = T0 + 9 * STEP + 40 * 1000;
    const ageSec = Math.round((decidedAt - (Date.parse(barT) + STEP)) / 1000);
    check("barAgeSec on the measured production case is 40s, not 15 minutes",
      ageSec === 40, ageSec, 40);
    // Under the OLD positional drop the decision bar was at(7), so the
    // same clock would have given a full bar more.
    const oldAge = Math.round((decidedAt - (Date.parse(at(7)) + STEP)) / 1000);
    check("…where the old code's decision bar would have been 940s old",
      oldAge === 940 && oldAge - ageSec === STEP / 1000, oldAge, 940);
  }
  // Old records must stay readable: the field is ADDED, never required.
  check("nothing in scan_lab.js READS barClock, so old records stay valid",
    !/barClock[^:]/.test(CODE.replace(/barClock: true,/g, "")), "read somewhere", "write-only");
  check("the base had no barClock at all", !/barClock/.test(BASE), "present", "absent");
}

// ── 6b) the bar-revision watch, observation only ─────────────────────
console.log("\n── 6b) bar_revised: the feed restated a bar ──");
{
  const T = at(8);
  const bar = v => ({ t: T, o: 108, h: 120, l: 107.5, c: 119, v });
  // Read defensively: a regression that stops carrying the watch across
  // cycles leaves these empty, and that must come out as a failed check,
  // not as a crash that skips the rest of the suite.
  const seen  = (a, sym) => a.BAR_SEEN.get(sym) || {};
  const stBar = (st, sym) => (((st._barSeen || {}).bars || {})[sym]) || {};
  const t0 = T0 + 9 * STEP + 40 * 1000;          // first sight
  const t1 = t0 + 95 * 1000;                     // 95s later, next cycles

  // (أ) an UNCHANGED bar seen again writes nothing.
  {
    const a = api(t0);
    const st = {};
    a.barSeenLoad(st);
    check("first sight of a stamp writes nothing",
      a.noteDecisionBar(st, "SPY", bar(20000), t0) === null && a.appended.length === 0,
      a.appended.length, 0);
    check("…but it is remembered, in the Map and in state",
      seen(a, "SPY").t === T && stBar(st, "SPY").t === T,
      { map: seen(a, "SPY").t, state: stBar(st, "SPY").t }, "both");
    check("(unchanged) the SAME stamp with the SAME values ⇒ no record",
      a.noteDecisionBar(st, "SPY", bar(20000), t1) === null && a.appended.length === 0,
      a.appended.length, 0);
    check("…even after many more cycles",
      [1, 2, 3, 4, 5].every(i => a.noteDecisionBar(st, "SPY", bar(20000), t1 + i * 60000) === null)
      && a.appended.length === 0, a.appended.length, 0);
  }

  // (ب) a bar whose VOLUME moved writes exactly one record.
  {
    const a = api(t0);
    const st = {};
    a.barSeenLoad(st);
    a.noteDecisionBar(st, "SPY", bar(20000), t0);
    const rec = a.noteDecisionBar(st, "SPY", bar(23500), t1);
    check("(revised) a changed volume writes a record", !!rec, rec, "a record");
    check("…of type bar_revised", rec.type === "bar_revised", rec.type, "bar_revised");
    check("…naming the symbol and the stamp",
      rec.symbol === "SPY" && rec.barTime === T, { s: rec.symbol, t: rec.barTime });
    check("…with the OLD values", rec.was.v === 20000, rec.was.v, 20000);
    check("…and the NEW values", rec.now.v === 23500, rec.now.v, 23500);
    check("…naming which fields moved", rec.fields.join() === "v", rec.fields, ["v"]);
    check("…and the seconds between the two sightings",
      rec.secondsSinceFirstSeen === 95, rec.secondsSinceFirstSeen, 95);
    check("…and firstSeenAt as an instant",
      rec.firstSeenAt === new Date(t0).toISOString(), rec.firstSeenAt, new Date(t0).toISOString());
    check("…carrying barClock: true", rec.barClock === true, rec.barClock, true);
    check("…written to signals_lab.jsonl",
      a.appended.length === 1 && a.appended[0].f === "signals_lab.jsonl",
      a.appended[0] && a.appended[0].f, "signals_lab.jsonl");
    check("…and serialisable as one JSONL line",
      JSON.parse(a.appended[0].line).type === "bar_revised");

    // (ج) NO REPEAT for the same stamp, however many cycles follow.
    check("(no repeat) the same revision is not written twice",
      a.noteDecisionBar(st, "SPY", bar(23500), t1 + 60000) === null && a.appended.length === 1,
      a.appended.length, 1);
    check("…nor when it moves AGAIN on the same stamp",
      a.noteDecisionBar(st, "SPY", bar(99999), t1 + 120000) === null && a.appended.length === 1,
      a.appended.length, 1);
    check("…and the latch is recorded in state, so the next cycle honours it",
      stBar(st, "SPY").revised === true, stBar(st, "SPY").revised, true);
  }

  // h, l and c are watched too, not only volume.
  for (const [field, mut] of [["h", b => ({ ...b, h: 121 })],
                              ["l", b => ({ ...b, l: 106 })],
                              ["c", b => ({ ...b, c: 118 })]]) {
    const a = api(t0);
    const st = {};
    a.barSeenLoad(st);
    a.noteDecisionBar(st, "SPY", bar(20000), t0);
    const rec = a.noteDecisionBar(st, "SPY", mut(bar(20000)), t1);
    check(`a changed ${field} is caught too`,
      !!rec && rec.fields.join() === field, rec && rec.fields, [field]);
  }

  // A NEW stamp resets the watch: it is a different bar, not a revision.
  {
    const a = api(t0);
    const st = {};
    a.barSeenLoad(st);
    a.noteDecisionBar(st, "SPY", bar(20000), t0);
    const next = { t: at(9), o: 119, h: 125, l: 118, c: 124, v: 5000 };
    check("a new stamp writes no record — it is a new bar, not a revision",
      a.noteDecisionBar(st, "SPY", next, t1) === null && a.appended.length === 0,
      a.appended.length, 0);
    check("…and the watch now follows the new stamp",
      seen(a, "SPY").t === at(9), seen(a, "SPY").t, at(9));
    check("…so a revision of the NEW stamp is still caught",
      !!a.noteDecisionBar(st, "SPY", { ...next, v: 6000 }, t1 + 60000) && a.appended.length === 1,
      a.appended.length, 1);
  }

  // Symbols are independent.
  {
    const a = api(t0);
    const st = {};
    a.barSeenLoad(st);
    a.noteDecisionBar(st, "SPY", bar(20000), t0);
    a.noteDecisionBar(st, "QQQ", bar(9000), t0);
    check("two symbols are watched independently",
      a.BAR_SEEN.size === 2 && a.appended.length === 0, a.BAR_SEEN.size, 2);
    a.noteDecisionBar(st, "QQQ", bar(9100), t1);
    check("…and one symbol's revision does not latch the other",
      a.appended.length === 1 && JSON.parse(a.appended[0].line).symbol === "QQQ",
      a.appended.length, 1);
    check("…so SPY can still report its own",
      !!a.noteDecisionBar(st, "SPY", bar(20100), t1) && a.appended.length === 2,
      a.appended.length, 2);
  }

  // It survives the cycle: state written by one process seeds the next.
  {
    const first = api(t0);
    const st = {};
    first.barSeenLoad(st);
    first.noteDecisionBar(st, "SPY", bar(20000), t0);
    const carried = JSON.parse(JSON.stringify(st));   // what saveState persists
    const second = api(t1);                           // a fresh process
    check("a fresh process starts with an empty Map",
      second.BAR_SEEN.size === 0, second.BAR_SEEN.size, 0);
    second.barSeenLoad(carried);
    check("…and barSeenLoad seeds it from state",
      seen(second, "SPY").t === T, seen(second, "SPY").t, T);
    const rec = second.noteDecisionBar(carried, "SPY", bar(23500), t1);
    check("…so the NEXT CYCLE catches the revision the first one could not",
      !!rec && rec.secondsSinceFirstSeen === 95, rec && rec.secondsSinceFirstSeen, 95);
  }

  // A new day clears it, and hostile input never throws.
  {
    const a = api(t0);
    const stale = { _barSeen: { day: "1999-01-01", bars: { SPY: { t: T, v: 1 } } } };
    a.barSeenLoad(stale);
    check("a stale day is cleared, not carried into today",
      a.BAR_SEEN.size === 0 && stBar(stale, "SPY").t === undefined,
      { size: a.BAR_SEEN.size, carried: stBar(stale, "SPY").t }, { size: 0, carried: undefined });
    a.barSeenLoad({ _barSeen: "not an object" });
    check("a corrupt _barSeen is replaced, not thrown on", a.BAR_SEEN.size === 0);
    const st = {};
    a.barSeenLoad(st);
    check("a bar with no stamp is ignored",
      a.noteDecisionBar(st, "SPY", { v: 1 }, t0) === null
      && a.noteDecisionBar(st, "SPY", null, t0) === null
      && a.noteDecisionBar(st, "SPY", undefined, t0) === null, "threw or logged", "ignored");
    check("…and nothing was written", a.appended.length === 0, a.appended.length, 0);
  }

  // The contract: observation only.
  const watch = grab(RE.watch, "watch");
  check("the watch reads no threshold and no strategy parameter",
    !/strategy|params|volumeMultiplier|tradeBudget|qty|STOP_|LIMIT|MAX_/.test(watch),
    "reads strategy state", "clean");
  check("the watch places no order and makes no request",
    !/alpaca\(|fetch|getBars|\/orders/.test(watch), "reaches out", "local only");
  check("the watch only ever appends to the signals log",
    (watch.match(/appendFileSync/g) || []).length === 1
    && /fs\.appendFileSync\(SIGNALS_FILE,/.test(watch), "writes elsewhere", "signals log only");
  check("the watch swallows its own failures",
    /catch \(e\) \{[\s\S]*?noteDecisionBar failed \(non-fatal\)/.test(watch), "throws", "swallowed");
  check("its result is never consulted by a caller",
    !/if \([^\n]*noteDecisionBar/.test(CODE) && !/=\s*noteDecisionBar\(/.test(CODE),
    "branched on", "fire and forget");
  check("the no-repeat latch exists",
    /prev\.revised \|\| !moved\.length/.test(watch) && /prev\.revised = true;/.test(watch),
    "absent", "present");
  check("all four of v, h, l and c are watched",
    /const BAR_REVISION_FIELDS = \["v", "h", "l", "c"\];/.test(SRC), "partial", "all four");
}

// ── 7) nothing else moved ─────────────────────────────────────────────
console.log("\n── 7) no threshold and no other rule moved ──");
{
  // The strategy defaults, the bounds and every gate are byte-identical.
  for (const [label, re] of [
    ["DEFAULT_STRATEGY", /const DEFAULT_STRATEGY = \{[\s\S]*?\n\};/],
    ["PARAM_BOUNDS", /const PARAM_BOUNDS = \{[\s\S]*?\n\};/],
    ["the session gates", /function marketOpenUtc\(\)[\s\S]*?function isPastLastEntry\(\)[^\n]*\n/],
    ["calcQty()", /function calcQty\([\s\S]*?\n\}/],
    ["the equity guard merge", /function mergeEquityGuard\(a = \{\}, b = \{\}\) \{[\s\S]*?\n\}/],
    ["monitorPosition()", /async function monitorPosition\([\s\S]*?\n\}\n/],
    ["alpaca()", /async function alpaca\([\s\S]*?\n\}/],
    ["sigKey()", /function sigKey\(snap, decision, reason\) \{[\s\S]*?\n\}/],
    ["computeEMA()", /function computeEMA\(values, period\) \{[\s\S]*?\n\}/],
    ["computeRSI()", /function computeRSI\(closes, period = 14\) \{[\s\S]*?\n\}/],
    ["getTodayRealizedDay()", /function getTodayRealizedDay\(\) \{[\s\S]*?\n\}/],
  ]) {
    check(`${label} byte-identical to ${BASE_SHA.slice(0, 8)}`,
      grab(re, label) === grab(re, `${label}@base`, BASE), "changed", "identical");
  }
  check("the volume multiplier threshold is untouched",
    /volumeMultiplier: 1\.3,/.test(SRC) && /volumeMultiplier:    \[1\.1, 2\.0\],/.test(SRC));
  check("the last-entry gate is still 25 minutes before the force exit",
    /function lastEntryUtc\(\)   \{ return forceExitUtc\(\) - 25; \}/.test(SRC));
  check("hourCT still comes from the wall clock, not the bar",
    /const snapDt = new Date\(\);/.test(SRC)
    && /hourCT: \+CHI_HM\.formatToParts\(snapDt\)/.test(SRC), "changed", "wall clock");
}

// ── 8) scope ──────────────────────────────────────────────────────────
console.log("\n── 8) scope ──");
{
  const changed = branchOwnFiles();
  // main's form, kept: a test suite is never a production file, so the
  // list of suite NAMES does not belong in this check — each new suite
  // used to make three other suites fail here, which is rot, not a
  // finding. What the check is for is a PRODUCTION file sneaking in, and
  // that list stays explicit and short.
  //
  // On THIS merge the production file is scan_lab.js, not shadow_b.js:
  // obs/quote-timestamps adds the exit-quote observation fields to LAB
  // and touches nothing else outside the suites. So the predicate is
  // main's and the one production name is this branch's.
  const isTestSuite = f => /^test_[\w-]+\.mjs$/.test(f);
  const allowed = new Set(["scan_lab.js"]);
  const stray = changed.filter(f => !allowed.has(f) && !isTestSuite(f) && !isRunnerState(f));
  check("scan_lab.js is the only production file touched", stray.length === 0, stray, []);
  check("v21, WVAD and shadow_b.js are untouched",
    !["scan_v21.js", "scan_wvad.js", "shadow_b.js"].some(f => changed.includes(f)),
    changed.filter(f => /^(scan_v21|scan_wvad|shadow_b)\./.test(f)), []);
  check("runner.js and the workflows are untouched",
    !changed.includes("runner.js") && !changed.some(f => f.startsWith(".github/")),
    changed.filter(f => f === "runner.js" || f.startsWith(".github/")), []);
  check("the branch's own commits touched no state, outcomes or signals file",
    !changed.some(isRunnerState), changed.filter(isRunnerState), []);
  // The measure itself: a state commit pushed to main after this branch
  // was cut must not make any of the above fail. And once the branch has
  // LANDED on main, the merge-base is the merge itself and `changed` is
  // empty — there is no branch left to measure. That is the post-merge
  // state, not a failure, so it is named rather than counted as one.
  const landed = changed.length === 0;
  check("the scope is measured from the branch's own commits, not from main's tip",
    landed || changed.every(f => allowed.has(f) || isTestSuite(f) || isRunnerState(f)),
    changed, landed ? "merged — nothing left to measure" : "only this branch's files");
  check("the runner-pushed set was read from runner.js, not hardcoded",
    RUNNER_STATE_FILES.size >= 10 && RUNNER_STATE_FILES.has("signals_lab.jsonl")
    && RUNNER_STATE_FILES.has("state_lab.json"),
    [...RUNNER_STATE_FILES], "runner.js's STATE_FILES");
}

console.log("\n════════════════════════════════════════════════════════════");
console.log(` passed ${pass} | failed ${fail}`);
console.log("════════════════════════════════════════════════════════════\n");
process.exit(fail ? 1 : 0);
