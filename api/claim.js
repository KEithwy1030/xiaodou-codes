// GET /api/claim?payment_id=...&status=... —— 同源验真并返回唯一领取码 XD-XXXXXX
const { deriveClaimCode } = require('./dodo-webhook');

const DEFAULT_SB_URL = 'https://hrqlyfsvhjvggnwksbbs.supabase.co/rest/v1/site_requests';
const DEFAULT_SB_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhycWx5ZnN2aGp2Z2dud2tzYmJzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY5MjAxMTUsImV4cCI6MjExMjQ5NjExNX0.AEoTOytPuABEEOxeNewt5uNFExSm9HxKrExr49FlKE4';
const BLOB_BASE = 'https://blob.vercel.sh';

async function recordSupabase(code, paymentId, userAgent) {
  const sbUrl = (process.env.SUPABASE_URL || DEFAULT_SB_URL).trim();
  const sbKey = (process.env.SUPABASE_KEY || DEFAULT_SB_KEY).trim();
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
      user_agent: userAgent,
    }),
  });
  return r.ok;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: '只接受 GET' });
    return;
  }

  const query = req.query || {};
  const paymentId = String(query.payment_id || '').trim();
  const status = String(query.status || '').trim().toLowerCase();

  if (!/^[A-Za-z0-9_-]{6,80}$/.test(paymentId)) {
    res.status(400).json({ ok: false, error: '缺少或无效的付款编号' });
    return;
  }
  if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
    res.status(403).json({ ok: false, error: '付款未完成' });
    return;
  }

  const dodoApiKey = (process.env.DODO_API_KEY || '').trim();
  const webhookSecret = (process.env.DODO_WEBHOOK_SECRET || '').trim();
  const blobToken = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  const signingSecret = (process.env.CLAIM_SIGNING_SECRET || webhookSecret || 'xiaodou-claim-v1').trim();
  const code = deriveClaimCode(paymentId, signingSecret);

  // Path 1: 直接向 Dodo Payments API 查询实时订单状态
  if (dodoApiKey) {
    try {
      const r = await fetch('https://live.dodopayments.com/payments/' + encodeURIComponent(paymentId), {
        headers: { Authorization: 'Bearer ' + dodoApiKey },
      });
      if (!r.ok) {
        res.status(r.status === 404 ? 403 : 502).json({
          ok: false,
          error: r.status === 404 ? '未查到已支付订单' : '订单核验暂不可用，请重试',
        });
        return;
      }
      const j = await r.json();
      const payStatus = String((j && j.status) || '').toLowerCase();
      if (payStatus === 'processing' || payStatus === 'pending') {
        res.status(202).json({ ok: false, pending: true });
        return;
      }
      if (payStatus !== 'succeeded') {
        res.status(403).json({ ok: false, error: '未查到已支付订单' });
        return;
      }
      try { await recordSupabase(code, paymentId, 'dodo-api-verified'); } catch (e) {}
      res.status(200).json({ ok: true, code, verified: true });
      return;
    } catch (e) {
      res.status(502).json({ ok: false, error: '核验请求超时，请点击重试' });
      return;
    }
  }

  // Path 2: 若已配置 Webhook + Blob，等待并校验 Webhook 落库凭据
  if (webhookSecret && blobToken) {
    try {
      const prefix = 'claims/' + paymentId + '.json';
      const r = await fetch(BLOB_BASE + '/?prefix=' + encodeURIComponent(prefix) + '&limit=1', {
        headers: { Authorization: 'Bearer ' + blobToken },
      });
      if (!r.ok) throw new Error('blob status ' + r.status);
      const d = await r.json();
      const blobs = (d && d.blobs) || [];
      if (!blobs.length) {
        res.status(202).json({ ok: false, pending: true });
        return;
      }
      let blobCode = code;
      try {
        const br = await fetch(blobs[0].url);
        if (br.ok) {
          const bj = await br.json();
          if (bj && /^XD-[A-Z0-9]{6}$/.test(bj.code)) blobCode = bj.code;
        }
      } catch (e) {}
      res.status(200).json({ ok: true, code: blobCode, verified: true });
      return;
    } catch (e) {
      res.status(502).json({ ok: false, error: '核验服务繁忙，请点重试' });
      return;
    }
  }

  // Path 3: 过渡模式（Dodo Secret 未配置前，按回跳成功状态生成确定性码并等待入库确认）
  if (status !== 'succeeded') {
    res.status(403).json({ ok: false, error: '需要有效付款成功凭据' });
    return;
  }

  try {
    const ok = await recordSupabase(code, paymentId, 'web-claim');
    if (!ok) {
      res.status(502).json({ ok: false, error: '凭证记录暂未同步，请点重试' });
      return;
    }
    res.status(200).json({ ok: true, code, verified: false });
  } catch (e) {
    res.status(502).json({ ok: false, error: '网络波动，请点重试' });
  }
};
