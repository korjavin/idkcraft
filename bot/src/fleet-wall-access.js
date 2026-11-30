'use strict'

const Vec3 = require('vec3')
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
const capPermit = require('./fleet-cap-permit')
const { geometry, same, vec } = record
const { air, key, xz } = route
const sessions = new WeakMap()
const WALK_MS = 15000
const RETRY_MS = 30000
const SETTLE_MS = 350
const livingTypes = new Set(['player', 'mob', 'living', 'animal', 'passive', 'hostile', 'water_creature', 'ambient'])

// Keep one spendable structural stone beyond the steps and keep the ordinary
// shelter reserve. A mixed quarry haul need not contain five identical cubes.
function stairKit(bot, proposal, hooks) {
  let stone = hooks.stone() - 1
  if (stone < 0) return null
  const kit = [], items = bot.inventory.items()
  for (const material of record.materials) {
    const b = bot.registry?.blocksByName?.[material]
    if (!b) continue
    let state = b.defaultState
    if (material === 'deepslate') {
      // The sole pillar in the castle's full-stone family takes the clicked axis.
      const axis = b.states.find(p => p.name === 'axis')
      const index = axis?.values.indexOf(proposal.face.x ? 'x' : 'z')
      if (!(index >= 0)) continue
      state = b.minStateId + index
    }
    if (!Number.isSafeInteger(state) || state < 0) continue
    const count = items.filter(i => i.name === material).reduce((sum, i) => sum + i.count, 0)
    const n = Math.min(count, material === 'dirt' ? hooks.dirt() : stone, proposal.stages.length - kit.length)
    for (let i = 0; i < n; i++) kit.push({ material, state })
    if (material !== 'dirt') stone -= n
    if (kit.length === proposal.stages.length) return kit
  }
  return null
}

function plan(bot, ctx, st, independent, columns, policy, hooks, state, now) {
  if (bot.supportsGuardedDig !== true || !record.mayStart(state, bot.username) || !ctx?.castlePrep || independent?.cell ||
      independent?.gate !== 'no connected stance with a clear support face') return null
  const cache = ctx.castlePrep
  if (!cache.wallSearch || cache.wallSearch.tail !== state.tail?.id || now >= cache.wallSearch.until) {
    const proposal = route.find(bot, st, cache.stoneWalkArea, columns, policy, hooks, state.reserved)
    cache.wallSearch = { proposal, tail: state.tail?.id, until: now + 15000 }
  }
  const p = cache.wallSearch.proposal
  if (!p) return null
  const kit = stairKit(bot, p, hooks)
  return { proposal: p, previous: state.tail, kit, funded: !!kit, left: p.stages.length + 1 }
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
  if (w.goal === bot.pathfinder.goal) bot.pathfinder.setGoal(null)
  if (ctx.castleGoal === w.goal) ctx.castleGoal = null
  ctx.fleetCastleWalk = null
  body.claimBody(bot, ctx, ctx.body?.owner || 'work')
}
function standing(bot, p) {
  const feet = bot.entity.position
  return bot.entity.onGround !== false && Math.abs(feet.y - p.y) < 0.1 && same(vec(feet).floored(), p)
}
// A bridge noPath, changed stance or lost face cannot own the goal menu
// continuously. Keep the durable steps protected while other work runs.
function cooling(ctx, job, now) {
  const s = sessions.get(ctx)
  return s?.id === job.id && s.retryAt > now
}
function hold(bot, ctx, job) {
  clearWalk(bot, ctx)
  session(ctx, job).retryAt = Date.now() + RETRY_MS
  return false
}
// A successful native descent can coast over the edge. Only settled
// contact with the verified landing earns an early retry. Removal still
// requires the original exact stance.
function settledNeighbor(bot, ctx, walk, target, hooks, now) {
  const here = vec(bot.entity.position).floored()
  if (walk.rejoined || ctx.lastPathStatus !== 'success' || bot.pathfinder.isMoving() ||
      bot.entity.onGround !== true || !standing(bot, here) || !stance.rejoinLanding(bot, here, target, hooks.safe)) {
    walk.settle = null
    return false
  }
  if (!same(walk.settle?.pos, here)) walk.settle = { pos: here, since: now }
  return now - walk.settle.since >= SETTLE_MS
}

function go(bot, ctx, st, job, p, hooks, cleanup = false) {
  const w = ctx.fleetCastleWalk
  if (standing(bot, p)) { clearWalk(bot, ctx); return true }
  if (bot.pathfinder.goal && bot.pathfinder.goal !== ctx.castleGoal && bot.pathfinder.isMoving()) return hold(bot, ctx, job)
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

// While a peer depends on this route, its owner can descend without taking
// away any blocks. Two elevated cleaners can thus both reach their ground
// starts. Only walk down one still-owned riser at a time.
function descentStand(bot, ctx, job) {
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

function cellAllowed(bot, ctx, st, job, i, hooks) {
  const { steps } = geometry(job)
  const { pos, ref, stand } = steps[i]
  const policy = capPermit.read(bot, st)
  if (policy?.error || policy?.columns?.has(xz(pos)) || hooks.estate(pos, true) || !standing(bot, stand) ||
      !hooks.safe(bot, stand) || !air(bot.blockAt(pos)) || !air(bot.blockAt(pos.offset(0, 1, 0))) ||
      !air(bot.blockAt(pos.offset(0, 2, 0))) || occupied(bot, pos) || occupied(bot, pos.offset(0, 1, 0))) return false
  return blueprint.isStone(bot.blockAt(ref)?.name) && stance.seesFace(bot, bot.entity.position, ref, vec(job.face)) &&
    (i === 0 || exact(bot, steps[i - 1]))
}

async function place(bot, ctx, st, job, i, hooks) {
  const step = geometry(job).steps[i]
  const { pos, ref, material } = step
  const item = bot.inventory.items().find(v => v.name === material)
  if (!item || (material === 'dirt' ? hooks.dirt() < 1 : hooks.stone() < 2)) { record.update(bot, st, job, { mode: 'clean' }); return }
  const gen = stepGen(ctx)
  await bot.equip(item, 'hand')
  let pending = null
  const canPlace = () => {
    if (!active(bot, ctx, st, gen) || st.phase !== 'prep' || bot.heldItem?.name !== material || !cellAllowed(bot, ctx, st, job, i, hooks)) return false
    const current = record.read(bot, st, job.id)
    if (current?.id !== job.id || current.mode !== 'build' || current.stages[i] !== (pending ? 'placing' : 'air')) return false
    if (!pending) pending = mark(bot, st, current, i, 'placing')
    return !!pending
  }
  try {
    await bot.placeBlock(bot.blockAt(ref), vec(job.face), { canPlace })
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
  if (pending && air(bot.blockAt(pos)) && mark(bot, st, pending, i, 'restored')) {
    ctx.castlePrep = null
    console.log(`castle access restored ${key(pos)}`)
  }
}

function flight(s, operation) {
  s.flight = operation().catch(e => console.log(`castle access held: ${e?.message || 'interaction unavailable'}`)).finally(() => { s.flight = null })
}

function tick(bot, ctx, st, choice, job, hooks) {
  const { offer, independent } = choice
  if (!job || job.mode === 'finished') {
    if (!offer?.funded) return false
    job = record.publish(bot, st, { ...offer.proposal, kit: offer.kit }, offer.previous)
    if (!job) return true
    console.log(`castle access started steps=${job.stages.length} landing=${key(geometry(job).landing)}`)
  }
  if (job.error || job.owner !== bot.username) return false
  const s = session(ctx, job)
  if (s.flight) return true
  if (cooling(ctx, job, Date.now())) return !choice.cell && !choice.waiting
  const { steps, landing, start } = geometry(job)
  // After restart an in-flight packet cannot prove ownership. Air needs no
  // cleanup; a remaining ambiguous or changed block is left untouched.
  const uncertain = job.stages.findIndex(stage => stage === 'placing' || stage === 'removing')
  if (uncertain >= 0) {
    const b = bot.blockAt(steps[uncertain].pos)
    if (b) {
      const stages = job.stages.slice()
      stages[uncertain] = air(b) ? 'restored' : 'conflict'
      record.update(bot, st, job, { stages, mode: 'clean' })
    }
    return true
  }
  if (job.mode === 'build') {
    const i = job.stages.indexOf('air')
    if (i < 0) { record.update(bot, st, job, { mode: 'use' }); ctx.castlePrep = null; return true }
    const { pos, stand } = steps[i]
    if (i > 0 && !exact(bot, steps[i - 1]) || !air(bot.blockAt(pos))) {
      if (bot.blockAt(pos)) record.update(bot, st, job, { mode: 'clean' })
      return true
    }
    if (go(bot, ctx, st, job, stand, hooks)) {
      if (cellAllowed(bot, ctx, st, job, i, hooks)) flight(s, () => place(bot, ctx, st, job, i, hooks))
      else hold(bot, ctx, job)
    }
    return true
  }
  if (job.mode === 'use') {
    if (!s.reached && !go(bot, ctx, st, job, landing, hooks)) return true
    s.reached = true
    if (independent?.cell) return false
    record.update(bot, st, job, { mode: 'clean' })
    return true
  }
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
  if (i < 0) { clearWalk(bot, ctx); record.update(bot, st, job, { mode: 'finished' }); return true }
  const c = steps[i], b = bot.blockAt(c.pos)
  if (!b) return true
  if (!exact(bot, c)) { mark(bot, st, job, i, air(b) ? 'restored' : 'conflict'); return true }
  if (!go(bot, ctx, st, job, i ? steps[i - 1].pos.offset(0, 1, 0) : start, hooks, true)) return true
  flight(s, () => remove(bot, ctx, st, job, i, hooks))
  return true
}

module.exports = { plan, tick, depends, descentStand, cooling }
