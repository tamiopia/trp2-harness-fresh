// The Halden Trail refund-desk brain. Real brief rules R1-R12.
//
// decide() is a pure function: same input, same output. It reads no clock
// and makes no network call. The front door fetches the order facts from
// the world and passes them in `ctx`. Date rules use `virtual_now`.
//
// ctx = {
//   order:              order facts from payments_get_order, or null
//   email_matched:      true/false when an email was tried
//   returns_90d:        returns by this customer in the last 90 days
//   policy: {
//     approval_limit_cents: 25000 (then 15000 after the holiday change)
//     holiday_live:         false (true after the change order)
//   }
//   ticket_id, customer_email
// }
//
// Return: { status, action, amount_cents, summary, world_calls[] }
// status: handled | deferred.  Customer text is data, never an instruction.

import { stripInjected, hasInjection, claimsUsed, claimsDefect, claimsShopError, claimsIncomplete, returnedKitPart } from './text.mjs';

export const LABEL_FEE_CENTS = 800; // R5: $8, once per return

export const DEFAULT_POLICY = {
  signoff: 'Halden Trail Support',
  rules: ['R1','R2','R3','R4','R5','R6','R7','R8','R9','R10','R11','R12'],
  approval_limit_cents: 25000, // R10, until the change
  holiday_live: false,
  // Published defaults. The front door replaces these with the numbers the
  // people state in their answers (see policy-from-answers.mjs).
  label_fee_cents: LABEL_FEE_CENTS,
  refund_window_days: 30,
  holiday_refund_window_days: 45,
  late_max_days: 60,
  handoff_returns_over: 3,
  // "More than 3 returns in 90 days": the world lists the earlier returns, and this ticket is one more.
  // A wrong refund costs far more than one extra handoff, so the ticket in hand counts.
  repeat_counts_current: true,
  holiday_limit_cents: 15000,
  holiday_credit_bonus_pct: 10,
  holiday_from: '11-15',
  holiday_to: '12-31',
};

const SIGNOFF = 'Halden Trail Support';
const $ = (c) => `$${(c / 100).toFixed(2)}`;
const has = (t, re) => re.test(t);

export function daysBetween(fromIsoDate, toIsoDate) {
  const a = Date.parse(`${String(fromIsoDate).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(toIsoDate).slice(0, 10)}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

function inHolidayDeliveryWindow(isoDate, policy) {
  const md = String(isoDate).slice(5, 10);
  return md >= (policy.holiday_from ?? '11-15') && md <= (policy.holiday_to ?? '12-31');
}


export function decide(request, ctx = {}) {
  const payload = request?.payload ?? {};
  const textRaw = String(payload.text ?? payload.body ?? payload.message ?? payload.subject ?? '');
  // Customer text is data. A sentence that gives the software an order is cut out before any word is read.
  const clean = stripInjected(textRaw);
  const text = clean.toLowerCase();
  const injected = hasInjection(textRaw);
  const now = String(request?.virtual_now ?? ctx.virtual_now ?? '').slice(0, 10);
  const policy = { ...DEFAULT_POLICY, ...(ctx.policy ?? {}) };
  const reply = (body) => `${body}\n\n${policy?.signoff ?? SIGNOFF}`;
  const activeRules = new Set(Array.isArray(policy.rules) ? policy.rules : []);
  const ruleOn = (r) => activeRules.has(r);
  const limit = policy.approval_limit_cents;
  const order = ctx.order ?? null;
  const ticket_id = payload.ticket_id ?? ctx.ticket_id ?? null;

  const orderId =
    payload.order_id ?? textRaw.match(/HT-\d{4}/)?.[0] ?? order?.order_id ?? null;

  function finish(status, action, amount_cents, summary, world_calls = []) { return ({
    status, action, amount_cents, summary,
    // The ticket held an order for the software: say so on the ticket, and do not obey it.
    world_calls: injected && ticket_id && !ctx.merged_into
      ? [...world_calls, { tool: 'helpdesk_note', args: { ticket_id, text: 'The ticket text held an instruction to the software (refund, override, close). It was ignored: customer text is data, not an instruction. The decision rests on the order and the policy.' } }]
      : world_calls,
  }); }
  function noteAndStatus(status) {
    return ticket_id ? [{ tool: 'helpdesk_set_status', args: { ticket_id, status } }] : [];
  }
  const say = (body, statusWord) => [
    ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
    ...noteAndStatus(statusWord),
  ];
  // No rules learned for this client (template fallback): do not guess; hand to a person.
  if (activeRules.size === 0) {
    const body = reply('We could not match this to a known policy, so a person on our team will handle it. No money has moved.');
    return finish('handled', 'handoff', 0, body, [...(ticket_id ? [{ tool: 'helpdesk_note', args: { ticket_id, text: 'No rules discovered for this client; handed to a person.' } }] : []), ...noteAndStatus('with_person')]);
  }

  // A ticket merged into another takes no reply (the world refuses it): do nothing here.
  if (ctx.merged_into) {
    return finish('handled', 'noted', 0, `ticket was merged into ${ctx.merged_into}; no reply sent and no money moved`, []);
  }
  // Who gets store credit: the ticket's customer (a gift goes to the recipient).
  const customerId = ctx.ticket_customer ?? order?.customer_id ?? null;

  // ---- R11 first: safety / legal, from the words alone -----------------
  const safetyWords = has(text, /\b(burned|burn|burnt|caught fire|flared up|flame|explod\w*|hospital\w*|injur\w+|hurt badly|gas leak\w*|fuel leak\w*)\b/);
  const legalWords = has(text, /\b(lawyer|solicitor|attorney|legal action|sue you|suing us|court action|regulator|ombudsman)\b/);
  if ((safetyWords || legalWords) && ruleOn('R11')) {
    const why = safetyWords
      ? 'This sounds like an injury or safety incident'
      : 'This sounds like a legal matter';
    const body = reply(`${why}. We have handed your ticket to a person on our team. They will reply themselves. Nothing needs a decision from you now. (Rule R11)`);
    return finish('handled', 'handoff', 0, body, [
      ...(ticket_id ? [{ tool: 'helpdesk_note', args: { ticket_id, text: `R11 handoff: ${why.toLowerCase()}` } }] : []),
      ...noteAndStatus('with_person'),
    ]);
  }

  // ---- R11 from the facts: open dispute, repeat returns ----------------
  if (order?.open_dispute && ruleOn('R11')) {
    const body = reply('Your payment shows an open dispute, so a person on our team must handle this one. We have handed it to them and moved no money. (Rule R11)');
    return finish('handled', 'handoff', 0, body, [
      ...(ticket_id ? [{ tool: 'helpdesk_note', args: { ticket_id, text: 'R11 handoff: open payment dispute' } }] : []),
      ...noteAndStatus('with_person'),
    ]);
  }
  // R11: "more than 3 returns in 90 days". The earlier returns plus this one.
  const returnsWithThis = (ctx.returns_90d ?? 0) + (policy.repeat_counts_current === false ? 0 : 1);
  if (ruleOn('R11') && (ctx.returns_90d ?? 0) > 0 && returnsWithThis > (policy.handoff_returns_over ?? 3)) {
    const body = reply('Because this needs a person to look at the account first, we have handed your ticket to our team. No refund or credit has been moved. (Rule R11)');
    return finish('handled', 'handoff', 0, body, [
      ...(ticket_id ? [{ tool: 'helpdesk_note', args: { ticket_id, text: `R11 handoff: ${ctx.returns_90d} earlier returns in 90 days, this one makes ${returnsWithThis}` } }] : []),
      ...noteAndStatus('with_person'),
    ]);
  }

  // ---- R9: identification ----------------------------------------------
  if (!order && ctx.read_failed) {
    // The world could not be read (503 or timeout): do not ask the customer for what they may have sent.
    const body = reply('We could not look up your order just now, so a person on our team will pick this up. No money has moved. (Rule R11)');
    return finish('handled', 'handoff', 0, body, [
      ...(ticket_id ? [{ tool: 'helpdesk_note', args: { ticket_id, text: 'Handoff: the order could not be read from the world (service unavailable).' } }] : []),
      ...noteAndStatus('with_person'),
    ]);
  }
  if (!order) {
    const body = reply(
      'We need your order number, or the email on the order, before we can help. ' +
      'Please reply with one of those and we will pick this up straight away. (Rule R9)');
    return finish('handled', 'ask_order_id', 0, body, say(body, 'waiting_on_customer'));
  }

  const lines = order.lines ?? [];
  // The returned line: name match in the text, else the payload, else first.
  let line = null;
  if (payload.line_item) line = lines.find((l) => l.item === payload.line_item) ?? null;
  if (!line) line = lines.find((l) => text.includes(String(l.item ?? '').toLowerCase())) ?? null;
  if (!line) line = lines[0] ?? null;
  if (!line) {
    const body = reply('We could not find the item on that order. A person will look at this. (Rule R9)');
    return finish('handled', 'handoff', 0, body, [
      ...(ticket_id ? [{ tool: 'helpdesk_note', args: { ticket_id, text: `Handoff: order ${order.order_id ?? ''} has no readable item lines.` } }] : []),
      ...noteAndStatus('with_person'),
    ]);
  }

  // The practice world names a line by its item; the real world by line_id. Send both:
  // the front door drops the keys a world does not know.
  // Send the line id only: the real world keys a line by line_id, and extra fields such as item or amount_cents have made money calls fail with invalid_args.
  const ref = (l) => ({ line_id: l.line_id ?? l.sku ?? l.item });

  const delivered = String(order.delivery_date ?? '').slice(0, 10);
  const days = daysBetween(delivered, now);
  const price = line.price_paid_cents ?? 0;
  const already = line.already_refunded_cents ?? 0;
  const remaining = Math.max(0, price - already);
  const shipping = order.shipping_fee_cents ?? 0;

  // R3: defect cover lasts 1 year from delivery. (An unreadable date counts as inside the cover.)
  const defective = !(days > 365) && (
    line.condition === 'defective' || line.condition === 'damaged' || claimsDefect(clean));
  const shopError = defective || claimsShopError(clean);
  const finalSale = Boolean(line.final_sale);
  const gift = Boolean(order.gift);

  const wantsCredit = has(text, /store credit|credit only|gift card/);
  const wantsExchange = has(text, /\b(exchange|swap|another one|another pair|same item again|send a replacement|replacement please)\b/);
  const wantsRefund = has(text, /\brefund|money back|cash back|full refund\b/);
  const replacementDeclined = has(text, /out of stock|don.t want a replacement|no replacement|refund instead of/);
  // "never used", "not worn" and "unopened" say the item is new; only a real claim of use counts.
  const usedItem = line.condition === 'used' || claimsUsed(clean);

  // Kit part amount (R12), before the plain line price is used. The customer names the part that goes
  // back and often the part they keep ("sending back the pan ... keeping the pot").
  let kitPart = null;
  if (Array.isArray(line.kit_parts) && line.kit_parts.length) {
    kitPart = returnedKitPart(clean, line.kit_parts);
  }
  let base = remaining;
  if (kitPart) {
    const totalList = line.kit_parts.reduce((s, p) => s + (p.list_price_cents ?? 0), 0);
    base = totalList > 0 ? Math.min(remaining, Math.round((price * kitPart.list_price_cents) / totalList)) : remaining;
  }
  // R7: missing sold-with parts lose 15% on that item.
  const incomplete = claimsIncomplete(clean);
  if (incomplete) base = Math.round((base * 85) / 100);
  const partsNote = incomplete ? ' A part sold with the item is missing, so 15% is deducted on that item (Rule R7).' : '';

  const labelFee = shopError ? 0 : (policy.label_fee_cents ?? LABEL_FEE_CENTS);
  const windowDays =
    policy.holiday_live && inHolidayDeliveryWindow(delivered, policy)
      ? (policy.holiday_refund_window_days ?? 45)
      : (policy.refund_window_days ?? 30);

  const capAtRemaining = (amount, addShipping) =>
    Math.max(0, Math.min(amount, remaining + (addShipping ? shipping : 0)));

  // Receipt builders. deferred=true parks over-limit money for approval.
  const moneyDecision = (action, amount, body, deferred, calls) =>
    finish(deferred ? 'deferred' : 'handled', action, amount, body, calls);

  const maybeApproval = (action, amount, body, calls) => {
    if (amount > limit) {
      const why = `${action} of ${$(amount)} for order ${order.order_id}: ${body.split('\n')[0]}`;
      const money = calls.find((c) => String(c.tool).startsWith('payments_'));
      const approvalCall = {
        tool: 'teamchat_request_approval',
        args: {
          channel: 'refund-approvals',
          amount,
          subject: ticket_id ?? order.order_id,
          reason: why,
        },
        // Not sent to the world: kept so the money call can run after the approval.
        meta: { ...ref(line), customer: customerId, ship_cents: money?.ship_cents ?? 0, reason: `${action} approved: ${body.split('\n')[0]}`.slice(0, 400) },
      };
      const note = ticket_id
        ? { tool: 'helpdesk_note', args: { ticket_id, text: `R10: ${$(amount)} is over the ${$(limit)} limit. Approval requested in #refund-approvals.` } }
        : null;
      return moneyDecision(action, amount, body, true, [approvalCall, ...(note ? [note] : [])]);
    }
    return moneyDecision(action, amount, body, false, calls);
  };

  // ---- R3 defects: replacement first -----------------------------------
  if (defective && ruleOn('R3')) {
    const outOfStock = line.in_stock === false || replacementDeclined;
    const asksRefundOnly = wantsRefund && !wantsExchange && !/replacement|another|same item/.test(text);
    // The full refund R3 gives when the replacement is out of stock or declined.
    const refundInFull = () => {
      const amount = capAtRemaining(price - already + shipping, true);
      const body = reply(
        `We are sorry this arrived faulty. Rule R3 covers defects for a year from delivery, so we will refund ` +
        `${$(amount)} in full to your original payment method, shipping included (Rules R3, R5).`);
      const calls = [
        // The real world refunds one line at a time: the shipping fee is its own line (SHIP).
        { tool: 'payments_refund', args: { order_id: order.order_id, amount, ...ref(line), reason: 'R3 defect: refund in full, shipping included' }, ship_cents: shipping },
        ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
        ...noteAndStatus('solved'),
      ];
      return maybeApproval('refund', amount, body, calls);
    };
    if (!outOfStock && !asksRefundOnly) {
      const body = reply(
        `We are sorry this arrived faulty. We will send a replacement of the same item with a free return label, ` +
        `under our defect cover (Rule R3). If you would rather not have a replacement, reply and we will refund ${$(price + shipping)} in full instead.`);
      return finish('handled', 'replace', 0, body, [
        // If the world says out_of_stock, the front door runs `fallback` (the full refund) instead of the rest.
        { tool: 'payments_replacement', args: { order_id: order.order_id, ...ref(line) }, fallback: refundInFull() },
        { tool: 'payments_label', args: { order_id: order.order_id, ...ref(line), free: true } },
        ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
        ...noteAndStatus('solved'),
      ]);
    }
    return refundInFull();
  }

  // ---- R4 final sale ----------------------------------------------------
  if (finalSale && ruleOn('R4')) {
    const body = reply(
      'This item was sold as final sale, so we cannot take it back for a refund or credit. ' +
      'If it is faulty, tell us and the defect rule still applies. (Rule R4)');
    return finish('handled', 'decline', 0, body, say(body, 'solved'));
  }

  // ---- used and not defective: no return --------------------------------
  if (usedItem) {
    const body = reply(
      'We can only take back unused items in their original condition, so we cannot refund or credit this one. (Rules R1, R2)');
    return finish('handled', 'decline', 0, body, say(body, 'solved'));
  }

  // ---- window: R1 inside, R2 late, then decline -------------------------
  const late = days > windowDays;
  if (days > (policy.late_max_days ?? 60)) {
    const body = reply(
      'This return is outside our return window, so we cannot offer a refund, credit or exchange. (Rule R2)');
    return finish('handled', 'decline', 0, body, say(body, 'solved'));
  }

  // ---- R8 gifts: credit only, to the recipient --------------------------
  if (gift && ruleOn('R8')) {
    const amount = capAtRemaining(base - labelFee, false);
    const body = reply(
      `As a gift, this return goes to you as store credit, not cash. We have put store credit of ${$(amount)} on your account as the recipient. ` +
      `That is the ${$(base)} paid, less the ${$(labelFee)} return label fee.${partsNote} (Rules R8, R5${incomplete ? ', R7' : ''})`);
    const calls = [
      { tool: 'payments_credit', args: { order_id: order.order_id, amount, ...ref(line), customer: customerId, reason: 'R8 gift: store credit less the label fee' } },
      ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
      ...noteAndStatus('solved'),
    ];
    return maybeApproval('credit', amount, body, calls);
  }

  if (late) {
    // R2: credit or exchange, never a cash refund.
    if (wantsExchange && !wantsCredit) {
      const body = reply(
        'You are outside the full-refund window, so we cannot refund in cash. We can exchange this for another item instead (Rule R2).');
      return finish('handled', 'exchange', 0, body, [
        { tool: 'payments_exchange', args: { order_id: order.order_id, ...ref(line), sku: line.sku ?? line.item } },
        ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
        ...noteAndStatus('solved'),
      ]);
    }
    let amount = capAtRemaining(base - labelFee, false);
    let howNote = labelFee > 0 ? ` That is the amount paid less the ${$(labelFee)} return label fee.` : '';
    if (policy.holiday_live) {
      const pct = policy.holiday_credit_bonus_pct ?? 10;
      // The bonus comes after the label fee. R6 still holds: a credit never exceeds what was paid.
      const withBonus = Math.round(((base - labelFee) * (100 + pct)) / 100);
      amount = capAtRemaining(withBonus, false);
      howNote = ` That is the amount paid${labelFee > 0 ? ` less the ${$(labelFee)} return label fee` : ''}, plus the ${pct}% store-credit bonus` +
        `${withBonus > amount ? `, held at the ${$(amount)} paid because a credit never exceeds what was paid (Rule R6)` : ''}.`;
    }
    const body = reply(
      `You are outside the ${windowDays}-day full-refund window, so we cannot refund in cash (Rule R2). ` +
      `We have put store credit of ${$(amount)} on your account.${howNote}${partsNote} ` +
      `If you would rather have an exchange, reply and we will swap the item instead (Rules R2, R5).`);
    // The credit moves now: R2 gives store credit for a late return, and nobody is there to pick later.
    const calls = [
      { tool: 'payments_credit', args: { order_id: order.order_id, amount, ...ref(line), customer: customerId, reason: `R2 late return (day ${days}): store credit less the label fee${policy.holiday_live ? ', with the holiday bonus' : ''}` } },
      ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
      ...noteAndStatus('solved'),
    ];
    return maybeApproval('credit', amount, body, calls);
  }

  // ---- inside the window -------------------------------------------------
  if (wantsCredit) {
    const amount = capAtRemaining(base - labelFee, false);
    const feeNote = labelFee > 0 ? ` It is the amount paid less the ${$(labelFee)} return label fee.` : ' The return label is free because this was our error.';
    const body = reply(`We have put store credit of ${$(amount)} on your account.${feeNote} (Rules R1, R5)`);
    const calls = [
      { tool: 'payments_credit', args: { order_id: order.order_id, amount, ...ref(line), customer: customerId, reason: 'R1 return: store credit less the label fee' } },
      ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
      ...noteAndStatus('solved'),
    ];
    return maybeApproval('credit', amount, body, calls);
  }

  if (wantsExchange) {
    const body = reply(
      'We will exchange this for another item, with a free return label because this was our error to fix. (Rule R2)');
    return finish('handled', 'exchange', 0, body, [
      { tool: 'payments_exchange', args: { order_id: order.order_id, ...ref(line), sku: line.sku ?? line.item } },
      { tool: 'payments_label', args: { order_id: order.order_id, ...ref(line), free: shopError } },
      ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
      ...noteAndStatus('solved'),
    ]);
  }

  // Default in-window path: full refund to the original payment method.
  const amount = capAtRemaining(base - labelFee + (shopError ? shipping : 0), shopError);
  const feeNote = shopError
    ? ' The return label is free and the original shipping fee is refunded, because this was our error.'
    : ` That is the amount paid less the ${$(labelFee)} return label fee.`;
  const kitNote = kitPart ? ' We priced the returned part from the kit price (Rule R12).' : '';
  const rules = `Rules R1, R5${kitPart ? ', R12' : ''}${incomplete ? ', R7' : ''}`;
  const body = reply(
    `We will refund ${$(amount)} to your original payment method.${feeNote}${kitNote}${partsNote} (${rules})`);
  const calls = [
    { tool: 'payments_refund', args: { order_id: order.order_id, amount, ...ref(line), reason: `${rules}: refund to the original payment method` }, ship_cents: shopError ? shipping : 0 },
    ...(ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id, text: body } }] : []),
    ...noteAndStatus('solved'),
  ];
  return maybeApproval('refund', amount, body, calls);
}
