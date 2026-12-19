// Gold Sniper — Telegram alert delivery
// Triggered by a Postgres trigger on public.alerts (see sql/telegram_trigger.sql)
// or called directly with { type, timeframe, direction, entry, sl, tp, price, tpNum, tpPrice, cycle }
// Secrets required: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (comma-separated for multiple chats)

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

// alerts.tp is a JSONB object on entry alerts: { atr, rsi, tp1, tp2, tp3, aiReason, ... }
// On older rows it can be a plain number. Handle both.
function tpLines(tp: unknown): string[] {
  if (tp && typeof tp === 'object') {
    const o = tp as Record<string, unknown>;
    const out: string[] = [];
    if (Number(o.tp1)) out.push(`TP1 $${money(o.tp1)}`);
    if (Number(o.tp2)) out.push(`TP2 $${money(o.tp2)}`);
    if (Number(o.tp3)) out.push(`TP3 $${money(o.tp3)}`);
    if (out.length === 0 && Number(o.tp)) out.push(`TP $${money(o.tp)}`);
    return out;
  }
  const v = Number(tp);
  return Number.isFinite(v) && v > 0 ? [`TP $${money(v)}`] : [];
}

function buildMessage(a: Record<string, unknown>): string {
  const type = String(a.type || '').toLowerCase();
  const tf = String(a.timeframe || '').toUpperCase();
  const dir = String(a.direction || '').toUpperCase();
  const cycle = a.cycle ? `#${a.cycle}` : '';
  const entry = money(a.entry);

  switch (type) {
    case 'entry':
      return [
        `🟢 ENTRY ${tf} ${dir}`.trim(),
        `Entry $${entry}`,
        a.sl ? `SL $${money(a.sl)}` : '',
        ...tpLines(a.tp),
        cycle,
      ].filter(Boolean).join('\n');

    case 'tp': {
      const n = a.tp_num ?? a.tpNum ?? '?';
      const px = a.tp_price ?? a.tpPrice ?? a.price;
      return [
        `✅ TP${n} HIT ${tf}`.trim(),
        `Price $${money(px)}`,
        `Entry $${entry}`,
        cycle,
      ].filter(Boolean).join('\n');
    }

    case 'sl':
      return [
        `🛑 SL HIT ${tf}`.trim(),
        `Price $${money(a.price)}`,
        `Entry $${entry}`,
        cycle,
      ].filter(Boolean).join('\n');

    case 'alldone':
      return [
        `🎉 ALL TPs DONE ${tf}`.trim(),
        entry !== '?' ? `Entry $${entry}` : '',
        cycle,
      ].filter(Boolean).join('\n');

    case 'test':
      return `🧪 Test alert\nGold Sniper Telegram delivery is working.`;

    default:
      return `ℹ️ ${type || 'alert'} ${tf} ${dir}\n${JSON.stringify(a)}`.trim();
  }
}

async function sendOne(chatId: string, text: string) {
  const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  const data = await resp.json().catch(() => ({}));
  return { chat_id: chatId, ok: resp.ok && data?.ok === true, error: data?.description ?? null };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: HEADERS });

  try {
    const body = await req.json().catch(() => ({}));
    // pg_net trigger sends the row wrapped as { record: {...} }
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
