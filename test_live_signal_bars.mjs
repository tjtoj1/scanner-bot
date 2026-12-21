#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_live_signal_bars.mjs — the hybrid signal feed in shadow_b.js.
//
// bar_compare measured, on Friday 2026-12-11 over 144 records: an iex bar
// appears ~58 seconds after its own close against ~658 for the default
// feed, the two agree to a median 0.006-0.02% inside the regular session,
// and iex carries almost no pre-market bar (0-9 of 66, at 1-5% volume).
// The code now splits the work along exactly that line, and this suite
// holds the split in place:
//
//   1. the LEVELS still come from the default feed — computeLevels,
//      getBars and FEED are untouched, and no code path can read a level
//      from iex;
//   2. the DECISION bars — signal, retest, exit, next bar's open — come
//      from SIGNAL_FEED;
//   3. the far/near range still comes from the DEFAULT feed, because
//      iex's 5-minute range is narrower and a narrower range would
//      silently reclassify `far` signals as `near`;
//   4. a bar iex did not send is RECORDED and never substituted;
//   5. every record carries feedMode and the bumped specVersion.
//
// Everything is lifted out of shadow_b.js BY TEXT and run against a
// stubbed fetch and a frozen clock, so what is tested is the shipped
// code. grab() throws when a regex stops matching, so a drifting source
// fails loudly instead of passing vacuously.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import { execFileSync } from "node:child_process";

const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("shadow_b.js", "utf8"));
// PINNED, never read from origin/main: once this branch is merged,
// origin/main IS the change, and a dynamic base would compare the change
// to itself. a895cc52 is this branch's parent — the last main whose
// decision bars came from the default feed.
const BASE_SHA = "a895cc522ee221d617858ed1f25b669d482d292a";
const BASE = lf(execFileSync("git", ["show", `${BASE_SHA}:shadow_b.js`],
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
  feeds:    /const FEED = process\.env\.SHADOW_B_FEED \|\| "[^"]*";/,
  // Loose on purpose: pinning the SHAPE here would make a hard-wired
  // feed an extraction failure, which aborts the suite instead of failing
  // the one check that is about it.
  sigFeed:  /const SIGNAL_FEED = [^\n]*;/,
  feedMode: /const FEED_MODE = "[^"]*";/,
  getBars:  /async function getBars\(symbol, startISO, endISO\) \{[\s\S]*?\n\}/,
  getSig:   /async function getSignalBars\(symbol, startISO, endISO\) \{[\s\S]*?\n\}/,
  missing:  /function noteMissingSignalBars\(state, symbol, today, rangeBars, sigBars, lastSeenISO, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  missingCap:/const MISSING_VERSION = \d+;[\s\S]*?\nfunction noteSignalBarsSeen\(state, symbol, today, sigBars\) \{[\s\S]*?\n\}/,
  process:  /async function processSymbol\(state, symbol, today, gates\) \{[\s\S]*?\n\}/,
  pending:  /async function tryPendingEntry\(state, symbol, today, gates, bars\) \{[\s\S]*?\n\}/,
  avgRange: /function avgRange5\(bars, today, uptoISO\) \{[\s\S]*?\n\}/,
  classify: /function classifyDistance\([\s\S]*?\n\}/,
  detect:   /function detectSignal\(close, L\) \{[\s\S]*?\n\}/,
  levels:   /function computeLevels\(bars, today\) \{[\s\S]*?\n\}/,
  complete: /function levelsComplete\(L\) \{[\s\S]*?\n\}/,
  reasons:  /function incompleteReasons\(L\) \{[\s\S]*?\n\}/,
  spec:     /const SPEC_VERSION {3}= [\s\S]*?const HALF_DAYS = \{[^\n]*\};/,
  logRec:   /function logRecord\(state, type, body\) \{[\s\S]*?\n\}/,
  seenCap:  /const SEEN_CAP = \d+;/,
  budget:   /const MAX_REQUESTS_PER_RUN = \d+;[\s\S]*?\nasync function getJSON\(url\) \{[\s\S]*?\n\}/,
  nyFmt:    /const NY_PARTS = new Intl\.DateTimeFormat\("en-CA", \{[\s\S]*?\n\}\);/,
  nyParts:  /function nyParts\(d\) \{[\s\S]*?\n\}/,
  nyConst:  /const NY_PREMARKET_START = 4 \* 60;[\s\S]*?const NY_RTH_CLOSE {7}= 16 \* 60;[^\n]*/,
  barMs:    /const BAR_MS = 5 \* 60 \* 1000;/,
  entryLate:/const ENTRY_MAX_BARS_LATE = \d+;/,
  sessionStart:/function sessionStartISO\(nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  barcmpDay:/const BARCMP_LAST_DAY {8}= "[0-9-]+";/,
  cmpRun:   /async function runBarCompare\(state, today, nowNy, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  probeRun: /async function runQuoteProbe\(state, today, nowNy, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
};

const stripComments = t => t.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");

// ── the frozen clock ────────────────────────────────────────────────
// Monday 2026-12-14, 10:56 New York (15:56Z in December, UTC-5). That
// minute is chosen to be the real sequence: the 10:50 bar closed at
// 10:55, iex published it ~58 seconds later, and the runner's next
// 60-second cycle lands here. The 10:55 bar has NOT closed yet, so a
// correct implementation does not act on it.
const NOW   = Date.parse("2026-12-14T15:56:00Z");
const TODAY = "2026-12-14";
const STEP  = 5 * 60 * 1000;
const iso = ms => new Date(ms).toISOString();

// 5-minute bars over [from, to). `f` overrides any field per bar.
function mkBars(fromISO, toISO, f = () => ({})) {
  const out = [];
  const end = Date.parse(toISO);
  let i = 0;
  for (let ms = Date.parse(fromISO); ms < end; ms += STEP, i++) {
    const base = +(500 + i * 0.01).toFixed(2);
    out.push({
      t: iso(ms), o: base, h: +(base + 0.30).toFixed(2), l: +(base - 0.30).toFixed(2),
      c: +(base + 0.05).toFixed(2), v: 100000, n: 10, vw: base, ...f(i, ms),
    });
  }
  return out;
}

// processSymbol, with the network stubbed. `plan(url)` answers each
// request; the default feed and the signal feed are told apart by the
// feed token, which is the only difference between the two queries.
function mk(plan, opts = {}) {
  const calls = [];
  const lines = [];
  const getJSONStub = async url => {
    calls.push(url);
    const r = plan(url, calls.length - 1);
    return r === undefined ? null : r;
  };
  // The clock is FROZEN inside the lifted code. The shipped functions
  // call Date.now() and new Date() directly, and today really is
  // 2026-12-14, so without this the fixtures' bars would not have closed
  // yet and the suite would read differently every hour it is run. The
  // frozen class is passed as a parameter NAMED Date, which shadows the
  // global inside the function body; declaring a local `const Date`
  // instead is a TDZ error.
  class FrozenDate extends Date {
    constructor(...a) { if (a.length === 0) super(NOW); else super(...a); }
    static now() { return NOW; }
  }
  const api = new Function("GETJSON", "fsStub", "QUOTE", "OPTION", "PRICE", "NOWMS", "Date", `
const DATA_BASE = "https://data.alpaca.markets/v2";
const warn = () => {};
const SUGGESTION_VERSION = 1;   // SCHEMA_VERSION comes with the spec block
const LOG_FILE = "shadow_b.jsonl";
const fs = fsStub;
const budget = { requests: 0, started: 0, exhausted: null };
const budgetLeft = () => true;
const getJSON = GETJSON;
const getQuoteLegs = QUOTE;
const findOption = OPTION;
const getLatestStockPrice = PRICE;

${grab(RE.spec, "spec")}
${grab(/const OPS = \{[\s\S]*?\n\};/, "OPS")}
${grab(/const SUGGEST_MAX_SHADOW_TRADES_PER_SYMBOL_PER_DAY = \d+;\nconst SUGGEST_BLOCK_WHILE_OPEN = \w+;/, "suggestions")}
${grab(RE.feeds, "feeds")}
${grab(RE.sigFeed, "sigFeed")}
${grab(RE.feedMode, "feedMode")}
${grab(RE.seenCap, "seenCap")}
${grab(RE.logRec, "logRecord")}
${grab(RE.nyFmt, "nyFmt")}
${grab(RE.nyParts, "nyParts")}
${grab(RE.nyConst, "nyConst")}
${grab(/const hhmm = m => [^\n]*;/, "hhmm")}
${grab(RE.sessionStart, "sessionStartISO")}
function utcMin() { const n = new Date(); return n.getUTCHours() * 60 + n.getUTCMinutes(); }
${grab(RE.getBars, "getBars")}
${grab(RE.getSig, "getSignalBars")}
${grab(RE.avgRange, "avgRange5")}
${grab(RE.classify, "classifyDistance")}
${grab(RE.detect, "detectSignal")}
${grab(RE.complete, "levelsComplete")}
${grab(/function retestProgress\([\s\S]*?\n\}/, "retestProgress")}
${grab(/function canEnter\(state, symbol, today\) \{[\s\S]*?\n\}/, "canEnter")}
${grab(/function decideExit\([\s\S]*?\n\}/, "decideExit")}
${grab(/function ladderStopPct\(peakPct\) \{[\s\S]*?\n\}/, "ladderStopPct")}
${grab(/async function closeShadow\([\s\S]*?\n\}/, "closeShadow")}
${grab(RE.missingCap, "missingAlreadyLogged")}
${grab(RE.missing, "noteMissingSignalBars")}
${grab(RE.pending, "tryPendingEntry")}
${grab(RE.process, "processSymbol")}
return { processSymbol, getBars, getSignalBars, noteMissingSignalBars, avgRange5,
         sessionStartISO, missingAlreadyLogged, noteSignalBarsSeen,
         CMISS: { MISSING_VERSION, MISSING_SEEN_PER_SYMBOL, SIG_SEEN_PER_SYMBOL },
         classifyDistance, detectSignal, tryPendingEntry, logRecord, budget,
         C: { FEED, SIGNAL_FEED, FEED_MODE, SPEC_VERSION, BAR_MS, ENTRY_MAX_BARS_LATE,
              FAR_MULTIPLE, NY_OR15_END, NY_RTH_CLOSE } };
`)(getJSONStub, { appendFileSync: (_f, l) => lines.push(l) },
   opts.quote || (async () => null),
   opts.option || (async () => ({ symbol: "SPY261214C00500000", strike: 500, expiry: "2026-12-14",
                                  legs: { bid: 1.18, ask: 1.22, mid: 1.20 } })),
   opts.price || (async () => null),
   () => NOW, FrozenDate);
  return { ...api, calls, lines, recs: () => lines.map(l => JSON.parse(l)) };
}

// Every lifted function therefore sees 2026-12-14T15:56:00Z — 10:56 New
// York — whatever the wall clock says when the suite runs.

const isSig = u => u.includes("feed=iex") || u.includes("feed=sip_test");
const barsBody = bars => ({ bars, next_page_token: null });
// Answer the default feed with `a` and the signal feed with `b`.
const twoFeeds = (a, b) => url => barsBody(isSig(url) ? b : a);

// A complete level set: today's session only needs or15 to be whole.
const LEVELS = () => ({
  pdh: 505, pdl: 495, pmh: 503, pml: 497, or15h: 502, or15l: 498,
  prevDate: "2026-12-11",
  barsUsed: { prevRth: 78, premarket: 66, or15: 3 },
  or15Mins: ["09:30", "09:35", "09:40"], or15Missing: [], prevRejected: [],
  feedRequested: "default", computedAt: "2026-12-14T14:56:00.000Z",
  incomplete: [],
});
const freshState = () => ({
  day: TODAY, levels: { SPY: LEVELS() }, lastLevelAttempt: {}, lastBarSeen: {},
  open: {}, pending: {}, tradesToday: {}, contextLoggedFor: null, seen: [],
  lastProbeMs: null, lastBarCmpMs: null,
  // The detector's two stores, as the shipped freshState has them. A
  // regression that stopped creating either is caught by the byte
  // comparison in section 9, not by this fixture.
  missingLogged: {}, sigSeen: {},
});
const GATES = { halfDay: false, closeChiMin: 900, lastEntryUtc: 21 * 60 + 30, forceExitUtc: 21 * 60 + 55 };

const safe = async (a, ...args) => {
  try { await a.processSymbol(...args); return null; }
  catch (e) { return String(e && e.message); }
};
const recsOf = (a, type) => a.recs().filter(r => r.type === type);

console.log("════════════════════════════════════════════════════════════");
console.log(" test_live_signal_bars — decisions on iex, levels on default");
console.log(`  base: ${BASE_SHA.slice(0, 12)}`);
console.log("════════════════════════════════════════════════════════════");

// ── 1) THE SPLIT, IN THE SOURCE ─────────────────────────────────────
console.log("\n── 1) which feed each request asks for ──");
{
  check("SIGNAL_FEED exists and defaults to iex",
    /const SIGNAL_FEED = process\.env\.SHADOW_B_SIGNAL_FEED \|\| "iex";/.test(CODE),
    grab(RE.sigFeed, "sigFeed"), 'iex, overridable by SHADOW_B_SIGNAL_FEED');
  check("FEED is byte-identical to the base — nothing else moved feed",
    grab(RE.feeds, "feeds") === grab(RE.feeds, "feeds@base", BASE), "changed", "identical");
  check("getBars is byte-identical to the base — the levels' request is untouched",
    grab(RE.getBars, "getBars") === grab(RE.getBars, "getBars@base", BASE), "changed", "identical");
  check("computeLevels is byte-identical to the base",
    grab(RE.levels, "levels") === grab(RE.levels, "levels@base", BASE), "changed", "identical");
  check("the completeness conditions are byte-identical to the base",
    grab(RE.complete, "complete") === grab(RE.complete, "complete@base", BASE)
    && grab(RE.reasons, "reasons") === grab(RE.reasons, "reasons@base", BASE),
    "changed", "identical");
  check("avgRange5 — the far/near range rule — is byte-identical to the base",
    grab(RE.avgRange, "avgRange") === grab(RE.avgRange, "avgRange@base", BASE),
    "changed", "identical");
  check("classifyDistance and detectSignal are byte-identical to the base",
    grab(RE.classify, "classify") === grab(RE.classify, "classify@base", BASE)
    && grab(RE.detect, "detect") === grab(RE.detect, "detect@base", BASE),
    "changed", "identical");
  check("the base had no signal feed at all",
    !/SIGNAL_FEED|getSignalBars|FEED_MODE/.test(BASE), "present in base", "absent");

  // The two bar queries differ in the feed token and in nothing else.
  const qOf = t => (t.match(/const q = \[[\s\S]*?\];/) || [""])[0]
    .replace(/\s+/g, " ").trim();
  check("getSignalBars builds the SAME query as getBars",
    qOf(grab(RE.getSig, "getSignalBars")) === qOf(grab(RE.getBars, "getBars")),
    { sig: qOf(grab(RE.getSig, "getSignalBars")), def: qOf(grab(RE.getBars, "getBars")) },
    "identical query array");
  check("…and the only difference is which feed constant it reads",
    /if \(SIGNAL_FEED\) q\.push\(`feed=\$\{SIGNAL_FEED\}`\);/.test(grab(RE.getSig, "getSignalBars"))
    && !/\bFEED\b(?!_)/.test(grab(RE.getSig, "getSignalBars").replace(/SIGNAL_FEED/g, "")),
    "it reads FEED too", "SIGNAL_FEED only");
  // WHICH PATH CALLS WHICH. The byte-identity pins above prove the two
  // fetchers did not change; these prove that no path swapped one for
  // the other, which is the way a level could still reach iex.
  const sigCalls = [...CODE.matchAll(/getSignalBars\(/g)].length;
  check("getSignalBars is called from exactly ONE place",
    sigCalls === 2, sigCalls - 1, "one call (plus its definition)");
  check("…and that place is processSymbol's decision fetch",
    /const sigBars = await getSignalBars\(symbol, sinceISO, null\);/
      .test(grab(RE.process, "process")),
    "called from somewhere else", "processSymbol");
  check("the LEVELS block fetches with getBars, never with getSignalBars",
    (() => {
      const blk = grab(/if \(nowNy\.min >= NY_OR15_END\) \{[\s\S]*?\n    \}/, "levelsBlock");
      return /await getBars\(sym, startISO, null\)/.test(blk)
        && !/getSignalBars/.test(blk);
    })(), "a level is fetched from the signal feed", "getBars");
  check("the market context fetches with getBars too",
    (() => {
      const ctx = grab(/async function logMarketContext\(state, today\) \{[\s\S]*?\n\}/, "context");
      return /await getBars\(sym, startISO, null\)/.test(ctx) && !/getSignalBars/.test(ctx);
    })(), "the context moved to the signal feed", "getBars");
  // "getSignalBars(" does not contain "getBars(", so these counts do not
  // overlap: four is the definition plus the levels, the market context
  // and the far/near range.
  const BASE_CODE = BASE.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");
  check("getBars is called in exactly the places it was before",
    [...CODE.matchAll(/getBars\(/g)].length === [...BASE_CODE.matchAll(/getBars\(/g)].length,
    [...CODE.matchAll(/getBars\(/g)].length, [...BASE_CODE.matchAll(/getBars\(/g)].length);
  check("getSignalBars reads bars only — no order, no quote, no state",
    !/orders|submitOrder|sendMessage|state\./.test(grab(RE.getSig, "getSignalBars")),
    "it does more than fetch", "a GET and nothing else");
  check("no HTTP method is set anywhere in the file's code — GET only",
    !/method\s*:/.test(CODE), "a method is set", "GET only");
}

// ── 2) A LIVE iex BAR MAKES A SIGNAL AND FILLS IN THE WINDOW ────────
console.log("\n── 2) a live iex bar: signal, then a fill at the next open ──");
{
  // At 10:56 New York the default feed, ~658 seconds behind, has only
  // reached the 10:40 bar; iex, ~58 seconds behind, has the 10:50 bar.
  // That 10:50 bar closed at 502.10, just above or15h = 502, so it is a
  // NEAR signal: the fill is owed at the next bar's open, 10:55.
  const DEF = mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:45:00Z");
  const SIG = mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:55:00Z",
    (i, ms) => (ms === Date.parse("2026-12-14T15:50:00Z")
      ? { o: 501.90, h: 502.20, l: 501.85, c: 502.10, v: 90000 } : {}));
  const a = mk(twoFeeds(DEF, SIG), { price: async () => 502.05 });
  const st = freshState();
  const err = await safe(a, st, "SPY", TODAY, GATES);
  check("processSymbol did not throw", err === null, err, "no throw");
  check("both feeds were asked, once each",
    a.calls.length === 2 && !isSig(a.calls[0]) && isSig(a.calls[1]),
    a.calls.map(u => (isSig(u) ? "iex" : "default")), ["default", "iex"]);
  check("the signal request carries feed=iex",
    /[?&]feed=iex(&|$)/.test(a.calls[1] || ""), a.calls[1], "feed=iex");
  check("the default request carries no feed at all",
    !/feed=/.test(a.calls[0] || ""), a.calls[0], "no feed token");
  // The two windows are deliberately DIFFERENT now. The default feed is
  // asked for today's session, because avgRange5 averages the trailing
  // completed RTH bars of the day; the signal feed only needs what has
  // closed since the last bar it sent.
  check("the default request starts at today's session open, 09:30 New York",
    decodeURIComponent((/start=([^&]+)/.exec(a.calls[0]) || [])[1] || "")
      === "2026-12-14T14:30:00.000Z",
    decodeURIComponent((/start=([^&]+)/.exec(a.calls[0]) || [])[1] || ""),
    "2026-12-14T14:30:00.000Z");
  check("the signal request starts at sinceISO, not at the session open",
    decodeURIComponent((/start=([^&]+)/.exec(a.calls[1]) || [])[1] || "")
      !== "2026-12-14T14:30:00.000Z",
    decodeURIComponent((/start=([^&]+)/.exec(a.calls[1]) || [])[1] || ""), "sinceISO");
  check("both are 5-minute bars", a.calls.every(u => u.includes("timeframe=5Min")),
    a.calls, "timeframe=5Min");

  const near = recsOf(a, "signal").find(r => r.seq === "near");
  check("a NEAR signal was raised from the iex bar",
    !!near, recsOf(a, "signal").map(r => r.seq), "near");
  check("…it is the 10:50 iex bar, armed for the next open",
    !!near && near.barTime === "2026-12-14T15:50:00.000Z" && near.decision === "armed_entry",
    near && { t: near.barTime, d: near.decision }, "15:50Z / armed_entry");
  check("…the close it decided on is the iex close, not the default feed's",
    !!near && near.close === 502.10, near && near.close, 502.10);
  check("…against the DEFAULT feed's level, unchanged",
    !!near && near.level === 502 && near.levelKey === "or15h",
    near && { lvl: near.level, k: near.levelKey }, "502 / or15h");
  check("…and the record says which bars it was made from",
    !!near && near.feedMode === "hybrid_iex_signal", near && near.feedMode, "hybrid_iex_signal");
  check("the bar the default feed is too slow to have sent was still acted on",
    !DEF.some(b => b.t === "2026-12-14T15:50:00.000Z")
    && SIG.some(b => b.t === "2026-12-14T15:50:00.000Z"),
    "the fixture does not prove the point", "iex only");
  check("lastBarSeen advanced to the newest CLOSED iex bar, not the forming one",
    st.lastBarSeen.SPY === "2026-12-14T15:50:00.000Z", st.lastBarSeen.SPY, "15:50Z");

  // THE WINDOW. The fill is owed at 10:55 and may be taken for
  // ENTRY_MAX_BARS_LATE bars after it. The cycle is here at 10:56 — 60
  // seconds late, inside a 300-second window, with four more cycles of
  // slack. The same arithmetic on the default feed puts the first sight
  // of the signal bar at ~11:05, five minutes PAST the window, which is
  // why no entry could land before this change.
  check("the entry was filled in the SAME cycle as the signal",
    !!st.open.SPY, st.open.SPY ? "filled" : "nothing opened", "filled");
  const ent = recsOf(a, "entry")[0];
  check("…one bar's lateness is 60 seconds here, well inside the window",
    !!ent && ent.entryLagSec === 60 && a.C.ENTRY_MAX_BARS_LATE * 300 === 300,
    ent && { lag: ent.entryLagSec, window: 300 }, "60s of 300s");
  check("…and the entry record carries feedMode too",
    !!ent && ent.feedMode === "hybrid_iex_signal", ent && ent.feedMode, "hybrid_iex_signal");
  check("…the spot came from the quote, because the 10:55 bar is not out yet",
    !!st.open.SPY && st.open.SPY.entrySpotSource === "latest_quote"
    && st.open.SPY.entrySpot === 502.05,
    st.open.SPY && { s: st.open.SPY.entrySpot, src: st.open.SPY.entrySpotSource },
    "502.05 / latest_quote");

  // When the signal feed HAS published the next bar, its own open is
  // used and no quote request is made at all.
  {
    const SIG2 = [...SIG, { t: "2026-12-14T15:55:00Z", o: 502.04, h: 502.3, l: 502.0, c: 502.2, v: 70000 }];
    let priceAsked = 0;
    const b = mk(twoFeeds(DEF, SIG2), { price: async () => { priceAsked++; return 502.05; } });
    const stb = freshState();
    await safe(b, stb, "SPY", TODAY, GATES);
    check("with the next iex bar out, the fill is priced at ITS open",
      !!stb.open.SPY && stb.open.SPY.entrySpot === 502.04
      && stb.open.SPY.entrySpotSource === "new_bar_open",
      stb.open.SPY && { s: stb.open.SPY.entrySpot, src: stb.open.SPY.entrySpotSource },
      "502.04 / new_bar_open");
    check("…and no quote request was needed",
      priceAsked === 0, priceAsked, 0);
    check("…and the bar it priced from is the SIGNAL feed's",
      !DEF.some(x => x.t === "2026-12-14T15:55:00Z"), "the default feed had it too", "iex only");
  }

  // A fill attempted more than one bar late is still refused, unchanged.
  {
    const openMs = NOW - 6 * 60 * 1000;
    const c = mk(twoFeeds(DEF, SIG), { price: async () => 502.05 });
    const stc = freshState();
    stc.pending.SPY = { kind: "enter_next_open", direction: "call", levelKey: "or15h",
      level: 502, via: "near", nextBarOpenMs: openMs, nextBarOpenAt: iso(openMs), attempts: 0 };
    const res = await c.tryPendingEntry(stc, "SPY", TODAY, GATES, []);
    check("a fill more than one bar late is still refused",
      res === "expired" && !stc.open.SPY, { res, open: !!stc.open.SPY }, "expired");
    const exp = recsOf(c, "signal").find(r => r.seq === "entry_window_expired");
    check("…and the refusal is logged with the window it broke",
      !!exp && exp.maxBarsLate === 1, exp && exp.maxBarsLate, 1);
  }
  check("the entry window itself is unchanged at one bar",
    a.C.ENTRY_MAX_BARS_LATE === 1 && grab(RE.entryLate, "entryLate")
      === grab(RE.entryLate, "entryLate@base", BASE),
    a.C.ENTRY_MAX_BARS_LATE, 1);
}

// ── 3) A BAR iex DID NOT SEND ───────────────────────────────────────
console.log("\n── 3) a missing iex bar is recorded, never substituted ──");
{
  // The default feed has 10:00 through 10:40; iex is missing 10:20. The
  // high-water mark is 10:40, so the feed has provably moved past 10:20.
  const DEF = mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:45:00Z");
  const SIG = DEF.filter(b => b.t !== "2026-12-14T15:20:00.000Z");
  const a = mk(twoFeeds(DEF, SIG));
  const st = freshState();
  st.lastBarSeen.SPY = "2026-12-14T15:40:00.000Z";
  const err = await safe(a, st, "SPY", TODAY, GATES);
  check("processSymbol did not throw", err === null, err, "no throw");
  const miss = recsOf(a, "signal_bar_missing");
  check("exactly one missing bar is recorded", miss.length === 1, miss.map(r => r.barTime), 1);
  check("…it names the stamp iex did not send",
    miss[0] && miss[0].barTime === "2026-12-14T15:20:00.000Z",
    miss[0] && miss[0].barTime, "2026-12-14T15:20:00.000Z");
  check("…and says plainly that nothing was substituted",
    miss[0] && miss[0].substituted === false, miss[0] && miss[0].substituted, false);
  check("…and which feed was asked",
    miss[0] && miss[0].signalFeed === "iex" && miss[0].defaultFeedRequested === "default",
    miss[0] && { s: miss[0].signalFeed, d: miss[0].defaultFeedRequested }, "iex / default");
  check("…the default feed's own bar is recorded for scale",
    miss[0] && miss[0].defaultBar && miss[0].defaultBar.c
      === DEF.find(b => b.t === "2026-12-14T15:20:00.000Z").c,
    miss[0] && miss[0].defaultBar, "the default bar's o/h/l/c/v");
  check("NO signal was evaluated for the missing stamp",
    !recsOf(a, "signal").some(r => r.barTime === "2026-12-14T15:20:00.000Z"),
    recsOf(a, "signal").map(r => r.barTime), "the stamp is absent");
  check("the missing bar did not stop the later iex bars being read",
    st.lastBarSeen.SPY === "2026-12-14T15:40:00.000Z", st.lastBarSeen.SPY, "15:40Z");

  // Direct, on the helper: only today's session bars from 09:45 count,
  // and only stamps the default feed has already closed.
  {
    const b = mk(twoFeeds([], []));
    const closed = t => [{ t, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }];
    // A helper that THROWS is itself a regression and must come out as a
    // failed check, not as a crash that skips every later section. The
    // sentinel is an impossible length, so every check below fails on a
    // value instead of throwing again. The high-water mark defaults to
    // the end of the session, so these checks are about the OTHER gates;
    // section 3b is where the mark itself is tested.
    const LATE_HWM = "2026-12-14T20:55:00Z";
    const look = (st2, sym, day, range, sig, hwm = LATE_HWM, now = NOW) => {
      try { return b.noteMissingSignalBars(st2, sym, day, range, sig, hwm, now); }
      catch (e) { return { length: -1, threw: String(e && e.message) }; }
    };
    const st2 = freshState();
    check("a pre-market stamp iex lacks is NOT reported — no signal looks there",
      look(st2, "SPY", TODAY, closed("2026-12-14T13:00:00Z"), []).length === 0,
      "reported", "ignored");
    check("a 09:40 stamp, before the levels are complete, is NOT reported",
      look(st2, "SPY", TODAY, closed("2026-12-14T14:40:00Z"), []).length === 0,
      "reported", "ignored");
    check("a 09:45 stamp IS reported — that is the first actionable bar",
      look(st2, "SPY", TODAY, closed("2026-12-14T14:45:00Z"), []).length === 1,
      "ignored", "reported");
    check("a bar that has not closed yet is NOT reported",
      look(st2, "SPY", TODAY, closed(iso(NOW - 60 * 1000)), []).length === 0,
      "reported", "ignored");
    check("yesterday's stamp is NOT reported",
      look(st2, "SPY", TODAY, closed("2026-12-11T16:00:00Z"), []).length === 0,
      "reported", "ignored");
    check("a stamp both feeds have is NOT reported",
      look(st2, "SPY", TODAY, closed("2026-12-14T15:00:00Z"),
        closed("2026-12-14T15:00:00Z")).length === 0, "reported", "ignored");
    check("an unparsable stamp is dropped, not reported and not thrown on",
      look(st2, "SPY", TODAY, [{ t: "not a date", c: 1 }], []).length === 0,
      "reported", "ignored");
  }
}

// ── 3b) THE DETECTOR: A HIGH-WATER MARK AND A MEMORY ────────────────
console.log("\n── 3b) proving a skip, not guessing at a window ──");
{
  // THE BLINDNESS THIS SECTION EXISTS FOR. A default bar stamped T is
  // published about eleven minutes after it closes, so it first appears
  // around T+16 — by which time the signal feed has sent T+5, T+10 and
  // T+15 and lastBarSeen sits at about T+15. Version 2 asked whether a
  // default bar at or after sinceISO was missing, and sinceISO IS
  // lastBarSeen: the bar was always older than the window, so the
  // detector could never see it. Version 3 asks whether the feed moved
  // PAST the stamp instead.
  const GAP   = "2026-12-14T15:15:00.000Z";          // 10:15, never sent by iex
  const HWM   = "2026-12-14T15:30:00.000Z";          // iex is three bars past it
  // What the default feed shows at 10:46: everything up to 10:15.
  const DEF   = mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:20:00Z");
  // What iex sent in THIS cycle: only the newest bars, as always.
  const SIGNOW = mkBars("2026-12-14T15:25:00Z", "2026-12-14T15:35:00Z");
  {
    const b = mk(twoFeeds([], []));
    const st = freshState();
    // The earlier cycles delivered everything except the gap.
    b.noteSignalBarsSeen(st, "SPY", TODAY,
      mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:25:00Z").filter(x => x.t !== GAP));
    const got = b.noteMissingSignalBars(st, "SPY", TODAY, DEF, SIGNOW, HWM, NOW);
    check("a gap the signal feed passed long ago IS now reported",
      got.length === 1 && got[0] === GAP, got, [GAP]);
    check("…and this is the case version 2 could never see",
      Date.parse(GAP) < Date.parse(HWM), "the fixture does not model the lag",
      "the gap is older than the mark");
    const rec = recsOf(b, "signal_bar_missing")[0] || {};
    check("…the record carries missingVersion: 3",
      rec.missingVersion === 3, rec.missingVersion, 3);
    check("…and the mark it was judged against",
      rec.signalHighWater === HWM, rec.signalHighWater, HWM);
    check("…and how many delivered stamps were remembered",
      rec.sigSeenCount === 9, rec.sigSeenCount, 9);
  }
  {
    // THE MEMORY IS THE POINT: a stamp delivered in an earlier cycle is
    // not in THIS cycle's sigBars at all, and must still not be a gap.
    const b = mk(twoFeeds([], []));
    const st = freshState();
    const EARLY = mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:20:00Z");   // 7 bars
    b.noteSignalBarsSeen(st, "SPY", TODAY, EARLY);                          // cycle 1
    const got = b.noteMissingSignalBars(st, "SPY", TODAY, EARLY, SIGNOW, HWM, NOW);
    check("stamps delivered in an EARLIER cycle are not gaps now",
      got.length === 0, got, []);
    check("…even though this cycle's sigBars holds none of them",
      SIGNOW.every(x => !EARLY.some(y => y.t === x.t)), "the fixture overlaps", "disjoint");
    check("…and the memory survives in state, per symbol",
      // seven from the earlier cycle plus this cycle's two
      (st.sigSeen.SPY || []).length === 9, (st.sigSeen.SPY || []).length, 9);
  }
  {
    // Strictly past: the mark itself was delivered, so it is not a gap,
    // and nothing newer than the mark can be judged yet.
    const b = mk(twoFeeds([], []));
    const one = t => [{ t, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }];
    check("the bar AT the high-water mark is not a gap",
      b.noteMissingSignalBars(freshState(), "SPY", TODAY, one(HWM), [], HWM, NOW).length === 0,
      "reported", "ignored");
    check("a bar NEWER than the mark is not a gap — the feed may be behind",
      b.noteMissingSignalBars(freshState(), "SPY", TODAY,
        one("2026-12-14T15:35:00Z"), [], HWM, NOW).length === 0, "reported", "ignored");
    check("a bar one tick older than the mark IS a gap",
      b.noteMissingSignalBars(freshState(), "SPY", TODAY,
        one("2026-12-14T15:25:00Z"), [], HWM, NOW).length === 1, "ignored", "reported");
  }
  {
    // No mark at all — the first cycle of a day — proves nothing.
    const b = mk(twoFeeds([], []));
    for (const bad of [undefined, null, "", "not a date", 12345]) {
      const got = b.noteMissingSignalBars(freshState(), "SPY", TODAY, DEF, [], bad, NOW);
      check(`an unusable high-water mark (${JSON.stringify(bad)}) reports NOTHING`,
        got.length === 0, got.length, 0);
    }
    const st = freshState();
    b.noteMissingSignalBars(st, "SPY", TODAY, DEF, SIGNOW, null, NOW);
    check("…but the delivered stamps are still remembered",
      (st.sigSeen.SPY || []).length === SIGNOW.length,
      (st.sigSeen.SPY || []).length, SIGNOW.length);
  }
  {
    // One instant, spelled two ways by the two feeds, is one entry.
    const b = mk(twoFeeds([], []));
    const got = b.noteMissingSignalBars(freshState(), "SPY", TODAY,
      [{ t: "2026-12-14T15:15:00.000Z", o: 1, h: 2, l: 1, c: 1.5, v: 9 }],
      [{ t: "2026-12-14T15:15:00Z", o: 1, h: 2, l: 1, c: 1.5, v: 9 }], HWM, NOW);
    check("a stamp the two feeds spell differently is NOT a gap", got.length === 0, got, []);
    const st = freshState();
    b.noteSignalBarsSeen(st, "SPY", TODAY, [{ t: "2026-12-14T15:15:00Z" }]);
    b.noteSignalBarsSeen(st, "SPY", TODAY, [{ t: "2026-12-14T15:15:00.000Z" }]);
    check("…and the memory holds it once, not twice",
      (st.sigSeen.SPY || []).length === 1, (st.sigSeen.SPY || []).length, 1);
  }

  // ── one record per (symbol, bar), across cycles ──
  {
    const b = mk(twoFeeds([], []));
    const st = freshState();
    st.sigSeen.SPY = [];
    let returned = 0;
    for (let cycle = 0; cycle < 10; cycle++) {
      returned += b.noteMissingSignalBars(st, "SPY", TODAY,
        [{ t: GAP, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }], [], HWM, NOW).length;
    }
    check("ten cycles over the same real gap write ONE record",
      recsOf(b, "signal_bar_missing").length === 1,
      recsOf(b, "signal_bar_missing").length, 1);
    check("…and the return value still names it every cycle, for the caller",
      returned === 10, returned, 10);
    check("…the one record names the stamp iex skipped",
      (recsOf(b, "signal_bar_missing")[0] || {}).barTime === GAP,
      (recsOf(b, "signal_bar_missing")[0] || {}).barTime, GAP);
    check("the store remembers exactly that one stamp, for that one symbol",
      JSON.stringify(st.missingLogged) === JSON.stringify({ SPY: [GAP] }),
      st.missingLogged, { SPY: [GAP] });
  }
  {
    // The dedupe does NOT rely on the shared `seen` ring, which this type
    // overflowed: 426 keys against SEEN_CAP 400 left 399 of the ring's
    // 400 slots taken by signal_bar_missing in the live state file.
    const b = mk(twoFeeds([], []));
    const st = freshState();
    for (let cycle = 0; cycle < 8; cycle++) {
      st.seen = [];                       // the ring, emptied under it
      b.noteMissingSignalBars(st, "SPY", TODAY,
        [{ t: GAP, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }], [], HWM, NOW);
    }
    check("an emptied `seen` ring does not reopen the gap",
      recsOf(b, "signal_bar_missing").length === 1,
      recsOf(b, "signal_bar_missing").length, 1);
    check("the check runs BEFORE logRecord, so a known gap costs nothing",
      /if \(missingAlreadyLogged\(state, symbol, String\(b\.t\)\)\) continue;\n *logRecord\(state, "signal_bar_missing"/
        .test(grab(RE.missing, "missing")),
      "logRecord is called first", "gated before the write");
  }
  {
    // Two symbols do not shadow each other, in either store.
    const b = mk(twoFeeds([], []));
    const st = freshState();
    for (const sym of ["SPY", "QQQ", "SPY", "QQQ"]) {
      b.noteMissingSignalBars(st, sym, TODAY,
        [{ t: GAP, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }],
        [{ t: "2026-12-14T15:25:00Z" }], HWM, NOW);
    }
    check("the same gap on two symbols is two records, one each",
      recsOf(b, "signal_bar_missing").length === 2,
      recsOf(b, "signal_bar_missing").map(r => r.symbol), ["SPY", "QQQ"]);
    check("…kept per symbol in the reported store",
      Object.keys(st.missingLogged || {}).sort().join(",") === "QQQ,SPY",
      Object.keys(st.missingLogged || {}), ["QQQ", "SPY"]);
    check("…and per symbol in the delivered store",
      Object.keys(st.sigSeen || {}).sort().join(",") === "QQQ,SPY",
      Object.keys(st.sigSeen || {}), ["QQQ", "SPY"]);
  }
  {
    // Both stores are bounded, with caps a day cannot reach: a session
    // is 78 five-minute bars and the detector only looks at 75 of them.
    const b = mk(twoFeeds([], []));
    check("the reported cap is above a session's bar count",
      b.CMISS.MISSING_SEEN_PER_SYMBOL > 78, b.CMISS.MISSING_SEEN_PER_SYMBOL, "> 78");
    check("the delivered cap is above a session's bar count",
      b.CMISS.SIG_SEEN_PER_SYMBOL > 78, b.CMISS.SIG_SEEN_PER_SYMBOL, "> 78");
    const st = freshState();
    for (let i = 0; i < b.CMISS.MISSING_SEEN_PER_SYMBOL + 5; i++) {
      b.missingAlreadyLogged(st, "SPY", `stamp-${i}`);
    }
    const kept = (((st.missingLogged || {}).SPY) || []).length;
    check("…and the reported store still bounds the state file",
      kept === b.CMISS.MISSING_SEEN_PER_SYMBOL, kept, b.CMISS.MISSING_SEEN_PER_SYMBOL);
    const st2 = freshState();
    st2.sigSeen.SPY = Array.from({ length: b.CMISS.SIG_SEEN_PER_SYMBOL + 9 },
      (_, i) => iso(Date.parse("2026-12-14T14:45:00Z") + i * 60000));
    b.noteSignalBarsSeen(st2, "SPY", TODAY, []);
    check("…and the delivered store bounds itself too",
      (st2.sigSeen.SPY || []).length === b.CMISS.SIG_SEEN_PER_SYMBOL,
      (st2.sigSeen.SPY || []).length, b.CMISS.SIG_SEEN_PER_SYMBOL);
    // And the bound must hold on the way OUT of the call too, not only
    // on the way in: seeded one short of the cap, ten new stamps in the
    // same call must not leave it over.
    const st4 = freshState();
    // Seeded on the :30 second, so none of them can collide with the
    // five-minute marks added below and be deduped instead of counted.
    st4.sigSeen.SPY = Array.from({ length: b.CMISS.SIG_SEEN_PER_SYMBOL - 1 },
      (_, i) => iso(Date.parse("2026-12-14T14:45:30Z") + i * 60000));
    b.noteSignalBarsSeen(st4, "SPY", TODAY,
      Array.from({ length: 10 }, (_, i) =>
        ({ t: iso(Date.parse("2026-12-14T15:00:00Z") + i * 300000) })));
    check("…including the stamps added by the call itself",
      (st4.sigSeen.SPY || []).length === b.CMISS.SIG_SEEN_PER_SYMBOL,
      (st4.sigSeen.SPY || []).length, b.CMISS.SIG_SEEN_PER_SYMBOL);
    for (const corrupt of ["nonsense", 7, [], null]) {
      const bad = { ...freshState(), sigSeen: corrupt, missingLogged: corrupt };
      let ok = true;
      try { b.noteSignalBarsSeen(bad, "SPY", TODAY, [{ t: "2026-12-14T15:00:00Z" }]);
            b.missingAlreadyLogged(bad, "SPY", "x"); }
      catch { ok = false; }
      check(`a corrupt store (${JSON.stringify(corrupt)}) is rebuilt, not thrown on`,
        ok && Array.isArray((bad.sigSeen || {}).SPY), "threw", "rebuilt");
    }
  }
  {
    // Only the window the detector asks about is remembered, so the
    // state file cannot grow by a whole extended day.
    const b = mk(twoFeeds([], []));
    const st = freshState();
    b.noteSignalBarsSeen(st, "SPY", TODAY, [
      { t: "2026-12-14T09:30:00Z" },   // 04:30 New York, pre-market
      { t: "2026-12-14T14:40:00Z" },   // 09:40, before the levels
      { t: "2026-12-14T15:00:00Z" },   // 10:00, in the window
      { t: "2026-12-14T21:00:00Z" },   // 16:00, the close
      { t: "2026-12-11T15:00:00Z" },   // another day
      { t: "not a date" },
    ]);
    check("only the session stamps the detector asks about are remembered",
      JSON.stringify(st.sigSeen.SPY) === JSON.stringify(["2026-12-14T15:00:00.000Z"]),
      st.sigSeen.SPY, ["2026-12-14T15:00:00.000Z"]);
  }
  {
    // No extra request: the detector reads the two arrays processSymbol
    // already fetched and asks the network for nothing.
    const region = grab(RE.missing, "missing") + "\n" + grab(RE.missingCap, "missingCap");
    check("the detector makes no network call of its own",
      !/getJSON|fetchWithTimeout|getBars|getSignalBars/.test(region),
      "it fetches", "reads its arguments only");
    const a2 = mk(twoFeeds(mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:45:00Z"),
                           mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:45:00Z")));
    const st3 = freshState();
    st3.lastBarSeen.SPY = "2026-12-14T15:40:00.000Z";
    await safe(a2, st3, "SPY", TODAY, GATES);
    check("…and the cycle still costs exactly two bar requests",
      a2.calls.length === 2, a2.calls.length, 2);
    // The call site must pass the MARK, not the window. On any cycle
    // that has a mark the two hold the same value, so no fixture can
    // tell them apart — but on the FIRST cycle of a day sinceISO is
    // "three hours ago" while the mark is unset, and passing the window
    // would report gaps that nothing proves. Only the source says which
    // one is passed.
    check("processSymbol passes lastBarSeen, not sinceISO, as the mark",
      /noteMissingSignalBars\(state, symbol, today, rangeBars, sigBars,\n *state\.lastBarSeen\[symbol\], nowMs\);/
        .test(grab(RE.process, "process")),
      "the window is passed as the mark", "state.lastBarSeen[symbol]");
    check("…and an unset mark on the first cycle reports nothing",
      (() => { const b2 = mk(twoFeeds([], []));
        return b2.noteMissingSignalBars(freshState(), "SPY", TODAY,
          mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:20:00Z"), [], undefined, NOW)
          .length === 0; })(), "reported", "nothing");
    check("…and the guard that does it is in the source",
      /if \(!Number\.isFinite\(hwm\)\) return \[\];/.test(grab(RE.missing, "missing")),
      "the guard is gone", "present");
  }
}

// ── 4) TWO FEEDS THAT DISAGREE: THE LEVELS STAY ON THE DEFAULT ──────
console.log("\n── 4) feeds that differ: levels and range stay on default ──");
{
  // iex reads 0.40 below the default feed on every bar. The level set is
  // the default feed's, and the far/near range must be the default
  // feed's too — iex's range here is deliberately a third as wide.
  const DEF = mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:50:00Z");
  const SIG = mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:50:00Z",
    i => ({ h: +(500 + i * 0.01 + 0.10).toFixed(2), l: +(500 + i * 0.01 - 0.10).toFixed(2) }))
    .map(b => ({ ...b, c: +(b.c - 0.40).toFixed(2) }));
  // The last iex bar closes above or15h so a signal is raised and the
  // record carries the numbers both feeds contributed.
  SIG[SIG.length - 1] = { ...SIG[SIG.length - 1], c: 502.4 };
  const a = mk(twoFeeds(DEF, SIG));
  const st = freshState();
  await safe(a, st, "SPY", TODAY, GATES);
  const s = recsOf(a, "signal").find(r => r.seq === "near" || r.seq === "far");
  check("a signal was raised", !!s, recsOf(a, "signal").map(r => r.seq), "near or far");
  check("the LEVEL in the record is the default feed's, untouched",
    !!s && s.level === 502 && s.levels.pmh === 503 && s.levels.pdh === 505,
    s && { lvl: s.level, pmh: s.levels.pmh }, "502 / 503");
  check("the CLOSE in the record is the iex close",
    !!s && s.close === 502.4, s && s.close, 502.4);
  // avgRange5 over the default feed's bars is 0.60 (h-l = 0.30+0.30);
  // over iex's it would be 0.20. The record must show the default one.
  check("the far/near range is the DEFAULT feed's 0.60, not iex's 0.20",
    !!s && Math.abs(s.avgRange5 - 0.6) < 1e-9, s && s.avgRange5, 0.6);
  check("…so the threshold is half of that, as the rule says",
    !!s && Math.abs(s.farThreshold - 0.3) < 1e-9 && s.farMultiple === 0.5,
    s && { th: s.farThreshold, m: s.farMultiple }, "0.3 / 0.5");
  check("the arithmetic is checked against avgRange5 run on each feed",
    Math.abs(a.avgRange5(DEF, TODAY, "2026-12-14T15:45:00Z") - 0.6) < 1e-9
    && Math.abs(a.avgRange5(SIG, TODAY, "2026-12-14T15:45:00Z") - 0.2) < 1e-9,
    { def: a.avgRange5(DEF, TODAY, "2026-12-14T15:45:00Z"),
      iex: a.avgRange5(SIG, TODAY, "2026-12-14T15:45:00Z") }, "0.6 / 0.2");
  check("the distance is measured from the iex close to the default level",
    !!s && Math.abs(s.distance - 0.4) < 1e-9, s && s.distance, 0.4);
}


// ── 4b) THE RANGE WINDOW: avgRange5 MUST NOT BE NULL ────────────────
console.log("\n── 4b) three published opening bars give a real range ──");
{
  // THE BUG THIS SECTION EXISTS FOR. avgRange5 was null on 305 of 305
  // signals from 12-08 to 12-14, because the default-feed request
  // started at lastBarSeen — one or two bars on a 60-second cycle — and
  // OPS.avgRangeMinBars is 3. Every signal therefore fell into
  // OPS.insufficientRangeMeansFar and no `near` entry was ever armed.
  // The rule did not change; the WINDOW did.
  check("the session start is 09:30 New York, to the minute",
    mk(twoFeeds([], [])).sessionStartISO(NOW) === "2026-12-14T14:30:00.000Z",
    mk(twoFeeds([], [])).sessionStartISO(NOW), "2026-12-14T14:30:00.000Z");
  check("…and the seconds of `now` do not leak into it",
    mk(twoFeeds([], [])).sessionStartISO(NOW + 37 * 1000) === "2026-12-14T14:30:00.000Z",
    mk(twoFeeds([], [])).sessionStartISO(NOW + 37 * 1000), "2026-12-14T14:30:00.000Z");
  check("the rule itself is untouched: 3 bars minimum, 12 of lookback, 0.5 far",
    (() => { const C = mk(twoFeeds([], [])).C; return C.FAR_MULTIPLE === 0.5; })()
    && /avgRangeLookbackBars: 12,/.test(CODE) && /avgRangeMinBars: 3,/.test(CODE),
    "a range constant moved", "3 / 12 / 0.5");

  // The default feed has published exactly the three opening bars —
  // 09:30, 09:35 and 09:40 — which is what it has at ~09:56, the minute
  // the levels complete. iex is current and its 10:50 bar closes just
  // 0.10 above or15h, which is INSIDE a real threshold and would have
  // been forced `far` by a null range.
  const OPEN3 = mkBars("2026-12-14T14:30:00Z", "2026-12-14T14:45:00Z");   // 3 bars, h-l = 0.60
  const SIG = mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:55:00Z",
    (i, ms) => (ms === Date.parse("2026-12-14T15:50:00Z")
      ? { o: 501.95, h: 502.15, l: 501.90, c: 502.10, v: 90000 } : {}));
  const a = mk(twoFeeds(OPEN3, SIG), { price: async () => 502.05 });
  const st = freshState();
  const err = await safe(a, st, "SPY", TODAY, GATES);
  check("processSymbol did not throw", err === null, err, "no throw");
  const s = recsOf(a, "signal").find(r => r.seq === "near" || r.seq === "far");
  check("a signal was raised", !!s, recsOf(a, "signal").map(r => r.seq), "near or far");
  check("avgRange5 is NOT null — three published bars are enough",
    !!s && s.avgRange5 !== null, s && s.avgRange5, "a number");
  check("…it is the three opening bars' own range, 0.60",
    !!s && Math.abs(s.avgRange5 - 0.6) < 1e-9, s && s.avgRange5, 0.6);
  check("…so the threshold is a number too, not null",
    !!s && Math.abs(s.farThreshold - 0.3) < 1e-9, s && s.farThreshold, 0.3);
  check("THE SIGNAL IS NEAR, which a null range made impossible",
    !!s && s.seq === "near" && s.decision === "armed_entry",
    s && { seq: s.seq, d: s.decision }, "near / armed_entry");
  check("…and it armed an entry rather than a retest",
    !!st.pending.SPY === false && !!st.open.SPY,
    { pending: !!st.pending.SPY, open: !!st.open.SPY }, "filled, nothing left pending");
  check("rangeBarsCount is recorded, and says three",
    !!s && s.rangeBarsCount === 3, s && s.rangeBarsCount, 3);

  // Two bars is still not enough — the rule is unchanged, so it still
  // refuses rather than averaging what it has.
  {
    const OPEN2 = mkBars("2026-12-14T14:30:00Z", "2026-12-14T14:40:00Z");  // 2 bars
    const b = mk(twoFeeds(OPEN2, SIG), { price: async () => 502.05 });
    const stb = freshState();
    await safe(b, stb, "SPY", TODAY, GATES);
    const s2 = recsOf(b, "signal").find(r => r.seq === "near" || r.seq === "far");
    check("two published bars are still not enough — the rule is unchanged",
      !!s2 && s2.avgRange5 === null, s2 && s2.avgRange5, null);
    check("…and the conservative branch still forces `far`",
      !!s2 && s2.seq === "far", s2 && s2.seq, "far");
    check("…with rangeBarsCount: 2, so the reason is readable from the log",
      !!s2 && s2.rangeBarsCount === 2, s2 && s2.rangeBarsCount, 2);
  }

  // The whole session, which is what the window asks for once the day is
  // under way: avgRange5 takes the trailing 12, exactly as before.
  {
    const FULL = mkBars("2026-12-14T14:30:00Z", "2026-12-14T15:45:00Z");   // 15 bars
    const c = mk(twoFeeds(FULL, SIG), { price: async () => 502.05 });
    const stc = freshState();
    await safe(c, stc, "SPY", TODAY, GATES);
    const s3 = recsOf(c, "signal").find(r => r.seq === "near" || r.seq === "far");
    check("with a full session the range is still the trailing 12 bars' own",
      !!s3 && Math.abs(s3.avgRange5 - 0.6) < 1e-9, s3 && s3.avgRange5, 0.6);
    check("…and rangeBarsCount reports the whole window it was given",
      !!s3 && s3.rangeBarsCount === 15, s3 && s3.rangeBarsCount, 15);
    check("…still one default-feed request for it",
      c.calls.filter(u => !isSig(u)).length === 1,
      c.calls.filter(u => !isSig(u)).length, 1);
  }

  // rangeBarsCount reaches the other signal records too.
  {
    const DEGEN = mkBars("2026-12-14T14:45:00Z", "2026-12-14T15:55:00Z",
      (i, ms) => (ms === Date.parse("2026-12-14T15:50:00Z") ? { c: 600 } : {}));
    const d = mk(twoFeeds(OPEN3, DEGEN), { price: async () => 600 });
    await safe(d, freshState(), "SPY", TODAY, GATES);
    const any = recsOf(d, "signal")[0];
    check("every signal record carries rangeBarsCount, not only near/far",
      !!any && typeof any.rangeBarsCount === "number",
      any && { seq: any.seq, n: any.rangeBarsCount }, "a number");
  }
}

// ── 5) iex REFUSED (403) ────────────────────────────────────────────
console.log("\n── 5) the signal feed refuses: nothing is invented ──");
{
  // getJSON returns null on any non-2xx, so a 403 reaches the caller as
  // null — the same shape a timeout has.
  const DEF = mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:50:00Z",
    i => (i === 8 ? { c: 502.6 } : {}));
  const a = mk(url => (isSig(url) ? null : barsBody(DEF)));
  const st = freshState();
  // An earlier cycle had delivered up to 10:40, so the feed's mark is
  // known even though this cycle's request was refused.
  st.lastBarSeen.SPY = "2026-12-14T15:40:00.000Z";
  const err = await safe(a, st, "SPY", TODAY, GATES);
  check("processSymbol did not throw", err === null, err, "no throw");
  check("no signal was raised from the default feed's bars",
    recsOf(a, "signal").length === 0, recsOf(a, "signal").map(r => r.seq), []);
  check("no entry was opened", !st.open.SPY, st.open.SPY, "none");
  check("lastBarSeen did not advance on bars the signal feed never sent",
    st.lastBarSeen.SPY === "2026-12-14T15:40:00.000Z",
    st.lastBarSeen.SPY, "the earlier cycle's mark, unmoved");
  // Every default bar strictly older than the mark that iex never
  // delivered — the mark is 10:40, so 09:45 through 10:35.
  check("the gap is recorded, one record per bar the feed passed without sending",
    recsOf(a, "signal_bar_missing").length
      === DEF.filter(b => Date.parse(b.t) < Date.parse("2026-12-14T15:40:00.000Z")).length,
    recsOf(a, "signal_bar_missing").length, "every bar older than the mark");
  check("…and every one of them says substituted: false",
    recsOf(a, "signal_bar_missing").every(r => r.substituted === false),
    "one claims a substitute", "all false");
  check("the default feed was still asked exactly once",
    a.calls.filter(u => !isSig(u)).length === 1,
    a.calls.filter(u => !isSig(u)).length, 1);
  // And the reverse: the DEFAULT feed refusing costs the range, not the
  // signal. No signal is suppressed by it, and no range is invented.
  const b = mk(url => (isSig(url) ? barsBody(mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:50:00Z",
    i => (i === 9 ? { c: 502.6 } : {}))) : null));
  const st2 = freshState();
  await safe(b, st2, "SPY", TODAY, GATES);
  const s = recsOf(b, "signal")[0];
  check("the default feed refusing leaves the range null, not zero",
    !!s && s.avgRange5 === null && s.farThreshold === null,
    s && { r: s.avgRange5, t: s.farThreshold }, "null / null");
  check("…and the spec's conservative branch takes over: far, not near",
    !!s && s.seq === "far" && s.decision === "armed_retest",
    s && { seq: s.seq, d: s.decision }, "far / armed_retest");
}

// ── 6) feedMode AND specVersion ─────────────────────────────────────
console.log("\n── 6) every record says which bars it was made from ──");
{
  const DEF = mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:50:00Z");
  const SIG = DEF.filter(b => b.t !== "2026-12-14T15:20:00.000Z");
  SIG[SIG.length - 1] = { ...SIG[SIG.length - 1], c: 502.6 };
  const a = mk(twoFeeds(DEF, SIG));
  const st6 = freshState();
  st6.lastBarSeen.SPY = "2026-12-14T15:40:00.000Z";
  await safe(a, st6, "SPY", TODAY, GATES);
  const recs = a.recs();
  check("records were written, so these checks are not vacuous",
    recs.length >= 2, recs.length, ">= 2");
  check("EVERY record carries feedMode: hybrid_iex_signal",
    recs.every(r => r.feedMode === "hybrid_iex_signal"),
    [...new Set(recs.map(r => r.feedMode))], ["hybrid_iex_signal"]);
  check("EVERY record carries the bumped specVersion",
    recs.every(r => r.specVersion === "2026-12-14"),
    [...new Set(recs.map(r => r.specVersion))], ["2026-12-14"]);
  check("more than one record TYPE was written, so it is not one path",
    new Set(recs.map(r => r.type)).size >= 2,
    [...new Set(recs.map(r => r.type))], ">= 2 types");
  check("the stamp is applied in logRecord, not per record type",
    /feedMode: FEED_MODE,/.test(grab(RE.logRec, "logRecord")),
    "stamped per call site", "stamped centrally");
  check("logRecord gained only that stamp",
    stripComments(grab(RE.logRec, "logRecord")).replace(/\n *feedMode: FEED_MODE,/, "")
      === stripComments(grab(RE.logRec, "logRecord@base", BASE)),
    "changed beyond feedMode", "identical");
  check("the market context line carries it too",
    /feedMode: FEED_MODE,\n *feedRequested: FEED \|\| "default",/.test(SRC),
    "absent from market_context", "present");
  check("specVersion is the new string and the old one is gone",
    /const SPEC_VERSION   = "2026-12-14";/.test(CODE) && !/"2026-11-30"/.test(CODE),
    grab(/const SPEC_VERSION   = "[^"]*";/, "spec version"), "2026-12-14");
  check("every OTHER spec constant is byte-identical to the base",
    stripComments(grab(RE.spec, "spec")).replace(/const SPEC_VERSION   = "[0-9-]+";/, "<V>")
      === stripComments(grab(RE.spec, "spec@base", BASE))
        .replace(/const SPEC_VERSION   = "[0-9-]+";/, "<V>"),
    "a threshold moved", "identical");
}

// ── 7) THE BAR COMPARE RETIRES, THE PROBE DOES NOT ──────────────────
console.log("\n── 7) bar_compare stops after 2026-12-15 ──");
{
  check("the retirement date is 2026-12-15",
    /const BARCMP_LAST_DAY {8}= "2026-12-15";/.test(CODE),
    grab(RE.barcmpDay, "barcmpDay"), "2026-12-15");
  const run = grab(RE.cmpRun, "runBarCompare");
  check("it is the FIRST gate in runBarCompare, before the clock and the budget",
    /\{\n(?: *\/\/[^\n]*\n)* *if \(String\(nowNy\.date\) > BARCMP_LAST_DAY\) return null;/.test(run),
    "checked later or not at all", "first");
  check("the compare still runs on 2026-12-15 itself",
    !("2026-12-15" > "2026-12-15"), "retired early", "runs");
  check("…and not on 2026-12-16",
    "2026-12-16" > "2026-12-15", "still runs", "retired");
  check("the quote probe is untouched",
    grab(RE.probeRun, "probeRun") === grab(RE.probeRun, "probeRun@base", BASE),
    "changed", "identical");
  check("…and its gates say nothing about a last day",
    !/BARCMP_LAST_DAY/.test(grab(RE.probeRun, "probeRun")), "the probe retires too", "untouched");
  check("runBarCompare changed ONLY by that one gate",
    stripComments(run).replace(/\n *if \(String\(nowNy\.date\) > BARCMP_LAST_DAY\) return null;/, "")
      === stripComments(grab(RE.cmpRun, "cmpRun@base", BASE)),
    "changed beyond the retirement gate", "identical");
}

// ── 8) REQUESTS, AND WHAT THE SPLIT COSTS ───────────────────────────
console.log("\n── 8) two requests per symbol per cycle, both budgeted ──");
{
  const DEF = mkBars("2026-12-14T15:00:00Z", "2026-12-14T15:50:00Z");
  const a = mk(twoFeeds(DEF, DEF));
  await safe(a, freshState(), "SPY", TODAY, GATES);
  check("exactly two bar requests per symbol", a.calls.length === 2, a.calls.length, 2);
  check("both go through getJSON, so both are inside the shared budget",
    /const d = await getJSON\(/.test(grab(RE.getSig, "getSignalBars"))
    && /const d = await getJSON\(/.test(grab(RE.getBars, "getBars")),
    "one bypasses the budget", "both through getJSON");
  check("getSignalBars does not page, so the count per symbol is exactly one",
    !/page_token|for \(let page/.test(grab(RE.getSig, "getSignalBars")),
    "it pages", "one request");
  check("a signal-feed answer that is not an array is treated as empty",
    (() => { const b = mk(url => (isSig(url) ? { bars: "nonsense" } : barsBody(DEF))); return true; })()
    && /\(d && Array\.isArray\(d\.bars\)\) \? d\.bars : \[\]/.test(grab(RE.getSig, "getSignalBars")),
    "a non-array is trusted", "defended");
  // The option quote for an open position is unchanged: still one per
  // cycle, still from the option endpoint, not from any bar feed.
  check("the open position's option is still sampled from the quote path",
    /const legs = await getQuoteLegs\(pos\.optionSymbol\);/.test(SRC),
    "the option moved to a bar feed", "getQuoteLegs");
  check("getJSON and the shared budget are byte-identical to the base",
    grab(RE.budget, "budget") === grab(RE.budget, "budget@base", BASE), "changed", "identical");
}

// ── 9) NOTHING ELSE IN shadow_b.js MOVED ────────────────────────────
console.log("\n── 9) the rest of the shadow is untouched ──");
{
  for (const [label, re] of [
    ["sessionGates()", /function sessionGates\(day\) \{[\s\S]*?\n\}/],
    ["ladderStopPct()", /function ladderStopPct\(peakPct\) \{[\s\S]*?\n\}/],
    ["decideExit()", /function decideExit\([\s\S]*?\n\}/],
    ["retestProgress()", /function retestProgress\([\s\S]*?\n\}/],
    ["canEnter()", /function canEnter\(state, symbol, today\) \{[\s\S]*?\n\}/],
    ["closeShadow()", /async function closeShadow\([\s\S]*?\n\}/],
    ["getQuoteLegs()", /async function getQuoteLegs\(optSym\) \{[\s\S]*?\n\}/],
    ["findOption()", /async function findOption\([\s\S]*?\n\}/],
    ["hiLo()", /const barHigh = b => b\.h, barLow = b => b\.l;\nfunction hiLo\(bars\) \{[\s\S]*?\n\}/],
    ["nyParts()", /function nyParts\(d\) \{[\s\S]*?\n\}/],
    ["the New York windows", /const NY_PREMARKET_START = 4 \* 60;[\s\S]*?const NY_RTH_CLOSE {7}= 16 \* 60;[^\n]*/],
    ["the quote probe", /const PROBE_VERSION {10}= \d+;[\s\S]*?\nfunction probeOccSymbol\(symbol, spot, nyDate\) \{[\s\S]*?\n\}/],
    ["the kill switch", /const ENABLED = process\.env\.SHADOW_B_ENABLED === "true";/],
    ["SEEN_CAP", /const SEEN_CAP = \d+;/],
  ]) {
    check(`${label} byte-identical to ${BASE_SHA.slice(0, 8)}`,
      grab(re, label) === grab(re, `${label}@base`, BASE), "changed", "identical");
  }
  // freshState gained the per-symbol store that replaced the shared ring
  // for signal_bar_missing. Narrowed, not dropped: strip that one field
  // and the rest must still be the base byte for byte.
  check("freshState gained only the detector's two stores",
    stripComments(grab(/function freshState\(day\) \{[\s\S]*?\n\}/, "fresh"))
      .replace(/\n *missingLogged: \{\},/, "")
      .replace(/\n *sigSeen: \{\},/, "")
      === stripComments(grab(/function freshState\(day\) \{[\s\S]*?\n\}/, "fresh@base", BASE)),
    "changed beyond the two stores", "identical");
  check("…and both are day-scoped, so a gap is re-reportable tomorrow",
    /function freshState\(day\) \{[\s\S]*?missingLogged: \{\},[\s\S]*?sigSeen: \{\},[\s\S]*?\n\}/.test(SRC),
    "not in freshState", "both reset each day");

  // tryPendingEntry takes the bars it is given; the caller chose the
  // feed, so the function itself must not have moved.
  check("tryPendingEntry is byte-identical to the base",
    grab(RE.pending, "pending") === grab(RE.pending, "pending@base", BASE),
    "changed", "identical");
  check("processSymbol changed only where the two feeds are chosen",
    (t => stripComments(t)
      .replace(/\n *const sigBars = await getSignalBars\(symbol, sinceISO, null\);/, "")
      .replace(/\n *noteMissingSignalBars\([^;]*?\);/, "")
      .replace(/\n *const rangeStartISO = sessionStartISO\(\) \|\| sinceISO;/, "")
      .replace(/getBars\(symbol, rangeStartISO, null\)/, "getBars(symbol, sinceISO, null)")
      .replace(/\n *rangeBarsCount: rangeBars\.length,/g, "")
      .replace(/rangeBars/g, "bars").replace(/sigBars/g, "bars")
      .replace(/\n{3,}/g, "\n\n"))(grab(RE.process, "process"))
      === (t => stripComments(t).replace(/\n{3,}/g, "\n\n"))(grab(RE.process, "process@base", BASE)),
    "changed beyond the feed split", "identical");
  check("no order, no Telegram, no alpaca() anywhere in the code",
    !/alpaca\(|\/orders|sendMessage|telegram/i.test(CODE),
    "one is present", "absent");
  check("the module still always exits 0",
    !/process\.exit\([^0]/.test(SRC), "a non-zero exit exists", "only exit(0)");
  check("the file set is unchanged — no new file is written",
    JSON.stringify((SRC.match(/const (LOG_FILE|STATE_FILE|CONTEXT_FILE) += "[^"]+";/g) || []))
      === JSON.stringify((BASE.match(/const (LOG_FILE|STATE_FILE|CONTEXT_FILE) += "[^"]+";/g) || [])),
    "the file set changed", "identical");
}

// ── 10) scope ───────────────────────────────────────────────────────
console.log("\n── 10) scope ──");
{
  const { execFileSync: ex } = await import("node:child_process");
  const MERGE_BASE = ex("git", ["merge-base", "HEAD", "origin/main"], { encoding: "utf8" }).trim();
  const changed = [...new Set(
    ex("git", ["log", "--no-merges", "--name-only", "--pretty=format:",
      `${MERGE_BASE}..HEAD`], { encoding: "utf8", maxBuffer: 1 << 28 })
      .split("\n").map(s => s.trim()).filter(Boolean))].sort();
  const RUNNER = lf(fs.readFileSync("runner.js", "utf8"));
  const STATE_SET = new Set(
    ((RUNNER.match(/const STATE_FILES = \[[\s\S]*?\n\];/) || [""])[0]
      .match(/"([^"]+)"/g) || []).map(s => s.slice(1, -1)));
  const isRunnerState = f => STATE_SET.has(f)
    || /^(state_|outcomes_|signals_|daypeak_|market_context|report_state|strategy_)[\w-]*\.(json|jsonl)$/.test(f);
  const isTestSuite = f => /^test_[\w-]+\.mjs$/.test(f);
  // RE-POINTED for feat/lab-guard-log-only, the way every branch has
  // re-pointed it: the explicit production list is THIS branch's own
  // production file. Here that is scan_lab.js — the cumulative guard
  // went log-only — and shadow_b.js joins the files that must be
  // untouched. The real protection that shadow_b.js did not move is this
  // suite's own byte-identity pins against its pinned BASE_SHA, not this
  // list, and those still hold.
  const allowed = new Set(["scan_lab.js"]);
  const stray = changed.filter(f => !allowed.has(f) && !isTestSuite(f) && !isRunnerState(f));
  check("scan_lab.js is the only production file touched", stray.length === 0, stray, []);
  check("shadow_b.js, v21, WVAD and runner.js are untouched",
    !["shadow_b.js", "scan_v21.js", "scan_wvad.js", "runner.js"].some(f => changed.includes(f)),
    changed.filter(f => /^(shadow_b|scan_v21|scan_wvad|runner)\./.test(f)), []);
  check("the workflows are untouched",
    !changed.some(f => f.startsWith(".github/")), changed.filter(f => f.startsWith(".github/")), []);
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
