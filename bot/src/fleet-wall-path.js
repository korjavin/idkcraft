'use strict'

const Vec3 = require('vec3')
const blueprint = require('./castle')
const { fullBlock } = require('./block-shape')

const MAX_EDGES = 8
const NATURAL_ROOT = new Set(['grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'stone', 'andesite', 'diorite', 'granite', 'deepslate', 'tuff', 'calcite'])
const key = p => [p.x, p.y, p.z].join(',')
const vec = p => new Vec3(p.x, p.y, p.z)
const cell = p => !!p && [p.x, p.y, p.z].every(Number.isSafeInteger)
const cardinal = p => cell(p) && p.y === 0 && Math.abs(p.x) + Math.abs(p.z) === 1
const state = n => Number.isSafeInteger(n) && n >= 0
const air = b => ['air', 'cave_air', 'void_air'].includes(b?.name)
const normalAir = (bot, b) => b?.name === 'air' && state(b.stateId) && b.stateId === bot.registry?.blocksByName?.air?.defaultState
const unplanned = (at, decor, p) => !at.has(key(p)) && !decor.has(key(p))

function naturalRoot(bot, at, decor, floor) {
  if (!unplanned(at, decor, floor)) return null
  const b = bot.blockAt(floor)
  return NATURAL_ROOT.has(b?.name) && fullBlock(b) && state(b.stateId) &&
    String(b.getProperties?.()?.waterlogged) !== 'true' ? b : null
}

function geometry(job) {
  const feet = job.path.map(vec)
  const floors = feet.map(p => p.offset(0, -1, 0))
  const open = new Map()
  const add = (p, at) => { if (!open.has(key(p))) open.set(key(p), { p, at }) }
  for (const [i, p] of feet.entries()) {
    add(p, i)
    add(p.offset(0, 1, 0), i)
    if (feet[i + 1]?.y > p.y) add(p.offset(0, 2, 0), i + 1)
  }
  const steps = job.aids.map(({ at, face }, i) => ({ at, face: vec(face), pos: floors[at], ref: floors[at].minus(vec(face)),
    stand: feet[at - 1], stage: job.stages[i], material: job.kit?.[i]?.material, state: job.kit?.[i]?.state }))
  const corridor = [...open.values()]
  return { start: feet[0], landing: feet.at(-1), feet, floors, clearance: corridor.map(c => c.p), clearanceAt: corridor.map(c => c.at), steps }
}

function valid(job, st) {
  if (!Array.isArray(job.path) || job.path.length < 3 || job.path.length > MAX_EDGES + 1 ||
      !job.path.every(p => cell(p) && p.y >= st.site.y && blueprint.inFootprint(st, p)) ||
      new Set(job.path.map(key)).size !== job.path.length || key(job.path[0]) !== key(job.start) ||
      !Array.isArray(job.aids) || job.aids.length !== job.stages.length || job.continuation !== undefined) return false
  if (!job.path.slice(1).every((p, i) => {
    const from = job.path[i]
    return Math.abs(p.x - from.x) + Math.abs(p.z - from.z) === 1 && (p.y === from.y || p.y === from.y + 1)
  }) || !job.aids.every((a, i) => a && Number.isSafeInteger(a.at) && a.at > (job.aids[i - 1]?.at ?? 0) &&
      a.at < job.path.length - 1 && cardinal(a.face))) return false
  const g = geometry(job), { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const clear = new Set(g.clearance.map(key)), made = new Map(g.steps.map(s => [s.at, s]))
  if (!g.steps.every(s => s.pos.y >= st.site.y && !at.has(key(s.pos)) && !decor.has(key(s.pos)) && !clear.has(key(s.pos)) &&
      !clear.has(key(s.ref)) && at.get(key(s.ref))?.kind === 'stone')) return false
  if (!g.floors.every((p, i) => made.has(i) || (!clear.has(key(p)) &&
      (['stone', 'planks'].includes(at.get(key(p))?.kind) || (i === 0 && unplanned(at, decor, p)))))) return false
  const observed = (values, n) => Array.isArray(values) && values.length === n && values.every(state)
  return observed(job.witness?.floors, g.floors.length) && observed(job.witness?.clearance, g.clearance.length) &&
    observed(job.witness?.refs, g.steps.length)
}

function permanent(bot, at, p, stone = false) {
  const kind = at.get(key(p))?.kind, b = bot.blockAt(p)
  return (kind === 'stone' || (!stone && kind === 'planks')) && fullBlock(b) && blueprint.matches(kind, b.name) && state(b.stateId) ? b : null
}

function staticFloor(bot, st, at, p, index) {
  const placed = permanent(bot, at, p)
  if (placed || index !== 0 || at.has(key(p))) return placed
  return naturalRoot(bot, at, blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at, p)
}

function witness(bot, st, job) {
  const g = geometry(job), { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const made = new Map(g.steps.map(s => [s.at, s]))
  const floors = g.floors.map((p, i) => made.has(i) ? bot.blockAt(p) : staticFloor(bot, st, at, p, i))
  const clearance = g.clearance.map(p => bot.blockAt(p))
  const refs = g.steps.map(s => permanent(bot, at, s.ref, true))
  if (!floors.every((b, i) => b && (!made.has(i) || normalAir(bot, b))) ||
      !clearance.every(b => air(b) && state(b.stateId)) || !refs.every(Boolean)) return null
  const ids = blocks => blocks.map(b => b.stateId)
  return { floors: ids(floors), clearance: ids(clearance), refs: ids(refs) }
}

function exact(bot, st, job, g, through) {
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const made = new Map(g.steps.map(s => [s.at, s]))
  return g.floors.every((p, i) => {
    if (i > through) return true
    const s = made.get(i)
    if (!s) return staticFloor(bot, st, at, p, i)?.stateId === job.witness.floors[i]
    const b = bot.blockAt(p)
    return s.stage === 'owned' ? b?.name === s.material && b.stateId === s.state :
      normalAir(bot, b) && b.stateId === job.witness.floors[i]
  }) && g.clearance.every((p, i) => {
    if (g.clearanceAt[i] > through) return true
    const b = bot.blockAt(p)
    return air(b) && b.stateId === job.witness.clearance[i]
  }) && g.steps.every((s, i) => s.at > through || permanent(bot, at, s.ref, true)?.stateId === job.witness.refs[i])
}

module.exports = { MAX_EDGES, geometry, valid, witness, exact, permanent, naturalRoot, normalAir, air, key, vec }
