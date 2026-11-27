
import { registerLayer } from './00-layers.js';

function readJSON(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    return value == null ? fallback : value;
  } catch (e) { return fallback; }
}

function writeJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch (e) { return false; }
}

function removeKey(key) {
  try { localStorage.removeItem(key); return true; } catch (e) { return false; }
}

function listKeys(prefix = '') {
  const out = [];
  try {
    const p = String(prefix);
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(p)) out.push(key);
    }
  } catch (e) {}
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

export { listKeys, migrateKey, readJSON, removeKey, writeJSON };
registerLayer('15-store', { readJSON, writeJSON, removeKey, listKeys, migrateKey });
