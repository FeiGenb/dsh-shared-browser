/**
 * dsh-shared-browser — one browser, shared by the user and the agent.
 *
 * Two halves, one product:
 *
 * - **Client half** (`lib/client.cjs`) takes over DSH's own Browser tab through
 *   the public `sidebarRightTabs` registry (`priority: 'extension'`, same
 *   `kind: 'browser'`), then draws the full desktop-browser chrome around the
 *   Electron `<webview>` the shell already owns: back/forward/reload, zoom,
 *   find-in-page, device emulation, history, bookmarks, permissions, storage
 *   clearing, screenshots, region screenshots, element picking, element
 *   comments, a DevTools panel, and the context menu the product menu shows.
 *
 * - **Host half** (this file) exposes the same browser to the agent as tools,
 *   relays commands over an authenticated SSE/POST bridge, and owns everything
 *   that must survive a tab: the console log, the network log, element
 *   comments, and screenshots written to disk.
 *
 * Because the tab type is a registration and the bridge is a route pair, the
 * bundle needs no edit to DSH: unloading it restores the stock browser.
 * @module dsh-shared-browser
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { Hub, BridgeError, ROUTE_BASE, authorize, readJson, replyError, replyJson } from './lib/bridge.mjs'
import { TabConflict, canonicalUrl } from './lib/tab-registry.mjs'
import { ExternalBrowser, detectBrowsers, profileRoot } from './lib/external.mjs'
import * as sessionLog from './lib/session-log.mjs'

export const name = 'dsh-shared-browser'
export const inject = ['tools']

const VERSION = createRequire(import.meta.url)('./package.json').version
const ATTACHMENT_PREFIX = `${ROUTE_BASE}/attachment?path=`

/** Name of the usage skill once the Host registry accepted it. */
let usageSkill = ''

/**
 * Read the bundled usage skill and split its front matter off the body.
 * The same file can be copied into `~/.dsh/skills/` for hosts without a
 * skill registry; here it is registered in memory instead.
 * @returns {{ name: string, description: string, whenToUse?: string, content: string } | null}
 */
function readUsageSkill() {
  try {
    const file = fileURLToPath(new URL('./skills/dsh-shared-browser-usage/SKILL.md', import.meta.url))
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
    if (match === null) return null
    const meta = {}
    for (const line of match[1].split(/\r?\n/)) {
      const pair = /^([A-Za-z]+):\s*(.+)$/.exec(line)
      if (pair !== null) meta[pair[1]] = pair[2].trim()
    }
    const content = raw.slice(match[0].length).trim()
    if (typeof meta.name !== 'string' || typeof meta.description !== 'string' || content === '') return null
    return { name: meta.name, description: meta.description, whenToUse: meta.whenToUse, content }
  } catch {
    return null
  }
}

/** Per-call agent session, carried across the async tool invocation. */
const sessionContext = new AsyncLocalStorage()

/** The session that started a tool call, when the Host supplies one. */
const sessionOf = exec => (exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : '')

/** The session of the tool call currently on this async branch. */
const currentSession = () => sessionContext.getStore()?.session ?? ''

/** Tool output envelope: JSON text plus a generic card. */
const json = () => ({
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null) }],
})

/** Present-call descriptor for the tool card. */
const present = (title, args) => ({ card: 'generic', title, kind: 'other', rawInput: args || {} })

/** Directory where screenshots and captured payloads are stored. */
const SETTINGS_FILE = 'settings.json'
const settingsRoot = () => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'shared-browser')

/** Read the small JSON settings file; defaults keep the in-app browser. */
async function readSettings() {
  try {
    const raw = await readFile(join(settingsRoot(), SETTINGS_FILE), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** Persist a partial settings patch. */
async function writeSettings(patch) {
  const next = { ...(await readSettings()), ...patch }
  await mkdir(settingsRoot(), { recursive: true })
  await writeFile(join(settingsRoot(), SETTINGS_FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

function attachmentsRoot() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'shared-browser', 'attachments')
}

/** Ensure the attachments directory exists. @returns {Promise<string>} absolute path. */
async function ensureAttachments() {
  const dir = attachmentsRoot()
  await mkdir(dir, { recursive: true })
  return dir
}

/* ------------------------------------------------------- operation log */

/**
 * Defaults for the operation-log surface. They live under flat `log*` keys in
 * settings.json so `bb_settings` keeps a single flat document.
 */
const LOG_DEFAULTS = { retentionDays: 30, maxBytes: 8 * 1024 * 1024, maxEntries: 200 }

/**
 * Defaults for tab governance. Keeping them here (not in the client) means the
 * Host enforces them even when the pane was opened by an older client.
 */
const GOVERNANCE_DEFAULTS = Object.freeze({
  tabMaxPerSession: 3,
  tabTransferAfterSec: 600,
  tabIdleCloseMin: 10,
  tabRecycleIdle: true,
  humanPreempt: true,
  humanIdleSec: 8,
  layoutGuard: true,
  queueWaitMs: 30000,
})

/** Keys the settings page may write, with their accepted range. */
const SETTING_RULES = Object.freeze({
  logRetentionDays: { type: 'number', min: 1, max: 3650 },
  logMaxBytes: { type: 'number', min: 4096, max: 256 * 1024 * 1024 },
  logMaxEntries: { type: 'number', min: 1, max: 2000 },
  logSessionsRoot: { type: 'string' },
  tabMaxPerSession: { type: 'number', min: 1, max: 10 },
  tabTransferAfterSec: { type: 'number', min: 0, max: 86400 },
  tabIdleCloseMin: { type: 'number', min: 0, max: 1440 },
  tabRecycleIdle: { type: 'boolean' },
  humanPreempt: { type: 'boolean' },
  humanIdleSec: { type: 'number', min: 2, max: 120 },
  layoutGuard: { type: 'boolean' },
  queueWaitMs: { type: 'number', min: 1000, max: 180000 },
  channel: { type: 'string', enum: ['builtin', 'external'] },
  autoLaunch: { type: 'boolean' },
})

/**
 * Keep only the keys the settings page is allowed to write, within range.
 * @param {Record<string, unknown>} body - posted patch.
 * @returns {Record<string, unknown>} accepted subset.
 */
function acceptedSettings(body) {
  const patch = {}
  for (const [key, rule] of Object.entries(SETTING_RULES)) {
    if (!(key in body)) continue
    const value = body[key]
    if (rule.type === 'boolean') {
      if (typeof value !== 'boolean') throw new TypeError(`${key} 必须是布尔值。`)
      patch[key] = value
      continue
    }
    if (rule.type === 'string') {
      if (typeof value !== 'string') throw new TypeError(`${key} 必须是字符串。`)
      if (rule.enum !== undefined && rule.enum.includes(value) !== true) {
        throw new TypeError(`${key} 只能是 ${rule.enum.join(' / ')}。`)
      }
      patch[key] = value
      continue
    }
    if (!Number.isFinite(value)) throw new TypeError(`${key} 必须是数字。`)
    if (value < rule.min || value > rule.max) {
      throw new RangeError(`${key} 必须在 ${rule.min}–${rule.max} 之间。`)
    }
    patch[key] = Math.round(value)
  }
  return patch
}

/** Effective governance settings, defaults merged with settings.json. */
async function governanceSettings() {
  const settings = await readSettings()
  const number = (key, fallback) => (Number.isFinite(settings[key]) && settings[key] >= 0 ? settings[key] : fallback)
  const bool = (key, fallback) => (typeof settings[key] === 'boolean' ? settings[key] : fallback)
  return {
    maxPerSession: Math.max(1, Math.round(number('tabMaxPerSession', GOVERNANCE_DEFAULTS.tabMaxPerSession))),
    transferAfterMs: number('tabTransferAfterSec', GOVERNANCE_DEFAULTS.tabTransferAfterSec) * 1000,
    idleCloseMs: number('tabIdleCloseMin', GOVERNANCE_DEFAULTS.tabIdleCloseMin) * 60000,
    recycleIdle: bool('tabRecycleIdle', GOVERNANCE_DEFAULTS.tabRecycleIdle),
    humanPreempt: bool('humanPreempt', GOVERNANCE_DEFAULTS.humanPreempt),
    humanIdleMs: number('humanIdleSec', GOVERNANCE_DEFAULTS.humanIdleSec) * 1000,
    layoutGuard: bool('layoutGuard', GOVERNANCE_DEFAULTS.layoutGuard),
    queueWaitMs: number('queueWaitMs', GOVERNANCE_DEFAULTS.queueWaitMs),
  }
}

/** Everything the settings page shows: stored values, defaults and file path. */
async function settingsView() {
  const stored = await readSettings()
  const merged = { ...GOVERNANCE_DEFAULTS, ...stored }
  return {
    settings: merged,
    defaults: { ...LOG_DEFAULTS, ...GOVERNANCE_DEFAULTS },
    path: join(settingsRoot(), SETTINGS_FILE),
  }
}

/** Remove every known setting so the next read falls back to defaults. */
async function resetSettings() {
  const stored = await readSettings()
  for (const key of Object.keys(SETTING_RULES)) delete stored[key]
  await mkdir(settingsRoot(), { recursive: true })
  await writeFile(join(settingsRoot(), SETTINGS_FILE), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
}

/** Root that holds every DSH session log. */
const sessionsRoot = () => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')

/** Effective operation-log settings, defaults merged with settings.json. */
async function logSettings() {
  const settings = await readSettings()
  const positive = (key, fallback) => (Number.isFinite(settings[key]) && settings[key] > 0 ? settings[key] : fallback)
  return {
    retentionDays: positive('logRetentionDays', LOG_DEFAULTS.retentionDays),
    maxBytes: positive('logMaxBytes', LOG_DEFAULTS.maxBytes),
    maxEntries: positive('logMaxEntries', LOG_DEFAULTS.maxEntries),
    root: typeof settings.logSessionsRoot === 'string' && settings.logSessionsRoot !== ''
      ? settings.logSessionsRoot
      : sessionsRoot(),
  }
}

/**
 * Read one session log and project it as operation records. Everything happens
 * in memory: the DSH log stays the only stored copy and is never rewritten.
 * @param {Record<string, string>} query - request filters.
 * @returns {Promise<Record<string, unknown>>} records plus analysis.
 */
async function readOperations(query) {
  const config = await logSettings()
  const sessions = await sessionLog.listSessions(config.root)
  const requested = query.session !== undefined && query.session !== '' ? query.session : ''
  const wanted = (requested !== '' ? sessions.find(entry => entry.session === requested) : undefined) ?? sessions[0]
  if (wanted === undefined) throw new BridgeError('还没有可用的会话日志。', 'no-session')
  const fellBack = requested !== '' && wanted.session !== requested
  const decoded = await sessionLog.getDecoded(wanted.path, { maxBytes: config.maxBytes })
  const events = sessionLog.parseEvents(decoded)
  const operations = sessionLog.collectOperations(events, { session: wanted.session })
  const from = query.from !== undefined && query.from !== ''
    ? query.from
    : new Date(Date.now() - config.retentionDays * 86_400_000).toISOString()
  const filtered = sessionLog.filterRecords(operations, {
    from,
    to: query.to,
    kind: query.kind,
    channel: query.channel,
    ok: query.ok,
    q: query.q,
  })
  const offset = Math.max(Number(query.offset ?? 0) || 0, 0)
  const limit = Math.min(Math.max(Number(query.limit ?? config.maxEntries) || config.maxEntries, 1), 2000)
  return {
    session: wanted.session,
    requested,
    fellBack,
    path: wanted.path,
    sessions,
    settings: config,
    total: filtered.length,
    offset,
    limit,
    records: filtered.slice(offset, offset + limit),
    analysis: sessionLog.analyzeOperations(filtered),
  }
}

/** Serialize the filtered operation records in one requested format. */
function exportOperations(result, format) {
  if (format === 'csv') return { body: sessionLog.toCsv(result.records), mime: 'text/csv; charset=utf-8', ext: 'csv' }
  if (format === 'md') return { body: sessionLog.toMarkdown(result.records), mime: 'text/markdown; charset=utf-8', ext: 'md' }
  return { body: sessionLog.toJsonl(result.records), mime: 'application/x-ndjson; charset=utf-8', ext: 'jsonl' }
}

/**
 * Decode a data URL produced by the browser into raw bytes.
 * @param {string} dataUrl - `data:image/png;base64,…`.
 * @returns {{ bytes: Buffer, mime: string, ext: string }} decoded payload.
 */
function decodeDataUrl(dataUrl) {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/su.exec(String(dataUrl ?? ''))
  if (match === null) throw new BridgeError('截图数据不是合法的 data URL。', 'bad-image')
  const mime = match[1] ?? 'image/png'
  const bytes = Buffer.from(match[2], 'base64')
  const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png'
  return { bytes, mime, ext }
}

/**
 * Persist one browser capture and describe it for the tool result.
 * @param {{ dataUrl: string, name?: string }} capture - client payload.
 * @param {string} kind - `screenshot` | `region` | `element`.
 * @returns {Promise<Record<string, unknown>>} stored file facts.
 */
async function storeCapture(capture, kind) {
  const dir = await ensureAttachments()
  const { bytes, mime, ext } = decodeDataUrl(capture.dataUrl)
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const base = String(capture.name ?? kind).replace(/[^\w.-]+/gu, '-').slice(0, 40) || kind
  const file = join(dir, `${stamp}-${base}-${randomUUID().slice(0, 8)}.${ext}`)
  await writeFile(file, bytes)
  return {
    path: file,
    bytes: bytes.length,
    mime,
    url: `${ATTACHMENT_PREFIX}${encodeURIComponent(file.slice(dir.length + 1).replace(/\\/gu, '/'))}`,
  }
}

/**
 * Mount the routes and tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
export function apply(ctx) {
  const hub = new Hub({ attachmentsDir: attachmentsRoot(), session: () => currentSession() })

  /* A Session that ends may not leave tabs locked behind it. The Host reports
     both events; whichever arrives first releases the ownership. */
  const releaseDisposed = (payload) => {
    const id = typeof payload?.sessionId === 'string'
      ? payload.sessionId
      : (typeof payload?.id === 'string' ? payload.id : (typeof payload?.agent?.id === 'string' ? payload.agent.id : ''))
    if (id === '') return
    try { hub.registry.releaseSession(id) } catch { /* registry is best effort */ }
  }
  for (const event of ['agent/disposed', 'session/disposed']) {
    try { ctx.on(event, releaseDisposed) } catch { /* older Host without the event */ }
  }
  /* The usage skill ships inside the bundle: registering it in the Host skill
     registry puts it into every agent's catalog without copying files into
     ~/.dsh/skills/. Hosts without the registry simply skip this block. */
  ctx.inject(['skills'], (injected) => {
    const definition = readUsageSkill()
    if (definition === null) return
    try {
      const dispose = injected.skills.register(definition)
      usageSkill = definition.name
      injected.on('dispose', dispose)
    } catch { /* a rejected definition must not take the browser down */ }
  })

  /* Real Chromium channel: the user's own Edge/Chrome over CDP, used when the
     built-in webview cannot do the job (Cloudflare-class challenges, logins
     that must survive restarts, downloads, DevTools). */
  const external = new ExternalBrowser(() => {})
  /** @type {Array<() => void>} */
  const disposers = []

  // Routes exist only once the Host has a web server. Waiting for the service keeps
  // the tools usable on carriers without one (a plain CLI session, for example).
  ctx.inject(['webServer'], (injected) => {
    const webServer = injected.webServer
    const origin = (() => {
      try { return webServer.getOrigin() } catch { return undefined }
    })()

    /**
     * Wrap a route handler with the DSH session check and uniform error replies.
     * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>} handler - body.
     * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} guarded handler.
     */
    const route = handler => (req, res) => {
      /* `ctx.get` reads the service without the inject requirement and returns
         undefined when it is absent, which authorize turns into a 503. */
      const refusal = authorize(ctx.get('connection'), req, origin)
      if (refusal !== null) {
        replyError(res, refusal.status, refusal.message, refusal.code)
        return
      }
      handler(req, res).catch((error) => {
        if (error instanceof BridgeError) replyError(res, 400, error.message, error.code)
        else replyError(res, 500, error instanceof Error ? error.message : String(error), 'internal')
      })
    }

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/state`,
      handler: route(async (_req, res) => {
        replyJson(res, { ok: true, version: VERSION, skill: usageSkill || undefined, ...hub.status() })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/events`,
      handler: route(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        hub.attach(res, { sessionId: url.searchParams.get('sessionId'), version: url.searchParams.get('version') })
        req.on('close', () => { /* stream close is handled by the response */ })
      }),
    }))

    /**
     * Nudge the Session that owns a tab after the user touched it. The message
     * lands in the agent's next step, so it does not spend a turn by itself and
     * never interrupts a running model call.
     */
    const notifyHuman = (entries) => {
      const settings = governanceSettings()
      if (settings.humanPreempt !== true) return
      const bySession = new Map()
      for (const entry of entries) {
        if (typeof entry?.session !== 'string' || entry.session === '') continue
        if (entry.actor !== 'human') continue
        const list = bySession.get(entry.session) ?? []
        list.push(entry)
        bySession.set(entry.session, list)
      }
      for (const [sessionId, list] of bySession) {
        try {
          const agents = ctx.get('agents')
          const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
          if (agent === undefined || typeof agent.inject !== 'function') continue
          const lines = list.slice(-4).map(entry => {
            const where = entry.url ? ` @ ${entry.url}` : ''
            const at = `${entry.target ?? ''}`.trim()
            return `- ${entry.kind}${at === '' ? '' : ` ${at}`}${where}`
          })
          agent.inject({
            content: [{
              type: 'text',
              text: [
                `[共享浏览器] 用户刚在页签 ${list[0]?.tabId ?? ''} 上操作（不是 Agent 操作）：`,
                ...lines,
                '读页面前先 bb_snapshot 重新取引用；如页面布局已变，坐标点击会被拒绝。',
              ].join('\n'),
            }],
          })
        } catch { /* the agent may be gone or refuse inbox writes; bb_human still answers */ }
      }
    }

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/report`,
      handler: route(async (req, res) => {
        if (req.method !== 'POST') { replyError(res, 405, 'POST only', 'method'); return }
        const type = String(req.headers['content-type'] ?? '')
        if (!type.toLowerCase().includes('application/json')) {
          replyError(res, 415, 'report 必须是 application/json。', 'content-type')
          return
        }
        const body = await readJson(req)
        const result = hub.ingest(body)
        if (body?.type === 'human' && Array.isArray(body.entries)) notifyHuman(body.entries)
        replyJson(res, result)
      }),
    }))

    // Opt-in debugging hook. It lets a local script drive the same host → client
    // command path the tools use, without spending a model turn. Never
    // registered unless the Host process was started with the flag.
    if (process.env.DSH_SHARED_BROWSER_DEV === '1') {
      disposers.push(webServer.register({
        kind: 'exact',
        path: `${ROUTE_BASE}/debug/command`,
        handler: route(async (req, res) => {
          if (req.method !== 'POST') { replyError(res, 405, 'POST only', 'method'); return }
          const body = await readJson(req)
          const name = String(body.tool ?? body.op ?? '')
          const run = tools.get(name)
          if (run === undefined) throw new BridgeError(`unknown tool: ${name}`, 'tool')
          const value = await run(body.args ?? {})
          replyJson(res, { ok: true, value })
        }),
      }))
    }

    /* The sidebar mirror polls these two routes: a PNG of the real page and a
       channel for pointer/keyboard events coming back from the pane. */
    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/external/frame`,
      handler: route(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const tabId = url.searchParams.get('tab') ?? ''
        const capture = await external.command('screenshot', {}, tabId)
        const bytes = Buffer.from(String(capture.dataUrl ?? '').split(',')[1] ?? '', 'base64')
        if (bytes.length === 0) { replyError(res, 409, '外部页签没有画面。', 'empty'); return }
        res.writeHead(200, { 'content-type': capture.mime ?? 'image/png', 'cache-control': 'no-store', 'content-length': bytes.length })
        res.end(bytes)
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/external/command`,
      handler: route(async (req, res) => {
        if (req.method !== 'POST') { replyError(res, 405, 'POST only', 'method'); return }
        const body = await readJson(req)
        const tabId = String(body.tab ?? '')
        const value = await run(String(body.op ?? ''), { ...(body.args ?? {}), tabId })
        replyJson(res, { ok: true, value })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/external/input`,
      handler: route(async (req, res) => {
        if (req.method !== 'POST') { replyError(res, 405, 'POST only', 'method'); return }
        const body = await readJson(req)
        replyJson(res, { ok: true, ...(await external.input(String(body.tab ?? ''), body)) })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/attachment`,
      handler: route(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const requested = url.searchParams.get('path') ?? ''
        const dir = await ensureAttachments()
        const resolved = join(dir, requested)
        if (!resolved.startsWith(dir)) { replyError(res, 400, '非法附件路径。', 'path'); return }
        const { readFile } = await import('node:fs/promises')
        const bytes = await readFile(resolved).catch(() => null)
        if (bytes === null) { replyError(res, 404, '附件不存在。', 'missing'); return }
        const mime = resolved.endsWith('.jpg') ? 'image/jpeg' : resolved.endsWith('.webp') ? 'image/webp' : 'image/png'
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store', 'content-length': bytes.length })
        res.end(bytes)
      }),
    }))

    /* Operation log: a read-only projection of the DSH session log. Nothing
       here writes a file; the panel and the export stream only read. */
    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/log/sessions`,
      handler: route(async (_req, res) => {
        const config = await logSettings()
        replyJson(res, { ok: true, settings: config, sessions: await sessionLog.listSessions(config.root) })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/log`,
      handler: route(async (req, res) => {
        const query = Object.fromEntries(new URL(req.url ?? '/', 'http://localhost').searchParams)
        replyJson(res, { ok: true, ...(await readOperations(query)) })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/log/export`,
      handler: route(async (req, res) => {
        const query = Object.fromEntries(new URL(req.url ?? '/', 'http://localhost').searchParams)
        const result = await readOperations({ ...query, offset: '0', limit: '2000' })
        const exported = exportOperations(result, String(query.format ?? 'jsonl'))
        const tag = result.session.replace(/^session-/u, '').slice(0, 8) || 'all'
        const name = `dsh-shared-browser-${tag}.${exported.ext}`
        res.writeHead(200, {
          'content-type': exported.mime,
          'content-disposition': `attachment; filename="${name}"`,
          'cache-control': 'no-store',
        })
        res.end(exported.body)
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/log/cache`,
      handler: route(async (req, res) => {
        if (req.method !== 'POST') { replyError(res, 405, 'POST only', 'method'); return }
        sessionLog.clearCache()
        replyJson(res, { ok: true, cleared: true })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/log/settings`,
      handler: route(async (req, res) => {
        if (req.method === 'POST') {
          const body = await readJson(req)
          const patch = {}
          for (const key of ['logRetentionDays', 'logMaxBytes', 'logMaxEntries']) {
            if (Number.isFinite(body[key]) && body[key] > 0) patch[key] = body[key]
          }
          if (typeof body.logSessionsRoot === 'string') patch.logSessionsRoot = body.logSessionsRoot
          await writeSettings(patch)
        }
        replyJson(res, { ok: true, settings: await logSettings() })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/settings`,
      handler: route(async (req, res) => {
        if (req.method === 'POST') {
          const body = await readJson(req)
          if (body.reset === true) {
            await resetSettings()
            replyJson(res, { ok: true, reset: true, ...(await settingsView()) })
            return
          }
          let patch = {}
          try {
            patch = acceptedSettings(body)
          } catch (error) {
            replyError(res, 400, String(error?.message ?? error), 'settings')
            return
          }
          if (Object.keys(patch).length > 0) await writeSettings(patch)
          replyJson(res, { ok: true, ...(await settingsView()) })
          return
        }
        replyJson(res, { ok: true, ...(await settingsView()) })
      }),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${ROUTE_BASE}/human`,
      handler: route(async (req, res) => {
        if (req.method === 'POST') {
          const body = await readJson(req)
          replyJson(res, hub.ingest({ ...body, type: 'human' }))
          return
        }
        const limit = Math.min(Math.max(Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('limit') ?? 100), 1), 500)
        replyJson(res, { ok: true, events: hub.humanLog.slice(-limit) })
      }),
    }))

    injected.effect(() => () => {
      hub.detach()
      for (const off of disposers) {
        try { off() } catch { /* route already gone */ }
      }
    }, 'dsh-shared-browser routes')
  })

  /* ------------------------------------------------------------------ tools */

  /**
   * Register one agent tool with a uniform envelope.
   * @param {string} toolName - `bb_*` name.
   * @param {string} description - model-facing contract.
   * @param {Record<string, unknown>} properties - JSON schema properties.
   * @param {(args: any) => Promise<unknown>} execute - implementation.
   * @param {string} title - card title.
   * @param {string[]} [required] - required properties.
   */
  /** Tool table, reused by the opt-in debug route. */
  const tools = new Map()

  const tool = (toolName, description, properties, execute, title, required = []) => {
    tools.set(toolName, execute)
    ctx.tools.register({
      name: toolName,
      description,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties,
        ...(required.length === 0 ? {} : { required }),
      },
      output: json(),
      execute: (args, exec) => sessionContext.run({ session: sessionOf(exec) }, async () => {
        try {
          return await execute(args)
        } catch (error) {
          if (error instanceof TabConflict) {
            return { ok: false, code: error.code, error: error.message, ...error.details }
          }
          if (error instanceof BridgeError) {
            const details = error.details && typeof error.details === 'object' ? error.details : {}
            return { ok: false, code: error.code, error: error.message, ...details }
          }
          throw error
        }
      }),
      presentCall: args => present(title, args),
    })
  }

  const tabArg = { type: 'string', description: 'Tab id from bb_tabs. Defaults to the active tab.' }

  /** Built-in tabs known to sit on a challenge page. */
  const walledTabs = new Set()

  /** Guidance repeated in every result that lands on a bot wall. */
  const WALL_POLICY = '这是 Cloudflare/DataDome 等防自动程序页面：不要尝试完成或绕过人机验证，也不要点击验证控件。请把情况告诉用户，让用户在弹出的真实浏览器窗口里自行验证，或改用其它数据源。'

  /**
   * Flag a challenge page from its title or body text.
   * @param {object|null} value - snapshot or text result.
   * @returns {{wall: boolean, hint: string}} wall flag plus guidance.
   */
  const wallInfo = (value) => {
    const title = String(value?.title ?? '')
    const body = String(value?.text ?? '')
    const wall = CHALLENGE.test(title) === true || CHALLENGE.test(body) === true
    return { wall, hint: WALL_POLICY }
  }

  /** Bot walls that never clear inside an Electron webview. */
  const CHALLENGE = /请稍候|正在进行安全验证|访问暂时受限|Just a moment|Verify you are human|challenge-platform|\bcf-\w+/i

  /**
   * True when the built-in tab is sitting on a challenge page.
   * @param {unknown} opened - result of the built-in open command.
   * @returns {Promise<boolean>} whether the page is a bot wall.
   */
  const looksLikeChallenge = async (opened) => {
    const tabId = opened !== null && typeof opened === 'object' ? opened.tabId : null
    const title = String(opened?.title ?? '')
    if (CHALLENGE.test(title) === true) return true
    const probe = await hub.command('text', { tabId, maxChars: 600 }, { timeoutMs: 8000 }).catch(() => null)
    const text = String(probe?.text ?? '')
    return text !== '' && CHALLENGE.test(text)
  }

  /**
   * Move a walled page into the user's real browser, mirror it into the sidebar,
   * and report the new tab.
   * @param {string} target - address that hit the wall.
   * @returns {Promise<object>} external tab descriptor.
   */
  /** Compare addresses ignoring a trailing slash, which Edge adds on its own. */
  const normaliseUrl = value => String(value ?? '').replace(/\/+$/, '')
  /** Pick the tab that actually shows the target, else the newest one. */
  const pickTab = (tabs, target) => tabs.find(entry => normaliseUrl(entry.url) === normaliseUrl(target)) ?? tabs[tabs.length - 1]

  const handOff = async (target) => {
    const state = await external.ensure({ url: target })
    const tabs = await external.listTabs()
    const tab = pickTab(tabs, target)
    const tabId = tab === undefined ? 'ext:unknown' : `ext:${tab.id}`
    hub.command('ensure', { url: target, external: tabId }, { timeoutMs: 8000 }).catch(() => {})
    return { channel: 'external', handoff: 'challenge', tabId, url: tab?.url ?? target, title: tab?.title ?? '', browser: state.browser?.name ?? null, note: '内置浏览器被 Cloudflare 类防护拦截，已自动切换到外部浏览器。', hint: `${WALL_POLICY}验证请在已弹出的外部浏览器窗口里由用户完成。` }
  }

  /** Route a command to the external channel when the tab id says so. */
  const isExternal = tabId => typeof tabId === 'string' && tabId.startsWith('ext:')
  const run = async (op, args = {}, options) => {
    const tabId = args !== null && typeof args === 'object' ? args.tabId : undefined
    if (isExternal(tabId)) {
      const config = await governanceSettings()
      const session = currentSession()
      /* External tabs live in another process; adopt them into the same registry
         so one Session cannot navigate a page another one is reading. */
      const record = hub.registry.adopt({ id: tabId, channel: 'external', url: args?.url ?? '', title: '', session })
      const write = options?.write ?? op !== 'screenshot'
      if (write === true) {
        hub.registry.acquire({
          tabId: record.id,
          sessionId: session,
          purpose: typeof args?.purpose === 'string' ? args.purpose : null,
          write: true,
          transferAfterMs: config.transferAfterMs,
        })
      }
      return external.command(op, args, tabId)
    }
    /* An explicit tabId in the arguments picks the pane, the same way it names
       the tab in the tool contract. */
    const merged = { ...(options ?? {}) }
    if (merged.tabId === undefined && typeof tabId === 'string' && tabId !== '') merged.tabId = tabId
    if (merged.transferAfterMs === undefined) merged.transferAfterMs = (await governanceSettings()).transferAfterMs
    return hub.command(op, args, merged)
  }

  tool('bb_status',
    'Read the shared-browser state: whether a Browser tab is attached, every open tab, and how much console/network/comment data is held. Read-only; start here when something looks disconnected.',
    {},
    async () => ({ version: VERSION, session: currentSession(), skill: usageSkill || undefined, ...hub.status(), attachmentsDir: attachmentsRoot(), wallPolicy: WALL_POLICY }),
    'Shared browser status')

  tool('bb_tabs',
    'List, activate, open, reload or close shared-browser tabs. The tab list is the same one the user sees in the right sidebar.',
    {
      action: { type: 'string', enum: ['list', 'activate', 'open', 'reload', 'close'], description: 'Operation. Default list.' },
      tabId: tabArg,
      url: { type: 'string', description: 'For action=open: address to open in a new tab.' },
      background: { type: 'boolean', description: 'For action=open: open without stealing focus.' },
      mine: { type: 'boolean', description: 'For action=list: only tabs this Session owns (or opened).' },
      match: { type: 'string', description: 'For action=list: keep tabs whose address or title contains this text.' },
      state: { type: 'string', enum: ['free', 'agent', 'human', 'closing'], description: 'For action=list: only tabs in this state.' },
    },
    async (a) => {
      const action = a.action ?? 'list'
      const config = await governanceSettings()
      hub.registry.releaseIdleHumans(config.humanIdleMs)
      if (action === 'list') {
        const session = currentSession()
        const externalTabs = external.running === true ? (await external.command('tabs', {}).catch(() => ({ tabs: [] }))).tabs : []
        for (const tab of externalTabs) {
          hub.registry.adopt({ id: `ext:${tab.id}`, channel: 'external', url: tab.url ?? '', title: tab.title ?? '', session: '' })
        }
        let tabs = hub.registry.list()
        if (a.mine === true) tabs = tabs.filter(tab => tab.ownerSessionId === session || (tab.ownerSessionId === null && tab.session === session))
        if (typeof a.state === 'string' && a.state !== '') tabs = tabs.filter(tab => tab.state === a.state)
        if (typeof a.match === 'string' && a.match !== '') {
          const needle = a.match.toLowerCase()
          tabs = tabs.filter(tab => `${tab.url} ${tab.title}`.toLowerCase().includes(needle))
        }
        return {
          tabs: tabs.map(tab => hub.registry.describe(tab, session)),
          activeTabId: hub.activeTabId,
          external: external.summary(),
        }
      }
      if (isExternal(a.tabId)) return external.command(action === 'activate' ? 'tabs' : action, { tabId: a.tabId, url: a.url })
      const value = await hub.command('tabs', { action, tabId: a.tabId ?? null, url: a.url ?? null, background: a.background === true }, { write: action !== 'list' })
      return value
    },
    'Shared browser tabs',
    [])

  tool('bb_tab',
    'Claim, release or inspect ownership of one tab. Tabs are claimed automatically on the first write, so this is only needed to reserve a page for a long task or to hand one back early.',
    {
      action: { type: 'string', enum: ['claim', 'release', 'history'], description: 'claim reserves a tab for this Session; release gives it back; history lists recently closed tabs.' },
      tabId: tabArg,
      purpose: { type: 'string', description: 'For action=claim: short note shown to other Sessions, e.g. "toolbox:787".' },
    },
    async (a) => {
      const session = currentSession()
      if (a.action === 'history') return { closed: hub.registry.recentlyClosed }
      if (a.action === 'release') {
        const tabId = typeof a.tabId === 'string' ? a.tabId : (hub.registry.resolve(session, null)?.id ?? '')
        const outcome = hub.registry.release(tabId, session)
        if (outcome.released !== true) {
          return { ok: false, code: 'TAB_BUSY', error: `页签 ${tabId || '?'} 不由当前会话持有。`, owner: outcome.owner, suggest: ['bb_tab claim', 'bb_tabs mine'] }
        }
        return { ok: true, released: true, tabId }
      }
      const config = await governanceSettings()
      const tabId = typeof a.tabId === 'string' && a.tabId !== ''
        ? a.tabId
        : (hub.registry.resolve(session, null)?.id ?? '')
      if (tabId === '') {
        throw new TabConflict('TAB_GONE', '当前会话没有可认领的页签，先用 bb_open 打开地址。', { suggest: ['bb_open'] })
      }
      const admitted = hub.registry.acquire({
        tabId,
        sessionId: session,
        purpose: typeof a.purpose === 'string' ? a.purpose : null,
        write: true,
        transferAfterMs: config.transferAfterMs,
      })
      if (admitted.record === null) {
        throw new TabConflict('TAB_GONE', `页签 ${tabId} 不存在或已被关闭。`, { tabId, suggest: ['bb_tabs', 'bb_open'] })
      }
      return { ok: true, tab: hub.registry.describe(admitted.record, session), notice: admitted.notice }
    },
    'Tab ownership')

  tool('bb_human',
    'Read what the user did in a shared browser tab (clicks, typing shapes, scrolling, resizes). The agent actions are filtered out by the page recorder, so this is the human half of the same page. Read-only; nothing is uploaded.',
    {
      tabId: { type: 'string', description: 'Only this tab (default: every tab of this Session).' },
      since: { type: 'number', description: 'Only events at or after this epoch millisecond.' },
      limit: { type: 'number', description: 'Default 50, max 200.' },
      session: { type: 'string', description: 'Session id (default: the calling Session). Use "*" for every Session this host has seen.' },
    },
    async (a) => {
      const session = typeof a.session === 'string' ? a.session : currentSession()
      const since = Number.isFinite(Number(a.since)) ? Number(a.since) : 0
      const limit = Math.min(200, Math.max(1, Number(a.limit) || 50))
      const entries = hub.humanLog
        .filter(entry => (session === '*' || entry.session === session))
        .filter(entry => (typeof a.tabId !== 'string' || a.tabId === '' ? true : entry.tabId === a.tabId))
        .filter(entry => Number(entry.ts ?? 0) >= since)
        .slice(-limit)
      return { ok: true, session, tabId: a.tabId ?? '', total: entries.length, entries }
    },
    'Human actions')

  tool('bb_open',
    'Open an address in the shared browser and wait until it is usable. If no Browser tab exists yet, this opens one. Returns the tab id, final URL and title. Cloudflare-class challenges are handed to the external browser automatically; never try to solve the verification, ask the user to finish it in the real window.',
    {
      url: { type: 'string', description: 'http(s) address to open.' },
      newTab: { type: 'boolean', description: 'Open in a new tab instead of the active one.' },
      channel: { type: 'string', enum: ['builtin', 'external'], description: 'Which browser drives the page. builtin is the in-app webview; external is the user own Edge/Chrome over CDP, with real fingerprints, persistent logins and working DevTools.' },
      waitMs: { type: 'number', description: 'How long to wait for load. Default 15000.' },
      policy: { type: 'string', enum: ['auto', 'reuse', 'new'], description: 'auto (default) reuses a tab already showing this address, otherwise opens one; reuse never opens a second tab; new always opens one.' },
      purpose: { type: 'string', description: 'Short note kept with the tab ownership, e.g. "toolbox:787".' },
    },
    async (a) => {
      const target = String(a.url ?? '')
      const waitMs = a.waitMs ?? 15000
      const settings = await readSettings()
      const channel = a.channel ?? (settings.channel === 'external' ? 'external' : 'builtin')
      const gov = await governanceSettings()
      const session = currentSession()
      const policy = a.policy ?? 'auto'
      const purpose = typeof a.purpose === 'string' ? a.purpose : null
      const key = canonicalUrl(target)
      /* One address, one tab. This is what stops the same Session from opening
         three copies of the same Toolbox card. */
      const reusable = policy === 'new' ? null : hub.registry.findReusable({ url: target, sessionId: session })
      if (reusable !== null && reusable.record.channel === 'builtin') {
        hub.registry.acquire({
          tabId: reusable.record.id,
          sessionId: session,
          purpose,
          write: true,
          transferAfterMs: gov.transferAfterMs,
        })
        if (canonicalUrl(reusable.record.url) !== key) {
          await hub.command('open', { url: target, newTab: false, waitMs }, { tabId: reusable.record.id, timeoutMs: waitMs + 10000 }).catch(() => null)
        }
        return { tabId: reusable.record.id, url: target, title: reusable.record.title, reused: true, reason: reusable.reason, purpose }
      }
      let recycled = null
      if (policy === 'reuse' && reusable === null) {
        throw new TabConflict('TAB_BUSY', `没有可复用的页签显示 ${target}，policy=reuse 下不会新开。`, {
          suggest: ['policy:auto', 'policy:new'],
        })
      }
      if (channel !== 'external') {
        const owned = hub.registry.countOwned(session)
        if (owned >= gov.maxPerSession) {
          const victim = hub.registry.pickVictim(session)
          if (victim !== null) {
            await hub.command('tabs', { action: 'close', tabId: victim.id }, { tabId: victim.id, write: true }).catch(() => {})
            recycled = { tabId: victim.id, url: victim.url, title: victim.title }
          }
        }
      }
      if (channel === 'external') {
        const state = await external.ensure({ url: target })
        const tabs = await external.listTabs()
        const hit = policy === 'new' ? undefined : tabs.find(entry => canonicalUrl(entry.url) === key)
        const tab = hit ?? pickTab(tabs, target)
        const tabId = tab === undefined ? 'ext:unknown' : `ext:${tab.id}`
        if (tab !== undefined) {
          hub.registry.adopt({ id: tabId, channel: 'external', url: tab.url ?? target, title: tab.title ?? '', session })
          hub.registry.acquire({ tabId, sessionId: session, purpose, write: true, transferAfterMs: gov.transferAfterMs })
        }
        /* Mirror the tab into the sidebar so the user can watch the same page. */
        hub.command('ensure', { url: target, external: tabId }, { timeoutMs: 8000 }).catch(() => {})
        return { channel: 'external', tabId, url: tab?.url ?? target, title: tab?.title ?? '', reused: hit !== undefined, browser: state.browser?.name ?? null, profileDir: state.profileDir }
      }
      /* Ask the page to open a pane first: the user should not have to open the
         browser before an Agent can use it. */
      const ensured = await hub.command('ensure', { url: target }, { timeoutMs: 8000 }).catch(error => ({ opened: false, reason: String(error && error.message ? error.message : error) }))
      if (ensured !== null && ensured.opened === true) {
        /* The new pane loads `params.url` by itself; give it a moment, then report
           the tab the client registered. */
        const deadline = Date.now() + waitMs
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 400))
          const tab = hub.status().tabs.find(entry => entry.visible === true)
          if (tab !== undefined) {
            if (settings.autoLaunch !== false && (await looksLikeChallenge({ tabId: tab.id, title: tab.title })) === true) {
              await hub.command('tabs', { action: 'close', tabId: tab.id }).catch(() => {})
              return await handOff(target)
            }
            hub.registry.acquire({ tabId: tab.id, sessionId: session, purpose, write: true, transferAfterMs: gov.transferAfterMs })
            return { tabId: tab.id, url: tab.url || target, title: tab.title ?? '', opened: true, recycled }
          }
        }
        return { opened: true, url: target, pending: true }
      }
      const opened = await hub.command('open', { url: target, newTab: a.newTab === true, waitMs }, { timeoutMs: waitMs + 10000 })
      /* Cloudflare-class walls never resolve inside the Electron webview. Hand the
         page to the user's real browser instead of leaving a dead tab behind. */
      const wall = await looksLikeChallenge(opened)
      if (wall === true) {
        await hub.command('tabs', { action: 'close', tabId: opened?.tabId ?? null }).catch(() => {})
        if (settings.autoLaunch === false) {
          if (typeof opened?.tabId === 'string') walledTabs.add(opened.tabId)
          return { channel: 'builtin', wall: true, ...opened, hint: WALL_POLICY, note: '页面被 Cloudflare 类防护拦截；在 bb_settings 里打开 autoLaunch 可自动切换外部浏览器。' }
        }
        return await handOff(target)
      }
      return opened
    },
    'Open in shared browser',
    ['url'])

  tool('bb_settings',
    'Read or change how the browser is driven: default channel (builtin|external), preferred external browser, and the profile folder used for persistent logins.',
    {
      action: { type: 'string', enum: ['get', 'set'], description: 'Operation. Default get.' },
      channel: { type: 'string', enum: ['builtin', 'external'], description: 'Default channel for bb_open.' },
      browser: { type: 'string', enum: ['msedge', 'chrome'], description: 'Preferred external browser.' },
      profileDir: { type: 'string', description: 'Folder for the external profile. Empty restores the default.' },
      autoLaunch: { type: 'boolean', description: 'Switch to the external browser automatically when the built-in one hits a bot wall. Default true.' },
    },
    async (a) => {
      if (a.action === 'set') {
        const patch = {}
        if (a.channel !== undefined) patch.channel = a.channel
        if (a.browser !== undefined) patch.browser = a.browser
        if (a.profileDir !== undefined) patch.profileDir = a.profileDir
        if (a.autoLaunch !== undefined) patch.autoLaunch = a.autoLaunch === true
        const settings = await writeSettings(patch)
        return { settings, path: join(settingsRoot(), SETTINGS_FILE) }
      }
      return { settings: await readSettings(), path: join(settingsRoot(), SETTINGS_FILE), profileRoot: profileRoot(), candidates: detectBrowsers() }
    },
    'Browser settings')

  tool('bb_external',
    'Manage the external Chromium channel: report which Edge/Chrome is installed, launch it with a persistent profile, or close it. Use this when a site rejects the built-in browser (Cloudflare-class challenges, downloads, logins that must survive restarts).',
    {
      action: { type: 'string', enum: ['status', 'launch', 'close'], description: 'Operation. Default status.' },
      browser: { type: 'string', enum: ['msedge', 'chrome'], description: 'Preferred browser for launch.' },
      url: { type: 'string', description: 'Address for action=launch.' },
    },
    async (a) => {
      const action = a.action ?? 'status'
      if (action === 'launch') {
        const settings = await readSettings()
        await external.ensure({ url: a.url ?? 'about:blank', browser: a.browser ?? settings.browser, profileDir: settings.profileDir || undefined })
        return { launched: true, ...external.summary(), candidates: detectBrowsers() }
      }
      if (action === 'close') {
        await external.shutdown(true)
        return { running: false }
      }
      return { ...external.summary(), candidates: detectBrowsers(), profileRoot: profileRoot() }
    },
    'External browser channel')

  tool('bb_log',
    'Read the shared-browser operation log: what the agent did in this or another session (navigate, read, input, capture, network, external, settings), with timing and analysis of repeated paths. The records are decoded from the DSH session log on every call and never written anywhere.',
    {
      action: { type: 'string', enum: ['records', 'analyze', 'sessions'], description: 'records (default) lists operations, analyze returns statistics only, sessions lists available logs.' },
      session: { type: 'string', description: 'Session id. Default: the session that called this tool.' },
      from: { type: 'string', description: 'ISO lower bound. Default: now minus the retention window.' },
      to: { type: 'string', description: 'ISO upper bound.' },
      kind: { type: 'string', enum: ['nav', 'read', 'input', 'capture', 'net', 'external', 'admin'], description: 'Category filter.' },
      channel: { type: 'string', enum: ['builtin', 'external'], description: 'Browser channel filter.' },
      ok: { type: 'boolean', description: 'Only successes (true) or failures (false).' },
      q: { type: 'string', description: 'Substring match over action, target and tab id.' },
      limit: { type: 'number', description: 'Rows to return. Default 200, max 2000.' },
      offset: { type: 'number', description: 'Rows to skip.' },
      format: { type: 'string', enum: ['summary', 'jsonl', 'markdown'], description: 'summary returns objects, jsonl/markdown return text.' },
    },
    async (a) => {
      const config = await logSettings()
      if (a.action === 'sessions') {
        return { settings: config, sessions: await sessionLog.listSessions(config.root) }
      }
      const result = await readOperations({
        session: a.session ?? currentSession(),
        from: a.from,
        to: a.to,
        kind: a.kind,
        channel: a.channel,
        ok: a.ok === undefined ? undefined : String(a.ok),
        q: a.q,
        limit: a.limit,
        offset: a.offset,
      })
      if (a.format === 'jsonl') return { session: result.session, total: result.total, text: sessionLog.toJsonl(result.records) }
      if (a.format === 'markdown') return { session: result.session, total: result.total, text: sessionLog.toMarkdown(result.records) }
      return {
        session: result.session,
        requested: result.requested,
        fellBack: result.fellBack,
        total: result.total,
        offset: result.offset,
        limit: result.limit,
        settings: result.settings,
        analysis: result.analysis,
        records: a.action === 'analyze' ? [] : result.records,
      }
    },
    'Shared browser operation log')

  tool('bb_navigate',
    'Navigate the active tab (or tabId) to an address, with optional back/forward/reload.',
    {
      url: { type: 'string', description: 'Address to load. Omit for a history move.' },
      action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload', 'stop'], description: 'Default goto when url is given, otherwise reload.' },
      tabId: tabArg,
      waitMs: { type: 'number', description: 'How long to wait for load. Default 15000.' },
    },
    async (a) => run('navigate', { ...a }, { timeoutMs: (a.waitMs ?? 15000) + 10000 }),
    'Navigate shared browser')

  tool('bb_snapshot',
    'Read the page as an accessibility-style tree with stable element refs (e1, e2, …). Use the refs with bb_click/bb_type instead of guessing selectors. A result carrying wall:true is an anti-bot challenge: never try to solve it.',
    {
      tabId: tabArg,
      interactiveOnly: { type: 'boolean', description: 'Only interactive and labeled elements. Default false.' },
      maxChars: { type: 'number', description: 'Budget for the returned text. Default 20000.' },
      maxDepth: { type: 'number', description: 'DOM depth cap. Default 12.' },
    },
    async (a) => {
      try {
        const value = await run('snapshot', { ...a }, { timeoutMs: 15000 })
        return { ...value, ...wallInfo(value) }
      } catch (error) {
        const tabId = typeof a.tabId === 'string' ? a.tabId : hub.status().activeTabId
        const tab = hub.status().tabs.find(entry => entry.id === tabId)
        const walled = walledTabs.has(tabId) || CHALLENGE.test(String(tab?.title ?? '')) === true
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(walled === true ? `${message} ${WALL_POLICY}` : message)
      }
    },
    'Snapshot page')

  tool('bb_text',
    'Extract readable text from the page (main content first), optionally limited to one element. A result carrying wall:true is an anti-bot challenge: never try to solve it.',
    {
      tabId: tabArg,
      selector: { type: 'string', description: 'Optional CSS selector to read instead of the whole page.' },
      maxChars: { type: 'number', description: 'Default 20000.' },
    },
    async (a) => {
      try {
        const value = await run('text', { ...a }, { timeoutMs: 15000 })
        return { ...value, ...wallInfo(value) }
      } catch (error) {
        const tabId = typeof a.tabId === 'string' ? a.tabId : hub.status().activeTabId
        const tab = hub.status().tabs.find(entry => entry.id === tabId)
        const walled = walledTabs.has(tabId) || CHALLENGE.test(String(tab?.title ?? '')) === true
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(walled === true ? `${message} ${WALL_POLICY}` : message)
      }
    },
    'Read page text')

  tool('bb_click',
    'Click an element in the shared browser: by ref from bb_snapshot, by CSS selector, or at viewport coordinates. The user sees the real click. Do not use it on anti-bot verification widgets (Cloudflare, DataDome, I-am-not-a-robot): hand those to the user instead.',
    {
      ref: { type: 'string', description: 'Element ref from bb_snapshot (e12).' },
      selector: { type: 'string', description: 'CSS selector, or text= prefix for text match.' },
      x: { type: 'number', description: 'Viewport X for a coordinate click.' },
      y: { type: 'number', description: 'Viewport Y for a coordinate click.' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default left.' },
      clickCount: { type: 'number', description: 'Default 1; 2 double-clicks.' },
      layoutEpoch: { type: 'number', description: 'layoutEpoch from the bb_snapshot the coordinates came from. When present and the layout changed since, the click is refused instead of landing on the wrong element.' },
      tabId: tabArg,
    },
    async (a) => {
      const tabId = typeof a.tabId === 'string' ? a.tabId : hub.status().activeTabId
      if (walledTabs.has(tabId) === true) return { clicked: false, wall: true, hint: WALL_POLICY }
      return run('click', { ...a }, { timeoutMs: 15000 })
    },
    'Click in shared browser')

  tool('bb_type',
    'Type text into a focused or selected control (ref/selector), optionally pressing Enter. Fires real input events, so site listeners run.',
    {
      ref: { type: 'string', description: 'Element ref from bb_snapshot.' },
      selector: { type: 'string', description: 'CSS selector or text= match.' },
      text: { type: 'string', description: 'Text to type.' },
      clear: { type: 'boolean', description: 'Clear the field first. Default true.' },
      submit: { type: 'boolean', description: 'Press Enter afterwards.' },
      delayMs: { type: 'number', description: 'Per-character delay. Default 8.' },
      tabId: tabArg,
    },
    async (a) => run('type', { ...a }, { timeoutMs: 20000 }),
    'Type in shared browser',
    ['text'])

  tool('bb_press',
    'Press a key or chord in the page (Enter, Tab, Escape, Control+A, Meta+K, ArrowDown, F5 …).',
    {
      keys: { type: 'string', description: 'Key or chord, e.g. "Control+Shift+R".' },
      tabId: tabArg,
    },
    async (a) => run('press', { ...a }, { timeoutMs: 10000 }),
    'Press keys',
    ['keys'])

  tool('bb_wait',
    'Wait for a selector, a text snippet, or the document to reach readyState complete.',
    {
      selector: { type: 'string', description: 'CSS selector to wait for.' },
      text: { type: 'string', description: 'Visible text to wait for.' },
      state: { type: 'string', enum: ['visible', 'hidden'], description: 'Default visible.' },
      timeoutMs: { type: 'number', description: 'Default 10000.' },
      tabId: tabArg,
    },
    async (a) => run('wait', { ...a }, { timeoutMs: (a.timeoutMs ?? 10000) + 5000 }),
    'Wait for page state')

  tool('bb_eval',
    'Evaluate JavaScript in the page main world and return its value. Use for data the snapshot cannot express; prefer bb_text/bb_snapshot for reading.',
    {
      expression: { type: 'string', description: 'Expression or body to evaluate. A Promise is awaited.' },
      awaitPromise: { type: 'boolean', description: 'Default true.' },
      tabId: tabArg,
    },
    async (a) => run('evaluate', { ...a }, { timeoutMs: 20000 }),
    'Evaluate in page',
    ['expression'])

  tool('bb_screenshot',
    'Capture the visible tab (or one element) as a PNG and save it under the DSH home. Returns the absolute path, so you can attach it or read it back.',
    {
      selector: { type: 'string', description: 'Capture only this element.' },
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable page. Default false.' },
      name: { type: 'string', description: 'File name prefix.' },
      tabId: tabArg,
    },
    async (a) => {
      const capture = await run('screenshot', { ...a }, { timeoutMs: 30000 })
      const value = await storeCapture(capture, 'screenshot')
      const tabId = typeof a.tabId === 'string' ? a.tabId : hub.status().activeTabId
      const title = String(hub.status().tabs.find(entry => entry.id === tabId)?.title ?? '')
      return { ...value, ...wallInfo({ title }) }
    },
    'Screenshot shared browser')

  tool('bb_region_screenshot',
    'Capture a rectangle of the tab (viewport coordinates, CSS pixels) as a PNG. Use it for a region the user is talking about.',
    {
      x: { type: 'number', description: 'Left edge in CSS pixels.' },
      y: { type: 'number', description: 'Top edge in CSS pixels.' },
      width: { type: 'number', description: 'Width in CSS pixels.' },
      height: { type: 'number', description: 'Height in CSS pixels.' },
      name: { type: 'string', description: 'File name prefix.' },
      tabId: tabArg,
    },
    async (a) => {
      const capture = await run('regionScreenshot', { ...a }, { timeoutMs: 30000 })
      return storeCapture(capture, 'region')
    },
    'Region screenshot',
    ['x', 'y', 'width', 'height'])

  tool('bb_console',
    'Read console output (console.* calls, page errors and unhandled rejections) captured from the shared browser. Newest last.',
    {
      level: { type: 'string', enum: ['error', 'warning', 'info', 'debug', 'verbose'], description: 'Only this level.' },
      levelAtLeast: { type: 'string', enum: ['error', 'warning', 'info', 'debug'], description: 'This level or more severe.' },
      limit: { type: 'number', description: 'Default 100, max 1000.' },
      since: { type: 'number', description: 'Only entries at or after this epoch millisecond.' },
      tabId: tabArg,
      clear: { type: 'boolean', description: 'Drop the buffer after reading.' },
    },
    async (a) => {
      const rank = { error: 0, warning: 1, info: 2, debug: 3, verbose: 4 }
      let entries = isExternal(a.tabId)
        ? (await external.command('console', {})).entries ?? []
        : hub.console({ level: a.level, limit: a.limit, tabId: a.tabId, since: a.since })
      if (typeof a.levelAtLeast === 'string') {
        const floor = rank[a.levelAtLeast] ?? 0
        entries = entries.filter(entry => (rank[entry.level] ?? 9) <= floor)
      }
      if (a.clear === true) hub.clear()
      return { count: entries.length, entries }
    },
    'Console log')

  tool('bb_network',
    'Read network activity captured from the page (fetch/XHR, method, status, duration, failures). Newest last.',
    {
      limit: { type: 'number', description: 'Default 50.' },
      failedOnly: { type: 'boolean', description: 'Only failed requests.' },
      filter: { type: 'string', description: 'Substring of the URL.' },
    },
    async (a) => {
      const entries = isExternal(a.tabId)
        ? (await external.command('network', { failedOnly: a.failedOnly === true, filter: a.filter })).entries ?? []
        : hub.network({ limit: a.limit, failedOnly: a.failedOnly === true, filter: a.filter })
      return { count: entries.length, entries }
    },
    'Network log')

  tool('bb_comment',
    'Attach a comment to an element of the shared browser, exactly as the user\'s comment tool does. Omit ref/selector to comment on the element the user picked last.',
    {
      ref: { type: 'string', description: 'Element ref from bb_snapshot or from bb_comments.' },
      selector: { type: 'string', description: 'CSS selector.' },
      note: { type: 'string', description: 'Comment body.' },
      tabId: tabArg,
    },
    async (a) => {
      const comment = await run('comment', { ...a }, { timeoutMs: 15000 })
      hub.ingest({ type: 'comment', comment })
      return comment
    },
    'Comment element',
    ['note'])

  tool('bb_comments',
    'List element comments in the shared browser, or delete one / clear them all. A listing returns each comment with its id; pass that id as `delete`, or `clear: true` to drop every comment on the tab.',
    {
      selector: { type: 'string', description: 'Only comments on this selector.' },
      tabId: tabArg,
      limit: { type: 'number', description: 'Default 50.' },
      delete: { type: 'string', description: 'Comment id to delete, as returned by a listing.' },
      clear: { type: 'boolean', description: 'Delete every comment on the tab.' },
    },
    async (a) => {
      if (a.clear === true || typeof a.delete === 'string') {
        const result = a.clear === true
          ? await run('commentClear', { tabId: a.tabId }, { timeoutMs: 15000 })
          : await run('commentDelete', { id: String(a.delete), tabId: a.tabId }, { timeoutMs: 15000 })
        const comments = hub.commentsFor({ selector: a.selector, tabId: a.tabId, limit: a.limit })
        return { ...result, count: comments.length, comments }
      }
      const comments = hub.commentsFor({ selector: a.selector, tabId: a.tabId, limit: a.limit })
      return { count: comments.length, comments }
    },
    'Element comments')

  tool('bb_find',
    'Find text in the page and scroll to the first match, like Ctrl+F. Returns the match count and a short excerpt.',
    {
      text: { type: 'string', description: 'Text to find.' },
      action: { type: 'string', enum: ['find', 'next', 'previous', 'stop'], description: 'Default find.' },
      tabId: tabArg,
    },
    async (a) => run('find', { ...a }, { timeoutMs: 10000 }),
    'Find in page',
    ['text'])

  tool('bb_zoom',
    'Set or reset the page zoom factor, like Ctrl+= / Ctrl+- / Ctrl+NumPad0.',
    {
      action: { type: 'string', enum: ['in', 'out', 'reset', 'set'], description: 'Default reset.' },
      factor: { type: 'number', description: 'For action=set: 0.25 … 5.' },
      tabId: tabArg,
    },
    async (a) => run('zoom', { ...a }, { timeoutMs: 8000 }),
    'Zoom page')

  tool('bb_devtools',
    'Open or close the shared browser\'s DevTools panel (console, elements, network, eval). The panel belongs to the browser UI, so the user sees the same window.',
    {
      action: { type: 'string', enum: ['open', 'close', 'toggle', 'status'], description: 'Default toggle.' },
      panel: { type: 'string', enum: ['console', 'elements', 'network', 'eval'], description: 'Panel to focus.' },
      tabId: tabArg,
    },
    async (a) => run('devtools', { ...a }, { timeoutMs: 8000 }),
    'DevTools panel')

  tool('bb_storage',
    'Inspect or clear the site storage of the shared browser: cookies, localStorage, sessionStorage, caches and IndexedDB for the current origin (or every origin with scope=all).',
    {
      action: { type: 'string', enum: ['status', 'clear'], description: 'Default status.' },
      scope: { type: 'string', enum: ['origin', 'all'], description: 'Default all, matching the menu item.' },
      tabId: tabArg,
    },
    async (a) => run('storage', { ...a }, { timeoutMs: 15000 }),
    'Site storage')

  tool('bb_permissions',
    'Report which site permissions the shared browser grants (camera, microphone, notifications, geolocation, popups, downloads) and why they are refused, plus the site the tab is on.',
    { tabId: tabArg },
    async (a) => run('permissions', { ...a }, { timeoutMs: 8000 }),
    'Site permissions')

  tool('bb_history',
    'Read or clear the shared browser history (the same list the browser menu shows).',
    {
      action: { type: 'string', enum: ['list', 'clear'], description: 'Default list.' },
      query: { type: 'string', description: 'Filter by URL or title substring.' },
      limit: { type: 'number', description: 'Default 50.' },
    },
    async (a) => run('history', { ...a }, { timeoutMs: 8000 }),
    'Browser history')

  tool('bb_emulate',
    'Switch the shared browser into device emulation (viewport size, device pixel ratio, touch, user agent) or leave it with mode=none. Used by the menu item 设备仿真.',
    {
      device: { type: 'string', enum: ['none', 'iphone-14', 'pixel-7', 'ipad-mini', 'galaxy-s23', 'desktop-720'], description: 'Preset. Default none.' },
      width: { type: 'number', description: 'Custom width in CSS pixels.' },
      height: { type: 'number', description: 'Custom height in CSS pixels.' },
      tabId: tabArg,
    },
    async (a) => run('emulate', { ...a }, { timeoutMs: 10000 }),
    'Device emulation')

  tool('bb_add_to_chat',
    'Put something from the browser into the conversation as a draft attachment the user can review and send: a screenshot, a region, the picked element, or the console tail. Returns what was inserted.',
    {
      kind: { type: 'string', enum: ['screenshot', 'region', 'element', 'console'], description: 'What to add.' },
      note: { type: 'string', description: 'Optional sentence to insert with it.' },
      selector: { type: 'string', description: 'For kind=element: element to describe.' },
      ref: { type: 'string', description: 'For kind=element: ref from bb_snapshot.' },
      x: { type: 'number', description: 'For kind=region: left edge.' },
      y: { type: 'number', description: 'For kind=region: top edge.' },
      width: { type: 'number', description: 'For kind=region: width.' },
      height: { type: 'number', description: 'For kind=region: height.' },
      tabId: tabArg,
    },
    async (a) => run('addToChat', { ...a }, { timeoutMs: 30000 }),
    'Add browser content to chat',
    ['kind'])

  tool('bb_open_devtools_native',
    'Explain how to reach the real Chromium DevTools for the app window, and report whether a remote debugging port is already reachable. Read-only.',
    {},
    async () => {
      const probe = async (port) => fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) })
        .then(async response => (response.ok ? { port, ok: true, info: await response.json() } : { port, ok: false }))
        .catch(() => ({ port, ok: false }))
      const [first, second] = await Promise.all([probe(9223), probe(9222)])
      const reachable = [first, second].filter(entry => entry.ok)
      return {
        reachable,
        note: reachable.length === 0
          ? 'The packaged app disables guest DevTools (devTools: !app.isPackaged). Use the in-app panel from bb_devtools; for native DevTools, move the page to the external Edge/Chrome channel with bb_external.'
          : 'A debugging endpoint is reachable; open chrome://inspect or connect Playwright to it.',
        inAppPanel: 'bb_devtools action=open',
      }
    },
    'Native DevTools availability')

  // Keep the module importable in tests without a Cordis context.
  return { hub, version: VERSION }
}
