// down-alert.mjs — 掉线报警（v1.3.0）：GitHub Actions 每小时拉总览公开接口，
// 有站确认掉线就开/更新一条 issue 留痕，全部恢复自动留言并关闭。
// 不依赖站长填 Webhook（Webhook 功能保留、并存不冲突）。
//
// 隐私口径：issue 在公开仓，只写站点名称与脱敏后的异常原因，
// 绝不写站点网址/域名/IP（公开接口返回的 url/note/keyword 一律不用）。
// 去重口径：全仓只留一条标题为 TITLE 的 open issue，名单以 body 里的
// 机器标记（站点 id 列表，id 是随机串、不含地址信息）为准；
// 名单没变不留言、不重复开，防 issue 轰炸。
//
// 用法（watchdog 工作流调用）：
//   SITE_URL=https://dash.example.com GH_TOKEN=... node scripts/down-alert.mjs
//   --dry-run            只判定并打印将要做的动作，不写 issue
//   --simulate down|recovery|ok   合成数据干跑（强制 dry-run，不碰真站/真 issue）
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TITLE = '掉线报警：有站点异常';
const MARKER_RE = /<!-- ym-dash-down-alert v1 ids=([A-Za-z0-9_,-]*) -->/;
const STALE_MIN = 120; // 探活超 2 小时没新一轮 = 数据陈旧，不拿旧数据开/关报警（停摆另有看门狗 issue）

// 脱敏：去掉网址、域名、IP，只留人话原因。公开仓 issue 绝不出现站点地址。
export function sanitize(text, fallback = '') {
  let s = String(text ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi, '')
    .replace(/[`<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return s || fallback;
}
export const safeName = (name) => sanitize(name, '未命名站点').slice(0, 40);

// 确认掉线判定：最近一轮异常，且（上一轮也异常 = 连续两轮确认，防单轮抖动误报；
// 或这是该站唯一一条记录 = 新加站首测就异常，照常报警）。
export function confirmedDown(sites) {
  const down = [];
  for (const s of sites || []) {
    if (!s || !s.last || s.last.up !== false) continue;
    const trend = Array.isArray(s.trend) ? s.trend : [];
    const prevDown = trend.length >= 2 && trend[1] && trend[1].up === false;
    if (trend.length >= 2 && !prevDown) continue; // 只抖了一轮，先不报，下一轮仍异常再报
    down.push({
      id: String(s.id || ''),
      name: safeName(s.name),
      detail: sanitize(s.last.err, s.last.status ? `HTTP ${s.last.status}` : '连不上/超时'),
      since: s.downSince || s.last.t || null,
    });
  }
  return down.filter(d => d.id);
}

export function parseMarker(body) {
  const m = MARKER_RE.exec(String(body || ''));
  if (!m) return null;
  return m[1] ? m[1].split(',').filter(Boolean) : [];
}
// 从旧 issue 正文的名单行里回收站名（恢复留言用；只认本脚本写的格式）
export function parseNames(body) {
  const names = [];
  for (const line of String(body || '').split('\n')) {
    const m = /^- \*\*(.+?)\*\*/.exec(line.trim());
    if (m) names.push(m[1]);
  }
  return names;
}

const fmtTime = (t) => t
  ? new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
  : '未知';

export function buildBody(down, now) {
  const lines = down.map(d =>
    `- **${d.name}**：${d.detail}（异常始于 ${fmtTime(d.since)}，北京时间）`);
  return [
    '探活确认以下站点掉线（连续两轮异常才报警，单轮抖动不报）。',
    '本单由 watchdog 工作流自动维护：名单有变化才留言，全部恢复自动留言并关闭；不要手动改标题（改了去重会失效、可能重复开单）。',
    '为保护隐私，这里只写站名、不写网址；详情去总览页看。',
    '',
    ...lines,
    '',
    `最近判定：${fmtTime(now)}（北京时间），共 ${down.length} 个站异常。`,
    `<!-- ym-dash-down-alert v1 ids=${down.map(d => d.id).join(',')} -->`,
  ].join('\n');
}

// 纯判定：输入公开接口 data + 已有 open 报警 issue（{number,body} 或 null），
// 输出动作。陈旧/空数据返回 skip，绝不据此开单或关单。
export function evaluate(data, openIssue, now = Date.now()) {
  if (!data || !Array.isArray(data.sites) || !data.sites.length) {
    return { action: 'skip', reason: '站点列表为空，无法判定（看门狗停摆检查另行留痕）' };
  }
  const ageMin = data.checkedAt ? (now - data.checkedAt) / 60000 : null;
  if (ageMin == null || ageMin > STALE_MIN) {
    return { action: 'skip', reason: `探活数据陈旧（${ageMin == null ? '无检测时间' : Math.round(ageMin) + ' 分钟前'}），不拿旧数据开/关报警` };
  }
  const down = confirmedDown(data.sites);
  const downIds = down.map(d => d.id);
  const prevIds = openIssue ? (parseMarker(openIssue.body) ?? []) : null;

  if (!down.length) {
    if (!openIssue) return { action: 'none', reason: '全部正常，无报警单' };
    const names = parseNames(openIssue.body);
    return {
      action: 'close', down,
      comment: `✅ 全部恢复正常${names.length ? '（此前异常：' + names.join('、') + '）' : ''}，自动关闭本单。判定时间 ${fmtTime(now)}（北京时间）。`,
    };
  }
  if (!openIssue) return { action: 'create', down, body: buildBody(down, now) };
  const same = prevIds.length === downIds.length && downIds.every(id => prevIds.includes(id));
  if (same) return { action: 'none', reason: `仍有 ${down.length} 个站异常，名单未变，不重复留言`, down };
  const prevNames = parseNames(openIssue.body);
  const nameById = new Map(data.sites.map(s => [String(s.id), safeName(s.name)]));
  const newly = down.filter(d => !prevIds.includes(d.id)).map(d => d.name);
  const recoveredIds = prevIds.filter(id => !downIds.includes(id));
  // 恢复站名优先按 id 对现站表，站已被删则退回旧名单行（顺序对应 prevIds）
  const recovered = recoveredIds.map(id => nameById.get(id) || prevNames[prevIds.indexOf(id)] || '已删除站点');
  const parts = [];
  if (newly.length) parts.push(`🔴 新增掉线：${newly.join('、')}`);
  if (recovered.length) parts.push(`✅ 已恢复：${recovered.join('、')}`);
  return {
    action: 'update', down, body: buildBody(down, now),
    comment: `${parts.join('；')}。当前仍异常 ${down.length} 个：${down.map(d => d.name).join('、')}。判定时间 ${fmtTime(now)}（北京时间）。`,
  };
}

// ---- 以下为 CLI（工作流里跑）：拉公开接口 → 查 open 报警单 → 按判定动作 ----
function gh(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input, env: process.env });
}
function listOpenAlerts() {
  const out = gh(['issue', 'list', '--state', 'open', '--limit', '100', '--json', 'number,title,body']);
  return JSON.parse(out).filter(i => i.title === TITLE).sort((a, b) => a.number - b.number);
}

function simulate(kind, now) {
  const mk = (id, name, up) => ({
    id, name, url: 'https://should-not-appear.example.com/', note: '不应出现',
    last: { t: now - 5 * 60000, up, status: up ? 200 : 0, err: up ? '' : '连不上 https://should-not-appear.example.com/ 超时' },
    trend: [{ t: now - 5 * 60000, up }, { t: now - 35 * 60000, up }],
    downSince: up ? null : now - 35 * 60000,
  });
  if (kind === 'down') {
    return { data: { checkedAt: now - 5 * 60000, sites: [mk('sim1', '示例站甲', false), mk('sim2', '示例站乙', true)] }, open: null };
  }
  if (kind === 'recovery') {
    const body = buildBody([{ id: 'sim1', name: '示例站甲', detail: '连不上', since: now - 3600e3 }], now - 3600e3);
    return { data: { checkedAt: now - 5 * 60000, sites: [mk('sim1', '示例站甲', true)] }, open: { number: 0, body } };
  }
  return { data: { checkedAt: now - 5 * 60000, sites: [mk('sim1', '示例站甲', true)] }, open: null };
}

async function main() {
  const args = process.argv.slice(2);
  const simIdx = args.indexOf('--simulate');
  const dryRun = args.includes('--dry-run') || simIdx >= 0;
  const now = Date.now();
  let data, open = null, dupes = [];

  if (simIdx >= 0) {
    ({ data, open } = simulate(args[simIdx + 1] || 'ok', now));
    console.log(`[模拟干跑:${args[simIdx + 1] || 'ok'}] 合成数据，不碰真站、不写 issue。`);
  } else {
    const siteUrl = (process.env.SITE_URL || '').replace(/\/$/, '');
    if (!siteUrl) { console.log('未配置仓库变量 SITE_URL，跳过掉线报警（配上后每小时自动巡检）。'); return; }
    const res = await fetch(`${siteUrl}/api/public`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`总览公开接口 HTTP ${res.status}`);
    const json = await res.json();
    data = json.data;
    const alerts = listOpenAlerts();
    open = alerts[0] || null;
    dupes = alerts.slice(1);
  }

  const r = evaluate(data, open, now);
  console.log(`判定：${r.action}${r.reason ? '（' + r.reason + '）' : ''}`);
  if (r.down?.length) console.log('异常站（仅站名）：' + r.down.map(d => `${d.name}：${d.detail}`).join('；'));
  if (r.comment) console.log('留言：' + r.comment);
  if (dryRun) { console.log('[dry-run] 不写 issue。'); if (r.body) console.log('--- 将写入的正文 ---\n' + r.body); return; }

  // 并发竞态下若冒出重复单，保留最旧一条，其余留言关闭
  for (const d of dupes) {
    gh(['issue', 'close', String(d.number), '--comment', `与 #${open.number} 重复（同一报警），自动关闭，保留最旧一条。`]);
    console.log(`已关闭重复报警单 #${d.number}`);
  }
  if (r.action === 'create') {
    writeFileSync('/tmp/down-alert.md', r.body);
    console.log(gh(['issue', 'create', '--title', TITLE, '--body-file', '/tmp/down-alert.md']).trim());
  } else if (r.action === 'update') {
    writeFileSync('/tmp/down-alert.md', r.body);
    gh(['issue', 'edit', String(open.number), '--body-file', '/tmp/down-alert.md']);
    gh(['issue', 'comment', String(open.number), '--body', r.comment]);
    console.log(`已更新报警单 #${open.number}`);
  } else if (r.action === 'close') {
    gh(['issue', 'close', String(open.number), '--comment', r.comment]);
    console.log(`已关闭报警单 #${open.number}（全部恢复）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error('掉线报警执行失败：', e.message); process.exit(1); });
}
