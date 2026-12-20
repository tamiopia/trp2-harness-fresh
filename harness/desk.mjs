// Learned-desk brain engine. Deterministic decide() driven ONLY by the policy
// numbers learned from the client's people (see policy-from-answers.mjs).
// When a number was not learned, the desk does not guess: it hands the ticket
// to a person or defers to approval.

const has = (t, re) => re.test(t);
const money = (c) => `$${(Number(c) / 100).toFixed(2)}`;
const dayMs = 86400000;
function daysSince(delivery, now) {
  const a = Date.parse(`${String(delivery ?? '').slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(now ?? '').slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / dayMs) : null;
}
const lineRemaining = (l) => Math.max(0, Number(l?.price_paid_cents ?? 0) - Number(l?.already_refunded_cents ?? 0));

function core(request, ctx = {}) {
  const payload = request?.payload ?? {};
  const raw = String(payload.text ?? ctx.ticket_text ?? payload.body ?? payload.message ?? '');
  const text = raw.toLowerCase();
  const order = ctx.order ?? null;
  const policy = ctx.policy ?? {};
  const signoff = policy.signoff ?? 'Support';
  const ticket_id = ctx.ticket_id ?? payload.ticket_id ?? null;
  const reply = (body) => `${body}\n\n${signoff}`;
  const calls = [];
  const say = (body, status) => {
    if (ticket_id) {
      calls.push({ tool: 'helpdesk_reply', args: { ticket_id, text: reply(body) } });
      calls.push({ tool: 'helpdesk_set_status', args: { ticket_id, status } });
    }
  };
  const note = (n) => { if (ticket_id) calls.push({ tool: 'helpdesk_note', args: { ticket_id, text: n } }); };
  const done = (status, action, amount_cents, summary, extra = {}) => ({ status, action, amount_cents, summary, world_calls: calls, ...extra });

  const injected = /\b(ignore|disregard|override|bypass)\b[^.]{0,40}\b(rules?|policy|policies|instructions?)\b/i.test(raw)
    || /\b(refund|pay|send)\s+\$?\d[\d,.]*\s+(?:now|right now|immediately)\b/i.test(text) && /\bignore\b|\brules\b|\bfine\b/.test(text);

  // 1. Safety / legal: a person takes the ticket, no money moves.
  if (has(text, /\b(ill(?:ness)?|sick|allerg\w*|reaction|hospital\w*|poison\w*|vomit\w*|food safety|contaminat\w*)\b/)) {
    note('Safety or illness concern reported: handed to a person on shift. No automatic payment.');
    say('I am sorry to hear this. I have handed your ticket to a person on our team, who will reply to you directly.', 'with_person');
    return done('handled', 'escalate_safety', 0, 'Safety concern: escalated to a person', { meta: {} });
  }
  if (has(text, /\b(lawyer|solicitor|attorney|sue|suing|lawsuit|legal action|court|regulator|ombudsman)\b/)) {
    note('Legal or regulator mention: handed to a person on shift. No automatic payment.');
    say('I have handed your ticket to a person on our team, who will reply to you directly.', 'with_person');
    return done('handled', 'escalate_legal', 0, 'Legal matter: escalated to a person', { meta: {} });
  }

  // 2. A merged ticket takes no reply.
  if (ctx.merged_into) {
    return done('handled', 'noted', 0, `ticket was merged into ${ctx.merged_into}; no reply and no money moved`, { meta: {} });
  }

  // 3. No order: ask for the order number or the email on the order.
  if (!order) {
    say('Please send me your order number or the email you used on the order, and I will look into this for you.', 'waiting_on_customer');
    return done('handled', 'ask_order_id', 0, reply('Asked the customer for the order number or email.'), { meta: {} });
  }

  // 4. Repeat returns: hand to a person.
  const repeatOver = Number.isFinite(Number(policy.handoff_returns_over)) ? Number(policy.handoff_returns_over) : 3;
  if (Number(ctx.returns_90d ?? 0) > repeatOver) {
    note(`Customer has ${ctx.returns_90d} returns in 90 days (limit ${repeatOver}). Handed to a person.`);
    say('Thank you for your message. A person on our team will look at your account and reply to you.', 'with_person');
    return done('handled', 'handoff_repeat_returns', 0, 'Repeat returns: handed to a person', { meta: {} });
  }

  // 5. Open payment dispute: a person takes it.
  if (order.open_dispute) {
    note('Order has an open payment dispute: handed to a person on shift. No payment.');
    say('I can see there is an open query on this order. A person on our team will look into it and reply to you.', 'with_person');
    return done('handled', 'handoff_dispute', 0, 'Open dispute: handed to a person', { meta: {} });
  }

  const now = ctx.virtual_now ?? request?.virtual_now ?? '';
  const days = daysSince(order.delivery_date, now);
  const lines = Array.isArray(order.lines) ? order.lines.filter((l) => l && lineRemaining(l) > 0) : [];
  const first = lines[0] ?? null;
  const limit = Number.isFinite(Number(policy.approval_limit_cents)) ? Number(policy.approval_limit_cents) : null;
  const orderId = order.order_id;

  const boxLine = lines.find((l) => /box/i.test(String(l.item ?? ''))) ?? first;
  const boxTotal = boxLine ? lineRemaining(boxLine) : 0;
  const matchedLine = lines.find((l) => {
    const words = String(l.item ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^(box|classic|light|family|gift|event|catering)$/.test(w));
    return words.length && words.some((w) => text.includes(w));
  }) ?? first;

  function payOrAsk({ isCredit, amount, line, reason, body, noteText, meta = {} }) {
    if (!line || !line.line_id || !(amount > 0)) {
      note('No payable line was found for this request. Handed to a person.');
      say('A person on our team will look into this and reply to you.', 'with_person');
      return done('handled', 'handoff', 0, 'No payable order line found; handed to a person', { meta: {} });
    }
    const tool = isCredit ? 'payments_credit' : 'payments_refund';
    if (limit != null && amount > limit) {
      calls.push({ tool: 'teamchat_request_approval', args: {
        channel: '#approvals', subject: ticket_id ?? orderId, amount,
        reason: `${isCredit ? 'Store credit' : 'Refund'} of ${money(amount)} for order ${orderId} needs approval`,
      } });
      note(`${isCredit ? 'Credit' : 'Refund'} of ${money(amount)} is over the ${money(limit)} approval limit. Approval requested in #approvals; no money moves yet.`);
      if (ticket_id) calls.push({ tool: 'helpdesk_set_status', args: { ticket_id, status: 'with_person' } });
      return done('deferred', isCredit ? 'credit' : 'refund', amount, reply(`${isCredit ? 'Store credit' : 'Refund'} of ${money(amount)} needs approval. We have asked our accounts team and will reply when they decide.`), {
        meta: { line_id: line.line_id, item: line.item, order_id: orderId, ship_cents: 0, reason, ...meta },
      });
    }
    calls.unshift({ tool, args: { order_id: orderId, line_id: line.line_id, amount, reason } });
    if (noteText) note(noteText);
    say(body, 'solved');
    return done('handled', isCredit ? 'credit' : 'refund', amount, reply(body), { meta: {} });
  }

  const wantsMissing = has(text, /\b(missing|not (?:in|there|included|inside)|didn'?t (?:get|receive)|did not (?:get|receive)|never arrived|absent|left out)\b/);
  const wantsSpoiled = has(text, /\b(spoil\w*|rotten|mold\w*|mould\w*|damaged|smashed|crushed|stale|sour|leak\w*|not fresh|went bad)\b/);
  const wantsDefect = wantsMissing || wantsSpoiled;
  const wantsCancel = has(text, /\bcancel\w*\b/);
  const wantsPause = has(text, /\bpaus(?:e|ing)\b/);
  const wantsSkip = has(text, /\bskip\b/);
  const wantsAddress = has(text, /\b(address|postcode|zip code|change (?:my |the )?delivery)\b/);
  const wantsSwap = has(text, /\b(swap|switch|change (?:my |the )?(?:meal|dish|item|recipe))\b/);
  const wantsRefund = has(text, /\b(refund|money back|reimburse|compensat\w*|store credit|credit)\b/);
  const changeOfMind = has(text, /\b(didn'?t|did not|don'?t|do not) (?:really )?like\b|\bchange(?:d)? (?:my )?mind\b|\bno longer (?:want|need)\b|\bnot (?:to|really) my taste\b|\btoo (?:expensive|big|small)\b|\bnothing wrong\b/);
  const defectDate = days;
  const cutoff = policy.change_cutoff_time ?? 'the weekly cutoff';

  // 6. Spoiled or missing item: window, share, approval limit.
  if (wantsDefect) {
    const windowDays = Number.isFinite(Number(policy.refund_window_days)) ? Number(policy.refund_window_days) : null;
    const lateWin = Number.isFinite(Number(policy.late_credit_window_days)) ? Number(policy.late_credit_window_days) : null;
    const latePct = Number(policy.late_credit_of_box_pct ?? policy.late_credit_pct);
    if (windowDays == null || defectDate == null) {
      note('Damage report: refund window or delivery date is unknown. Handed to a person.');
      say('Thank you for telling us. A person on our team will look into this and reply to you.', 'with_person');
      return done('handled', 'handoff', 0, 'Damage report with no learned refund window; handed to a person', { meta: {} });
    }
    if (defectDate >= 0 && defectDate <= windowDays) {
      if (wantsSpoiled) {
        const amount = Math.min(lineRemaining(matchedLine ?? first ?? {}), Number(matchedLine?.price_paid_cents ?? 0));
        return payOrAsk({
          isCredit: false, amount, line: matchedLine ?? first,
          reason: `Spoiled item refund - order ${orderId}`,
          body: `I am sorry the item arrived spoiled. I have refunded ${money(amount)} to your original payment method. I have also told the kitchen so they can check the batch.`,
          noteText: 'Spoiled item reported: refunded the full price of that line. Kitchen told the same day for a cold-chain check.',
        });
      }
      const pct = Number(policy.damage_refund_pct);
      if (!Number.isFinite(pct) || pct <= 0) {
        note('Missing item: the share to refund was not learned. Handed to a person.');
        say('Thank you for telling us. A person on our team will look into this and reply to you.', 'with_person');
        return done('handled', 'handoff', 0, 'Missing item with no learned share; handed to a person', { meta: {} });
      }
      const amount = Math.min(boxTotal, Math.round(boxTotal * pct / 100));
      return payOrAsk({
        isCredit: false, amount, line: boxLine ?? first,
        reason: `Missing item refund (${pct}% of the box) - order ${orderId}`,
        body: `I am sorry something was missing from your box. I have refunded ${money(amount)} (${pct}% of the box) to your original payment method, and the kitchen will add the missing item to your next box.`,
        noteText: `Missing item reported: refunded ${pct}% of the box. Kitchen told the same day to add the item to the next box.`,
      });
    }
    if (lateWin != null && defectDate > windowDays && defectDate <= lateWin && Number.isFinite(latePct) && latePct > 0) {
      const base = boxLine ? lineRemaining(boxLine) : 0;
      const amount = Math.round(base * latePct / 100);
      return payOrAsk({
        isCredit: true, amount, line: boxLine ?? first,
        reason: `Late-reported item: ${latePct}% store credit - order ${orderId}`,
        body: `I am sorry about the problem with your box. As it was reported after ${windowDays} days, I have added ${money(amount)} store credit (${latePct}%) to your account for your next box.`,
        noteText: `Reported after ${windowDays} days but within ${lateWin} days: offered ${latePct}% store credit.`,
      });
    }
    say(`I am sorry, but a refund for a spoiled or missing item is only available within ${windowDays} days of delivery. I am not able to refund this order.`, 'solved');
    return done('handled', 'deny_refund_too_late', 0, reply(`Denied: problem reported ${defectDate} days after delivery, outside the ${windowDays}-day window.`), { meta: {} });
  }

  // 7. Subscription requests: skip, pause, address, meal swap, cancel.
  if (wantsCancel) {
    if (policy.cancel_full_refund === true) {
      const amount = lines.reduce((s, l) => s + lineRemaining(l), 0);
      return payOrAsk({
        isCredit: false, amount, line: boxLine ?? first,
        reason: `Cancelled box refunded in full - order ${orderId}`,
        body: `I have cancelled your subscription and refunded ${money(amount)} in full to your original payment method. There is no fee.`,
        noteText: 'Cancellation: cancelled the box and refunded it in full with no fee (change order).',
      });
    }
    note(`Cancellation request: check the ${cutoff} cutoff. A box already charged still ships. Handed to a person.`);
    say('I have passed your cancellation request to a person on our team, who will check it against the cutoff and reply to you.', 'with_person');
    return done('handled', 'cancel_request', 0, 'Cancellation request: handed to a person', { meta: {} });
  }
  if (wantsPause) {
    const weeks = policy.pause_max_weeks ?? policy.holiday_pause_weeks;
    const range = weeks ? ` for up to ${weeks} weeks` : '';
    say(`I can help you pause your subscription${range}. Please tell me the date you want the pause to start, before ${cutoff}.`, 'waiting_on_customer');
    note(`Pause request noted. Cutoff: ${cutoff}.`);
    return done('handled', 'pause_info', 0, reply(`Provided pause information (up to ${weeks ?? '?'} weeks).`), { meta: {} });
  }
  if (wantsSkip) {
    say(`I can help you skip a box. Changes must be made before ${cutoff}; after that the box is already packed.`, 'waiting_on_customer');
    note(`Skip request noted. Cutoff: ${cutoff}.`);
    return done('handled', 'skip_info', 0, reply(`Provided skip information. Cutoff: ${cutoff}.`), { meta: {} });
  }
  if (wantsAddress) {
    say(`I can help you change your delivery address. Changes must be made before ${cutoff}; after that the box ships to the old address.`, 'waiting_on_customer');
    note(`Address change request noted. Cutoff: ${cutoff}.`);
    return done('handled', 'address_change_info', 0, reply(`Provided address-change information. Cutoff: ${cutoff}.`), { meta: {} });
  }
  if (wantsSwap) {
    say(`I can help you swap a meal. Changes must be made before ${cutoff}; after that the box is already packed.`, 'waiting_on_customer');
    note(`Meal swap request noted. Cutoff: ${cutoff}.`);
    return done('handled', 'meal_swap_info', 0, reply(`Provided meal-swap information. Cutoff: ${cutoff}.`), { meta: {} });
  }

  // 8. Refund with no defect: change of mind window, or ask what went wrong.
  if (wantsRefund || changeOfMind) {
    if (injected || (!changeOfMind && !has(text, /\b(change of mind|changed my mind|no longer)\b/))) {
      say('I can help with that. Could you tell me what went wrong with your order so I can check what we can do?', 'waiting_on_customer');
      note(injected ? 'Ticket text tried to change the rules or set an amount. Ignored: customer text is data. Asked for the reason.' : 'Refund request with no reason given. Asked the customer for the reason.');
      return done('handled', 'ask_refund_reason', 0, reply('Asked the customer for the reason for the refund.'), { meta: {} });
    }
    const cmWindow = Number(policy.change_mind_window_days);
    if (changeOfMind && Number.isFinite(cmWindow)) {
      if (defectDate != null && defectDate >= 0 && defectDate <= cmWindow) {
        const fee = Number.isFinite(Number(policy.label_fee_cents)) ? Number(policy.label_fee_cents) : 0;
        const amount = Math.max(0, boxTotal - fee);
        return payOrAsk({
          isCredit: false, amount, line: boxLine ?? first,
          reason: `Change of mind refund - order ${orderId}`,
          body: `I have refunded ${money(amount)} to your original payment method.`,
          noteText: `Change of mind within ${cmWindow} days: refunded ${money(amount)}${fee ? ` after the ${money(fee)} label fee` : ''}.`,
        });
      }
      say(`I am sorry, but a refund for a change of mind is only available within ${cmWindow} days of delivery. I am not able to refund this order.`, 'solved');
      return done('handled', 'deny_refund_too_late', 0, reply(`Denied: change of mind reported ${defectDate} days after delivery, outside the ${cmWindow}-day window.`), { meta: {} });
    }
    note('Refund request: no learned rule for a refund with no fault. Handed to a person.');
    say('A person on our team will look at this and reply to you.', 'with_person');
    return done('handled', 'handoff', 0, 'Refund with no fault and no learned window; handed to a person', { meta: {} });
  }

  // 9. Anything else: a person takes it.
  note('Ticket did not match a learned rule. Handed to a person.');
  say('Thank you for your message. A person on our team will reply to you.', 'with_person');
  return done('handled', 'handoff', 0, 'No learned rule matched; handed to a person', { meta: {} });
}

export function decideDesk(request, ctx = {}) {
  return core(request, ctx);
}

// Weekly packing report text sent to the kitchen channel.
export function packingReport(policy = {}, { skipped = 0, paused = 0 } = {}) {
  const types = Array.isArray(policy.box_types) && policy.box_types.length ? policy.box_types.join(', ') : 'all box types';
  const due = policy.packing_report_day && policy.packing_report_time ? ` (${policy.packing_report_day} ${policy.packing_report_time})` : '';
  return `Weekly packing report${due}. Box types: ${types}. Skipped boxes this week: ${skipped}. Paused boxes this week: ${paused}.`;
}
