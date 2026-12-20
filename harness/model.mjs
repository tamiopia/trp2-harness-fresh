// OpenAI- and Anthropic-compatible model client for the builder/discovery stages.
// Returns null (or throws nothing) when no provider is configured, so callers
// fall back to the template path. Supports:
//   - OpenAI-compatible: gateway.base_url / SIMHOURS_MODEL_OPENAI_BASE_URL / SIMHOURS_MODEL_ANTHROPIC_BASE_URL?no
//   - Anthropic (api key): SIMHOURS_MODEL_ANTHROPIC_BASE_URL + SIMHOURS_MODEL_API_KEY
//   - Claude subscription (OAuth): HARNESS_CLAUDE_OAUTH_TOKEN (local only)
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

function modelLog(entry) {
  const row = { at: new Date().toISOString(), ...entry };
  const line = JSON.stringify(row);
  // eslint-disable-next-line no-console
  console.log('[model]', line);
  try {
    const logPath = process.env.HARNESS_MODEL_LOG || 'data/model-calls.jsonl';
    mkdirSync(dirname(logPath) || '.', { recursive: true });
    appendFileSync(logPath, line + '\n');
  } catch { /* best effort */ }
}

export async function callModel(gateway, messages, { timeoutMs = 120000, maxTokens = 4096 } = {}) {
  const gw = gateway && typeof gateway === 'object' ? gateway : {};
  let base = '';
  let key = '';
  let kind = 'openai'; // 'openai' | 'anthropic' | 'anthropic-oauth'
  let model = '';

  if (gw.base_url || gw.baseUrl) {
    base = String(gw.base_url ?? gw.baseUrl).replace(/\/+$/, '');
    key = gw.api_key ?? gw.apiKey ?? process.env.SIMHOURS_MODEL_API_KEY ?? '';
    kind = (gw.kind === 'anthropic' || gw.anthropic === true || gw.provider === 'anthropic') ? 'anthropic' : 'openai';
    model = gw.model ?? '';
  } else if (process.env.SIMHOURS_MODEL_ANTHROPIC_BASE_URL) {
    base = String(process.env.SIMHOURS_MODEL_ANTHROPIC_BASE_URL).replace(/\/+$/, '');
    key = process.env.SIMHOURS_MODEL_API_KEY ?? '';
    kind = 'anthropic';
  } else if (process.env.SIMHOURS_MODEL_OPENAI_BASE_URL) {
    base = String(process.env.SIMHOURS_MODEL_OPENAI_BASE_URL).replace(/\/+$/, '');
    key = process.env.SIMHOURS_MODEL_API_KEY ?? '';
    kind = 'openai';
  } else if (process.env.HARNESS_CLAUDE_OAUTH_TOKEN) {
    base = String(process.env.HARNESS_CLAUDE_OAUTH_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
    key = process.env.HARNESS_CLAUDE_OAUTH_TOKEN;
    kind = 'anthropic-oauth';
  } else {
    modelLog({ event: 'no_provider', messages: messages?.length ?? 0 });
    return null;
  }

  if (!model) {
    if (kind === 'anthropic-oauth') model = process.env.HARNESS_MODEL || process.env.SIMHOURS_MODEL || 'claude-opus-4-5-20251101';
    else if (kind === 'anthropic') model = process.env.SIMHOURS_MODEL || process.env.HARNESS_MODEL || 'claude-opus-4-5-20251101';
    else model = process.env.SIMHOURS_MODEL || process.env.HARNESS_MODEL || 'gpt-4o-mini';
  }

  // Split system vs. conversation messages.
  const systemTexts = (messages || []).filter((m) => m?.role === 'system').map((m) => String(m.content ?? ''));
  const convo = (messages || []).filter((m) => m?.role !== 'system').map((m) => ({ role: m.role, content: String(m.content ?? '') }));

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);

  modelLog({ event: 'call_start', kind, model, base, messages: messages?.length ?? 0 });

  try {
    if (kind === 'openai') {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, messages: messages || [], temperature: 0.2 }),
        signal: ctrl.signal,
      });
      if (!res.ok) { const txt = await res.text().catch(() => ''); modelLog({ event: 'http_error', kind, status: res.status, body: txt.slice(0, 200) }); return null; }
      const j = await res.json();
      const out = j?.choices?.[0]?.message?.content ?? null;
      modelLog({ event: 'call_done', kind, model, result_chars: out?.length ?? 0 });
      return out;
    }

    // Anthropic (api key or oauth).
    const isOauth = kind === 'anthropic-oauth';
    const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
    const headers = isOauth
      ? { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219', 'user-agent': 'claude-cli/2.1.280 (external, cli)', 'x-app': 'cli' }
      : { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };

    const sys = isOauth
      ? [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }, ...systemTexts.map((s) => ({ type: 'text', text: s }))]
      : (systemTexts.length ? systemTexts.join('\n\n') : undefined);

    const body = {
      model,
      max_tokens: maxTokens,
      stream: isOauth,
      ...(sys ? { system: sys } : {}),
      messages: convo.length ? convo : [{ role: 'user', content: '' }],
    };

    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      // eslint-disable-next-line no-console
      console.error('[model] anthropic http', res.status, txt.slice(0, 300));
      modelLog({ event: 'http_error', kind, status: res.status, body: txt.slice(0, 200) });
      return null;
    }

    if (isOauth && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let text = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let ev;
          try { ev = JSON.parse(payload); } catch { continue; }
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            text += ev.delta.text ?? '';
          }
        }
      }
      buf += dec.decode();
      if (buf.trim().startsWith('data:')) {
        const payload = buf.trim().slice(5).trim();
        if (payload && payload !== '[DONE]') { try { const ev = JSON.parse(payload); if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') text += ev.delta.text ?? ''; } catch {} }
      }
      const out = text || null;
      modelLog({ event: 'call_done', kind, model, result_chars: out?.length ?? 0 });
      return out;
    }

    const data = await res.json();
    const text = (data.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    const out = text || null;
    modelLog({ event: 'call_done', kind, model, result_chars: out?.length ?? 0 });
    return out;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[model] call failed:', e?.message);
    modelLog({ event: 'call_error', kind, model, error: e?.message });
    return null;
  } finally {
    clearTimeout(t);
  }
}