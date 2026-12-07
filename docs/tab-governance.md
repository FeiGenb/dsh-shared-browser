# 多会话 / 多 Agent 页签治理与调度（设计）

> 版本：v0.10 草案　日期：2026-12-07　输入：`dsh-shared-browser-多会话页签治理-需求.md`
> 结论先说：需求里的「归属 + 复用 + 冲突拒绝 + 可观测」全部采纳；但**不把 claim/release 当作正确性前提**，也不把 TTL 当作互斥依据。改成内核在每次操作时隐式加锁、按会话生命周期释放、用打开去重和空闲回收直接消灭事故本身。

## 1. 事故复盘的真正根因

需求文档记录的事故是「同一会话里重复开了 3 个页签」。这一点很关键：

- 三个页签属于**同一个会话**，所以「谁的页签」这套租约模型对它**完全无效**——owner 一直是同一个。
- 真正的根因是 `bb_open` 不做地址规范化比对、也不复用：同一个 `tbr.hnatechnic.com:8080/#/ap/62738` 每调一次就新开一个页签。
- 第二层根因是没有回收：即使开错了，也没有任何机制把闲置页签收掉。

因此方案必须同时解决两件事：

1. **跨会话互斥**（需求文档的主线）；
2. **同会话去重与回收**（这次事故的主线）。

只做 1 会在升级后继续复现同样的三连开。

## 2. 设计原则：借用 OS 的调度思想

| OS 概念 | 这里的对应 | 解决什么 |
|---|---|---|
| 进程 / 线程 | Session / Agent（root 与 subagent 同属一棵树） | 资源归属与释放的对象 |
| 设备 / 文件描述符 | 一个页签（builtin 或 `ext:`） | 被争用的资源 |
| 系统调用 | 一次 `bb_*` 工具调用 | 唯一可插桩的边界 |
| 互斥锁 | 写操作期间的短租约 | 同一时刻只有一个写者 |
| 读写锁 | 读操作（snapshot/text/screenshot）共享 | 不打断旁观者 |
| 中断 / IRQ | 用户手动操作 | 人的优先级最高，可打断 Agent |
| 安全抢占点 | 工具调用之前（不是 DOM 操作中途） | 不做危险的中途打断 |
| 运行队列 + 老化 | 每页签 FIFO 等待队列，等待越久优先级越高 | 防饿死、防插队 |
| nice / 优先级 | 用户 > 交互 Agent > 批处理 subagent | 该让路的时候让路 |
| cgroups 配额 | 每会话活跃页签上限 | 防一个会话吃满窗口 |
| GC / LRU | 空闲页签回收、会话结束释放 | 消灭「开完就忘」 |
| errno | 结构化错误码 + 拥有者 + 建议动作 | 失败时模型能自己恢复 |

三条硬规则：

1. **短临界区**：锁只在一次命令内持有，命令结束即释放。长任务用「预留（advisory reservation）」表达意图，**不占锁**。这样没有死锁，也没有「忘了 release」。
2. **只在安全点抢占**：绝不打断正在执行的 CDP/DOM 动作；检查发生在下一个工具调用之前。
3. **单写者由内核保证，不靠 Agent 自觉**：所有 agent 操作都经过 `hub.command()` 与 `external.command()` 两个咽喉，加锁放在那里，Agent 不需要记得 claim。

## 3. 数据模型

```ts
type TabState = 'free' | 'agent' | 'human' | 'closing'

type TabRecord = {
  id: string                 // tab3 / ext:1234
  channel: 'builtin' | 'external'
  url: string                // 最近一次已知地址
  urlKey: string             // 规范化后的复用键（见 4.2）
  title: string
  loading: boolean
  visible: boolean
  state: TabState
  ownerSessionId: string | null   // 仅 agent/human 态有值
  ownerAgentName: string | null   // lead / lead/reviewer
  purpose: string | null          // 'toolbox:787:@23'
  claimedAt: number | null
  lastUsedAt: number              // 任何命令或人类事件都会刷新
  lastHumanAt: number | null
  queue: Array<{ sessionId: string; agentName: string; since: number; priority: number }>
  version: number                 // 每次写操作 +1，便于日志对齐
}
```

状态机：

```text
free ──(agent 写)──▶ agent ──(命令结束)──▶ free
                      │
                      ├──(人类输入/点击)──▶ human ──(空闲 8s)──▶ free
                      └──(会话 disposed)──▶ free

human ──(agent 写)──▶ 拒绝 TAB_HUMAN（附“用户刚在做什么”）
agent ──(他人写)────▶ 拒绝 TAB_BUSY（附 owner / purpose / 剩余排队位置）
```

关键点：

- **`state` 只有一个写者**；读操作不改变 `state`，只刷新 `lastUsedAt`。
- **没有 TTL 竞态**：owner 的失效由 `agent/disposed` / `session/disposed` 事件驱动；进程崩溃由下一次客户端上报的 tab 快照对账清理。
- **stale 不是状态**，是 owner 字段的真相：owner 会话不在了，就在对账时直接降为 `free`。

## 4. 调度策略

### 4.1 每页签命令队列

同一个页签上的命令串行执行（今天两个会话的命令可以交错命中同一个页面，这是「我正看着，页面被导航走」的直接原因）：

- 队列按 `(priority, since)` 排序：`user=0`（保留）、`interactive=1`（有会话在等结果）、`batch=2`（subagent 后台任务）。
- 老化：等待超过 2s 提升一级，超过 6s 再提升一级，避免批处理饿死。
- 单条命令超时（默认 30s）→ 出队并返回 `TAB_TIMEOUT`，不阻塞后面的人。

### 4.2 打开即去重（解决三连开）

`bb_open` 先算 `urlKey` 再查表：

```text
urlKey = scheme + host + port + path + search + hash
```

- `hash` 必须算进去：Toolbox 用 `#/ap/62738` 区分任务卡，去掉 hash 会把 737 和 787 的任务混为一谈。
- 规范化：小写 scheme/host、去掉默认端口、去掉末尾 `/`、query 参数排序。
- 匹配顺序：
  1. 本会话已有同 `urlKey` 且 `state != closing` → 直接复用（`reused:true`）；
  2. 无主（`free`）同 `urlKey` → 认领后复用；
  3. 被他人持有 → 按 `policy` 处理（默认 `new` 之外的策略见 4.4）；
  4. 都没有 → 新建。

### 4.3 配额与回收

- 每会话活跃页签上限默认 3（`bb_settings` 可调）。超过时按 **LRU 回收本会话自己的**页签，并在返回里写明「已回收 tab2（30 分钟未用）」。
- 全局回收：`free` 且不可见且 `lastUsedAt` 超过 10 分钟 → 关闭，但把 `url/title/关闭时间` 记入最近关闭列表（上限 20），`bb_open` 可提示「要恢复吗」。
- 会话 `disposed`：立即释放它持有的全部页签（不过期等待）。

### 4.4 冲突策略（`bb_open` 的 policy）

| policy | 行为 | 适用 |
|---|---|---|
| `auto`（默认） | 能复用就复用；他人持有则**新开**并在结果里说明 `reason: 'busy'` + owner | 日常 |
| `reuse` | 只复用，不复用就失败（`TAB_BUSY`） | 需要保持同一页面状态 |
| `new` | 总是新开（仍受配额约束） | 明确要并行对比 |
| `queue` | 进等待队列，最长 `waitMs` | 串行批处理 |

## 5. 接口与错误

### 5.1 工具面（尽量少加）

```text
bb_tabs({ mine?, match?, state?, limit? })
  -> { tabs: [{ id, channel, url, title, loading, visible,
                state, owner: { sessionId, agentName, purpose, claimedAt } | null,
                queueLength, lastUsedAt }] }

bb_open({ url, channel?, newTab?, policy?: 'auto'|'reuse'|'new'|'queue',
          purpose?, waitMs? })
  -> { tabId, reused: boolean, reason: 'reuse'|'new'|'busy'|'quota', owner }

bb_tab({ action: 'claim'|'release'|'wait'|'focus'|'history', tabId?, purpose?, waitMs? })
  -> 可选：长任务的“预留”，不是正确性前提
```

写操作（`bb_click/bb_type/bb_navigate/bb_eval/bb_press/bb_close`）**不加参数**：内核自动加锁，冲突返回错误。

### 5.2 错误形状（“能力不可用”必须带原因）

```json
{
  "ok": false,
  "code": "TAB_BUSY",
  "message": "页签 tab2 正被 lead/reviewer 使用（purpose=toolbox:787，已 12s）",
  "tabId": "tab2",
  "owner": { "sessionId": "session-…", "agentName": "lead/reviewer", "purpose": "toolbox:787" },
  "suggest": ["wait", "use_other_tab", "ask_user"],
  "retryAfterMs": 3000,
  "candidates": ["tab4"]
}
```

错误码表：

| code | 含义 | 建议动作 |
|---|---|---|
| `TAB_BUSY` | 他人持有写锁 | 排队 / 换页签 / 新开 |
| `TAB_HUMAN` | 用户正在操作 | 等待（附用户最近动作摘要） |
| `TAB_GONE` | 页签已关闭或刷新 | 重新 `bb_open` |
| `TAB_CHANNEL` | builtin/external 不匹配 | 按返回的 channel 重试 |
| `TAB_QUOTA` | 本会话页签已达上限 | 关闭闲置页签或调高上限 |
| `TAB_TIMEOUT` | 队列等待超时 | 稍后重试或新开 |
| `TAB_NO_CLIENT` | 前端未连接 | 让用户打开右侧栏 |

## 6. 人机协同：记录人的操作并推给 Agent

### 6.1 采集

同一份 `recorder` 脚本注入两个通道：

- builtin：客户端插件在 webview 内执行（我们本来就控制页面）。
- external：`Page.addScriptToEvaluateOnNewDocument`（CDP）注入同一份脚本，覆盖新导航。

采集事件：`pointerdown/up`、`click`、`keydown`（只记按键类别与组合键）、`input`（只记字段选择器、类型、长度，密码框跳过）、`scroll`（节流）、`navigation`、`tab-activate`、粘贴/拖拽。

### 6.2 归属：内核打标为主，日志 diff 为辅

用户提出的「比对 Agent 操作日志与浏览器记录、消除相同项」思路正确，但只做 diff 会有竞态（同一毫秒内人和 Agent 都点了同一个按钮）。改成两道：

1. **主判据（精确）**：Agent 的每次命令执行前，内核向页面写入标记 `{opId, tool, tabId, expected: ['click','navigate']}`，记录器把落在该命令窗口内、且事件类型匹配的事件标为 `agent:<opId>`。
2. **交叉校验**：命令台账（host 侧，含开始/结束时间、期望事件）与事件流做区间比对。窗口外的 agent 特征事件、窗口内的人类特征事件会被纠偏，并记一条 `attribution/ambiguous` 供事后审计。

剩下的、未被任何命令覆盖的事件 → `human`。

### 6.3 状态联动

- 人类事件命中某页签 → 若该页签是 `agent` 态，立即转 `human`，正在排队的写命令收到 `TAB_HUMAN`（不打断已在执行的那一条）。
- 人类空闲 8s → 自动回到 `free`，排队命令继续。
- 如果用户只是滚动/查看（无输入），不抢占写锁，只刷新 `lastHumanAt`。

### 6.4 推送给 Agent

DSH 提供了现成的「智能体团队协作通道」：`ctx.get('agents').get(sessionId)` 拿到活的 Agent，调用 `agent.inject({ content: [...] })`——它会以 `agent/inbox/spliced` 进入该 Agent 的**下一个 step**（`steer()` 会立即唤醒，`inject()` 不唤醒，正是我们要的「不打断、但一定看到」）。

聚合规则：

- 1.5s 内的连续事件合并成一条；单条 ≤ 400 字；
- 只推给「该页签的持有者 / 最近操作者」会话，找不到活 Agent 就跳过；
- 不可用（旧版 DSH 没有该 API）→ 降级：挂在下一个 `bb_*` 工具结果的 `humanActivity` 字段里，并提供 `bb_human` 主动拉取。

推送样例：

```text
[人机协同] 用户在 tab2 上操作了 3 次：
- 10:41:22 点击 #btn-search
- 10:41:25 输入 #kw = "ENG 1"（长度 6）
- 10:41:31 页面导航 → /search?q=ENG+1
当前 tab2 归用户所有，你对其发起写操作会返回 TAB_HUMAN，空闲 8 秒后恢复。
```

### 6.5 隐私

- 只在内存里保留最近 200 条，落盘仅进 DSH 会话日志（已有），不额外写文件、不上传。
- 密码框、`autocomplete=cc-*`、`.token` 类字段只记「有输入」，不记内容。
- 会话 id / agent 名只在本机显示。

## 7. 与需求文档的差异

| 需求项 | 处理 | 原因 |
|---|---|---|
| P0-1 `bb_tabs` 加 owner | 采纳，另加 `state/queueLength/lastUsedAt` | 观测所需 |
| P0-2 `bb_tab_claim/release` | 采纳为 `bb_tab`，但**只是可选**：第一次写操作自动归属，不靠 Agent 记得 claim | 靠 Agent 自觉一定会漏 |
| P0-3 写冲突拒绝 + force | 采纳；`force` 改为 `ask_user` 语义（需要用户确认才可强占） | 静默强占会踩用户 |
| P0-4 TTL 续租 | 采纳**闲置转移**而不是心跳续租：归属在会话生命周期内保持，`lastUsedAt` 超过 `tabTransferAfterSec` 才可被其它会话接管 | 心跳会过期、会抖动；按使用时间判断更稳 |
| P0-5 `bb_open` 复用 | 采纳并扩展为 `urlKey` 去重（含 hash） | 这是事故主轴 |
| P1-1 `mine/match` | 采纳 | 查询体验 |
| P1-2 tabs.json 持久化 | **不采纳** | 页签是客户端资源，重启后 id 无意义；只保留“最近关闭”列表 |
| P1-3 日志事件 | 采纳 | 审计 |
| P1-4 界面角标 | 采纳（P2 做） | 用户可见性 |
| P2-1 ifBusy | 采纳为 `policy` | 与去重逻辑合并 |
| P2-2 排队等待 | 采纳 | 批处理需要 |
| P2-3 读共享/写独占 | 采纳 | 旁观不打断 |

## 8. 落地阶段

### P0 内核（约 0.5–1 天）

- `lib/bridge.mjs`：`Hub.tabs` 改为 `TabRecord[]`；新增 `tabs.resolve(session, urlKey)`、`acquire(tabId, session)`、`release(tabId)`、`reap(sessionId)`；`command()` 前后加锁/解锁并校验。
- `lib/external.mjs`：`command()` 走同一套 `acquire`；`ext:` id 与 registry 对齐。
- `index.js`：`bb_open` 计算 `urlKey` 并按 4.2 复用；`bb_tabs` 输出新字段；错误转为 5.2 的结构；订阅 `agent/disposed` 释放。
- `lib/client.cjs`：tabs 上报补 `channel/visible/lastUsedAt`；不需要新 UI。

验收：同会话连续 `bb_open` 同一 URL 三次 → 只有一个页签；A 持有后 B 的 `bb_navigate` 返回 `TAB_BUSY`（含 owner）；A 关闭会话后 B 可写。

### P1 人机协同（约 1–1.5 天）

- `lib/recorder.js`（新）：页面记录器 + 脱敏 + 打标匹配。
- 客户端注入（builtin）与 CDP 注入（external）。
- host：命令台账、`human` 态、8s 空闲释放、`agent.inject` 推送（能力探测 + 降级）。
- `bb_human(action: list|clear)`。

验收：用户点击后，Agent 在下一次 step 收到一条摘要；用户操作期间 Agent 的 `bb_click` 返回 `TAB_HUMAN`；空闲 8s 后恢复。

### P2 体验（约 1 天）

- 队列 `policy:'queue'` 与 `bb_tab wait`。
- 配额、LRU 回收、最近关闭恢复。
- 页签角标 `[A3]` + hover 显示会话/用途；`/log` 增加 `claim/release/conflict/human` 事件。

## 9. 风险与对策

| 风险 | 对策 |
|---|---|
| `agent.inject` 在旧版 DSH 不存在 | 运行时能力探测 + 工具结果降级通道 |
| 记录器影响页面性能 | 全部 passive + 节流；单页事件 > 50/s 时采样 |
| 误判人类为 Agent | 打标窗口 + 交叉校验 + `ambiguous` 标记，不静默吞掉 |
| 多窗口/多客户端 | 客户端 tabs 上报带 `clientId`，registry 以最后上报为准；冲突时以命令台账为准 |
| 用户强烈反对被打断 | 人优先策略默认可关（`settings.humanPreempt=false`），关闭后只提示不抢占 |

## 10. 实现对照（0.10.0）

| 设计 | 代码 |
|---|---|
| 规范化复用键（含 hash） | `lib/tab-registry.mjs` 的 `canonicalUrl()`，`urlKey` 进页签记录 |
| 归属 / 冲突 / 转移 | `TabRegistry.acquire()`；错误统一为 `TabConflict`（`TAB_BUSY` / `TAB_HUMAN` / `TAB_GONE`），带 `owner` 与 `suggest` |
| 读不抢锁 | `READ_OPS` 走 `resolve()` 不 acquire；写操作默认 acquire |
| 配额 + LRU | `pickVictim()` + `tabMaxPerSession`；`bb_open` 超限时关闭最久未用页签 |
| 会话结束释放 | `ctx.on('agent/disposed')` / `('session/disposed')` → `releaseSession()` |
| 页面记录器 | `lib/client.cjs` 注入的 `window.__dsbHuman`（`pointerdown/keydown/input/scroll/resize/hashchange`，只记形状不记内容） |
| Agent 打标 | `Guest.markAgent()` 在 `sendInputEvent` 前打标，记录器按 1.5s 窗口把事件归给 agent |
| 推送给人机协同 | `/report` 收到 `human` 后 `agent.inject()` 一条摘要（不唤醒、不加回合）；`bb_human` 可回读 |
| 布局纪元 | `bb_snapshot` 返回 `layoutEpoch`；`bb_click` 校验 epoch 与"快照后是否 resize"，不符即拒绝 |
| 默认值可视化 | 插件详情页 `plugins.bundle.config` 槽：日志 / 页签治理 / 人机协同三组，`POST /settings {reset:true}` 删除键值恢复默认 |

### 10.1 对三个追问的答复

1. **回收=复用**：`bb_open(policy:'auto')` 先按 `urlKey` 找页签，命中就复用并在必要时导航到目标；
   只有 `policy:'new'` 才新开。关闭页签仍会进入 `recentlyClosed`（可用 `bb_tab {action:'history'}` 查），
   但回收的主路径是复用，不是靠历史记录找回来。
2. **最大化/尺寸变化**：`ResizeObserver` 监听视口与侧栏尺寸，变化即递增 `layoutEpoch`；
   `bb_snapshot` 带 epoch，坐标点击需回传同一 epoch，快照之后发生 resize 也会拒绝。
   这样"窗口被最大化导致点到隔壁元素"变成一条明确错误，而不是一次误操作。
3. **默认值**：全部集中在插件详情页，字段旁标注默认值，改完保存即写入
   `$DSH_HOME/shared-browser/settings.json`；「重置为默认值」删除这些键，代码里的默认常量立即生效。
