'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { fileFor, worldDimensionKey } = require('./memory-location')
const { REMEMBERED_DRY_MS } = require('./budget')

const SUFFIX = '.food-stock'
const PUBLISH_MS = 2500
const REFRESH_MS = 4000
const { CHESTS_MAX: MAX_ROWS } = require('./chest-memory')
const MAX_BYTES = MAX_ROWS * 4096
const writers = new WeakMap()
const readers = new WeakMap()

const keyOf = p => `${p.x},${p.y},${p.z}`
const recent = (at, now) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at < REMEMBERED_DRY_MS

function addRead(reads, row, now) {
  if (!row || ![row.x, row.y, row.z].every(Number.isSafeInteger) || !recent(row.at, now) ||
      !row.contents || typeof row.contents !== 'object' || Array.isArray(row.contents) ||
      !Object.entries(row.contents).every(([name, count]) => /^[a-z0-9][a-z0-9_]*$/.test(name) && Number.isSafeInteger(count) && count > 0)) return
  const key = keyOf(row)
  if (!(reads.get(key)?.at >= row.at)) {
    const { x, y, z, at, contents } = row
    reads.set(key, { x, y, z, at, contents })
  }
}

function readFile(file, world, reads, now) {
  try {
    if (fs.statSync(file).size > MAX_BYTES) return
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (doc?.v === 1 && doc.world === world && Array.isArray(doc.reads) && doc.reads.length <= MAX_ROWS) {
      for (const row of doc.reads) addRead(reads, row, now)
    }
  } catch (_) { /* unreadable is unknown */ }
}

function flush(bot, state) {
  state.timer = null
  if (writers.get(bot) !== state || worldDimensionKey(bot) !== state.world) return
  state.last = Date.now()
  const rows = [...state.reads.values()].filter(row => recent(row.at, state.last)).sort((a, b) => b.at - a.at).slice(0, MAX_ROWS)
  state.reads = new Map(rows.map(row => [keyOf(row), row]))
  const tmp = `${state.file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, world: state.world, reads: rows }))
    fs.renameSync(tmp, state.file)
  } catch (_) {
    try { fs.unlinkSync(tmp) } catch (_) { /* no file written */ }
  }
}

// Every author writes only its own small snapshot. A final observation is
// published even if another window never opens, without saving all memory.
function publish(bot, read) {
  if (!bot?.username) return
  const world = worldDimensionKey(bot)
  if (!world) return
  const file = `${fileFor(process.env, bot.username)}${SUFFIX}`
  let state = writers.get(bot)
  if (state?.file !== file || state.world !== world) {
    clearTimeout(state?.timer)
    state = { world, file, reads: new Map(), last: -Infinity, timer: null }
    readFile(file, world, state.reads, read.at)
    writers.set(bot, state)
  }
  addRead(state.reads, read, read.at)
  if (state.timer) return
  const delay = state.last + PUBLISH_MS - read.at
  if (delay <= 0) flush(bot, state)
  else state.timer = setTimeout(() => flush(bot, state), delay).unref()
}

function read(bot, now) {
  const world = bot && worldDimensionKey(bot)
  if (!world) return new Map()
  const dir = path.dirname(fileFor(process.env, bot.username))
  const prior = readers.get(bot)
  if (prior?.dir === dir && prior.world === world && now >= prior.at && now - prior.at < REFRESH_MS) return prior.reads
  const reads = new Map()
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(SUFFIX)) readFile(path.join(dir, entry.name), world, reads, now)
    }
  } catch (_) { /* storage unavailable */ }
  readers.set(bot, { dir, world, at: now, reads })
  return reads
}

module.exports = { addRead, publish, read, recent, REFRESH_MS }
