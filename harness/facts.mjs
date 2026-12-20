// Reads what the world says, from either world and from any plausible answer shape.
// Pure functions: no network, no clock. See tools/facts-test.mjs.
//
// The real world wraps answers as { ok, data, error, grade }, and data is a
// tool envelope { status, replayed, response, tool } whose real payload sits in
// `response`. helpdesk_get_ticket answers { ticket_id, ticket, text, replies,
// merged_into } (the message is the TOP-LEVEL text; ticket.text is empty).
// payments_get_order keeps `lines` inside a nested `order`. The practice world
// answers flat objects.

export const unwrap = (r) => {
  let v = r;
  for (let i = 0; i < 4; i += 1) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) break;
    if (v.ok === true && v.data != null) { v = v.data; continue; }
    const envelope = v.status === 'ok' || 'replayed' in v || 'tool' in v;
    if (envelope && v.response != null && typeof v.response === 'object') { v = v.response; continue; }
    break;
  }
  return v;
};

// First value that is really there: not undefined, null or an empty string.
// (`??` keeps '' and so lost the ticket text. This does not.)
export const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');

export function truthy(v) {
  if (v && typeof v === 'object') return Object.keys(v).length ? truthy(v.open ?? v.active ?? v.value ?? true) : false;
  if (typeof v === 'string') return !/^(false|no|0|none|null|n\/a)$/i.test(v.trim()) && v.trim() !== '';
  return Boolean(v);
}

// Whole numbers are cents. A string with a dot or a $ is dollars.
export function cents(v) {
  if (typeof v === 'number') return Math.round(v);
  const s = String(v ?? '').trim();
  if (/^-?\d+$/.test(s)) return Number(s);
  const n = Number(s.replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

// A 503 as the practice world sends it, or as the real world sends it ({ ok:false, error:{ code } }).
export const isUnavailable = (r) => r?.http_status === 503 || r?.error === 'service_unavailable'
  || r?.error?.code === 'service_unavailable' || r?.error?.http_status === 503;

const TRANSIENT_CODES = /^(service_unavailable|unavailable|timeout|rate_limited|busy|try_again|temporarily_unavailable|upstream_error)$/i;
const TRANSIENT_TEXT = /try again|call failed|temporar\w*|busy|unavailable|timed? ?out|overload|service error/i;
// An answer that says "try again": the call may well work a moment later.
export const isTransientAnswer = (r) => isUnavailable(r) || (r?.ok === false &&
  (TRANSIENT_CODES.test(String(r.error?.code ?? '')) || TRANSIENT_TEXT.test(String(r.error?.message ?? r.error ?? ''))));
// A thrown error that is the network or a 5xx, not a refusal.
export const isTransient = (e) => /HTTP (5\d\d|429)|timeout|timed out|aborted|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network|503|try again|call failed/i.test(String(e?.message ?? e));

// A read that came back as an error answer, not as facts.
export const isFailure = (r) => !r || typeof r !== 'object' || r.ok === false || (r.error != null && r.error !== false);

// ---------------------------------------------------------------- ticket
export function normalizeTicket(raw) {
  const t = unwrap(raw);
  if (!t || typeof t !== 'object') return { text: '', customer: null, email: null, order_id: null, merged_into: null, status: null, replies: [], keys: [] };
  const inner = t.ticket && typeof t.ticket === 'object' && !Array.isArray(t.ticket) ? t.ticket : {};
  const who = pick(inner.customer, t.customer, inner.customer_id, t.customer_id);
  const mail = pick(inner.email, t.email, inner.customer_email, t.customer_email);
  return {
    email: typeof mail === 'string' && mail.includes('@') ? mail : null,
    text: String(pick(t.text, inner.text, t.body, inner.body, t.message, inner.message, t.description, inner.description) ?? ''),
    customer: who && typeof who === 'object' ? (pick(who.id, who.customer_id) ?? null) : (who ?? null),
    order_id: pick(inner.order_id, t.order_id, typeof inner.order === 'string' ? inner.order : undefined, typeof t.order === 'string' ? t.order : undefined) ?? null,
    merged_into: pick(t.merged_into, inner.merged_into, inner.merged_into_ticket, t.merged_into_ticket) ?? null,
    status: pick(inner.status, t.status) ?? null,
    replies: Array.isArray(t.replies) ? t.replies : (Array.isArray(inner.replies) ? inner.replies : []),
    keys: Object.keys(t),
  };
}

// ---------------------------------------------------------------- order
// Puts a nested `order` and its siblings (such as `lines`) into one flat object.
export function flattenOrder(raw) {
  const o = unwrap(raw);
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const inner = o.order && typeof o.order === 'object' && !Array.isArray(o.order) ? unwrap(o.order) : null;
  const merged = { ...o };
  delete merged.order;
  if (inner) for (const [k, v] of Object.entries(inner)) if (v !== null && v !== undefined && v !== '') merged[k] = v;
  const names = ['lines', 'line_items', 'items', 'order_lines', 'products'];
  const found = [];
  for (const src of [o, inner]) if (src) for (const n of names) if (src[n] != null) found.push(src[n]);
  let lines = found.find((c) => Array.isArray(c) && c.length) ?? found.find((c) => Array.isArray(c)) ?? null;
  if (!lines) {
    // lines keyed by line id: { L1: {...}, SHIP: {...} }
    const map = found.find((c) => c && typeof c === 'object' && !Array.isArray(c) && Object.values(c).length && Object.values(c).every((v) => v && typeof v === 'object'));
    if (map) lines = Object.entries(map).map(([k, v]) => ({ line_id: k, ...v }));
  }
  if (lines) merged.lines = lines;
  return merged;
}

// Reads an order from either world.
//   practice world: customer_email, delivery_date, shipping_fee_cents, lines[{ item, price_paid_cents, ... }]
//   real world:     customer (id), email, delivered_on, gift, dispute_open,
//                   lines[{ line_id, sku, name, paid, list_price, final_sale, kit, refunded, credited, remaining }]
//                   and the shipping fee is the line SHIP.
export function normalizeOrder(raw, fallbackId = null) {
  const out = flattenOrder(raw);
  if (!out) return null;
  if (!out.order_id && fallbackId) out.order_id = fallbackId;
  const od = unwrap(out.dispute);
  out.open_dispute = truthy(out.open_dispute ?? out.dispute_open ?? out.has_open_dispute ?? (od && typeof od === 'object' ? od.open : od));
  if (out.customer_id == null) out.customer_id = typeof out.customer === 'string' ? out.customer : (out.customer?.id ?? out.customer?.customer_id ?? null);
  if (out.customer_email == null) out.customer_email = out.email ?? (typeof out.customer === 'object' ? out.customer?.email : null) ?? null;
  const day = pick(out.delivery_date, out.delivered_at, out.delivered_on, out.delivery_date_iso);
  out.delivery_date = day && typeof day === 'object' ? (pick(day.date, day.day, day.value) ?? null) : (day ?? null);
  if (out.shipping_fee_cents == null) out.shipping_fee_cents = cents(pick(out.shipping_cents, out.shipping, out.shipping_fee) ?? 0);
  if (typeof out.shipping_fee_cents === 'string') out.shipping_fee_cents = cents(out.shipping_fee_cents);
  if (out.gift == null && out.is_gift != null) out.gift = truthy(out.is_gift);
  out.gift = truthy(out.gift);
  if (Array.isArray(out.lines)) {
    const all = out.lines.filter((l) => l && typeof l === 'object').map((l) => {
      const paid = cents(l.price_paid_cents ?? l.paid ?? l.paid_cents ?? l.price_cents ?? l.price ?? l.unit_price_cents ?? l.total_cents ?? 0);
      // Money already out on the line: refunds and credits. `remaining` (real world) is the exact answer.
      let already = cents(l.already_refunded_cents ?? l.refunded ?? l.refunded_cents ?? l.refunded_amount_cents ?? 0) + cents(l.credited ?? l.credited_cents ?? 0);
      if (l.remaining != null) already = Math.max(0, paid - cents(l.remaining));
      const kit = l.kit_parts ?? l.kit ?? l.parts ?? l.kit_lines ?? null;
      const line = {
        ...l,
        line_id: pick(l.line_id, l.id, l.sku) ?? null,
        item: pick(l.item, l.name, l.title, l.sku, l.product) ?? 'item',
        price_paid_cents: paid,
        already_refunded_cents: already,
        final_sale: truthy(l.final_sale ?? l.is_final_sale ?? false),
        condition: pick(l.condition, l.item_condition) ?? 'unused',
        kit_parts: Array.isArray(kit) && kit.length
          ? kit.map((p) => ({ ...p, part: pick(p.part, p.name, p.item, p.sku), sku: p.sku ?? null, list_price_cents: cents(p.list_price_cents ?? p.list_price ?? p.price_cents ?? p.price ?? 0) }))
          : null,
      };
      if (line.in_stock == null && l.out_of_stock != null) line.in_stock = !truthy(l.out_of_stock);
      return line;
    });
    // The real world lists the shipping fee as a line called SHIP: it is not a returnable item.
    const ship = all.find((l) => String(l.line_id ?? l.sku ?? '').toUpperCase() === 'SHIP');
    if (ship) out.shipping_fee_cents = Math.max(0, ship.price_paid_cents - ship.already_refunded_cents);
    out.lines = all.filter((l) => l !== ship);
  }
  return out;
}
