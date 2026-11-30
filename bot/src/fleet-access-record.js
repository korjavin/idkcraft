'use strict'

const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const Vec3 = require('vec3')
const castle = require('./castle')
const fleet = require('./fleet-castle')

const MAX_STEPS = 5
const latest = new Map()
const diskPath = Symbol('current fleet access file')
const materials = [...castle.STONE_ITEMS, 'dirt']
const stages = new Set(['air', 'placing', 'owned', 'removing', 'restored', 'conflict'])
const modes = new Set(['build', 'use', 'clean', 'finished'])
const same = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z
const vec = p => new Vec3(p.x, p.y, p.z)
const cell = p => !!p && [p.x, p.y, p.z].every(Number.isSafeInteger)
const direction = p => cell(p) && p.y === 0 && Math.abs(p.x) + Math.abs(p.z) === 1

// A straight stair stands beside a permanent wall. The two directions and
// first stance define every potential edit, including the direct click face.
function geometry(job) {
  const start = vec(job.start), along = vec(job.along), face = vec(job.face)
  const steps = job.stages.map((stage, i) => {
    const pos = start.plus(along.scaled(i + 1)).offset(0, i, 0)
    return { pos, ref: pos.minus(face), stand: pos.minus(along), stage, material: job.kit?.[i]?.material, state: job.kit?.[i]?.state }
  })
  const landing = steps.at(-1).ref.offset(0, 2, 0)
  return { start, steps, landing }
}

function valid(job, st) {
  if (!job || !st || job.v !== 1 || !/^[0-9a-f-]{36}$/.test(job.id) || typeof job.owner !== 'string' ||
      !['world', 'dimension', 'fleetId', 'fleetProject', 'rot', 'blueprintVersion'].every(k => job[k] === st[k]) ||
      !same(job.site, st.site) || !cell(job.start) || !cell(job.target) || !direction(job.along) || !direction(job.face) ||
      vec(job.along).dot(vec(job.face)) !== 0 || !Array.isArray(job.stages) || !job.stages.length || job.stages.length > MAX_STEPS ||
      !job.stages.every(v => stages.has(v)) || !modes.has(job.mode) || !Array.isArray(job.kit) || job.kit.length !== job.stages.length ||
      !job.kit.every(k => materials.includes(k?.material) && Number.isSafeInteger(k.state) && k.state >= 0)) return false
  if (job.mode === 'finished' && job.stages.some(s => s !== 'restored' && s !== 'air' && s !== 'conflict') ||
      job.mode === 'use' && job.stages.some(s => s !== 'owned')) return false
  const { steps, landing } = geometry(job)
  const { at } = castle.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = castle.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const key = p => [p.x, p.y, p.z].join(',')
  return castle.inFootprint(st, job.target) && job.target.y === landing.y && vec(job.target).distanceTo(landing) <= 4 &&
    at.get(key(job.target))?.kind === 'stone' && at.get(key(landing.offset(0, -1, 0)))?.kind === 'stone' &&
    steps.every(({ pos, ref }) => castle.inFootprint(st, pos) && pos.y >= st.site.y && !at.has(key(pos)) &&
      !decor.has(key(pos)) && at.get(key(ref))?.kind === 'stone')
}

function filename(bot, st) {
  const file = fleet.filename(bot, fleet.ticketOf(st))
  if (!file) throw new Error('fleet access world unavailable')
  return file + '.wall-access'
}
function read(bot, st) {
  if (!st?.fleetId) return null
  try {
    const base = filename(bot, st)
    let file = latest.get(base) || base
    const seen = new Set()
    while (!seen.has(file)) {
      seen.add(file)
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!valid(doc, st)) return { error: true }
      latest.set(base, file)
      Object.defineProperty(doc, diskPath, { value: file })
      if (doc.mode !== 'finished' || doc.stages.includes('conflict')) return doc
      file = base + '.after-' + doc.id
      if (!fs.statSync(file, { throwIfNoEntry: false })) return doc
    }
    return { error: true }
  } catch (e) { return e.code === 'ENOENT' ? null : { error: true } }
}

function publish(bot, st, proposal, previous) {
  if (!fleet.isCurrent(bot, st)) return null
  const binding = Object.fromEntries(['site', 'rot', 'blueprintVersion', 'world', 'dimension', 'fleetId', 'fleetProject'].map(k => [k, st[k]]))
  const job = { ...binding, ...proposal, v: 1, id: randomUUID(), owner: bot.username, mode: 'build', revision: 0 }
  if (!valid(job, st)) return null
  // An immutable successor filename lets any member start the next clean
  // route. Two simultaneous publishers cannot overwrite each other's work.
  const current = read(bot, st)
  if (previous ? current?.id !== previous.id || current.mode !== 'finished' || current.stages.includes('conflict') : current) return null
  const base = filename(bot, st)
  const file = previous ? base + '.after-' + previous.id : base
  const tmp = file + '.' + job.id
  try {
    fs.writeFileSync(tmp, JSON.stringify(job), { flag: 'wx', mode: 0o600, flush: true })
    fs.linkSync(tmp, file)
    return job
  } catch (_) { return null } finally { fs.rmSync(tmp, { force: true }) }
}

function update(bot, st, job, changes) {
  const old = read(bot, st)
  if (old?.owner !== bot.username || old.id !== job.id || old.revision !== job.revision || !fleet.isCurrent(bot, st)) return null
  const next = { ...old, ...changes, revision: old.revision + 1 }
  if (!valid(next, st)) return null
  const file = old[diskPath], tmp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(tmp, file)
    return next
  } catch (_) { return null } finally { fs.rmSync(tmp, { force: true }) }
}

function reservations(job) {
  const cells = new Set()
  if (!job || job.error) return cells
  const { steps, start, landing } = geometry(job)
  const add = p => cells.add([p.x, p.y, p.z].join(','))
  if (job.mode !== 'finished') {
    for (const p of [start, landing]) { add(p); add(p.offset(0, 1, 0)) }
  }
  for (const c of steps) {
    if (job.mode !== 'finished' || c.stage === 'conflict') add(c.pos)
    if (job.mode !== 'finished') { add(c.pos.offset(0, 1, 0)); add(c.pos.offset(0, 2, 0)) }
  }
  return cells
}
function protects(bot, st, pos) {
  const job = read(bot, st)
  return !!job?.error || reservations(job).has([pos.x, pos.y, pos.z].join(','))
}

module.exports = { protects, MAX_STEPS, materials, geometry, same, vec, valid, read, publish, update, reservations }
