// down-alert.mjs — v1.3.0 掉线报警（issue）定向测试：翻转判定/去重/恢复关闭/脱敏/陈旧保护
import assert from 'node:assert';
import { evaluate, confirmedDown, sanitize, buildBody, TITLE } from '../scripts/down-alert.mjs';

const now = Date.UTC(2026, 11, 12, 6, 0, 0);
const site = (id, name, ups, err = '') => ({
  id, name, url: 'https://secret.example.com/path', note: 'secret.example.com',
  last: { t: now - 5 * 60000, up: ups[0], status: ups[0] ? 200 : 503, err },
  trend: ups.map((up, i) => ({ t: now - (5 + i * 30) * 60000, up })),
  downSince: ups[0] ? null : now - 35 * 60000,
});
const data = (sites, checkedAt = now - 5 * 60000) => ({ checkedAt, sites });

// 1) 全绿无单 → none；全绿有单 → close 且留言点名恢复
let r = evaluate(data([site('a', '博客', [true, true])]), null, now);
assert.equal(r.action, 'none');
const openBody = buildBody([{ id: 'a', name: '博客', detail: 'HTTP 503', since: now - 3600e3 }], now - 3600e3);
r = evaluate(data([site('a', '博客', [true, false])]), { number: 7, body: openBody }, now);
assert.equal(r.action, 'close'); assert.match(r.comment, /博客/); assert.match(r.comment, /全部恢复/);

// 2) 连续两轮异常 → create；单轮抖动（上轮正常）→ 不报；首测即异常（只有一条记录）→ 报
r = evaluate(data([site('a', '博客', [false, false], 'HTTP 503'), site('b', '导航', [true, true])]), null, now);
assert.equal(r.action, 'create'); assert.equal(r.down.length, 1); assert.equal(r.down[0].name, '博客');
r = evaluate(data([site('a', '博客', [false, true], '超时')]), null, now);
assert.equal(r.action, 'none');
r = evaluate(data([site('a', '博客', [false], '连不上')]), null, now);
assert.equal(r.action, 'create');

// 3) 去重：名单未变 → none 不留言；名单变化 → update，留言含新增/恢复
const open1 = { number: 7, body: buildBody([{ id: 'a', name: '博客', detail: 'x', since: now }], now) };
r = evaluate(data([site('a', '博客', [false, false])]), open1, now);
assert.equal(r.action, 'none');
r = evaluate(data([site('a', '博客', [true, false]), site('b', '导航', [false, false])]), open1, now);
assert.equal(r.action, 'update');
assert.match(r.comment, /新增掉线：导航/); assert.match(r.comment, /已恢复：博客/);
assert.match(r.body, /ids=b/);

// 4) 隐私脱敏：正文/留言绝不出现网址、域名、IP（哪怕站名/原因里带了）
r = evaluate(data([site('a', '博客 secret.example.com', [false, false],
  'fetch https://secret.example.com/x 失败 1.2.3.4:443')]), null, now);
assert.equal(r.action, 'create');
assert.doesNotMatch(r.body, /example\.com|https?:\/\/|1\.2\.3\.4/);
assert.equal(sanitize('见 https://a.b.co/x 与 10.0.0.1'), '见 与');

// 5) 陈旧/空数据保护：不据旧数据开单、也不关单
r = evaluate(data([site('a', '博客', [false, false])], now - 3 * 3600e3), null, now);
assert.equal(r.action, 'skip');
r = evaluate(data([site('a', '博客', [true, true])], now - 3 * 3600e3), open1, now);
assert.equal(r.action, 'skip');
r = evaluate({ checkedAt: now, sites: [] }, open1, now);
assert.equal(r.action, 'skip');
r = evaluate(null, null, now);
assert.equal(r.action, 'skip');

// 6) 无 last（还没测过）不算掉线；标题口径固定
assert.equal(confirmedDown([{ id: 'x', name: '新站', last: null, trend: [] }]).length, 0);
assert.equal(TITLE, '掉线报警：有站点异常');

console.log('down-alert 测试全过（全绿/恢复关单/连续两轮确认/抖动不报/去重/名单变化留言/脱敏/陈旧保护）');
