#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_report_shadow_b.mjs — the Strategy B shadow section of the daily
// report.
//
// No network, no credentials, no Telegram. The functions are lifted out of
// daily_report.js BY TEXT and run against small synthetic logs written
// into a temp directory, with fs stubbed so the section reads those files
// instead of the repository's. grab() throws when a regex stops matching,
// so a drifting source fails loudly rather than passing vacuously.
//
// The point of this suite is that a shadow EXPERIMENT must never be able
// to cost the owner the day's real report: a missing log, an empty log, a
// corrupt line, an unpriced trade and a message near Telegram's limit are
// all tested as first-class cases, not as afterthoughts.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE_SHA = execFileSync("git", ["rev-parse", "origin/main"], { encoding: "utf8" }).trim();
const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("daily_report.js", "utf8"));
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
    console.log(`      got:  ${typeof got === "string" ? JSON.stringify(got) : JSON.stringify(got)}`);
    console.log(`      want: ${typeof want === "string" ? JSON.stringify(want) : JSON.stringify(want)}`);
  }
};

const RE = {
  consts: /\/\/ ─── STRATEGY B SHADOW — REPORTING ONLY[\s\S]*?const SHADOW_SIGNAL_SEQS = new Set\(\[[^\]]*\]\);/,
  chicagoDay: /function chicagoDay\(d = new Date\(\)\) \{[\s\S]*?\n\}/,
  readLog: /function readShadowLog\(path\) \{[\s\S]*?\n\}/,
  stats: /function shadowBStats\(rows, today\) \{[\s\S]*?\n\}/,
  pctStr: /\/\/ Option percentages move[\s\S]*?const pctStr2 = [^\n]+;/,
  marketLine: /function shadowMarketLine\(today\) \{[\s\S]*?\n\}/,
  section: /function buildShadowBSection\(msgSoFar, today\) \{[\s\S]*?\n\}/,
  fit: /function fitShadow\(msgSoFar, full, compact, minimal\) \{[\s\S]*?\n\}/,
};

// ── the harness ───────────────────────────────────────────────────────
// A real temp directory holds the synthetic logs; fs.readFileSync is
// redirected into it so the lifted code reads them by their own constant
// names. Everything else about the lifted code is the shipped text.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "repshadow-"));
function makeApi() {
  const fsStub = {
    readFileSync: (p, enc) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(TMP, p), enc),
  };
  const logs = [];
  const api = new Function("fs", "console", `
    ${grab(RE.consts, "consts")}
    ${grab(RE.chicagoDay, "chicagoDay")}
    ${grab(RE.readLog, "readLog")}
    ${grab(RE.stats, "stats")}
    ${grab(RE.pctStr, "pctStr")}
    ${grab(RE.marketLine, "marketLine")}
    ${grab(RE.fit, "fit")}
    ${grab(RE.section, "section")}
    return { chicagoDay, readShadowLog, shadowBStats, shadowMarketLine,
             buildShadowBSection, fitShadow, pctStr, pctStr2,
             C: { SHADOW_B_LOG, SHADOW_CTX_LOG, TG_LIMIT, TG_MARGIN,
                  SHADOW_MIN_DAYS, SHADOW_SIGNAL_SEQS } };
  `)(fsStub, { log() {}, error: m => logs.push(String(m)), warn() {} });
  api._logs = logs;
  return api;
}
const write = (name, lines) => fs.writeFileSync(path.join(TMP, name),
  Array.isArray(lines) ? lines.map(l => typeof l === "string" ? l : JSON.stringify(l)).join("\n") + "\n" : lines);
const rm = name => { try { fs.rmSync(path.join(TMP, name)); } catch {} };

// Guarded read: a reader that throws must surface as failed assertions,
// not as an aborted suite. Used everywhere instead of calling
// readShadowLog directly.
const safeRead = (a, f) => {
  try { return a.readShadowLog(f); }
  catch (e) { return { rows: [], bad: -1, missing: false, threw: e.message }; }
};

// Record builders matching the REAL shapes shadow_b.js writes (read from
// closeShadow and the signal call sites — not guessed).
const exitRec = (day, symbol, pctAtMid, { priced = null } = {}) => ({
  type: "exit", day, symbol, barTime: `${day}T20:00:00Z`, seq: "exit_ladder_stop",
  direction: "CALL", levelKey: "or15h", level: 500, via: "near",
  entryBarTime: `${day}T19:00:00Z`, entrySpot: 500.1,
  optionSymbol: "X", strike: 500, expiry: day,
  entryBid: 1.0, entryAsk: 1.2, entryMid: 1.1,
  exitBid: 1.1, exitAsk: 1.3, exitMid: 1.2,
  priced: priced === null ? pctAtMid !== null : priced,
  pricedReason: pctAtMid === null ? "no_exit_quote" : null,
  exitReason: "ladder_stop", stopPctAtExit: 5, peakPct: 12, lastPct: 6,
  pctAtMid, pnlAtMid: pctAtMid === null ? null : 10,
  barCloseAtExit: 501, optionSamples: 3, qty: 1, requestCount: 7,
});
const sigRec = (day, symbol, barTime, seq = "near") => ({
  type: "signal", day, symbol, barTime, seq,
  direction: "CALL", levelKey: "or15h", level: 500,
  decision: seq === "far" ? "armed_retest" : "armed_entry", reason: "near_level",
});
const ctxRec = (day, spyRet, qqqRet) => ({
  type: "market_context", schemaVersion: 1, specVersion: "2026-11-30", day,
  feedRequested: "default",
  spy: spyRet === null ? null : { open: 500, close: 502, high: 503, low: 499, bars: 78, retPct: spyRet },
  qqq: qqqRet === null ? null : { open: 400, close: 399, high: 401, low: 398, bars: 78, retPct: qqqRet },
  loggedAt: `${day}T22:00:00Z`,
});

console.log("════════════════════════════════════════════════════════════");
console.log(" test_report_shadow_b — the shadow section of the daily report");
console.log(`  base: ${BASE_SHA.slice(0, 12)}`);
console.log("════════════════════════════════════════════════════════════");

// ── 1) the constants ──────────────────────────────────────────────────
console.log("\n── 1) constants ──");
{
  const api = makeApi();
  check("the log read is shadow_b.jsonl", api.C.SHADOW_B_LOG === "shadow_b.jsonl", api.C.SHADOW_B_LOG, "shadow_b.jsonl");
  check("the context log is market_context.jsonl",
    api.C.SHADOW_CTX_LOG === "market_context.jsonl", api.C.SHADOW_CTX_LOG, "market_context.jsonl");
  check("the Telegram limit is 4096", api.C.TG_LIMIT === 4096, api.C.TG_LIMIT, 4096);
  check("a margin below it is reserved", api.C.TG_MARGIN > 0 && api.C.TG_MARGIN < 1000, api.C.TG_MARGIN, "(0,1000)");
  check("the small-sample threshold is 15 days", api.C.SHADOW_MIN_DAYS === 15, api.C.SHADOW_MIN_DAYS, 15);
  check("the signal sequences are the four level-crossing ones",
    [...api.C.SHADOW_SIGNAL_SEQS].sort().join(",") === "degenerate,far,late,near",
    [...api.C.SHADOW_SIGNAL_SEQS].sort(), ["degenerate", "far", "late", "near"]);
}

// ── 2) a missing log ──────────────────────────────────────────────────
console.log("\n── 2) the log file is missing ──");
{
  rm("shadow_b.jsonl"); rm("market_context.jsonl");
  const api = makeApi();
  const r = safeRead(api, "shadow_b.jsonl");
  check("readShadowLog reports it missing, with no rows",
    r.missing === true && r.rows.length === 0 && r.bad === 0, r, { missing: true, rows: 0, bad: 0 });
  const out = api.buildShadowBSection("", "2026-12-07");
  check("the section is the single no-data line",
    out === "🌓 الاستراتيجية ب (ظل): لا بيانات بعد\n", out, "لا بيانات بعد");
  check("…exactly one line", out.trim().split("\n").length === 1, out.trim().split("\n").length, 1);
  check("…and nothing threw", api._logs.length === 0, api._logs, []);
}

// ── 3) an empty log ───────────────────────────────────────────────────
console.log("\n── 3) the log file is empty ──");
for (const [label, body] of [["zero bytes", ""], ["only newlines", "\n\n\n"], ["only spaces", "   \n  \n"]]) {
  write("shadow_b.jsonl", body);
  const api = makeApi();
  const out = api.buildShadowBSection("", "2026-12-07");
  check(`${label} ⇒ the no-data line`, out === "🌓 الاستراتيجية ب (ظل): لا بيانات بعد\n", out, "لا بيانات بعد");
}

// ── 4) a corrupt line among good ones ─────────────────────────────────
console.log("\n── 4) corrupt lines are skipped, never fatal ──");
{
  write("shadow_b.jsonl", [
    JSON.stringify(exitRec("2026-12-07", "SPY", 10)),
    "{ this is not json",
    JSON.stringify(exitRec("2026-12-07", "QQQ", 20)),
    "[1,2,3]",                                  // valid JSON, wrong shape
    "null",                                     // valid JSON, not an object
    JSON.stringify(exitRec("2026-12-07", "IWM", -6)),
  ].join("\n") + "\n");
  const api = makeApi();
  const r = safeRead(api, "shadow_b.jsonl");
  check("the reader did not throw on a corrupt line", !r.threw, r.threw, "no throw");
  check("the three good records survive", r.rows.length === 3, r.rows.length, 3);
  check("the three bad lines are counted", r.bad === 3, r.bad, 3);
  check("…and the file is not reported missing", r.missing === false);
  const s = api.shadowBStats(r.rows, "2026-12-07");
  check("the arithmetic uses only the good records", s.trades === 3, s.trades, 3);
  check("…mean of +10, +20, -6 is +8.0",
    Math.abs(s.avgPct - 8) < 1e-9, s.avgPct, 8);
  check("…WR is 67% (2 of 3)", s.todayWr === 67, s.todayWr, 67);
  const out = api.buildShadowBSection("", "2026-12-07");
  check("the section names the corrupt lines", /3 سطر تالف/.test(out), out, "3 سطر تالف");
  check("…and still renders the numbers", /متوسط \+8\.0%/.test(out), out, "+8.0%");
}

// ── 5) a trade with a null price is ignored and counted ───────────────
console.log("\n── 5) an unpriced trade is excluded, not zeroed ──");
{
  write("shadow_b.jsonl", [
    exitRec("2026-12-07", "SPY", 10),
    exitRec("2026-12-07", "QQQ", null),            // no exit quote
    exitRec("2026-12-07", "IWM", 20),
    { ...exitRec("2026-12-07", "NVDA", 999), priced: false, pctAtMid: 999 }, // priced:false wins
  ]);
  const api = makeApi();
  const s = api.shadowBStats(safeRead(api, "shadow_b.jsonl").rows, "2026-12-07");
  check("4 trades closed today", s.todayClosed === 4, s.todayClosed, 4);
  check("2 are ignored for want of a real price", s.todayIgnored === 2, s.todayIgnored, 2);
  check("the mean is +15.0 — the unpriced ones are NOT counted as zero",
    Math.abs(s.todayAvgPct - 15) < 1e-9, s.todayAvgPct, 15);
  check("priced:false overrides a present pctAtMid", s.trades === 2, s.trades, 2);
  check("WR is 100% of the two usable", s.todayWr === 100, s.todayWr, 100);
  const out = api.buildShadowBSection("", "2026-12-07");
  check("the section says how many were ignored", /تجاهل 2 بلا سعر/.test(out), out, "تجاهل 2 بلا سعر");
}

// ── 6) a day with no closed trades ────────────────────────────────────
console.log("\n── 6) a day with signals but no closed trades ──");
{
  write("shadow_b.jsonl", [
    sigRec("2026-12-07", "SPY", "2026-12-07T15:30:00Z"),
    sigRec("2026-12-07", "QQQ", "2026-12-07T15:35:00Z", "far"),
    exitRec("2026-12-04", "SPY", 12),              // an earlier day
  ]);
  const api = makeApi();
  const s = api.shadowBStats(safeRead(api, "shadow_b.jsonl").rows, "2026-12-07");
  check("2 signals today", s.signalsToday === 2, s.signalsToday, 2);
  check("0 closed today", s.todayClosed === 0, s.todayClosed, 0);
  check("today's WR and mean are null, not 0", s.todayWr === null && s.todayAvgPct === null,
    { wr: s.todayWr, avg: s.todayAvgPct }, { wr: null, avg: null });
  const out = api.buildShadowBSection("", "2026-12-07");
  check("the today line shows the signals and 0 closed",
    /📡 اليوم: 2 إشارة \| 0 صفقة مغلقة/.test(out), out, "2 إشارة | 0 صفقة مغلقة");
  check("…and reports no WR for a day with nothing priced",
    !/اليوم:[^\n]*WR/.test(out), out, "no WR on the today line");
  check("the cumulative line still shows the earlier day",
    /📈 تراكمي منذ 2026-12-04: 1 يوم \| 1 صفقة/.test(out), out, "1 يوم | 1 صفقة");
}
{
  write("shadow_b.jsonl", [exitRec("2026-12-04", "SPY", 12)]);
  const api = makeApi();
  const out = api.buildShadowBSection("", "2026-12-07");
  check("a day with neither signals nor trades says so plainly",
    /📡 اليوم: لا إشارات ولا صفقات مغلقة/.test(out), out, "لا إشارات ولا صفقات مغلقة");
}

// ── 7) signal counting ────────────────────────────────────────────────
console.log("\n── 7) what counts as a signal ──");
{
  write("shadow_b.jsonl", [
    sigRec("2026-12-07", "SPY", "2026-12-07T15:30:00Z", "near"),
    sigRec("2026-12-07", "SPY", "2026-12-07T15:30:00Z", "near"),   // duplicate
    sigRec("2026-12-07", "QQQ", "2026-12-07T15:35:00Z", "far"),
    sigRec("2026-12-07", "IWM", "2026-12-07T15:40:00Z", "late"),
    sigRec("2026-12-07", "NVDA", "2026-12-07T15:45:00Z", "degenerate"),
    // lifecycle bookkeeping — must NOT be counted as fresh signals
    { ...sigRec("2026-12-07", "TSLA", "2026-12-07T15:50:00Z"), seq: "retest_confirmed" },
    { ...sigRec("2026-12-07", "TSLA", "2026-12-07T15:55:00Z"), seq: "no_option_a1", decision: "deferred" },
    { ...sigRec("2026-12-07", "TSLA", "2026-12-07T16:00:00Z"), seq: "entry_window_expired", decision: "skipped" },
    { ...sigRec("2026-12-07", "TSLA", "2026-12-07T16:05:00Z"), seq: "fill_too_late", decision: "skipped" },
    { ...sigRec("2026-12-07", "TSLA", "2026-12-07T16:10:00Z"), seq: "no_spot_a2", decision: "deferred" },
  ]);
  const api = makeApi();
  const s = api.shadowBStats(safeRead(api, "shadow_b.jsonl").rows, "2026-12-07");
  check("the four level-crossing kinds count, deduplicated by (symbol, bar)",
    s.signalsToday === 4, s.signalsToday, 4);
  check("…so the duplicate near is counted once", s.signalsToday === 4);
  check("…and the five bookkeeping records count for nothing", s.signalsToday === 4);
  check("an entry record is not a signal either", (() => {
    write("shadow_b.jsonl", [{ type: "entry", day: "2026-12-07", symbol: "SPY", seq: "entry", barTime: "x" }]);
    const a2 = makeApi();
    return a2.shadowBStats(safeRead(a2, "shadow_b.jsonl").rows, "2026-12-07").signalsToday === 0;
  })());
}

// ── 8) cumulative across several days ─────────────────────────────────
console.log("\n── 8) cumulative across days ──");
{
  //  day        trades (pctAtMid)            usable
  //  2026-12-01  +10, -4                      2
  //  2026-12-02  null                         0   ← day does NOT count
  //  2026-12-03  +30                          1
  //  2026-12-04  -6, +20, null                2
  //  total usable 5 ; mean = (10-4+30-6+20)/5 = +10.0 ; wins 3 ⇒ WR 60%
  //  days with at least one PRICED trade = 3
  write("shadow_b.jsonl", [
    exitRec("2026-12-01", "SPY", 10), exitRec("2026-12-01", "QQQ", -4),
    exitRec("2026-12-02", "IWM", null),
    exitRec("2026-12-03", "NVDA", 30),
    exitRec("2026-12-04", "TSLA", -6), exitRec("2026-12-04", "AMZN", 20), exitRec("2026-12-04", "SPY", null),
  ]);
  const api = makeApi();
  const s = api.shadowBStats(safeRead(api, "shadow_b.jsonl").rows, "2026-12-04");
  check("5 usable trades", s.trades === 5, s.trades, 5);
  check("3 days — a day whose only trade was unpriced does not count",
    s.days === 3, s.days, 3);
  check("2 ignored in total", s.ignoredAll === 2, s.ignoredAll, 2);
  check("mean +10.0", Math.abs(s.avgPct - 10) < 1e-9, s.avgPct, 10);
  check("WR 60% (3 of 5)", s.wr === 60, s.wr, 60);
  check("the first day is the first PRICED day", s.firstDay === "2026-12-01", s.firstDay, "2026-12-01");
  const out = api.buildShadowBSection("", "2026-12-04");
  check("the cumulative line renders all four figures",
    /📈 تراكمي منذ 2026-12-01: 3 يوم \| 5 صفقة \| WR 60% \| متوسط \+10\.0%/.test(out), out, "3/5/60/+10.0");
}

// ── 9) the small-sample warning ───────────────────────────────────────
console.log("\n── 9) the 15-day rule ──");
{
  const mkDays = n => {
    const rows = [];
    for (let i = 1; i <= n; i++) rows.push(exitRec(`2026-12-${String(i).padStart(2, "0")}`, "SPY", 5));
    return rows;
  };
  for (const [n, wantSmall] of [[1, true], [5, true], [14, true], [15, false], [16, false], [20, false]]) {
    write("shadow_b.jsonl", mkDays(n));
    const api = makeApi();
    const out = api.buildShadowBSection("", `2026-12-${String(n).padStart(2, "0")}`);
    const hasSmall = /🔬 العينة صغيرة/.test(out);
    check(`${n} day(s) ⇒ ${wantSmall ? "small-sample line present" : "no small-sample line"}`,
      hasSmall === wantSmall, hasSmall, wantSmall);
    if (wantSmall) {
      check(`…naming ${n} of 15`, new RegExp(`العينة صغيرة \\(${n} من ١٥ يوماً\\)`).test(out), out, `${n} من ١٥`);
    }
    check(`${n} day(s): the fixed warning is always present`,
      /⚠️ أسعار منتصف بلا انزلاق — لا يُحكم عليها قبل ١٥ يوماً على الأقل/.test(out), out, "the warning");
  }
}

// ── 10) the market-direction line ─────────────────────────────────────
console.log("\n── 10) market direction ──");
{
  write("shadow_b.jsonl", [exitRec("2026-12-07", "SPY", 5)]);
  rm("market_context.jsonl");
  const a1 = makeApi();
  check("no context file ⇒ the line is skipped entirely",
    !/🧭/.test(a1.buildShadowBSection("", "2026-12-07")), "present", "absent");

  write("market_context.jsonl", [ctxRec("2026-12-07", 0.42, -0.15)]);
  const a2 = makeApi();
  const out = a2.buildShadowBSection("", "2026-12-07");
  check("with context ⇒ SPY and QQQ returns are shown",
    /🧭 السوق اليوم: SPY \+0\.42% \| QQQ -0\.15%/.test(out), out, "SPY +0.42% | QQQ -0.15%");

  write("market_context.jsonl", [ctxRec("2026-12-01", 1.0, 1.0)]);
  const a3 = makeApi();
  check("a context line for ANOTHER day is not used",
    !/🧭/.test(a3.buildShadowBSection("", "2026-12-07")), "present", "absent");

  write("market_context.jsonl", [ctxRec("2026-12-07", 0.5, null)]);
  const a4 = makeApi();
  const out4 = a4.buildShadowBSection("", "2026-12-07");
  check("one leg missing ⇒ only the other is shown",
    /🧭 السوق اليوم: SPY \+0\.50%\n/.test(out4) && !/QQQ/.test(out4), out4, "SPY only");

  write("market_context.jsonl", [ctxRec("2026-12-07", null, null)]);
  const a5 = makeApi();
  check("both legs missing ⇒ no line at all",
    !/🧭/.test(a5.buildShadowBSection("", "2026-12-07")), "present", "absent");

  write("market_context.jsonl", "{ broken\n" + JSON.stringify(ctxRec("2026-12-07", 0.3, 0.2)) + "\n");
  const a6 = makeApi();
  check("a corrupt context line is skipped, the good one still read",
    /🧭 السوق اليوم: SPY \+0\.30% \| QQQ \+0\.20%/.test(a6.buildShadowBSection("", "2026-12-07")));
  rm("market_context.jsonl");
}

// ── 11) seven lines at most ───────────────────────────────────────────
console.log("\n── 11) the section never exceeds 7 lines ──");
{
  // Everything on at once: signals, trades, ignored, market line, warning,
  // small sample AND corrupt lines.
  const rows = [exitRec("2026-12-07", "SPY", 10), exitRec("2026-12-07", "QQQ", null),
                sigRec("2026-12-07", "IWM", "2026-12-07T15:30:00Z")];
  write("shadow_b.jsonl", rows.map(r => JSON.stringify(r)).join("\n") + "\nBROKEN\n");
  write("market_context.jsonl", [ctxRec("2026-12-07", 0.42, -0.15)]);
  const api = makeApi();
  const out = api.buildShadowBSection("", "2026-12-07");
  const lines = out.split("\n").filter(l => l.length);
  check(`every element present ⇒ ${lines.length} lines, at most 7`, lines.length <= 7, lines.length, "<= 7");
  for (const frag of ["🌓", "📡", "📈", "🧭", "⚠️", "🔬", "🧾"]) {
    check(`…the ${frag} line is there`, out.includes(frag), out, frag);
  }
  check("that is all seven, so the cap is exactly met", lines.length === 7, lines.length, 7);
  rm("market_context.jsonl");
}

// ── 12) the Telegram length guard ─────────────────────────────────────
console.log("\n── 12) the message stays under 4096 ──");
{
  write("shadow_b.jsonl", [exitRec("2026-12-07", "SPY", 10), exitRec("2026-12-07", "QQQ", -4)]);
  const api = makeApi();
  const L = api.C.TG_LIMIT, M = api.C.TG_MARGIN;

  const roomy = api.buildShadowBSection("x".repeat(1000), "2026-12-07");
  check("plenty of room ⇒ the full section", /🌓 <b>/.test(roomy) && /📈/.test(roomy), roomy.slice(0, 40), "full");

  // Squeeze until only the compact variant fits.
  const full = roomy;
  const tight = api.buildShadowBSection("x".repeat(L - M - full.length + 20), "2026-12-07");
  check("a little too tight ⇒ a shorter variant, not the full one",
    tight.length < full.length, { tight: tight.length, full: full.length }, "tight < full");
  check("…and it still carries the warning", /⚠️/.test(tight) || tight.includes("ظل ب"), tight, "warning or minimal");

  const verytight = api.buildShadowBSection("x".repeat(L - M - 90), "2026-12-07");
  check("very tight ⇒ the one-line minimal variant",
    verytight.split("\n").filter(Boolean).length === 1, verytight, "one line");

  const none = api.buildShadowBSection("x".repeat(L - M + 1), "2026-12-07");
  check("no room at all ⇒ the section is dropped entirely",
    none === "", none, "");

  // The invariant that matters: whatever the prefix, the total never
  // crosses the limit. Swept across the whole boundary region.
  // Only prefixes that are themselves within the budget are meaningful:
  // a prefix already over 4096 is a report that was too long before the
  // shadow section existed, which this section cannot fix (and it
  // correctly contributes nothing there).
  let worst = 0, bad = null, probed = 0;
  for (let n = 0; n <= L - M; n += 7) {
    const prefix = "x".repeat(n);
    const total = prefix.length + api.buildShadowBSection(prefix, "2026-12-07").length;
    probed++;
    if (total > worst) worst = total;
    if (total > L) { bad = { prefix: n, total }; break; }
  }
  check(`for all ${probed} prefixes inside the budget, prefix + section never exceeds 4096`,
    bad === null, bad, null);
  check(`…and the worst such total is ${worst}, at or under the limit`,
    worst <= L, worst, "<= 4096");
  check("a prefix already over the limit gets no section at all",
    api.buildShadowBSection("x".repeat(L + 1), "2026-12-07") === "", "a section", "");
  // And the real worst case: the no-data line must also fit.
  rm("shadow_b.jsonl");
  const a2 = makeApi();
  check("the no-data line is itself subject to the guard",
    a2.buildShadowBSection("x".repeat(L), "2026-12-07") === "", "not guarded", "");
}

// ── 12b) the measured worst case on real history ──────────────────────
// Measured on 2026-12-05 by rendering the real daily_report.js offline
// for all 70 days present in the outcomes logs, with Telegram and the
// broker call stubbed: the longest report is 2026-11-05 — the 36-trade
// day — at 3377 characters INCLUDING the one-line no-data shadow line.
// This pins the headroom so a future section that grows cannot quietly
// eat it; the guard in fitShadow is the backstop if the REPORT grows.
console.log("\n── 12b) headroom against the measured worst real day ──");
{
  const MEASURED_WORST_REPORT = 3377;   // 2026-11-05, measured offline
  const api = makeApi();
  // A section carrying every line with the widest plausible numbers.
  const rows = [];
  for (let i = 0; i < 40; i++) {
    rows.push({ type: "signal", day: "2026-12-07", symbol: "NVDA",
      barTime: `2026-12-07T15:${String(i % 60).padStart(2, "0")}:00Z`, seq: "near" });
  }
  for (let d = 1; d <= 40; d++) {
    rows.push(exitRec(`2026-11-${String(d % 30 + 1).padStart(2, "0")}`, "SPY", -123.456));
  }
  for (let k = 0; k < 12; k++) rows.push(exitRec("2026-12-07", "SPY", -199.9));
  for (let k = 0; k < 4; k++) rows.push(exitRec("2026-12-07", "SPY", null));
  write("shadow_b.jsonl", rows.map(r => JSON.stringify(r)).join("\n") + "\nCORRUPT\nALSO CORRUPT\n");
  write("market_context.jsonl", [ctxRec("2026-12-07", -12.345, -12.345)]);
  const section = api.buildShadowBSection("", "2026-12-07");
  check(`the widest section is ${section.length} chars`, section.length > 0);
  check("…and is still at most 7 lines",
    section.split("\n").filter(Boolean).length <= 7, section.split("\n").filter(Boolean).length, "<= 7");
  const total = MEASURED_WORST_REPORT + section.length;
  check(`worst real report (${MEASURED_WORST_REPORT}) + widest section = ${total}, under 4096`,
    total < api.C.TG_LIMIT, total, "< 4096");
  check("…with the margin still unspent",
    total < api.C.TG_LIMIT - api.C.TG_MARGIN, total, `< ${api.C.TG_LIMIT - api.C.TG_MARGIN}`);
  check("…leaving at least 300 characters of headroom",
    api.C.TG_LIMIT - total >= 300, api.C.TG_LIMIT - total, ">= 300");
  rm("market_context.jsonl");
}

// ── 13) the day is the Chicago date ───────────────────────────────────
console.log("\n── 13) the report day ──");
{
  const api = makeApi();
  check("chicagoDay returns an ISO date", /^\d{4}-\d{2}-\d{2}$/.test(api.chicagoDay()), api.chicagoDay(), "YYYY-MM-DD");
  // 2026-12-08T02:30:00Z is 2026-12-07 20:30 in Chicago (CST) — the UTC
  // date has rolled over, the trading day has not.
  check("after 18:00 Chicago the UTC date has rolled but the Chicago date has not",
    api.chicagoDay(new Date("2026-12-08T02:30:00Z")) === "2026-12-07",
    api.chicagoDay(new Date("2026-12-08T02:30:00Z")), "2026-12-07");
  // Inside the report window (15:35-16:00 Chicago = 21:35-22:00 UTC) the
  // two agree, which is why matching shadow_b.js's UTC `day` works.
  check("inside the report window the Chicago and UTC dates agree",
    api.chicagoDay(new Date("2026-12-07T21:40:00Z")) === "2026-12-07"
    && new Date("2026-12-07T21:40:00Z").toISOString().slice(0, 10) === "2026-12-07");
  check("the section is called with the Chicago day in daily_report.js",
    /buildShadowBSection\(msg, chicagoDay\(\) \|\| today\)/.test(SRC), "not wired", "wired");
}

// ── 14) the section cannot break the report ───────────────────────────
console.log("\n── 14) it never throws ──");
{
  write("shadow_b.jsonl", [exitRec("2026-12-07", "SPY", 10)]);
  const api = makeApi();
  for (const [label, day] of [["null", null], ["undefined", undefined], ["a number", 7], ["an object", {}]]) {
    let threw = null, out = null;
    try { out = api.buildShadowBSection("", day); } catch (e) { threw = e; }
    check(`a ${label} day does not throw`, threw === null, threw && threw.message, "no throw");
    check(`…and still returns a string`, typeof out === "string", typeof out, "string");
  }
  // Hostile rows
  write("shadow_b.jsonl", [
    "7", '"a string"', "true",
    JSON.stringify({ type: "exit" }),
    JSON.stringify({ type: "exit", day: null, priced: true, pctAtMid: "x" }),
    JSON.stringify({ type: "exit", day: "2026-12-07", priced: true, pctAtMid: Infinity }),
    JSON.stringify({ type: "signal", day: "2026-12-07" }),
  ].join("\n") + "\n");
  const a2 = makeApi();
  let threw = null, out = null;
  try { out = a2.buildShadowBSection("", "2026-12-07"); } catch (e) { threw = e; }
  check("hostile rows do not throw", threw === null, threw && threw.message, "no throw");
  check("…a non-finite pctAtMid is excluded", typeof out === "string" && !/Infinity/.test(out), out, "no Infinity");
  check("the whole body is wrapped in try/catch",
    /function buildShadowBSection\(msgSoFar, today\) \{\n  try \{/.test(SRC), "unwrapped", "wrapped");
  check("…and the catch returns the empty string, never rethrows",
    /catch \(e\) \{\n    console\.error\("\[daily_report\] shadow B section failed:[\s\S]{0,40}return "";/.test(SRC),
    "rethrows", "returns \"\"");
}

// ── 15) scope: the report is otherwise untouched ──────────────────────
console.log(`\n── 15) scope vs ${BASE_SHA.slice(0, 8)} ──`);
{
  const base = showAt(BASE_SHA, "daily_report.js");
  for (const [label, re] of [
    ["stats()", /function stats\(rows\) \{[\s\S]*?\n\}/],
    ["groupBy()", /function groupBy\([\s\S]*?\n\}/],
    ["fillLine()", /function fillLine\(rows\) \{[\s\S]*?\n\}/],
    ["pctLine()", /function pctLine\(rows, portfolioValue\) \{[\s\S]*?\n\}/],
    ["cumulative()", /function cumulative\(rows, val\) \{[\s\S]*?\n\}/],
    ["equityGuardLine()", /function equityGuardLine\(stateFile\) \{[\s\S]*?\n\}/],
    ["buildBotSection()", /function buildBotSection\([\s\S]*?\n\}/],
    ["wvadPortfolioValue()", /async function wvadPortfolioValue\(\) \{[\s\S]*?\n\}/],
  ]) {
    check(`${label} byte-identical`, grab(re, label) === grab(re, `${label}@base`, base), "changed", "identical");
  }
  check("the shadow section is appended AFTER the WVAD section",
    SRC.indexOf('buildBotSection("WVAD (SPY/QQQ)"') < SRC.indexOf("buildShadowBSection(msg,"),
    "before WVAD", "after WVAD");
  check("…and before the message is sent",
    SRC.indexOf("buildShadowBSection(msg,") < SRC.indexOf("const result = await tg(msg)"),
    "after send", "before send");
  check("daily_report.js still writes exactly one file, report_state.json",
    (SRC.match(/writeFileSync\(/g) || []).length === 1 && /writeFileSync\("report_state\.json"/.test(SRC),
    (SRC.match(/writeFileSync\(/g) || []).length, 1);
  check("it never appends to anything", !/appendFileSync/.test(SRC), "appends", "read-only");
  check("neither shadow log is ever written by the report",
    !/writeFileSync\(\s*SHADOW_B_LOG|writeFileSync\(\s*SHADOW_CTX_LOG|writeFileSync\(\s*"shadow_b|writeFileSync\(\s*"market_context/.test(SRC),
    "written", "read-only");
  for (const f of ["scan_lab.js", "scan_v21.js", "scan_wvad.js", "runner.js", "shadow_b.js"]) {
    check(`${f} byte-identical`, lf(fs.readFileSync(f, "utf8")) === showAt(BASE_SHA, f), "changed", "identical");
  }
  const changed = execFileSync("git", ["diff", "--name-only", BASE_SHA], { encoding: "utf8" })
    .split("\n").filter(Boolean);
  // daily_report.js is the one production file this branch touches. The
  // two suites below pinned daily_report.js byte-identical and had to be
  // narrowed on this same branch, which is a test-only change.
  const allowed = new Set(["daily_report.js", "test_report_shadow_b.mjs"]);
  const narrowed = new Set(["test_combo_replay.mjs", "test_shadow_b.mjs"]);
  const stray = changed.filter(f => !allowed.has(f) && !narrowed.has(f));
  check("no production file but daily_report.js changed", stray.length === 0, stray, []);
  check("the only other files touched are the narrowed daily_report.js pins",
    changed.filter(f => !allowed.has(f)).every(f => narrowed.has(f)),
    changed.filter(f => !allowed.has(f) && !narrowed.has(f)), []);
}

fs.rmSync(TMP, { recursive: true, force: true });

console.log("\n════════════════════════════════════════════════════════════");
console.log(` passed ${pass} | failed ${fail}`);
console.log("════════════════════════════════════════════════════════════\n");
process.exit(fail ? 1 : 0);
