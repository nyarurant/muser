'use strict';
// Each account's Muse picture, kept on disk when a conversation on that account reads it
// (GET /api/muse-avatar), so a window's account menu can show every account's own Muse
// instead of the one on screen (gui-protocol v8). Only the still image is kept.
const fs = require('fs');
const path = require('path');

const EXT = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif'};
const TYPE = Object.fromEntries(Object.entries(EXT).map(([t, e]) => [e, t]));
const MAX = 8 * 1024 * 1024;

function dir() { return require('./secure-store').file('avatars'); }
// Account ids come from the registry, but they also arrive in a query string: anything that
// could leave the folder is refused.
function safeId(id) { return typeof id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(id) && !/^\.+$/.test(id) ? id : null; }

const CACHE_MAX = 16;
const memCache = new Map(); // file -> {stamp, type, data, etag}
function cacheSet(file, entry) {
  if (memCache.size >= CACHE_MAX && !memCache.has(file)) memCache.delete(memCache.keys().next().value);
  memCache.set(file, entry);
}
function etagOf(st) { return 'W/"' + st.ino + '-' + st.size + '-' + st.mtimeNs + '"'; }

function find(id) {
  const ok = safeId(id); if (!ok) return null;
  for (const ext of Object.values(EXT)) {
    const f = path.join(dir(), ok + '.' + ext);
    try { const st = fs.statSync(f, {bigint: true}); if (st.isFile()) return {file: f, type: TYPE[ext], stamp: st.ino + ':' + st.size + ':' + st.mtimeNs + ':' + st.ctimeNs, etag: etagOf(st)}; } catch {}
  }
  return null;
}

function save(id, type, data) {
  const ok = safeId(id), ext = EXT[type];
  if (!ok || !ext || !data || data.length > MAX) return false;
  try {
    fs.mkdirSync(dir(), {recursive: true});
    const target = path.join(dir(), ok + '.' + ext), temp = target + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, target);
    memCache.delete(target);
    // One picture per account: a Muse that changed from PNG to WebP leaves no stale PNG behind.
    for (const other of Object.values(EXT)) if (other !== ext) { const p = path.join(dir(), ok + '.' + other); memCache.delete(p); try { fs.unlinkSync(p); } catch {} }
    return true;
  } catch { return false; }
}

async function saveAsync(id, type, data) {
  const ok = safeId(id), ext = EXT[type];
  if (!ok || !ext || !data || data.length > MAX) return false;
  try {
    const d = dir();
    await fs.promises.mkdir(d, {recursive: true});
    const target = path.join(d, ok + '.' + ext), temp = target + '.tmp-' + process.pid + '-' + Date.now();
    await fs.promises.writeFile(temp, data);
    await fs.promises.rename(temp, target);
    memCache.delete(target);
    for (const other of Object.values(EXT)) if (other !== ext) { const p = path.join(d, ok + '.' + other); memCache.delete(p); await fs.promises.unlink(p).catch(() => {}); }
    return true;
  } catch { return false; }
}

function read(id) {
  const f = find(id); if (!f) return null;
  const hit = memCache.get(f.file);
  if (hit && hit.stamp === f.stamp) return {type: hit.type, data: hit.data};
  try {
    const data = fs.readFileSync(f.file);
    if (!data.length || data.length > MAX) return null;
    const entry = {stamp: f.stamp, type: f.type, data, etag: f.etag};
    cacheSet(f.file, entry);
    return {type: f.type, data};
  } catch { return null; }
}

async function readAsync(id) {
  const ok = safeId(id); if (!ok) return null;
  const d = dir();
  for (const ext of Object.values(EXT)) {
    const f = path.join(d, ok + '.' + ext);
    let st;
    try { st = await fs.promises.stat(f, {bigint: true}); } catch { continue; }
    if (!st.isFile()) continue;
    const stamp = st.ino + ':' + st.size + ':' + st.mtimeNs + ':' + st.ctimeNs;
    const hit = memCache.get(f);
    if (hit && hit.stamp === stamp) return {type: hit.type, data: hit.data, etag: hit.etag};
    try {
      const data = await fs.promises.readFile(f);
      if (!data.length || data.length > MAX) return null;
      const entry = {stamp, type: TYPE[ext], data, etag: etagOf(st)};
      cacheSet(f, entry);
      return {type: entry.type, data: entry.data, etag: entry.etag};
    } catch { return null; }
  }
  return null;
}

module.exports = {save, saveAsync, read, readAsync, has: id => !!find(id), safeId};
