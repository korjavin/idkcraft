'use strict'

const Vec3 = require('vec3')
const blueprint = require('./castle')
const stance = require('./fleet-stone-stance')
const record = require('./fleet-access-record')
const wallPath = require('./fleet-wall-path')

const directions = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)]
const digFaces = [...directions, new Vec3(0, 1, 0)]
const simulatedStone = { name: 'cobblestone', boundingBox: 'block' }
const simulatedAir = { name: 'air', boundingBox: 'empty' }
const CLUSTER_SIZE = 3
const key = p => [p.x, p.y, p.z].join(',')
const xz = p => [p.x, p.z].join(',')
const air = b => ['air', 'cave_air', 'void_air'].includes(b?.name)
const originalAir = (bot, job, b) => job.continuation || job.v === 2 ? wallPath.normalAir(bot, b) : air(b)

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

function canBuildFromLanding(bot, st, c, landing, feet, hooks, reserved, projected = false) {
  const rise = c.y - landing.y
  const p = record.vec(c)
  const extent = p.distanceSquared(landing) - (projected ? rise * rise : 0)
  if (c.kind !== 'stone' || c.dy <= 1 || (rise !== 0 && rise !== 1) || extent > 16 ||
      hooks.columns.has(xz(p)) || reserved.has(key(p)) || !air(bot.blockAt(p)) || hooks.gate(c) || hooks.estate(p)) return false
  const floor = p.offset(0, -1, 0), b = bot.blockAt(floor)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  return at.get(key(floor))?.kind === 'stone' && stance.fullBlock(b) && blueprint.isStone(b.name) &&
    (hooks.landing || hooks.stand)(c, landing) && stance.seesTop(bot, feet, c)
}

function landingTargets(bot, st, landing, feet, hooks, reserved, projected = false) {
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const targets = []
  for (const dy of [0, 1]) for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) {
    const c = at.get(key(landing.offset(dx, dy, dz)))
    if (c && canBuildFromLanding(bot, st, c, landing, feet, hooks, reserved, projected)) targets.push(c)
  }
  // Keep the landing's own course first. An upper near block can hide the
  // farther support faces, so do the farther upper clicks while visible.
  return targets.sort((a, b) => a.y - b.y || (a.y === landing.y ? 1 : -1) *
    (record.vec(a).distanceSquared(feet) - record.vec(b).distanceSquared(feet)) || a.idx - b.idx)
}

function pathTargets(bot, st, job, hooks, reserved) {
  const g = wallPath.geometry(job), placed = new Map(), overlay = Object.create(bot)
  overlay.blockAt = p => placed.get(key(p)) || bot.blockAt(p)
  for (const { stand, pos, ref, face } of g.steps) {
    if (!hooks.safe(overlay, stand) || !stance.seesFace(overlay, stand.offset(0.5, 0, 0.5), ref, face)) return []
    placed.set(key(pos), simulatedStone)
  }
  const allReserved = new Set([...reserved, ...record.reservations(job)])
  return productiveTargets(overlay, st, job, hooks, allReserved, g.landing.offset(0.5, 0, 0.5))
}

function productiveTargets(bot, st, job, hooks, reserved, feet) {
  const landing = wallPath.geometry(job).landing
  const targets = landingTargets(bot, st, landing, feet, hooks, reserved, true)
    .filter(c => !reserved.has(key(record.vec(c).offset(0, landing.y - c.y, 0))))
  const course = placementSequence(bot, job, feet, targets)
  if (course.length === 8) return course
  // A near lower block can obscure work on the next course. Try the other
  // order against the same observed support and return geometry.
  const farthest = targets.toSorted((a, b) => record.vec(b).distanceSquared(feet) - record.vec(a).distanceSquared(feet) || a.idx - b.idx)
  const farFirst = placementSequence(bot, job, feet, farthest)
  return farFirst.length > course.length ? farFirst : course
}

function placementSequence(bot, job, feet, targets) {
  const effects = new Map(), overlay = Object.create(bot), found = []
  overlay.blockAt = p => effects.get(key(p)) || bot.blockAt(p)
  for (const c of targets) {
    if (!stance.seesTop(overlay, feet, c) || !cleanupVisible(overlay, job, c)) continue
    found.push(c)
    effects.set(key(c), simulatedStone)
    if (found.length === 8) break
  }
  return found
}

function cleanupVisible(bot, job, placement) {
  const effects = new Map([[key(placement), simulatedStone]]), overlay = Object.create(bot)
  overlay.blockAt = p => effects.get(key(p)) || bot.blockAt(p)
  for (const { stand, pos } of wallPath.geometry(job).steps.toReversed()) {
    const feet = stand.offset(0.5, 0, 0.5)
    if (!digFaces.some(face => stance.seesFace(overlay, feet, pos, face))) return false
    effects.set(key(pos), simulatedAir)
  }
  return true
}

function approachClear(bot, area, start, hooks, reserved) {
  const transit = hooks.transit || hooks.safe
  const clear = (b, p) => (!reserved.size || [-1, 0, 1].every(dy => !reserved.has(key(p.offset(0, dy, 0))))) && transit(b, p)
  // Ground cover may be crossed on the approach. Working from the first
  // stair stance still requires its original strict footing.
  return !!area && hooks.safe(bot, start) && stance.routeClear(bot, area, bot.entity.position, start, clear)
}

// Candidate landing and supports must already be permanent. Only the empty
// steps are new, and each has a reachable click from the preceding stance.
function find(bot, st, area, columns, policy, hooks, reserved = new Set()) {
  if (!area || policy?.error) return null
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const stone = p => at.get(key(p))?.kind === 'stone' && blueprint.isStone(bot.blockAt(p)?.name)
  const allowed = p => !columns.has(xz(p)) && !policy?.columns.has(xz(p))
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
          if (!approachClear(bot, area, start, hooks, reserved)) continue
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

function findPath(bot, st, area, columns, policy, hooks, reserved = new Set()) {
  if (!area || policy?.error) return null
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const pos = bot.entity.position
  const blocked = p => columns.has(xz(p)) || policy?.columns?.has(xz(p)) || reserved.has(key(p)) || hooks.estate(p)
  const dry = p => !blocked(p) && air(bot.blockAt(p))
  const gates = new Map(), localHooks = { ...hooks, gate(c) {
    if (!gates.has(c.idx)) gates.set(c.idx, hooks.gate(c))
    return gates.get(c.idx)
  } }
  const shapes = new Map()
  function shape(p) {
    const id = key(p)
    if (shapes.has(id)) return shapes.get(id)
    let result = null
    const floor = p.offset(0, -1, 0)
    if (p.y >= st.site.y && blueprint.inFootprint(st, p) && !blocked(floor) && dry(p) && dry(p.offset(0, 1, 0))) {
      if (wallPath.permanent(bot, at, floor) && hooks.safe(bot, p)) result = { built: true }
      else if (floor.y >= st.site.y && !at.has(key(floor)) && !decor.has(key(floor)) && wallPath.normalAir(bot, bot.blockAt(floor))) {
        const faces = directions.filter(f => {
          const ref = floor.minus(f)
          return !blocked(ref) && wallPath.permanent(bot, at, ref, true)
        })
        if (faces.length) result = { faces }
      }
    }
    shapes.set(id, result)
    return result
  }

  const targets = [], tested = new Set()
  const nearby = cells.filter(c => c.kind === 'stone' && c.dy > 1 && Math.abs(c.x - pos.x) <= 24 && Math.abs(c.z - pos.z) <= 24 &&
    !blocked(c) && air(bot.blockAt(record.vec(c))) && wallPath.permanent(bot, at, record.vec(c).offset(0, -1, 0), true))
  for (const c of nearby) for (const side of directions) for (const rise of [0, 1]) {
    const p = record.vec(c).plus(side).offset(0, -rise, 0), k = key(p)
    if (tested.has(k)) continue
    tested.add(k)
    if (area.visited.has(k) || !shape(p)?.built || !wallPath.permanent(bot, at, p.offset(0, -1, 0), true)) continue
    const hits = landingTargets(bot, st, p, p.offset(0.5, 0, 0.5), localHooks, reserved, true)
    if (hits.length >= CLUSTER_SIZE) targets.push({ p, hits })
  }
  const goals = targets.sort((a, b) => b.hits.length - a.hits.length || a.p.distanceSquared(pos) - b.p.distanceSquared(pos)).slice(0, 96)
  const queue = goals.map(({ p }) => ({ p, depth: 0, aids: 0, goal: key(p) })), seen = new Set(queue.map(n => `${key(n.p)}:${n.goal}`))
  let best = null
  function consider(node) {
    const path = [node.p], aids = []
    for (let n = node; n.next; n = n.next) {
      if (n.face) aids.push({ at: path.length, face: n.face })
      path.push(n.next.p)
    }
    const proposal = { v: 2, start: path[0], path, aids, stages: aids.map(() => 'air') }
    const g = wallPath.geometry(proposal), corridor = record.reservations(proposal)
    if ([...corridor].some(k => reserved.has(k)) || g.clearance.some(blocked)) return
    proposal.witness = wallPath.witness(bot, st, proposal)
    if (!proposal.witness || !wallPath.valid(proposal, st)) return
    const hits = pathTargets(bot, st, proposal, localHooks, reserved)
    if (hits.length < CLUSTER_SIZE) return
    if (best && (aids.length > best.aids.length || (aids.length === best.aids.length && hits.length <= best.hits))) return
    const placement = record.vec(hits[0])
    best = { ...proposal, target: placement.offset(0, g.landing.y - placement.y, 0), placement, hits: hits.length }
  }

  for (let i = 0; i < queue.length && i < 5000; i++) {
    const n = queue[i], u = n.p, current = shape(u)
    if (current.built && n.aids && area.visited.has(key(u))) {
      if ((!best || n.aids <= best.aids.length) && approachClear(bot, area, u, hooks, reserved)) consider(n)
      continue
    }
    if (n.depth >= wallPath.MAX_EDGES) continue
    const aids = n.aids + (current.built ? 0 : 1)
    if (aids > record.MAX_STEPS || (best && aids > best.aids.length)) continue
    for (const side of directions) for (const dy of [0, -1]) {
      const p = u.plus(side).offset(0, dy, 0), k = `${key(p)}:${n.goal}`
      if (seen.has(k)) continue
      const next = shape(p)
      const floorAt = !next && aids > 0 && area.visited.has(key(p)) ? p.offset(0, -1, 0) : null
      // Natural ground can anchor the first stance. It never becomes an
      // intermediate floor, a placement reference, or a permanent landing.
      const naturalStart = floorAt && p.y >= st.site.y &&
        blueprint.inFootprint(st, p) && !blocked(floorAt) && dry(p) && dry(p.offset(0, 1, 0)) &&
        wallPath.naturalRoot(bot, at, decor, floorAt) && hooks.safe(bot, p)
      if ((!next && !naturalStart) || (dy && !dry(p.offset(0, 2, 0)))) continue
      const floor = u.offset(0, -1, 0)
      const face = current.faces?.find(f => stance.seesFace(bot, p.offset(0.5, 0, 0.5), floor.minus(f), f))
      if (!current.built && !face) continue
      seen.add(k)
      if (naturalStart) {
        if (approachClear(bot, area, p, hooks, reserved)) consider({ p, next: n, face })
        continue
      }
      queue.push({ p, next: n, face, aids, depth: n.depth + 1, goal: n.goal })
    }
  }
  if (!best) return null
  const { hits, ...proposal } = best
  return proposal
}

module.exports = { find, findPath, approachClear, pathTargets, productiveTargets, cleanupVisible, continuationWitness, canBuildFromLanding, landingTargets, originalAir, CLUSTER_SIZE, air, key, xz }
