# 操作日志 · 功能框架（0.8.0）

本文是 `bb_*` 操作日志的设计约定。先定框架，再写实现；字段一旦发布按 `schema: dsb.log/1` 保持兼容。

## 1. 数据来源：不独立生成日志

DSH 自己已经在每个会话的会话日志里完整记录 agent 的每一次工具调用：

```
$DSH_HOME/sessions/<workspace-key>/<sessionId>/session.v4.jsonl.zstd
```

- 文件是**多帧拼接**的 zstd 压缩 JSONL，每行一条事件；追加写、只读不改。
- 与本插件相关的事件是 `tool/call`（`{turn, step, callId, name, arguments}`）与 `tool/result`（`{turn, step, message:{toolCallId, content:[{text}], isError}, meta}`），`time` 为毫秒时间戳。
- 实测（2026-11-29）：某个跑过浏览器的会话解出 4296 条事件、`tool/call` 510 条、`tool/result` 509 条，其中 `bb_*` 4 条且全部配对成功；另一个会话 3007 条事件里只有 1 条 `bb_status`。**不同会话里 `bb_*` 的条数差异很大**，界面要能优雅处理 0 条的情况。

因此**本插件不写任何日志文件**。日志功能 = 读取上面这份既有记录 + 转换格式（人读 Markdown / 机读 JSONL / CSV）+ 聚合分析。派生数据只放内存，关闭日志界面或插件卸载即丢弃。

## 2. 默认值与上限

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 存储期限（回看窗口） | 30 天 | 视图默认只看最近 30 天；更早的记录不读、不删 |
| 单次解码上限 | 8 MiB（解码后） | 超过则按帧从新到旧截断，并在视图里标注 `truncated` |
| 单次返回条数 | 200（上限 2000） | 分页游标用 `seq` |
| 会话日志根目录 | `$DSH_HOME/sessions` | 可改（迁移 / 另一个 DSH_HOME） |
| 导出 | 不落盘 | `/log/export` 把结果作为 HTTP 响应（`Content-Disposition`）交给浏览器保存 |
| 内存缓存 | 每个文件一份，键 = 路径 + size + mtime | 关闭界面即清 |

超过 30 天的记录不自动删除——那是 DSH 的数据，插件不碰。

## 3. 区分维度

| 维度 | 取值 |
| --- | --- |
| 会话 | session id（可跨会话查看，只读） |
| 时间 | 毫秒时间戳，按天分桶 |
| 工具 | `bb_status` … `bb_open_devtools_native` 共 31 个（含 `bb_log` 自身） |
| 类别 kind | `nav`（open/navigate/tabs/find/zoom/emulate/devtools）、`read`（status/snapshot/text/eval/console/network/comments/history/permissions/storage/log/wait）、`input`（click/type/press/comment/add_to_chat）、`capture`（screenshot/region_screenshot）、`external`（external）、`admin`（settings） |
| 通道 channel | `builtin`（内置 webview 页签）/ `external`（`ext:<id>` CDP） |
| 页签 | `tab<N>` 或 `ext:<id>` |
| 目标 | URL（含域名）、选择器、坐标 |
| 结果 | `ok` / 错误码与错误文本 |
| 耗时 | `tool/call` → `tool/result` 的毫秒差 |
| 轮次 | `turn` / `step` |

## 4. 记录格式

### 4.1 机读（JSONL，导出与接口共用）

```json
{"schema":"dsb.log/1","seq":83,"ts":"2026-11-29T02:04:36.126Z","session":"session-f2709dc8","turn":1,"step":5,"tool":"bb_open","kind":"nav","channel":"builtin","tabId":"tab1","action":"open","target":"https://example.com","ok":true,"ms":214,"args":{"url":"https://example.com"},"result":{"textLen":120,"preview":"..."},"signature":"bb_open|open|example.com"}
```

字段稳定，新增只加不改；`args` 里已知敏感键（`text`、`value`、`note`、`password`）按长度截断为前 120 字符。

### 4.2 人读（Markdown 时间线）

```
09:23:31  bb_open     打开 https://example.com                ok · 214ms
09:23:32  bb_snapshot 快照 42 个元素                          ok · 88ms
```

## 5. 分析（用于优化插件与重复路径）

- `counts`：按工具 / 类别 / 通道 / 结果计数。
- `durations`：p50 / p90 / max。
- `repeats`：同一 `signature`（工具 + 动作 + 目标）在窗口内出现 ≥3 次，给出次数、首末时间与建议（合并调用 / 复用快照 / 加缓存）。
- `sequences`：相邻 2–3 个工具的常见组合，用于发现「打开→快照→点击→快照」这类固定链路。
- `summary`：一段中文人读摘要（总次数、失败、最慢、最重复）。

## 6. 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/dsh-shared-browser/log/sessions` | 可读会话列表（id、mtime、size） |
| GET | `/dsh-shared-browser/log` | 解析 + 过滤 + 分析，返回 JSON |
| GET | `/dsh-shared-browser/log/export` | 同上，`format=jsonl\|csv\|md`，作为附件下载（内存流，不落盘） |
| POST | `/dsh-shared-browser/log/cache` | `{"action":"clear"}` 清内存缓存 |
| GET/POST | `/dsh-shared-browser/log/settings` | 读/写白名单键：`logRetentionDays`、`logMaxBytes`、`logMaxEntries`、`logSessionsRoot` |

全部走 `authorize()`，无有效会话 cookie → 401；连接服务缺失 → 503。

## 7. 界面

插件右侧栏的菜单 →「操作日志」，弹出面板：

- 顶部：会话选择、时间范围、类别/通道/结果过滤、搜索框。
- 主体：时间线（默认）与统计两个标签；重复路径单独一栏。
- 底部：导出（Markdown / JSONL / CSV）、清空缓存、设置（期限、大小上限、会话根目录、迁移导入）。
- 关闭面板：清空内存缓存。
- **同一组设置也在插件详情页**（插件 → 共享浏览器，Plugin Manager 的 `plugins.bundle.config` 槽）：
  回看天数、单次解码上限、条数、日志源路径、保存、清缓存与导出，读写同一组 `/log/settings` 字段。

## 8. 不做什么

- 不上传任何日志；不发网络请求。
- 不复制、不改写 DSH 会话日志；删除行为一律没有。
- 不在没有用户操作的情况下写文件（导出需用户点击）。
- 不把日志写进插件自己的 `settings.json` 或工作区。
