// Gold Sniper — Telegram alert delivery (plain text + symbols, no frame)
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

function r2(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

function money(v: unknown): string {
  const n = r2(v);
  return Number.isFinite(n) && n !== 0 ? n.toFixed(2) : '?';
}

function signed(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
}

// alerts.tp is a JSONB object on entry rows: { atr, rsi, tp1, tp2, tp3, ... }
// Older rows may carry a plain number.
function tpLevels(tp: unknown): number[] {
  if (tp && typeof tp === 'object') {
    const o = tp as Record<string, unknown>;
    const out = [Number(o.tp1), Number(o.tp2), Number(o.tp3)]
      .filter((n) => Number.isFinite(n) && n !== 0);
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

function buildMessage(a: Record<string, unknown>): string {
  const type = String(a.type || '').toLowerCase();
  const tf = String(a.timeframe || '').toUpperCase();
  const dir = String(a.direction || '').toUpperCase();

  switch (type) {
    case 'entry': {
      const entry = r2(a.entry);
      const sl = r2(a.sl);
      const tps = tpLevels(a.tp).map(r2);
      const icon = dir === 'SELL' ? '🔴' : '🟢';

      const lines = [`${icon} ${tf} ${dir} SIGNAL`.trim(), `💰 ENTRY : $${money(entry)}`];
      if (Number.isFinite(sl) && sl !== 0) {
        lines.push(`🛑 SL : $${money(sl)} (${signed(entry - sl)})`);
      }
      tps.forEach((tp, i) => {
        const r = Number.isFinite(sl) && sl !== 0 ? rMultiple(entry, sl, tp) : '';
        lines.push(`🎯 TP${i + 1} : $${money(tp)}${r ? ` ${r}` : ''}`);
      });
      return lines.join('\n');
    }

    case 'tp': {
      const n = a.tp_num ?? a.tpNum ?? '';
      const px = a.tp_price ?? a.tpPrice ?? a.price;
      const entry = r2(a.entry);
      const lines = [`🔥 ${tf} TP${n} HIT`.trim(), `PRICE : $${money(px)}`];
      if (Number.isFinite(entry) && entry !== 0) lines.push(`ENTRY : $${money(entry)}`);
      return lines.join('\n');
    }

    case 'sl': {
      const entry = r2(a.entry);
      const lines = [`🛑 ${tf} SL HIT`.trim(), `PRICE : $${money(a.price)}`];
      if (Number.isFinite(entry) && entry !== 0) lines.push(`ENTRY : $${money(entry)}`);
      return lines.join('\n');
    }

    case 'alldone': {
      const entry = r2(a.entry);
      const lines = [`🎉 ${tf} ALL TPs DONE`.trim()];
      if (Number.isFinite(entry) && entry !== 0) lines.push(`ENTRY : $${money(entry)}`);
      return lines.join('\n');
    }

    case 'test':
      return '🧪 Test alert\nGold Sniper Telegram delivery is working.';

    default:
      return `ℹ️ ${type || 'alert'} ${tf} ${dir}\n${JSON.stringify(a)}`.trim();
  }
}

async function sendOne(chatId: string, text: string) {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  };
  const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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

    const text = typeof body.text === 'string' ? body.text : buildMessage(alert);
    const results = await Promise.all(CHAT_IDS.map((id) => sendOne(id, text)));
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
