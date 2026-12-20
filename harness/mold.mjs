// Writes the mold for one product: what was learned, what defaulted, and why.
// The mold is the input to the builder stage. Every number the people did not
// state stays a marked default, never disguised as an answer.
import { mkdirSync, writeFileSync } from 'node:fs';

const DEFAULTS = {
  approval_limit_cents: 25000,
  holiday_limit_cents: 15000,
  label_fee_cents: 800,
  refund_window_days: 30,
  holiday_refund_window_days: 45,
  late_max_days: 60,
  handoff_returns_over: 3,
  holiday_credit_bonus_pct: 10,
  holiday_from: '11-15',
  holiday_to: '12-31',
  signoff: 'Halden Trail Support',
};

export function writeMold({ productId, dataDir, clientName, signoff, learned, policy, conversations, rules, tools, changeText }) {
  const dir = `${dataDir}/${productId}`;
  mkdirSync(dir, { recursive: true });
  const learnedKeys = Object.keys(learned ?? {});
  const defaults = Object.keys(policy ?? {}).filter((k) => !learnedKeys.includes(k));
  const text = (v, n = 1200) => String(typeof v === 'string' ? v : JSON.stringify(v ?? '')).slice(0, n);
  const mold = {
    product_id: productId,
    client_name: clientName ?? null,
    signoff: signoff ?? policy?.signoff ?? DEFAULTS.signoff,
    created_at: new Date().toISOString(),
    learned: learned ?? {},
    defaults_marked: defaults.map((k) => ({ key: k, value: policy?.[k], source: 'published default' })),
    policy: policy ?? {},
    rules: rules ?? policy?.rules ?? ['R1','R2','R3','R4','R5','R6','R7','R8','R9','R10','R11','R12'],
    conversations: conversations?.length ?? 0,
    answered: (conversations ?? []).filter((c) => !c?.error).length,
    // What the people said, so the builder can use the real rules and not just the parsed numbers.
    research: (conversations ?? []).filter((c) => c && !c?.error && c.answer != null)
      .map((c) => ({ person: c.person ?? null, question: text(c.question, 500), answer: text(c.answer) }))
      .slice(-80),
    tools: Array.isArray(tools) ? tools : [],
    change: changeText ?? null,
  };
  const path = `${dir}/mold.json`;
  writeFileSync(path, JSON.stringify(mold, null, 2));
  return { path, mold };
}
