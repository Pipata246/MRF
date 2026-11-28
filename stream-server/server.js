'use strict';

/**
 * VPS stream resolver — SoundCloud first, short-lived upstream URLs.
 * Re-extracts media URL often (CDN links expire). HLS → /play via ffmpeg.
 */
const http = require('http');
const { spawn } = require('child_process');
const { URL } = require('url');
const crypto = require('crypto');
const fs = require('fs');

const PORT = Number(process.env.PORT || 8787);
const SECRET = String(process.env.MRF_STREAM_SECRET || '').trim();
const PUBLIC_BASE = String(process.env.MRF_STREAM_PUBLIC_URL || `http://0.0.0.0:${PORT}`).replace(/\/$/, '');
const CACHE_TTL_MS = Number(process.env.MRF_STREAM_CACHE_TTL_MS || 3 * 60 * 1000);
const PLAY_TTL_MS = Number(process.env.MRF_STREAM_PLAY_TTL_MS || 10 * 60 * 1000);
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const COOKIES = String(process.env.YTDLP_COOKIES || '').trim();
const PIPED_BASE = String(process.env.PIPED_API || 'https://api.piped.private.coffee').replace(/\/$/, '');
const MAX_CACHE = 400;
const MAX_PLAY = 200;

/** @type {Map<string, { webpage: string, title: string, duration: number|null, source: string, expires: number }>} */
const cache = new Map();
/** @type {Map<string, { upstream: string, title: string, expires: number }>} */
const playMap = new Map();

function send(res, status, data) {
  const body = JSON.stringify(data ?? {});
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function checkAuth(req) {
  if (!SECRET) return false;
  const h = req.headers['x-mrf-stream-secret'] || '';
  if (h && timingSafeEqual(h, SECRET)) return true;
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m && timingSafeEqual(m[1].trim(), SECRET)) return true;
  return false;
}

function cacheKey(artist, title) {
  return `${String(artist || '').trim().toLowerCase()}|${String(title || '').trim().toLowerCase()}`;
}

function getCached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) {
    cache.delete(key);
    return null;
  }
  return hit;
}

function setCached(key, value) {
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first != null) cache.delete(first);
  }
  cache.set(key, { ...value, expires: Date.now() + CACHE_TTL_MS });
}

function registerPlay(upstream, title) {
  const id = crypto.createHash('sha256').update(String(upstream)).digest('hex').slice(0, 32);
  playMap.set(id, {
    upstream,
    title: title || '',
    expires: Date.now() + PLAY_TTL_MS
  });
  if (playMap.size > MAX_PLAY) {
    for (const [k, v] of playMap) {
      if (k === id) continue;
      if (Date.now() > v.expires) playMap.delete(k);
      if (playMap.size <= MAX_PLAY) break;
    }
  }
  return id;
}

function isHlsUrl(url, protocol) {
  const u = String(url || '').toLowerCase();
  const p = String(protocol || '').toLowerCase();
  return p.includes('m3u8') || u.includes('.m3u8') || u.includes('playlist.m3u8');
}

function runYtDlp(args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const fullArgs = [...args];
    if (COOKIES && fs.existsSync(COOKIES)) {
      fullArgs.unshift('--cookies', COOKIES);
    }
    const child = spawn(YTDLP, fullArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error('yt-dlp timeout'));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error((stderr || stdout || `yt-dlp exit ${code}`).slice(0, 400)));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function parseYtJson(raw) {
  const line = raw.split('\n').find((l) => l.trim().startsWith('{')) || raw;
  return JSON.parse(line);
}

function pickAudioFromInfo(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const progressive = formats
    .filter((f) => f?.url && f.acodec && f.acodec !== 'none' && !isHlsUrl(f.url, f.protocol))
    .sort((a, b) => (Number(b.abr) || Number(b.tbr) || 0) - (Number(a.abr) || Number(a.tbr) || 0));
  if (progressive[0]?.url) {
    return { url: progressive[0].url, protocol: progressive[0].protocol || 'http' };
  }
  const url = info.url
    || info.requested_formats?.[0]?.url
    || formats.find((f) => f?.url && f.acodec && f.acodec !== 'none')?.url
    || null;
  const protocol = info.protocol
    || info.requested_formats?.[0]?.protocol
    || formats.find((f) => f?.url === url)?.protocol
    || '';
  return { url, protocol };
}

async function extractFromTarget(target, timeoutMs = 22000) {
  const raw = await runYtDlp([
    target,
    '-f', 'bestaudio/best',
    '--no-playlist',
    '--no-warnings',
    '-j',
    '--skip-download'
  ], timeoutMs);
  const info = parseYtJson(raw);
  const picked = pickAudioFromInfo(info);
  if (!picked.url) throw new Error('no audio url');
  return {
    url: picked.url,
    protocol: picked.protocol,
    title: info.title || '',
    duration: typeof info.duration === 'number' ? Math.round(info.duration) : null,
    webpage: info.webpage_url || info.original_url || target
  };
}

async function resolveViaSearch(query, prefix, timeoutMs) {
  const hit = await extractFromTarget(`${prefix}${query}`, timeoutMs);
  return {
    ...hit,
    source: prefix.startsWith('sc') ? 'soundcloud' : 'youtube'
  };
}

async function resolveViaPiped(query) {
  const searchUrl = `${PIPED_BASE}/search?q=${encodeURIComponent(query)}&filter=music_songs`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const sRes = await fetch(searchUrl, { signal: ctrl.signal });
    if (!sRes.ok) throw new Error(`piped search ${sRes.status}`);
    const sData = await sRes.json();
    const items = Array.isArray(sData?.items) ? sData.items : [];
    const hit = items.find((x) => x?.url && /watch\?v=/.test(x.url)) || items[0];
    if (!hit?.url) throw new Error('piped no results');
    const idMatch = /[?&]v=([\w-]{6,})/.exec(hit.url) || /\/([\w-]{6,})$/.exec(hit.url);
    const videoId = idMatch?.[1];
    if (!videoId) throw new Error('piped no video id');
    const stRes = await fetch(`${PIPED_BASE}/streams/${videoId}`, { signal: ctrl.signal });
    if (!stRes.ok) throw new Error(`piped streams ${stRes.status}`);
    const st = await stRes.json();
    const audio = Array.isArray(st.audioStreams) ? st.audioStreams : [];
    audio.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    const progressive = audio.find((a) => a?.url && !isHlsUrl(a.url, '')) || audio.find((a) => a?.url);
    if (!progressive?.url) throw new Error('piped no audio');
    return {
      url: progressive.url,
      protocol: isHlsUrl(progressive.url, '') ? 'm3u8' : 'http',
      title: st.title || hit.title || query,
      duration: typeof st.duration === 'number' ? Math.round(st.duration) : (hit.duration || null),
      webpage: `https://www.youtube.com/watch?v=${videoId}`,
      source: 'piped'
    };
  } finally {
    clearTimeout(timer);
  }
}

function toClientUrl(hit) {
  if (!hit?.url) return null;
  if (!isHlsUrl(hit.url, hit.protocol)) {
    return { ...hit, proxied: false };
  }
  const id = registerPlay(hit.url, hit.title);
  return {
    ...hit,
    url: `${PUBLIC_BASE}/play/${id}`,
    proxied: true
  };
}

async function resolveAudio(artist, title) {
  const q = [artist, title].filter(Boolean).join(' ').trim();
  if (!q) throw Object.assign(new Error('empty query'), { statusCode: 400 });

  const key = cacheKey(artist, title);
  const cached = getCached(key);
  const errors = [];

  // Prefer refreshing from known webpage (faster than search, fresh CDN URL)
  if (cached?.webpage) {
    try {
      const fresh = await extractFromTarget(cached.webpage, 18000);
      const hit = {
        ...fresh,
        title: fresh.title || cached.title || title,
        duration: fresh.duration || cached.duration,
        source: cached.source || 'cache'
      };
      setCached(key, {
        webpage: hit.webpage || cached.webpage,
        title: hit.title,
        duration: hit.duration,
        source: hit.source
      });
      const out = toClientUrl(hit);
      return { ok: true, ...out, cached: true };
    } catch (e) {
      errors.push(e.message || String(e));
      cache.delete(key);
    }
  }

  const attempts = [
    () => resolveViaSearch(q, 'scsearch1:', 22000),
    () => resolveViaSearch(q, 'ytsearch1:', 10000),
    () => resolveViaPiped(q)
  ];

  for (const attempt of attempts) {
    try {
      const hit = await attempt();
      if (!hit?.url) continue;
      setCached(key, {
        webpage: hit.webpage || '',
        title: hit.title,
        duration: hit.duration,
        source: hit.source
      });
      const out = toClientUrl(hit);
      return { ok: true, ...out, cached: false };
    } catch (e) {
      errors.push(e.message || String(e));
    }
  }

  throw Object.assign(new Error(errors[0] || 'resolve failed'), { statusCode: 502 });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch (_) { reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function pipeFfmpeg(upstream, res) {
  // Re-encode to mp3 — reliable in all browsers; copy/fmp4 was flaky with expired HLS
  const ff = spawn(FFMPEG, [
    '-hide_banner',
    '-loglevel', 'error',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '2',
    '-i', upstream,
    '-vn',
    '-acodec', 'libmp3lame',
    '-ab', '160k',
    '-f', 'mp3',
    'pipe:1'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let headed = false;
  const header = () => {
    if (headed || res.headersSent) return;
    headed = true;
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'none'
    });
  };

  ff.stdout.on('data', (chunk) => {
    header();
    try { res.write(chunk); } catch (_) { kill(); }
  });
  ff.stderr.on('data', () => {});

  const kill = () => {
    try { ff.kill('SIGKILL'); } catch (_) {}
  };
  res.on('close', kill);
  res.on('error', kill);

  ff.on('error', () => {
    if (!res.headersSent) send(res, 502, { error: 'ffmpeg failed' });
    else try { res.end(); } catch (_) {}
  });
  ff.on('close', (code) => {
    if (!res.writableEnded) {
      if (code && !res.headersSent) send(res, 502, { error: 'ffmpeg exit' });
      else {
        header();
        try { res.end(); } catch (_) {}
      }
    }
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathName = u.pathname.replace(/\/$/, '') || '/';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-MRF-Stream-Secret'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && pathName === '/health') {
      send(res, 200, { ok: true, service: 'mrf-stream' });
      return;
    }

    if (req.method === 'GET' && pathName.startsWith('/play/')) {
      const id = pathName.slice('/play/'.length).replace(/[^a-f0-9]/gi, '');
      const job = playMap.get(id);
      if (!job || Date.now() > job.expires) {
        send(res, 404, { error: 'expired' });
        return;
      }
      job.expires = Date.now() + PLAY_TTL_MS;
      pipeFfmpeg(job.upstream, res);
      return;
    }

    if (!checkAuth(req)) {
      send(res, 401, { error: 'Unauthorized' });
      return;
    }

    if ((req.method === 'GET' || req.method === 'POST') && pathName === '/resolve') {
      let artist = u.searchParams.get('artist') || '';
      let title = u.searchParams.get('title') || '';
      let q = u.searchParams.get('q') || '';
      if (req.method === 'POST') {
        const body = await readJson(req);
        artist = body.artist || artist;
        title = body.title || title;
        q = body.q || q;
      }
      if ((!artist || !title) && q) {
        const parts = q.split(/\s+[-–—]\s+/);
        if (parts.length >= 2) {
          artist = artist || parts[0];
          title = title || parts.slice(1).join(' - ');
        } else {
          title = title || q;
        }
      }
      const result = await resolveAudio(artist, title || q);
      send(res, 200, result);
      return;
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    const status = e.statusCode || 502;
    send(res, status, { error: e.message || 'resolve failed' });
  }
});

if (!SECRET) {
  console.error('MRF_STREAM_SECRET is required');
  process.exit(1);
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mrf-stream listening on :${PORT}`);
});
