#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_equity_log_only.mjs — LAB's cumulative guard in LOG-ONLY mode.
//
// EQUITY_GUARD_ENFORCE = false turns the -15%-from-peak guard into a
// recorder: it still computes the peak and the threshold and still says
// what it would have done, but it latches no halt, ignores one already
// stored, and never blocks an entry. What this suite holds in place:
//
//   1. the SHIPPED constant is literally false, with no environment
//      variable able to change it — test_equity_guard runs the enforcing
//      path on purpose, so only this check says what actually ships;
//   2. a 15% drawdown does not block, and latches nothing;
//   3. the would-halt event and its Telegram message happen ONCE a day;
//   4. a halt already stored in state does not block;
//   5. the DAILY stops are untouched — STOP_DAY_LOSS (-500),
//      MAX_DAILY_LOSS (1000), the profit floor and every region
//      test_daily_stop pins are byte-identical to origin/main.
//
// The guard is lifted out of scan_lab.js BY TEXT and run over a real
// temp state file, so what is tested is the shipped code. grab() throws
// when a regex stops matching, so a drifting source fails loudly instead
// of passing vacuously.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("scan_lab.js", "utf8"));
const V21 = lf(fs.readFileSync("scan_v21.js", "utf8"));
// origin/main is the right base here, and deliberately not a pinned SHA:
// every region this suite compares must be IDENTICAL to whatever main
// holds, so the comparison has to follow main rather than a frozen point.
// A suite that pinned a SHA would stop noticing a daily-stop change made
// on main after this branch was cut.
const BASE = lf(execFileSync("git", ["show", "origin/main:scan_lab.js"],
  { encoding: "utf8", maxBuffer: 1 << 28 }));

const grab = (text, re, what) => {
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
  // Loose on purpose: pinning `= \w+;` would make an env-var version an
  // EXTRACTION failure, which aborts the suite instead of failing the one
  // check that is about it.
  enforce:    /const EQUITY_GUARD_ENFORCE = [^\n]*;/,
  threshold:  /const EQUITY_DRAWDOWN_HALT = [\d.]+;[^\n]*/,
  botId:      /const EQUITY_BOT_ID        = "[^"]+";/,
  resumeFile: /const EQUITY_RESUME_FILE   = "[^"]+";/,
  signalsFile:/const SIGNALS_FILE          = "[^"]+";/,
  merge:      /function mergeEquityGuard\(a = \{\}, b = \{\}\) \{[\s\S]*?\n\}/,
  saveState:  /function saveState\(s\) \{\n  let out = s;[\s\S]*?\n\}/,
  amend:      /function amendEquityGuard\(state, mutate\) \{[\s\S]*?\n\}/,
  loadResume: /function loadEquityResume\(\) \{[\s\S]*?\n\}/,
  resumeFor:  /function equityResumeFor\(halt, todayUtc\) \{[\s\S]*?\n\}/,
  update:     /async function updateEquityGuard\(state, equityNow\) \{[\s\S]*?\n  return \{ halted: false, unknown: false, peak: g\.peak \};\n\}/,
  // the daily machinery, which must not move
  stopDayLoss:/const STOP_DAY_LOSS        = -?\d+;/,
  maxDaily:   /const MAX_DAILY_LOSS     = \d+;[^\n]*/,
  floor:      /const PROFIT_FLOOR         = \d+;[^\n]*/,
  floorOn:    /const PROFIT_FLOOR_ENABLED = \w+;[^\n]*/,
  pad:        /const STOP_SLIPPAGE_PAD    = [\d.]+;[^\n]*/,
  peakFile:   /const DAYPEAK_FILE         = "[^"]+";/,
  pfFn:       /function profitFloor\([\s\S]*?\n\}/,
  readPk:     /function readDayPeak\([\s\S]*?\n\}/,
  bumpPk:     /function bumpDayPeak\([\s\S]*?\n\}/,
  expiry:     /function optionExpiryISO\([\s\S]*?\n\}/,
  realDay:    /function getTodayRealizedDay\([\s\S]*?\n\}/,
  realPnl:    /function getTodayRealizedPnl\([\s\S]*?\n\}/,
  dayStopBlk: /if \(dayNow\.stopped && state\._dayStoppedAlerted !== today\) \{[\s\S]*?\n  \}/,
  breakerBlk: /if \(dayNow\.net <= -MAX_DAILY_LOSS && state\._lossBreakerAlerted !== today\) \{[\s\S]*?\n  \}/,
  monitorBrk: /if \(getTodayRealizedPnl\(\) <= -MAX_DAILY_LOSS\) \{[\s\S]*?\n  \}/,
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "guardlog-"));
let seq = 0;

// The guard, lifted and run over a real temp state file. `enforce`
// defaults to the SHIPPED constant — these tests exercise what ships,
// not a value the harness invented.
function makeGuard({ today = "2026-12-20", tgResult = 777, enforce = null } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, `g${seq++}-`));
  const statePath = path.join(dir, "state_lab.json");
  const signalsPath = path.join(dir, "signals_lab.jsonl");
  const resumePath = path.join(dir, "equity_guard_resume.json");
  const tgCalls = [];
  const fsStub = {
    readFileSync: (p, enc) => fs.readFileSync(
      p === "state_lab.json" ? statePath
      : p === "equity_guard_resume.json" ? resumePath
      : p === "signals_lab.jsonl" ? signalsPath : p, enc),
    writeFileSync: (p, d) => fs.writeFileSync(p === "state_lab.json" ? statePath : p, d),
    appendFileSync: (p, d) => fs.appendFileSync(p === "signals_lab.jsonl" ? signalsPath : p, d),
  };
  const body =
      // A non-literal value (an env var) cannot be lifted into the
      // harness safely, so it is coerced to its boolean truth here and
      // the source-level checks in section 1 are what catch it.
      (enforce === null
        ? `const EQUITY_GUARD_ENFORCE = ${/= true;/.test(grab(SRC, RE.enforce, "enforce"))};\n`
        : `const EQUITY_GUARD_ENFORCE = ${enforce};\n`)
    + `${grab(SRC, RE.threshold, "threshold")}\n`
    + `${grab(SRC, RE.botId, "botId")}\n`
    + `${grab(SRC, RE.resumeFile, "resumeFile")}\n`
    + `${grab(SRC, RE.signalsFile, "signalsFile")}\n`
    + `const STOP_DAY_LOSS = ${grab(SRC, RE.stopDayLoss, "stopDayLoss").match(/-?\d+/)[0]};\n`
    + `function loadState() { try { return JSON.parse(fs.readFileSync("state_lab.json", "utf8")); } catch { return {}; } }\n`
    + `${grab(SRC, RE.saveState, "saveState")}\n`
    + `function getToday() { return today; }\n`
    + `async function tg(text) { tgCalls.push(text); return tgResult; }\n`
    + `${grab(SRC, RE.merge, "merge")}\n`
    + `${grab(SRC, RE.amend, "amend")}\n`
    + `${grab(SRC, RE.loadResume, "loadResume")}\n`
    + `${grab(SRC, RE.resumeFor, "resumeFor")}\n`
    + `${grab(SRC, RE.update, "update")}\n`
    + `return { updateEquityGuard, EQUITY_GUARD_ENFORCE, EQUITY_DRAWDOWN_HALT };`;
  const api = new Function("fs", "today", "tgCalls", "tgResult", "console", body)(
    fsStub, today, tgCalls, tgResult, { log: () => {}, error: () => {} });
  return {
    ...api, tgCalls, dir,
    writeState: o => fs.writeFileSync(statePath, JSON.stringify(o)),
    readState: () => JSON.parse(fs.readFileSync(statePath, "utf8")),
    writeResume: o => fs.writeFileSync(resumePath, JSON.stringify(o)),
    events: () => { try {
      return fs.readFileSync(signalsPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
    } catch { return []; } },
  };
}

// A guard that THREW is a regression, not a crash that skips the rest.
const safe = async (g, state, equity) => {
  try { return await g.updateEquityGuard(state, equity); }
  catch (e) { return { __threw: String(e && e.message), halted: null, unknown: null, peak: null }; }
};

console.log("════════════════════════════════════════════════════════════");
console.log(" test_equity_log_only — the cumulative guard records, never blocks");
console.log("════════════════════════════════════════════════════════════");

// ── 1) THE SHIPPED CONSTANT ─────────────────────────────────────────
console.log("\n── 1) the constant that ships ──");
{
  check("EQUITY_GUARD_ENFORCE exists in scan_lab.js",
    RE.enforce.test(SRC), "absent", "present");
  check("…and it ships as FALSE",
    /const EQUITY_GUARD_ENFORCE = false;/.test(SRC),
    grab(SRC, RE.enforce, "enforce"), "false");
  // test_equity_guard forces it true to keep testing the enforcing path,
  // so this is the only check in the repo that says what really ships.
  check("the harness reads the SHIPPED value by default, not an invented one",
    makeGuard().EQUITY_GUARD_ENFORCE === false,
    makeGuard().EQUITY_GUARD_ENFORCE, false);
  check("…and the shipped line is a plain literal, not an expression",
    /const EQUITY_GUARD_ENFORCE = (true|false);/.test(SRC),
    grab(SRC, RE.enforce, "enforce"), "a literal");
  check("NO environment variable can change it",
    !/EQUITY_GUARD_ENFORCE[^\n]*process\.env/.test(SRC)
    && !/process\.env[^\n]*EQUITY_GUARD_ENFORCE/.test(SRC),
    "an env var reaches it", "a hand-set constant only");
  check("the threshold itself is untouched at 0.15",
    /const EQUITY_DRAWDOWN_HALT = 0\.15;/.test(SRC),
    grab(SRC, RE.threshold, "threshold"), "0.15");
  check("v21 did NOT get the constant — this is a LAB-only change",
    !/EQUITY_GUARD_ENFORCE/.test(V21), "v21 has it", "absent from v21");
}

// ── 2) A 15% DRAWDOWN DOES NOT BLOCK ────────────────────────────────
console.log("\n── 2) (أ) a 15% drawdown does not block an entry ──");
{
  // exactly -15.0%: the enforcing rule's halting boundary.
  const g = makeGuard();
  g.writeState({ _equityGuard: { peak: 1000 } });
  const r = await safe(g, {}, 850);
  check("exactly -15.0% returns halted: false",
    r.halted === false, r, { halted: false });
  check("…and unknown stays false — the equity was known",
    r.unknown === false, r.unknown, false);
  check("…and the peak is still reported, unchanged",
    r.peak === 1000, r.peak, 1000);
  check("NO halt was latched into the state",
    g.readState()._equityGuard.halt === undefined,
    g.readState()._equityGuard.halt, "undefined");

  // far below the line, and a second cycle on the same day.
  const g2 = makeGuard();
  g2.writeState({ _equityGuard: { peak: 10000 } });
  const r2 = await safe(g2, {}, 5000);                    // -50%
  check("a -50% drawdown still does not block",
    r2.halted === false, r2, { halted: false });
  check("…and still latches nothing",
    g2.readState()._equityGuard.halt === undefined,
    g2.readState()._equityGuard.halt, "undefined");

  // one cent above the line: unchanged behaviour either way.
  const g3 = makeGuard();
  g3.writeState({ _equityGuard: { peak: 1000 } });
  const r3 = await safe(g3, {}, 850.01);
  check("a cent above the line is not a would-halt at all",
    r3.halted === false && g3.events().length === 0,
    { halted: r3.halted, events: g3.events().length }, "false / 0 events");

  // the peak still climbs, monotonically, exactly as before.
  const g4 = makeGuard();
  g4.writeState({ _equityGuard: { peak: 1000 } });
  await safe(g4, {}, 1500);
  check("the peak still rises on a new high",
    g4.readState()._equityGuard.peak === 1500,
    g4.readState()._equityGuard.peak, 1500);
  await safe(g4, {}, 1200);
  check("…and never falls",
    g4.readState()._equityGuard.peak === 1500,
    g4.readState()._equityGuard.peak, 1500);
}

// ── 3) ONE EVENT AND ONE MESSAGE A DAY ──────────────────────────────
console.log("\n── 3) (ب) would_halt is recorded once a day ──");
{
  const g = makeGuard({ today: "2026-12-20" });
  g.writeState({ _equityGuard: { peak: 8000 } });
  const r = await safe(g, {}, 6500);                      // -18.75%
  check("the drawdown does not block", r.halted === false, r, { halted: false });

  const ev = g.events();
  check("exactly one event was written", ev.length === 1, ev.length, 1);
  const e = ev[0] || {};
  check("…named equity_guard_would_halt",
    e.type === "equity_guard_would_halt", e.type, "equity_guard_would_halt");
  check("…carrying equityNow", e.equityNow === 6500, e.equityNow, 6500);
  check("…carrying the peak", e.peak === 8000, e.peak, 8000);
  check("…carrying the trigger", e.trigger === 6800, e.trigger, 6800);
  check("…and the day it belongs to", e.day === "2026-12-20", e.day, "2026-12-20");
  check("…and it says plainly that nothing was enforced",
    e.enforced === false, e.enforced, false);
  check("…with the drawdown it measured",
    e.pctFromPeak === -18.8, e.pctFromPeak, -18.8);

  check("exactly one Telegram message", g.tgCalls.length === 1, g.tgCalls.length, 1);
  const msg = g.tgCalls[0] || "";
  check("…whose text says it is log-only",
    msg.includes("تسجيل فقط"), msg.slice(0, 40), "تسجيل فقط");
  check("…and that nothing stopped",
    msg.includes("لم يتوقف شيء"), "absent", "لم يتوقف شيء");
  check("…and it does NOT claim entries were blocked",
    !msg.includes("تم إيقاف الدخول الجديد"), "it claims a halt", "no halt claimed");
  check("…and it names the daily stop as still live",
    msg.includes("-500"), "absent", "-500");

  // nine more cycles on the same day
  for (let i = 0; i < 9; i++) await safe(g, g.readState(), 6400);
  check("ten cycles the same day still write ONE event",
    g.events().length === 1, g.events().length, 1);
  check("…and send ONE message",
    g.tgCalls.length === 1, g.tgCalls.length, 1);
  check("…and still never block",
    (await safe(g, g.readState(), 6400)).halted === false, "blocked", "false");
  check("the day marker is what holds it to one",
    g.readState()._equityGuardWouldHaltDay === "2026-12-20",
    g.readState()._equityGuardWouldHaltDay, "2026-12-20");

  // a NEW day reopens it, exactly once again
  const st = g.readState();
  const g2 = makeGuard({ today: "2026-12-21" });
  g2.writeState(st);
  await safe(g2, st, 6400);
  check("a new day records once more", g2.events().length === 1, g2.events().length, 1);
  check("…and moves the marker to that day",
    g2.readState()._equityGuardWouldHaltDay === "2026-12-21",
    g2.readState()._equityGuardWouldHaltDay, "2026-12-21");
}

// ── 4) A STORED HALT DOES NOT BLOCK ─────────────────────────────────
console.log("\n── 4) (ج) a halt already in state is ignored ──");
{
  // the real halt from state_lab.json on main
  const HALT = {
    haltedAt: "2026-12-07T15:05:59.558Z",
    equityAtHalt: 6623.42, peakAtHalt: 7825.76, pctFromPeak: -15.4,
    alertedAt: "2026-12-07T15:05:59.626Z",
  };
  const g = makeGuard();
  g.writeState({ _equityGuard: { rev: 8611, peak: 7825.76, halt: { ...HALT } } });
  const r = await safe(g, { _equityGuard: { rev: 8611, peak: 7825.76, halt: { ...HALT } } }, 6623.42);
  check("a stored halt does NOT block", r.halted === false, r, { halted: false });
  check("…and the halt object is LEFT in state, not deleted",
    g.readState()._equityGuard.halt?.haltedAt === HALT.haltedAt,
    g.readState()._equityGuard.halt, "the 2026-12-07 halt, intact");
  check("…and no resume entry was consumed",
    g.readState()._equityGuard.resumedAt === undefined,
    g.readState()._equityGuard.resumedAt, "undefined");
  check("…and the peak was not reset by a resume",
    g.readState()._equityGuard.peak === 7825.76,
    g.readState()._equityGuard.peak, 7825.76);
  // it is below the threshold too, so it records — once.
  check("…while still recording the would-halt for the day",
    g.events().length === 1 && g.events()[0].type === "equity_guard_would_halt",
    g.events().length, 1);

  // the same state under the ENFORCING path still blocks, so the
  // enforcing behaviour is demonstrably intact and only the flag differs.
  const gEnf = makeGuard({ enforce: true });
  gEnf.writeState({ _equityGuard: { rev: 8611, peak: 7825.76, halt: { ...HALT } } });
  const rEnf = await safe(gEnf, { _equityGuard: { rev: 8611, peak: 7825.76, halt: { ...HALT } } }, 6623.42);
  check("with ENFORCE true the very same state DOES block",
    rEnf.halted === true, rEnf, { halted: true });
  check("…which proves the flag is what changed, not the rule",
    rEnf.halted === true && r.halted === false,
    { enforcing: rEnf.halted, logOnly: r.halted }, "true / false");
}

// ── 5) UNKNOWN EQUITY IS A DIFFERENT GUARD, UNTOUCHED ───────────────
console.log("\n── 5) unknown equity still refuses, for one cycle ──");
{
  // Not part of the -15% guard: it means "I do not know", blocks that
  // cycle only, latches nothing and never touches the peak. Deliberately
  // left exactly as it was.
  for (const bad of [NaN, 0, -1, undefined]) {
    const g = makeGuard();
    g.writeState({ _equityGuard: { peak: 1000 } });
    const r = await safe(g, {}, bad);
    check(`equity ${JSON.stringify(bad)} still returns unknown: true`,
      r.unknown === true && r.halted === false, r, { unknown: true, halted: false });
  }
  const g = makeGuard();
  g.writeState({ _equityGuard: { peak: 1000 } });
  await safe(g, {}, NaN);
  check("…and writes no would-halt event", g.events().length === 0, g.events().length, 0);
  check("…and leaves the peak alone",
    g.readState()._equityGuard.peak === 1000, g.readState()._equityGuard.peak, 1000);
}

// ── 6) THE DAILY STOPS ARE BYTE-IDENTICAL ───────────────────────────
console.log("\n── 6) (د) the daily stops did not move ──");
{
  for (const [label, re] of [
    ["STOP_DAY_LOSS",            RE.stopDayLoss],
    ["MAX_DAILY_LOSS",           RE.maxDaily],
    ["PROFIT_FLOOR",             RE.floor],
    ["PROFIT_FLOOR_ENABLED",     RE.floorOn],
    ["STOP_SLIPPAGE_PAD",        RE.pad],
    ["DAYPEAK_FILE",             RE.peakFile],
    ["profitFloor()",            RE.pfFn],
    ["readDayPeak()",            RE.readPk],
    ["bumpDayPeak()",            RE.bumpPk],
    ["optionExpiryISO()",        RE.expiry],
    ["getTodayRealizedDay()",    RE.realDay],
    ["getTodayRealizedPnl()",    RE.realPnl],
    ["the daily-stop alert block", RE.dayStopBlk],
    ["the MAX_DAILY_LOSS block",   RE.breakerBlk],
    ["the monitor-side breaker",   RE.monitorBrk],
  ]) {
    check(`${label} byte-identical to origin/main`,
      grab(SRC, re, label) === grab(BASE, re, `${label}@main`), "changed", "identical");
  }
  check("STOP_DAY_LOSS is still -500",
    /const STOP_DAY_LOSS        = -500;/.test(SRC),
    grab(SRC, RE.stopDayLoss, "s"), "-500");
  check("MAX_DAILY_LOSS is still 1000",
    /const MAX_DAILY_LOSS     = 1000;/.test(SRC),
    grab(SRC, RE.maxDaily, "m"), "1000");
  // The daily stop is a different mechanism: it reads realized P&L for
  // the day and resumes tomorrow. Nothing in this change reaches it.
  check("the daily stop is driven by STOP_DAY_LOSS and nothing else new",
    /if \(!stopped && net <= STOP_DAY_LOSS\) \{ stopped = true; reason = "loss"; \}/.test(SRC),
    "the daily-stop line changed", "unchanged");
  check("the cumulative guard does not read the daily figures",
    !/getTodayRealizedPnl|getTodayRealizedDay|STOP_DAY_LOSS/
      .test(grab(SRC, RE.update, "update").replace(/`[^`]*`/g, "``")),
    "the guard reaches into the daily stop", "separate");
  check("…and the daily stop does not read the cumulative guard",
    !/EQUITY_GUARD_ENFORCE|_equityGuard/.test(grab(SRC, RE.dayStopBlk, "dayStop")),
    "the daily stop reads the guard", "separate");
}

// ── 7) WHAT THE CHANGE TOUCHED, AND WHAT IT DID NOT ─────────────────
console.log("\n── 7) the change is confined to the cumulative guard ──");
{
  const changed = execFileSync("git", ["diff", "--name-only", "origin/main", "--", "scan_lab.js"],
    { encoding: "utf8" }).trim();
  check("scan_lab.js is the only production file this suite covers",
    changed === "scan_lab.js" || changed === "", changed, "scan_lab.js");
  // Everything in scan_lab.js apart from the guard region must match
  // main. Undo the three additions and the file must be main again.
  const norm = t => t
    // "" not "\n": the match already swallows the blank line that
    // separates the block from what follows, so putting one back would
    // leave two where main has one.
    .replace(/\n\/\/ ── THE CUMULATIVE GUARD IS LOG-ONLY[\s\S]*?\nconst EQUITY_GUARD_ENFORCE = \w+;\n/, "")
    .replace(/\n  \/\/\n  \/\/ In log-only mode[\s\S]*?\n  if \(EQUITY_GUARD_ENFORCE && held\) \{/, "\n  if (held) {")
    .replace(/\n    if \(!EQUITY_GUARD_ENFORCE\) \{[\s\S]*?\n    \}\n    const latched =/, "\n    const latched =");
  check("undoing the three additions gives main back, byte for byte",
    norm(SRC) === BASE, "something else changed too", "identical");
  check("alpaca() is byte-identical — no broker call changed",
    grab(SRC, /async function alpaca\([\s\S]*?\n\}/, "alpaca")
      === grab(BASE, /async function alpaca\([\s\S]*?\n\}/, "alpaca@main"),
    "changed", "identical");
  check("the event goes to the existing signals log — no new file",
    /fs\.appendFileSync\(SIGNALS_FILE, JSON\.stringify\(\{\n *type: "equity_guard_would_halt"/.test(SRC)
    && grab(SRC, RE.signalsFile, "signalsFile") === grab(BASE, RE.signalsFile, "signalsFile@main"),
    "a new file is written", "signals_lab.jsonl");
  check("the day marker is saved BEFORE the send, like the daily-stop alert",
    /state\._equityGuardWouldHaltDay = today;\n *saveState\(state\);/.test(SRC),
    "saved after the send", "saved first");
}

console.log("\n════════════════════════════════════════════════════════════");
console.log(` passed ${pass} | failed ${fail}`);
console.log("════════════════════════════════════════════════════════════\n");
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(fail ? 1 : 0);
