'use strict';
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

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

const sb = createClient(process.env.MRF_SUPABASE_URL, process.env.MRF_SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false }
});

(async () => {
  const a = await sb.from('catalog_tracks').select('play_id, ready, title', { count: 'exact' }).limit(8);
  console.log(JSON.stringify({
    ok: !a.error,
    error: a.error && a.error.message,
    count: a.count,
    sample: (a.data || []).map((r) => ({ title: r.title, ready: r.ready }))
  }, null, 2));
})().catch((e) => {
  console.error(String(e && e.message || e));
  process.exit(1);
});
