// 本地存储层的回归测试：迁移、幂等、损坏保全、写失败诊断。
// 直接跑：node tests/store-migrations.test.mjs

class MemoryStorage {
  constructor() {
    this.map = new Map();
    this.failKeys = new Set();
    this.writes = new Map();
  }
  get length() { return this.map.size; }
  key(i) { return Array.from(this.map.keys())[i] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) {
    if (this.failKeys.has(key)) throw new Error('QuotaExceededError');
    this.writes.set(key, (this.writes.get(key) || 0) + 1);
    this.map.set(key, String(value));
  }
  removeItem(key) { this.map.delete(key); }
}

function assert(condition, message) {
  if (!condition) {
    console.error('FAIL: ' + message);
    process.exit(1);
  }
}

globalThis.localStorage = new MemoryStorage();
const store = await import('../src/player-js/15-store.js');

const ls = globalThis.localStorage;

// 1. 基本读写
assert(store.writeJSON('myt-x', { a: 1 }) === true, '写入应成功');
const back = store.readJSON('myt-x', null);
assert(back && back.a === 1, '读回的值应与写入一致：' + JSON.stringify(back));
assert(store.readJSON('myt-missing', 'fallback') === 'fallback', '缺键应返回兜底值');

// 2. 损坏数据：挪到 myt-broken 而不是丢弃
ls.setItem('myt-bad', '{oops');
const fallback = store.readJSON('myt-bad', []);
assert(Array.isArray(fallback) && fallback.length === 0, '坏数据应返回兜底值');
assert(ls.getItem('myt-bad') === null, '坏数据应从原键移除');
const brokenKey = Array.from(ls.map.keys()).find(key => key.startsWith('myt-broken:myt-bad:'));
assert(brokenKey, '坏数据应留下 myt-broken 备份');
assert(ls.getItem(brokenKey) === '{oops', '备份应保留原文');
const health1 = store.storageHealth();
assert(health1.backups.some(item => item.key === 'myt-bad'), '健康记录应包含受损键');
assert(health1.failures.some(item => item.op === 'parse' && item.key === 'myt-bad'), '应记录解析失败');

// 3. 写失败可诊断
const beforeFailures = store.storageHealth().failures.length;
ls.failKeys.add('myt-full');
assert(store.saveStore('myt-full', { a: 1 }) === false, '配额失败应返回 false');
assert(store.storageHealth().failures.length > beforeFailures, '写失败应进入诊断');
assert(store.storageHealth().failures.some(item => item.op === 'write' && item.key === 'myt-full'),
  '诊断里应写明失败键');
ls.failKeys.delete('myt-full');

// 4. 启动迁移：只收敛形状、写回原键、只跑一次
ls.setItem('myt-subs', JSON.stringify([{ feedUrl: 'a' }, null, 3]));
const migrated = store.migrateKnownKeys();
assert(migrated.migrated.indexOf('myt-subs') >= 0, 'myt-subs 应被迁移：' + JSON.stringify(migrated));
const subs = store.readJSON('myt-subs', []);
assert(subs.length === 1 && subs[0].feedUrl === 'a', '订阅迁移后应只剩合法条目：' + JSON.stringify(subs));
assert(store.storeVersion('myt-subs') === 2, '迁移后版本应为 2');
const writesAfterFirst = ls.writes.get('myt-subs');
store.migrateKnownKeys();
assert(ls.writes.get('myt-subs') === writesAfterFirst, '版本已就绪时不应重复写 myt-subs');

// 5. 不存在的键不被凭空创建
store.migrateKnownKeys();
assert(ls.getItem('myt-notes') === null, '从未写过的键不应被迁移创建');
assert(store.readJSON('myt-notes', {}) && Object.keys(store.readJSON('myt-notes', {})).length === 0,
  '缺键读取应返回空对象兜底');

// 6. 迁移抛错：保留原数据、不降级
store.defineStore('myt-boom', { version: 5, normalize: () => { throw new Error('boom'); } });
store.writeJSON('myt-boom', { keep: 1 });
const kept = store.loadStore('myt-boom');
assert(kept && kept.keep === 1, '迁移失败应保留原值：' + JSON.stringify(kept));
assert(store.storeVersion('myt-boom') === 0, '迁移失败不应把版本推到目标值');
assert(store.storageHealth().failures.some(item => item.op === 'migrate' && item.key === 'myt-boom'),
  '迁移失败应进入诊断');

// 7. 旧键迁移与重置
store.writeJSON('myt-old', { value: 1 });
store.migrateKey('myt-old', 'myt-new', value => ({ value: value.value + 1 }));
assert(store.readJSON('myt-new', null).value === 2, 'migrateKey 应应用 normalize');
assert(ls.getItem('myt-old') === null, 'migrateKey 应删除旧键');
store.saveStore('myt-new', { value: 3 });
store.resetStore('myt-new');
assert(ls.getItem('myt-new') === null, 'resetStore 应删除数据');
assert(ls.getItem('myt-meta:myt-new') === null, 'resetStore 应删除版本元信息');

console.log('store migrations OK');
