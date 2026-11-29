/**
 * dsh-shared-browser — Operation log projection.
 *
 * The plugin keeps no log of its own. Every agent action on the browser is
 * already written by DSH into `$DSH_HOME/sessions/<workspace>/<session>/
 * session.v4.jsonl.zstd`, a JSONL stream stored as concatenated zstd frames.
 * This module reads that file, decodes it in memory, pairs `tool/call` with
 * `tool/result`, and projects the pairs into operation records.
 *
 * Nothing here writes a file: the DSH log stays the only stored copy, and the
 * decoded text lives in a small in-memory cache that the caller clears when the
 * log panel closes.
 *
 * @module dsh-shared-browser/session-log
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** Schema tag carried by every exported JSONL record. */
export const SCHEMA = 'dsb.log/1'

/** Tool → category. Unknown `bb_*` tools count as reads. */
const KINDS = {
  bb_open: 'nav', bb_navigate: 'nav', bb_tabs: 'nav', bb_wait: 'read', bb_find: 'nav',
  bb_zoom: 'nav', bb_emulate: 'nav', bb_devtools: 'nav', bb_open_devtools_native: 'nav',
  bb_status: 'read', bb_snapshot: 'read', bb_text: 'read', bb_eval: 'read',
  bb_console: 'read', bb_network: 'read', bb_comments: 'read', bb_history: 'read',
  bb_permissions: 'read', bb_storage: 'read', bb_log: 'read',
  bb_click: 'input', bb_type: 'input', bb_press: 'input', bb_comment: 'input',
  bb_add_to_chat: 'input',
  bb_screenshot: 'capture', bb_region_screenshot: 'capture',
  bb_external: 'external',
  bb_settings: 'admin',
}

/** Record fields that are long free text; exports truncate them. */
const TEXT_LIMIT = 120

/** In-memory decode cache: path → { size, mtime, text }. */
const cache = new Map()

/** Drop every cached decode. Called when the log panel closes. */
export function clearCache() {
  cache.clear()
}

/** Cut a string to `limit` characters, appending an ellipsis when it was cut. */
const clip = (value, limit = TEXT_LIMIT) => {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/**
 * Decode every zstd frame of a session log.
 *
 * Node's `zstdDecompressSync` decodes a buffer of concatenated frames in one
 * call. If an older runtime only decodes the first frame, fall back to
 * restarting the decoder at every frame magic and keeping the frames that
 * decode cleanly; a compressed payload that starts with the magic and still
 * inflates is not a realistic false positive.
 *
 * @param {Buffer} buffer - raw file bytes.
 * @param {{ maxBytes?: number }} [options] - decode ceiling.
 * @returns {string} the JSONL text, cut at the last complete line when over the ceiling.
 */
export function decodeFrames(buffer, options = {}) {
  const limit = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 8 * 1024 * 1024
  /* The synchronous API decodes one frame per call and silently ignores the
     frames after it, so the buffer is walked frame by frame. Every frame starts
     with the zstd magic; a candidate inside a compressed payload does not
     inflate to a JSON line, which is the shape check below. */
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const parts = []
  let size = 0
  let at = buffer.indexOf(magic)
  while (at !== -1) {
    try {
      const frame = zstdDecompressSync(buffer.subarray(at))
      if (frame.length > 0 && String.fromCharCode(frame[0]) === '{') {
        parts.push(frame.toString('utf8'))
        size += frame.length
      }
    } catch {
      /* not a frame boundary */
    }
    if (size >= limit) break
    at = buffer.indexOf(magic, at + 1)
  }
  const text = parts.join('')
  if (text.length <= limit) return text
  const cut = text.lastIndexOf('\n', limit)
  return cut === -1 ? text.slice(0, limit) : text.slice(0, cut)
}

/**
 * Parse JSONL text into events, skipping blank and corrupt lines.
 * @param {string} text - decoded JSONL.
 * @returns {Array<Record<string, any>>} parsed events.
 */
export function parseEvents(text) {
  const events = []
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') events.push(parsed)
    } catch {
      /* a truncated tail line is expected on a live log */
    }
  }
  return events
}

/** Read a tool result message text out of a `tool/result` event. */
const resultText = (data) => {
  const content = data?.message?.content
  if (!Array.isArray(content)) return ''
  return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

/** Category for a tool name. */
const kindOf = (tool) => KINDS[tool] ?? (String(tool).startsWith('bb_') ? 'read' : 'admin')

/** Channel for a call, from its tab id and arguments. */
const channelOf = (tool, args, tabId) => {
  if (tool === 'bb_external' || String(tabId ?? '').startsWith('ext:')) return 'external'
  if (args?.channel === 'external') return 'external'
  return 'builtin'
}

/** Compact one argument set into the record's `action` and `target`. */
const describe = (tool, args) => {
  const action = typeof args?.action === 'string' && args.action !== ''
    ? args.action
    : tool.replace(/^bb_/, '')
  const target = args?.url ?? args?.href ?? args?.q ?? args?.selector ?? args?.ref ?? args?.tabId ?? args?.tab ?? ''
  return { action, target: typeof target === 'string' ? target : '' }
}

/** Group similar targets so "the same action" can be counted. */
const signatureOf = (tool, action, target) => {
  let key = String(target ?? '')
  if (/^https?:/iu.test(key)) {
    try {
      const url = new URL(key)
      key = `${url.host}${url.pathname}`
    } catch {
      /* keep the raw text */
    }
  }
  key = key.replace(/#\d+/gu, '#n').replace(/\b\d{3,}\b/gu, '#')
  return `${tool}:${action}:${clip(key, 80)}`
}

/**
 * Pair `tool/call` and `tool/result` events into operation records.
 * @param {Array<Record<string, any>>} events - parsed session events.
 * @param {{ session?: string, tools?: string[] }} [options] - session id and an optional tool allow-list.
 * @returns {Array<Record<string, any>>} operation records, oldest first.
 */
export function collectOperations(events, options = {}) {
  const allow = Array.isArray(options.tools) && options.tools.length > 0 ? new Set(options.tools) : null
  const pending = new Map()
  const records = []
  for (const event of events) {
    if (event?.type === 'tool/call') {
      const data = event.data ?? {}
      const tool = String(data.name ?? '')
      if (!tool.startsWith('bb_')) continue
      if (allow !== null && !allow.has(tool)) continue
      let args = {}
      try {
        args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : (data.arguments ?? {})
      } catch {
        args = {}
      }
      pending.set(data.callId, { event, data, tool, args })
      continue
    }
    if (event?.type !== 'tool/result') continue
    const data = event.data ?? {}
    const callId = data.message?.toolCallId ?? data.callId
    const call = pending.get(callId)
    if (call === undefined) continue
    pending.delete(callId)
    const { action, target } = describe(call.tool, call.args)
    const tabId = String(call.args?.tabId ?? call.args?.tab ?? '')
    const ms = Number.isFinite(event.time) && Number.isFinite(call.event.time) ? event.time - call.event.time : undefined
    records.push({
      seq: call.event.seq ?? records.length,
      ts: new Date(call.event.time).toISOString(),
      session: String(options.session ?? ''),
      turn: call.data.turn ?? '',
      step: call.data.step ?? '',
      tool: call.tool,
      kind: kindOf(call.tool),
      channel: channelOf(call.tool, call.args, tabId),
      tabId,
      action,
      target: clip(target, 200),
      ok: data.message?.isError !== true,
      ms,
      args: clip(JSON.stringify(call.args ?? {}), 300),
      result: clip(resultText(data), 300),
      signature: signatureOf(call.tool, action, target),
    })
  }
  return records
}

/** Percentile of a sorted numeric array. */
const percentile = (sorted, ratio) => {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)))
  return sorted[index]
}

/**
 * Statistics over a record set: counts, durations, repeated paths and the most
 * common adjacent tool pairs.
 * @param {Array<Record<string, any>>} records - operation records.
 * @returns {Record<string, any>} analysis object.
 */
export function analyzeOperations(records) {
  const byKind = {}
  const byTool = {}
  const byChannel = {}
  let ok = 0
  let fail = 0
  const durations = []
  const signatures = new Map()
  const pairs = new Map()
  for (const record of records) {
    byKind[record.kind] = (byKind[record.kind] ?? 0) + 1
    byTool[record.tool] = (byTool[record.tool] ?? 0) + 1
    byChannel[record.channel] = (byChannel[record.channel] ?? 0) + 1
    if (record.ok === false) fail += 1
    else ok += 1
    if (Number.isFinite(record.ms)) durations.push(record.ms)
    const seen = signatures.get(record.signature) ?? { signature: record.signature, tool: record.tool, target: record.target, count: 0, ok: 0 }
    seen.count += 1
    if (record.ok !== false) seen.ok += 1
    signatures.set(record.signature, seen)
  }
  for (let index = 1; index < records.length; index += 1) {
    const key = `${records[index - 1].tool} → ${records[index].tool}`
    pairs.set(key, (pairs.get(key) ?? 0) + 1)
  }
  durations.sort((a, b) => a - b)
  const repeats = [...signatures.values()]
    .filter(entry => entry.count >= 3)
    .sort((a, b) => b.count - a.count)
    .slice(0, 20)
    .map(entry => ({
      ...entry,
      action: entry.signature.split(':')[1] ?? '',
      firstTs: undefined,
      lastTs: undefined,
      hint: `${entry.tool} 的同一动作重复 ${entry.count} 次：先 bb_snapshot 定位再批量执行，或把重复步骤合并成一个工具调用。`,
    }))
  const sequences = [...pairs.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([key, count]) => ({ tools: key.split(' → '), pattern: key.split(' → '), count }))
  const slowest = [...records].filter(record => Number.isFinite(record.ms)).sort((a, b) => b.ms - a.ms)[0]
  return {
    counts: { byKind, byTool, byChannel, ok, fail, byOk: { ok, fail } },
    durations: {
      p50: percentile(durations, 0.5),
      p90: percentile(durations, 0.9),
      max: durations.length === 0 ? 0 : durations[durations.length - 1],
    },
    repeats,
    sequences,
    slowest: slowest === undefined ? null : { tool: slowest.tool, action: slowest.action, target: slowest.target, ms: slowest.ms, ts: slowest.ts },
    summary: `${records.length} 条操作 · 成功 ${ok} · 失败 ${fail} · p50 ${Math.round(percentile(durations, 0.5))}ms · 重复路径 ${repeats.length} 组`,
  }
}

/**
 * Filter records by time window, category, channel, result and free text.
 * @param {Array<Record<string, any>>} records - operation records.
 * @param {Record<string, any>} filters - `from`, `to`, `kind`, `channel`, `ok`, `q`.
 * @returns {Array<Record<string, any>>} matching records.
 */
export function filterRecords(records, filters = {}) {
  const from = typeof filters.from === 'string' && filters.from !== '' ? Date.parse(filters.from) : Number.NaN
  const to = typeof filters.to === 'string' && filters.to !== '' ? Date.parse(filters.to) : Number.NaN
  const q = typeof filters.q === 'string' ? filters.q.trim().toLowerCase() : ''
  const ok = filters.ok === undefined || filters.ok === null || filters.ok === '' ? undefined : filters.ok === true || filters.ok === 'true' || filters.ok === '1'
  const kinds = Array.isArray(filters.kinds) ? filters.kinds : []
  const channels = Array.isArray(filters.channels) ? filters.channels : []
  return records.filter((record) => {
    const time = Date.parse(record.ts)
    if (Number.isFinite(from) && time < from) return false
    if (Number.isFinite(to) && time > to) return false
    if (typeof filters.kind === 'string' && filters.kind !== '' && record.kind !== filters.kind) return false
    if (kinds.length > 0 && !kinds.includes(record.kind)) return false
    if (typeof filters.channel === 'string' && filters.channel !== '' && record.channel !== filters.channel) return false
    if (channels.length > 0 && !channels.includes(record.channel)) return false
    if (ok !== undefined && (record.ok === true) !== ok) return false
    if (q !== '' && !`${record.action} ${record.target} ${record.tool} ${record.tabId}`.toLowerCase().includes(q)) return false
    return true
  })
}

/**
 * List every session log under a sessions root.
 * @param {string} root - usually `$DSH_HOME/sessions`.
 * @returns {Promise<Array<Record<string, any>>>} newest first.
 */
export async function listSessions(root) {
  const entries = []
  let workspaces = []
  try {
    workspaces = await readdir(root, { withFileTypes: true })
  } catch {
    return entries
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    let sessions = []
    try {
      sessions = await readdir(join(root, workspace.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const path = join(root, workspace.name, session.name, 'session.v4.jsonl.zstd')
      try {
        const info = await stat(path)
        entries.push({ session: session.name, path, size: info.size, mtime: info.mtime.toISOString(), workspace: workspace.name })
      } catch {
        /* a session without a log is not interesting */
      }
    }
  }
  return entries.sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
}

/**
 * Read and decode one session log, reusing the in-memory cache when the file
 * has not changed. The cache key is path + size + mtime.
 * @param {string} path - absolute log path.
 * @param {{ maxBytes?: number }} [options] - decode ceiling.
 * @returns {Promise<string>} decoded JSONL text.
 */
export async function getDecoded(path, options = {}) {
  const info = await stat(path)
  const cached = cache.get(path)
  if (cached !== undefined && cached.size === info.size && cached.mtime === info.mtimeMs) return cached.text
  const buffer = await readFile(path)
  const text = decodeFrames(buffer, options)
  cache.set(path, { size: info.size, mtime: info.mtimeMs, text })
  return text
}

/** Field order of the exported CSV. */
const CSV_COLUMNS = ['seq', 'ts', 'session', 'turn', 'step', 'tool', 'kind', 'channel', 'tabId', 'action', 'target', 'ok', 'ms', 'args', 'result', 'signature']

/** One CSV cell, quoted when needed. */
const cell = (value) => {
  const text = value === undefined || value === null ? '' : String(value)
  return /[",\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text
}

/**
 * Machine-readable export: one JSON object per line, each carrying the schema.
 * @param {Array<Record<string, any>>} records - operation records.
 * @returns {string} JSONL text.
 */
export function toJsonl(records) {
  return records.map(record => JSON.stringify({ schema: SCHEMA, ...record })).join('\n') + (records.length === 0 ? '' : '\n')
}

/**
 * Spreadsheet export: a header row and one row per record.
 * @param {Array<Record<string, any>>} records - operation records.
 * @returns {string} CSV text.
 */
export function toCsv(records) {
  const lines = [CSV_COLUMNS.join(',')]
  for (const record of records) lines.push(CSV_COLUMNS.map(column => cell(record[column])).join(','))
  return `${lines.join('\n')}\n`
}

/** Local `HH:MM:SS` clock of a record. */
const clock = (ts) => {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return String(ts ?? '')
  const pad = value => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Human-readable export: a Markdown timeline plus the repeat summary.
 * @param {Array<Record<string, any>>} records - operation records.
 * @returns {string} Markdown text.
 */
export function toMarkdown(records) {
  const analysis = analyzeOperations(records)
  const lines = [
    '# 操作日志 / Operation log',
    '',
    `- 记录 / records: ${records.length}`,
    `- 成功 / ok: ${analysis.counts.ok} · 失败 / failed: ${analysis.counts.fail}`,
    `- 耗时 / duration: p50 ${Math.round(analysis.durations.p50)}ms · p90 ${Math.round(analysis.durations.p90)}ms · max ${Math.round(analysis.durations.max)}ms`,
    '',
    '| 时间 | 工具 | 类别 | 动作 | 目标 | 结果 | 耗时 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const record of records) {
    lines.push(`| ${clock(record.ts)} | \`${record.tool}\` | ${record.kind} | ${record.action} | ${record.target.replace(/\|/gu, '\\|')} | ${record.ok === false ? 'fail' : 'ok'} | ${Number.isFinite(record.ms) ? `${Math.round(record.ms)}ms` : ''} |`)
  }
  if (analysis.repeats.length > 0) {
    lines.push('', '## 重复路径 / Repeated paths', '')
    for (const entry of analysis.repeats) lines.push(`- ×${entry.count} \`${entry.tool}\` ${entry.target}`)
  }
  return `${lines.join('\n')}\n`
}
