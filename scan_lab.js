// ============================================================
// BOT LAB — SELF-TUNING MOMENTUM/BREAKOUT STRATEGY (experimental)
// Uses ALPACA_KEY_3 / ALPACA_SECRET_3 (separate paper account, $10k)
// Independent of v21 — does not read/write any v21 file.
//
// Strategy (initial, see strategy_lab.json for live params):
//   1. Trend regime from EMA(fast) vs EMA(slow) on 15-min bars.
//   2. Entry: last closed bar breaks the prior N-bar high/low in the
//      direction of the regime, confirmed by a volume surge.
//   3. Exit: hard stop, 2-tier profit ladder + trailing stop,
//      regime flip (trend invalidated), force exit, daily loss breaker.
//   4. Once/day after close, a bounded rule-based tuner may adjust ONE
//      strategy_lab.json param if the cumulative sample supports it
//      (never touches this file's logic, never exceeds PARAM_BOUNDS).
//
// Hard safety limits below are fixed constants — the self-tuner can
// only ever modify strategy_lab.json params, and every param is
// clamped against PARAM_BOUNDS on load and after any adjustment.
// ============================================================
import fs from "fs";

const ALPACA_KEY    = process.env.ALPACA_KEY_3;
const ALPACA_SECRET = process.env.ALPACA_SECRET_3;
const TG_TOKEN       = process.env.TG_TOKEN;
const PERSONAL_CHAT  = "810642442";
const MODE           = process.env.MODE || "scan";
const TRADING_BASE   = "https://paper-api.alpaca.markets/v2";
const DATA_BASE      = "https://data.alpaca.markets/v2";
const HEADERS = {
  "APCA-API-KEY-ID": ALPACA_KEY,
  "APCA-API-SECRET-KEY": ALPACA_SECRET,
  "Content-Type": "application/json",
};

// Every network call in this file goes through here — a stalled
// connection (no response, no error) used to hang this process
// forever, which hung the whole Railway runner loop since it just
// awaits this child process's exit. 15s is generous for these APIs;
// on timeout the fetch simply rejects like any other network error,
// so existing try/catch blocks handle it exactly as before.
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

// ─── HARD SAFETY LIMITS (fixed — never modified by self-tuning) ────
const ALLOWED_TICKERS    = ["SPY", "QQQ", "IWM", "NVDA", "TSLA", "AMZN"];
const MAX_DAILY_LOSS     = 1000;  // $ — halts new entries + flattens open positions
const MAX_TRADE_BUDGET   = 1000;  // $ per trade, hard ceiling
const MAX_OPEN_POSITIONS = 3;
// Tier 1a — the daily loss stop. On REALISED P&L only, sticky for the day
// via replay. Only ever makes scanEntry() return; nothing here
// force-closes, so the day can overshoot STOP_DAY_LOSS by one open
// position's worth, which is accepted.
// Tier 1b — the profit floor on the day's TOTAL P&L (realised +
// unrealised from the positions this bot manages). Once the day's total
// touches the floor it is armed for the rest of the day; after that an
// entry is admitted only if its worst case still leaves the day at or
// above the floor, sized down to fit. At exactly the floor nothing opens.
// Open positions are NEVER force-closed by it — that is phase B.
// profitFloor() is the seam for a future ratchet; today it returns the
// constant. Arming is journaled to DAYPEAK_FILE because nothing survives
// in memory: the runner spawns a fresh `node` per bot per mode every 60s
// (runner.js:414, :501, :503).
// All of these live in this block because self-tuning only ever writes
// strategy_lab.json params — it cannot reach a constant declared here.
// MAX_DAILY_LOSS above stays tier 2: the wider floor that also flattens.
const STOP_DAY_LOSS        = -500;
const PROFIT_FLOOR_ENABLED = true;   // per-bot switch: false ⇒ gate fully inert
const PROFIT_FLOOR         = 300;    // $ total P&L
const STOP_SLIPPAGE_PAD    = 0.10;   // a triggered stop is a MARKET order
const DAYPEAK_FILE         = "daypeak_lab.json";
function profitFloor(_peakTotal) { return PROFIT_FLOOR; }
const MAX_DTE            = 2;     // days — never trade an expiry further out
// ─── SESSION TIMES, DERIVED FROM America/Chicago ──────────────────
// The session used to be hard-coded in UTC, which is correct for exactly
// half the year: on 2026-11-01 the US leaves daylight saving and the same
// constants point an hour early — range building would read pre-market
// bars and the force-exit would flatten an hour before the close.
//
// So the clock is derived from the zone instead. `Intl.DateTimeFormat`
// with a timeZone reads the system tz database, so this is correct on
// both sides of every past and future transition without a date table
// and without a dependency. scan_wvad.js has derived its RTH window this
// way since it was written; this extends the same idea to the gates.
//
// chicagoOffsetMin() returns UTC-minus-Chicago in minutes:
//   300 = CDT (UTC-5, summer)      360 = CST (UTC-6, winter)
// Both transitions happen at 02:00 local on a SUNDAY, so the answer never
// changes inside a trading session. NaN on any failure — see the startup
// assertion below, which refuses to trade on a silent fallback rather
// than guessing.
const CHI_HM = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function chicagoOffsetMin(d = new Date()) {
  try {
    const p = CHI_HM.formatToParts(d);
    const h = +p.find(x => x.type === "hour")?.value;
    const m = +p.find(x => x.type === "minute")?.value;
    if (!Number.isFinite(h) || !Number.isFinite(m)) return NaN;
    let off = (d.getUTCHours() * 60 + d.getUTCMinutes()) - (h * 60 + m);
    if (off < 0) off += 1440;
    return off;
  } catch { return NaN; }
}
// UTC minute-of-day for h:m America/Chicago, on the day `d` falls in.
// Pass the bar's own Date when filtering historical bars, so a bar from
// the other side of a transition is judged by its own day's offset.
function chicagoToUtcMinutes(h, m, d = new Date()) {
  return (h * 60 + m + chicagoOffsetMin(d)) % 1440;
}

// Startup assertion. A container without a full tz database makes
// Intl.DateTimeFormat fall back to UTC, which would silently move every
// gate by an hour — far worse than not trading. Exit non-zero instead:
// runner.js treats a non-zero child exit as "halted, not idle" and raises
// a one-per-day Telegram alert (runner.js:509-515).
const CHI_OFFSET_AT_BOOT = chicagoOffsetMin();
if (CHI_OFFSET_AT_BOOT !== 300 && CHI_OFFSET_AT_BOOT !== 360) {
  console.error(`FATAL: America/Chicago offset resolved to ${CHI_OFFSET_AT_BOOT} `
    + `(expected 300=CDT or 360=CST) — tz database unavailable, refusing to trade.`);
  process.exit(1);
}

// Session gates, in America/Chicago wall-clock. lastEntryUtc keeps the
// original "25 minutes before the force exit" relationship.
function marketOpenUtc()  { return chicagoToUtcMinutes(8, 30); }
function marketCloseUtc() { return chicagoToUtcMinutes(15, 30); }
function forceExitUtc()   { return chicagoToUtcMinutes(14, 55); }
function lastEntryUtc()   { return forceExitUtc() - 25; }

// Re-entry cooldown: blocks immediate re-entry of (symbol × direction) after losing stops
const STOP_REASONS       = new Set(["hard_stop", "alpaca_stop", "alpaca_stop_est"]);
const COOLDOWN_DURATION  = 30 * 60 * 1000; // 30 minutes in ms

// Bounds the daily self-tuner may adjust learnable params within —
// separate guardrail from the hard limits above, prevents drift.
const PARAM_BOUNDS = {
  emaFast:             [5, 15],
  emaSlow:             [15, 40],
  breakoutLookback:    [5, 20],
  volAvgLookback:      [10, 30],
  volumeMultiplier:    [1.1, 2.0],
  tradeBudget:         [100, MAX_TRADE_BUDGET],
  stopLossPct:         [-40, -15],
  takeProfit1Pct:      [8, 25],
  takeProfit1LockPct:  [2, 10],
  takeProfit2Pct:      [15, 40],
  takeProfit2LockPct:  [5, 20],
  trailingPct:         [5, 15],
};
const MIN_SAMPLE_FOR_LEARNING = 20;   // cumulative closed trades required before any tuning
const MAX_PARAM_STEP_FRACTION = 0.15; // one daily change moves a param by at most 15% of its value

const DEFAULT_STRATEGY = {
  version: 1,
  name: "momentum_breakout_ema",
  description: "EMA fast/slow trend regime + rolling N-bar breakout with volume confirmation, on 15-min bars.",
  params: {
    emaFast: 9, emaSlow: 21, breakoutLookback: 10, volAvgLookback: 20,
    volumeMultiplier: 1.3, tradeBudget: 500, stopLossPct: -30,
    takeProfit1Pct: 15, takeProfit1LockPct: 5, takeProfit2Pct: 25,
    takeProfit2LockPct: 12, trailingPct: 8,
  },
  changelog: [],
};

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function utcMin() { const n = new Date(); return n.getUTCHours() * 60 + n.getUTCMinutes(); }
function isMarketOpen()   { const m = utcMin(); return m >= marketOpenUtc() && m < marketCloseUtc(); }
function isPastLastEntry(){ return utcMin() >= lastEntryUtc(); }
function isForceExit()    { return utcMin() >= forceExitUtc(); }
function getToday() { return new Date().toISOString().split("T")[0]; }
function daysAgoUTC(n) { return new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString().split("T")[0]; }

function loadStrategy() {
  let s;
  try { s = JSON.parse(fs.readFileSync("strategy_lab.json", "utf8")); }
  catch { s = JSON.parse(JSON.stringify(DEFAULT_STRATEGY)); }
  if (!s.params) s.params = { ...DEFAULT_STRATEGY.params };
  if (!s.changelog) s.changelog = [];
  for (const k of Object.keys(PARAM_BOUNDS)) {
    if (typeof s.params[k] !== "number") s.params[k] = DEFAULT_STRATEGY.params[k];
    s.params[k] = clamp(s.params[k], PARAM_BOUNDS[k][0], PARAM_BOUNDS[k][1]);
  }
  s.params.tradeBudget = Math.min(s.params.tradeBudget, MAX_TRADE_BUDGET);
  return s;
}
function saveStrategy(s) { fs.writeFileSync("strategy_lab.json", JSON.stringify(s, null, 2)); }

function loadState() {
  try { return JSON.parse(fs.readFileSync("state_lab.json", "utf8")); }
  catch { return {}; }
}
// _equityGuard is the one field two children can both own: the scan child
// can latch a halt while the monitor child is holding a state object it
// read BEFORE that happened, and a wholesale write of the stale object
// would erase the halt. So every save merges the guard from whatever is
// currently on disk. The merge is conflict-free (the peak is a maximum,
// the halt is one-way), so no ordering of the two children can lose a
// halt — which is stronger than amending in the guard's own path alone,
// because monitorPosition saves through here without knowing the guard
// exists. Everything else in the state object is written as given.
function saveState(s) {
  let out = s;
  try {
    const onDisk = JSON.parse(fs.readFileSync("state_lab.json", "utf8"));
    if (onDisk?._equityGuard || s?._equityGuard) {
      out = { ...s, _equityGuard: mergeEquityGuard(onDisk?._equityGuard, s?._equityGuard) };
    }
  } catch { /* unreadable or absent: nothing on disk to preserve */ }
  fs.writeFileSync("state_lab.json", JSON.stringify(out, null, 2));
}

// ═══ EQUITY DRAWDOWN GUARD ═══════════════════════════════════════════
//
// THE RULE. If account equity falls 15% below the highest equity this bot
// has seen since the guard started, NEW ENTRIES STOP. Open positions are
// never force-closed. Signal logging continues. The halt is sticky and
// resumes ONLY through the owner-edited resume file — never on its own,
// however far equity recovers.
//
// THE REFERENCE PEAK starts at whatever equity the first cycle reads
// (owner's decision: no historical seeding, no temporary service). So the
// guard is armed from the first cycle and cannot halt on day one unless
// equity drops 15% within the session.
//
// LOST UPDATES ARE THE REAL HAZARD HERE. The scan child and the monitor
// child both rewrite state_lab.json WHOLESALE via saveState(), so a guard
// field mutated only in memory is erased by whichever child saves last —
// exactly the bug that made the entry-fill amend write to a stale object.
// Every guard write therefore goes through amendEquityGuard(): re-read the
// file, MERGE, apply, save, and copy the result back into the caller's
// object so the caller's own later saveState() carries it too.
//
// The merge is conflict-free by construction: the peak is a maximum and
// the halt is one-way. Two children racing converge on the same value
// whatever order they land in.
//
// A residual window remains — child A can read before child B saves — so
// a halt could in principle be erased. It is self-healing: the condition
// that latched it (equity below peak) still holds on the next cycle, so
// the next cycle re-latches. The only loss is the alertedAt stamp, which
// costs one duplicate Telegram message, not a missed halt.
const EQUITY_DRAWDOWN_HALT = 0.15;                  // 15% below the peak
const EQUITY_BOT_ID        = "lab";
const EQUITY_RESUME_FILE   = "equity_guard_resume.json";

// ── THE CUMULATIVE GUARD IS LOG-ONLY DURING THE FROZEN EVALUATION ──
// A hand-set constant, deliberately NOT an environment variable: the
// evaluation window has to be able to read, from the committed source
// alone, whether the guard was enforcing on any given day. An env var
// would make that unanswerable after the fact.
//
// false  — the guard still computes the peak and the threshold exactly
//          as before and still says so in the log, but it latches no
//          halt, ignores one already stored, and never returns
//          halted: true. Trading is not affected by it at all.
// true   — the original behaviour, unchanged, byte for byte.
//
// This governs ONLY the cumulative -15%-from-peak guard. The daily
// stops are a different mechanism and are untouched: STOP_DAY_LOSS
// (-500) still stops entries for the rest of the day and resumes the
// next day, MAX_DAILY_LOSS (1000) still flattens, and the profit floor
// still does its own work.
const EQUITY_GUARD_ENFORCE = false;

// Merge of two views of the guard.
//
// `rev` is a revision counter bumped by every amendEquityGuard write. A
// STRICTLY NEWER rev is newer knowledge and wins outright. Without that,
// the merge below is purely monotonic — peak only up, halt one-way — and
// an owner resume could never clear a halt or lower the peak, because the
// stale copy on disk would resurrect both. The rev is what makes "undo"
// expressible while still never losing a concurrent halt.
//
// At the SAME rev the two views are two children acting on the same base,
// so the conflict-free rules apply and the result is order-independent.
function mergeEquityGuard(a = {}, b = {}) {
  const ra = Number.isFinite(a.rev) ? a.rev : -1;
  const rb = Number.isFinite(b.rev) ? b.rev : -1;
  if (ra !== rb) return { ...(ra > rb ? a : b) };

  const out = {};
  if (ra >= 0) out.rev = ra;
  const pa = Number.isFinite(a.peak) ? a.peak : -Infinity;
  const pb = Number.isFinite(b.peak) ? b.peak : -Infinity;
  const peak = Math.max(pa, pb);
  if (Number.isFinite(peak)) {
    out.peak = peak;
    out.peakAt = (pa === peak ? a.peakAt : b.peakAt) ?? a.peakAt ?? b.peakAt ?? null;
  }
  // A halt recorded by EITHER child survives, and the earlier one wins so
  // haltedAt (which the resume file must match) never moves under us.
  if (a.halt && b.halt) {
    out.halt = (Date.parse(a.halt.haltedAt) <= Date.parse(b.halt.haltedAt)) ? a.halt : b.halt;
    // An alert sent by either child counts as sent.
    out.halt = { ...out.halt, alertedAt: a.halt.alertedAt ?? b.halt.alertedAt ?? null };
  } else if (a.halt || b.halt) {
    out.halt = a.halt || b.halt;
  }
  if (a.resumedAt || b.resumedAt) out.resumedAt = a.resumedAt || b.resumedAt;
  return out;
}

// Fresh-file read-modify-write. `mutate` must be idempotent: it is applied
// to the merged view and may run again on a later cycle.
function amendEquityGuard(state, mutate) {
  let merged;
  try {
    const fresh = loadState();
    merged = mergeEquityGuard(fresh._equityGuard, state._equityGuard);
    const baseRev = Number.isFinite(merged.rev) ? merged.rev : 0;
    mutate(merged);
    merged.rev = baseRev + 1;          // newer knowledge than either input
    fresh._equityGuard = merged;
    saveState(fresh);
  } catch (e) {
    // A failed persist must not take the in-memory decision with it: the
    // caller still gets a correct guard and its own saveState may land.
    console.error("equity guard: could not persist to the fresh state file:", e.message);
    merged = mergeEquityGuard(state._equityGuard, {});
    try { mutate(merged); } catch {}
  }
  state._equityGuard = merged;
  return merged;
}

// Owner-edited resume entries. Missing, unreadable or malformed ⇒ none,
// so nothing resumes by accident. Never written by this process.
function loadEquityResume() {
  try {
    const j = JSON.parse(fs.readFileSync(EQUITY_RESUME_FILE, "utf8"));
    if (!j || !Array.isArray(j.resume)) return [];
    return j.resume.filter(r =>
      r && typeof r === "object" && !Array.isArray(r)
      && r.bot === EQUITY_BOT_ID
      && typeof r.clearHaltedAt === "string" && r.clearHaltedAt.length > 0
      && Number.isFinite(r.resetPeakTo) && r.resetPeakTo > 0
      && typeof r.expires === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.expires)
    );
  } catch { return []; }
}

// The entry that authorises resuming THIS halt, or null. clearHaltedAt
// must equal the haltedAt currently held, so a stale file cannot clear a
// future halt. `expires` is inclusive, compared as a UTC date string.
function equityResumeFor(halt, todayUtc) {
  if (!halt?.haltedAt) return null;
  for (const r of loadEquityResume()) {
    if (r.clearHaltedAt !== halt.haltedAt) continue;
    if (r.expires < todayUtc) continue;
    return r;
  }
  return null;
}

// Called ONCE PER CHILD from main(), in both modes, before any entry is
// attempted. Returns { halted, unknown, peak }.
async function updateEquityGuard(state, equityNow) {
  const today = getToday();
  const held = state._equityGuard?.halt
    || (() => { try { return loadState()._equityGuard?.halt; } catch { return null; } })();

  // 1. A halt in force. The only way out is an owner resume entry.
  //
  // In log-only mode a stored halt is ignored ENTIRELY: it does not
  // block, and the resume entry is not consumed either, so the owner's
  // equity_guard_resume.json stays armed for whenever the guard is
  // enforcing again. The halt object itself is left in state untouched —
  // it is the record of what happened on 2026-12-07 and deleting it
  // would destroy evidence the evaluation may want.
  if (!EQUITY_GUARD_ENFORCE && held) {
    console.log(`[LAB equity] LOG-ONLY: a stored halt from ${held.haltedAt} `
      + `is being IGNORED (equity $${held.equityAtHalt} vs peak $${held.peakAtHalt}, `
      + `${held.pctFromPeak}%) — entries are NOT blocked by it`);
  }
  if (EQUITY_GUARD_ENFORCE && held) {
    const r = equityResumeFor(held, today);
    if (!r) {
      console.log(`[LAB equity] HALTED since ${held.haltedAt} `
        + `(equity $${held.equityAtHalt} vs peak $${held.peakAtHalt}, ${held.pctFromPeak}%) — new entries blocked`);
      return { halted: true, unknown: false, peak: state._equityGuard?.peak ?? held.peakAtHalt };
    }
    const g = amendEquityGuard(state, guard => {
      delete guard.halt;
      guard.peak = r.resetPeakTo;                 // mandatory: without it the next cycle re-halts
      guard.peakAt = new Date().toISOString();
      guard.resumedAt = new Date().toISOString();
    });
    console.log(`[LAB equity] RESUMED by owner (cleared ${r.clearHaltedAt}, peak reset to $${r.resetPeakTo})`);
    await tg(`▶️ <b>استئناف الدخول</b>\nأُلغي الإيقاف بقرارك (${r.clearHaltedAt})\nالقمة المرجعية الجديدة: $${r.resetPeakTo.toFixed(0)}`);
    return { halted: false, unknown: false, peak: g.peak };
  }

  // 2. Unknown equity. alpaca() does not check res.ok, so an error body
  // arrives as a normal object with no `equity` field and parseFloat gives
  // NaN. That is "I do not know", not "I am down 15%": refuse entries for
  // this cycle only, never latch, never touch the peak.
  if (!Number.isFinite(equityNow) || equityNow <= 0) {
    console.log(`[LAB equity] equity unknown this cycle — new entries blocked for this cycle only, peak untouched`);
    return { halted: false, unknown: true, peak: state._equityGuard?.peak ?? null };
  }

  // 3. Peak, monotonic. Seeded from the first reading we ever get.
  const g = amendEquityGuard(state, guard => {
    if (!Number.isFinite(guard.peak) || equityNow > guard.peak) {
      guard.peak = equityNow;
      guard.peakAt = new Date().toISOString();
    }
  });

  // 4. The threshold. `<=` so exactly 15% down halts.
  const trigger = g.peak * (1 - EQUITY_DRAWDOWN_HALT);
  const pct = +((equityNow / g.peak - 1) * 100).toFixed(1);
  if (equityNow <= trigger) {
    if (!EQUITY_GUARD_ENFORCE) {
      // ONE event and ONE message a day, on the same marker, so a 60s
      // cycle cannot flood either. The marker is saved BEFORE the write
      // and the send, which is the pattern the daily-stop alert already
      // uses: a watchdog kill mid-send costs one missed notice, never a
      // daily flood. No halt is latched and nothing is blocked.
      const already = state._equityGuardWouldHaltDay === today;
      if (!already) {
        state._equityGuardWouldHaltDay = today;
        saveState(state);
        try {
          fs.appendFileSync(SIGNALS_FILE, JSON.stringify({
            type: "equity_guard_would_halt",
            day: today,
            equityNow: +equityNow.toFixed(2),
            peak: +g.peak.toFixed(2),
            trigger: +trigger.toFixed(2),
            pctFromPeak: pct,
            drawdownLimitPct: -(EQUITY_DRAWDOWN_HALT * 100),
            enforced: false,
            loggedAt: new Date().toISOString(),
          }) + "\n");
        } catch (e) {
          console.error("equity guard: could not append would-halt event:", e.message);
        }
        await tg(`📋 <b>تسجيل فقط: كان الحارس سيوقف الدخول</b>\n`
          + `حقوق الملكية: <b>$${equityNow.toFixed(0)}</b>\n`
          + `أعلى قمة مرجعية: <b>$${g.peak.toFixed(0)}</b>\n`
          + `الهبوط: <b>${pct}%</b> (الحد ${-(EQUITY_DRAWDOWN_HALT * 100).toFixed(0)}%)\n`
          + `<b>لم يتوقف شيء</b>: الحارس التراكمي في وضع التسجيل، والدخول مستمر.\n`
          + `حدّ الخسارة اليومي ($${STOP_DAY_LOSS}) يعمل كما هو.`);
      }
      console.log(`[LAB equity] WOULD HALT (log only): equity $${equityNow.toFixed(0)} <= `
        + `$${trigger.toFixed(0)} (peak $${g.peak.toFixed(0)}, ${pct}%) — `
        + `nothing blocked${already ? ", already recorded today" : ""}`);
      return { halted: false, unknown: false, peak: g.peak };
    }
    const latched = amendEquityGuard(state, guard => {
      if (guard.halt) return;                     // keep the first halt and its alert stamp
      guard.halt = {
        haltedAt: new Date().toISOString(),
        equityAtHalt: +equityNow.toFixed(2),
        peakAtHalt: +g.peak.toFixed(2),
        pctFromPeak: pct,
        alertedAt: null,
      };
    });
    console.log(`[LAB equity] HALT LATCHED: equity $${equityNow.toFixed(0)} <= `
      + `$${trigger.toFixed(0)} (peak $${g.peak.toFixed(0)}, ${pct}%) — new entries stop, positions untouched`);
    if (!latched.halt.alertedAt) {
      const msgId = await tg(`تم إيقاف الدخول الجديد 🛑\n`
        + `حقوق الملكية: <b>$${equityNow.toFixed(0)}</b>\n`
        + `أعلى قمة مرجعية: <b>$${g.peak.toFixed(0)}</b>\n`
        + `الهبوط: <b>${pct}%</b> (الحد ${-(EQUITY_DRAWDOWN_HALT * 100).toFixed(0)}%)\n`
        + `المراكز المفتوحة لم تُغلق، وتسجيل الإشارات مستمر.\n`
        + `لا استئناف تلقائي — يتطلب قرارك في ${EQUITY_RESUME_FILE}.`);
      // Stamped only on a confirmed send, so a Telegram outage retries
      // next cycle instead of silently swallowing the one alert.
      if (msgId) amendEquityGuard(state, guard => {
        if (guard.halt && !guard.halt.alertedAt) guard.halt.alertedAt = new Date().toISOString();
      });
    }
    return { halted: true, unknown: false, peak: g.peak };
  }

  console.log(`[LAB equity] equity $${equityNow.toFixed(0)} vs peak $${g.peak.toFixed(0)} (${pct}%), `
    + `halt at $${trigger.toFixed(0)}`);
  return { halted: false, unknown: false, peak: g.peak };
}

async function tg(text, replyTo = null) {
  try {
    const body = { chat_id: PERSONAL_CHAT, text: `🧪 LAB: ${text}`, parse_mode: "HTML" };
    if (replyTo) { body.reply_to_message_id = replyTo; body.allow_sending_without_reply = true; }
    const res = await fetchWithTimeout(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    const d = await res.json();
    return d.result?.message_id || null;
  } catch (e) { console.error("TG:", e.message); return null; }
}

async function alpaca(path, method = "GET", body = null) {
  const res = await fetchWithTimeout(`${TRADING_BASE}${path}`, {
    method, headers: HEADERS, body: body ? JSON.stringify(body) : null
  });
  const t = await res.text();
  try { return JSON.parse(t); } catch { return t; }
}

// Alpaca's actual open position is the source of truth for how many
// contracts we're allowed to sell — never local state, which can be
// stale or wrong (e.g. lost across a Railway restart before git push
// persistence was fixed). Returns:
//   > 0  → that many contracts held long, safe to sell up to this amount
//   0    → no position at Alpaca (already flat / never really opened)
//   null → couldn't determine (network/parse error) — caller must NOT
//          fall back to local state and must NOT place any sell order
async function getOwnedQty(optionSymbol) {
  try {
    const d = await alpaca(`/positions/${optionSymbol}`);
    if (d && typeof d.qty !== "undefined") {
      const qty = parseFloat(d.qty);
      return Number.isFinite(qty) && qty > 0 ? qty : 0;
    }
    if (d && d.code === 40410000) return 0; // "position does not exist"
    console.error(`getOwnedQty(${optionSymbol}): unexpected response`, d);
    return null;
  } catch (e) {
    console.error(`getOwnedQty(${optionSymbol}) failed:`, e.message);
    return null;
  }
}

// ─── STOP-ORDER ACCEPTANCE CHECK (detection only) ────────────
// alpaca() deliberately does not check res.ok — it returns the parsed
// body whatever the status, and getOwnedQty() above depends on that.
// The side effect is that a REJECTED stop order (422/403) arrives as an
// ordinary object with no `id`, throws nothing, and the old
// `stopOrder.id || null` recorded it as "no stop" indistinguishably from
// a network failure — silently, and in this file with no log line at all.
//
// These helpers only inspect a response that was already fetched. They
// place no order, make no network call, and never throw. The POST call
// sites are untouched; only the line that extracts the id changes.

// Response body for the log, bounded. stdout only — never written to any
// file that gets committed, so nothing from the broker reaches the repo.
function brief(x, max = 500) {
  let s;
  try { s = typeof x === "string" ? x : JSON.stringify(x); } catch { s = String(x); }
  if (s == null) return "(empty)";
  return s.length > max ? s.slice(0, max) + `…[+${s.length - max} chars]` : s;
}

// Returns the order id, or null with the reason logged. Same return
// contract as the `stopOrder.id || null` it replaces.
function stopOrderIdOrNull(label, raw) {
  const id = raw && typeof raw === "object" ? raw.id : null;
  if (id) return id;
  console.error(`${label}: stop order REJECTED — no id in response. body=${brief(raw)}`);
  return null;
}

// Entry path only. Alpaca rejects a sell stop sent while our own market
// buy for the same contract is still open (code 40310000, "potential
// wash trade detected"). That rejection means NO order was created, so
// one retry after 2s cannot leave two sell orders. A thrown error
// (network/timeout) or any other code is never retried — the order may
// exist. If the retry is rejected too, both bodies go to stdout only;
// the reconcile 🛑 alert covers the missing stop.
const WASH_TRADE_CODE = 40310000;
const ENTRY_STOP_RETRY_MS = 2000;
async function postEntryStop(body) {
  const first = await alpaca("/orders", "POST", body);
  if (first?.id || first?.code !== WASH_TRADE_CODE) return first;
  await new Promise(r => setTimeout(r, ENTRY_STOP_RETRY_MS));
  let second;
  try { second = await alpaca("/orders", "POST", body); }
  catch (e) { console.log(`${body.symbol}: entry stop retry THREW after wash-trade reject. first=${brief(first)}`); throw e; }
  if (!second?.id) {
    console.log(`${body.symbol}: entry stop retry failed. first=${brief(first)} second=${brief(second)}`);
  } else {
    console.log(`${body.symbol}: entry stop placed on RETRY after wash-trade reject (order ${second.id})`);
  }
  return second;
}

// ─── WHICH BARS ARE CLOSED ───────────────────────────────────────
// A bar stamped T covers [T, T + timeframe), so it is closed once
// now >= T + timeframe. This is the ONE place that decides it, and every
// consumer of bars below goes through it, so the EMAs, the average
// volume, the breakout window and the signal bar itself can never be
// drawn from different sets.
//
// It replaces `bars.slice(0, -1)`, which assumed the response always ends
// with a partial bar for the interval in progress. It does not: the feed
// releases each bar 15 minutes after its stamp, which for a 15-minute bar
// is the moment it closes, so the last bar in the response is already
// closed. Dropping it discarded the newest closed bar and decided on one
// 15-30 minutes old — measured over 558 signals in signals_lab.jsonl, the
// gap from the used bar's close to loggedAt never once fell below 15.01
// minutes (median 15.86, p90 22.14). Same rule as shadow_b.js's
// fresh-bar filter (`nowMs >= t + BAR_MS`).
const BAR_TF_MIN = 15;
const BAR_MS     = BAR_TF_MIN * 60 * 1000;

// Minutes per Alpaca timeframe string, so a caller that asks for another
// timeframe is measured against its own bar length and not silently
// against 15 minutes.
function barDurationMs(tf = "15Min") {
  const m = /^(\d+)(Min|Hour|Day)$/.exec(String(tf));
  if (!m) return BAR_MS;
  const n = +m[1];
  if (m[2] === "Min")  return n * 60 * 1000;
  if (m[2] === "Hour") return n * 60 * 60 * 1000;
  return n * 24 * 60 * 60 * 1000;
}

// Closed bars only, oldest-first order preserved. Pure and idempotent: on
// an already-filtered array it is a no-op, because a later `now` can only
// admit more bars and there are none left to admit. That is what makes it
// safe to apply both at the fetch and inside each consumer.
function closedBarsOnly(bars, nowMs = Date.now(), tf = "15Min") {
  if (!Array.isArray(bars)) return [];
  const dur = barDurationMs(tf);
  return bars.filter(b => {
    const t = Date.parse(b && b.t);
    return Number.isFinite(t) && nowMs >= t + dur;
  });
}

async function getBars(symbol, tf = "15Min", daysBack = 5) {
  try {
    const start = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString();
    const url = `${DATA_BASE}/stocks/${symbol}/bars?timeframe=${tf}&start=${start}&limit=300&adjustment=raw`;
    const res = await fetchWithTimeout(url, { headers: HEADERS });
    const text = await res.text();
    // Filtered here, once per fetch, so every consumer in this cycle sees
    // the same set even if the clock crosses a bar boundary between them.
    try { return closedBarsOnly(JSON.parse(text).bars || [], Date.now(), tf); }
    catch { console.error(`${symbol} getBars parse error:`, text.slice(0, 100)); return []; }
  } catch (e) { console.error(`${symbol} getBars error:`, e.message); return []; }
}

async function getLatestPrice(symbol) {
  try {
    const r = await fetchWithTimeout(`${DATA_BASE}/stocks/${symbol}/quotes/latest`, { headers: HEADERS });
    const d = await r.json();
    return d.quote ? (d.quote.ap + d.quote.bp) / 2 : null;
  } catch { return null; }
}

async function getQuote(optSym) {
  try {
    const res = await fetchWithTimeout(`https://data.alpaca.markets/v1beta1/options/quotes/latest?symbols=${optSym}`, { headers: HEADERS });
    const d = await res.json();
    const q = d.quotes?.[optSym];
    return q ? (q.ap + q.bp) / 2 : null;
  } catch { return null; }
}

// ─── NEAREST EXPIRY WITHIN MAX_DTE (hard cap, not learnable) ───────
async function getNearExpiry(symbol) {
  try {
    const today = getToday();
    const maxDate = new Date(Date.now() + MAX_DTE * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
    const url = `${TRADING_BASE}/options/contracts?underlying_symbols=${symbol}&expiration_date_gte=${today}&expiration_date_lte=${maxDate}&status=active&limit=50&type=call`;
    const res = await fetchWithTimeout(url, { headers: HEADERS });
    const d = await res.json();
    const dates = [...new Set((d?.option_contracts || []).map(c => c.expiration_date))].sort();
    return dates[0] || null;
  } catch (e) { console.error(`${symbol} getNearExpiry error:`, e.message); return null; }
}

async function findOption(symbol, signal, spotPrice) {
  const expiry = await getNearExpiry(symbol);
  if (!expiry) return null;
  const type = signal === "CALL" ? "call" : "put";
  for (const delta of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5]) {
    const strike = Math.round(spotPrice) + delta;
    try {
      const url = `${TRADING_BASE}/options/contracts?underlying_symbols=${symbol}&expiration_date=${expiry}&type=${type}&strike_price_gte=${strike-0.5}&strike_price_lte=${strike+0.5}&status=active&limit=5`;
      const res = await fetchWithTimeout(url, { headers: HEADERS });
      const d = await res.json();
      const contracts = d?.option_contracts || [];
      if (!contracts.length) continue;
      const contract = contracts.sort((a, b) => Math.abs(a.strike_price - spotPrice) - Math.abs(b.strike_price - spotPrice))[0];
      const premium = await getQuote(contract.symbol);
      if (premium && premium > 0.05) return { symbol: contract.symbol, strike: contract.strike_price, premium, expiry };
    } catch (e) { console.log(`  strike ${strike}: ${e.message}`); }
  }
  return null;
}

// Both legs of the quote, for the profit floor's risk arithmetic only.
// getQuote() above is unchanged (it returns the mid, and every existing
// caller depends on that). Called only from the armed branch of the gate,
// so an unarmed cycle makes no extra network call.
async function getQuoteLegs(optSym) {
  try {
    const res = await fetchWithTimeout(`https://data.alpaca.markets/v1beta1/options/quotes/latest?symbols=${optSym}`, { headers: HEADERS });
    const d = await res.json();
    const q = d.quotes?.[optSym];
    if (!q || !Number.isFinite(q.ap) || !Number.isFinite(q.bp) || q.ap <= 0) return null;
    // `t` is ADDITIVE: bid, ask and mid are byte-for-byte what they were,
    // so every existing caller is unaffected. It is the quote's OWN
    // timestamp as the feed reports it, which is the one thing that can
    // tell a live quote from a delayed one. Nothing in this file reads it
    // except the exit record. Null when the field is absent or unusable —
    // never a guess.
    return { bid: q.bp, ask: q.ap, mid: (q.ap + q.bp) / 2, t: quoteStamp(q.t) };
  } catch { return null; }
}

// ─── QUOTE AGE — OBSERVATION ONLY ────────────────────────────────────
// The feed stamps every quote with its own time. Keeping it is the only
// way to answer "was this price live?" from the logs instead of by
// inference: measured over 577 signal records, LAB's 15-minute BARS are
// released 15 minutes after their stamp, and whether the quote endpoints
// are delayed the same way is currently unknowable because the stamp was
// thrown away. Nothing here feeds a decision, a gate or an order.
function quoteStamp(t) {
  if (typeof t !== "string") return null;
  return Number.isFinite(Date.parse(t)) ? t : null;
}
// Seconds from the quote's own stamp to `nowMs`. Null on a missing or
// unparsable stamp, so an absent field reads as unknown and never as 0.
function quoteAgeSec(t, nowMs = Date.now()) {
  const ms = Date.parse(typeof t === "string" ? t : "");
  if (!Number.isFinite(ms)) return null;
  return Math.round((nowMs - ms) / 1000);
}

// ─── REAL FILL PRICES — ADDITIVE ONLY ────────────────────────────────
// Reported pnl is optimistic by construction: entryPremium is the MID
// (getQuote returns (ap+bp)/2) while the entry is a MARKET buy that fills
// near the ask, and 38 of 49 exits over 2026-10-19..22 were priced from a
// quote sampled when reconciliation noticed the stop had gone, not from
// the fill. Over those four days LAB's real equity fell $214 more than
// the sum of its own records. LAB had no fill price in any record at all.
// These lookups measure it. They ADD fields and nothing else: pnl,
// pnlPct, win, reason and fillSource are computed exactly as before, and
// no trading decision reads any of this.
//
// Every failure records null. Never a guess, never an estimate.
//
// alpaca() is deliberately NOT used and NOT modified: it takes no timeout
// argument and it is the one function every trading decision depends on.
// fetchWithTimeout is called directly instead, which costs two duplicated
// lines and keeps alpaca() frozen.
//
// Budgets, against runner.js's 90s child watchdog and 60s cycle:
//   entry — ONE attempt, 4s, no retry, no sleep. It runs immediately
//           after the buy, where the order can still read "accepted", so
//           "not_ready" is an expected answer rather than a failure.
//   exit  — ONE attempt, 3s. For a sell this bot just placed, after a
//           fixed 1s wait for it to settle; for a stop order that filled
//           minutes ago at the broker, with no wait.
//   whole process — FILL_BUDGET_MS. Once spent, every further lookup
//           returns null with source "budget_exhausted" and makes NO
//           call, so a slow broker costs a bounded ~20s per child
//           instead of ~20s per position.
const ENTRY_FILL_TIMEOUT_MS = 4000;
const EXIT_FILL_TIMEOUT_MS  = 3000;
const EXIT_FILL_WAIT_MS     = 1000;
const FILL_BUDGET_MS        = 20000;
let fillBudgetUsedMs = 0;

const fillMiss = source => ({ price: null, confirmed: false, source, filledAt: null });

function fillIsoOrNull(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// One GET of one order. confirmed:true only when the order is filled AND
// filled_qty is the quantity this trade thinks it traded — a partial or
// mismatched fill reports its price with confirmed:false rather than
// quietly pricing a different size than pnl is computed on.
async function fillFromOrder(orderId, expectedQty, timeoutMs, okSource) {
  if (!orderId) return fillMiss("no_order_id");
  if (fillBudgetUsedMs >= FILL_BUDGET_MS) return fillMiss("budget_exhausted");
  const started = Date.now();
  try {
    const res = await fetchWithTimeout(`${TRADING_BASE}/orders/${orderId}`,
                                       { headers: HEADERS }, timeoutMs);
    const o = await res.json();
    // An Alpaca error body carries `code` and no `status`. Distinguish it
    // from a real order that simply has not filled yet.
    if (o && o.code !== undefined && o.status === undefined) return fillMiss("lookup_error");
    const px = parseFloat(o?.filled_avg_price);
    if (o?.status !== "filled" || !Number.isFinite(px) || px <= 0) return fillMiss("not_ready");
    const fq = parseFloat(o.filled_qty);
    if (!Number.isFinite(fq) || fq !== expectedQty) {
      console.warn(`order ${orderId}: filled ${o.filled_qty} but expected ${expectedQty} — not confirmed`);
      return { price: px, confirmed: false, source: "qty_mismatch", filledAt: fillIsoOrNull(o.filled_at) };
    }
    return { price: px, confirmed: true, source: okSource, filledAt: fillIsoOrNull(o.filled_at) };
  } catch (e) {
    console.warn(`order ${orderId}: fill lookup failed (${e.message})`);
    return fillMiss("lookup_failed");
  } finally {
    fillBudgetUsedMs += Date.now() - started;
  }
}

async function getEntryFill(orderId, expectedQty) {
  return fillFromOrder(orderId, expectedQty, ENTRY_FILL_TIMEOUT_MS, "entry_order");
}

// The wait counts against the budget too: a child that has already spent
// its allowance must not even sleep.
async function getSellFill(orderId, expectedQty) {
  if (!orderId) return fillMiss("no_order_id");
  if (fillBudgetUsedMs >= FILL_BUDGET_MS) return fillMiss("budget_exhausted");
  const waitStarted = Date.now();
  await new Promise(r => setTimeout(r, EXIT_FILL_WAIT_MS));
  fillBudgetUsedMs += Date.now() - waitStarted;
  return fillFromOrder(orderId, expectedQty, EXIT_FILL_TIMEOUT_MS, "sell_order");
}

// ─── SIGNAL SHADOW LOG — STAGE 0, OBSERVATION ONLY ───────────────────
// Every record in outcomes_lab.jsonl is a trade the bot TOOK, which makes
// it a sample selected by the very gates we might want to evaluate. We
// have no idea whether those gates help or hurt, because each one returns
// silently. This logs what was seen and what was decided, and changes
// nothing: no decision, no return path, no sizing, no stop, no order.
//
// SIZING, measured not guessed. The session is 8:30-15:30 CT = 420
// cycles/day, each cycle runs a scan child and a monitor child, and each
// sweeps up to 6 tickers — an upper bound of 5040 evaluations/day. At a
// median outcomes record of 811 bytes that would be ~3 MB/day, six times
// the entire existing outcomes file per day, in a file runner.js syncs to
// git every cycle. So:
//   * a record is written ONLY when a signal fired, or when a gate AFTER
//     computeSignal blocked one. Everything else increments a counter.
//   * records dedupe on (day, symbol, barTime, decision, reason).
//     computeSignal reads the last CLOSED 15-min bar, so its verdict
//     cannot change within a bar — one record per bar per outcome.
// Expected: tens of records a day, not thousands. The real rate is
// unknown until this runs, which is the point.
const SIGNALS_FILE          = "signals_lab.jsonl";
const SNAP_LEGS_TIMEOUT_MS  = 3000;   // one bid/ask fetch for the snapshot
const FOLLOWUP_TIMEOUT_MS   = 3000;   // one quote per shadow follow-up
const FOLLOWUP_BUDGET_MS    = 5000;   // per process, separate from FILL_BUDGET_MS
const FOLLOWUP_MAX_PER_CYCLE = 2;
// A bar NEVER recurs as the last-closed bar, so the dedupe set only has
// to cover the bar in flight plus a little slack — 6 symbols x ~5
// decisions x 4 bars. The old cap of 400, with the day and the full ISO
// barTime in every key, was 22.7 KiB of _sigSeen in a state_lab.json that
// is 463 bytes today and is committed to git every cycle: a 50x inflation
// of a file on the hot sync path. The compact key below plus this cap is
// ~2.9 KiB worst case. The reason is NOT truncated — a key collision
// would silently drop a record, which is worse than the bytes.
const SIG_SEEN_CAP          = 120;
const SIG_PENDING_CAP       = 60;
const SIG_DECISION_CODE     = { taken: "T", skipped: "S", reached_floor_gate: "G" };
let followupBudgetUsedMs = 0;

// The dedupe key. The day lives on _sigSeen itself (the set resets per
// day) and the bar's date is that same day, so only the time survives.
function sigKey(snap, decision, reason) {
  const hhmm = String(snap?.barTime ?? "").slice(11, 16) || "??:??";
  const code = SIG_DECISION_CODE[decision] ?? decision;
  return `${snap?.symbol ?? "?"}|${hhmm}|${code}|${reason ?? ""}`;
}

// Read-only membership test, so a caller can ask "have I already handled
// this bar?" WITHOUT marking it handled. Used to make the bid/ask fetch
// once per bar instead of once per evaluation.
function sigSeenHas(state, snap, decision, reason) {
  try {
    if (state?._sigSeen?.day !== getToday()) return false;
    return state._sigSeen.keys.includes(sigKey(snap, decision, reason));
  } catch { return false; }
}

// Bid/ask for the snapshot. getQuoteLegs() already returns exactly this
// shape and is NOT reused here on purpose: its only caller is inside the
// profit-floor gate, which test_daily_stop pins byte-identical to the
// phase A commit, and hoisting its `legs` out of that block to share it
// would mean editing a pinned safety region for a path that has armed on
// 2 days out of 43. One extra fetch per SIGNAL (tens per day, not per
// evaluation) is the cheaper trade. 3s cap, null on anything.
async function snapQuoteLegs(optSym) {
  try {
    const res = await fetchWithTimeout(
      `https://data.alpaca.markets/v1beta1/options/quotes/latest?symbols=${optSym}`,
      { headers: HEADERS }, SNAP_LEGS_TIMEOUT_MS);
    const d = await res.json();
    const q = d.quotes?.[optSym];
    if (!q || !Number.isFinite(q.ap) || !Number.isFinite(q.bp) || q.ap <= 0) return null;
    return { bid: q.bp, ask: q.ap, mid: (q.ap + q.bp) / 2 };
  } catch { return null; }
}

// Per-day counters for the gates that fire before a signal is even
// computed. These are the overwhelming majority of evaluations (a symbol
// already holding a position returns on the first line), so they get a
// count rather than a record. Mutates `state` only — main() already saves
// it once at the end of both modes, so this adds no write of its own.
function bumpSigCount(state, reason) {
  try {
    const today = getToday();
    if (state._sigCounts?.day !== today) state._sigCounts = { day: today };
    state._sigCounts[reason] = (state._sigCounts[reason] || 0) + 1;
  } catch { /* a counter must never affect a cycle */ }
}

// Append-only, deduped, and incapable of throwing. Returns true when a
// record was written, false when deduped or on any failure — no caller
// branches on it, it is there for the tests.
function logSignal(state, snap, decision, reason) {
  try {
    const today = getToday();
    if (state._sigSeen?.day !== today) state._sigSeen = { day: today, keys: [] };
    const key = sigKey(snap, decision, reason);
    if (state._sigSeen.keys.includes(key)) return false;
    state._sigSeen.keys.push(key);
    // Oldest-first eviction: a bar that stops recurring will never be
    // revisited, so dropping the front cannot resurrect a duplicate.
    if (state._sigSeen.keys.length > SIG_SEEN_CAP) {
      state._sigSeen.keys.splice(0, state._sigSeen.keys.length - SIG_SEEN_CAP);
    }
    fs.appendFileSync(SIGNALS_FILE, JSON.stringify({
      type: "signal", ...snap, decision, reason: reason ?? null,
      loggedAt: new Date().toISOString(),
      // Marks a record decided on a clock-closed bar. Absent on every
      // record written before this change, so the evaluation can split
      // the two eras; readers must treat absent as false, not as true.
      barClock: true,
    }) + "\n");
    return true;
  } catch (e) {
    // Deliberately swallowed. A full disk or a bad path must cost a log
    // line, never a trading cycle.
    try { console.error(`logSignal failed (non-fatal): ${e.message}`); } catch {}
    return false;
  }
}

// ─── BAR REVISION WATCH — OBSERVATION ONLY ───────────────────────
// A feed can restate a bar after first publishing it: a late print moves
// the volume, or the high/low widens. Nothing here reads into a decision
// — no gate, no threshold, no size consults it. It only records that it
// happened, so the evaluation can tell a bad signal apart from a signal
// made on numbers that were corrected afterwards.
//
// The snapshot lives in a process-memory Map, and is ALSO carried across
// cycles under state._barSeen. It has to be: runner.js spawns a fresh
// `node scan_lab.js` every 60 seconds, and within one run a symbol's bars
// are fetched at most once (monitorPosition and scanEntry are mutually
// exclusive per symbol), so the Map alone would never see the same stamp
// twice and could never fire at all.
const BAR_SEEN = new Map();   // symbol -> { t, h, l, c, v, firstSeenMs, revised }

function barSeenLoad(state) {
  BAR_SEEN.clear();
  const today = getToday();
  const box = state._barSeen;
  if (!box || box.day !== today || !box.bars || typeof box.bars !== "object") {
    state._barSeen = { day: today, bars: {} };
    return;
  }
  for (const [sym, rec] of Object.entries(box.bars)) {
    if (rec && typeof rec === "object" && typeof rec.t === "string") BAR_SEEN.set(sym, rec);
  }
}

function barSeenFlush(state) {
  const today = getToday();
  if (!state._barSeen || state._barSeen.day !== today) state._barSeen = { day: today, bars: {} };
  state._barSeen.bars = Object.fromEntries(BAR_SEEN);
}

// Called once per decision, with the bar that decision was made on.
// Writes ONE bar_revised record per (symbol, stamp) if any of v/h/l/c
// moved since that stamp was first used. Returns the record or null, for
// the tests; no caller branches on it. Never throws.
const BAR_REVISION_FIELDS = ["v", "h", "l", "c"];
function noteDecisionBar(state, symbol, bar, nowMs = Date.now()) {
  try {
    if (!bar || typeof bar.t !== "string") return null;
    const prev = BAR_SEEN.get(symbol);
    if (!prev || prev.t !== bar.t) {
      // First sight of this stamp: remember it and stop.
      BAR_SEEN.set(symbol, {
        t: bar.t, h: bar.h, l: bar.l, c: bar.c, v: bar.v,
        firstSeenMs: nowMs, revised: false,
      });
      barSeenFlush(state);
      return null;
    }
    const moved = BAR_REVISION_FIELDS.filter(k => prev[k] !== bar[k]);
    // Already reported once for this stamp, or nothing moved.
    if (prev.revised || !moved.length) { barSeenFlush(state); return null; }
    prev.revised = true;                  // the no-repeat latch
    BAR_SEEN.set(symbol, prev);           // first-seen values are kept as `was`
    barSeenFlush(state);
    const rec = {
      type: "bar_revised", day: getToday(), symbol, barTime: bar.t,
      fields: moved,
      was: { h: prev.h, l: prev.l, c: prev.c, v: prev.v },
      now: { h: bar.h, l: bar.l, c: bar.c, v: bar.v },
      firstSeenAt: new Date(prev.firstSeenMs).toISOString(),
      secondsSinceFirstSeen: Math.round((nowMs - prev.firstSeenMs) / 1000),
      loggedAt: new Date().toISOString(),
      barClock: true,
    };
    fs.appendFileSync(SIGNALS_FILE, JSON.stringify(rec) + "\n");
    return rec;
  } catch (e) {
    // Deliberately swallowed, like logSignal: a full disk or a bad path
    // must cost a log line, never a trading cycle.
    try { console.error(`noteDecisionBar failed (non-fatal): ${e.message}`); } catch {}
    return null;
  }
}

// Queue a skipped signal for a later price look, so its hypothetical
// outcome can be computed offline. Bounded list; oldest dropped.
function queueFollowup(state, snap, decision, reason) {
  try {
    const today = getToday();
    if (state._sigPending?.day !== today) state._sigPending = { day: today, items: [] };
    if (!snap.optionSymbol) return;            // nothing to price
    // Dedupe on its own, independently of _sigSeen. The caller only
    // queues on a fresh logSignal, but a queue that drains across cycles
    // must not be re-filled with a bar it has already priced — and
    // _sigSeen is capped, so it cannot be relied on as the only guard.
    const dup = state._sigPending.items.some(it =>
      it.symbol === snap.symbol && it.barTime === snap.barTime
      && it.decision === decision && (it.reason ?? null) === (reason ?? null));
    if (dup) return;
    state._sigPending.items.push({
      symbol: snap.symbol, optionSymbol: snap.optionSymbol, barTime: snap.barTime,
      decision, reason: reason ?? null, premium: snap.premium ?? null,
      queuedAt: new Date().toISOString(),
    });
    if (state._sigPending.items.length > SIG_PENDING_CAP) {
      state._sigPending.items.splice(0, state._sigPending.items.length - SIG_PENDING_CAP);
    }
  } catch { /* never affects a cycle */ }
}

// WHAT THE FOLLOW-UP SUPPORTS, and what it does not.
//
// Supports: "the contract this signal would have bought was quoted at X a
// few minutes later" — enough to ask whether skipped signals moved the way
// the strategy expected, and to compare the skipped population's drift
// against the taken population's.
//
// Does NOT support a P&L claim. It is a MID quote, so it ignores the
// spread the entry would actually have crossed; there is no order, so no
// liquidity, no partial fill, no market impact; nothing simulates the
// ladder, the trailing stop or the hard stop, so there is no exit; and the
// sampling is whenever the monitor child got to it, not a decision point.
// Treat it as "which way did it go", never as "what it would have made".
async function runShadowFollowups(state) {
  try {
    const items = state._sigPending?.day === getToday() ? state._sigPending.items : [];
    if (!items.length) return;
    let done = 0;
    while (items.length && done < FOLLOWUP_MAX_PER_CYCLE) {
      if (followupBudgetUsedMs >= FOLLOWUP_BUDGET_MS) {
        console.log(`shadow follow-up: budget spent, ${items.length} still queued`);
        return;
      }
      const it = items.shift();
      const started = Date.now();
      let quote = null;
      try {
        const res = await fetchWithTimeout(
          `https://data.alpaca.markets/v1beta1/options/quotes/latest?symbols=${it.optionSymbol}`,
          { headers: HEADERS }, FOLLOWUP_TIMEOUT_MS);
        const d = await res.json();
        const q = d.quotes?.[it.optionSymbol];
        if (q && Number.isFinite(q.ap) && Number.isFinite(q.bp)) {
          quote = { bid: q.bp, ask: q.ap, mid: +((q.ap + q.bp) / 2).toFixed(4) };
        }
      } catch { quote = null; }
      followupBudgetUsedMs += Date.now() - started;
      done++;
      try {
        fs.appendFileSync(SIGNALS_FILE, JSON.stringify({
          type: "followup", day: getToday(), symbol: it.symbol,
          optionSymbol: it.optionSymbol, barTime: it.barTime,
          decision: it.decision, reason: it.reason,
          premiumAtSignal: it.premium, queuedAt: it.queuedAt,
          quote, elapsedSec: Math.round((Date.now() - Date.parse(it.queuedAt)) / 1000),
          loggedAt: new Date().toISOString(),
          barClock: true,
        }) + "\n");
      } catch (e) {
        try { console.error(`shadow follow-up append failed (non-fatal): ${e.message}`); } catch {}
      }
    }
  } catch (e) {
    try { console.error(`runShadowFollowups failed (non-fatal): ${e.message}`); } catch {}
  }
}

function calcQty(premium, tradeBudget) {
  const budget = Math.min(tradeBudget, MAX_TRADE_BUDGET);
  return Math.max(1, Math.floor(budget / (premium * 100)));
}

// ─── ENTRY-SNAPSHOT INDICATORS (VWAP + RSI, for later analysis only) ──
// Computed from bars already fetched for computeSignal() — no extra
// network call. Never used in any entry/exit decision; purely recorded
// on the trade for the weekly deep-dive analysis planned later (e.g.
// price-vs-VWAP trend filter, RSI context).
//
// Session VWAP: cumulative (typical price × volume) over TODAY's bars
// only, up to and including the last CLOSED bar (mirrors how
// computeSignal already treats "the last closed bar" as the decision
// point).
function computeVWAP(bars) {
  const today = getToday();
  const todayBars = closedBarsOnly(bars).filter(b => new Date(b.t).toISOString().split("T")[0] === today);
  if (!todayBars.length) return null;
  const closedTodayBars = todayBars;
  let cumPV = 0, cumV = 0;
  for (const b of closedTodayBars) {
    cumPV += (b.h + b.l + b.c) / 3 * b.v;
    cumV += b.v;
  }
  return cumV > 0 ? +(cumPV / cumV).toFixed(4) : null;
}

// RSI(14), Wilder smoothing, over the full multi-day closes series
// (not reset daily — a daily reset would leave too few bars early in
// the session). Ends at the last CLOSED bar, same convention as above.
function computeRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  let avgGain = gains / period, avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return +(100 - 100 / (1 + rs)).toFixed(2);
}

// ─── INDICATORS ──────────────────────────────────────────────
function computeEMA(values, period) {
  if (!values || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

// ─── SIGNAL: EMA REGIME + ROLLING BREAKOUT + VOLUME ─────────────
function computeSignal(bars, params) {
  const minBars = params.emaSlow + Math.max(params.breakoutLookback, params.volAvgLookback) + 2;
  if (bars.length < minBars) return null;

  const closedBars = closedBarsOnly(bars); // closed by the clock, not by position
  if (closedBars.length < minBars - 1) return null;
  const lastClosed = closedBars[closedBars.length - 1];

  const closes = closedBars.map(b => b.c);
  const emaFast = computeEMA(closes, params.emaFast);
  const emaSlow = computeEMA(closes, params.emaSlow);
  if (emaFast === null || emaSlow === null) return null;

  const priorBars = closedBars.slice(0, -1); // bars before the last closed bar
  const breakoutWindow = priorBars.slice(-params.breakoutLookback);
  const volWindow = priorBars.slice(-params.volAvgLookback);
  if (breakoutWindow.length < params.breakoutLookback || volWindow.length < params.volAvgLookback) return null;

  const breakoutHigh = Math.max(...breakoutWindow.map(b => b.h));
  const breakoutLow  = Math.min(...breakoutWindow.map(b => b.l));
  const avgVol = volWindow.reduce((a, b) => a + b.v, 0) / volWindow.length;
  const volRatio = avgVol > 0 ? lastClosed.v / avgVol : 0;
  const volumeOk = volRatio >= params.volumeMultiplier;

  const regime = emaFast > emaSlow ? "bullish" : emaFast < emaSlow ? "bearish" : "flat";

  let signal = null;
  if (regime === "bullish" && lastClosed.c > breakoutHigh && volumeOk) signal = "CALL";
  if (regime === "bearish" && lastClosed.c < breakoutLow && volumeOk) signal = "PUT";

  return { signal, regime, emaFast, emaSlow, breakoutHigh, breakoutLow, volRatio, lastClose: lastClosed.c, lastVolume: lastClosed.v, barTime: lastClosed.t };
}

function computeRegime(bars, params) {
  const closedBars = closedBarsOnly(bars);
  const closes = closedBars.map(b => b.c);
  const emaFast = computeEMA(closes, params.emaFast);
  const emaSlow = computeEMA(closes, params.emaSlow);
  if (emaFast === null || emaSlow === null) return null;
  return emaFast > emaSlow ? "bullish" : emaFast < emaSlow ? "bearish" : "flat";
}

// ─── DAILY REALIZED P&L / OPEN POSITION COUNT ───────────────────
// Today's realised P&L, replayed trade by trade from the outcomes log. A
// missing or unreadable log reads as zeros, which fails open (keeps
// trading) rather than halting the bot on a filesystem hiccup.
//
// Returns { net, peak, stopped, reason }:
//   net     — realised P&L for today
//   peak    — the highest `net` reached at any point today
//   stopped — the loss stop became true at some point today
//   reason  — "loss" when it did, else null
//
// `stopped` is STICKY and yet nothing is persisted: realised P&L only
// changes when logTrade() appends, so replaying today's records rebuilds
// the whole day exactly — including a condition that was true at trade 3
// and false again by trade 7. That is why there is no _dayStopped flag.
// A stored flag would be lost by the boot-time `reset --hard origin/main`
// whenever the last push had not landed; a replay cannot be.
//
// Records are sorted by exitTime rather than trusted in file order:
// logTrade appends in close order, but this log has been rebuilt from a
// backup branch once already and may be re-ordered again.
// effectivePnl(r) — the dollars this trade ACTUALLY realised, when we
// know them.
//
// `r.pnl` is computed from `exitPremium`, which on a broker-side stop is
// a QUOTE fetched after the fact, not the fill: measured on this log, the
// bot notices an `alpaca_stop` a median of 27 s after it filled (min 2 s,
// max 69 s, n=37), and prices the exit at whatever the mid was by then.
// `r.pnlAtFill` is the same trade priced at the real fill. Since fill
// capture went live on 2026-10-23 the two differ in one direction:
//   LAB  n=78  reported $+113 at fill $-483  (gap $-596,  -$7.6/trade)
//   v21  n=27  reported $+4   at fill $-358  (gap $-362, -$13.4/trade)
// So the day-level safety rails have been reading a day that is better
// than the one the account actually had.
//
// `typeof` and not `||`: pnlAtFill === 0 is a real, already-observed
// value (LAB TSLA 2026-10-29, v21 IWM 2026-10-29), and treating it as
// falsy would fall back to `pnl` and re-introduce the very gap this
// helper exists to remove — on LAB's 2026-10-29 that single record moves
// the day net from -$449 to -$430.
//
// NONE of the day-level thresholds was retuned alongside this change:
// LAB STOP_DAY_LOSS -500, MAX_DAILY_LOSS 1000, PROFIT_FLOOR 300 and
// v21 STOP_DAY_LOSS -280, DAILY_LOSS_LIMIT -600, PROFIT_FLOOR 170 all
// keep their current values. The numbers they are compared against get
// more accurate; where the line sits is a separate decision.
function effectivePnl(r) {
  return (typeof r.pnlAtFill === "number") ? r.pnlAtFill : r.pnl;
}

function getTodayRealizedDay() {
  const today = getToday();
  const todays = [];
  try {
    const lines = fs.readFileSync("outcomes_lab.jsonl", "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      try { const r = JSON.parse(line); if (r.day === today) todays.push(r); } catch {}
    }
  } catch {}
  todays.sort((a, b) => Date.parse(a.exitTime) - Date.parse(b.exitTime));

  let net = 0, peak = 0, stopped = false, reason = null;
  for (const r of todays) {
    // Fill-accurate where the fill is known, reported otherwise. This is
    // the ONLY line in this file that switched: the learner
    // (tuningBucket, computeMetric, combos), the `win` flag, `pnlPct`,
    // the cooldown and daily_report.js all still read `r.pnl`.
    net += effectivePnl(r);
    if (net > peak) peak = net;
    // Checked after EVERY record, so a later recovery cannot clear it.
    if (!stopped && net <= STOP_DAY_LOSS) { stopped = true; reason = "loss"; }
  }
  return { net, peak, stopped, reason };
}

// Unchanged contract for the tier-2 call sites, which only ever wanted
// the day's net.
function getTodayRealizedPnl() { return getTodayRealizedDay().net; }

// ─── OPTION EXPIRY, FROM THE OCC SYMBOL ───────────────────────────
// "SPY261020P00600000" → "2026-10-20". Used only to keep an EXPIRED
// contract out of the profit floor's unrealised sum: unrealized_pl is
// cumulative since entry, so a contract that expired days ago still
// reports a number, and counting it would move today's floor on P&L that
// is not today's. The day basis is getToday() — the same UTC date key
// logTrade writes as `day` and readDayPeak uses — so an expiry equal to
// today is kept (0DTE is the normal case here) and only strictly earlier
// expiries are dropped.
//
// Returns null when the symbol does not parse. A null is NOT excluded:
// dropping a position because its symbol looked odd would understate the
// day and could silently disarm the floor. It is counted separately and
// logged as unparsed_n so an unexpected format is visible rather than
// silent.
function optionExpiryISO(optSym) {
  const m = /^[A-Z]+(\d{6})[CP]/.exec(optSym || "");
  if (!m) return null;
  const d = m[1];
  return `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4, 6)}`;
}

// ─── DAY-PEAK JOURNAL (for the profit floor's arming) ─────────────
// The running maximum of the day's TOTAL P&L. The unrealised half cannot
// be replayed from anything, and nothing survives in memory between
// cycles, so a peak reached only on open positions would be forgotten and
// the gate would go inert at exactly the wrong moment.
//
// The day key is getToday() — the SAME value logTrade writes as `day`,
// never a second date computation. A file whose day is not today reads as
// a peak of 0, so a stale file can never arm the floor.
//
// Every failure mode here reads the peak LOWER, leaving the gate inert:
// permissive by design. The gate's own fail-closed behaviour (untrusted
// positions snapshot, or no ask) is independent of this file.
function readDayPeak() {
  try {
    const d = JSON.parse(fs.readFileSync(DAYPEAK_FILE, "utf8"));
    if (d && d.day === getToday() && Number.isFinite(d.peakTotal)) {
      return { day: d.day, peakTotal: d.peakTotal };
    }
  } catch {}
  return { day: getToday(), peakTotal: 0 };
}

// Writes only when BOTH hold: the candidate has reached the floor, and it
// is strictly higher than what is on disk. The floor condition keeps the
// file untouched on every ordinary day, which is the point — fewer writes
// mean fewer commits for syncToGitHub to carry and less exposure to the
// line-wise `merge -X ours` recovery. The consequence to remember when
// reading logs: `peak` shows +0 until the day's total first reaches the
// floor, so a low peak does NOT mean the day never made money.
// Monotonic, so a writer never lowers the recorded peak. tmp + rename, so
// a reader never sees a torn file.
// Two unlocked processes can still lose an update, which can only ever
// leave the peak too LOW — the permissive direction — and the next cycle
// re-raises it.
function bumpDayPeak(candidate) {
  if (!Number.isFinite(candidate)) return readDayPeak().peakTotal;
  const cur = readDayPeak();
  // Below the floor there is nothing worth journaling: arming needs a peak
  // at or above it, so a lower peak changes no decision.
  if (candidate < profitFloor(candidate)) return cur.peakTotal;
  if (candidate <= cur.peakTotal) return cur.peakTotal;
  const tmp = `${DAYPEAK_FILE}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ day: getToday(), peakTotal: candidate }));
    fs.renameSync(tmp, DAYPEAK_FILE);
    return candidate;
  } catch (e) {
    console.error(`bumpDayPeak failed (peak stays ${cur.peakTotal}):`, e.message);
    try { fs.unlinkSync(tmp); } catch {}
    return cur.peakTotal;
  }
}
function countOpenPositions(state) {
  return ALLOWED_TICKERS.filter(sym => state[sym]?.active).length;
}

// ─── LOG TRADE OUTCOME (with entry-condition snapshot) ──────────
// exitStockPrice is optional (undefined for any call site that doesn't
// have it) — falls back to null so old-style callers never break.
// ─── WORST-CASE P&L — RECORD ONLY ────────────────────────────────────
// (exit − entry) × qty × 100 with both legs taken against us: the ASK
// paid at entry, the BID received at exit. The real stop fill replaces
// the bid when there is one, since on that path the fill is what actually
// happened rather than what was quoted.
//
// All-or-nothing by the same rule pnlAtFill already uses: null unless
// both legs are real prices, and null on any *_est reason whose
// exitPremium is an invented 65% of entry. A half-real pairing would be
// the same bias measured once instead of twice.
//
// Nothing in this file reads the result. It exists so the evaluation can
// put a floor under a reported figure that is computed from mids.
function worstCasePnlOrNull(pos, exitLegs, exitFill, reason) {
  if (String(reason).endsWith("_est")) return null;
  const entryAsk = typeof pos?.entryAsk === "number" && pos.entryAsk > 0 ? pos.entryAsk : null;
  if (entryAsk === null) return null;
  const stopFill = exitFill && exitFill.source === "stop_order" && exitFill.confirmed === true
    && typeof exitFill.price === "number" && exitFill.price > 0 ? exitFill.price : null;
  const exitPx = stopFill !== null
    ? stopFill
    : (exitLegs && typeof exitLegs.bid === "number" && exitLegs.bid > 0 ? exitLegs.bid : null);
  if (exitPx === null) return null;
  const qty = typeof pos?.qty === "number" && pos.qty > 0 ? pos.qty : null;
  if (qty === null) return null;
  return Math.round((exitPx - entryAsk) * qty * 100);
}

function logTrade(pos, symbol, exitPremium, reason, fillSource, exitStockPrice, exitFill = null, exitLegs = null) {
  try {
    const tradeId = `${symbol}_${pos.entryTime}`;
    let existing = "";
    try { existing = fs.readFileSync("outcomes_lab.jsonl", "utf8"); } catch {}
    if (existing.includes(`"tradeId":"${tradeId}"`)) {
      console.log(`logTrade: skipped duplicate ${tradeId}`);
      return false;
    }
    const pnlPct = (exitPremium - pos.entryPremium) / pos.entryPremium * 100;
    const pnl = Math.round((exitPremium - pos.entryPremium) * pos.qty * 100);
    // P&L at the REAL fills, additive and deliberately all-or-nothing.
    // Null unless BOTH sides are real prices: a real entry fill against a
    // quoted exit is not "P&L at fill", it is the same bias measured once
    // instead of twice, and summing such records would mislead. Also null
    // on any *_est exit, whose exitPremium is an invented 65% of entry.
    const entryFillPx = typeof pos.entryFillPrice === "number" && pos.entryFillPrice > 0
      ? pos.entryFillPrice : null;
    const exitFillPx = exitFill && typeof exitFill.price === "number" && exitFill.price > 0
      ? exitFill.price : null;
    const bothReal = entryFillPx !== null && exitFillPx !== null
      && !String(reason).endsWith("_est");
    const record = {
      day: getToday(), symbol, signal: pos.signal, optionSymbol: pos.optionSymbol, strike: pos.strike,
      tradeId, entryPremium: pos.entryPremium, exitPremium: +exitPremium.toFixed(2), qty: pos.qty,
      pnl, pnlPct: +pnlPct.toFixed(1), win: pnl > 0, reason, fillSource,
      entryTime: new Date(pos.entryTime).toISOString(), exitTime: new Date().toISOString(),
      entryConditions: pos.entryConditions || null,
      strategyVersion: pos.strategyVersion || null,
      // Exit-snapshot indicator, for the weekly deep-dive analysis —
      // null on any trade closed before this field existed.
      exitStockPrice: exitStockPrice ?? null,
      // Stop-order provenance. Which stop was actually protecting the
      // position at exit could not be answered from this file before —
      // reconstructing it needed 958 revisions of state_lab.json. Pure
      // record: nothing here is read by any trading decision.
      //   ladder1/2 → whether a profit ladder had fired
      //   stopPct   → the floor in force (takeProfit1/2LockPct)
      //   peakPct   → highest pnlPct any monitor cycle SAMPLED, not the
      //               market's true peak
      //   stopOrderIdAtExit → null here means the position was running
      //               with no broker-side stop at all
      ladder1: pos.ladder1 === true,
      ladder2: pos.ladder2 === true,
      stopPct: pos.stopPct ?? null,
      trailPct: pos.trailPct ?? null,
      peakPct: typeof pos.peakPct === "number" ? +pos.peakPct.toFixed(1) : null,
      stopOrderIdAtExit: pos.stopOrderId ?? null,
      hardStopPrice: pos.hardStopPrice ?? null,
      // ── FILL-ACCURATE P&L — appended LAST, on purpose ──
      // Everything above is byte-for-byte what the previous version
      // wrote. These keys go at the end so the old serialization stays a
      // literal PREFIX of the new one, which keeps logTrade's own
      // substring duplicate guard above matching exactly as before and
      // keeps test_stop_detect's prefix assertion true.
      //
      // Field names match scan_v21.js exactly, so one analysis reads both
      // bots. Three states throughout:
      //   null  → nothing was looked up, or the lookup found nothing
      //   false → it looked and the price is unconfirmed (qty mismatch)
      //   true  → the price is what the broker actually filled at
      entryFillPrice: pos.entryFillPrice ?? null,
      entryFillConfirmed: typeof pos.entryFillConfirmed === "boolean" ? pos.entryFillConfirmed : null,
      fillSourceEntry: pos.fillSourceEntry ?? null,
      entryFilledAt: pos.entryFilledAt ?? null,
      exitFillPrice: exitFill?.price ?? null,
      exitPriceConfirmed: exitFill ? exitFill.confirmed : null,
      exitFillSource: exitFill?.source ?? null,
      // When the broker actually filled. exitTime above is when this bot
      // NOTICED, which on the reconcile path is up to a full cycle later.
      exitFilledAt: exitFill?.filledAt ?? null,
      pnlAtFill: bothReal ? Math.round((exitFillPx - entryFillPx) * pos.qty * 100) : null,
      pnlPctAtFill: bothReal ? +((exitFillPx - entryFillPx) / entryFillPx * 100).toFixed(1) : null,
      // ── STAGE 0 SHADOW: the spread this entry crossed ──
      // Appended last, like every additive field before it, so the old
      // serialization stays a literal prefix. Set in scanEntry's state
      // literal from a quote taken before the buy; null on older
      // positions and whenever that quote failed.
      entryBid: pos.entryBid ?? null,
      entryAsk: pos.entryAsk ?? null,
      entrySpreadPct: pos.entrySpreadPct ?? null,
      // Appended last, same as every additive field above, so records
      // written before this change stay a literal prefix of this shape.
      // true means the entry was decided on a clock-closed bar; the field
      // is ABSENT on earlier trades and absent must be read as false.
      barClock: true,
      // ── THE EXIT'S OWN BID/ASK, OBSERVATION ONLY ──
      // Captured once in closePosition AFTER the sell was accepted (see
      // the comment there). Null whenever that quote was unavailable, and
      // on the "already flat at Alpaca" path where the function returns
      // before the capture. Nothing in this file reads any of these.
      exitBid: exitLegs && Number.isFinite(exitLegs.bid) ? exitLegs.bid : null,
      exitAsk: exitLegs && Number.isFinite(exitLegs.ask) ? exitLegs.ask : null,
      exitSpreadPct: exitLegs && Number.isFinite(exitLegs.bid) && Number.isFinite(exitLegs.ask)
        && Number.isFinite(exitLegs.mid) && exitLegs.mid > 0
        ? +((exitLegs.ask - exitLegs.bid) / exitLegs.mid * 100).toFixed(3) : null,
      // The quote's own age at the moment it was taken. Null when the feed
      // sent no usable stamp, so unknown never reads as 0. This is the
      // field that will finally say whether the option quotes are live.
      exitQuoteAgeSec: exitLegs ? quoteAgeSec(exitLegs.t) : null,
      // ── WORST-CASE P&L, FOR THE EVALUATION ONLY ──
      // The conservative pairing: pay the ASK going in, receive the BID
      // coming out. Uses the broker's real STOP fill in place of the bid
      // when there is one, because on that path the fill is what actually
      // happened. A confirmed `sell_order` fill is deliberately NOT used
      // here — the brief said a real stop fill — so a sold exit is valued
      // at its bid. All-or-nothing: null unless both legs are real, never
      // a guess, and null on any *_est reason. No decision reads it.
      worstCasePnl: worstCasePnlOrNull(pos, exitLegs, exitFill, reason),
    };
    fs.appendFileSync("outcomes_lab.jsonl", JSON.stringify(record) + "\n");
    console.log(`logged: ${symbol} ${pos.signal} ${pnlPct.toFixed(1)}% (${reason})`);
    return true;
  } catch (e) { console.error("logTrade failed:", e.message); return false; }
}

function closeMessageText(reason, symbol, pos, pnlPct, pnl) {
  const sign = pnl >= 0 ? "+" : "";
  const tail = `${pnlPct.toFixed(1)}% | ${sign}$${pnl}`;
  switch (reason) {
    case "force_exit":         return `🔔 <b>خروج إجباري ${symbol}</b>\n${pos.signal} | ${tail}`;
    case "hard_stop":          return `🛑 <b>وقف خسارة ${symbol}</b>\n${tail}`;
    case "ladder_stop":        return `💰 <b>وقف ربح ${symbol}</b>\n${tail}`;
    case "regime_flip":        return `🔄 <b>${symbol} انعكاس الاتجاه</b>\n${tail}`;
    case "daily_loss_breaker": return `🚨 <b>${symbol} إغلاق طارئ — تجاوز حد الخسارة اليومي</b>\n${tail}`;
    case "alpaca_stop":
    case "alpaca_stop_est":    return `🛑 <b>${symbol} أُقفلت (Alpaca)</b>\n${tail}`;
    default:                   return `${symbol} أُغلقت (${reason})\n${tail}`;
  }
}

// ─── UNIFIED POSITION CLOSE ──────────────────────────────────
async function closePosition(state, symbol, pos, exitPremium, reason, fillSource, skipSell = false) {
  // One extra lightweight quote fetch here — only when a position is
  // actually closing, not every monitor cycle — same call already used
  // once per trade at entry (getLatestPrice). Recorded for later
  // analysis only; getLatestPrice already returns null on failure, so
  // this never blocks or fails the actual close below.
  const exitStockPrice = await getLatestPrice(symbol);
  let soldQty = pos.qty;
  // The id of the sell order this function places, so its real fill can be
  // looked up after the close is already done. Stays null on the reconcile
  // path (no sell) and on every early return.
  let sellOrderId = null;
  let exitFill = null;
  if (!skipSell) {
    // Never trust local state's qty for how much to sell — verify against
    // Alpaca first. This is the fix for the AMZN incident: a stale/lost
    // local qty led to a sell order for more contracts than were actually
    // held, flipping a long option position into an unintended short.
    //
    // Checked BEFORE touching the existing protective stop order, on
    // purpose: that stop order is the last line of defense for exactly
    // the moment this check can't reach Alpaca (persistent network
    // failure) — cancelling it before confirming a replacement can be
    // placed would strip the position's only protection at the worst
    // possible time. On `null`, leave it completely alone and retry
    // next cycle.
    const ownedQty = await getOwnedQty(pos.optionSymbol);

    if (ownedQty === null) {
      console.error(`${symbol}: could not verify owned qty at Alpaca — leaving existing stop order in place, skipping sell this cycle (${reason})`);
      await tg(`⚠️ <b>${symbol}: تعذّر التحقق من الكمية في Alpaca</b>\nلم يُرسل أمر بيع (${reason})، ووقف الخسارة الحالي في Alpaca بقي كما هو دون تعديل. ستتم إعادة المحاولة الدورة القادمة.`, pos.msgId);
      return;
    }

    if (pos.stopOrderId) await alpaca(`/orders/${pos.stopOrderId}`, "DELETE").catch(() => {});

    if (ownedQty === 0) {
      console.warn(`${symbol}: no position at Alpaca (already flat) — clearing local state without selling (${reason})`);
      await tg(`ℹ️ <b>${symbol}: لا يوجد مركز فعلي في Alpaca</b>\nتم تنظيف الحالة المحلية بدون إرسال أمر بيع (${reason}).`, pos.msgId);
      logTrade(pos, symbol, exitPremium, reason, fillSource, exitStockPrice);
      delete state[symbol];
      saveState(state);
      return;
    }

    if (pos.qty > ownedQty) {
      console.warn(`${symbol}: requested sell qty ${pos.qty} > owned ${ownedQty} — selling owned qty only (${reason})`);
      await tg(`⚠️ <b>${symbol}: فرق في الكمية</b>\nالمطلوب بيعه ${pos.qty} لكن المملوك فعلياً في Alpaca ${ownedQty} — تم بيع ${ownedQty} فقط.`, pos.msgId);
      soldQty = ownedQty;
    }

    const order = await alpaca("/orders", "POST", {
      symbol: pos.optionSymbol, qty: String(soldQty), side: "sell",
      type: "market", time_in_force: "day"
    });
    if (!order.id) {
      console.error(`${symbol}: close sell order failed (${reason}):`, order);
      await tg(`⚠️ <b>فشل إغلاق ${symbol}</b>\nأمر البيع لم يُنفَّذ (${reason}) — يحتاج تدخلاً يدوياً.`, pos.msgId);
      return;
    }
    sellOrderId = order.id;
  }
  // ── the exit's REAL fill, per exit path ──
  // Deliberately here and not in monitorPosition(): the sell is already
  // placed, so a slow or failed lookup costs a null field and nothing
  // else, and monitorPosition stays byte-identical for the suites that
  // pin it.
  //
  //   sold here (ladder_stop, regime_flip, force_exit, hard_stop,
  //   daily_loss_breaker) → the sell order's own fill, after a 1s settle.
  //
  //   alpaca_stop → no sell happened; the stop order this bot placed at
  //   entry IS the order that filled, and its id is already on pos. It
  //   filled minutes ago at the broker, so no wait.
  //
  //   alpaca_stop_est → NOTHING is looked up. exitPremium on that path is
  //   an invented 65% of entry, and a record built on a guess must read
  //   as a guess: exitFillPrice stays null and pnlAtFill with it.
  //
  //   ownedQty === 0 → returns above, before this; no order to ask about.
  try {
    if (sellOrderId) exitFill = await getSellFill(sellOrderId, soldQty);
    else if (reason === "alpaca_stop" && pos.stopOrderId) {
      exitFill = await fillFromOrder(pos.stopOrderId, pos.qty, EXIT_FILL_TIMEOUT_MS, "stop_order");
    }
    if (exitFill) console.log(`${symbol}: exit fill ${exitFill.price ?? "n/a"} (${exitFill.source})`);
  } catch (e) {
    console.error(`${symbol}: exit fill capture failed (non-fatal):`, e.message);
  }
  // ── the exit's bid/ask, ONE fetch, observation only ──
  // Placed HERE, after the sell order is already accepted, for the same
  // reason the fill lookup above is here: a slow or failed quote must cost
  // a null field and nothing else. Before the sell it would delay the
  // sell by a round-trip, and delaying a stop-loss is a real cost; the
  // monitor cycle itself is untouched either way, because closePosition
  // runs only when a position is actually closing, never per cycle.
  //
  // Consequence, recorded honestly rather than hidden: our own market
  // sell has already hit the book, so a thin contract's bid can have
  // moved. For the sizes here (1-3 contracts) that is small, and the
  // alternative costs sell latency.
  //
  // On the reconcile path (skipSell) no sell happened, so this IS the
  // quote at exit detection. On the "already flat at Alpaca" path the
  // function returns above and these fields stay null, as exitFill does.
  let exitLegs = null;
  try { exitLegs = await getQuoteLegs(pos.optionSymbol); }
  catch (e) { console.error(`${symbol}: exit quote capture failed (non-fatal):`, e.message); }
  const pnl = Math.round((exitPremium - pos.entryPremium) * soldQty * 100);
  const pnlPct = (exitPremium - pos.entryPremium) / pos.entryPremium * 100;
  logTrade(pos, symbol, exitPremium, reason, fillSource, exitStockPrice, exitFill, exitLegs);
  await tg(closeMessageText(reason, symbol, pos, pnlPct, pnl), pos.msgId);

  // Set re-entry cooldown: block this (symbol × signal × direction) for 30 min after losing stops
  if (STOP_REASONS.has(reason) && pnlPct < 0) {
    state._cooldowns = state._cooldowns || {};
    state._cooldowns[`${symbol}_${pos.signal}`] = Date.now() + COOLDOWN_DURATION;
    console.log(`⏸️  Re-entry cooldown: ${symbol} ${pos.signal} blocked for 30min (${reason}, ${pnlPct.toFixed(1)}%)`);
  }

  delete state[symbol];
  saveState(state);
}

// ─── PERIODIC UPDATE MESSAGE ─────────────────────────────────
function progressBar(pnlPct, maxPct = 100) {
  const filled = Math.max(0, Math.min(10, Math.round((pnlPct / maxPct) * 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

function buildUpdateMsg(symbol, pos, pnlPct, currentPremium) {
  const bar = progressBar(pnlPct);
  const sign = pnlPct >= 0 ? "+" : "";
  const pnl = Math.round((currentPremium - pos.entryPremium) * pos.qty * 100);
  const elapsed = Math.round((Date.now() - pos.entryTime) / 60000);
  const emoji = pnlPct >= 20 ? "🚀" : pnlPct >= 10 ? "📈" : pnlPct >= 0 ? "🟢" : pnlPct >= -15 ? "🟡" : "🔴";
  const tp1 = pos.ladder1 ? "✅" : `+${pos.takeProfit1Pct}%`;
  const tp2 = pos.ladder2 ? "✅" : `+${pos.takeProfit2Pct}%`;
  return `${symbol} ${pos.signal} $${pos.strike} ${emoji}\n${bar} ${sign}${pnlPct.toFixed(1)}% | ${sign}$${pnl} | ${elapsed}m\nTP1 ${tp1} | TP2 ${tp2} | SL ${pos.stopLossPct}%\n$${currentPremium.toFixed(2)}/عقد`;
}

async function updateStopOrder(pos, newStopPrice) {
  try {
    // A stop order is a sell path too — it just executes later, when
    // triggered. Same guard as closePosition(), checked BEFORE touching
    // the existing stop order: if we can't verify the real position, the
    // current (older, wider) stop order must be left completely alone
    // rather than cancelled with no replacement — this call only runs
    // when a profit ladder already fired and flipped pos.ladder1/2 to
    // true, so a failure here means monitorPosition() won't retry this
    // specific tightening again; the ONLY thing still protecting the
    // position broker-side is whatever stop order is currently live.
    const ownedQty = await getOwnedQty(pos.optionSymbol);
    if (ownedQty === null) {
      console.error(`updateStopOrder(${pos.optionSymbol}): could not verify owned qty at Alpaca — leaving existing stop order in place`);
      return;
    }

    if (pos.stopOrderId) await alpaca(`/orders/${pos.stopOrderId}`, "DELETE");

    if (ownedQty === 0) {
      console.warn(`updateStopOrder(${pos.optionSymbol}): no position at Alpaca — skipping stop update`);
      pos.stopOrderId = null;
      return;
    }
    let stopQty = pos.qty;
    if (stopQty > ownedQty) {
      console.warn(`updateStopOrder(${pos.optionSymbol}): requested qty ${stopQty} > owned ${ownedQty} — using owned qty`);
      await tg(`⚠️ <b>${pos.optionSymbol}: فرق كمية في أمر الوقف</b>\nالمطلوب ${stopQty} لكن المملوك ${ownedQty} — استُخدم ${ownedQty}.`, pos.msgId);
      stopQty = ownedQty;
    }

    const stopOrder = await alpaca("/orders", "POST", {
      symbol: pos.optionSymbol, qty: String(stopQty), side: "sell",
      type: "stop", time_in_force: "day", stop_price: String(Math.max(0.01, newStopPrice))
    });
    pos.stopOrderId = stopOrderIdOrNull(`${pos.optionSymbol} ladder stop`, stopOrder);
    console.log(`${pos.optionSymbol}: new stop @ $${newStopPrice.toFixed(2)} (order ${pos.stopOrderId})`);
  } catch (e) { console.error("updateStopOrder THREW (network/timeout, not a rejection):", e.message); }
}

// ─── MONITOR OPEN POSITION ──────────────────────────────────
async function monitorPosition(state, strategy, symbol) {
  const pos = state[symbol];
  if (!pos?.active) return;

  const currentPremium = await getQuote(pos.optionSymbol);
  if (!currentPremium) return;
  const pnlPct = (currentPremium - pos.entryPremium) / pos.entryPremium * 100;

  // Daily loss circuit breaker — flatten immediately
  if (getTodayRealizedPnl() <= -MAX_DAILY_LOSS) {
    await closePosition(state, symbol, pos, currentPremium, "daily_loss_breaker", "order_fill");
    return;
  }

  if (isForceExit()) {
    await closePosition(state, symbol, pos, currentPremium, "force_exit", "order_fill");
    return;
  }

  if (pnlPct <= pos.stopLossPct) {
    await closePosition(state, symbol, pos, currentPremium, "hard_stop", "order_fill");
    return;
  }

  // Profit ladder
  let ladderJustFired = false;
  if (pnlPct >= pos.takeProfit2Pct && !pos.ladder2) {
    pos.ladder2 = true; pos.ladder1 = true;
    pos.stopPct = pos.takeProfit2LockPct; pos.trailPct = pos.trailingPct;
    pos.peakPct = Math.max(pos.peakPct || 0, pnlPct);
    const newStop = +(pos.entryPremium * (1 + pos.takeProfit2LockPct / 100)).toFixed(2);
    await updateStopOrder(pos, newStop);
    await tg(`${symbol} مستوى 2: +${pnlPct.toFixed(1)}% | وقف +${pos.takeProfit2LockPct}% + تريلينق ${pos.trailingPct}%`, pos.msgId);
    ladderJustFired = true;
  }
  if (pnlPct >= pos.takeProfit1Pct && !pos.ladder1) {
    pos.ladder1 = true; pos.stopPct = pos.takeProfit1LockPct;
    pos.peakPct = Math.max(pos.peakPct || 0, pnlPct);
    const newStop = +(pos.entryPremium * (1 + pos.takeProfit1LockPct / 100)).toFixed(2);
    await updateStopOrder(pos, newStop);
    await tg(`${symbol} مستوى 1: +${pnlPct.toFixed(1)}% | وقف +${pos.takeProfit1LockPct}%`, pos.msgId);
    ladderJustFired = true;
  }
  if (pos.trailPct) pos.peakPct = Math.max(pos.peakPct || 0, pnlPct);

  // Current effective stop floor — the ladder-tightened floor once
  // profit-locking has kicked in, otherwise the original hard stop.
  // Reused below for both the close check and the near-stop warning.
  const currentStopFloor = pos.stopPct !== undefined
    ? (pos.trailPct ? pos.peakPct - pos.trailPct : pos.stopPct)
    : pos.stopLossPct;

  if (pos.stopPct !== undefined && pnlPct <= currentStopFloor) {
    await closePosition(state, symbol, pos, currentPremium, "ladder_stop", "order_fill");
    return;
  }

  // Regime flip — trend thesis invalidated
  const bars = await getBars(symbol, "15Min", 5);
  const regimeNow = computeRegime(bars, strategy.params);
  if (regimeNow) {
    const against = (pos.signal === "CALL" && regimeNow === "bearish") || (pos.signal === "PUT" && regimeNow === "bullish");
    if (against) {
      await closePosition(state, symbol, pos, currentPremium, "regime_flip", "order_fill");
      return;
    }
  }

  // ── EVENT-DRIVEN UPDATES (position still open this cycle) ───
  // Replaces the old fixed 2-minute interval, which sent a message every
  // cycle regardless of whether anything happened. Now: silence unless
  // something noteworthy occurred.

  // Near-stop warning — once, the first time price comes within 5 points
  // of whichever stop currently protects the position. Never repeats.
  if (!pos.nearStopWarned && (pnlPct - currentStopFloor) <= 5) {
    pos.nearStopWarned = true;
    await tg(`⚠️ <b>${symbol} قريب من الوقف</b>\n${pnlPct.toFixed(1)}% | الوقف الحالي عند ${currentStopFloor.toFixed(1)}%`, pos.msgId);
  }

  // ±10% premium bands from entry — one message per NEW band crossed,
  // tracked via pos.lastReportedThreshold so re-entering an
  // already-reported band (price oscillating near a boundary) stays
  // silent. Skipped if a ladder message above already covered this exact
  // crossing (takeProfit1Pct/takeProfit2Pct can land on the same band).
  const thresholdLevel = Math.trunc(pnlPct / 10) * 10;
  if (thresholdLevel !== 0 && thresholdLevel !== pos.lastReportedThreshold) {
    pos.lastReportedThreshold = thresholdLevel;
    if (!ladderJustFired) {
      await tg(buildUpdateMsg(symbol, pos, pnlPct, currentPremium), pos.msgId);
    }
  }

  saveState(state);
}

// ─── SCAN FOR NEW ENTRIES ───────────────────────────────────
async function scanEntry(state, strategy, symbol, liveInAlpaca, dayCtx) {
  if (state[symbol]?.active) { bumpSigCount(state, "already_active"); return; }
  if (liveInAlpaca.has(symbol)) { bumpSigCount(state, "live_in_alpaca"); return; }
  if (isPastLastEntry()) { bumpSigCount(state, "past_last_entry"); return; }

  if (countOpenPositions(state) >= MAX_OPEN_POSITIONS) {
    console.log(`Max open positions (${MAX_OPEN_POSITIONS}) reached — skip ${symbol}`);
    bumpSigCount(state, "max_open_positions");
    return;
  }
  // One replay of the day covers both tiers: tier 1 (stop opening trades)
  // and tier 2 (the older, wider floor, whose force-close lives in
  // monitorPosition and is untouched).
  // F2 — an untrusted positions snapshot means the day's total P&L is
  // unknowable this cycle (alpaca() does not check res.ok, so an error body
  // is indistinguishable from "flat"). While the floor is enabled we refuse
  // to open anything on a number we cannot compute, armed or not: the cost
  // is one cycle of missed entries, the cost of being wrong the other way
  // is the giveback the floor exists to prevent. Placed here, before any
  // network call, so it is also the cheapest possible refusal.
  if (PROFIT_FLOOR_ENABLED && dayCtx?.trusted === false) {
    console.log(`${symbol}: positions snapshot untrusted — skipping entry (fail closed)`);
    return;
  }

  const day = getTodayRealizedDay();
  if (day.stopped) {
    console.log(`Day stopped (${day.reason}) — net $${day.net}, peak $${day.peak} — no new entries today`);
    bumpSigCount(state, "day_stopped");
    return;
  }
  if (day.net <= -MAX_DAILY_LOSS) {
    console.log(`Daily loss cap hit — no new entries today`);
    bumpSigCount(state, "daily_loss_cap");
    return;
  }

  const bars = await getBars(symbol, "15Min", 5);
  const sig = computeSignal(bars, strategy.params);
  if (!sig || !sig.signal) { bumpSigCount(state, "no_signal"); return; }

  // ── SHADOW SNAPSHOT — observation only, nothing below reads it ──
  // Built here, the first point at which a signal exists, and enriched as
  // each later step learns more. Every field is already in hand or free:
  // sig came from bars fetched above, the clock is local, and dayCtx was
  // computed by the caller. A field still unknown when a gate fires stays
  // null, which is the honest record of what the bot knew at that moment.
  const snapDt = new Date();
  // Observation only: has this bar been restated since it was first used?
  // Called before the snapshot so the record's order in the log matches
  // the order the bot saw things in. Nothing below reads its result.
  noteDecisionBar(state, symbol, bars.find(b => b.t === sig.barTime), snapDt.getTime());
  const snap = {
    day: getToday(), symbol, signal: sig.signal, barTime: sig.barTime,
    // Seconds from the signal bar's CLOSE to this decision. With a feed
    // that releases a bar at its close this is the cycle latency; a large
    // value means the decision was made on a stale bar.
    barAgeSec: Number.isFinite(Date.parse(sig.barTime))
      ? Math.round((snapDt.getTime() - (Date.parse(sig.barTime) + BAR_MS)) / 1000)
      : null,
    hourCT: +CHI_HM.formatToParts(snapDt).find(p => p.type === "hour").value,
    dow: ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][snapDt.getUTCDay()],
    regime: sig.regime,
    emaFast: +sig.emaFast.toFixed(4), emaSlow: +sig.emaSlow.toFixed(4),
    emaGapPct: sig.emaSlow ? +((sig.emaFast - sig.emaSlow) / sig.emaSlow * 100).toFixed(4) : null,
    breakoutHigh: sig.breakoutHigh, breakoutLow: sig.breakoutLow,
    // How far past the level the close actually was, signed so that
    // positive always means "through the level in the signal's direction".
    marginPct: sig.signal === "CALL"
      ? +((sig.lastClose - sig.breakoutHigh) / sig.breakoutHigh * 100).toFixed(4)
      : +((sig.breakoutLow - sig.lastClose) / sig.breakoutLow * 100).toFixed(4),
    rangePct: +((sig.breakoutHigh - sig.breakoutLow) / ((sig.breakoutHigh + sig.breakoutLow) / 2) * 100).toFixed(4),
    volRatio: +sig.volRatio.toFixed(2), lastClose: sig.lastClose, lastVolume: sig.lastVolume,
    spot: null, vwapAtEntry: null, rsiAtEntry: null,
    positionBucket: null, comboKey: null, sizeMultiplier: null,
    openPositions: countOpenPositions(state),
    dayNet: day.net, dayArmed: !!dayCtx?.armed,
    dayBudget: dayCtx?.budget != null ? Math.round(dayCtx.budget) : null,
    optionSymbol: null, strike: null, premium: null,
    bid: null, ask: null, spreadPct: null, qty: null, cost1: null,
  };

  // Check re-entry cooldown: block immediate re-entry of same (symbol × direction) after losing stops
  state._cooldowns = state._cooldowns || {};
  const cooldownKey = `${symbol}_${sig.signal}`;
  if (state._cooldowns[cooldownKey] && state._cooldowns[cooldownKey] > Date.now()) {
    const remainMin = Math.ceil((state._cooldowns[cooldownKey] - Date.now()) / 60000);
    console.log(`⏸️  ${symbol} ${sig.signal}: cooldown active (${remainMin}min remaining) — skipping entry`);
    logSignal(state, snap, "skipped", "cooldown");
    return;
  }
  delete state._cooldowns[cooldownKey]; // Clear expired cooldown

  // Entry-snapshot indicators for later analysis only (see
  // computeVWAP/computeRSI above) — reuses bars, no extra fetch.
  const closedBars = closedBarsOnly(bars);
  const vwapAtEntry = computeVWAP(bars);
  const rsiAtEntry = computeRSI(closedBars.map(b => b.c));
  snap.vwapAtEntry = vwapAtEntry; snap.rsiAtEntry = rsiAtEntry;

  const spot = await getLatestPrice(symbol);
  if (!spot) { logSignal(state, snap, "skipped", "no_spot"); return; }

  // ── COMBO-BASED POSITION SIZING ──────────────────────────────
  // Sizes THIS trade by how its (signal × position) combo has performed.
  // Simpler than symbol-based: pools all symbols so learns faster (n=8 in 1-2 days).
  // calcQty() already clamps to MAX_TRADE_BUDGET internally, so this can
  // never exceed the hard cap even at the ×1.5 tier.
  const positionBkt = positionBucket(spot, sig.breakoutHigh, sig.breakoutLow);
  const { comboKey, sizeMultiplier } = lookupComboMultiplier(strategy.combos, sig.signal, positionBkt);
  const effectiveBudget = strategy.params.tradeBudget * sizeMultiplier;
  snap.spot = spot; snap.positionBucket = positionBkt;
  snap.comboKey = comboKey; snap.sizeMultiplier = sizeMultiplier;
  snap.vwapDistPct = vwapAtEntry ? +((spot - vwapAtEntry) / vwapAtEntry * 100).toFixed(4) : null;

  const opt = await findOption(symbol, sig.signal, spot);
  if (!opt) { console.log(`${symbol}: no option within ${MAX_DTE} DTE`); logSignal(state, snap, "skipped", "no_option"); return; }

  let qty = calcQty(opt.premium, effectiveBudget);
  snap.optionSymbol = opt.symbol; snap.strike = opt.strike;
  snap.premium = opt.premium; snap.qty = qty;
  snap.cost1 = +(opt.premium * 100).toFixed(2);

  // ── EQUITY DRAWDOWN GUARD — the gate ──
  // Placed HERE, after the signal is computed and the contract chosen, so
  // "signal logging continues" is literally true: a halted bar still gets
  // a full shadow record naming what it would have bought. An earlier
  // placement would be cheaper but would reduce the halt to a bare
  // counter, losing exactly the data a halt makes interesting.
  //
  // Before the spread fetch, though — no network call for a trade being
  // refused — so snap carries everything except bid/ask.
  //
  // The peak and the latch are NOT touched here. They are decided once
  // per child in main(); this gate only reads the verdict.
  if (dayCtx?.equityHalted) {
    console.log(`${symbol}: equity halt in force — no new entries until resumed by the owner`);
    logSignal(state, snap, "skipped", "equity_drawdown_halt");
    return;
  }
  if (dayCtx?.equityUnknown) {
    console.log(`${symbol}: account equity unknown this cycle — skipping entry (fail closed)`);
    logSignal(state, snap, "skipped", "equity_unknown");
    return;
  }

  // The spread this entry is about to cross — the one feature most worth
  // having and the one the bot currently throws away (getQuote returns
  // only the mid). Measured BEFORE the buy on purpose: measured after, it
  // would be a different spread. snapQuoteLegs caps itself at 3s and
  // returns null on anything, so the worst case is a null field and a
  // slower cycle; it cannot change qty, the order, the stop or any gate.
  //
  // ONCE PER BAR, not once per evaluation. scanEntry re-runs every cycle
  // while the same 15-min bar is the last closed one — 15 cycles x 2
  // children is ~30 evaluations of the identical signal — so an
  // unconditional fetch here was ~30 extra calls and up to 30x3s of entry
  // path latency per bar. The read-only _sigSeen check below makes it one:
  // if this bar's reached_floor_gate record already exists, the snapshot
  // is a duplicate that logSignal will drop anyway, so there is nothing
  // to populate. An entry that DOES proceed re-fetches after the gate.
  const alreadyLogged = sigSeenHas(state, snap, "reached_floor_gate", null);
  if (!alreadyLogged) {
    const snapLegs = await snapQuoteLegs(opt.symbol);
    if (snapLegs) {
      snap.bid = snapLegs.bid; snap.ask = snapLegs.ask;
      snap.spreadPct = snapLegs.mid > 0
        ? +((snapLegs.ask - snapLegs.bid) / snapLegs.mid * 100).toFixed(3) : null;
    }
  }

  // Logged BEFORE the floor gate, deliberately. The gate's three returns
  // sit inside the `if (dayCtx?.armed)` block that test_daily_stop pins
  // byte-identical to the phase A commit, and I will not edit a pinned
  // safety region to add a log line. So the gate's effect is recovered by
  // ABSENCE instead: a bar with a "reached_floor_gate" record and no
  // "taken" record for the same (day, symbol, barTime) was gated. The
  // record carries dayArmed and dayBudget, so which branch fired is
  // reconstructable. This is the one decision point the shadow log cannot
  // name directly — see the report.
  //
  // queueFollowup runs ONLY on a fresh record. Previously it ran on every
  // evaluation with no dedupe of its own, so one bar could fill the
  // 60-item queue by itself and the follow-up worker would spend its 2
  // lookups per cycle and its 5s budget re-pricing the same contract.
  const freshGateRecord = logSignal(state, snap, "reached_floor_gate", null);
  // Queued here because this is the first point where the contract is
  // known. A signal skipped EARLIER (cooldown, no spot, no option) cannot
  // be priced without calling findOption for it, which would add a network
  // call to the entry path for a trade the bot is not taking — so those
  // skips are logged but never priced. Stated gap, not an oversight.
  if (freshGateRecord) queueFollowup(state, snap, "reached_floor_gate", null);

  // ─── PROFIT-FLOOR GATE ──────────────────────────────────────────
  // Armed only, and deliberately placed AFTER the combo sizeMultiplier so
  // a ×1.5 tier can never overshoot the floor. An unarmed cycle reaches
  // the buy POST with qty exactly as calcQty computed it and makes no
  // extra network call — identical to the behaviour before this rule
  // existed, EXCEPT when the positions snapshot is untrusted, which the F2
  // guard near the top of this function now refuses regardless of arming
  // (and which PROFIT_FLOOR_ENABLED=false switches off with it).
  //
  // The !trusted branch below is therefore unreachable while the F2 guard
  // stands. It is kept deliberately: it is the invariant this arithmetic
  // depends on, and it must not become reachable silently if that guard is
  // ever moved.
  //
  // Max loss per contract is measured against the stop ACTUALLY placed
  // below (mid-based, same 0.01 clamp), not a percentage of the ask: the
  // buy fills near the ask while the stop sits at a fraction of the mid,
  // so `ask - stopPlaced` is strictly wider than `ask * pct` whenever
  // there is a spread. Plus a pad, because a triggered stop is a market
  // order — on 2026-10-12 AMZN filled 6% below its stop.
  if (dayCtx?.armed) {
    if (!dayCtx.trusted) {
      console.log(`${symbol}: floor armed but positions snapshot untrusted — skipping entry (fail closed)`);
      return;
    }
    const legs = await getQuoteLegs(opt.symbol);
    if (!legs) {
      console.log(`${symbol}: floor armed but no ask available — skipping entry (fail closed)`);
      return;
    }
    const stopPlaced = Math.max(0.01, +(opt.premium * (1 + strategy.params.stopLossPct / 100)).toFixed(2));
    const maxLossPerCt = 100 * (legs.ask - stopPlaced) * (1 + STOP_SLIPPAGE_PAD);
    const allowed = maxLossPerCt > 0 ? Math.floor(dayCtx.budget / maxLossPerCt) : 0;
    const sized = Math.min(qty, allowed);
    console.log(`${symbol}: floor gate — budget $${Math.round(dayCtx.budget)}, `
      + `ask ${legs.ask.toFixed(2)}, stop ${stopPlaced.toFixed(2)}, `
      + `maxLoss/ct $${maxLossPerCt.toFixed(2)} ⇒ allowed ${allowed}, qty ${qty} → ${sized}`);
    if (!(sized >= 1)) {
      console.log(`${symbol}: not even 1 contract fits under the floor — skipping entry`);
      return;
    }
    qty = sized;
  }

  // ── the spread for a trade that IS being taken ──
  // Placement: strictly AFTER the profit-floor gate's closing brace above
  // (that whole `if (dayCtx?.armed) { … qty = sized; }` block is pinned
  // byte-identical to the phase A commit and is not touched) and strictly
  // BEFORE the buy POST below.
  //
  // Needed because the fetch earlier in this function is now once per
  // bar: on the ~30 evaluations of a bar where the signal was logged but
  // not entered, snap.bid stays null. If a later cycle of that same bar
  // reaches the buy, the trade would otherwise carry no entryBid/entryAsk
  // at all. One 3s-capped fetch, null on anything, and nothing below
  // reads it — qty, the order, the stop and every gate are already
  // decided by this line.
  if (snap.bid === null) {
    const buyLegs = await snapQuoteLegs(opt.symbol);
    if (buyLegs) {
      snap.bid = buyLegs.bid; snap.ask = buyLegs.ask;
      snap.spreadPct = buyLegs.mid > 0
        ? +((buyLegs.ask - buyLegs.bid) / buyLegs.mid * 100).toFixed(3) : null;
    }
  }

  const order = await alpaca("/orders", "POST", { symbol: opt.symbol, qty: String(qty), side: "buy", type: "market", time_in_force: "day" });
  if (!order.id) { console.log(`${symbol}: entry order failed`, order); logSignal(state, snap, "skipped", "order_failed"); return; }

  const hardStopPrice = +(opt.premium * (1 + strategy.params.stopLossPct / 100)).toFixed(2);
  let stopOrderId = null;
  try {
    const stopOrder = await postEntryStop({
      symbol: opt.symbol, qty: String(qty), side: "sell", type: "stop",
      time_in_force: "day", stop_price: String(Math.max(0.01, hardStopPrice))
    });
    stopOrderId = stopOrderIdOrNull(`${symbol} entry stop`, stopOrder);
    if (stopOrderId) console.log(`${symbol}: hard stop placed @ $${hardStopPrice.toFixed(2)} (order ${stopOrderId})`);
  } catch (e) { console.error(`${symbol}: stop order THREW (network/timeout, not a rejection):`, e.message); }

  const msgId = await tg(`<b>${symbol} ${sig.signal} $${opt.strike}</b> (exp ${opt.expiry})\n💰 $${opt.premium.toFixed(2)} × ${qty} = $${(opt.premium*qty*100).toFixed(0)}\nنظام: ${strategy.name} | نطاق: ${sig.regime} | حجم×${sig.volRatio.toFixed(2)}`);

  state[symbol] = {
    active: true, signal: sig.signal, optionSymbol: opt.symbol, strike: opt.strike,
    entryPremium: opt.premium, qty, entryTime: Date.now(), msgId, stopOrderId, hardStopPrice,
    stopLossPct: strategy.params.stopLossPct,
    takeProfit1Pct: strategy.params.takeProfit1Pct, takeProfit1LockPct: strategy.params.takeProfit1LockPct,
    takeProfit2Pct: strategy.params.takeProfit2Pct, takeProfit2LockPct: strategy.params.takeProfit2LockPct,
    trailingPct: strategy.params.trailingPct,
    strategyVersion: strategy.version,
    entryConditions: {
      spot, regime: sig.regime, emaFast: +sig.emaFast.toFixed(4), emaSlow: +sig.emaSlow.toFixed(4),
      breakoutHigh: sig.breakoutHigh, breakoutLow: sig.breakoutLow, volRatio: +sig.volRatio.toFixed(2),
      lastClose: sig.lastClose, lastVolume: sig.lastVolume, barTime: sig.barTime, entryTimeUTC: new Date().toISOString(),
      vwapAtEntry, rsiAtEntry, signalType: "breakout",
      positionBucket: positionBkt, comboKey, sizeMultiplier,
    },
    // The spread this entry crossed, carried through to logTrade at exit.
    // Unlike the entry FILL, this is already known here — it was fetched
    // before the buy — so it needs no post-save amend and has no race: it
    // goes into the literal the caller is about to persist. Null whenever
    // the quote fetch failed, which is what null means.
    entryBid: snap.bid, entryAsk: snap.ask, entrySpreadPct: snap.spreadPct,
  };
  saveState(state);
  console.log(`✅ LAB ENTRY: ${symbol} ${sig.signal} $${opt.strike} @ $${opt.premium.toFixed(2)} × ${qty} (combo ${comboKey || "n/a"} ×${sizeMultiplier})`);
  logSignal(state, snap, "taken", null);

  // ── the entry's REAL fill, recorded STRICTLY AFTER the position is ──
  // Everything above is unchanged and already persisted: the buy, the
  // protective stop, the Telegram message and the state write all
  // completed before this runs. So a hang, a throw or a watchdog kill in
  // here cannot lose or delay the open-position record — the worst case
  // is entryFillPrice staying null on this one trade, which is exactly
  // what null means.
  //
  // The amend RE-READS the state file rather than reusing the `state`
  // object above, and this matters. saveState() is a bare
  // fs.writeFileSync of the whole file — no lock, no temp+rename, unlike
  // bumpDayPeak which does use temp+rename. The monitor child writes the
  // same file. Within one runner process scan and monitor are sequential
  // (runner.js awaits each in runBotCycle), but two Railway replicas
  // would overlap, and several seconds of wall clock have passed since
  // the write above — the buy, the stop POST and the Telegram call.
  // Writing back the stale in-memory object would discard anything the
  // monitor changed in that window. Re-reading shrinks the
  // read-modify-write race to microseconds.
  //
  // It is NOT a lock and does not make the write atomic. A concurrent
  // writer can still lose this amend, or this amend can still lose
  // theirs. What it cannot do is roll back seconds of state.
  // The amend is applied to BOTH objects, and both are necessary:
  //
  //   `state` — the caller's in-memory object. main() saves it once at the
  //   very end, in BOTH modes, and that write is a whole-file overwrite.
  //   Without this the amend lands on disk and is clobbered seconds
  //   later; and because the ticker loop runs scanEntry for every symbol
  //   before that single save, one overwrite would discard every
  //   ticker's amend. entryFillPrice would be null on essentially every
  //   trade.
  //
  //   `fresh` — the file as it is right now. Needed because the caller's
  //   final save may never happen (a watchdog kill, an early return, a
  //   throw in a later ticker or in combo learning), and because writing
  //   back the stale in-memory object alone would discard anything the
  //   monitor changed during the seconds this lookup took.
  //
  // Each write is guarded on its own object: `state[symbol]` is what the
  // caller will persist, `fresh[symbol]` is what is on disk, and they can
  // legitimately disagree if the monitor closed the position meanwhile.
  try {
    const entryFill = await getEntryFill(order.id, qty);
    const amend = target => {
      target.entryFillPrice = entryFill.price;
      target.entryFillConfirmed = entryFill.confirmed;
      target.fillSourceEntry = entryFill.source;
      target.entryFilledAt = entryFill.filledAt;
    };
    // The caller's object, which main() will save last and therefore wins.
    if (state[symbol]?.active && state[symbol].optionSymbol === opt.symbol) {
      amend(state[symbol]);
    }
    const fresh = loadState();
    // Never resurrect a position the monitor already closed: if it is
    // gone from the file, or the symbol now holds a different contract,
    // do not write it back.
    if (fresh[symbol]?.active && fresh[symbol].optionSymbol === opt.symbol) {
      amend(fresh[symbol]);
      saveState(fresh);
      console.log(`${symbol}: entry fill ${entryFill.price ?? "n/a"} (${entryFill.source})`);
    } else {
      console.log(`${symbol}: position gone from the state file — entry fill kept in memory only (${entryFill.source})`);
    }
  } catch (e) {
    console.error(`${symbol}: entry fill capture failed (non-fatal):`, e.message);
  }
}

// ─── RICH EXPLANATORY NOTIFICATION (sent for every self-adjustment) ──
// Formats up to 3 example trades as "SYMBOL: +/-X% (regime, volRatio)". Picks
// from win/loss rather than matching r.reason exactly — outcomes_lab.jsonl
// reason labels (e.g. "alpaca_stop") don't always line up 1:1 with the
// byReason buckets runDailyLearning groups by, so this stays meaningful
// regardless of which exact reason string produced the trade.
function fmtExamples(records) {
  if (!records.length) return "  (لا تتوفر أمثلة كافية في العينة)";
  return records.slice(0, 3).map(r => {
    const ec = r.entryConditions || {};
    const ctx = [ec.regime, ec.volRatio != null ? `حجم×${ec.volRatio}` : null].filter(Boolean).join("، ");
    return `  • ${r.symbol}: ${r.pnlPct > 0 ? "+" : ""}${r.pnlPct}%${ctx ? ` (${ctx})` : ""}`;
  }).join("\n");
}

function buildTemplate2(change, old, next, n, wr, netPnl, records, today) {
  const losers = records.filter(r => !r.win).slice().sort((a, b) => a.pnlPct - b.pnlPct);
  const winners = records.filter(r => r.win).slice().sort((a, b) => b.pnlPct - a.pnlPct);

  let observed, cause, whatChanged, expected;

  if (change.param === "volumeMultiplier") {
    observed = `${change.reason}\nأسوأ الأمثلة من الصفقات الخاسرة:\n${fmtExamples(losers)}`;
    cause = "الدخول يحدث عند تأكيد حجم ضعيف نسبياً، ما يزيد احتمال الدخول في اختراقات كاذبة تصطدم بوقف الخسارة بسرعة — تحقّقت هذه الفرضية فعلياً من بيانات حجم صفقات الوقف قبل هذا التعديل.";
    whatChanged = `رفع عتبة تأكيد الحجم (volumeMultiplier) من ${old} إلى ${next} — يتطلب حجم تداول أقوى نسبياً قبل قبول أي إشارة دخول، لتصفية الإشارات الضعيفة.`;
    expected = "عدد صفقات أقل لكن بجودة دخول أعلى، وانخفاض تدريجي متوقع في نسبة الخروج عبر وقف الخسارة. سيُقاس الأثر الفعلي (لا افتراضاً) في دورة التعلم القادمة قبل أي تعديل آخر على نفس البارامتر.";
  } else if (change.param === "takeProfit2Pct") {
    observed = `${change.reason}\nأفضل الأمثلة من الصفقات الرابحة:\n${fmtExamples(winners)}`;
    cause = "تحركات قوية ومتجهة يبدو أنها تُقطع مبكراً عند هدف الربح الثاني الحالي — تحقّقت هذه الفرضية فعلياً من أن أغلب الصفقات الرابحة عبر السلم وصلت قرب سقف الهدف الحالي قبل هذا التعديل.";
    whatChanged = `رفع هدف الربح الثاني (takeProfit2Pct) من ${old} إلى ${next} — يمنح الصفقات الرابحة مساحة أكبر للاستمرار قبل الإغلاق الجزئي.`;
    expected = "متوسط ربح أعلى محتمل للصفقات الرابحة القوية، مع احتمال تقلب أكبر إن انعكس السعر قبل بلوغ الهدف الجديد. سيُقاس الأثر الفعلي في دورة التعلم القادمة قبل أي تعديل آخر على نفس البارامتر.";
  } else if (change.param === "stopLossPct") {
    observed = `${change.reason}\nأسوأ الأمثلة من العينة الكاملة:\n${fmtExamples(losers)}`;
    cause = "الخسائر الكبيرة تصل فعلياً قرب مستوى الوقف الحالي (تحقّق من البيانات) بدل الانعكاس قبله بكثير — أي الوقف هو القيد الفعلي على حجم الخسارة، وليس افتراضاً.";
    whatChanged = `تضييق وقف الخسارة (stopLossPct) من ${old} إلى ${next} — يقلل حجم الخسارة لكل صفقة خاسرة.`;
    expected = "انخفاض متوقع في متوسط حجم الخسارة لكل صفقة، دون بالضرورة تحسّن فوري في نسبة الربح نفسها. سيُقاس الأثر الفعلي في دورة التعلم القادمة قبل أي تعديل آخر على نفس البارامتر.";
  } else if (change.param === "emaSlow") {
    observed = `${change.reason}\nأسوأ الأمثلة من الصفقات الخاسرة عبر الوقف الصلب:\n${fmtExamples(losers)}`;
    cause = "نسبة كبيرة من صفقات وقف الخسارة الصلب دخلت عند نطاق ضعيف/متردد (فارق ضئيل بين المتوسطين المتحركين السريع والبطيء وقت الدخول) — تحقّقت هذه الفرضية فعلياً من بيانات فارق EMA المسجَّلة، وليست افتراضاً.";
    whatChanged = `توسيع EMA البطيء (emaSlow) من ${old} إلى ${next} — يتطلب فصلاً أوضح بين الاتجاه الصاعد والهابط قبل قبول أي إشارة، لتفادي الدخول عند نطاقات متذبذبة.`;
    expected = "إشارات أقل لكن أكثر وضوحاً في اتجاه النطاق، وانخفاض متوقع في نسبة الدخول عند نطاقات ضعيفة. سيُقاس الأثر الفعلي في دورة التعلم القادمة قبل أي تعديل آخر على نفس البارامتر.";
  } else if (change.param === "breakoutLookback") {
    observed = `${change.reason}\nأسوأ الأمثلة من الصفقات الخاسرة عبر الوقف الصلب:\n${fmtExamples(losers)}`;
    cause = "نسبة كبيرة من صفقات وقف الخسارة الصلب دخلت عند اختراق هامشي بالكاد تجاوز المستوى — تحقّقت هذه الفرضية فعلياً من مسافة الإغلاق عن المستوى وقت الدخول، وليست افتراضاً.";
    whatChanged = `رفع نافذة الاختراق (breakoutLookback) من ${old} إلى ${next} — يتطلب اختراقاً أوضح (نطاقاً أطول) قبل قبول الإشارة، لتفادي الاختراقات الهامشية.`;
    expected = "إشارات أقل لكن أكثر حسماً، وانخفاض متوقع في نسبة الاختراقات الهامشية التي ترتد بسرعة. سيُقاس الأثر الفعلي في دورة التعلم القادمة قبل أي تعديل آخر على نفس البارامتر.";
  } else {
    observed = `${change.reason}`;
    cause = "—";
    whatChanged = `${change.param}: ${old} → ${next}.`;
    expected = "سيُقاس الأثر الفعلي في دورة التعلم القادمة قبل أي تعديل آخر على نفس البارامتر.";
  }

  return `🧪 <b>تعديل استراتيجية تلقائي</b> (${today})\nالبارامتر: <b>${change.param}</b>: ${old} → ${next}\n\n📊 ما لوحظ:\n${observed}\n\n🔍 السبب المحتمل (مُتحقَّق منه بالبيانات):\n${cause}\n\n⚙️ التغيير ولماذا:\n${whatChanged}\n\n📈 الأثر المتوقع:\n${expected}\n\nصافي $${netPnl} على العينة الكاملة (${n} صفقة).`;
}

// ─── LEARNING MEMORY: metrics, effect evaluation, hypothesis verification ──
// Design summary (measure → verify → diversify → remember):
//   1. Before proposing anything new, evaluate the most recent PENDING
//      changelog entry against fresh post-change data. No new change is
//      proposed until either that evaluation completes or there simply
//      isn't a pending one — this is what stops the same param from being
//      re-adjusted on stale/repeated evidence.
//   2. Every candidate hypothesis is checked against actual per-trade data
//      (e.g. was the losing trade's volume really near the threshold?)
//      before being accepted — not assumed from an aggregate ratio alone.
//   3. A param with MAX_FAILED_ATTEMPTS consecutive non-improvements is
//      excluded from consideration until a later change (or an explicit
//      correction) resets it, so the tuner is forced to diversify instead
//      of fixating.
//   4. Every changelog entry now carries metricName/metricBefore/
//      metricAfter/effect — a persistent ledger of what was tried and
//      whether it actually worked, read back by steps 1 and 3 above.
// PARAM_BOUNDS / MAX_PARAM_STEP_FRACTION / MIN_SAMPLE_FOR_LEARNING above
// are untouched — this only changes which change (if any) gets proposed.
const MIN_POST_CHANGE_SAMPLE = 15;    // trades needed after a change before judging its effect
const HYPOTHESIS_PASS_FRACTION = 0.4; // >=40% of the flagged trades must actually support the hypothesis
const MAX_FAILED_ATTEMPTS = 2;        // exclude a param after this many consecutive non-improvements
const IMPROVEMENT_THRESHOLDS = {
  hardStopRatio: 0.05, // must drop by >=5 percentage points to count as "improved"
  avgLadderWin:  1,    // avg ladder-win pnlPct must rise by >=1 point
  avgLossSize:   1,    // avg loss pnlPct must rise (become less negative) by >=1 point
};
// Bucket by *functional* stop type, not the literal reason string.
// "alpaca_stop"/"alpaca_stop_est" fire when Alpaca's own resting stop
// order fills before our live monitorPosition() poll catches the same
// breach itself (see the reconciliation pass in the main loop below) —
// by construction the only resting stop order at any moment is either
// the original hard stop-loss or the ladder-tightened stop after a
// profit lock, so a loss through that path is functionally a hard stop
// and a win is functionally a ladder stop, same as when
// monitorPosition() catches the breach itself and logs "hard_stop" /
// "ladder_stop" directly. Without this, hard_stop/ladder_stop stayed
// almost always empty and no tuning rule below could ever fire.
function tuningBucket(r) {
  if (r.reason === "alpaca_stop" || r.reason === "alpaca_stop_est") return r.win ? "ladder_stop" : "hard_stop";
  return r.reason;
}

function medianOf(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function computeMetric(metricName, records) {
  if (!records.length) return null;
  if (metricName === "hardStopRatio") {
    const hs = records.filter(r => tuningBucket(r) === "hard_stop").length;
    return hs / records.length;
  }
  if (metricName === "avgLadderWin") {
    const wins = records.filter(r => tuningBucket(r) === "ladder_stop" && r.win);
    return wins.length ? wins.reduce((a, r) => a + r.pnlPct, 0) / wins.length : null;
  }
  if (metricName === "avgLossSize") {
    const losses = records.filter(r => !r.win);
    return losses.length ? losses.reduce((a, r) => a + r.pnlPct, 0) / losses.length : null;
  }
  return null;
}

// hardStopRatio: lower is better. avgLadderWin/avgLossSize: higher (less
// negative, for avgLossSize) is better.
function classifyEffect(metricName, before, after) {
  if (before == null || after == null) return "pending";
  const threshold = IMPROVEMENT_THRESHOLDS[metricName] ?? 0;
  const better = metricName === "hardStopRatio" ? before - after : after - before;
  if (better >= threshold) return "improved";
  if (-better >= threshold) return "worsened";
  return "no_improvement";
}

function fmtMetric(metricName, value) {
  if (value == null) return "—";
  return metricName === "hardStopRatio" ? `${(value * 100).toFixed(0)}%` : `${value.toFixed(1)}%`;
}

// A "correction" entry (type: "correction") or an "improved" result resets
// the streak — only consecutive no_improvement/worsened entries count.
function countConsecutiveFailures(changelog, param) {
  let count = 0;
  for (let i = changelog.length - 1; i >= 0; i--) {
    const entry = changelog[i];
    if (entry.param !== param) continue;
    if (entry.type === "correction" || entry.effect === "improved") break;
    if (entry.effect === "no_improvement" || entry.effect === "worsened") { count++; continue; }
    break; // pending / inconclusive / undefined (legacy entry) — stop conservatively
  }
  return count;
}

// Evaluates the most recent PENDING changelog entry, if any. Returns
// false when a new change should NOT be proposed this cycle (either
// evaluation is still waiting on more post-change data). Returns true
// when it's safe to proceed to candidate-building — either nothing was
// pending, or an evaluation just completed.
async function evaluatePendingChange(strategy, records) {
  const changelog = strategy.changelog;
  if (!changelog.length) return true;
  const last = changelog[changelog.length - 1];
  if (last.effect && last.effect !== "pending") return true;

  if (!last.appliedAt || !last.metricName) {
    // Legacy entry from before this redesign — no precise timestamp to
    // isolate "trades after", so it can never be measured. Mark it
    // inconclusive (not "improved") so it stops blocking new decisions
    // without being silently counted as a success.
    last.effect = "inconclusive";
    saveStrategy(strategy);
    return true;
  }

  const appliedAtMs = new Date(last.appliedAt).getTime();
  const after = records.filter(r => new Date(r.exitTime).getTime() > appliedAtMs);
  if (after.length < MIN_POST_CHANGE_SAMPLE) {
    console.log(`Learning: waiting for more post-change data for ${last.param} (${after.length}/${MIN_POST_CHANGE_SAMPLE}) — no new change today.`);
    return false;
  }

  const metricAfter = computeMetric(last.metricName, after);
  const effect = classifyEffect(last.metricName, last.metricBefore, metricAfter);
  last.metricAfter = metricAfter != null ? +metricAfter.toFixed(4) : null;
  last.tradesAfter = after.length;
  last.effect = effect;
  saveStrategy(strategy);

  const verdictAr = { improved: "تحسّن ✅", no_improvement: "لم يتحسّن ⚠️", worsened: "تراجع ❌" }[effect] || effect;
  await tg(`📋 <b>تقييم التعديل السابق</b> (${last.param}: ${last.oldValue} → ${last.newValue})\nالمقياس (${last.metricName}): ${fmtMetric(last.metricName, last.metricBefore)} → ${fmtMetric(last.metricName, metricAfter)}\nالنتيجة: ${verdictAr} (على ${after.length} صفقة بعد التعديل)`);
  return true;
}

// ─── LEGACY: DAILY SELF-TUNING (global-parameter, rule-based) ──
// No longer auto-invoked (see main loop below, which now calls
// runComboLearning() instead) — replaced by the combo-based position
// sizing system further down. A global-parameter change here (e.g. the
// emaSlow widening on 2026-09-01) affects every single trade at once and
// can throttle entries to zero across the board while evidence
// accumulates, which is exactly what combo-based sizing avoids: a
// combo's size is scaled individually, trading never stops entirely.
// Kept intact, unused, as a manual fallback (call it by hand if ever
// needed) — not deleted, not wired into the main loop.
async function runDailyLearning(state, strategy) {
  const today = getToday();
  if (state._lastLearnedDay === today) return;
  state._lastLearnedDay = today;
  saveState(state);

  let records = [];
  try {
    records = fs.readFileSync("outcomes_lab.jsonl", "utf8").split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { records = []; }

  const n = records.length;
  console.log(`Daily learning: ${n} cumulative closed trades`);
  if (n < MIN_SAMPLE_FOR_LEARNING) {
    console.log(`Sample too small (${n} < ${MIN_SAMPLE_FOR_LEARNING}) — no change today.`);
    return;
  }

  const wins = records.filter(r => r.win).length;
  const wr = wins / n;
  const netPnl = records.reduce((a, r) => a + r.pnl, 0);

  // Step 1: evaluate the previous change's actual effect before proposing
  // anything new. If there's a pending entry still waiting on more
  // post-change data, stop here — no new change today.
  const canProceed = await evaluatePendingChange(strategy, records);
  if (!canProceed) return;

  const byReason = {};
  for (const r of records) {
    const bucket = tuningBucket(r);
    byReason[bucket] = byReason[bucket] || { n: 0, wins: 0, pnl: 0, records: [] };
    byReason[bucket].n++;
    if (r.win) byReason[bucket].wins++;
    byReason[bucket].pnl += r.pnl;
    byReason[bucket].records.push(r);
  }
  const hardStop = byReason["hard_stop"];
  const ladder = byReason["ladder_stop"];

  // Step 2: build every data-justified candidate, each gated behind a
  // verification check against actual per-trade evidence — not accepted
  // on the aggregate ratio alone.
  const candidates = [];

  if (hardStop && hardStop.n >= MIN_SAMPLE_FOR_LEARNING * 0.5 && (hardStop.n / n) > 0.4) {
    const withVol = hardStop.records.filter(r => r.entryConditions?.volRatio != null);
    const threshold = strategy.params.volumeMultiplier;
    const nearThreshold = withVol.filter(r => r.entryConditions.volRatio <= threshold * 1.3);
    const passFraction = withVol.length ? nearThreshold.length / withVol.length : 0;
    if (passFraction >= HYPOTHESIS_PASS_FRACTION) {
      candidates.push({
        param: "volumeMultiplier", direction: +1, metricName: "hardStopRatio",
        metricBefore: hardStop.n / n, evidence: passFraction,
        reason: `${hardStop.n}/${n} صفقة (${(hardStop.n/n*100).toFixed(0)}%) خرجت عبر وقف الخسارة الصلب، و${(passFraction*100).toFixed(0)}% منها كان حجمها قريباً فعلاً من العتبة الحالية (${threshold}×) — رفع العتبة لتقليل الإشارات الضعيفة.`,
      });
    } else {
      const median = medianOf(withVol.map(r => r.entryConditions.volRatio));
      console.log(`Learning: volumeMultiplier hypothesis rejected — only ${(passFraction*100).toFixed(0)}% of hard_stop losers near threshold (median volRatio ${median?.toFixed(2)} vs threshold ${threshold}×) — volume is not the driver.`);
    }
  }

  if (ladder && ladder.n >= MIN_SAMPLE_FOR_LEARNING * 0.3 && (ladder.wins / ladder.n) > 0.6 && wr > 0.5) {
    const ladderWins = ladder.records.filter(r => r.win);
    const ceiling = strategy.params.takeProfit2Pct;
    const nearCeiling = ladderWins.filter(r => r.pnlPct >= ceiling * 0.85);
    const passFraction = ladderWins.length ? nearCeiling.length / ladderWins.length : 0;
    if (passFraction >= HYPOTHESIS_PASS_FRACTION) {
      candidates.push({
        param: "takeProfit2Pct", direction: +1, metricName: "avgLadderWin",
        metricBefore: computeMetric("avgLadderWin", records), evidence: passFraction,
        reason: `${ladder.wins}/${ladder.n} من صفقات سلم الأرباح رابحة (${(ladder.wins/ladder.n*100).toFixed(0)}%)، و${(passFraction*100).toFixed(0)}% منها وصلت قرب سقف هدف الربح الثاني الحالي (${ceiling}%) — رفعه للاستفادة من الاتجاهات القوية.`,
      });
    } else {
      console.log(`Learning: takeProfit2Pct hypothesis rejected — only ${(passFraction*100).toFixed(0)}% of ladder wins near the ${ceiling}% ceiling.`);
    }
  }

  if (wr < 0.4) {
    const losses = records.filter(r => !r.win);
    const stopLevel = strategy.params.stopLossPct;
    const nearStop = losses.filter(r => r.pnlPct <= stopLevel * 0.85);
    const passFraction = losses.length ? nearStop.length / losses.length : 0;
    if (passFraction >= HYPOTHESIS_PASS_FRACTION) {
      candidates.push({
        param: "stopLossPct", direction: +1, metricName: "avgLossSize",
        metricBefore: computeMetric("avgLossSize", records), evidence: passFraction,
        reason: `نسبة الربح الكلية ${(wr*100).toFixed(0)}% على ${n} صفقة أقل من 40%، و${(passFraction*100).toFixed(0)}% من الخسائر وصلت فعلياً قرب مستوى الوقف الحالي (${stopLevel}%) — تضييقه لتقليل حجم الخسارة لكل صفقة.`,
      });
    } else {
      console.log(`Learning: stopLossPct hypothesis rejected — only ${(passFraction*100).toFixed(0)}% of losses reach near the ${stopLevel}% stop (most reverse well before it).`);
    }
  }

  if (hardStop && hardStop.n >= MIN_SAMPLE_FOR_LEARNING * 0.4) {
    const withEma = hardStop.records.filter(r => r.entryConditions?.emaFast != null && r.entryConditions?.emaSlow != null);
    const weakGap = withEma.filter(r => Math.abs(r.entryConditions.emaFast - r.entryConditions.emaSlow) / r.entryConditions.emaSlow < 0.0015);
    const passFraction = withEma.length ? weakGap.length / withEma.length : 0;
    if (passFraction >= HYPOTHESIS_PASS_FRACTION) {
      candidates.push({
        param: "emaSlow", direction: +1, metricName: "hardStopRatio",
        metricBefore: hardStop.n / n, evidence: passFraction,
        reason: `${(passFraction*100).toFixed(0)}% من صفقات وقف الخسارة الصلب دخلت عند نطاق ضعيف/متردد (فارق EMA سريع/بطيء أقل من 0.15%) — توسيع emaSlow لتطلّب فصلاً أوضح بين الاتجاهين.`,
      });
    }
  }

  if (hardStop && hardStop.n >= MIN_SAMPLE_FOR_LEARNING * 0.4) {
    const withLevels = hardStop.records.filter(r => r.entryConditions?.breakoutHigh != null && r.entryConditions?.lastClose != null);
    const marginal = withLevels.filter(r => {
      const ec = r.entryConditions;
      const level = r.signal === "CALL" ? ec.breakoutHigh : ec.breakoutLow;
      return level > 0 && Math.abs(ec.lastClose - level) / level < 0.001;
    });
    const passFraction = withLevels.length ? marginal.length / withLevels.length : 0;
    if (passFraction >= HYPOTHESIS_PASS_FRACTION) {
      candidates.push({
        param: "breakoutLookback", direction: +1, metricName: "hardStopRatio",
        metricBefore: hardStop.n / n, evidence: passFraction,
        reason: `${(passFraction*100).toFixed(0)}% من صفقات وقف الخسارة الصلب دخلت عند اختراق هامشي بالكاد تجاوز المستوى — رفع نافذة الاختراق (breakoutLookback) لتطلّب اختراقاً أوضح.`,
      });
    }
  }

  // Step 3: diversify — drop any param on cooldown after repeated
  // non-improvement, then take the strongest surviving evidence.
  const eligible = candidates.filter(c => countConsecutiveFailures(strategy.changelog, c.param) < MAX_FAILED_ATTEMPTS);
  if (!eligible.length) {
    if (candidates.length) console.log(`Learning: ${candidates.length} candidate(s) found but all on cooldown after repeated non-improvement — no change today.`);
    else console.log("No clear data-justified change today.");
    return;
  }
  eligible.sort((a, b) => b.evidence - a.evidence);
  const change = eligible[0];

  const [lo, hi] = PARAM_BOUNDS[change.param];
  const old = strategy.params[change.param];
  const step = Math.max(Math.abs(old) * MAX_PARAM_STEP_FRACTION, change.param.toLowerCase().includes("pct") ? 1 : 0.05);
  let next = clamp(+(old + change.direction * step).toFixed(3), lo, hi);

  if (next === old) { console.log(`${change.param} already at bound (${old}) — no change applied.`); return; }

  // Step 4: remember — every entry now carries the metric baseline that
  // evaluatePendingChange() will compare against once enough post-change
  // trades accumulate.
  strategy.params[change.param] = next;
  strategy.changelog.push({
    date: today, appliedAt: new Date().toISOString(),
    param: change.param, oldValue: old, newValue: next, reason: change.reason,
    sampleSize: n, winRate: +(wr * 100).toFixed(1), netPnl,
    metricName: change.metricName,
    metricBefore: change.metricBefore != null ? +change.metricBefore.toFixed(4) : null,
    metricAfter: null, tradesAfter: null, effect: "pending",
  });
  saveStrategy(strategy);

  await tg(buildTemplate2(change, old, next, n, wr, netPnl, records, today));
  console.log(`Applied change: ${change.param} ${old} -> ${next}`);
}

// ─── COMBO-BASED POSITION SIZING (active learning system) ──────
// Replaces the global-parameter tuner above. Instead of changing one
// param for every trade, this learns which (symbol × trend-direction)
// combinations perform well or poorly and scales ONLY that combo's
// position size accordingly — a weak combo trades smaller, never zero,
// so the experiment (and data collection) never stalls the way a global
// param change could.
//
// Design:
//   depth 2: symbol × trend ("with"/"against" VWAP) — 12 combos max.
//   depth 3: once a depth-2 combo has proven itself (big enough sample,
//     a clear tier), it "deepens" into 3 RSI-bucketed sub-combos, tested
//     independently — but only for that one proven combo, never all 12
//     at once, so this never explodes combinatorially.
//   Combo stats are recomputed from scratch from outcomes_lab.jsonl every
//   cycle (same pattern as the legacy tuner above) — outcomes_lab.jsonl
//   stays the single source of truth; strategy.combos is a derived,
//   persisted cache read synchronously at trade entry.
// Tiering is anchored at ZERO, not at LAB's own average. Grading a combo
// against LAB's mean is self-referential: while that mean is negative, a
// combo that merely loses less than the rest scores "average" and keeps
// full size — the system can then never conclude that something is bad in
// absolute terms, only that it is bad relative to its own bad. Anchoring
// at 0 makes the question "does this combo make or lose money per trade".
//
// On top of the anchor, a tier needs the sample to actually support it:
// pnlPct on these options runs a ~30pp standard deviation, so an 8-trade
// mean is indistinguishable from noise (the one combo ever promoted to
// x1.5 had a single +115% trade carrying 8 samples; without it the mean
// was -3.4%). The one-sided 90% bound must stay on the same side of zero
// as the mean before acting.
//
// The two sample gates are deliberately ASYMMETRIC: sizing down is cheap
// insurance against a combo that may be bad, sizing up puts 50% more
// capital at risk on a combo that may only look good. A missed
// opportunity is cheaper than a leveraged loss.
//
// ══════════════════════════════════════════════════════════════════════
// DAY-CLUSTER RULE (owner-approved; replaces the per-trade iid rule)
// ══════════════════════════════════════════════════════════════════════
// The previous version of this rule measured the REPORTED pnlPct of every
// trade ever logged and treated the trades as independent draws. Three
// things were wrong with that, and all three are fixed below.
//
// 1. VALUE. Reported pnlPct prices the exit at a quote, which is
//    systematically optimistic. CALL|position:near_high measured -0.46pp
//    reported and -7.61pp at the real fills: the optimistic measure was
//    hiding a combo that genuinely loses. Evidence is now pnlPctAtFill
//    only, and a trade without a finite one is EXCLUDED rather than
//    falling back to the optimistic figure. Fill recording began on
//    2026-10-23, the same day the evidence window opens, so this costs
//    one trade (2026-11-09) out of the whole window.
//
// 2. UNIT. Trades taken on the same day share one regime, one gap, one
//    VIX print; they are not independent. Measured on LAB's own data the
//    day-level standard error is 2.2-2.3x the iid one, so the old rule
//    understated its own uncertainty by more than half. Worse, the
//    per-trade mean is TRADE-WEIGHTED, so a day on which LAB happened to
//    take 36 of these trades dominated the estimate: for
//    PUT|position:near_low the unweighted day mean is +7.66pp against a
//    trade-weighted +14.62pp. Sizing up on the latter is sizing up on
//    "this pays well on days we trade it a lot", which is a within-day
//    autocorrelation artifact and not a forward per-trade edge.
//    The estimator is now the MEAN OF DAILY MEANS, equally weighted,
//    which caps any single day's influence on the point estimate at 1/D
//    by construction and needs no cluster-robust sandwich. Its cost,
//    accepted deliberately: a 1-trade day counts as much as a 36-trade
//    day, which raises the variance of the day means and makes the rule
//    slower. Requiring >=2 trades for a day to count was considered and
//    rejected — it discards real days and reintroduces exactly the
//    high-volume-day bias being removed here.
//    With D around 15 the normal quantile understates the interval, so
//    the z constant becomes a one-sided 90% Student-t at df = D-1.
//
// 3. CONCENTRATION. On zero-truth data carrying LAB's real day-cluster
//    structure, the old rule fired above_avg 48-66% of the time, and the
//    rate ROSE with more data because the iid se shrinks like sqrt(n)
//    while the real uncertainty does not — more evidence made it more
//    confidently wrong. Two guards now sit on top of the bound:
//      - a cap: no single day may supply more than COMBO_MAX_DAY_SHARE
//        of a combo's usable trades. This is a BACKSTOP, not the guard:
//        2026-11-05 was only 10.1% of the trade count at the moment it
//        drove the bad promotion (while supplying 90.3% of the net), so
//        a cap tight enough to have caught it would block everything.
//      - leave-one-day-out: the verdict must survive deleting ANY single
//        day. This is what actually works. It blocks
//        PUT|position:near_low (5 of 14 days each individually carried
//        the verdict) and it held CALL|position:near_high at average for
//        six sessions after the full-sample test already passed.
//    Measured false-positive rate of the new rule on zero-truth
//    day-clustered data: 0-3.5% up, 4.5% down, against a nominal 10%.
//
// COMBO_ABS_MARGIN_PP stays 5 and the multipliers stay as they were.
const COMBO_EVIDENCE_FROM   = "2026-10-23"; // frozen-version window; also the first day with fills
const COMBO_MIN_DAYS_DOWN   = 10; // distinct trading days before a combo may be sized DOWN
const COMBO_MIN_TRADES_DOWN = 20; // and usable trades; BOTH gates must pass
const COMBO_MIN_DAYS_UP     = 15; // sizing UP demands more days than sizing down
const COMBO_MIN_TRADES_UP   = 30; // and more trades
const COMBO_ABS_MARGIN_PP   = 5;  // |mean of daily means| must clear this before any judgment
const COMBO_MAX_DAY_SHARE   = 0.25; // no single day may supply more than this share of the trades
const COMBO_SE_FLOOR_PP     = 0.1;  // never let a degenerate sample buy unlimited confidence
// One-sided 90% Student-t by degrees of freedom (D-1). Beyond df 40 the
// difference from the normal 1.282 is below the third decimal.
const COMBO_T90 = {
  1: 3.078, 2: 1.886, 3: 1.638, 4: 1.533, 5: 1.476, 6: 1.440, 7: 1.415, 8: 1.397,
  9: 1.383, 10: 1.372, 11: 1.363, 12: 1.356, 13: 1.350, 14: 1.345, 15: 1.341,
  16: 1.337, 17: 1.333, 18: 1.330, 19: 1.328, 20: 1.325, 21: 1.323, 22: 1.321,
  23: 1.319, 24: 1.318, 25: 1.316, 26: 1.315, 27: 1.314, 28: 1.313, 29: 1.311,
  30: 1.310, 35: 1.306, 40: 1.303,
};
const COMBO_T90_ASYMPTOTIC  = 1.282; // df > 40
const COMBO_SIZE_MULTIPLIER = { above_avg: 1.5, average: 1.0, below_avg: 0.5, insufficient: 1.0 };

// One-sided 90% critical value for D-1 degrees of freedom. Returns null
// below 2 days, where the variance of the daily means is undefined and no
// judgment is possible at all.
function comboTCrit(df) {
  if (!Number.isFinite(df) || df < 1) return null;
  if (COMBO_T90[df] != null) return COMBO_T90[df];
  if (df > 40) return COMBO_T90_ASYMPTOTIC;
  // Between tabulated points (31-34, 36-39) take the next LOWER df, which
  // is the larger critical value — erring toward demanding more evidence.
  for (let k = df; k >= 1; k--) if (COMBO_T90[k] != null) return COMBO_T90[k];
  return null;
}

// ─── FREEZE GATE: PROPOSE-ONLY COMBO LEARNING ─────────────────────────
//
// WHY. On 2026-11-05T21:00:39Z the learner promoted PUT|position:near_low
// from average(×1) to above_avg(×1.5) by itself and wrote the file before
// it sent the Telegram message — so the notification announced a change
// that had already happened. That combo is 51.5% of LAB's trades (355 of
// 689), so it was a sizing change on half the book, taken inside the
// owner-approved 60-trading-day freeze (2026-10-23 .. ~2027-01-20) which
// forbids changes to entry, exit or sizing logic without approval.
//
// WHAT CHANGES. Nothing about the proposal MATHS: computeCombos(),
// positionBucket(), tierFor(), standardError() and every hard limit above
// are untouched, so the statistics in the proposal are exactly the ones
// the rule has always produced. The gate lives in runComboLearning()
// only. It computes the same tier, then — unless an owner approval
// matches — puts `tier` and `sizeMultiplier` back to the tier that is
// actually live, records the held proposal, and notifies.
//
// BOTH DIRECTIONS are gated, up and down, because the freeze covers both.
// Sizing DOWN is protective, so holding it back is a real cost: a combo
// that turns bad keeps full size until approved. That is the owner's
// explicit instruction, not an oversight.
//
// FAILS CLOSED. COMBO_AUTOAPPLY is false as shipped, and a missing,
// unreadable or malformed combo_approvals.json yields NO approvals. The
// safe direction is "propose, don't apply", so every error path lands
// there rather than on "apply".
const COMBO_AUTOAPPLY = false;

// Owner-edited approval file. The container NEVER writes it and it is
// deliberately NOT in runner.js's STATE_FILES, so it can never conflict
// with the container's own commits under `git merge -X ours`. Shape:
//
//   { "approved": [ { "comboKey": "PUT|position:near_low",
//                     "tier": "above_avg",
//                     "expires": "2026-12-31" } ] }
//
// An entry authorises exactly one (comboKey, tier) pair, and only while
// `expires` is today or later in UTC. There is deliberately no sample
// size in the key: n and the mean move every night, so binding an
// approval to them would make every approval unmatchable by the time it
// was read.
const COMBO_APPROVALS_FILE = "combo_approvals.json";

// A held proposal is re-announced at most this often, so a combo that
// sits above the threshold for weeks does not send a message every night.
const COMBO_RENOTIFY_MS = 7 * 24 * 60 * 60 * 1000;

// Returns only well-formed approval entries. Anything else — no file,
// unreadable file, not JSON, `approved` not an array, an entry missing a
// field or carrying a malformed date — is dropped silently, which means
// nothing is approved.
function loadComboApprovals() {
  try {
    const j = JSON.parse(fs.readFileSync(COMBO_APPROVALS_FILE, "utf8"));
    if (!j || !Array.isArray(j.approved)) return [];
    return j.approved.filter(a =>
      a && typeof a === "object" && !Array.isArray(a)
      && typeof a.comboKey === "string" && a.comboKey.length > 0
      && typeof a.tier === "string" && Object.prototype.hasOwnProperty.call(COMBO_SIZE_MULTIPLIER, a.tier)
      && typeof a.expires === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.expires)
    );
  } catch { return []; }
}

// The approval that authorises this exact proposal, or null. `expires` is
// INCLUSIVE: an approval dated today is still valid today and lapses
// tomorrow. Dates are compared as UTC YYYY-MM-DD strings, the same basis
// getToday() uses, so no timezone can shift the boundary.
function matchComboApproval(approvals, comboKey, proposedTier, todayUtc) {
  for (const a of approvals) {
    if (a.comboKey !== comboKey) continue;
    if (a.tier !== proposedTier) continue;
    if (a.expires < todayUtc) continue;
    return { comboKey: a.comboKey, tier: a.tier, expires: a.expires };
  }
  return null;
}

// CALL above VWAP / PUT below VWAP = "with" the trend the entry is
// betting on; the opposite = "against". Same convention analyze.js (the
// old v20 report) used. Returns null when vwapAtEntry isn't recorded yet
// (older trades, or a session with too little intraday data) — callers
// treat null as "can't classify, default size".
function trendDirection(spot, vwapAtEntry, signal) {
  if (spot == null || vwapAtEntry == null) return null;
  const aboveVwap = spot > vwapAtEntry;
  if (signal === "CALL") return aboveVwap ? "with" : "against";
  return aboveVwap ? "against" : "with";
}

function rsiBucket(rsi) {
  if (rsi == null) return null;
  if (rsi < 40) return "<40";
  if (rsi > 60) return ">60";
  return "40-60";
}

function positionBucket(spot, breakoutHigh, breakoutLow) {
  if (spot == null || breakoutHigh == null || breakoutLow == null) return null;
  const range = breakoutHigh - breakoutLow;
  if (range === 0) return null;

  const position = (spot - breakoutLow) / range;
  if (position < 0.33) return "near_low";
  if (position > 0.67) return "near_high";
  return "mid";
}

// Rebuilds combo stats from full outcomes history. Simplified to 6 combos:
// signal (CALL/PUT) × position (near_low/mid/near_high), no per-symbol deepening.
// Reaches a judgeable sample faster by pooling all symbols.
function computeCombos(records, previousCombos) {
  const withPosition = records
    .map(r => ({
      r,
      position: positionBucket(r.entryConditions?.spot, r.entryConditions?.breakoutHigh, r.entryConditions?.breakoutLow)
    }))
    .filter(x => x.position);

  const overallAvgPnlPct = withPosition.length
    ? withPosition.reduce((a, x) => a + x.r.pnlPct, 0) / withPosition.length
    : null;

  // ─── EVIDENCE ─────────────────────────────────────────────────────
  // A trade counts as evidence only if it is inside the frozen-version
  // window AND carries a finite fill-based percent. Number.isFinite and
  // not typeof: a zero entryFillPrice would make pnlPctAtFill Infinity,
  // which typeof reports as "number".
  const isEvidence = x =>
    x.r.day >= COMBO_EVIDENCE_FROM && Number.isFinite(x.r.pnlPctAtFill);

  // ─── DAY-LEVEL STATISTICS ─────────────────────────────────────────
  // The estimator is the mean of DAILY MEANS, equally weighted, so one
  // busy day cannot carry the point estimate.
  function dayStats(subset) {
    const byDay = new Map();
    for (const x of subset) {
      if (!byDay.has(x.r.day)) byDay.set(x.r.day, []);
      byDay.get(x.r.day).push(x.r.pnlPctAtFill);
    }
    const days = [...byDay.keys()].sort();
    const means = days.map(d => {
      const v = byDay.get(d);
      return v.reduce((a, b) => a + b, 0) / v.length;
    });
    const counts = days.map(d => byDay.get(d).length);
    const D = days.length;
    const N = counts.reduce((a, b) => a + b, 0);
    const theta = D ? means.reduce((a, b) => a + b, 0) / D : null;
    let se = null;
    if (D >= 2) {
      const variance = means.reduce((a, b) => a + (b - theta) ** 2, 0) / (D - 1);
      // Floored: all-identical day means would otherwise give se 0 and
      // make the bound test pass on no evidence of stability at all.
      se = Math.max(Math.sqrt(variance) / Math.sqrt(D), COMBO_SE_FLOOR_PP);
    }
    return {
      days, means, counts, D, N, theta, se,
      maxDayShare: N ? Math.max(...counts) / N : 0,
      maxDayShareDay: N ? days[counts.indexOf(Math.max(...counts))] : null,
    };
  }

  // The directional margin+bound test, on an arbitrary set of daily
  // means. Shared by the full sample and by every leave-one-day-out
  // subsample, so the two can never drift apart.
  function marginAndBound(direction, means) {
    const D = means.length;
    if (D < 2) return false;
    const theta = means.reduce((a, b) => a + b, 0) / D;
    const variance = means.reduce((a, b) => a + (b - theta) ** 2, 0) / (D - 1);
    const se = Math.max(Math.sqrt(variance) / Math.sqrt(D), COMBO_SE_FLOOR_PP);
    const t = comboTCrit(D - 1);
    if (t == null) return false;
    return direction === "up"
      ? (theta >= COMBO_ABS_MARGIN_PP && theta - t * se > 0)
      : (theta <= -COMBO_ABS_MARGIN_PP && theta + t * se < 0);
  }

  // Leave-one-DAY-out: the verdict must survive deleting any single day.
  // This is the guard that actually stops a one-session verdict; the
  // share cap is only a backstop. Needs 3 days so each subsample still
  // has the 2 a variance requires.
  function leaveOneDayOutHolds(direction, means) {
    if (means.length < 3) return false;
    return means.every((_, i) => marginAndBound(direction, means.filter((__, j) => j !== i)));
  }

  // Returns the tier plus WHY, so the proposal and the changelog can
  // state what blocked a verdict instead of only that none was reached.
  function tierFor(st) {
    const { D, N, theta, se, means, maxDayShare, maxDayShareDay } = st;
    if (D < 2 || theta == null || se == null) return { tier: "insufficient", blockedBy: "no variance (D<2)" };

    const concentrated = maxDayShare > COMBO_MAX_DAY_SHARE;
    const concReason = `concentration ${Math.round(maxDayShare * 100)}% on ${maxDayShareDay}`;

    // Size down first: it is the cheaper error, and it sits behind the
    // smaller of the two sample gates.
    if (D >= COMBO_MIN_DAYS_DOWN && N >= COMBO_MIN_TRADES_DOWN && marginAndBound("down", means)) {
      if (concentrated) return { tier: "average", blockedBy: concReason };
      if (!leaveOneDayOutHolds("down", means)) return { tier: "average", blockedBy: "leave-one-day-out" };
      return { tier: "below_avg", blockedBy: null };
    }
    // Size up: the same test mirrored, behind the larger gates.
    if (D >= COMBO_MIN_DAYS_UP && N >= COMBO_MIN_TRADES_UP && marginAndBound("up", means)) {
      if (concentrated) return { tier: "average", blockedBy: concReason };
      if (!leaveOneDayOutHolds("up", means)) return { tier: "average", blockedBy: "leave-one-day-out" };
      return { tier: "above_avg", blockedBy: null };
    }
    // Judged, but not extreme enough — once the smaller gate is met.
    if (D >= COMBO_MIN_DAYS_DOWN && N >= COMBO_MIN_TRADES_DOWN) {
      return { tier: "average", blockedBy: null };
    }
    return { tier: "insufficient", blockedBy: `sample gate (D=${D}, N=${N})` };
  }

  function makeEntry(key, factors, depth, parentKey, subset) {
    const evidence = subset.filter(isEvidence);
    const st = dayStats(evidence);
    const { tier, blockedBy } = tierFor(st);
    // Counted over the EVIDENCE, so n, wins and pnl describe exactly the
    // trades the verdict was computed from. Net is fill-based too, for
    // consistency with the fill-based percent — display only, no trading
    // decision reads it.
    const n = evidence.length;
    const wins = evidence.filter(x => x.r.pnlAtFill > 0).length;
    const pnl = evidence.reduce((a, x) => a + (Number.isFinite(x.r.pnlAtFill) ? x.r.pnlAtFill : 0), 0);
    const prev = previousCombos?.[key];
    return {
      factors, depth, parentKey: parentKey || null,
      n, wins, pnl: Math.round(pnl),
      // The mean of daily means, not the per-trade mean. Key name kept so
      // the notification, changelog and strategy file stay readable.
      avgPnlPct: st.theta != null ? +st.theta.toFixed(2) : null,
      // Persisted so the notification and the changelog can show exactly
      // how far the judgment was from the zero anchor.
      se: st.se != null ? +st.se.toFixed(2) : null,
      // Day-cluster provenance: what the verdict was actually based on.
      days: st.D,
      maxDayShare: +st.maxDayShare.toFixed(3),
      maxDayShareDay: st.maxDayShareDay,
      tCrit: comboTCrit(st.D - 1),
      blockedBy,
      tier, previousTier: prev?.tier ?? null,
      sizeMultiplier: COMBO_SIZE_MULTIPLIER[tier],
      lastUpdated: new Date().toISOString(),
    };
  }

  const combos = {};
  // Create exactly 6 combos: 2 signals × 3 positions. NO SEEDING.
  for (const signal of ["CALL", "PUT"]) {
    for (const position of ["near_low", "mid", "near_high"]) {
      const key = `${signal}|position:${position}`;
      const subset = withPosition.filter(x =>
        x.r.signal === signal && x.position === position
      );
      combos[key] = makeEntry(key, { signal, position }, 1.5, null, subset);
    }
  }

  return { combos, overallAvgPnlPct };
}

// Entry-time lookup: direct signal|position match. An unjudged combo
// carries tier "insufficient", which maps to 1.0× — so the tier alone is
// authoritative here and no separate sample check is needed.
function lookupComboMultiplier(combos, signal, positionBkt) {
  if (!combos || !signal || !positionBkt) return { comboKey: null, sizeMultiplier: 1.0 };

  const key = `${signal}|position:${positionBkt}`;
  const combo = combos[key];
  const mult = COMBO_SIZE_MULTIPLIER[combo?.tier] ?? 1.0;
  return { comboKey: key, sizeMultiplier: mult };
}

const COMBO_TIER_AR = { above_avg: "أعلى من المتوسط", average: "متوسط", below_avg: "أقل من المتوسط" };
const COMBO_TREND_AR = { with: "مع الترند", against: "ضد الترند" };

function buildComboTemplate(combo, overallAvgPnlPct) {
  // Handle both old format (symbol×trend) and new format (signal×position)
  let label;
  if (combo.factors.symbol && combo.factors.trend) {
    label = combo.factors.rsi
      ? `${combo.factors.symbol} × ${COMBO_TREND_AR[combo.factors.trend]} × RSI ${combo.factors.rsi}`
      : `${combo.factors.symbol} × ${COMBO_TREND_AR[combo.factors.trend]}`;
  } else if (combo.factors.signal && combo.factors.position) {
    label = `${combo.factors.signal} × موقع:${combo.factors.position}`;
  } else {
    label = "توليفة غير معروفة";
  }

  const prevMultiplier = combo.previousTier ? COMBO_SIZE_MULTIPLIER[combo.previousTier] : 1.0;
  const wr = combo.n ? Math.round(combo.wins / combo.n * 100) : 0;
  const tierAr = COMBO_TIER_AR[combo.tier] || combo.tier;
  // The 90% one-sided bound on the far side of the mean from zero — the
  // number the tier decision actually turned on. Uses the combo's own
  // stored t (df = days-1), not a fixed z, so the message shows the same
  // quantity the rule tested.
  const tc = Number.isFinite(combo.tCrit) ? combo.tCrit : COMBO_T90_ASYMPTOTIC;
  const bound = combo.se != null && combo.avgPnlPct != null
    ? (combo.tier === "below_avg" ? combo.avgPnlPct + tc * combo.se
      : combo.tier === "above_avg" ? combo.avgPnlPct - tc * combo.se
      : null)
    : null;
  const causeAr = combo.tier === "above_avg"
    ? `متوسط المتوسطات اليومية ≥ +${COMBO_ABS_MARGIN_PP}% ويبقى موجباً عند حدّ الثقة 90% (${bound.toFixed(1)}%)، على ≥${COMBO_MIN_DAYS_UP} يوم و≥${COMBO_MIN_TRADES_UP} صفقة، ويصمد عند حذف أي يوم واحد`
    : combo.tier === "below_avg"
    ? `متوسط المتوسطات اليومية ≤ -${COMBO_ABS_MARGIN_PP}% ويبقى سالباً عند حدّ الثقة 90% (${bound.toFixed(1)}%)، على ≥${COMBO_MIN_DAYS_DOWN} يوم و≥${COMBO_MIN_TRADES_DOWN} صفقة، ويصمد عند حذف أي يوم واحد`
    : combo.blockedBy
    ? `لم تجتز الشرط: ${combo.blockedBy}`
    : `لم تعد تجتاز عتبة الدلالة مقابل الصفر — لا يمكن تمييز أدائها عن التعادل بثقة كافية`;

  return `🧪 <b>تعلّم توليفة</b>: ${label}\n`
    + `الحجم: ×${prevMultiplier} → <b>×${combo.sizeMultiplier}</b> (${tierAr})\n`
    + `العيّنة: ${combo.n} صفقة على ${combo.days ?? "—"} يوم | WR ${wr}% | متوسط المتوسطات اليومية ${combo.avgPnlPct}%`
    + (combo.se != null ? ` (الخطأ المعياري اليومي ±${combo.se}pp)` : "")
    + (combo.maxDayShare != null ? `\nأكبر حصة ليوم واحد: ${Math.round(combo.maxDayShare * 100)}% (${combo.maxDayShareDay ?? "—"})` : "")
    + (overallAvgPnlPct != null ? `\nللسياق فقط — متوسط LAB العام ${overallAvgPnlPct.toFixed(1)}% (لا يدخل في القرار)` : "") + `\n`
    + `القياس: pnlPctAtFill داخل النافذة من ${COMBO_EVIDENCE_FROM}، والخطأ المعياري على مستوى اليوم.\n`
    + `السبب: ${causeAr}.`;
}

// The PROPOSAL message. Deliberately a different shape from
// buildComboTemplate() above, which reports a change that HAS happened:
// this one has to be unmistakable about the opposite. It leads with "لم
// يُغيَّر شيء" (nothing was changed), states the size effect in dollars
// rather than as a bare multiplier, and ends with what to edit to
// approve. `proposal` is a pendingComboProposals entry.
function buildComboProposalTemplate(proposal, tradeBudget, shareOfEntriesPct, overallAvgPnlPct) {
  const p = proposal;
  const tierAr = COMBO_TIER_AR[p.proposedTier] || p.proposedTier;
  const curTierAr = p.currentTier ? (COMBO_TIER_AR[p.currentTier] || p.currentTier) : "غير مصنّفة";
  const wr = p.n ? Math.round(p.wins / p.n * 100) : 0;
  const curBudget = Math.round(tradeBudget * p.currentMultiplier);
  const newBudget = Math.round(tradeBudget * p.proposedMultiplier);
  const dir = p.proposedMultiplier > p.currentMultiplier ? "زيادة" : "تقليل";
  // The 90% one-sided bound the tier decision turned on — the same
  // quantity buildComboTemplate() shows, computed the same way, from the
  // proposal's own stored t (df = days-1) rather than a fixed z.
  const tc = Number.isFinite(p.tCrit) ? p.tCrit : COMBO_T90_ASYMPTOTIC;
  const bound = (p.se != null && p.avgPnlPct != null)
    ? (p.proposedTier === "below_avg" ? p.avgPnlPct + tc * p.se
      : p.proposedTier === "above_avg" ? p.avgPnlPct - tc * p.se
      : null)
    : null;

  return `⏸️ <b>اقتراح تعديل حجم — لم يُغيَّر شيء</b>\n`
    + `التوليفة: ${p.comboKey}\n`
    + `الحالي: ${curTierAr} (×${p.currentMultiplier}) — <b>ما زال سارياً</b>\n`
    + `المقترح: ${tierAr} (×${p.proposedMultiplier})\n`
    + `أثر الموافقة: ${dir} ميزانية الصفقة من <b>$${curBudget}</b> إلى <b>$${newBudget}</b> `
    + `على ${shareOfEntriesPct != null ? `~${shareOfEntriesPct.toFixed(0)}%` : "جزء"} من دخولات LAB\n`
    + `العيّنة: ${p.n} صفقة على ${p.days ?? "—"} يوم | WR ${wr}% | متوسط المتوسطات اليومية ${p.avgPnlPct}%`
    + (p.se != null ? ` ± ${p.se}pp` : "")
    + (bound != null ? ` | حدّ الثقة 90% ${bound.toFixed(1)}%` : "") + `\n`
    + (p.maxDayShare != null ? `أكبر حصة ليوم واحد: ${Math.round(p.maxDayShare * 100)}% (${p.maxDayShareDay ?? "—"}) — الحد ${Math.round(COMBO_MAX_DAY_SHARE * 100)}%\n` : "")
    + (overallAvgPnlPct != null ? `للسياق فقط — متوسط LAB العام ${overallAvgPnlPct.toFixed(1)}%\n` : "")
    + `القياس: pnlPctAtFill فقط داخل النافذة من ${COMBO_EVIDENCE_FROM}؛ الوحدة هي اليوم (متوسط المتوسطات اليومية)، والخطأ المعياري على مستوى اليوم مع t أحادي الطرف 90%، ويشترط صمود النتيجة عند حذف أي يوم واحد.\n`
    + `للموافقة: أضف {"comboKey":"${p.comboKey}","tier":"${p.proposedTier}","expires":"YYYY-MM-DD"} `
    + `إلى ${COMBO_APPROVALS_FILE}. بدون ذلك لن يُطبَّق شيء.`;
}

// Decides whether this cycle should run combo learning. The learning
// itself is idempotent — it rebuilds every combo from the full
// outcomes_lab.jsonl each time — so an extra call costs nothing and a
// LATE call is still correct, which is what makes catch-up safe.
//
// The normal run is just after the close. Before this existed, that was
// the ONLY run: gated on MODE=monitor and a ~30-minute window before
// isMarketOpen() stops the process, with no retry. A single network
// failure or a missed runner cycle in that window silently cost a whole
// day of learning.
function shouldRunComboLearning(state) {
  const today = getToday();
  const pastClose = utcMin() >= forceExitUtc() + 5;

  if (state._lastComboLearnedDay === today) {
    // Already ran today. Re-run only if that was a mid-day catch-up for
    // an earlier day: today's own trades weren't complete then, and
    // without this the catch-up would consume today's slot.
    return pastClose && !state._lastComboLearnedFinal;
  }
  if (pastClose) return true;
  // Catch-up: a previous day never got learned at all.
  return !state._lastComboLearnedDay || state._lastComboLearnedDay < daysAgoUTC(1);
}

// Rebuilds every combo from outcomes_lab.jsonl and notifies on an actual
// SIZE change, plus the first real judgment of a combo (see below).
//
// The day is marked as learned only AFTER strategy_lab.json is
// successfully written. Previously the marker was set first, so any throw
// after it — a malformed log line, a null avgPnlPct — burned that day
// permanently and silently: the retry was blocked by a marker claiming
// work that never happened.
async function runComboLearning(state, strategy) {
  const today = getToday();
  const pastClose = utcMin() >= forceExitUtc() + 5;

  let combos, overallAvgPnlPct, changed;
  // comboKey -> the approval entry that authorised it this run. Declared
  // out here so the changelog loop and the summary line can both read it.
  const approvedBy = new Map();
  try {
    let records = [];
    try {
      records = fs.readFileSync("outcomes_lab.jsonl", "utf8").split("\n").filter(Boolean)
        .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { records = []; }

    ({ combos, overallAvgPnlPct } = computeCombos(records, strategy.combos));

    // A combo's effective size is 1.0x until it is judged, so compare
    // multipliers rather than tier labels — that is what actually changes
    // LAB's behaviour, and it handles previousTier === null correctly.
    // Without this, a factor-set migration (every key new, so every
    // previousTier null) would apply new multipliers with nothing written
    // to the changelog at all.
    const isFirstJudgment = c => c.previousTier == null && c.tier !== "insufficient";
    const multiplierOf = tier => COMBO_SIZE_MULTIPLIER[tier] ?? 1.0;

    changed = Object.values(combos).filter(c =>
      c.sizeMultiplier !== multiplierOf(c.previousTier) || isFirstJudgment(c)
    );

    // ── PROPOSE-ONLY GATE ──
    // Runs AFTER the stats and the change detection, so the proposal
    // carries exactly the numbers the unchanged rule produced, and
    // BEFORE the changelog loop below, so a held proposal cannot write a
    // combo_tier_change entry (the loop skips a combo whose multiplier
    // did not move, and holding puts the multiplier back).
    const approvals = COMBO_AUTOAPPLY ? [] : loadComboApprovals();
    const prevPending = Array.isArray(strategy.pendingComboProposals) ? strategy.pendingComboProposals : [];
    const nowIso = new Date().toISOString();
    const held = [];
    for (const [key, combo] of Object.entries(combos)) {
      if (COMBO_AUTOAPPLY) break;
      const sizeMoves = combo.sizeMultiplier !== multiplierOf(combo.previousTier) || isFirstJudgment(combo);
      if (!sizeMoves) continue;

      const approval = matchComboApproval(approvals, key, combo.tier, today);
      if (approval) {
        // Approved: let it through unchanged, and remember which entry
        // authorised it so the changelog can say so.
        approvedBy.set(key, approval);
        continue;
      }

      // Held. Keep every statistic, but put the DECISION fields back to
      // the tier that is actually live — lookupComboMultiplier() reads
      // `tier`, so this is what makes the hold real rather than cosmetic.
      const liveTier = combo.previousTier ?? "insufficient";
      const prior = prevPending.find(p => p && p.comboKey === key && p.proposedTier === combo.tier);
      held.push({
        comboKey: key,
        currentTier: combo.previousTier ?? null,
        currentMultiplier: multiplierOf(combo.previousTier),
        proposedTier: combo.tier,
        proposedMultiplier: multiplierOf(combo.tier),
        n: combo.n, wins: combo.wins, avgPnlPct: combo.avgPnlPct, se: combo.se, netPnl: combo.pnl,
        // Day-cluster provenance, so the owner can see what the verdict
        // rested on without recomputing it: how many distinct days, how
        // concentrated they were, and which t was used.
        days: combo.days ?? null,
        maxDayShare: combo.maxDayShare ?? null,
        maxDayShareDay: combo.maxDayShareDay ?? null,
        tCrit: combo.tCrit ?? null,
        // Carried across nights so the 7-day re-notify clock is not reset
        // by a nightly rebuild, and so the owner can see how long a
        // proposal has been waiting.
        firstProposedAt: prior?.firstProposedAt ?? nowIso,
        lastNotifiedAt: prior?.lastNotifiedAt ?? null,
        status: "awaiting_approval",
      });
      combo.tier = liveTier;
      combo.sizeMultiplier = multiplierOf(liveTier);
    }
    if (!COMBO_AUTOAPPLY) {
      // ── WITHDRAWN PROPOSALS ──
      // pendingComboProposals is rebuilt from scratch every run, so a
      // proposal the rule no longer makes would simply VANISH — and a
      // standing request to the owner disappearing without a trace is
      // exactly the kind of silent state change this gate exists to
      // prevent. Record each one explicitly before the list is replaced.
      // Nothing here touches a tier, a multiplier or an approval: it is
      // bookkeeping only.
      for (const p of prevPending) {
        if (!p || !p.comboKey) continue;
        const stillProposed = held.some(h => h.comboKey === p.comboKey && h.proposedTier === p.proposedTier);
        if (stillProposed) continue;
        // An approval that let the change through is NOT a withdrawal —
        // the changelog records that case as a combo_tier_change.
        if (approvedBy.has(p.comboKey) && combos[p.comboKey]?.tier === p.proposedTier) continue;
        strategy.changelog.push({
          date: today,
          appliedAt: nowIso,
          type: "combo_proposal_withdrawn",
          comboKey: p.comboKey,
          proposedTier: p.proposedTier ?? null,
          proposedMultiplier: p.proposedMultiplier ?? null,
          currentTier: combos[p.comboKey]?.tier ?? p.currentTier ?? null,
          firstProposedAt: p.firstProposedAt ?? null,
          lastNotifiedAt: p.lastNotifiedAt ?? null,
          // What the rule says about this combo NOW, so the withdrawal is
          // auditable against the numbers that caused it.
          n: combos[p.comboKey]?.n ?? null,
          days: combos[p.comboKey]?.days ?? null,
          avgPnlPct: combos[p.comboKey]?.avgPnlPct ?? null,
          se: combos[p.comboKey]?.se ?? null,
          blockedBy: combos[p.comboKey]?.blockedBy ?? null,
          reason: "withdrawn by rule change",
        });
      }
      strategy.pendingComboProposals = held;
      // Only combos that actually moved are "changed" now; the held ones
      // had their multiplier restored above, so they drop out.
      changed = Object.values(combos).filter(c =>
        c.sizeMultiplier !== multiplierOf(c.previousTier) || isFirstJudgment(c)
      );
    }

    for (const [key, combo] of Object.entries(combos)) {
      const prevTier = combo.previousTier;
      const oldMultiplier = multiplierOf(prevTier);
      const newMultiplier = combo.sizeMultiplier;
      if (oldMultiplier === newMultiplier && !isFirstJudgment(combo)) continue;

      strategy.changelog.push({
        date: today,
        appliedAt: new Date().toISOString(),
        type: "combo_tier_change",
        comboKey: key,
        oldTier: prevTier ?? null,
        newTier: combo.tier,
        oldMultiplier,
        newMultiplier,
        sampleSize: combo.n,
        winRate: combo.n ? Math.round(combo.wins / combo.n * 100) : 0,
        netPnl: combo.pnl,
        // toFixed() on a null avgPnlPct used to throw here and abort the
        // whole run — with the day already marked as learned.
        avgPnlPct: combo.avgPnlPct != null ? combo.avgPnlPct.toFixed(2) : null,
        se: combo.se ?? null,
        // Under the freeze a change reaches this point only because an
        // owner approval matched it, so the entry records that and names
        // the approval that authorised it. Absent when COMBO_AUTOAPPLY
        // is true, which is not how this ships.
        ...(approvedBy.has(key)
          ? { ownerApproved: true, approvedBy: approvedBy.get(key) }
          : {}),
        reason: `توليفة ${key}: ${prevTier ? `تغيّرت من tier ${prevTier}(×${oldMultiplier})` : "أول تصنيف"} إلى ${combo.tier}(×${newMultiplier}) بناءً على ${combo.n} صفقة حقيقية (WR ${combo.n ? Math.round(combo.wins / combo.n * 100) : 0}%, net $${combo.pnl}, متوسط ${combo.avgPnlPct ?? "—"}% ± ${combo.se ?? "—"}pp)`
      });
    }

    strategy.combos = combos;
    saveStrategy(strategy);
  } catch (e) {
    // Leave _lastComboLearnedDay untouched so the next cycle retries.
    console.error("Combo learning failed — day left unmarked, will retry:", e.message);
    return;
  }

  state._lastComboLearnedDay = today;
  state._lastComboLearnedFinal = pastClose;
  saveState(state);

  // After the marker: a Telegram outage must not re-run the whole cycle.
  for (const combo of changed) {
    await tg(buildComboTemplate(combo, overallAvgPnlPct));
  }

  // Held proposals. Announced once per (comboKey, proposedTier) and then
  // at most every COMBO_RENOTIFY_MS while they stay held, so a combo
  // parked above the threshold does not message every night.
  //
  // lastNotifiedAt is stamped ONLY after tg() returns a message id, so a
  // Telegram failure retries on the next cycle instead of starting a
  // silent 7-day wait. That is the safer direction: a duplicate message
  // costs nothing, a swallowed approval request costs the owner a
  // decision they never saw.
  const pending = Array.isArray(strategy.pendingComboProposals) ? strategy.pendingComboProposals : [];
  if (pending.length) {
    const totalN = Object.values(combos).reduce((a, c) => a + (c.n || 0), 0);
    let stamped = false;
    for (const p of pending) {
      const last = p.lastNotifiedAt ? Date.parse(p.lastNotifiedAt) : NaN;
      const due = !Number.isFinite(last) || (Date.now() - last) >= COMBO_RENOTIFY_MS;
      if (!due) continue;
      const sharePct = totalN ? (p.n / totalN * 100) : null;
      const msgId = await tg(buildComboProposalTemplate(p, strategy.params.tradeBudget, sharePct, overallAvgPnlPct));
      if (msgId) { p.lastNotifiedAt = new Date().toISOString(); stamped = true; }
    }
    // Persist the new stamps. Wrapped because this runs after the day was
    // already marked learned: a failure here may repeat a message
    // tomorrow, which must not throw away the completed run.
    if (stamped) {
      try { saveStrategy(strategy); }
      catch (e) { console.error("Could not persist proposal notify stamps:", e.message); }
    }
  }

  console.log(`Combo learning: ${Object.keys(combos).length} combo(s) tracked, `
    + `${changed.length} applied${approvedBy.size ? ` (${approvedBy.size} owner-approved)` : ""}, `
    + `${pending.length} awaiting approval${COMBO_AUTOAPPLY ? " [AUTOAPPLY ON]" : ""}`
    + `${pastClose ? "" : " [catch-up run]"}.`);
}

// ─── MAIN ───────────────────────────────────────────────────
(async () => {
  console.log(`=== LAB bot started ${new Date().toISOString()} ===`);
  if (!isMarketOpen()) {
    // Market-closed cycles are the safety net for combo learning: if the
    // post-close window was missed, recover the day here rather than lose
    // it. Stats rebuild from the whole log, so a late run is still exact.
    const closedState = loadState();
    if (shouldRunComboLearning(closedState)) {
      await runComboLearning(closedState, loadStrategy());
    }
    console.log("Market closed");
    process.exit(0);
  }

  const state = loadState();
  const strategy = loadStrategy();
  const today = getToday();

  // Seed the bar-revision watch from the previous cycle. Observation only.
  barSeenLoad(state);

  if (state._lastDay !== today) {
    state._lastDay = today;
    saveState(state);
  }

  // Reconcile with Alpaca
  const liveInAlpaca = new Set();
  const unprotected = [];   // live at Alpaca, tracked locally, no stop order id
  // Unrealised P&L for the profit floor, summed over the symbols THIS bot
  // manages — never account-level, so a ghost or a hand-opened contract
  // cannot move the floor. unrealized_pl is what the floor uses: its
  // semantics match the realised side (both measure from entry).
  // unrealized_intraday_pl is summed only to be logged beside it for
  // comparison against live data; no decision reads it.
  let unrealPl = 0, unrealIntraday = 0;
  // Expired contracts excluded from the sums above (F1), plus any symbol
  // whose expiry could not be parsed — both reported in the log line so
  // the exclusion is never invisible.
  let exclN = 0, exclPl = 0, unparsedN = 0;
  // False whenever the snapshot is not a trustworthy array. alpaca() does
  // not check res.ok, so an error body is indistinguishable from "flat" —
  // which is why the gate fails CLOSED on this and the peak is not bumped.
  let positionsTrusted = false;
  try {
    const positions = await alpaca("/positions");
    if (Array.isArray(positions)) {
      positionsTrusted = true;
      for (const p of positions) {
        const match = p.symbol?.match(/^([A-Z]+)\d/);
        if (match && ALLOWED_TICKERS.includes(match[1])) {
          const sym = match[1];
          liveInAlpaca.add(sym);
          // The ticker filter above says "a symbol this bot trades"; it does
          // NOT say "a position from today". An expired contract on a
          // managed ticker still reports a cumulative unrealized_pl, so it
          // is excluded from the floor's sums (but left alone otherwise —
          // nothing here changes reconcile or trading).
          const upl = parseFloat(p.unrealized_pl);
          const uplIntra = parseFloat(p.unrealized_intraday_pl);
          const expISO = optionExpiryISO(p.symbol);
          if (expISO === null) unparsedN++;
          if (expISO !== null && expISO < getToday()) {
            exclN++;
            if (Number.isFinite(upl)) exclPl += upl;
          } else {
            if (Number.isFinite(upl)) unrealPl += upl;
            if (Number.isFinite(uplIntra)) unrealIntraday += uplIntra;
          }
          if (!state[sym]?.active) state[sym] = { ...state[sym], active: true };
          if (!state[sym].optionSymbol || !state[sym].entryPremium) {
            await tg(`⚠️ <b>${sym}</b>: صفقة نشطة في Alpaca (${p.symbol}) لكن بيانات المتابعة المحلية ناقصة — تحتاج مراجعة يدوية.`, null);
          } else if (!state[sym].stopOrderId) {
            // Alpaca itself confirms this position is open, and we hold no
            // stop order id for it: nothing is protecting it broker-side.
            // Detection only — placing a replacement is deliberately NOT
            // done here.
            unprotected.push(sym);
          }
        }
      }
      // One alert per position per day, aggregated into a single message.
      // The flag MUST live in the state file, not memory: this script is a
      // short-lived child respawned twice a bot per 60s cycle, so an
      // in-memory guard (as in runner.js alertOnce) would re-send roughly
      // 390 times a day. Saved BEFORE the send, so a watchdog kill mid-send
      // costs one missed alert rather than a daily flood.
      if (unprotected.length) {
        const todayKey = getToday();
        const seen = state._noStopAlerted?.day === todayKey
          ? (state._noStopAlerted.symbols || []) : [];
        const fresh = unprotected.filter(x => !seen.includes(x));
        if (fresh.length) {
          state._noStopAlerted = { day: todayKey, symbols: [...seen, ...fresh] };
          saveState(state);
          await tg(`🛑 <b>LAB: مركز بلا وقف عند الوسيط</b>\n${fresh.map(x => `${x} (${state[x].optionSymbol})`).join("\n")}\nالمركز مؤكَّد في Alpaca ولا يوجد أمر وقف محفوظ له — يحتاج مراجعة يدوية.`, null);
        }
      }
      for (const sym of ALLOWED_TICKERS) {
        if (!liveInAlpaca.has(sym) && state[sym]?.active) {
          const pos = state[sym];
          if (pos.optionSymbol && pos.entryPremium) {
            const exitPrem = await getQuote(pos.optionSymbol);
            // NOT an order fill: exitPrem is a market quote sampled at the
            // moment reconciliation noticed the position was gone. The real
            // fill happened earlier, at Alpaca, at a price nothing here read.
            if (exitPrem !== null) await closePosition(state, sym, pos, exitPrem, "alpaca_stop", "quote_at_detection", true);
            else await closePosition(state, sym, pos, pos.entryPremium * 0.65, "alpaca_stop_est", "quote_estimate", true);
          } else { delete state[sym]; }
        }
      }
    }
    saveState(state);
  } catch (e) { console.error("Reconcile failed:", e.message); }

  // ─── DAY CONTEXT for the profit-floor gate ──────────────────────
  // dayTotal = realised (replayed from the outcomes log) + unrealised
  // (managed positions only). The peak is journaled by the SCAN child
  // only, and only from a trusted snapshot: an untrusted one reads as
  // flat, and bumping from it would record a peak that never happened.
  const realizedDay = getTodayRealizedDay();
  const dayTotal = realizedDay.net + unrealPl;
  const peakTotal = (positionsTrusted && MODE !== "monitor")
    ? bumpDayPeak(dayTotal)
    : readDayPeak().peakTotal;
  const floorNow = profitFloor(peakTotal);
  const armed = PROFIT_FLOOR_ENABLED && (peakTotal >= floorNow || dayTotal >= floorNow);
  const dayCtx = {
    total: dayTotal, peak: peakTotal, floor: floorNow,
    armed, trusted: positionsTrusted,
    budget: Math.max(0, dayTotal - floorNow),
  };
  // One line per cycle, stdout only — enough to reconstruct every gate
  // decision afterwards without persisting anything new.
  console.log(`[LAB day] realized=${realizedDay.net >= 0 ? "+" : ""}${realizedDay.net} `
    + `unreal_pl=${unrealPl >= 0 ? "+" : ""}${Math.round(unrealPl)} `
    + `unreal_intraday=${unrealIntraday >= 0 ? "+" : ""}${Math.round(unrealIntraday)} `
    + `total=${dayTotal >= 0 ? "+" : ""}${Math.round(dayTotal)} peak=${peakTotal >= 0 ? "+" : ""}${Math.round(peakTotal)} `
    + `floor=${floorNow} enabled=${PROFIT_FLOOR_ENABLED ? "YES" : "NO"} armed=${armed ? "YES" : "NO"} `
    + `budget=${Math.round(dayCtx.budget)} trusted=${positionsTrusted ? "YES" : "NO"} `
    + `excl_n=${exclN} excl_pl=${exclPl >= 0 ? "+" : ""}${Math.round(exclPl)} unparsed_n=${unparsedN} `
    + `loss_stopped=${realizedDay.stopped ? realizedDay.reason : "no"}`);

  // ── EQUITY DRAWDOWN GUARD ──
  // One /account read per child, beside the /positions read above — NOT
  // per ticker. alpaca() is called, not modified. The peak is bumped and
  // the halt evaluated EVERY cycle, in both modes, whether or not any
  // signal exists, so the reference peak tracks the account even on days
  // with no entries at all.
  //
  // dayCtx is assigned to rather than extended in its literal: that
  // literal is inside the DAY CONTEXT region test_daily_stop pins
  // byte-identical, and a safety pin is not something to edit for a new
  // field.
  let equityNow = NaN;
  try {
    const acct = await alpaca("/account");
    equityNow = parseFloat(acct?.equity);
  } catch (e) { console.error("equity guard: /account fetch threw:", e.message); }
  const equityGuard = await updateEquityGuard(state, equityNow);
  dayCtx.equityNow = equityNow;
  dayCtx.equityHalted = equityGuard.halted;
  dayCtx.equityUnknown = equityGuard.unknown;

  // Daily loss breaker — one-time alert
  const dayNow = getTodayRealizedDay();
  if (dayNow.net <= -MAX_DAILY_LOSS && state._lossBreakerAlerted !== today) {
    state._lossBreakerAlerted = today;
    saveState(state);
    await tg(`🚨 <b>تم بلوغ حد الخسارة اليومي</b> ($${Math.abs(dayNow.net)} ≥ $${MAX_DAILY_LOSS}) — إيقاف كل الدخول الجديد وإغلاق كل الصفقات المفتوحة لبقية اليوم.`);
  }

  // Tier 1 — one alert per day, same pattern. Saved before the send so a
  // watchdog kill mid-send costs one missed alert, not a daily flood.
  if (dayNow.stopped && state._dayStoppedAlerted !== today) {
    state._dayStoppedAlerted = today;
    saveState(state);
    const why = `حدّ الخسارة اليومي: الصافي المحقق $${dayNow.net} ≤ $${STOP_DAY_LOSS}`;
    await tg(`⏸️ <b>LAB: إيقاف الدخول لبقية اليوم</b>\n${why}\nالمراكز المفتوحة تُترك لأوقافها — لا إغلاق قسري.`);
  }

  if (MODE === "monitor") {
    for (const sym of ALLOWED_TICKERS) {
      if (state[sym]?.active) await monitorPosition(state, strategy, sym);
    }
    if (!isPastLastEntry()) {
      for (const sym of ALLOWED_TICKERS) {
        if (!state[sym]?.active && !liveInAlpaca.has(sym)) await scanEntry(state, strategy, sym, liveInAlpaca, dayCtx);
      }
    }
  } else {
    for (const sym of ALLOWED_TICKERS) {
      if (!state[sym]?.active && !liveInAlpaca.has(sym)) await scanEntry(state, strategy, sym, liveInAlpaca, dayCtx);
    }
  }

  // Runs in BOTH modes now. It used to sit inside the monitor branch, so a
  // day whose post-close cycles all happened to run in scan mode learned
  // nothing at all.
  if (shouldRunComboLearning(state)) {
    await runComboLearning(state, strategy);
  }

  // ── STAGE 0 SHADOW FOLLOW-UPS — last thing before the final save ──
  // Monitor child only, so the scan child's entry path gains nothing at
  // all. Runs after every monitorPosition, every scanEntry and the combo
  // learner, so a slow or hung quote costs a shadow record and never a
  // trading decision. Bounded at 2 lookups x 3s inside a 5s per-process
  // budget, i.e. at most ~6s added to a monitor child against runner.js's
  // 90s watchdog. Mutates only _sigPending, which the existing save below
  // persists — this adds no write of its own.
  if (MODE === "monitor") {
    await runShadowFollowups(state);
  }

  saveState(state);
  console.log("Done.");
})();
