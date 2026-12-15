// ═══════════════════════════════════════════════════════════════════════
// GOLD SNIPER ENGINE — Consolidated Signal Engine + Alert Delivery
// ═══════════════════════════════════════════════════════════════════════
// ONE Edge Function that:
//   1. Fetches XAUUSD spot price + EMA/ATR/RSI from TradingView (one HTTP call)
//   2. Runs EMA 9/21 crossover signal engine across 6 timeframes
//   3. Sets SL (2x ATR) and 3 TPs (2x, 4x, 6x ATR)
//   4. Checks TP/SL hits on each tick
//   5. Sends WhatsApp alerts directly (Meta API + Blueticks fallback)
//   6. Saves state + alerts + execution logs to Supabase
//   7. Idempotency: no duplicate alerts for same timeframe/cycle/type
//
// Triggered by pg_cron every minute. NO Base44 dependencies. NO Yahoo Finance.
// ═══════════════════════════════════════════════════════════════════════

// ── Constants ──
const ATR_SL_MULT = 2;          // SL = 2x ATR (default for 15M+)
const RR = [1, 2, 3];           // TP1=1R(2xATR) TP2=2R(4xATR) TP3=3R(6xATR) (default for 15M+)

// ── 1M/5M overrides: tighter TP1, wider SL, better win rate ──
// Problem: 1M WR=33%, 5M WR=40% — TP1=SL distance means noise hits SL first
// Fix: TP1 closer (1.5xATR), SL wider (2.5xATR) → TP1 is 0.6x SL distance
const TF_SL_MULT: Record<string, number> = {
  '1M': 2.5, '5M': 2.5,                          // 1M raised 2.0→2.5 (2026-09-26): 85 SL hits = -504 pips, noise was reaching 2xATR
  '15M': 2, '30M': 2, '1H': 2, '4H': 2,          // unchanged
};
const TF_RR: Record<string, number[]> = {
  '1M':  [0.3, 0.8, 1.4],    // RR restructure 2026-10-02 (post-v47 data, 32 trades): TP1=0.75xATR
                             // (closer target = higher hit rate, WR 68.8%→~80%); TP2=2.0xATR and
                             // TP3=3.5xATR — at the old 3.0/5.0 levels ZERO trades ever reached
                             // TP2, so winners always stalled at TP1+BE while SLs averaged -6.15
                             // vs +2.48 avg win. Reachable runners now capture more pips.
  '5M':  [0.5, 1.0, 1.6],    // RR restructure 2026-10-08 (26 trades): TP1 1.875->1.25xATR — 13/26
                             // straight-to-SL losses (-148 pips) never got BE protection; closer TP1
                             // banks wins earlier. TP2 3.75->2.5xATR (was reached 6x, avg +15.6),
                             // TP3 6.25->4.0xATR.
  '15M': [0.5, 1.0, 1.75],   // RR restructure 2026-10-08 (29 trades): WR 27.6%, -225 pips. Old
                             // TP1=2xATR = exact SL distance (coin-flip geometry, losing 72% of
                             // flips); TP2=4xATR reached once in 29. TP1 now 1.0xATR (half of SL
                             // distance = high hit rate + early BE), TP2 2.0xATR, TP3 3.5xATR.
  '30M': [1, 2, 3],
  '1H':  [1, 2, 3],
  '4H':  [0.5, 1.0, 1.75],  // RR restructure 2026-10-14 (13 trades all-time): WR 23.1%, -216 pips.
                             // Old TP1=2xATR = exact SL distance (coin-flip geometry, same disease as
                             // 15M pre-fix); 7 straight-to-SL losses avg -72 each. TP1 now 1.0xATR
                             // (half SL distance), TP2 2.0xATR, TP3 3.5xATR — winners here run big
                             // (+154, +226) so runners keep room.
};

// ── Min ATR filter: skip trades when volatility too low ──
const MIN_ATR: Record<string, number> = {
  '1M': 2.0,    // below 2.0 ATR = too tight, noise will hit SL (raised for quality)
  '5M': 2.0,
  '15M': 0, '30M': 0, '1H': 0, '4H': 0,  // no filter for higher TFs
};

// ── ATR chop band: skip entries when volatility is in the whipsaw zone ──
// 5M data (101 trades): ATR 6-10 = 25 trades, 28% WR, net -100 pips (dead zone).
// ATR 2-6 = 49% WR (+200 pips); ATR 10+ = strong trend days (+127 pips).
const ATR_CHOP_BAND: Record<string, [number, number]> = {
  '5M': [6.0, 10.0],
  // 1M: everything above 6 is news-spike chaos — 10 trades, 3W, -63 pips
  '1M': [6.0, 99999.0],
  // 15M: ATR 8-10 = whipsaw zone — 22 trades, 27% WR, -33 pips
  // (ATR 6-8 profitable, 10+ strong-trend days profitable)
  '15M': [8.0, 10.0],
  // 30M: ATR 12-14 = dead zone — 16 trades, 19% WR, -28 pips
  // (ATR 10-12 and 14+ both profitable)
  '30M': [12.0, 14.0],
  // 1H: ATR 14-18 = dead zone — 18 trades, 28% WR, -49 pips
  // (ATR 19.9+ strong-trend days: 12 trades, 7W, +377 pips)
  '1H': [14.0, 18.0],
};
const inChopBand = (tf: string, atr: number): boolean => {
  const band = ATR_CHOP_BAND[tf];
  return band ? (atr > band[0] && atr <= band[1]) : false;
};
const TICKS = 3;                // 3 ticks per run
const TICK_MS = 10000;          // 10s between ticks
const TV_SYMBOL = 'OANDA:XAUUSD';

const TFS = [
  { l: '1M', tv: '1' },
  { l: '5M', tv: '5' },
  { l: '15M', tv: '15' },
  { l: '30M', tv: '30' },
  { l: '1H', tv: '60' },
  { l: '4H', tv: '240' },
];

// ── Whipsaw filter: minimum time between signal flips per timeframe ──
const FLIP_COOLDOWN_MS: Record<string, number> = {
  '1M':  5 * 60 * 1000,
  '5M':  5 * 60 * 1000,
  '15M': 10 * 60 * 1000,
  '30M': 15 * 60 * 1000,
  '1H':  30 * 60 * 1000,
  '4H':  60 * 60 * 1000,
};

// ── Session-based trading: only take new entries during active sessions ──
// Times in IST (Asia/Kolkata, UTC+5:30)
// London session: 12:30 - 21:00 IST
// New York session: 17:00 - 01:30 IST (next day)
// Overlap (best liquidity): 17:00 - 21:00 IST
// Asian session: 05:30 - 12:30 IST — SKIP for lower timeframes (choppy)
const SESSIONS = {
  london:   { startH: 12, startM: 30, endH: 21, endM: 0 },
  newyork:  { startH: 17, startM: 0,  endH: 25, endM: 30 }, // 25:30 = 01:30 next day
};

// Timeframes that require session filtering (lower TFs are choppy in Asian session)
const SESSION_FILTERED_TFS = ['1M', '5M'];

// ── DXY override threshold ──
// Gold can decouple from the dollar (e.g. rallies WITH DXY strength).
// When 5+/6 timeframes align on a direction, multi-TF confluence is a
// stronger signal than the DXY inverse-correlation assumption, so the
// DXY veto is overridden. With a mixed board, DXY still vetoes hard.
const DXY_OVERRIDE_CONFLUENCE = 5;

// ── RSI block bands (data-driven, gate_ctx cohorts Oct 1 - Dec 15, n=1,279) ──
// Negative in at least 2 of 3 months on every band below.
// 15M RSI 55-65: -225 pips over 68 trades (47.1% WR) — the 15M's single biggest leak.
// 1H  RSI >=60: -166 pips (Oct -101, Nov +36, Dec -101).
// 4H  RSI >=55: -362 pips over 9 trades (negative all 3 months: -83/-233/-45).
// NOTE: 15M RSI >=65 is +303 pips (69% WR) — only the 55-65 band loses, so keep 65+.
const RSI_BLOCK_BANDS: Record<string, [number, number][]> = {
  '15M': [[55, 65]],
  '1H':  [[60, 100]],
  '4H':  [[55, 100]],
};

function rsiBlocked(l: string, rsi: number | null): boolean {
  if (rsi == null) return false;
  const bands = RSI_BLOCK_BANDS[l];
  if (!bands) return false;
  return bands.some(([lo, hi]) => rsi >= lo && rsi < hi);
}

function isSessionActive(tf: string, date: Date): boolean {
  // Convert to IST (UTC+5:30)
  const istOffset = 5.5 * 60 * 60 * 1000;
  const ist = new Date(date.getTime() + istOffset - date.getTimezoneOffset() * 60000);
  // Get IST hours as decimal (0-24)
  const istHours = ist.getUTCHours() + ist.getUTCMinutes() / 60;

  // ── Per-TF toxic hour blocks (data-driven, see trade_history analysis) ──
  // Applied BEFORE the session gate so they cover non-session-filtered TFs too.
  // 18:00-18:59 IST = 8:30 ET US data releases — worst hour on nearly every TF:
  // 5M -65.8 (5W/9L), 15M -92.7 (1W/9L), 30M -130.1 (2W/11L), 1H -13 (1W/3, included)
  if ((tf === '5M' || tf === '15M' || tf === '30M' || tf === '1H') && istHours >= 18.0 && istHours < 19.0) return false;
  // 1M: 00:00-00:59 dead NY liquidity (1W/9L, -70) + 20:00-20:59 post-NY chop (6W/19L, -42)
  // 1M adds 12:00-12:59 IST (London open chop): -28.5 pips over 15 trades, negative all 3 months.
  if (tf === '1M' && ((istHours >= 0.0 && istHours < 1.0) || (istHours >= 12.0 && istHours < 13.0) || (istHours >= 20.0 && istHours < 21.0))) return false;
  // 15M: Asian dead liquidity extended 2026-12-16 — 00:00-05:59 and 07:00-07:59.
  // gate_ctx cohorts: hours 3-5 & 7 = -212 pips over 102 trades (negative 2 of 3 months,
  // Dec -181). Hour 06:00 is strongly POSITIVE (+224, 80.6% WR) so it stays open.
  if (tf === '15M' && (istHours < 6.0 || (istHours >= 7.0 && istHours < 8.0))) return false;

  if (!SESSION_FILTERED_TFS.includes(tf)) return true; // Higher TFs trade all sessions
  const inLondon = istHours >= 12.5 && istHours < 21.0;
  const inNY = istHours >= 17.0 || istHours < 1.5; // NY extends past midnight
  return inLondon || inNY;
}

// ── Smart entry: limit order at slight pullback instead of market price ──
const SMART_ENTRY_PULLBACK_ATR = 0.3; // Default: 0.3x ATR pullback
const TF_PULLBACK_ATR: Record<string, number> = {
  '1M': 0.15,   // tighter pullback — 1M moves fast, smaller pullback = more fills
  '5M': 0.25,
  '15M': 0.3, '30M': 0.3, '1H': 0.3, '4H': 0.3,
};
const SMART_ENTRY_TIMEOUT_MS: Record<string, number> = {
  '1M':  5 * 60 * 1000,   // 5 min to fill
  '5M':  5 * 60 * 1000,   // 5 min
  '15M': 10 * 60 * 1000,  // 10 min
  '30M': 15 * 60 * 1000,  // 15 min
  '1H':  30 * 60 * 1000,  // 30 min
  '4H':  60 * 60 * 1000,  // 60 min
};

// Cooldown after all TPs hit before starting next trade (prevents choppy entries)
const ALLTP_COOLDOWN_MS: Record<string, number> = {
  '1M':  2 * 60 * 1000,   // 2 min
  '5M':  3 * 60 * 1000,   // 3 min
  '15M': 5 * 60 * 1000,   // 5 min
  '30M': 10 * 60 * 1000,  // 10 min
  '1H':  15 * 60 * 1000,  // 15 min
  '4H':  30 * 60 * 1000,  // 30 min
};

// Min EMA spread as % of ATR — prevents entering when EMAs are barely crossed
const MIN_EMA_SPREAD_ATR_PCT: Record<string, number> = {
  '1M':  0.12,  // 12% of ATR — tighter to prevent choppy 1M entries
  '5M':  0.08,  // 8% of ATR
  '15M': 0.10,  // 10% of ATR
  '30M': 0.12,  // 12% of ATR
  '1H':  0.15,  // 15% of ATR
  '4H':  0.15,  // 15% of ATR
};

const TV_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Origin': 'https://www.tradingview.com',
};

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// ── Environment Variables ──
const SUPA_URL = Deno.env.get('SUPABASE_URL')!;
const SUPA_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const TWELVEDATA_KEY = Deno.env.get('TWELVEDATA_API_KEY') || '';
const META_TOKEN = Deno.env.get('META_WHATSAPP_TOKEN') || '';
const META_PHONE_ID = Deno.env.get('META_WHATSAPP_PHONE_ID') || '';
const META_API_VERSION = Deno.env.get('META_WHATSAPP_API_VERSION') || 'v18.0';
const FALLBACK_RECIPIENTS = Deno.env.get('WHATSAPP_RECIPIENTS') || '';
const BLUETICKS_KEY = Deno.env.get('BLUETICKS_API_KEY') || '';
const BLUETICKS_PHONES = (Deno.env.get('BLUETICKS_PHONES') || '').split(',').map(s => s.trim()).filter(Boolean);

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ═══════════════════════════════════════════════════════════════════════
// TRADING LOGIC
// ═══════════════════════════════════════════════════════════════════════

function hit(p: number, t: number, d: string) { return d === 'long' ? p >= t : p <= t; }
function isSLHit(p: number, s: number, d: string) { return d === 'long' ? p <= s : p >= s; }

function ns() {
  return {
    entry: 0, sl: 0, originalSl: 0, tp1: 0, tp2: 0, tp3: 0, atr: 0, dir: 'long',
    tp1Hit: false, tp2Hit: false, tp3Hit: false,
    slMovedToBE: false, slMovedToTP1: false, slMovedToTP2: false,
    slHit: false, allDone: false, allDoneTime: null as string | null, cycle: 0, lastSignal: null,
    prevEma9: null as number | null, prevEma21: null as number | null,
    lastFlipTime: null as string | null,
    aiConfirmed: false, aiReason: 'no_ai_data',
    entryTime: null as string | null,
    pendingEntry: 0, pendingDir: 'long', pendingTime: null as string | null,
    pendingAtr: 0, pendingCycle: 0,
    smartEntry: false,
    flipExitConfirmCount: 0,
    dayHiAtEntry: 0, dayLoAtEntry: 0,
  };
}

function setLevels(s: any, a: number, l: string) {
  const slMult = TF_SL_MULT[l] || ATR_SL_MULT;
  const rr = TF_RR[l] || RR;
  const r = a * slMult;
  s.sl = s.dir === 'long' ? s.entry - r : s.entry + r;
  s.originalSl = s.sl;
  s.tp1 = s.dir === 'long' ? s.entry + r * rr[0] : s.entry - r * rr[0];
  s.tp2 = s.dir === 'long' ? s.entry + r * rr[1] : s.entry - r * rr[1];
  s.tp3 = s.dir === 'long' ? s.entry + r * rr[2] : s.entry - r * rr[2];
}

function chkTick(px: number, s: any, l: string, prev: any, al: any[], dHi: number = 0, dLo: number = 0) {
  if (s.allDone || s.slHit || s.entry === 0) return;
  const dir = s.dir === 'long' ? 'buy' : 'sell';

  // ── Intraminute touch detection via daily-bar extremes ──
  // TP/SL levels are computed from the TV scanner (OANDA:XAUUSD), but the engine
  // only samples the price a few times per minute — a spike that touches a level
  // between samples was missed entirely. The scanner's DAILY high/low (same feed
  // the levels come from) sees every tick of the day, so any extreme beyond a
  // level counts as a touch.
  // Guard: for trades opened in the CURRENT daily bar (UTC-anchored, rolls
  // 05:30 IST), compare against the day high/low snapshot taken at entry so
  // PRE-entry extremes are never counted as touches. Trades opened in an
  // earlier bar: the whole current bar is post-entry, no guard needed.
  const barStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  const sameBar = !s.entryTime || new Date(s.entryTime).getTime() >= barStart;
  // Trades opened in an earlier bar: the whole current bar is post-entry → permissive.
  // Trades opened in the CURRENT bar WITH an entry-time snapshot: guard = snapshot.
  // Trades opened in the current bar WITHOUT a snapshot (opened before this
  // feature deployed): the bar extremes can't be attributed to post-entry
  // price action → block extreme-based detection entirely (sampled px only).
  const hasSnap = parseFloat(s.dayHiAtEntry) > 0 && parseFloat(s.dayLoAtEntry) > 0;
  const hiGuard = !sameBar ? -1 : (hasSnap ? parseFloat(s.dayHiAtEntry) : Infinity);
  const loGuard = !sameBar ? Infinity : (hasSnap ? parseFloat(s.dayLoAtEntry) : -Infinity);
  const long = s.dir === 'long';
  // Level touched by ANY observed price this bar (sampled close or bar extreme)
  const tpTouched = (lvl: number) => long
    ? (px >= lvl || (dHi > 0 && dHi >= lvl && dHi > hiGuard))
    : (px <= lvl || (dLo > 0 && dLo <= lvl && dLo < loGuard));
  if (long ? (px <= s.sl || (dLo > 0 && dLo <= s.sl && dLo < loGuard))
           : (px >= s.sl || (dHi > 0 && dHi >= s.sl && dHi > hiGuard))) {
    // Don't record SL alert if TP1 was already hit — it's a winning trade
    if (!s.tp1Hit && !prev.slHit) al.push({ type: 'sl', timeframe: l, sl: s.sl, entry: s.entry, direction: dir, cycle: s.cycle, price: px, sent: false });
    s.slHit = true;
    return;
  }

  // TP1 hit → move SL to entry (breakeven)
  if (!s.tp1Hit && tpTouched(s.tp1)) {
    s.tp1Hit = true;
    s.sl = s.entry; // Move SL to entry price (breakeven)
    s.slMovedToBE = true;
    if (!prev.tp1) al.push({ type: 'tp', timeframe: l, tp_num: 1, tp_price: s.tp1, entry: s.entry, direction: dir, sl: s.sl, sl_moved: 'breakeven', cycle: s.cycle, price: px, progress: 1, sent: false });
  }
  // TP2 hit → move SL to TP1 price
  if (s.tp1Hit && !s.tp2Hit && tpTouched(s.tp2)) {
    s.tp2Hit = true;
    s.sl = s.tp1; // Move SL to TP1 price (lock in TP1 profit)
    s.slMovedToTP1 = true;
    if (!prev.tp2) al.push({ type: 'tp', timeframe: l, tp_num: 2, tp_price: s.tp2, entry: s.entry, direction: dir, sl: s.sl, sl_moved: 'tp1', cycle: s.cycle, price: px, progress: 2, sent: false });
  }
  if (s.tp2Hit && !s.tp3Hit && tpTouched(s.tp3)) {
    s.tp3Hit = true;
    // TP3 hit = target achieved — no SL move needed, trade closes at TP3
    if (!prev.tp3) al.push({ type: 'tp', timeframe: l, tp_num: 3, tp_price: s.tp3, entry: s.entry, direction: dir, sl: s.sl, cycle: s.cycle, price: px, progress: 3, sent: false });
  }
  if (s.tp1Hit && s.tp2Hit && s.tp3Hit) {
    if (!prev.allDone) { s.allDone = true; s.allDoneTime = new Date().toISOString(); al.push({ type: 'alldone', timeframe: l, entry: s.entry, direction: dir, sl: s.sl, cycle: s.cycle, price: px, sent: false }); }
  }
}

// ═══════════════════════════════════════════════════════════════════════
// DATA FETCHING
// ═══════════════════════════════════════════════════════════════════════

async function fetchTVIndicators(): Promise<Record<string, any>> {
  const fields: string[] = [];
  for (const tf of TFS) {
    fields.push(`EMA9|${tf.tv}`, `EMA21|${tf.tv}`, `ATR|${tf.tv}`, `close|${tf.tv}`, `RSI|${tf.tv}`);
  }
  fields.push('EMA9', 'EMA21', 'ATR', 'RSI', 'close', 'open', 'high', 'low', 'change', 'change_abs');
  const url = `https://scanner.tradingview.com/symbol?symbol=${encodeURIComponent(TV_SYMBOL)}&fields=${fields.join(',')}`;
  const resp = await fetch(url, { headers: TV_HEADERS });
  if (!resp.ok) throw new Error(`TV scanner HTTP ${resp.status}`);
  return await resp.json();
}

// ── DXY (US Dollar Index) fetch for signal confirmation ──
// Inverse correlation: DXY bullish → gold bearish, DXY bearish → gold bullish
// Uses 1H + 4H EMAs for macro trend direction
const DXY_SYMBOL = 'TVC:DXY';

async function fetchDXYIndicators(): Promise<{ dxyBullish: boolean | null; dxy1h: any; dxy4h: any; dxyPrice: number | null }> {
  try {
    const fields = ['EMA9|60', 'EMA21|60', 'close|60', 'EMA9|240', 'EMA21|240', 'close|240'];
    const url = `https://scanner.tradingview.com/symbol?symbol=${encodeURIComponent(DXY_SYMBOL)}&fields=${fields.join(',')}`;
    const resp = await fetch(url, { headers: TV_HEADERS });
    if (!resp.ok) throw new Error(`DXY scanner HTTP ${resp.status}`);
    const d = await resp.json();

    const e9_1h = parseFloat(d['EMA9|60']);
    const e21_1h = parseFloat(d['EMA21|60']);
    const e9_4h = parseFloat(d['EMA9|240']);
    const e21_4h = parseFloat(d['EMA21|240']);
    const price = parseFloat(d['close|60'] || d['close|240']);

    if (isNaN(e9_1h) || isNaN(e21_1h)) throw new Error('DXY 1H EMAs missing');

    // DXY bullish if EMA9 > EMA21 on 1H (primary) — 4H as secondary confirmation
    const dxy1hBullish = e9_1h > e21_1h;
    const dxy4hBullish = !isNaN(e9_4h) && !isNaN(e21_4h) ? e9_4h > e21_4h : null;

    // ── Neutral-zone guard ──
    // When the 1H EMAs are effectively pinned together the 1H "trend" is
    // noise-level — vetoing gold entries off it blocks signals for no reason.
    // Threshold: spread < 0.05% of price = no macro signal on 1H.
    // In that case fall back to 4H if IT has a real trend (same threshold);
    // if both are neutral, return null (treated as "no DXY confirmation",
    // the same as a failed fetch — the entry gates pass).
    const NEUTRAL_PCT = 0.0005;
    const spread1h = Math.abs(e9_1h - e21_1h);
    const spread4h = !isNaN(e9_4h) && !isNaN(e21_4h) ? Math.abs(e9_4h - e21_4h) : 0;
    const neutral1h = spread1h < e21_1h * NEUTRAL_PCT;
    let dxyBullish: boolean | null;
    if (!neutral1h) {
      // 1H has a real trend — it wins (both agree = strong signal; disagree = 1H leads)
      dxyBullish = dxy1hBullish;
    } else if (dxy4hBullish !== null && spread4h >= e21_4h * NEUTRAL_PCT) {
      // 1H neutral but 4H trending — use the 4H verdict
      dxyBullish = dxy4hBullish;
    } else {
      // Both neutral — no DXY verdict, don't let noise veto entries
      dxyBullish = null;
    }

    console.log(`DXY: 1H=${dxy1hBullish ? 'bullish' : 'bearish'} (spread=${spread1h.toFixed(3)}${neutral1h ? ' NEUTRAL' : ''}) 4H=${dxy4hBullish === null ? 'N/A' : dxy4hBullish ? 'bullish' : 'bearish'} (spread=${spread4h.toFixed(3)}) → macro=${dxyBullish === null ? 'NEUTRAL' : dxyBullish ? 'bullish' : 'bearish'} price=${price?.toFixed(2) || 'N/A'}`);

    return {
      dxyBullish,
      dxy1h: { e9: e9_1h, e21: e21_1h, bullish: dxy1hBullish, price: price || null },
      dxy4h: { e9: e9_4h || null, e21: e21_4h || null, bullish: dxy4hBullish },
      dxyPrice: price || null
    };
  } catch (e) {
    console.error(`DXY fetch failed: ${(e as Error).message}`);
    return { dxyBullish: null, dxy1h: null, dxy4h: null, dxyPrice: null };
  }
}

// ── Multi-Timeframe Confluence Score ──
// Counts how many TFs agree with the signal direction (bullish/bearish)
// Score 0-6: 0 = no agreement, 6 = all TFs aligned
// Minimum score required for entry (configurable per TF)
const MIN_CONFLUENCE: Record<string, number> = {
  '1M': 3,   // Need 3+ TFs aligned (half of 6)
  '5M': 3,   // Need 3+ TFs aligned
  '15M': 2,  // Need 2+ TFs aligned (less strict for higher TFs)
  '30M': 2,
  '1H': 4,   // Raised 2026-10-01: strong-signal requirement. 1H trades last
             // hours; only enter on a 4+/6 aligned board. Historical 1H
             // losses came from weak-alignment entries (longs 20% WR).
  '4H': 3,   // Raised 2026-10-14: old bar of 2/6 = 4H + just one other TF aligned = weak
             // entries; 7 of 13 all-time losses went straight to full SL. 4H cycles last
             // days — only enter on a 3+/6 aligned board (provisional, no scorecard data yet).
};

function computeConfluence(tvData: Record<string, any>, signalDir: 'long' | 'short'): { score: number; aligned: string[]; against: string[] } {
  const aligned: string[] = [];
  const against: string[] = [];
  for (const tf of TFS) {
    const e9 = parseFloat(tvData[`EMA9|${tf.tv}`]);
    const e21 = parseFloat(tvData[`EMA21|${tf.tv}`]);
    if (isNaN(e9) || isNaN(e21)) continue;
    const tfBullish = e9 > e21;
    const agrees = (signalDir === 'long' && tfBullish) || (signalDir === 'short' && !tfBullish);
    if (agrees) aligned.push(tf.l);
    else against.push(tf.l);
  }
  return { score: aligned.length, aligned, against };
}

// ── News Event Blackout ──
// Blocks new entries within ±30 min of high-impact US economic events
// Uses Finnhub economic calendar API
const NEWS_BLACKOUT_MINUTES = 30; // ±30 min around event
const HIGH_IMPACT_INDICATORS = [
  'CPI', 'Core CPI', 'Initial Jobless Claims', 'Non Farm Payroll', 'Core PCE',
  'FOMC', 'Fed Rate Decision', 'GDP', 'PPI', 'Retail Sales',
  'ISM Manufacturing PMI', 'ISM Services PMI', 'Consumer Confidence',
  'Durable Goods Orders', 'Housing Starts', 'Unemployment Rate'
];

// ── Streak Circuit Breaker ──
// After MAX_CONSECUTIVE_LOSSES in a row on a single TF, auto-pause it for COOLDOWN_MS
// Prevents cascading losses when market conditions are adversarial for that TF
const MAX_CONSECUTIVE_LOSSES = 3;
const STREAK_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour pause

function isStreakPaused(l: string, states: any): { paused: boolean; losses: number; remainingMs: number } {
  const s = states[l] || {};
  const streak = s.__lossStreak || 0;
  if (streak < MAX_CONSECUTIVE_LOSSES) return { paused: false, losses: streak, remainingMs: 0 };
  const pauseTime = s.__streakPauseTime ? new Date(s.__streakPauseTime).getTime() : 0;
  const elapsed = Date.now() - pauseTime;
  if (elapsed >= STREAK_COOLDOWN_MS) {
    // Cooldown over — reset streak
    s.__lossStreak = 0;
    s.__streakPauseTime = null;
    return { paused: false, losses: 0, remainingMs: 0 };
  }
  return { paused: true, losses: streak, remainingMs: STREAK_COOLDOWN_MS - elapsed };
}

async function fetchNewsBlackout(): Promise<{ blackout: boolean; event: string; minutes: number | null }> {
  const FINNHUB_KEY = Deno.env.get('FINNHUB_API_KEY') || '';
  if (!FINNHUB_KEY) return { blackout: false, event: '', minutes: null };

  try {
    const now = new Date();
    const from = new Date(now.getTime() - 60 * 60 * 1000).toISOString().split('T')[0];
    const to = new Date(now.getTime() + 60 * 60 * 1000).toISOString().split('T')[0];

    const url = `https://finnhub.io/api/v1/calendar/economic?from=${from}&to=${to}&token=${FINNHUB_KEY}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error(`Finnhub HTTP ${r.status}`);
    const data = await r.json();

    const events = data?.economicCalendar || data?.events || [];
    if (!Array.isArray(events) || events.length === 0) {
      return { blackout: false, event: '', minutes: null };
    }

    // Check each event for high impact within the blackout window
    for (const ev of events) {
      const name = ev?.name || ev?.event || ev?.indicator || '';
      const impact = ev?.impact || ev?.country || '';
      const country = ev?.country || ev?.actual?.country || 'US';
      // Only check US events
      if (country !== 'US' && country !== 'United States') continue;

      const isHighImpact = HIGH_IMPACT_INDICATORS.some(h => name.toLowerCase().includes(h.toLowerCase()));
      if (!isHighImpact) continue;

      const evTime = ev?.time ? new Date(`${from}T${ev.time}Z`) : null;
      if (!evTime) continue;

      const diffMin = (evTime.getTime() - now.getTime()) / 60000;
      if (Math.abs(diffMin) <= NEWS_BLACKOUT_MINUTES) {
        console.log(`NEWS BLACKOUT: ${name} at ${ev.time} UTC (${diffMin > 0 ? 'in' : 'was'} ${Math.abs(diffMin).toFixed(0)} min)`);
        return { blackout: true, event: name, minutes: Math.round(diffMin) };
      }
    }
    return { blackout: false, event: '', minutes: null };
  } catch (e) {
    console.error(`News blackout check failed: ${(e as Error).message}`);
    return { blackout: false, event: '', minutes: null };
  }
}

async function fetchLivePrice(): Promise<number | null> {
  // Source 1: livepriceofgold.com HTML scrape (free, no key, no limit)
  try {
    const r = await fetch('https://livepriceofgold.com/', { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (r.ok) {
      const html = await r.text();
      const m = html.match(/data-price="XAUUSD"[^>]*>([^<]+)/) || html.match(/bold\.\s*price[^>]*>\s*\$?([\d,]+\.\d+)/i) || html.match(/>([\d,]+\.\d{2})</);
      if (m) {
        const px = parseFloat(m[1].trim().replace(/,/g, ''));
        if (px > 0) return px;
      }
    }
  } catch { /* fall through */ }

  // Source 2: gold-api.com (free, no key, no limit)
  try {
    const r = await fetch('https://api.gold-api.com/price/XAU', { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (r.ok) {
      const d = await r.json();
      const px = parseFloat(d?.price);
      if (px > 0) return px;
    }
  } catch { /* fall through */ }

  // Source 3: TwelveData API (limited 800/day — last resort only)
  try {
    const r = await fetch(`https://api.twelvedata.com/price?symbol=XAU/USD&apikey=${TWELVEDATA_KEY}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (r.ok) {
      const d = await r.json();
      const px = parseFloat(d?.price);
      if (px > 0) return px;
    }
  } catch { /* fall through */ }

  return null;
}

// ═══════════════════════════════════════════════════════════════════════
// AI CANDLE SCANNER INTEGRATION
// ═══════════════════════════════════════════════════════════════════════

async function fetchAIAnalysis(): Promise<Record<string, any>> {
  const map: Record<string, any> = {};
  try {
    const r = await fetch(
      `${SUPA_URL}/rest/v1/ai_candle_analysis?select=timeframe,recommendation,confidence,pattern,pattern_type,rsi,rsi_signal,trend_direction,trend_strength,suggested_entry,suggested_sl,suggested_tp1&order=created_at.desc&limit=12`,
      { headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` } }
    );
    if (r.ok) {
      const rows: any[] = await r.json();
      for (const row of rows) {
        if (!map[row.timeframe]) map[row.timeframe] = row;
      }
    }
  } catch {}
  return map;
}

function aiConfirms(aiData: any, direction: string): { confirmed: boolean; reason: string } {
  if (!aiData || !aiData.recommendation) return { confirmed: true, reason: 'no_ai_data' };
  const rec = aiData.recommendation;
  const isLong = direction === 'long';
  if (isLong && (rec === 'buy' || rec === 'strong_buy' || rec === 'weak_buy'))
    return { confirmed: true, reason: `ai_${rec}` };
  if (!isLong && (rec === 'sell' || rec === 'strong_sell' || rec === 'weak_sell'))
    return { confirmed: true, reason: `ai_${rec}` };
  if (rec === 'neutral')
    return { confirmed: true, reason: 'ai_neutral' };
  return { confirmed: false, reason: `ai_disagrees_${rec}` };
}

// ═══════════════════════════════════════════════════════════════════════
// SUPABASE DATABASE OPERATIONS
// ═══════════════════════════════════════════════════════════════════════

async function supaSelect(table: string, limit = 1) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}?select=*&limit=${limit}`, {
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` }
  });
  return await r.json();
}

async function supaInsert(table: string, data: any) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(data),
  });
  if (!r.ok) {
    const err = await r.text();
    console.error(`Insert ${table} FAILED (${r.status}):`, err.substring(0, 300));
    return null;
  }
  return await r.json();
}

async function supaUpdate(table: string, data: any, id: number) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}?id=eq.${id}`, {
    method: 'PATCH',
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(data),
  });
  if (!r.ok) console.error(`Update ${table} FAILED (${r.status})`);
}

// ── Paginated select: PostgREST caps every response at 1000 rows (db-max-rows),
// so a plain fetch silently truncates once a table passes 1000 rows. That froze
// trade_summary.total_trades at exactly 1000. Page with Range headers instead.
async function supaSelectAll(path: string, pageSize = 1000): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += pageSize) {
    const r = await fetch(`${SUPA_URL}/rest/v1/${path}`, {
      headers: {
        apikey: SUPA_KEY,
        Authorization: `Bearer ${SUPA_KEY}`,
        'Range-Unit': 'items',
        Range: `${from}-${from + pageSize - 1}`,
      },
    });
    if (!r.ok) { console.error(`supaSelectAll ${path} FAILED (${r.status})`); break; }
    const page = await r.json();
    if (!Array.isArray(page) || page.length === 0) break;
    out.push(...page);
    if (page.length < pageSize) break;
  }
  return out;
}



// ── Record closed trade in trade_history table ──
async function recordTradeHistory(s: any, l: string, exitPrice: number, exitReason: string) {
  if (!s.entry || s.entry === 0 || !s.entryTime) return;
  const tpsHit = (s.tp1Hit ? 1 : 0) + (s.tp2Hit ? 1 : 0) + (s.tp3Hit ? 1 : 0);
  const entryTime = new Date(s.entryTime);
  const exitTime = new Date();
  const durationMin = Math.round((exitTime.getTime() - entryTime.getTime()) / 60000);
  
  // Calculate PnL in pips (gold: 1 pip = $0.01, but we'll use $1 = 1 pip for simplicity)
  let pnlPips = 0;
  if (exitReason === 'sl_hit' || exitReason === 'ema_flip' || exitReason === 'tp1_locked' || exitReason === 'tp2_locked') {
    pnlPips = s.dir === 'long' ? exitPrice - s.entry : s.entry - exitPrice;
  } else if (exitReason === 'all_tps_hit') {
    pnlPips = s.dir === 'long' ? s.tp3 - s.entry : s.entry - s.tp3;
  }
  const pnlPercent = s.entry > 0 ? (pnlPips / s.entry) * 100 : 0;

  // Determine exit level: where did the trade close?
  let exitLevel = 'unknown';
  if (exitReason === 'all_tps_hit') {
    exitLevel = 'tp3';
  } else if (exitReason === 'tp1_locked') {
    exitLevel = 'tp1';
  } else if (exitReason === 'tp2_locked') {
    exitLevel = 'tp2';
  } else if (exitReason === 'sl_hit') {
    if (s.slMovedToTP1) exitLevel = 'tp1';
    else if (s.slMovedToBE) exitLevel = 'breakeven';
    else exitLevel = 'original_sl';
  } else if (exitReason === 'ema_flip') {
    if (s.slMovedToTP1) exitLevel = 'tp1';
    else if (s.slMovedToBE) exitLevel = 'breakeven';
    else exitLevel = 'original_sl';
  }
  // Points captured = PnL in price units
  const points = Math.round(pnlPips * 100) / 100;
  
  try {
    await supaInsert('trade_history', {
      timeframe: l,
      cycle: s.cycle,
      direction: s.dir,
      entry_price: s.entry,
      exit_price: exitPrice,
      sl_price: s.sl,
      tp1_price: s.tp1,
      tp2_price: s.tp2,
      tp3_price: s.tp3,
      tp1_hit: s.tp1Hit,
      tp2_hit: s.tp2Hit,
      tp3_hit: s.tp3Hit,
      tps_hit: tpsHit,
      exit_reason: exitReason,
      atr: s.atr || 0,
      ai_confirmed: s.aiConfirmed || false,
      ai_reason: s.aiReason || '',
      entry_time: s.entryTime,
      exit_time: exitTime.toISOString(),
      duration_minutes: durationMin,
      pnl_pips: pnlPips,
      pnl_percent: pnlPercent,
      exit_level: exitLevel,
      sl_at_exit: s.sl,
      points: points,
      smart_entry: s.smartEntry || false,
      gate_ctx: s.gateCtx || null,
    });

    // Update cumulative trade_stats via atomic RPC function
    const isWin = s.tp1Hit || pnlPips > 0;
    const isLoss = !s.tp1Hit && pnlPips < 0;
    const isBE = !s.tp1Hit && pnlPips === 0;
    const isAllTPs = tpsHit === 3;
    try {
      await fetch(`${SUPA_URL}/rest/v1/rpc/update_trade_stats`, {
        method: 'POST',
        headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tf: l, pnl_pips: pnlPips, pnl_pct: pnlPercent,
          is_win: isWin, is_loss: isLoss, is_be: isBE, is_alltp: isAllTPs,
        }),
      });
      console.log(`[${l}] Stats updated: pnl=${pnlPips}pts win=${isWin} allTPs=${isAllTPs}`);
    } catch (e) { console.error(`trade_stats update failed: ${(e as Error).message}`); }

    // Update overall trade_summary (all timeframes combined)
    try {
      await updateTradeSummary();
      console.log(`[${l}] Trade summary updated`);
    } catch (e) { console.error(`trade_summary update failed: ${(e as Error).message}`); }
  } catch (e) { console.error(`trade_history insert failed: ${(e as Error).message}`); }
}

// ── Update overall trade_summary table (all timeframes combined) ──
async function updateTradeSummary() {
  // Get all trades (paginated: table is past 1000 rows, a plain fetch truncates)
  const trades = await supaSelectAll('trade_history?select=id,pnl_pips,pnl_percent,tp1_hit,tp2_hit,tp3_hit,exit_reason,timeframe&order=id.asc');
  if (!trades.length) return;

  // Get all trade_stats for best/worst TF
  const sr = await fetch(`${SUPA_URL}/rest/v1/trade_stats?select=timeframe,total_pips&order=timeframe.asc`, {
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` },
  });
  const stats = sr.ok ? await sr.json() : [];
  const tfPips: Record<string, number> = {};
  for (const s of stats) tfPips[s.timeframe] = parseFloat(s.total_pips) || 0;
  const bestTf = stats.length ? stats.reduce((a: any, b: any) => tfPips[a.timeframe] >= tfPips[b.timeframe] ? a : b).timeframe : null;
  const worstTf = stats.length ? stats.reduce((a: any, b: any) => tfPips[a.timeframe] <= tfPips[b.timeframe] ? a : b).timeframe : null;

  const total = trades.length;
  const wins = trades.filter((t: any) => t.tp1_hit || parseFloat(t.pnl_pips) > 0).length;
  const losses = trades.filter((t: any) => !t.tp1_hit && parseFloat(t.pnl_pips) < 0).length;
  const breakeven = trades.filter((t: any) => !t.tp1_hit && parseFloat(t.pnl_pips) === 0).length;
  const totalPips = trades.reduce((s: number, t: any) => s + parseFloat(t.pnl_pips || 0), 0);
  const totalPnl = trades.reduce((s: number, t: any) => s + parseFloat(t.pnl_percent || 0), 0);
  const tpHits = trades.filter((t: any) => t.tp1_hit).length;
  const slHits = losses;
  const allTpTrades = trades.filter((t: any) => t.exit_reason === 'all_tps_hit').length;
  const bestTrade = Math.max(...trades.map((t: any) => parseFloat(t.pnl_pips || 0)));
  const worstTrade = Math.min(...trades.map((t: any) => parseFloat(t.pnl_pips || 0)));
  const avgTrade = totalPips / total;

  // Upsert: update existing row or insert new
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const existing = await fetch(`${SUPA_URL}/rest/v1/trade_summary?select=id&summary_date=eq.${today}&limit=1`, {
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` },
  });
  const existingData = existing.ok ? await existing.json() : [];

  const summary: any = {
    summary_date: today,
    total_trades: total,
    total_wins: wins,
    total_losses: losses,
    total_breakeven: breakeven,
    total_pips: Math.round(totalPips * 100) / 100,
    total_pnl: Math.round(totalPnl * 10000) / 10000,
    best_trade: Math.round(bestTrade * 100) / 100,
    worst_trade: Math.round(worstTrade * 100) / 100,
    avg_trade: Math.round(avgTrade * 100) / 100,
    overall_win_rate: Math.round((wins / total * 100) * 100) / 100,
    total_tp_hits: tpHits,
    total_sl_hits: slHits,
    all_tp_trades: allTpTrades,
    best_timeframe: bestTf,
    worst_timeframe: worstTf,
    total_points: 0,
    updated_at: new Date().toISOString(),
  };

  if (existingData.length > 0) {
    // Update existing
    await fetch(`${SUPA_URL}/rest/v1/trade_summary?id=eq.${existingData[0].id}`, {
      method: 'PATCH',
      headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(summary),
    });
  } else {
    // Insert new
    await fetch(`${SUPA_URL}/rest/v1/trade_summary`, {
      method: 'POST',
      headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(summary),
    });
  }
}

// ── Idempotency: check if alert already exists for this timeframe/cycle/type ──
async function alertExists(timeframe: string, cycle: number, type: string, tpNum?: number): Promise<boolean> {
  // NOTE: cycle numbers REPEAT across days (they reset when state resets),
  // so dedup MUST be scoped to a recent window — otherwise an old alert from
  // a previous day with the same cycle number silently suppresses today's
  // alert as a "duplicate". Scope: created within the last 24h.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  let url = `${SUPA_URL}/rest/v1/alerts?select=id&timeframe=eq.${timeframe}&cycle=eq.${cycle}&type=eq.${type}&created_at=gte.${since}&limit=1`;
  if (tpNum != null) url += `&tp_num=eq.${tpNum}`;
  const r = await fetch(url, { headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` } });
  if (!r.ok) return false;
  const data = await r.json();
  return Array.isArray(data) && data.length > 0;
}

// ═══════════════════════════════════════════════════════════════════════
// WHATSAPP ALERT DELIVERY
// ═══════════════════════════════════════════════════════════════════════

async function getRecipients(): Promise<string[]> {
  try {
    const r = await fetch(`${SUPA_URL}/rest/v1/whatsapp_recipients?select=phone_number&is_active=eq.true`, {
      headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` }
    });
    if (r.ok) {
      const data = await r.json();
      const phones = (data || []).map((r: any) => r.phone_number).filter(Boolean);
      if (phones.length > 0) return phones;
    }
  } catch {}
  return FALLBACK_RECIPIENTS.split(',').map(s => s.trim()).filter(Boolean);
}

async function sendViaMeta(phone: string, message: string) {
  const res = await fetch(`https://graph.facebook.com/${META_API_VERSION}/${META_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${META_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'text',
      text: { body: message },
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Meta API ${res.status}: ${err.substring(0, 200)}`);
  }
  return await res.json();
}

async function sendViaBlueticks(phone: string, message: string) {
  if (!BLUETICKS_KEY) throw new Error('Blueticks: no API key');
  const chatId = `${phone}@c.us`;
  const res = await fetch(`https://api.blueticks.co/v1/messages/${chatId}`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${BLUETICKS_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'text', text: message }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Blueticks ${res.status}: ${err.substring(0, 200)}`);
  }
  return { ok: true, phone };
}

function formatMessage(alert: any): string {
  const emoji: Record<string, string> = { entry: '🟢', tp: '✅', sl: '🛑', alldone: '🎉', test: '🧪' };
  const icon = emoji[alert.type] || '🔔';
  const tf = alert.timeframe || '?';

  if (alert.type === 'entry') {
    const dir = alert.direction === 'buy' || alert.direction === 'long' ? 'LONG 📈' : 'SHORT 📉';
    const tp = alert.tp || {};
    return `${icon} *GOLD SNIPER — NEW ${tf} SIGNAL*

*Direction:* ${dir}
*Entry:* $${alert.entry?.toFixed(2)}
*SL:* $${alert.sl?.toFixed(2)}
*ATR Cycle:* ${alert.cycle}
_Trailing: TP1→SL to Entry, TP2→SL to TP1_

*Take Profit Levels:*
TP1: $${tp.tp1?.toFixed(2) || '?'} (1R)
TP2: $${tp.tp2?.toFixed(2) || '?'} (2R)
TP3: $${tp.tp3?.toFixed(2) || '?'} (3R)

${tp.aiConfirmed ? `AI: ${tp.aiReason} ${tp.aiPattern ? '(' + tp.aiPattern + ')' : ''}` : ''}
_Gold Sniper Engine_`;
  }

  if (alert.type === 'tp') {
    const slNote = alert.sl_moved === 'breakeven'
      ? '\n*🛡️ SL moved to Entry (Breakeven)*'
      : alert.sl_moved === 'tp1'
      ? `\n*🛡️ SL moved to TP1 ($${alert.sl?.toFixed(2) || '?'})*`
      : '';
    return `${icon} *GOLD SNIPER — TP${alert.tp_num} HIT (${tf})*

*TP${alert.tp_num} Target:* $${alert.tp_price?.toFixed(2)}
*Entry:* $${alert.entry?.toFixed(2)}
*Current Price:* $${alert.price?.toFixed(2)}
*New SL:* $${alert.sl?.toFixed(2)}${slNote}

_Cycle ${alert.cycle} — ${alert.progress}/3 TPs hit_
_Gold Sniper Engine_`;
  }

  if (alert.type === 'sl') {
    const trailingNote = alert.sl === alert.entry ? '\n_📌 SL at Breakeven (TP1 was hit)_' : '';
    return `${icon} *GOLD SNIPER — SL HIT (${tf})*

*SL:* $${alert.sl?.toFixed(2)}
*Entry:* $${alert.entry?.toFixed(2)}
*Current Price:* $${alert.price?.toFixed(2)}${trailingNote}

_Cycle ${alert.cycle} — Trade closed_
_Gold Sniper Engine_`;
  }

  if (alert.type === 'alldone') {
    return `${icon} *GOLD SNIPER — ALL TPs HIT (${tf})*

*Entry:* $${alert.entry?.toFixed(2)}
*Current Price:* $${alert.price?.toFixed(2)}

*All 3 TP targets reached!*
_Cycle ${alert.cycle} — 🎯 TARGET ACHIEVED — All 3 TPs hit!_
_Gold Sniper Engine_`;
  }

  return `${icon} GOLD SNIPER — ${alert.type} (${tf})`;
}

async function sendAlertWhatsApp(alert: any, alertId: number): Promise<boolean> {
  const message = formatMessage(alert);
  const recipients = await getRecipients();
  if (recipients.length === 0) {
    console.error('No recipients configured');
    return false;
  }

  let anySent = false;
  for (const phone of recipients) {
    try {
      await sendViaMeta(phone, message);
      anySent = true;
    } catch (metaErr) {
      // Try Blueticks fallback for specific numbers
      if (BLUETICKS_PHONES.includes(phone) && BLUETICKS_KEY) {
        try {
          await sendViaBlueticks(phone, message);
          anySent = true;
        } catch (btErr) {
          console.error(`Both providers failed for ${phone}: ${metaErr} | ${btErr}`);
        }
      } else {
        console.error(`Meta failed for ${phone}: ${metaErr}`);
      }
    }
  }

  if (anySent) {
    await supaUpdate('alerts', { sent: true }, alertId);
  }
  return anySent;
}

// ═══════════════════════════════════════════════════════════════════════
// MAIN ENGINE
// ═══════════════════════════════════════════════════════════════════════

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const t0 = Date.now();
  const now = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
  const errors: string[] = [];

  let sid: number | null = null;
  let states: any = {};
  let prev: any = {};

  // ── Load trading state ──
  try {
    const rows = await supaSelect('trading_states', 1);
    if (rows && rows.length > 0) { sid = rows[0].id; states = rows[0].states || {}; prev = rows[0].prev_hits || {}; }
  } catch (e) { errors.push(`State load: ${(e as Error).message}`); }

  // ── Fixup: clear stale tp4/tp5 from 5-TP era for existing active trades ──
  for (const tf of TFS) {
    const s = states[tf.l];
    if (!s || s.entry === 0) continue;
    if (s.tp4 !== undefined) { s.tp4 = 0; s.tp4Hit = false; }
    if (s.tp5 !== undefined) { s.tp5 = 0; s.tp5Hit = false; }
    if (s.allDone && s.tp3Hit && !s.tp1Hit) s.allDone = false; // reset allDone if it was set by 5-TP
    
    // Re-apply trailing SL if lost (TP1 hit but SL not at breakeven)
    if (!s.slHit && !s.allDone && s.tp1Hit && s.entry > 0) {
      // TP2 hit → SL should be at TP1
      if (s.tp2Hit && s.tp1 > 0 && s.sl !== s.tp1) {
        s.sl = s.tp1;
        s.slMovedToTP1 = true;
        s.slMovedToBE = true;
        console.log(`[${tf.l}] Fixup: SL moved to TP1 ($${s.sl})`);
      }
      // TP1 hit → SL should be at entry (breakeven)
      else if (!s.slMovedToBE || s.sl !== s.entry) {
        s.originalSl = s.originalSl || s.sl;
        s.sl = s.entry;
        s.slMovedToBE = true;
        console.log(`[${tf.l}] Fixup: SL moved to breakeven ($${s.sl})`);
      }
    }
  }

  // ── Fetch TradingView indicators (ONE HTTP call) ──
  let tvData: Record<string, any> = {};
  let livePrice: number | null = null;
  let aiAnalysis: Record<string, any> = {};
  // Daily-bar extremes (same TV feed the TP/SL levels come from) — used by
  // chkTick for intraminute touch detection so no TP/SL spike is missed
  let dayHi = 0, dayLo = 0;

  try {
    tvData = await fetchTVIndicators();
    livePrice = tvData['close'] || tvData['close|1'] || null;
    dayHi = parseFloat(tvData['high']) || 0;
    dayLo = parseFloat(tvData['low']) || 0;
  } catch (e) {
    errors.push(`TV scanner: ${(e as Error).message}`);
    livePrice = await fetchLivePrice();
  }

  if (!livePrice || livePrice <= 0) {
    errors.push('No live price available');
    return new Response(JSON.stringify({ success: false, error: 'No live price', errors, timestamp: now }), { status: 503, headers: CORS });
  }

  // ── Fetch DXY for signal confirmation ──
  let dxyData: { dxyBullish: boolean | null; dxy1h: any; dxy4h: any; dxyPrice: number | null } = { dxyBullish: null, dxy1h: null, dxy4h: null, dxyPrice: null };
  try {
    dxyData = await fetchDXYIndicators();
  } catch (e) {
    errors.push(`DXY fetch: ${(e as Error).message}`);
  }

  // ── Fetch news blackout status ──
  let newsStatus: { blackout: boolean; event: string; minutes: number | null } = { blackout: false, event: '', minutes: null };
  try {
    newsStatus = await fetchNewsBlackout();
    if (newsStatus.blackout) {
      console.log(`⚠️ NEWS BLACKOUT ACTIVE: ${newsStatus.event} (${newsStatus.minutes} min) — no new entries`);
    }
  } catch (e) {
    errors.push(`News check: ${(e as Error).message}`);
  }

  // ── Fetch AI Candle Scanner analysis ──
  try {
    aiAnalysis = await fetchAIAnalysis();
  } catch (e) {
    errors.push(`AI analysis: ${(e as Error).message}`);
  }

  const alerts: any[] = [];
  const tfResults: any[] = [];

  // ── Signal engine: process each timeframe ──
  for (const tf of TFS) {
    const l = tf.l;
    if (!states[l]) states[l] = ns();
    if (!prev[l]) prev[l] = {};
    const s = states[l];

    const ema9 = tvData[`EMA9|${tf.tv}`];
    const ema21 = tvData[`EMA21|${tf.tv}`];
    const atr = tvData[`ATR|${tf.tv}`];
    const tfPrice = tvData[`close|${tf.tv}`] || livePrice;
    const rsi = tvData[`RSI|${tf.tv}`];

    if (ema9 == null || ema21 == null || atr == null) {
      errors.push(`TV ${l}: missing indicators`);
      tfResults.push({ tf: l, error: 'missing indicators', ema9, ema21, atr });
      continue;
    }

    const done = s.slHit || s.allDone || s.entry === 0;

    // ── Smart entry: check if pending limit order should fill ──
    if (s.pendingEntry > 0) {
      const pendingAge = s.pendingTime ? Date.now() - new Date(s.pendingTime).getTime() : 0;
      const timeout = SMART_ENTRY_TIMEOUT_MS[l] || 300000;

      // Check if price reached the limit level
      const fillLong = s.pendingDir === 'long' && livePrice <= s.pendingEntry;
      const fillShort = s.pendingDir === 'short' && livePrice >= s.pendingEntry;

      // Check if EMA crossover has reversed (cancel pending)
      const emaReversed = (s.pendingDir === 'long' && ema9 < ema21) || (s.pendingDir === 'short' && ema9 > ema21);

      if (fillLong || fillShort) {
        // Fill the pending entry at limit price
        // ── Entry scorecard: persist gate context at fill for outcome correlation ──
        {
          const dirAtFill = s.pendingDir || (ema9 > ema21 ? 'long' : 'short');
          const confAtFill = computeConfluence(tvData, dirAtFill === 'long' ? 'long' : 'short');
          s.gateCtx = {
            confluence: confAtFill.score,
            confluence_tf: confAtFill.aligned,
            dxy: dxyData.dxyBullish === null ? 'neutral' : (dxyData.dxyBullish ? 'bullish' : 'bearish'),
            dxy_price: dxyData.dxyPrice,
            rsi: rsi,
            atr: atr,
            session_hour: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }),
          };
        }
        s.entry = s.pendingEntry;
        s.dir = s.pendingDir;
        s.atr = s.pendingAtr;
        s.cycle = s.pendingCycle;
        s.tp1Hit = s.tp2Hit = s.tp3Hit = false;
        s.slMovedToBE = false; s.slMovedToTP1 = false; s.slMovedToTP2 = false;
        s.slHit = s.allDone = false;
        s.lastSignal = s.pendingDir === 'long' ? 'buy' : 'sell';
        setLevels(s, s.pendingAtr, l);
        s.entryTime = new Date().toISOString();
        // Day bar high/low at entry — used by chkTick so PRE-entry extremes
        // of the current daily bar are never counted as TP/SL touches
        s.dayHiAtEntry = parseFloat(tvData['high']) || 0;
        s.dayLoAtEntry = parseFloat(tvData['low']) || 0;

        const ai = aiAnalysis[l];
        const aiCheck = aiConfirms(ai, s.dir);
        s.aiConfirmed = aiCheck.confirmed;
        s.aiReason = aiCheck.reason;

        const exists = await alertExists(l, s.cycle, 'entry');
        if (!exists) {
          alerts.push({
            type: 'entry', timeframe: l, direction: s.lastSignal,
            entry: s.entry, sl: s.sl,
            tp: { tp1: s.tp1, tp2: s.tp2, tp3: s.tp3, atr: s.atr, rsi, aiConfirmed: aiCheck.confirmed, aiReason: aiCheck.reason, aiPattern: ai?.pattern, aiRecommendation: ai?.recommendation, aiConfidence: ai?.confidence },
            cycle: s.cycle, price: tfPrice, sent: false, data: { smart_entry: true },
          });
        }
        s.smartEntry = true;
        console.log(`[${l}] Smart entry FILLED: cycle ${s.cycle} (${s.lastSignal}) at $${s.entry} (limit order)`);
        // Clear pending
        s.pendingEntry = 0; s.pendingDir = 'long'; s.pendingTime = null; s.pendingAtr = 0; s.pendingCycle = 0;
      } else if (emaReversed || pendingAge > timeout) {
        // Cancel pending entry — EMA reversed or timed out
        console.log(`[${l}] Smart entry CANCELLED: ${emaReversed ? 'EMA reversed' : 'timeout'} (age=${Math.round(pendingAge/1000)}s)`);
        s.pendingEntry = 0; s.pendingDir = 'long'; s.pendingTime = null; s.pendingAtr = 0; s.pendingCycle = 0;
      }
      // If still pending, skip new entry logic this run
      if (s.pendingEntry > 0) {
        s.prevEma9 = ema9;
        s.prevEma21 = ema21;
        if (tfPrice && s.entry > 0) chkTick(tfPrice, s, l, prev[l] || {}, alerts, dayHi, dayLo);
        tfResults.push({ tf: l, ema9, ema21, signal: ema9 > ema21 ? 'buy' : 'sell', atr, rsi, entry: s.entry, sl: s.sl, cycle: s.cycle, dir: s.dir, slHit: s.slHit, allDone: s.allDone, tpHits: [s.tp1Hit, s.tp2Hit, s.tp3Hit], pendingEntry: s.pendingEntry, smartEntry: true });
        continue;
      }
    }

    // Recompute done after smart entry fill
    const doneNow = s.slHit || s.allDone || s.entry === 0;

    // ── Signal flip: close trade when EMA is opposite to trade direction ──
    if (!doneNow && s.prevEma9 != null && s.prevEma21 != null) {
      const wasLong = s.prevEma9 > s.prevEma21;
      const nowLong = ema9 > ema21;
      const flippedToShort = wasLong && ema9 < ema21;
      const flippedToLong = !wasLong && ema9 > ema21;

      if ((flippedToShort && s.dir === 'long') || (flippedToLong && s.dir === 'short')) {
        if (!s.slHit && !s.allDone) {
          // 1M..1H: require 3 consecutive flip confirmations before closing (anti-noise)
          // 5M added 2026-09-26: 40 ema_flip exits = -420 pips, biggest 5M leak.
          // 15M added 2026-09-30: 42 ema_flip exits = -374 pips (43% of 15M trades).
          // 30M/1H added 2026-09-30: 33 flips = -473 pips (53% of 30M) / 15 flips = -345 pips (50% of 1H).
          // 4H added 2026-10-14: 4 ema_flip exits = -92 pips in 13 trades (sample was
          // too small in Sept; 4H now has 13). Shallow whipsaw flips were closing trades that
          // later recovered. All 6 TFs now on the anti-noise stack.
          if (l === '1M' || l === '5M' || l === '15M' || l === '30M' || l === '1H' || l === '4H') {
            s.flipExitConfirmCount = (s.flipExitConfirmCount || 0) + 1;
            if (s.flipExitConfirmCount < 3) {
              console.log(`[${l}] EMA flip exit waiting for confirmation (${s.flipExitConfirmCount}/3)`);
            } else {
              // Profit guard: don't close on flip if trade is still in profit
              const inProfit = s.dir === 'long' ? tfPrice > s.entry : tfPrice < s.entry;
              if (!s.tp1Hit && !inProfit) {
                alerts.push({ type: 'sl', timeframe: l, sl: s.entry, entry: s.entry, direction: s.dir === 'long' ? 'buy' : 'sell', cycle: s.cycle, price: tfPrice, sent: false });
              }
              s.slHit = true;
              s.flipExitConfirmCount = 0;
            }
          } else {
            // Don't record SL alert if TP1 was already hit — it's a winning trade
            if (!s.tp1Hit) {
              alerts.push({ type: 'sl', timeframe: l, sl: s.entry, entry: s.entry, direction: s.dir === 'long' ? 'buy' : 'sell', cycle: s.cycle, price: tfPrice, sent: false });
            }
            s.slHit = true;
          }
        }
      } else {
        // EMA no longer flipped — reset confirmation counter
        s.flipExitConfirmCount = 0;
      }
    }

    const justFinishedAllTPs = s.allDone && !s.slHit; // All TPs hit — immediately find new trade

    // ── First run (prevEma is null): set up initial trade ──
    if (doneNow && s.prevEma9 == null && s.prevEma21 == null) {
      const signal = ema9 > ema21 ? 'buy' : 'sell';
      const dir = signal === 'buy' ? 'long' : 'short';

      // 5M trend alignment for 1M (first run)
      let trendAlignedFirst = true;
      if (l === '1M') {
        const tf5m = states['5M'] || {};
        const ema9_5m = tf5m.prevEma9;
        const ema21_5m = tf5m.prevEma21;
        if (ema9_5m != null && ema21_5m != null) {
          const trend5mLong = ema9_5m > ema21_5m;
          trendAlignedFirst = (dir === 'long' && trend5mLong) || (dir === 'short' && !trend5mLong);
        }
      }

      // DXY confirmation: gold long needs DXY bearish, gold short needs DXY bullish
      // Overridden when confluence is strong (gold decouples from DXY in regime moves)
      const confFirstDxy = computeConfluence(tvData, dir);
      let dxyConfirmedFirst = true;
      if (dxyData.dxyBullish !== null) {
        dxyConfirmedFirst = (dir === 'long' && !dxyData.dxyBullish) || (dir === 'short' && dxyData.dxyBullish);
        if (!dxyConfirmedFirst && confFirstDxy.score >= DXY_OVERRIDE_CONFLUENCE) {
          dxyConfirmedFirst = true;
          console.log(`[${l}] First run — DXY counter-trend OVERRIDDEN by confluence ${confFirstDxy.score}/${TFS.length}`);
        } else if (!dxyConfirmedFirst) {
          console.log(`[${l}] First run — DXY counter-trend (gold=${dir}, DXY=${dxyData.dxyBullish ? 'bullish' : 'bearish'})`);
        }
      }

      // Multi-TF confluence: require minimum aligned TFs
      const confluenceFirst = computeConfluence(tvData, dir);
      const confluenceOKFirst = confluenceFirst.score >= (MIN_CONFLUENCE[l] || 2);
      if (!confluenceOKFirst) {
        console.log(`[${l}] First run — low confluence: ${confluenceFirst.score}/${TFS.length} (need ${MIN_CONFLUENCE[l]||2}) aligned=${confluenceFirst.aligned.join(',')} against=${confluenceFirst.against.join(',')}`);
      }

      // Streak circuit breaker
      const streakFirst = isStreakPaused(l, states);
      if (streakFirst.paused) {
        console.log(`[${l}] First run — STREAK PAUSED: ${streakFirst.losses} losses, ${Math.round(streakFirst.remainingMs/60000)}min left`);
      }

      // Session filter: skip new entries in Asian session for lower TFs
      if (newsStatus.blackout) {
        console.log(`[${l}] First run — NEWS BLACKOUT: ${newsStatus.event}`);
      } else if (!isSessionActive(l, new Date())) {
        console.log(`[${l}] Skipping entry — outside active session (Asian chop filter)`);
      } else if (!trendAlignedFirst) {
        console.log(`[1M] First run — skipping counter-trend entry`);
      } else if (!dxyConfirmedFirst) {
        console.log(`[${l}] First run — skipping DXY counter-trend entry`);
      } else if (!confluenceOKFirst) {
        console.log(`[${l}] First run — skipping low confluence entry`);
      } else if (streakFirst.paused) {
        console.log(`[${l}] First run — skipping (streak cooldown ${Math.round(streakFirst.remainingMs/60000)}min left)`);
      } else if (inChopBand(l, atr)) {
        console.log(`[${l}] First run — skipping (ATR ${atr.toFixed(2)} in chop band ${ATR_CHOP_BAND[l]})`);
      } else if (atr < (MIN_ATR[l] || 0)) {
        console.log(`[${l}] First run — skipping (ATR ${atr.toFixed(2)} below min ${(MIN_ATR[l]||0)})`);
      } else {
        // Smart entry: set limit order at pullback instead of market entry
        const pullback = atr * (TF_PULLBACK_ATR[l] || SMART_ENTRY_PULLBACK_ATR);
        const limitPrice = dir === 'long' ? livePrice - pullback : livePrice + pullback;

        s.pendingEntry = limitPrice;
        s.pendingDir = dir;
        s.pendingTime = new Date().toISOString();
        s.pendingAtr = atr;
        s.pendingCycle = 1;
        s.dir = dir;
        s.lastSignal = signal;
        console.log(`[${l}] Smart entry PENDING: cycle 1 (${signal}) limit=$${limitPrice.toFixed(2)} (pullback ${pullback.toFixed(2)})`);
      }
    }
    // ── All TPs hit: start new trade after cooldown + EMA spread check ──
    else if (justFinishedAllTPs && s.prevEma9 != null && s.prevEma21 != null) {
      // Check cooldown since allDone was set
      const alltpCooldown = ALLTP_COOLDOWN_MS[l] || 0;
      const allDoneTime = s.allDoneTime ? new Date(s.allDoneTime).getTime() : Date.now();
      const sinceAllTP = Date.now() - allDoneTime;
      const inAllTPCooldown = alltpCooldown > 0 && sinceAllTP < alltpCooldown;

      // Check EMA spread strength — avoid choppy entries when EMAs are barely crossed
      const emaSpread = Math.abs(ema9 - ema21);
      const minSpread = atr * (MIN_EMA_SPREAD_ATR_PCT[l] || 0.10);
      const spreadOK = emaSpread >= minSpread;

      const rsiNeutralAllTP = ((l === '1M' || l === '5M') && rsi != null && rsi >= 40 && rsi <= 60) || rsiBlocked(l, rsi);

      // 5M trend alignment for 1M
      let trendAlignedAllTP = true;
      if (l === '1M') {
        const tf5m = states['5M'] || {};
        const ema9_5m = tf5m.prevEma9;
        const ema21_5m = tf5m.prevEma21;
        if (ema9_5m != null && ema21_5m != null) {
          const trend5mLong = ema9_5m > ema21_5m;
          const dirLong = ema9 > ema21;
          trendAlignedAllTP = (dirLong && trend5mLong) || (!dirLong && !trend5mLong);
          if (!trendAlignedAllTP) {
            console.log(`[1M] All TPs — skipping counter-trend entry`);
          }
        }
      }

      // DXY confirmation for All TPs re-entry
      // Overridden when confluence is strong (gold decouples from DXY in regime moves)
      const dirAllTP = ema9 > ema21 ? 'long' : 'short';
      const confAllTPDxy = computeConfluence(tvData, dirAllTP);
      let dxyConfirmedAllTP = true;
      if (dxyData.dxyBullish !== null) {
        dxyConfirmedAllTP = (dirAllTP === 'long' && !dxyData.dxyBullish) || (dirAllTP === 'short' && dxyData.dxyBullish);
        if (!dxyConfirmedAllTP && confAllTPDxy.score >= DXY_OVERRIDE_CONFLUENCE) {
          dxyConfirmedAllTP = true;
          console.log(`[${l}] All TPs — DXY counter-trend OVERRIDDEN by confluence ${confAllTPDxy.score}/${TFS.length}`);
        } else if (!dxyConfirmedAllTP) {
          console.log(`[${l}] All TPs — DXY counter-trend (gold=${dirAllTP}, DXY=${dxyData.dxyBullish ? 'bullish' : 'bearish'})`);
        }
      }

      // Multi-TF confluence for All TPs re-entry
      const confluenceAllTP = confAllTPDxy;
      const confluenceOKAllTP = confluenceAllTP.score >= (MIN_CONFLUENCE[l] || 2);
      if (!confluenceOKAllTP) {
        console.log(`[${l}] All TPs — low confluence: ${confluenceAllTP.score}/${TFS.length} aligned=${confluenceAllTP.aligned.join(',')}`);
      }

      // Streak circuit breaker
      const streakAllTP = isStreakPaused(l, states);
      if (streakAllTP.paused) {
        console.log(`[${l}] All TPs — STREAK PAUSED: ${streakAllTP.losses} losses, ${Math.round(streakAllTP.remainingMs/60000)}min left`);
      }

      if (newsStatus.blackout) {
        console.log(`[${l}] All TPs — NEWS BLACKOUT: ${newsStatus.event}`);
      } else if (streakAllTP.paused) {
        console.log(`[${l}] All TPs — skipping (streak cooldown ${Math.round(streakAllTP.remainingMs/60000)}min left)`);
      } else if (!inAllTPCooldown && spreadOK && !rsiNeutralAllTP && trendAlignedAllTP && dxyConfirmedAllTP && confluenceOKAllTP && !inChopBand(l, atr) && atr >= (MIN_ATR[l] || 0)) {
        const signal = ema9 > ema21 ? 'buy' : 'sell';
        const dir = signal === 'buy' ? 'long' : 'short';

        // Session filter
        if (!isSessionActive(l, new Date())) {
          console.log(`[${l}] All TPs hit — waiting for active session (Asian chop filter)`);
        } else {
          // Smart entry: limit at pullback
          const pullback = atr * (TF_PULLBACK_ATR[l] || SMART_ENTRY_PULLBACK_ATR);
          const limitPrice = dir === 'long' ? livePrice - pullback : livePrice + pullback;

          s.pendingEntry = limitPrice;
          s.pendingDir = dir;
          s.pendingTime = new Date().toISOString();
          s.pendingAtr = atr;
          s.pendingCycle = s.cycle + 1;
          s.dir = dir;
          s.lastSignal = signal;
          s.lastFlipTime = new Date().toISOString();
          console.log(`[${l}] All TPs hit — smart entry PENDING: cycle ${s.pendingCycle} (${signal}) limit=$${limitPrice.toFixed(2)} after ${Math.round(sinceAllTP/1000)}s cooldown`);
        }
      } else {
        console.log(`[${l}] All TPs hit — waiting: cooldown=${inAllTPCooldown} spread=${emaSpread.toFixed(2)} minReq=${minSpread.toFixed(2)}`);
      }
    }
    // ── SL hit: enter new trade on fresh crossover OR if EMA already flipped ──
    else if (doneNow && s.prevEma9 != null && s.prevEma21 != null) {
      // EMA flip detection: is current EMA direction opposite to closed trade?
      const currentLong = ema9 > ema21;
      const wasLongTrade = s.dir === 'long';
      const wasShortTrade = s.dir === 'short';
      const alreadyFlipped = (currentLong && wasShortTrade) || (!currentLong && wasLongTrade);

      // EMA flip confirmation for 1M/5M: require consecutive checks before re-entering
      // 1M: 3 checks (180s), 5M: 2 checks (120s) — prevents instant re-entry on noisy flips
      const flipChecksNeeded = l === '1M' ? 3 : 2;
      if (alreadyFlipped && (l === '1M' || l === '5M')) {
        s.flipConfirmCount = (s.flipConfirmCount || 0) + 1;
        if (s.flipConfirmCount < flipChecksNeeded) {
          console.log(`[${l}] EMA flip detected but waiting for confirmation (${s.flipConfirmCount}/${flipChecksNeeded})`);
          s.prevEma9 = ema9; s.prevEma21 = ema21;
          continue; // Skip re-entry this cycle, try again next run
        }
        s.flipConfirmCount = 0; // Reset after confirmation
      }

      const crossUp = s.prevEma9 <= s.prevEma21 && ema9 > ema21;
      const crossDn = s.prevEma9 >= s.prevEma21 && ema9 < ema21;

      const cooldownMs = FLIP_COOLDOWN_MS[l] || 0;
      const lastFlip = s.lastFlipTime ? new Date(s.lastFlipTime).getTime() : 0;
      const sinceLast = Date.now() - lastFlip;
      const inCooldown = cooldownMs > 0 && sinceLast < cooldownMs;

      // EMA spread filter
      const emaSpreadSL = Math.abs(ema9 - ema21);
      const minSpreadSL = atr * (MIN_EMA_SPREAD_ATR_PCT[l] || 0.10);
      const spreadOKSL = emaSpreadSL >= minSpreadSL;

      // Min ATR filter
      const minAtrSL = MIN_ATR[l] || 0;
      const atrOKSL = atr >= minAtrSL;

      // RSI filter: only for 1M/5M (choppy market prevention)
      // Higher TFs should re-enter regardless of RSI — RSI 40-60 is normal in trends
      const rsiNeutral = ((l === '1M' || l === '5M') && rsi != null && rsi >= 40 && rsi <= 60) || rsiBlocked(l, rsi);

      // 5M trend alignment for 1M: only take 1M signals that agree with 5M EMA direction
      // This filters out counter-trend 1M noise — the #1 cause of 1M losses
      let trendAligned = true;
      if (l === '1M') {
        const tf5m = states['5M'] || {};
        const ema9_5m = tf5m.prevEma9;
        const ema21_5m = tf5m.prevEma21;
        if (ema9_5m != null && ema21_5m != null) {
          const trend5mLong = ema9_5m > ema21_5m;
          // 1M signal must match 5M trend direction
          trendAligned = (currentLong && trend5mLong) || (!currentLong && !trend5mLong);
          if (!trendAligned) {
            console.log(`[1M] Skipping entry — counter-trend (1M=${currentLong ? 'long' : 'short'}, 5M=${trend5mLong ? 'long' : 'short'})`);
          }
        }
      }

      // DXY confirmation for SL/flip re-entry
      // Overridden when confluence is strong (gold decouples from DXY in regime moves)
      const confSLDxy = computeConfluence(tvData, currentLong ? 'long' : 'short');
      let dxyConfirmedSL = true;
      if (dxyData.dxyBullish !== null) {
        dxyConfirmedSL = (currentLong && !dxyData.dxyBullish) || (!currentLong && dxyData.dxyBullish);
        if (!dxyConfirmedSL && confSLDxy.score >= DXY_OVERRIDE_CONFLUENCE) {
          dxyConfirmedSL = true;
          console.log(`[${l}] SL/flip re-entry — DXY counter-trend OVERRIDDEN by confluence ${confSLDxy.score}/${TFS.length}`);
        } else if (!dxyConfirmedSL) {
          console.log(`[${l}] SL/flip re-entry — DXY counter-trend (gold=${currentLong ? 'long' : 'short'}, DXY=${dxyData.dxyBullish ? 'bullish' : 'bearish'})`);
        }
      }

      // Streak circuit breaker
      const streakSL = isStreakPaused(l, states);
      if (streakSL.paused) {
        console.log(`[${l}] SL/flip — STREAK PAUSED: ${streakSL.losses} losses, ${Math.round(streakSL.remainingMs/60000)}min left`);
      }

      // Multi-TF confluence for SL/flip re-entry
      const confluenceSL = computeConfluence(tvData, currentLong ? 'long' : 'short');
      const confluenceOKSL = confluenceSL.score >= (MIN_CONFLUENCE[l] || 2);
      if (!confluenceOKSL) {
        console.log(`[${l}] SL/flip — low confluence: ${confluenceSL.score}/${TFS.length} aligned=${confluenceSL.aligned.join(',')}`);
      }

      const shouldEnter = !newsStatus.blackout && !streakSL.paused && !inCooldown && spreadOKSL && !rsiNeutral && atrOKSL && trendAligned && dxyConfirmedSL && confluenceOKSL && !inChopBand(l, atr);

      if (shouldEnter) {
        const dir = currentLong ? 'long' : 'short';
        const signal = currentLong ? 'buy' : 'sell';

        // Session filter
        if (!isSessionActive(l, new Date())) {
          console.log(`[${l}] Crossover detected — skipping entry (outside active session)`);
        } else {
          // Smart entry: limit at pullback
          const pullback = atr * (TF_PULLBACK_ATR[l] || SMART_ENTRY_PULLBACK_ATR);
          const limitPrice = dir === 'long' ? livePrice - pullback : livePrice + pullback;

          s.pendingEntry = limitPrice;
          s.pendingDir = dir;
          s.pendingTime = new Date().toISOString();
          s.pendingAtr = atr;
          s.pendingCycle = s.cycle + 1;
          s.dir = dir;
          s.lastSignal = signal;
          s.lastFlipTime = new Date().toISOString();
          s.flipConfirmCount = 0;
          console.log(`[${l}] Smart entry PENDING: cycle ${s.pendingCycle} (${signal}) limit=$${limitPrice.toFixed(2)} | trigger=${crossUp||crossDn ? 'crossover' : 'already-flipped'}`);
        }
      }
    }

    // ── Update prev EMA values ──
    s.prevEma9 = ema9;
    s.prevEma21 = ema21;

    // ── Tick 0: check TP/SL with current price ──
    if (tfPrice && s.entry > 0) chkTick(tfPrice, s, l, prev[l] || {}, alerts, dayHi, dayLo);

    tfResults.push({
      tf: l, ema9, ema21, signal: ema9 > ema21 ? 'buy' : 'sell', atr, rsi,
      entry: s.entry, sl: s.sl, originalSl: s.originalSl, tps: [s.tp1, s.tp2, s.tp3],
      cycle: s.cycle, dir: s.dir, slHit: s.slHit, allDone: s.allDone,
      tpHits: [s.tp1Hit, s.tp2Hit, s.tp3Hit],
      aiConfirmed: s.aiConfirmed, aiReason: s.aiReason,
    });
  }

  // ── Tick loop: poll for TP/SL hits ──
  const tickData: any[] = [{ price: livePrice, time: Date.now() }];
  for (let t = 1; t < TICKS; t++) {
    await sleep(TICK_MS);
    try {
      const tickPrice = await fetchLivePrice() || livePrice;
      tickData.push({ price: tickPrice, time: Date.now() });
      for (const tf of TFS) {
        const l = tf.l;
        const s = states[l];
        if (s && s.entry > 0) chkTick(tickPrice, s, l, prev[l] || {}, alerts, dayHi, dayLo);
      }
    } catch (e) {
      errors.push(`Tick ${t}: ${(e as Error).message}`);
    }
  }


  // ── Record closed trades in trade_history ──
  for (const tf of TFS) {
    const l = tf.l;
    const s = states[l];
    const p = prev[l] || {};
    if (!s || s.entry === 0) continue;
    
    // Check if trade just closed in this run
    const wasOpen = !p.slHit && !p.allDone;
    const isNowClosed = s.slHit || s.allDone;
    
    if (wasOpen && isNowClosed) {
      // Determine exit reason and price
      let exitReason = '';
      let exitPrice = 0;
      
      if (s.allDone) {
        exitReason = 'all_tps_hit';
        exitPrice = s.tp3; // Last TP price
      } else if (s.slHit) {
        // If TP1 was hit, record the profit at the highest TP reached
        if (s.tp1Hit && !s.tp2Hit) {
          exitReason = 'tp1_locked';
          exitPrice = s.tp1; // Exit at TP1 price — record TP1 profit
        } else if (s.tp2Hit && !s.tp3Hit) {
          exitReason = 'tp2_locked';
          exitPrice = s.tp2; // Exit at TP2 price — record TP2 profit
        } else if (s.tp1Hit && s.tp2Hit) {
          exitReason = 'tp2_locked';
          exitPrice = s.tp2; // Both TP1 and TP2 hit
        } else {
          // No TP was hit — actual SL hit, record as loss
          const lastAlert = alerts.find(a => a.timeframe === l && a.type === 'sl' && a.cycle === s.cycle);
          if (lastAlert && lastAlert.sl === s.entry) {
            exitReason = 'ema_flip';
            exitPrice = lastAlert.price || s.entry;
          } else {
            exitReason = 'sl_hit';
            exitPrice = s.sl;
          }
        }
      }
      
      await recordTradeHistory(s, l, exitPrice, exitReason);

      // ── Streak circuit breaker tracking ──
      const isWin = exitReason === 'all_tps_hit' || exitReason === 'tp1_locked' || exitReason === 'tp2_locked' || exitReason === 'tp3_locked';
      if (isWin) {
        s.__lossStreak = 0; // Reset on win
      } else {
        s.__lossStreak = (s.__lossStreak || 0) + 1;
        if (s.__lossStreak >= MAX_CONSECUTIVE_LOSSES) {
          s.__streakPauseTime = new Date().toISOString();
          console.log(`[${l}] ⛔ STREAK CIRCUIT BREAKER: ${s.__lossStreak} consecutive losses — pausing for ${STREAK_COOLDOWN_MS/60000}min`);
        }
      }
    }
  }

  // ── Save alerts to database + send WhatsApp ──
  let alertsSent = 0;
  const alertDetails: any[] = [];

  for (const alert of alerts) {
    // Idempotency: double-check before inserting
    const exists = await alertExists(alert.timeframe, alert.cycle, alert.type, alert.tp_num);
    if (exists) {
      alertDetails.push({ ...alert, status: 'duplicate_skipped' });
      continue;
    }

    const inserted = await supaInsert('alerts', alert);
    if (inserted && Array.isArray(inserted) && inserted.length > 0) {
      const alertId = inserted[0].id;
      // WhatsApp alerts disabled — save to database only for dashboard
      alertDetails.push({ ...alert, status: 'saved', alertId });
    } else {
      alertDetails.push({ ...alert, status: 'insert_failed' });
    }
  }

  // ── Update prev_hits for next run ──
  const newPrev: any = {};
  for (const tf of TFS) {
    const s = states[tf.l];
    newPrev[tf.l] = {
      tp1: s.tp1Hit, tp2: s.tp2Hit, tp3: s.tp3Hit,
      slHit: s.slHit, allDone: s.allDone,
    };
  }

  // ── Save tick data ──
  states.__ticks = {
    lastPrice: tickData[tickData.length - 1]?.price || livePrice,
    lastTime: new Date().toISOString(),
    tickCount: tickData.length,
    ticks: tickData,
    updated: new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour12: false }),
  };

  // ── Store market context in states for dashboard ──
  if (dxyData.dxyBullish !== null) {
    states.__dxy = {
      trend: dxyData.dxyBullish ? 'bullish' : 'bearish',
      price: dxyData.dxyPrice,
      ema1h: dxyData.dxy1h,
      ema4h: dxyData.dxy4h,
      updated: now
    };
  }
  states.__confluence = {
    bullish: computeConfluence(tvData, 'long'),
    bearish: computeConfluence(tvData, 'short'),
    updated: now
  };
  states.__news = {
    blackout: newsStatus.blackout,
    event: newsStatus.event,
    minutes: newsStatus.minutes,
    updated: now
  };

  // ── Daily __prevClose refresh (engine-owned) ──
  // "Previous close" = close of the last COMPLETED daily bar — exactly what
  // TradingView's own daily change% uses (close - change_abs of the running bar).
  // The TV daily bar rolls at 17:00 New York = 02:30 IST (EDT) / 03:30 IST (EST).
  //
  // TWO fixes vs the old logic:
  // 1. The old refresh fired at the IST midnight boundary, BEFORE the TV bar had
  //    rolled — capturing the previous-but-one bar's close (2-day-stale value).
  //    Now the value refresh is gated on the bar actually having ROLLED,
  //    detected by a change in the daily open price. Works year-round (EDT/EST).
  // 2. The running daily OHLC (dayOpen/High/Low/Close) updates every run —
  //    previously it was frozen at the once-a-day write, stale all day.
  try {
    const todayKey = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const pcData = states.__prevClose || {};
    const dOpen = parseFloat(tvData['open']);
    const dHigh = parseFloat(tvData['high']);
    const dLow = parseFloat(tvData['low']);
    const dClose = parseFloat(tvData['close']);
    const dChangeAbs = parseFloat(tvData['change_abs']);
    // Today's running daily-bar OHLC (kept live every run)
    const liveOHLC = {
      open: (!isNaN(dOpen) && dOpen > 0) ? dOpen : (pcData.open || 0),
      high: (!isNaN(dHigh) && dHigh > 0) ? dHigh : (pcData.high || 0),
      low: (!isNaN(dLow) && dLow > 0) ? dLow : (pcData.low || 0),
      close: (!isNaN(dClose) && dClose > 0) ? dClose : (pcData.close || 0),
    };
    // ── Self-healing drift check ──
    // The previous close is STABLE intraday (it only changes when the daily bar
    // rolls — 05:30 IST for this symbol's UTC-anchored daily bar). So the stored
    // value can be verified against the live scanner's implied previous close
    // (close - change_abs) on EVERY run: any drift > 0.5 means the stored value
    // is stale (old bar convention write) or was clobbered by a concurrent
    // writer → heal it. This auto-updates the value day-to-day at the bar roll,
    // survives any race/clobber, and needs no cron or timing assumptions.
    let pcValue = parseFloat(pcData.value) || 0;
    let pcDate = pcData.date || '';
    if (!isNaN(dClose) && dClose > 0 && !isNaN(dChangeAbs)) {
      const expected = dClose - dChangeAbs;
      if (expected > 0 && Math.abs(pcValue - expected) > 0.5) {
        console.log(`[PREV] prevClose healed: ${pcValue} -> ${expected} (bar close ${dClose}, change_abs ${dChangeAbs})`);
        pcValue = expected;
        pcDate = todayKey;
      }
    }
    // Value locked (correct for this bar) — running OHLC kept live every run
    states.__prevClose = {
      value: pcValue,
      ...liveOHLC,
      source: 'tradingview',
      date: pcDate,
      updated: now
    };
  } catch (e) {
    errors.push(`prevClose refresh: ${(e as Error).message}`);
  }

  // ── Save trading state ──
  try {
    if (sid != null) await supaUpdate('trading_states', { states, last_run: now, prev_hits: newPrev }, sid);
    else await supaInsert('trading_states', { states, last_run: now, prev_hits: newPrev });
  } catch (e) { errors.push(`State save: ${(e as Error).message}`); }

  // ── Save execution log ──
  const durationMs = Date.now() - t0;
  try {
    await supaInsert('engine_logs', {
      run_time: now,
      price: livePrice,
      alerts_generated: alerts.length,
      alerts_sent: alertsSent,
      errors: errors.length > 0 ? errors.join('; ') : null,
      status: errors.length > 0 ? 'partial' : 'ok',
      duration_ms: durationMs,
    });
  } catch (e) { /* non-critical */ }

  // ── Return response (dashboard-compatible) ──
  return new Response(JSON.stringify({
    success: true,
    timestamp: now,
    price: livePrice,
    source: 'tradingview-scanner',
    dxy: dxyData.dxyBullish !== null ? {
      trend: dxyData.dxyBullish ? 'bullish' : 'bearish',
      price: dxyData.dxyPrice,
      ema1h: dxyData.dxy1h,
      ema4h: dxyData.dxy4h
    } : null,
    news: newsStatus.blackout ? { blackout: true, event: newsStatus.event, minutes: newsStatus.minutes } : { blackout: false },
    confluence: {
      bullish: computeConfluence(tvData, 'long'),
      bearish: computeConfluence(tvData, 'short'),
    },
    streaks: TFS.map(tf => {
      const s = states[tf.l] || {};
      const st = isStreakPaused(tf.l, states);
      return { tf: tf.l, losses: s.__lossStreak || 0, paused: st.paused, remainingMin: Math.round(st.remainingMs / 60000) };
    }),
    alerts: alerts.length,
    alertsSent,
    alertDetails,
    timeframes: tfResults,
    ticks: tickData.length,
    duration_ms: durationMs,
    errors,
  }), { status: 200, headers: CORS });
});