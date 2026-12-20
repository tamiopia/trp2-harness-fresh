// Relay transport client for Sim Hours (no public URL needed).
// Connects out to the relay MCP URL with Authorization: Bearer <swrelay key>.
// Loop: endpoint_inbox_next -> handle -> endpoint_reply (the ack runs beside it, never in front).
//
// Built for a slow or shaky link. Health items have a 5 s deadline, so:
//  - several workers poll at once, and each poll is short, so one dead socket costs little;
//  - every call has a timeout, so a dead socket can never stop a worker;
//  - the answer never waits for the ack;
//  - each call uses a fresh connection (no stale keep-alive socket can stall it).
const RELAY_URL = process.env.SIMHOURS_RELAY_URL || 'https://simhours.10academy.org/api/mcp/relay';
const WAIT_S = Number(process.env.RELAY_WAIT_S || 8);
const WORKERS = Number(process.env.RELAY_WORKERS || 4);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const why = (e) => (e?.cause ? `${e.message} (${e.cause.code ?? e.cause.message})` : String(e?.message ?? e));

class RelayRpc {
  constructor(url, key) {
    this.url = url;
    this.key = key;
    this.id = 0;
  }

  async rpc(method, params, timeoutMs = 10000) {
    this.id += 1;
    const id = this.id;
    let res;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${this.key}`,
          'mcp-protocol-version': '2025-06-18',
          connection: 'close',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`${method}: ${why(e)}`);
    }
    const ct = res.headers.get('content-type') || '';
    let text;
    try { text = await res.text(); } catch (e) { throw new Error(`${method}: ${why(e)}`); }
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 160)}`);
    if (ct.includes('event-stream')) {
      const msgs = text.split('\n').filter((l) => l.startsWith('data:'))
        .map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } })
        .filter(Boolean);
      const msg = msgs.find((m) => m.id === id) ?? msgs[msgs.length - 1];
      if (!msg) throw new Error(`${method}: empty event stream`);
      if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
      return msg.result;
    }
    let msg;
    try { msg = JSON.parse(text); } catch { throw new Error(`${method}: non-JSON answer`); }
    if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
    return msg.result;
  }

  async tool(name, args = {}, timeoutMs = 10000) {
    const r = await this.rpc('tools/call', { name, arguments: args }, timeoutMs);
    if (r?.structuredContent) return r.structuredContent;
    const text = r?.content?.find((c) => c.type === 'text')?.text ?? '{}';
    return JSON.parse(text);
  }
}

export function startRelay({ key, url = RELAY_URL, handleItem, concurrency = WORKERS, log = () => {} }) {
  if (!key) return null;
  const client = new RelayRpc(url, key);
  let stopping = false;
  let okSinceBeat = 0;

  // The relay answers with a status: accepted, duplicate, expired or unknown.
  // Log it with the time since we got the item, so a late answer is easy to see.
  async function reply(messageId, output, error, n, t0) {
    for (let i = 0; i < 4; i += 1) {
      try {
        const r = await client.tool('endpoint_reply', error ? { message_id: messageId, error } : { message_id: messageId, output }, 6000);
        log(`[relay${n}] reply ${messageId} ${r?.status ?? 'sent'} after ${Date.now() - t0} ms`);
        return true;
      } catch (e) {
        if (i === 3) log(`[relay${n}] reply ${messageId} failed: ${e.message}`);
        else await sleep(300 * (i + 1));
      }
    }
    return false;
  }

  async function worker(n) {
    let lastBeat = Date.now();
    let errors = 0;
    while (!stopping) {
      try {
        const { item } = await client.tool('endpoint_inbox_next', { wait_s: WAIT_S }, WAIT_S * 1000 + 4000);
        errors = 0;
        okSinceBeat += 1;
        if (n === 1 && Date.now() - lastBeat > 60000) {
          lastBeat = Date.now();
          log(`[relay1] alive: poll ok (${okSinceBeat} polls in the last minute, ${WORKERS} workers)`);
          okSinceBeat = 0;
        }
        if (!item) continue;
        const t0 = Date.now();
        const messageId = item.message_id;
        log(`[relay${n}] item kind=${item.kind} tool=${item.tool ?? '-'} id=${messageId}`);
        // The ack only stops a repeat delivery. It must never delay the answer.
        client.tool('endpoint_inbox_ack', { message_id: messageId }, 5000).catch(() => {});
        // Handle without blocking the poll loop, so other items can still be received.
        (async () => {
          try {
            const output = await handleItem(item);
            const out = output && typeof output === 'object' ? output : {};
            await reply(messageId, out, null, n, t0);
          } catch (e) {
            log(`[relay${n}] item ${messageId} failed: ${e.message}`);
            await reply(messageId, null, { code: 'handler_error', message: String(e.message).slice(0, 400) }, n, t0);
          }
        })();
      } catch (e) {
        errors += 1;
        log(`[relay${n}] poll error: ${e.message}`);
        await sleep(Math.min(2000, 200 * 2 ** Math.min(errors, 4)));
      }
    }
  }

  for (let i = 0; i < concurrency; i += 1) { worker(i + 1); }
  log(`[relay] ${concurrency} workers started on ${url}`);
  return { client, stop: () => { stopping = true; } };
}
