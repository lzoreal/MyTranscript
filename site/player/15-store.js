// 本地存储层：`myt-*` 的读写、版本迁移与损坏数据保全。
//
// 约定：
// 1. 值仍然以裸 JSON 存在原键上（老模块直接读 localStorage 也不会失配）；
// 2. 版本写在 `myt-meta:<key>`，不污染业务数据；
// 3. 解析失败把原文挪到 `myt-broken:<key>:<时间戳>` 再返回兜底值，绝不静默清空；
// 4. 写失败（配额、隐私模式）记进 `storageHealth()`，设置页/插件可读取诊断。

import { registerLayer } from './00-layers.js';

const META_PREFIX = 'myt-meta:';
const BROKEN_PREFIX = 'myt-broken:';
const STORES = new Map();
const health = { reads: 0, writes: 0, failures: [], backups: [] };

function storage() {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch (e) { return null; }
}

function noteFailure(op, key, err) {
  health.failures.push({ op, key, at: Date.now(), reason: String((err && err.message) || err || 'unknown') });
  if (health.failures.length > 50) health.failures.shift();
}

function rawGet(key) {
  const ls = storage();
  if (!ls) return null;
  try { health.reads += 1; return ls.getItem(key); } catch (e) { noteFailure('read', key, e); return null; }
}

function rawSet(key, text) {
  const ls = storage();
  if (!ls) { noteFailure('write', key, new Error('localStorage 不可用')); return false; }
  try { ls.setItem(key, text); health.writes += 1; return true; }
  catch (e) { noteFailure('write', key, e); return false; }
}

function rawRemove(key) {
  const ls = storage();
  if (!ls) return false;
  try { ls.removeItem(key); return true; } catch (e) { noteFailure('remove', key, e); return false; }
}

function quarantine(key, raw, err) {
  // 原文先留证据再移除，避免每次启动都因为同一条坏数据降级。
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupKey = BROKEN_PREFIX + key + ':' + stamp;
  const saved = rawSet(backupKey, String(raw));
  if (saved) health.backups.push({ key, backupKey, at: Date.now(), size: String(raw).length });
  rawRemove(key);
  noteFailure('parse', key, err);
  return backupKey;
}

function readJSON(key, fallback) {
  const raw = rawGet(key);
  if (raw == null) return fallback;
  try {
    const value = JSON.parse(raw);
    return value == null ? fallback : value;
  } catch (err) {
    quarantine(key, raw, err);
    return fallback;
  }
}

function writeJSON(key, value) {
  try { return rawSet(key, JSON.stringify(value)); }
  catch (err) { noteFailure('write', key, err); return false; }
}

function removeKey(key) { return rawRemove(key); }

function listKeys(prefix = '') {
  const out = [];
  const ls = storage();
  if (!ls) return out;
  const p = String(prefix);
  try {
    for (let i = 0; i < ls.length; i += 1) {
      const key = ls.key(i);
      if (key && key.startsWith(p)) out.push(key);
    }
  } catch (e) { noteFailure('list', prefix, e); }
  return out;
}

function migrateKey(from, to, normalize) {
  const raw = readJSON(from, null);
  if (raw == null) {
    removeKey(to);
    return removeKey(from);
  }
  writeJSON(to, typeof normalize === 'function' ? normalize(raw) : raw);
  return removeKey(from);
}

function versionMeta(key) {
  const meta = readJSON(META_PREFIX + key, null);
  return meta && Number.isFinite(Number(meta.v)) ? Number(meta.v) : 0;
}

function writeVersion(key, version) {
  let meta = null;
  try { meta = JSON.parse(rawGet(META_PREFIX + key) || 'null'); } catch (e) { meta = null; }
  if (!meta || typeof meta !== 'object') meta = {};
  meta.v = Number(version) || 0;
  meta.at = new Date().toISOString();
  rawSet(META_PREFIX + key, JSON.stringify(meta));
}

function defineStore(key, spec = {}) {
  const version = Math.max(0, Number(spec.version) || 0);
  const entry = {
    key: String(key),
    version,
    fallback: spec.fallback === undefined ? null : spec.fallback,
    normalize: typeof spec.normalize === 'function' ? spec.normalize : null,
  };
  STORES.set(entry.key, entry);
  return entry;
}

function loadStore(key) {
  const entry = STORES.get(String(key));
  if (!entry) return readJSON(key, null);
  // 从未写过这个键：返回兜底但不落盘，避免给老用户凭空生成空键。
  const raw = rawGet(entry.key);
  if (raw == null) return entry.fallback;
  let value;
  try {
    value = JSON.parse(raw);
    if (value == null) value = entry.fallback;
  } catch (err) {
    quarantine(entry.key, raw, err);
    return entry.fallback;
  }
  const from = versionMeta(entry.key);
  if (from >= entry.version) return value;
  if (!entry.normalize) { writeVersion(entry.key, entry.version); return value; }
  try {
    const next = entry.normalize(value, from);
    if (next === null || next === undefined) return value;  // 迁移判定无效数据：保留原样
    writeJSON(entry.key, next);
    writeVersion(entry.key, entry.version);
    return next;
  } catch (err) {
    // 迁移失败不覆盖、不降级：保留原数据，下次启动可重试。
    noteFailure('migrate', entry.key, err);
    return value;
  }
}

function saveStore(key, value) {
  const ok = writeJSON(key, value);
  const entry = STORES.get(String(key));
  if (ok && entry && versionMeta(key) < entry.version) writeVersion(key, entry.version);
  return ok;
}

function resetStore(key) {
  STORES.delete(String(key));
  removeKey(META_PREFIX + key);
  return removeKey(key);
}

function storeVersion(key) { return versionMeta(key); }

function storageHealth() {
  return {
    reads: health.reads,
    writes: health.writes,
    failures: health.failures.slice(),
    backups: health.backups.slice(),
  };
}

// 启动迁移：只做形状收敛，不改语义。新增键或改结构时在这里登记版本。
function migrateKnownKeys() {
  defineStore('myt-subs', {
    version: 2,
    fallback: [],
    normalize: value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : null),
  });
  defineStore('myt-progress', {
    version: 2,
    fallback: {},
    normalize: value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const out = {};
      Object.keys(value).forEach(key => {
        const item = value[key];
        if (item && typeof item === 'object' && !Array.isArray(item)) out[key] = item;
      });
      return out;
    },
  });
  defineStore('myt-bookmarks', {
    version: 2,
    fallback: [],
    normalize: value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : null),
  });
  defineStore('myt-notes', {
    version: 2,
    fallback: {},
    normalize: value => (value && typeof value === 'object' ? value : null),
  });
  const result = { migrated: [], failed: [] };
  STORES.forEach(entry => {
    const before = versionMeta(entry.key);
    try {
      loadStore(entry.key);
      if (versionMeta(entry.key) > before) result.migrated.push(entry.key);
    } catch (err) { result.failed.push(entry.key); }
  });
  return result;
}

export {
  defineStore, loadStore, migrateKnownKeys, saveStore, storageHealth, storeVersion, resetStore,
  listKeys, migrateKey, readJSON, removeKey, writeJSON,
};
registerLayer('15-store', {
  defineStore, loadStore, migrateKnownKeys, saveStore, storageHealth, storeVersion, resetStore,
  listKeys, migrateKey, readJSON, removeKey, writeJSON,
});
