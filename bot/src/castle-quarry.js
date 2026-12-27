'use strict'

// The quarry may change rock and natural overburden. The walking graph
// contains only already open, reversible edges, including each new tread
// after its last block update. Search never gives Baritone a mining goal.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { performance } = require('node:perf_hooks')
const { terrain: T, reachedEntrance, takeQuarryRelease } = require('./temporary-egress')
const { fullBlock } = require('./block-shape')
const memory = require('./memory')
const castle = require('./castle')
const { stepGen, resetIdleRun } = require('./step')
const { isCurrent } = require('./fleet-castle')
const { ordinaryStorageWork, reserveCorner, roomForDrop } = require('./behaviours/packroom')
const { isParked } = require('./castle-park')
const toolPrep = require('./behaviours/toolprep')
const { countItems } = require('./perception')
const body = require('./body')
const stoneStance = require('./fleet-stone-stance')

const DIR = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const ADJACENT = [...DIR.map(([x, z]) => [x, 0, z]), [0, 1, 0], [0, -1, 0]]
const EARTH = new Set(['dirt', 'grass_block'])
const ROCK = new Set(castle.QUARRY_ROCK)
const PICK = { kind: 'pickaxe', tier: 0 }
const stock = bot => countItems(bot, castle.isStone)
const firm = b => T.solid(b) || (b?.boundingBox === 'block' && EARTH.has(b.name))
const clean = b => T.air(b) || firm(b)
const MAX_NODES = 4096
const MAX_FAILED_CUTS = 256
const { CASTLEFETCH_LEG_MS } = require('./budget')
const STALL_MS = 12000
const FACE_SEARCH_MS = 90000
const PICKUP_MS = 2500
const REPLAN_SETTLE_MS = 3000
const APPROACH_DISTANCE = 16
const APPROACH_NODES = 768
const APPROACH_SOURCE_NODES = 16384
const APPROACH_WAYPOINT_MS = 8000
const APPROACH_GOAL_KEY = 'castle-quarry-approach'
const resumes = new WeakMap()

function clearSky(bot, p) {
  const top = bot.game?.minY + bot.game?.height
  if (!Number.isSafeInteger(top) || top <= p.y + 2) return false
  for (let y = p.y + 2; y < top; y++) if (!T.air(T.at(bot, { ...p, y }))) return false
  return true
}

function outdoor(bot, p, stats) {
  // A shaft floor can see the sky. Require an open surface edge that
  // the body can cross both ways, beyond its own vertical column.
  if (!clearSky(bot, p)) return false
  const open = DIR.some(([dx, dz]) => [0, -1, 1].some(dy => {
    const next = T.stance(bot, T.shift(p, dx, dy, dz))
    return next && T.stepClear(bot, p, next) && clearSky(bot, next)
  }))
  if (stats && !open) stats.skyOnly++
  return open
}

function entranceReady(bot, p) {
  const stand = T.stance(bot, p)
  return stand?.floor === p.floor && outdoor(bot, stand)
}

function canCut(bot, ctx, p, protectedPath) {
  const b = T.at(bot, p)
  if (!Number.isSafeInteger(b?.stateId) || b.boundingBox !== 'block' || !(ROCK.has(b.name) || EARTH.has(b.name))) return false
  if (protectedPath.some(n => p.x === n.x && p.z === n.z && p.y === n.y - 1)) return false
  // No undermining an entire castle column, including below the moat.
  if (castle.anyCastle(ctx, st => castle.onSite(st, { ...p, y: st.site.y }))) return false
  if (!T.clearEstate(bot, ctx, b) || T.occupied(bot, p)) return false
  return ADJACENT.every(([dx, dy, dz]) => clean(T.at(bot, T.shift(p, dx, dy, dz))))
}

function quarryDrop(block, tool) {
  const silk = tool?.enchants?.some(e => e.name === 'silk_touch')
  return !silk && ({ stone: 'cobblestone', deepslate: 'cobbled_deepslate', grass_block: 'dirt' })[block.name] || block.name
}

function roomForCut(bot, block, tool = bot.heldItem) {
  const slots = bot.inventory.items()
  if (slots.length < 36) return true
  const drop = quarryDrop(block, tool)
  return slots.some(it => it.name === drop && it.count < (it.stackSize || 64))
}

// After a witnessed pack failure, an alternative source can still fit its
// drops in existing stacks. Allow for the bridge changing tools before a cut.
function offerFitsPack(bot, offer, ctx, onFull) {
  const items = bot.inventory.items()
  let freeSlots = ctx ? 36 - items.length - Number(reserveCorner(bot, ctx)) : 0
  let newSlots = 0, missing = null
  const room = new Map()
  for (const it of items) room.set(it.name, (room.get(it.name) || 0) + (it.stackSize || 64) - it.count)
  const { plan } = offer
  const cuts = plan.face ? [plan.face] : plan.steps.flatMap(step => step.cuts)
  for (const cut of cuts) {
    const b = T.at(bot, cut.pos)
    if (!b || b.stateId !== cut.state) return false
    const tools = ROCK.has(b.name) ? items.filter(it => toolPrep.suitable(bot, { ...PICK, harvestTools: b.harvestTools }, it)) :
      [bot.heldItem, ...items.filter(it => it.name.endsWith('_shovel'))]
    if (!tools.length) return false
    for (const drop of new Set(tools.map(tool => quarryDrop(b, tool)))) {
      if (!(room.get(drop) > 0)) {
        if (freeSlots <= 0) {
          if (!onFull) return false
          missing ??= drop
        }
        freeSlots--
        newSlots++
        room.set(drop, bot.registry?.itemsByName?.[drop]?.stackSize || 64)
      }
      room.set(drop, room.get(drop) - 1)
    }
  }
  if (missing) onFull(missing, newSlots)
  return !missing
}

function blockedOfferDrop(bot, ctx, offer) {
  if (bot.inventory.items().length < 36) return null
  let blocked = null
  offerFitsPack(bot, offer, ctx, drop => { blocked = drop })
  return blocked
}

function exposed(bot, ctx, p, skip, path, admit) {
  for (const [dx, dz] of DIR) for (const dy of [0, 1, -1]) {
    const pos = T.shift(p, dx, dy, dz)
    const b = T.at(bot, pos)
    if (!ROCK.has(b?.name) || skip.has(T.key(pos)) || !canCut(bot, ctx, pos, path)) continue
    // A lower face can become a single reversible tread, never a drop.
    const below = T.at(bot, T.shift(pos, 0, -1))
    if (!firm(below) && !(dy === 1 && T.air(below) && firm(T.at(bot, T.shift(pos, 0, -2))))) continue
    if (dy < 0 && (!T.air(T.at(bot, T.shift(pos, 0, 1))) || !T.air(T.at(bot, T.shift(pos, 0, 2))))) continue
    const support = firm(below) ? below : T.at(bot, T.shift(pos, 0, -2))
    const face = { pos, state: b.stateId, support: support.position, floor: support.stateId, side: dy < 0 ? new Vec3(0, 1, 0) : new Vec3(-dx, 0, -dz) }
    if (!admit || admit(face)) return face
  }
}

// On a soil plain, look ahead through a bounded amount of overburden for
// actual rock. Plan each stair before the first cut. Each old tread stays
// solid, and each new landing must be confirmed again before walking on it.
function bench(bot, ctx, p, skip, path, admit) {
  for (const [dx, dz] of DIR) {
    const steps = []
    let prev = p
    for (let i = 0; i < 12; i++) {
      // A level landing after each descent leaves open ground behind the
      // next cut. The ordinary below-feet trap guard still owns every dig.
      const down = i % 2 === 0
      const next = T.shift(prev, dx, down ? -1 : 0, dz)
      const floor = T.at(bot, T.shift(next, 0, -1))
      if (!firm(floor) || !Number.isSafeInteger(floor.stateId)) break
      const cuts = []
      let witness
      let valid = true
      for (const dy of down ? [2, 1, 0] : [1, 0]) {
        const pos = T.shift(next, 0, dy)
        const b = T.at(bot, pos)
        if (T.air(b)) continue
        if (skip.has(T.key(pos)) || !canCut(bot, ctx, pos, path)) { valid = false; break }
        if (ROCK.has(b.name)) witness = { pos, state: b.stateId }
        cuts.push({ pos, state: b.stateId, support: floor.position, floor: floor.stateId, side: down && dy === 0 ? new Vec3(0, 1, 0) : new Vec3(-dx, 0, -dz) })
      }
      if (!valid || (!steps.length && !cuts.length)) break
      steps.push({ next: { x: next.x, y: next.y, z: next.z, floor: floor.stateId }, cuts })
      if (witness) {
        const plan = { steps, witness }
        if (!admit || admit(plan)) return plan
        // A deeper seam in this direction would still need these cuts.
        break
      }
      prev = next
    }
  }
  return null
}

function search(start) {
  return { queue: [{ p: start, parent: null }], seen: new Set([T.key(start)]), index: 0, bench: null }
}

function pathTo(node) {
  const path = []
  for (let n = node; n; n = n.parent) path.push(n.p)
  return path.reverse()
}

function scan(bot, ctx, q, mode, admit, stop = performance.now() + 8) {
  const scan = q.search
  const stats = q.surfaceStats
  if (admit && scan.bench && !admit(scan.bench)) {
    // A formerly usable bench can go stale between slices. Check the
    // visited prefix again, since keeping it skipped other benches there.
    scan.bench = null
    scan.index = 0
  }
  do {
    const node = scan.queue[scan.index++]
    const p = node.p
    if (stats) stats.rise = Math.max(stats.rise, p.y - scan.queue[0].p.y)
    if (mode === 'exit' && outdoor(bot, p, stats)) {
      // A ravine floor can have sky and a dry neighbour well below the work.
      // Keep the highest fallback while the bounded search looks for a rim.
      const prep = stats && q.project?.fleetProject && q.project.phase === 'prep'
      if (!prep || p.y >= q.project.site.y - 3) return { path: pathTo(node) }
      if (!scan.lowExit || p.y > scan.lowExit.p.y) scan.lowExit = node
    }
    if (mode === 'return' && T.same(p, q.entry)) return { path: pathTo(node) }
    if (mode === 'face') {
      const path = pathTo(node)
      const guarded = q.trail.concat(path)
      const face = exposed(bot, ctx, p, q.skip, guarded, admit && (face => admit({ path, face })))
      if (face) return { path, face }
      if (!scan.bench) {
        const plan = bench(bot, ctx, p, q.skip, guarded, admit && (plan => admit({ path, ...plan })))
        if (plan) scan.bench = { path, ...plan }
      }
      if (scan.bench && scan.index >= 64) return scan.bench
    }
    for (const [dx, dz] of DIR) for (const dy of [0, -1, 1]) {
      const v = T.shift(p, dx, dy, dz)
      const k = T.key(v)
      if (scan.seen.has(k) || scan.queue.length >= MAX_NODES) continue
      const n = T.stance(bot, v)
      if (!n) {
        if (stats) stats.noStance++
        // A strict outdoor entrance still wins. Only check alternate walking
        // entrances after its source scan actually meets this terrain seam.
        if (q.direct && !q.approach && !q.leafSeen &&
            Math.abs(v.x - q.pos.x) + Math.abs(v.z - q.pos.z) <= APPROACH_DISTANCE && stoneStance.dryLeafLitter(T.at(bot, v))) q.leafSeen = true
        continue
      }
      const refusal = !T.stepClear(bot, p, n) ? 'clearance' : T.routeObstruction(bot, [p, n])
      if (refusal) {
        if (stats) stats[refusal]++
        continue
      }
      scan.seen.add(k)
      scan.queue.push({ p: n, parent: node })
    }
    if (scan.index === scan.queue.length) return scan.lowExit ? { path: pathTo(scan.lowExit) } : scan.bench || false
  } while (performance.now() < stop)
  return null
}

// Only advertise a trip from a real outdoor entrance. The ordinary scout
// advances one bounded slice per decision and never issues a movement or cut.
const supplyScouts = new WeakMap()
const pickProbeMisses = new WeakMap()
const failedSupplies = new WeakMap()

// Capture the material approach and its rock before walking/bench excavation
// consumes the original arrays. Walking to the same rock from another pose
// or removing a prefix of these cuts cannot advertise a different source.
// Only a floor used exclusively by one bench step can later become walking-only.
function rememberCuts(q, plan) {
  const source = plan?.face || plan?.witness
  if (!source) return
  const stand = plan.path.at(-1)
  const cuts = plan.face ? [plan.face] : plan.steps.flatMap(step => step.cuts)
  if (q.actionCells) {
    // Keep every key for the trip. A sole bench floor starts with its step
    // as owner; only actual grounded arrival hands it to a walking record.
    // Null represents a cut, an ordinary work stand, or overlapping roles.
    const roles = q.actionCells
    roles.set(T.key(T.shift(stand, 0, -1)), null)
    roles.set(T.key(source.pos), null)
    for (const cut of cuts) roles.set(T.key(cut.pos), null)
    if (plan.face) roles.set(T.key(plan.face.support), null)
    for (const step of plan.steps || []) {
      const floor = T.key(T.shift(step.next, 0, -1))
      // Reusing any earlier role makes this cell permanently exact for the trip.
      roles.set(floor, roles.has(floor) ? null : step)
      for (const cut of step.cuts) {
        if (T.key(cut.support) !== floor) roles.set(T.key(cut.support), null)
      }
    }
    if (q.actionCells.size > MAX_FAILED_CUTS) q.actionCells = null
  }
  if (!q.sourceCuts) return
  q.dispatchedSource = `${T.key(source.pos)}@${source.state} stand=${T.key(stand)} path=${plan.path.length}`
  q.firstSource ??= q.dispatchedSource
  for (const cut of cuts) q.sourceCuts.add(T.key(cut.pos))
  // On saturation require the ordinary cooldown instead of dropping older
  // identities and allowing two failing proposals to alternate.
  if (q.sourceCuts.size > MAX_FAILED_CUTS) q.sourceCuts = null
}

function failedSupply(bot, ctx) {
  const prior = failedSupplies.get(bot)
  return prior && prior.project === ctx.castle && prior.world === T.identity(bot) &&
    prior.token === ctx.stepFail?.castlefetch?.kinds?.stone?.quarryToken ? prior : null
}

function supplyPolicy(bot, ctx) {
  const access = require('./fleet-access-record').snapshot(bot, ctx.castle)
  const estates = {}
  return p => !access.error && !access.reserved.has(T.key(p)) &&
    !require('./behaviours/castle').savedEstateDeny(bot, ctx, p, estates)
}

function sourceRefusal(bot, ctx, plan, allowed) {
  const cells = plan.face ? [plan.face] : plan.steps.flatMap(step => step.cuts)
  for (const cut of cells) {
    if (!allowed(cut.pos)) return 'source-protected'
    if (T.at(bot, cut.pos)?.stateId !== cut.state || T.at(bot, cut.support)?.stateId !== cut.floor ||
        !canCut(bot, ctx, cut.pos, plan.path)) return 'source-cut-changed'
  }
  return null
}

function sourceOpen(bot, ctx, plan) {
  return !T.routeObstruction(bot, plan.path) && !sourceRefusal(bot, ctx, plan, supplyPolicy(bot, ctx))
}

function supplyAdmission(bot, ctx, pack, report, shortage) {
  let allowed
  const routeOpen = new WeakMap()
  const open = path => {
    if (!routeOpen.has(path)) routeOpen.set(path, !T.routeObstruction(bot, path))
    return routeOpen.get(path)
  }
  return plan => {
    const refused = sourceRefusal(bot, ctx, plan, allowed ||= supplyPolicy(bot, ctx))
    if (refused) {
      report?.(refused)
      return false
    }
    let blocked
    const full = shortage && ((drop, slots) => { blocked = { drop, slots } })
    if (pack && !offerFitsPack(bot, { plan }, pack === 'reserve' ? ctx : undefined, full)) {
      report?.('source-drop-does-not-fit')
      if (blocked && open(plan.path)) shortage(blocked)
      return false
    }
    if (open(plan.path)) return true
    report?.('source-route-changed')
    return false
  }
}

// Walking to an entrance owns no terrain actions. The quarry itself keeps
// its air-only stance, sky, affected-cell and return checks.
function approachStance(bot, p, logTransit = false) {
  const ground = T.at(bot, p)
  const foliage = stoneStance.dryLeafLitter(ground)
  const reading = foliage ? { blockAt: cell => T.same(cell, p) ? { name: 'air' } : bot.blockAt(cell) } : bot
  const stand = T.stance(reading, p)
  if (!Number.isSafeInteger(ground?.stateId)) return null
  if (stand) return { ...stand, contact: ground.stateId, foliage }
  if (!logTransit || !T.air(ground) || !T.air(T.at(bot, T.shift(p, 0, 1)))) return null
  const floor = T.at(bot, T.shift(p, 0, -1))
  if (!floor?.name.endsWith('_log') || !stoneStance.fullBlock(floor) || !Number.isSafeInteger(floor.stateId) ||
      String(floor.getProperties?.()?.waterlogged) === 'true') return null
  return { x: p.x, y: p.y, z: p.z, floor: floor.stateId, contact: ground.stateId }
}

function approachAllowed(bot, ctx) {
  const st = ctx.castle
  const reserved = require('./fleet-access-record').snapshot(bot, st)
  const permission = require('./fleet-cap-permit').read(bot, st)
  const estates = {}
  const deny = require('./behaviours/castle').savedEstateDeny
  return (p, previous) => !reserved.error && !permission?.error && [p, T.shift(p, 0, 1),
    ...(previous && p.y !== previous.y ? [T.shift(p.y < previous.y ? p : previous, 0, 2)] : [])].every(cell =>
    !reserved.reserved.has(T.key(cell)) && !T.routeOccupied(bot, cell) && !deny(bot, ctx, cell, estates)) &&
    !reserved.reserved.has(T.key(T.shift(p, 0, -1))) && permission?.caps?.get(`${p.x},${p.z}`)?.y !== p.y - 1
}

function approachPathOpen(bot, ctx, path, start = 0, logTransit = false) {
  const allowed = approachAllowed(bot, ctx)
  return path.slice(start).every((p, index) => {
    const live = approachStance(bot, p, logTransit)
    const prev = path[start + index - 1]
    return live?.floor === p.floor && live.contact === p.contact && allowed(p, index ? prev : null) &&
      (!index || T.stepClear(bot, prev, p))
  })
}

// A nearby known bank can be reached without admitting a quarry or editing
// terrain. Only this transit may use a dry log as a temporary floor.
function stockApproach(bot, ctx, usable, maxSteps = 8, maxNodes = 96, allowHere = false) {
  return transitApproach(bot, ctx, usable, { maxSteps, maxNodes, allowHere, logTransit: true })
}

function transitApproach(bot, ctx, usable, { maxSteps, maxNodes, allowHere = false, logTransit = false }) {
  const pos = T.feet(bot), world = T.identity(bot)
  if (!pos || !world || bot.entity.onGround !== true || Math.abs(bot.entity.position.y - pos.y) > 0.02) return null
  const here = approachStance(bot, pos, logTransit), allowed = approachAllowed(bot, ctx)
  if (!here || !allowed(here)) return null
  const { queue, seen } = search(here)
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i], p = node.p, depth = node.depth || 0
    if ((depth || allowHere) && T.stance(bot, p) && usable(p)) return { world, approach: pathTo(node) }
    if (depth >= maxSteps) continue
    for (const [dx, dz] of DIR) for (const dy of [0, -1, 1]) {
      const next = T.shift(p, dx, dy, dz), key = T.key(next)
      if (seen.has(key) || queue.length >= maxNodes) continue
      const stand = approachStance(bot, next, logTransit)
      if (!stand || !T.stepClear(bot, p, stand) || !allowed(stand, p)) continue
      seen.add(key)
      queue.push({ p: stand, parent: node, depth: depth + 1 })
    }
  }
  return null
}

function capacityBankApproach(bot, ctx, usable) {
  if (!ctx.castle?.fleetProject || !ordinaryStorageWork(ctx) || !isCurrent(bot, ctx.castle)) return null
  return stockApproach(bot, ctx, usable, 24, 768, true)
}

function approachSearch(bot, ctx, pos) {
  const here = approachStance(bot, pos)
  if (!here || Math.abs(bot.entity.position.y - pos.y) > 0.02 || !approachAllowed(bot, ctx)(here)) return null
  return { ...search(here), foliageSeen: here.foliage, checkedSourceNodes: 0 }
}

function approachOffer(bot, ctx, scout, pack, stop, shortage) {
  const frontier = scout.approach
  const allowed = approachAllowed(bot, ctx)
  const admit = supplyAdmission(bot, ctx, pack, reason => { scout.rejected = reason },
    shortage && (blocked => { if (approachPathOpen(bot, ctx, scout.path)) shortage(blocked) }))
  while (performance.now() < stop && frontier.checkedSourceNodes < APPROACH_SOURCE_NODES) {
    if (scout.search) {
      const found = scan(bot, ctx, scout, 'face', admit, stop)
      if (found === null) return null
      frontier.checkedSourceNodes += scout.search.index
      scout.search = null
      if (found && approachPathOpen(bot, ctx, scout.path)) return found
    }
    const node = frontier.queue[frontier.index++]
    if (!node) return false
    const p = node.p
    if (node.depth !== APPROACH_DISTANCE) for (const [dx, dz] of DIR) for (const dy of [0, -1, 1]) {
      const next = T.shift(p, dx, dy, dz), key = T.key(next)
      if (frontier.seen.has(key) || frontier.queue.length >= APPROACH_NODES) continue
      const stand = approachStance(bot, next)
      if (!stand || !T.stepClear(bot, p, stand) || !allowed(stand, p)) continue
      frontier.seen.add(key)
      frontier.foliageSeen ||= stand.foliage
      frontier.queue.push({ p: stand, parent: node, depth: (node.depth || 0) + 1, foliage: node.foliage || p.foliage || stand.foliage })
    }
    if (!node.foliage || p.foliage || !outdoor(bot, p)) continue
    scout.entry = p
    scout.path = pathTo(node)
    scout.search = search(p)
    scout.trail = [p]
  }
  return frontier.checkedSourceNodes >= APPROACH_SOURCE_NODES ? false : null
}

function supplyOffer(bot, ctx, { now = Date.now(), departure = null, prior = null, pack = null, probePickless = false } = {}) {
  const pos = T.feet(bot), world = T.identity(bot)
  if (!world || !pos || !bot.entity.onGround) return { state: 'deferred', reason: 'no-grounded-stance' }
  if (!bot.supportsGuardedDig || (!probePickless && !toolPrep.carried(bot, PICK))) return { state: 'deferred', reason: 'no-guarded-pickaxe' }
  const here = T.stance(bot, pos)
  const start = here && outdoor(bot, here) ? here : departure && T.stance(bot, departure)
  const entry = start && outdoor(bot, start) ? start : null
  const gen = stepGen(ctx)
  const shape = item => `${item?.name}:${item?.count}:${item?.stackSize}:${!!item?.enchants?.some(e => e.name === 'silk_touch')}`
  const packKey = pack && [pack, pack === 'reserve' && reserveCorner(bot, ctx), shape(bot.heldItem), ...bot.inventory.items().map(shape).sort()].join('|')
  let scout = supplyScouts.get(bot)
  if (!scout || scout.prior !== prior || scout.packKey !== packKey || scout.gen !== gen || scout.project !== ctx.castle || scout.world !== world ||
      !T.same(pos, scout.pos) || (!!entry !== !!scout.direct) || (entry && (!T.same(entry, scout.direct) || entry.floor !== scout.direct.floor)) || now >= scout.retryAt) {
    const approach = entry ? null : approachSearch(bot, ctx, pos)
    if (!entry && !approach) return { state: 'deferred', reason: 'no-outdoor-entrance' }
    scout = { prior, packKey, gen, project: ctx.castle, world, pos, entry, direct: entry, approach,
      search: entry && search(entry), skip: new Set(prior?.cuts), trail: [entry], retryAt: Infinity }
    supplyScouts.set(bot, scout)
  }
  if (scout.result) return scout.result
  let blocked
  const shortage = pack === 'reserve' && (candidate => {
    if (!blocked || candidate.slots < blocked.slots) blocked = candidate
  })
  // Reject individual candidates while the frontier still exists. Other
  // faces of this very stance may be legal and fit a different drop stack.
  const found = scout.approach ? approachOffer(bot, ctx, scout, pack, performance.now() + 8, shortage)
    : scan(bot, ctx, scout, 'face', supplyAdmission(bot, ctx, pack, reason => { scout.rejected = reason }, shortage))
  // A fitting result or bench wins this slice. The capacity handoff checks
  // the next slice before committing to a bank, without waiting for exhaustion.
  const waiting = blocked && !scout.search?.bench ? { shortage: blocked } : {}
  if (found === null) return { state: 'searching', reason: scout.approach ? 'scanning-entrance-approach' : scout.rejected || 'scanning-source-frontier', ...waiting }
  if (!found && !scout.approach && scout.leafSeen) {
    scout.approach = approachSearch(bot, ctx, pos)
    if (scout.approach) {
      scout.search = null
      scout.rejected = null
      return { state: 'searching', reason: 'scanning-entrance-approach', ...waiting }
    }
  }
  const limited = scout.approach ? scout.approach.queue.length >= APPROACH_NODES || scout.approach.checkedSourceNodes >= APPROACH_SOURCE_NODES
    : scout.search.queue.length >= MAX_NODES
  const reason = limited ? 'source-scan-limit' : scout.rejected || 'no-source'
  const noEntrance = !found && !entry && !scout.approach.foliageSeen
  scout.result = found ? { state: 'deferred', reason: 'previous-offer-rescan' }
    : noEntrance ? { state: 'deferred', reason: 'no-outdoor-entrance' } : { state: 'exhausted', reason }
  scout.search = null
  scout.retryAt = now + STALL_MS
  if (!found) return noEntrance ? scout.result : { ...scout.result, measured: true, ...waiting }
  return { state: 'ready', offer: { entry: scout.entry, plan: found, world, project: ctx.castle,
    departure: entry && !T.same(pos, entry) ? departure : null, approach: scout.path, prior, pack } }
}

// Survey the normal quarry from the present stance before spending a pick
// recipe. The projected tool is only used to check the source and drop room.
function prepPickSource(bot, ctx) {
  const type = bot.registry?.itemsByName?.wooden_pickaxe?.id
  if (!Number.isInteger(type) || !isCurrent(bot, ctx.castle)) return null
  const at = T.feet(bot), world = T.identity(bot), now = Date.now()
  const miss = pickProbeMisses.get(ctx)
  if (miss?.until > now && miss.project === ctx.castle && world === miss.world && T.same(miss.at, at)) return null
  const { offer, state } = supplyOffer(bot, ctx, { now, probePickless: true })
  if (!offer) {
    if (state !== 'searching') pickProbeMisses.set(ctx, { at, world, project: ctx.castle, until: now + STALL_MS })
    return null
  }
  const items = [...bot.inventory.items(), { name: 'wooden_pickaxe', type, count: 1, stackSize: 1 }]
  const projected = Object.assign(Object.create(bot), { inventory: { items: () => items } })
  return offerFitsPack(projected, offer, ctx) ? offer : null
}

function prepPickSourceOpen(bot, ctx, offer) {
  return offerOpen(bot, ctx, offer) && (!offer.approach || approachPathOpen(bot, ctx, offer.approach))
}

function offerOpen(bot, ctx, offer) {
  if (offer.prior && (failedSupply(bot, ctx) !== offer.prior || isParked(ctx, 'stone') || ctx.loopBlocked?.stone > Date.now() ||
      !ordinaryStorageWork(ctx) || ctx.retreat || ctx.inShelter || bot.isSleeping)) return false
  if ((offer.pack || offer.prior) && !offerFitsPack(bot, offer, offer.pack === 'stacks' ? undefined : ctx)) return false
  return offer.project === ctx.castle && offer.world === T.identity(bot) &&
    T.stance(bot, offer.entry)?.floor === offer.entry.floor && outdoor(bot, offer.entry) && sourceOpen(bot, ctx, offer.plan)
}

function supplyApproachActive(ctx) {
  const f = ctx.castleFetch, offer = f?.prepSupply?.offer
  return !!(offer?.approach && ctx.castle?.fleetProject && offer.project === ctx.castle && !ctx.castle.parked &&
    ctx.step === 'castlefetch' && ctx.stepStatus === 'running' && f.prepSupplyGen === stepGen(ctx) &&
    ctx.stepPick?.source === 'fleet-prep-supply' && ordinaryStorageWork(ctx) && !ctx.retreat && !ctx.inShelter)
}

function stopSupplyApproach(bot, ctx) {
  if (ctx.fleetCastleWalk?.approach) require('./behaviours/castle').stopStoneWalk(bot, ctx)
}

function cancelStaleSupplyApproach(bot, ctx) {
  const walk = ctx.fleetCastleWalk
  if (walk?.approach && (!supplyApproachActive(ctx) || walk.supply !== ctx.castleFetch.prepSupply ||
      walk.supply.offer.world !== T.identity(bot) || walk.goal !== bot.pathfinder.goal)) stopSupplyApproach(bot, ctx)
}

function walkSupplyApproach(bot, ctx, supply, now = Date.now(), stockOpen) {
  const { offer } = supply, path = offer.approach
  const banking = supply === ctx.capacityBank
  const castleMod = require('./behaviours/castle')
  const walk = banking ? supply.approachWalk : ctx.fleetCastleWalk, pf = bot.pathfinder, p = bot.entity.position
  let at = supply.approachAt || 0
  const from = path[at], next = path[at + 1]
  if (!p || (banking && (!stockOpen || !ordinaryStorageWork(ctx) || !isCurrent(bot, ctx.castle))) ||
      offer.project !== ctx.castle || offer.world !== T.identity(bot) ||
      !(stockOpen ? stockOpen(path.at(-1)) && T.stance(bot, path.at(-1)) : offerOpen(bot, ctx, offer)) ||
      !approachPathOpen(bot, ctx, path, at, !!stockOpen)) return 'blocked'
  const here = T.feet(bot)
  const grounded = bot.entity.onGround && Math.abs(p.y - here.y) <= 0.02
  if (walk) {
    if (walk.supply !== supply || walk.gen !== stepGen(ctx) || walk.goal !== pf.goal || !T.same(walk.goal, next)) return 'blocked'
    if (grounded && T.same(here, next)) {
      if (banking) {
        pf.setGoal(null)
        supply.goal = supply.approachWalk = null
        ctx.lastGoalKey = ''
      } else castleMod.stopStoneWalk(bot, ctx)
      at = supply.approachAt = at + 1
    } else {
      const onEdge = ['x', 'z'].every(axis => p[axis] >= Math.min(from[axis], next[axis]) - 0.3 &&
        p[axis] <= Math.max(from[axis], next[axis]) + 1.3) && p.y >= Math.min(from.y, next.y) - 0.02 && p.y <= Math.max(from.y, next.y) + 1.3
      return onEdge && now < walk.until && (pf.isMoving() || ctx.lastPathStatus !== 'noPath') ? 'moving' : 'blocked'
    }
  } else if (pf.goal || !grounded || !T.same(here, from)) return 'blocked'
  const dest = path[at + 1]
  if (!dest) {
    console.log(`castle ${banking ? 'capacity bank' : stockOpen ? 'stock' : 'quarry'} approach arrived steps=${at}`)
    return 'arrived'
  }
  if (!at) console.log(`castle ${banking ? 'capacity bank' : stockOpen ? 'stock' : 'quarry'} approach walking steps=${path.length - 1}`)
  const goal = new goals.GoalBlock(dest.x, dest.y, dest.z)
  const key = banking ? 'castle-capacity-bank-approach' : stockOpen ? 'castle-stock-approach' : APPROACH_GOAL_KEY
  const release = () => { if (pf.goal === goal && ctx.lastGoalKey === key) ctx.lastGoalKey = '' }
  const issued = { approach: true, project: ctx.castle, gen: stepGen(ctx), stone: -1, goal,
    supply, until: now + APPROACH_WAYPOINT_MS, release }
  if (banking) {
    supply.approachWalk = issued
    supply.goal = goal
  } else {
    ctx.fleetCastleWalk = issued
    ctx.castleGoal = goal
  }
  ctx.lastGoalKey = key
  ctx.lastPathStatus = 'none'
  body.claimBody(bot, ctx, 'work', { fleetSiteWalk: true, egressWalk: true })
  pf.setGoal(goal)
  return 'moving'
}

function current(bot, ctx, f, q) {
  return ctx.castleFetch === f && f.quarryTrip === q && ctx.castle === q.project && q.bot === bot &&
    q.world === T.identity(bot) && q.gen === stepGen(ctx) && ctx.stepStatus === 'running' && ctx.step === 'castlefetch' &&
    !ctx.toolPrepActive && ordinaryStorageWork(ctx) && (!ctx.castle.fleetProject || isCurrent(bot, ctx.castle)) &&
    !ctx.castle.parked && !ctx.retreat && !ctx.inShelter &&
    (!ctx.body?.owner || ctx.body.owner === 'work')
}

function active(bot, ctx) {
  const f = ctx?.castleFetch
  return !!f?.quarryTrip && current(bot, ctx, f, f.quarryTrip)
}

function returningSupply(bot, ctx) {
  const f = ctx.castleFetch
  return !!f?.prepSupply && f.quarryTrip?.mode === 'return' && !(ctx.home?.ownerRequestedBuild && !ctx.home.built) && active(bot, ctx)
}

function savedReturn(bot, ctx, allowSelfBring = false) {
  const project = ctx.castle, entry = project?.quarryEntrance
  if (!entry || !ordinaryStorageWork(ctx, allowSelfBring) || ctx.retreat || ctx.inShelter || project.parked ||
      entry.world !== T.identity(bot) || (project.fleetProject && !isCurrent(bot, project))) return null
  return entry
}

function savedReturnReady(bot, ctx) {
  const entry = savedReturn(bot, ctx)
  return !!entry && entranceReady(bot, entry)
}

function dryFullBlock(block) {
  return block?.boundingBox === 'block' && fullBlock(block) && String(block.getProperties?.()?.waterlogged) !== 'true'
}

function track(bot, q, p) {
  const i = q.trail.findIndex(n => T.same(n, p))
  if (i >= 0) q.trail.length = i + 1
  else {
    q.trail.push(p)
    if (p.floor === bot.registry?.blocksByName?.dirt?.defaultState) {
      const b = T.at(bot, T.shift(p, 0, -1))
      if (b?.name === 'dirt' && b.stateId === p.floor && dryFullBlock(b)) {
        q.walkedDirt.add(p)
        const step = q.plan?.clearedStep
        const key = T.key(b.position)
        if (step && q.plan.path[1] === p && q.actionCells?.get(key) === step && T.same(p, step.next) &&
            bot.entity.onGround && T.same(T.feet(bot), p) && Math.abs(bot.entity.position.y - p.y) < 0.02) {
          q.actionCells.set(key, p)
        }
      }
    }
  }
}

function reversible(bot, path) {
  return !T.routeObstruction(bot, path) && !T.routeObstruction(bot, [...path].reverse()) &&
    path.every((p, i) => !i || (T.stepClear(bot, path[i - 1], p) && T.stepClear(bot, p, path[i - 1])))
}

function refreshAgedTrail(bot, ctx, q) {
  const saved = ctx.castle.quarryEntrance
  const grass = bot.registry?.blocksByName?.grass_block?.defaultState
  if (!q.actionCells || !saved || !T.same(saved, q.entry) || saved.floor !== q.entry.floor ||
      saved.world !== q.world || !Number.isSafeInteger(grass)) return false
  const allowed = supplyPolicy(bot, ctx)
  const fresh = []
  let changed = false
  for (const [i, p] of q.trail.entries()) {
    const floor = T.shift(p, 0, -1), block = T.at(bot, floor)
    if (block?.stateId === p.floor) { fresh.push(p); continue }
    const role = q.actionCells.get(T.key(floor))
    if (!i || i === q.trail.length - 1 || !q.walkedDirt.has(p) || (role !== undefined && role !== p) ||
        block?.name !== 'grass_block' || block.stateId !== grass || String(block.getProperties?.()?.snowy) !== 'false' ||
        !dryFullBlock(block) || !allowed(floor)) return false
    fresh.push({ ...p, floor: grass })
    changed = true
  }
  // Only walking records behind this body can be refreshed. The active
  // approach and every action witness keep their originally observed states.
  if (!changed || !reversible(bot, fresh) || (q.plan && !reversible(bot, q.plan.path))) return false
  q.trail = fresh
  return true
}

function retireSaved(bot, ctx) {
  delete ctx.castle.quarryEntrance
  memory.save(bot, ctx)
}

function arrived(bot, ctx) {
  if (ctx.castle.quarryEntrance) {
    delete ctx.castle.quarryEntrance
    memory.save(bot, ctx)
  }
  reachedEntrance(bot, ctx)
}

function walking(bot, ctx, q, now) {
  const path = q.plan.path
  // Verify surface transit, including contact states and occupancy, before
  // discarding crossed treads. Ordinary quarry routes remain air-only.
  const transit = q.plan.transitWorld
  if (transit && (transit !== T.identity(bot) || !approachPathOpen(bot, ctx, path) || !outdoor(bot, path.at(-1)))) {
    q.surfaceCause = 'recheck-failed'
    return 'blocked'
  }
  const from = T.feet(bot)
  // The headless body can coast past one waypoint on a downward stair.
  // Both adjacent edges were planned; recheck every crossed tread before
  // advancing. A position off the verified path never supplies a shortcut.
  if (path.length > 1 && bot.entity.onGround) {
    const index = path.findIndex((p, i) => i <= 2 && T.same(from, p))
    if (index > 0 && (transit || !T.routeObstruction(bot, path.slice(0, index + 1)))) {
      if (q.entry && q.mode !== 'return') for (const p of path.slice(1, index + 1)) track(bot, q, p)
      path.splice(0, index)
      T.clearWalk(bot, ctx)
    } else if (index < 0 && q.mode === 'face' && ctx.temporaryEgressGoal && T.same(ctx.temporaryEgressGoal, path[1])) {
      // The final downhill waypoint may settle a tread past the target.
      // Replan from that actual stance only with both loaded return edges.
      const here = T.stance(bot, from)
      if (here && T.stepClear(bot, path[1], here) && T.stepClear(bot, path[0], path[1]) &&
          !T.routeObstruction(bot, [path[0], path[1], here])) {
        track(bot, q, path[1])
        track(bot, q, here)
        T.clearWalk(bot, ctx)
        q.plan = null
        return 'walking'
      }
    }
  }
  const obstruction = !transit && T.routeObstruction(bot, path)
  if (obstruction || !T.same(from, path[0])) {
    const moving = ctx.temporaryEgressGoal && ctx.temporaryEgressGoal === bot.pathfinder.goal && path.length > 1 &&
      Math.abs(from.x - path[1].x) + Math.abs(from.z - path[1].z) <= 1 && Math.abs(from.y - path[1].y) <= 2
    if (!obstruction && moving && now < q.walkUntil) return 'walking'
    T.clearWalk(bot, ctx)
    if (obstruction === 'occupied' && now < (q.waitUntil ||= now + STALL_MS)) return 'walking'
    if (q.surfaceStats || transit) q.surfaceCause = obstruction ? `walk-${obstruction}` : 'walk-off-path'
    return 'blocked'
  }
  q.waitUntil = 0
  if (path.length === 1) return 'arrived'
  if (q.mode === 'face' && !ctx.castle.quarryEntrance) {
    ctx.castle.quarryEntrance = { ...q.entry, world: q.world }
    if (!memory.save(bot, ctx)) { delete ctx.castle.quarryEntrance; return 'unsaved' }
  }
  if (!T.waypoint(bot, ctx, q, path[1], now, q.walkKey || 'castle-quarry-walk')) {
    if (q.surfaceStats || transit) q.surfaceCause = 'walk-timeout'
    return 'blocked'
  }
  q.walkGoal = ctx.temporaryEgressGoal
  return 'walking'
}

function surfacePlan(bot, ctx, q, pos) {
  const start = T.stance(bot, pos)
  if (start) {
    if (!q.search || !T.same(q.search.queue[0].p, start)) {
      q.search = search(start)
      q.surfaceStats = { rise: 0, skyOnly: 0, noStance: 0, clearance: 0, changed: 0, occupied: 0 }
    }
    const result = scan(bot, ctx, q, 'exit')
    // Keep only counts through the walk. A full queue needn't mean a viable edge was skipped.
    const queued = q.search.queue.length
    Object.assign(q.surfaceStats, { visited: q.search.index, queued, atCap: Number(queued >= MAX_NODES) })
    if (result === null) return null
    q.search = null
    if (result) return result
    if (q.surfaceStats.changed) return false
  } else if (!stoneStance.dryLeafLitter(T.at(bot, pos))) return false

  // Only after the strict route fails, try a short protected walk across
  // litter. Neither the destination nor its open edge can use that exception.
  const route = transitApproach(bot, ctx, p => outdoor(bot, p), { maxSteps: 8, maxNodes: 96 })
  return route?.approach.some(p => p.foliage) && { path: route.approach, transitWorld: route.world }
}

// Reuse the quarry's verified outdoor search without arming a supply trip.
// A covered body gets the same dry, checked waypoints and no edit authority.
function walkToSurface(bot, ctx, q, now) {
  const pos = T.feet(bot)
  if (!pos || now >= q.deadline) {
    q.surfaceCause = !pos ? 'missing-feet' : 'deadline'
    return 'blocked'
  }
  if (!q.plan) {
    if (!bot.entity.onGround) return 'walking'
    q.plan = surfacePlan(bot, ctx, q, pos)
    if (q.plan === null) return 'walking'
    if (!q.plan) {
      // A grounded body can overlap a ledge while its centre is over air.
      // Allow a full step over a shallow dry floor when another worker holds the lip.
      const bp = bot.entity.position
      const foot = T.at(bot, pos)
      const mushroom = (foot?.name === 'red_mushroom' || foot?.name === 'brown_mushroom') &&
        foot.boundingBox === 'empty' && foot.shapes?.length === 0 &&
        T.solid(T.at(bot, T.shift(pos, 0, -1))) && T.air(T.at(bot, T.shift(pos, 0, 1)))
      if (!q.surfaceStats && Math.abs(bp.y - pos.y) < 0.02 &&
          (mushroom || [-1, 0, 1].every(y => T.air(T.at(bot, T.shift(pos, 0, y)))))) {
        const below = T.shift(pos, 0, -1)
        const shallow = q.project?.fleetProject && q.project.phase === 'prep' &&
          T.stance(bot, below) && !T.routeOccupied(bot, below) && !T.routeOccupied(bot, pos)
        for (const [dx, dz] of DIR) {
          const p = T.shift(pos, dx, 0, dz)
          if (!mushroom && !shallow && (Math.abs(bp.x - p.x - 0.5) >= 0.8 || Math.abs(bp.z - p.z - 0.5) >= 0.8)) continue
          if (!T.stance(bot, p) || T.routeOccupied(bot, p) || T.routeOccupied(bot, p.offset(0, 1, 0))) continue
          if (T.waypoint(bot, ctx, q, p, now, q.walkKey || 'castle-quarry-walk')) return 'walking'
          break
        }
      }
      // A pillar can isolate one tile. A body overlapping a trunk can
      // also be grounded above air, with a dry floor two blocks down.
      const edge = !q.surfaceStats && T.stance(bot, T.shift(pos, 0, -2)) &&
        [-2, -1, 0, 1].every(y => {
          const cell = T.shift(pos, 0, y)
          return T.air(T.at(bot, cell)) && !T.routeOccupied(bot, cell)
        })
      const isolated = q.surfaceStats?.queued === 1 && !q.surfaceStats.changed && T.stance(bot, pos)
      if (q.project?.fleetProject && q.project.phase === 'prep' && (isolated || edge) && Math.abs(bp.y - pos.y) < 0.02) {
        for (const [dx, dz] of DIR) {
          const p = T.stance(bot, T.shift(pos, dx, edge ? -1 : -2, dz))
          if (!p || ![0, 1, 2, 3].every(y => {
            const cell = T.shift(p, 0, y)
            return cell.y > pos.y + 1 || (T.air(T.at(bot, cell)) && !T.routeOccupied(bot, cell))
          })) continue
          // A pillar landing can turn along the cave wall. Never count the way back.
          const exits = isolated ? DIR.filter(([x, z]) => x !== -dx || z !== -dz) : [[dx, dz]]
          const connected = exits.some(([x, z]) => [0, -1, 1].some(dy => {
            const next = T.stance(bot, T.shift(p, x, dy, z))
            return next && T.stepClear(bot, p, next) && !T.routeObstruction(bot, [p, next])
          }))
          if (!connected) continue
          if (T.waypoint(bot, ctx, q, T.shift(p), now, q.walkKey || 'castle-quarry-walk')) return 'walking'
          break
        }
      }
      q.surfaceCause = q.surfaceStats ? 'search-exhausted' : 'invalid-start'
      return 'blocked'
    }
  }
  const result = walking(bot, ctx, q, now)
  if (result !== 'arrived') return result
  const stand = T.stance(bot, pos)
  if (bot.entity.onGround && stand && outdoor(bot, stand)) return 'arrived'
  q.surfaceCause = 'recheck-failed'
  return 'blocked'
}

function returnTrip(bot, ctx, q, status) {
  T.clearWalk(bot, ctx)
  q.mode = 'return'
  q.status = status
  q.deadline = Date.now() + CASTLEFETCH_LEG_MS
  q.search = null
  q.plan = q.trail.length && T.same(T.feet(bot), q.trail.at(-1)) ? { path: [...q.trail].reverse() } : null
}

function yieldIdle(bot, ctx, now) {
  const q = ctx.castleFetch?.quarryTrip, saved = ctx.castle?.quarryEntrance
  if (!q?.entry || !saved || !active(bot, ctx) || saved.world !== q.world ||
      saved.floor !== q.entry.floor || !T.same(saved, q.entry) ||
      (ctx.temporaryEgressGoal && ctx.temporaryEgressGoal !== q.walkGoal) ||
      bot.isSleeping || (ctx.home?.ownerRequestedBuild && !ctx.home.built)) return false
  if (q.mode === 'return') {
    q.deadline = now
    console.log('castle quarry: idle phase=return outcome=return-blocked entrance=retained')
    return true
  }
  if (q.mode !== 'face' || q.settlingReturn || bot.targetDigBlock) return false
  const phase = q.busy ? 'cut-await' : q.pickup ? 'pickup' : q.search ? 'face-search' : 'face'
  const gain = stock(bot) - q.start
  const search = q.search
  // A finite search can be doing useful work without a pathfinder goal.
  // Give a fresh advance past the previous high-water mark time to find the
  // first stone. A completed haul still returns at the ordinary idle limit.
  if (phase === 'face-search' && gain <= 0 && !q.bestGain && now < search.until &&
      now - search.advancedAt < STALL_MS && search.furthest > (search.idleIndex ?? 0)) {
    search.idleIndex = search.furthest
    console.log(`castle quarry: face-search continuing scanned=${search.furthest} elapsed=${Math.round((now - search.until + FACE_SEARCH_MS) / 1000)}s`)
    return true
  }
  // The idle guard excludes an active native dig. A delayed pre-send or
  // acknowledged callback loses its captured face plan before we walk.
  q.busy = false
  returnTrip(bot, ctx, q, 'failed:quarry-idle')
  if (!bot.entity.onGround) q.plan = null
  console.log(`castle quarry: idle phase=${phase} outcome=return stockDelta=${gain}`)
  return true
}

// A drop can enter the pack between two treads. Finish only the already
// issued step before reversing the trail; never issue a forward waypoint here.
function settleReturn(bot, ctx, q, now) {
  const [from, to] = q.plan?.path || [], feet = bot.entity.position, pos = T.feet(bot)
  if (!from || !to || !pos || !(q.walkGoal && q.walkGoal === ctx.temporaryEgressGoal && q.walkGoal === bot.pathfinder.goal) ||
      !T.same(to, q.walkGoal) || !T.same(from, q.trail.at(-1)) || now >= q.walkUntil ||
      !T.stepClear(bot, from, to) || T.routeObstruction(bot, [from, to])) return 'failed:quarry-return-blocked'
  const column = p => pos.x === p.x && pos.z === p.z
  if (!(column(from) || column(to)) || feet.y < Math.min(from.y, to.y) - 0.02 ||
      feet.y > Math.max(from.y, to.y) + 1.25) return 'failed:quarry-return-blocked'
  if (bot.entity.onGround !== true) return 'running'
  const reached = column(to) ? to : from
  if (Math.abs(feet.y - reached.y) > 0.02) return 'failed:quarry-return-blocked'
  track(bot, q, reached)
  returnTrip(bot, ctx, q, q.settlingReturn)
  delete q.settlingReturn
  return 'running'
}

function settlingReplan(bot, ctx, q, pos, now) {
  const tread = q.trail.at(-1), saved = ctx.castle.quarryEntrance
  if (q.mode !== 'face' || q.trail.length < 2 || saved?.world !== q.world || !T.same(saved, q.entry) ||
      saved.floor !== q.entry.floor || bot.entity.onGround !== false || bot.pathfinder?.goal || ctx.temporaryEgressGoal ||
      !T.same(pos, tread) || Math.abs(bot.entity.position.y - tread.y) > 0.25 || T.routeObstruction(bot, q.trail)) return false
  // The cut plan is gone. Keep this exact footing while the native body
  // settles, then let the ordinary grounded scout build a fresh witness.
  return now < (q.replanSettleUntil ??= now + REPLAN_SETTLE_MS)
}

function cut(bot, ctx, f, q, face) {
  const plan = q.plan
  const b = T.at(bot, face.pos)
  if (!b) return false
  const witness = plan.witness && !plan.witnessHit && T.at(bot, plan.witness.pos)
  const stone = ROCK.has(b.name)
  const requirement = { ...PICK, harvestTools: b.harvestTools }
  const ready = () => stone ? toolPrep.suitable(bot, requirement, bot.heldItem) : !!toolPrep.carried(bot, PICK)
  const equip = stone && !ready() ? toolPrep.carried(bot, requirement) : null
  const tool = equip || bot.heldItem
  const blockedDrop = !roomForCut(bot, b, tool) ? quarryDrop(b, tool) :
    witness && !roomForCut(bot, witness) ? quarryDrop(witness, bot.heldItem) : null
  if (blockedDrop) {
    q.capacity = blockedDrop
    return false
  }
  const stillCutting = () => current(bot, ctx, f, q) && q.mode === 'face' && plan === q.plan
  const safe = () => stillCutting() && (!f.prepSupply || supplyPolicy(bot, ctx)(face.pos)) && bot.entity.onGround && T.same(T.feet(bot), plan.path[0]) &&
    (!plan.witness || plan.witnessHit || T.at(bot, plan.witness.pos)?.stateId === plan.witness.state) &&
    roomForDrop(bot, ctx) && T.at(bot, face.pos)?.stateId === face.state &&
    T.at(bot, face.support)?.stateId === face.floor && !T.routeObstruction(bot, q.trail) && canCut(bot, ctx, face.pos, q.trail)
  const valid = () => ready() && safe() && roomForCut(bot, b)
  if (!(equip || ready()) || !safe()) return false
  const skip = () => {
    if (!stillCutting()) return
    q.skip.add(T.key(face.pos))
    q.plan = null
  }
  let sent = false
  q.busy = true
  void (async () => {
    try {
      // The bridge may select a shovel for soil. Keep the pick in the pack
      // across those cuts and verify it is equipped again before rock.
      if (equip) await bot.equip(equip, 'hand')
      if (!valid()) { skip(); return }
      const before = stock(bot)
      f.starts = (f.starts || 0) + 1
      await bot.dig(b, undefined, face.side, valid, {
        expectedStateId: face.state, dimension: bot.game.dimension,
        consume: () => !sent && valid() && (sent = true),
      })
      if (!stillCutting() || !T.air(T.at(bot, face.pos))) return
      f.dug = (f.dug || 0) + 1
      if (!plan.steps) q.plan = null
      if (plan.witness && T.same(plan.witness.pos, face.pos)) plan.witnessHit = true
      if (stone) q.pickup = { pos: face.pos, drops: [quarryDrop(b, tool), b.name], before, until: Date.now() + PICKUP_MS }
    } catch (_) { skip() }
    finally { q.busy = false }
  })()
  return true
}

// An overhead cut drops its item onto a lower tread, not into the mined voxel.
// Only a settled drop of the expected name directly at or below the cut counts.
// The bridge may switch to a silk pick mid-dig, so either drop name counts.
function settledDropStance(bot, pick, step) {
  for (const e of Object.values(bot.entities || {})) {
    if (!e?.position || e.isValid === false || e.onGround !== true) continue
    let name = null
    try { name = e.getDroppedItem?.()?.name } catch (_) {}
    if (typeof name !== 'string' || !pick.drops.includes(name.replace(/^minecraft:/, ''))) continue
    const cell = e.position.floored()
    const dy = pick.pos.y - cell.y
    if (Math.abs(cell.x - pick.pos.x) > 1 || Math.abs(cell.z - pick.pos.z) > 1 || dy < 0 || dy > 2) continue
    const stand = T.stance(bot, cell)
    if (step(stand)) return stand
  }
  return null
}

function tick(bot, ctx, f, need, batchReady, now = Date.now()) {
  const pos = T.feet(bot)
  let q = f.quarryTrip
  if (!q) {
    if (!bot.supportsGuardedDig || !pos || !T.identity(bot)) return 'failed:quarry-unavailable'
    const start = T.stance(bot, pos)
    if (!bot.entity.onGround || !start) {
      if (now < (f.quarryWarmUntil ||= now + STALL_MS)) return 'running'
      return 'failed:quarry-no-entrance'
    }
    const outside = outdoor(bot, start)
    const offer = f.prepSupply?.offer
    if (offer && (!T.same(start, offer.entry) || !offerOpen(bot, ctx, offer))) return 'failed:quarry-route-changed'
    q = f.quarryTrip = { bot, world: T.identity(bot), project: ctx.castle, gen: stepGen(ctx), entry: outside ? start : null,
      mode: outside ? 'face' : 'exit', trail: outside ? [start] : [], start: stock(bot), bestGain: 0, need,
      skip: new Set(offer?.prior?.cuts), deadline: now + CASTLEFETCH_LEG_MS, attempts: 0, plan: offer?.plan,
      actionCells: new Map(), walkedDirt: new WeakSet() }
    if (offer) {
      q.sourceCuts = new Set(offer.prior?.cuts)
      rememberCuts(q, offer.plan)
    }
  }
  if (!current(bot, ctx, f, q)) return 'failed:quarry-interrupted'
  if (q.busy) return 'running'
  if (q.settlingReturn) return settleReturn(bot, ctx, q, now)
  if (q.mode !== 'face' && now >= q.deadline) return q.mode === 'exit' ? 'failed:quarry-no-entrance' : 'failed:quarry-return-blocked'
  const gain = stock(bot) - q.start
  // Only new castle stone extends a cutting leg. Exit and return have their
  // own fixed deadlines, and a funded leg completes only at its entrance.
  if (q.mode === 'face' && gain > q.bestGain) {
    q.bestGain = gain
    f.lastGainAt = now
    q.deadline = now + CASTLEFETCH_LEG_MS
  }
  const yieldBatch = q.mode === 'face' && now - (f.lastGainAt ?? f.t0) >= CASTLEFETCH_LEG_MS && batchReady()
  if (q.mode === 'face') {
    const offTrail = !ctx.temporaryEgressGoal && !T.same(pos, q.trail.at(-1))
    if (offTrail || (T.routeObstruction(bot, q.trail) === 'changed' && !refreshAgedTrail(bot, ctx, q))) {
      if (f.prepSupply && gain <= 0) {
        let detail = `expected=${T.key(q.trail.at(-1))} actual=${pos ? T.key(pos) : 'unknown'}`
        if (!offTrail) T.routeObstruction(bot, q.trail, (reason, cell, expected) => {
          detail = `${reason}=${T.key(cell)} expected=${expected ?? 'air'} actual=${T.at(bot, cell)?.stateId ?? 'unknown'}`
        })
        console.log(`castle quarry: route changed reason=${offTrail ? 'off-trail-without-waypoint' : 'changed-trail'} grounded=${bot.entity.onGround} ${detail} initial=${q.firstSource} last=${q.dispatchedSource}`)
      }
      returnTrip(bot, ctx, q, gain > 0 ? 'done' : 'failed:quarry-route-changed')
    }
  }
  const constructionReady = f.prepSupply?.returnForBuild && bot.entity.onGround && T.same(pos, q.trail.at(-1))
  if (q.mode === 'face' && (constructionReady || yieldBatch || gain >= q.need || !roomForDrop(bot, ctx) || !toolPrep.carried(bot, PICK) ||
      now >= q.deadline || q.attempts >= 8 || q.trail.length >= 128)) {
    const status = (q.capacity || !roomForDrop(bot, ctx)) ? 'failed:castlefetch-pack-full' : (gain > 0 || yieldBatch || constructionReady) ? 'done' : 'failed:quarry-no-supply'
    if (q.walkGoal && q.plan?.path.length > 1 && bot.entity.onGround === false) {
      q.settlingReturn = status
      return settleReturn(bot, ctx, q, now)
    }
    returnTrip(bot, ctx, q, status)
  }
  if (q.mode === 'face' && q.pickup) {
    const pick = q.pickup
    if (stock(bot) <= pick.before && now < pick.until) return 'running'
    if (stock(bot) <= pick.before) {
      const from = T.stance(bot, pos)
      const step = p => from && p && T.stepClear(bot, from, p) && !T.routeObstruction(bot, [from, p])
      let p = T.stance(bot, pick.pos)
      if (!step(p)) p = settledDropStance(bot, pick, step)
      if (step(p)) {
        q.plan = { path: [from, p] }
      }
      q.attempts++
    } else q.attempts = 0
    q.pickup = null
  }
  if (!q.plan) {
    const start = pos && bot.entity.onGround && T.stance(bot, pos)
    if (!start) return settlingReplan(bot, ctx, q, pos, now) ? 'running' : 'failed:quarry-no-stance'
    q.search ||= { ...search(start), until: now + FACE_SEARCH_MS }
    if (q.mode === 'face' && now >= q.search.until) {
      console.log(`castle quarry: face-search expired scanned=${q.search.furthest ?? 0}`)
      // Give a newly started return its own idle window.
      resetIdleRun(ctx)
      returnTrip(bot, ctx, q, gain > 0 ? 'done' : 'failed:quarry-idle')
      return 'running'
    }
    const admit = q.mode === 'face' && f.prepSupply && supplyAdmission(bot, ctx, f.prepSupply.offer.pack)
    const found = scan(bot, ctx, q, q.mode, admit)
    if (found === null) {
      if (q.mode === 'face' && q.search.index > (q.search.furthest ?? 0)) {
        q.search.furthest = q.search.index
        q.search.advancedAt = now
      }
      return 'running'
    }
    delete q.replanSettleUntil
    q.search = null
    if (!found) {
      if (q.mode === 'face') {
        returnTrip(bot, ctx, q, q.capacity ? 'failed:castlefetch-pack-full' : gain > 0 ? 'done' : 'failed:quarry-no-supply')
        return 'running'
      }
      return q.mode === 'exit' ? 'failed:quarry-no-entrance' : 'failed:quarry-return-blocked'
    }
    q.plan = found
    if (q.mode === 'face') rememberCuts(q, found)
    if (q.mode === 'face' && !q.announced) {
      console.log('castle quarry: verified ' + (found.face ? 'exposed face' : 'stepped seam') + ' via ' + (found.path.length - 1) + ' steps')
      q.announced = true
    }
  }
  const result = walking(bot, ctx, q, now)
  if (result === 'unsaved') return 'failed:quarry-return-unavailable'
  if (result === 'walking') return 'running'
  if (result === 'blocked') {
    if (q.plan.face) q.skip.add(T.key(q.plan.face.pos))
    q.attempts++
    q.plan = null
    if (q.mode !== 'face' && q.attempts >= 8) return 'failed:quarry-return-blocked'
    return 'running'
  }
  if (q.mode === 'exit') {
    if (!outdoor(bot, pos)) { q.plan = null; return 'running' }
    q.entry = T.stance(bot, pos)
    q.trail = [q.entry]
    q.plan = null
    q.mode = 'face'
    return 'running'
  }
  if (q.mode === 'return') {
    if (!T.same(pos, q.entry) || !bot.entity.onGround) return 'running'
    if (!entranceReady(bot, q.entry)) return 'failed:quarry-return-blocked'
    arrived(bot, ctx)
    if (q.status === 'failed:quarry-route-changed' && gain === 0 && !q.bestGain && q.sourceCuts?.size) {
      const token = Symbol('returned quarry')
      failedSupplies.set(bot, { project: q.project, world: q.world, cuts: q.sourceCuts, token })
      f.quarryToken = token
    }
    console.log('castle quarry: returned to entrance with +' + Math.max(0, gain) + ' stone')
    return q.status === 'failed:quarry-idle' && gain > 0 ? 'done' : q.status
  }
  if (q.plan.face) {
    const face = q.plan.face
    if (!cut(bot, ctx, f, q, face)) { q.skip.add(T.key(face.pos)); q.attempts++ }
    delete q.plan.face
    return 'running'
  }
  const step = q.plan.steps?.[0]
  if (step) {
    if (T.at(bot, T.shift(step.next, 0, -1))?.stateId !== step.next.floor) { q.plan = null; q.attempts++; return 'running' }
    const face = step.cuts.find(c => !T.air(T.at(bot, c.pos)))
    if (face) {
      if (!cut(bot, ctx, f, q, face)) { q.skip.add(T.key(face.pos)); q.plan = null; q.attempts++ }
      return 'running'
    }
    const next = T.stance(bot, step.next)
    if (next?.floor === step.next.floor && T.stepClear(bot, q.plan.path[0], next)) {
      q.plan.clearedStep = q.plan.steps.shift()
      q.plan.path.push(next)
      return 'running'
    }
  }
  q.plan = null
  return 'running'
}

function lipContact(bot, pos, p) {
  return Math.abs(bot.entity.position.y - pos.y) < 0.02 &&
    ![pos, pos.offset(0, 1, 0)].some(c => T.routeOccupied(bot, c)) &&
    stoneStance.rejoinLanding(bot, pos, T.shift(p), () => !T.routeObstruction(bot, [p]) &&
      String(T.at(bot, T.shift(p, 0, -1))?.getProperties?.()?.waterlogged) !== 'true')
}

function returnLip(bot, ctx, q, pos, now) {
  const walk = ctx.temporaryEgressGoal
  if (!walk || walk !== q.walkGoal || walk !== bot.pathfinder?.goal) return null
  const valid = p => lipContact(bot, pos, p)
  if (q.lip) {
    if (q.lip.gen === stepGen(ctx) && now < q.walkUntil && bot.pathfinder.isMoving() && valid(q.lip.stand)) return true
    T.clearWalk(bot, ctx)
    q.lip = null
    return null
  }
  const moving = bot.pathfinder.isMoving()
  if (now >= q.walkUntil || (!moving && ['noPath', 'timeout', 'stopped'].includes(ctx.lastPathStatus))) {
    T.clearWalk(bot, ctx)
    return null
  }
  if (moving || ctx.lastPathStatus !== 'success') return null
  const path = q.plan?.path
  // Only retry a tread from the exact edge that this return issued. The
  // adjacent contact does not become a valid origin for the regular scout.
  const target = path && T.same(path[1], walk) && path.slice(0, 2).find(valid)
  T.clearWalk(bot, ctx)
  if (!target || q.lipTried?.has(T.key(walk))) return null
  const tried = q.lipTried ||= new Set()
  tried.add(T.key(walk))
  if (!T.waypoint(bot, ctx, q, target, now, 'castle-quarry-lip')) return null
  q.lip = { stand: target, gen: stepGen(ctx) }
  q.walkGoal = ctx.temporaryEgressGoal
  console.log('castle quarry: rejoining a verified return tread')
  return true
}

function stopColdLip(bot, ctx, q, now) {
  if (q.walkGoal && ctx.temporaryEgressGoal === q.walkGoal) T.clearWalk(bot, ctx)
  q.cold = q.plan = q.search = q.walkGoal = null
  q.coldRetryAt = now + 30000
}

function coldRouteReady(bot, p, path, entry) {
  return dryFullBlock(T.at(bot, T.shift(p, 0, -1))) && T.same(path.at(-1), entry) &&
    path.at(-1).floor === entry.floor && !T.routeObstruction(bot, path)
}

function coldReturnLip(bot, ctx, q, pos, now) {
  if (q.cold && q.walkGoal) {
    if (q.walkGoal === ctx.temporaryEgressGoal && q.walkGoal === bot.pathfinder?.goal &&
        q.cold.gen === stepGen(ctx) && now < q.walkUntil && bot.pathfinder.isMoving() &&
        lipContact(bot, pos, q.cold.stand) && entranceReady(bot, q.entry) &&
        coldRouteReady(bot, q.cold.stand, q.plan.path, q.entry)) return true
    stopColdLip(bot, ctx, q, now)
    return null
  }
  if (now < (q.coldRetryAt || 0) || !bot.pathfinder || bot.pathfinder.goal || bot.pathfinder.isMoving() || ctx.temporaryEgressGoal ||
      !entranceReady(bot, q.entry)) return null
  // With only the saved entrance, recover the supporting cube from the
  // current hitbox. It may seed a no-edit return search only in this branch.
  const stand = DIR.map(([dx, dz]) => T.stance(bot, pos.offset(dx, 0, dz)))
    .find(p => p && dryFullBlock(T.at(bot, T.shift(p, 0, -1))) && lipContact(bot, pos, p))
  if (!stand) {
    q.cold = q.search = null
    return null
  }
  const gen = stepGen(ctx)
  if (!q.cold || q.cold.gen !== gen || !T.same(q.cold.stand, stand) || q.cold.stand.floor !== stand.floor) {
    q.cold = { stand, gen }
    q.search = search(stand)
  }
  const result = scan(bot, ctx, q, 'return')
  if (result === null) return true
  q.search = null
  if (!result || !coldRouteReady(bot, stand, result.path, q.entry) ||
      !T.waypoint(bot, ctx, q, stand, now, 'castle-quarry-cold-lip')) {
    stopColdLip(bot, ctx, q, now)
    return null
  }
  q.plan = result
  q.walkGoal = ctx.temporaryEgressGoal
  console.log('castle quarry: rejoining a verified return tread from saved entrance')
  return true
}

// An interrupted leg retains only its entrance in the bot's own castle
// memory. A new process walks a freshly proved route; it never replays cuts.
function resume(bot, ctx, now, repairReleased) {
  const entry = ctx.castle?.quarryEntrance
  let q = resumes.get(ctx)
  if (!entry || (ctx.step === 'castlefetch' && ctx.castleFetch?.quarryTrip?.gen === stepGen(ctx)) ||
      ctx.toolPrepActive || ctx.castleBuildFlight || ctx.castleFetchInFlight ||
      (ctx.step && !['castle', 'castlefetch', 'gocastle', 'rest'].includes(ctx.step)) ||
      (ctx.body?.owner && !['work', 'idle'].includes(ctx.body.owner)) || !savedReturn(bot, ctx)) {
    if (q?.cold && q.bot === bot) stopColdLip(bot, ctx, q, now)
    return null
  }
  const pos = T.feet(bot)
  const sameReturn = q?.entry === entry && q.bot === bot && q.project === ctx.castle
  const coldBusy = bot.isSleeping || bot.targetDigBlock || ctx.placeInFlight || ctx.digInFlight || ctx.eatInFlight ||
    (ctx.home?.ownerRequestedBuild && !ctx.home.built)
  if (q?.cold && q.bot === bot && (!sameReturn || coldBusy || (q.walkGoal && now >= q.walkUntil))) stopColdLip(bot, ctx, q, now)
  if (!pos || !bot.entity.onGround) {
    if (q?.cold && q.bot === bot && q.walkGoal) stopColdLip(bot, ctx, q, now)
    return null
  }
  if (!sameReturn) {
    q = { mode: 'return', entry, bot, project: ctx.castle }
    resumes.set(ctx, q)
  }
  const start = T.stance(bot, pos)
  if (!start) {
    if (!q.cold && q.walkGoal) return returnLip(bot, ctx, q, pos, now)
    return coldBusy ? null : coldReturnLip(bot, ctx, q, pos, now)
  }
  if (q.cold) {
    if (!q.walkGoal || q.walkGoal !== ctx.temporaryEgressGoal || q.walkGoal !== bot.pathfinder?.goal ||
        q.cold.gen !== stepGen(ctx) || !T.same(start, q.cold.stand) || start.floor !== q.cold.stand.floor ||
        Math.abs(bot.entity.position.y - start.y) >= 0.02 || !entranceReady(bot, entry) ||
        !coldRouteReady(bot, start, q.plan.path, entry)) {
      stopColdLip(bot, ctx, q, now)
      return null
    }
    T.clearWalk(bot, ctx)
    q.cold = q.walkGoal = null
    q.coldRejoined = true
  }
  if (sameReturn && q.lip) {
    if (ctx.temporaryEgressGoal === q.walkGoal) T.clearWalk(bot, ctx)
    q.plan = q.search = q.lip = null
  }
  const atEntrance = T.same(pos, entry)
  if (atEntrance && !entranceReady(bot, entry)) return null
  if (atEntrance || (!q.coldRejoined && Math.abs(pos.x - entry.x) + Math.abs(pos.z - entry.z) > 128 && outdoor(bot, start))) {
    T.clearWalk(bot, ctx)
    arrived(bot, ctx)
    return null
  }
  const releasedAt = repairReleased ? takeQuarryRelease(bot, ctx, start) : null
  if (now < (q.retryAt || 0)) {
    if (releasedAt === null || releasedAt < q.failedAt || releasedAt > now || T.same(q.failedFrom, start) ||
        !outdoor(bot, start) || !entranceReady(bot, entry) || !repairReleased()) return null
    q.retryAt = 0
  }
  let failedFrom = start
  if (!q.plan) {
    q.search ||= search(start)
    failedFrom = q.search.queue[0].p
    const result = scan(bot, ctx, q, 'return')
    if (result === null) return true
    q.search = null
    if (result) q.plan = result
  }
  if (q.plan && walking(bot, ctx, q, now) !== 'blocked') return true
  T.clearWalk(bot, ctx)
  q.plan = null
  q.failedFrom = failedFrom
  q.failedAt = now
  q.retryAt = now + 30000
  return null
}

module.exports = { tick, resume, active, walkToSurface, supplyOffer, offerFitsPack, blockedOfferDrop, offerOpen, walkSupplyApproach, stockApproach, capacityBankApproach, prepPickSource, prepPickSourceOpen,
  supplyApproachActive, stopSupplyApproach, cancelStaleSupplyApproach, failedSupply, returningSupply, savedReturn, savedReturnReady, retireSaved, yieldIdle }
