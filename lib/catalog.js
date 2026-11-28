'use strict';

/**
 * Unified full-track catalog helpers (SoundCloud-first).
 * Request path must stay fast: never await full MP3 encode in search/home.
 */
const { adminClient } = require('./supabase');
const {
  streamConfigured,
  searchSource,
  indexExact,
  toClientMediaUrl
} = require('./stream-client');

const SEED_QUERIES = [
  'the weeknd',
  'drake',
  'billie eilish',
  'dua lipa',
  'travis scott',
  'arctic monkeys',
  'imagine dragons',
  'post malone',
  'sza',
  'harry styles',
  'morgenshtern',
  'macan',
  'jony',
  'deep house',
  'indie pop'
];

let _seedInflight = null;

function playUrlFor(playId) {
  const base = String(process.env.MRF_STREAM_URL || '').trim().replace(/\/$/, '');
  if (!base || !playId) return '';
  return `${base}/play/${playId}`;
}

function candidateToTrack(c) {
  if (!c?.playId) return null;
  const cover = c.cover || c.coverUrl || c.cover_url || '';
  const artistName = c.artist || '';
  const playId = c.playId;
  const upstream = playUrlFor(playId);
  const ready = !!c.ready;
  // streamUrl only when disk-ready or just registered on VPS (playable).
  // Bare SC hits keep playId+sourceUrl; click runs ensure (~2–5s), not minutes.
  const playable = ready || c.playable === true;
  const streamUrl = playable && upstream ? toClientMediaUrl(upstream) : '';
  return {
    id: `ct_${playId}`,
    playId,
    sourceId: c.sourceId || c.source_id || '',
    source: c.source || 'soundcloud',
    sourceUrl: c.webpage || c.sourceUrl || c.source_url || '',
    title: c.title || '',
    artist: { id: null, name: artistName },
    artistName,
    artists: artistName ? [{ id: null, name: artistName }] : [],
    album: {
      title: '',
      cover_small: cover,
      cover_medium: cover,
      cover_big: cover,
      cover_xl: cover,
      cover
    },
    duration: c.duration || 0,
    preview: null,
    streamUrl,
    fullTrack: true,
    ready,
    deezerId: null
  };
}

function rowToTrack(row) {
  if (!row || !row.play_id) return null;
  return candidateToTrack({
    playId: row.play_id,
    source: row.source,
    sourceId: row.source_id,
    webpage: row.source_url,
    title: row.title,
    artist: row.artist,
    cover: row.cover_url,
    duration: row.duration,
    ready: row.ready
  });
}

async function upsertCandidate(sb, c) {
  if (!c?.playId || !c?.source || !c?.sourceId) return null;
  const payload = {
    play_id: c.playId,
    source: c.source,
    source_id: String(c.sourceId),
    source_url: c.webpage || c.sourceUrl || '',
    title: c.title || '',
    artist: c.artist || '',
    cover_url: c.cover || c.coverUrl || '',
    duration: c.duration != null ? Math.round(Number(c.duration)) || null : null,
    score: c.score != null ? Number(c.score) : null,
    updated_at: new Date().toISOString()
  };
  if (c.ready === true) {
    payload.ready = true;
    payload.indexed_at = new Date().toISOString();
  }
  const { data, error } = await sb
    .from('catalog_tracks')
    .upsert(payload, { onConflict: 'source,source_id' })
    .select('*')
    .maybeSingle();
  if (error) {
    await sb.from('catalog_tracks').upsert(payload, { onConflict: 'source,source_id' });
    return payload;
  }
  return data || payload;
}

async function markReady(sb, playId, extra = {}) {
  const patch = {
    ready: true,
    indexed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...extra
  };
  const { data } = await sb
    .from('catalog_tracks')
    .update(patch)
    .eq('play_id', playId)
    .select('*')
    .maybeSingle();
  return data;
}

async function countReady(sb) {
  const { count } = await sb
    .from('catalog_tracks')
    .select('play_id', { count: 'exact', head: true })
    .eq('ready', true);
  return Number(count) || 0;
}

async function countAll(sb) {
  const { count } = await sb
    .from('catalog_tracks')
    .select('play_id', { count: 'exact', head: true });
  return Number(count) || 0;
}

async function searchReady(sb, q, limit = 40) {
  const query = String(q || '').trim();
  const lim = Math.min(Math.max(Number(limit) || 40, 1), 80);
  if (!query) {
    const { data } = await sb
      .from('catalog_tracks')
      .select('*')
      .eq('ready', true)
      .order('indexed_at', { ascending: false, nullsFirst: false })
      .limit(lim);
    return (data || []).map(rowToTrack).filter(Boolean);
  }
  const safe = query.replace(/%/g, '').replace(/,/g, ' ').slice(0, 80);
  const { data, error } = await sb
    .from('catalog_tracks')
    .select('*')
    .eq('ready', true)
    .or(`title.ilike.%${safe}%,artist.ilike.%${safe}%`)
    .order('indexed_at', { ascending: false, nullsFirst: false })
    .limit(lim);
  if (error) {
    console.warn('[catalog] searchReady', error.message);
    return [];
  }
  return (data || []).map(rowToTrack).filter(Boolean);
}

/** Any catalog rows (ready or not) — used so UI is never empty after first search. */
async function searchAny(sb, q, limit = 40) {
  const query = String(q || '').trim();
  const lim = Math.min(Math.max(Number(limit) || 40, 1), 80);
  let req = sb.from('catalog_tracks').select('*');
  if (query) {
    const safe = query.replace(/%/g, '').replace(/,/g, ' ').slice(0, 80);
    req = req.or(`title.ilike.%${safe}%,artist.ilike.%${safe}%`);
  }
  const { data, error } = await req
    .order('updated_at', { ascending: false })
    .limit(lim);
  if (error) {
    console.warn('[catalog] searchAny', error.message);
    return [];
  }
  return (data || []).map(rowToTrack).filter(Boolean);
}

async function listReady(sb, limit = 40, offset = 0) {
  const lim = Math.min(Math.max(Number(limit) || 40, 1), 100);
  const off = Math.max(Number(offset) || 0, 0);
  // Prefer ready, but fall back to any rows so charts aren't blank forever
  const { data: ready } = await sb
    .from('catalog_tracks')
    .select('*')
    .eq('ready', true)
    .order('indexed_at', { ascending: false, nullsFirst: false })
    .range(off, off + lim - 1);
  if ((ready || []).length) return ready.map(rowToTrack).filter(Boolean);

  const { data: any } = await sb
    .from('catalog_tracks')
    .select('*')
    .order('updated_at', { ascending: false })
    .range(off, off + lim - 1);
  return (any || []).map(rowToTrack).filter(Boolean);
}

async function getByPlayId(sb, playId) {
  if (!playId) return null;
  const { data } = await sb
    .from('catalog_tracks')
    .select('*')
    .eq('play_id', String(playId))
    .maybeSingle();
  return data || null;
}

/** Register exact source on VPS (no long encode wait). */
async function indexAndStore(sb, candidate, opts = {}) {
  if (!candidate) return null;
  await upsertCandidate(sb, candidate);
  if (!streamConfigured()) return null;
  const waitMs = opts.waitMs != null ? Number(opts.waitMs) : 0;
  const result = await indexExact({
    webpage: candidate.webpage || candidate.sourceUrl,
    source: candidate.source,
    sourceId: candidate.sourceId,
    title: candidate.title,
    artist: candidate.artist,
    cover: candidate.cover,
    duration: candidate.duration,
    waitMs,
    timeoutMs: opts.timeoutMs || (waitMs > 0 ? waitMs + 8000 : 22000)
  });
  if (!result?.ok || !result.playId) return null;

  const extra = {
    title: result.title || candidate.title,
    artist: result.artist || candidate.artist,
    cover_url: result.cover || candidate.cover || '',
    duration: result.duration || candidate.duration || null,
    source_url: result.webpage || candidate.webpage || candidate.sourceUrl || '',
    score: result.score != null ? result.score : candidate.score
  };

  if (result.ready || result.cached) {
    const row = await markReady(sb, result.playId, extra);
    return row ? rowToTrack(row) : candidateToTrack({ ...candidate, ...result, ready: true });
  }

  // Playable via live pipe even before disk ready
  await upsertCandidate(sb, {
    ...candidate,
    playId: result.playId,
    webpage: result.webpage || candidate.webpage,
    title: extra.title,
    artist: extra.artist,
    cover: extra.cover_url,
    duration: extra.duration
  });
  return candidateToTrack({
    ...candidate,
    playId: result.playId,
    webpage: result.webpage || candidate.webpage,
    title: extra.title,
    artist: extra.artist,
    cover: extra.cover_url,
    duration: extra.duration,
    ready: false,
    playable: true
  });
}

/**
 * Fast catalog search:
 * 1) DB hits immediately
 * 2) VPS SC metadata (~few sec)
 * 3) background prepare — never blocks on encode
 */
async function catalogSearch(q, limit = 40) {
  const sb = adminClient();
  const query = String(q || '').trim();
  const lim = Math.min(Math.max(Number(limit) || 40, 1), 80);

  let fromDb = query ? await searchAny(sb, query, lim) : await listReady(sb, lim, 0);

  // Do NOT call VPS search-source from request path on 1GB box —
  // it steals the only yt-dlp slot from actual playback.
  return fromDb.slice(0, lim);
}

async function ensureCatalogSeeded(minReady = 12) {
  if (_seedInflight) return _seedInflight;
  _seedInflight = (async () => {
    const sb = adminClient();
    const n = await countReady(sb);
    const total = await countAll(sb);
    if (n >= minReady || total >= 40) return { ok: true, count: n, seeded: false };
    if (!streamConfigured()) return { ok: true, count: n, seeded: false };

    const picks = SEED_QUERIES.slice(0, 3);
    for (const q of picks) {
      try {
        const res = await searchSource(q, 5);
        const items = Array.isArray(res?.items) ? res.items : [];
        // One at a time — VPS OOMs if several ffmpeg/yt-dlp run together
        for (const c of items.slice(0, 2)) {
          try { await indexAndStore(sb, c, { waitMs: 0, timeoutMs: 20000 }); }
          catch (_) {}
        }
      } catch (e) {
        console.warn('[catalog] seed', q, e.message);
      }
    }
    return { ok: true, count: await countReady(sb), seeded: true };
  })().finally(() => {
    _seedInflight = null;
  });
  return _seedInflight;
}

function daySeed(uid, localDay) {
  let h = 0;
  const s = `${uid || 'x'}|${localDay || '1970-01-01'}`;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

function mulberry32(a) {
  return function rand() {
    let t = (a += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rand) {
  const a = (arr || []).slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function buildCatalogHomeSections(uid, localDay) {
  const sb = adminClient();
  const pool = await listReady(sb, 80, 0);

  const rand = mulberry32(daySeed(uid, localDay));
  const shuffled = shuffle(pool, rand);
  const charts = shuffled.slice(0, 20);
  const forYou = shuffle(shuffled, rand).slice(0, 20);
  const fresh = pool.slice(0, 20);

  const sections = [];
  if (charts.length) {
    sections.push({ id: 'catalogCharts', type: 'tracks', title: 'Чарт', items: charts, tracks: charts });
  }
  if (forYou.length) {
    sections.push({ id: 'catalogForYou', type: 'tracks', title: 'Для вас', items: forYou, tracks: forYou });
  }
  if (fresh.length) {
    sections.push({ id: 'catalogFresh', type: 'tracks', title: 'Новое в каталоге', items: fresh, tracks: fresh });
  }
  return {
    ok: true,
    guest: !uid,
    cached: false,
    localDay,
    coldStart: pool.length < 8,
    catalog: true,
    sections
  };
}

async function buildCatalogMood(moodId, localDay) {
  const MOOD_META = {
    mood1: { title: 'В работу', q: 'focus instrumental' },
    mood2: { title: 'Отдохнуть', q: 'chill relax' },
    mood3: { title: 'Тренировка', q: 'workout energy' },
    mood4: { title: 'Вечеринка', q: 'party dance' },
    mood5: { title: 'В дорогу', q: 'driving pop' },
    mood6: { title: 'Для души', q: 'soul rnb love' }
  };
  const meta = MOOD_META[moodId] || { title: 'Микс', q: 'music' };
  const tracks = await catalogSearch(meta.q, 40);
  return {
    id: moodId,
    title: meta.title,
    name: meta.title,
    tracks,
    localDay: localDay || null
  };
}

async function ensurePlayable(playId) {
  const sb = adminClient();
  const row = await getByPlayId(sb, playId);
  if (!row) return { ok: false, error: 'not in catalog' };

  // Already have a play URL — client can hit /play (file or live)
  if (row.source_url || row.ready) {
    // Refresh registration quickly if possible
    if (row.source_url && streamConfigured()) {
      try {
        const indexed = await indexAndStore(sb, {
          playId: row.play_id,
          source: row.source,
          sourceId: row.source_id,
          webpage: row.source_url,
          title: row.title,
          artist: row.artist,
          cover: row.cover_url,
          duration: row.duration
        }, { waitMs: 0, timeoutMs: 18000 });
        if (indexed?.streamUrl) {
          return { ok: true, url: indexed.streamUrl, track: indexed, ready: !!indexed.ready };
        }
      } catch (_) {}
    }
    const t = rowToTrack(row);
    if (t?.streamUrl) return { ok: true, url: t.streamUrl, track: t, ready: !!row.ready };
  }

  if (!row.source_url) return { ok: false, error: 'no source' };
  return { ok: false, error: 'index failed' };
}

module.exports = {
  rowToTrack,
  playUrlFor,
  catalogSearch,
  searchReady,
  listReady,
  countReady,
  ensureCatalogSeeded,
  buildCatalogHomeSections,
  buildCatalogMood,
  ensurePlayable,
  indexAndStore,
  SEED_QUERIES
};
