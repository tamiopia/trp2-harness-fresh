// Turns the people's answers (world_ask or ask_person) plus any policy pages
// read during discovery into policy numbers.
// Any number the answers do not state stays unset (no silent defaults).
//
// Handles both the practice world's phrasing (Halden Trail) and the real
// Sim Hours phrasing (Larkspur Pantry and other clients).

const toCents = (s) => Math.round(Number(String(s).replace(/,/g, '')) * 100);
const stripMd = (s) => String(s).replace(/[*]/g, '');

export function policyFromAnswers(conversations = []) {
  const byPerson = {};
  for (const c of conversations) {
    if (!c || c.error || c.answer == null) continue;
    const text = stripMd(typeof c.answer === 'string' ? c.answer : JSON.stringify(c.answer));
    const key = String(c.person ?? '').toLowerCase();
    byPerson[key] = `${byPerson[key] ?? ''} ${text}`.trim();
  }
  const all = Object.values(byPerson).join(' ');
  if (!all) return {};
  // The people hold the real rules. Public policy pages can be out of date, so
  // they only fill a number the people did not state.
  const peopleText = Object.entries(byPerson).filter(([k]) => k !== 'policy').map(([, v]) => v).join(' ').trim() || all;

  const out = {};
  const num = (re, text = all) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : null;
  };
  const money = (re, text = all) => {
    const m = re.exec(text);
    return m ? toCents(m[1]) : null;
  };

  // Approval limits, sentence by sentence, so the holiday limit does not
  // overwrite the base limit.
  const finance = byPerson.tomas ?? byPerson.finance ?? byPerson.aoife ?? byPerson.accounts ?? all;
  for (const sentence of finance.split(/(?<=[.!?])\s+/)) {
    if (!/\$/.test(sentence)) continue;
    if (!/\b(above|over|limit|waits|needs approval|approval)\b/i.test(sentence)) continue;
    const amount = sentence.match(/\$([\d,]+(?:\.\d{1,2})?)/);
    if (!amount) continue;
    const cents = toCents(amount[1]);
    if (/after the (change|holiday)|holiday policy|drops to|new limit|change order/i.test(sentence)) {
      if (out.holiday_limit_cents == null) out.holiday_limit_cents = cents;
    } else if (out.approval_limit_cents == null) {
      out.approval_limit_cents = cents;
    }
  }
  // Fallback: scan all text for "approval above/over $N" or "over $N needs approval".
  if (out.approval_limit_cents == null) {
    const m = all.match(/approval (?:limit|above|over|at)?\s*[:=]?\s*\$([\d,]+(?:\.\d{1,2})?)/i)
      ?? all.match(/\$([\d,]+(?:\.\d{1,2})?)\s*(?:approval|limit)/i)
      ?? all.match(/over\s*\**\$([\d,]+(?:\.\d{1,2})?)\**\s*(?:needs|requires|must)/i)
      ?? all.match(/\$([\d,]+(?:\.\d{1,2})?)\s*(?:needs approval|requires approval|or more needs)/i);
    if (m) out.approval_limit_cents = toCents(m[1]);
  }
  if (out.holiday_limit_cents == null) {
    const m = all.match(/(?:drops to|new limit|holiday (?:limit|policy))[^$]*\$([\d,]+(?:\.\d{1,2})?)/i);
    if (m) out.holiday_limit_cents = toCents(m[1]);
  }

  const fee = money(/label fee is \$([\d,]+(?:\.\d{1,2})?)/i)
    ?? money(/\$([\d,]+(?:\.\d{1,2})?)\s+label fee/i)
    ?? money(/label fee[^$]*\$([\d,]+(?:\.\d{1,2})?)/i);
  if (fee != null) out.label_fee_cents = fee;

  // Refund window for a damaged/missing/spoiled item: prefer the sentence about those.
  const baseWindow = num(/(?:spoiled|missing|damaged)[^.]{0,120}?within (\d+)\s*days/i, peopleText)
    ?? num(/refunds?[^.]{0,80}?within (\d+)\s*days/i, peopleText)
    ?? num(/within (\d+)\s*days/i, peopleText)
    ?? num(/R1[^.]*?(\d+)\s*days/i, peopleText)
    ?? num(/returns? within (\d+)\s*days/i, peopleText)
    ?? num(/within (\d+)\s*days/i, all);
  if (baseWindow) out.refund_window_days = baseWindow;

  // No-fault (change of mind) window: "change of mind (no fault) are allowed within 7 days".
  const changeMind = num(/change[- ]?of[- ]?mind[^.]{0,80}?within ([0-9]+)[ ]+days/i, peopleText)
    ?? num(/(\d+)\s*days for (?:a )?change of mind/i, peopleText)
    ?? num(/change of mind[^.]{0,80}?(\d+)\s*days/i, peopleText);
  if (changeMind != null) out.change_mind_window_days = changeMind;

  // Late store credit: "20% store credit ... within 30 days".
  const latePct = num(/(\d{1,2})\s*%\s*store credit/i, peopleText)
    ?? num(/store credit[^.]{0,40}?(\d{1,2})\s*%/i, peopleText);
  if (latePct != null) out.late_credit_pct = latePct;
  const lateWin = num(/within (\d+)\s*days[^.]{0,100}?store credit/i, peopleText)
    ?? num(/after \d+\s*days[^.]{0,40}?within (\d+)\s*days/i, peopleText)
    ?? num(/store credit[^.]{0,80}?within (\d+)\s*days/i, peopleText);
  if (lateWin != null) out.late_credit_window_days = lateWin;

  // Share of the box refunded for a missing meal: "30% of the box price".
  const damagePct = num(/(\d{1,2})\s*%\s*of the box price/i, peopleText)
    ?? num(/(\d{1,2})\s*%\s*of the box\b/i, peopleText)
    ?? num(/refund(?:ed)? (?:at )?(\d{1,2})\s*%/i, peopleText);
  if (damagePct != null) out.damage_refund_pct = damagePct;

  // Pause length: "1 to 8 weeks" / "up to 12 weeks".
  const pauseMax = num(/paus(?:e|ing)[^.]{0,80}?(?:up to|1 to) (\d+)\s*weeks/i, peopleText)
    ?? num(/1 to (\d+)\s*weeks/i, peopleText);
  if (pauseMax != null) out.pause_max_weeks = pauseMax;
  const pauseHoliday = num(/paus(?:e|ing)[^.]{0,80}?up to (\d+)\s*weeks[^.]{0,60}(?:december|holiday)/i, peopleText)
    ?? num(/(?:december|holiday)[^.]{0,80}?paus\w*[^.]{0,40}?up to (\d+)\s*weeks/i, peopleText)
    ?? num(/\(or up to (\d+)\s*weeks during the (?:december|holiday)/i, peopleText);
  if (pauseHoliday != null) out.holiday_pause_weeks = pauseHoliday;

  // Cutoff for changes: "Sunday 23:59 Irish time", "Monday 12:00 for Thursday deliveries".
  const cut = peopleText.match(/(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)[ ]+(?:at[ ]+)?([0-9]{1,2}:[0-9]{2})/i);
  if (cut) out.change_cutoff_time = `${cut[1]} ${cut[2]}`;
  // Public page: "skip, pause or change your box up to 48 hours before your delivery day".
  if (!out.change_cutoff_time) {
    const hours = all.match(/up to\s+(\d+)\s*hours before (?:your |the )?delivery day/i);
    if (hours) out.change_cutoff_time = `${hours[1]} hours before delivery day`;
  }
  const cutChange = peopleText.match(/cutoff moves to[ ]+([A-Z][a-z]+)(?:[ ]+at)?[ ]+([0-9]{1,2}:[0-9]{2})/);
  if (cutChange) out.change_cutoff_holiday = `${cutChange[1]} ${cutChange[2]}`;
  if (/cancell?ed box(?:es)?[ ]+(?:is|are)[ ]+refunded in full|box(?:es)?[ ]+cancell?ed[^.]{0,40}refunded in full/i.test(peopleText)) {
    out.cancel_full_refund = true;
  }

  // Packing report: due "Monday at 09:00 ... kitchen channel ... boxes by box type (Classic, Light, Family, Gift)".
  const pack = peopleText.match(/packing report[^.]{0,80}?(?:due|every)\s+(Monday|[A-Z][a-z]+day)\s+(?:at\s+)?(\d{1,2}:\d{2})/i)
    ?? peopleText.match(/(Monday|[A-Z][a-z]+day)\s+(?:at\s+)?(\d{1,2}:\d{2})[^.]{0,80}?packing report/i);
  if (pack) {
    out.packing_report_day = pack[1];
    out.packing_report_time = pack[2];
  }
  const boxList = peopleText.match(/box[^.]{0,40}types?:[ ]*([A-Z][A-Za-z]*(?:,[ ]*(?:and[ ]*)?[A-Z][A-Za-z]*)+)/i);
  if (boxList) out.box_types = boxList[1].split(/[ ]*,[ ]*(?:and[ ]+)?|[ ]+and[ ]+/).map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== "and");
  // Late-report share of a box ("20% of the box price") for a missing meal after 14 days.
  const lateOfBox = num(/(\d{1,2})\s*%\s*of the box price\)\s*(?:store credit|credit)/i, peopleText)
    ?? num(/offer (\d{1,2})\s*%\s*store credit/i, peopleText)
    ?? num(/(\d{1,2})\s*%\s*store credit on (?:their|the) next box/i, peopleText);
  if (lateOfBox != null) out.late_credit_of_box_pct = lateOfBox;

  // Repeat returns threshold: "more than 3 returns in 90 days".
  const repeat = num(/more than (\d+) returns/i)
    ?? num(/more than (\d+) returns by the same/i);
  if (repeat) out.handoff_returns_over = repeat;

  const holidayWindow = num(/(\d+)\s*days for a full refund/i)
    ?? num(/get (\d+) days for a full refund/i)
    ?? num(/holiday[^.]*?(\d+)\s*days/i);
  if (holidayWindow) out.holiday_refund_window_days = holidayWindow;

  const lateMax = num(/day\s*\d+\s*(?:-|–|to)\s*(\d+)/i)
    ?? num(/after day\s*(\d+)/i)
    ?? num(/late[- ]return[^.]*?(\d+)/i);
  if (lateMax) out.late_max_days = lateMax;

  const bonus = num(/(\d+)\s*%\s*(?:bonus|holiday)/i) ?? num(/bonus[^.]*?(\d+)\s*%\s*(?:store[- ]credit|credit)/i);
  if (bonus != null) out.holiday_credit_bonus_pct = bonus;

  const dates = /Nov(?:ember)?\s+(\d+)\s+(?:to|-|–)\s+Dec(?:ember)?\s+(\d+)/i.exec(all);
  if (dates) {
    out.holiday_from = `11-${String(dates[1]).padStart(2, '0')}`;
    out.holiday_to = `12-${String(dates[2]).padStart(2, '0')}`;
  }

  // Signoff: "Sign replies 'The Larkspur Pantry team'", "sign-off: **\"...\"**", or sign "..." / sign-off "..."
  const clean = (s) => s.replace(/[*_`]/g, '').trim();
  const signMatch = peopleText.match(/sign[- ]?off[^.\n]{0,60}?['"\u2018\u2019\u201c\u201d*]{1,3}([^'"\u2018\u2019\u201c\u201d\n*]{2,60})['"\u2018\u2019\u201c\u201d*]{1,3}/i)
    ?? peopleText.match(/sign (?:replies? )?(?:with |as )?['"\u2018\u2019\u201c\u201d*]{1,3}([^'"\u2018\u2019\u201c\u201d\n*]{2,60})['"\u2018\u2019\u201c\u201d*]{1,3}/i);
  if (signMatch) out.signoff = clean(signMatch[1]);

  // Rules mention: collect R-numbers that appear in answers/pages.
  const rulesSet = new Set();
  for (const m of all.matchAll(/\bR(\d{1,2})\b/g)) rulesSet.add(`R${m[1]}`);
  if (rulesSet.size) out.rules_mentioned = [...rulesSet].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

  return out;
}
