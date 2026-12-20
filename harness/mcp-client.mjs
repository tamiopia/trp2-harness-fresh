// Small MCP client: JSON-RPC 2.0 over HTTP. No packages.
// Every call has a timeout, so one stalled socket cannot hold a delivery past its deadline.
export class McpClient {
  constructor(url, token, timeoutMs = 60000) {
    this.url = url;
    this.token = token;
    this.id = 0;
    this.timeoutMs = timeoutMs;
  }

  async rpc(method, params, timeoutMs = this.timeoutMs) {
    this.id += 1;
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
    const msg = await res.json();
    if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
    return msg.result;
  }

  async init() { return this.rpc('initialize', { protocolVersion: '2025-06-18' }); }
  async tools() { return (await this.rpc('tools/list', {})).tools; }

  async call(name, args = {}, timeoutMs) {
    const result = await this.rpc('tools/call', { name, arguments: args }, timeoutMs);
    if (result.structuredContent) return result.structuredContent;
    const text = result.content?.find((c) => c.type === 'text')?.text ?? '{}';
    return JSON.parse(text);
  }
}
