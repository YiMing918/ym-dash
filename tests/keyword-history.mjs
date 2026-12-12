// keyword-history.mjs — v1.2.0 关键词校验 + 90 天日聚合定向测试
// 桩 fetch：DoH 返回公网 IP，目标站按用例返回不同正文。
import assert from 'node:assert';
import { probeUrl, extractTitle } from '../functions/_lib/probe.js';
import { mergeDaily, uptimeDays, dayKey, checkSite, publicData, DAILY_CAP } from '../functions/_lib/store.js';

let target = { status: 200, body: '<html><head><title>我的博客 · 首页</title></head><body>hello</body></html>' };
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('cloudflare-dns.com')) {
    return new Response(JSON.stringify({ Answer: [{ type: 1, data: '93.184.216.34' }] }), { status: 200, headers: { 'content-type': 'application/dns-json' } });
  }
  return new Response(target.body, { status: target.status, headers: { 'content-type': 'text/html' } });
};

// 1) 手动关键词命中 → up；不命中（假活）→ down 且错误说清
let r = await probeUrl('https://example.com/', 5000, '我的博客');
assert.equal(r.up, true); assert.equal(r.title, '我的博客 · 首页');
target = { status: 200, body: '<title>Parked Domain</title>buy this domain' };
r = await probeUrl('https://example.com/', 5000, '我的博客');
assert.equal(r.up, false); assert.match(r.err, /关键词校验失败/);
// 2) 关闭校验（null）不读正文，200 即 up
r = await probeUrl('https://example.com/', 5000, null);
assert.equal(r.up, true);
// 3) 学习模式（''）带回标题
target = { status: 200, body: '<title>  站点总览 &amp; ym-dash </title>' };
r = await probeUrl('https://example.com/', 5000, '');
assert.equal(r.up, true); assert.equal(r.title, '站点总览 & ym-dash');
assert.equal(extractTitle('<TITLE>x</TITLE>'), 'x');
// 4) 4xx 不做关键词校验（401 登录页无正文仍算活，旧口径不变）
target = { status: 401, body: 'login required' };
r = await probeUrl('https://example.com/', 5000, '我的博客');
assert.equal(r.up, true); assert.equal(r.status, 401);
// 5) 5xx 仍 down
target = { status: 503, body: 'oops' };
r = await probeUrl('https://example.com/', 5000, '');
assert.equal(r.up, false);

// 6) 日聚合：同日合并、跨日分桶、90 天截断、可用率/平均延迟
const t0 = Date.UTC(2026, 11, 12, 4, 0, 0); // 北京时间 12-12 12:00
assert.equal(dayKey(t0), '2026-12-12');
let daily = [];
daily = mergeDaily(daily, { t: t0, up: true, ms: 100 });
daily = mergeDaily(daily, { t: t0 + 1800e3, up: false, ms: 300 });
daily = mergeDaily(daily, { t: t0 - 24 * 3600e3, up: true, ms: 50 });
assert.equal(daily.length, 2);
assert.deepEqual(daily[0], { d: '2026-12-12', n: 2, up: 1, ms: 400 });
const u = uptimeDays(daily, 7, t0);
assert.equal(u.pct, 66.7); assert.equal(u.avgMs, 150); assert.equal(u.n, 3);
assert.equal(uptimeDays([], 30, t0), null);
let many = [];
for (let i = 0; i < 120; i++) many = mergeDaily(many, { t: t0 - i * 24 * 3600e3, up: true, ms: 10 });
assert.equal(many.length, DAILY_CAP);

// 7) checkSite 全链：首轮学标题 → 次轮内容被换判 down；日聚合与 kw 同键落盘
const kv = new Map();
const env = { DASH_KV: {
  async get(k) { return kv.has(k) ? kv.get(k) : null; },
  async put(k, v) { kv.set(k, v); },
  async delete(k) { kv.delete(k); },
} };
const site = { id: 's1', name: '博客', url: 'https://example.com/', note: '', keyword: '' };
kv.set('sites', JSON.stringify([site]));
target = { status: 200, body: '<title>我的博客</title>正文' };
let rec = await checkSite(env, site);
assert.equal(rec.up, true); assert.equal(rec.kw, 'learn');
let histall = JSON.parse(kv.get('histall'));
assert.equal(histall.v, 2);
assert.equal(histall.kw.s1, '我的博客');
assert.equal(histall.daily.s1[0].n, 1);
target = { status: 200, body: '<title>域名停放</title>出售' };
rec = await checkSite(env, site);
assert.equal(rec.up, false); assert.equal(rec.kw, 'auto'); assert.match(rec.err, /关键词校验失败/);
histall = JSON.parse(kv.get('histall'));
assert.equal(histall.daily.s1[0].n, 2); assert.equal(histall.daily.s1[0].up, 1);
// 手动关键词优先于自动学到的
target = { status: 200, body: '<title>别的</title>含手动词' };
rec = await checkSite(env, { ...site, keyword: '手动词' });
assert.equal(rec.up, true); assert.equal(rec.kw, 'manual');
// '-' 关闭
target = { status: 200, body: 'whatever' };
rec = await checkSite(env, { ...site, keyword: '-' });
assert.equal(rec.up, true); assert.equal(rec.kw, 'off');
// publicData 带 7/30/90 与 kwAuto
const pub = await publicData(env);
assert.equal(pub.sites[0].kwAuto, '我的博客');
assert.ok(pub.sites[0].uptime90d != null && pub.sites[0].avgMs30d != null);

// 8) JSON 接口学首键标记；og:title 回退
assert.equal(extractTitle('{"sites":[],"lives":[]}'), '"sites"');
assert.equal(extractTitle('<meta property="og:title" content="OG 标题">'), 'OG 标题');
// 9) Webhook：翻转事件落盘后 POST 通知
const posts = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('https://hooks.example.com')) { posts.push(JSON.parse(opts.body)); return new Response('ok'); }
  return origFetch(url, opts);
};
kv.set('settings', JSON.stringify({ title: '站点总览', webhook: 'https://hooks.example.com/ym-dash' }));
target = { status: 503, body: 'down' };
rec = await checkSite(env, { ...site, keyword: '-' });
assert.equal(rec.up, false);
assert.equal(posts.length, 1);
assert.equal(posts[0].source, 'ym-dash');
assert.equal(posts[0].events[0].type, 'down');

console.log('keyword-history: all assertions passed');
