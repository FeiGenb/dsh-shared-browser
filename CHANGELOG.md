# 更新日志 / Changelog

## 0.11.0

插件第一次自带「怎么用」的技能，并把工具数量的口径从 30 更正为 31。

### 问题

- 仓库只有开发指南和上架指南两份技能，都不随包进入 Agent 的技能目录；用户装完插件，
  Agent 只能从工具描述里猜 `bb_*` 的用法，页签治理、人机协同这些规则要靠读源码。
- README、英文 README、开发技能、操作日志文档都把工具数写成 30。0.10 加入 `bb_tab` 与
  `bb_human` 后实际注册 31 个，数字没跟着改。

### 改动

- 新增 `skills/dsh-shared-browser-usage/SKILL.md`：一句话路由、31 个工具的分组地图、常用路径、
  页签治理与人机协同规则、反模式。`apply()` 在宿主有技能注册表时用 `ctx.inject(['skills'], …)`
  读取同一份文件并 `ctx.skills.register()`，`bb_status` 与 `/state` 的 `skill` 字段报告注册结果；
  没有注册表的宿主跳过，文件仍可手动拷进 `~/.dsh/skills/`。
- 工具数 30 → 31：`README.md`、`README_en.md`、`skills/dsh-shared-browser-dev/SKILL.md`、
  `docs/operation-log.md`（顺带把区间写成首尾工具名）。

### 影响

- 升级后需要重启 DSH 才能让新技能进入 Agent 目录；不重启时工具照常工作，只是没有该技能。
- 纯增量：不改变任何 `bb_*` 工具的行为、HTTP 路由或页签治理默认值。

## 0.10.1

修正随包分发的开发指南里仍写着 0.9 时代的事实，避免 Agent 读到旧数字。

### 问题

- `skills/dsh-shared-browser-dev/SKILL.md` 仍写“29 个 bb_* 工具”，没有 `bb_tab`、`bb_human`、
  页签归属与布局纪元；照着它排查会把 0.10 的行为当成 bug。
- 技能里没提 `/settings`、`/human` 两个新路由和 `lib/tab-registry.mjs`，文件地图落后一个版本。

### 改动

- 该技能更新为 30 个工具，补 `lib/tab-registry.mjs`、`scripts/tab-test.mjs` 两行，新增
  「页签治理（0.10.0 起）」小节（归属/冲突错误、复用与配额、人机事件、layoutEpoch、设置路由）。
- 「加一个工具」一节补第 5 条：改新状态先改 `docs/tab-governance.md`；工具数要同步 skills 与市场条目。
- 操作日志接口列表去掉已并入 `/settings` 的 `/log/settings`。

### 影响

- 只有文档与技能文本变化，宿主代码、协议与默认行为不变；升级不需要重启之外的操作。
- 已安装旧版的用户，更新后仍需重启 DSH 才会加载新的技能文件（技能在启动时读取）。

## 0.10.0

多个会话抢同一个页面时不再互相踩：页签归属、复用和抢占由内核统一处理，人机操作也分得清。

### 问题

- 同一次排查里，同一个页面被连续打开三次（两个是重复），只能靠人手动关。
- 两个会话同时操作同一页签时，后写的命令会直接把页面导航走，前一个 Agent 还在按旧地址操作，
  报错信息只有一句“执行失败”，没有“谁占着、该怎么办”。
- 用户自己点了页面、改了窗口大小，Agent 完全不知道；按旧坐标点击会点偏，且没有任何提示。

### 改动

- 新增 `lib/tab-registry.mjs`：地址规范化（保留 hash）、页签归属、冲突错误（`TAB_BUSY` /
  `TAB_HUMAN` / `TAB_GONE`，带 owner 与建议）、按最久未用回收、最近关闭列表。
- `lib/bridge.mjs` / `index.js`：写操作自动认领、读操作只刷新使用时间；`bb_open` 先复用同一地址
  （`policy: "auto" | "reuse" | "new"`），每会话页签超限时关最久未用的；新增 `bb_tab`
  （claim / release / history），`bb_tabs` 每项带归属与状态并支持 `mine` / `match` / `state` 过滤；
  会话销毁时释放它持有的页签。
- 人机协同：页面注入 `window.__dsbHuman` 记录器，只记点击位置、输入长度、按键名、滚动与尺寸，
  不记内容；Agent 的输入在发送前打标，记录器据此剔除 Agent 自己的操作；用户操作时页签进入
  `human` 态、Agent 写入被拒，宿主给该会话注入一条摘要消息（不唤醒、不额外消耗回合），
  新增只读工具 `bb_human`。
- 布局纪元：`bb_snapshot` 返回 `layoutEpoch`，`bb_click` 可回传该值；快照之后窗口或侧栏尺寸变过，
  坐标点击直接拒绝并提示重新快照，而不是点到隔壁元素。
- 插件详情页设置扩成三组（操作日志 / 页签治理 / 人机协同），每项标注默认值，新增「重置为默认值」
  （`POST /settings {reset:true}` 删除已存键值）。新增 `GET` / `POST /settings` 路由。
- 版本 0.9.0 → 0.10.0；README / README_en 补「页签治理」一节，设计文档 `docs/tab-governance.md`
  增加实现对照与三个追问的答复。

### 影响

- 行为变化：写操作第一次会替当前会话认领页签；别的会话持有且未闲置到可转移时，写操作返回
  `TAB_BUSY` 而不是硬写——需要显式换页签或等闲置转移。
- 坐标点击多了一个可选参数 `layoutEpoch`；不传时行为与旧版一致，但传了就能挡住尺寸变化造成的误点。
- 仍然不改变 DSH 会话日志、不落盘、不上传；`bb_human` 只在内存里保留最近 500 条。

## 0.9.0

元素评论可以删了：页内标记点一下打开列表，逐条删除或清空；`bb_comments` 也能删。

### 问题

- 评论一旦提交就只能读：页面上的编号标记没有点击行为，工具栏菜单没有评论列表，
  也没有删除接口，`bb_comments` 只有 list。宿主侧 `hub.comments` 只能等页签关掉才消失，
  于是「评论完删不掉、清不干净」。

### 改动

- `lib/client.cjs`：新增「评论列表」弹层（工具栏菜单 → 评论列表；点页面上的编号标记也会打开），
  每条带「删除」，底部「清空全部」；删除后重新编号并重绘标记，同时向宿主上报
  `comment-delete` / `comments-clear`。`deliverElement` 之前把没有 `id` 的 payload 存进本地列表，
  现改为存带 `id` 的记录——这正是删不掉的原因。
- 新增客户端操作 `commentDelete` / `commentClear`；`bb_comments` 增加 `delete`（按 id 删一条）
  与 `clear`（清空当前页签）两个参数，返回删除前后的数量。
- `lib/bridge.mjs`：`ingest` 支持 `comment-delete`、`comments-clear`，并新增
  `hub.removeComment(id)` / `hub.clearComments()`。
- 版本 0.8.1 → 0.9.0；README / README_en 补删除与清空的用法。

### 影响

- 只删内存里的评论记录与页内标记：不动 DSH 会话日志、不落盘、不上传。
- 向后兼容：不传 `delete` / `clear` 时 `bb_comments` 行为与之前一致；其它工具不变。

## 0.8.1

操作日志的设置搬到了插件详情页：不进浏览器页签也能改读取范围、清缓存、导出。

### 问题

- 0.8.0 的日志设置只在右侧栏菜单里，必须先打开浏览器页签才能改；插件详情页（插件 → 共享浏览器）
  看不到任何日志设置，用户按详情页找入口时找不到。

### 改动

- `lib/client.cjs`：新增 `LogSettingsPage`，注册到 Plugin Manager 的 `plugins.bundle.config` 槽
  （按包名 `dsh-shared-browser` 绑定），在插件详情页正文下渲染：回看天数、单次解码上限（MiB）、
  单次返回条数、会话日志根目录，保存、清空缓存，以及 JSONL/CSV/Markdown 导出。
- 新增 `log.detail.*` 中英文案与 `.dsb-log-settings` 样式；详情页与侧栏面板读写同一组设置
  （`/log/settings` 与 `/log/cache`），不引入第二份配置。
- `docs/operation-log.md` 的「界面」一节补充详情页入口；README / README_en 同步一句。

### 影响

- 行为兼容：不装 Plugin Manager 或槽位不存在时，侧栏面板的日志设置照旧可用。
- 不新增依赖、不新增路由、不改变日志读取逻辑；设置仍写在 `$DSH_HOME/shared-browser/settings.json`。

## 0.8.0

浏览器操作可审计：新增只读的操作日志、`bb_log` 工具与插件详情页。

### 问题

- Agent 对浏览器做了什么、哪一步慢、哪些动作在重复，只能在会话结束后翻 DSH 原始日志；
  插件里没有任何可审计、可导出的视图。
- 重复路径（同一动作反复执行）无法被识别，任务复盘只能靠回忆。

### 改动

- 新增 `lib/session-log.mjs`：把 DSH 会话日志（多帧 zstd 压缩的 JSONL）在内存里切帧解码，
  投影成操作记录并做统计；不复制、不改写、不落盘。
- `index.js`：新增 `GET /log`、`GET /log/sessions`、`GET /log/export`、`POST /log/cache`、
  `POST /log/settings` 五条路由，全部走 `authorize()`；新增第 29 个工具 `bb_log`。
- `lib/client.cjs`：菜单新增「操作日志」面板——会话/类别/通道/结果/搜索筛选，时间线与统计两个标签，
  重复路径与相邻工具序列，JSONL/CSV/Markdown 导出，设置里可改回看天数、解码上限、条数与日志源路径；
  关闭面板即释放内存缓存。
- 插件详情页：`locale/*.json` 增加 `meta.description` 操作日志说明与 `meta.detail`（`docs/DETAIL*.md`，
  单张无文字示意图 `docs/preview*.svg`）；`files` 增加 `docs/`、`assets/`、`screenshots.json`、`skills/`。
- 文档：README / README_en 增加「操作日志（0.8.0）」一节，工具数从 28 更新为 29；新增
  `docs/operation-log.md`（字段、维度、默认值、接口与明确不做的范围）。

### 影响

- 新增功能，默认开启；不新增依赖，不新增后台任务，不写新文件。
- 日志内容取决于 DSH 会话日志：DSH 没记录的操作不会出现在面板里；日志被压缩帧截断时按 8 MiB 上限读取。
- 行为升级：工具数 28 → 29；`bb_status` 返回的字段不变。

## 0.7.0

会话感知与授权加固，含一处行为升级。

### 问题

- 宿主按「当前活动页签」路由命令：会话 A 发起的工具调用会落到会话 B 的浏览器页签上；两个会话同时开着浏览器时，
  命令可能进错页面。
- 宿主的 HTTP 路由只做同源检查：同机其它进程、或伪造 `Host` / `Origin` 的页面，可以不经过 DSH 的会话认证直接调用
  `/command`、`/report` 等路由。
- 工具参数 `tabId` 只用于外部通道（`ext:`）路由，内置页签的命令仍然落到当前活动页签。

### 改动

- `lib/client.cjs`：`onCommand` 单槽改为按 `tabId` 的 `commandHandlers` 映射；`dispatch()` 按报文里的 `session`
  解析页签（显式 `tabId` 优先），页签上报带 `session`，并新增按会话记录的 `activeBySession`。
- `lib/bridge.mjs`：`Hub` 接收会话提供者，命令报文带 `session`；有会话时不再回落到全局活动页签。新增
  `authorize()`：先做插件自己的 `Host` / `Origin` 同源检查，再调用 DSH 连接服务的 `requestRejection()`；
  连接服务缺失时返回 503 并拒绝（fail-closed）。
- `index.js`：工具执行用 `AsyncLocalStorage` 携带调用会话，`bb_status` 返回 `session`；8 条 HTTP 路由改用
  `authorize(ctx.get('connection'), …)`；`run()` 把显式 `tabId` 合并进命令选项。
- 文档：README / README_en 增加「会话与授权」一节；版本升到 0.7.0。

### 影响

- 行为升级：本会话没有浏览器页签、且右侧栏显示的是别的会话时，`bb_open` 报错而不再跨会话开页签。
- 安全性：未认证的 HTTP 调用返回 401，缺少连接服务的载体返回 503；插件自身的同源检查保留为第二道防线。
- 兼容性：没有新增依赖；工具数量与名称不变（28 个），`bb_tabs` 列表每项多一个 `session` 字段，
  `bb_status` 多一个 `session` 字段。

### 升级注意

升级后请在**每个要用浏览器的会话**里各打开一次浏览器页签；只有发起调用的会话正在显示时，`bb_open` 才能新建页签。

## 0.6.13

- 上一稳定版。
