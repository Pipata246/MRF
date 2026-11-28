'use strict';

/**
 * Slot #7: stream — full-track via VPS + catalog ensure
 * GET/POST ?action=resolve|ensure|health|media
 * media — same-origin HTTPS proxy (browser must not hit bare http://VPS)
 * ensure — refresh play URL by catalog playId (no Deezer fuzzy)
 */
const { send, readBody, methodNotAllowed, withHandler } = require('../lib/http');
const {
  streamConfigured,
  resolveFullStream,
  verifyMediaToken,
  pipeUpstream
} = require('../lib/stream-client');
const { ensurePlayable } = require('../lib/catalog');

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

  if (action === 'ensure') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      methodNotAllowed(res, 'GET, POST');
      return;
    }
    let playId = u.searchParams.get('playId') || u.searchParams.get('id') || '';
    if (req.method === 'POST') {
      const body = await readBody(req);
      playId = body.playId || body.id || playId;
    }
    playId = String(playId || '').replace(/[^a-f0-9]/gi, '');
    if (!playId) {
      send(res, 400, { ok: false, error: 'playId required' });
      return;
    }
    const result = await ensurePlayable(playId);
    if (!result.ok || !result.url) {
      send(res, 404, { ok: false, error: result.error || 'not ready' });
      return;
    }
    send(res, 200, {
      ok: true,
      url: result.url,
      playId,
      track: result.track || null,
      fullTrack: true,
      ready: true
    });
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
  let duration = Number(u.searchParams.get('duration') || 0) || 0;

  if (req.method === 'POST') {
    const body = await readBody(req);
    artist = body.artist || artist;
    title = body.title || title;
    q = body.q || q;
    if (body.duration != null) duration = Number(body.duration) || duration;
  }

  const result = await resolveFullStream({ artist, title, q, duration });
  if (!result.ok || !result.url) {
    send(res, 404, { ok: false, error: result.error || 'not found' });
    return;
  }

  send(res, 200, {
    ok: true,
    url: result.url,
    title: result.title || title || '',
    duration: result.duration,
    score: result.score ?? null,
    fullTrack: true
  });
});
