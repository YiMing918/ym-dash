# ym-dash · 维修手册（MAINTENANCE）

给维护者（包括未来的自己与接手的 AI）：数据键表、故障对照、恢复方法、双份探活逻辑的同步对照都在这里。先看这份，再动代码。

## 数据键表（Workers KV，绑定名 DASH_KV）

| 键 | 内容 | 谁写 | 备注 |
|---|---|---|---|
| `sites` | 站点数组 `[{id,name,url,note,keyword,createdAt}]` | 管理 API | `keyword` 为期望关键词（空=自动学标题，`-`=关闭校验，v1.2.0）；删站时同步保存新数组 |
| `histall` | 全部站点的最近 96 条检测 + 90 天日聚合 + 自动学到的标题关键词 `{v:2, sites:{<siteId>:[{t,up,status,ms,err,kw}]}, daily:{<siteId>:[{d,n,up,ms}]}, kw:{<siteId>:标题}}`，新在前 | API 探活 / Worker | 一轮全量探活只写 1 次（合并存储，见 store.js 的 loadHistBatch；日聚合/关键词同键同写、零增写）；删站时连带移除该站条目；旧 v1 数据无 daily/kw 字段时自动补齐 |
| `hist:<siteId>` | 旧版式历史键（同上结构的单站数组） | —（不再写入） | 只读回退：合并键里没有该站时读它衔接存量历史；删站时连带删除，可手动清理 |
| `state:<siteId>` | 当前状态 `{up, since}` | 同上 | 算掉线时长、判定状态变化生成事件；删站时连带删除 |
| `events` | 最近 100 条事件 `[{t,siteId,name,type:'down'\|'up',detail}]`，新在前 | 同上 | 删站时连带删除该站事件（deleteSiteData）；改网址不清事件，站还在、事件仍是它的历史 |
| `meta` | `{lastCheckAt}` 最近一次全量探活时间 | 同上 | 页面汇总条的「最近检测」 |
| `settings` | `{title, webhook}` 站点标题 + 掉线通知 Webhook 地址（可空，v1.2.0） | 管理 API | 缺失时默认「站点总览」；webhook 只存 KV、公开接口不回显 |
| `admin` | `{username,salt,hash,pwv,iter,ver,createdAt}` 站长账号（pwv=密码哈希版本、iter=PBKDF2 迭代数、ver=会话版本，重设账号时换新 ver 使旧会话全失效） | 初始化接口 | **删掉此键 = 回到未初始化状态**（重新初始化即重置密码）；v1.1.5 起 admin 不存在期间旧会话一律失效 |
| `session:<sha256(token)>` | `{username, exp, ver}` 会话，7 天过期（KV 侧同步设 TTL）；键名只存令牌的 SHA-256、Cookie 里仍是原文，KV 泄露时键名不能直接当令牌用（v1.1.2 起；此前 `session:<token>` 的存量会话改版后自动失效，重登一次即可） | 登录 / 初始化 | `ver` 与 admin 的一致才有效：重设站长账号后旧会话全体失效；也可批量删以前缀 `session:` 开头的键踢掉所有登录 |
| （登录失败计数，不占 KV） | 计数存进程内存（v1.1.3 起，见 auth.js 的 C-21 说明）：`{fails, lockUntil}` 按来源 IP 分开，闲置 15 分钟过期 | 登录接口 | 按 IP 分开锁：连错 5 次只锁那个 IP 15 分钟，锁不住别人；存量 `login_guard:*` 旧键不再读写、随原 TTL 自然过期 |

## 探活逻辑双份同步对照（重要）

Worker 独立部署、不能跨目录 import，探活逻辑全仓有**两份实现，必须同改**：

| 逻辑 | 站点侧 | Worker 侧 |
|---|---|---|
| 网址 SSRF 校验 `validateUrl` | `functions/_lib/probe.js` | `worker/worker.js` 内同名函数 |
| 探活 `probeUrl` | `functions/_lib/probe.js` | `worker/worker.js` 内同名函数 |
| 落库 `checkSite` / 全量 `runCheckAll` | `functions/_lib/store.js` | `worker/worker.js` 内同名函数 |
| 容量常量 | `store.js` 的 `HIST_CAP` / `EVENTS_CAP` | `worker.js` 顶部同名常量 |

改动清单口诀：搜全仓 `probeUrl` 与 `validateUrl`，命中的实现只有这两处；改完两边都过一遍 `node --check`，再跑 `node scripts/smoke.mjs`（其中场景 E 专门守 Worker 侧的 SSRF 副本）。v1.2.0 起同步面还包括关键词校验（`extractTitle`/`readBodyCapped`）、日聚合（`dayKey`/`mergeDaily`/`DAILY_CAP`）与 `checkSite` 的关键词口径，两份都要改。

网址校验两边都有，别删任何一边的：站点侧 `checkSite` 探活前先过 `validateUrl`（加站/改站时还校验过一次），Worker 侧再守一层——防的是有人绕过 API 直接往 KV 塞内网地址时 Worker 照单全收去探。重定向是手动逐跳跟随并逐跳复检的（`probeUrl` 内，最多 5 跳），不要改回 `redirect: 'follow'`，自动跟随的第二跳起没人校验。

## 看门狗与掉线报警（watchdog 工作流，v1.3.0）

每小时（cron `7 * * * *`）在 GitHub Actions 里拉仓库变量 `SITE_URL` 的 `/api/public`，两类单、都靠标题去重、恢复自动关：

| 单 | 标题 | 开单条件 | 关单条件 |
|---|---|---|---|
| 停摆 | 看门狗：总览探活异常 | 接口拉不到 / 站点列表为空 / 最近检测超 2 小时 | 巡检恢复正常 |
| 掉线 | 掉线报警：有站点异常 | 某站连续两轮异常（`scripts/down-alert.mjs` 判定；首测即异常也报，单轮抖动不报） | 全部恢复 |

- 掉线单正文带机器标记 `<!-- ym-dash-down-alert v1 ids=... -->`（站点 id 列表）作去重名单，**手动改标题或删标记会让去重失效**；名单未变不留言，变化才留言（新增/恢复点名）。
- 隐私：只写站名 + 脱敏原因，绝不写网址/域名/IP；改判定逻辑时别把 `url/note/keyword` 带进 issue。
- 数据陈旧（超 2 小时）时掉线判定直接跳过，不据旧数据开/关单。
- 手动验：Actions → watchdog → Run workflow，可勾 dry_run 或选 simulate=down/recovery/ok（合成数据、强制不写单）；真跑全绿应不开新单。
- 前提：仓库变量 `SITE_URL` 已配；没配整步跳过（日志写明），探活本身不受影响。Webhook 通知与本报警并存、互不依赖。

## 故障对照

| 现象 | 先查 | 多半是 |
|---|---|---|
| 打开页面「加载失败…KV 还没绑好」 | Pages 设置 → 绑定 | 绑定名不是 `DASH_KV`，或绑完没重新部署 |
| 检测时间一直不变、历史不增长 | Worker 的触发器与绑定 | Cron 没加（`*/30 * * * *`）、Worker 绑的 KV id 与主站不是同一个、Worker 部署失败 |
| 直接访问 Worker 地址无在岗说明 | Workers 列表 | Worker 没部署成功，或域名/路由被改 |
| 加站报「不允许内网 / 回环地址」 | 输入的网址 | 触发了 SSRF 校验；确认不是内网地址后检查是否写了 `.local` 结尾或 IP 字面量 |
| 某站一直显示异常但浏览器能打开 | 该站对机房 IP 的策略 | Cloudflare 出口被对方拦（如返回 403/412）；这是已知边界，不是本站故障 |
| 登录提示已锁定 | 进程内存里的登录失败计数（v1.1.3 起不占 KV） | 你这个 IP 连错 5 次触发 15 分钟锁定；等 15 分钟自动解除，或重新部署一次（内存清零）立即解除 |
| 改了标题不生效 | 浏览器缓存 | 标题走 API 实时读，强刷一次；还不行查 `settings` 键是否写入 |
| 可用率怪（如新站 0%/100% 跳） | 样本量 | 新站记录太少属正常，攒够一天记录再看 |

## 恢复方法

- **忘记站长密码**：Cloudflare 后台 → KV → 打开本站命名空间 → 删除 `admin` 键（可顺手删掉所有 `session:` 前缀的键）→ 打开站点，右上角回到「站长初始化」，重设账号密码即可。站点、历史、事件数据都不受影响。
- **怀疑账号被盗**：删 `admin` 重置密码 + 删全部 `session:` 键（踢掉所有已登录会话），再检查 `sites` 里有没有被加的陌生站。
- **数据写坏 / 想重开**：删 `sites`、`events`、`meta`、`histall` 与全部 `hist:`、`state:` 前缀键，等于清空监控数据（站点列表也没了，慎用）。
- **整站搬家**：KV 支持整命名空间导出/导入的第三方工具较多；最稳妥的土办法是部署好新站后，用旧站登录态调 `GET /api/sites` 拿到站点清单，在新站逐个重新添加（历史不迁移）。

## 本地自测

```bash
node --check functions/_lib/*.js functions/api/*.js worker/worker.js
node scripts/smoke.mjs   # 内存 KV + 打桩 fetch，不依赖外网；当前 35 项断言
```

改任何探活/数据结构代码后，smoke 必须全绿再部署。

## 额度备忘（免费版）

- KV 写入约 1,000 次/天（全账号共享）：一轮全量探活固定写 `histall` 1 次 + `events` 1 次（状态翻转事件整轮攒齐了合并写，不再每站一写）+ `meta` 1 次，另每个翻转站写 `state:` 1 次。当前每 30 分钟一轮 ≈ 150 次/天量级，与站数基本无关（旧版式每站一键时是 站数 × 48 × 约 1 次，已弃用）。
- KV 读取约 100,000 次/天：公开页每次打开读 sites + histall（整表 1 次）+ 每站各读一次 state（并行），个人量级无压力；被刷时先考虑给 Pages 加缓存或限流规则。
- Workers 请求（探活 Worker 本身）免费版 100,000 次/天，探活是 Cron 内部执行，主要消耗在它发出的 fetch 子请求上，个人量级无压力。
