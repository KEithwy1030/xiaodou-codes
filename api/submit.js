// POST /api/submit {code} —— 访客回传邀请码，写入 Supabase 收件表，监控验真后进池
const SB_URL = 'https://hrqlyfsvhjvggnwksbbs.supabase.co/rest/v1/site_requests';
const SB_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhycWx5ZnN2aGp2Z2dud2tzYmJzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY5MjAxMTUsImV4cCI6MjExMjQ5NjExNX0.AEoTOytPuABEEOxeNewt5uNFExSm9HxKrExr49FlKE4';
module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: '只接受 POST' }); return; }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const code = String((body || {}).code || '').toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) { res.status(400).json({ ok: false, error: '格式不对：邀请码是 6 位字母或数字' }); return; }
  try {
    const r = await fetch(SB_URL, {
      method: 'POST',
      headers: { apikey: SB_ANON, Authorization: 'Bearer ' + SB_ANON, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ site: 'xiaodou-submit', path: '/submit/' + code, user_agent: 'web-submit' }),
    });
    if (!r.ok) throw new Error('status ' + r.status);
    res.status(200).json({ ok: true, code });
  } catch (e) {
    res.status(500).json({ ok: false, error: '提交失败，稍后再试' });
  }
};
