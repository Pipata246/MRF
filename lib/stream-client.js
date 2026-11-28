'use strict';

/**
 * Server-only client for the VPS stream resolver.
 * Env: MRF_STREAM_URL, MRF_STREAM_SECRET
 * On Vercel (HTTPS): media is same-origin proxied.
 * Local HTTP: browser talks to VPS /play directly (no Node pipe).
 */
const crypto = require('crypto');

function streamConfigured() {
  return !!(String(process.env.MRF_STREAM_URL || '').trim()
    && String(process.env.MRF_STREAM_SECRET || '').trim());
}

function mediaSecret() {
  return String(process.env.MRF_STREAM_SECRET || '').trim();
}

function mustProxyMedia() {
  if (process.env.MRF_STREAM_FORCE_PROXY === '1') return true;
  if (process.env.MRF_STREAM_FORCE_PROXY === '0') return false;
  // Mixed-content: HTTPS pages cannot play http://VPS
  return !!(process.env.VERCEL || process.env.MRF_STREAM_PROXY === '1');
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(str) {
  return Buffer.from(String(str || ''), 'base64url').toString('utf8');
}

function signMediaUrl(upstreamUrl, ttlSec = 45 * 60) {
  const secret = mediaSecret();
  if (!secret || !upstreamUrl) return '';
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = b64url(JSON.stringify({ u: upstreamUrl, exp }));
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `/api/stream?action=media&p=${encodeURIComponent(payload)}&s=${encodeURIComponent(sig)}`;
}

function toClientMediaUrl(upstreamUrl) {
  if (!upstreamUrl) return '';
  if (!mustProxyMedia()) return String(upstreamUrl);
  return signMediaUrl(upstreamUrl);
}

function verifyMediaToken(payload, sig) {
  const secret = mediaSecret();
  if (!secret || !payload || !sig) return null;
  const expect = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(String(sig));
  const b = Buffer.from(String(expect));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(fromB64url(payload));
    if (!data?.u || !data?.exp) return null;
    if (Number(data.exp) < Math.floor(Date.now() / 1000)) return null;
    return String(data.u);
  } catch (_) {
    return null;
  }
}

function isAbortError(e) {
  return !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.message === 'This operation was aborted'));
}

function streamAuthHeaders(secret) {
  return {
    Authorization: `Bearer ${secret}`,
    'X-MRF-Stream-Secret': secret,
    Accept: 'application/json'
  };
}

async function vpsFetch(pathWithQuery, opts = {}) {
  const base = String(process.env.MRF_STREAM_URL || '').trim().replace(/\/$/, '');
  const secret = String(process.env.MRF_STREAM_SECRET || '').trim();
  if (!base || !secret) {
    return { ok: false, error: 'stream not configured', status: 503 };
  }
  const timeoutMs = Number(opts.timeoutMs) || 20000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}${pathWithQuery}`, {
      method: opts.method || 'GET',
      headers: {
        ...streamAuthHeaders(secret),
        ...(opts.body ? { 'Content-Type': 'application/json' } : {})
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal
    });
    const raw = await res.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; }
    catch (_) { data = { error: 'bad json' }; }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      error: isAbortError(e) ? 'timeout' : (e.message || 'stream failed')
    };
  } finally {
    clearTimeout(timer);
  }
}

async function searchSource(q, limit = 10) {
  const query = String(q || '').trim();
  if (!query) return { ok: false, items: [], error: 'empty query' };
  const params = new URLSearchParams({
    q: query,
    limit: String(Math.min(Math.max(Number(limit) || 10, 1), 15))
  });
  const res = await vpsFetch(`/search-source?${params}`, { timeoutMs: 18000 });
  if (!res.ok) {
    return { ok: false, items: [], error: res.error || res.data?.error || 'search failed' };
  }
  return {
    ok: true,
    items: Array.isArray(res.data?.items) ? res.data.items : []
  };
}

/**
 * Exact webpage → register /play id.
 * By default does NOT wait for full MP3 encode (live pipe works immediately).
 */
async function indexExact(input = {}) {
  const webpage = String(input.webpage || input.sourceUrl || '').trim();
  if (!webpage) return { ok: false, error: 'webpage required' };
  const waitMs = input.waitMs != null ? Number(input.waitMs) : 0;
  const timeoutMs = Number(input.timeoutMs) || (waitMs > 0 ? waitMs + 8000 : 22000);
  const res = await vpsFetch('/index', {
    method: 'POST',
    timeoutMs: timeoutMs + 2000,
    body: {
      webpage,
      source: input.source || 'soundcloud',
      sourceId: input.sourceId || input.source_id || '',
      title: input.title || '',
      artist: input.artist || '',
      cover: input.cover || '',
      duration: input.duration || null,
      waitMs
    }
  });
  if (!res.ok || !res.data?.ok) {
    return { ok: false, error: res.error || res.data?.error || 'index failed' };
  }
  const playId = res.data.playId || '';
  const upstream = res.data.url || (playId ? `${String(process.env.MRF_STREAM_URL || '').replace(/\/$/, '')}/play/${playId}` : '');
  return {
    ok: true,
    playId,
    url: upstream ? toClientMediaUrl(upstream) : '',
    title: res.data.title || input.title || '',
    artist: res.data.artist || input.artist || '',
    cover: res.data.cover || input.cover || '',
    duration: res.data.duration ?? input.duration ?? null,
    webpage: res.data.webpage || webpage,
    source: res.data.source || input.source || 'soundcloud',
    sourceId: res.data.sourceId || input.sourceId || '',
    ready: !!res.data.ready,
    playable: res.data.playable !== false,
    cached: !!res.data.cached,
    score: res.data.score ?? 1
  };
}

async function resolveFullStream(query) {
  // Legacy fuzzy path — prefer catalog ensure/indexExact for new UI
  const artist = String(query?.artist || '').trim();
  const title = String(query?.title || '').trim();
  const q = String(query?.q || '').trim() || [artist, title].filter(Boolean).join(' - ');
  if (!q && !title) {
    return { ok: false, error: 'empty query' };
  }

  const params = new URLSearchParams();
  if (artist) params.set('artist', artist);
  if (title) params.set('title', title);
  if (q) params.set('q', q);
  const dur = Number(query?.duration) || 0;
  if (dur > 0) params.set('duration', String(Math.round(dur)));

  const res = await vpsFetch(`/resolve?${params}`, { timeoutMs: 16000 });
  if (!res.ok || !res.data?.url) {
    return { ok: false, error: res.error || res.data?.error || 'not found' };
  }
  const mediaUrl = toClientMediaUrl(res.data.url);
  if (!mediaUrl) return { ok: false, error: 'media url failed' };
  return {
    ok: true,
    url: mediaUrl,
    title: res.data.title || title || '',
    duration: res.data.duration ?? null,
    score: res.data.score ?? null,
    cached: !!res.data.cached
  };
}

async function pipeUpstream(upstreamUrl, req, res) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5 * 60 * 1000);
  let stopped = false;
  let okDone = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    try { ctrl.abort(); } catch (_) {}
  };

  const onClientGone = () => { if (!okDone) stop(); };
  req.on('close', onClientGone);
  res.on('close', onClientGone);

  try {
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const up = await fetch(upstreamUrl, { headers, signal: ctrl.signal });
    if (stopped) return;
    if (!up.ok || !up.body) {
      if (!res.headersSent) {
        res.statusCode = up.status === 404 ? 404 : 502;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'media upstream failed' }));
      }
      return;
    }

    res.statusCode = up.status;
    res.setHeader('Content-Type', up.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', up.headers.get('accept-ranges') || 'none');
    const cl = up.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    const cr = up.headers.get('content-range');
    if (cr) res.setHeader('Content-Range', cr);

    const reader = up.body.getReader();
    while (!stopped) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (stopped || isAbortError(e)) return;
        throw e;
      }
      if (chunk.done) break;
      if (stopped) break;
      try {
        if (!res.write(Buffer.from(chunk.value))) {
          await new Promise((r) => res.once('drain', r));
        }
      } catch (_) {
        stop();
        try { reader.cancel().catch(() => {}); } catch (_) {}
        return;
      }
    }
    if (!stopped && !res.writableEnded) {
      res.end();
      okDone = true;
    }
  } catch (e) {
    if (stopped || isAbortError(e)) {
      try { if (!res.writableEnded) res.end(); } catch (_) {}
      return;
    }
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'media pipe failed' }));
    } else {
      try { res.end(); } catch (_) {}
    }
  } finally {
    clearTimeout(timer);
    // Do NOT abort after success — that was crashing Node with uncaught AbortError
    if (!okDone) stop();
    else stopped = true;
  }
}

module.exports = {
  streamConfigured,
  resolveFullStream,
  searchSource,
  indexExact,
  signMediaUrl,
  toClientMediaUrl,
  verifyMediaToken,
  pipeUpstream,
  mustProxyMedia
};
