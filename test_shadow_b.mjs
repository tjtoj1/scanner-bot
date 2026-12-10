#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_shadow_b.mjs — Strategy B shadow module.
//
// Order matters here: ISOLATION first, arithmetic second. A shadow that
// computes the ladder perfectly but can reach an order endpoint is worse
// than no shadow at all, so the first four sections are about what this
// module CANNOT do.
//
// The pure functions are lifted out of shadow_b.js BY TEXT and executed
// with stubs, because shadow_b.js is a top-level script. grab() throws
// when a regex stops matching, so a drifting source fails loudly instead
// of passing vacuously.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const BASE_SHA = execFileSync("git", ["rev-parse", "origin/main"], { encoding: "utf8" }).trim();
const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("shadow_b.js", "utf8"));
const RUNNER = lf(fs.readFileSync("runner.js", "utf8"));
const LAB = lf(fs.readFileSync("scan_lab.js", "utf8"));
const showAt = (sha, f) => lf(execFileSync("git", ["show", `${sha}:${f}`], { encoding: "utf8", maxBuffer: 1 << 28 }));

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
// Code lines only — the header comment names alpaca() and orders when it
// explains why they are absent, and a substring search reads that prose
// as a violation.
const RE_T0 = "2026-12-04T15:30:00Z";   // a 5-minute bar's open, used by 13b
const CODE = SRC.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");

const RE = {
  spec: /const SPEC_VERSION[\s\S]*?const HALF_DAYS = \{[^\n]*\};/,
  suggest: /const SUGGESTION_VERSION = \d+;[\s\S]*?const SUGGEST_BLOCK_WHILE_OPEN = \w+;/,
  ops: /const OPS = \{[\s\S]*?\n\};/,
  // Spans the New York window constants AND the level-completeness
  // constants that follow them, because computeLevels now reads both.
  time: /const CHI_HM = [\s\S]*?const hhmm = [^\n]+;/,
  reasons: /function incompleteReasons\(L\) \{[\s\S]*?\n\}/,
  seenCap: /const SEEN_CAP = \d+;/,
  logRecord: /function logRecord\(state, type, body\) \{[\s\S]*?\n\}/,
  // The levels block of main(), lifted so the retry, the store gate and
  // the cutoff are tested as shipped rather than as described.
  levelsBlock: /    \/\/ Levels, once per day\.[\s\S]*?\n    \}\n/,
  offsetMin: /function offsetMin\(fmt, d\) \{[\s\S]*?\n\}/,
  chiOff: /const chicagoOffsetMin = [^\n]+;/,
  chiToUtc: /function chicagoToUtcMinutes\(h, m, d = new Date\(\)\) \{[\s\S]*?\n\}/,
  utcMin: /function utcMin\(\) \{[^\n]*\}/,
  getToday: /function getToday\(\) \{[^\n]*\}/,
  nyParts: /function nyParts\(d\) \{[\s\S]*?\n\}/,
  gates: /function sessionGates\(day\) \{[\s\S]*?\n\}/,
  hiLo: /const barHigh = [\s\S]*?function hiLo\(bars\) \{[\s\S]*?\n\}/,
  levels: /function computeLevels\(bars, today\) \{[\s\S]*?\n\}/,
  complete: /function levelsComplete\(L\) \{[\s\S]*?\n\}/,
  avgRange: /function avgRange5\(bars, today, uptoISO\) \{[\s\S]*?\n\}/,
  ladder: /function ladderStopPct\(peakPct\) \{[\s\S]*?\n\}/,
  exit: /function decideExit\(pos, barClose, optPct, nowUtcMin, gates\) \{[\s\S]*?\n\}/,
  signal: /function detectSignal\(close, L\) \{[\s\S]*?\n\}/,
  distance: /function classifyDistance\(close, level, avgRng\) \{[\s\S]*?\n\}/,
  retest: /function retestProgress\(pending, bar\) \{[\s\S]*?\n\}/,
  canEnter: /function canEnter\(state, symbol, today\) \{[\s\S]*?\n\}/,
  tryPending: /async function tryPendingEntry\(state, symbol, today, gates, bars\) \{[\s\S]*?\n\}/,
  processSymbol: /async function processSymbol\(state, symbol, today, gates\) \{[\s\S]*?\n\}/,
  entryTiming: /const BAR_MS = [\s\S]*?const ENTRY_MAX_BARS_LATE = \d+;/,
  findOption: /async function findOption\(symbol, signal, spotPrice\) \{[\s\S]*?\n\}/,
  nearExpiry: /async function getNearExpiry\(symbol\) \{[\s\S]*?\n\}/,
  budget: /const MAX_REQUESTS_PER_RUN = \d+;[\s\S]*?const FETCH_TIMEOUT_MS\s+= \d+;/,
};

const api = new Function(`
${grab(RE.spec, "spec")}
${grab(RE.suggest, "suggest")}
${grab(RE.ops, "ops")}
${/* one block: CHI_HM through hhmm, which already contains offsetMin,
      chicagoOffsetMin, chicagoToUtcMinutes, utcMin, getToday, nyParts,
      the New York window constants and the level-completeness constants.
      Grabbing any of them separately would redeclare an identifier. */ ""}
${grab(RE.time, "time")}
${grab(RE.gates, "gates")}
${/* computeLevels records the requested feed; the credentials block it
      normally comes from is deliberately NOT lifted into this harness, so
      no key can enter the test process. A literal stands in for it. */ ""}
const FEED = "";
${grab(RE.hiLo, "hiLo")}
${grab(RE.reasons, "reasons")}
${grab(RE.complete, "complete")}
${grab(RE.levels, "levels")}
${grab(RE.avgRange, "avgRange")}
${grab(RE.ladder, "ladder")}
${grab(RE.exit, "exit")}
${grab(RE.signal, "signal")}
${grab(RE.distance, "distance")}
${grab(RE.retest, "retest")}
${grab(RE.canEnter, "canEnter")}
return { computeLevels, levelsComplete, incompleteReasons,
         avgRange5, ladderStopPct, decideExit,
         detectSignal, classifyDistance, retestProgress, canEnter, sessionGates,
         nyParts, hiLo, chicagoToUtcMinutes,
         C: { PREV_RTH_MIN_BARS, PREMARKET_MIN_BARS, NY_LEVELS_CUTOFF,
              NY_OR15_BAR_MINS, NY_OR15_END, NY_RTH_OPEN, NY_RTH_CLOSE,
              SPEC_VERSION, SCHEMA_VERSION, SYMBOLS, HIGH_LEVELS, LOW_LEVELS,
              FAR_MULTIPLE, LADDER, TRAIL_POINTS, EMERGENCY_LOSS_PCT,
              LAST_ENTRY_CHI, FORCE_EXIT_CHI, NORMAL_CLOSE_CHI,
              LAST_ENTRY_BEFORE_CLOSE_MIN, FORCE_EXIT_BEFORE_CLOSE_MIN,
              HALF_DAYS, OPS,
              SUGGEST_MAX_SHADOW_TRADES_PER_SYMBOL_PER_DAY, SUGGEST_BLOCK_WHILE_OPEN } };
`)();
const C = api.C;

console.log("════════════════════════════════════════════════════════════");
console.log(" test_shadow_b — Strategy B shadow: isolation, then arithmetic");
console.log(`  base: ${BASE_SHA.slice(0, 12)}`);
console.log("════════════════════════════════════════════════════════════");

// ── 1) ISOLATION: the module cannot trade ─────────────────────────────
console.log("\n── 1) isolation: shadow_b.js cannot place an order ──");
for (const pat of ["alpaca(", "/orders", "submitOrder", "closePosition", "cancelOrder"]) {
  check(`no reference to ${pat}`, !CODE.includes(pat), "present", "absent");
}
// The real guarantee is that no `method` key is ever set, so every
// fetch() defaults to GET. "PUT" is deliberately NOT searched for: it is
// the option direction in this file ("CALL"/"PUT"), not an HTTP verb, and
// banning the string would ban the strategy.
check("no request ever sets an HTTP method, so all of them are GET",
  !/method\s*:/.test(CODE), "a method is set", "none set");
check("no mutating verb appears as a string literal",
  !/"(POST|PATCH|DELETE)"/.test(CODE), "present", "absent");
check("every request is a bare GET through one helper",
  (CODE.match(/fetch\(/g) || []).length === 1
  && /async function getJSON\(url\)/.test(SRC), (CODE.match(/fetch\(/g) || []).length, 1);
check("the trading base URL is used for CONTRACT LOOKUP only",
  (CODE.match(/TRADING_BASE/g) || []).length === 3
  && CODE.match(/TRADING_BASE\}\/options\/contracts/g)?.length === 2,
  (CODE.match(/TRADING_BASE/g) || []).length, "declaration + 2 contract lookups");
check("it does not import scan_lab.js or any bot",
  !/from\s+["'].*scan_/.test(SRC) && !/require\(["'].*scan_/.test(SRC), "imports a bot", "imports none");
check("fs is the only import", (SRC.match(/^import .*/gm) || []).length === 1
  && /^import fs from "fs";$/m.test(SRC), SRC.match(/^import .*/gm), ["import fs"]);

console.log("\n── 1b) it writes only its own three files ──");
{
  const writes = [...CODE.matchAll(/(?:append|write)FileSync\(\s*([A-Za-z_]+)/g)].map(m => m[1]);
  check("every write targets a named constant, never a literal path",
    writes.length === 3 && writes.every(w => /^(LOG_FILE|STATE_FILE|CONTEXT_FILE)$/.test(w)),
    writes, ["LOG_FILE", "STATE_FILE", "CONTEXT_FILE"]);
  check("LOG_FILE is shadow_b.jsonl", /const LOG_FILE\s+= "shadow_b\.jsonl";/.test(SRC));
  check("STATE_FILE is state_shadow_b.json", /const STATE_FILE\s+= "state_shadow_b\.json";/.test(SRC));
  check("CONTEXT_FILE is market_context.jsonl", /const CONTEXT_FILE = "market_context\.jsonl";/.test(SRC));
  check("no LAB or v21 file is named anywhere",
    !/state_lab|outcomes_lab|strategy_lab|signals_lab|state_v21|outcomes_v21|daypeak/.test(CODE),
    "names a bot file", "names none");
  check("no readFileSync outside its own state file",
    (CODE.match(/readFileSync\(/g) || []).length === 1 && /readFileSync\(STATE_FILE/.test(CODE),
    (CODE.match(/readFileSync\(/g) || []).length, 1);
}

console.log("\n── 1c) disabled by default, and always exits 0 ──");
check("the kill switch demands the exact string \"true\"",
  /const ENABLED = process\.env\.SHADOW_B_ENABLED === "true";/.test(SRC), "changed", "=== \"true\"");
check("the kill switch is checked before anything else in main",
  /\(async \(\) => \{\n  if \(!ENABLED\) process\.exit\(0\);/.test(SRC), "not first", "first statement");
check("the fatal path swallows and exits 0",
  /catch \(e\) \{\n    warn\(`fatal \(swallowed\)/.test(SRC) && /\n  process\.exit\(0\);\n\}\)\(\);/.test(SRC),
  "rethrows or exits non-zero", "swallow + exit 0");
check("there is no non-zero exit anywhere",
  !/process\.exit\([^0]/.test(CODE), "a non-zero exit exists", "only exit(0)");

console.log("\n── 1d) the request budget exists and gates every call ──");
{
  const b = new Function(`${grab(RE.budget, "budget")}\nreturn { MAX_REQUESTS_PER_RUN, RUN_BUDGET_MS, FETCH_TIMEOUT_MS };`)();
  check("a per-run request ceiling is set", Number.isFinite(b.MAX_REQUESTS_PER_RUN) && b.MAX_REQUESTS_PER_RUN > 0,
    b.MAX_REQUESTS_PER_RUN, "> 0");
  check("the wall-clock budget fits inside runner's 90s watchdog",
    b.RUN_BUDGET_MS > 0 && b.RUN_BUDGET_MS <= 60000, b.RUN_BUDGET_MS, "<= 60000");
  check("each fetch has its own timeout", b.FETCH_TIMEOUT_MS > 0 && b.FETCH_TIMEOUT_MS <= 15000,
    b.FETCH_TIMEOUT_MS, "<= 15000");
  check("getJSON consults the budget before every request",
    /async function getJSON\(url\) \{\n  if \(!budgetLeft\(\)\) return null;\n  budget\.requests\+\+;/.test(SRC),
    "unguarded", "guarded");
  check("levels are computed once per day, not per cycle",
    /if \(levelsComplete\(state\.levels\[sym\]\)\) continue;/.test(SRC), "recomputed", "cached");
  check("bar evaluation is gated on a CLOSED bar, not on the cycle",
    /nowMs >= t \+ BAR_MS/.test(SRC) && /const BAR_MS = 5 \* 60 \* 1000;/.test(SRC),
    "per-cycle", "per closed bar");
  check("every levels record carries a request counter",
    /requestCount: budget\.requests/.test(SRC), "absent", "present");
}

// ── 2) the runner call site ───────────────────────────────────────────
console.log("\n── 2) runner.js call site ──");
{
  const hits = [...RUNNER.matchAll(/runNode\("shadow_b\.js"[^)]*\)/g)];
  check("shadow_b.js is spawned exactly once", hits.length === 1, hits.length, 1);
  check("it is spawned as its own child, not imported",
    !/from ["'].*shadow_b/.test(RUNNER) && !/require\(["'].*shadow_b/.test(RUNNER), "imported", "spawned");
  check("it runs AFTER the LAB cycle",
    RUNNER.indexOf(`runBotCycle("lab", "scan_lab.js")`) < RUNNER.indexOf(`runNode("shadow_b.js"`),
    "before lab", "after lab");
  check("its exit code is deliberately ignored (no alert path)",
    /\n        await runNode\("shadow_b\.js", \{\}\);\n/.test(RUNNER), "captured", "ignored");
  check("it is NOT wired through runBotCycle (which alerts on non-zero)",
    !/runBotCycle\([^)]*shadow_b/.test(RUNNER), "wired to runBotCycle", "plain runNode");
  check("the three files are in STATE_FILES",
    /"shadow_b\.jsonl", "state_shadow_b\.json",/.test(RUNNER) && /"market_context\.jsonl",/.test(RUNNER),
    "missing", "all three present");
  // The only two things this branch may change in runner.js.
  const base = showAt(BASE_SHA, "runner.js");
  const strip = t => t.replace(/const STATE_FILES = \[[\s\S]*?\n\];/, "<STATE_FILES>")
    .replace(/\n *\/\/ ── STRATEGY B SHADOW[\s\S]*?await runNode\("shadow_b\.js", \{\}\);/, "");
  check("runner.js is otherwise byte-identical to origin/main",
    strip(RUNNER) === strip(base), "changed elsewhere", "identical");
}

// ── 3) the bots are untouched ─────────────────────────────────────────
console.log(`\n── 3) no bot file changed vs ${BASE_SHA.slice(0, 8)} ──`);
// combo_approvals.json is deliberately absent from this list: it has
// never been committed, because it is owner-edited only and the container
// must never write it. Asserting byte-identity on a file that does not
// exist would fail for the wrong reason.
for (const f of ["scan_lab.js", "scan_v21.js", "scan_wvad.js", "daily_report.js",
                 "strategy_lab.json", "runner.js"]) {
  if (f === "runner.js") continue;  // covered by its own narrowed check above
  if (f === "scan_lab.js") continue; // covered by its own narrowed check below
  check(`${f} byte-identical`, lf(fs.readFileSync(f, "utf8")) === showAt(BASE_SHA, f), "changed", "identical");
}

// scan_lab.js left the whole-file byte-identity list because LAB now
// judges a bar closed by the clock instead of by its position in the
// response. The pin is NARROWED, not deleted: the approved change is
// reversed line by line and the WHOLE FILE must then be byte-identical to
// origin/main. So anything else that moved in scan_lab.js — a threshold,
// the equity guard, the combo learner, a size, an order path — still
// fails this check. Each reversal is asserted to have matched, so a
// replacement that silently stops matching cannot quietly widen the pin.
{
  const LAB_CLOSED_BAR_CHANGE = [
    // the shared helper block, added whole
    [/\/\/ ─── WHICH BARS ARE CLOSED ─+\n[\s\S]*?\nfunction closedBarsOnly\([\s\S]*?\n\}\n\n/, ""],
    // the fetch boundary
    ["    // Filtered here, once per fetch, so every consumer in this cycle sees\n"
     + "    // the same set even if the clock crosses a bar boundary between them.\n"
     + "    try { return closedBarsOnly(JSON.parse(text).bars || [], Date.now(), tf); }",
     "    try { return JSON.parse(text).bars || []; }"],
    // the three log records
    ["      // Marks a record decided on a clock-closed bar. Absent on every\n"
     + "      // record written before this change, so the evaluation can split\n"
     + "      // the two eras; readers must treat absent as false, not as true.\n"
     + "      barClock: true,\n", ""],
    ["          barClock: true,\n", ""],
    ["      // Appended last, same as every additive field above, so records\n"
     + "      // written before this change stay a literal prefix of this shape.\n"
     + "      // true means the entry was decided on a clock-closed bar; the field\n"
     + "      // is ABSENT on earlier trades and absent must be read as false.\n"
     + "      barClock: true,\n", ""],
    // the four consumers
    ["  const todayBars = closedBarsOnly(bars).filter(b => new Date(b.t).toISOString().split(\"T\")[0] === today);",
     "  const todayBars = bars.filter(b => new Date(b.t).toISOString().split(\"T\")[0] === today);"],
    ["  const closedTodayBars = todayBars;",
     "  const closedTodayBars = todayBars.length > 1 ? todayBars.slice(0, -1) : todayBars;"],
    ["  const closedBars = closedBarsOnly(bars); // closed by the clock, not by position",
     "  const closedBars = bars.slice(0, -1); // drop the currently-forming bar"],
    ["function computeRegime(bars, params) {\n  const closedBars = closedBarsOnly(bars);",
     "function computeRegime(bars, params) {\n  const closedBars = bars.slice(0, -1);"],
    ["  const closedBars = closedBarsOnly(bars);\n  const vwapAtEntry = computeVWAP(bars);",
     "  const closedBars = bars.length > 1 ? bars.slice(0, -1) : bars;\n  const vwapAtEntry = computeVWAP(bars);"],
    // The bar-revision watch, added whole. Observation only: it writes a
    // log line and nothing reads it back into a decision.
    [/\/\/ ─── BAR REVISION WATCH — OBSERVATION ONLY ─+\n[\s\S]*?\nfunction noteDecisionBar\([\s\S]*?\n\}\n\n/, ""],
    ["  // Observation only: has this bar been restated since it was first used?\n"
     + "  // Called before the snapshot so the record's order in the log matches\n"
     + "  // the order the bot saw things in. Nothing below reads its result.\n"
     + "  noteDecisionBar(state, symbol, bars.find(b => b.t === sig.barTime), snapDt.getTime());\n", ""],
    ["    // Seconds from the signal bar's CLOSE to this decision. With a feed\n"
     + "    // that releases a bar at its close this is the cycle latency; a large\n"
     + "    // value means the decision was made on a stale bar.\n"
     + "    barAgeSec: Number.isFinite(Date.parse(sig.barTime))\n"
     + "      ? Math.round((snapDt.getTime() - (Date.parse(sig.barTime) + BAR_MS)) / 1000)\n"
     + "      : null,\n", ""],
    ["  // Seed the bar-revision watch from the previous cycle. Observation only.\n"
     + "  barSeenLoad(state);\n\n", ""],
  ];
  let text = LAB, missed = [];
  for (const [from, to] of LAB_CLOSED_BAR_CHANGE) {
    const next = text.replace(from, to);
    if (next === text) missed.push(String(from).slice(0, 60));
    text = next;
  }
  check("every approved closed-bar reversal still matches scan_lab.js",
    missed.length === 0, missed, []);
  check("scan_lab.js byte-identical after reversing the closed-bar change",
    text === showAt(BASE_SHA, "scan_lab.js"), "changed beyond the closed-bar change", "identical");
  // And the change itself is actually there, so the pin cannot pass on a
  // file that silently reverted to the positional drop.
  // Code lines only: the helper's own comment quotes `bars.slice(0, -1)`
  // when it explains what it replaced, and a raw substring count reads
  // that prose as a surviving drop.
  const LAB_CODE = LAB.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");
  check("scan_lab.js has no positional drop left but the breakout window",
    (LAB_CODE.match(/\.slice\(0, -1\)/g) || []).length === 1
    && /const priorBars = closedBars\.slice\(0, -1\);/.test(LAB_CODE),
    (LAB_CODE.match(/\.slice\(0, -1\)/g) || []).length, 1);
  check("scan_lab.js decides closedness by the clock",
    /nowMs >= t \+ dur/.test(LAB) && /function closedBarsOnly\(/.test(LAB),
    "absent", "present");
}
// Named explicitly because the owner named them.
for (const [label, re] of [
  ["alpaca()", /async function alpaca\([\s\S]*?\n\}/],
  ["monitorPosition()", /async function monitorPosition\([\s\S]*?\n\}\n/],
  ["calcQty()", /function calcQty\(premium, tradeBudget\) \{[\s\S]*?\n\}/],
  ["the equity guard merge", /function mergeEquityGuard\(a = \{\}, b = \{\}\) \{[\s\S]*?\n\}/],
]) {
  check(`LAB ${label} byte-identical`,
    grab(re, label, LAB) === grab(re, `${label}@base`, showAt(BASE_SHA, "scan_lab.js")), "changed", "identical");
}
// scanEntry() left that list because ONE line in it switched to the
// clock-based filter for the entry-snapshot RSI. NARROWED, not deleted:
// that line is put back and every other byte of scanEntry must match, so
// the gates, the sizing, the order path, the stop and the logging in it
// all stay pinned.
{
  const RE_SE = /async function scanEntry\([\s\S]*?\n\}\n/;
  const now = grab(RE_SE, "scanEntry", LAB);
  const normalised = now
    .replace("  const closedBars = closedBarsOnly(bars);\n  const vwapAtEntry = computeVWAP(bars);",
      "  const closedBars = bars.length > 1 ? bars.slice(0, -1) : bars;\n  const vwapAtEntry = computeVWAP(bars);")
    // the bar-revision call and the barAgeSec field, both observation only
    .replace("  // Observation only: has this bar been restated since it was first used?\n"
      + "  // Called before the snapshot so the record's order in the log matches\n"
      + "  // the order the bot saw things in. Nothing below reads its result.\n"
      + "  noteDecisionBar(state, symbol, bars.find(b => b.t === sig.barTime), snapDt.getTime());\n", "")
    .replace("    // Seconds from the signal bar's CLOSE to this decision. With a feed\n"
      + "    // that releases a bar at its close this is the cycle latency; a large\n"
      + "    // value means the decision was made on a stale bar.\n"
      + "    barAgeSec: Number.isFinite(Date.parse(sig.barTime))\n"
      + "      ? Math.round((snapDt.getTime() - (Date.parse(sig.barTime) + BAR_MS)) / 1000)\n"
      + "      : null,\n", "");
  check("LAB scanEntry() byte-identical after normalising the closed-bar and watch lines",
    normalised === grab(RE_SE, "scanEntry@base", showAt(BASE_SHA, "scan_lab.js")),
    "changed beyond the closed-bar and observation lines", "identical");
  check("LAB scanEntry() takes no branch on the bar-revision watch",
    /noteDecisionBar\(state, symbol, bars\.find\(b => b\.t === sig\.barTime\), snapDt\.getTime\(\)\);/.test(now)
    && !/if \([^\n]*noteDecisionBar/.test(now)
    && !/= *noteDecisionBar/.test(now), "result is consulted", "fire and forget");
  check("LAB scanEntry() uses the shared filter, and only there",
    (now.match(/closedBarsOnly\(/g) || []).length === 1, (now.match(/closedBarsOnly\(/g) || []).length, 1);
}

// ── 4) the option selection matches LAB's, read-only ──────────────────
console.log("\n── 4) option selection pinned against scan_lab.js ──");
{
  const mine = grab(RE.findOption, "findOption");
  const theirs = grab(/async function findOption\(symbol, signal, spotPrice\) \{[\s\S]*?\n\}/, "findOption@lab", LAB);
  const deltas = s => (s.match(/\[0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5\]/) || [])[0];
  check("the same strike sweep order",
    /const STRIKE_DELTAS = \[0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5\];/.test(SRC) && !!deltas(theirs),
    "differs", "identical sweep");
  check("the same MAX_DTE", /const MAX_DTE = 2;/.test(SRC) && /const MAX_DTE\s+= 2;/.test(LAB));
  check("the same minimum premium (0.05)",
    /const MIN_PREMIUM = 0\.05;/.test(SRC) && /premium > 0\.05/.test(theirs));
  check("the same nearest-strike tie-break",
    /Math\.abs\(a\.strike_price - spotPrice\) - Math\.abs\(b\.strike_price - spotPrice\)/.test(mine)
    && /Math\.abs\(a\.strike_price - spotPrice\) - Math\.abs\(b\.strike_price - spotPrice\)/.test(theirs));
  const params = s => [...s.matchAll(/[?&]([a-z_]+)=/g)].map(m => m[1]).sort().join(",");
  check("the contract-lookup query parameters are the same set",
    params(mine) === params(theirs), params(mine), params(theirs));
  check("the expiry rule is the same (nearest within MAX_DTE, sorted)",
    /dates\[0\] \|\| null/.test(grab(RE.nearExpiry, "nearExpiry"))
    && /dates\[0\] \|\| null/.test(grab(/async function getNearExpiry\(symbol\) \{[\s\S]*?\n\}/, "ne@lab", LAB)));
  check("the shadow takes exactly one contract", /qty: 1,/.test(SRC) && !/qty: [2-9]/.test(CODE));
}

// ── 5) the frozen spec constants ──────────────────────────────────────
console.log("\n── 5) frozen spec ──");
check("specVersion is 2026-11-30", C.SPEC_VERSION === "2026-11-30", C.SPEC_VERSION, "2026-11-30");
check("the six symbols, in order",
  C.SYMBOLS.join(",") === "SPY,QQQ,IWM,NVDA,TSLA,AMZN", C.SYMBOLS, "SPY,QQQ,IWM,NVDA,TSLA,AMZN");
check("three high levels and three low levels",
  C.HIGH_LEVELS.join(",") === "pdh,pmh,or15h" && C.LOW_LEVELS.join(",") === "pdl,pml,or15l",
  { hi: C.HIGH_LEVELS, lo: C.LOW_LEVELS });
check("far means more than HALF the average 5-minute range", C.FAR_MULTIPLE === 0.5, C.FAR_MULTIPLE, 0.5);
check("the ladder is exactly the owner's five rungs",
  JSON.stringify(C.LADDER) === JSON.stringify([{ reach: 10, stop: 5 }, { reach: 20, stop: 10 },
    { reach: 30, stop: 15 }, { reach: 40, stop: 20 }, { reach: 50, stop: 40 }]), C.LADDER, "10/5 20/10 30/15 40/20 50/40");
check("the trail past +50% is 10 points", C.TRAIL_POINTS === 10, C.TRAIL_POINTS, 10);
check("the emergency loss is -40%", C.EMERGENCY_LOSS_PCT === -40, C.EMERGENCY_LOSS_PCT, -40);
check("last entry 14:30 Chicago", C.LAST_ENTRY_CHI.h === 14 && C.LAST_ENTRY_CHI.m === 30, C.LAST_ENTRY_CHI);
check("force exit 14:55 Chicago", C.FORCE_EXIT_CHI.h === 14 && C.FORCE_EXIT_CHI.m === 55, C.FORCE_EXIT_CHI);
// Owner correction 2026-12-05: both gates are offsets from THAT DAY's
// close, 5 and 30 minutes. The spec's absolute 14:55 / 14:30 must equal
// those offsets against the 15:00 regular close, or the two statements of
// the same rule have drifted apart.
check("the regular close is 15:00 Chicago",
  C.NORMAL_CLOSE_CHI.h === 15 && C.NORMAL_CLOSE_CHI.m === 0, C.NORMAL_CLOSE_CHI);
check("the force exit is 5 minutes before the close",
  C.FORCE_EXIT_BEFORE_CLOSE_MIN === 5, C.FORCE_EXIT_BEFORE_CLOSE_MIN, 5);
check("the last entry is 30 minutes before the close",
  C.LAST_ENTRY_BEFORE_CLOSE_MIN === 30, C.LAST_ENTRY_BEFORE_CLOSE_MIN, 30);
check("…and the absolute spec times agree with those offsets",
  (C.NORMAL_CLOSE_CHI.h * 60 + C.NORMAL_CLOSE_CHI.m) - C.FORCE_EXIT_BEFORE_CLOSE_MIN
    === (C.FORCE_EXIT_CHI.h * 60 + C.FORCE_EXIT_CHI.m)
  && (C.NORMAL_CLOSE_CHI.h * 60 + C.NORMAL_CLOSE_CHI.m) - C.LAST_ENTRY_BEFORE_CLOSE_MIN
    === (C.LAST_ENTRY_CHI.h * 60 + C.LAST_ENTRY_CHI.m),
  "the two statements disagree", "14:55 = close-5 and 14:30 = close-30");
check("the gate span is 25 minutes, as arithmetic not as a constant",
  C.LAST_ENTRY_BEFORE_CLOSE_MIN - C.FORCE_EXIT_BEFORE_CLOSE_MIN === 25,
  C.LAST_ENTRY_BEFORE_CLOSE_MIN - C.FORCE_EXIT_BEFORE_CLOSE_MIN, 25);
check("no 35-minute half-day constant survives anywhere",
  !/35/.test(grab(RE.spec, "spec")) && !/HALF_DAY_EXIT_BEFORE_CLOSE_MIN|ENTRY_LEAD_MIN/.test(SRC),
  "the corrected rule left a residue", "clean");
check("VWAP is not implemented (owner: deferred)",
  !/vwap/i.test(CODE), "VWAP present", "absent");
check("the entry limits are labelled SUGGESTION, not rule",
  /SUGGESTION \(owner-flagged, not a frozen rule\)/.test(SRC)
  && /SUGGEST_MAX_SHADOW_TRADES_PER_SYMBOL_PER_DAY/.test(SRC), "unlabelled", "labelled");
check("every record carries specVersion and schemaVersion",
  /specVersion: SPEC_VERSION,/.test(SRC) && /schemaVersion: SCHEMA_VERSION,/.test(SRC));

// A full regular session of 5-minute bars: 09:30..15:55 New York, 78
// bars. Every fixture below sits in November/December 2026, so New York
// is EST (UTC-5) throughout and 09:30 NY is 14:30Z.
const BAR = (t, h, l, o = null, c = null, v = 100) => ({ t, h, l, o: o ?? l, c: c ?? h, v });
const RTH_OPEN_UTC_MIN = 14 * 60 + 30;
const rthSession = (date, { h = 100, l = 99, count = 78, from = RTH_OPEN_UTC_MIN } = {}) => {
  const out = [];
  for (let i = 0; i < count; i++) {
    const m = from + i * 5;
    out.push(BAR(`${date}T${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00Z`, h, l));
  }
  return out;
};

// The reason the last levels attempt was rejected, read defensively: a
// regression that STORES a partial set leaves nothing here, and that must
// come out as a failed check, not as a crash that skips the rest.
const why = h => (((h.state.lastLevelAttempt || {}).SPY || {}).reason) || [];

// A level set shaped as state.levels holds one. Only complete sets are
// ever stored now, so a stored set carries an empty `incomplete`; the
// hand-written numbers in the sections below stand for stored levels,
// not for a fresh computeLevels result.
const stored = L => ({
  prevDate: "2026-11-30",
  barsUsed: { prevRth: 78, premarket: 12, or15: 3 },
  or15Mins: ["09:30", "09:35", "09:40"], or15Missing: [], prevRejected: [],
  ...L, incomplete: [],
});

// ── 6) levels, hand-computed ──────────────────────────────────────────
console.log("\n── 6) levels, by hand (New York windows) ──");
{
  // December 2026 ⇒ New York is EST (UTC-5).
  //   2026-11-30 (previous session)  RTH 14:30Z..20:55Z, a full 78 bars
  //   2026-12-01 (today)             pre-market from 09:00Z (04:00 NY)
  //                                  opening range 14:30Z..14:45Z
  // The excluded bars carry deliberately absurd values, so any leak is
  // unmistakable rather than subtle. The previous session is a whole 78
  // bars because a prior date now has to look like a real session before
  // it can be yesterday; its high and low are planted in two of them.
  const bar = BAR;
  const prev = rthSession("2026-11-30");
  prev[40].h = 103;  // the regular-session high
  prev[50].l = 98;   // the regular-session low
  const bars = [
    // previous day, OUTSIDE the regular session — must be ignored
    bar("2026-11-30T13:00:00Z", 110, 90),   // 08:00 NY pre-market
    bar("2026-11-30T21:30:00Z", 120, 80),   // 16:30 NY after hours
    // previous day, regular session — these set pdh / pdl
    ...prev,
    // today, before 04:00 NY — must be ignored
    bar("2026-12-01T08:30:00Z", 200, 1),    // 03:30 NY
    // today, pre-market 04:00..09:30 NY — these set pmh / pml
    bar("2026-12-01T09:00:00Z", 105, 97),
    bar("2026-12-01T13:00:00Z", 106, 96),
    // today, opening range 09:30..09:45 NY — these set or15h / or15l.
    // All three bars are present; §14 covers them arriving late.
    bar("2026-12-01T14:30:00Z", 107, 101),
    bar("2026-12-01T14:35:00Z", 108, 100),
    bar("2026-12-01T14:40:00Z", 104, 102),
    // today, 09:45 NY — the first bar OUTSIDE the opening range
    bar("2026-12-01T14:45:00Z", 130, 70),
  ];
  const L = api.computeLevels(bars, "2026-12-01");
  check("pdh = 103 (regular session only — the 110 pre-market high is excluded)", L.pdh === 103, L.pdh, 103);
  check("pdl = 98 (the 80 after-hours low is excluded)", L.pdl === 98, L.pdl, 98);
  check("pmh = 106 (from 04:00 NY — the 200 at 03:30 is excluded)", L.pmh === 106, L.pmh, 106);
  check("pml = 96 (the 1 at 03:30 is excluded)", L.pml === 96, L.pml, 96);
  check("or15h = 108 (09:30-09:45 only — the 130 at 09:45 is excluded)", L.or15h === 108, L.or15h, 108);
  check("or15l = 100 (the 70 at 09:45 is excluded)", L.or15l === 100, L.or15l, 100);
  check("the previous session is identified as 2026-11-30", L.prevDate === "2026-11-30", L.prevDate, "2026-11-30");
  check("bar counts are recorded per window",
    L.barsUsed.prevRth === 78 && L.barsUsed.premarket === 2 && L.barsUsed.or15 === 3, L.barsUsed);
  check("the feed is recorded", typeof L.feedRequested === "string" && L.feedRequested.length > 0,
    L.feedRequested, "a string");
  check("levelsComplete is true with all six", api.levelsComplete(L) === true);
  check("levelsComplete is false with one missing",
    api.levelsComplete({ ...L, or15l: null }) === false);
  check("levelsComplete is false on an empty object", api.levelsComplete({}) === false);
  check("levelsComplete is false on null", api.levelsComplete(null) === false);
  // No previous day at all
  const only = api.computeLevels(bars.filter(b => b.t.startsWith("2026-12-01")), "2026-12-01");
  check("with no prior session pdh/pdl are null and the levels are incomplete",
    only.pdh === null && only.pdl === null && api.levelsComplete(only) === false, { pdh: only.pdh, pdl: only.pdl });
  check("no bars at all ⇒ every level null, no throw",
    (() => { const z = api.computeLevels([], "2026-12-01"); return Object.values(z).slice(0, 6).every(v => v === null); })());
}

// ── 6b) the previous session, and the whole opening range ─────────────
// Both halves of the 2026-12-07 defect, reproduced from the real shape of
// that day: a Monday whose bars carried a Sunday date, and an opening
// range stored from the one bar that had arrived by 09:45:58.
console.log("\n── 6b) previous session + opening range completeness ──");
{
  // 2026-12-04 Friday, 2026-12-06 Sunday, 2026-12-07 Monday (verified).
  const MON = "2026-12-07";
  const todayBars = [
    BAR("2026-12-07T09:00:00Z", 105, 97),   // 04:00 NY pre-market
    BAR("2026-12-07T13:00:00Z", 106, 96),   // 08:00 NY pre-market
  ];
  const or = {
    "09:30": BAR("2026-12-07T14:30:00Z", 107, 101),
    "09:35": BAR("2026-12-07T14:35:00Z", 108, 100),
    "09:40": BAR("2026-12-07T14:40:00Z", 104, 102),
  };
  // The overnight session: real bars, stamped with a date that never had
  // a regular session. 2026-12-07T02:00Z is 21:00 New York on SUNDAY.
  const overnight = [
    BAR("2026-12-06T23:05:00Z", 900, 1),    // 18:05 NY Sunday
    BAR("2026-12-07T02:00:00Z", 901, 2),    // 21:00 NY Sunday
  ];
  const friday = rthSession("2026-12-04");
  friday[10].h = 103;
  friday[20].l = 98;

  // (أ) the Sunday-dated overnight session must not become "yesterday"
  {
    const L = api.computeLevels(
      [...friday, ...overnight, ...todayBars, or["09:30"], or["09:35"], or["09:40"]], MON);
    check("(a) prevDate skips the Sunday-dated overnight bars and lands on Friday",
      L.prevDate === "2026-12-04", L.prevDate, "2026-12-04");
    check("(a) pdh/pdl come from Friday's regular session, not the overnight 900/1",
      L.pdh === 103 && L.pdl === 98, { pdh: L.pdh, pdl: L.pdl }, { pdh: 103, pdl: 98 });
    check("(a) the skipped date is recorded with its regular-bar count",
      L.prevRejected.includes("2026-12-06:0"), L.prevRejected, "includes 2026-12-06:0");
    check("(a) Friday's bar count is the full session", L.barsUsed.prevRth === 78, L.barsUsed.prevRth, 78);
    check("(a) and the levels are complete", api.levelsComplete(L) === true, L.incomplete, []);
    // The real failure, as logged on 2026-12-07.
    const bad = api.computeLevels([...overnight, ...todayBars, or["09:30"], or["09:35"], or["09:40"]], MON);
    check("(a) with ONLY the overnight session there is no previous session at all",
      bad.prevDate === null && bad.pdh === null && bad.pdl === null, bad.prevDate, null);
    check("(a) …and that is named, not silently stored",
      bad.incomplete.includes("no_prev_session") && bad.incomplete.includes("no_prev_high_low"),
      bad.incomplete, "no_prev_session + no_prev_high_low");
    check("(a) …and such a level set is never complete", api.levelsComplete(bad) === false);
  }

  // (ج) / (د) how many regular bars make a previous session
  {
    const mk = n => api.computeLevels(
      [...rthSession("2026-12-04", { count: n }), ...todayBars,
       or["09:30"], or["09:35"], or["09:40"]], MON);
    check("(c) a previous HALF day of 42 regular bars is accepted",
      mk(42).prevDate === "2026-12-04", mk(42).prevDate, "2026-12-04");
    check("(c) …and its bar count is recorded as 42", mk(42).barsUsed.prevRth === 42, mk(42).barsUsed.prevRth, 42);
    check("(c) …and the levels are complete", api.levelsComplete(mk(42)) === true);
    check("(d) a previous day of 35 regular bars is REJECTED",
      mk(35).prevDate === null, mk(35).prevDate, null);
    check("(d) …and the rejection is recorded with the count",
      mk(35).prevRejected.includes("2026-12-04:35"), mk(35).prevRejected, "includes 2026-12-04:35");
    check("(d) …and the levels are incomplete", api.levelsComplete(mk(35)) === false);
    check("(d) exactly 36 bars is the boundary, and it is accepted",
      mk(36).prevDate === "2026-12-04" && api.levelsComplete(mk(36)) === true, mk(36).prevDate, "2026-12-04");
    check("(d) the threshold admits a half day and rejects an overnight-only date",
      C.PREV_RTH_MIN_BARS === 36, C.PREV_RTH_MIN_BARS, 36);
  }

  // The opening range as a pure computation: all three bars or nothing
  {
    const base = [...friday, ...todayBars];
    const one  = api.computeLevels([...base, or["09:30"]], MON);
    const two  = api.computeLevels([...base, or["09:30"], or["09:35"]], MON);
    const all  = api.computeLevels([...base, or["09:30"], or["09:35"], or["09:40"]], MON);
    check("one opening-range bar ⇒ incomplete, and the missing two are named",
      api.levelsComplete(one) === false && one.or15Missing.join(",") === "09:35,09:40",
      one.or15Missing, ["09:35", "09:40"]);
    check("…even though or15h/or15l are finite numbers",
      Number.isFinite(one.or15h) && Number.isFinite(one.or15l), { h: one.or15h, l: one.or15l }, "both finite");
    check("two of three ⇒ still incomplete",
      api.levelsComplete(two) === false && two.or15Missing.join(",") === "09:40", two.or15Missing, ["09:40"]);
    check("all three ⇒ complete", api.levelsComplete(all) === true, all.incomplete, []);
    check("…and the three bars are recorded",
      all.or15Mins.join(",") === "09:30,09:35,09:40", all.or15Mins, ["09:30", "09:35", "09:40"]);
    check("the range is counted by DISTINCT bar time, not by bar count",
      api.levelsComplete(api.computeLevels(
        [...base, or["09:30"], { ...or["09:30"] }, { ...or["09:30"] }], MON)) === false,
      "3 copies of 09:30 accepted", "rejected");
    check("the three required bars are 09:30, 09:35 and 09:40",
      C.NY_OR15_BAR_MINS.join(",") === `${9 * 60 + 30},${9 * 60 + 35},${9 * 60 + 40}`,
      C.NY_OR15_BAR_MINS, "570,575,580");
    check("pre-market needs at least one bar, and the count is recorded",
      api.computeLevels([...friday, or["09:30"], or["09:35"], or["09:40"]], MON)
        .incomplete.includes("no_premarket_bars")
      && all.barsUsed.premarket === 2, all.barsUsed, { premarket: 2 });
    check("the pre-market minimum is one bar", C.PREMARKET_MIN_BARS === 1, C.PREMARKET_MIN_BARS, 1);
  }

  // incompleteReasons is the single source of the gate's verdict
  {
    check("a level set from an older build carries no `incomplete` and is not trusted",
      api.levelsComplete({ pdh: 1, pdl: 2, pmh: 3, pml: 4, or15h: 5, or15l: 6 }) === false,
      "trusted", "recomputed");
    check("incompleteReasons on null says so rather than throwing",
      api.incompleteReasons(null).join(",") === "no_levels");
    check("a stored set whose numbers were tampered with still fails the numeric guard",
      api.levelsComplete(stored({ pdh: null, pdl: 2, pmh: 3, pml: 4, or15h: 5, or15l: 6 })) === false,
      "trusted", "rejected");
  }

  // (ب) / (هـ) the shipped retry, store gate and cutoff
  {
    const LEVELS = new Function("DEPS", "LINES", `
      const { nowNy, SYMBOLS, state, today, gates, budgetLeft, getBars,
              computeLevels, levelsComplete, budget,
              SPEC_VERSION, SCHEMA_VERSION, SUGGESTION_VERSION,
              NY_OR15_END, NY_LEVELS_CUTOFF } = DEPS;
      ${grab(RE.seenCap, "seenCap")}
      const LOG_FILE = "shadow_b.jsonl";
      const fs = { appendFileSync: (p, s) => { LINES.push(s); } };
      const warn = () => {};
      ${grab(RE.logRecord, "logRecord")}
      return (async () => {
${grab(RE.levelsBlock, "levelsBlock")}
      })();
    `);
    const harness = () => {
      const lines = [];
      const state = { day: MON, rev: 0, levels: {}, lastLevelAttempt: {}, seen: [] };
      let barCalls = 0, feed = [];
      const run = nyMin => LEVELS({
        nowNy: { min: nyMin, date: MON }, SYMBOLS: ["SPY"], state, today: MON,
        gates: { halfDay: false, lastEntryUtc: 1230, forceExitUtc: 1255 },
        budgetLeft: () => true,
        getBars: async () => { barCalls++; return feed; },
        computeLevels: api.computeLevels, levelsComplete: api.levelsComplete,
        budget: { requests: barCalls, exhausted: null },
        SPEC_VERSION: C.SPEC_VERSION, SCHEMA_VERSION: C.SCHEMA_VERSION,
        SUGGESTION_VERSION: 1,
        NY_OR15_END: C.NY_OR15_END, NY_LEVELS_CUTOFF: C.NY_LEVELS_CUTOFF,
      }, lines);
      return {
        run, state,
        set: b => { feed = b; },
        recs: () => lines.map(l => JSON.parse(l)),
        calls: () => barCalls,
      };
    };

    // (ب) 09:35 and 09:40 arrive late: incomplete, retried, then complete
    const h = harness();
    h.set([...friday, ...todayBars, or["09:30"]]);
    await h.run(585);                                  // 09:45 NY
    check("(b) one bar in: nothing is stored in state.levels",
      h.state.levels.SPY === undefined, h.state.levels.SPY, undefined);
    check("(b) …no `levels` record is written",
      h.recs().filter(r => r.type === "levels").length === 0, h.recs().map(r => r.type), []);
    check("(b) …and the reason is kept for the cutoff",
      why(h).includes("or15_missing:09:35/09:40"), why(h), "or15_missing:09:35/09:40");
    check("(b) …no levels_incomplete is logged before the cutoff",
      h.recs().filter(r => r.type === "levels_incomplete").length === 0, h.recs().length, 0);

    h.set([...friday, ...todayBars, or["09:30"], or["09:35"]]);
    await h.run(590);                                  // 09:50 NY — retried
    check("(b) the next cycle RETRIES: a second bar request was made",
      h.calls() === 2, h.calls(), 2);
    check("(b) two bars in: still nothing stored", h.state.levels.SPY === undefined);
    check("(b) …and the reason has narrowed to the one missing bar",
      why(h).includes("or15_missing:09:40"), why(h), "or15_missing:09:40");

    h.set([...friday, ...todayBars, or["09:30"], or["09:35"], or["09:40"]]);
    await h.run(595);                                  // 09:55 NY — completes
    check("(b) the third bar completes the range and the levels are stored",
      !!h.state.levels.SPY && api.levelsComplete(h.state.levels.SPY) === true,
      h.state.levels.SPY && h.state.levels.SPY.incomplete, []);
    const sl = h.state.levels.SPY || {};
    check("(b) …or15h/or15l are the whole range, not the first bar's",
      sl.or15h === 108 && sl.or15l === 100, { h: sl.or15h, l: sl.or15l }, { h: 108, l: 100 });
    const lr = h.recs().find(r => r.type === "levels") || {};
    check("(b) …and exactly one `levels` record is written, marked complete",
      h.recs().filter(r => r.type === "levels").length === 1 && lr.complete === true,
      h.recs().filter(r => r.type === "levels").length, 1);
    check("(b) that record still carries prevDate and barsUsed",
      lr.prevDate === "2026-12-04" && (lr.barsUsed || {}).prevRth === 78
      && (lr.barsUsed || {}).or15 === 3,
      { prevDate: lr.prevDate, barsUsed: lr.barsUsed }, "prevDate + barsUsed");
    check("(b) …and the half-day flag and both gates, as before",
      lr.halfDay === false && lr.lastEntryUtcMin === 1230 && lr.forceExitUtcMin === 1255,
      { halfDay: lr.halfDay, lastEntryUtcMin: lr.lastEntryUtcMin }, "unchanged");

    await h.run(600);                                  // 10:00 NY
    check("(b) once complete the levels are frozen: no further bar request",
      h.calls() === 3, h.calls(), 3);

    // (هـ) after the cutoff: attempts stop, one record only
    const g = harness();
    g.set([...friday, ...todayBars, or["09:30"]]);     // never completes
    await g.run(585);
    const callsBefore = g.calls();
    await g.run(C.NY_LEVELS_CUTOFF);                  // 10:30 NY exactly
    await g.run(C.NY_LEVELS_CUTOFF + 1);
    await g.run(C.NY_LEVELS_CUTOFF + 120);
    check("(e) at and after the cutoff no further bar request is made",
      g.calls() === callsBefore, g.calls(), callsBefore);
    const inc = g.recs().filter(r => r.type === "levels_incomplete");
    check("(e) levels_incomplete is logged exactly ONCE across three cycles past the cutoff",
      inc.length === 1, inc.length, 1);
    const i0 = inc[0] || {};
    check("(e) …and it carries the reason", Array.isArray(i0.reason)
      && i0.reason.includes("or15_missing:09:35/09:40"), i0.reason, "the reason");
    check("(e) …prevDate and barsUsed", i0.prevDate === "2026-12-04"
      && (i0.barsUsed || {}).or15 === 1, { prevDate: i0.prevDate, barsUsed: i0.barsUsed });
    check("(e) …and the cutoff it stopped at",
      i0.cutoffNyMin === C.NY_LEVELS_CUTOFF, i0.cutoffNyMin, C.NY_LEVELS_CUTOFF);
    check("(e) nothing was stored for that day either",
      g.state.levels.SPY === undefined, g.state.levels.SPY, undefined);
    check("(e) the cutoff is 10:30 New York", C.NY_LEVELS_CUTOFF === 10 * 60 + 30,
      C.NY_LEVELS_CUTOFF, 630);
    // A process that first runs after the cutoff has no stored attempt to
    // quote. It must still log once, and say that, rather than throw.
    const z = harness();
    await z.run(C.NY_LEVELS_CUTOFF);
    const zr = z.recs().filter(x => x.type === "levels_incomplete");
    check("(e) a symbol that never got an attempt logs once, with never_attempted",
      zr.length === 1 && zr[0].reason.includes("never_attempted"), zr[0] && zr[0].reason, "never_attempted");

    // Before 09:45 nothing happens at all, as before.
    const e = harness();
    e.set([...friday, ...todayBars, or["09:30"], or["09:35"], or["09:40"]]);
    await e.run(C.NY_OR15_END - 1);
    check("before 09:45 New York the levels block does not run",
      e.calls() === 0 && e.state.levels.SPY === undefined, e.calls(), 0);
  }

  check("the retry has no attempt cap of its own — only the request budget",
    !/levelAttempts|MAX_LEVEL_ATTEMPTS|attemptCap/.test(CODE)
    && /if \(!budgetLeft\(\)\) break;/.test(grab(RE.levelsBlock, "levelsBlock")),
    "an attempt cap exists", "budget only");
  check("a partial level set is never assigned to state.levels",
    /if \(!levelsComplete\(L\)\) \{[\s\S]*?continue;\n *\}\n *state\.levels\[sym\] = L;/
      .test(grab(RE.levelsBlock, "levelsBlock")), "stored unguarded", "guarded");
  check("the overnight session is excluded from every level by the one RTH filter",
    (grab(RE.levels, "levels").match(/x\.ny\.min >= NY_RTH_OPEN && x\.ny\.min < NY_RTH_CLOSE/g) || []).length === 1
    && /const isRth = x =>/.test(grab(RE.levels, "levels")), "ad hoc", "one filter");
}

// ── 7) average 5-minute range and near/far ────────────────────────────
console.log("\n── 7) the near/far test ──");
{
  const bar = (t, h, l) => ({ t, h, l, o: l, c: h, v: 1 });
  const bars = [
    bar("2026-12-01T14:30:00Z", 102, 100),  // range 2
    bar("2026-12-01T14:35:00Z", 104, 100),  // range 4
    bar("2026-12-01T14:40:00Z", 106, 100),  // range 6
  ];
  const avg = api.avgRange5(bars, "2026-12-01", "2026-12-01T14:40:00.000Z");
  check("average range over three bars = 4", avg === 4, avg, 4);
  check("fewer than the minimum bars ⇒ null",
    api.avgRange5(bars.slice(0, 2), "2026-12-01", "2026-12-01T14:35:00.000Z") === null);
  check("pre-open bars are excluded from the average",
    api.avgRange5([bar("2026-12-01T13:00:00Z", 200, 0), ...bars], "2026-12-01", "2026-12-01T14:40:00.000Z") === 4);

  // threshold = 0.5 * 4 = 2, and "far" is STRICTLY more than that.
  const near = api.classifyDistance(101, 100, 4);
  check("distance 1 with threshold 2 ⇒ near", near.far === false && near.threshold === 2, near);
  const far = api.classifyDistance(103, 100, 4);
  check("distance 3 with threshold 2 ⇒ far", far.far === true, far);
  const edge = api.classifyDistance(102, 100, 4);
  check("distance exactly at the threshold ⇒ near (\"more than half\" is strict)",
    edge.far === false, edge, "near");
  const unknown = api.classifyDistance(101, 100, null);
  check("an unknown average ⇒ treated as far, so an entry is withheld not invented",
    unknown.far === true && unknown.avgRange === null, unknown);
  check("that conservative default is declared in OPS",
    C.OPS.insufficientRangeMeansFar === true, C.OPS.insufficientRangeMeansFar, true);
}

// ── 8) signal detection ───────────────────────────────────────────────
console.log("\n── 8) the signal ──");
{
  const L = stored({ pdh: 103, pdl: 98, pmh: 106, pml: 96, or15h: 108, or15l: 100 });
  const s1 = api.detectSignal(109, L);
  check("close 109 is above all three highs ⇒ CALL", s1.direction === "CALL", s1.direction, "CALL");
  check("…and the broken level is the NEAREST crossed (or15h 108)",
    s1.levelKey === "or15h" && s1.level === 108, { k: s1.levelKey, v: s1.level }, { k: "or15h", v: 108 });
  check("…and all crossed levels are recorded", s1.crossed.sort().join(",") === "or15h,pdh,pmh", s1.crossed);
  const s2 = api.detectSignal(104, L);
  check("close 104 crosses only pdh ⇒ CALL on pdh", s2.direction === "CALL" && s2.levelKey === "pdh", s2);
  const s3 = api.detectSignal(95, L);
  check("close 95 is below all three lows ⇒ PUT", s3.direction === "PUT", s3.direction, "PUT");
  check("…nearest crossed low is pml 96", s3.levelKey === "pml" && s3.level === 96, { k: s3.levelKey, v: s3.level });
  const s4 = api.detectSignal(99, L);
  check("close 99 crosses only or15l ⇒ PUT on or15l", s4.direction === "PUT" && s4.levelKey === "or15l", s4);
  check("close 101 crosses nothing ⇒ no signal", api.detectSignal(101, L) === null);
  check("a close exactly ON a level is not a cross (strict > and <)",
    api.detectSignal(103, L) === null && api.detectSignal(100, L) === null, "triggered", "no signal");
  check("incomplete levels ⇒ no signal", api.detectSignal(109, { ...L, pdh: null }) === null);
  check("a non-finite close ⇒ no signal",
    api.detectSignal(NaN, L) === null && api.detectSignal(undefined, L) === null);
  // Degenerate levels: above every high AND below every low at once.
  const bad = stored({ pdh: 1, pmh: 1, or15h: 1, pdl: 100, pml: 100, or15l: 100 });
  const sd = api.detectSignal(50, bad);
  check("degenerate levels refuse a direction rather than pick a side",
    sd.direction === null && sd.reason === "degenerate_levels", sd);
}

// ── 9) the retest ─────────────────────────────────────────────────────
console.log("\n── 9) the retest ──");
{
  const bar = (h, l, c) => ({ h, l, c, o: c, t: "x", v: 1 });
  // CALL, level 100: price must come back to 100, then a bar must close above it.
  let p = { direction: "CALL", level: 100, returned: false };
  check("a bar that never reaches the level does not arm the return",
    api.retestProgress(p, bar(105, 101, 104)).returned === false);
  const r1 = api.retestProgress(p, bar(105, 99, 104));
  check("a bar whose LOW touches the level arms the return", r1.returned === true && r1.confirmed === false, r1);
  p = { ...p, returned: true };
  const r2 = api.retestProgress(p, bar(103, 99, 101));
  check("then a close above the level confirms", r2.confirmed === true, r2);
  const r3 = api.retestProgress(p, bar(103, 97, 99));
  check("a close back below does NOT confirm", r3.confirmed === false, r3);
  check("confirmation cannot happen before the return",
    api.retestProgress({ direction: "CALL", level: 100, returned: false }, bar(110, 101, 109)).confirmed === false);
  // PUT mirror
  let q = { direction: "PUT", level: 100, returned: false };
  check("PUT: a bar whose HIGH touches the level arms the return",
    api.retestProgress(q, bar(101, 95, 96)).returned === true);
  q = { ...q, returned: true };
  check("PUT: a close below the level confirms", api.retestProgress(q, bar(99, 95, 97)).confirmed === true);
  check("PUT: a close back above does not confirm", api.retestProgress(q, bar(105, 99, 104)).confirmed === false);
  check("one confirming bar is enough, per OPS", C.OPS.retestConfirmBars === 1, C.OPS.retestConfirmBars, 1);
}

// ── 10) the profit ladder, every rung by hand ─────────────────────────
console.log("\n── 10) the ladder ──");
for (const [peak, want] of [
  [0, null], [5, null], [9.99, null],
  [10, 5], [15, 5], [19.99, 5],
  [20, 10], [29.99, 10],
  [30, 15], [39.99, 15],
  [40, 20], [49.99, 20],
  [50, 40],            // the rung and the trail agree exactly here
  [55, 45], [60, 50], [100, 90],
]) {
  const got = api.ladderStopPct(peak);
  check(`peak ${peak}% ⇒ stop ${want === null ? "none" : want + "%"}`, got === want, got, want);
}
check("the ladder never returns a stop below the +50% rung once past it",
  [50, 51, 55, 80].every(p => api.ladderStopPct(p) >= 40));
check("the stop is monotone non-decreasing in the peak",
  (() => { let prev = -Infinity; for (let p = 0; p <= 120; p += 0.5) { const s = api.ladderStopPct(p) ?? -Infinity; if (s < prev) return false; prev = s; } return true; })());
check("a non-finite peak ⇒ null", api.ladderStopPct(NaN) === null && api.ladderStopPct(undefined) === null);

// ── 11) exit precedence ───────────────────────────────────────────────
console.log("\n── 11) which exit fires ──");
{
  const gates = { forceExitUtc: 1200, lastEntryUtc: 1175 };
  const call = { direction: "CALL", level: 100, peakPct: 0 };
  check("the force exit outranks everything",
    api.decideExit(call, 101, 999, 1200, gates)?.reason === "force_exit");
  check("…and one minute before it, it does not fire",
    api.decideExit(call, 101, 5, 1199, gates) === null);
  check("-40% before any ladder step ⇒ emergency exit",
    api.decideExit(call, 101, -40, 1000, gates)?.reason === "emergency_40");
  check("-39.9% does not ⇒ no exit", api.decideExit(call, 101, -39.9, 1000, gates) === null);
  const laddered = { direction: "CALL", level: 100, peakPct: 12 };
  check("once +10% has been reached the stop is +5%, and -50% exits as a ladder stop",
    api.decideExit(laddered, 101, -50, 1000, gates)?.reason === "ladder_stop");
  check("…so the emergency rule applies only BEFORE any profit, as written",
    api.decideExit(laddered, 101, -50, 1000, gates)?.stopPct === 5);
  check("at +6% with the stop at +5% there is no exit",
    api.decideExit(laddered, 101, 6, 1000, gates) === null);
  check("at exactly the stop level it exits",
    api.decideExit(laddered, 101, 5, 1000, gates)?.reason === "ladder_stop");
  check("CALL: a bar closing below the broken level exits",
    api.decideExit(call, 99, 5, 1000, gates)?.reason === "bar_close_against_level");
  check("CALL: a bar closing above it does not", api.decideExit(call, 101, 5, 1000, gates) === null);
  const put = { direction: "PUT", level: 100, peakPct: 0 };
  check("PUT: a bar closing above the broken level exits",
    api.decideExit(put, 101, 5, 1000, gates)?.reason === "bar_close_against_level");
  check("PUT: a bar closing below it does not", api.decideExit(put, 99, 5, 1000, gates) === null);
  check("a close exactly ON the level does not exit (strict)",
    api.decideExit(call, 100, 5, 1000, gates) === null);
  check("with no option price the bar-close stop still works",
    api.decideExit(call, 99, null, 1000, gates)?.reason === "bar_close_against_level");
  check("with no bar close the ladder still works",
    api.decideExit(laddered, null, 4, 1000, gates)?.reason === "ladder_stop");
  check("neither signal present ⇒ no exit", api.decideExit(call, null, null, 1000, gates) === null);
}

// ── 12) session gates, including the half day ─────────────────────────
console.log("\n── 12) session gates ──");
{
  const normal = api.sessionGates("2026-12-01");
  check("a normal day is not flagged half", normal.halfDay === false);
  check("normal force exit is 14:55 Chicago",
    normal.forceExitUtc === api.chicagoToUtcMinutes(14, 55), normal.forceExitUtc, api.chicagoToUtcMinutes(14, 55));
  check("normal last entry is 14:30 Chicago",
    normal.lastEntryUtc === api.chicagoToUtcMinutes(14, 30), normal.lastEntryUtc, api.chicagoToUtcMinutes(14, 30));
  check("the 25-minute span holds on a normal day",
    ((normal.forceExitUtc - normal.lastEntryUtc) + 1440) % 1440 === 25);
  check("a normal day is measured from the 15:00 close",
    normal.closeChiMin === 15 * 60, normal.closeChiMin, 900);
  // ── OWNER CORRECTION, 2026-12-05 ──
  // 2026-11-27 closes 12:00 Chicago (13:00 New York). Both gates keep the
  // SAME offsets a normal day uses, so this is 11:55 / 11:30. The earlier
  // 35-minute reading gave 11:25 / 11:00 and was wrong.
  const half = api.sessionGates("2026-11-27");
  check("2026-11-27 is a half day", half.halfDay === true);
  check("the half day is measured from its own 12:00 close",
    half.closeChiMin === 12 * 60, half.closeChiMin, 720);
  check("half-day force exit is 11:55 Chicago (close 12:00 minus 5)",
    half.forceExitUtc === api.chicagoToUtcMinutes(11, 55), half.forceExitUtc, api.chicagoToUtcMinutes(11, 55));
  check("half-day last entry is 11:30 Chicago (close 12:00 minus 30)",
    half.lastEntryUtc === api.chicagoToUtcMinutes(11, 30), half.lastEntryUtc, api.chicagoToUtcMinutes(11, 30));
  check("NOT the superseded 11:25 force exit",
    half.forceExitUtc !== api.chicagoToUtcMinutes(11, 25), "11:25", "11:55");
  check("NOT the superseded 11:00 last entry",
    half.lastEntryUtc !== api.chicagoToUtcMinutes(11, 0), "11:00", "11:30");
  check("the 25-minute span holds on the half day too",
    ((half.forceExitUtc - half.lastEntryUtc) + 1440) % 1440 === 25);
  check("the half day is strictly earlier than a normal day",
    half.forceExitUtc < normal.forceExitUtc);
  check("both days sit exactly 3 hours apart, the gap between their closes",
    ((normal.forceExitUtc - half.forceExitUtc) + 1440) % 1440 === 180
    && ((normal.lastEntryUtc - half.lastEntryUtc) + 1440) % 1440 === 180,
    "the offsets differ between the two days", "identical offsets");
  check("2026-12-24 is also listed as a half day", api.sessionGates("2026-12-24").halfDay === true);
  check("…and gates identically to the other half day",
    api.sessionGates("2026-12-24").forceExitUtc === half.forceExitUtc
    && api.sessionGates("2026-12-24").lastEntryUtc === half.lastEntryUtc);
  check("sessionGates has no half-day branch that could drift",
    !/if \(!half\)/.test(grab(RE.gates, "gates")), "branched", "one formula");
}

// ── 13) the entry suggestions ─────────────────────────────────────────
console.log("\n── 13) the entry limits (owner-flagged suggestions) ──");
{
  const st = { open: {}, tradesToday: {} };
  check("a clean symbol may enter", api.canEnter(st, "SPY", "2026-12-01") === true);
  check("a symbol with an open shadow trade may not",
    api.canEnter({ open: { SPY: {} }, tradesToday: {} }, "SPY", "2026-12-01") === false);
  check("a symbol that already traded today may not",
    api.canEnter({ open: {}, tradesToday: { SPY: 1 } }, "SPY", "2026-12-01") === false);
  check("another symbol is unaffected",
    api.canEnter({ open: { SPY: {} }, tradesToday: { SPY: 1 } }, "QQQ", "2026-12-01") === true);
  check("the cap is one per symbol per day",
    C.SUGGEST_MAX_SHADOW_TRADES_PER_SYMBOL_PER_DAY === 1);
}

// ── 14) all-or-nothing pricing, and the market context ────────────────
// ── 13b) THE PENDING ENTRY FIRES IN THE FIRST CYCLE ──────────────────
// The defect this section exists for: the entry used to be filled only
// when the NEXT bar was processed after closing, which is a full bar late
// and stamps entrySpot (that bar's open) five minutes before the option
// quote recorded beside it. The entry is owed the moment that bar OPENS.
console.log("\n── 13b) pending entry timing ──");
{
  const T = new Date(RE_T0).getTime();            // the signal bar's OPEN
  const CLOSE = T + 5 * 60 * 1000;                // == the next bar's open
  // A driveable copy of tryPendingEntry with the clock, the quotes and the
  // logger under the test's control. Everything it needs is lifted from
  // the real source; only Date.now, the two network helpers and fs are
  // stubbed, so the decision logic under test is the shipped text.
  const makeEntry = ({ now, spotFromBar = null, latestPx = 123.5, option = true }) => {
    const logs = [];
    // A Date frozen at `now`: new Date() and Date.now() both report it,
    // while new Date(x) still parses normally. Passed in as a PARAMETER
    // named Date, because declaring a local const Date inside the body
    // that reads the global Date is a temporal-dead-zone error.
    const FrozenDate = class extends Date {
      constructor(...a) { super(...(a.length ? a : [now])); }
      static now() { return now; }
    };
    const fn = new Function("NOW", "LATEST_PX", "OPTION", "LOGS", "Date", `
      ${grab(RE.entryTiming, "entryTiming")}
      ${grab(RE.suggest, "suggest")}
      const budget = { requests: 3, exhausted: null };
      const utcMin = () => 600;                      // well before any gate
      const logRecord = (st, type, body) => { LOGS.push({ type, ...body }); return true; };
      const getLatestStockPrice = async () => LATEST_PX;
      const findOption = async () => OPTION
        ? { symbol: "SPY261204C00500000", strike: 500, expiry: "2026-12-04",
            legs: { bid: 1.0, ask: 1.2, mid: 1.1 } }
        : null;
      ${grab(RE.canEnter, "canEnter")}
      ${grab(RE.tryPending, "tryPending")}
      return tryPendingEntry;
    `)(now, latestPx, option, logs, FrozenDate);
    const pend = {
      kind: "enter_next_open", direction: "CALL", levelKey: "or15h", level: 500,
      via: "near", signalBar: RE_T0,
      nextBarOpenMs: CLOSE, nextBarOpenAt: new Date(CLOSE).toISOString(), attempts: 0,
    };
    const state = { pending: { SPY: pend }, open: {}, tradesToday: {}, levels: { SPY: {} }, seen: [] };
    const bars = spotFromBar === null ? [] : [{ t: new Date(CLOSE).toISOString(), o: spotFromBar, h: 0, l: 0, c: 0, v: 1 }];
    return { fn, state, logs, bars, CLOSE };
  };

  // (a) not due before the bar opens
  {
    const h = makeEntry({ now: CLOSE - 1000 });
    const r = await h.fn(h.state, "SPY", "2026-12-04", { lastEntryUtc: 1300, forceExitUtc: 1325 }, h.bars);
    check("before the next bar opens the entry is not due", r === "not_due", r, "not_due");
    check("…and nothing is logged", h.logs.length === 0, h.logs.length, 0);
    check("…and the pending stays armed", !!h.state.pending.SPY);
  }
  // (b) THE FIX: due the instant the bar opens — not a bar later
  {
    const h = makeEntry({ now: CLOSE + 2000 });   // 2 seconds after the open
    const r = await h.fn(h.state, "SPY", "2026-12-04", { lastEntryUtc: 1300, forceExitUtc: 1325 }, h.bars);
    check("2 seconds after the bar opens the entry FILLS", r === "entered", r, "entered");
    const pos = h.state.open.SPY;
    check("…the position is open", !!pos);
    check("…entryLagSec is 2, not ~300", pos.entryLagSec === 2, pos.entryLagSec, 2);
    check("…entryQuoteAt is stamped", /^\d{4}-\d{2}-\d{2}T/.test(pos.entryQuoteAt), pos.entryQuoteAt, "an ISO instant");
    check("…entryBarTime is the NEXT bar's open", pos.entryBarTime === new Date(CLOSE).toISOString());
    check("…and the signal bar is recorded separately", pos.signalBarTime === RE_T0, pos.signalBarTime, RE_T0);
    check("…the pending is cleared", !h.state.pending.SPY);
    const rec = h.logs.find(l => l.type === "entry");
    check("an entry record carries entryLagSec", rec && rec.entryLagSec === 2, rec && rec.entryLagSec, 2);
    check("…entryQuoteAt", !!(rec && rec.entryQuoteAt));
    check("…entrySpotSource", !!(rec && rec.entrySpotSource));
    check("…and nextBarOpenAt", rec && rec.nextBarOpenAt === new Date(CLOSE).toISOString());
  }
  // (c) the spot comes from the new bar's open when it is already visible
  {
    const h = makeEntry({ now: CLOSE + 3000, spotFromBar: 501.25, latestPx: 999 });
    await h.fn(h.state, "SPY", "2026-12-04", { lastEntryUtc: 1300, forceExitUtc: 1325 }, h.bars);
    check("the new bar's open is preferred for entrySpot",
      h.state.open.SPY.entrySpot === 501.25, h.state.open.SPY.entrySpot, 501.25);
    check("…and the source says so",
      h.state.open.SPY.entrySpotSource === "new_bar_open", h.state.open.SPY.entrySpotSource, "new_bar_open");
  }
  // (d) otherwise the latest quote, never a wait for the bar to close
  {
    const h = makeEntry({ now: CLOSE + 3000, spotFromBar: null, latestPx: 498.75 });
    await h.fn(h.state, "SPY", "2026-12-04", { lastEntryUtc: 1300, forceExitUtc: 1325 }, h.bars);
    check("with no visible bar the latest quote supplies entrySpot",
      h.state.open.SPY.entrySpot === 498.75, h.state.open.SPY.entrySpot, 498.75);
    check("…and the source says so",
      h.state.open.SPY.entrySpotSource === "latest_quote", h.state.open.SPY.entrySpotSource, "latest_quote");
  }
  // (e) a failed option quote retries next cycle instead of being lost
  {
    const h = makeEntry({ now: CLOSE + 3000, option: false });
    const r = await h.fn(h.state, "SPY", "2026-12-04", { lastEntryUtc: 1300, forceExitUtc: 1325 }, h.bars);
    check("no option this cycle ⇒ retry, not a silent drop", r === "retry", r, "retry");
    check("…the pending stays armed", !!h.state.pending.SPY);
    // Guarded: if the pending were dropped, every assertion below must
    // report a clean failure rather than aborting the suite here.
    check("…the attempt is counted",
      (h.state.pending.SPY ?? {}).attempts === 1, (h.state.pending.SPY ?? {}).attempts, 1);
    const d = h.logs.find(l => l.decision === "deferred");
    check("…and a deferral is logged with its reason",
      !!d && /retry_next_cycle/.test(d.reason), d && d.reason, "…retry_next_cycle");
    check("…no position was opened", !h.state.open.SPY);
  }
  // (f) more than one bar late ⇒ refused and recorded
  {
    const h = makeEntry({ now: CLOSE + 5 * 60 * 1000 });   // exactly one bar late
    const r = await h.fn(h.state, "SPY", "2026-12-04", { lastEntryUtc: 1300, forceExitUtc: 1325 }, h.bars);
    check("a full bar late ⇒ the entry is refused", r === "expired", r, "expired");
    check("…no position", !h.state.open.SPY);
    check("…the pending is cleared", !h.state.pending.SPY);
    const rec = h.logs.find(l => l.reason === "entry_window_expired");
    check("…and the refusal is logged with its reason", !!rec, h.logs.map(l => l.reason), "entry_window_expired");
    check("…carrying the lag that caused it", rec && rec.entryLagSec === 300, rec && rec.entryLagSec, 300);
    check("…and the limit it broke", rec && rec.maxBarsLate === 1, rec && rec.maxBarsLate, 1);
  }
  // (g) just inside the window still fills
  {
    const h = makeEntry({ now: CLOSE + 5 * 60 * 1000 - 1000 });
    const r = await h.fn(h.state, "SPY", "2026-12-04", { lastEntryUtc: 1300, forceExitUtc: 1325 }, h.bars);
    check("one second inside the window still fills", r === "entered", r, "entered");
    check("…with the lag recorded as 299s", h.state.open.SPY.entryLagSec === 299, h.state.open.SPY.entryLagSec, 299);
  }
}

// ── 13c) the wiring: the fill cannot be a bar late by construction ────
console.log("\n── 13c) the fill is not bound to the next bar closing ──");
{
  const ps = grab(RE.processSymbol, "processSymbol");
  check("tryPendingEntry is called twice in processSymbol, outside the bar loop",
    (ps.match(/await tryPendingEntry\(/g) || []).length === 2,
    (ps.match(/await tryPendingEntry\(/g) || []).length, 2);
  check("the first call precedes the `if (!fresh.length) return;` early exit",
    ps.indexOf("await tryPendingEntry(") < ps.indexOf("if (!fresh.length) return;"),
    "after the early exit", "before it");
  check("the bar loop no longer fills a pending entry",
    /if \(pend && pend\.kind === "enter_next_open"\) continue;/.test(ps), "still fills in the loop", "skips");
  check("openShadow is gone — nothing can fill from a closed bar any more",
    !/openShadow/.test(SRC), "still present", "removed");
  check("both arming sites stamp nextBarOpenMs",
    (SRC.match(/nextBarOpenMs: openMs/g) || []).length === 2,
    (SRC.match(/nextBarOpenMs: openMs/g) || []).length, 2);
  check("…computed as the signal bar plus exactly one bar",
    (SRC.match(/new Date\(bar\.t\)\.getTime\(\) \+ BAR_MS/g) || []).length === 2,
    (SRC.match(/new Date\(bar\.t\)\.getTime\(\) \+ BAR_MS/g) || []).length, 2);
  check("the retest path and the near path share the same entry mechanism",
    /via: "retest"/.test(SRC) && /via: "near"/.test(SRC)
    && (SRC.match(/kind: "enter_next_open"/g) || []).length === 2);
  check("one bar is the stated lateness limit", /const ENTRY_MAX_BARS_LATE = 1;/.test(SRC));
  check("BAR_MS is five minutes", /const BAR_MS = 5 \* 60 \* 1000;/.test(SRC));
  check("the bar-completion filter uses BAR_MS, not a second literal",
    /nowMs >= t \+ BAR_MS/.test(ps), "duplicated literal", "shared constant");
  check("the latest-price helper is a GET on the quotes endpoint",
    /async function getLatestStockPrice\(symbol\) \{/.test(SRC)
    && /DATA_BASE\}\/stocks\/\$\{symbol\}\/quotes\/latest/.test(SRC));
}

console.log("\n── 14) pricing discipline and market context ──");
check("the exit records a price only when both sides are real",
  /const bothReal = !!legs && Number\.isFinite\(pos\.entryMid\) && pos\.entryMid > 0;/.test(SRC),
  "changed", "all-or-nothing");
check("…and nulls every price field otherwise",
  /pctAtMid = bothReal \? [^:]+: null;/.test(SRC) && /pnlAtMid = bothReal \? [^:]+: null;/.test(SRC));
check("…and says why it could not be priced", /pricedReason: bothReal \? null :/.test(SRC));
check("both legs AND the mid are recorded at entry and at exit",
  /entryBid: pos\.entryBid, entryAsk: pos\.entryAsk, entryMid: pos\.entryMid/.test(SRC)
  && /exitBid: legs\?\.bid \?\? null, exitAsk: legs\?\.ask \?\? null, exitMid: legs\?\.mid \?\? null/.test(SRC));
check("the quote is rejected unless both legs are finite and the ask is positive",
  /if \(!q \|\| !Number\.isFinite\(q\.ap\) \|\| !Number\.isFinite\(q\.bp\) \|\| q\.ap <= 0\) return null;/.test(SRC));
check("market context covers SPY and QQQ only", /for \(const sym of \["SPY", "QQQ"\]\)/.test(SRC));
check("it records open, close, high, low and the return",
  /open, close, high: hl\.high, low: hl\.low, bars: rth\.length,/.test(SRC) && /retPct:/.test(SRC));
check("it uses the regular session only",
  /x\.ny\.min >= NY_RTH_OPEN && x\.ny\.min < NY_RTH_CLOSE/.test(grab(/async function logMarketContext[\s\S]*?\n\}/, "ctx")));
check("it is written once per day", /if \(state\.contextLoggedFor === today\) return;/.test(SRC));
check("it goes to its own file, not the shadow log",
  /appendFileSync\(CONTEXT_FILE/.test(SRC));
check("it is declared independent of every decision",
  /Independent of every decision above/.test(SRC));

// ── 15) the process contract, executed for real ───────────────────────
console.log("\n── 15) running the module (no network, no credentials) ──");
{
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "shadowb-"));
  const run = env => {
    fs.copyFileSync("shadow_b.js", path.join(TMP, "shadow_b.js"));
    // spawnSync, not execFileSync: the module reports refusals on
    // stderr, which execFileSync discards when the exit code is 0 — and
    // "exits 0 having refused" is exactly the contract under test.
    const r = spawnSync("node", ["shadow_b.js"], {
      cwd: TMP, encoding: "utf8",
      env: { PATH: process.env.PATH, TZ: "UTC", ...env },
    });
    return {
      code: r.status ?? 1,
      out: `${r.stdout || ""}${r.stderr || ""}`,
      files: fs.readdirSync(TMP).sort(),
    };
  };
  const off = run({});
  check("disabled: exits 0", off.code === 0, off.code, 0);
  check("disabled: creates no file at all",
    off.files.join(",") === "shadow_b.js", off.files, ["shadow_b.js"]);
  check("disabled: prints nothing at all", off.out.trim() === "", off.out, "");

  const noCreds = run({ SHADOW_B_ENABLED: "true" });
  check("enabled without credentials: still exits 0", noCreds.code === 0, noCreds.code, 0);
  check("enabled without credentials: writes no file",
    noCreds.files.join(",") === "shadow_b.js", noCreds.files, ["shadow_b.js"]);
  check("enabled without credentials: says why and stops",
    /no market-data credentials/.test(noCreds.out), noCreds.out.slice(0, 120), "a credentials warning");

  const notTrue = run({ SHADOW_B_ENABLED: "1" });
  check("SHADOW_B_ENABLED=\"1\" does NOT enable it (exact string only)",
    notTrue.code === 0 && notTrue.files.join(",") === "shadow_b.js", notTrue.files, ["shadow_b.js"]);
  fs.rmSync(TMP, { recursive: true, force: true });
}

// ── 16) scope ─────────────────────────────────────────────────────────
console.log("\n── 16) scope ──");
{
  // The files this branch's OWN commits changed, from the point where it
  // diverged from main. Diffing against origin/main's tip breaks the
  // moment the runner pushes a state commit: those commits live on main
  // and not here, so every state file they touch would read as "changed
  // by us". --no-merges also means merging origin/main into this branch
  // contributes nothing, so this keeps passing however far main moves.
  const MERGE_BASE = execFileSync("git", ["merge-base", "HEAD", "origin/main"],
    { encoding: "utf8" }).trim();
  const changed = [...new Set(
    execFileSync("git", ["log", "--no-merges", "--name-only", "--pretty=format:",
      `${MERGE_BASE}..HEAD`], { encoding: "utf8", maxBuffer: 1 << 28 })
      .split("\n").map(s => s.trim()).filter(Boolean))].sort();
  // runner.js's own STATE_FILES, read out of runner.js so the list cannot
  // drift, plus a shape rule for a state or log file added later without
  // this suite being updated.
  const STATE_SET = new Set(
    ((RUNNER.match(/const STATE_FILES = \[[\s\S]*?\n\];/) || [""])[0]
      .match(/"([^"]+)"/g) || []).map(s => s.slice(1, -1)));
  const isRunnerState = f => STATE_SET.has(f)
    || /^(state_|outcomes_|signals_|daypeak_|market_context|report_state|strategy_)[\w-]*\.(json|jsonl)$/.test(f);

  // scan_lab.js is the one production file this branch touches: LAB now
  // judges a bar closed by the clock. The suites below pinned scan_lab.js
  // or lifted scanEntry and had to be narrowed or given the new
  // collaborator on this same branch, which is test-only work.
  const allowed = new Set(["scan_lab.js", "test_lab_closed_bar.mjs", "test_shadow_b.mjs"]);
  const narrowed = new Set(["test_effective_pnl.mjs", "test_entry_fill.mjs",
    "test_signal_shadow.mjs"]);
  const stray = changed.filter(f => !allowed.has(f) && !narrowed.has(f) && !isRunnerState(f));
  check("no production file but scan_lab.js changed", stray.length === 0, stray, []);
  check("the only other files touched are the narrowed scan_lab.js pins",
    changed.filter(f => !allowed.has(f) && !isRunnerState(f)).every(f => narrowed.has(f)),
    changed.filter(f => !allowed.has(f) && !narrowed.has(f) && !isRunnerState(f)), []);
  check("the branch's own commits touched no state or outcomes file",
    !changed.some(isRunnerState), changed.filter(isRunnerState), []);
  // Once the branch has LANDED on main the merge-base is the merge itself
  // and `changed` is empty: no branch left to measure. The post-merge
  // state, not a failure.
  const landed = changed.length === 0;
  check("the scope is measured from the branch's own commits, not from main's tip",
    landed || changed.every(f => allowed.has(f) || narrowed.has(f) || isRunnerState(f)),
    changed, landed ? "merged — nothing left to measure" : "only this branch's files");
  check("the runner-pushed set was read from runner.js, not hardcoded",
    STATE_SET.size >= 10 && STATE_SET.has("signals_lab.jsonl") && STATE_SET.has("state_lab.json"),
    [...STATE_SET], "runner.js's STATE_FILES");
}

console.log("\n════════════════════════════════════════════════════════════");
console.log(` passed ${pass} | failed ${fail}`);
console.log("════════════════════════════════════════════════════════════\n");
process.exit(fail ? 1 : 0);
