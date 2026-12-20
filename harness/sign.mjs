import crypto from 'node:crypto';

// The signature header Sim Hours sends:
//   X-SimHours-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
// Sign the raw bytes of the body, not the parsed object.
export function sign(secret, rawBody, tSeconds = Math.floor(Date.now() / 1000)) {
  const mac = crypto.createHmac('sha256', secret).update(`${tSeconds}.${rawBody}`).digest('hex');
  return `t=${tSeconds},v1=${mac}`;
}

// Standard Webhooks (real Sim Hours): headers webhook-id, webhook-timestamp,
// webhook-signature: v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{raw body}">
// keyed with the whsec_... secret (base64 bytes after the prefix).
export function verifyStandardWebhooks(secret, headers, rawBody, toleranceSeconds = 300) {
  const id = String(headers?.['webhook-id'] ?? '').trim();
  const ts = String(headers?.['webhook-timestamp'] ?? '').trim();
  const sig = String(headers?.['webhook-signature'] ?? '').trim();
  if (!id || !ts || !sig) return { ok: false, reason: 'missing webhook headers' };
  const t = Number(ts);
  if (!Number.isFinite(t)) return { ok: false, reason: 'bad webhook-timestamp' };
  if (Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return { ok: false, reason: 'stale webhook-timestamp' };
  const s = String(secret ?? '');
  const key = s.startsWith('whsec_') ? Buffer.from(s.slice(6), 'base64') : Buffer.from(s);
  if (!key.length) return { ok: false, reason: 'empty webhook secret' };
  const want = crypto.createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest();
  for (const part of sig.split(' ')) {
    const [ver, b64] = part.split(',');
    if (ver !== 'v1' || !b64) continue;
    let got;
    try { got = Buffer.from(b64, 'base64'); } catch { continue; }
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) return { ok: true };
  }
  return { ok: false, reason: 'bad webhook-signature' };
}

export function verify(secret, rawBody, header, toleranceSeconds = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(header || '').trim());
  if (!m) return { ok: false, reason: 'malformed header' };
  const t = Number(m[1]);
  const age = Math.abs(Date.now() / 1000 - t);
  if (age > toleranceSeconds) return { ok: false, reason: 'stale timestamp' };
  const want = crypto.createHmac('sha256', secret).update(`${m[1]}.${rawBody}`).digest('hex');
  const got = m[2];
  const ok = crypto.timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(got, 'hex'));
  return ok ? { ok: true } : { ok: false, reason: 'bad signature' };
}
