'use strict'

const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const Vec3 = require('vec3')
const castle = require('./castle')
const fleet = require('./fleet-castle')
const wallPath = require('./fleet-wall-path')

const MAX_STEPS = 6
const chains = new Map()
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
  if (job.v === 2) return wallPath.geometry(job)
  const start = vec(job.start), along = vec(job.along), face = vec(job.face)
  const steps = job.stages.map((stage, i) => {
    const pos = start.plus(along.scaled(i + 1)).offset(0, i, 0)
    return { pos, ref: pos.minus(face), stand: pos.minus(along), stage, material: job.kit?.[i]?.material, state: job.kit?.[i]?.state }
  })
  const last = steps.at(-1)
  if (!job.continuation) return { start, steps, landing: last.ref.offset(0, 2, 0) }
  // The next riser is already permanent work. Step onto it, then use
  // the normal turn onto the wall instead of ever editing that riser.
  const top = last.pos.offset(0, 1, 0)
  const middle = top.plus(along).offset(0, 1, 0)
  const landing = middle.minus(face).offset(0, 1, 0)
  const floors = [middle.offset(0, -1, 0), landing.offset(0, -1, 0)]
  const clearance = [top, middle, landing].flatMap((p, i) => (i < 2 ? [p, p.offset(0, 1, 0), p.offset(0, 2, 0)] : [p, p.offset(0, 1, 0)]))
  return { start, steps, landing, top, middle, floors, clearance }
}

function valid(job, st) {
  if (!job || !st || (job.v !== 1 && job.v !== 2) || !/^[0-9a-f-]{36}$/.test(job.id) || typeof job.owner !== 'string' ||
      !['world', 'dimension', 'fleetId', 'fleetProject', 'rot', 'blueprintVersion'].every(k => job[k] === st[k]) ||
      !same(job.site, st.site) || !cell(job.start) || !cell(job.target) ||
      !Array.isArray(job.stages) || !job.stages.length || job.stages.length > MAX_STEPS ||
      !job.stages.every(v => stages.has(v)) || !modes.has(job.mode) || !Array.isArray(job.kit) || job.kit.length !== job.stages.length ||
      !job.kit.every(k => materials.includes(k?.material) && Number.isSafeInteger(k.state) && k.state >= 0)) return false
  if (job.mode === 'finished' && job.stages.some(s => s !== 'restored' && s !== 'air' && s !== 'conflict') ||
      job.mode === 'use' && job.stages.some(s => s !== 'owned')) return false
  if (job.v === 2 ? !wallPath.valid(job, st) : !direction(job.along) || !direction(job.face) || vec(job.along).dot(vec(job.face)) !== 0) return false
  const { steps, landing, floors, clearance } = geometry(job)
  const { at } = castle.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = castle.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const key = p => [p.x, p.y, p.z].join(',')
  if (job.continuation !== undefined) {
    const observed = (states, n) => Array.isArray(states) && states.length === n && states.every(s => Number.isSafeInteger(s) && s >= 0)
    if (!floors || steps.length >= MAX_STEPS || !observed(job.continuation?.floors, floors.length) ||
        !observed(job.continuation?.clearance, clearance.length) ||
        !['stone', 'planks'].includes(at.get(key(floors[0]))?.kind) || !castle.inFootprint(st, floors[0])) return false
  }
  return castle.inFootprint(st, job.target) && job.target.y === landing.y && vec(job.target).distanceTo(landing) <= 4 &&
    at.get(key(job.target))?.kind === 'stone' && at.get(key(landing.offset(0, -1, 0)))?.kind === 'stone' &&
    steps.every(({ pos, ref }) => castle.inFootprint(st, pos) && pos.y >= st.site.y && !at.has(key(pos)) &&
      !decor.has(key(pos)) && at.get(key(ref))?.kind === 'stone')
}

function filename(bot, st) {
  const file = fleet.workFile(bot, st)
  if (!file) throw new Error('fleet access world unavailable')
  return file + '.wall-access'
}
// Files keep their original names and format, including the first live
// route. Finished records are immutable. Re-read unfinished owners and the
// next append point, keeping only permanent conflicts from finished history.
function snapshot(bot, st) {
  const empty = { jobs: [], reserved: new Set(), tail: null }
  if (!st?.fleetId) return empty
  try {
    const base = filename(bot, st)
    let chain = chains.get(base)
    if (!chain) {
      chain = { next: base, ids: new Set(), active: new Map(), conflicts: new Set(), tail: null }
      chains.set(base, chain)
    }
    function load(file, previous) {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!valid(doc, st) || (previous ? previous.id !== doc.id : chain.ids.has(doc.id))) throw Error('invalid access chain')
      Object.defineProperty(doc, diskPath, { value: file })
      if (doc.mode === 'finished') {
        chain.active.delete(file)
        for (const k of reservations(doc)) chain.conflicts.add(k)
      } else {
        chain.active.set(file, doc)
      }
      if (!previous || chain.tail?.id === doc.id) chain.tail = doc
      return doc
    }
    for (const [file, doc] of chain.active) load(file, doc)
    while (fs.statSync(chain.next, { throwIfNoEntry: false })) {
      const doc = load(chain.next, null)
      chain.ids.add(doc.id)
      chain.next = base + '.after-' + doc.id
    }
    const jobs = [...chain.active.values()]
    const reserved = new Set(chain.conflicts)
    const active = new Set() // live jobs only; finished conflicts stay in reserved
    for (const job of jobs) for (const k of reservations(job)) { reserved.add(k); active.add(k) }
    return { jobs, reserved, active, tail: chain.tail }
  } catch (_) { return { ...empty, error: true } }
}

function read(bot, st, id) {
  const state = snapshot(bot, st)
  if (state.error) return { error: true }
  if (id) return state.jobs.find(j => j.id === id) || (state.tail?.id === id ? state.tail : null)
  return state.jobs.find(j => j.owner === bot.username) || state.tail
}

function mayStart(state, owner) {
  return !state.error && state.jobs.every(j => j.mode === 'clean' && j.owner !== owner)
}

function overlaps(route, reserved) {
  if (!reserved.size) return false
  if (reserved.has([route.target.x, route.target.y, route.target.z].join(','))) return true
  for (const k of reservations(route)) if (reserved.has(k)) return true
  return false
}

function publish(bot, st, proposal, previous) {
  if (!fleet.isCurrent(bot, st)) return null
  const binding = Object.fromEntries(['site', 'rot', 'blueprintVersion', 'world', 'dimension', 'fleetId', 'fleetProject'].map(k => [k, st[k]]))
  const job = { ...binding, ...proposal, v: proposal.v ?? 1, id: randomUUID(), owner: bot.username, mode: 'build', revision: 0 }
  if (!valid(job, st)) return null
  // An immutable successor filename lets any member start the next clean
  // route. Two simultaneous publishers cannot overwrite each other's work.
  const current = snapshot(bot, st)
  if (current.tail?.id !== previous?.id || !mayStart(current, bot.username) || overlaps(job, current.reserved)) return null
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
  const old = read(bot, st, job.id)
  if (!old || old.owner !== bot.username || old.id !== job.id || old.revision !== job.revision || !fleet.isCurrent(bot, st)) return null
  const next = { ...old, mode: changes.mode ?? old.mode, stages: changes.stages ?? old.stages, revision: old.revision + 1 }
  if (!valid(next, st)) return null
  const file = old[diskPath], tmp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(tmp, file)
    return next
  } catch (_) { return null } finally { fs.rmSync(tmp, { force: true }) }
}

// Once the last riser has been removed the straight stair no longer
// connects the landing. Cleanup of lower steps approaches from the base.
function landingReleased(job) {
  return job.v === 1 && !job.continuation && job.mode === 'clean' && job.stages.at(-1) === 'restored'
}

function reservations(job) {
  const cells = new Set()
  if (!job || job.error) return cells
  const { steps, start, landing, floors, clearance } = geometry(job)
  const add = p => cells.add([p.x, p.y, p.z].join(','))
  if (job.mode !== 'finished') {
    for (const p of landingReleased(job) ? [start] : [start, landing]) { add(p); add(p.offset(0, 1, 0)) }
    if (floors) for (const p of [...floors, ...clearance]) add(p)
    if (job.v === 2) for (const { ref } of steps) add(ref)
  }
  for (const c of steps) {
    if (job.mode !== 'finished' || c.stage === 'conflict') add(c.pos)
    if (job.mode !== 'finished') { add(c.pos.offset(0, 1, 0)); add(c.pos.offset(0, 2, 0)) }
  }
  return cells
}
// prepDig (h0lo.25): a prep clearance yields only to live jobs, not finished conflicts.
function protects(bot, st, pos, prepDig = false) {
  const state = module.exports.snapshot(bot, st) // via exports so a test double covers both reads
  const k = [pos.x, pos.y, pos.z].join(',')
  return !!state.error || (prepDig && state.active ? state.active : state.reserved).has(k)
}

module.exports = { snapshot, mayStart, overlaps, protects, MAX_STEPS, materials, geometry, same, vec, valid, read, publish, update, reservations }
