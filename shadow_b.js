#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════
// shadow_b.js — STRATEGY B, SHADOW ONLY. PLACES NO ORDERS, EVER.
// ════════════════════════════════════════════════════════════════════════
//
// ── ISOLATION CONTRACT (the whole point of this file) ──
// This runs as its OWN child process, spawned by runner.js after the LAB
// cycle. It is not imported by scan_lab.js and it imports nothing from it,
// so:
//   * alpaca() is not in scope here and never will be. This file cannot
//     place, cancel or amend an order even by mistake, because the one
//     function that does so does not exist in its address space. The only
//     writes it performs are three local files, listed below.
//   * A crash, a hang, an unhandled rejection or an OOM kills this process
//     alone. runner.js's 90s watchdog (runner.js:487) already handles a
//     hung child, and LAB's state was written and committed by a process
//     that exited before this one started.
//   * It ALWAYS exits 0, even on a fatal error, so it can never be
//     mistaken for a halted bot.
//
// Files it may write, and nothing else:
//     shadow_b.jsonl        append-only log of levels / signals / exits
//     state_shadow_b.json   its own day state. NEVER state_lab.json.
//     market_context.jsonl  one line per day, SPY/QQQ direction
//
// ── DISABLED BY DEFAULT ──
// Without SHADOW_B_ENABLED="true" this process exits immediately, having
// made no network call and touched no file. Merging it changes nothing.
//
// ── WHY THE OPTION-SELECTION LOGIC IS COPIED, NOT IMPORTED ──
// scan_lab.js is a top-level script: importing it would run LAB's whole
// trading cycle. So getNearExpiry/findOption are reproduced here verbatim
// in behaviour, read-only, with the premium lookup swapped for one that
// returns both legs. test_shadow_b.mjs pins the delta sweep, the URL shape
// and MAX_DTE against scan_lab.js so the two cannot drift in silence.
//
// ── SPEC ──
// Frozen owner specification dated SPEC_VERSION. Every record carries that
// string, so a record can always be attributed to the rule text that
// produced it. No rule in here may be changed after seeing results.
// VWAP is deliberately NOT implemented (owner: deferred).
// ════════════════════════════════════════════════════════════════════════

import fs from "fs";

// ─── KILL SWITCH — first thing, before anything else happens ─────────
const ENABLED = process.env.SHADOW_B_ENABLED === "true";

// ─── SPEC CONSTANTS (frozen — do not tune) ───────────────────────────
// Bumped from "2026-11-30" when the decision bars moved to the signal
// feed on 2026-12-14. Every record carries it, so everything logged
// under the old string — when a decision bar reached this process about
// eleven minutes after it closed — can be excluded from any evaluation
// of Strategy B by one filter and without guesswork.
const SPEC_VERSION   = "2026-12-14";
const SCHEMA_VERSION = 1;

const SYMBOLS = ["SPY", "QQQ", "IWM", "NVDA", "TSLA", "AMZN"];

// Signal: a 5-minute close above ANY high level is a CALL, below ANY low
// level is a PUT. These are the six levels, by side.
const HIGH_LEVELS = ["pdh", "pmh", "or15h"];
const LOW_LEVELS  = ["pdl", "pml", "or15l"];

// Entry: "near" the level ⇒ next bar's open. "far" ⇒ wait for a retest.
// Far means the close is more than half the average 5-minute bar range
// for that stock away from the level.
const FAR_MULTIPLE = 0.5;

// Profit ladder, on the OPTION price, in percent of the entry premium.
// Read as: once the peak reaches `reach`, the stop sits at `stop`.
const LADDER = [
  { reach: 10, stop: 5 },
  { reach: 20, stop: 10 },
  { reach: 30, stop: 15 },
  { reach: 40, stop: 20 },
  { reach: 50, stop: 40 },
];
// Past +50% the stop trails the peak by this many percentage points.
const TRAIL_POINTS = 10;
// Emergency exit before any ladder step is reached.
const EMERGENCY_LOSS_PCT = -40;

// Session gates, America/Chicago wall clock.
//
// Owner correction, 2026-12-05: BOTH gates keep their own offset from
// THAT DAY's close. They are not absolute clock times with a half-day
// exception. The regular close is 15:00 Chicago, which puts the spec's
// stated 14:55 force exit 5 minutes before it and the stated 14:30 last
// entry 30 minutes before it. So a half day closing at 12:00 gates at
// 11:55 and 11:30 — not the 11:25 / 11:00 an earlier reading produced.
// One formula and no special case; the 25-minute span between the two
// gates now falls out of the arithmetic instead of being a constant.
const NORMAL_CLOSE_CHI = { h: 15, m: 0 };
const LAST_ENTRY_CHI   = { h: 14, m: 30 }; // spec, absolute; == close - 30
const FORCE_EXIT_CHI   = { h: 14, m: 55 }; // spec, absolute; == close - 5
const LAST_ENTRY_BEFORE_CLOSE_MIN = 30;
const FORCE_EXIT_BEFORE_CLOSE_MIN = 5;
// The bar length the whole strategy is stated in.
const BAR_MS = 5 * 60 * 1000;
// Entry timing. The spec puts the entry at the NEXT bar's open, so the
// shadow must act as soon as that bar has opened — it must NOT wait for
// that bar to close, which is a full bar late and prices the option five
// minutes after the spot it records. A pending entry therefore lives in
// the window [nextBarOpen, nextBarOpen + ENTRY_MAX_BARS_LATE bars): if
// the option cannot be priced in the first cycle it is retried on the
// next one, and once more than one bar has passed the entry is refused
// and the reason logged rather than filled at a stale price.
const ENTRY_MAX_BARS_LATE = 1;
// Half-day closes, America/Chicago wall clock (13:00 New York).
const HALF_DAYS = { "2026-11-27": { h: 12, m: 0 }, "2026-12-24": { h: 12, m: 0 } };

// ─── OWNER-FLAGGED SUGGESTIONS (not part of the frozen rules) ────────
// The owner marked the entry limits as a SUGGESTION. They are grouped
// here, named as suggestions, so changing one is visibly not a rule
// change. Every record logs SUGGESTION_VERSION alongside specVersion.
const SUGGESTION_VERSION = 1;
const SUGGEST_MAX_SHADOW_TRADES_PER_SYMBOL_PER_DAY = 1;
const SUGGEST_BLOCK_WHILE_OPEN = true;

// ─── OPERATIONALISATIONS ─────────────────────────────────────────────
// Points where the spec fixes the rule but not the arithmetic window.
// Each is named, defaulted conservatively, and reported to the owner.
// They are NOT free parameters and must not be tuned against results.
const OPS = {
  // "average 5-minute bar range for that stock": mean of (high - low)
  // over the trailing completed RTH 5-minute bars of the SAME day.
  avgRangeLookbackBars: 12,
  avgRangeMinBars: 3,
  // With fewer than avgRangeMinBars we cannot judge near vs far, so the
  // signal is treated as FAR, which demands a retest. The conservative
  // direction: it withholds an entry rather than inventing one.
  insufficientRangeMeansFar: true,
  // "a bar closes holding on the breakout side" after price returns to
  // the level — one such bar is enough.
  retestConfirmBars: 1,
  // A retest arm expires at the end of the session; it does not survive
  // the day.
  retestExpiresAtSessionEnd: true,
};

// ─── FILES ───────────────────────────────────────────────────────────
const LOG_FILE     = "shadow_b.jsonl";
const STATE_FILE   = "state_shadow_b.json";
const CONTEXT_FILE = "market_context.jsonl";

// ─── CREDENTIALS ─────────────────────────────────────────────────────
// Same read-only market data account LAB reads. Never logged, never
// printed, never written to any file.
const ALPACA_KEY    = process.env.ALPACA_KEY_3;
const ALPACA_SECRET = process.env.ALPACA_SECRET_3;
const HEADERS = {
  "APCA-API-KEY-ID": ALPACA_KEY,
  "APCA-API-SECRET-KEY": ALPACA_SECRET,
  "Content-Type": "application/json",
};
const DATA_BASE    = "https://data.alpaca.markets/v2";
const TRADING_BASE = "https://paper-api.alpaca.markets/v2";
// The data feed to ask for. Omitted by default, exactly as LAB does, so
// the shadow sees the same data LAB sees; "default" resolves to whatever
// the account is entitled to (IEX on the free tier, SIP on a paid one).
// Recorded in every levels record because a pre-market high on IEX is a
// materially different number from the same high on SIP.
const FEED = process.env.SHADOW_B_FEED || "";

// ── THE SIGNAL FEED (hybrid, from 2026-12-14) ────────────────────────
// Measured on Friday 2026-12-11 by bar_compare, 144 records over the six
// symbols: an iex bar appears about 58 seconds after its own close,
// against about 658 seconds for the default feed, and inside the regular
// session the two feeds' h/l/c agree to a median 0.006-0.02%. The
// pre-market is the opposite story: iex carried 0 to 9 of the default
// feed's 66 pre-market bars, at 1-5% of its volume.
//
// So the two jobs are split, and only along that measured line:
//   * LEVELS (pdh/pdl, pmh/pml, or15) keep coming from FEED, because
//     they depend on the pre-market and on whole previous sessions,
//     which iex does not carry. computeLevels and getBars are untouched.
//   * The DECISION bars — signal detection, the retest, the exit check
//     and the next bar's open at entry — come from SIGNAL_FEED, because
//     a decision eleven minutes late is a different decision.
// FEED itself is deliberately NOT changed: every request that asked for
// the default feed yesterday still asks for it today.
const SIGNAL_FEED = process.env.SHADOW_B_SIGNAL_FEED || "iex";
// The one string every record carries, so a reader never has to infer
// which bars a decision was made from.
const FEED_MODE = "hybrid_iex_signal";

// ─── REQUEST BUDGET ──────────────────────────────────────────────────
// Hard ceilings. The shadow shares one Alpaca account with LAB's REAL
// orders, so an unbudgeted shadow could rate-limit a live trade. That is
// the one way this file could hurt LAB, and these are the guards.
const MAX_REQUESTS_PER_RUN = 30;
const RUN_BUDGET_MS        = 25000;
const FETCH_TIMEOUT_MS     = 6000;

const budget = { requests: 0, started: Date.now(), exhausted: null };
function budgetLeft() {
  if (budget.requests >= MAX_REQUESTS_PER_RUN) { budget.exhausted = "requests"; return false; }
  if (Date.now() - budget.started >= RUN_BUDGET_MS) { budget.exhausted = "time"; return false; }
  return true;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

// Every network call in this file goes through here, so the budget cannot
// be bypassed and a failure can never throw out of it.
async function getJSON(url) {
  if (!budgetLeft()) return null;
  budget.requests++;
  try {
    const res = await fetchWithTimeout(url, { headers: HEADERS });
    const text = await res.text();
    try { return JSON.parse(text); } catch { return null; }
  } catch { return null; }
}

// ─── QUOTE PROBE — MEASUREMENT ONLY ──────────────────────────────────
// Answers one question with numbers instead of inference: are the stock
// and option quotes LIVE or delayed, and does this account's plan admit
// iex / sip / indicative / opra at all?
//
// It exists because the bars are measurably released 15 minutes after
// their stamp, every quote reader in the repo throws the quote's own `t`
// away, and so the staleness of every PRICE a bot decides on is
// currently unknown. The probe reads the one field that settles it.
//
// Hard contract, enforced by test_quote_probe.mjs:
//   • reads only — no order, no Telegram, no alpaca(), no state but its
//     own timestamp, and no decision, entry or exit consults it;
//   • SPY only, six requests per run at most, and those six are ALSO
//     charged to the shared budget, so it cannot crowd out LAB's real
//     orders on the shared account;
//   • once per 5 minutes, during market hours only;
//   • never logs a header, a key, or a response body — only an HTTP
//     status, the quote's own t/ap/bp, the derived age, and a short
//     error slug.
const PROBE_VERSION          = 1;
const PROBE_MAX_REQUESTS     = 6;                 // its own ceiling
const PROBE_MIN_INTERVAL_MS  = 5 * 60 * 1000;
const PROBE_SYMBOL           = "SPY";
const PROBE_STOCK_FEEDS      = [null, "iex", "sip"];
const PROBE_OPTION_FEEDS     = [null, "indicative", "opra"];
const PROBE_ERROR_MAX        = 60;
let probeRequests = 0;

// Both ceilings, in one place. The shared budget is consulted FIRST so a
// run that is already near LAB's limit never starts a probe request.
function probeBudgetLeft() {
  if (probeRequests >= PROBE_MAX_REQUESTS) return false;
  return budgetLeft();
}

// A short, safe name for whatever went wrong — never the body itself.
// Only the `message`/`error` string of a parsed JSON error is considered,
// lowercased, non-alphanumerics collapsed, and capped. A long unbroken
// alphanumeric run is dropped rather than recorded: that shape is what a
// key or token looks like, and no error name needs it.
function probeErrorSlug(body) {
  const raw = body && typeof body === "object"
    ? (typeof body.message === "string" ? body.message
      : typeof body.error === "string" ? body.error : null)
    : null;
  if (!raw) return null;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "").slice(0, PROBE_ERROR_MAX);
  if (!slug) return null;
  if (/[a-z0-9]{20,}/.test(slug)) return "redacted_long_token";
  return slug;
}

// One probe GET. Returns a flat, loggable result and NEVER throws.
// `pick` pulls the quote object out of the parsed body, because the stock
// and option endpoints nest it differently.
async function probeGet(url, pick, nowMs = Date.now()) {
  if (!probeBudgetLeft()) {
    return { status: null, t: null, ap: null, bp: null, ageSec: null, error: "probe_budget" };
  }
  probeRequests++;
  budget.requests++;          // charged to the SHARED budget as well
  let status = null;
  try {
    const res = await fetchWithTimeout(url, { headers: HEADERS });
    status = res.status;
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    if (status < 200 || status >= 300) {
      return { status, t: null, ap: null, bp: null, ageSec: null,
               error: probeErrorSlug(body) || "http_error" };
    }
    const q = pick(body);
    if (!q) return { status, t: null, ap: null, bp: null, ageSec: null, error: "no_quote" };
    const t = typeof q.t === "string" ? q.t : null;
    const ms = Date.parse(t || "");
    return {
      status,
      t,
      ap: Number.isFinite(q.ap) ? q.ap : null,
      bp: Number.isFinite(q.bp) ? q.bp : null,
      // The whole point of the probe. Null when the feed sent no usable
      // stamp, so "unknown" can never read as "fresh".
      ageSec: Number.isFinite(ms) ? Math.round((nowMs - ms) / 1000) : null,
      error: t === null ? "no_timestamp" : null,
    };
  } catch (e) {
    // AbortError is the 6s cap in fetchWithTimeout firing.
    const name = e && e.name === "AbortError" ? "timeout" : "fetch_failed";
    return { status, t: null, ap: null, bp: null, ageSec: null, error: name };
  }
}

// An at-the-money SPY contract expiring TODAY, built arithmetically so it
// costs no request. SPY lists an expiry every trading day and the probe
// only runs during market hours, so today is an available expiry; when it
// is not, the quote comes back `no_quote`, which the record shows rather
// than hides. Resolving the true nearest expiry would need a seventh
// request and the ceiling is six.
function probeOccSymbol(symbol, spot, nyDate) {
  if (!Number.isFinite(spot) || spot <= 0) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(nyDate))) return null;
  const yymmdd = nyDate.slice(2).replace(/-/g, "");
  const strike = Math.round(spot);                       // SPY has $1 strikes ATM
  return `${symbol}${yymmdd}C${String(strike * 1000).padStart(8, "0")}`;
}

// ─── TIME ────────────────────────────────────────────────────────────
const CHI_HM = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", hour12: false,
});
const NY_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

function offsetMin(fmt, d) {
  try {
    const p = fmt.formatToParts(d);
    const h = +p.find(x => x.type === "hour")?.value;
    const m = +p.find(x => x.type === "minute")?.value;
    if (!Number.isFinite(h) || !Number.isFinite(m)) return NaN;
    let off = (d.getUTCHours() * 60 + d.getUTCMinutes()) - (h * 60 + m);
    if (off < 0) off += 1440;
    return off;
  } catch { return NaN; }
}
const chicagoOffsetMin = (d = new Date()) => offsetMin(CHI_HM, d);
function chicagoToUtcMinutes(h, m, d = new Date()) {
  return (h * 60 + m + chicagoOffsetMin(d)) % 1440;
}
function utcMin() { const n = new Date(); return n.getUTCHours() * 60 + n.getUTCMinutes(); }
function getToday() { return new Date().toISOString().split("T")[0]; }

// New York wall-clock date and minute-of-day for an instant. Used for
// every level window, because the spec states them in New York time.
function nyParts(d) {
  const p = NY_PARTS.formatToParts(d);
  const get = t => p.find(x => x.type === t)?.value;
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    min: (+get("hour")) * 60 + (+get("minute")),
  };
}
const NY_PREMARKET_START = 4 * 60;      // 04:00 New York
const NY_RTH_OPEN        = 9 * 60 + 30; // 09:30
const NY_OR15_END        = 9 * 60 + 45; // 09:45  (= 08:45 Chicago)
const NY_RTH_CLOSE       = 16 * 60;     // 16:00

// The three bars the opening range is made of. All three must exist before
// the range is a range; two of them arriving late is what froze a one-bar
// "opening range" on 2026-12-07.
const NY_OR15_BAR_MINS = [9 * 60 + 30, 9 * 60 + 35, 9 * 60 + 40];
// A prior date counts as a previous SESSION only with this many regular
// 09:30-16:00 bars. A theoretical half day is 42 and a full day 78, so 36
// admits both and rejects an overnight-only calendar date, which has 0.
const PREV_RTH_MIN_BARS  = 36;
const PREMARKET_MIN_BARS = 1;
// Retries stop here. Levels first established mid-session would be a
// different strategy, not a late one.
const NY_LEVELS_CUTOFF   = 10 * 60 + 30; // 10:30 New York
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

// The instant today's REGULAR session opened, 09:30 New York, as an ISO
// string Alpaca will take as a `start`.
//
// Why it exists: avgRange5 averages the trailing completed RTH bars of
// the SAME day, and needs OPS.avgRangeMinBars of them. The default-feed
// request used to start at lastBarSeen — the newest bar the SIGNAL feed
// had sent — which on a 60-second cycle is a window of one or two bars.
// So avgRange5 returned null on 305 of 305 signals from 12-08 to 12-14,
// every one of them fell into OPS.insufficientRangeMeansFar, and not one
// `near` entry could ever be armed. The fix is the WINDOW, not the rule:
// ask for the session, and avgRange5 gets what it always asked for.
//
// Before 09:30 the start is in the future and the feed returns nothing,
// which reads as "no range yet" — the same conservative answer as
// before, and no signal is evaluated before 09:45 in any case.
function sessionStartISO(nowMs = Date.now()) {
  const ny = nyParts(new Date(nowMs));
  if (!Number.isFinite(ny.min)) return null;
  // Floor to the minute first: the offset is a whole number of minutes,
  // and keeping the seconds would move the start inside the 09:30 bar.
  const minute = Math.floor(nowMs / 60000) * 60000;
  return new Date(minute - (ny.min - NY_RTH_OPEN) * 60 * 1000).toISOString();
}

// Both gates, derived from that day's close by one formula. A normal day
// and a half day differ only in the close they are measured from, so
// there is no branch here that could drift between the two.
function sessionGates(day) {
  const half = HALF_DAYS[day] || null;
  const close = half || NORMAL_CLOSE_CHI;
  const closeMin = close.h * 60 + close.m;
  const chiMin = m => chicagoToUtcMinutes(Math.floor(m / 60), m % 60);
  return {
    halfDay: !!half,
    closeChiMin: closeMin,
    lastEntryUtc: chiMin(closeMin - LAST_ENTRY_BEFORE_CLOSE_MIN),
    forceExitUtc: chiMin(closeMin - FORCE_EXIT_BEFORE_CLOSE_MIN),
  };
}

// ─── STATE ───────────────────────────────────────────────────────────
const SEEN_CAP = 400;

function freshState(day) {
  return {
    day, rev: 0,
    levels: {}, lastLevelAttempt: {}, lastBarSeen: {}, open: {}, pending: {},
    tradesToday: {}, contextLoggedFor: null, seen: [],
    // Measurement only: when the quote probe last ran, so five minutes
    // means five minutes across cycles and across process restarts.
    lastProbeMs: null,
    // Measurement only: the same, for the bar feed compare's fifteen.
    lastBarCmpMs: null,
    // Which signal-feed gaps have already been reported, per symbol, so
    // one gap is one record however many cycles see it. Day-scoped, like
    // every other store here, and deliberately NOT the shared `seen`
    // ring, which this type overflowed.
    missingLogged: {},
    // Every stamp the signal feed delivered today, per symbol. The
    // detector needs it because a default bar arrives about eleven
    // minutes after the signal feed has already moved past it.
    sigSeen: {},
  };
}
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!s || typeof s !== "object") return freshState(getToday());
    const today = getToday();
    if (s.day !== today) {
      // A new day starts clean. rev carries over so a stale writer can be
      // detected, exactly as the equity guard does.
      const n = freshState(today);
      n.rev = (s.rev || 0) + 1;
      return n;
    }
    return { ...freshState(today), ...s };
  } catch { return freshState(getToday()); }
}
function saveState(s) {
  try {
    s.rev = (s.rev || 0) + 1;
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
  } catch (e) { warn(`saveState failed: ${e.message}`); }
}

function warn(msg) { try { console.error(`[shadow_b] ${msg}`); } catch {} }

// ─── LOGGING ─────────────────────────────────────────────────────────
// Append-only JSONL, the same shape family as signals_lab.jsonl so
// runner.js's existing `checkout --ours` conflict handling applies to it
// unchanged. Never throws: a full disk costs a log line, nothing else.
function logRecord(state, type, body) {
  try {
    const key = `${type}|${body.day}|${body.symbol ?? "-"}|${body.barTime ?? "-"}|${body.seq ?? "-"}`;
    if (!Array.isArray(state.seen)) state.seen = [];
    if (state.seen.includes(key)) return false;
    state.seen.push(key);
    if (state.seen.length > SEEN_CAP) state.seen.splice(0, state.seen.length - SEEN_CAP);
    fs.appendFileSync(LOG_FILE, JSON.stringify({
      type,
      schemaVersion: SCHEMA_VERSION,
      specVersion: SPEC_VERSION,
      suggestionVersion: SUGGESTION_VERSION,
      // Which build wrote this line: the levels from the default feed,
      // the decision bars from the signal feed. Stamped HERE, centrally,
      // so no record type can be added later and forget it, and so no
      // line in this file can be attributed to the wrong split.
      feedMode: FEED_MODE,
      ...body,
      loggedAt: new Date().toISOString(),
    }) + "\n");
    return true;
  } catch (e) { warn(`logRecord(${type}) failed: ${e.message}`); return false; }
}

// ─── BARS ────────────────────────────────────────────────────────────
// One request per symbol covers the previous session, the pre-market and
// the opening range, so the whole day's levels cost six requests.
async function getBars(symbol, startISO, endISO) {
  const out = [];
  let pageToken = null;
  for (let page = 0; page < 4; page++) {
    const q = [
      `timeframe=5Min`, `start=${encodeURIComponent(startISO)}`,
      `adjustment=raw`, `limit=10000`,
    ];
    if (endISO) q.push(`end=${encodeURIComponent(endISO)}`);
    if (FEED) q.push(`feed=${FEED}`);
    if (pageToken) q.push(`page_token=${encodeURIComponent(pageToken)}`);
    const d = await getJSON(`${DATA_BASE}/stocks/${symbol}/bars?${q.join("&")}`);
    if (!d) break;
    for (const b of (d.bars || [])) out.push(b);
    pageToken = d.next_page_token || null;
    if (!pageToken) break;
  }
  return out;
}

// The DECISION bars, from SIGNAL_FEED. A separate function rather than a
// feed argument on getBars, so getBars stays byte-identical and the
// levels' feed is provably untouched: there is no code path by which a
// level could be read from iex. test_live_signal_bars.mjs pins the two
// query strings against each other, so the pair cannot drift apart —
// they differ in the feed token and in nothing else.
//
// One page only. getBars pages because it fetches five days at once for
// the levels; this fetches a few hours of one symbol, which is two
// orders of magnitude inside the 10000 limit, and an unpaged request
// keeps the per-cycle request count exactly one per symbol.
async function getSignalBars(symbol, startISO, endISO) {
  const q = [
    `timeframe=5Min`, `start=${encodeURIComponent(startISO)}`,
    `adjustment=raw`, `limit=10000`,
  ];
  if (endISO) q.push(`end=${encodeURIComponent(endISO)}`);
  if (SIGNAL_FEED) q.push(`feed=${SIGNAL_FEED}`);
  const d = await getJSON(`${DATA_BASE}/stocks/${symbol}/bars?${q.join("&")}`);
  return (d && Array.isArray(d.bars)) ? d.bars : [];
}

const barHigh = b => b.h, barLow = b => b.l;
function hiLo(bars) {
  if (!bars.length) return { high: null, low: null, n: 0 };
  return {
    high: Math.max(...bars.map(barHigh)),
    low: Math.min(...bars.map(barLow)),
    n: bars.length,
  };
}

// ─── LEVELS ──────────────────────────────────────────────────────────
// Previous day: REGULAR SESSION ONLY, 09:30-16:00 New York (owner).
// Pre-market: from 04:00 New York (owner).
// Opening range: 09:30-09:45 New York, complete at 09:45 NY = 08:45 CT.
function computeLevels(bars, today) {
  const tagged = bars
    .map(b => ({ b, ny: nyParts(new Date(b.t)) }))
    .filter(x => Number.isFinite(x.ny.min));
  const isRth = x => x.ny.min >= NY_RTH_OPEN && x.ny.min < NY_RTH_CLOSE;

  // The previous session is the latest prior date that actually HELD a
  // regular session — not merely the latest prior date that any bar
  // carries. The overnight session is stamped with the calendar date it
  // opens on, so on Monday 2026-12-07 the Sunday-evening bars made
  // 2026-12-06 look like "yesterday"; it has no 09:30-16:00 bars at all,
  // so pdh and pdl came back null for all six symbols. Counting regular
  // bars per prior date and demanding PREV_RTH_MIN_BARS of them skips
  // such a date instead of settling on it.
  const rthCount = new Map();
  for (const x of tagged) {
    if (!(x.ny.date < today)) continue;
    if (!rthCount.has(x.ny.date)) rthCount.set(x.ny.date, 0);
    if (isRth(x)) rthCount.set(x.ny.date, rthCount.get(x.ny.date) + 1);
  }
  const eligible = [...rthCount.entries()]
    .filter(([, n]) => n >= PREV_RTH_MIN_BARS).map(([d]) => d).sort();
  const prevDate = eligible[eligible.length - 1] || null;
  // Every prior date passed over on the way to prevDate, with its regular
  // bar count, so the log says WHY a date was skipped rather than only
  // which one won.
  const prevRejected = [...rthCount.keys()]
    .filter(d => d !== prevDate && (!prevDate || d > prevDate)).sort()
    .map(d => `${d}:${rthCount.get(d)}`);

  const prevRth = prevDate ? tagged.filter(x => x.ny.date === prevDate && isRth(x)) : [];
  const pre = tagged.filter(x => x.ny.date === today
    && x.ny.min >= NY_PREMARKET_START && x.ny.min < NY_RTH_OPEN);
  const or15 = tagged.filter(x => x.ny.date === today
    && x.ny.min >= NY_RTH_OPEN && x.ny.min < NY_OR15_END);

  const p = hiLo(prevRth.map(x => x.b));
  const m = hiLo(pre.map(x => x.b));
  const o = hiLo(or15.map(x => x.b));

  // Which of the three opening-range bars are actually present. A count
  // is not enough: three bars could be one bar repeated.
  const or15Mins = [...new Set(or15.map(x => x.ny.min))].sort((a, b) => a - b);
  const or15Missing = NY_OR15_BAR_MINS.filter(m2 => !or15Mins.includes(m2)).map(hhmm);

  const L = {
    pdh: p.high, pdl: p.low,
    pmh: m.high, pml: m.low,
    or15h: o.high, or15l: o.low,
    prevDate,
    barsUsed: { prevRth: p.n, premarket: m.n, or15: o.n },
    or15Mins: or15Mins.map(hhmm), or15Missing, prevRejected,
    feedRequested: FEED || "default",
    computedAt: new Date().toISOString(),
  };
  L.incomplete = incompleteReasons(L);
  return L;
}

// Every reason a level set is not yet usable, in one place, so the log
// line and the gate can never disagree about it.
function incompleteReasons(L) {
  if (!L || typeof L !== "object") return ["no_levels"];
  const r = [];
  if (!L.prevDate) r.push("no_prev_session");
  if (!Number.isFinite(L.pdh) || !Number.isFinite(L.pdl)) r.push("no_prev_high_low");
  if (!((L.barsUsed && L.barsUsed.premarket) >= PREMARKET_MIN_BARS)) r.push("no_premarket_bars");
  if (!Number.isFinite(L.pmh) || !Number.isFinite(L.pml)) r.push("no_premarket_high_low");
  const miss = Array.isArray(L.or15Missing) ? L.or15Missing : ["unknown"];
  if (miss.length) r.push(`or15_missing:${miss.join("/")}`);
  if (!Number.isFinite(L.or15h) || !Number.isFinite(L.or15l)) r.push("no_or15_high_low");
  return r;
}

// A level set is usable only if the window that produced it was whole.
// The numeric check stays as a second, independent guard, and a level set
// written by an older build carries no `incomplete` field, so it reads as
// unusable and is recomputed rather than trusted.
function levelsComplete(L) {
  return !!L && Array.isArray(L.incomplete) && L.incomplete.length === 0
    && HIGH_LEVELS.concat(LOW_LEVELS).every(k => Number.isFinite(L[k]));
}

// Average 5-minute bar RANGE (high - low) over the trailing completed RTH
// bars of the same day. See OPS.avgRangeLookbackBars.
function avgRange5(bars, today, uptoISO) {
  const rth = bars
    .map(b => ({ b, ny: nyParts(new Date(b.t)) }))
    .filter(x => x.ny.date === today && x.ny.min >= NY_RTH_OPEN && new Date(x.b.t).toISOString() <= uptoISO)
    .map(x => x.b);
  const tail = rth.slice(-OPS.avgRangeLookbackBars);
  if (tail.length < OPS.avgRangeMinBars) return null;
  return tail.reduce((a, b) => a + (b.h - b.l), 0) / tail.length;
}

// ─── OPTION SELECTION — copied from scan_lab.js, READ-ONLY ───────────
// Same expiry rule, same strike sweep, same minimum premium. The only
// difference is that this returns both quote legs instead of the mid,
// because the ladder and the all-or-nothing pricing need bid and ask.
// NOTHING here places an order; these are GET requests only.
const MAX_DTE = 2;
const STRIKE_DELTAS = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5];
const MIN_PREMIUM = 0.05;

async function getQuoteLegs(optSym) {
  const d = await getJSON(`https://data.alpaca.markets/v1beta1/options/quotes/latest?symbols=${optSym}`);
  const q = d?.quotes?.[optSym];
  if (!q || !Number.isFinite(q.ap) || !Number.isFinite(q.bp) || q.ap <= 0) return null;
  return { bid: q.bp, ask: q.ap, mid: (q.ap + q.bp) / 2 };
}

// The underlying's price RIGHT NOW, for an entry that must fill at the
// next bar's open without waiting for that bar to close. Same endpoint
// and same mid convention LAB's getLatestPrice uses, so the shadow's spot
// is the same quantity LAB would have recorded. GET only.
async function getLatestStockPrice(symbol) {
  const d = await getJSON(`${DATA_BASE}/stocks/${symbol}/quotes/latest`);
  const q = d?.quote;
  if (!q || !Number.isFinite(q.ap) || !Number.isFinite(q.bp) || q.ap <= 0) return null;
  return (q.ap + q.bp) / 2;
}

async function getNearExpiry(symbol) {
  const today = getToday();
  const maxDate = new Date(Date.now() + MAX_DTE * 86400000).toISOString().split("T")[0];
  const url = `${TRADING_BASE}/options/contracts?underlying_symbols=${symbol}`
    + `&expiration_date_gte=${today}&expiration_date_lte=${maxDate}`
    + `&status=active&limit=50&type=call`;
  const d = await getJSON(url);
  const dates = [...new Set((d?.option_contracts || []).map(c => c.expiration_date))].sort();
  return dates[0] || null;
}

async function findOption(symbol, signal, spotPrice) {
  const expiry = await getNearExpiry(symbol);
  if (!expiry) return null;
  const type = signal === "CALL" ? "call" : "put";
  for (const delta of STRIKE_DELTAS) {
    if (!budgetLeft()) return null;
    const strike = Math.round(spotPrice) + delta;
    const url = `${TRADING_BASE}/options/contracts?underlying_symbols=${symbol}`
      + `&expiration_date=${expiry}&type=${type}`
      + `&strike_price_gte=${strike - 0.5}&strike_price_lte=${strike + 0.5}`
      + `&status=active&limit=5`;
    const d = await getJSON(url);
    const contracts = d?.option_contracts || [];
    if (!contracts.length) continue;
    const contract = contracts
      .sort((a, b) => Math.abs(a.strike_price - spotPrice) - Math.abs(b.strike_price - spotPrice))[0];
    const legs = await getQuoteLegs(contract.symbol);
    if (legs && legs.mid > MIN_PREMIUM) {
      return { symbol: contract.symbol, strike: contract.strike_price, expiry, legs };
    }
  }
  return null;
}

// ─── THE LADDER ──────────────────────────────────────────────────────
// Returns the stop level in percent, or null while no ladder step has
// been reached. Pure arithmetic — unit tested directly.
function ladderStopPct(peakPct) {
  if (!Number.isFinite(peakPct)) return null;
  if (peakPct >= 50) return Math.max(LADDER[LADDER.length - 1].stop, peakPct - TRAIL_POINTS);
  for (let i = LADDER.length - 1; i >= 0; i--) {
    if (peakPct >= LADDER[i].reach) return LADDER[i].stop;
  }
  return null;
}

// Which exit fires, if any. The bar-close stop stays live beside the
// ladder and the first to trigger wins (owner spec).
//   pos      the open shadow position
//   barClose the just-closed 5-minute bar's close, or null if this is an
//            option-only check between bars
//   optPct   current option percent change from entry, or null
function decideExit(pos, barClose, optPct, nowUtcMin, gates) {
  if (nowUtcMin >= gates.forceExitUtc) return { reason: "force_exit" };

  if (Number.isFinite(optPct)) {
    const stopPct = ladderStopPct(pos.peakPct);
    if (stopPct !== null && optPct <= stopPct) {
      return { reason: "ladder_stop", stopPct, peakPct: pos.peakPct };
    }
    // Emergency only applies BEFORE any ladder step has been reached.
    if (stopPct === null && optPct <= EMERGENCY_LOSS_PCT) {
      return { reason: "emergency_40", optPct };
    }
  }

  if (Number.isFinite(barClose)) {
    // Bar closes back on the far side of the level that was broken.
    const back = pos.direction === "CALL" ? barClose < pos.level : barClose > pos.level;
    if (back) return { reason: "bar_close_against_level", barClose, level: pos.level };
  }
  return null;
}

// ─── SIGNAL ──────────────────────────────────────────────────────────
// A 5-minute close above ANY high level is a CALL, below ANY low level is
// a PUT. When several are crossed the nearest to the close is taken as
// "the broken level", since that is the one the stop references; all of
// them are logged.
function detectSignal(close, L) {
  if (!Number.isFinite(close) || !levelsComplete(L)) return null;
  const up = HIGH_LEVELS.filter(k => close > L[k]);
  const dn = LOW_LEVELS.filter(k => close < L[k]);
  if (up.length && dn.length) {
    // Cannot be above every high and below every low at once unless the
    // levels are degenerate (e.g. a zero-width pre-market). Refuse rather
    // than pick a side.
    return { direction: null, reason: "degenerate_levels", crossed: up.concat(dn) };
  }
  if (up.length) {
    const nearestKey = up.reduce((a, k) => Math.abs(close - L[k]) < Math.abs(close - L[a]) ? k : a, up[0]);
    return { direction: "CALL", levelKey: nearestKey, level: L[nearestKey], crossed: up };
  }
  if (dn.length) {
    const nearestKey = dn.reduce((a, k) => Math.abs(close - L[k]) < Math.abs(close - L[a]) ? k : a, dn[0]);
    return { direction: "PUT", levelKey: nearestKey, level: L[nearestKey], crossed: dn };
  }
  return null;
}

// Near ⇒ enter at the next bar's open. Far ⇒ arm a retest.
function classifyDistance(close, level, avgRng) {
  if (!Number.isFinite(avgRng)) {
    return { far: OPS.insufficientRangeMeansFar, distance: Math.abs(close - level), avgRange: null, threshold: null };
  }
  const threshold = FAR_MULTIPLE * avgRng;
  const distance = Math.abs(close - level);
  return { far: distance > threshold, distance, avgRange: avgRng, threshold };
}

// A retest is complete when price has returned to the level and then a
// bar closes holding the breakout side.
function retestProgress(pending, bar) {
  const touched = pending.direction === "CALL"
    ? bar.l <= pending.level
    : bar.h >= pending.level;
  if (!pending.returned && touched) return { returned: true, confirmed: false };
  if (pending.returned) {
    const holds = pending.direction === "CALL" ? bar.c > pending.level : bar.c < pending.level;
    if (holds) return { returned: true, confirmed: true };
  }
  return { returned: !!pending.returned, confirmed: false };
}

// ─── MARKET CONTEXT ──────────────────────────────────────────────────
// Independent of every decision above. One line per day, SPY and QQQ,
// from real bars: the RTH open, close, high and low, and the open-to-close
// return. Exists so a weak shadow result can later be separated from a
// weak market, instead of the two being confounded.
async function logMarketContext(state, today) {
  if (state.contextLoggedFor === today) return;
  const startISO = new Date(Date.now() - 2 * 86400000).toISOString();
  const out = {};
  for (const sym of ["SPY", "QQQ"]) {
    if (!budgetLeft()) return;
    const bars = await getBars(sym, startISO, null);
    const rth = bars
      .map(b => ({ b, ny: nyParts(new Date(b.t)) }))
      .filter(x => x.ny.date === today && x.ny.min >= NY_RTH_OPEN && x.ny.min < NY_RTH_CLOSE)
      .map(x => x.b);
    if (!rth.length) { out[sym] = null; continue; }
    const open = rth[0].o, close = rth[rth.length - 1].c;
    const hl = hiLo(rth);
    out[sym] = {
      open, close, high: hl.high, low: hl.low, bars: rth.length,
      retPct: +(((close - open) / open) * 100).toFixed(3),
    };
  }
  try {
    fs.appendFileSync(CONTEXT_FILE, JSON.stringify({
      type: "market_context",
      schemaVersion: SCHEMA_VERSION,
      specVersion: SPEC_VERSION,
      day: today,
      feedMode: FEED_MODE,
      feedRequested: FEED || "default",
      spy: out.SPY ?? null,
      qqq: out.QQQ ?? null,
      loggedAt: new Date().toISOString(),
    }) + "\n");
    state.contextLoggedFor = today;
  } catch (e) { warn(`market context append failed: ${e.message}`); }
}

// ─── THE PROBE RUN ───────────────────────────────────────────────────
// Three stock quotes (default feed, iex, sip) then three option quotes
// (default, indicative, opra) for one at-the-money SPY contract, and ONE
// quote_probe record carrying all six. Returns the record, or null when
// it did not run; no caller branches on either.
//
// The gates are checked here and not by the caller, so there is exactly
// one place that decides whether a probe happens.
async function runQuoteProbe(state, today, nowNy, nowMs = Date.now()) {
  // Market hours only: the regular New York session. A quote's age
  // outside it measures the length of the break, not the feed.
  if (!(nowNy.min >= NY_RTH_OPEN && nowNy.min < NY_RTH_CLOSE)) return null;
  // At most once every five minutes, across cycles and across process
  // restarts, because the stamp lives in state.
  const last = Number(state.lastProbeMs);
  if (Number.isFinite(last) && nowMs - last < PROBE_MIN_INTERVAL_MS) return null;
  if (!probeBudgetLeft()) return null;

  state.lastProbeMs = nowMs;      // claimed BEFORE the requests, so a run
                                  // that dies mid-probe cannot re-probe
                                  // immediately on the next cycle
  const stock = {};
  for (const feed of PROBE_STOCK_FEEDS) {
    const url = `${DATA_BASE}/stocks/${PROBE_SYMBOL}/quotes/latest`
      + (feed ? `?feed=${feed}` : "");
    stock[feed || "default"] = await probeGet(url, b => b?.quote, nowMs);
  }

  // The spot the contract is chosen from: the default-feed quote's mid if
  // it answered, else whichever feed did. No extra request for it.
  const mid = r => (r && Number.isFinite(r.ap) && Number.isFinite(r.bp))
    ? (r.ap + r.bp) / 2 : null;
  const spot = mid(stock.default) ?? mid(stock.iex) ?? mid(stock.sip) ?? null;
  const occ = probeOccSymbol(PROBE_SYMBOL, spot, nowNy.date);

  const option = {};
  for (const feed of PROBE_OPTION_FEEDS) {
    const key = feed || "default";
    if (!occ) { option[key] = { status: null, t: null, ap: null, bp: null, ageSec: null, error: "no_contract" }; continue; }
    const url = `https://data.alpaca.markets/v1beta1/options/quotes/latest?symbols=${occ}`
      + (feed ? `&feed=${feed}` : "");
    option[key] = await probeGet(url, b => b?.quotes?.[occ], nowMs);
  }

  const rec = {
    day: today, seq: `probe_${nowNy.min}`, probeVersion: PROBE_VERSION,
    symbol: PROBE_SYMBOL, nyMin: nowNy.min, spot,
    optionSymbol: occ, expirySource: "today_constructed",
    stock, option,
    probeRequests, requestCount: budget.requests,
    probedAt: new Date(nowMs).toISOString(),
  };
  logRecord(state, "quote_probe", rec);
  return rec;
}

// ─── BAR FEED COMPARE — MEASUREMENT ONLY ─────────────────────────────
// The quote probe answers "is the PRICE live". This answers the other
// half: is the BAR the same bar on both feeds? Every level in this repo
// is built from 5-minute bars fetched with no feed parameter, so if the
// account resolves "default" to IEX then pdh, pml and or15h are IEX
// highs — a materially different number from the consolidated one — and
// nothing currently measures the gap. This does, with numbers.
//
// Hard contract, enforced by test_bar_compare.mjs:
//   • reads only — no order, no Telegram, no alpaca(), no state but its
//     own timestamp, and no decision, entry, exit or level consults it;
//   • it does NOT touch FEED, so every other request in this file still
//     asks for exactly what it asked for before;
//   • 12 requests per run at most (6 symbols × 2 feeds), and those 12
//     are ALSO charged to the shared budget, so it cannot crowd out
//     LAB's real orders on the shared account;
//   • once per 15 minutes, in the regular session only, and only once
//     the first half hour is over (10:00 New York), so the opening
//     range it reports on is already closed;
//   • never logs a header, a key, or a response body — only counts,
//     derived statistics, an HTTP status and a short error slug.
//
// WINDOW. The brief asks for the CURRENT day's bars, and also (item 4)
// for the previous day's high and low on each feed. The second cannot
// come from the first, so one request per feed covers the last
// BARCMP_LOOKBACK_DAYS days — the same window computeLevels uses — and
// both feeds are asked for the identical `start`, which is what makes
// the two responses comparable. The request count is unchanged.
const BARCMP_VERSION         = 1;
const BARCMP_MAX_REQUESTS    = 12;               // 6 symbols × 2 feeds
const BARCMP_MIN_INTERVAL_MS = 15 * 60 * 1000;
const BARCMP_FEEDS           = [null, "iex"];
const BARCMP_LOOKBACK_DAYS   = 5;
// The compare answered its question on 2026-12-11 and the answer is now
// built into the code, so it stops paying for itself. After this New
// York date it does not run at all — no request, no record, no entry in
// state — and the twelve requests a cycle go back to the shadow. The
// quote probe is a different measurement and is NOT affected.
const BARCMP_LAST_DAY        = "2026-12-15";
// A bar is COMPLETE only once 20 minutes have passed since its own
// close, which is 25 minutes after its stamp. The feed is measurably
// released ~15 minutes after the stamp, so this clears the release lag
// with five minutes to spare: a bar one feed simply has not published
// yet must never be counted as a bar the two feeds DISAGREE about.
const BARCMP_COMPLETE_AFTER_CLOSE_MS = 20 * 60 * 1000;
const NY_BARCMP_START        = 10 * 60;          // 10:00 New York
let barCmpRequests = 0;

// Both ceilings in one place, the shared budget consulted FIRST, exactly
// as the quote probe does it.
function barCmpBudgetLeft() {
  if (barCmpRequests >= BARCMP_MAX_REQUESTS) return false;
  return budgetLeft();
}

// One bars request. Deliberately NOT paged: paging would make the
// ceiling a guess instead of a number, and five days of 5-minute bars is
// an order of magnitude inside the 10000 limit. `truncated` reports a
// next_page_token rather than hiding it, so a silently cut window would
// show up in the record instead of looking like missing bars.
// Returns a flat result and NEVER throws. The error slug comes from the
// probe's own slugger, which cannot emit a key or a body.
async function barCmpGetBars(symbol, startISO, feed, nowMs = Date.now()) {
  if (!barCmpBudgetLeft()) {
    return { status: null, bars: null, truncated: null, error: "cmp_budget" };
  }
  barCmpRequests++;
  budget.requests++;          // charged to the SHARED budget as well
  let status = null;
  try {
    const q = [
      `timeframe=5Min`, `start=${encodeURIComponent(startISO)}`,
      `adjustment=raw`, `limit=10000`,
    ];
    if (feed) q.push(`feed=${feed}`);
    const res = await fetchWithTimeout(
      `${DATA_BASE}/stocks/${symbol}/bars?${q.join("&")}`, { headers: HEADERS });
    status = res.status;
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    if (status < 200 || status >= 300) {
      return { status, bars: null, truncated: null,
               error: probeErrorSlug(body) || "http_error" };
    }
    const bars = body && Array.isArray(body.bars) ? body.bars : null;
    if (!bars) return { status, bars: null, truncated: null, error: "no_bars" };
    return { status, bars, truncated: !!(body && body.next_page_token), error: null };
  } catch (e) {
    const name = e && e.name === "AbortError" ? "timeout" : "fetch_failed";
    return { status, bars: null, truncated: null, error: name };
  }
}

// ── the arithmetic, all of it pure so it can be tested on fixtures ──
const r4 = x => (Number.isFinite(x) ? +x.toFixed(4) : null);
const r5 = x => (Number.isFinite(x) ? +x.toFixed(5) : null);
const r3 = x => (Number.isFinite(x) ? +x.toFixed(3) : null);

function barCmpMedian(xs) {
  if (!Array.isArray(xs) || !xs.length) return null;
  const s = [...xs].sort((p, q) => p - q);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function barCmpStats(abs, pct) {
  const mean = xs => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);
  return {
    n: abs.length,
    meanAbs:    r4(mean(abs)),
    medianAbs:  r4(barCmpMedian(abs)),
    maxAbs:     abs.length ? r4(Math.max(...abs)) : null,
    meanAbsPct:   r5(mean(pct)),
    medianAbsPct: r5(barCmpMedian(pct)),
    maxAbsPct:    pct.length ? r5(Math.max(...pct)) : null,
  };
}

// A bar with an unparsable stamp is dropped, not guessed at: nyParts
// throws on an Invalid Date, so the stamp is parsed before it is used.
function barCmpTag(bars) {
  const out = [];
  for (const b of (Array.isArray(bars) ? bars : [])) {
    const ms = Date.parse(b && b.t);
    if (!Number.isFinite(ms)) continue;
    const ny = nyParts(new Date(ms));
    if (!Number.isFinite(ny.min)) continue;
    out.push({ b, ms, ny });
  }
  return out;
}

const barCmpWindow = (tagged, day, from, to) =>
  tagged.filter(x => x.ny.date === day && x.ny.min >= from && x.ny.min < to);

// The previous session, by the SAME rule computeLevels uses, so the high
// and low reported here are the pdh/pdl a level set would have taken
// from this feed. Each feed is resolved independently: a feed with fewer
// bars can land on a different date, and that is itself a finding.
function barCmpPrevRth(tagged, day) {
  const n = new Map();
  for (const x of tagged) {
    if (!(x.ny.date < day)) continue;
    if (!n.has(x.ny.date)) n.set(x.ny.date, 0);
    if (x.ny.min >= NY_RTH_OPEN && x.ny.min < NY_RTH_CLOSE) n.set(x.ny.date, n.get(x.ny.date) + 1);
  }
  const eligible = [...n.entries()]
    .filter(([, c]) => c >= PREV_RTH_MIN_BARS).map(([d]) => d).sort();
  const date = eligible[eligible.length - 1] || null;
  const bars = date
    ? tagged.filter(x => x.ny.date === date && x.ny.min >= NY_RTH_OPEN && x.ny.min < NY_RTH_CLOSE)
    : [];
  return { date, bars };
}

// One window's high and low on both feeds, and the signed gap. `differs`
// is null — not false — when either side has no bars, because "no data"
// is not "the same data".
function barCmpRange(aTagged, bTagged, extra = {}) {
  const A = hiLo(aTagged.map(x => x.b));
  const B = hiLo(bTagged.map(x => x.b));
  const gap = (p, q) => (Number.isFinite(p) && Number.isFinite(q) ? r4(p - q) : null);
  const diffHigh = gap(A.high, B.high);
  const diffLow  = gap(A.low,  B.low);
  return {
    default: { high: A.high, low: A.low, n: A.n,
               ...(extra.aDate !== undefined ? { date: extra.aDate } : {}) },
    iex:     { high: B.high, low: B.low, n: B.n,
               ...(extra.bDate !== undefined ? { date: extra.bDate } : {}) },
    diffHigh, diffLow,
    differs: (diffHigh === null || diffLow === null) ? null
      : (diffHigh !== 0 || diffLow !== 0),
  };
}

// Bar-for-bar, matched on the stamp, over the day's COMPLETE bars only.
// Percentages are taken against the default feed's own value, which is
// the number every bot in this repo actually decides on.
// `comparable` is false when either feed sent no usable bars array at
// all. Without it, a feed that answered 403 would be recorded as a feed
// that is MISSING every bar the other one has, which reads as a finding
// about the feed instead of a failed request.
function barCmpCommon(aTagged, bTagged, day, nowMs, comparable = true) {
  const complete = x => nowMs - (x.ms + BAR_MS) > BARCMP_COMPLETE_AFTER_CLOSE_MS;
  const inDay = x => x.ny.date === day
    && x.ny.min >= NY_PREMARKET_START && x.ny.min < NY_RTH_CLOSE;
  const pick = tagged => {
    const m = new Map();
    for (const x of tagged) if (inDay(x) && complete(x)) m.set(x.b.t, x.b);
    return m;
  };
  const aMap = pick(aTagged), bMap = pick(bTagged);

  const S = { h: [[], []], l: [[], []], c: [[], []] };
  const volRatios = [];
  let missing = 0;
  for (const [t, a] of aMap) {
    const b = bMap.get(t);
    if (!b) { missing++; continue; }
    for (const k of ["h", "l", "c"]) {
      if (!Number.isFinite(a[k]) || !Number.isFinite(b[k])) continue;
      const d = Math.abs(a[k] - b[k]);
      S[k][0].push(d);
      if (a[k] !== 0) S[k][1].push((d / Math.abs(a[k])) * 100);
    }
    if (Number.isFinite(a.v) && Number.isFinite(b.v) && a.v > 0) volRatios.push(b.v / a.v);
  }
  return {
    rule: "closed_over_20min",
    completeAfterCloseSec: BARCMP_COMPLETE_AFTER_CLOSE_MS / 1000,
    comparable,
    nDefault: aMap.size, nIex: bMap.size,
    n: comparable ? aMap.size - missing : 0,
    // Null, not a count, when one side never answered.
    missingInIex: comparable ? missing : null,
    h: barCmpStats(...S.h), l: barCmpStats(...S.l), c: barCmpStats(...S.c),
    volRatioMedian: r3(barCmpMedian(volRatios)), volRatioN: volRatios.length,
  };
}

// What a feed's response says on its own: how many bars it returned, how
// many fall in each of the two windows the brief names, and how old its
// newest bar is measured from that bar's CLOSE. That last number is the
// one that says whether a feed publishes a bar when the bar ends.
function barCmpSide(res, day, nowMs) {
  const status = res && res.status !== undefined ? res.status : null;
  if (!res || !Array.isArray(res.bars)) {
    return {
      status, error: (res && res.error) || "no_response",
      bars: null, truncated: null,
      windows: { premarket: null, rth: null }, latest: null,
    };
  }
  const tagged = barCmpTag(res.bars);
  const last = tagged.length
    ? tagged.reduce((acc, x) => (x.ms > acc.ms ? x : acc), tagged[0]) : null;
  return {
    status, error: res.error || null,
    bars: res.bars.length, truncated: !!res.truncated,
    windows: {
      premarket: barCmpWindow(tagged, day, NY_PREMARKET_START, NY_RTH_OPEN).length,
      rth:       barCmpWindow(tagged, day, NY_RTH_OPEN, NY_RTH_CLOSE).length,
    },
    latest: last
      ? { t: last.b.t, ageSecFromClose: Math.round((nowMs - (last.ms + BAR_MS)) / 1000) }
      : null,
  };
}

// Everything the record says about one symbol, from the two responses.
// Pure: no clock, no network, no state — so every number below is tested
// on fixtures rather than asserted by eye.
function compareBars(symbol, day, aRes, bRes, nowMs = Date.now()) {
  const aT = barCmpTag(aRes && aRes.bars);
  const bT = barCmpTag(bRes && bRes.bars);
  const aPrev = barCmpPrevRth(aT, day), bPrev = barCmpPrevRth(bT, day);
  const win = (t, from, to) => barCmpWindow(t, day, from, to);
  // Both sides must actually have answered with a bars array before any
  // difference between them means anything.
  const comparable = !!(aRes && Array.isArray(aRes.bars)
                     && bRes && Array.isArray(bRes.bars));
  return {
    symbol, barCmpVersion: BARCMP_VERSION,
    feeds: {
      default: barCmpSide(aRes, day, nowMs),
      iex:     barCmpSide(bRes, day, nowMs),
    },
    common: barCmpCommon(aT, bT, day, nowMs, comparable),
    ranges: {
      or15:      barCmpRange(win(aT, NY_RTH_OPEN, NY_OR15_END),
                             win(bT, NY_RTH_OPEN, NY_OR15_END)),
      premarket: barCmpRange(win(aT, NY_PREMARKET_START, NY_RTH_OPEN),
                             win(bT, NY_PREMARKET_START, NY_RTH_OPEN)),
      prevDay:   barCmpRange(aPrev.bars, bPrev.bars,
                             { aDate: aPrev.date, bDate: bPrev.date }),
    },
    comparedAt: new Date(nowMs).toISOString(),
  };
}

// The run: two requests per symbol, one bar_compare record per symbol.
// Returns the records, or null when it did not run; no caller branches on
// either. Every gate lives here, so there is exactly one place that
// decides whether a compare happens.
async function runBarCompare(state, today, nowNy, nowMs = Date.now()) {
  // Retired after BARCMP_LAST_DAY. Checked first, before the clock and
  // before either ceiling, so that from 2026-12-16 the compare costs
  // exactly nothing. The New York date is compared as a string, which is
  // what ISO dates are ordered by.
  if (String(nowNy.date) > BARCMP_LAST_DAY) return null;
  // The regular session only, and only after the first half hour has
  // closed: before 10:00 New York the opening range is still forming and
  // a feed that simply has not published yet would read as a disagreement.
  if (!(nowNy.min >= NY_BARCMP_START && nowNy.min < NY_RTH_CLOSE)) return null;
  // At most once every fifteen minutes, across cycles and across process
  // restarts, because the stamp lives in state.
  const last = Number(state.lastBarCmpMs);
  if (Number.isFinite(last) && nowMs - last < BARCMP_MIN_INTERVAL_MS) return null;
  if (!barCmpBudgetLeft()) return null;

  state.lastBarCmpMs = nowMs;     // claimed BEFORE the requests, so a run
                                  // that dies mid-compare cannot restart
                                  // it on the next cycle
  const startISO = new Date(nowMs - BARCMP_LOOKBACK_DAYS * 86400000).toISOString();
  const out = [];
  for (const sym of SYMBOLS) {
    const res = {};
    // The SAME start for both feeds. Anything else would compare two
    // different windows and call the difference a feed difference.
    for (const feed of BARCMP_FEEDS) {
      res[feed || "default"] = await barCmpGetBars(sym, startISO, feed, nowMs);
    }
    const rec = {
      day: today, seq: `barcmp_${nowNy.min}`, nyMin: nowNy.min, start: startISO,
      ...compareBars(sym, today, res.default, res.iex, nowMs),
      barCmpRequests, requestCount: budget.requests,
    };
    logRecord(state, "bar_compare", rec);
    out.push(rec);
  }
  return out;
}

// ─── A BAR THE SIGNAL FEED DID NOT SEND ──────────────────────────────
// Recorded, never substituted. Only stamps the DEFAULT feed has already
// published are considered, and the default feed runs about ten minutes
// behind the signal feed, so by the time a stamp appears here the signal
// feed has had its chance and genuinely did not send it. Today's regular
// session only, from 09:45 New York, because that is the only window a
// signal is ever evaluated in — iex carries almost no pre-market bar and
// counting those would report a gap the strategy never looks at.
//
// Returns the missing stamps. Nothing branches on the return value; it
// exists so the test can read what was found without parsing the log.
// Version 2. Version 1 compared the two feeds over two DIFFERENT
// windows — rangeBars from the session open, sigBars from sinceISO —
// and so reported every default bar older than sinceISO as missing: 75
// bars a cycle instead of the 1-2 the signal window covers. It wrote
// 2721 records for 426 (symbol, bar) pairs on 2026-12-14. The field is
// in the record so the two generations can be told apart by a filter
// instead of by a timestamp.
// Version 3. The detector is no longer a comparison of two windows.
//
// Version 2 asked: is there a default bar, at or after sinceISO, that
// the signal feed did not send? That question is nearly unanswerable,
// because of the very lag this whole split exists for. A default bar
// stamped T is published about eleven minutes after it closes, so it
// first appears around T+16. By then the signal feed, which publishes
// about 58 seconds after a close, has sent T+5, T+10 and T+15, and
// lastBarSeen — hence sinceISO — sits at about T+15. The default bar at
// T is therefore ALWAYS older than the window and never examined. The
// only case v2 could see was a signal feed that had stopped sending
// anything newer at all, which is not the case anyone cares about.
//
// Version 3 asks the answerable question instead: has the signal feed
// moved PAST this stamp without ever sending it? That needs memory, so
// every stamp the signal feed delivers is kept in state (per symbol, per
// day) as it arrives, and a default bar is a gap when
//
//     it is closed, and
//     its stamp is strictly older than lastBarSeen — the newest bar the
//       signal feed has actually delivered, which is the proof that the
//       feed passed this stamp rather than merely being behind — and
//       its stamp is not in that memory.
//
// Strictly older, not "or equal": only a NEWER delivered bar proves a
// skip. A feed that has simply stopped sending leaves lastBarSeen where
// it is and reports nothing, which is the honest answer — "behind" and
// "skipped" are not the same thing and cannot be told apart.
//
// No extra request: both arrays are the ones processSymbol already
// fetched for the range and the signal.
const MISSING_VERSION = 3;
// Its own dedupe store, per symbol, because the shared `seen` ring did
// not hold: 426 keys against SEEN_CAP = 400 meant the oldest were
// spliced off and re-logged on the next cycle (~7 times each), and
// measuring the live state_shadow_b.json showed 399 of its 400 keys
// taken by this one type — the ring had evicted every `levels` and
// `signal` key as well. A whole session is 78 five-minute bars, so this
// cap is one the day cannot reach; it exists to bound the state file,
// not to do the deduping.
const MISSING_SEEN_PER_SYMBOL = 200;
// The delivered-stamp memory is bounded the same way. Only stamps in
// the window the detector ever asks about are kept — today's session
// from 09:45 New York — which is at most 75 five-minute bars a symbol,
// so this cap cannot be reached either and the state file cannot grow
// without limit.
const SIG_SEEN_PER_SYMBOL = 400;

// A per-symbol list in state, bounded, rebuilt if it was corrupted.
function missingStateList(state, field, symbol, cap) {
  const all = state[field] && typeof state[field] === "object" && !Array.isArray(state[field])
    ? state[field] : (state[field] = {});
  const list = Array.isArray(all[symbol]) ? all[symbol] : (all[symbol] = []);
  if (list.length > cap) list.splice(0, list.length - cap);
  return list;
}

function missingAlreadyLogged(state, symbol, stamp) {
  const list = missingStateList(state, "missingLogged", symbol, MISSING_SEEN_PER_SYMBOL);
  if (list.includes(stamp)) return true;
  list.push(stamp);
  if (list.length > MISSING_SEEN_PER_SYMBOL) {
    list.splice(0, list.length - MISSING_SEEN_PER_SYMBOL);
  }
  return false;
}

// Remember every stamp the SIGNAL feed delivered, as it arrives. Stored
// as the parsed instant, so one instant spelled "…:00Z" by one feed and
// "…:00.000Z" by the other is one entry and not two.
//
// Only today's session from 09:45 New York is kept: that is the only
// window the detector asks about, and bounding it there keeps the state
// file to at most 75 entries a symbol instead of a whole extended day.
// Returns the set, for the caller's own membership test.
function noteSignalBarsSeen(state, symbol, today, sigBars) {
  const list = missingStateList(state, "sigSeen", symbol, SIG_SEEN_PER_SYMBOL);
  const seen = new Set();
  for (const v of list) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) seen.add(t);
  }
  for (const b of (Array.isArray(sigBars) ? sigBars : [])) {
    const ms = Date.parse(b && b.t);
    if (!Number.isFinite(ms)) continue;
    if (seen.has(ms)) continue;
    const ny = nyParts(new Date(ms));
    if (ny.date !== today) continue;
    if (ny.min < NY_OR15_END || ny.min >= NY_RTH_CLOSE) continue;
    seen.add(ms);
    list.push(new Date(ms).toISOString());
  }
  if (list.length > SIG_SEEN_PER_SYMBOL) {
    list.splice(0, list.length - SIG_SEEN_PER_SYMBOL);
  }
  return seen;
}

function noteMissingSignalBars(state, symbol, today, rangeBars, sigBars, lastSeenISO, nowMs = Date.now()) {
  // Recorded FIRST and unconditionally: this cycle's delivered stamps
  // are part of the memory before anything is judged against it.
  const delivered = noteSignalBarsSeen(state, symbol, today, sigBars);
  const closed = t => nowMs >= t + BAR_MS;
  // The high-water mark: the newest bar the signal feed has delivered.
  // Without one — the first cycle of a day — nothing can be proven
  // skipped, so nothing is reported.
  // A STRING, parsed. Date.parse(12345) does not fail — it coerces to
  // "12345" and reads it as the year 12345, which would put the mark
  // far in the future and make every bar of the day a gap. A corrupt
  // state file is exactly where such a value comes from.
  const hwm = typeof lastSeenISO === "string" ? Date.parse(lastSeenISO) : NaN;
  if (!Number.isFinite(hwm)) return [];

  const missing = [];
  for (const b of (Array.isArray(rangeBars) ? rangeBars : [])) {
    // The stamp is parsed FIRST and on its own: nyParts throws on an
    // Invalid Date, so an unparsable stamp must be dropped here and not
    // as a side effect of any later test.
    const ms = Date.parse(b && b.t);
    if (!Number.isFinite(ms)) continue;
    if (!closed(ms)) continue;
    // The signal feed must have moved PAST this stamp. Equal is not
    // past: that bar is the high-water mark itself, and it was
    // delivered.
    if (!(ms < hwm)) continue;
    if (delivered.has(ms)) continue;
    const ny = nyParts(new Date(ms));
    if (ny.date !== today) continue;
    if (ny.min < NY_OR15_END || ny.min >= NY_RTH_CLOSE) continue;
    missing.push(b.t);
    // One record per (symbol, bar) for the life of the day, whatever
    // happens to the shared ring. Checked BEFORE logRecord, so a stamp
    // already reported costs nothing at all.
    if (missingAlreadyLogged(state, symbol, String(b.t))) continue;
    logRecord(state, "signal_bar_missing", {
      day: today, symbol, barTime: b.t, seq: "iex_missing",
      missingVersion: MISSING_VERSION,
      signalFeed: SIGNAL_FEED, defaultFeedRequested: FEED || "default",
      nyMin: ny.min,
      // What the gap was judged against: the newest bar the signal feed
      // had delivered, and how many of its stamps are remembered.
      signalHighWater: lastSeenISO, sigSeenCount: delivered.size,
      // The default feed's own bar, for scale only. It is NOT used for
      // any decision and no signal is evaluated for this stamp.
      defaultBar: { o: b.o, h: b.h, l: b.l, c: b.c, v: b.v },
      substituted: false,
    });
  }
  return missing;
}

// ─── PER-SYMBOL WORK ─────────────────────────────────────────────────
async function processSymbol(state, symbol, today, gates) {
  const L = state.levels[symbol];
  if (!levelsComplete(L)) return;

  const pos = state.open[symbol] || null;

  // 1) An open position gets its option sampled every run, so the
  //    emergency stop and the ladder peak are as fresh as the 60s cycle
  //    allows. This is the only per-cycle option request.
  if (pos) {
    const legs = await getQuoteLegs(pos.optionSymbol);
    if (legs) {
      const pct = ((legs.mid - pos.entryMid) / pos.entryMid) * 100;
      pos.lastPct = +pct.toFixed(2);
      pos.samples = (pos.samples || 0) + 1;
      if (!Number.isFinite(pos.peakPct) || pct > pos.peakPct) pos.peakPct = +pct.toFixed(2);
      const ex = decideExit(pos, null, pct, utcMin(), gates);
      if (ex) { await closeShadow(state, symbol, pos, ex, legs, null, today); return; }
    }
  }

  // 2) New completed 5-minute bars since the last one seen.
  //
  // TWO fetches, and which is which matters:
  //   rangeBars — the DEFAULT feed, from TODAY'S SESSION OPEN. Its only
  //     consumer is avgRange5 below, which averages the trailing
  //     completed RTH bars of the same day and needs at least
  //     OPS.avgRangeMinBars of them. Starting this request at sinceISO
  //     gave it a one-bar window, so it returned null on all 305 signals
  //     from 12-08 to 12-14 and every one of them was forced `far`.
  //     Still ONE request: a whole session is 78 five-minute bars,
  //     two orders of magnitude inside the 10000 limit, so getBars takes
  //     a single page. The threshold must not be computed from iex,
  //     whose 5-minute range is measurably narrower.
  //   sigBars — SIGNAL_FEED, from sinceISO. It only ever needs the bars
  //     that closed since the last one it saw.
  const sinceISO = state.lastBarSeen[symbol]
    || new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const rangeStartISO = sessionStartISO() || sinceISO;
  const rangeBars = await getBars(symbol, rangeStartISO, null);
  const sigBars = await getSignalBars(symbol, sinceISO, null);
  // Only bars that are strictly newer AND fully closed (a bar stamped at
  // T covers [T, T+5m), so it is complete once now >= T+5m).
  const nowMs = Date.now();
  const fresh = sigBars.filter(b => {
    const t = new Date(b.t).getTime();
    return String(b.t) > String(state.lastBarSeen[symbol] || "") && nowMs >= t + BAR_MS;
  }).sort((a, b) => String(a.t).localeCompare(String(b.t)));

  // A bar the default feed has and the signal feed does not is RECORDED
  // and then left alone. It is never filled in from the default feed:
  // substituting one would price a decision from a bar the signal feed
  // never published, which is the whole thing this split is meant to
  // avoid. The consequence is simply that no signal is evaluated for
  // that stamp — lastBarSeen only ever advances over bars the signal
  // feed actually sent.
  noteMissingSignalBars(state, symbol, today, rangeBars, sigBars,
    state.lastBarSeen[symbol], nowMs);

  // 2.5) A pending entry armed on an EARLIER cycle, due now. This runs
  //      before the loop and regardless of whether any new bar closed,
  //      because the entry is owed at the next bar's open and must not
  //      wait for that bar to close. It is the retry path for a quote
  //      that failed, and the expiry path once the window is gone.
  await tryPendingEntry(state, symbol, today, gates, sigBars);

  if (!fresh.length) return;

  for (const bar of fresh) {
    state.lastBarSeen[symbol] = bar.t;
    const nyb = nyParts(new Date(bar.t));
    if (nyb.date !== today) continue;
    if (nyb.min < NY_OR15_END) continue;  // levels are not complete before 09:45 NY

    const open = state.open[symbol] || null;

    // 2a) Exits first, on the bar close.
    if (open) {
      const ex = decideExit(open, bar.c, open.lastPct, utcMin(), gates);
      if (ex) { await closeShadow(state, symbol, open, ex, null, bar, today); continue; }
      continue; // SUGGESTION: no new entry while a shadow trade is open
    }

    // 2b) A pending entry is NOT filled here. It is handled by
    //     tryPendingEntry(), before this loop and again after it, so the
    //     fill lands in the first cycle after the signal bar ended rather
    //     than a whole bar later when the next bar finally closes.
    const pend = state.pending[symbol];
    if (pend && pend.kind === "enter_next_open") continue;

    // 2c) A retest arm progresses.
    if (pend && pend.kind === "retest") {
      const prog = retestProgress(pend, bar);
      pend.returned = prog.returned;
      if (prog.confirmed) {
        // Confirmed: fill at the NEXT bar's open, like the near case. A
        // close that has already happened cannot be bought, and the fill
        // is owed the moment that next bar opens — not when it closes.
        const openMs = new Date(bar.t).getTime() + BAR_MS;
        state.pending[symbol] = {
          ...pend, kind: "enter_next_open", via: "retest", confirmBar: bar.t,
          nextBarOpenMs: openMs, nextBarOpenAt: new Date(openMs).toISOString(), attempts: 0,
        };
        logRecord(state, "signal", {
          day: today, symbol, barTime: bar.t, seq: "retest_confirmed",
          direction: pend.direction, levelKey: pend.levelKey, level: pend.level,
          rangeBarsCount: rangeBars.length,
          close: bar.c, nextBarOpenAt: new Date(openMs).toISOString(),
          decision: "armed_entry", reason: "retest_confirmed",
        });
      }
      continue;
    }

    // 2d) Fresh signal.
    if (!canEnter(state, symbol, today)) continue;
    const sig = detectSignal(bar.c, L);
    if (!sig) continue;
    if (!sig.direction) {
      logRecord(state, "signal", {
        day: today, symbol, barTime: bar.t, seq: "degenerate",
        close: bar.c, levels: L, decision: "skipped", reason: sig.reason, crossed: sig.crossed,
        rangeBarsCount: rangeBars.length,
      });
      continue;
    }
    if (utcMin() >= gates.lastEntryUtc) {
      logRecord(state, "signal", {
        day: today, symbol, barTime: bar.t, seq: "late",
        direction: sig.direction, levelKey: sig.levelKey, level: sig.level, close: bar.c,
        decision: "skipped", reason: "past_last_entry",
        rangeBarsCount: rangeBars.length,
      });
      continue;
    }

    // The far/near threshold, from the DEFAULT feed's bars. Never from
    // sigBars: iex's 5-minute range is narrower, a narrower range is a
    // lower threshold, and a lower threshold silently reclassifies `far`
    // signals as `near` — an entry the spec would have made wait for a
    // retest. The rule itself (avgRange5, FAR_MULTIPLE) is unchanged.
    const rng = avgRange5(rangeBars, today, bar.t);
    const dist = classifyDistance(bar.c, sig.level, rng);
    const common = {
      day: today, symbol, barTime: bar.t,
      direction: sig.direction, levelKey: sig.levelKey, level: sig.level,
      crossed: sig.crossed, close: bar.c, bar: { o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v },
      levels: L, distance: +dist.distance.toFixed(4),
      avgRange5: dist.avgRange == null ? null : +dist.avgRange.toFixed(4),
      farThreshold: dist.threshold == null ? null : +dist.threshold.toFixed(4),
      farMultiple: FAR_MULTIPLE,
      // How many DEFAULT-feed bars the range was averaged over. A null
      // avgRange5 next to a count under OPS.avgRangeMinBars says the
      // window was short; next to a healthy count it would mean
      // something else entirely.
      rangeBarsCount: rangeBars.length,
    };
    if (dist.far) {
      state.pending[symbol] = {
        kind: "retest", direction: sig.direction, levelKey: sig.levelKey,
        level: sig.level, armedAt: bar.t, returned: false,
      };
      logRecord(state, "signal", { ...common, seq: "far", decision: "armed_retest", reason: "far_from_level" });
    } else {
      const openMs = new Date(bar.t).getTime() + BAR_MS;
      state.pending[symbol] = {
        kind: "enter_next_open", direction: sig.direction, levelKey: sig.levelKey,
        level: sig.level, signalBar: bar.t, via: "near",
        nextBarOpenMs: openMs, nextBarOpenAt: new Date(openMs).toISOString(), attempts: 0,
      };
      logRecord(state, "signal", {
        ...common, seq: "near", decision: "armed_entry", reason: "near_level",
        nextBarOpenAt: new Date(openMs).toISOString(),
      });
    }
  }

  // 2.6) A pending entry armed by THIS cycle's loop, already due. The
  //      signal bar closed at exactly the next bar's open, so by the time
  //      we got here that bar has opened and the fill is owed now — in
  //      this same cycle, seconds after the close, not 5 minutes later.
  await tryPendingEntry(state, symbol, today, gates, sigBars);
}

// SUGGESTION (owner-flagged, not a frozen rule): one shadow trade per
// symbol per day, and none while one is open.
function canEnter(state, symbol, today) {
  if (SUGGEST_BLOCK_WHILE_OPEN && state.open[symbol]) return false;
  const n = state.tradesToday[symbol] || 0;
  return n < SUGGEST_MAX_SHADOW_TRADES_PER_SYMBOL_PER_DAY;
}

// ─── THE PENDING ENTRY ───────────────────────────────────────────────
// Called EVERY cycle, and deliberately not from inside the closed-bar
// loop. The spec fills at the next bar's OPEN, so the moment that bar has
// opened the entry is due — waiting for it to close would be a full bar
// late and would price the option five minutes after the spot recorded
// beside it, which is two different instants in one record.
//
// Returns one of: "not_due" | "entered" | "retry" | "expired" | "skipped".
// Only "entered", "expired" and "skipped" clear the pending; "retry"
// leaves it armed so the next cycle tries again inside the window.
async function tryPendingEntry(state, symbol, today, gates, bars) {
  const pend = state.pending[symbol];
  if (!pend || pend.kind !== "enter_next_open") return "not_due";
  if (state.open[symbol]) return "not_due";   // SUGGESTION: one at a time

  const openMs = pend.nextBarOpenMs;
  if (!Number.isFinite(openMs)) { delete state.pending[symbol]; return "skipped"; }

  const nowMs = Date.now();
  if (nowMs < openMs) return "not_due";       // the bar has not opened yet

  const lagSec = Math.round((nowMs - openMs) / 1000);
  const base = {
    day: today, symbol, barTime: pend.nextBarOpenAt,
    direction: pend.direction, levelKey: pend.levelKey, level: pend.level,
    via: pend.via || "near", signalBarTime: pend.signalBar ?? pend.confirmBar ?? null,
    nextBarOpenAt: pend.nextBarOpenAt, entryLagSec: lagSec,
    attempts: (pend.attempts || 0) + 1,
  };

  // Too late: more than one bar has gone by. Refuse rather than fill at a
  // price the spec never pointed at, and say so in the log.
  if (nowMs >= openMs + ENTRY_MAX_BARS_LATE * BAR_MS) {
    delete state.pending[symbol];
    logRecord(state, "signal", {
      ...base, seq: "entry_window_expired",
      decision: "skipped", reason: "entry_window_expired",
      maxBarsLate: ENTRY_MAX_BARS_LATE,
    });
    return "expired";
  }

  if (!canEnter(state, symbol, today)) { delete state.pending[symbol]; return "skipped"; }
  if (utcMin() >= gates.lastEntryUtc) {
    delete state.pending[symbol];
    logRecord(state, "signal", {
      ...base, seq: "fill_too_late", decision: "skipped", reason: "past_last_entry_at_fill",
    });
    return "skipped";
  }

  // The spot at THIS moment: the new bar's own open when it is already
  // visible (no waiting for it to close), otherwise the latest quote.
  let spot = null, spotSource = null;
  const formed = (bars || []).find(b => new Date(b.t).getTime() === openMs);
  if (formed && Number.isFinite(formed.o)) { spot = formed.o; spotSource = "new_bar_open"; }
  if (spot === null) {
    const px = await getLatestStockPrice(symbol);
    if (Number.isFinite(px)) { spot = px; spotSource = "latest_quote"; }
  }
  if (spot === null) {
    pend.attempts = base.attempts;            // keep armed, retry next cycle
    logRecord(state, "signal", {
      ...base, seq: `no_spot_a${base.attempts}`, decision: "deferred",
      reason: budget.exhausted ? `budget_${budget.exhausted}` : "no_spot_retry_next_cycle",
    });
    return "retry";
  }

  const opt = await findOption(symbol, pend.direction, spot);
  if (!opt) {
    pend.attempts = base.attempts;            // keep armed, retry next cycle
    logRecord(state, "signal", {
      ...base, seq: `no_option_a${base.attempts}`, decision: "deferred",
      entrySpot: +spot.toFixed(4), entrySpotSource: spotSource,
      reason: budget.exhausted ? `budget_${budget.exhausted}` : "no_option_retry_next_cycle",
    });
    return "retry";
  }

  // The quote is in hand: stamp the instant it was taken, and the lag from
  // the bar open, so a late fill is visible in the data instead of hidden.
  const quoteAt = new Date();
  const quoteLagSec = Math.round((quoteAt.getTime() - openMs) / 1000);
  delete state.pending[symbol];

  const pos = {
    symbol, direction: pend.direction, levelKey: pend.levelKey, level: pend.level,
    via: pend.via || "near", fillBasis: "next_bar_open",
    signalBarTime: base.signalBarTime,
    entryBarTime: pend.nextBarOpenAt, nextBarOpenAt: pend.nextBarOpenAt,
    entrySpot: +spot.toFixed(4), entrySpotSource: spotSource,
    entryQuoteAt: quoteAt.toISOString(), entryLagSec: quoteLagSec,
    entryAttempts: base.attempts,
    optionSymbol: opt.symbol, strike: opt.strike, expiry: opt.expiry,
    entryBid: opt.legs.bid, entryAsk: opt.legs.ask, entryMid: opt.legs.mid,
    qty: 1, peakPct: 0, lastPct: 0, samples: 0,
    openedAt: quoteAt.toISOString(),
  };
  state.open[symbol] = pos;
  state.tradesToday[symbol] = (state.tradesToday[symbol] || 0) + 1;
  logRecord(state, "entry", {
    ...base, seq: "entry",
    fillBasis: "next_bar_open",
    entrySpot: pos.entrySpot, entrySpotSource: spotSource,
    entryQuoteAt: pos.entryQuoteAt, entryLagSec: quoteLagSec,
    entryAttempts: base.attempts, maxBarsLate: ENTRY_MAX_BARS_LATE,
    optionSymbol: pos.optionSymbol, strike: pos.strike, expiry: pos.expiry,
    entryBid: pos.entryBid, entryAsk: pos.entryAsk, entryMid: pos.entryMid,
    qty: 1, levels: state.levels[symbol], requestCount: budget.requests,
  });
  return "entered";
}

async function closeShadow(state, symbol, pos, ex, legsIn, bar, today) {
  // All-or-nothing pricing (owner): the exit price is recorded only when
  // BOTH legs are real at exit, exactly as the entry required. Otherwise
  // every price field is null and the record says why.
  let legs = legsIn;
  if (!legs && budgetLeft()) legs = await getQuoteLegs(pos.optionSymbol);
  const bothReal = !!legs && Number.isFinite(pos.entryMid) && pos.entryMid > 0;
  const pctAtMid = bothReal ? +(((legs.mid - pos.entryMid) / pos.entryMid) * 100).toFixed(2) : null;
  const pnlAtMid = bothReal ? +(((legs.mid - pos.entryMid) * pos.qty * 100).toFixed(2)) : null;

  delete state.open[symbol];
  delete state.pending[symbol];

  logRecord(state, "exit", {
    day: today, symbol, barTime: bar ? bar.t : null, seq: `exit_${ex.reason}`,
    direction: pos.direction, levelKey: pos.levelKey, level: pos.level, via: pos.via,
    entryBarTime: pos.entryBarTime, entrySpot: pos.entrySpot,
    optionSymbol: pos.optionSymbol, strike: pos.strike, expiry: pos.expiry,
    entryBid: pos.entryBid, entryAsk: pos.entryAsk, entryMid: pos.entryMid,
    exitBid: legs?.bid ?? null, exitAsk: legs?.ask ?? null, exitMid: legs?.mid ?? null,
    priced: bothReal,
    pricedReason: bothReal ? null : (legs ? "no_entry_mid" : "no_exit_quote"),
    exitReason: ex.reason,
    stopPctAtExit: ex.stopPct ?? null,
    peakPct: Number.isFinite(pos.peakPct) ? pos.peakPct : null,
    lastPct: Number.isFinite(pos.lastPct) ? pos.lastPct : null,
    pctAtMid, pnlAtMid,
    barCloseAtExit: ex.barClose ?? (bar ? bar.c : null),
    optionSamples: pos.samples || 0,
    qty: pos.qty, requestCount: budget.requests,
  });
}

// ─── MAIN ────────────────────────────────────────────────────────────
// Always exits 0. A non-zero exit from this process would be read by a
// human as a halted bot, and this process halting means nothing at all.
(async () => {
  if (!ENABLED) process.exit(0);
  try {
    if (!ALPACA_KEY || !ALPACA_SECRET) { warn("no market-data credentials in env — nothing to do"); process.exit(0); }
    const off = chicagoOffsetMin();
    if (off !== 300 && off !== 360) {
      warn(`America/Chicago offset resolved to ${off} — refusing to evaluate levels`);
      process.exit(0);
    }

    const today = getToday();
    const state = loadState();
    const gates = sessionGates(today);
    const nowNy = nyParts(new Date());

    // Levels, once per day. Retried every cycle until all three windows
    // are whole, then frozen and never recomputed. Nothing partial is
    // stored: a level set in state.levels is final by construction, which
    // is what processSymbol and detectSignal assume of it.
    if (nowNy.min >= NY_OR15_END) {
      for (const sym of SYMBOLS) {
        if (levelsComplete(state.levels[sym])) continue;
        if (nowNy.min >= NY_LEVELS_CUTOFF) {
          // Once, per symbol, per day — logRecord's own key dedupes it.
          const last = (state.lastLevelAttempt || {})[sym] || { reason: ["never_attempted"] };
          logRecord(state, "levels_incomplete", {
            ...last,
            day: today, symbol: sym, seq: "cutoff",
            cutoffNyMin: NY_LEVELS_CUTOFF, nyMin: nowNy.min,
            halfDay: gates.halfDay, requestCount: budget.requests,
          });
          continue;
        }
        if (!budgetLeft()) break;
        const startISO = new Date(Date.now() - 5 * 86400000).toISOString();
        const bars = await getBars(sym, startISO, null);
        const L = computeLevels(bars, today);
        if (!levelsComplete(L)) {
          // Deliberately NOT written to state.levels. Keep only why, for
          // the single record at the cutoff.
          state.lastLevelAttempt = state.lastLevelAttempt || {};
          state.lastLevelAttempt[sym] = {
            reason: L.incomplete, prevDate: L.prevDate, barsUsed: L.barsUsed,
            or15Mins: L.or15Mins, or15Missing: L.or15Missing,
            prevRejected: L.prevRejected, attemptedAt: L.computedAt,
          };
          continue;
        }
        state.levels[sym] = L;
        logRecord(state, "levels", {
          day: today, symbol: sym, ...L,
          complete: true,
          halfDay: gates.halfDay,
          lastEntryUtcMin: gates.lastEntryUtc, forceExitUtcMin: gates.forceExitUtc,
          requestCount: budget.requests,
        });
      }
    }

    for (const sym of SYMBOLS) {
      if (!budgetLeft()) break;
      try { await processSymbol(state, sym, today, gates); }
      catch (e) { warn(`${sym} failed (non-fatal): ${e.message}`); }
    }

    // After the New York close, record the day's direction.
    if (nowNy.min >= NY_RTH_CLOSE + 5) {
      try { await logMarketContext(state, today); }
      catch (e) { warn(`market context failed (non-fatal): ${e.message}`); }
    }

    // The quote probe, LAST: every decision above has already been made
    // and every order-shaped path is behind us, so its six requests can
    // only ever come out of what the shadow itself had left. Its own
    // gates (market hours, five minutes, both ceilings) live inside it.
    try { await runQuoteProbe(state, today, nowNy); }
    catch (e) { warn(`quote probe failed (non-fatal): ${e.message}`); }

    // The bar feed compare, after the probe and so last of all, for the
    // same reason: its twelve requests can only come out of what the
    // shadow itself had left. Its own gates (10:00 New York, the regular
    // session, fifteen minutes, both ceilings) live inside it.
    try { await runBarCompare(state, today, nowNy); }
    catch (e) { warn(`bar compare failed (non-fatal): ${e.message}`); }

    if (budget.exhausted) warn(`budget exhausted (${budget.exhausted}) after ${budget.requests} requests`);
    saveState(state);
  } catch (e) {
    warn(`fatal (swallowed): ${e && e.message}`);
  }
  process.exit(0);
})();
