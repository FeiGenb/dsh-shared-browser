---
name: dsh-shared-browser-dev
description: dsh-shared-browser（DSH 桌面版共享浏览器插件）的开发指南：仓库结构与进程边界、host/客户端协议、新增工具与页签操作的改法、操作日志模块、隔离实例 e2e 与截图、版本与发布流程、以及用操作日志找优化点。
whenToUse: 要 fork/克隆本仓库改功能（加 bb_* 工具、改右侧栏界面、改操作日志）、排查插件与 DSH 的交互问题、发版前本地自查、或想根据操作日志决定下一版改什么时。
---

# dsh-shared-browser 开发指南

## 1. 这个插件是什么

DSH 桌面版右侧栏里的浏览器页签（`kind: 'browser'`, `priority: 'extension'`）加一套 `bb_*` 工具，让 Agent 操作用户正在看的**同一个**页签；另有经 CDP 接管本机 Edge/Chrome 的外部通道（`ext:` 页签）。

两条边界，改代码前先记住：

- **host 侧**（Node，跑在 DSH 主进程）：`index.js` + `lib/*.mjs`。注册工具、注册 HTTP 路由、管理页签与外部浏览器；有技能注册表时顺带把 `skills/dsh-shared-browser-usage/` 注册成运行时技能。
- **客户端侧**（渲染进程）：`lib/client.cjs`。React 组件、右侧栏页签 UI、菜单、日志面板；通过 HTTP 长轮询与 host 通信。

## 2. 文件地图

| 文件 | 职责 |
|---|---|
| `index.js` | `apply(ctx)` 入口：31 个 `bb_*` 工具、`/dsh-shared-browser/*` 路由、附件、设置、操作日志与人机事件接口 |
| `lib/bridge.mjs` | `Hub`（命令队列与长轮询）、`authorize()`/`fence()`、`replyJson/replyError`、`ROUTE_BASE = '/dsh-shared-browser'` |
| `lib/external.mjs` | 外部 Edge/Chrome 通道：启动/复用、CDP 靶标、`ext:` 目标解析 |
| `lib/session-log.mjs` | 操作日志投影：多帧 zstd 解码、事件配对、统计、JSONL/CSV/Markdown |
| `lib/tab-registry.mjs` | 页签治理：地址规范化、归属/冲突/闲置转移、LRU 回收、最近关闭 |
| `lib/client.cjs` | 客户端：`Bridge` 类、页签三件套（地址栏/工具栏/内容区）、菜单与各面板、`LogPanel`、i18n 字典 |
| `skills/dsh-shared-browser-usage/SKILL.md` | 随包分发的**使用**技能：`apply()` 里 `ctx.inject(['skills'], …)` 读 frontmatter 后 `ctx.skills.register()`；同一份文件也能手动拷进 `~/.dsh/skills/` |
| `cordis.patch.yml` | bundle 补丁清单，`dsh.bundle.patch` 指向它 |
| `scripts/check.mjs` | 本地自查：语法、版本三处一致、`files[]` 存在、manifest |
| `scripts/log-test.mjs` | 操作日志自测：拿真实会话日志跑解码/统计/导出 |
| `scripts/tab-test.mjs` | 页签治理自测：16 个用例覆盖归属、冲突、转移、配额与 epoch |
| `scripts/publish-guard.mjs` | 拦住本地 `npm publish`，发布只走 CI |

## 3. 协议（host ↔ 客户端）

- 所有路由挂在 `ROUTE_BASE` 下，统一经过 `route()` → `authorize(ctx.get('connection'), req, origin)`：
  - `fence()` 只允许同源/本地；
  - `connection.requestRejection(req)` 拒绝 → 401/403；
  - 没有 connection 服务 → 503 fail-closed。
  - **必须用 `ctx.get('connection')`**，不要写 `ctx.connection`：未 `inject` 时 Cordis 的 Proxy 会抛错，503 分支就永远走不到。
- 客户端 `Bridge` 用 `POST ${ROUTE_BASE}/command` 发命令、`GET ${ROUTE_BASE}/events` 长轮询收事件；host 的 `Hub.command()` 把命令投给**目标会话**的页签（`payload.session`）。
- 页签寻址：显式 `tabId` 优先；否则按调用方会话找该会话自己的页签；`bb_tabs list` 允许跨会话只读，`activate/close/open` 只作用于本会话。会话 ID 由 `AsyncLocalStorage` 在工具执行时注入（`exec.agent.id`）。
- 客户端注册页签处理器：`bridge.setHandler(tabId, handler)` / `clearHandler(tabId, handler)`（`Map`，不是单槽），`handler.session()` 暴露当前页签所属会话。

### 页签治理（0.10.0 起）

- 归属在 `TabRegistry`：写操作第一次自动认领；读操作只刷新 `lastUsedAt`。冲突抛 `TabConflict`，
  `code` 为 `TAB_BUSY`（别人持有）、`TAB_HUMAN`（用户正在操作）、`TAB_GONE`（页签没了），并带
  `owner` 与 `suggest`；工具层把它转成 `{ ok:false, error, ... }`，不要吞成“执行失败”。
- 复用：`bb_open` 先按 `canonicalUrl`（保留 hash）找页签，`policy: auto|reuse|new`；超
  `tabMaxPerSession` 时关最久未用的页签；会话销毁（`agent/disposed`）释放它持有的页签。
- 人机协同：客户端 `window.__dsbHuman` 只记形状（点击坐标、输入长度、按键、滚动、尺寸），Agent 输入
  发送前 `markAgent()` 打标、记录器剔除；用户事件经 `/report {type:'human'}` 进 `hub.humanLog`，宿主
  `agent.inject()` 一条摘要，`bb_human` 回读。
- 布局纪元：`ResizeObserver` 变化递增 `layoutEpoch`；`bb_snapshot` 返回，`bb_click` 可回传，不一致
  或快照后 resize 过就拒绝。
- 新路由：`GET/POST /settings`（`reset:true` 删键回默认，越界 400）、`GET/POST /human`。

## 4. 加一个工具

1. `index.js` 里用 `tool(name, description, properties, execute, cardTitle)` 注册；`execute` 里调 `run(op, args, opts)`，`opts.tabId` 会透传（也接受 `args.tabId`）。
2. 客户端在 `handlers` 表里加同名 op，返回可 JSON 化的结果；需要新 UI 时加菜单项与面板。
3. 会话/授权不需要你额外处理：`tool()` 已经把 `execute` 包进会话上下文，`run()` 会带上 session。
4. 工具数量变了要同步：README 两个语言版本的工具表、`meta.description`（`locale/*.json`）、
   `skills/*/SKILL.md` 里写的数字、市场条目描述（`data/plugins/FeiGenb__dsh-shared-browser.yml`）。
5. 涉及新状态（归属、epoch、设置项）时，先改 `docs/tab-governance.md` 再改代码，避免文档落后一个版本。

## 5. 操作日志

- 数据源是 DSH 自己的会话日志 `$DSH_HOME/sessions/<workspace>/<session>/session.v4.jsonl.zstd`，**插件不另写日志**。
- 解码别用整段 `zstdDecompressSync`：它只解第一帧。`lib/session-log.mjs` 按帧魔数 `28 B5 2F FD` 逐帧试解。
- 事件：`tool/call` 有 `callId`、`arguments`（JSON 字符串）；`tool/result` 的 `data.message.toolCallId` 与之配对，`isError` 判失败。
- 契约：`decodeFrames` / `parseEvents` / `collectOperations` / `analyzeOperations` / `filterRecords` / `toJsonl` / `toCsv` / `toMarkdown` / `listSessions` / `getDecoded` / `clearCache`。
- 接口：`/log/sessions`、`/log`、`/log/export`（只读导出，`Content-Disposition`）、`/log/cache`；界面上限 300 条，导出上限 2000 条。日志参数在 `/settings`（`logRetentionDays` / `logMaxBytes` / `logMaxEntries` / `logSessionsRoot`）。
- 改这块后跑 `node scripts/log-test.mjs`，它会挑 bb_ 操作最多的真实会话并断言格式。

## 6. 本地开发与 e2e

```bash
NODE=<dsh 自带 node.exe>
"$NODE" --check index.js lib/*.mjs lib/client.cjs      # 语法
"$NODE" scripts/check.mjs                              # 版本/manifest/files
"$NODE" scripts/log-test.mjs                           # 日志投影
```

隔离实例（不碰用户在用的 DSH）：

1. `cp -a ~/.dsh/profiles <scratch>/dsh-home/profiles`；
2. 把仓库文件覆盖到 `<scratch>/dsh-home/profiles/desktop/node_modules/dsh-shared-browser/`；
3. `env -u ELECTRON_RUN_AS_NODE DSH_HOME=<scratch>/dsh-home "<安装目录>/DeepSeek Harness.exe" --user-data-dir=<scratch>/userdata`；
4. 日志里会出现 `dsh web: http://127.0.0.1:<port>/?token=…`；用 `curl -c jar "<url>"` 拿 cookie，再 `curl -b jar http://127.0.0.1:<port>/dsh-shared-browser/log` 验证鉴权与数据。
5. 截图：`showWindow`+`SetForegroundWindow`+`GetWindowRect`+`PrintWindow(flag 2)` 存 PNG；窗口别拉到 1774×1099 以上（会白屏）。
6. 截给市场用的图要**只含中性工作区名**，不要出现真实目录和账号。

## 7. 版本与发布

- 版本三处同步：`package.json`、`lib/client.cjs` 的 `const VERSION`、`README` 里的版本文案；`scripts/check.mjs` 会查。
- 发布只走 CI：push `main` → `.github/workflows/release.yml` 打 `v<version>` tag、建 Release、OIDC 发 npm、镜像 GitHub Packages。**tag 已存在则 new=false 跳过发布**，所以纯文档/assets 改动是安全的。
- 本机 `git push` 会被网络重置；改用 GitHub REST（blob→tree→commit→PATCH ref），并用 `git commit-tree` + 相同 author/committer 环境变量重建同一 sha，保持本地/远端一致。
- commit 三段式：问题 / 改动 / 影响；文档与注释只写当前版本。

## 8. 用日志决定下一版做什么

打开右侧栏菜单 → 操作日志 → 统计：

- **重复路径**（同一 signature ≥3 次）：说明某个流程该合并成一次调用或加预设。
- **相邻序列**（`bb_open → bb_snapshot → bb_click` 反复出现）：考虑给高频组合加一个快捷工具。
- **最慢 p90/max**：`bb_wait`、`bb_navigate` 的等待参数该不该调，一目了然。
- **失败记录**：`ok=false` 的目标与错误摘要，是权限、选择器还是超时问题。

先看日志再动代码，别凭感觉改。
