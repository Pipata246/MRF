'use strict';

/**
 * VPS stream resolver — SoundCloud first.
 * Stable /play/:id + on-disk MP3 cache → instant repeats / prefetched plays.
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');
const crypto = require('crypto');
const fs = require('fs');

const PORT = Number(process.env.PORT || 8787);
const SECRET = String(process.env.MRF_STREAM_SECRET || '').trim();
const PUBLIC_BASE = String(process.env.MRF_STREAM_PUBLIC_URL || `http://0.0.0.0:${PORT}`).replace(/\/$/, '');
const CACHE_TTL_MS = Number(process.env.MRF_STREAM_CACHE_TTL_MS || 6 * 60 * 60 * 1000);
const PLAY_TTL_MS = Number(process.env.MRF_STREAM_PLAY_TTL_MS || 6 * 60 * 60 * 1000);
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const COOKIES = String(process.env.YTDLP_COOKIES || '').trim();
const PIPED_BASE = String(process.env.PIPED_API || 'https://api.piped.private.coffee').replace(/\/$/, '');
const CACHE_DIR = process.env.MRF_STREAM_CACHE_DIR || path.join(__dirname, 'cache');
const MAX_CACHE = 400;
const MAX_PLAY = 200;
const MIN_FILE = 24 * 1024;

fs.mkdirSync(CACHE_DIR, { recursive: true });

/** @type {Map<string, { webpage: string, title: string, duration: number|null, source: string, playId: string, expires: number }>} */
const cache = new Map();
/** @type {Map<string, { upstream: string, title: string, expires: number }>} */
const playMap = new Map();
/** @type {Map<string, Promise<string>>} */
const encoding = new Map();
/** Serialize ffmpeg — tiny VPS OOMs with parallel encodes */
let encodeChain = Promise.resolve();
function enqueueEncode(fn) {
  const run = encodeChain.then(fn, fn);
  encodeChain = run.then(() => {}, () => {});
  return run;
}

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

function stablePlayId(artist, title) {
  return crypto.createHash('sha256').update(cacheKey(artist, title)).digest('hex').slice(0, 32);
}

/** Stable id from exact source (catalog) — not fuzzy artist|title. */
function playIdFromSource(source, sourceId) {
  const key = `${String(source || 'soundcloud').trim().toLowerCase()}|${String(sourceId || '').trim()}`;
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

function coverFromInfo(info) {
  if (!info) return '';
  if (info.thumbnail) return String(info.thumbnail);
  const thumbs = Array.isArray(info.thumbnails) ? info.thumbnails : [];
  if (!thumbs.length) return '';
  const best = thumbs.slice().sort((a, b) => (Number(b.width) || 0) - (Number(a.width) || 0))[0];
  return best?.url ? String(best.url) : '';
}

function sourceIdFromInfo(info, source) {
  if (!info) return '';
  if (info.id != null && String(info.id)) return String(info.id);
  const page = String(info.webpage_url || info.original_url || '');
  if (source === 'soundcloud') {
    const m = /soundcloud\.com\/[^?\s]+/i.exec(page);
    if (m) return m[0].toLowerCase();
  }
  if (source === 'youtube') {
    const m = /(?:v=|youtu\.be\/)([\w-]{6,})/.exec(page);
    if (m) return m[1];
  }
  return page || '';
}

function isJunkTitle(title, query) {
  const gt = String(title || '').toLowerCase();
  const q = String(query || '').toLowerCase();
  const junkRe = /\b(cover|karaoke|remix|remake|bootleg|mashup|nightcore|8d|slowed|sped up|slowed ?reverb|live at|reaction|instrumental|piano version)\b/i;
  if (!junkRe.test(gt)) return false;
  return !junkRe.test(q);
}

function splitArtistTitle(info) {
  const rawTitle = String(info?.title || info?.track || '').trim();
  const uploader = String(info?.artist || info?.uploader || info?.creator || info?.channel || '').trim();
  let artist = uploader;
  let title = rawTitle;
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(rawTitle);
  if (m) {
    if (!artist || artist.toLowerCase() === m[1].toLowerCase()) {
      artist = m[1].trim();
      title = m[2].trim();
    }
  }
  return { artist, title: title || rawTitle };
}

function cacheFile(id) {
  return path.join(CACHE_DIR, `${id}.mp3`);
}

function hasGoodFile(id) {
  try {
    const st = fs.statSync(cacheFile(id));
    return st.isFile() && st.size >= MIN_FILE;
  } catch (_) {
    return false;
  }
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

function registerPlay(id, upstream, title) {
  playMap.set(id, {
    upstream: upstream || '',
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

/** Only one yt-dlp at a time — parallel runs OOM a 1GB VPS. */
let ytdlpChain = Promise.resolve();
function runYtDlp(args, timeoutMs = 25000) {
  const run = () => new Promise((resolve, reject) => {
    const fullArgs = [...args];
    if (COOKIES && fs.existsSync(COOKIES)) {
      fullArgs.unshift('--cookies', COOKIES);
    }
    const child = spawn(YTDLP, fullArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUNBUFFERED: '1' }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error('yt-dlp timeout'));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      // Cap memory: flat search JSON shouldn't need megabytes of buffer
      if (stdout.length > 2_000_000) {
        try { child.kill('SIGKILL'); } catch (_) {}
      }
    });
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
  const job = ytdlpChain.then(run, run);
  ytdlpChain = job.then(() => {}, () => {});
  return job;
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

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(s) {
  return new Set(normText(s).split(' ').filter((w) => w.length > 1));
}

/** 0..1 — how well candidate matches requested artist/title/duration */
function matchScore(wantArtist, wantTitle, wantDur, gotTitle, gotDur) {
  const wa = normText(wantArtist);
  const wt = normText(wantTitle);
  const gt = normText(gotTitle);
  if (!wt || !gt) return 0;

  const wantTok = tokenSet(`${wa} ${wt}`);
  const gotTok = tokenSet(gt);
  if (!wantTok.size || !gotTok.size) return 0;
  let hit = 0;
  wantTok.forEach((t) => { if (gotTok.has(t)) hit += 1; });
  let score = hit / wantTok.size;

  // Title must appear in some form
  if (wt.length >= 4 && gt.includes(wt)) score += 0.25;
  else {
    const titleTok = tokenSet(wt);
    let th = 0;
    titleTok.forEach((t) => { if (gotTok.has(t)) th += 1; });
    if (titleTok.size && th / titleTok.size < 0.5) score *= 0.35;
  }

  // Artist presence
  if (wa) {
    const artistTok = tokenSet(wa);
    let ah = 0;
    artistTok.forEach((t) => { if (gotTok.has(t)) ah += 1; });
    if (artistTok.size && ah / artistTok.size >= 0.5) score += 0.15;
    else score *= 0.7;
  }

  // Reject covers / edits when the user asked for the original
  const junkRe = /\b(cover|karaoke|remix|remake|bootleg|mashup|nightcore|8d|slowed|sped up|slowed ?reverb|live at|reaction|instrumental|piano version|lyric video)\b/i;
  if (junkRe.test(gt) && !junkRe.test(`${wa} ${wt}`)) {
    score *= 0.25;
  }

  // Duration proximity (Deezer full length vs candidate)
  const wd = Number(wantDur) || 0;
  const gd = Number(gotDur) || 0;
  if (wd > 30 && gd > 0) {
    const diff = Math.abs(wd - gd);
    if (diff <= 8) score += 0.22;
    else if (diff <= 15) score += 0.1;
    else if (diff <= 25) score += 0.02;
    else if (diff > 35) score *= 0.25;
    // Reject 30s preview-like clips when we expect a full track
    if (gd <= 35 && wd > 50) score *= 0.1;
  }

  return Math.max(0, Math.min(1, score));
}

/** Lightweight flat search — no audio URL yet (extract later for winner only). */
async function searchCandidatesFlat(query, prefix, n, timeoutMs) {
  const raw = await runYtDlp([
    `${prefix}${n}:${query}`,
    '--flat-playlist',
    '--no-warnings',
    '-j',
    '--skip-download',
    '--playlist-end', String(n)
  ], timeoutMs);
  const lines = raw.split('\n').filter((l) => l.trim().startsWith('{'));
  const out = [];
  for (const line of lines) {
    try {
      const info = JSON.parse(line);
      let webpage = info.url || info.webpage_url || info.original_url || '';
      if (webpage && !/^https?:\/\//i.test(webpage) && prefix.startsWith('sc')) {
        webpage = `https://soundcloud.com/${String(webpage).replace(/^\/+/, '')}`;
      }
      if (!webpage) continue;
      // SC flat search often reports duration=30 (snippet) — ignore that for scoring
      let duration = typeof info.duration === 'number' ? Math.round(info.duration) : null;
      if (duration != null && duration > 0 && duration <= 35) duration = null;
      out.push({
        url: '',
        protocol: '',
        title: info.title || info.track || '',
        duration,
        webpage,
        source: prefix.startsWith('sc') ? 'soundcloud' : 'youtube'
      });
    } catch (_) {}
  }
  return out;
}

async function resolveViaPiped(query, wantArtist, wantTitle, wantDur) {
  const searchUrl = `${PIPED_BASE}/search?q=${encodeURIComponent(query)}&filter=music_songs`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const sRes = await fetch(searchUrl, { signal: ctrl.signal });
    if (!sRes.ok) throw new Error(`piped search ${sRes.status}`);
    const sData = await sRes.json();
    const items = Array.isArray(sData?.items) ? sData.items : [];
    let best = null;
    let bestScore = 0;
    for (const item of items.slice(0, 6)) {
      if (!item?.url) continue;
      const sc = matchScore(wantArtist, wantTitle, wantDur, item.title || '', item.duration || 0);
      if (sc > bestScore) {
        bestScore = sc;
        best = item;
      }
    }
    if (!best || bestScore < 0.52) throw new Error('piped no good match');
    const idMatch = /[?&]v=([\w-]{6,})/.exec(best.url) || /\/([\w-]{6,})$/.exec(best.url);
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
      title: st.title || best.title || query,
      duration: typeof st.duration === 'number' ? Math.round(st.duration) : (best.duration || null),
      webpage: `https://www.youtube.com/watch?v=${videoId}`,
      source: 'piped',
      score: bestScore
    };
  } finally {
    clearTimeout(timer);
  }
}

function pickBestCandidate(cands, artist, title, wantDur) {
  let best = null;
  let bestScore = 0;
  for (const c of cands) {
    const sc = matchScore(artist, title, wantDur, c.title, c.duration);
    c.score = sc;
    if (sc > bestScore) {
      bestScore = sc;
      best = c;
    }
  }
  if (!best || bestScore < 0.52) return null;
  return best;
}

function playUrlFor(id) {
  return `${PUBLIC_BASE}/play/${id}`;
}

async function resolveAudio(artist, title, wantDur) {
  const q = [artist, title].filter(Boolean).join(' ').trim();
  if (!q) throw Object.assign(new Error('empty query'), { statusCode: 400 });

  const key = cacheKey(artist, title);
  const playId = stablePlayId(artist, title);
  const dur = Number(wantDur) || 0;

  // Instant path: MP3 already on disk — but re-check match quality
  if (hasGoodFile(playId)) {
    const cached = getCached(key);
    const cTitle = (cached && cached.title) || '';
    const cDur = Number(cached && cached.duration) || 0;
    let sc = cached && cached.score != null ? Number(cached.score) : null;
    if (sc == null && cTitle) sc = matchScore(artist, title, dur, cTitle, cDur);
    const durBad = dur > 30 && cDur > 0 && Math.abs(dur - cDur) > 35;
    const scoreBad = sc != null && sc < 0.48;
    if (durBad || scoreBad) {
      try { fs.unlinkSync(cacheFile(playId)); } catch (_) {}
      cache.delete(key);
    } else {
      registerPlay(playId, '', title);
      return {
        ok: true,
        url: playUrlFor(playId),
        title: cTitle || title,
        duration: cDur || dur || null,
        source: (cached && cached.source) || 'disk',
        score: sc != null ? sc : 1,
        proxied: true,
        cached: true
      };
    }
  }

  const cached = getCached(key);
  const errors = [];

  // Known good webpage → refresh CDN URL only
  if (cached?.webpage && (cached.score == null || cached.score >= 0.52)) {
    try {
      const fresh = await extractFromTarget(cached.webpage, 12000);
      const hit = {
        ...fresh,
        title: fresh.title || cached.title || title,
        duration: fresh.duration || cached.duration,
        source: cached.source || 'cache',
        score: cached.score || 1
      };
      setCached(key, {
        webpage: hit.webpage || cached.webpage,
        title: hit.title,
        duration: hit.duration,
        source: hit.source,
        playId,
        score: hit.score
      });
      registerPlay(playId, hit.url, hit.title);
      return {
        ok: true,
        url: playUrlFor(playId),
        title: hit.title,
        duration: hit.duration,
        source: hit.source,
        proxied: true,
        cached: true
      };
    } catch (e) {
      errors.push(e.message || String(e));
      cache.delete(key);
    }
  }

  // SC flat search only (1GB VPS) — then extract the single best webpage
  let best = null;
  try {
    const cands = await searchCandidatesFlat(q, 'scsearch', 3, 12000);
    best = pickBestCandidate(cands, artist, title, dur);
  } catch (e) {
    errors.push(e.message || String(e));
  }

  if (best?.webpage && !best.url) {
    try {
      const fresh = await extractFromTarget(best.webpage, 16000);
      best = {
        ...best,
        url: fresh.url,
        protocol: fresh.protocol,
        title: fresh.title || best.title,
        duration: fresh.duration || best.duration,
        webpage: fresh.webpage || best.webpage
      };
    } catch (e) {
      errors.push(e.message || String(e));
      best = null;
    }
  }

  if (!best?.url) {
    try {
      best = await resolveViaPiped(q, artist, title, dur);
    } catch (e) {
      errors.push(e.message || String(e));
    }
  }

  if (!best?.url) {
    throw Object.assign(new Error(errors[0] || 'no matching full track'), { statusCode: 404 });
  }

  setCached(key, {
    webpage: best.webpage || '',
    title: best.title,
    duration: best.duration,
    source: best.source,
    playId,
    score: best.score || 0
  });
  registerPlay(playId, best.url, best.title);
  return {
    ok: true,
    url: playUrlFor(playId),
    title: best.title,
    duration: best.duration,
    source: best.source,
    score: best.score || 0,
    proxied: true,
    cached: false
  };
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

function serveMp3File(filePath, req, res) {
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const range = req.headers.range;
  const base = {
    'Content-Type': 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=86400'
  };
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Number(m[2]) : (size - 1);
      if (start >= size || end >= size || start > end) {
        res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...base,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, { ...base, 'Content-Length': size });
  fs.createReadStream(filePath).pipe(res);
}

function encodeToCache(id, upstream) {
  if (encoding.has(id)) return encoding.get(id);
  const finalPath = cacheFile(id);
  const partPath = cacheFile(id) + '.part';
  const job = enqueueEncode(() => new Promise((resolve, reject) => {
    if (hasGoodFile(id)) {
      encoding.delete(id);
      resolve(finalPath);
      return;
    }
    try { fs.unlinkSync(partPath); } catch (_) {}
    const ff = spawn(FFMPEG, [
      '-hide_banner',
      '-loglevel', 'error',
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '2',
      '-i', upstream,
      '-vn',
      '-acodec', 'libmp3lame',
      '-ab', '96k',
      '-ac', '2',
      '-ar', '44100',
      '-f', 'mp3',
      '-y',
      partPath
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr.on('data', (d) => { err += d.toString('utf8'); });
    ff.on('error', (e) => {
      encoding.delete(id);
      reject(e);
    });
    ff.on('close', (code) => {
      encoding.delete(id);
      if (code !== 0) {
        try { fs.unlinkSync(partPath); } catch (_) {}
        reject(new Error(err.slice(0, 300) || `ffmpeg ${code}`));
        return;
      }
      try {
        fs.renameSync(partPath, finalPath);
        resolve(finalPath);
      } catch (e) {
        reject(e);
      }
    });
  }));
  encoding.set(id, job);
  return job;
}

/** Live tee for first listener while file is being built; later hits use disk. */
function pipeFfmpegLive(upstream, res, id) {
  const partPath = cacheFile(id) + '.live.part';
  try { fs.unlinkSync(partPath); } catch (_) {}
  const out = fs.createWriteStream(partPath);
  const ff = spawn(FFMPEG, [
    '-hide_banner',
    '-loglevel', 'error',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '2',
    '-i', upstream,
    '-vn',
    '-acodec', 'libmp3lame',
    '-ab', '128k',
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

  const kill = () => {
    try { ff.kill('SIGKILL'); } catch (_) {}
  };
  res.on('close', kill);
  res.on('error', kill);

  ff.stdout.on('data', (chunk) => {
    header();
    try { res.write(chunk); } catch (_) { kill(); }
    try { out.write(chunk); } catch (_) {}
  });
  ff.stderr.on('data', () => {});
  ff.on('error', () => {
    try { out.end(); } catch (_) {}
    if (!res.headersSent) send(res, 502, { error: 'ffmpeg failed' });
    else try { res.end(); } catch (_) {}
  });
  ff.on('close', (code) => {
    try { out.end(); } catch (_) {}
    if (!code) {
      try {
        if (fs.statSync(partPath).size >= MIN_FILE) {
          fs.renameSync(partPath, cacheFile(id));
        } else {
          fs.unlinkSync(partPath);
        }
      } catch (_) {}
    } else {
      try { fs.unlinkSync(partPath); } catch (_) {}
    }
    if (!res.writableEnded) {
      if (code && !res.headersSent) send(res, 502, { error: 'ffmpeg exit' });
      else {
        header();
        try { res.end(); } catch (_) {}
      }
    }
  });
}

async function waitForFile(id, upstream, maxMs = 90000) {
  const start = Date.now();
  const enc = encodeToCache(id, upstream);
  while (Date.now() - start < maxMs) {
    if (hasGoodFile(id)) return true;
    try {
      await Promise.race([
        enc,
        new Promise((r) => setTimeout(r, 400))
      ]);
    } catch (_) {
      return hasGoodFile(id);
    }
    if (hasGoodFile(id)) return true;
  }
  return hasGoodFile(id);
}

async function handlePlay(id, req, res) {
  // Cached file → instant progressive download + byte-range seek (like CDN preview)
  if (hasGoodFile(id)) {
    registerPlay(id, playMap.get(id)?.upstream || '', playMap.get(id)?.title || '');
    serveMp3File(cacheFile(id), req, res);
    return;
  }

  let job = playMap.get(id);
  if (!job || Date.now() > job.expires || !job.upstream) {
    send(res, 404, { error: 'expired' });
    return;
  }
  job.expires = Date.now() + PLAY_TTL_MS;

  // Warm: encode in background only
  if (req.headers['x-mrf-warm'] === '1') {
    encodeToCache(id, job.upstream).catch(() => {});
    send(res, 202, { ok: true, warming: true });
    return;
  }

  // Poll-until-ready (client seek upgrade) — JSON only, do not download the file here
  if (req.headers['x-mrf-wait-file'] === '1') {
    const ok = await waitForFile(id, job.upstream, 90000);
    send(res, ok ? 200 : 503, { ok, ready: !!ok });
    return;
  }

  // Byte-Range seek needs a finished file
  if (req.headers.range) {
    const ok = await waitForFile(id, job.upstream, 90000);
    if (!ok) {
      send(res, 503, { error: 'file not ready' });
      return;
    }
    serveMp3File(cacheFile(id), req, res);
    return;
  }

  // Cold start: live stream NOW (~1–3s to first audio), encode in parallel for seek/replay
  encodeToCache(id, job.upstream).catch(() => {});
  pipeFfmpegLive(job.upstream, res, id);
}

function readBodyIgnored() {}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathName = u.pathname.replace(/\/$/, '') || '/';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-MRF-Stream-Secret, X-MRF-Warm, X-MRF-Wait-File, Range'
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
      await handlePlay(id, req, res);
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
      let duration = Number(u.searchParams.get('duration') || 0) || 0;
      if (req.method === 'POST') {
        const body = await readJson(req);
        artist = body.artist || artist;
        title = body.title || title;
        q = body.q || q;
        if (body.duration != null) duration = Number(body.duration) || duration;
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
      const result = await resolveAudio(artist, title || q, duration);
      send(res, 200, result);
      return;
    }

    /* Catalog: SoundCloud-first metadata search (no encode) */
    if (req.method === 'GET' && pathName === '/search-source') {
      const q = String(u.searchParams.get('q') || '').trim();
      const limit = Math.min(Math.max(Number(u.searchParams.get('limit') || 10) || 10, 1), 15);
      if (!q) {
        send(res, 400, { error: 'q required' });
        return;
      }
      // 1GB VPS: disable heavy SC listing while playback needs the only yt-dlp slot.
      // Re-enable when the box has ≥2GB RAM.
      if (process.env.MRF_STREAM_SEARCH !== '1') {
        send(res, 200, { ok: true, items: [], disabled: true });
        return;
      }
      // flat + line JSON: low RAM. SC often reports duration=30 in search — don't drop those.
      const n = Math.min(limit, 5);
      const raw = await runYtDlp([
        `scsearch${n}:${q}`,
        '--flat-playlist',
        '--no-warnings',
        '-j',
        '--skip-download',
        '--playlist-end', String(n)
      ], 12000);
      const lines = raw.split('\n').filter((l) => l.trim().startsWith('{'));
      const items = [];
      for (const line of lines) {
        try {
          const info = JSON.parse(line);
          const source = 'soundcloud';
          let webpage = info.url || info.webpage_url || info.original_url || '';
          if (webpage && !/^https?:\/\//i.test(webpage)) {
            webpage = `https://soundcloud.com/${String(webpage).replace(/^\/+/, '')}`;
          }
          const sourceId = sourceIdFromInfo({
            id: info.id,
            webpage_url: webpage,
            original_url: webpage
          }, source) || webpage;
          if (!sourceId || !webpage) continue;
          const { artist, title } = splitArtistTitle({
            title: info.title || info.track,
            artist: info.uploader || info.creator || (Array.isArray(info.artists) ? info.artists[0] : '') || info.channel
          });
          if (!title) continue;
          if (isJunkTitle(title, q) || isJunkTitle(`${artist} ${title}`, q)) continue;
          const dur = typeof info.duration === 'number' ? Math.round(info.duration) : null;
          const playId = playIdFromSource(source, sourceId);
          const thumbs = Array.isArray(info.thumbnails) ? info.thumbnails : [];
          const cover = coverFromInfo(info)
            || thumbs.find((t) => /t500x500|large|original/i.test(String(t.id || t.url || '')))?.url
            || thumbs[thumbs.length - 1]?.url
            || '';
          items.push({
            playId,
            source,
            sourceId,
            webpage,
            title,
            artist,
            cover,
            duration: dur && dur > 35 ? dur : null,
            score: 1
          });
        } catch (_) {}
      }
      send(res, 200, { ok: true, items });
      return;
    }

    /* Catalog: exact webpage → disk MP3 (ready when file exists) */
    if (req.method === 'POST' && pathName === '/index') {
      const body = await readJson(req);
      const webpage = String(body.webpage || body.sourceUrl || '').trim();
      if (!webpage) {
        send(res, 400, { error: 'webpage required' });
        return;
      }
      let source = String(body.source || 'soundcloud').trim().toLowerCase() || 'soundcloud';
      let sourceId = String(body.sourceId || body.source_id || '').trim();
      let title = String(body.title || '').trim();
      let artist = String(body.artist || '').trim();
      let cover = String(body.cover || '').trim();
      let duration = body.duration != null ? Number(body.duration) || null : null;
      // waitMs=0 (default for catalog): register + background encode, return immediately
      // waitMs>0: optional wait for disk file (seed jobs only)
      const waitMs = Math.min(Math.max(Number(body.waitMs) || 0, 0), 90000);

      const extracted = await extractFromTarget(webpage, 18000);
      if (!sourceId) sourceId = sourceIdFromInfo({
        id: null,
        webpage_url: extracted.webpage || webpage,
        original_url: webpage
      }, source) || webpage;
      if (!title) {
        const split = splitArtistTitle({ title: extracted.title, artist });
        title = split.title;
        artist = artist || split.artist;
      }
      if (!cover) cover = '';
      if (duration == null && extracted.duration) duration = extracted.duration;

      const playId = playIdFromSource(source, sourceId);
      registerPlay(playId, extracted.url, title);

      const cached = hasGoodFile(playId);
      if (!cached) {
        // Background encode — /play can live-pipe meanwhile
        encodeToCache(playId, extracted.url).catch(() => {});
      }

      let ready = cached;
      if (!ready && waitMs > 0) {
        ready = await waitForFile(playId, extracted.url, waitMs);
      }

      send(res, 200, {
        ok: true,
        playId,
        url: playUrlFor(playId),
        title,
        artist,
        cover,
        duration,
        webpage: extracted.webpage || webpage,
        source,
        sourceId,
        ready: !!ready,
        playable: true,
        cached: !!cached,
        score: 1
      });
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
  console.log(`mrf-stream listening on :${PORT} cache=${CACHE_DIR}`);
});
