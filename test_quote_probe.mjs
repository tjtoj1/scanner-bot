#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// test_quote_probe.mjs — the SPY quote probe in shadow_b.js.
//
// The probe exists to answer one question with numbers: are the stock and
// option quotes live or delayed, and does this account's plan admit iex /
// sip / indicative / opra? Everything asserted here is in that order of
// importance:
//
//   1. it cannot touch a decision, an entry, an exit, an order or
//      Telegram, and it cannot spend more than its share of the budget;
//   2. it never records a header, a key, or a response body;
//   3. the measurement itself — status, t, ap/bp, age — is right, and an
//      unknown age is null rather than 0.
//
// The probe is lifted out of shadow_b.js BY TEXT and run against a
// stubbed fetch and a frozen clock, so what is tested is the shipped
// code. grab() throws when a regex stops matching, so a drifting source
// fails loudly instead of passing vacuously.
// ════════════════════════════════════════════════════════════════════════

import fs from "node:fs";
import { execFileSync } from "node:child_process";

const lf = s => s.replace(/\r\n/g, "\n");
const SRC = lf(fs.readFileSync("shadow_b.js", "utf8"));
// PINNED, never read from origin/main. §8 compares shadow_b.js against the
// last main that had no probe; once this branch is merged, origin/main IS
// the probe, and a dynamic base would silently compare the change to
// itself — that rot cost us two false passes on test_lab_closed_bar.
// 254049d7 is this branch's parent; its shadow_b.js is byte-identical to
// main's at merge time (verified) and contains no probe.
const BASE_SHA = "254049d792c46119102c355aaec091ea3a87ee2f";
const BASE = lf(execFileSync("git", ["show", `${BASE_SHA}:shadow_b.js`],
  { encoding: "utf8", maxBuffer: 1 << 28 }));
// Code lines only: the probe's own header comment names orders and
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
  probe:  /const PROBE_VERSION {10}= \d+;[\s\S]*?\nfunction probeOccSymbol\(symbol, spot, nyDate\) \{[\s\S]*?\n\}/,
  run:    /async function runQuoteProbe\(state, today, nowNy, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/,
  budget: /const MAX_REQUESTS_PER_RUN = \d+;[\s\S]*?\nasync function getJSON\(url\) \{[\s\S]*?\n\}/,
  // Only the ceilings and budgetLeft are LIFTED: the probe calls
  // fetchWithTimeout directly and getJSON not at all, so the stub below
  // stands in for the fetch and nothing else has to be rewritten.
  budgetOnly: /const MAX_REQUESTS_PER_RUN = \d+;[\s\S]*?\nfunction budgetLeft\(\) \{[\s\S]*?\n\}/,
  rth:    /const NY_RTH_OPEN {8}= 9 \* 60 \+ 30;[^\n]*\n[\s\S]*?const NY_RTH_CLOSE {7}= 16 \* 60;[^\n]*/,
  logRec: /function logRecord\(state, type, body\) \{[\s\S]*?\n\}/,
  seenCap:/const SEEN_CAP = \d+;/,
  fresh:  /function freshState\(day\) \{[\s\S]*?\n\}/,
  main:   /\(async \(\) => \{\n  if \(!ENABLED\) process\.exit\(0\);[\s\S]*$/,
};

const NOW = Date.parse("2026-12-11T18:30:00Z");   // 13:30 NY, mid-session
const NY  = { min: 13 * 60 + 30, date: "2026-12-11" };

// A quote body the stock endpoint would send.
const sQuote = (t, ap = 725.10, bp = 725.08) => JSON.stringify({ quote: { t, ap, bp, as: 1, bs: 1 } });
// …and the option endpoint, which nests by symbol.
const oQuote = (sym, t, ap = 1.22, bp = 1.18) => JSON.stringify({ quotes: { [sym]: { t, ap, bp } } });

// The probe, with fetch stubbed. `plan` is consulted per request: it gets
// the url and returns { status, text } or { throws: "AbortError" }.
function mk(plan) {
  const calls = [];
  const lines = [];
  const fetchStub = async (url, opts) => {
    calls.push({ url, headers: opts && opts.headers });
    const r = plan(url, calls.length - 1);
    if (r && r.throws) { const e = new Error("aborted"); e.name = r.throws; throw e; }
    return { status: r.status, text: async () => r.text };
  };
  const api = new Function("FETCH", "LINES", "fsStub", `
const HEADERS = { "APCA-API-KEY-ID": "SECRET-KEY-ID-VALUE", "APCA-API-SECRET-KEY": "SECRET-SECRET-VALUE" };
const DATA_BASE = "https://data.alpaca.markets/v2";
const warn = () => {};
const SPEC_VERSION = "x", SCHEMA_VERSION = 1, SUGGESTION_VERSION = 1;
const FEED_MODE = "hybrid_iex_signal";   // logRecord stamps it centrally
const LOG_FILE = "shadow_b.jsonl";
const fs = fsStub;
${grab(RE.seenCap, "seenCap")}
${grab(RE.logRec, "logRecord")}
${grab(RE.budgetOnly, "budgetOnly")}
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) { return FETCH(url, options); }
${grab(RE.rth, "rth")}
${grab(RE.probe, "probe")}
${grab(RE.run, "run")}
return { probeGet, probeErrorSlug, probeOccSymbol, runQuoteProbe,
         budget, counts: () => probeRequests,
         C: { PROBE_VERSION, PROBE_MAX_REQUESTS, PROBE_MIN_INTERVAL_MS, PROBE_SYMBOL,
              PROBE_STOCK_FEEDS, PROBE_OPTION_FEEDS, MAX_REQUESTS_PER_RUN } };
`)(fetchStub, lines, { appendFileSync: (_f, l) => lines.push(l) });
  return { ...api, calls, lines, recs: () => lines.map(l => JSON.parse(l)) };
}

// A plan that answers every stock feed and every option feed normally.
const okPlan = (stockT, optT, occHolder) => url => {
  if (url.includes("/stocks/")) return { status: 200, text: sQuote(stockT) };
  const m = /symbols=([A-Z0-9]+)/.exec(url);
  if (m && occHolder) occHolder.occ = m[1];
  return { status: 200, text: oQuote(m ? m[1] : "X", optT) };
};

// A probe that THROWS is itself a regression; it must come out as a
// failed check, not as a crash that skips every later section.
// The sentinel carries the record's full SHAPE with nulls, so a throw
// makes every later check fail on a value instead of throwing again on a
// missing field and aborting the rest of the suite.
const EMPTY_LEG = () => ({ status: null, t: null, ap: null, bp: null, ageSec: null, error: "__threw" });
const safeRun = async (a, ...args) => {
  try { return await a.runQuoteProbe(...args); }
  catch (e) {
    return {
      __threw: String(e && e.message), spot: null, optionSymbol: null,
      stock:  { default: EMPTY_LEG(), iex: EMPTY_LEG(), sip: EMPTY_LEG() },
      option: { default: EMPTY_LEG(), indicative: EMPTY_LEG(), opra: EMPTY_LEG() },
    };
  }
};
// Feed legs, read defensively: a regression that drops a feed leaves the
// leg undefined, and that must fail a check rather than throw.
const leg = (r, side, feed) => (r && r[side] && r[side][feed]) || {};

console.log("════════════════════════════════════════════════════════════");
console.log(" test_quote_probe — is the quote live or delayed?");
console.log(`  base: ${BASE_SHA.slice(0, 12)}`);
console.log("════════════════════════════════════════════════════════════");

// ── 1) IT CANNOT TRADE, AND IT CANNOT SPEND LAB'S BUDGET ─────────────
console.log("\n── 1) isolation: read-only, and inside the shared budget ──");
{
  const probe = grab(RE.probe, "probe") + "\n" + grab(RE.run, "run");
  for (const pat of ["alpaca(", "/orders", "submitOrder", "closePosition",
                     "api.telegram", "sendMessage", "tg("]) {
    check(`the probe never references ${pat}`, !probe.includes(pat), "present", "absent");
  }
  check("no request in the whole file sets an HTTP method, so all are GET",
    !/method\s*:/.test(CODE), "a method is set", "none set");
  check("the probe writes to no file but the shadow log",
    (probe.match(/appendFileSync/g) || []).length === 0
    && /logRecord\(state, "quote_probe", rec\);/.test(probe), "writes elsewhere", "via logRecord only");
  check("the probe touches no state but its own timestamp",
    (probe.match(/state\.[a-zA-Z]+/g) || []).every(s => s === "state.lastProbeMs"),
    [...new Set(probe.match(/state\.[a-zA-Z]+/g) || [])], ["state.lastProbeMs"]);
  check("it reads no level, position, pending or trade state",
    !/state\.levels|state\.open|state\.pending|state\.tradesToday/.test(probe),
    "reads trading state", "clean");
  check("no decision, entry or exit consults the probe",
    !/if \([^\n]*runQuoteProbe|=\s*await runQuoteProbe/.test(CODE), "branched on", "fire and forget");
  check("the probe is the LAST thing main does, after every decision",
    /await runQuoteProbe\(state, today, nowNy\);[\s\S]*?saveState\(state\);/.test(SRC)
    && SRC.indexOf("await runQuoteProbe") > SRC.indexOf("await processSymbol"),
    "runs before decisions", "runs last");
  check("its failure is swallowed, like every other non-fatal path",
    /try \{ await runQuoteProbe\([\s\S]*?catch \(e\) \{ warn\(`quote probe failed \(non-fatal\)/.test(SRC),
    "unguarded", "guarded");

  // The budget: its own ceiling of 6, AND charged to the shared one.
  const a = mk(() => ({ status: 200, text: sQuote("2026-12-11T18:29:59Z") }));
  check("its own ceiling is 6 requests per run", a.C.PROBE_MAX_REQUESTS === 6, a.C.PROBE_MAX_REQUESTS, 6);
  check("the shared ceiling is unchanged at 30", a.C.MAX_REQUESTS_PER_RUN === 30, a.C.MAX_REQUESTS_PER_RUN, 30);
  check("probeBudgetLeft consults the SHARED budget too",
    /function probeBudgetLeft\(\) \{\n  if \(probeRequests >= PROBE_MAX_REQUESTS\) return false;\n  return budgetLeft\(\);\n\}/.test(SRC),
    "own ceiling only", "both");
  check("every probe request is charged to the shared budget",
    /probeRequests\+\+;\n  budget\.requests\+\+;/.test(SRC), "not charged", "charged");
}

// ── 2) SPY only, once per 5 minutes, market hours only ───────────────
console.log("\n── 2) the gates: SPY, five minutes, market hours ──");
{
  const a = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z"));
  check("the probe symbol is SPY and only SPY",
    a.C.PROBE_SYMBOL === "SPY", a.C.PROBE_SYMBOL, "SPY");
  const st = { lastProbeMs: null, seen: [] };
  const r = await safeRun(a, st, "2026-12-11", NY, NOW);
  check("inside the session it runs", !!r, r, "a record");
  check("…for SPY only — every url names SPY",
    a.calls.every(c => c.url.includes("SPY")), a.calls.map(c => c.url), "all SPY");
  check("…and the timestamp is stored in state",
    st.lastProbeMs === NOW, st.lastProbeMs, NOW);

  // Five minutes. A FRESH harness each time, with lastProbeMs pre-set:
  // reusing the harness above would let its spent six-request ceiling
  // stop the probe and the interval gate would never be exercised.
  for (const [label, dt] of [["one second", 1000], ["four minutes 59 seconds", 299000],
                             ["one minute", 60000]]) {
    const g = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z"));
    const stg = { lastProbeMs: NOW, seen: [] };
    const rg = await safeRun(g, stg, "2026-12-11", NY, NOW + dt);
    check(`${label} later it does NOT run, and sends nothing`,
      rg === null && g.calls.length === 0, { ran: rg !== null, calls: g.calls.length },
      { ran: false, calls: 0 });
  }
  check("the interval is five minutes", a.C.PROBE_MIN_INTERVAL_MS === 300000, a.C.PROBE_MIN_INTERVAL_MS, 300000);
  // Exactly five minutes on: a fresh harness, because the first one has
  // already spent its six.
  {
    const b = mk(okPlan("2026-12-11T18:34:59Z", "2026-12-11T18:34:58Z"));
    const st2 = { lastProbeMs: NOW, seen: [] };
    check("exactly five minutes later it runs again",
      !!(await safeRun(b, st2, "2026-12-11", NY, NOW + 300000)), "did not run", "ran");
  }
  // The stamp is claimed BEFORE the requests, so a crash cannot re-probe.
  check("the stamp is claimed before the first request",
    SRC.indexOf("state.lastProbeMs = nowMs;") < SRC.indexOf("for (const feed of PROBE_STOCK_FEEDS)"),
    "claimed after", "claimed before");

  // Market hours.
  for (const [label, min] of [["09:29 NY, one minute before the open", 9 * 60 + 29],
                              ["16:00 NY, the close itself", 16 * 60],
                              ["20:00 NY, after hours", 20 * 60],
                              ["04:00 NY, pre-market", 4 * 60]]) {
    const c = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z"));
    const r2 = await safeRun(c, { lastProbeMs: null, seen: [] }, "2026-12-11",
      { min, date: "2026-12-11" }, NOW);
    check(`outside the session it does not run — ${label}`,
      r2 === null && c.calls.length === 0, c.calls.length, 0);
  }
  {
    const d = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z"));
    check("09:30 NY, the open itself, DOES run",
      !!(await safeRun(d, { lastProbeMs: null, seen: [] }, "2026-12-11",
        { min: 9 * 60 + 30, date: "2026-12-11" }, NOW)), "did not run", "ran");
  }
}

// ── 3) six requests, three feeds each, and the cap holds ─────────────
console.log("\n── 3) six requests: 3 stock feeds, 3 option feeds ──");
{
  const a = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z"));
  const st = { lastProbeMs: null, seen: [] };
  const r = await safeRun(a, st, "2026-12-11", NY, NOW);
  check("exactly six requests were made", a.calls.length === 6, a.calls.length, 6);
  check("…and probeRequests counted six", a.counts() === 6, a.counts(), 6);
  check("…and the SHARED budget was charged six",
    a.budget.requests === 6, a.budget.requests, 6);
  const urls = a.calls.map(c => c.url);
  const u = i => urls[i] || "";
  check("stock: default feed sends NO feed parameter",
    u(0).endsWith("/stocks/SPY/quotes/latest"), u(0), "no feed param");
  check("stock: second is feed=iex", u(1).endsWith("?feed=iex"), u(1), "?feed=iex");
  check("stock: third is feed=sip", u(2).endsWith("?feed=sip"), u(2), "?feed=sip");
  check("option: fourth sends no feed parameter",
    u(3).includes("/v1beta1/options/quotes/latest?symbols=") && !u(3).includes("feed="),
    u(3), "no feed param");
  check("option: fifth is feed=indicative", u(4).endsWith("&feed=indicative"), u(4), "&feed=indicative");
  check("option: sixth is feed=opra", u(5).endsWith("&feed=opra"), u(5), "&feed=opra");
  check("the feed lists are exactly the ones asked for",
    JSON.stringify(a.C.PROBE_STOCK_FEEDS) === JSON.stringify([null, "iex", "sip"])
    && JSON.stringify(a.C.PROBE_OPTION_FEEDS) === JSON.stringify([null, "indicative", "opra"]),
    { s: a.C.PROBE_STOCK_FEEDS, o: a.C.PROBE_OPTION_FEEDS }, "[null,iex,sip] / [null,indicative,opra]");

  // A seventh request is refused by its own ceiling.
  const extra = await a.probeGet("https://x/seventh", b => b, NOW);
  check("a seventh request is refused by the probe's own ceiling",
    extra.error === "probe_budget" && extra.status === null && a.calls.length === 6,
    { error: extra.error, calls: a.calls.length }, { error: "probe_budget", calls: 6 });

  // And the SHARED budget refuses it too when LAB has used it up.
  const b2 = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z"));
  b2.budget.requests = 30;                       // the shadow already spent its 30
  const r2 = await safeRun(b2, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
  check("with the SHARED budget exhausted the probe makes no request at all",
    r2 === null && b2.calls.length === 0, b2.calls.length, 0);
}

// ── 4) the measurement: age, or null — never 0 ──────────────────────
console.log("\n── 4) a fresh quote, a 900-second quote, and a missing t ──");
{
  // (a) fresh
  {
    const a = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z"));
    const r = await safeRun(a, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
    check("(fresh) stock age is 1 second", leg(r, "stock", "default").ageSec === 1, leg(r, "stock", "default").ageSec, 1);
    check("(fresh) option age is 2 seconds", leg(r, "option", "default").ageSec === 2, leg(r, "option", "default").ageSec, 2);
    check("(fresh) status 200 recorded", leg(r, "stock", "default").status === 200, leg(r, "stock", "default").status, 200);
    check("(fresh) ap and bp recorded",
      leg(r, "stock", "default").ap === 725.10 && leg(r, "stock", "default").bp === 725.08,
      { ap: leg(r, "stock", "default").ap, bp: leg(r, "stock", "default").bp });
    check("(fresh) the quote's own t is recorded verbatim",
      leg(r, "stock", "default").t === "2026-12-11T18:29:59Z", leg(r, "stock", "default").t, "2026-12-11T18:29:59Z");
    check("(fresh) no error", leg(r, "stock", "default").error === null, leg(r, "stock", "default").error, null);
  }
  // (b) 900 seconds old — what a 15-minute delayed feed looks like
  {
    const a = mk(okPlan("2026-12-11T18:15:00Z", "2026-12-11T18:15:00Z"));
    const r = await safeRun(a, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
    check("(delayed) stock age is 900 seconds", leg(r, "stock", "default").ageSec === 900, leg(r, "stock", "default").ageSec, 900);
    check("(delayed) option age is 900 seconds", leg(r, "option", "default").ageSec === 900, leg(r, "option", "default").ageSec, 900);
    check("(delayed) it is still a success, not an error",
      leg(r, "stock", "default").status === 200 && leg(r, "stock", "default").error === null,
      { s: leg(r, "stock", "default").status, e: leg(r, "stock", "default").error }, "200 / null");
  }
  // (c) t absent
  {
    const a = mk(url => url.includes("/stocks/")
      ? { status: 200, text: JSON.stringify({ quote: { ap: 725.1, bp: 725.08 } }) }
      : { status: 200, text: JSON.stringify({ quotes: {} }) });
    const r = await safeRun(a, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
    check("(no t) age is NULL, not 0", leg(r, "stock", "default").ageSec === null, leg(r, "stock", "default").ageSec, null);
    check("(no t) t is null", leg(r, "stock", "default").t === null, leg(r, "stock", "default").t, null);
    check("(no t) the reason is named", leg(r, "stock", "default").error === "no_timestamp",
      leg(r, "stock", "default").error, "no_timestamp");
    check("(no t) ap/bp are still recorded",
      leg(r, "stock", "default").ap === 725.1, leg(r, "stock", "default").ap, 725.1);
    check("(no quote object at all) ⇒ no_quote",
      leg(r, "option", "default").error === "no_quote" && leg(r, "option", "default").ageSec === null,
      leg(r, "option", "default").error, "no_quote");
  }
  // An unparsable t is null, not NaN.
  {
    const a = mk(() => ({ status: 200, text: sQuote("not a date") }));
    const r = await a.probeGet("https://x/stocks/SPY/quotes/latest", b => b?.quote, NOW);
    check("an unparsable t gives a null age, not NaN", r.ageSec === null, r.ageSec, null);
  }
}

// ── 5) failures: 403 with a message, 422, timeout ───────────────────
console.log("\n── 5) 403, 422, timeout — the short name only ──");
{
  // 403 with Alpaca's real-shaped body for a feed the plan forbids.
  {
    const a = mk(url => url.includes("feed=sip")
      ? { status: 403, text: JSON.stringify({ code: 40110000, message: "subscription does not permit querying recent SIP data" }) }
      : { status: 200, text: url.includes("/stocks/") ? sQuote("2026-12-11T18:29:59Z") : oQuote("SPY261211C00725000", "2026-12-11T18:29:58Z") });
    const r = await safeRun(a, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
    check("(403) the status is recorded", leg(r, "stock", "sip").status === 403, leg(r, "stock", "sip").status, 403);
    check("(403) the short error name is a slug of the message",
      leg(r, "stock", "sip").error === "subscription_does_not_permit_querying_recent_sip_data",
      leg(r, "stock", "sip").error, "subscription_does_not_permit_querying_recent_sip_data");
    check("(403) no price or age is invented",
      leg(r, "stock", "sip").ap === null && leg(r, "stock", "sip").bp === null
      && leg(r, "stock", "sip").t === null && leg(r, "stock", "sip").ageSec === null,
      leg(r, "stock", "sip"), "all null");
    check("(403) the other feeds still answered",
      leg(r, "stock", "default").status === 200 && leg(r, "stock", "iex").status === 200,
      { d: leg(r, "stock", "default").status, i: leg(r, "stock", "iex").status }, "200 / 200");
    check("(403) all six were still attempted", a.calls.length === 6, a.calls.length, 6);
  }
  // 422, which Alpaca uses for a malformed request.
  {
    const a = mk(url => url.includes("feed=opra")
      ? { status: 422, text: JSON.stringify({ code: 42210000, message: "invalid feed" }) }
      : { status: 200, text: url.includes("/stocks/") ? sQuote("2026-12-11T18:29:59Z") : oQuote("SPY261211C00725000", "2026-12-11T18:29:58Z") });
    const r = await safeRun(a, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
    check("(422) the status is recorded", leg(r, "option", "opra").status === 422, leg(r, "option", "opra").status, 422);
    check("(422) the short error name is recorded", leg(r, "option", "opra").error === "invalid_feed",
      leg(r, "option", "opra").error, "invalid_feed");
  }
  // A body with no message at all.
  {
    const a = mk(() => ({ status: 500, text: "<html>gateway</html>" }));
    const r = await a.probeGet("https://x/stocks/SPY/quotes/latest", b => b?.quote, NOW);
    check("(500, unparsable body) status recorded, error is the generic name",
      r.status === 500 && r.error === "http_error", { s: r.status, e: r.error }, "500 / http_error");
  }
  // Timeout: fetchWithTimeout aborts.
  {
    const a = mk(() => ({ throws: "AbortError" }));
    const r = await a.probeGet("https://x/stocks/SPY/quotes/latest", b => b?.quote, NOW);
    check("(timeout) the error is named timeout", r.error === "timeout", r.error, "timeout");
    check("(timeout) status is null and nothing is invented",
      r.status === null && r.ageSec === null && r.ap === null, r, "all null");
  }
  {
    const a = mk(() => { throw new Error("socket hang up"); });
    const r = await a.probeGet("https://x/stocks/SPY/quotes/latest", b => b?.quote, NOW);
    check("(network error) named fetch_failed, not a throw out of the probe",
      r.error === "fetch_failed", r.error, "fetch_failed");
  }
  // A timeout on every request must still produce a record.
  {
    const a = mk(() => ({ throws: "AbortError" }));
    const r = await safeRun(a, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
    check("(all six time out) a record is STILL written",
      !!r && a.recs().length === 1, a.recs().length, 1);
    check("…with no contract, because there was no spot to pick one from",
      r.optionSymbol === null && leg(r, "option", "default").error === "no_contract",
      { occ: r.optionSymbol, e: leg(r, "option", "default").error }, "null / no_contract");
    check("…and no option request was sent for a null contract",
      a.calls.filter(c => c.url.includes("v1beta1")).length === 0,
      a.calls.filter(c => c.url.includes("v1beta1")).length, 0);
  }
}

// ── 6) NOTHING SECRET IS EVER LOGGED ────────────────────────────────
console.log("\n── 6) no header, no key, no body in the record ──");
{
  // The harness hands the probe obviously-shaped fake credentials. None
  // may appear anywhere in the written line.
  const a = mk(url => url.includes("feed=sip")
    ? { status: 403, text: JSON.stringify({ message: "auth failed for key SECRET-KEY-ID-VALUE with secret SECRET-SECRET-VALUE" }) }
    : { status: 200, text: url.includes("/stocks/") ? sQuote("2026-12-11T18:29:59Z") : oQuote("SPY261211C00725000", "2026-12-11T18:29:58Z") });
  await safeRun(a, { lastProbeMs: null, seen: [] }, "2026-12-11", NY, NOW);
  // Defensive: a regression that stops writing a record leaves no line,
  // and that must fail the secret checks rather than throw past them.
  const line = a.lines[0] || "";
  check("the fake key id does not appear in the record",
    !line.includes("SECRET-KEY-ID-VALUE"), "leaked", "absent");
  check("the fake secret does not appear in the record",
    !line.includes("SECRET-SECRET-VALUE"), "leaked", "absent");
  check("no header name appears in the record",
    !/APCA-API/i.test(line), "leaked", "absent");
  check("a long alphanumeric run in a message is replaced, not recorded",
    a.probeErrorSlug({ message: "token abcdefghijklmnopqrstuvwxyz0123456789 rejected" })
      === "redacted_long_token",
    a.probeErrorSlug({ message: "token abcdefghijklmnopqrstuvwxyz0123456789 rejected" }),
    "redacted_long_token");
  check("the slug is capped in length",
    a.probeErrorSlug({ message: "x ".repeat(200) }).length <= 60,
    a.probeErrorSlug({ message: "x ".repeat(200) }).length, "<= 60");
  check("a non-object body yields no slug",
    a.probeErrorSlug("a string") === null && a.probeErrorSlug(null) === null);
  check("a body with no message or error yields no slug",
    a.probeErrorSlug({ code: 1 }) === null);
  check("the probe never reads HEADERS except to pass them to fetch",
    (grab(RE.probe, "probe").match(/HEADERS/g) || []).length === 1,
    (grab(RE.probe, "probe").match(/HEADERS/g) || []).length, 1);
  check("no url is recorded in the record — only the feed label",
    !/https?:\/\//.test(line), "a url is logged", "feed labels only");
}

// ── 7) the record's shape ───────────────────────────────────────────
console.log("\n── 7) one quote_probe record per probe ──");
{
  const holder = {};
  const a = mk(okPlan("2026-12-11T18:29:59Z", "2026-12-11T18:29:58Z", holder));
  const st = { lastProbeMs: null, seen: [] };
  await safeRun(a, st, "2026-12-11", NY, NOW);
  check("exactly one record was written", a.recs().length === 1, a.recs().length, 1);
  const r = a.recs()[0] || {};
  check("type is quote_probe", r.type === "quote_probe", r.type, "quote_probe");
  check("it carries day", r.day === "2026-12-11", r.day, "2026-12-11");
  check("it carries seq", typeof r.seq === "string" && r.seq.startsWith("probe_"), r.seq, "probe_*");
  check("it carries probeVersion: 1", r.probeVersion === 1, r.probeVersion, 1);
  // r.stock / r.option read defensively, so a regression that drops a
  // side fails these checks instead of throwing past them.
  const sideOf = k => (r && r[k]) || {};
  check("all three stock feeds are present",
    ["default", "iex", "sip"].every(k => sideOf("stock")[k]),
    Object.keys(sideOf("stock")), ["default", "iex", "sip"]);
  check("all three option feeds are present",
    ["default", "indicative", "opra"].every(k => sideOf("option")[k]),
    Object.keys(sideOf("option")), ["default", "indicative", "opra"]);
  check("every leg has status, t, ap, bp, ageSec and error",
    [...Object.values(sideOf("stock")), ...Object.values(sideOf("option"))].length === 6
    && [...Object.values(sideOf("stock")), ...Object.values(sideOf("option"))].every(
      x => ["status", "t", "ap", "bp", "ageSec", "error"].every(k => k in x)),
    "a field or a leg is missing", "six legs, all six keys");
  check("the spot it chose the contract from is recorded",
    r.spot === (725.10 + 725.08) / 2, r.spot, 725.09);
  check("the contract is an at-the-money SPY call expiring today",
    r.optionSymbol === "SPY261211C00725000", r.optionSymbol, "SPY261211C00725000");
  check("…and that is the symbol actually requested",
    holder.occ === "SPY261211C00725000", holder.occ, "SPY261211C00725000");
  check("the expiry source is declared, not implied",
    r.expirySource === "today_constructed", r.expirySource, "today_constructed");
  check("the request counts are recorded",
    r.probeRequests === 6 && r.requestCount === 6, { p: r.probeRequests, s: r.requestCount });
  check("no NaN, undefined or Infinity in the line",
    a.lines.length === 1 && !/NaN|undefined|Infinity/.test(a.lines[0] || ""),
    a.lines[0], "clean JSON");

  // A second probe in the same minute would dedupe on logRecord's key,
  // but the five-minute gate means seq differs across real probes.
  const b = mk(okPlan("2026-12-11T18:34:59Z", "2026-12-11T18:34:58Z"));
  const st2 = { lastProbeMs: NOW, seen: [] };
  await safeRun(b, st2, "2026-12-11", { min: NY.min + 5, date: "2026-12-11" }, NOW + 300000);
  const second = b.recs()[0] || {};
  check("a later probe gets a different seq, so it is not deduped away",
    !!second.seq && second.seq !== r.seq, { first: r.seq, second: second.seq }, "different");

  // The OCC builder on its own.
  check("the OCC symbol pads the strike to 8 digits",
    a.probeOccSymbol("SPY", 725.4, "2026-12-11") === "SPY261211C00725000");
  check("…rounds to the nearest dollar strike",
    a.probeOccSymbol("SPY", 725.6, "2026-12-11") === "SPY261211C00726000");
  check("a bad spot gives null, not a malformed symbol",
    a.probeOccSymbol("SPY", 0, "2026-12-11") === null
    && a.probeOccSymbol("SPY", NaN, "2026-12-11") === null
    && a.probeOccSymbol("SPY", null, "2026-12-11") === null);
  check("a bad date gives null",
    a.probeOccSymbol("SPY", 725, "nope") === null
    && a.probeOccSymbol("SPY", 725, undefined) === null);
}

// ── 8) nothing else in shadow_b.js moved ────────────────────────────
console.log("\n── 8) the shadow's own rules are untouched ──");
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
    ["the kill switch", /const ENABLED = process\.env\.SHADOW_B_ENABLED === "true";/],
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
  // Narrowed, not dropped, when the bar feed compare added its own
  // timestamp: both measurement fields are stripped and the rest of
  // freshState must still be byte-identical to the base, so any THIRD
  // field — or a change to a real one — still fails here.
  check("freshState gained only the measurement timestamps",
    grab(RE.fresh, "fresh")
      .replace(/\n *\/\/ Measurement only[\s\S]*?lastProbeMs: null,/, "")
      .replace(/\n *\/\/ Measurement only[\s\S]*?lastBarCmpMs: null,/, "")
      .replace(/\n *\/\/ Which signal-feed gaps[\s\S]*?missingLogged: \{\},/, "")
      .replace(/\n *\/\/ Every stamp the signal feed delivered[\s\S]*?sigSeen: \{\},/, "")
      === grab(RE.fresh, "fresh@base", BASE),
    "changed beyond the measurement timestamps", "identical");
  check("the base had no probe at all",
    !/quote_probe|probeGet|PROBE_VERSION/.test(BASE), "present in base", "absent");
  check("the module still always exits 0",
    !/process\.exit\([^0]/.test(CODE), "a non-zero exit exists", "only exit(0)");
}

// ── 9) scope ────────────────────────────────────────────────────────
console.log("\n── 9) scope ──");
{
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
