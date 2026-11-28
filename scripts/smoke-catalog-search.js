'use strict';
const fs = require('fs');
const path = require('path');

const envPath = path.join(__dirname, '..', '.env');
fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
  const t = line.trim();
  if (!t || t.startsWith('#') || !t.includes('=')) return;
  const i = t.indexOf('=');
  const k = t.slice(0, i).trim();
  let v = t.slice(i + 1).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  if (k && process.env[k] == null) process.env[k] = v;
});

const { catalogSearch, ensurePlayable } = require('../lib/catalog');

(async () => {
  const t0 = Date.now();
  const tracks = await catalogSearch('weeknd', 10);
  const searchMs = Date.now() - t0;
  console.log('SEARCH', JSON.stringify({
    searchMs,
    count: tracks.length,
    sample: tracks.slice(0, 5).map((t) => ({ title: t.title, artist: t.artistName, ready: t.ready }))
  }));

  const hit = tracks.find((t) => t.playId && t.sourceUrl) || tracks[0];
  if (!hit?.playId) {
    console.log('NO_HIT');
    process.exit(2);
  }
  const t1 = Date.now();
  const ens = await ensurePlayable(hit.playId);
  console.log('ENSURE', JSON.stringify({
    ensureMs: Date.now() - t1,
    ok: ens.ok,
    url: !!ens.url,
    ready: ens.ready,
    title: ens.track && ens.track.title
  }));
  if (!ens.ok) process.exit(3);
  if (searchMs > 25000) process.exit(4);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
