// GET /api/codes —— 返回码池（GitHub codes.json + 网友提交 + 投票数合并，按发现时间倒序）
const GH_RAW = 'https://raw.githubusercontent.com/KEithwy1030/xiaodou-codes/main/data/codes.json';
const BLOB_BASE = 'https://blob.vercel.sh';
const UPSTREAM_BUDGET_MS = 800;
// Bundled with the deployment so the code pool still works when GitHub is slow.
const LOCAL_CODES = require('../data/codes.json');

async function fetchJsonWithinBudget(url, options, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('upstream deadline exceeded');
  const controller = new AbortController();
  let timer;
  const request = (async () => {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) return { response, data: null };
    return { response, data: await response.json() };
  })();
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('upstream deadline exceeded'));
    }, remaining);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try { out[i] = await fn(items[i]); } catch (e) { out[i] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

async function listBlobs(prefix, token, deadline) {
  const out = [];
  let cursor = '';
  try {
    for (let i = 0; i < 5; i++) {
      const url = BLOB_BASE + '/?prefix=' + encodeURIComponent(prefix) + '&limit=1000' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const { response, data } = await fetchJsonWithinBudget(url, { headers: { Authorization: 'Bearer ' + token } }, deadline);
      if (!response.ok) throw new Error('blob list failed: ' + response.status);
      (data.blobs || []).forEach(b => out.push(b));
      if (!data.hasMore) break;
      cursor = data.cursor || '';
      if (!cursor) break;
    }
  } catch (e) {
    // Keep pages already fetched if a later page runs past the request budget.
    if (!out.length) throw e;
  }
  return out;
}

function normalizeCode(c) {
  return {
    code: String(c.code || '').toUpperCase(),
    source: c.source || '公开渠道',
    source_url: c.source_url || null,
    found_at: c.found_at || c.created_at || null,
    expires_at: c.expires_at || null,
    expires_exact: !!c.expires_exact,
    up: 0,
    down: 0,
  };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=60');
  res.setHeader('Content-Type', 'application/json');
  const now = Date.now();
  const deadline = now + UPSTREAM_BUDGET_MS;
  let pool = (LOCAL_CODES.codes || []).map(normalizeCode);
  let ghError = null;
  const token = process.env.BLOB_READ_WRITE_TOKEN;

  // Start independent upstream requests together. The local snapshot is ready
  // immediately and remains the fallback if either upstream cannot be reached.
  const [ghResult, subsResult, votesResult] = await Promise.all([
    Promise.resolve().then(async () => {
      try {
        const { response, data } = await fetchJsonWithinBudget(GH_RAW, { headers: { 'User-Agent': 'xiaodou-codes-site' } }, deadline);
        if (!response.ok) throw new Error('github raw status ' + response.status);
        return { status: 'fulfilled', value: data };
      } catch (reason) { return { status: 'rejected', reason }; }
    }),
    token ? listBlobs('submissions/', token, deadline).then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason })) : Promise.resolve({ status: 'fulfilled', value: [] }),
    token ? listBlobs('votes/', token, deadline).then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason })) : Promise.resolve({ status: 'fulfilled', value: [] }),
  ]);

  if (ghResult.status === 'fulfilled') {
    pool = (ghResult.value.codes || []).map(normalizeCode);
  } else {
    ghError = String(ghResult.reason && ghResult.reason.message || ghResult.reason || 'github unavailable');
  }

  if (token && (subsResult.status === 'fulfilled' || votesResult.status === 'fulfilled')) {
    try {
      const subs = subsResult.status === 'fulfilled' ? subsResult.value : [];
      const votes = votesResult.status === 'fulfilled' ? votesResult.value : [];
      // The submit endpoint already stores the validated code and timestamp in
      // each blob path, so read every submission without fetching its JSON body.
      const subCodes = [];
      for (const b of subs) {
        const match = String(b.pathname || '').match(/^submissions\/([A-Z0-9]{6})-(\d+)-[a-z0-9]+\.json$/i);
        if (!match) continue;
        const stamp = Number(match[2]);
        subCodes.push({
          code: match[1].toUpperCase(),
          found_at: stamp ? new Date(stamp).toISOString() : b.uploadedAt || null,
          source: '网友分享',
          source_url: null,
        });
      }

      const seen = new Set(pool.map(c => c.code));
      for (const s of subCodes) {
        if (!seen.has(s.code)) { pool.push({ ...s, up: 0, down: 0 }); seen.add(s.code); }
      }

      const candidateCodes = new Set(pool
        .filter(c => /^[A-Z0-9]{6}$/.test(c.code))
        .sort((a, b) => new Date(b.found_at || 0).getTime() - new Date(a.found_at || 0).getTime())
        .slice(0, 100)
        .map(c => c.code));
      const voteCount = {};
      const oldVoteBlobs = [];
      for (const b of votes) {
        const path = String(b.pathname || '');
        // New vote files include the direction in the path, which avoids a GET.
        const named = path.match(/^votes\/([A-Z0-9]{6})-(up|down)-(\d+)-[a-z0-9]+\.json$/i);
        if (named && candidateCodes.has(named[1].toUpperCase())) {
          const code = named[1].toUpperCase();
          voteCount[code] = voteCount[code] || { up: 0, down: 0 };
          voteCount[code][named[2].toLowerCase()]++;
          continue;
        }
        // Keep counting files created before the direction was added to the name.
        const legacy = path.match(/^votes\/([A-Z0-9]{6})-(\d+)-[a-z0-9]+\.json$/i);
        if (legacy && candidateCodes.has(legacy[1].toUpperCase())) {
          oldVoteBlobs.push({ blob: b, code: legacy[1].toUpperCase() });
        }
      }
      await mapLimit(oldVoteBlobs, 32, async ({ blob, code }) => {
        const { response, data: j } = await fetchJsonWithinBudget(blob.url, {}, deadline);
        if (!response.ok) return;
        if (j.vote !== 'up' && j.vote !== 'down') return;
        voteCount[code] = voteCount[code] || { up: 0, down: 0 };
        voteCount[code][j.vote]++;
      });
      for (const c of pool) {
        if (voteCount[c.code]) { c.up = voteCount[c.code].up; c.down = voteCount[c.code].down; }
      }
    } catch (e) {
      // Blob failure does not remove the GitHub or bundled code pool.
    }
  }

  // Dedupe, sort, cap at 100, and mark likely expired (>48h since found).
  const byCode = new Map();
  for (const c of pool) {
    if (!/^[A-Z0-9]{6}$/.test(c.code)) continue;
    const prev = byCode.get(c.code);
    if (!prev || (c.found_at && prev.found_at && new Date(c.found_at).getTime() < new Date(prev.found_at).getTime())) byCode.set(c.code, c);
  }
  const codes = [...byCode.values()]
    .sort((a, b) => new Date(b.found_at || 0).getTime() - new Date(a.found_at || 0).getTime())
    .slice(0, 100)
    .map(c => {
      const t = c.found_at ? new Date(c.found_at).getTime() : 0;
      const expT = (c.expires_at && c.expires_exact) ? new Date(c.expires_at).getTime() : 0;
      const likely_expired = expT ? (now > expT) : (!!t && (now - t > 48 * 3600 * 1000));
      return { ...c, likely_expired };
    });

  const updatedAt = ghError ? (LOCAL_CODES.updated_at || new Date().toISOString()) : new Date().toISOString();
  res.status(200).json({ codes, updated_at: updatedAt, gh_error: ghError, blob_configured: !!token });
};
