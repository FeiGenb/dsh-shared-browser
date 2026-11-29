#!/usr/bin/env node
/**
 * Self-check for the operation-log projection.
 *
 * Reads the real DSH session logs under `$DSH_HOME/sessions` (or the directory
 * given as the first argument), then prints what the projection found: decoded
 * bytes, events, browser operations, analysis and one exported line per format.
 * Read-only: nothing is written and nothing leaves the machine.
 *
 * Usage: node scripts/log-test.mjs [sessions-root]
 */

import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  analyzeOperations,
  collectOperations,
  decodeFrames,
  filterRecords,
  getDecoded,
  listSessions,
  parseEvents,
  toCsv,
  toJsonl,
  toMarkdown,
} from '../lib/session-log.mjs'
import { readFile } from 'node:fs/promises'

const root = process.argv[2] || join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')

const fail = (message) => {
  console.error(`FAIL ${message}`)
  process.exitCode = 1
}

const sessions = await listSessions(root)
console.log(`root: ${root}`)
console.log(`sessions: ${sessions.length}`)
if (sessions.length === 0) {
  fail('no session logs found')
  process.exit(1)
}

const fake = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01])
if (decodeFrames(fake, { maxBytes: 1024 }) !== '') fail('a broken frame must decode to an empty string')
console.log('broken frame: empty text (ok)')

/* Scan the newest logs and keep the one with the most browser operations: the
   session that opened a Browser tab is rarely the newest one. */
let best = null
for (const entry of sessions.slice(0, 40)) {
  const buffer = await readFile(entry.path)
  const text = decodeFrames(buffer)
  const events = parseEvents(text)
  const records = collectOperations(events, { session: entry.session })
  if (best === null || records.length > best.records.length) best = { entry, text, events, records }
  if (records.length >= 20) break
}
if (best === null || best.records.length === 0) {
  fail('no browser operations found in the first sessions; open a Browser tab and call a bb_* tool first')
  process.exit(1)
}

const { entry, text, events, records } = best
console.log(`session: ${entry.session}`)
console.log(`file: ${entry.path}`)
console.log(`decoded text: ${text.length} chars`)
console.log(`events: ${events.length}`)
console.log(`browser operations: ${records.length}`)

const calls = events.filter(event => event.type === 'tool/call').length
const results = events.filter(event => event.type === 'tool/result').length
console.log(`tool/call ${calls} · tool/result ${results}`)

const toolEvents = events.filter(event => event.type === 'tool/call' || event.type === 'tool/result')
if (toolEvents.some(event => typeof event.seq !== 'number')) fail('every tool event must carry a numeric seq')
for (let index = 1; index < toolEvents.length; index += 1) {
  if (toolEvents[index].seq <= toolEvents[index - 1].seq) fail(`seq must increase (${toolEvents[index - 1].seq} → ${toolEvents[index].seq})`)
}
if (records.some(record => record.ok === undefined || typeof record.tool !== 'string')) fail('records need ok + tool')
if (records.some(record => !['nav', 'read', 'input', 'capture', 'net', 'external', 'admin'].includes(record.kind))) {
  fail('every record must have a known kind')
}

const cached = await getDecoded(entry.path, { maxBytes: 8 * 1024 * 1024 })
if (cached !== text) fail('getDecoded must return the same text as decodeFrames')

const analysis = analyzeOperations(records)
console.log(`analysis: ${analysis.summary}`)
console.log(`durations: p50 ${Math.round(analysis.durations.p50)}ms · p90 ${Math.round(analysis.durations.p90)}ms · max ${Math.round(analysis.durations.max)}ms`)
console.log(`by kind: ${JSON.stringify(analysis.counts.byKind)}`)
console.log(`by channel: ${JSON.stringify(analysis.counts.byChannel)}`)
if (analysis.repeats.length > 0) {
  console.log(`repeats: ${analysis.repeats.slice(0, 3).map(entry => `×${entry.count} ${entry.tool}`).join(' · ')}`)
}
if (analysis.sequences.length > 0) {
  console.log(`sequences: ${analysis.sequences.slice(0, 3).map(entry => `${entry.tools.join(' → ')} ×${entry.count}`).join(' · ')}`)
}

const filtered = filterRecords(records, { kind: 'nav', ok: true })
console.log(`filter kind=nav ok=true: ${filtered.length}`)

const jsonl = toJsonl(records.slice(0, 3)).trim().split('\n')
for (const line of jsonl) {
  const parsed = JSON.parse(line)
  if (parsed.schema !== 'dsb.log/1') fail('every JSONL line must carry schema dsb.log/1')
}
console.log(`jsonl sample: ${jsonl[0].slice(0, 160)}`)

const sample = records.slice(0, 3)
const csv = toCsv(sample).trim().split('\n')
if (csv.length !== sample.length + 1) fail('CSV must have a header plus one row per record')
console.log(`csv: ${csv.length - 1} rows + header`)

const markdown = toMarkdown(records.slice(0, 3))
if (!markdown.startsWith('# 操作日志 / Operation log')) fail('Markdown must start with the timeline title')
console.log(`markdown: ${markdown.split('\n').length} lines`)

if (process.exitCode !== 1) console.log('OK')
