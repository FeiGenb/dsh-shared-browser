---
name: dsh-shared-browser-usage
description: 用共享浏览器的 bb_* 工具在用户看得见的页签里读网页、点按钮、填表、抓文本/控制台/网络，必要时把截图或元素评论放进对话。适用于打开页面、查资料、走内部系统、调试前端，以及需要登录态或人机验证的站点。
whenToUse: 需要真正打开一个网页并操作它（点、填、翻页、下载、截图）；需要页面上的登录态/验证码，用户就在同一个窗口里；或要判断"页面为什么坏了"（控制台、网络、选择器）。纯读公开文档时先用 web_fetch，除非需要登录或渲染。
---

# 共享浏览器使用技能

用户的右侧栏 Browser 页签就是 Agent 操作的那块页面：同一份登录态、同一份页面状态，用户可以随时伸手接。工具都以 `bb_` 开头。

## 一分钟规则

1. **先 `bb_status`**：确认 `connected`、当前 `tabs` 与 `channel`。没连上就别猜，先让用户打开 Browser 页签。
2. **打开页面用 `bb_open`**（`policy: auto` 会复用已打开的同地址页签）。需要真实指纹/持久登录时 `channel: "external"`。
3. **读页面先 `bb_snapshot`**，用返回的 `ref`（如 `e12`）点元素，比记 CSS 选择器可靠；同一页顺序操作时复用快照。
4. **点击带 `layoutEpoch`**：`bb_snapshot` 返回的 epoch 传给 `bb_click`，页面布局变了工具会拒绝而不是点错。
5. **等待用工具自己的 `waitMs`**，不要用 shell `sleep` 轮询；页面没加载完时 `bb_wait` 等选择器或文本。

## 工具地图（31 个）

| 场景 | 工具 |
| --- | --- |
| 状态/页签 | `bb_status` `bb_tabs` `bb_tab` `bb_settings` `bb_external` `bb_history` |
| 导航 | `bb_open` `bb_navigate` |
| 读取 | `bb_snapshot` `bb_text` `bb_find` `bb_eval` `bb_wait` |
| 交互 | `bb_click` `bb_type` `bb_press` `bb_zoom` `bb_emulate` |
| 采集 | `bb_console` `bb_network` `bb_screenshot` `bb_region_screenshot` |
| 交付 | `bb_add_to_chat` `bb_comment` `bb_comments` |
| 人机 | `bb_human` |
| 调试 | `bb_devtools` `bb_open_devtools_native` `bb_storage` `bb_permissions` |
| 自检 | `bb_log` |

## 常用路径

- **查一个页面**：`bb_open` → `bb_snapshot` → 需要正文再 `bb_text`（可给选择器）。
- **表单**：`bb_snapshot` 找输入框 `ref` → `bb_type`（`clear` 默认清空）→ `bb_click` 提交 → `bb_wait` 等结果文本 → `bb_text` 复核。
- **前端为什么坏了**：`bb_console`（看报错）→ `bb_network`（看失败请求/状态码）→ `bb_snapshot` 确认选择器是否还在。
- **给用户看图**：`bb_screenshot` 或 `bb_region_screenshot` 存盘，再用 `bb_add_to_chat` 放进对话；对某个元素有意见用 `bb_comment`。

## 页签治理（0.10.0 起）

- 每个会话默认最多同时占用 **3** 个页签，超出按最久未用回收自己的页签；`bb_settings` 可调。
- 工具会自动归属到当前会话；别的会话正在用的页签返回 `TAB_BUSY`，用户在操作时返回 `TAB_HUMAN`。这两种情况**不要硬抢**：等待、换页签，或按提示先 `bb_tab` 申请/让用户停手。
- 用户接管后，`bb_human` 能读到他的点击、输入、滚动（Agent 自己的动作已被过滤）。接管中的页签，先看 `bb_human` 再决定下一步。

## 人机协同

出现 Cloudflare 一类验证墙时，工具会让你停手并交还用户：**不要试图绕过、不要换 IP、不要用脚本猜答案**，把页面留给用户完成，然后再继续。

## 外部通道

`channel: "external"` 走用户本机 Edge/Chrome（CDP），有真实指纹与持久登录；页签 id 带 `ext:` 前缀。任务结束前 `bb_external action=close` 收掉通道。

## 反模式

- 不要 `taskkill`/结束 Chrome 进程来"清理"页签：外部浏览器是用户的；用 `bb_open` 的 `reuse` 或 `bb_tab close`。
- 不要只凭记忆写选择器：先 `bb_snapshot` 拿 `ref`，或用 `bb_eval` 验证。
- 不要用截图代替读文本给模型看：截图是给人看的，模型要 `bb_text`/`bb_snapshot`。
