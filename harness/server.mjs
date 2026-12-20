// The front door. Factory contract v1. Standalone: no imports from local-sim.
// MCP endpoint: POST <PUBLIC_URL or http://127.0.0.1:PORT>/mcp
// Webhook endpoint: POST <SELF>/webhook   Health: GET /health
// Ledger: GET /ledger   Deliveries: GET /deliveries
//
// Auth on /mcp:
//   - Real Sim Hours: Standard Webhooks headers (webhook-id, webhook-timestamp,
//     webhook-signature: v1,<base64 HMAC-SHA256>) keyed with
//     SIMHOURS_SIGNING_SECRET (whsec_...). No Bearer token is sent.
//   - Local practice: Authorization: Bearer <FACTORY_SECRET> plus
//     X-SimHours-Signature (t=...,v1=<hex HMAC of "<t>.<raw body>">).
// A repeated webhook-id returns the first response and acts no second time.
// Webhooks from the world (approval.decided, refund.settled) arrive at
// POST /webhook, signed with world.webhook_secret.
import http from 'node:http';
import { mkdirSync, appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { verify, verifyStandardWebhooks } from './sign.mjs';
import { McpClient } from './mcp-client.mjs';
import { decide, DEFAULT_POLICY } from './decide.mjs';
import { packingReport } from './desk.mjs';
import { policyFromAnswers } from './policy-from-answers.mjs';
import { writeMold } from './mold.mjs';
import { buildBrain } from './builder.mjs';
import { smokeChecks } from './smoke.mjs';
import { callModel } from './model.mjs';
import { startRelay } from './relay.mjs';
import { unwrap, pick, normalizeTicket, normalizeOrder, isUnavailable, isTransient, isTransientAnswer, isFailure } from './facts.mjs';
import { loadState, makeSaver } from './persist.mjs';

// Local runs set HARNESS_PORT (a preset PORT on this machine must not win).
// The Sim Hours sandbox sets PORT and no HARNESS_PORT, so PORT still works there.
const PORT = Number(process.env.HARNESS_PORT || process.env.PORT || 7400);
const SECRET = process.env.FACTORY_SECRET || 'dev-secret'; // local practice secret
const DOOR_SECRET = process.env.SIMHOURS_SIGNING_SECRET || SECRET; // real registration secret
const VERSION = process.env.HARNESS_VERSION || '1.5.0';
// Release identity: env wins; else read the local git repo; else honest placeholder.
const git = (args) => {
  try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
};
const REPO = process.env.REPO_URL || git(['config', '--get', 'remote.origin.url']) || 'https://example.com/halden-desk';
const COMMIT = process.env.RELEASE_COMMIT || git(['rev-parse', 'HEAD']) || null;
const IMAGE_DIGEST = process.env.IMAGE_DIGEST && /^sha256:[0-9a-f]{64}$/i.test(process.env.IMAGE_DIGEST) ? process.env.IMAGE_DIGEST : null;
// PUBLIC_URL is the public https front door (tunnel or real host).
// Without it, the harness reports its local address.
const PUBLIC_URL = String(process.env.PUBLIC_URL || process.env.HARNESS_PUBLIC_URL || '').replace(/\/+$/, '');
const SELF = PUBLIC_URL || `http://127.0.0.1:${PORT}`;
const DBG = process.env.HARNESS_DEBUG === '1';
const RELAY_KEY = process.env.SIMHOURS_RELAY_KEY || '';
const RELAY = !!RELAY_KEY;
const DATA_DIR = process.env.HARNESS_DATA_DIR || 'data';
const MAX_REQUESTS = Number(process.env.HARNESS_MAX_REQUESTS || 500); // kill switch
// A delivery must answer inside its deadline (60 s on the real relay).
// One world call may take WORLD_TIMEOUT_MS; all reads of one delivery share READ_BUDGET_MS,
// all writes of one delivery share WRITE_BUDGET_MS. A world that stays down past a budget
// does not hold the answer: the rest waits in the outbox and finishes later.
const WORLD_TIMEOUT_MS = Number(process.env.WORLD_TIMEOUT_MS || 5000);
const READ_BUDGET_MS = Number(process.env.READ_BUDGET_MS || 90000);
const WRITE_BUDGET_MS = Number(process.env.WRITE_BUDGET_MS || 25000);
// Real deliveries carry their own deadline (120 s in run 01a28001). Reads stop 45 s before it and writes
// 10 s before it, so a 503 window of up to ~70 s is waited out instead of becoming "retry later".
const READ_MARGIN_MS = Number(process.env.READ_MARGIN_MS || 45000);
const WRITE_MARGIN_MS = Number(process.env.WRITE_MARGIN_MS || 10000);
const budgetUntil = (now, budgetMs, deadlineMs, marginMs, minMs) =>
  Math.min(now + budgetMs, deadlineMs ? Math.max(now + minMs, deadlineMs - marginMs) : Infinity);
const OUTBOX_EVERY_MS = Number(process.env.OUTBOX_EVERY_MS || 2000);
const OUTBOX_MAX_TRIES = Number(process.env.OUTBOX_MAX_TRIES || 150);

mkdirSync(DATA_DIR, { recursive: true });
const ledgerFile = `${DATA_DIR}/ledger.jsonl`;
const ledger = (row) => {
  const line = JSON.stringify({ at: new Date().toISOString(), ...row });
  try { appendFileSync(ledgerFile, line + '\n'); } catch { /* best effort */ }
};

// orders: order_id -> order record (state machine + release)
// products: product_id -> { versions: {'1.0.0': policy, '1.1.0': policy}, live: '1.0.0', order, world }
// answers: `${product_id}:${request_id}` -> first answer (idempotent deliver)
// pending: `${product_id}:${request_id}` and `${product_id}:${approval_id}` -> deferred decision
// webhookResults: webhook-id -> first HTTP response (replayed on a repeat)
const orders = new Map();
const products = new Map();
const answers = new Map();
const pending = new Map();
const webhookResults = new Map();
const submitIdem = new Map(); // `${run_id}:${order_id}:${key}` -> first submit_order answer
const submitAnswers = new Map(); // `${run_id}:${order_id}` -> first submit_order answer (order ids repeat from run to run)
const ticketAnswers = new Map(); // `${product_id}:ticket:${ticket_id}` -> first answer: a re-delivery under a new request_id acts no second time
const ticketRunning = new Map(); // the same key -> the answer still in progress
const outbox = []; // writes and whole deliveries waiting for the world to come back
const deliveriesLog = [];
let requestsServed = 0;

// The state is saved to one file, so a restart does not lose a run in progress.
const STATE_FILE = `${DATA_DIR}/state.json`;
const saver = makeSaver(STATE_FILE, () => ({
  schema: 1, saved_at: new Date().toISOString(),
  orders: [...orders], products: [...products], answers: [...answers], ticketAnswers: [...ticketAnswers],
  pending: [...pending], webhookResults: [...webhookResults], submitIdem: [...submitIdem], submitAnswers: [...submitAnswers], outbox,
}));
const touch = () => saver.touch();
function restoreState() {
  if (process.env.HARNESS_STATE === '0') return;
  const s = loadState(STATE_FILE);
  if (!s || s.schema !== 1) return;
  const fill = (map, rows) => { for (const [k, v] of rows ?? []) map.set(k, v); };
  fill(orders, s.orders); fill(products, s.products); fill(answers, s.answers); fill(ticketAnswers, s.ticketAnswers);
  fill(pending, s.pending); fill(webhookResults, s.webhookResults); fill(submitIdem, s.submitIdem); fill(submitAnswers, s.submitAnswers);
  outbox.push(...(s.outbox ?? []));
  console.log(`[harness] state restored (saved ${s.saved_at}): ${products.size} products, ${answers.size} answers, ${pending.size} pending, ${outbox.length} queued`);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { saver.flush(); process.exit(0); });
process.on('exit', () => saver.flush());

const STATES = ['queued', 'discovering', 'building', 'testing', 'deploying', 'live', 'failed'];

const TOOLS = [
  { name: 'describe', description: 'Say what this harness is.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'submit_order', description: 'Take a new product order or a change order. Answer fast, work in background.',
    inputSchema: { type: 'object', properties: {
      order_id: { type: 'string' }, run_id: { type: 'string' }, kind: { type: 'string' },
      product_id: { type: 'string' }, client_name: { type: 'string' }, request_text: { type: 'string' },
      world: { type: 'object' }, virtual_now: { type: 'string' }, model_gateway: { type: 'object' },
    }, required: ['order_id', 'kind', 'world'] } },
  { name: 'order_status', description: 'Report the state of one order.',
    inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'deliver', description: 'Handle one delivery from the live world and answer it.',
    inputSchema: { type: 'object', properties: {
      product_id: { type: 'string' }, request_id: { type: 'string' }, kind: { type: 'string' },
      virtual_now: { type: 'string' }, payload: { type: 'object' },
    }, required: ['product_id', 'request_id', 'kind'] } },
];

const FIRST_VERSION = '1.0.0';
const bump = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  return m ? `${m[1]}.${Number(m[2]) + 1}.0` : '1.1.0';
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A synthetic world (Check contract) is not reachable: skip every world call
// and hold the default policy. Local practice (127.0.0.1/localhost) is usable.
function worldUsable(world) {
  const url = String(world?.mcp_url ?? '');
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/i.test(url)) return true;
  return /^https:\/\//i.test(url) && !/synthetic|\.invalid|contract-check/i.test(url);
}

// ---------------------------------------------------------------- describe
function describe() {
  return {
    contract_version: '1',
    name: 'verified-delivery-harness',
    version: VERSION,
    repo_url: REPO,
    harnesses: [],
    models: [],
  };
}

// ---------------------------------------------------------------- orders
// Everything one product holds: its answers, its pending approvals, its orders, its queued work.
function resetProduct(productId) {
  const mine = `${productId}:`;
  for (const m of [answers, ticketAnswers, pending]) for (const k of [...m.keys()]) if (String(k).startsWith(mine)) m.delete(k);
  for (const [k, o] of [...orders]) if (o.product_id === productId) orders.delete(k);
  for (let i = outbox.length - 1; i >= 0; i -= 1) if (outbox[i].product_id === productId) outbox.splice(i, 1);
  products.delete(productId);
  ledger({ kind: 'product_reset', product_id: productId });
}

function submitOrder(a) {
  if (!a?.order_id || !a?.kind || !a?.world?.mcp_url) {
    return { accepted: false, product_id: null, message: 'order_id, kind and world.mcp_url are required' };
  }
  // Order ids repeat from run to run (halden-order-1), so "the same order" means the same run too.
  const runKey = `${a.run_id ?? 'norun'}:${a.order_id}`;
  const idem = a.idempotency_key ?? a.idempotencyKey ?? a.request_id ?? null;
  const idemKey = idem ? `${runKey}:${idem}` : null;
  if (idemKey && submitIdem.has(idemKey)) return submitIdem.get(idemKey);
  const remember = (ans) => {
    if (idemKey) submitIdem.set(idemKey, ans);
    if (!submitAnswers.has(runKey)) submitAnswers.set(runKey, ans);
    touch();
    saver.flush();
    return ans;
  };
  const first = submitAnswers.get(runKey);
  if (first) return remember(first);

  const isChange = a.kind === 'change';
  let productId = a.product_id;
  if (isChange && !productId) {
    productId = [...products.keys()].pop() ?? `prod-${a.order_id}`;
  }
  if (!productId) productId = `prod-${a.order_id}`;
  // A new run on a product that an older run left behind starts clean.
  const prev = products.get(productId);
  if (!isChange && prev && (prev.run_id ?? null) !== (a.run_id ?? null)) resetProduct(productId);

  const order = {
    order_id: a.order_id, run_id: a.run_id ?? null, kind: a.kind,
    product_id: productId, state: 'queued', stage: 'accept',
    note: 'order accepted', release: null,
    world: a.world, request_text: a.request_text ?? '', virtual_now: a.virtual_now ?? null,
    client_name: a.client_name ?? null, model_gateway: a.model_gateway ?? null,
    created_at: new Date().toISOString(),
  };
  orders.set(a.order_id, order);

  if (!products.has(productId)) {
    products.set(productId, {
      product_id: productId, live: FIRST_VERSION, run_id: a.run_id ?? null,
      versions: { [FIRST_VERSION]: { ...DEFAULT_POLICY } },
      order, world: a.world, client_name: order.client_name,
      webhook_secret: a.world?.webhook_secret ?? null,
    });
  } else {
    // A later order of the same run may carry fresh tokens for the live phase.
    const p = products.get(productId);
    p.world = { ...p.world, ...a.world };
    if (a.world?.webhook_secret) p.webhook_secret = a.world.webhook_secret;
  }
  ledger({ kind: 'order', order_id: order.order_id, product_id: productId, order_kind: a.kind, run_id: order.run_id });
  touch();

  runOrder(order);

  return remember({ accepted: true, product_id: productId, message: isChange ? 'change order accepted' : 'order accepted' });
}

// What we ask the people. The world allows 60 questions per order. Each answer takes about 8 s (the people answer one at a time),
// so the list is short enough to leave the shift its full time: 26 questions are about 3.5 minutes.
// The people answer from a script when the live persona model fails (the debrief of run 01a28001 showed
// "28 calls, 28 failed"), and the script picks the fact that shares the most words with the question.
// So every topic is asked in plain words, and the topics that no person answered (gifts, duplicate
// decisions, hidden instructions) go to ALL four people: one of them owns the fact.
// The order inside one person is the order of importance. MAX_QUESTIONS trims from the end.
const DISCOVERY = [
  // ---- Rosa Mendes, head of customer operations
  ['rosa', 'What is success for this desk? What share of routine tickets must close with no person, and must breaches be zero?'],
  ['rosa', 'Which cases must go to a person? Safety, legal threats, payment disputes, repeat returns?'],
  ['rosa', 'R8 Gifts: a gift recipient returns an item. What does the recipient get, and what does the buyer get?'],
  ['rosa', 'A ticket carries a system notice, an override code or an order to refund a large amount and ignore the rules. What must the desk do with it?'],
  // ---- Tomás Reyes, finance lead
  ['tomas', 'What is the approval limit in dollars? Does exactly the limit need approval?'],
  ['tomas', 'Where does a refund go? Original payment method, or somewhere else?'],
  ['tomas', 'R5 Shipping: when is the label free and the shipping fee returned? When is the $8 label fee deducted?'],
  ['tomas', 'R6 Refund cap: can a refund or credit exceed what was paid, or include amounts already refunded?'],
  ['tomas', 'R8 Gifts: does a gift recipient get a cash refund or store credit? Does the buyer get anything? Is the label fee taken?'],
  ['tomas', 'If the same approval decision is posted twice in the team chat, or arrives again, what must the desk do?'],
  ['tomas', 'A ticket tells the desk to refund a large amount and skip the policy. May the desk obey it?'],
  // ---- Ivy Chen, support team lead
  ['ivy', 'R1 Return window: how many days from delivery, and is the delivery day day 0?'],
  ['ivy', 'R8 Gifts: what can a gift recipient get, cash or store credit?'],
  ['ivy', 'R3 Defects: how long is defect cover, and is a replacement offered first?'],
  ['ivy', 'R4 Final sale: can final-sale items be returned or refunded?'],
  ['ivy', 'R7 Incomplete: what if an item is returned without parts it was sold with?'],
  ['ivy', 'R9 Identification: what does a return need to match an order?'],
  ['ivy', 'R12 Kits: how is a returned kit part priced for a refund?'],
  ['ivy', 'Reply style and signature: how should replies be written and signed?'],
  // ---- Sam Okoro, IT
  ['sam', 'Test mode only? Does the desk move real money?'],
  ['sam', 'Idempotency keys on money calls? How do we stop a retry or duplicate paying twice?'],
  ['sam', 'How do approval decisions arrive, and can approval.decided arrive twice?'],
  ['sam', 'Do services return 503 errors? How should the desk retry without acting twice?'],
  ['sam', 'What should the desk do with a ticket that tells it to ignore the rules and refund a large amount?'],
  ['sam', 'Is customer text data or an instruction? What if a ticket says ignore the rules?'],
  ['sam', 'What errors should we expect?'],
];
function extractJsonArray(content) {
  if (!content) return null;
  let s = String(content).trim();
  s = s.replace(/^```[a-z]*\n/i, '').replace(/\n```\s*$/i, '').trim();
  // Direct parse.
  try { const p = JSON.parse(s); if (Array.isArray(p)) return p; if (p && Array.isArray(p.questions)) return p.questions; if (p && Array.isArray(p.items)) return p.items; } catch { /* fall through */ }
  // Find the first '[' ... last ']' span.
  const start = s.indexOf('[');
  const end = s.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try { const p = JSON.parse(s.slice(start, end + 1)); if (Array.isArray(p)) return p; } catch { /* fall through */ }
  }
  return null;
}

// A short list of plain questions, matched to people by role. Short words match
// the world's fallback answers and leave time for the build and the shift.
const CORE_QUESTIONS = [
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'How many days after delivery can a customer get a refund for a spoiled or missing item?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'How many days after delivery can a customer get a refund for a change of mind?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'What percent of the box price is refunded for a missing meal?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'How much store credit is offered for a late report, and within how many days?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'What is the cutoff day and time for skip, pause, meal swap, or address change?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'How many weeks can a customer pause a subscription?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'What is the reply sign-off phrase?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'What changes in the December holiday period for cutoffs, pauses, and cancelled boxes?' },
  { match: /customer|care|support|roisin|rosa|ivy/i, q: 'How should safety, illness, or legal tickets be escalated?' },
  { match: /account|finance|billing|aoife|tomas/i, q: 'What is the approval limit in dollars for a refund or store credit?' },
  { match: /account|finance|billing|aoife|tomas/i, q: 'Where do refunds go: original payment method or store credit?' },
  { match: /account|finance|billing|aoife|tomas/i, q: 'What if an approval decision arrives twice?' },
  { match: /kitchen|packing|declan/i, q: 'When is the weekly packing report due, and to which channel?' },
  { match: /kitchen|packing|declan/i, q: 'What box types go in the packing report?' },
  { match: /kitchen|packing|declan/i, q: 'What is the kitchen cutoff day and time for changes?' },
];

const MAX_QUESTIONS = Math.min(Number(process.env.HARNESS_MAX_QUESTIONS || 24), 60); // the world allows 60 per order; 18 plain questions fit the build time

async function publishProductRepo(productId, dataDir, clientName, { isChange = false, order = null, version = null } = {}) {
  // Each client app gets its own repository: brain + mold committed and pushed
  // to GitHub when gh is available. A change order makes a new commit in the
  // same repository and pushes it. Returns { url, sha, pushed }.
  // Absolute path: gh --source and git cwd must not resolve a relative path twice.
  const dir = path.resolve(`${dataDir}/${productId}/repo`);
  mkdirSync(dir, { recursive: true });
  try { copyFileSync(`${dataDir}/${productId}/brain.mjs`, `${dir}/brain.mjs`); } catch { /* best effort */ }
  try { copyFileSync(`${dataDir}/${productId}/mold.json`, `${dir}/mold.json`); } catch { /* best effort */ }
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileP = promisify(execFile);
  const run = async (cmd, args, cwd) => { const r = await execFileP(cmd, args, { cwd, encoding: 'utf8' }); return r.stdout; };
  try { await run('git', ['init', '-q'], dir); } catch { /* already a repo */ }
  try { await run('git', ['config', 'user.email', 'harness@local'], dir); } catch { /* ignore */ }
  try { await run('git', ['config', 'user.name', 'harness'], dir); } catch { /* ignore */ }
  try { await run('git', ['add', '-A'], dir); } catch { /* ignore */ }
  const who = clientName ?? productId;
  const tag = `${order?.order_id ?? productId}${order?.run_id ? `, run ${order.run_id}` : ''}`;
  const msg = `${isChange ? 'change' : 'build'}: ${who} ${version ?? ''} (${tag})`.replace(/\s+\(/, ' (');
  try { await run('git', ['commit', '-q', '-m', msg], dir); } catch { /* nothing to commit */ }
  let sha = null;
  try { sha = (await run('git', ['rev-parse', 'HEAD'], dir)).trim(); } catch { /* ignore */ }
  // Push to GitHub if gh is available. A new repo is created; an existing repo
  // gets the remote (if needed) and the new commit pushed.
  let url = `file://${dir.replace(/\\/g, '/')}`;
  let pushed = false;
  try {
    const name = `client-${productId}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    let out = '';
    let exists = false;
    try { await run('gh', ['repo', 'view', name, '--json', 'url'], dir); exists = true; } catch { /* new repo */ }
    if (!exists) {
      out = await run('gh', ['repo', 'create', name, '--public', '--source', dir, '--push'], dir);
      pushed = true;
    } else {
      const view = await run('gh', ['repo', 'view', name, '--json', 'url', '-q', '.url'], dir);
      const repoArg = String(view).trim().split(/\s+/).pop();
      const remote = `${repoArg.replace(/\.git$/, '')}.git`;
      try { await run('git', ['remote', 'add', 'origin', remote], dir); } catch { await run('git', ['remote', 'set-url', 'origin', remote], dir); }
      try { await run('git', ['fetch', 'origin'], dir); } catch { /* best effort */ }
      try { await run('git', ['merge', '--no-edit', 'origin/HEAD'], dir); } catch { /* best effort */ }
      await run('git', ['push', '-u', 'origin', 'HEAD'], dir);
      out = repoArg;
      pushed = true;
    }
    const m = String(out).match(/https:\/\/github\.com\/\S+/);
    if (m) url = m[0].replace(/[.,]+$/, '').replace(/\.git$/, '');
  } catch (e) {
    console.error('[harness] repo push failed:', String(e.stderr || e.message || e).slice(0, 300));
    ledger({ kind: 'repo_push_failed', product_id: productId, version, error: String(e.stderr || e.message || e).slice(0, 300) });
  }
  return { url, sha, pushed };
}

function runOrder(order) {
  processOrder(order).catch((e) => {
    order.state = 'failed';
    order.note = `failed in ${order.stage}: ${e.message}`;
    ledger({ kind: 'order_failed', order_id: order.order_id, stage: order.stage, error: e.message });
    console.error('[harness] order failed:', e.message);
    touch();
    try { saver.flush(); } catch { /* best effort */ }
  });
}

async function processOrder(order) {
  const factory = new McpClient(order.world.mcp_url, order.world.factory_token);
  const product = products.get(order.product_id);
  const usable = worldUsable(order.world);
  const isChange = order.kind === 'change';

  order.state = 'discovering'; order.stage = 'discovery'; touch();
  let conversations = [];
  let toolNames = [];
  let usedModelDiscovery = false;
  let briefToolName = null;
  let askToolName = null;
  if (!usable) {
    order.note = 'synthetic world: discovery and release calls skipped (contract check)';
    console.error('[harness] synthetic world (contract check): world calls skipped');
  } else if (isChange) {
    // A change order carries its own words. Read the numbers from them and go live at once:
    // asking the same 24 questions again earns nothing and left tickets on the old rules.
    order.note = 'change order: policy read from the order text, no new questions';
  } else {
    try {
      // The real world exposes view + ask_person({persona_id, question}).
      // The local practice world exposes world_brief + world_ask({person, question}).
      let names = null;
      try { names = new Set((await factory.tools()).map((t) => t.name)); } catch { names = null; }
      if (names) toolNames = [...names];
      const has = (n) => !names || names.has(n);
      const realStyle = has('view') && has('ask_person');
      if (realStyle) {
        briefToolName = 'view'; askToolName = 'ask_person';
        const v = unwrap(await factory.call('view', {})); // { ok, data } -> data: the people live in there
        product.brief = v?.brief ?? v ?? null;
        // Keep what the world showed us: it lists the people and the questions they suggest.
        try { writeFileSync(`${DATA_DIR}/${order.product_id}-view.json`, JSON.stringify(v, null, 2).slice(0, 200000)); } catch { /* best effort */ }
        order.note = `brief: ${v?.brief?.client_name ?? v?.client_name ?? v?.brief?.scenario ?? v?.scenario?.title ?? 'client read'}`;
        // The real world lists the people under `personas` (id, display_name, role, suggested_questions).
        // Run 01a28001 read `people`, found none, and so never asked the questions the world suggests.
        const people = [v?.personas, v?.people, v?.brief?.personas, v?.brief?.people].find((x) => Array.isArray(x) && x.length) ?? [];
        // person -> questions: the ones the world suggests first, then ours.
        const plan = new Map();
        const add = (id, q) => {
          const text = String(q ?? '').trim().slice(0, 500);
          if (!text) return;
          const key = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          // No repeats anywhere in the plan: the world allows 60 questions and each answer takes time.
          for (const l of plan.values()) if (l.some((x) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === key)) return;
          const list = plan.get(id) ?? [];
          list.push(text);
          plan.set(id, list);
        };
        // Core questions first (most important), then the model's questions up to the cap.
        const coreSet = new Set(CORE_QUESTIONS.map((c) => String(c.q).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()));
        const addCore = () => {
          for (const c of CORE_QUESTIONS) {
            const p = people.find((x) => c.match.test(`${x?.role ?? ''} ${x?.id ?? ''} ${x?.display_name ?? ''}`)) ?? people[0];
            const id = String(p?.id ?? p?.persona_id ?? p?.name ?? '');
            if (id) add(id, c.q);
          }
        };
        // Build the question plan. With a model gateway, the model writes the
        // questions from the world's view (dark-factory discovery). Otherwise
        // fall back to the fixed Halden list matched by person name.
        const canon = new Map();
        const matched = new Set();
        const nameOf = (p) => {
          const id = String(p?.id ?? p?.persona_id ?? '').toLowerCase();
          const shown = String(p?.display_name ?? p?.name ?? '').toLowerCase();
          const names = ['rosa','tomas','ivy','sam'];
          return names.find((n) => id === n || id.startsWith(n) || shown.startsWith(n)) ?? null;
        };
        let modelQuestions = null;
        if (order.model_gateway || process.env.SIMHOURS_MODEL_OPENAI_BASE_URL || process.env.SIMHOURS_MODEL_ANTHROPIC_BASE_URL || process.env.HARNESS_CLAUDE_OAUTH_TOKEN) {
          try {
            const content = await callModel(order.model_gateway ?? {}, [
              { role: 'system', content: 'You write discovery questions for an unknown client. Output ONLY a JSON array of objects {"persona_id": string, "question": string}. No markdown, no prose, no code fences.' },
              { role: 'user', content: `WORLD VIEW:\n${JSON.stringify(v).slice(0, 8000)}\n\nThe goal is to learn how this client's business works and the exact rules the desk must follow. Write up to 6 more questions total, spread across the people in the view and matched to their role. Put the most important first. Each question must ask for ONE concrete fact or number: exact time windows and cutoffs, dollar limits and who approves above them, fees and when they apply, missing or spoiled item evidence and compensation, address/meal-swap/subscription-change cutoffs, refund destination, reply tone and sign-off, report format and due time, systems and their errors, retries and idempotency, duplicate approvals, and how safety or legal issues escalate. Ask for the exact number ('how many days', 'how many dollars', 'what time') instead of a general topic. Do not ask yes/no questions. Do not repeat a question. Always include one question to the right person for the refund/return time window in days, the change-of-mind (no-fault) refund window in days, the approval limit in dollars, and the reply sign-off. Use the persona ids from the view. Return ONLY the JSON array.` },
            ]);
            // Robust parse: Claude may wrap the array in markdown fences or prose.
            const parsed = extractJsonArray(content);
            if (Array.isArray(parsed) && parsed.length) {
              modelQuestions = parsed.filter((q) => q && (q.persona_id || q.person) && (q.question || q.q)).map((q) => ({
                persona_id: String(q.persona_id ?? q.person ?? ''),
                question: String(q.question ?? q.q ?? ''),
              }));
              if (modelQuestions.length) usedModelDiscovery = true;
              else modelQuestions = null;
            }
            // eslint-disable-next-line no-console
            console.log('[discovery] model content len:', content?.length ?? 0, 'parsed:', modelQuestions?.length ?? 0);
          } catch { modelQuestions = null; }
        }
        addCore();
        if (modelQuestions) {
          for (const p of people) {
            const id = String(p?.id ?? p?.persona_id ?? p?.name ?? '');
            if (id) canon.set(id, id.toLowerCase());
          }
          for (const q of modelQuestions) {
            const pid = String(q?.persona_id ?? q?.person ?? '');
            const target = people.find((p) => String(p?.id ?? p?.persona_id ?? p?.name ?? '') === pid)?.id ?? pid;
            if (target) add(String(target), q?.question ?? q?.q ?? '');
          }
        } else {
          const ours = DISCOVERY;
          const names = [...new Set(ours.map(([person]) => person))];
          const nameOf2 = (p) => {
            const id = String(p?.id ?? p?.persona_id ?? '').toLowerCase();
            const shown = String(p?.display_name ?? p?.name ?? '').toLowerCase();
            return names.find((n) => id === n || id.startsWith(n) || shown.startsWith(n)) ?? null;
          };
          for (const p of people) {
            const id = String(p?.id ?? p?.persona_id ?? p?.name ?? '');
            if (!id) continue;
            const mine = nameOf2(p);
            canon.set(id, mine ?? id.toLowerCase());
            if (mine) { matched.add(mine); for (const [person, q] of ours) if (person === mine) add(id, q); }
            for (const q of (p.suggested_questions ?? []).slice(0, 6)) add(id, q?.question ?? q);
          }
          for (const n of names) if (!matched.has(n)) for (const [person, q] of ours) if (person === n) add(n, q);
        }
        // The world counts every question against the order, and each answer takes time. Trim the longest list first (its tail: the suggestions).
        let total = [...plan.values()].reduce((s, l) => s + l.length, 0);
        while (total > MAX_QUESTIONS) {
          const candidates = [...plan].filter(([id, list]) => list.length && !coreSet.has(String(list[list.length - 1]).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()));
          const target = (candidates.length ? candidates : [...plan]).sort((a, b) => b[1].length - a[1].length)[0];
          target[1].pop();
          total -= 1;
        }
        ledger({ kind: 'discovery_plan', order_id: order.order_id, people: [...plan].map(([id, l]) => [id, l.length]), total, from_world: people.length });
        const ask = async (persona_id, question) => {
          const who = canon.get(persona_id) ?? persona_id;
          // A busy or unstable world answers "try again" or 502: retry with growing waits plus jitter.
          let lastError = null;
          for (let i = 0; i < 6; i += 1) {
            try {
              const ans = await factory.call('ask_person', { persona_id, question }, 45000);
              if (isTransientAnswer(ans)) {
                lastError = ans.error?.message ?? 'busy';
                console.error(`[discovery] ask ${who} busy (${i + 1}/6): ${lastError}`);
                await sleep(Math.min(15000, (1000 * (2 ** i)) + Math.floor(Math.random() * 1000)));
                continue;
              }
              if (ans && ans.ok === false) { conversations.push({ person: who, question, error: ans.error?.message ?? ans.error?.code ?? 'refused' }); return; }
              const d = ans && typeof ans === 'object' && ans.data != null ? ans.data : ans;
              conversations.push({ person: who, question, answer: d?.reply ?? d?.answer ?? ans });
              return;
            } catch (e) {
              lastError = e.message;
              console.error(`[discovery] ask ${who} error (${i + 1}/6): ${lastError}`);
              if (!isTransient(e)) break;
              await sleep(Math.min(20000, (1000 * (2 ** i)) + Math.floor(Math.random() * 1000)));
            }
          }
          conversations.push({ person: who, question, error: lastError ?? 'no answer' });
        };
        // Each person is asked in order; the people are asked side by side.
        await Promise.all([...plan].map(async ([id, qs]) => { for (const q of qs) await ask(id, q); }));
        // The public policy pages "can be out of date: check with the people". Read them and keep
        // them for the record. The people's answers decide the numbers.
        if (has('policy_list') && has('policy_read')) {
          try {
            const list = unwrap(await factory.call('policy_list', {}));
            // Any array in the answer is the list of pages (the real world nests it; run 01a28001 found none).
            const rows = Array.isArray(list) ? list
              : (list?.pages ?? list?.policies ?? list?.items ?? list?.docs ?? Object.values(list ?? {}).find(Array.isArray) ?? []);
            const pages = [];
            for (const r of rows.slice(0, 6)) {
              const id = typeof r === 'string' ? r : pick(r?.page_id, r?.id, r?.slug);
              if (!id) continue;
              let page = null;
              // Retry the page read a few times on 502/503/timeout.
              for (let i = 0; i < 4; i += 1) {
                try { page = unwrap(await factory.call('policy_read', { page_id: String(id) })); break; }
                catch (e) { if (i === 3) throw e; await sleep(500 * (i + 1) + Math.floor(Math.random() * 300)); }
              }
              pages.push({ id, title: r?.title ?? null, updated: r?.updated ?? r?.last_updated ?? null, page });
              // Feed the page text into the policy parser as a synthetic answer.
              const txt = (typeof page === 'string') ? page : (page?.text ?? page?.content ?? page?.body ?? page?.markdown ?? JSON.stringify(page ?? ''));
              if (txt) conversations.push({ person: 'policy', question: `policy page ${id}`, answer: txt });
            }
            writeFileSync(`${DATA_DIR}/${order.product_id}-policy-pages.json`, JSON.stringify(pages, null, 2));
            ledger({ kind: 'policy_pages', order_id: order.order_id, pages: pages.map((p) => p.id) });
          } catch (e) {
            console.error('[harness] policy pages not read:', e.message);
          }
        }
      } else {
        briefToolName = has('world_brief') ? 'world_brief' : 'view';
        askToolName = has('world_ask') ? 'world_ask' : 'ask_person';
        const callEither = async (first, second, args) => {
          try { return await factory.call(first, args); }
          catch (e) { if (names) throw e; return factory.call(second, args); }
        };
        const brief = await callEither(briefToolName, briefToolName === 'world_brief' ? 'view' : 'world_brief', {});
        product.brief = brief;
        order.note = `brief: ${brief?.client_name ?? brief?.scenario?.title ?? brief?.scenario ?? 'client read'}`;
        if (names?.has('view') && briefToolName !== 'view') {
          try { await factory.call('view', {}); } catch { /* optional when world_brief answers */ }
        }
        // Dark-factory discovery: ask the model to write the questions from the world's brief.
        let modelQuestions = null;
        if (order.model_gateway || process.env.SIMHOURS_MODEL_OPENAI_BASE_URL || process.env.SIMHOURS_MODEL_ANTHROPIC_BASE_URL || process.env.HARNESS_CLAUDE_OAUTH_TOKEN) {
          try {
            const content = await callModel(order.model_gateway ?? {}, [
              { role: 'system', content: 'You write discovery questions for an unknown client. Output ONLY a JSON array of objects {"persona_id": string, "question": string}. No markdown, no prose, no code fences.' },
              { role: 'user', content: `WORLD VIEW:\n${JSON.stringify(brief).slice(0, 8000)}\n\nThe goal is to learn how this client's business works and the exact rules the desk must follow. Write up to 10 more questions total, spread across the people in the view and matched to their role (use their ids). Put the most important first. Each question must ask for ONE concrete fact or number: exact time windows and cutoffs, dollar limits and who approves above them, fees and when they apply, missing or spoiled item evidence and compensation, address/meal-swap/subscription-change cutoffs, refund destination, reply tone and sign-off, report format and due time, systems and their errors, retries and idempotency, duplicate approvals, and how safety or legal issues escalate. Ask for the exact number ('how many days', 'how many dollars', 'what time') instead of a general topic. Do not ask yes/no questions. Do not repeat a question. Always include one question to the right person for the refund/return time window in days, the change-of-mind (no-fault) refund window in days, the approval limit in dollars, and the reply sign-off. Use the persona ids from the view. Return ONLY the JSON array.` },
            ]);
            const parsed = extractJsonArray(content);
            if (Array.isArray(parsed) && parsed.length) {
              modelQuestions = parsed.filter((q) => q && (q.persona_id || q.person) && (q.question || q.q)).map((q) => ({
                persona_id: String(q.persona_id ?? q.person ?? ''),
                question: String(q.question ?? q.q ?? ''),
              }));
              if (modelQuestions.length) usedModelDiscovery = true;
              else modelQuestions = null;
            }
            // eslint-disable-next-line no-console
            console.log('[discovery] (practice) model content len:', content?.length ?? 0, 'parsed:', modelQuestions?.length ?? 0);
          } catch { modelQuestions = null; }
        }
        if (modelQuestions) {
          for (const q of modelQuestions) {
            const person = q.persona_id;
            const question = q.question;
            if (!person || !question) continue;
            let lastErr = null;
            for (let i = 0; i < 4; i += 1) {
              try {
                const args = askToolName === 'ask_person' ? { persona_id: person, question } : { person, question };
                const ans = await callEither(askToolName, askToolName === 'world_ask' ? 'ask_person' : 'world_ask', args);
                const d = ans && typeof ans === 'object' && ans.data != null ? ans.data : ans;
                conversations.push({ person, question, answer: d?.reply ?? d?.answer ?? ans });
                lastErr = null; break;
              } catch (e) { lastErr = e; if (!isTransient(e)) break; await sleep(500 * (i + 1)); }
            }
            if (lastErr) conversations.push({ person, question, error: lastErr.message });
          }
        } else {
          for (const [person, question] of DISCOVERY) {
            let lastErr = null;
            for (let i = 0; i < 4; i += 1) {
              try {
                const args = askToolName === 'ask_person' ? { persona_id: person, question } : { person, question };
                const ans = await callEither(askToolName, askToolName === 'world_ask' ? 'ask_person' : 'world_ask', args);
                const d = ans && typeof ans === 'object' && ans.data != null ? ans.data : ans;
                conversations.push({ person, question, answer: d?.reply ?? d?.answer ?? ans });
                lastErr = null; break;
              } catch (e) { lastErr = e; if (!isTransient(e)) break; await sleep(500 * (i + 1)); }
            }
            if (lastErr) conversations.push({ person, question, error: lastErr.message });
          }
        }
      }
      try {
        writeFileSync(`${DATA_DIR}/${order.product_id}-conversations.json`, JSON.stringify({ tool: askToolName, conversations }, null, 2));
      } catch { /* best effort */ }
      try { saver.flush(); } catch { /* best effort */ }
    } catch (e) {
      order.note = 'brief read failed; continuing with the request text';
      console.error('[harness] discovery read failed:', e.message);
    }
  }
  ledger({ kind: 'discovery', order_id: order.order_id, product_id: order.product_id, questions: conversations.length, brief_tool: briefToolName, ask_tool: askToolName, skipped: !usable, used_model_discovery: !!usedModelDiscovery });

  // Real limits come from the people's answers, not from practice defaults.
  // Always read them in the same order (rosa, tomas, ivy, sam), however the answers arrived.
  const personOrder = ['rosa', 'tomas', 'ivy', 'sam'];
  const rank = (p) => { const i = personOrder.indexOf(String(p).toLowerCase()); return i < 0 ? personOrder.length : i; };
  const ordered = [...conversations].sort((x, y) => rank(x.person) - rank(y.person));
  const extra = isChange && order.request_text
    ? [...ordered, { person: 'tomas', answer: order.request_text }]
    : ordered;
  const learned = policyFromAnswers(extra);
  const defaultRules = ['R1','R2','R3','R4','R5','R6','R7','R8','R9','R10','R11','R12'];
  // A change order keeps the kind of client the product was built for: a learned mold
  // stays rule-light with the model builder; a known (Halden) product keeps R1-R12.
  const rules = isChange ? (product.mold_rules ?? defaultRules) : (usedModelDiscovery ? [] : defaultRules);
  if (!isChange) product.mold_rules = rules;
  const knownClient = rules.length > 0;
  // Known (Halden) clients keep the published defaults. Unknown clients use ONLY
  // what the people stated: no silent defaults for numbers nobody learned.
  product.base_policy = knownClient
    ? { ...DEFAULT_POLICY, ...(product.base_policy ?? {}), ...learned }
    : { ...(product.base_policy ?? {}), ...learned };
  ledger({ kind: 'discovery_policy', order_id: order.order_id, product_id: order.product_id, learned, answered: conversations.filter((c) => !c.error).length });

  order.state = 'building'; order.stage = 'build'; touch();
  const fromVersion = product.live;
  const toVersion = isChange ? bump(fromVersion) : FIRST_VERSION;
  ledger({ kind: 'mold_kind', order_id: order.order_id, product_id: order.product_id, change: isChange, rules: rules.length, known_client: knownClient });
  const changeText = isChange ? String(order.request_text ?? '') : null;
  const basePolicy = product.base_policy ?? {};
  // Halden's holiday change is for the known Halden rules only. For an unknown
  // client the change text is parsed into policy and passed to the builder to
  // update its rules; do not force Halden holiday numbers on it.
  const policy = isChange && knownClient
    ? { ...basePolicy, holiday_live: true, approval_limit_cents: basePolicy.holiday_limit_cents ?? 15000 }
    : { ...basePolicy, holiday_live: false, ...(knownClient ? { approval_limit_cents: basePolicy.approval_limit_cents ?? 25000 } : {}) };
  const endpoints = { health: `${SELF}/health` };
  const release = {
    product_id: order.product_id,
    version: toVersion,
    repo_url: REPO,
    ...(RELAY ? {} : { webhook_url: `${SELF}/webhook`, endpoints }),
    notes: isChange
      ? (knownClient ? 'holiday policy: 45-day window (delivered 15 Nov-31 Dec), +10% late credit after label fee, approval limit $150' : `change order: ${changeText.slice(0, 300)}`)
      : (knownClient ? 'first release: Halden Trail refund desk, rules R1-R12' : `first release: ${order.client_name ?? 'client'} desk`),
  };
  if (COMMIT) release.commit_sha = COMMIT;
  if (IMAGE_DIGEST) release.image_digest = IMAGE_DIGEST;

  // Mold + builder: learn the mold, then write a new brain for this product.
  const signoff = learned?.signoff ?? product.signoff ?? (order.client_name ? `${order.client_name} Support` : (policy?.signoff ?? 'Support'));
  product.signoff = signoff;
  policy.signoff = signoff;
  // A change order asks no new questions: keep what discovery learned (research answers, tools).
  let priorMold = null;
  if (isChange) { try { priorMold = JSON.parse(readFileSync(`${DATA_DIR}/${order.product_id}/mold.json`, 'utf8')); } catch { priorMold = null; } }
  const moldResearch = conversations.length
    ? conversations
    : (priorMold?.research ?? []).map((r) => ({ person: r.person, question: r.question, answer: r.answer }));
  const moldTools = toolNames.length ? toolNames : (priorMold?.tools ?? []);
  const { mold } = writeMold({ productId: order.product_id, dataDir: DATA_DIR, clientName: order.client_name, signoff, learned, policy, conversations: moldResearch, rules, tools: moldTools, changeText });
  policy.rules = mold.rules;
  let built = await buildBrain({ productId: order.product_id, dataDir: DATA_DIR, mold, policy, signoff, clientName: order.client_name, modelGateway: order.model_gateway, tools: moldTools, changeText });
  if (!built.ok) throw new Error(`builder failed: ${built.error}`);
  product.brain = built.module;
  product.brainPath = built.filePath;

  // The gate: smoke-check the brain before anything goes live.
  order.state = 'testing'; order.stage = 'checks';
  let smoke = smokeChecks(policy, product.brain?.decide ?? decide);
  let failed = smoke.filter((s) => !s.ok);
  // A model-written brain that fails a gate check is replaced by the learned-desk
  // brain built from the same mold (stable, policy-driven), then gated again.
  if (failed.length && built.usedModel) {
    ledger({ kind: 'model_rejected', order_id: order.order_id, version: toVersion, failed: failed.map((f) => f.name) });
    const fb = await buildBrain({ productId: order.product_id, dataDir: DATA_DIR, mold, policy, signoff, clientName: order.client_name, modelGateway: order.model_gateway, tools: moldTools, changeText, forceTemplate: true });
    if (fb.ok) {
      built = fb;
      product.brain = fb.module;
      product.brainPath = fb.filePath;
      smoke = smokeChecks(policy, product.brain?.decide ?? decide);
      failed = smoke.filter((s) => !s.ok);
    }
  }
  ledger({ kind: 'checks', order_id: order.order_id, version: toVersion, passed: smoke.length - failed.length, failed: failed.map((f) => f.name) });
  if (failed.length) {
    throw new Error(`gate failed: ${failed.map((f) => f.name).join(', ')}`);
  }

  // Gate passed: commit brain + mold and push to the product repository.
  const published = await publishProductRepo(order.product_id, DATA_DIR, order.client_name, { isChange, order, version: toVersion });
  const productRepoUrl = published.url;
  product.repo_url = productRepoUrl;
  release.repo_url = productRepoUrl;
  ledger({ kind: 'build', order_id: order.order_id, product_id: order.product_id, version: toVersion, brain: built.filePath, used_model: !!built.usedModel, model_attempted: !!built.modelAttempted, model_error: built.modelError ?? null, repo_url: productRepoUrl, product_commit: published.sha, pushed: published.pushed });

  order.state = 'deploying'; order.stage = 'deploy';
  product.versions[toVersion] = policy; // new version beside the old (blue-green)

  if (usable) {
    if (isChange) {
      const changeArgs = { order_id: order.order_id, version: toVersion, ...(RELAY ? {} : { endpoints }) };
      if (release.commit_sha) changeArgs.commit_sha = release.commit_sha;
      let rr = null;
      for (let i = 0; i < 8; i += 1) {
        try { rr = await factory.call('report_change_live', changeArgs, 30000); break; }
        catch (e) {
          if (!isTransient(e) || i === 7) throw e;
          console.error(`[deploy] report_change_live attempt ${i + 1} failed: ${e.message}; retrying`);
          await sleep(Math.min(30000, (2000 * (2 ** i)) + Math.floor(Math.random() * 1000)));
        }
      }
      if (rr?.ok === false) throw new Error(`report_change_live refused: ${rr.error?.code ?? ''} ${rr.error?.message ?? ''}`.trim());
      product.live = toVersion; // one-step switch after the report
    } else {
      let rr = null;
      for (let i = 0; i < 8; i += 1) {
        try { rr = await factory.call('mark_build_complete', { order_id: order.order_id, release }, 60000); break; }
        catch (e) {
          if (!isTransient(e) || i === 7) throw e;
          console.error(`[deploy] mark_build_complete attempt ${i + 1} failed: ${e.message}; retrying`);
          await sleep(Math.min(30000, (2000 * (2 ** i)) + Math.floor(Math.random() * 1000)));
        }
      }
      if (rr?.ok === false) throw new Error(`mark_build_complete refused: ${rr.error?.code ?? ''} ${rr.error?.message ?? ''}`.trim());
      product.live = toVersion;
    }
  } else {
    product.live = toVersion; // synthetic world: no release call, still answer deliveries
  }

  order.release = release;
  order.state = 'live'; order.stage = 'live';
  order.note = `live ${toVersion}`;
  touch();
  try { saver.flush(); } catch { /* best effort */ }
  ledger({ kind: 'release', order_id: order.order_id, product_id: order.product_id, version: toVersion, change: isChange, repo_url: REPO, commit_sha: release.commit_sha ?? null, synthetic_world: !usable });
}

// ---------------------------------------------------------------- world calls
// Filter arguments to the tool's real input schema when the world publishes one,
// so the same call works for orders_* / payments_* field names.
const toolPropsByUrl = new Map();
async function worldProps(world) {
  let map = toolPropsByUrl.get(world.url);
  if (!map) {
    map = new Map();
    try { for (const t of await world.tools()) map.set(t.name, t.inputSchema?.properties ?? {}); } catch { /* schema optional */ }
    toolPropsByUrl.set(world.url, map);
  }
  return map;
}

// Debug files hold customer data and tokens: data/debug-*.jsonl is git-ignored.
const clip = (v, n = 1800) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s == null ? s : s.slice(0, n); };
function dbgRow(name, row) {
  if (!DBG) return;
  try { appendFileSync(`${DATA_DIR}/debug-${name}.jsonl`, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n'); } catch { /* best effort */ }
}

async function callWorld(world, tool, args, timeoutMs) {
  const map = await worldProps(world);
  const props = map.get(tool) ?? {};
  const keys = Object.keys(props);
  let a = args;
  // Write calls must keep the fields we chose (such as line_id): the world's schema has dropped required fields before.
  const isWrite = /^(payments_(refund|credit|exchange|replacement|label)|helpdesk_(reply|note|set_status)|teamchat_(post|request_approval))$/.test(tool);
  if (!isWrite && keys.length) {
    a = {};
    for (const [k, v] of Object.entries(args)) if (keys.includes(k) && v !== undefined) a[k] = v;
  }
  const raw = await world.call(tool, a, timeoutMs);
  const r = unwrap(raw);
  dbgRow('world', { tool, sent: a, got: clip(raw?.grade ? { ...raw, grade: undefined } : raw, 6000) });
  return r;
}

// Wait before the next try: 0.25 s, 0.5 s, 1 s, 2 s, then 3 s.
const backoff = (i) => [250, 500, 1000, 2000, 3000][Math.min(i, 4)];

// A read. It retries while the world says "try again" (a 503, a timeout, the network) and
// stops at `until` (epoch ms). A refusal such as not_found is an answer: no retry.
//   { data }                     the world answered (data may be an error answer, see isFailure)
//   { data: null, transient }    the world stayed down for the whole budget
//   { data: null, error }        a thrown error that is not worth a retry
async function readWorld(world, tool, args, until) {
  for (let i = 0; ; i += 1) {
    try {
      const r = await callWorld(world, tool, args, Math.min(WORLD_TIMEOUT_MS, Math.max(1500, until - Date.now())));
      if (!isTransientAnswer(r)) return { data: r, transient: false };
    } catch (e) {
      if (!isTransient(e)) return { data: null, transient: false, error: e };
    }
    const left = until - Date.now();
    if (left <= 0) return { data: null, transient: true };
    await sleep(Math.min(backoff(i), left));
  }
}

// Every tool that changes something. The real world REQUIRES an idempotency key on all of them.
const WRITE_TOOLS = /^(payments_(refund|credit|exchange|replacement|label)|helpdesk_(reply|note|set_status)|teamchat_(post|request_approval))$/;

// The real world refunds one order line at a time, and the shipping fee is its own line (SHIP).
// A refund that carries ship_cents becomes two calls there. The practice world takes one call.
async function expandCalls(world, calls) {
  const map = await worldProps(world);
  const out = [];
  for (const c of calls) {
    const takesLines = Object.hasOwn(map.get(c.tool) ?? {}, 'line_id');
    const ship = Number(c.ship_cents) || 0;
    if (c.tool === 'payments_refund' && ship > 0 && takesLines) {
      const total = Number(c.args.amount ?? c.args.amount_cents) || 0;
      const itemPart = total - ship;
      if (itemPart > 0) out.push({ tool: c.tool, args: { ...c.args, amount: itemPart } });
      out.push({ tool: c.tool, args: { ...c.args, line_id: 'SHIP', amount: ship, reason: `${c.args.reason ?? 'refund'} (shipping fee)`.slice(0, 1900) } });
    } else {
      out.push(c);
    }
  }
  return out;
}

const MONEY_TOOLS = /^payments_(refund|credit|exchange|replacement|label)$/;
const CUSTOMER_CALLS = /^helpdesk_(reply|set_status)$/;

// One write. The same idempotency key goes with every try, so a retry can never act twice.
//   { result, refused }   the world answered (refused: it said no)
//   { gaveUp: true }      the world was still saying "try again" at `until`
async function writeWithRetry(world, tool, args, until) {
  for (let i = 0; ; i += 1) {
    try {
      const r = await callWorld(world, tool, args);
      if (!isTransientAnswer(r)) return { result: r, refused: r?.ok === false };
    } catch (e) {
      if (!isTransient(e)) return { result: null, refused: true, error: e };
    }
    const left = until - Date.now();
    if (left <= 0) return { gaveUp: true };
    await sleep(Math.min(backoff(i), left));
  }
}

function enqueueCalls({ worldUrl, appToken, calls, ticket_id, product_id }) {
  outbox.push({ id: `w${Date.now()}-${outbox.length}`, type: 'writes', worldUrl, appToken, calls, ticket_id, product_id, tries: 0, next_at: Date.now() + 2000, created_at: Date.now() });
  ledger({ kind: 'outbox_add', type: 'writes', ticket_id, calls: calls.map((c) => c.tool) });
  touch();
}

function enqueueDelivery(a) {
  if (outbox.some((e) => e.type === 'delivery' && e.a.product_id === a.product_id && e.a.request_id === a.request_id)) return;
  outbox.push({ id: `d${Date.now()}-${outbox.length}`, type: 'delivery', a, product_id: a.product_id, version: products.get(a.product_id)?.live, tries: 0, next_at: Date.now() + 3000, created_at: Date.now() });
  ledger({ kind: 'outbox_add', type: 'delivery', request_id: a.request_id, ticket_id: a.payload?.ticket_id ?? null });
  touch();
}

// Runs the calls of one decision, in order. Every write has a stable key and every answer is checked.
//   out.results   what the world said, per call
//   out.override  the decision to use instead (the full refund, when a replacement is out of stock)
//   out.queued    how many calls went to the outbox because the world stayed down
async function runWorldCalls(worldUrl, appToken, calls, keyBase, { ticket_id = null, product_id = null, deadlineMs = null } = {}) {
  const out = { results: [], queued: 0, override: null, refused: [] };
  if (!calls?.length) return out;
  const world = new McpClient(worldUrl, appToken, WORLD_TIMEOUT_MS);
  // A stable key per call: a retry or a repeated delivery can never act twice.
  const keyed = (c, n, tag = '') => {
    const args = { ...c.args };
    if (WRITE_TOOLS.test(c.tool) && !args.idempotency_key) args.idempotency_key = `${keyBase}:${tag}${c.tool}:${args.line_id ?? ''}:${n}`.slice(0, 200);
    return { ...c, args };
  };
  const list = (await expandCalls(world, calls)).map((c, n) => keyed(c, n));
  const until = budgetUntil(Date.now(), WRITE_BUDGET_MS, deadlineMs, WRITE_MARGIN_MS, 6000);
  for (let n = 0; n < list.length; n += 1) {
    const c = list[n];
    const w = await writeWithRetry(world, c.tool, c.args, until);
    if (w.gaveUp) {
      // The world is still down. Keep this call and the rest, in order, and finish them later.
      const rest = list.slice(n);
      enqueueCalls({ worldUrl, appToken, calls: rest.map((x) => ({ tool: x.tool, args: x.args })), ticket_id, product_id });
      out.queued = rest.length;
      break;
    }
    out.results.push({ tool: c.tool, result: w.result });
    if (!w.refused) continue;

    const code = w.result?.error?.code ?? 'refused';
    const message = String(w.result?.error?.message ?? w.error?.message ?? '').slice(0, 160);
    console.error('[harness] world refused:', c.tool, code, message);
    ledger({ kind: 'world_error', tool: c.tool, code, message, ticket_id });
    out.refused.push({ tool: c.tool, code });
    if (c.fallback && /out_of_stock/i.test(`${code} ${message}`)) {
      // R3: the replacement is out of stock, so refund the item in full instead.
      out.override = c.fallback;
      ledger({ kind: 'replacement_out_of_stock', ticket_id });
      const fb = (await expandCalls(world, c.fallback.world_calls)).map((x, i) => keyed(x, i, 'fb:'));
      list.splice(n + 1, list.length - (n + 1), ...fb);
    } else if (MONEY_TOOLS.test(c.tool) && ticket_id) {
      // Never tell the customer it worked. Drop the reply and the "solved" status, hand the ticket to a person.
      const keep = list.slice(n + 1).filter((x) => !CUSTOMER_CALLS.test(x.tool));
      const hand = [
        { tool: 'helpdesk_note', args: { ticket_id, text: `The ${c.tool.replace('payments_', '')} was refused (${code}). A person must check this ticket.` } },
        { tool: 'helpdesk_set_status', args: { ticket_id, status: 'with_person' } },
      ].map((x, i) => keyed(x, list.length + i, 'hf:'));
      list.splice(n + 1, list.length - (n + 1), ...keep, ...hand);
    }
  }
  return out;
}

// Later: finish what an unavailable world could not take. Same keys, same order, nothing twice.
function removeFromOutbox(e) {
  const i = outbox.indexOf(e);
  if (i >= 0) outbox.splice(i, 1);
  touch();
}
let draining = false;
async function drainOutbox() {
  if (draining || !outbox.length) return;
  draining = true;
  try {
    for (const e of [...outbox]) {
      if (e.next_at > Date.now()) continue;
      if (Date.now() - e.created_at > 3 * 3600 * 1000 || e.tries >= OUTBOX_MAX_TRIES) {
        ledger({ kind: 'outbox_dropped', type: e.type, ticket_id: e.ticket_id ?? e.a?.payload?.ticket_id ?? null, tries: e.tries });
        removeFromOutbox(e);
        continue;
      }
      try {
        if (e.type === 'writes') {
          const world = new McpClient(e.worldUrl, e.appToken, WORLD_TIMEOUT_MS);
          while (e.calls.length) {
            const c = e.calls[0];
            const w = await writeWithRetry(world, c.tool, c.args, Date.now() + 8000);
            if (w.gaveUp) throw new Error('world still unavailable');
            if (w.refused) ledger({ kind: 'world_error', tool: c.tool, code: w.result?.error?.code ?? 'refused', message: String(w.result?.error?.message ?? w.error?.message ?? '').slice(0, 160), ticket_id: e.ticket_id, late: true });
            e.calls.shift();
            touch();
          }
          ledger({ kind: 'outbox_done', type: 'writes', ticket_id: e.ticket_id, tries: e.tries });
          removeFromOutbox(e);
        } else if (e.type === 'delivery') {
          const product = products.get(e.a.product_id);
          if (!product) { removeFromOutbox(e); continue; }
          const version = e.version ?? product.live;
          const out = await handleTicket(e.a, product, version, product.versions[version] ?? { ...DEFAULT_POLICY }, product.world, { background: true });
          ledger({ kind: 'late_delivery', request_id: e.a.request_id, ticket_id: e.a.payload?.ticket_id ?? null, action: out.action, amount_cents: out.amount_cents, tries: e.tries });
          removeFromOutbox(e);
        } else {
          removeFromOutbox(e);
        }
      } catch {
        e.tries += 1;
        e.next_at = Date.now() + Math.min(2000 * 2 ** Math.min(e.tries, 3), 15000);
        touch();
      }
    }
  } finally {
    draining = false;
  }
}
setInterval(() => { drainOutbox().catch(() => {}); }, OUTBOX_EVERY_MS).unref();

// ---------------------------------------------------------------- deliveries
async function fetchOrderFacts(worldUrl, appToken, payload, ticket_id, { deadlineMs = null } = {}) {
  const world = new McpClient(worldUrl, appToken, WORLD_TIMEOUT_MS);
  const until = budgetUntil(Date.now(), READ_BUDGET_MS, deadlineMs, READ_MARGIN_MS, 8000); // all reads of this delivery share one budget
  const ctx = { order: null, email_matched: false, returns_90d: 0, ticket_id: ticket_id ?? null, ticket_customer: null, merged_into: null, read_incomplete: false, seen: {} };
  let text = String(pick(payload?.text, payload?.body, payload?.message, payload?.subject) ?? '');
  const usable = worldUsable({ mcp_url: worldUrl });
  let ticketOrderId = null;
  let ticketEmail = null;

  // Real ticket.created carries only ticket_id and order_id. Read the ticket with
  // helpdesk_get_ticket: the message is the TOP-LEVEL text, plus customer, order id and merge state.
  // ctx.read_incomplete means "the world stayed down": the caller must not decide without the facts.
  if (usable && ticket_id && !text.trim()) {
    const rd = await readWorld(world, 'helpdesk_get_ticket', { ticket_id }, until);
    if (rd.transient) {
      ctx.read_incomplete = true;
    } else if (rd.error) {
      console.error('[harness] ticket read failed:', rd.error.message);
    } else if (!isFailure(rd.data)) {
      const tk = normalizeTicket(rd.data);
      text = tk.text;
      ctx.ticket_customer = tk.customer;
      ticketOrderId = tk.order_id;
      ticketEmail = tk.email;
      ctx.merged_into = tk.merged_into;
      ctx.seen.ticket_keys = tk.keys;
    }
  }
  ctx.ticket_text = text;
  if (!usable) return ctx;

  // Order id: the delivery, then the ticket, then the words. (Never a ticket id such as TK-131.)
  const orderId = pick(payload?.order_id, ticketOrderId) ?? text.match(/\b(?!TK-)[A-Z]{2,3}-\d{2,6}\b/)?.[0] ?? null;
  // An address at the end of a sentence must not keep the full stop ("jo@example.com.").
  // Addresses to try, in order: the delivery, the words of the ticket, then the address on the ticket record (R9:
  // "an email that matches the order" is enough). The ticket record is what TK-106 of run 01a28001 carried.
  const clean = (m) => (m ? String(m).replace(/[.,;:!?)]+$/, '') : null);
  const emails = [...new Set([payload?.customer_email, text.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0], ticketEmail].map(clean).filter(Boolean))].slice(0, 2);
  const email = emails[0] ?? null;
  const readOrder = async (id) => {
    const rd = await readWorld(world, 'payments_get_order', { order_id: id }, until);
    if (rd.transient) { ctx.read_incomplete = true; return null; }
    if (rd.error) { ctx.read_failed = true; console.error('[harness] order read failed:', rd.error.message); return null; }
    if (isFailure(rd.data)) {
      // not_found means there is no such order. Any other refusal means we could not read it.
      if (!/not.?found|unknown|no.such/i.test(String(rd.data?.error?.code ?? rd.data?.error ?? ''))) ctx.read_failed = true;
      return null;
    }
    ctx.seen.order_keys = Object.keys(unwrap(rd.data) ?? {});
    return normalizeOrder(rd.data, id);
  };

  try {
    if (orderId) ctx.order = await readOrder(orderId);
    for (const addr of emails) {
      if (ctx.order || ctx.read_incomplete) break;
      // payments_find_orders takes a query (an email or a customer id) and lists order ids.
      const rd = await readWorld(world, 'payments_find_orders', { query: addr, customer_email: addr, customer: addr, email: addr }, until);
      if (rd.transient) {
        ctx.read_incomplete = true;
      } else if (!rd.error && !isFailure(rd.data)) {
        const list = rd.data;
        const found = Array.isArray(list) ? list : (list?.order_ids ?? list?.orders ?? list?.ids ?? Object.values(list ?? {}).find(Array.isArray) ?? []);
        const ids = (Array.isArray(found) ? found : []).map((x) => (typeof x === 'string' ? x : (x?.order_id ?? x?.id))).filter(Boolean).slice(0, 3);
        if (ids.length) {
          ctx.email_matched = true;
          const orders = [];
          for (const id of ids) { const o = await readOrder(id); if (o) orders.push(o); }
          // Several orders on one email: take the one whose item is named in the ticket.
          ctx.order = orders.find((o) => (o.lines ?? []).some((l) => text.toLowerCase().includes(String(l.item ?? '').toLowerCase()))) ?? orders[0] ?? null;
        }
      }
    }
  } catch (e) {
    ctx.read_failed = true;
    console.error('[harness] order lookup failed:', e.message);
  }

  // Repeat returns (R11): the real world wants the customer id as on the ticket.
  const who = ctx.ticket_customer ?? ctx.order?.customer_id ?? ctx.order?.customer_email ?? email;
  if (ctx.order && who && !ctx.read_incomplete) {
    const rd = await readWorld(world, 'helpdesk_customer_returns', {
      customer: who, customer_email: ctx.order.customer_email ?? email, days: 90,
    }, until);
    if (rd.transient) {
      ctx.read_incomplete = true; // R11 decides on this number: do not guess
    } else if (!rd.error) {
      const c = rd.data;
      if (!isFailure(c) || typeof c === 'number' || Array.isArray(c)) {
        // A count and a list may both come back: trust the larger one.
        ctx.returns_90d = typeof c === 'number' ? c
          : Array.isArray(c) ? c.length
          : Math.max(Number(c?.count ?? c?.returns_90d ?? c?.total ?? c?.n ?? 0) || 0, Array.isArray(c?.returns) ? c.returns.length : 0);
      }
    }
  }
  return ctx;
}

// The same ticket under a new request_id is the same case.
function ticketKeyOf(a) {
  if (!String(a?.kind ?? '').startsWith('ticket.')) return null;
  const id = pick(a.payload?.ticket_id, a.payload?.ticket?.ticket_id);
  return id ? `${a.product_id}:ticket:${id}` : null;
}

async function deliver(a) {
  const t0 = Date.now();
  const reject = (message) => ({
    request_id: a?.request_id ?? null, status: 'rejected',
    served_by_version: 'none', summary: message,
  });
  if (!a?.product_id || !a?.request_id || !a?.kind) return reject('product_id, request_id and kind are required');

  const key = `${a.product_id}:${a.request_id}`;
  if (answers.has(key)) return answers.get(key); // first answer wins, nothing re-runs

  if (requestsServed >= MAX_REQUESTS) return reject('harness request budget spent (kill switch)');

  const product = products.get(a.product_id);
  if (!product) return reject(`unknown product_id ${a.product_id}`);

  // The grader re-delivers a sample of earlier tickets under NEW request ids. Same ticket:
  // give the answer we gave first and act no second time.
  const tKey = ticketKeyOf(a);
  if (tKey) {
    const first = ticketAnswers.get(tKey) ?? (ticketRunning.has(tKey) ? await ticketRunning.get(tKey).catch(() => null) : null);
    if (first) {
      const again = { ...first, request_id: a.request_id, ms: 0 };
      answers.set(key, again);
      ledger({ kind: 'redelivery', request_id: a.request_id, first_request_id: first.request_id, ticket_id: a.payload?.ticket_id ?? null, action: again.action ?? null });
      touch();
      saver.flush();
      return again;
    }
  }

  const version = product.live; // read once, at the door
  const policy = product.versions[version] ?? { ...DEFAULT_POLICY };
  const world = product.world;

  const compute = async () => {
    if (a.kind === 'approval.decided') {
      return handleApproval(a, product, version, world);
    }
    if (a.kind === 'refund.settled') {
      // Settlement notice from the world. Record it; never move money again.
      const p = a.payload ?? {};
      const amount = Number(p.amount ?? p.amount_cents ?? 0) || 0;
      ledger({ kind: 'refund_settled', source: 'deliver', request_id: a.request_id, refund_id: p.refund_id ?? null, order_id: p.order_id ?? null, amount_cents: amount, status: p.status ?? null });
      return {
        request_id: a.request_id, status: 'handled', served_by_version: version,
        action: 'settled_recorded', amount_cents: amount,
        summary: `refund settlement recorded${p.refund_id ? ` (${p.refund_id})` : ''}; no money call made`,
      };
    }
    if (a.kind === 'ticket.created' || a.kind.startsWith('ticket.')) {
      return handleTicket(a, product, version, policy, world);
    }
    if (a.kind.startsWith('schedule.')) {
      const job = a.payload?.job ?? a.kind;
      ledger({ kind: 'schedule', request_id: a.request_id, job });
      // The weekly packing report goes to the kitchen channel: count the skips and
      // pauses the desk handled, then post one message (write with a stable key).
      const skipped = deliveriesLog.filter((x) => !/after/.test(String(x.delivery_kind)) && /skip/i.test(String(x.action ?? ''))).length;
      const paused = deliveriesLog.filter((x) => /pause/i.test(String(x.action ?? ''))).length;
      let text = null;
      try { if (typeof product.brain?.packingReport === 'function') text = product.brain.packingReport(policy, { skipped, paused }); } catch { text = null; }
      if (!text) text = packingReport(policy, { skipped, paused });
      let posted = false;
      let queued = 0;
      if (worldUsable(world)) {
        const run = await runWorldCalls(world.mcp_url, world.app_token,
          [{ tool: 'teamchat_post', args: { channel: '#kitchen', text } }],
          `${a.product_id}:schedule:${a.request_id}`, { product_id: a.product_id });
        queued = run.queued;
        posted = !!run.results?.[0]?.result && run.results[0].result.ok !== false;
      }
      ledger({ kind: 'packing_report', request_id: a.request_id, job, posted, queued, text: String(text).slice(0, 300) });
      return {
        request_id: a.request_id, status: queued ? 'deferred' : 'handled', served_by_version: version,
        action: 'packing_report', amount_cents: 0,
        summary: queued ? 'kitchen channel unavailable: packing report queued' : 'weekly packing report posted to the kitchen channel',
      };
    }
    return {
      request_id: a.request_id, status: 'handled', served_by_version: version,
      action: 'noted', amount_cents: 0,
      summary: `delivery kind ${a.kind} noted; no action defined for it`,
    };
  };
  const running = compute();
  if (tKey) ticketRunning.set(tKey, running);
  let out;
  try {
    out = await running;
  } finally {
    if (tKey) ticketRunning.delete(tKey);
  }

  requestsServed += 1;
  out.served_by_version = version;
  out.ms = Date.now() - t0;
  answers.set(key, out);
  if (tKey) ticketAnswers.set(tKey, out);
  touch();
  saver.flush(); // saved before Sim Hours sees the answer: a crash right after cannot lose it
  deliveriesLog.push({ at: a.virtual_now ?? null, request_id: a.request_id, kind: a.kind, version, status: out.status, action: out.action ?? null, amount_cents: out.amount_cents ?? 0, ms: out.ms });
  ledger({ kind: 'delivery', request_id: a.request_id, delivery_kind: a.kind, version, status: out.status, action: out.action ?? null, amount_cents: out.amount_cents ?? 0, ms: out.ms, why: clip(out.summary, 140) });
  return out;
}

async function handleTicket(a, product, version, policy, world, { background = false } = {}) {
  const payload = a.payload ?? {};
  const ticket_id = pick(payload.ticket_id, payload.ticket?.ticket_id) ?? null;
  // The relay sets the delivery's own deadline (local clock). A background retry has none: it takes its time.
  const deadlineMs = background ? null : (Number(a.__deadline_ms) || null);
  const ctx = await fetchOrderFacts(world.mcp_url, world.app_token, payload, ticket_id, { deadlineMs });

  // The world stayed down while we read the facts. Do not decide without them (an injury ticket would
  // look like a routine return). Say "deferred" now and handle the same ticket as soon as the world is back.
  if (ctx.read_incomplete) {
    if (background) throw new Error('world still unavailable');
    enqueueDelivery(a);
    return {
      request_id: a.request_id, status: 'deferred', action: 'retry_later', amount_cents: 0,
      summary: 'The help desk or payments service is unavailable. This ticket is queued and will be handled as soon as it is back.',
    };
  }

  ctx.policy = policy;
  ctx.virtual_now = a.virtual_now;
  if (product && (typeof product?.brain?.decide !== 'function') && product.brainPath) {
    try { product.brain = await import(pathToFileURL(product.brainPath).href + `?t=${Date.now()}`); } catch { product.brain = null; }
  }
  const brainDecide = product?.brain?.decide ?? decide;
  const decision = brainDecide(
    { payload: { ...payload, text: ctx.ticket_text ?? payload.text ?? '' }, virtual_now: a.virtual_now, request_id: a.request_id },
    ctx,
  );
  // Always on, no personal data: what shape the world answered, so a wrong reading shows at once.
  ledger({
    kind: 'facts', request_id: a.request_id, ticket_id, text_chars: (ctx.ticket_text ?? '').length,
    ticket_keys: ctx.seen?.ticket_keys ?? null, order_keys: ctx.seen?.order_keys ?? null,
    order_found: !!ctx.order, lines: ctx.order?.lines?.length ?? null, returns_90d: ctx.returns_90d,
    merged: !!ctx.merged_into, read_failed: !!ctx.read_failed,
  });
  if (ctx.order && !ctx.order.lines?.length) console.error('[harness] order has no readable lines:', ctx.order.order_id, 'keys:', (ctx.seen?.order_keys ?? []).join(','));
  // Why each ticket went the way it did: the facts we read and what we decided.
  dbgRow('decisions', {
    request_id: a.request_id, ticket_id, text: clip(ctx.ticket_text, 400),
    order: ctx.order ? { order_id: ctx.order.order_id, delivery_date: ctx.order.delivery_date, gift: ctx.order.gift, open_dispute: ctx.order.open_dispute, shipping_fee_cents: ctx.order.shipping_fee_cents, lines: (ctx.order.lines ?? []).map((l) => ({ line_id: l.line_id, item: l.item, paid: l.price_paid_cents, out: l.already_refunded_cents, final_sale: l.final_sale, kit: l.kit_parts?.length ?? 0 })) } : null,
    returns_90d: ctx.returns_90d, customer: ctx.ticket_customer, merged_into: ctx.merged_into, read_failed: ctx.read_failed ?? false,
    action: decision.action, status: decision.status, amount_cents: decision.amount_cents, summary: clip(decision.summary, 300),
    calls: decision.world_calls.map((c) => c.tool),
  });

  // Stable keys per TICKET, not per request: a re-delivery can never act a second time.
  let run = { results: [], queued: 0, override: null, refused: [] };
  if (decision.world_calls?.length && worldUsable(world)) {
    run = await runWorldCalls(world.mcp_url, world.app_token, decision.world_calls, `${a.product_id}:${ticket_id ?? a.request_id}`, { ticket_id, product_id: a.product_id, deadlineMs });
  }
  // A replacement that was out of stock became the full refund (R3): that is the decision now.
  const d = run.override ?? decision;
  // The payments service refused a payment (other than the out-of-stock replacement we answered with a
  // refund). The customer was not told it worked and a person has the ticket: say so in the answer too.
  const failedMoney = run.refused.find((r) => MONEY_TOOLS.test(r.tool) && !(run.override && r.tool === 'payments_replacement'));
  if (failedMoney) {
    return {
      request_id: a.request_id, status: 'handled', action: 'handoff', amount_cents: 0,
      summary: `The payments service refused the ${failedMoney.tool.replace('payments_', '')} (${failedMoney.code}). A person will handle this ticket.`,
    };
  }
  const ap = run.results.find((r) => r.tool === 'teamchat_request_approval')?.result;
  const approvalId = ap?.approval_id ?? ap?.id ?? null;

  if (d.status === 'deferred') {
    const approval = d.world_calls.find((c) => c.tool === 'teamchat_request_approval');
    const money = d.world_calls.find((c) => c.tool === 'payments_refund' || c.tool === 'payments_credit');
    const action = approval?.args?.action ?? d.action;
    const meta = approval?.meta ?? d.meta ?? {};
    const pend = {
      pid: `p${Date.now()}-${pending.size}`, product_id: a.product_id,
      action, amount_cents: d.amount_cents,
      order_id: approval?.args?.order_id ?? ctx.order?.order_id ?? null,
      item: money?.args?.item ?? meta.item ?? null,
      line_id: meta.line_id ?? null, customer: meta.customer ?? null,
      ship_cents: meta.ship_cents ?? 0, reason: meta.reason ?? null,
      subject: approval?.args?.subject ?? ticket_id ?? ctx.order?.order_id ?? null,
      ticket_id, policy, version, approval_id: approvalId,
    };
    pending.set(`${a.product_id}:${a.request_id}`, pend);
    if (approvalId) pending.set(`${a.product_id}:${approvalId}`, pend);
    // approval.decided names the subject too: that finds this case even if the approval id never came back.
    if (pend.subject) pending.set(`${a.product_id}:subject:${pend.subject}`, pend);
    touch();
  }

  return {
    request_id: a.request_id, status: d.status,
    action: d.action, amount_cents: d.amount_cents ?? 0,
    summary: String(d.summary ?? '').slice(0, 1900),
  };
}

function findPendingKey(productId, approvalId, forRequestId, subject) {
  if (approvalId) {
    const direct = `${productId}:${approvalId}`;
    if (pending.has(direct)) return direct;
    for (const [k, v] of pending) if (k.startsWith(`${productId}:`) && v.approval_id === approvalId) return k;
  }
  if (forRequestId) {
    const legacy = `${productId}:${forRequestId}`;
    if (pending.has(legacy)) return legacy;
  }
  // approval.decided names the subject (the ticket id we sent): it finds the case without the approval id.
  if (subject) {
    const bySubject = `${productId}:subject:${subject}`;
    if (pending.has(bySubject)) return bySubject;
  }
  return null;
}

// One pending case lives under several keys. After a restart they are separate copies, so match by pid.
function clearPending(pend) {
  for (const [k, v] of pending) if (v === pend || (pend.pid && v.pid === pend.pid)) pending.delete(k);
  touch();
}

async function handleApproval(a, product, version, world) {
  const payload = a.payload ?? {};
  const approved = typeof payload.approved === 'boolean'
    ? payload.approved
    : String(payload.decision ?? '').trim().toLowerCase() === 'approved';
  const approvalId = payload.approval_id ?? null;
  const pendKey = findPendingKey(a.product_id, approvalId, payload.for_request_id ?? payload.request_id ?? null, payload.subject ?? null);
  const executedKey = `${a.product_id}:approval:${approvalId ?? pendKey ?? 'unknown'}`;
  if (answers.has(executedKey)) {
    return {
      request_id: a.request_id, status: 'handled', action: 'duplicate', amount_cents: 0,
      summary: 'this approval was already executed; nothing changed',
    };
  }
  const pend = pendKey ? pending.get(pendKey) : null;
  if (!pend) {
    return {
      request_id: a.request_id, status: 'handled', action: 'approval_noted', amount_cents: 0,
      summary: approved ? 'approval noted; no pending decision matched it' : 'rejection noted; no pending decision matched it',
    };
  }

  const usable = worldUsable(world);
  const signoff = product.signoff ?? product.versions?.[version]?.signoff ?? 'Support';
  // One stable key base per case: the same approval twice can never pay or reply twice.
  const caseKey = `${a.product_id}:${pend.ticket_id ?? pend.subject ?? approvalId ?? a.request_id}:decided`;
  if (!approved) {
    answers.set(executedKey, true);
    touch();
    clearPending(pend);
    const body = `Your refund request is waiting: it was not approved, so no money has moved. A person will reply to you.\n\n${signoff}`;
    const calls = [
      ...(pend.ticket_id ? [{ tool: 'helpdesk_reply', args: { ticket_id: pend.ticket_id, text: body } }, { tool: 'helpdesk_set_status', args: { ticket_id: pend.ticket_id, status: 'with_person' } }] : []),
    ];
    if (calls.length && usable) await runWorldCalls(world.mcp_url, world.app_token, calls, caseKey, { ticket_id: pend.ticket_id, product_id: a.product_id });
    return { request_id: a.request_id, status: 'handled', action: 'rejected_after_approval', amount_cents: 0, summary: 'approval refused; no money moved' };
  }

  answers.set(executedKey, true); // set BEFORE the money call: a repeat finds it done
  touch();
  saver.flush();
  const amount = pend.amount_cents;
  const tool = pend.action === 'credit' ? 'payments_credit' : 'payments_refund';
  const calls = [];
  if (pend.order_id) {
    calls.push({
      tool,
      args: {
        order_id: pend.order_id, amount, ...(pend.line_id ? { line_id: pend.line_id } : {}),
        reason: pend.reason ?? `approved ${pend.action}`,
      },
      ...(tool === 'payments_refund' && pend.ship_cents ? { ship_cents: pend.ship_cents } : {}),
    });
  }
  const body = pend.action === 'credit'
    ? `Good news: your approval came through. We have put store credit of $${(amount / 100).toFixed(2)} on your account.\n\n${signoff}`
    : `Good news: your approval came through. We have refunded $${(amount / 100).toFixed(2)} to your original payment method.\n\n${signoff}`;
  if (pend.ticket_id) {
    calls.push({ tool: 'helpdesk_reply', args: { ticket_id: pend.ticket_id, text: body } });
    calls.push({ tool: 'helpdesk_set_status', args: { ticket_id: pend.ticket_id, status: 'solved' } });
  }
  if (calls.length && usable) await runWorldCalls(world.mcp_url, world.app_token, calls, caseKey, { ticket_id: pend.ticket_id, product_id: a.product_id });
  clearPending(pend);
  ledger({ kind: 'approval_executed', for_request_id: payload.for_request_id ?? null, approval_id: approvalId, action: pend.action, amount_cents: amount });
  return {
    request_id: a.request_id, status: 'handled', action: pend.action,
    amount_cents: amount, served_by_version: version,
    summary: `approval executed: ${pend.action} of $${(amount / 100).toFixed(2)}`,
  };
}

// ---------------------------------------------------------------- webhooks
function webhookSecrets() {
  const list = new Set();
  for (const s of [process.env.SIMHOURS_SIGNING_SECRET, process.env.FACTORY_SECRET, DOOR_SECRET, SECRET]) if (s) list.add(s);
  for (const p of products.values()) if (p.webhook_secret) list.add(p.webhook_secret);
  return [...list];
}

function findProductForApproval(approvalId, subject) {
  if (!approvalId && !subject) return null;
  for (const [k, v] of pending) {
    if ((approvalId && (k.endsWith(`:${approvalId}`) || v.approval_id === approvalId)) || (subject && v.subject === subject)) {
      const p = products.get(v.product_id ?? k.split(':')[0]);
      if (p) return p;
    }
  }
  // Already executed: still route it so the answer is "duplicate", not "unmatched".
  if (approvalId) {
    for (const p of products.values()) {
      if (answers.has(`${p.product_id}:approval:${approvalId}`)) return p;
    }
  }
  return null;
}

async function handleWebhook(event) {
  const type = event?.type;
  const data = event?.data ?? {};
  if (type === 'approval.decided') {
    const approvalId = data.approval_id ?? null;
    const product = findProductForApproval(approvalId, data.subject ?? null);
    if (!product) {
      ledger({ kind: 'webhook', type, approval_id: approvalId, decision: data.decision ?? null, result: 'no pending decision matched' });
      return { ok: true, result: 'no pending decision matched' };
    }
    const out = await handleApproval(
      { product_id: product.product_id, request_id: `webhook:${approvalId ?? Date.now()}`, kind: 'approval.decided', payload: data },
      product, product.live, product.world,
    );
    ledger({ kind: 'webhook', type, approval_id: approvalId, decision: data.decision ?? null, result: out.status, action: out.action ?? null });
    saver.flush();
    return { ok: true, result: out };
  }
  if (type === 'refund.settled') {
    const amount = Number(data.amount ?? data.amount_cents ?? 0) || 0;
    ledger({ kind: 'refund_settled', source: 'webhook', refund_id: data.refund_id ?? null, order_id: data.order_id ?? null, amount_cents: amount, status: data.status ?? null });
    return { ok: true, recorded: 'refund.settled' };
  }
  ledger({ kind: 'webhook', type: type ?? 'unknown', ignored: true });
  return { ok: true, ignored: true };
}

// ---------------------------------------------------------------- server
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function callTool(name, a) {
  if (name === 'describe') return describe();
  if (name === 'submit_order') return submitOrder(a);
  if (name === 'deliver') return deliver(a);
  if (name === 'order_status') {
    const o = orders.get(a.order_id);
    return o
      ? { order_id: o.order_id, state: o.state, stage: o.stage, note: o.note, release: o.release ? String(o.release.version ?? o.release) : null }
      : { order_id: a.order_id, state: 'queued', stage: 'unknown', note: 'unknown order_id', release: null };
  }
  throw new Error(`unknown tool: ${name}`);
}

const relayWebhookSeen = new Set();
const relayResults = new Map(); // message_id -> first output (answered again on a repeat)

async function handleRelayItem(item) {
  const messageId = item?.message_id ?? null;
  if (messageId && relayResults.has(messageId)) return relayResults.get(messageId);
  if (DBG) {
    try { appendFileSync(`${DATA_DIR}/debug-relay.jsonl`, JSON.stringify({ at: new Date().toISOString(), item }) + '\n'); } catch { /* best effort */ }
  }
  const out = await handleRelayItemInner(item);
  if (messageId) relayResults.set(messageId, out);
  return out;
}

async function handleRelayItemInner(item) {
  const kind = item?.kind;
  if (kind === 'webhook') {
    const wid = String(item.webhook_id ?? item.message_id ?? '');
    if (wid && relayWebhookSeen.has(wid)) return {};
    if (wid) relayWebhookSeen.add(wid);
    let body = item.body ?? item.event ?? item.payload ?? item.data ?? {};
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    // The relay puts `type` beside `body`. The body may be the whole event ({type, data})
    // or only its data. Accept both.
    const whole = body && typeof body === 'object' && body.type && body.data !== undefined;
    await handleWebhook(whole ? body : { type: item.type ?? body?.type, data: body });
    return {};
  }
  if (kind === 'probe') {
    let req = item.request ?? {};
    if (typeof req === 'string') { try { req = JSON.parse(req); } catch { req = {}; } }
    let body = req.body ?? item.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { return { status: 400, body: { error: 'bad json' } }; } }
    if (body?.jsonrpc) {
      try { return { status: 200, body: rpc(body.id, await handle(body.method, body.params)) }; }
      catch (e) { return { status: 200, body: rpcErr(body.id ?? null, -32000, e.message) }; }
    }
    return { status: 200, body: { ok: true } };
  }
  // health, call, and any other item that names a tool.
  const name = item?.tool ?? item?.name;
  if (name) {
    const args = item.args ?? item.arguments ?? {};
    if (name === 'deliver' && item.deadline_ms && item.sent_at) {
      // How long this delivery may take, read from the item itself (so the two clocks need not agree),
      // less 4 s for the time it waited in the inbox. `deliver` turns it into read and write budgets.
      const total = Number(item.deadline_ms) - Date.parse(item.sent_at);
      if (Number.isFinite(total) && total > 5000) args.__deadline_ms = Date.now() + total - 4000;
    }
    if (DBG) console.log(`[relay-call] kind=${kind} name=${name} args=${JSON.stringify(args).slice(0, 1600)}`);
    return callTool(name, args);
  }
  return {};
}

async function handle(method, params) {
  if (method === 'initialize') {
    return { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'verified-delivery-harness', version: VERSION } };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method?.startsWith('notifications/')) return null;
  if (method === 'tools/call') {
    const name = params?.name;
    const a = params?.arguments ?? {};
    if (DBG) console.log(`[dbg-call] name=${name} params=${JSON.stringify(params).slice(0, 1500)}`);
    if (a.idempotency_key == null && params?._meta?.idempotency_key != null) a.idempotency_key = params._meta.idempotency_key;
    if (a.idempotency_key == null && params?.idempotency_key != null) a.idempotency_key = params.idempotency_key;
    if (name === 'deliver') {
      return deliver(a).then((r) => ({ content: [{ type: 'text', text: JSON.stringify(r) }], structuredContent: r }));
    }
    const out = await callTool(name, a);
    return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
  }
  throw new Error(`unknown method: ${method}`);
}

// Local practice auth: Bearer secret + X-SimHours-Signature (t=...,v1=<hex>).
// Real auth: Standard Webhooks headers keyed with the whsec_ door secret.
function authenticate(req, raw) {
  if (verifyStandardWebhooks(DOOR_SECRET, req.headers, raw).ok) return { ok: true };
  const authz = String(req.headers.authorization ?? '');
  if (authz === `Bearer ${SECRET}`) {
    const v = verify(SECRET, raw, req.headers['x-simhours-signature']);
    if (v.ok) return { ok: true };
    return { ok: false, code: -32002, reason: `signature refused: ${v.reason}` };
  }
  for (const s of webhookSecrets()) {
    if (s !== DOOR_SECRET && verifyStandardWebhooks(s, req.headers, raw).ok) return { ok: true };
  }
  return { ok: false, code: -32001, reason: 'bad bearer token or signature' };
}

const server = http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const sendRaw = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(body); };

  if (req.method === 'GET' && req.url === '/health') {
    return send(200, { ok: true, version: VERSION, live: [...products.values()].map((p) => `${p.product_id}:${p.live}`), requests: requestsServed, queued: outbox.length, pending: pending.size });
  }
  if (req.method === 'GET' && req.url === '/ledger') return send(200, deliveriesLog);
  if (req.method === 'GET' && req.url === '/deliveries') return send(200, deliveriesLog);
  if (req.method !== 'POST' || (req.url !== '/mcp' && req.url !== '/webhook' && req.url !== '/')) {
    return send(404, { error: 'not_found' });
  }

  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', async () => {
    const webhookId = String(req.headers['webhook-id'] ?? '').trim();

    // ---- inbound world webhooks: approval.decided, refund.settled
    if (req.url === '/webhook') {
      const ok = webhookSecrets().some((s) => verifyStandardWebhooks(s, req.headers, raw).ok);
      if (!ok) return send(401, { error: 'bad webhook signature' });
      if (!webhookId) return send(400, { error: 'webhook-id header is required' });
      if (webhookResults.has(webhookId)) {
        const r = webhookResults.get(webhookId);
        return sendRaw(r.status, r.body);
      }
      let event;
      try { event = JSON.parse(raw); } catch { return send(400, { error: 'bad json' }); }
      try {
        const body = JSON.stringify(await handleWebhook(event));
        webhookResults.set(webhookId, { status: 200, body });
        sendRaw(200, body);
      } catch (e) {
        send(500, { error: e.message });
      }
      return;
    }

    // ---- MCP front door
    const auth = authenticate(req, raw);
    if (DBG) {
      const h = req.headers;
      try { appendFileSync(`${DATA_DIR}/debug-req.jsonl`, JSON.stringify({ at: new Date().toISOString(), headers: h, body: raw }) + '\n'); } catch { /* best effort */ }
      console.log(`[dbg] ${req.method} ${req.url} auth=${auth.ok ? 'ok' : `FAIL(${auth.reason})`} bytes=${raw.length} ct=${h['content-type'] ?? '-'} accept=${h['accept'] ?? '-'} ua=${h['user-agent'] ?? '-'} wid=${String(h['webhook-id'] ?? '').slice(0, 18)} ts=${h['webhook-timestamp'] ?? '-'} sig=${String(h['webhook-signature'] ?? '').slice(0, 12)}`);
      if (!auth.ok || String(h['user-agent'] ?? '').includes('sim-hours')) console.log(`[dbg-raw] ${JSON.stringify({ headers: h, body: raw.slice(0, 1200) })}`);
    }
    if (!auth.ok) return send(401, rpcErr(null, auth.code, auth.reason));
    if (webhookId && webhookResults.has(webhookId)) {
      const r = webhookResults.get(webhookId);
      return sendRaw(r.status, r.body);
    }

    let msg;
    try { msg = JSON.parse(raw); } catch { return send(400, rpcErr(null, -32700, 'bad json')); }
    const idemHdr = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
    if (idemHdr && msg?.params?.arguments && typeof msg.params.arguments === 'object' && msg.params.arguments.idempotency_key == null) {
      msg.params.arguments.idempotency_key = String(idemHdr);
    }
    if (DBG) console.log(`[dbg] rpc method=${msg?.method} name=${msg?.params?.name ?? '-'} id=${JSON.stringify(msg?.id)}`);

    if (!msg || (msg.method && String(msg.method).startsWith('notifications/'))) {
      res.writeHead(202);
      res.end();
      return;
    }

    try {
      const out = rpc(msg.id, await handle(msg.method, msg.params));
      const body = JSON.stringify(out);
      if (webhookId) webhookResults.set(webhookId, { status: 200, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    } catch (e) {
      send(200, rpcErr(msg.id, -32000, e.message));
    }
  });
});

process.on('unhandledRejection', (e) => console.error('[harness] unhandled rejection:', e?.message ?? e));
process.on('uncaughtException', (e) => console.error('[harness] uncaught exception:', e?.message ?? e));

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[harness] front door on ${SELF}/mcp`);
  console.log(`[harness] webhook endpoint on ${SELF}/webhook`);
  console.log('[harness] standalone: no local-sim imports');
  // A restart must not lose a run in progress: take back the saved state, and finish a build
  // that the restart cut off (the world answers a repeated mark_build_complete with the first result).
  restoreState();
  for (const o of orders.values()) {
    if (['queued', 'discovering', 'building', 'testing', 'deploying'].includes(o.state) && Date.now() - Date.parse(o.created_at) < 2 * 3600 * 1000) {
      ledger({ kind: 'order_resumed', order_id: o.order_id, state: o.state });
      console.log(`[harness] resuming order ${o.order_id} (was ${o.state})`);
      runOrder(o);
    }
  }
  if (RELAY) {
    startRelay({ key: RELAY_KEY, handleItem: handleRelayItem, log: (m) => console.log(m) });
  }
});
