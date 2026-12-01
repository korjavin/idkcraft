'use strict'

const { createHash } = require('node:crypto')
const { terrain: T } = require('./temporary-egress')
const record = require('./shaft-egress-record')

const RECEIPT = '.shelter-shaft-repair'
const PROGRESS = '.shelter-shaft-repair-progress'

function signature(job) {
  return createHash('sha256').update(JSON.stringify(job)).digest('hex')
}

// Scope the surveyed repair to the old owner's capped shaft and its one
// known side spill. The receipt cannot nominate arbitrary cells or edits.
function geometry(bot, job, receipt) {
  if (!receipt || receipt.v !== 1 || receipt.owner !== job.owner || receipt.world !== job.world ||
      receipt.project !== job.project || receipt.journal !== signature(job) ||
      ![1, -1].includes(receipt.side) || !Array.isArray(receipt.current) ||
      !Array.isArray(receipt.pocketFloors) || receipt.pocketFloors.length !== job.pocket.length ||
      !receipt.pocketFloors.every(Number.isSafeInteger) ||
      receipt.pocketFloors[job.pocket.findIndex(p => T.same(p, job.base))] !== job.floor ||
      job.opened || job.pending ||
      job.proof !== 'owned' || job.cap.name !== 'cobblestone' ||
      job.supports.length !== 1 || job.supports[0] !== job.cap.y - 3) return null

  const ids = bot.registry?.blocksByName
  const air = ids?.air?.defaultState
  const dirt = ids?.dirt?.defaultState
  const grass = ids?.grass_block?.defaultState
  if (![air, dirt, grass, ids?.cobblestone?.defaultState].every(Number.isSafeInteger) ||
      job.cap.state !== ids.cobblestone.defaultState || job.landing.floor !== grass) return null
  const surveyed = [dirt, dirt, dirt, grass, dirt, dirt]
  if (receipt.current.length !== surveyed.length || !surveyed.every((state, i) => state === receipt.current[i])) return null

  const dx = (job.cap.z - job.landing.z) * receipt.side
  const dz = (job.landing.x - job.cap.x) * receipt.side
  const sideGrass = T.shift(job.cap, dx, 0, dz)
  const cover = T.shift(sideGrass, 0, 1)
  if (job.ring.find(p => T.same(p, sideGrass))?.state !== grass ||
      job.ring.find(p => T.same(p, cover))?.state !== air) return null
  const inner = T.shift(job.cap)
  const footing = T.shift(job.cap, 0, -1)
  const operations = [
    { p: cover, from: job.landing, after: air },
    { p: job.cap, from: job.landing, after: air },
    { p: T.shift(job.cap, 0, -2), from: inner, after: air },
    { p: T.shift(job.cap, 0, -3), from: inner, after: air },
    { p: footing, from: job.exit, after: air },
    { p: job.cap, from: job.exit, after: job.cap.state },
  ]
  const initial = new Map(operations.slice(0, -1).map(({ p }, i) => [T.key(p), surveyed[i]]))
  initial.set(T.key(sideGrass), surveyed.at(-1))
  return { job, receipt, operations, initial, air, dirt, grass, inner, footing, sideGrass, cover }
}

function read(bot, job) {
  try {
    const r = geometry(bot, job, record.read(bot, RECEIPT))
    if (!r) return null
    const saved = record.read(bot, PROGRESS)
    if (saved && (saved.v !== 1 || saved.journal !== r.receipt.journal ||
        saved.side !== r.receipt.side || !Number.isSafeInteger(saved.next) || saved.next < 0 ||
        saved.next > r.operations.length || (saved.pending !== null &&
          (!Number.isSafeInteger(saved.pending) || saved.next >= r.operations.length)))) return null
    r.next = saved?.next ?? 0
    r.pending = saved?.pending ?? null
    return r
  } catch (_) { return null }
}

function save(bot, r, next, pending = null) {
  if (!record.write(bot, PROGRESS, { v: 1, journal: r.receipt.journal, side: r.receipt.side, next, pending })) return false
  r.next = next
  r.pending = pending
  return true
}

function stateAt(bot, p) { return T.at(bot, p)?.stateId }

function agedSupport(bot, r, p, state) {
  // The retained surveyed dirt can age after the temporary cap is cleared.
  const opened = r.next >= 2 || (r.next === 1 && r.pending === r.dirt)
  return opened && T.same(p, r.footing) && state === r.grass &&
    stateAt(bot, r.inner) === r.air && stateAt(bot, T.shift(r.job.landing, 0, -1)) === r.grass
}

function observed(bot, r) {
  const { job, next, pending, operations, air, grass, cover, sideGrass } = r
  const expected = new Map(r.initial)
  for (const op of operations.slice(0, next)) expected.set(T.key(op.p), op.after)
  const flight = pending === null ? null : operations[next]
  if (flight && pending !== (expected.get(T.key(flight.p)) ?? flight.p.state) &&
      !(next === 4 && pending === grass)) return false
  const covered = stateAt(bot, cover) !== air
  const exact = (p, fallback) => {
    const key = T.key(p)
    const want = expected.get(key) ?? fallback
    const seen = stateAt(bot, p)
    return seen === want || (flight && T.same(p, flight.p) && seen === flight.after) ||
      (want === r.dirt && (agedSupport(bot, r, p, seen) || (!covered && T.same(p, sideGrass) && seen === grass)))
  }
  if (!job.ring.every(p => exact(p, p.state)) || !exact(job.cap, job.cap.state)) return false
  for (let y = job.base.y; y < job.cap.y; y++) {
    if (!exact(T.shift(job.base, 0, y - job.base.y), air)) return false
  }
  return job.pocket.every((p, i) => stateAt(bot, p) === air && stateAt(bot, T.shift(p, 0, 1)) === air &&
    stateAt(bot, T.shift(p, 0, -1)) === r.receipt.pocketFloors[i])
}

module.exports = { read, save, observed, stateAt, signature, RECEIPT, PROGRESS }
