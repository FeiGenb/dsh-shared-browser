# dsh-shared-browser

[简体中文](https://github.com/FeiGenb/dsh-shared-browser/blob/main/README.md) · [English](https://github.com/FeiGenb/dsh-shared-browser/blob/main/README_en.md)

把 **DeepSeek Harness 桌面版**右侧栏的浏览器页签升级成一台真正的集成浏览器：地址栏、缩放、页内查找、设备仿真、
历史/收藏、网站权限、清除存储、内置 DevTools 面板，外加 **截图 / 区域截图 / 元素评论 / 控制台日志直接进聊天**，
以及 31 个让 Agent 操作**同一个页面**的 `bb_*` 工具；遇到 Cloudflare 一类人机验证时，插件会明确让 Agent 停手并交还给你。

用户看到的就是 Agent 操作的那一个页面：同一份登录态、同一份页面状态，中途可以人工登录、过人机验证、随手点。

```
用户 ─┐
      ├─► 右侧栏 Browser 页签（Electron webview，按工作区隔离）
Agent ─┘        ▲
        bb_* 工具 ─┐
                    └─ 宿主插件 /dsh-shared-browser（SSE 命令通道）─► 客户端插件（页签本体）
```

## 界面

![浏览器页签：地址栏、工具栏与网页](assets/screenshot-main.png)

![工具栏菜单：缩放、页内查找、设备仿真、历史、截图、DevTools](assets/screenshot-menu.png)

## 开箱即用

1. 打开 **插件** → 添加插件，或 `plugin_manager install_bundle target=dsh-shared-browser`。
2. 重启一次 DSH。
3. 右侧栏点 **浏览器**（或 `Ctrl+T`）。工具栏、菜单、工具都已经在位。

装好之后，右侧栏的「浏览器」页签就是本插件；停用它，页签回到 DSH 自带的浏览器页签。

## 页签里有什么

| 能力 | 入口 |
| --- | --- |
| 前进 / 后退 / 刷新 / 停止 / 地址栏 | 工具栏左侧 |
| 缩放 50%–300% | `Ctrl+=` / `Ctrl+-` / `Ctrl+0`，或菜单「放大 / 缩小 / 重置缩放」 |
| 页内查找（命中计数 + 上下循环 + 原生高亮） | `Ctrl+F` |
| 设备仿真（iPhone 14 / Pixel 7 / Galaxy S23 / iPad mini / 桌面） | 菜单「设备仿真」 |
| 历史记录 / 收藏夹 | `Ctrl+H` / `Ctrl+D`，或菜单 |
| 网站权限、清除存储、浏览器设置 | 菜单 |
| 截图到聊天 | 工具栏 ⤓ 或菜单「截图」 |
| 区域截图到聊天 | 工具栏 ▣ 或菜单「区域截图」 |
| 选取元素到聊天 / 评论元素 | 工具栏 ⌖ / ✎ |
| 控制台日志到聊天 | 菜单「控制台日志」 |
| DevTools 面板：控制台 / 元素 / 网络 / 运行 JS | `F12` 或工具栏 ⚙ |
| 在外部浏览器中打开、复制地址、新建标签页 | 菜单 |

截图、区域截图、元素评论、控制台日志都会以「引用条 + 图片/文本」的形式落在**当前会话的输入框**里，
不会替你发送；你可以改完再发，Agent 也能直接读到元素的选择器、文本与你的评论。

## 双通道：内置页签 / 你的浏览器

内置页签是 Electron 的 `<webview>`：同屏、可截图、可评论，但**会话不持久**，且 Cloudflare 一类防护会拒绝它的 UA。需要真实浏览器时，插件可以把同一地址交给本机的 Edge/Chrome：

| 场景 | 做法 |
| --- | --- |
| 明确要用真浏览器 | `bb_open { url, channel: "external" }`，或 `bb_external { action: "launch", url }` |
| 让外部通道成为默认 | `bb_settings { action: "set", channel: "external" }` |
| 遇到人机验证自动切换 | 默认开启：内置页签识别到 CF 类挑战时，自动关掉它并在外部浏览器打开同一地址（`bb_settings { action: "set", autoLaunch: false }` 可关闭） |
| 查看 / 关闭外部通道 | `bb_external { action: "status" }` / `{ action: "close" }` |

外部通道的页签 id 形如 `ext:<id>`，其余工具（`bb_snapshot` / `bb_text` / `bb_click` / `bb_screenshot` / `bb_console` …）会按 id 自动路由；侧栏会出现一个「外部浏览器」镜面页签，实时显示画面并把点击、滚轮转发回真实窗口。

设置写在 `$DSH_HOME/shared-browser/settings.json`：`channel`、`browser`（`msedge`/`chrome`）、`profileDir`、`autoLaunch`。外部浏览器使用独立 profile（默认 `$DSH_HOME/shared-browser/profiles/<browser>`），登录态可跨 DSH 重启保留。

### 人机验证（Cloudflare / DataDome）

内置页签撞上挑战页时，工具会返回 `wall: true` 和一条固定提示：**不要**尝试完成或绕过人机验证、**不要**点验证控件，而是把页面交给用户。
`autoLaunch` 打开时，插件会自动关掉内置页签并在外部浏览器窗口打开同一地址，由你亲自完成验证；外部通道使用独立的持久 profile，验证结果会留在那里。

## Agent 工具（31 个）

| 工具 | 作用 |
| --- | --- |
| `bb_status` | 连接状态、页签、计数 |
| `bb_open` / `bb_navigate` | 打开网址 / 前进后退刷新停止 |
| `bb_tabs` | 列出、切换、新建、刷新、关闭页签；每项带归属与状态 |
| `bb_tab` | 认领 / 交还页签，查看最近关闭的页签 |
| `bb_human` | 读用户在同一页签上的操作（点击、输入形状、滚动、缩放） |
| `bb_snapshot` | 可交互元素树（`e12 <button> "登录"`） |
| `bb_text` | 页面文本 |
| `bb_click` / `bb_type` / `bb_press` / `bb_wait` | 点击、输入、按键、等待 |
| `bb_eval` | 在页面里执行 JavaScript |
| `bb_screenshot` / `bb_region_screenshot` | 截图 / 区域截图（落盘并给出附件 URL） |
| `bb_console` / `bb_network` | 控制台与网络请求缓存（宿主侧） |
| `bb_comment` / `bb_comments` | 给元素写评论 / 读取、删除、清空评论 |
| `bb_find` / `bb_zoom` / `bb_emulate` | 查找、缩放、设备仿真 |
| `bb_devtools` / `bb_open_devtools_native` | 内置面板状态 / 探测外部 CDP |
| `bb_storage` / `bb_permissions` / `bb_history` | 存储、权限策略、历史 |
| `bb_add_to_chat` | 把截图 / 区域 / 元素 / 控制台日志放进输入框 |
| `bb_external` | 探测 / 启动 / 关闭本机 Edge、Chrome（CDP，真实指纹） |
| `bb_settings` | 读改默认通道、外部浏览器、profile 目录、自动切换 |
| `bb_log` | 读操作日志：按会话/时间/类别/通道筛选，附耗时统计与重复路径 |

### 页签治理（0.10.0）

同一个页面经常被多个会话同时盯上。0.10.0 把归属、复用和抢占做进内核，Agent 不需要记得加锁：

| 行为 | 说明 |
| --- | --- |
| 自动归属 | 第一次写操作（点击、输入、导航、关闭…）就把页签记在当前会话名下；读操作不抢，只刷新最近使用时间 |
| 冲突拒绝 | 别的会话持有且没闲置到可转移时，写操作返回 `code: "TAB_BUSY"`，附带 `owner`（会话、Agent 名、用途）与 `suggest`（下一步建议），模型可自行改道 |
| 复用优先 | `bb_open` 先按规范化地址找同一页签（同会话或空闲页签），命中就复用；`policy: "new"` 才强制新开 |
| 配额 + LRU | 每个会话并存页签有上限（默认 3），超了先关自己最久没用的那个；最近关闭的 20 个可由 `bb_tab { action: "history" }` 查到 |
| 人机协同 | 用户在页面上操作时该页签进入 `human` 态，Agent 写入被拒；宿主把人的操作以一条消息注入该会话（不额外消耗回合），`bb_human` 也能直接读 |
| 布局纪元 | 窗口/侧栏尺寸一变，页面坐标系就变了。`bb_snapshot` 返回 `layoutEpoch`，把它回传给 `bb_click`；对不上就明确拒绝，而不是点到隔壁元素 |

默认值都在插件详情页「页签治理」一节里可改，并有「重置为默认值」。会话结束（`agent/disposed` / `session/disposed`）自动释放它持有的页签。

### 随插件分发的使用技能（0.11.0）

`skills/dsh-shared-browser-usage/SKILL.md` 随包安装：宿主有技能注册表时，插件启动时用 `ctx.skills.register()`
把它注册成运行时技能（`bb_status` 的 `skill` 字段可确认），Agent 的技能目录里直接出现 `dsh-shared-browser-usage`，
不需要把文件拷进 `~/.dsh/skills/`；没有技能注册表的宿主自动跳过这一段。同一份文件也可以手动拷进
`~/.dsh/skills/` 当普通技能使用。

工具与 UI 共用一条通路：宿主把命令经 SSE 下发给页签，页签执行后回传结果。用户不在页签上时，
工具会明确提示“先打开 Browser 页签”。评论一旦提交，Agent 用 `bb_comments` 就能读到
选择器、`ref`、文本、矩形与你的注释；同一条记录带 `id`，传 `bb_comments { delete: id }` 删一条，
`bb_comments { clear: true }` 清空该页签的全部评论。

界面里也能删：页面上的编号标记点一下就打开「评论列表」（工具栏菜单 → 评论列表），每条右侧有「删除」，
底部「清空全部」。删掉后页面上的标记立即消失，宿主侧记录同步删除（`/report` 的
`comment-delete` / `comments-clear`），`bb_status` 的 `comments` 计数随之下降。

## 实现思路

下面这段对应 0.6.12 的代码。所有机制都走 DSH 的公开接口。

### 1. 三层边界：宿主 / 渲染层 / 页面

| 层 | 在哪 | 负责 |
| --- | --- | --- |
| 宿主插件 | DSH 主进程（`index.js`） | 注册 31 个 `bb_*` 工具、HTTP 路由、附件落盘、外部浏览器通道、命令排队与超时 |
| 客户端插件 | 渲染层（`lib/client.cjs`） | 接管右侧栏「浏览器」页签、创建 `<webview>`、页面内注入、截图、评论、自绘 DevTools |
| 页面 guest | Electron webview 里的真实网页 | 被注入一个极小 agent，负责 DOM 查询、输入事件、日志回传 |

宿主拿不到 guest 的 DOM（它在另一个进程），渲染层也拿不到宿主的路由表。所以两边用一条自有通道对接，而不是靠 CDP 或改 DSH。

### 2. 宿主 ↔ 页签：一条 SSE 下行 + 一条 POST 上行

- `GET /dsh-shared-browser/events`：`text/event-stream`，单连接，15 秒一次 `: ping` 保活（`x-accel-buffering: no` 防代理缓冲）。连上时记 `sessionId`/`version`；连接关闭或页面刷新 → `failAll('detached')`，在途命令立刻失败，不会让工具吊死。
- `POST /dsh-shared-browser/report`：页签回执，四类消息 `result` / `tabs` / `console` / `network` / `comments`。`result` 用命令 id 配对上在等结果的 Promise，默认 20 秒超时。
- 同源栅栏 `fence(req, origin)` 挡掉跨站调用；错误统一成 `BridgeError` → 400/403/500。
- 缓存都有上限并丢最旧：console 2000 条、network 600 条、comments 1000 条。所以 `bb_console` / `bb_network` 读的是**宿主缓存**，页面后来导航掉了也还在。

### 3. 接管页签：注册，而不是修改

- `sidebarRightTabs.register({ kind: 'browser', priority: 'extension' })` 以「扩展」优先级接管 DSH 自带的浏览器页签类型。
- `slots.inject('sidebar.right.pane.tab')` 注入主体，`…pane.tab.title` 注入标题按钮。
- 没有桌面桥的载体（Web 版）直接 `setFailure('no-bridge')` 让位，内置浏览器照常工作。

### 4. 一个页签 = 一个租约 + 一个 webview

- `window.dshDesktop.browser.acquire('cwd:<工作区>')` 拿租约，`document.createElement('webview')` 按 `name=<lease>`、`partition=<partition>` 建页签——**与 DSH 内置浏览器同一个分区**，所以登录态互通、`cwd:` 相同的工作区共用。
- UA 走 `effectiveUserAgent()`：把 UA 里的 Electron / DSH 字样抹成标准 Chrome 版本串，避免一上来就被 Cloudflare 判成自动化客户端。
- guest 能力逐项封装：`executeJavaScript`（注入与取值）、`setZoomFactor`（缩放）、`findInPage`/`stopFindInPage`（原生高亮与滚动）、`sendInputEvent`（鼠标/键盘/字符）、`capturePage`（3 秒超时 + `isEmpty()` 校验）、`resize`（显式给视口尺寸，因为 Electron webview 不认 CSS 缩放）。

### 5. 页面内只注入一个极小 agent

- 用 `executeJavaScript` 建立页内 agent，把 console、网络（fetch/XHR 包装）、评论、选元素等事件 `push` 回客户端；客户端再 `POST /report` 交给宿主。
- 元素定位：`snapshot()` 给可交互元素打 `data-bb-ref`（`e12` 这种），`resolve()` 同时认 ref 和 CSS 选择器，所以同一个工具既能点 ref 也能点 `#submit`。
- 点击/输入优先 `sendInputEvent`（走真实输入管线，站点的事件/焦点逻辑都会跑），只有拿不到元素时才退回 DOM 派发。

### 6. 命令路由与双通道

`run(op, args)` 按 `tabId` 前缀分流：`ext:` 开头 → `ExternalBrowser.command()`；其余 → `hub.command()` 走 SSE 到页签。

外部通道（`lib/external.mjs`）：`detectBrowsers()` 找本机 Edge/Chrome → 带 `--remote-debugging-port` + 独立 profile（`$DSH_HOME/shared-browser/profiles/<browser>`）拉起 → `/json/list` 取 `webSocketDebuggerUrl` → `PageSession` 用裸 WebSocket 说 CDP：`Runtime.evaluate`、`Page.captureScreenshot`、`Input.dispatchMouseEvent`/`KeyEvent`、`Emulation.setDeviceMetricsOverride`。侧栏镜面 `ExternalPane` 轮询 `GET /external/frame?tab=`（宿主转 PNG）并把点击/滚轮 `POST /external/input` 转发回真实窗口。

### 7. 人机验证：识别、交还，不做绕过

`CHALLENGE` 正则 + `looksLikeChallenge()`（看标题，再取正文前 600 字）判断是否撞墙；命中则 `handOff()`：启动外部浏览器、选出目标页签、`hub.command('ensure', { external: 'ext:<id>' })` 让镜面页签出现，并返回 `wall: true` 加固定 `WALL_POLICY` 文案。——插件不尝试解题。

### 8. 截图 / 区域截图 / 评论 / 日志进聊天

- `capturePage` 的 dataURL → `storeCapture()` 落盘到 `$DSH_HOME/shared-browser/attachments`，回一个 `…/attachment?path=` URL；`/attachment` 路由做了 `resolved.startsWith(dir)` 的目录穿越防护。
- 区域截图用同一个 `capturePage(rect)`；元素评论把 selector / ref / 文本 / 矩形一起回传，`bb_comments` 即可读。
- `addToComposer()` 通过 `sessions` 服务，把「引用条 + File」写进对应会话的输入框草稿——**只放进去，不替你发**。

### 9. 自绘 DevTools（因为壳把 guest 的 DevTools 关了）

打包版把 guest 的 `devTools` 置为 false，`openDevTools()` 不可用。面板由 React 自绘：控制台 / 元素 / 网络读客户端缓存，运行面板走 `executeJavaScript`。想要原生 DevTools，用 `bb_open_devtools_native` 走外部通道的 CDP。

### 10. 状态、设置与卸载

- 设置 `$DSH_HOME/shared-browser/settings.json`（`channel` / `browser` / `profileDir` / `autoLaunch`），`readSettings()` + `writeSettings()` 合并写。
- 只读诊断 `GET /dsh-shared-browser/state`；`DSH_SHARED_BROWSER_DEV=1` 时才挂 `POST /dsh-shared-browser/debug/command`（仅 loopback）。
- 卸载是彻底的：路由注册都进了 `injected.effect(...)`，插件停用即 `hub.detach()` 并反注册；样式挂在 `<style data-plugin="dsh-shared-browser">` 下，随插件一起移除。

## 会话与授权（0.7.0）

每个浏览器页签属于**打开它的那个会话**。宿主侧现在按「调用工具的会话」寻址，而不是看用户此刻停在哪个会话：

| 情况 | 行为 |
| --- | --- |
| 本会话已经开着浏览器页签 | 命令直接进这个页签 |
| 本会话没有页签，右侧栏正显示本会话 | `bb_open` 在本会话的右侧栏开一个页签后继续 |
| 本会话没有页签，右侧栏显示的是别的会话 | 不开新页签，返回明确错误并提示先在本会话打开一次浏览器页签；命令不会落到别的会话 |
| `bb_tabs { action: "list" }` | 仍然列出全部页签，每项带 `session` 字段，跨会话只读可见 |

`bb_status` 多返回一个 `session` 字段，说明这次调用属于哪个会话；工具参数里的 `tabId` 现在真的会定位到指定页签
（此前会被忽略而落到当前活动页签）。

宿主侧的 HTTP 路由（`/state`、`/events`、`/report`、`/command`、`/attachment` 等）不再只靠同源检查：
每个请求先过 DSH 连接服务的会话校验（签名 cookie 或 API 凭据），未认证返回 401，连接服务不可用时返回
503 并拒绝服务（fail-closed）。插件自己的 `Host` / `Origin` 同源检查保留为第二道防线。

升级到 0.7.0 后，如果右侧栏显示的不是发起调用的会话，`bb_open` 会直接报错而不会在别的会话里开页签——
在该会话里打开一次浏览器页签即可。

## 操作日志（0.8.1）

Agent 对浏览器的每一次操作都记录在 DSH 自己的会话日志里，插件不另写日志。`bb_log` 工具和右侧栏菜单的
「操作日志」面板把这份日志**只读地**投影成操作记录：导航、读取、输入、截图、网络、外部通道、设置。

- **筛选维度**：会话、类别、通道（内置页签 / 外部浏览器）、结果、时间窗、动作与目标搜索；默认回看 30 天。
- **统计**：按类别与工具计数、耗时 p50/p90/max、重复路径（同一动作 ≥3 次）与相邻工具序列。
- **格式**：机读 JSONL（`schema: dsb.log/1`）、表格 CSV、人读 Markdown 时间线；导出走 HTTP 下载。
- **管理**：右侧栏面板或**插件 → 共享浏览器**详情页都能改回看天数、单次解码上限、每次条数与日志源路径（指向另一个 `DSH_HOME/sessions` 即迁移），详情页还可直接清缓存与导出。
- **不留痕**：不复制、不改写 DSH 日志，不上传；关掉面板即释放内存缓存。DSH 没记录的操作不会凭空出现。

字段与实现见 [docs/operation-log.md](docs/operation-log.md)。

## 兼容性

- **只改插件自己**：只通过公开接口接管——页签类型注册（`priority: 'extension'` 接管 `kind: 'browser'`）、座位（slot）、
  `window.dshDesktop.browser` 租约桥、宿主 `webServer` 路由、`ctx.tools`。
- 只接管「浏览器」这一类页签；其它插件、其它页签类型不受影响。关闭 bundle 立即恢复内置浏览器。
- 在 Web 版（没有桌面桥的载体）里自动让位，保留内置浏览器，不会把 UI 弄坏。
- 样式统一挂在 `<style data-plugin="dsh-shared-browser">` 下，随插件卸载一起移除。

## 已知限制（来自桌面壳，不是本插件）

- 共享浏览器分区里**网站权限、下载、原生弹窗一律被拒绝**：这是 DSH 桌面壳对侧栏浏览器的固定策略。
- 打包版壳把 guest 的 `devTools` 关掉了，所以 `openDevTools()` 不可用；本插件提供**自绘的 DevTools 面板**
  （控制台 / 元素 / 网络 / 运行 JS）。想要原生 DevTools，用 `bb_open_devtools_native` 了解外部 CDP 方案。
- 分区按工作区隔离且**不持久**：重启 DSH 会丢登录态，与内置浏览器行为一致。
- 截图依赖窗口在前台：DSH 窗口被最小化或被完全遮挡时 `capturePage` 不会返回画面，插件会在约 6 秒后
  提示「截图失败：请把 DSH 窗口切到前台后重试」，而不是一直转圈。
- 尚未支持：多窗口、书签同步、下载管理、扩展。

## 环境

| 项目 | 取值 |
| --- | --- |
| 载体 | DSH **桌面版** 0.2.2-rc.5 及以上（Electron 44 / Chrome 152 上验证） |
| `engines.dsh` | `>=0.2.2-rc.5 <0.3.0` |
| 依赖 | 无（只用宿主与浏览器已有的能力） |

## 调试

- 宿主侧自带只读诊断路由 `GET /dsh-shared-browser/state`（连接状态、页签、计数）。
- 需要按名字直接跑工具时，用 `DSH_SHARED_BROWSER_DEV=1` 启动 DSH，会额外注册
  `POST /dsh-shared-browser/debug/command`（仅本机 loopback，且只在开发态存在）。
- 客户端诊断：控制台里 `window.__dshBrowserDebug`（`session()`、`probe()`、`lastMount`）。

## 许可

MIT
