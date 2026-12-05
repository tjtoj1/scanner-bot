// ============================================================
// DAILY REPORT — combined v21 + LAB performance report, sent to
// Telegram once per day after market close. Invoked by runner.js
// within a window derived from America/Chicago (15:35-16:00 local, see
// runner.js reportWindowStartUtc/marketEndUtc); self-guards against
// re-sending the same day via report_state.json.
//
// Read-only: never touches scan_v21.js, scan_lab.js, or any state
// file other than its own report_state.json flag. The v21
// "improvement suggestion" section is data-justified text only —
// nothing here ever modifies strategy or trading logic. LAB's own
// changelog entries (if any fired today) are reported as fact, since
// LAB's self-tuning is pre-approved and already applied by scan_lab.js.
// ============================================================
import fs from "fs";

const TG_TOKEN      = process.env.TG_TOKEN;
const PERSONAL_CHAT = "810642442";

// Start of the cumulative window. ONE constant, used by every bot's
// cumulative line — the same date the equity-drawdown guard and the
// trading freeze are measured from, so the three agree by construction
// instead of by coincidence.
const CUMULATIVE_FROM = "2026-10-23";

// ─── STRATEGY B SHADOW — REPORTING ONLY ──────────────────────────────
// Reads shadow_b.jsonl, which shadow_b.js appends. Nothing here is read
// by any trading decision, and this file writes neither of these logs.
const SHADOW_B_LOG   = "shadow_b.jsonl";
const SHADOW_CTX_LOG = "market_context.jsonl";
// Telegram rejects a message over 4096 characters outright, which would
// lose the WHOLE report — so the shadow section is the part that gives
// way, never the bots' own numbers. The margin covers the HTML entity
// expansion Telegram counts and a little drift.
const TG_LIMIT  = 4096;
const TG_MARGIN = 160;
// Days of shadow data below which the numbers are not to be read as a
// verdict. Fixed by the owner, not tuned.
const SHADOW_MIN_DAYS = 15;
// A 5-minute close that crossed a level IS a signal, whether it was acted
// on or skipped. The other `signal`-type records shadow_b.js writes are
// lifecycle bookkeeping (deferrals, expiries, a confirmed retest) and
// must not be counted again as fresh signals.
const SHADOW_SIGNAL_SEQS = new Set(["near", "far", "late", "degenerate"]);

function readJSONL(path) {
  try {
    return fs.readFileSync(path, "utf8").split("\n").filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}
function readJSON(path, fallback) {
  try { return JSON.parse(fs.readFileSync(path, "utf8")); } catch { return fallback; }
}
function loadReportState() {
  try { return JSON.parse(fs.readFileSync("report_state.json", "utf8")); } catch { return {}; }
}
function saveReportState(s) { fs.writeFileSync("report_state.json", JSON.stringify(s, null, 2)); }

async function tg(text) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: PERSONAL_CHAT, text, parse_mode: "HTML" }),
    });
    return await res.json();
  } catch (e) { console.error("tg failed:", e.message); return null; }
}

function stats(rows) {
  const n = rows.length;
  const wins = rows.filter(r => r.win).length;
  const wr = n ? Math.round(wins / n * 100) : 0;
  const net = rows.reduce((a, r) => a + r.pnl, 0);
  return { n, wr, net };
}
function fmtStats(rows) {
  const s = stats(rows);
  return `${s.n} صفقة | WR ${s.wr}% | ${s.net >= 0 ? "+" : ""}$${s.net}`;
}
function groupBy(rows, key) {
  const groups = {};
  for (const r of rows) { (groups[r[key]] ||= []).push(r); }
  return groups;
}

function detectPatterns(rows) {
  const notes = [];
  const n = rows.length;
  if (n < 2) return notes;

  for (const [reason, rs] of Object.entries(groupBy(rows, "reason"))) {
    if (n >= 3 && rs.length / n >= 0.5) {
      notes.push(`سبب الخروج "${reason}" يهيمن على ${rs.length}/${n} صفقة (${Math.round(rs.length/n*100)}%).`);
    }
  }
  for (const [sym, rs] of Object.entries(groupBy(rows, "symbol"))) {
    if (rs.length >= 2 && rs.every(r => !r.win)) {
      notes.push(`${sym}: كل صفقاته اليوم (${rs.length}) خاسرة.`);
    }
  }
  const entryTimes = rows.map(r => new Date(r.entryTime).getTime()).sort((a, b) => a - b);
  if (entryTimes.length >= 2) {
    const spanMin = (entryTimes[entryTimes.length - 1] - entryTimes[0]) / 60000;
    if (spanMin <= 15) {
      notes.push(`كل الدخول تركّز خلال ${spanMin.toFixed(0)} دقيقة فقط.`);
    }
  }
  // REMOVED: the "احتمال تأخر مراقبة" (possible monitoring lag) note on
  // alpaca_stop trades held over an hour. It read as a fault report, but
  // alpaca_stop is the DESIGNED path — the broker's resting stop fired —
  // and the stops themselves do not slip (measured: median $0.00 against
  // the live stop price, v21 n=38, LAB n=53). The one true half of the
  // claim, that the recorded exit price is not the fill price, is already
  // reported precisely and quantitatively by fillLine() above, so the
  // note added nothing but an implication of a problem that is not there.
  return notes;
}

function suggestV21Improvement(todayRows, allRows) {
  const rows = allRows.length >= 10 ? allRows : todayRows;
  if (rows.length < 3) {
    return "البيانات المتوفرة قليلة جداً (أقل من 3 صفقات) لاقتراح موثوق مبني على أرقام حقيقية.";
  }
  const byReason = groupBy(rows, "reason");
  const alpacaStop = byReason["alpaca_stop"] || [];
  const hardStop = byReason["hard_stop"] || [];
  const n = rows.length;

  if (alpacaStop.length / n > 0.4) {
    // REMOVED: "مقترح للمراجعة: تحقّق من استقرار جدولة Railway…". It sent
    // the reader after a scheduling fault that does not exist —
    // alpaca_stop means the broker's own resting stop fired between bot
    // polls, which is what that stop is for. The ratio itself is a real
    // and useful fact, so it stays; only the false lead is gone.
    return `${alpacaStop.length}/${n} صفقة (${Math.round(alpacaStop.length/n*100)}%) أُغلقت عبر alpaca_stop — أي نفّذ وقف الوسيط نفسه بين دورتَي المراقبة. هذا المسار المقصود للوقف، وليس خللاً في الجدولة.`;
  }
  if (hardStop.length / n > 0.4) {
    return `${hardStop.length}/${n} صفقة أُغلقت عبر وقف الخسارة الصلب (-35%) — نسبة مرتفعة قد تستدعي مراجعة شرط الدخول (تأكيد الحجم/الاتجاه) لتقليل الإشارات الضعيفة.`;
  }
  const wr = Math.round(rows.filter(r => r.win).length / n * 100);
  return `نسبة الربح الحالية ${wr}% على عينة ${n} صفقة — لا يوجد نمط حاد واحد يبرر تغييراً محدداً اليوم؛ يُنصح بمتابعة تراكم البيانات.`;
}

// Net PnL as a share of (a) the account and (b) the capital actually
// put at risk. On a ~$99k paper account the first number is near zero
// for any realistic day, so it alone says nothing about whether the
// strategy worked; costBasis is the option premium actually spent
// (recorded per trade by scan_wvad.js). Older v21/LAB rows have no
// costBasis — that line is simply omitted for them.
function pctLine(rows, portfolioValue) {
  const net = rows.reduce((a, r) => a + r.pnl, 0);
  const parts = [];
  if (portfolioValue > 0) {
    parts.push(`${(net / portfolioValue * 100).toFixed(2)}% من المحفظة`);
  }
  const deployed = rows.reduce((a, r) => a + (r.costBasis || 0), 0);
  if (deployed > 0) {
    parts.push(`${(net / deployed * 100).toFixed(1)}% من رأس المال المنشور ($${deployed})`);
  }
  return parts.length ? `📐 ${parts.join(" | ")}\n` : "";
}

// The same day's net measured at the REAL fill prices instead of at the
// mid-entry / quoted-exit prices `pnl` uses. Reported pnl is optimistic
// by construction — the entry is priced at the mid but bought at market,
// and most exits are priced from a quote sampled after the fact — and
// over 2026-10-19..22 that was -$240 on v21 and -$214 on LAB against real
// equity.
//
// Deliberately a SECOND line, never a replacement: `pnl` is what every
// stat, the self-tuner, the combo learner and all history are denominated
// in, and silently re-denominating them would invalidate every comparison
// made so far.
//
// The coverage count is part of the line, not decoration. pnlAtFill is
// null unless BOTH fills were confirmed, so early on most rows will be
// null and a sum over 3 of 9 trades is not comparable to the net above.
// Zero coverage prints nothing at all rather than a misleading $0.
function fillLine(rows) {
  const withFill = rows.filter(r => typeof r.pnlAtFill === "number");
  if (!withFill.length) return "";
  const netAtFill = withFill.reduce((a, r) => a + r.pnlAtFill, 0);
  return `💱 صافي عند التنفيذ الفعلي: ${netAtFill >= 0 ? "+" : ""}$${netAtFill}`
    + ` (${withFill.length} من ${rows.length} صفقة)\n`;
}

// ─── CUMULATIVE TOTALS ────────────────────────────────────────────────
//
// The fill-based value of a trade: pnlAtFill when it is a number, else
// the reported pnl. `typeof` and not a truthiness test, because a
// pnlAtFill of exactly 0 is a real outcome and `|| pnl` would silently
// substitute the optimistic figure for it.
//
// WIN is defined on this same value, so the win rate, the net and the
// profit factor all agree. A trade whose reported pnl is positive but
// whose fill-based pnl is negative counts as a loss here and as a win in
// the existing daily lines — that divergence is the point of the section,
// not a bug, and it is why these lines live beside the daily ones rather
// than replacing them.
function effPnl(r) {
  return (typeof r.pnlAtFill === "number") ? r.pnlAtFill : r.pnl;
}

// days / trades / win rate / net / profit factor over `rows`.
// PF is gross profit over gross loss. With no losses it is unbounded, so
// it prints ∞ rather than a number that would read as a real ratio.
function cumulative(rows, val) {
  const n = rows.length;
  const wins = rows.filter(r => val(r) > 0).length;
  const gp = rows.filter(r => val(r) > 0).reduce((a, r) => a + val(r), 0);
  const gl = Math.abs(rows.filter(r => val(r) < 0).reduce((a, r) => a + val(r), 0));
  return {
    days: new Set(rows.map(r => r.day)).size,
    n, wins,
    wr: n ? Math.round(wins / n * 100) : 0,
    net: Math.round(rows.reduce((a, r) => a + val(r), 0)),
    pf: gl > 0 ? +(gp / gl).toFixed(2) : (gp > 0 ? Infinity : null),
  };
}

// The sign goes BEFORE the $, so a loss reads "-$1034" and not "$-1034".
// The existing daily lines use `${net>=0?"+":""}$${net}`, which renders
// "+$100" but "$-1034"; these new lines are not bound by that and read
// better without it. Flagged for the owner rather than changed above,
// because the daily lines are to be left exactly as they are.
function fmtCumulative(c) {
  const pf = c.pf === null ? "—" : (c.pf === Infinity ? "∞" : c.pf.toFixed(2));
  return `${c.days} يوم | ${c.n} صفقة | WR ${c.wr}% | `
    + `صافي ${c.net >= 0 ? "+" : "-"}$${Math.abs(c.net)} | PF ${pf}`;
}

// Both cumulative lines for one bot. `reported` marks a bot whose rows
// carry no fills at all (WVAD), so the label says so instead of implying
// a fill-based figure it cannot produce.
//
// Never throws: any failure degrades to a "غير متاح" line, because a
// cumulative total is the least important thing in the report and must
// never be the reason the report does not arrive.
function cumulativeLines(allRows, { reported = false } = {}) {
  try {
    if (!Array.isArray(allRows) || !allRows.length) {
      return `📈 تراكمي منذ ${CUMULATIVE_FROM}: غير متاح\n`;
    }
    const val = reported ? (r => r.pnl) : effPnl;
    const tag = reported ? " (مُبلَّغ)" : "";
    const win = allRows.filter(r => r.day >= CUMULATIVE_FROM);
    const w = win.length
      ? fmtCumulative(cumulative(win, val))
      : "لا صفقات في هذه النافذة";
    return `📈 تراكمي منذ ${CUMULATIVE_FROM}${tag}: ${w}\n`
      + `📊 منذ البداية${tag}: ${fmtCumulative(cumulative(allRows, val))}\n`;
  } catch (e) {
    console.error("[daily_report] cumulative failed:", e.message);
    return `📈 تراكمي منذ ${CUMULATIVE_FROM}: غير متاح\n`;
  }
}

// Equity-drawdown guard status, read from the bot's own state file.
// READ-ONLY and never throws: an unreadable file, a file with no
// _equityGuard (WVAD has no guard at all), or any malformed shape all
// report "غير متاح" rather than guessing that the guard is active.
function equityGuardLine(stateFile) {
  try {
    const g = readJSON(stateFile, null)?._equityGuard;
    if (!g || typeof g !== "object") return `🛡 الحارس: غير متاح\n`;
    if (g.halt?.haltedAt) return `🛡 الحارس: موقوف منذ ${g.halt.haltedAt}\n`;
    return `🛡 الحارس: نشط\n`;
  } catch (e) {
    console.error("[daily_report] equity guard read failed:", e.message);
    return `🛡 الحارس: غير متاح\n`;
  }
}

// ─── STRATEGY B SHADOW SECTION ───────────────────────────────────────
//
// The report day, as an America/Chicago calendar date. shadow_b.js stamps
// its `day` field from the UTC date, and the report window is 15:35-16:00
// Chicago = 21:35-22:00 UTC, so inside that window the two are the same
// calendar date. Matching on the Chicago date is still the right choice:
// it stays correct if the report ever runs after 18:00 Chicago, when the
// UTC date has already rolled over but the trading day has not.
function chicagoDay(d = new Date()) {
  try {
    const p = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(d);
    const get = t => p.find(x => x.type === t)?.value;
    const iso = `${get("year")}-${get("month")}-${get("day")}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  } catch { return null; }
}

// Tolerant JSONL read: a corrupt line is skipped and counted, never
// allowed to lose the lines around it. A missing file is simply no data.
function readShadowLog(path) {
  let text;
  try { text = fs.readFileSync(path, "utf8"); }
  catch { return { rows: [], bad: 0, missing: true }; }
  let bad = 0;
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === "object" && !Array.isArray(o)) rows.push(o); else bad++;
    } catch { bad++; }
  }
  return { rows, bad, missing: false };
}

// Pure arithmetic over the shadow log. `pctAtMid` is the only measure:
// shadow_b.js writes it ONLY when both the entry and the exit were really
// priced (`priced: true`), and null otherwise, so a trade missing either
// side is excluded from every figure here and counted as ignored instead
// of being silently treated as a zero.
function shadowBStats(rows, today) {
  const exits = rows.filter(r => r && r.type === "exit");
  const usable = r => r.priced === true && Number.isFinite(r.pctAtMid);

  const todayExits = exits.filter(r => r.day === today);
  const todayUsable = todayExits.filter(usable);
  const signalsToday = new Set(
    rows.filter(r => r && r.type === "signal" && r.day === today
      && SHADOW_SIGNAL_SEQS.has(r.seq))
      .map(r => `${r.symbol}|${r.barTime}`)
  ).size;

  const allUsable = exits.filter(usable);
  const mean = a => a.length ? a.reduce((x, r) => x + r.pctAtMid, 0) / a.length : null;
  const wr = a => a.length ? Math.round(a.filter(r => r.pctAtMid > 0).length / a.length * 100) : null;

  return {
    hasAny: exits.length > 0 || signalsToday > 0,
    signalsToday,
    todayClosed: todayExits.length,
    todayIgnored: todayExits.length - todayUsable.length,
    todayWr: wr(todayUsable),
    todayAvgPct: mean(todayUsable),
    // A day counts once it has at least one closed trade we could price.
    days: new Set(allUsable.map(r => r.day)).size,
    trades: allUsable.length,
    ignoredAll: exits.length - allUsable.length,
    wr: wr(allUsable),
    avgPct: mean(allUsable),
    firstDay: allUsable.length ? allUsable.map(r => r.day).sort()[0] : null,
  };
}

// Option percentages move in tens of points, so one decimal is plenty.
const pctStr = v => (v === null ? "—" : `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(1)}%`);
// Index returns move in tenths, where one decimal would round +0.42% to
// +0.4% and -0.15% to -0.1%. The market line gets two.
const pctStr2 = v => (v === null ? "—" : `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(2)}%`);

// Today's market direction, if shadow_b.js has written it. Skipped
// entirely when absent — never a placeholder line.
function shadowMarketLine(today) {
  try {
    const { rows } = readShadowLog(SHADOW_CTX_LOG);
    const r = rows.filter(x => x && x.type === "market_context" && x.day === today).pop();
    if (!r) return "";
    const leg = (name, o) => (o && Number.isFinite(o.retPct)) ? `${name} ${pctStr2(o.retPct)}` : null;
    const parts = [leg("SPY", r.spy), leg("QQQ", r.qqq)].filter(Boolean);
    return parts.length ? `🧭 السوق اليوم: ${parts.join(" | ")}\n` : "";
  } catch { return ""; }
}

// Builds the section, at most 7 lines, and gives way rather than push the
// message past Telegram's limit. `msgSoFar` is everything already built.
// NEVER throws: the whole body is wrapped, because a shadow experiment
// must not be able to cost the owner the day's real report.
function buildShadowBSection(msgSoFar, today) {
  try {
    const { rows, bad, missing } = readShadowLog(SHADOW_B_LOG);
    const s = shadowBStats(rows, today);
    const none = `🌓 الاستراتيجية ب (ظل): لا بيانات بعد\n`;
    if (missing || !rows.length || !s.hasAny) return fitShadow(msgSoFar, none, none, none);

    const head = `\n🌓 <b>الاستراتيجية ب (ظل) — رصد فقط، لا أوامر</b>\n`;
    const ign = s.todayIgnored ? ` (تجاهل ${s.todayIgnored} بلا سعر)` : "";
    const todayLine = s.todayClosed || s.signalsToday
      ? `📡 اليوم: ${s.signalsToday} إشارة | ${s.todayClosed} صفقة مغلقة`
        + (s.todayWr === null ? "" : ` | WR ${s.todayWr}% | متوسط ${pctStr(s.todayAvgPct)}`)
        + `${ign}\n`
      : `📡 اليوم: لا إشارات ولا صفقات مغلقة\n`;
    const cumLine = s.trades
      ? `📈 تراكمي منذ ${s.firstDay}: ${s.days} يوم | ${s.trades} صفقة | WR ${s.wr}% | متوسط ${pctStr(s.avgPct)}\n`
      : `📈 تراكمي: لا صفقة مُسعَّرة بعد\n`;
    const warn = `⚠️ أسعار منتصف بلا انزلاق — لا يُحكم عليها قبل ١٥ يوماً على الأقل\n`;
    const small = s.days < SHADOW_MIN_DAYS
      ? `🔬 العينة صغيرة (${s.days} من ١٥ يوماً)\n` : "";
    const badLine = bad ? `🧾 ${bad} سطر تالف تُجوهل\n` : "";

    // 7 lines at the very most: header, today, cumulative, market,
    // warning, small-sample, corrupt-lines.
    const full = head + todayLine + cumLine + shadowMarketLine(today) + warn + small + badLine;
    const compact = head + todayLine + cumLine + warn + small;
    const minimal = `\n🌓 ظل ب: ${s.days}ي/${s.trades}ص | WR ${s.wr ?? "—"}% | متوسط ${pctStr(s.avgPct)} — أسعار منتصف، عينة ${s.days}/١٥\n`;
    return fitShadow(msgSoFar, full, compact, minimal);
  } catch (e) {
    console.error("[daily_report] shadow B section failed:", e.message);
    return "";
  }
}

// Picks the longest variant that still leaves the whole message inside
// Telegram's limit. If even the shortest will not fit, the section is
// dropped and a one-line note says so — the bots' numbers always win.
function fitShadow(msgSoFar, full, compact, minimal) {
  const room = TG_LIMIT - TG_MARGIN - (msgSoFar ? msgSoFar.length : 0);
  if (full.length <= room) return full;
  if (compact.length <= room) return compact;
  if (minimal.length <= room) return minimal;
  const note = `\n🌓 ظل ب: حُجب لضيق الرسالة\n`;
  return note.length <= room ? note : "";
}

function buildBotSection(title, todayRows, activeSymbols, portfolioValue = 0, cum = null) {
  let msg = `\n<b>━━ ${title} ━━</b>\n`;
  if (!todayRows.length) {
    msg += `لا صفقات مغلقة اليوم.\n`;
  } else {
    const s = stats(todayRows);
    const best = todayRows.reduce((a, r) => (!a || r.pnlPct > a.pnlPct) ? r : a, null);
    const worst = todayRows.reduce((a, r) => (!a || r.pnlPct < a.pnlPct) ? r : a, null);
    msg += `📋 ${s.n} صفقة | WR ${s.wr}% | صافي ${s.net>=0?"+":""}$${s.net}\n`;
    msg += fillLine(todayRows);
    msg += pctLine(todayRows, portfolioValue);
    msg += `🥇 أفضل: ${best.symbol} ${best.signal} ${best.pnlPct.toFixed(1)}% (${best.pnl>=0?"+":""}$${best.pnl})\n`;
    msg += `🥉 أسوأ: ${worst.symbol} ${worst.signal} ${worst.pnlPct.toFixed(1)}% (${worst.pnl>=0?"+":""}$${worst.pnl})\n`;

    const bySymbol = groupBy(todayRows, "symbol");
    msg += `حسب الرمز: ` + Object.entries(bySymbol).map(([k, r]) => `${k}(${fmtStats(r)})`).join(" | ") + "\n";
    const bySignal = groupBy(todayRows, "signal");
    msg += `حسب الاتجاه: ` + Object.entries(bySignal).map(([k, r]) => `${k}(${fmtStats(r)})`).join(" | ") + "\n";
    const byReason = groupBy(todayRows, "reason");
    msg += `حسب سبب الخروج: ` + Object.entries(byReason).map(([k, r]) => `${k}(${fmtStats(r)})`).join(" | ") + "\n";

    const patterns = detectPatterns(todayRows);
    if (patterns.length) msg += `\n🔍 ملاحظات:\n` + patterns.map(p => `- ${p}`).join("\n") + "\n";
  }
  if (activeSymbols.length) msg += `\n📌 مفتوحة الآن: ${activeSymbols.join(", ")}\n`;
  // Appended AFTER the daily block, so every line above is untouched and
  // a reader who only wants today still reads it first.
  if (cum) {
    msg += "\n" + cumulativeLines(cum.allRows, { reported: cum.reported });
    msg += equityGuardLine(cum.stateFile);
  }
  return msg;
}

// strategy_lab.json's changelog holds two entry shapes: combo tier changes
// (comboKey/oldTier/newTier/oldMultiplier/newMultiplier) and the older
// global-parameter entries (param/oldValue/newValue) from the tuner retired
// on 2026-09-02. Rendering everything with the parameter fields printed
// "undefined: undefined → undefined" for the first combo entry that ever
// fired — the combo path had existed for a while but had never produced an
// entry, so the mismatch stayed hidden.
function formatLabChange(c) {
  const reason = c.reason ? `  السبب: ${c.reason}\n` : "";

  if (c.type === "combo_tier_change") {
    const stats = [
      c.sampleSize != null ? `${c.sampleSize} صفقة` : null,
      c.winRate != null ? `WR ${c.winRate}%` : null,
      c.netPnl != null ? `صافي $${c.netPnl}` : null,
      c.avgPnlPct != null ? `متوسط ${c.avgPnlPct}%${c.se != null ? ` ± ${c.se}pp` : ""}` : null,
    ].filter(Boolean).join(" | ");
    return `- <b>${c.comboKey}</b>: ${c.oldTier ?? "أول تصنيف"} → ${c.newTier} `
      + `(الحجم ×${c.oldMultiplier} → ×${c.newMultiplier})\n`
      + (stats ? `  العيّنة: ${stats}\n` : "")
      + reason;
  }

  if (c.param !== undefined) {
    return `- <b>${c.param}</b>: ${c.oldValue} → ${c.newValue}\n` + reason;
  }

  // Any future entry type: show what it is and let the reason explain it,
  // rather than printing undefined fields.
  return `- <b>${c.type || "تعديل"}</b>\n` + reason;
}

function buildLabChangesSection(strategy, today) {
  const todayChanges = (strategy.changelog || []).filter(c => c.date === today);
  if (!todayChanges.length) return `\n<b>🧪 تعديلات LAB اليوم:</b> لا تعديل اليوم.\n`;
  let msg = `\n<b>🧪 تعديلات LAB اليوم (تلقائية — مُوافَق عليها مسبقاً):</b>\n`;
  for (const c of todayChanges) msg += formatLabChange(c);
  return msg;
}

// Equity of the WVAD account (the original ALPACA_KEY pair) — used
// only to express that bot's net PnL as a share of the account.
// Never fails the report: on any error the percentage line is simply
// dropped, leaving the section exactly as it would have been.
async function wvadPortfolioValue() {
  const key = process.env.ALPACA_KEY, secret = process.env.ALPACA_SECRET;
  if (!key || !secret) return 0;
  try {
    const res = await fetch("https://paper-api.alpaca.markets/v2/account", {
      headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret },
    });
    const d = await res.json();
    return parseFloat(d.portfolio_value) || 0;
  } catch (e) { console.error("[daily_report] wvad account fetch failed:", e.message); return 0; }
}

(async () => {
  const rs = loadReportState();
  const labState = readJSON("state_lab.json", {});
  const wvadState = readJSON("state_wvad.json", {});
  // LAB stays the primary clock (unchanged); the other two are
  // fallbacks so the report still fires on a day only they traded.
  const today = labState._lastDay || readJSON("state_v21.json", {})._lastDay || wvadState._lastDay;

  if (!today) {
    console.log("[daily_report] no trading day recorded in any state file — skipping");
    return;
  }

  if (rs.lastSentDay === today) {
    console.log(`[daily_report] already sent for ${today} — skipping`);
    return;
  }

  const v21Outcomes = readJSONL("outcomes_v21.jsonl");
  const v21Today = v21Outcomes.filter(r => r.day === today);
  const v21State = readJSON("state_v21.json", {});
  const v21Active = Object.keys(v21State).filter(k => !k.startsWith("_") && k !== "range" && v21State[k]?.active);

  const labOutcomes = readJSONL("outcomes_lab.jsonl");
  const labToday = labOutcomes.filter(r => r.day === today);
  const labActive = Object.keys(labState).filter(k => !k.startsWith("_") && labState[k]?.active);
  const strategy = readJSON("strategy_lab.json", { params: {}, changelog: [] });

  const wvadOutcomes = readJSONL("outcomes_wvad.jsonl");
  const wvadToday = wvadOutcomes.filter(r => r.day === today);
  const wvadActive = Object.keys(wvadState).filter(k => !k.startsWith("_") && wvadState[k]?.active);

  const hasData = v21Today.length > 0 || labToday.length > 0 || wvadToday.length > 0;
  if (!hasData) {
    console.log(`[daily_report] no trades found for ${today} — skipping to avoid empty report`);
    return;
  }

  let msg = `📊 <b>التقرير اليومي — ${today}</b>\n`;
  msg += buildBotSection("v21 ORB", v21Today, v21Active, 0,
    { allRows: v21Outcomes, stateFile: "state_v21.json" });
  msg += `\n💡 <b>اقتراح تحسين v21 — للمراجعة فقط، لا يُنفَّذ إلا بموافقة المستخدم و Claude معاً:</b>\n${suggestV21Improvement(v21Today, v21Outcomes)}\n`;
  msg += buildBotSection("LAB", labToday, labActive, 0,
    { allRows: labOutcomes, stateFile: "state_lab.json" });
  msg += buildLabChangesSection(strategy, today);
  // WVAD carries no pnlAtFill on any row, so its cumulative figures are
  // reported-pnl only and are labelled as such.
  msg += buildBotSection("WVAD (SPY/QQQ)", wvadToday, wvadActive, await wvadPortfolioValue(),
    { allRows: wvadOutcomes, stateFile: "state_wvad.json", reported: true });

  // Strategy B shadow, last so that it is the part that gives way if the
  // message is near Telegram's limit. Its own try/catch means a broken or
  // missing shadow log costs this section and nothing else.
  msg += buildShadowBSection(msg, chicagoDay() || today);

  const result = await tg(msg);
  if (result && result.ok) {
    console.log("[daily_report] sent successfully.");
    rs.lastSentDay = today;
    saveReportState(rs);
  } else {
    console.error("[daily_report] send failed, will retry next cycle:", JSON.stringify(result));
  }
})();
