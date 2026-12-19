// Gold Sniper — Telegram alert delivery (boxed layout)
// Triggered by a Postgres trigger on public.alerts, or called directly with an alert payload.
// Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (comma-separated for multiple chats)

const BOT_TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN') || '';
const CHAT_IDS = (Deno.env.get('TELEGRAM_CHAT_ID') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function money(v: unknown): string {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? n.toFixed(2) : '?';
}

function r2(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

function signed(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
}

// alerts.tp is a JSONB object on entry rows: { atr, rsi, tp1, tp2, tp3, ... }
// Older rows may carry a plain number.
function tpLevels(tp: unknown): number[] {
  if (tp && typeof tp === 'object') {
    const o = tp as Record<string, unknown>;
    const out = [Number(o.tp1), Number(o.tp2), Number(o.tp3)].filter((n) => Number.isFinite(n) && n !== 0);
    if (out.length === 0 && Number(o.tp)) return [Number(o.tp)];
    return out;
  }
  const v = Number(tp);
  return Number.isFinite(v) && v > 0 ? [v] : [];
}

function rMultiple(entry: number, sl: number, tp: number): string {
  const risk = Math.abs(entry - sl);
  if (!Number.isFinite(risk) || risk === 0 || !Number.isFinite(tp)) return '';
  const r = Math.abs(entry - tp) / risk;
  if (!Number.isFinite(r) || r === 0) return '';
  const rounded = Math.round(r);
  const text = Math.abs(r - rounded) < 0.05
    ? String(rounded)
    : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return `(${text}R)`;
}

// ---------- box drawing ----------
const INNER = 28;
const TOP = `╔${'═'.repeat(INNER)}╗`;
const MID = `╠${'═'.repeat(INNER)}╣`;
const BOT = `╚${'═'.repeat(INNER)}╝`;

// Emoji occupy two monospace cells but are one JS character, so every width
// calculation must use display width, otherwise the frame's right edge shifts.
function dw(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x1f300 && cp <= 0x1faff) || // pictographs, symbols, emoticons
      (cp >= 0x2600 && cp <= 0x27bf) ||   // misc symbols & dingbats (✅ 🛑 …)
      (cp >= 0xfe0f && cp <= 0xfe0f) ||   // variation selector
      cp === 0x2b50 || cp === 0x2b55;     // ⭐ ⭕
    w += wide ? 2 : 1;
  }
  return w;
}
function pad(s: string, n: number): string {
  const w = dw(s);
  return w >= n ? s : s + ' '.repeat(n - w);
}
function center(s: string, n: number): string {
  const w = dw(s);
  if (w >= n) return s;
  const left = Math.floor((n - w) / 2);
  return ' '.repeat(left) + s + ' '.repeat(n - w - left);
}
function row(content: string): string {
  return `║${pad(content, INNER)}║`;
}
const SEP = '__SEP__';
function box(title: string, body: string[]): string {
  const lines = [TOP, row(center(` ${title} `, INNER)), MID];
  for (const l of body) lines.push(l === SEP ? MID : row(l));
  lines.push(BOT);
  return lines.join('\n');
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function entryBox(a: Record<string, unknown>): string {
  const tf = String(a.timeframe || '').toUpperCase();
  const dir = String(a.direction || '').toUpperCase();
  const entry = r2(a.entry);
  const sl = r2(a.sl);
  const tps = tpLevels(a.tp).map(r2);
  const icon = dir === 'SELL' ? '🔴' : '🟢';

  const rows: string[] = [];
  rows.push(` ENTRY : $${money(entry)}`);
  if (Number.isFinite(sl) && sl !== 0) {
    rows.push(` SL    : $${money(sl)}  (${signed(entry - sl)})`);
  }
  if (tps.length) {
    rows.push(SEP);
    tps.forEach((tp, i) => {
      const r = Number.isFinite(sl) && sl !== 0 ? rMultiple(entry, sl, tp) : '';
      rows.push(` TP ${i + 1}  : $${money(tp)}${r ? `  ${r}` : ''}`);
    });
  }
  return box(`${icon} ${tf} ${dir} SIGNAL`.trim(), rows);
}

function tpBox(a: Record<string, unknown>): string {
  const tf = String(a.timeframe || '').toUpperCase();
  const n = a.tp_num ?? a.tpNum ?? '';
  const px = a.tp_price ?? a.tpPrice ?? a.price;
  const entry = r2(a.entry);
  const price = r2(px);
  const rows = [` PRICE : $${money(price)}`];
  if (Number.isFinite(entry) && entry !== 0) rows.push(` ENTRY : $${money(entry)}`);
  return box(`✅ ${tf} TP${n} HIT`.trim(), rows);
}

function slBox(a: Record<string, unknown>): string {
  const tf = String(a.timeframe || '').toUpperCase();
  const price = r2(a.price);
  const entry = r2(a.entry);
  const rows = [` PRICE : $${money(price)}`];
  if (Number.isFinite(entry) && entry !== 0) rows.push(` ENTRY : $${money(entry)}`);
  return box(`🛑 ${tf} SL HIT`.trim(), rows);
}

function allDoneBox(a: Record<string, unknown>): string {
  const tf = String(a.timeframe || '').toUpperCase();
  const entry = r2(a.entry);
  const rows = [` ENTRY : $${money(entry)}`];
  return box(`🎉 ${tf} ALL TPs DONE`.trim(), rows);
}

// Returns { text, parseMode }
function buildMessage(a: Record<string, unknown>): { text: string; parseMode: string } {
  const type = String(a.type || '').toLowerCase();

  switch (type) {
    case 'entry':
      return { text: `<pre>${escapeHtml(entryBox(a))}</pre>`, parseMode: 'HTML' };
    case 'tp':
      return { text: `<pre>${escapeHtml(tpBox(a))}</pre>`, parseMode: 'HTML' };
    case 'sl':
      return { text: `<pre>${escapeHtml(slBox(a))}</pre>`, parseMode: 'HTML' };
    case 'alldone':
      return { text: `<pre>${escapeHtml(allDoneBox(a))}</pre>`, parseMode: 'HTML' };
    case 'test':
      return { text: '🧪 Test alert\nGold Sniper Telegram delivery is working.', parseMode: 'HTML' };
    default:
      return {
        text: `<pre>${escapeHtml(`ℹ️ ${type || 'alert'}\n${JSON.stringify(a, null, 1)}`)}</pre>`,
        parseMode: 'HTML',
      };
  }
}

async function sendOne(chatId: string, text: string, parseMode: string) {
  const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: parseMode,
      disable_web_page_preview: true,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  return { chat_id: chatId, ok: resp.ok && data?.ok === true, error: data?.description ?? null };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: HEADERS });

  try {
    const body = await req.json().catch(() => ({}));
    const alert = (body.record ?? body) as Record<string, unknown>;

    if (!BOT_TOKEN) {
      return new Response(
        JSON.stringify({ success: false, skipped: true, reason: 'TELEGRAM_BOT_TOKEN not set' }),
        { status: 200, headers: HEADERS },
      );
    }
    if (CHAT_IDS.length === 0) {
      return new Response(
        JSON.stringify({ success: false, skipped: true, reason: 'TELEGRAM_CHAT_ID not set' }),
        { status: 200, headers: HEADERS },
      );
    }

    let text: string;
    let parseMode = 'HTML';
    if (typeof body.text === 'string') {
      text = body.text;
    } else {
      const built = buildMessage(alert);
      text = built.text;
      parseMode = built.parseMode;
    }

    const results = await Promise.all(CHAT_IDS.map((id) => sendOne(id, text, parseMode)));
    const sent = results.filter((r) => r.ok).length;

    return new Response(
      JSON.stringify({ success: sent > 0, sent, attempted: results.length, results, text }),
      { status: 200, headers: HEADERS },
    );
  } catch (e) {
    return new Response(JSON.stringify({ success: false, error: (e as Error).message }), {
      status: 500,
      headers: HEADERS,
    });
  }
});
