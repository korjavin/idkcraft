'use strict'

const Vec3 = require('vec3')
const { setTimeout: delay } = require('node:timers/promises')
const { goals } = require('mineflayer-pathfinder')
const { stepGen } = require('./step')
const fleet = require('./fleet-castle')
const blueprint = require('./castle')
const body = require('./body')
const flat = require('./behaviours/flat')
const { denyReason, structureOwner } = require('./behaviours/util')
const stance = require('./fleet-stone-stance')
const record = require('./fleet-access-record')
const route = require('./fleet-wall-route')
const wallPath = require('./fleet-wall-path')
const capPermit = require('./fleet-cap-permit')
const { needsFood } = require('./budget')
const { ordinaryStorageWork } = require('./behaviours/packroom')
const { geometry, same, vec } = record
const { air, originalAir, CLUSTER_SIZE, key, xz } = route
const sessions = new WeakMap()
const WALK_MS = 15000
const RETRY_MS = 30000
const SETTLE_MS = 350
const PEER_EXIT_STEPS = 3
const NO_RESERVATIONS = new Set()
const livingTypes = new Set(['player', 'mob', 'living', 'animal', 'passive', 'hostile', 'water_creature', 'ambient'])

// Keep one spendable structural stone beyond the steps and keep the ordinary
// shelter reserve. A mixed quarry haul need not contain five identical cubes.
const clustered = job => job.continuation || job.v === 2
const structuralStone = job => clustered(job) ? CLUSTER_SIZE : 1

function stairKit(bot, proposal, hooks) {
  let stone = hooks.stone() - structuralStone(proposal)
  if (stone < 0) return null
  const kit = [], items = bot.inventory.items()
  const steps = proposal.v === 2 && geometry(proposal).steps
  for (const material of record.materials) {
    const b = bot.registry?.blocksByName?.[material]
    if (!b) continue
    const count = items.filter(i => i.name === material).reduce((sum, i) => sum + i.count, 0)
    const n = Math.min(count, material === 'dirt' ? hooks.dirt() : stone, proposal.stages.length - kit.length)
    const before = kit.length
    for (let i = 0; i < n; i++) {
      let state = b.defaultState
      if (material === 'deepslate') {
        // The pillar takes the actual clicked axis on each edge.
        const face = steps ? steps[kit.length].face : proposal.face
        const axis = b.states.find(p => p.name === 'axis')?.values.indexOf(face.x ? 'x' : 'z')
        if (!(axis >= 0)) break
        state = b.minStateId + axis
      }
      if (!Number.isSafeInteger(state) || state < 0) break
      kit.push({ material, state })
    }
    if (material !== 'dirt') stone -= kit.length - before
    if (kit.length === proposal.stages.length) return kit
  }
  return null
}

// Each refusal names a short class for the fleet prep ledger (qxql.127.14).
function plan(bot, ctx, st, independent, columns, policy, hooks, state, now) {
  const cache = ctx?.castlePrep
  if (!cache) return null
  const deny = why => { cache.wallDenial = why; return null }
  if (bot.supportsGuardedDig !== true) return deny('no-guarded-dig')
  if (state.error) return deny('record-error')
  if (state.jobs.some(j => j.owner === bot.username)) return deny('own-job')
  if (independent?.cell) return deny('structure-work')
  if (independent?.gate !== 'no connected stance with a clear support face') return deny('stance-available')
  const mayStart = record.mayStart(state, bot.username)
  if (!cache.wallSearch || cache.wallSearch.tail !== state.tail?.id || cache.wallSearch.mayStart !== mayStart || now >= cache.wallSearch.until) {
    const area = cache.stoneWalkArea
    const misses = ctx.wallAccessMisses
    const searchHooks = misses?.project === st && misses.until > now
      ? { ...hooks, gate: c => misses.targets.has(key(c)) || hooks.gate(c) }
      : hooks
    const proposal = (mayStart && route.find(bot, st, area, columns, policy, searchHooks, state.reserved)) ||
      route.findPath(bot, st, area, columns, policy, hooks, state.reserved)
    cache.wallSearch = { proposal, tail: state.tail?.id, mayStart, until: now + 15000 }
  }
  const p = cache.wallSearch.proposal
  if (!p) return deny('no-route')
  const paid = p.v === 2 ? pathCandidate(bot, ctx, st, p, hooks, state.reserved) : structuralStone(p)
  if (!paid) return deny('path-closed')
  if (p.v !== 2 && !route.approachClear(bot, cache.stoneWalkArea, vec(p.start), hooks, state.reserved)) return deny('approach-blocked')
  const kit = stairKit(bot, p, hooks)
  // An active builder reserves the write lane. Independent geometry can still
  // request missing stock through the normal menu without publishing a job.
  if (!mayStart && kit) return deny('peer-builder')
  cache.wallDenial = 'offer'
  const heldDirt = clustered(p) && Number.isSafeInteger(bot.registry?.blocksByName?.dirt?.defaultState) ? hooks.dirt() : 0
  const left = paid + Math.max(0, p.stages.length - heldDirt)
  // Keep the geometry anchor on the landing course. The upper click is only
  // an offer and must be checked again after the worker reaches the landing.
  const { placement, ...proposal } = p
  return { proposal, placement, previous: state.tail, kit, funded: !!kit, left }
}

function occupied(bot, p) {
  return flat.cellOccupiedByPlayer(bot, p.x, p.y, p.z) || flat.cellOccupiedByMob(bot, p.x, p.y, p.z)
}

// A peer on the battlements can need the whole return stair even with no
// entity directly standing on the step currently being considered.
function depends(bot, st, job) {
  const { start, steps } = geometry(job)
  const entities = new Set([...Object.values(bot.entities || {}), ...Object.values(bot.players || {}).map(p => p?.entity)])
  for (const e of entities) {
    if (!e?.position || e === bot.entity || e.username === bot.username ||
        !livingTypes.has(e.type) && !e.username) continue
    const p = vec(e.position).floored()
    if (steps.some(s => s.pos.distanceTo(p) <= 1.8)) return true
    // A hostile on a distant roof does not need the stair to descend.
    // Keep the proximity guard above for every occupant during removal.
    if (job.mode === 'clean' && !e.username && e.type !== 'player' && require('./perception').HOSTILE_NAMES.has(e.name)) continue
    if (p.y > start.y && blueprint.inFootprint(st, p)) return true
  }
  return false
}

function session(ctx, job) {
  let s = sessions.get(ctx)
  if (!s || s.id !== job.id) {
    s = { id: job.id, flight: null, reached: false, retryAt: 0 }
    sessions.set(ctx, s)
  }
  return s
}

function clearWalk(bot, ctx) {
  const w = ctx.fleetCastleWalk
  if (!w?.access) return
  w.release?.()
  if (w.goal === bot.pathfinder.goal) bot.pathfinder.setGoal(null)
  if (ctx.castleGoal === w.goal) ctx.castleGoal = null
  ctx.fleetCastleWalk = null
  body.claimBody(bot, ctx, ctx.body?.owner || 'work')
}
function standing(bot, p) {
  const feet = bot.entity.position
  return bot.entity.onGround !== false && Math.abs(feet.y - p.y) < 0.1 && same(vec(feet).floored(), p)
}

const borrowedWalk = (bot, ctx) => bot.pathfinder.goal && bot.pathfinder.goal !== ctx.castleGoal && bot.pathfinder.isMoving()

function groundedRejoin(bot, here, target, safe) {
  return bot.entity.onGround === true && standing(bot, here) && stance.rejoinLanding(bot, here, target, safe)
}
function suspendedStart(bot, st, job) {
  // A peer may have swept the temporary floor under the original dig stance.
  // Keep the receipt and recheck the floor on every read from grade.
  if (job.v !== 1 || job.continuation || job.mode !== 'clean' || job.stages[0] !== 'owned' ||
      !job.stages.slice(1).every(stage => stage === 'restored' || stage === 'air') ||
      bot.entity.onGround !== true || bot.entity.position.y > st.site.y || job.start.y <= st.site.y) return false
  const { start, steps } = geometry(job)
  return exact(bot, steps[0]) && air(bot.blockAt(start.offset(0, -1, 0)))
}

// A bridge noPath, changed stance or lost face cannot own the goal menu
// continuously. Keep the durable steps protected while other work runs.
function cooling(ctx, job, now) {
  const s = sessions.get(ctx)
  return s?.id === job.id && s.retryAt > now
}
function hold(bot, ctx, job) {
  clearWalk(bot, ctx)
  const s = session(ctx, job)
  s.fallSince = null
  s.retryAt = Date.now() + RETRY_MS
  return false
}
// A successful native descent can coast over the edge. Only settled
// contact with the verified landing earns an early retry. Removal still
// requires the original exact stance.
function settledNeighbor(bot, ctx, walk, target, hooks, now) {
  const here = vec(bot.entity.position).floored()
  if (walk.rejoined || ctx.lastPathStatus !== 'success' || bot.pathfinder.isMoving() ||
      !groundedRejoin(bot, here, target, hooks.safe)) {
    walk.settle = null
    return false
  }
  if (!same(walk.settle?.pos, here)) walk.settle = { pos: here, since: now }
  return now - walk.settle.since >= SETTLE_MS
}

function go(bot, ctx, st, job, p, hooks, cleanup = false) {
  const w = ctx.fleetCastleWalk
  if (standing(bot, p)) { clearWalk(bot, ctx); return true }
  if (borrowedWalk(bot, ctx)) return hold(bot, ctx, job)
  if (!hooks.safe(bot, p)) return hold(bot, ctx, job)
  const now = Date.now()
  let rejoined = false
  if (w?.access && same(w.goal, p)) {
    const noPath = now > w.since + 1000 && !bot.pathfinder.isMoving() && ctx.lastPathStatus === 'noPath'
    if (w.goal !== bot.pathfinder.goal || now >= w.until || noPath) return hold(bot, ctx, job)
    if (!cleanup || !settledNeighbor(bot, ctx, w, p, hooks, now)) return false
    rejoined = true
  }
  clearWalk(bot, ctx)
  const goal = new goals.GoalBlock(p.x, p.y, p.z)
  ctx.fleetCastleWalk = { project: st, goal, gen: stepGen(ctx), access: true, stone: -1, since: now,
    until: rejoined ? w.until : now + WALK_MS, rejoined }
  ctx.castleGoal = goal
  body.claimBody(bot, ctx, ctx.body?.owner || 'work', { fleetSiteWalk: true, egressWalk: true })
  bot.pathfinder.setGoal(goal)
  if (rejoined) console.log(`castle access rejoin from=${key(w.settle.pos)} stand=${key(p)}`)
  return false
}

function mark(bot, st, job, i, stage) {
  return record.update(bot, st, job, { stages: job.stages.map((s, j) => i === j ? stage : s) })
}

function active(bot, ctx, st, gen) {
  return ctx.castle === st && ctx.work && !ctx.paused && !ctx.lead && ctx.step === 'castle' && ctx.body?.owner === 'work' &&
    stepGen(ctx) === gen && fleet.isCurrent(bot, st)
}

function exact(bot, step) {
  const b = bot.blockAt(step.pos)
  return b?.name === step.material && b.stateId === step.state
}

// A legacy straight stair can survive a later permanent course that fills
// its old landing. Keep the owned aids in the journal and use normal cleanup.
function obsoleteUse(bot, ctx, st, job, departure = null) {
  if (!job || job.mode !== 'use' || clustered(job) || job.owner !== bot.username ||
      st.phase !== 'prep' || st.parked || bot.supportsGuardedDig !== true || !ordinaryStorageWork(ctx) ||
      !active(bot, ctx, st, stepGen(ctx)) || bot.isSleeping || bot.currentWindow || needsFood(bot) ||
      ctx.inShelter || ctx.retreat || ctx.breath || ctx.temporaryEgressGoal || st.quarryEntrance ||
      ctx.sleepInFlight || bot.targetDigBlock || ctx.digInFlight || ctx.placeInFlight || ctx.castleBuildFlight ||
      ctx.castleFetchInFlight || ctx.craftInFlight || ctx.stockpileInFlight || ctx.eatInFlight || ctx.equipInFlight ||
      sessions.get(ctx)?.flight || (ctx.fleetCastleWalk && ctx.fleetCastleWalk !== departure) ||
      (bot.pathfinder.goal && bot.pathfinder.goal !== departure?.goal) || (!departure && bot.pathfinder.isMoving?.())) return false
  const { landing, steps } = geometry(job)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  // A later floor can also close the jump above the final riser while
  // leaving the landing itself empty. Require a matching blueprint block.
  const jump = steps.at(-1).pos.offset(0, 3, 0)
  return !!(wallPath.permanent(bot, at, landing, true) || wallPath.permanent(bot, at, jump)) &&
    air(bot.blockAt(vec(job.target))) && steps.every(step => exact(bot, step)) && !depends(bot, st, job)
}

function continuationOpen(bot, st, job, hooks) {
  const { floors, clearance } = geometry(job)
  const witness = route.continuationWitness(bot, st, job)
  if (!witness || !witness.floors.every((v, i) => v === job.continuation.floors[i]) ||
      !witness.clearance.every((v, i) => v === job.continuation.clearance[i])) return false
  const permit = capPermit.read(bot, st)
  if (permit?.error || floors.some(p => permit?.columns.has(xz(p)) || hooks.estate(p))) return false
  return unoccupied(bot, clearance)
}

function unoccupied(bot, cells) {
  const others = Object.assign(Object.create(bot), {
    players: Object.fromEntries(Object.entries(bot.players || {}).filter(([, p]) =>
      p?.entity && p.entity !== bot.entity && p.username !== bot.username && p.entity.username !== bot.username)),
  })
  return !cells.some(p => occupied(others, p))
}

function pathOpen(bot, st, job, hooks, through = Infinity) {
  const g = geometry(job), permit = capPermit.read(bot, st)
  const clearance = g.clearance.filter((_, i) => g.clearanceAt[i] <= through)
  const corridor = [...g.floors.slice(0, through + 1), ...clearance, ...g.steps.filter(s => s.at <= through).map(s => s.ref)]
  return !permit?.error && !corridor.some(p => permit?.columns?.has(xz(p)) || hooks.estate(p)) &&
    wallPath.exact(bot, st, job, g, through) && unoccupied(bot, clearance)
}

function pathCandidate(bot, ctx, st, job, hooks, reserved) {
  if (record.overlaps(job, reserved) || !pathOpen(bot, st, job, hooks)) return 0
  const area = ctx.castlePrep?.stoneWalkArea
  const { start, floors, clearance, steps } = geometry(job), p = job.placement || job.target
  if ([...floors, ...clearance, ...steps.map(s => s.ref)].some(q => hooks.columns.has(xz(q)))) return 0
  if (!route.approachClear(bot, area, start, hooks, reserved)) return 0
  const targets = route.pathTargets(bot, st, job, hooks, reserved).filter(c => !hooks.estate(c, true))
  return targets.length >= CLUSTER_SIZE && targets.some(c => same(c, p)) ? targets.length : 0
}

// Baritone ends a one-block drop before the falling body is settled. A
// forward tap from rest limits momentum across the one-cell permanent step.
async function descendStep(bot, ctx, st, job, from, to, open, onLip) {
  if (borrowedWalk(bot, ctx) ||
      typeof bot.lookAt !== 'function' || typeof bot.setControlState !== 'function' || bot.getControlState?.('forward')) return hold(bot, ctx, job)
  clearWalk(bot, ctx)
  const gen = stepGen(ctx)
  let pressed = false
  const release = () => {
    if (!pressed) return
    pressed = false
    bot.setControlState('forward', false)
  }
  const walk = { project: st, goal: null, gen, access: true, stone: -1, release }
  ctx.fleetCastleWalk = walk
  body.claimBody(bot, ctx, ctx.body?.owner || 'work', { fleetSiteWalk: true, egressWalk: true })
  const live = () => ctx.fleetCastleWalk === walk && active(bot, ctx, st, gen)
  const within = p => [from, to].some(q => Math.floor(p.x) === q.x && Math.floor(p.z) === q.z)
  const done = () => bot.entity.onGround === true && standing(bot, to) && Math.hypot(bot.entity.velocity?.x || 0, bot.entity.velocity?.z || 0) < 0.045
  try {
    await bot.lookAt(new Vec3(to.x + 0.5, bot.entity.position.y + 1.62, to.z + 0.5), true)
    const until = Date.now() + 2500
    while (live() && Date.now() < until && open()) {
      const { position: p, velocity: v, onGround } = bot.entity
      if (!within(p) || p.y < to.y || p.y > from.y + 0.02) {
        // A turned cleanup can land over the next edge while still touching
        // its exact dig stance. Release the tap and let the owned walk rejoin.
        if (onLip?.(vec(p).floored())) return false
        break
      }
      if (done()) return true
      if (onGround === true && Math.hypot(v?.x || 0, v?.z || 0) < 0.045) {
        pressed = true
        bot.setControlState('forward', true)
        await delay(50)
        release()
      }
      await delay(120)
    }
    if (live()) hold(bot, ctx, job)
    return false
  } finally {
    if (ctx.fleetCastleWalk === walk) clearWalk(bot, ctx)
  }
}

function settlingFall(s) {
  const now = Date.now()
  s.fallSince ??= now
  return now - s.fallSince < SETTLE_MS
}

function resumeDescent(bot, ctx, st, job, hooks, path, i, open = () => continuationOpen(bot, st, job, hooks), digStand, sideSupport) {
  const s = session(ctx, job)
  const { position: p, onGround } = bot.entity
  const here = vec(p).floored()
  const landing = path.at(-1), walk = ctx.fleetCastleWalk
  const returning = walk?.accessReturn === job.id && walk.project === st && walk.gen === stepGen(ctx) &&
    walk.goal === bot.pathfinder.goal && same(walk.goal, landing)
  const descend = (from, to) => flight(s, () => descendStep(bot, ctx, st, job, from, to, open,
    same(to, digStand) ? here => groundedRejoin(bot, here, to, hooks.safe) : undefined))
  if (onGround === true && i > 0) {
    s.fallSince = null
    descend(path[i], path[i - 1])
    return false
  }
  // The owned return can finish horizontally before its one-block landing.
  if (returning && onGround === false && here.x === landing.x && here.z === landing.z &&
      p.y >= landing.y && p.y <= landing.y + 1.02 && settlingFall(s)) return false
  for (let n = 1; n < path.length; n++) {
    const from = path[n], to = path[n - 1]
    if (from.y === to.y) continue
    const lip = to.offset(0, 1, 0)
    if (here.x !== lip.x || here.z !== lip.z || p.y < to.y || p.y > from.y + 0.02) continue
    if (onGround === false) {
      if (returning) clearWalk(bot, ctx)
      if (settlingFall(s)) return false
    }
    // The feet can cross the edge while the hitbox still rests on the
    // upper floor. Keep descending along this certified cardinal edge.
    if (onGround === true && standing(bot, lip) && stance.rejoinLanding(bot, lip, from, hooks.safe)) {
      s.fallSince = null
      descend(from, to)
      return false
    }
  }
  if (sideSupport) {
    s.fallSince = null
    return goPath(bot, ctx, st, job, sideSupport, hooks, true)
  }
  // Fight or another task can leave the actor on a separate upper floor.
  // Rejoin from witnessed footing, while excluding ambiguous route columns.
  const outside = !path.some(q => q.x === here.x && q.z === here.z)
  const grounded = onGround === true && standing(bot, here) && hooks.safe(bot, here) && stance.fullBlock(bot.blockAt(here.offset(0, -1, 0)))
  if (outside && (grounded || (returning && onGround === false && bot.pathfinder.isMoving()))) {
    s.fallSince = null
    go(bot, ctx, st, job, landing, hooks)
    const current = ctx.fleetCastleWalk
    if (current?.access && same(current.goal, landing)) current.accessReturn = job.id
    return false
  }
  return hold(bot, ctx, job)
}

function walkContinuation(bot, ctx, st, job, hooks, descending = false) {
  const g = geometry(job)
  const path = [g.top, g.middle, g.landing]
  const i = path.findIndex(p => standing(bot, p))
  const walk = ctx.fleetCastleWalk
  const pending = walk?.continuation === job.id && walk.goal === bot.pathfinder.goal
  if (descending && bot.entity.onGround === true && (i === 0 || (i < 0 && bot.entity.position.y <= g.top.y))) return true
  if (descending && bot.entity.position.y < g.top.y) return false
  if (!continuationOpen(bot, st, job, hooks) || !g.steps.every(s => s.stage === 'owned' && exact(bot, s))) return hold(bot, ctx, job)
  if (descending) return resumeDescent(bot, ctx, st, job, hooks, path, i)
  if (i === path.length - 1) return true
  const next = i < 0 ? (pending ? vec(walk.goal) : g.top) : path[i + 1]
  go(bot, ctx, st, job, next, hooks)
  const current = ctx.fleetCastleWalk
  if (current?.access && same(current.goal, next)) current.continuation = job.id
  return false
}

// While a peer depends on this route, its owner can descend without taking
// away any blocks. Two elevated cleaners can thus both reach their ground
// starts. Only walk down one still-owned riser at a time.
function descentStand(bot, ctx, job) {
  if (job.v === 2) {
    const path = usablePath(geometry(job))
    const i = groundedIndex(bot, path)
    return i > 0 ? path[i - 1] : null
  }
  const { steps, landing } = geometry(job)
  const w = ctx.fleetCastleWalk
  const upper = steps.findLastIndex(c => c.stage === 'owned' && exact(bot, c) && standing(bot, c.pos.offset(0, 1, 0)))
  let next
  if (upper >= 0 && (upper === 0 || (steps[upper - 1].stage === 'owned' && exact(bot, steps[upper - 1])))) next = steps[upper].stand
  else if (standing(bot, landing) && steps.at(-1).stage === 'owned' && exact(bot, steps.at(-1))) next = steps.at(-1).pos.offset(0, 1, 0)
  else if (w?.descent === job.id && w.goal === bot.pathfinder.goal && !standing(bot, w.goal) &&
      (same(w.goal, job.start) || steps.some(c => c.stage === 'owned' && exact(bot, c) && same(w.goal, c.pos.offset(0, 1, 0))))) next = vec(w.goal)
  return next
}

function peerExitPoint(bot, p, hooks, permit, reserved, corridor) {
  const floor = bot.blockAt(p.offset(0, -1, 0))
  const space = [-1, 0, 1].map(dy => p.offset(0, dy, 0))
  return hooks.safe(bot, p) && stance.fullBlock(floor) &&
    String(floor.getProperties?.()?.waterlogged) !== 'true' && !/(?:^|_)(?:sand|gravel|concrete_powder)$/.test(floor.name) &&
    !space.some(q => (reserved.has(key(q)) && !corridor.has(key(q))) || permit?.columns.has(xz(q)) || hooks.estate(q)) &&
    unoccupied(bot, space.slice(1))
}

function peerExitPath(bot, st, job, hooks, permit, reserved) {
  const g = geometry(job)
  const feet = vec(bot.entity.position).floored()
  const standingOn = g.steps.find(s => s.stage === 'owned' && exact(bot, s) && same(feet, s.pos.offset(0, 1, 0)))
  if (!standingOn) return null
  const climb = job.v === 2 ? usablePath(g) : [g.start, ...g.steps.map(s => s.pos.offset(0, 1, 0))]
  const index = climb.findIndex(p => same(p, feet))
  if (index <= 0) return null
  const descent = climb.slice(0, index + 1).reverse()
  if (job.v === 2 ? !pathOpen(bot, st, job, hooks, index) :
    g.steps.slice(0, index).some(s => s.stage !== 'owned' || !exact(bot, s))) return null
  const corridor = record.reservations(job)
  if (!descent.every((p, i) => peerExitPoint(bot, p, hooks, permit, reserved, corridor) &&
      (!i || stance.stepClear(bot, descent[i - 1], p)))) return null

  const queue = [[g.start]], seen = new Set([key(g.start)])
  for (const path of queue) {
    const p = path.at(-1)
    if (path.length > 1 && g.steps.every(s => s.pos.distanceTo(p) > 1.8) &&
        (p.y <= g.start.y || !blueprint.inFootprint(st, p))) return descent.concat(path.slice(1))
    if (path.length > PEER_EXIT_STEPS) continue
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, -1]) {
      const to = p.offset(dx, dy, dz), k = key(to)
      if (seen.has(k)) continue
      if (peerExitPoint(bot, to, hooks, permit, reserved, NO_RESERVATIONS) && stance.stepClear(bot, p, to)) {
        seen.add(k)
        queue.push([...path, to])
      }
    }
  }
  return null
}

function yieldPeerAid(bot, ctx, st, hooks, state, permit) {
  const walk = ctx.fleetCastleWalk, previous = walk?.peerAid
  const cancel = () => {
    if (previous) clearWalk(bot, ctx)
    return false
  }
  if (!active(bot, ctx, st, stepGen(ctx)) || bot.supportsGuardedDig !== true || needsFood(bot) || bot.entity.isInWater ||
      ctx.retreat || ctx.breath || ctx.eatInFlight || ctx.placeInFlight || ctx.digInFlight ||
      ctx.buildCellsInFlight || ctx.castleBuildFlight || ctx.castleFetchInFlight || ctx.castleFetchMine ||
      (walk && !previous) || (bot.pathfinder.goal && bot.pathfinder.goal !== walk?.goal) ||
      (previous && (walk.project !== st || walk.gen !== stepGen(ctx) || walk.goal !== bot.pathfinder.goal))) return cancel()
  const { jobs, reserved, error } = state
  if (error || permit?.error || jobs.some(j => j.owner === bot.username)) return cancel()
  const feet = vec(bot.entity.position).floored()
  const job = jobs.find(j => j.owner !== bot.username && j.mode === 'clean' && fleet.role({ username: j.owner }) === 'member' &&
    (previous ? previous.id === j.id && previous.owner === j.owner && previous.revision === j.revision :
      geometry(j).steps.some(s => s.stage === 'owned' && same(feet, s.pos.offset(0, 1, 0)))))
  if (!job || cooling(ctx, job, Date.now()) || (!previous && bot.entity.onGround !== true)) return cancel()
  const path = previous?.path || peerExitPath(bot, st, job, hooks, permit, reserved)
  if (!path) return cancel()
  const now = Date.now()
  const at = path.findIndex(p => bot.entity.onGround === true && standing(bot, p))
  if ((at < 0 && !previous) || at === path.length - 1) return cancel()
  const fromIndex = at >= 0 ? at : previous.target - 1
  const [from, to] = path.slice(fromIndex)
  const corridor = record.reservations(job)
  const states = p => [-1, 0, 1].map(dy => bot.blockAt(p.offset(0, dy, 0))?.stateId)
  const witness = previous?.witness || path.map(states)
  if (!path.slice(fromIndex).every((p, i) => peerExitPoint(bot, p, hooks, permit, reserved, corridor) &&
      states(p).every((state, n) => Number.isSafeInteger(state) && state === witness[fromIndex + i][n]) &&
      (!i || stance.stepClear(bot, path[fromIndex + i - 1], p)))) return cancel()
  if (at < 0) {
    const crossing = [from, to].some(p => p.x === feet.x && p.z === feet.z) && feet.y >= to.y && feet.y <= from.y + 1
    return previous && crossing && !bot.entity.onGround && now < walk.until ? true : cancel()
  }
  go(bot, ctx, st, job, to, hooks)
  const issued = ctx.fleetCastleWalk
  if (!issued?.access || !same(issued.goal, to)) return false
  issued.peerAid = { id: job.id, owner: job.owner, revision: job.revision, path, witness, target: at + 1 }
  issued.release = () => {
    if (ctx.fleetCastleWalk !== issued) return
    if (issued.goal === bot.pathfinder.goal) bot.pathfinder.setGoal(null)
    if (ctx.castleGoal === issued.goal) ctx.castleGoal = null
    ctx.fleetCastleWalk = null
  }
  return true
}

function cellAllowed(bot, ctx, st, job, i, hooks) {
  const { steps } = geometry(job)
  const { pos, ref, stand, face } = steps[i]
  const policy = capPermit.read(bot, st)
  if (policy?.error || policy?.columns?.has(xz(pos)) || hooks.estate(pos, true) || !standing(bot, stand) ||
      !hooks.safe(bot, stand) || !originalAir(bot, job, bot.blockAt(pos)) || !air(bot.blockAt(pos.offset(0, 1, 0))) ||
      !air(bot.blockAt(pos.offset(0, 2, 0))) || occupied(bot, pos) || occupied(bot, pos.offset(0, 1, 0))) return false
  if (job.v === 2 ? bot.entity.onGround !== true || borrowedWalk(bot, ctx) || !pathOpen(bot, st, job, hooks) :
    job.continuation && !continuationOpen(bot, st, job, hooks)) return false
  return blueprint.isStone(bot.blockAt(ref)?.name) && stance.seesFace(bot, bot.entity.position, ref, face || vec(job.face)) &&
    (i === 0 || exact(bot, steps[i - 1]))
}

async function place(bot, ctx, st, job, i, hooks) {
  const step = geometry(job).steps[i]
  const { pos, ref, material, face } = step
  const item = bot.inventory.items().find(v => v.name === material)
  const funded = () => material === 'dirt' ? hooks.dirt() >= 1 && (!clustered(job) || hooks.stone() >= structuralStone(job)) : hooks.stone() > structuralStone(job)
  if (!item || !funded()) { record.update(bot, st, job, { mode: 'clean' }); return }
  const gen = stepGen(ctx)
  await bot.equip(item, 'hand')
  let pending = null
  const canPlace = () => {
    if (!active(bot, ctx, st, gen) || st.phase !== 'prep' || bot.heldItem?.name !== material ||
        (clustered(job) && !funded()) || !cellAllowed(bot, ctx, st, job, i, hooks)) return false
    const current = record.read(bot, st, job.id)
    if (current?.id !== job.id || current.mode !== 'build' || current.stages[i] !== (pending ? 'placing' : 'air')) return false
    if (!pending) pending = mark(bot, st, current, i, 'placing')
    return !!pending
  }
  try {
    await bot.placeBlock(bot.blockAt(ref), face || vec(job.face), { canPlace })
    if (pending && exact(bot, step) && mark(bot, st, pending, i, 'owned')) {
      ctx.castlePrep = null
      console.log(`castle access placed ${key(pos)}`)
    }
  } catch (e) {
    if (pending) console.log(`castle access placement unconfirmed at ${key(pos)}`)
    else if (e?.code !== 'STALE_INTERACTION') throw e
  }
}

async function remove(bot, ctx, st, job, i, hooks) {
  const step = geometry(job).steps[i]
  const { pos, stand, material, state } = step
  const gen = stepGen(ctx)
  let pending = null
  const canDig = () => {
    const doc = record.read(bot, st, job.id), block = bot.blockAt(pos)
    const owned = { ...ctx, recovery: false, castleClear: false, castleSill: false, placedByBot: new Set([key(pos)]), placedNames: new Map([[key(pos), material]]) }
    if (!active(bot, ctx, st, gen) || doc?.id !== job.id || doc.mode !== 'clean' || doc.stages[i] !== (pending ? 'removing' : 'owned') ||
        !exact(bot, step) || !standing(bot, stand) || !hooks.safe(bot, stand) ||
        (job.v === 2 && (bot.entity.onGround !== true || borrowedWalk(bot, ctx) || !pathOpen(bot, st, job, hooks, step.at - 1))) ||
        depends(bot, st, job) || occupied(bot, pos) || occupied(bot, pos.offset(0, 1, 0)) || hooks.estate(pos, true) ||
        structureOwner(ctx, pos, block.name) || denyReason(bot, block, owned, pos)) return false
    const policy = capPermit.read(bot, st)
    return !policy?.error && !policy?.columns?.has(xz(pos))
  }
  if (!canDig()) return hold(bot, ctx, job)
  const guard = { expectedStateId: state, dimension: st.dimension, accessOwner: job.id,
    consume() {
      if (!canDig() || pending) return false
      pending = mark(bot, st, job, i, 'removing')
      return !!pending
    } }
  await bot.dig(bot.blockAt(pos), undefined, undefined, canDig, guard)
  if (pending && originalAir(bot, job, bot.blockAt(pos)) && mark(bot, st, pending, i, 'restored')) {
    ctx.castlePrep = null
    console.log(`castle access restored ${key(pos)}`)
  }
}

function flight(s, operation) {
  s.flight = operation().catch(e => console.log(`castle access held: ${e?.message || 'interaction unavailable'}`)).finally(() => { s.flight = null })
}

function usablePath({ feet, steps }) {
  return feet.slice(0, steps.find(s => s.stage !== 'owned')?.at ?? feet.length)
}

function groundedIndex(bot, path) {
  return bot.entity.onGround === true ? path.findIndex(p => standing(bot, p)) : -1
}

function goPath(bot, ctx, st, job, next, hooks, cleanup) {
  go(bot, ctx, st, job, next, hooks, cleanup)
  const current = ctx.fleetCastleWalk
  if (current?.access && same(current.goal, next)) current.pathAccess = job.id
  return false
}

function walkPath(bot, ctx, st, job, hooks, path, to) {
  const open = () => pathOpen(bot, st, job, hooks, path.length - 1)
  if (borrowedWalk(bot, ctx) || !open()) return hold(bot, ctx, job)
  const i = groundedIndex(bot, path)
  if (i === to) { clearWalk(bot, ctx); return true }
  const w = ctx.fleetCastleWalk
  const pending = w?.pathAccess === job.id && w.gen === stepGen(ctx) && w.goal === bot.pathfinder.goal && path.some(p => same(p, w.goal))
  const cleanup = job.mode === 'clean', digStand = cleanup && path[to]
  const here = vec(bot.entity.position).floored()
  const rejoin = i < 0 && !pending && digStand && groundedRejoin(bot, here, digStand, hooks.safe)
  // The center may be over air while the body still touches one exact floor.
  // Begin a side rejoin only on the already-verified owned path.
  const contacts = i < 0 && !pending && !rejoin && cleanup && bot.entity.onGround === true && active(bot, ctx, st, stepGen(ctx))
    ? path.filter(p => groundedRejoin(bot, here, p, hooks.safe)) : []
  const sideSupport = contacts.length === 1 ? contacts[0] : null
  if (i > to || (i < 0 && !pending && !rejoin && cleanup && (sideSupport || bot.entity.position.y > path[0].y))) {
    return resumeDescent(bot, ctx, st, job, hooks, path, i, open, digStand, sideSupport)
  }
  if (i < 0 && !pending && bot.entity.onGround !== true) return false
  const next = rejoin ? digStand : i < 0 && pending ? vec(w.goal) : path[i + 1]
  return goPath(bot, ctx, st, job, next, hooks, cleanup)
}

function cleanPath(bot, ctx, st, job, hooks, choice) {
  const g = geometry(job)
  for (const [i, step] of g.steps.entries()) {
    if (step.stage !== 'owned') continue
    const b = bot.blockAt(step.pos)
    if (Number.isSafeInteger(b?.stateId) && (b.name !== step.material || b.stateId !== step.state)) {
      mark(bot, st, job, i, originalAir(bot, job, b) ? 'restored' : 'conflict')
      return true
    }
  }
  const path = usablePath(g)
  if (depends(bot, st, job)) {
    if (choice.cell || choice.independent?.funded) { clearWalk(bot, ctx); return false }
    walkPath(bot, ctx, st, job, hooks, path, 0)
    return true
  }
  const i = g.steps.findLastIndex(s => s.stage === 'owned' && s.at < path.length)
  if (i < 0) {
    if (job.stages.includes('owned')) hold(bot, ctx, job)
    else { clearWalk(bot, ctx); if (record.update(bot, st, job, { mode: 'finished' })) console.log('castle access finished') }
    return true
  }
  const step = g.steps[i]
  if (walkPath(bot, ctx, st, job, hooks, path, step.at - 1)) flight(session(ctx, job), () => remove(bot, ctx, st, job, i, hooks))
  return true
}

function tick(bot, ctx, st, choice, job, hooks) {
  const { offer, independent } = choice
  if (!job || job.mode === 'finished') {
    if (!offer?.funded || !active(bot, ctx, st, stepGen(ctx))) return false
    const snapshot = record.snapshot(bot, st)
    if (snapshot.error || (offer.proposal.v === 2
      ? !pathCandidate(bot, ctx, st, { ...offer.proposal, placement: offer.placement }, hooks, snapshot.reserved)
      : !route.approachClear(bot, ctx.castlePrep?.stoneWalkArea, vec(offer.proposal.start), hooks, snapshot.reserved))) return false
    if (offer.proposal.continuation) {
      const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
      const target = at.get(key(offer.placement || offer.proposal.target))
      const { landing } = geometry(offer.proposal)
      const { reserved } = snapshot
      if (!target || hooks.estate(target, true) || !continuationOpen(bot, st, offer.proposal, hooks) ||
          !route.canBuildFromLanding(bot, st, target, landing, landing.offset(0.5, 0, 0.5), hooks, reserved)) {
        if (ctx.castlePrep) ctx.castlePrep.wallSearch = null
        return false
      }
    }
    job = record.publish(bot, st, { ...offer.proposal, kit: offer.kit }, offer.previous)
    if (!job) return true
    console.log(`castle access started steps=${job.stages.length} landing=${key(geometry(job).landing)}${clustered(job) ? ' continued=true' : ''}${job.v === 2 ? ` edges=${job.path.length - 1}` : ''}`)
  }
  if (job.error || job.owner !== bot.username) return false
  const s = session(ctx, job)
  if (s.flight) return true
  if (bot.entity.onGround === true && obsoleteUse(bot, ctx, st, job)) {
    const feet = vec(bot.entity.position).floored()
    const floor = bot.blockAt(feet.offset(0, -1, 0))
    if (Math.abs(bot.entity.position.y - feet.y) < 0.02 && hooks.safe(bot, feet) &&
        stance.fullBlock(floor) && String(floor.getProperties?.()?.waterlogged) !== 'true') {
      if (record.update(bot, st, job, { mode: 'clean' })) {
        s.retryAt = 0
        console.log('castle access cleanup: permanent block obstructs landing or jump')
      }
      return true
    }
  }
  if (cooling(ctx, job, Date.now()) || suspendedStart(bot, st, job)) return !choice.cell && !choice.waiting
  const g = geometry(job), { steps, landing, start } = g
  // After restart an in-flight packet cannot prove ownership. Air needs no
  // cleanup; a remaining ambiguous or changed block is left untouched.
  const uncertain = job.stages.findIndex(stage => stage === 'placing' || stage === 'removing')
  if (uncertain >= 0) {
    const b = bot.blockAt(steps[uncertain].pos)
    if (b) {
      const stages = job.stages.slice()
      stages[uncertain] = originalAir(bot, job, b) ? 'restored' : 'conflict'
      record.update(bot, st, job, { stages, mode: 'clean' })
    }
    return true
  }
  if (job.mode === 'build') {
    const i = job.stages.indexOf('air')
    if (i < 0) { record.update(bot, st, job, { mode: 'use' }); ctx.castlePrep = null; return true }
    const { pos, stand } = steps[i]
    if (i > 0 && !exact(bot, steps[i - 1]) || !originalAir(bot, job, bot.blockAt(pos))) {
      if (bot.blockAt(pos)) record.update(bot, st, job, { mode: 'clean' })
      return true
    }
    if (job.v === 2 ? walkPath(bot, ctx, st, job, hooks, usablePath(g), steps[i].at - 1) : go(bot, ctx, st, job, stand, hooks)) {
      if (cellAllowed(bot, ctx, st, job, i, hooks)) flight(s, () => place(bot, ctx, st, job, i, hooks))
      else hold(bot, ctx, job)
    }
    return true
  }
  if (job.mode === 'use') {
    if (clustered(job)) {
      const path = job.v === 2 && usablePath(g)
      if (path ? !walkPath(bot, ctx, st, job, hooks, path, path.length - 1) : !walkContinuation(bot, ctx, st, job, hooks)) return true
      const reserved = record.snapshot(bot, st).reserved
      let targets = []
      if (!choice.cell && hooks.stone() > 0) {
        targets = path ? route.productiveTargets(bot, st, job, hooks, reserved, bot.entity.position) :
          route.landingTargets(bot, st, landing, bot.entity.position, hooks, reserved)
      }
      const ordinary = !path && independent?.funded && same(independent.stand, landing) && independent.cell?.y === landing.y ? independent.cell : null
      const c = targets.find(p => p.idx === ordinary?.idx) || targets[0]
      if (c) {
        const checkContinuation = feet => {
          const current = record.read(bot, st, job.id)
          return current?.id === job.id && current.mode === 'use' && same(feet, landing) && standing(bot, landing) &&
            !hooks.estate(c, true) && (path ? bot.entity.onGround === true && !borrowedWalk(bot, ctx) && pathOpen(bot, st, current, hooks) &&
              route.cleanupVisible(bot, current, c) : continuationOpen(bot, st, current, hooks)) &&
            route.canBuildFromLanding(bot, st, c, landing, bot.entity.position, hooks, reserved, !!path)
        }
        choice.independent = { cell: c, stand: landing, prepColumns: hooks.columns, funded: true, left: targets.length, checkContinuation }
        return false
      }
      record.update(bot, st, job, { mode: 'clean' })
      return true
    }
    if (!s.reached && !go(bot, ctx, st, job, landing, hooks)) return true
    s.reached = true
    if (independent?.cell) return false
    record.update(bot, st, job, { mode: 'clean' })
    return true
  }
  if (job.v === 2) return cleanPath(bot, ctx, st, job, hooks, choice)
  if (job.continuation && !walkContinuation(bot, ctx, st, job, hooks, true)) return true
  if (depends(bot, st, job)) {
    if (choice.cell || independent?.cell && independent.funded) { clearWalk(bot, ctx); return false }
    const p = descentStand(bot, ctx, job)
    if (p) {
      go(bot, ctx, st, job, p, hooks)
      const w = ctx.fleetCastleWalk
      if (w?.access && same(w.goal, p)) w.descent = job.id
    } else clearWalk(bot, ctx)
    return true
  }
  const i = job.stages.lastIndexOf('owned')
  if (i < 0) {
    clearWalk(bot, ctx)
    if (record.update(bot, st, job, { mode: 'finished' })) {
      // A regular stair can lose its intended placement to another stance.
      // Let other cells compete before paying to rebuild it for the same air.
      if (!clustered(job) && air(bot.blockAt(vec(job.target)))) {
        const now = Date.now()
        if (ctx.wallAccessMisses?.project !== st || ctx.wallAccessMisses.until <= now) {
          ctx.wallAccessMisses = { project: st, until: now + RETRY_MS, targets: new Set() }
        }
        ctx.wallAccessMisses.targets.add(key(job.target))
        if (ctx.castlePrep) ctx.castlePrep.wallSearch = null
      }
      console.log('castle access finished')
    }
    return true
  }
  const c = steps[i], b = bot.blockAt(c.pos)
  if (!b) return true
  if (!exact(bot, c)) { mark(bot, st, job, i, originalAir(bot, job, b) ? 'restored' : 'conflict'); return true }
  if (!go(bot, ctx, st, job, i ? steps[i - 1].pos.offset(0, 1, 0) : start, hooks, true)) return true
  flight(s, () => remove(bot, ctx, st, job, i, hooks))
  return true
}

module.exports = { plan, tick, depends, descentStand, cooling, suspendedStart, yieldPeerAid, obsoleteUse }
