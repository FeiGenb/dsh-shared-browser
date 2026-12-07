/**
 * Tab registry: who owns which tab, and how a new open reuses one.
 *
 * The client owns the actual <webview> elements and reports the tab list; this
 * module keeps the Host's view of it and enforces the rules that keep two
 * Sessions from driving the same page at the same time:
 *
 *   free   - nobody is writing to it; any Session may claim it
 *   agent  - one Session holds it; other Sessions' writes are refused
 *   human  - the user just interacted; agents may not write until it idles
 *
 * Ownership is sticky (it survives between calls) but never permanent: a
 * Session that has been silent for `transferAfterMs` may be taken over, and a
 * disposed Session releases everything it held.
 *
 * @module dsh-shared-browser/lib/tab-registry
 */

/** Operations that only read the page. @type {Set<string>} */
export const READ_OPS = new Set([
  'snapshot', 'text', 'status', 'screenshot', 'pdf', 'console', 'network',
  'comments', 'history', 'permissions', 'storage', 'wait', 'log', 'eval',
])

const MAX_RECENT_CLOSED = 20

/**
 * Canonical form of an address, so two spellings of the same page compare equal.
 *
 * The hash is kept: sites such as the offline Toolbox use `#/ap/62738` to select
 * a task card, and dropping it would make two different cards look identical.
 * @param {unknown} input - address, possibly with a trailing slash or unsorted query.
 * @returns {string} canonical key.
 */
export function canonicalUrl(input) {
  const raw = String(input ?? '').trim()
  if (raw === '') return ''
  let url
  try {
    url = new URL(raw)
  } catch {
    return raw.replace(/\/+$/u, '')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return raw
  const path = url.pathname.replace(/\/+$/u, '') || '/'
  const params = [...url.searchParams.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const search = params.length === 0
    ? ''
    : `?${params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`
  return `${url.protocol}//${url.host}${path}${search}${url.hash}`
}

/** Errors the registry raises; index.js turns them into tool results. */
export class TabConflict extends Error {
  /**
   * @param {string} code - machine tag (TAB_BUSY, TAB_HUMAN, TAB_GONE…).
   * @param {string} message - sentence the model can act on.
   * @param {Record<string, unknown>} [details] - owner, retry hint, candidates.
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'TabConflict'
    this.code = code
    this.details = details
  }
}

/** One tab, as the Host understands it. */
const EMPTY = Object.freeze({
  ownerSessionId: null,
  ownerAgentName: null,
  purpose: null,
  state: 'free',
  claimedAt: null,
  lastUsedAt: 0,
  lastHumanAt: null,
  version: 0,
})

/** Registry of tabs, owners and the recently closed list. */
export class TabRegistry {
  /** @param {{ now?: () => number }} [options] - clock injection for tests. */
  constructor(options = {}) {
    this.now = options.now ?? Date.now
    /** @type {Map<string, Record<string, any>>} */
    this.records = new Map()
    /** @type {Array<{ id: string, url: string, title: string, closedAt: number, session: string }>} */
    this.recentlyClosed = []
    /** @type {string | null} */
    this.activeTabId = null
    /** @type {number} */
    this.revision = 0
  }

  /**
   * Merge the client's tab report into the registry.
   * @param {Array<Record<string, any>>} tabs - client tab list.
   * @param {{ activeTabId?: string | null }} [meta] - focus hint.
   * @returns {{ added: number, removed: number, changed: number }} delta.
   */
  sync(tabs, meta = {}) {
    const list = Array.isArray(tabs) ? tabs : []
    const seen = new Set()
    let added = 0
    let changed = 0
    for (const tab of list) {
      const id = String(tab?.id ?? '')
      if (id === '') continue
      seen.add(id)
      const existing = this.records.get(id)
      const url = String(tab.url ?? '')
      const title = String(tab.title ?? '')
      if (existing === undefined) {
        added += 1
        this.records.set(id, {
          id,
          channel: tab.channel === 'external' ? 'external' : 'builtin',
          url,
          urlKey: canonicalUrl(url),
          title,
          loading: tab.loading === true,
          visible: tab.visible === true,
          session: typeof tab.session === 'string' ? tab.session : '',
          ...EMPTY,
          lastUsedAt: this.now(),
        })
        continue
      }
      if (existing.url !== url) {
        existing.url = url
        existing.urlKey = canonicalUrl(url)
        changed += 1
      }
      if (existing.title !== title) { existing.title = title; changed += 1 }
      existing.loading = tab.loading === true
      existing.visible = tab.visible === true
      if (typeof tab.session === 'string' && tab.session !== '') existing.session = tab.session
      else if (tab.session === '') existing.session = ''
    }
    let removed = 0
    for (const id of [...this.records.keys()]) {
      if (seen.has(id)) continue
      const record = this.records.get(id)
      this.records.delete(id)
      removed += 1
      if (record !== undefined && record.url !== '') {
        this.recentlyClosed.push({
          id,
          url: record.url,
          title: record.title,
          closedAt: this.now(),
          session: record.ownerSessionId ?? record.session ?? '',
        })
        if (this.recentlyClosed.length > MAX_RECENT_CLOSED) this.recentlyClosed.splice(0, this.recentlyClosed.length - MAX_RECENT_CLOSED)
      }
    }
    if (typeof meta.activeTabId === 'string') this.activeTabId = meta.activeTabId
    if (added + removed + changed > 0) this.revision += 1
    return { added, removed, changed }
  }

  /**
   * Register a tab the client did not report (external tabs live in another
   * process), or refresh one it did.
   * @param {{ id: string, channel?: string, url?: string, title?: string, session?: string }} tab - tab descriptor.
   * @returns {Record<string, any>} the stored record.
   */
  adopt(tab) {
    const id = String(tab?.id ?? '')
    const existing = this.records.get(id)
    if (existing !== undefined) {
      if (typeof tab.url === 'string' && tab.url !== '') {
        existing.url = tab.url
        existing.urlKey = canonicalUrl(tab.url)
      }
      if (typeof tab.title === 'string' && tab.title !== '') existing.title = tab.title
      if (typeof tab.session === 'string' && tab.session !== '') existing.session = tab.session
      return existing
    }
    const record = {
      id,
      channel: tab?.channel === 'external' ? 'external' : 'builtin',
      url: typeof tab?.url === 'string' ? tab.url : '',
      urlKey: canonicalUrl(tab?.url ?? ''),
      title: typeof tab?.title === 'string' ? tab.title : '',
      loading: false,
      visible: false,
      session: typeof tab?.session === 'string' ? tab.session : '',
      ...EMPTY,
      lastUsedAt: this.now(),
    }
    this.records.set(id, record)
    this.revision += 1
    return record
  }

  /** @returns {Array<Record<string, any>>} every known tab. */
  list() {
    return [...this.records.values()]
  }

  /** @param {string} id - tab id. @returns {Record<string, any> | undefined} the record. */
  get(id) {
    return this.records.get(String(id))
  }

  /**
   * The tab a Session is most likely working in.
   * @param {string} sessionId - asking Session ('' when unknown).
   * @param {string | null} [preferred] - explicit tab id from the tool call.
   * @returns {Record<string, any> | null} the tab, when one can be named.
   */
  resolve(sessionId, preferred = null) {
    if (typeof preferred === 'string' && preferred !== '' && this.records.has(preferred)) return this.records.get(preferred)
    const list = this.list()
    if (sessionId === '') {
      return this.activeTabId === null ? (list.length === 1 ? list[0] : null) : (this.records.get(this.activeTabId) ?? null)
    }
    const own = list.filter(tab => tab.session === sessionId)
    if (own.length === 0) return null
    const visible = own.filter(tab => tab.visible === true)
    if (visible.length > 0) return visible[visible.length - 1]
    return own[own.length - 1]
  }

  /**
   * Claim or refresh a tab for one Session.
   * @param {{ tabId?: string | null, sessionId: string, agentName?: string | null, purpose?: string | null, write?: boolean, transferAfterMs?: number }} request - who wants what.
   * @returns {{ record: Record<string, any> | null, notice?: string }} the record (null when the tab is unknown).
   * @throws {TabConflict} when another Session holds it and is still active.
   */
  acquire(request) {
    const { sessionId = '', agentName = null, purpose = null, write = true, transferAfterMs = 600000 } = request
    const record = request.tabId == null || request.tabId === '' ? null : this.records.get(String(request.tabId))
    if (record === null || record === undefined) return { record: null }
    const now = this.now()
    if (write !== true) {
      record.lastUsedAt = now
      return { record }
    }
    if (record.state === 'human') {
      throw new TabConflict('TAB_HUMAN', `页签 ${record.id} 正由用户操作（${record.url}）。等用户停手后再试，或换一个页签。`, {
        tabId: record.id,
        owner: { sessionId: null, agentName: 'user', purpose: 'manual' },
        suggest: ['wait', 'use_other_tab', 'ask_user'],
        retryAfterMs: 8000,
      })
    }
    const owner = record.ownerSessionId
    if (typeof owner === 'string' && owner !== '' && owner !== sessionId) {
      const idle = now - Number(record.lastUsedAt ?? 0)
      if (idle <= transferAfterMs) {
        throw new TabConflict('TAB_BUSY', `页签 ${record.id} 正被会话 ${shortId(owner)} 使用（${record.url}）。可以等待、换页签，或用 bb_tab claim 申请接管。`, {
          tabId: record.id,
          owner: { sessionId: owner, agentName: record.ownerAgentName, purpose: record.purpose },
          suggest: ['wait', 'use_other_tab', 'ask_user'],
          retryAfterMs: Math.max(1000, transferAfterMs - idle),
        })
      }
    }
    if (owner !== sessionId || record.state === 'free') {
      record.ownerSessionId = sessionId === '' ? null : sessionId
      record.ownerAgentName = agentName
      record.purpose = purpose ?? record.purpose ?? null
      record.claimedAt = record.claimedAt ?? now
      record.state = sessionId === '' ? 'free' : 'agent'
    }
    record.lastUsedAt = now
    record.version += 1
    return { record, notice: owner !== '' && owner !== sessionId ? `页签 ${record.id} 已从闲置会话转交（原会话 ${shortId(owner)}）。` : undefined }
  }

  /**
   * Give a tab back. Only its owner may release it.
   * @param {string} tabId - tab id.
   * @param {string} sessionId - asking Session.
   * @returns {{ released: boolean, owner: string | null }} outcome.
   */
  release(tabId, sessionId = '') {
    const record = this.records.get(String(tabId))
    if (record === undefined) return { released: false, owner: null }
    if (record.ownerSessionId === null) return { released: false, owner: null }
    if (sessionId !== '' && record.ownerSessionId !== sessionId) {
      return { released: false, owner: record.ownerSessionId }
    }
    record.ownerSessionId = null
    record.ownerAgentName = null
    record.purpose = null
    record.claimedAt = null
    record.state = 'free'
    record.version += 1
    return { released: true, owner: null }
  }

  /**
   * Forget everything a Session owned (it was disposed).
   * @param {string} sessionId - disposed Session.
   * @returns {number} how many tabs were freed.
   */
  releaseSession(sessionId) {
    let freed = 0
    for (const record of this.records.values()) {
      if (record.ownerSessionId !== sessionId) continue
      record.ownerSessionId = null
      record.ownerAgentName = null
      record.purpose = null
      record.claimedAt = null
      record.state = 'free'
      record.version += 1
      freed += 1
    }
    return freed
  }

  /**
   * Flip a tab into the human state (the user just touched it).
   * @param {string} tabId - tab id.
   * @returns {boolean} whether the tab exists.
   */
  markHuman(tabId) {
    const record = this.records.get(String(tabId))
    if (record === undefined) return false
    record.state = 'human'
    record.lastHumanAt = this.now()
    record.lastUsedAt = this.now()
    record.version += 1
    return true
  }

  /**
   * Return a tab to `free` when the user has been idle long enough.
   * @param {number} idleMs - how long "enough" is.
   * @returns {string[]} ids that were freed.
   */
  releaseIdleHumans(idleMs) {
    const now = this.now()
    const freed = []
    for (const record of this.records.values()) {
      if (record.state !== 'human') continue
      if (now - Number(record.lastHumanAt ?? 0) < idleMs) continue
      record.state = 'free'
      record.lastHumanAt = null
      record.version += 1
      freed.push(record.id)
    }
    return freed
  }

  /**
   * Find a tab a new open should reuse instead of creating another one.
   * @param {{ url: string, sessionId: string, allowOther?: boolean }} request - what is being opened.
   * @returns {{ record: Record<string, any>, reason: 'own' | 'free' | 'other' } | null} reusable tab.
   */
  findReusable({ url, sessionId = '', allowOther = false }) {
    const key = canonicalUrl(url)
    if (key === '') return null
    const candidates = this.list().filter(tab => tab.state !== 'closing' && canonicalUrl(tab.url) === key)
    if (candidates.length === 0) return null
    const own = candidates.find(tab => tab.ownerSessionId === sessionId || (tab.ownerSessionId === null && tab.session === sessionId))
    if (own !== undefined) return { record: own, reason: 'own' }
    const free = candidates.find(tab => tab.ownerSessionId === null && tab.state === 'free')
    if (free !== undefined) return { record: free, reason: 'free' }
    if (allowOther === true) {
      const other = candidates.find(tab => tab.state !== 'human')
      if (other !== undefined) return { record: other, reason: 'other' }
    }
    return null
  }

  /**
   * Pick the least recently used tab of a Session to close when it is over quota.
   * @param {string} sessionId - Session over quota.
   * @param {{ keep?: string | null }} [options] - tab to protect.
   * @returns {Record<string, any> | null} victim.
   */
  pickVictim(sessionId, options = {}) {
    const own = this.list()
      .filter(tab => tab.session === sessionId || tab.ownerSessionId === sessionId)
      .filter(tab => tab.id !== options.keep)
      .filter(tab => tab.state !== 'human')
      .sort((a, b) => Number(a.lastUsedAt ?? 0) - Number(b.lastUsedAt ?? 0))
    return own[0] ?? null
  }

  /** @param {string} sessionId - Session. @returns {number} how many tabs it owns. */
  countOwned(sessionId) {
    return this.list().filter(tab => tab.ownerSessionId === sessionId || (tab.ownerSessionId === null && tab.session === sessionId)).length
  }

  /**
   * One tab as a tool result: ownership is shown relative to the asking Session.
   * @param {Record<string, any>} record - registry record.
   * @param {string} sessionId - asking Session.
   * @returns {Record<string, unknown>} public shape.
   */
  describe(record, sessionId = '') {
    return {
      id: record.id,
      channel: record.channel,
      url: record.url,
      title: record.title,
      loading: record.loading,
      visible: record.visible,
      session: record.session,
      state: record.state,
      mine: record.ownerSessionId !== null && record.ownerSessionId === sessionId,
      owner: record.ownerSessionId === null
        ? null
        : {
            sessionId: record.ownerSessionId,
            agentName: record.ownerAgentName,
            purpose: record.purpose,
            claimedAt: record.claimedAt === null ? null : new Date(record.claimedAt).toISOString(),
            lastUsedAt: record.lastUsedAt === 0 ? null : new Date(record.lastUsedAt).toISOString(),
          },
      version: record.version,
    }
  }
}

/** Short, stable label for a Session id in messages. @param {string} id - session id. @returns {string} label. */
export function shortId(id) {
  const text = String(id ?? '')
  if (text === '') return '?'
  return text.length <= 12 ? text : `${text.slice(0, 8)}…`
}
