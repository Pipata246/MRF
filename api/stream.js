'use strict';

/**
 * Slot #7: stream — resolve full-track audio via VPS yt-dlp
 * GET/POST ?action=resolve|health|media
 * media — same-origin HTTPS proxy (browser must not hit bare http://VPS)
 */
const { send, readBody, methodNotAllowed, withHandler } = require('../lib/http');
const {
  streamConfigured,
  resolveFullStream,
  verifyMediaToken,
  pipeUpstream
} = require('../lib/stream-client');

// Long audio proxy (Pro / higher limits). Hobby may cut ~60s.
module.exports.config = { maxDuration: 300 };

function parseQuery(req) {
  try {
    const host = req.headers.host || 'localhost';
    return new URL(req.url || '/', `http://${host}`);
  } catch (_) {
    return new URL('/', 'http://localhost');
  }
}

module.exports = withHandler(async (req, res) => {
  const u = parseQuery(req);
  const action = (u.searchParams.get('action') || 'resolve').toLowerCase();

  if (action === 'health') {
    send(res, 200, { ok: true, configured: streamConfigured() });
    return;
  }

  if (action === 'media') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      methodNotAllowed(res, 'GET, HEAD');
      return;
    }
    if (!streamConfigured()) {
      send(res, 503, { error: 'stream unavailable' });
      return;
    }
    const upstream = verifyMediaToken(u.searchParams.get('p'), u.searchParams.get('s'));
    if (!upstream) {
      send(res, 403, { error: 'invalid media' });
      return;
    }
    if (req.method === 'HEAD') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'audio/mp4');
      res.setHeader('Cache-Control', 'no-store');
      res.end();
      return;
    }
    await pipeUpstream(upstream, req, res);
    return;
  }

  if (action !== 'resolve') {
    send(res, 400, { error: 'Unknown action' });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    methodNotAllowed(res, 'GET, POST');
    return;
  }

  if (!streamConfigured()) {
    send(res, 503, { ok: false, error: 'stream unavailable' });
    return;
  }

  let artist = u.searchParams.get('artist') || '';
  let title = u.searchParams.get('title') || '';
  let q = u.searchParams.get('q') || '';

  if (req.method === 'POST') {
    const body = await readBody(req);
    artist = body.artist || artist;
    title = body.title || title;
    q = body.q || q;
  }

  const result = await resolveFullStream({ artist, title, q });
  if (!result.ok || !result.url) {
    send(res, 404, { ok: false, error: result.error || 'not found' });
    return;
  }

  send(res, 200, {
    ok: true,
    url: result.url,
    title: result.title || title || '',
    duration: result.duration,
    fullTrack: true
  });
});
