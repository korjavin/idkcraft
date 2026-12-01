'use strict'

const Vec3 = require('vec3')
const blueprint = require('./castle')
const stance = require('./fleet-stone-stance')
const record = require('./fleet-access-record')

const directions = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)]
const CLUSTER_SIZE = 3
const key = p => [p.x, p.y, p.z].join(',')
const xz = p => [p.x, p.z].join(',')
const air = b => ['air', 'cave_air', 'void_air'].includes(b?.name)
const originalAir = (bot, job, b) => job.continuation
  ? b?.name === 'air' && Number.isSafeInteger(b.stateId) && b.stateId === bot.registry?.blocksByName?.air?.defaultState
  : air(b)

function continuationWitness(bot, st, job) {
  const { floors, clearance } = record.geometry(job)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const standing = floors.map(p => bot.blockAt(p))
  const dry = clearance.map(p => bot.blockAt(p))
  if (!standing.every((b, i) => {
    const kind = at.get(key(floors[i]))?.kind
    return (kind === 'stone' || (!i && kind === 'planks')) && stance.fullBlock(b) && blueprint.matches(kind, b.name)
  }) || !dry.every(air)) return null
  if (![...standing, ...dry].every(b => Number.isSafeInteger(b.stateId))) return null
  return { floors: standing.map(b => b.stateId), clearance: dry.map(b => b.stateId) }
}

function canBuildFromLanding(bot, st, c, landing, feet, hooks, reserved) {
  const rise = c.y - landing.y
  const p = record.vec(c)
  if (c.kind !== 'stone' || c.dy <= 1 || (rise !== 0 && rise !== 1) || p.distanceSquared(landing) > 16 ||
      hooks.columns.has(xz(p)) || reserved.has(key(p)) || !air(bot.blockAt(p)) || hooks.gate(c) || hooks.estate(p)) return false
  const floor = p.offset(0, -1, 0), b = bot.blockAt(floor)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  return at.get(key(floor))?.kind === 'stone' && stance.fullBlock(b) && blueprint.isStone(b.name) &&
    (hooks.landing || hooks.stand)(c, landing) && stance.seesTop(bot, feet, c)
}

function landingTargets(bot, st, landing, feet, hooks, reserved) {
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const targets = []
  for (const dy of [0, 1]) for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) {
    const c = at.get(key(landing.offset(dx, dy, dz)))
    if (c && canBuildFromLanding(bot, st, c, landing, feet, hooks, reserved)) targets.push(c)
  }
  // Keep the landing's own course first. An upper near block can hide the
  // farther support faces, so do the farther upper clicks while visible.
  return targets.sort((a, b) => a.y - b.y || (a.y === landing.y ? 1 : -1) *
    (record.vec(a).distanceSquared(feet) - record.vec(b).distanceSquared(feet)) || a.idx - b.idx)
}

// Candidate landing and supports must already be permanent. Only the empty
// steps are new, and each has a reachable click from the preceding stance.
function find(bot, st, area, columns, policy, hooks, reserved = new Set()) {
  if (!area || policy?.error) return null
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const stone = p => at.get(key(p))?.kind === 'stone' && blueprint.isStone(bot.blockAt(p)?.name)
  const allowed = p => !columns.has(xz(p)) && !policy?.columns.has(xz(p))
  const safePath = reserved.size ? (b, p) => !reserved.has(key(p)) && !reserved.has(key(p.offset(0, -1, 0))) &&
    !reserved.has(key(p.offset(0, 1, 0))) && hooks.safe(b, p) : hooks.safe
  const pos = bot.entity.position
  const destinations = cells.filter(c => c.kind === 'stone' && c.dy > 1 && !columns.has(xz(c)) && air(bot.blockAt(record.vec(c))) && stone(record.vec(c).offset(0, -1, 0)))
  destinations.sort((a, b) => a.y - b.y || record.vec(a).distanceSquared(pos) - record.vec(b).distanceSquared(pos) || a.idx - b.idx)
  const ready = new Map(), gates = new Map()
  const gate = c => {
    if (!gates.has(c.idx)) gates.set(c.idx, hooks.gate(c))
    return gates.get(c.idx)
  }
  function localTargets(landing) {
    const k = key(landing)
    if (!ready.has(k)) ready.set(k, landingTargets(bot, st, landing, landing.offset(0.5, 0, 0.5), { ...hooks, columns, gate }, reserved).map(key))
    return ready.get(k)
  }
  let shortest = null
  for (const extended of [false, true]) for (const c of destinations) {
    if (gate(c)) continue
    const target = record.vec(c)
    for (const rise of (extended ? [0, 1] : [0])) for (const side of directions) {
      const landing = target.plus(side).offset(0, -rise, 0)
      if (!allowed(landing) || area.visited.has(key(landing)) || !stone(landing.offset(0, -1, 0)) ||
          !hooks.stand(c, landing) || !stance.seesTop(bot, landing.offset(0.5, 0, 0.5), c)) continue
      if (extended && hooks.estate(landing)) continue
      for (const face of directions) for (const sign of [-1, 1]) {
        const along = new Vec3(face.z * sign, 0, -face.x * sign)
        const max = extended ? Math.min(record.MAX_STEPS - 1, (shortest?.stages.length ?? record.MAX_STEPS) - 1) : record.MAX_STEPS
        for (let n = 1; n <= max; n++) {
          const extra = extended ? 1 : 0
          const start = landing.plus(face).minus(along.scaled(n + extra)).offset(0, -n - 1 - extra, 0)
          if (!area.visited.has(key(start)) || !hooks.safe(bot, start)) continue
          const route = { start, along, face, target: target.offset(0, -rise, 0), stages: Array(n).fill('air') }
          if (extended) route.continuation = true
          if (record.overlaps(route, reserved)) continue
          const { steps, middle, floors } = record.geometry(route)
          if (!steps.every(({ pos, ref, stand }) => allowed(pos) && !at.has(key(pos)) && !decor.has(key(pos)) &&
              pos.y >= st.site.y && !hooks.estate(pos) && blueprint.inFootprint(st, pos) && stone(ref) && originalAir(bot, route, bot.blockAt(pos)) &&
              air(bot.blockAt(pos.offset(0, 1, 0))) && air(bot.blockAt(pos.offset(0, 2, 0))) &&
              air(bot.blockAt(stand.offset(0, 2, 0))) && stance.seesFace(bot, stand.offset(0.5, 0, 0.5), ref, face))) continue
          if (!stance.routeClear(bot, area, pos, start, safePath)) continue
          if (!extended) return route
          if (!allowed(middle) || hooks.estate(middle) || !hooks.safe(bot, middle) || !blueprint.inFootprint(st, floors[0])) continue
          const witness = continuationWitness(bot, st, route)
          if (!witness) continue
          const corridor = record.reservations(route)
          if (corridor.has(key(target)) || localTargets(landing).filter(k => !corridor.has(k)).length < CLUSTER_SIZE) continue
          route.continuation = witness
          if (rise) route.placement = target
          if (!shortest || n < shortest.stages.length) shortest = route
          break
        }
      }
    }
  }
  return shortest
}

module.exports = { find, continuationWitness, canBuildFromLanding, landingTargets, originalAir, CLUSTER_SIZE, air, key, xz }
