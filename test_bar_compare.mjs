#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_bar_compare.mjs — the bar feed compare in shadow_b.js.
//
// Every level in this repo is built from 5-minute bars fetched with no
// feed parameter. If "default" resolves to IEX then pdh, pml and or15h
// are IEX highs, and nothing measured the gap. The compare measures it.
// What is asserted here, in order of importance:
//
//   1. it cannot touch a decision, an entry, an exit, a level, an order
//      or Telegram; it does not change the feed any other request asks
//      for; and it cannot spend more than its share of the budget;
//   2. it never records a header, a key, or a response body;
//   3. the arithmetic itself — counts per window, the per-bar diffs,
//      the volume ratio, the missing-bar count, the ages and the three
//      range comparisons — is right on fixtures whose answers are known
//      by construction, and an unknown number is null rather than 0.
//
// The compare is lifted out of shadow_b.js BY TEXT and run against a
// stubbed fetch and a frozen clock, so what is tested is the shipped
// code. grab() throws when a regex stops matching, so a drifting source
// fails loudly instead of passing vacuously.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import { execFileSync } from "node:child_process";

const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("shadow_b.js", "utf8"));
// PINNED, never read from origin/main. Section 11 compares shadow_b.js
// against the last main that had no compare; once this branch is merged,
// origin/main IS the compare, and a dynamic base would silently compare
// the change to itself. That rot cost two false passes on
// test_lab_closed_bar and two more on test_quote_probe, caught only by
// simulating the post-merge state. a001dace is this branch's parent.
const BASE_SHA = "a001daced7ad5427425ed176cd00e73a7b431b15";
const BASE = lf(execFileSync("git", ["show", `${BASE_SHA}:shadow_b.js`],
  { encoding: "utf8", maxBuffer: 1 << 28 }));
// Code lines only: the compare's own header comment names orders and
// Telegram when it explains why they are absent, and a substring search
// reads that prose as a violation.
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
  // Used by the narrowed pins in the "nothing else moved" section.
  spec:    /const SPEC_VERSION {3}= [\s\S]*?const HALF_DAYS = \{[^\n]*\};/,
  process: /async function processSymbol\([\s\S]*?\n\}/,
  getBars2:/async function getBars\(symbol, startISO, endISO\) \{[\s\S]*?\n\}/,
  // The whole compare, constants through the last pure function.
  cmp:     /const BARCMP_VERSION\s+= \d+;[\s\S]*?\nfunction compareBars\(symbol, day, aRes, bRes, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  run:     /async function runBarCompare\(state, today, nowNy, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  // Borrowed, not re-implemented: the compare reuses the probe's slugger
  // so there is exactly one place that can turn a body into a name.
  slug:    /const PROBE_ERROR_MAX {8}= \d+;/,
  slugFn:  /function probeErrorSlug\(body\) \{[\s\S]*?\n\}/,
  nyFmt:   /const NY_PARTS = new Intl\.DateTimeFormat\("en-CA", \{[\s\S]*?\n\}\);/,
  nyParts: /function nyParts\(d\) \{[\s\S]*?\n\}/,
  nyConst: /const NY_PREMARKET_START = 4 \* 60;[\s\S]*?const NY_RTH_CLOSE {7}= 16 \* 60;[^\n]*/,
  prevMin: /const PREV_RTH_MIN_BARS {2}= \d+;/,
  hilo:    /const barHigh = b => b\.h, barLow = b => b\.l;\nfunction hiLo\(bars\) \{[\s\S]*?\n\}/,
  barMs:   /const BAR_MS = 5 \* 60 \* 1000;/,
  symbols: /const SYMBOLS = \[[^\]]*\];/,
  // Only the ceilings and budgetLeft are LIFTED: the compare calls
  // fetchWithTimeout directly and getJSON not at all, so the stub below
  // stands in for the fetch and nothing else has to be rewritten.
  budgetOnly: /const MAX_REQUESTS_PER_RUN = \d+;[\s\S]*?\nfunction budgetLeft\(\) \{[\s\S]*?\n\}/,
  budget:  /const MAX_REQUESTS_PER_RUN = \d+;[\s\S]*?\nasync function getJSON\(url\) \{[\s\S]*?\n\}/,
  logRec:  /function logRecord\(state, type, body\) \{[\s\S]*?\n\}/,
  seenCap: /const SEEN_CAP = \d+;/,
  // Loose on purpose: pinning the VALUE here would make a changed feed
  // an extraction failure, which aborts the suite instead of failing the
  // one check that is about it. The byte-compare against the base does
  // the pinning.
  feed:    /const FEED = process\.env\.SHADOW_B_FEED \|\| "[^"]*";/,
  getBars: /async function getBars\(symbol, startISO, endISO\) \{[\s\S]*?\n\}/,
  fresh:   /function freshState\(day\) \{[\s\S]*?\n\}/,
  probeRun:/async function runQuoteProbe\(state, today, nowNy, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  main:    /\(async \(\) => \{\n  if \(!ENABLED\) process\.exit\(0\);[\s\S]*$/,
};

// ── the frozen clock ────────────────────────────────────────────────
// 2026-12-11 is a Friday. New York is UTC-5 in December, so 18:30Z is
// 13:30 New York: mid-session, well past the 10:00 gate.
const NOW   = Date.parse("2026-12-11T18:30:00Z");
const TODAY = "2026-12-11";
const NY    = { min: 13 * 60 + 30, date: TODAY };
const STEP  = 5 * 60 * 1000;
// A bar is complete 20 minutes after its CLOSE, so the newest complete
// stamp at NOW is 18:00Z (18:05 close + 20 = 18:25 < 18:30) and 18:05Z
// is NOT complete (18:10 + 20 = 18:30, and the rule is strictly later).
const LAST_COMPLETE_T = "2026-12-11T18:00:00Z";

const iso = ms => new Date(ms).toISOString();

// A run of 5-minute bars over [from, to), with any field overridable
// per bar. Values climb by a cent a bar so no two bars are identical.
function mkBars(fromISO, toISO, f = () => ({})) {
  const out = [];
  const end = Date.parse(toISO);
  let i = 0;
  for (let ms = Date.parse(fromISO); ms < end; ms += STEP, i++) {
    const base = +(700 + i * 0.01).toFixed(2);
    out.push({
      t: iso(ms), o: base, h: +(base + 0.2).toFixed(2), l: +(base - 0.2).toFixed(2),
      c: +(base + 0.05).toFixed(2), v: 100000, n: 10, vw: base,
      ...f(i, ms),
    });
  }
  return out;
}

// A whole day as the consolidated feed would send it: the previous
// regular session (78 bars, so it passes PREV_RTH_MIN_BARS), today's
// pre-market from 04:00 New York (66 bars) and today's session so far
// (48 bars, 09:30 to 13:30 New York).
const PREV_RTH    = () => mkBars("2026-12-10T14:30:00Z", "2026-12-10T21:00:00Z");
const TODAY_PRE   = () => mkBars("2026-12-11T09:00:00Z", "2026-12-11T14:30:00Z");
const TODAY_RTH   = () => mkBars("2026-12-11T14:30:00Z", "2026-12-11T18:30:00Z");
const FULL_DAY    = () => [...PREV_RTH(), ...TODAY_PRE(), ...TODAY_RTH()];
const barsBody    = bars => JSON.stringify({ bars, next_page_token: null });

// The compare, with fetch stubbed. `plan` is consulted per request: it
// gets the url and returns { status, text } or { throws: "AbortError" }.
function mk(plan) {
  const calls = [];
  const lines = [];
  const fetchStub = async (url, opts) => {
    calls.push({ url, headers: opts && opts.headers });
    const r = plan(url, calls.length - 1);
    if (r && r.throws) { const e = new Error("aborted"); e.name = r.throws; throw e; }
    return { status: r.status, text: async () => r.text };
  };
  const api = new Function("FETCH", "fsStub", `
const HEADERS = { "APCA-API-KEY-ID": "SECRET-KEY-ID-VALUE", "APCA-API-SECRET-KEY": "SECRET-SECRET-VALUE" };
const DATA_BASE = "https://data.alpaca.markets/v2";
const warn = () => {};
const SPEC_VERSION = "x", SCHEMA_VERSION = 1, SUGGESTION_VERSION = 1;
const FEED_MODE = "hybrid_iex_signal";   // logRecord stamps it centrally
const LOG_FILE = "shadow_b.jsonl";
const fs = fsStub;
${grab(RE.symbols, "symbols")}
${grab(RE.barMs, "barMs")}
${grab(RE.seenCap, "seenCap")}
${grab(RE.logRec, "logRecord")}
${grab(RE.budgetOnly, "budgetOnly")}
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) { return FETCH(url, options); }
${grab(RE.nyFmt, "nyFmt")}
${grab(RE.nyParts, "nyParts")}
${grab(RE.nyConst, "nyConst")}
${grab(RE.prevMin, "prevMin")}
${grab(RE.hilo, "hiLo")}
${grab(RE.slug, "slug")}
${grab(RE.slugFn, "slugFn")}
${grab(RE.cmp, "cmp")}
${grab(RE.run, "run")}
return { barCmpGetBars, compareBars, runBarCompare, probeErrorSlug,
         barCmpMedian, barCmpStats, barCmpTag, barCmpPrevRth, barCmpSide,
         barCmpCommon, barCmpRange, barCmpWindow, barCmpBudgetLeft,
         budget, counts: () => barCmpRequests,
         C: { BARCMP_VERSION, BARCMP_MAX_REQUESTS, BARCMP_MIN_INTERVAL_MS,
              BARCMP_FEEDS, BARCMP_LOOKBACK_DAYS, NY_BARCMP_START,
              BARCMP_COMPLETE_AFTER_CLOSE_MS, MAX_REQUESTS_PER_RUN, SYMBOLS } };
`)(fetchStub, { appendFileSync: (_f, l) => lines.push(l) });
  return { ...api, calls, lines, recs: () => lines.map(l => JSON.parse(l)) };
}

// Answer every request with the same full day on both feeds.
const samePlan = (bars = FULL_DAY()) => () => ({ status: 200, text: barsBody(bars) });
// Answer the default feed with `a` and the iex feed with `b`.
const twoFeedPlan = (a, b) => url =>
  ({ status: 200, text: barsBody(url.includes("feed=iex") ? b : a) });

// A compare that THROWS is itself a regression; it must come out as a
// failed check, not as a crash that skips every later section. The
// sentinel carries the record's full SHAPE with nulls, so a throw makes
// later checks fail on a value instead of throwing again on a missing
// field and aborting the suite.
const EMPTY_SIDE = () => ({ status: null, error: "__threw", bars: null,
  truncated: null, windows: { premarket: null, rth: null }, latest: null });
const EMPTY_STATS = () => ({ n: 0, meanAbs: null, medianAbs: null, maxAbs: null,
  meanAbsPct: null, medianAbsPct: null, maxAbsPct: null });
const EMPTY_RANGE = () => ({ default: {}, iex: {}, diffHigh: null, diffLow: null, differs: null });
const EMPTY_REC = msg => ({
  __threw: String(msg), symbol: null,
  feeds: { default: EMPTY_SIDE(), iex: EMPTY_SIDE() },
  common: { n: 0, nDefault: 0, nIex: 0, missingInIex: 0, volRatioMedian: null,
            h: EMPTY_STATS(), l: EMPTY_STATS(), c: EMPTY_STATS() },
  ranges: { or15: EMPTY_RANGE(), premarket: EMPTY_RANGE(), prevDay: EMPTY_RANGE() },
});
const safeRun = async (a, ...args) => {
  try { return await a.runBarCompare(...args); }
  catch (e) { return [EMPTY_REC(e && e.message)]; }
};
const safeCmp = (a, ...args) => {
  try { return a.compareBars(...args); }
  catch (e) { return EMPTY_REC(e && e.message); }
};
// Read TOTALLY, never defensively-by-halves: a regression that drops a
// feed leg, a range or a statistics block must fail a check on a value,
// and a nested read on the missing piece must not throw past the rest of
// the suite. Each accessor therefore returns the full shape with the
// sentinel's nulls, overlaid with whatever the record actually has. The
// shape checks in section 10 read the raw record instead, so these
// defaults cannot hide a missing key from them.
const side = (r, feed) => ({ ...EMPTY_SIDE(),
  ...(((r && r.feeds) || {})[feed] || {}),
  windows: { ...EMPTY_SIDE().windows, ...((((r && r.feeds) || {})[feed] || {}).windows || {}) } });
const rng  = (r, win)  => ({ ...EMPTY_RANGE(), ...(((r && r.ranges) || {})[win] || {}) });
const com  = r => ({ ...EMPTY_REC("none").common, ...((r && r.common) || {}) });
const st   = (r, k)    => ({ ...EMPTY_STATS(), ...(com(r)[k] || {}) });
// `latest` is legitimately null on an empty or failed response, so a
// dereference of it goes through this and fails on a value instead of
// throwing when a regression drops the leg entirely.
const lat  = (r, feed) => side(r, feed).latest || {};
const first = rs => (Array.isArray(rs) ? rs[0] : rs) || {};

console.log("════════════════════════════════════════════════════════════");
console.log(" test_bar_compare — is it the same bar on both feeds?");
console.log(`  base: ${BASE_SHA.slice(0, 12)}`);
console.log("════════════════════════════════════════════════════════════");

// ── 1) IT CANNOT TRADE, IT CANNOT MOVE THE FEED, IT CANNOT OVERSPEND ─
console.log("\n── 1) isolation: read-only, feed untouched, inside the budget ──");
{
  const region = grab(RE.cmp, "cmp") + "\n" + grab(RE.run, "run");
  for (const pat of ["alpaca(", "/orders", "submitOrder", "closePosition",
                     "sendMessage", "telegram", "TRADING_BASE", "process.exit"]) {
    check(`the compare contains no ${pat}`, !region.includes(pat), pat, "absent");
  }
  check("no HTTP method is set anywhere in the file's code — GET only",
    !/method\s*:/.test(CODE), "a method is set", "GET only");
  check("the compare writes no file of its own — logRecord only",
    (region.match(/appendFileSync|writeFileSync/g) || []).length === 0,
    (region.match(/appendFileSync|writeFileSync/g) || []), []);
  check("the only state it writes is its own timestamp",
    (region.match(/state\.\w+ =/g) || []).join(",") === "state.lastBarCmpMs =",
    (region.match(/state\.\w+ =/g) || []), ["state.lastBarCmpMs ="]);
  check("it is charged to the SHARED budget, not only its own",
    region.includes("budget.requests++") && region.includes("return budgetLeft();"),
    "a ceiling is missing", "both");
  check("the shared ceiling is consulted after its own, inside one function",
    /function barCmpBudgetLeft\(\) \{\n  if \(barCmpRequests >= BARCMP_MAX_REQUESTS\) return false;\n  return budgetLeft\(\);\n\}/.test(region),
    "barCmpBudgetLeft changed shape", "both ceilings, one place");

  // The feed every OTHER request asks for must not move. getBars is the
  // one function the levels and the signals read bars with.
  check("getBars is byte-identical to the base — the levels' feed is untouched",
    grab(RE.getBars, "getBars") === grab(RE.getBars, "getBars@base", BASE),
    "changed", "identical");
  check("FEED itself is unchanged",
    grab(RE.feed, "feed") === grab(RE.feed, "feed@base", BASE), "changed", "identical");
  check("the compare never assigns FEED",
    !/FEED\s*=/.test(region), "it assigns FEED", "never");
  // "iex" appears twice in the module and both are accounted for: the
  // quote probe's own feed list (pinned byte-identical in section 11)
  // and this compare's. Neither is a feed any OTHER request asks for.
  check("the compare names iex exactly once, in BARCMP_FEEDS",
    (grab(RE.cmp, "cmp").match(/"iex"/g) || []).length === 1
    && /const BARCMP_FEEDS\s+= \[null, "iex"\];/.test(CODE),
    (grab(RE.cmp, "cmp").match(/"iex"/g) || []), ["iex", "once, in BARCMP_FEEDS"]);
  // Three accounted-for mentions from 2026-12-14: the quote probe's feed
  // list, this compare's, and SIGNAL_FEED's default. Each is named, so a
  // fourth — some other request quietly asking for iex — still fails.
  check("the module's three iex mentions are the probe's, the compare's and SIGNAL_FEED's",
    (CODE.match(/"iex"/g) || []).length === 3
    && /const SIGNAL_FEED = process\.env\.SHADOW_B_SIGNAL_FEED \|\| "iex";/.test(CODE),
    (CODE.match(/"iex"/g) || []).length, 3);

  // It is the LAST thing main does, after the quote probe.
  const main = grab(RE.main, "main");
  const iProbe = main.indexOf("runQuoteProbe(state");
  const iCmp = main.indexOf("runBarCompare(state");
  const iSave = main.indexOf("saveState(state)");
  check("the compare is called after the quote probe and before saveState",
    iProbe > 0 && iCmp > iProbe && iSave > iCmp, { iProbe, iCmp, iSave }, "probe < compare < save");
  check("its failure is swallowed, like every other non-fatal path",
    /try \{ await runBarCompare\(state, today, nowNy\); \}\n *catch \(e\) \{ warn\(/.test(main),
    "not wrapped", "wrapped in try/catch");
  check("no decision, entry, exit or level reads the compare",
    (SRC.match(/runBarCompare|compareBars\(/g) || []).length
      === (grab(RE.cmp, "cmp").match(/compareBars\(/g) || []).length
        + (grab(RE.run, "run").match(/compareBars\(/g) || []).length + 2,
    (SRC.match(/runBarCompare|compareBars\(/g) || []), "definition, its own call, and main's");
}

// ── 2) THE GATES ────────────────────────────────────────────────────
console.log("\n── 2) 10:00 New York, the regular session, once per fifteen ──");
{
  // Before 10:00 New York: the opening range is still forming.
  for (const [label, min] of [["08:00 (pre-market)", 8 * 60],
                              ["09:30 (the open)", 9 * 60 + 30],
                              ["09:59 (one minute early)", 9 * 60 + 59]]) {
    const a = mk(samePlan());
    const r = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, { min, date: TODAY }, NOW);
    check(`at ${label} it does not run`, r === null && a.calls.length === 0,
      { r: r === null ? "null" : "ran", calls: a.calls.length }, "null / 0 requests");
  }
  // After the close, and at the close itself.
  for (const [label, min] of [["16:00 (the close)", 16 * 60],
                              ["18:00 (after hours)", 18 * 60]]) {
    const a = mk(samePlan());
    const r = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, { min, date: TODAY }, NOW);
    check(`at ${label} it does not run`, r === null && a.calls.length === 0,
      { r: r === null ? "null" : "ran", calls: a.calls.length }, "null / 0 requests");
  }
  // 10:00 exactly is the first minute it may run.
  {
    const a = mk(samePlan());
    const r = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, { min: 10 * 60, date: TODAY }, NOW);
    check("at 10:00 exactly it DOES run", Array.isArray(r) && a.calls.length === 12,
      { ran: Array.isArray(r), calls: a.calls.length }, "12 requests");
  }

  // Fifteen minutes, from state, with a fresh harness per case so a
  // spent ceiling can never be mistaken for the interval gate.
  const cases = [
    ["0 minutes ago",  0,               false],
    ["14 minutes ago", 14 * 60 * 1000,  false],
    ["15 minutes ago", 15 * 60 * 1000,  true],
    ["40 minutes ago", 40 * 60 * 1000,  true],
  ];
  for (const [label, ago, shouldRun] of cases) {
    const a = mk(samePlan());
    const r = await safeRun(a, { lastBarCmpMs: NOW - ago, seen: [] }, TODAY, NY, NOW);
    const ran = Array.isArray(r);
    check(`last compare ${label} ⇒ ${shouldRun ? "runs" : "does not run"}`,
      ran === shouldRun && (a.calls.length === 0) === !shouldRun,
      { ran, calls: a.calls.length }, shouldRun ? "runs, 12 requests" : "null, 0 requests");
  }
  check("the interval is fifteen minutes, not five", mk(samePlan()).C.BARCMP_MIN_INTERVAL_MS === 900000,
    mk(samePlan()).C.BARCMP_MIN_INTERVAL_MS, 900000);
  check("the gate minute is 10:00 New York", mk(samePlan()).C.NY_BARCMP_START === 600,
    mk(samePlan()).C.NY_BARCMP_START, 600);

  // The stamp is claimed BEFORE the requests, so a run that dies cannot
  // immediately re-compare on the next cycle.
  {
    const a = mk(() => { throw new Error("boom"); });
    const stDied = { lastBarCmpMs: null, seen: [] };
    await safeRun(a, stDied, TODAY, NY, NOW);
    check("a compare that dies mid-run still claimed its timestamp",
      stDied.lastBarCmpMs === NOW, stDied.lastBarCmpMs, NOW);
  }
  // A non-finite stored stamp must not block it forever.
  {
    const a = mk(samePlan());
    const r = await safeRun(a, { lastBarCmpMs: "nonsense", seen: [] }, TODAY, NY, NOW);
    check("a corrupt stored timestamp does not wedge the compare shut",
      Array.isArray(r), Array.isArray(r), true);
  }
}

// ── 3) TWELVE REQUESTS, SAME START, TWO FEEDS ───────────────────────
console.log("\n── 3) twelve requests: six symbols × two feeds ──");
{
  const a = mk(samePlan());
  const r = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW);
  check("exactly twelve requests", a.calls.length === 12, a.calls.length, 12);
  check("its own ceiling is twelve", a.C.BARCMP_MAX_REQUESTS === 12, a.C.BARCMP_MAX_REQUESTS, 12);
  check("all twelve were charged to its own counter", a.counts() === 12, a.counts(), 12);
  check("all twelve were charged to the SHARED budget too",
    a.budget.requests === 12, a.budget.requests, 12);
  const u = i => (a.calls[i] && a.calls[i].url) || "";
  check("the six symbols are the shadow's own six, in order",
    a.C.SYMBOLS.every((s, i) => u(i * 2).includes(`/stocks/${s}/bars`)),
    a.C.SYMBOLS.map((s, i) => `${s}:${u(i * 2).includes(`/stocks/${s}/bars`)}`), "all six");
  check("each symbol is asked once with no feed and once with feed=iex",
    a.C.SYMBOLS.every((_, i) => !u(i * 2).includes("feed=") && u(i * 2 + 1).includes("feed=iex")),
    [u(0), u(1)], "default then iex");
  const starts = [...new Set(a.calls.map(c => (/start=([^&]+)/.exec(c.url) || [])[1]))];
  check("every one of the twelve was asked for the IDENTICAL start",
    starts.length === 1, starts, "one start");
  check("the start is BARCMP_LOOKBACK_DAYS before now",
    decodeURIComponent(starts[0] || "") === iso(NOW - 5 * 86400000),
    decodeURIComponent(starts[0] || ""), iso(NOW - 5 * 86400000));
  check("the timeframe is 5Min", a.calls.every(c => c.url.includes("timeframe=5Min")),
    u(0), "timeframe=5Min");
  check("every request is to the bars endpoint, not quotes or trades",
    a.calls.every(c => /\/v2\/stocks\/[A-Z]+\/bars\?/.test(c.url)), u(0), "bars only");
  check("one record per symbol — six in all", a.recs().length === 6, a.recs().length, 6);
  check("six records returned as well", Array.isArray(r) && r.length === 6,
    Array.isArray(r) ? r.length : r, 6);

  // The thirteenth request is refused by its own ceiling, and refused
  // without a fetch.
  const before = a.calls.length;
  const extra = await a.barCmpGetBars("SPY", "2026-12-06T18:30:00Z", null, NOW);
  check("a thirteenth request is refused by its own ceiling",
    extra.error === "cmp_budget" && a.calls.length === before,
    { e: extra.error, calls: a.calls.length }, "cmp_budget / no fetch");
  check("a refused request invents no bars",
    extra.bars === null && extra.status === null, extra, "all null");
}
{
  // The SHARED ceiling bites first when LAB has nearly spent it.
  const a = mk(samePlan());
  a.budget.requests = a.C.MAX_REQUESTS_PER_RUN - 1;     // one left for everyone
  const r = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW);
  check("with one request left in the shared budget, only one goes out",
    a.calls.length === 1, a.calls.length, 1);
  check("…and the compare still produces its six records rather than hanging",
    Array.isArray(r) && r.length === 6, Array.isArray(r) ? r.length : r, 6);
  const rest = first(r.slice(1));
  check("…with the budget named as the reason, not a fake zero",
    side(rest, "default").error === "cmp_budget"
    && side(rest, "default").bars === null
    && side(rest, "default").windows.rth === null,
    side(rest, "default"), "cmp_budget, nulls");
}
{
  // Already exhausted ⇒ it does not even claim the timestamp.
  const a = mk(samePlan());
  a.budget.requests = a.C.MAX_REQUESTS_PER_RUN;
  const stX = { lastBarCmpMs: null, seen: [] };
  const r = await safeRun(a, stX, TODAY, NY, NOW);
  check("a compare refused by the spent shared budget does not run at all",
    r === null && a.calls.length === 0 && stX.lastBarCmpMs === null,
    { r: r === null ? "null" : "ran", calls: a.calls.length, stamp: stX.lastBarCmpMs },
    "null / 0 / unclaimed");
}

// ── 4) COUNTS IN THE TWO WINDOWS ────────────────────────────────────
console.log("\n── 4) pre-market 04:00-09:30 and the session 09:30-16:00 ──");
{
  const a = mk(samePlan());
  const rs = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW);
  const r = first(rs);
  check("the pre-market count is today's 04:00-09:30 bars only",
    side(r, "default").windows.premarket === 66, side(r, "default").windows.premarket, 66);
  check("the session count is today's 09:30-16:00 bars only",
    side(r, "default").windows.rth === 48, side(r, "default").windows.rth, 48);
  check("the two windows exclude the previous session's 78 bars",
    side(r, "default").bars === 192
    && side(r, "default").windows.premarket + side(r, "default").windows.rth === 114,
    { bars: side(r, "default").bars }, "192 returned, 114 today");
  check("iex is counted independently, in the same two windows",
    side(r, "iex").windows.premarket === 66 && side(r, "iex").windows.rth === 48,
    side(r, "iex").windows, { premarket: 66, rth: 48 });

  // A feed that returns only the session, which is what a restricted
  // feed looks like.
  const b = mk(twoFeedPlan(FULL_DAY(), TODAY_RTH()));
  const r2 = first(await safeRun(b, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW));
  check("a feed with no pre-market bars counts 0, not null",
    side(r2, "iex").windows.premarket === 0, side(r2, "iex").windows.premarket, 0);
  check("…and its session count still stands", side(r2, "iex").windows.rth === 48,
    side(r2, "iex").windows.rth, 48);
  check("a 04:00 boundary bar is pre-market, not excluded",
    a.barCmpWindow(a.barCmpTag(mkBars("2026-12-11T09:00:00Z", "2026-12-11T09:05:00Z")),
      TODAY, 4 * 60, 9 * 60 + 30).length === 1, "excluded", "counted");
  check("a 09:30 boundary bar is session, not pre-market",
    a.barCmpWindow(a.barCmpTag(mkBars("2026-12-11T14:30:00Z", "2026-12-11T14:35:00Z")),
      TODAY, 4 * 60, 9 * 60 + 30).length === 0
    && a.barCmpWindow(a.barCmpTag(mkBars("2026-12-11T14:30:00Z", "2026-12-11T14:35:00Z")),
      TODAY, 9 * 60 + 30, 16 * 60).length === 1, "misplaced", "session");
  check("a 16:00 bar is in neither window",
    a.barCmpWindow(a.barCmpTag(mkBars("2026-12-11T21:00:00Z", "2026-12-11T21:05:00Z")),
      TODAY, 9 * 60 + 30, 16 * 60).length === 0, "counted", "excluded");
}

// ── 5) THE PER-BAR COMPARISON ───────────────────────────────────────
console.log("\n── 5) identical feeds, a small difference, missing bars ──");
{
  const a = mk(samePlan());
  // (a) the two feeds are the same feed.
  {
    const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: FULL_DAY() },
      { status: 200, bars: FULL_DAY() }, NOW);
    for (const k of ["h", "l", "c"]) {
      check(`(identical) ${k} shows a zero difference, not null`,
        st(r, k).meanAbs === 0 && st(r, k).medianAbs === 0 && st(r, k).maxAbs === 0,
        st(r, k), "all zero");
      check(`(identical) ${k} percentages are zero too`,
        st(r, k).meanAbsPct === 0 && st(r, k).maxAbsPct === 0, st(r, k), "zero pct");
    }
    check("(identical) no bar is missing", com(r).missingInIex === 0, com(r).missingInIex, 0);
    check("(identical) the volume ratio is exactly 1",
      com(r).volRatioMedian === 1, com(r).volRatioMedian, 1);
    check("(identical) only COMPLETE bars were compared — the last five are not",
      com(r).n === 109, com(r).n, 109);
    check("(identical) the completeness rule is declared in the record",
      com(r).rule === "closed_over_20min" && com(r).completeAfterCloseSec === 1200,
      { rule: com(r).rule, s: com(r).completeAfterCloseSec }, "closed_over_20min / 1200");
    check("(identical) the same count on both sides",
      com(r).nDefault === 109 && com(r).nIex === 109,
      { d: com(r).nDefault, i: com(r).nIex }, "109 / 109");
  }

  // (b) a small, exactly known difference. Three complete bars, highs
  // 100/200/300 against 100.1/200.2/300.3 — so |Δ| is 0.1/0.2/0.3 and
  // each is 0.1% of the default value.
  {
    const A = [
      { t: "2026-12-11T15:00:00Z", o: 1, h: 100, l: 50, c: 70, v: 100000 },
      { t: "2026-12-11T15:05:00Z", o: 1, h: 200, l: 50, c: 70, v: 100000 },
      { t: "2026-12-11T15:10:00Z", o: 1, h: 300, l: 50, c: 70, v: 100000 },
    ];
    const B = [
      { t: "2026-12-11T15:00:00Z", o: 1, h: 100.1, l: 50, c: 70, v: 3000 },
      { t: "2026-12-11T15:05:00Z", o: 1, h: 200.2, l: 50, c: 70, v: 2000 },
      { t: "2026-12-11T15:10:00Z", o: 1, h: 300.3, l: 50, c: 70, v: 1000 },
    ];
    const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: A }, { status: 200, bars: B }, NOW);
    check("(small Δ) three bars were compared", com(r).n === 3, com(r).n, 3);
    check("(small Δ) mean |Δh| is 0.2 points", st(r, "h").meanAbs === 0.2, st(r, "h").meanAbs, 0.2);
    check("(small Δ) median |Δh| is 0.2 points", st(r, "h").medianAbs === 0.2, st(r, "h").medianAbs, 0.2);
    check("(small Δ) max |Δh| is 0.3 points", st(r, "h").maxAbs === 0.3, st(r, "h").maxAbs, 0.3);
    check("(small Δ) every |Δh| is 0.1% of the default high",
      st(r, "h").meanAbsPct === 0.1 && st(r, "h").medianAbsPct === 0.1 && st(r, "h").maxAbsPct === 0.1,
      st(r, "h"), "0.1% throughout");
    check("(small Δ) l and c, which did not move, read zero",
      st(r, "l").maxAbs === 0 && st(r, "c").maxAbs === 0,
      { l: st(r, "l").maxAbs, c: st(r, "c").maxAbs }, "0 / 0");
    check("(small Δ) the median volume ratio is 0.02",
      com(r).volRatioMedian === 0.02, com(r).volRatioMedian, 0.02);
    check("(small Δ) the ratio says how many bars it came from",
      com(r).volRatioN === 3, com(r).volRatioN, 3);
    // The percentage is taken against the default feed's own value,
    // which is the number every bot in this repo decides on.
    check("(small Δ) the percentage base is the default feed, not iex",
      Math.abs(st(r, "h").maxAbsPct - (0.3 / 300) * 100) < 1e-9,
      st(r, "h").maxAbsPct, (0.3 / 300) * 100);
  }

  // (b2) a SKEWED difference, where the mean and the median are
  // different numbers. Three bars agree to within 0.1 and one is out by
  // 1.0: the median |Δh| is 0.1 and the mean is 0.325, so a mean
  // reported under the median's name fails here. The same for volume.
  {
    const mkPair = (h, v) => ({ t: "", o: 1, h, l: 50, c: 70, v });
    const ts = ["15:00", "15:05", "15:10", "15:15"].map(s => `2026-12-11T${s}:00Z`);
    const A = ts.map((t, i) => ({ ...mkPair(100, 100000), t }));
    const B = ts.map((t, i) => ({ ...mkPair(i === 3 ? 101 : 100.1, i === 3 ? 10000 : 90000), t }));
    const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: A }, { status: 200, bars: B }, NOW);
    check("(skewed) the median |Δh| is 0.1 — the middle, not the average",
      st(r, "h").medianAbs === 0.1, st(r, "h").medianAbs, 0.1);
    check("(skewed) the mean |Δh| is 0.325, and is reported separately",
      st(r, "h").meanAbs === 0.325, st(r, "h").meanAbs, 0.325);
    check("(skewed) the max |Δh| is the outlier, 1",
      st(r, "h").maxAbs === 1, st(r, "h").maxAbs, 1);
    check("(skewed) the median volume ratio is 0.9, not the mean 0.7",
      com(r).volRatioMedian === 0.9, com(r).volRatioMedian, 0.9);
    check("(skewed) the median percentage is 0.1%, not the mean 0.325%",
      st(r, "h").medianAbsPct === 0.1 && st(r, "h").meanAbsPct === 0.325,
      { med: st(r, "h").medianAbsPct, mean: st(r, "h").meanAbsPct }, "0.1 / 0.325");
  }

  // (c) bars missing on iex.
  {
    const A = mkBars("2026-12-11T15:00:00Z", "2026-12-11T16:00:00Z");       // 12 bars
    const B = A.filter((_, i) => i % 3 !== 0);                              // 8 bars, 4 gone
    const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: A }, { status: 200, bars: B }, NOW);
    check("(missing) four bars present on the consolidated feed are absent on iex",
      com(r).missingInIex === 4, com(r).missingInIex, 4);
    check("(missing) the common count excludes them",
      com(r).n === 8, com(r).n, 8);
    check("(missing) each side's own count is reported",
      com(r).nDefault === 12 && com(r).nIex === 8,
      { d: com(r).nDefault, i: com(r).nIex }, "12 / 8");
    check("(missing) a bar absent on iex contributes no difference",
      st(r, "h").n === 8, st(r, "h").n, 8);
    // The reverse: a bar iex has and the consolidated feed does not is
    // NOT counted as missing — the field is named for one direction.
    const r2 = safeCmp(a, "SPY", TODAY, { status: 200, bars: B }, { status: 200, bars: A }, NOW);
    check("(missing) an extra bar on iex is not counted as a missing one",
      com(r2).missingInIex === 0 && com(r2).nIex === 12,
      { m: com(r2).missingInIex, i: com(r2).nIex }, "0 / 12");
  }

  // (d) the completeness boundary, to the minute.
  {
    const one = t => [{ t, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }];
    const atLast = safeCmp(a, "SPY", TODAY, { status: 200, bars: one(LAST_COMPLETE_T) },
      { status: 200, bars: one(LAST_COMPLETE_T) }, NOW);
    check("a bar closed 25 minutes ago IS complete", com(atLast).n === 1, com(atLast).n, 1);
    const atEdge = safeCmp(a, "SPY", TODAY, { status: 200, bars: one("2026-12-11T18:05:00Z") },
      { status: 200, bars: one("2026-12-11T18:05:00Z") }, NOW);
    check("a bar closed exactly 20 minutes ago is NOT complete — the rule is strict",
      com(atEdge).n === 0, com(atEdge).n, 0);
    const fresh = safeCmp(a, "SPY", TODAY, { status: 200, bars: one("2026-12-11T18:25:00Z") },
      { status: 200, bars: one("2026-12-11T18:25:00Z") }, NOW);
    check("a bar that just closed is not compared, so a release lag is never a disagreement",
      com(fresh).n === 0 && com(fresh).missingInIex === 0,
      { n: com(fresh).n, m: com(fresh).missingInIex }, "0 / 0");
  }

  // (e) nothing to compare ⇒ nulls, never zeros that read as agreement.
  {
    const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: [] }, { status: 200, bars: [] }, NOW);
    check("with no common bars every statistic is null, not 0",
      st(r, "h").meanAbs === null && st(r, "h").medianAbs === null
      && st(r, "h").maxAbs === null && st(r, "h").maxAbsPct === null,
      st(r, "h"), "all null");
    check("…and the counts are 0", com(r).n === 0 && st(r, "h").n === 0,
      { n: com(r).n }, 0);
    check("…and the volume ratio is null", com(r).volRatioMedian === null,
      com(r).volRatioMedian, null);
  }

  // (f) the median helper itself, on both parities — on SKEWED lists,
  // where the mean is a different number, so a mean wearing the median's
  // name cannot pass.
  check("the median of an odd-length list is the middle value, not the mean",
    a.barCmpMedian([1, 2, 10]) === 2, a.barCmpMedian([1, 2, 10]), 2);
  check("the median of an even-length list is the mean of the two MIDDLES",
    a.barCmpMedian([1, 2, 3, 10]) === 2.5, a.barCmpMedian([1, 2, 3, 10]), 2.5);
  check("the median of nothing is null, not 0",
    a.barCmpMedian([]) === null && a.barCmpMedian(null) === null, "0", null);
  check("a non-numeric bar field is skipped, not counted as zero",
    (() => {
      const A = [{ t: "2026-12-11T15:00:00Z", h: 100, l: null, c: 70, v: 10 }];
      const B = [{ t: "2026-12-11T15:00:00Z", h: 101, l: 50, c: 70, v: 10 }];
      const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: A }, { status: 200, bars: B }, NOW);
      return st(r, "h").n === 1 && st(r, "l").n === 0 && st(r, "l").maxAbs === null;
    })(), "counted", "h compared, l skipped");
}

// ── 6) THE AGE OF THE NEWEST BAR ON EACH FEED ───────────────────────
console.log("\n── 6) does a feed publish a bar when the bar ends? ──");
{
  const a = mk(samePlan());
  // A consolidated feed 15 minutes behind, and an iex feed that is
  // current: the newest default bar closed 1200s ago, the newest iex bar
  // closed 300s ago.
  const A = mkBars("2026-12-11T17:00:00Z", "2026-12-11T18:05:00Z");  // newest stamp 18:00
  const B = mkBars("2026-12-11T17:00:00Z", "2026-12-11T18:25:00Z");  // newest stamp 18:20
  const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: A }, { status: 200, bars: B }, NOW);
  check("the newest default bar's age is measured from its CLOSE",
    lat(r, "default").ageSecFromClose === 1500,
    lat(r, "default").ageSecFromClose, 1500);
  check("the newest default bar's own stamp is recorded",
    lat(r, "default").t === "2026-12-11T18:00:00.000Z",
    lat(r, "default").t, "2026-12-11T18:00:00.000Z");
  check("the newest iex bar's age is measured the same way",
    lat(r, "iex").ageSecFromClose === 300,
    lat(r, "iex").ageSecFromClose, 300);
  check("a feed that is 20 minutes fresher shows it in the age gap",
    lat(r, "default").ageSecFromClose - lat(r, "iex").ageSecFromClose === 1200,
    lat(r, "default").ageSecFromClose - lat(r, "iex").ageSecFromClose, 1200);
  // The age is of the NEWEST bar, whatever order the feed sent them in.
  const shuffled = [...A].reverse();
  const r2 = safeCmp(a, "SPY", TODAY, { status: 200, bars: shuffled }, { status: 200, bars: B }, NOW);
  check("the newest bar is found by stamp, not by position in the array",
    lat(r2, "default").t === lat(r, "default").t,
    lat(r2, "default").t, lat(r, "default").t);
  // An empty response has no newest bar, and that is null, not 0.
  const r3 = safeCmp(a, "SPY", TODAY, { status: 200, bars: [] }, { status: 200, bars: B }, NOW);
  check("an empty response has a null latest, never an age of 0",
    side(r3, "default").latest === null, side(r3, "default").latest, null);
  // A bar with an unparsable stamp is dropped rather than guessed at.
  const r4 = safeCmp(a, "SPY", TODAY,
    { status: 200, bars: [{ t: "not a date", h: 1, l: 1, c: 1, v: 1 }, ...A] },
    { status: 200, bars: B }, NOW);
  check("a bar with an unparsable stamp is dropped, and does not throw",
    lat(r4, "default").t === "2026-12-11T18:00:00.000Z"
    && side(r4, "default").bars === A.length + 1,
    side(r4, "default").latest, "newest valid bar");
  check("…and it is not counted in either window",
    side(r4, "default").windows.rth === side(r, "default").windows.rth,
    side(r4, "default").windows.rth, side(r, "default").windows.rth);
}

// ── 7) THE THREE RANGES ─────────────────────────────────────────────
console.log("\n── 7) 09:30-09:45, the pre-market, and the previous day ──");
{
  const a = mk(samePlan());
  // The opening range differs by a known amount. The shift is put on
  // the bars that actually CARRY the window's extremes — the values
  // climb through the fixture, so the last bar holds the high and the
  // first the low — because the gap is a gap between the two windows'
  // extremes, not between two particular bars.
  const A = FULL_DAY();
  const B = FULL_DAY().map(b => {
    if (b.t === "2026-12-11T14:40:00.000Z") return { ...b, h: b.h + 0.5 };
    if (b.t === "2026-12-11T14:30:00.000Z") return { ...b, l: b.l - 0.25 };
    return b;
  });
  const r = safeCmp(a, "SPY", TODAY, { status: 200, bars: A }, { status: 200, bars: B }, NOW);
  const or15 = rng(r, "or15");
  check("the opening range is three bars on both feeds",
    or15.default.n === 3 && or15.iex.n === 3, { d: or15.default.n, i: or15.iex.n }, "3 / 3");
  check("the opening-range high gap is -0.5 (iex higher)",
    or15.diffHigh === -0.5, or15.diffHigh, -0.5);
  check("the opening-range low gap is +0.25 (iex lower)",
    or15.diffLow === 0.25, or15.diffLow, 0.25);
  check("…and the record says plainly that they differ",
    or15.differs === true, or15.differs, true);
  check("both feeds' own high and low are recorded, not just the gap",
    Number.isFinite(or15.default.high) && Number.isFinite(or15.iex.high)
    && Number.isFinite(or15.default.low) && Number.isFinite(or15.iex.low),
    or15, "four numbers");

  // Identical feeds ⇒ differs is false, and the gaps are 0.
  const same = rng(safeCmp(a, "SPY", TODAY, { status: 200, bars: A },
    { status: 200, bars: A }, NOW), "or15");
  check("identical feeds give a false `differs`, not null",
    same.differs === false && same.diffHigh === 0, same, "false / 0");

  // The pre-market window, moved by a known amount — again on the bar
  // that carries the window's high (the last one, 09:25 New York).
  const C = FULL_DAY().map(b => b.t === "2026-12-11T14:25:00.000Z"
    ? { ...b, h: b.h + 1.75 } : b);
  const pre = rng(safeCmp(a, "SPY", TODAY, { status: 200, bars: A },
    { status: 200, bars: C }, NOW), "premarket");
  check("the pre-market high gap is -1.75",
    pre.diffHigh === -1.75, pre.diffHigh, -1.75);
  check("the pre-market low did not move, so its gap is 0",
    pre.diffLow === 0, pre.diffLow, 0);
  check("the pre-market window counts 66 bars on both feeds",
    pre.default.n === 66 && pre.iex.n === 66, { d: pre.default.n, i: pre.iex.n }, "66 / 66");

  // The previous session, by the same rule the levels use.
  const prev = rng(r, "prevDay");
  check("the previous session is resolved on both feeds",
    prev.default.date === "2026-12-10" && prev.iex.date === "2026-12-10",
    { d: prev.default.date, i: prev.iex.date }, "2026-12-10 both");
  check("its high and low come from the 78 regular bars only",
    prev.default.n === 78, prev.default.n, 78);
  check("the previous day's gap is reported like the others",
    prev.diffHigh === 0 && prev.diffLow === 0 && prev.differs === false,
    prev, "0 / 0 / false");

  // A feed with too few prior regular bars lands on no previous session
  // at all — the same PREV_RTH_MIN_BARS rule computeLevels applies.
  const thin = [...mkBars("2026-12-10T14:30:00Z", "2026-12-10T15:30:00Z"),
                ...TODAY_PRE(), ...TODAY_RTH()];     // 12 prior bars, under 36
  const r2 = safeCmp(a, "SPY", TODAY, { status: 200, bars: A }, { status: 200, bars: thin }, NOW);
  const prev2 = rng(r2, "prevDay");
  check("a feed with 12 prior regular bars resolves NO previous session",
    prev2.iex.date === null && prev2.iex.n === 0,
    { date: prev2.iex.date, n: prev2.iex.n }, "null / 0");
  check("…so the gap is null, not a number invented from one side",
    prev2.diffHigh === null && prev2.diffLow === null, prev2, "null gaps");
  check("…and `differs` is null, because no data is not the same data",
    prev2.differs === null, prev2.differs, null);
  check("each feed's previous session is resolved independently",
    prev2.default.date === "2026-12-10" && prev2.default.n === 78,
    { date: prev2.default.date, n: prev2.default.n }, "2026-12-10 / 78");
  check("the minimum-bars rule is the levels' own constant",
    a.barCmpPrevRth(a.barCmpTag(thin), TODAY).date === null
    && a.barCmpPrevRth(a.barCmpTag(A), TODAY).date === "2026-12-10",
    "rule drifted", "PREV_RTH_MIN_BARS");
}

// ── 8) FAILURES: 403, 422, timeout, no bars ─────────────────────────
console.log("\n── 8) a refusal is a status and a short name, nothing more ──");
{
  // 403 on iex, which is what a plan that does not admit it looks like.
  {
    const a = mk(url => url.includes("feed=iex")
      ? { status: 403, text: JSON.stringify({ code: 40110000, message: "subscription does not permit querying recent iex data" }) }
      : { status: 200, text: barsBody(FULL_DAY()) });
    const rs = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW);
    const r = first(rs);
    check("(403) the status is recorded", side(r, "iex").status === 403,
      side(r, "iex").status, 403);
    check("(403) the short name is a slug of the message",
      side(r, "iex").error === "subscription_does_not_permit_querying_recent_iex_data",
      side(r, "iex").error, "subscription_does_not_permit_querying_recent_iex_data");
    check("(403) no count or age is invented",
      side(r, "iex").bars === null && side(r, "iex").latest === null
      && side(r, "iex").windows.premarket === null,
      side(r, "iex"), "all null");
    check("(403) the default feed still answered",
      side(r, "default").status === 200 && side(r, "default").bars === 192,
      side(r, "default").bars, 192);
    check("(403) the comparison is empty rather than wrong",
      com(r).n === 0 && st(r, "h").maxAbs === null, com(r), "nothing compared");
    check("(403) a failed feed is NOT recorded as a feed missing 109 bars",
      com(r).comparable === false && com(r).missingInIex === null,
      { c: com(r).comparable, m: com(r).missingInIex }, "false / null");
    check("(403) the side that DID answer still reports its own count",
      com(r).nDefault === 109 && com(r).nIex === 0,
      { d: com(r).nDefault, i: com(r).nIex }, "109 / 0");
    check("(403) all twelve were still attempted", a.calls.length === 12, a.calls.length, 12);
    check("(403) six records are still written", a.recs().length === 6, a.recs().length, 6);
  }
  // 422, which Alpaca uses for a malformed request.
  {
    const a = mk(() => ({ status: 422, text: JSON.stringify({ code: 42210000, message: "invalid feed" }) }));
    const r = first(await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW));
    check("(422) the status and name are recorded",
      side(r, "default").status === 422 && side(r, "default").error === "invalid_feed",
      { s: side(r, "default").status, e: side(r, "default").error }, "422 / invalid_feed");
  }
  // A timeout on every request still produces six records.
  {
    const a = mk(() => ({ throws: "AbortError" }));
    const rs = await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW);
    const r = first(rs);
    check("(timeout) the error is named timeout",
      side(r, "default").error === "timeout" && side(r, "iex").error === "timeout",
      { d: side(r, "default").error, i: side(r, "iex").error }, "timeout both");
    check("(timeout) status is null and nothing is invented",
      side(r, "default").status === null && side(r, "default").bars === null,
      side(r, "default"), "all null");
    check("(timeout) six records are still written", a.recs().length === 6, a.recs().length, 6);
  }
  // A network error that is not a timeout.
  {
    const a = mk(() => { throw new Error("socket hang up"); });
    const res = await a.barCmpGetBars("SPY", "x", null, NOW);
    check("(network error) named fetch_failed, not thrown out of the compare",
      res.error === "fetch_failed", res.error, "fetch_failed");
  }
  // 200 with no bars array, and 200 with an unparsable body.
  {
    const a = mk(() => ({ status: 200, text: JSON.stringify({ next_page_token: null }) }));
    const res = await a.barCmpGetBars("SPY", "x", null, NOW);
    check("(200, no bars key) named no_bars rather than treated as empty",
      res.error === "no_bars" && res.bars === null, res, "no_bars / null");
  }
  {
    const a = mk(() => ({ status: 200, text: "<html>gateway</html>" }));
    const res = await a.barCmpGetBars("SPY", "x", null, NOW);
    check("(200, unparsable body) named no_bars, and no body is kept",
      res.error === "no_bars", res.error, "no_bars");
  }
  {
    const a = mk(() => ({ status: 500, text: "<html>gateway</html>" }));
    const res = await a.barCmpGetBars("SPY", "x", null, NOW);
    check("(500, unparsable body) status recorded, the generic name used",
      res.status === 500 && res.error === "http_error",
      { s: res.status, e: res.error }, "500 / http_error");
  }
  // A truncated window is reported, not hidden.
  {
    const a = mk(() => ({ status: 200, text: JSON.stringify({ bars: FULL_DAY(), next_page_token: "more" }) }));
    const r = first(await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW));
    check("a next_page_token is reported as truncated",
      side(r, "default").truncated === true, side(r, "default").truncated, true);
    check("…and the compare does NOT page, so the ceiling stays a number",
      a.calls.length === 12, a.calls.length, 12);
  }
  {
    const a = mk(samePlan());
    const r = first(await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW));
    check("an untruncated window says so", side(r, "default").truncated === false,
      side(r, "default").truncated, false);
  }
}

// ── 9) NOTHING SECRET IS EVER LOGGED ────────────────────────────────
console.log("\n── 9) no header, no key, no body in the record ──");
{
  const a = mk(url => url.includes("feed=iex")
    ? { status: 403, text: JSON.stringify({ message: "auth failed for key SECRET-KEY-ID-VALUE with secret SECRET-SECRET-VALUE" }) }
    : { status: 200, text: barsBody(FULL_DAY()) });
  await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW);
  // A regression that stops writing records leaves no line, and that
  // must fail these checks rather than pass them vacuously.
  const all = a.lines.join("\n");
  check("six lines were written, so these checks are not vacuous",
    a.lines.length === 6, a.lines.length, 6);
  check("the fake key id does not appear in any record",
    !all.includes("SECRET-KEY-ID-VALUE"), "leaked", "absent");
  check("the fake secret does not appear in any record",
    !all.includes("SECRET-SECRET-VALUE"), "leaked", "absent");
  check("no header name appears in any record", !/APCA-API/i.test(all), "leaked", "absent");
  check("no url appears in any record — only the feed labels",
    !/https?:\/\//.test(all), "a url is logged", "feed labels only");
  check("no raw bar array is logged — counts and statistics only",
    !all.includes('"vw"') && !all.includes('"o":'), "raw bars logged", "numbers only");
}
{
  // A sentinel planted in the RESPONSE BODY, so any path that carries
  // the body — or a bar out of it — into the record fails this check,
  // whatever the field is called. The record is built from explicitly
  // named fields, which is what makes this hold.
  const SENTINEL = "__RESPONSE_BODY_SENTINEL__";
  const a = mk(() => ({ status: 200, text: JSON.stringify({
    bars: FULL_DAY().map(b => ({ ...b, [SENTINEL]: 1 })),
    note: SENTINEL, next_page_token: null }) }));
  await safeRun(a, { lastBarCmpMs: null, seen: [] }, TODAY, NY, NOW);
  check("six lines were written, so this check is not vacuous",
    a.lines.length === 6, a.lines.length, 6);
  check("nothing from the response body reaches the record",
    !a.lines.join("\n").includes(SENTINEL), "the body leaked", "absent");
  check("a long alphanumeric run in a message is replaced, not recorded",
    a.probeErrorSlug({ message: "token abcdefghijklmnopqrstuvwxyz0123456789 rejected" })
      === "redacted_long_token", "kept", "redacted_long_token");
  check("the compare reads HEADERS only to hand them to fetch",
    (grab(RE.cmp, "cmp").match(/HEADERS/g) || []).length === 1,
    (grab(RE.cmp, "cmp").match(/HEADERS/g) || []).length, 1);
  check("the response text is never put in a record",
    !/text\b.*rec|rec.*\btext\b/.test(grab(RE.run, "run")), "text logged", "never");
  check("no NaN, undefined or Infinity in any line",
    !/NaN|undefined|Infinity/.test(a.lines.join("\n")),
    "a non-JSON number leaked", "clean JSON");
}

// ── 10) THE RECORD'S SHAPE ──────────────────────────────────────────
console.log("\n── 10) one bar_compare record per symbol ──");
{
  const a = mk(samePlan());
  const st0 = { lastBarCmpMs: null, seen: [] };
  const rs = await safeRun(a, st0, TODAY, NY, NOW);
  const recs = a.recs();
  check("six records, one per symbol", recs.length === 6, recs.length, 6);
  check("every record is type bar_compare",
    recs.every(x => x.type === "bar_compare"), recs.map(x => x.type), "bar_compare ×6");
  check("the six symbols are each named once",
    JSON.stringify(recs.map(x => x.symbol)) === JSON.stringify(a.C.SYMBOLS),
    recs.map(x => x.symbol), a.C.SYMBOLS);
  const r = recs[0] || {};
  check("it carries day", r.day === TODAY, r.day, TODAY);
  check("it carries seq, which is the New York minute",
    r.seq === `barcmp_${NY.min}`, r.seq, `barcmp_${NY.min}`);
  check("it carries barCmpVersion: 1", r.barCmpVersion === 1, r.barCmpVersion, 1);
  check("it carries the start both feeds were asked for",
    r.start === iso(NOW - 5 * 86400000), r.start, iso(NOW - 5 * 86400000));
  // The counts are the counts AS OF that record, not the run's total:
  // the first symbol has cost two requests, the last twelve. That order
  // is itself readable, and the final record still carries the total.
  check("the first record's counts are the two requests it cost",
    r.barCmpRequests === 2 && r.requestCount === 2,
    { c: r.barCmpRequests, s: r.requestCount }, "2 / 2");
  check("the last record's counts are the run's twelve",
    (recs[5] || {}).barCmpRequests === 12 && (recs[5] || {}).requestCount === 12,
    { c: (recs[5] || {}).barCmpRequests, s: (recs[5] || {}).requestCount }, "12 / 12");
  check("the counts climb by two a symbol, in order",
    JSON.stringify(recs.map(x => x.barCmpRequests)) === JSON.stringify([2, 4, 6, 8, 10, 12]),
    recs.map(x => x.barCmpRequests), [2, 4, 6, 8, 10, 12]);
  check("both feeds are present, named default and iex",
    !!(r.feeds && r.feeds.default && r.feeds.iex), Object.keys(r.feeds || {}), ["default", "iex"]);
  check("every feed side carries status, error, bars, truncated, windows and latest",
    ["status", "error", "bars", "truncated", "windows", "latest"]
      .every(k => k in (r.feeds || {}).default),
    Object.keys((r.feeds || {}).default || {}), "six keys");
  check("the three ranges are present",
    ["or15", "premarket", "prevDay"].every(k => (r.ranges || {})[k]),
    Object.keys(r.ranges || {}), ["or15", "premarket", "prevDay"]);
  check("the comparison block carries its rule and its counts",
    ["rule", "comparable", "n", "nDefault", "nIex", "missingInIex", "h", "l", "c", "volRatioMedian"]
      .every(k => k in (r.common || {})),
    Object.keys(r.common || {}), "all ten");
  check("a comparison that really happened says comparable: true",
    (r.common || {}).comparable === true, (r.common || {}).comparable, true);
  check("it records when it compared", typeof r.comparedAt === "string"
    && r.comparedAt === new Date(NOW).toISOString(), r.comparedAt, new Date(NOW).toISOString());
  check("six dedupe keys were added to state.seen, no more",
    Array.isArray(st0.seen) && st0.seen.length === 6, (st0.seen || []).length, 6);
  check("the timestamp was stored for the next cycle",
    st0.lastBarCmpMs === NOW, st0.lastBarCmpMs, NOW);
  check("the returned records match the written ones",
    Array.isArray(rs) && rs.length === 6 && rs[0].symbol === recs[0].symbol,
    Array.isArray(rs) ? rs.length : rs, 6);

  // A later compare gets a different seq, so it is not deduped away.
  const b = mk(samePlan());
  const r2 = first(await safeRun(b, { lastBarCmpMs: NOW, seen: [] }, TODAY,
    { min: NY.min + 15, date: TODAY }, NOW + 900000));
  check("a later compare carries a different seq",
    !!r2.seq && r2.seq !== r.seq, { first: r.seq, second: r2.seq }, "different");
}

// ── 11) nothing else in shadow_b.js moved ───────────────────────────
console.log("\n── 11) the shadow's own rules are untouched ──");
{
  for (const [label, re] of [
    ["sessionGates()", /function sessionGates\(day\) \{[\s\S]*?\n\}/],
    ["computeLevels()", /function computeLevels\(bars, today\) \{[\s\S]*?\n\}/],
    ["levelsComplete()", /function levelsComplete\(L\) \{[\s\S]*?\n\}/],
    ["incompleteReasons()", /function incompleteReasons\(L\) \{[\s\S]*?\n\}/],
    ["detectSignal()", /function detectSignal\(close, L\) \{[\s\S]*?\n\}/],
    ["ladderStopPct()", /function ladderStopPct\(peakPct\) \{[\s\S]*?\n\}/],
    ["decideExit()", /function decideExit\([\s\S]*?\n\}/],
    ["tryPendingEntry()", /async function tryPendingEntry\([\s\S]*?\n\}/],
    ["getQuoteLegs()", /async function getQuoteLegs\(optSym\) \{[\s\S]*?\n\}/],
    ["getBars()", /async function getBars\(symbol, startISO, endISO\) \{[\s\S]*?\n\}/],
    ["hiLo()", /const barHigh = b => b\.h, barLow = b => b\.l;\nfunction hiLo\(bars\) \{[\s\S]*?\n\}/],
    ["nyParts()", /function nyParts\(d\) \{[\s\S]*?\n\}/],
    ["the New York windows", /const NY_PREMARKET_START = 4 \* 60;[\s\S]*?const NY_RTH_CLOSE {7}= 16 \* 60;[^\n]*/],
    ["the quote probe", /const PROBE_VERSION {10}= \d+;[\s\S]*?\nfunction probeOccSymbol\(symbol, spot, nyDate\) \{[\s\S]*?\n\}/],
    ["runQuoteProbe()", /async function runQuoteProbe\(state, today, nowNy, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/],
    ["the kill switch", /const ENABLED = process\.env\.SHADOW_B_ENABLED === "true";/],
    ["SEEN_CAP", /const SEEN_CAP = \d+;/],
  ]) {
    check(`${label} byte-identical to ${BASE_SHA.slice(0, 8)}`,
      grab(re, label) === grab(re, `${label}@base`, BASE), "changed", "identical");
  }

  // ── THREE PINS NARROWED on 2026-12-14, none dropped ──
  // The hybrid signal feed changed exactly three of the regions above,
  // and each is narrowed to the invariant it was protecting rather than
  // removed. Everything else in the list is still byte-identical.
  //
  // 1) The spec constants: only the SPEC_VERSION string moved. Every
  //    threshold, gate, level name, ladder step and HALF_DAYS entry must
  //    still match the base byte for byte.
  const stripComments = t => t.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");
  const specBody = t => stripComments(t).replace(/const SPEC_VERSION   = "[0-9-]+";/, "<VERSION>");
  check("the spec constants, apart from the version string, byte-identical",
    specBody(grab(RE.spec, "spec")) === specBody(grab(RE.spec, "spec@base", BASE)),
    "a threshold or a rule moved", "identical");
  check("…and the version string itself is the bumped one",
    /const SPEC_VERSION   = "2026-12-14";/.test(SRC), "not bumped", "2026-12-14");
  // 2) logRecord: it gained the central feedMode stamp and nothing else.
  check("logRecord gained only the feedMode stamp",
    stripComments(grab(RE.logRec, "logRecord")).replace(/\n *feedMode: FEED_MODE,/, "")
      === stripComments(grab(RE.logRec, "logRecord@base", BASE)),
    "changed beyond feedMode", "identical");
  check("…and feedMode is stamped centrally, so no record type can omit it",
    (SRC.match(/feedMode: FEED_MODE,/g) || []).length >= 1
    && /const FEED_MODE = "hybrid_iex_signal";/.test(SRC),
    "not central", "stamped in logRecord");
  // 3) processSymbol: the decision bars come from the signal feed and the
  //    far/near range from the default feed. Undo exactly those edits and
  //    the function must be the base again — so any OTHER change to it,
  //    a threshold or an ordering included, still fails here.
  const normProcess = t => stripComments(t)
    .replace(/\n *const sigBars = await getSignalBars\(symbol, sinceISO, null\);/, "")
    // The call spans two lines since the detector took the high-water
    // mark instead of the window.
    .replace(/\n *noteMissingSignalBars\([^;]*?\);/, "")
    // The range window moved to the session open on 2026-12-14, after
    // avgRange5 was found null on 305 of 305 signals, and every signal
    // record gained rangeBarsCount. Undo those too, so what is compared
    // is still "processSymbol apart from the feed split".
    .replace(/\n *const rangeStartISO = sessionStartISO\(\) \|\| sinceISO;/, "")
    .replace(/getBars\(symbol, rangeStartISO, null\)/, "getBars(symbol, sinceISO, null)")
    .replace(/\n *rangeBarsCount: rangeBars\.length,/g, "")
    .replace(/rangeBars/g, "bars")
    .replace(/sigBars/g, "bars")
    // Removing a line that sat between two blank ones leaves a double
    // blank; both sides are collapsed the same way so the comparison is
    // about the CODE, not about where a comment block used to be.
    .replace(/\n{3,}/g, "\n\n");
  check("processSymbol changed only where the two feeds are chosen",
    normProcess(grab(RE.process, "processSymbol"))
      === normProcess(grab(RE.process, "processSymbol@base", BASE)),
    "changed beyond the feed split", "identical");
  check("…and the decision paths really do read the signal feed",
    /const fresh = sigBars\.filter/.test(SRC)
    && (SRC.match(/tryPendingEntry\(state, symbol, today, gates, sigBars\)/g) || []).length === 2,
    "a decision path still reads the default feed", "fresh + both entry paths");
  check("…and the far/near range still reads the DEFAULT feed",
    /avgRange5\(rangeBars, today, bar\.t\)/.test(SRC)
    && !/avgRange5\(sigBars/.test(SRC), "the range moved to iex", "rangeBars");
  check("getBars itself is still byte-identical — no level can come from iex",
    grab(RE.getBars2, "getBars") === grab(RE.getBars2, "getBars@base", BASE),
    "changed", "identical");

  check("getJSON and the shared budget are byte-identical",
    grab(RE.budget, "budget") === grab(RE.budget, "budget@base", BASE), "changed", "identical");
  check("freshState gained only lastBarCmpMs",
    grab(RE.fresh, "fresh").replace(/\n *\/\/ Measurement only: the same[\s\S]*?lastBarCmpMs: null,/, "")
      .replace(/\n *\/\/ Which signal-feed gaps[\s\S]*?missingLogged: \{\},/, "")
      .replace(/\n *\/\/ Every stamp the signal feed delivered[\s\S]*?sigSeen: \{\},/, "")
      === grab(RE.fresh, "fresh@base", BASE), "changed beyond lastBarCmpMs", "identical");
  check("the base had no compare at all",
    !/bar_compare|barCmpGetBars|BARCMP_VERSION/.test(BASE), "present in base", "absent");
  check("the module still always exits 0",
    !/process\.exit\([^0]/.test(SRC), "a non-zero exit exists", "only exit(0)");
  // The log file set does not grow: the compare writes to shadow_b.jsonl
  // through logRecord, like every other record.
  check("no new file is written anywhere in the module",
    JSON.stringify([...new Set((SRC.match(/const (LOG_FILE|STATE_FILE|CONTEXT_FILE) += "[^"]+";/g) || []))])
      === JSON.stringify([...new Set((BASE.match(/const (LOG_FILE|STATE_FILE|CONTEXT_FILE) += "[^"]+";/g) || []))]),
    "the file set changed", "identical");
}

// ── 12) scope ───────────────────────────────────────────────────────
console.log("\n── 12) scope ──");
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

  // A test suite is never a production file, so the list of suite NAMES
  // does not belong in this check: each new suite on a shadow branch
  // used to make three other suites fail here, which is rot, not a
  // finding. What the check is for is a PRODUCTION file sneaking into
  // the branch, and that list stays explicit and short.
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
