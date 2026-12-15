// POST /api/dodo-webhook —— Dodo Payments 付款回调验签 + 幂等生成唯一领取码 XD-XXXXXX
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_SB_URL = 'https://hrqlyfsvhjvggnwksbbs.supabase.co/rest/v1/site_requests';
const DEFAULT_SB_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhycWx5ZnN2aGp2Z2dud2tzYmJzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY5MjAxMTUsImV4cCI6MjExMjQ5NjExNX0.AEoTOytPuABEEOxeNewt5uNFExSm9HxKrExr49FlKE4';
const BLOB_BASE = 'https://blob.vercel.sh';

function deriveClaimCode(paymentId, secret) {
  const key = String(secret || 'xiaodou-claim-v1');
  const digest = crypto.createHmac('sha256', key).update('xiaodou-claim:' + String(paymentId)).digest();
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += ALPHABET[digest[i] % ALPHABET.length];
  }
  return 'XD-' + suffix;
}

function getHeader(headers, name) {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers || {})) {
    if (k.toLowerCase() === lower) return String(headers[k] || '');
  }
  return '';
}

function verifyStandardWebhook(rawBody, headers, secret) {
  if (!secret || typeof rawBody !== 'string') return false;
  const id = getHeader(headers, 'webhook-id').trim();
  const tsRaw = getHeader(headers, 'webhook-timestamp').trim();
  const sigHeader = getHeader(headers, 'webhook-signature').trim();
  if (!id || !tsRaw || !sigHeader) return false;

  const ts = Number(tsRaw);
  if (!Number.isFinite(ts)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > 300) return false;

  const key = secret.startsWith('whsec_')
    ? Buffer.from(secret.slice(6), 'base64')
    : Buffer.from(secret, 'utf8');
  if (!key.length) return false;

  const expected = crypto
    .createHmac('sha256', key)
    .update(id + '.' + tsRaw + '.' + rawBody)
    .digest();

  const parts = sigHeader.split(/\s+/);
  for (const part of parts) {
    const comma = part.indexOf(',');
    if (comma <= 0) continue;
    const version = part.slice(0, comma);
    const b64 = part.slice(comma + 1);
    if (version !== 'v1' || !b64) continue;
    try {
      const provided = Buffer.from(b64, 'base64');
      if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) {
        return true;
      }
    } catch (e) {}
  }
  return false;
}

function readRawBody(req) {
  if (typeof req.rawBody === 'string') return Promise.resolve(req.rawBody);
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody.toString('utf8'));
  if (typeof req.body === 'string') return Promise.resolve(req.body);
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body.toString('utf8'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let ended = false;
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      if (ended) return;
      ended = true;
      if (chunks.length) resolve(Buffer.concat(chunks).toString('utf8'));
      else if (req.body && typeof req.body === 'object') resolve(JSON.stringify(req.body));
      else resolve('');
    });
    req.on('error', (err) => {
      if (!ended) { ended = true; reject(err); }
    });
  });
}

async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: '只接受 POST' });
    return;
  }

  const webhookSecret = (process.env.DODO_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    res.status(503).json({ ok: false, error: 'DODO_WEBHOOK_SECRET not configured' });
    return;
  }

  let rawBody = '';
  try {
    rawBody = await readRawBody(req);
  } catch (e) {
    res.status(400).json({ ok: false, error: '读取请求失败' });
    return;
  }

  if (!verifyStandardWebhook(rawBody, req.headers, webhookSecret)) {
    res.status(401).json({ ok: false, error: '签名验证失败' });
    return;
  }

  let event;
  try {
    event = JSON.parse(rawBody || '{}');
  } catch (e) {
    res.status(400).json({ ok: false, error: 'JSON 格式错误' });
    return;
  }

  const data = (event && event.data) || {};
  const isSucceeded = event.type === 'payment.succeeded' || data.status === 'succeeded';
  if (!isSucceeded) {
    res.status(200).json({ ok: true, ignored: true });
    return;
  }

  const paymentId = String(data.payment_id || data.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(paymentId)) {
    res.status(400).json({ ok: false, error: '无效付款编号' });
    return;
  }

  const signingSecret = (process.env.CLAIM_SIGNING_SECRET || webhookSecret).trim();
  const code = deriveClaimCode(paymentId, signingSecret);

  const sbUrl = (process.env.SUPABASE_URL || DEFAULT_SB_URL).trim();
  const sbKey = (process.env.SUPABASE_KEY || DEFAULT_SB_KEY).trim();
  const blobToken = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();

  let sbOk = false;
  let blobOk = false;

  try {
    const r = await fetch(sbUrl, {
      method: 'POST',
      headers: {
        apikey: sbKey,
        Authorization: 'Bearer ' + sbKey,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify({
        site: 'xiaodou-claim',
        path: '/claim/' + code + '/' + paymentId,
        user_agent: 'dodo-webhook',
      }),
    });
    sbOk = r.ok;
  } catch (e) {}

  if (blobToken) {
    try {
      const r = await fetch(BLOB_BASE + '/claims/' + encodeURIComponent(paymentId) + '.json', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + blobToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code,
          payment_id: paymentId,
          verified: true,
          ts: new Date().toISOString(),
        }),
      });
      blobOk = r.ok;
    } catch (e) {}
  }

  if (!sbOk && !blobOk) {
    res.status(500).json({ ok: false, error: '写入领取凭证失败' });
    return;
  }

  res.status(200).json({ ok: true, code });
}

handler.config = { api: { bodyParser: false } };
handler.deriveClaimCode = deriveClaimCode;
handler.verifyStandardWebhook = verifyStandardWebhook;

module.exports = handler;
