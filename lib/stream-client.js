'use strict';

/**
 * Server-only client for the VPS yt-dlp stream resolver.
 * Env: MRF_STREAM_URL, MRF_STREAM_SECRET
 * Browser never talks to the VPS — only same-origin /api/stream?action=media.
 */
const crypto = require('crypto');

function streamConfigured() {
  return !!(String(process.env.MRF_STREAM_URL || '').trim()
    && String(process.env.MRF_STREAM_SECRET || '').trim());
}

function mediaSecret() {
  return String(process.env.MRF_STREAM_SECRET || '').trim();
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(str) {
  return Buffer.from(String(str || ''), 'base64url').toString('utf8');
}

/** Signed same-origin media URL (avoids mixed-content block on HTTPS). */
function signMediaUrl(upstreamUrl, ttlSec = 45 * 60) {
  const secret = mediaSecret();
  if (!secret || !upstreamUrl) return '';
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = b64url(JSON.stringify({ u: upstreamUrl, exp }));
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `/api/stream?action=media&p=${encodeURIComponent(payload)}&s=${encodeURIComponent(sig)}`;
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

/**
 * @param {{ artist?: string, title?: string, q?: string }} query
 * @returns {Promise<{ ok: boolean, url?: string, title?: string, duration?: number|null, cached?: boolean, error?: string }>}
 */
async function resolveFullStream(query) {
  const base = String(process.env.MRF_STREAM_URL || '').trim().replace(/\/$/, '');
  const secret = String(process.env.MRF_STREAM_SECRET || '').trim();
  if (!base || !secret) {
    return { ok: false, error: 'stream not configured' };
  }

  const artist = String(query?.artist || '').trim();
  const title = String(query?.title || '').trim();
  const q = String(query?.q || '').trim() || [artist, title].filter(Boolean).join(' - ');
  if (!q && !title) {
    return { ok: false, error: 'empty query' };
  }

  // VPS caches by artist|title and can keep a dead CDN URL for up to ~1h.
  // Unique q via trailing ZWNJ run (trim-safe) forces fresh yt-dlp extract.
  const params = new URLSearchParams();
  const z = '\u200c'.repeat(1 + (Date.now() % 40));
  params.set('q', `${q}${z}`);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 28000);
  try {
    const res = await fetch(`${base}/resolve?${params}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${secret}`,
        'X-MRF-Stream-Secret': secret,
        Accept: 'application/json'
      },
      signal: ctrl.signal
    });
    const raw = await res.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; }
    catch (_) { data = { error: 'bad json' }; }
    if (!res.ok || !data?.url) {
      return { ok: false, error: data?.error || `stream ${res.status}` };
    }
    const mediaUrl = signMediaUrl(data.url);
    if (!mediaUrl) {
      return { ok: false, error: 'sign failed' };
    }
    return {
      ok: true,
      url: mediaUrl,
      title: data.title || title || '',
      duration: data.duration ?? null,
      cached: !!data.cached
    };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : (e.message || 'stream failed') };
  } finally {
    clearTimeout(timer);
  }
}

async function pipeUpstream(upstreamUrl, req, res) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5 * 60 * 1000);
  try {
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const up = await fetch(upstreamUrl, { headers, signal: ctrl.signal });
    if (!up.ok || !up.body) {
      if (!res.headersSent) {
        res.statusCode = up.status === 404 ? 404 : 502;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'media upstream failed' }));
      }
      return;
    }
    res.statusCode = up.status;
    const ctype = up.headers.get('content-type') || 'audio/mp4';
    res.setHeader('Content-Type', ctype);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', up.headers.get('accept-ranges') || 'none');
    const cl = up.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    const cr = up.headers.get('content-range');
    if (cr) res.setHeader('Content-Range', cr);

    const reader = up.body.getReader();
    const abort = () => {
      try { ctrl.abort(); } catch (_) {}
      try { reader.cancel(); } catch (_) {}
    };
    req.on('close', abort);

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise((r) => res.once('drain', r));
      }
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: e.name === 'AbortError' ? 'timeout' : 'media pipe failed' }));
    } else {
      try { res.end(); } catch (_) {}
    }
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  streamConfigured,
  resolveFullStream,
  signMediaUrl,
  verifyMediaToken,
  pipeUpstream
};
