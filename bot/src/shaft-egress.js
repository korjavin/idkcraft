'use strict'

const { Vec3 } = require('vec3')
const { setTimeout: delay } = require('node:timers/promises')
const { terrain: T, noteQuarryRelease, stuckHold, PARK_MS } = require('./temporary-egress')
const record = require('./shaft-egress-record')
const shallow = require('./shallow-shaft')
const incident = require('./shaft-incident-repair')
const ledge = require('./shaft-ledge-route')
const dirtShelter = require('./dirt-shelter')
const { rejoinLanding, dryLeafLitter } = require('./fleet-stone-stance')
const flat = require('./behaviours/flat')
const { fullBlock } = require('./block-shape')
const { ordinaryStorageWork } = require('./behaviours/packroom')
const { isOwnPlaced, inHouseFootprint, protectedReason, NATURAL_SOLID, CLEAR_FLORA } = require('./behaviours/util')
const blueprint = require('./castle')
const farm = require('./farm-plan')
const fleet = require('./fleet-castle')
const memory = require('./memory')
const { timeWord } = require('./site')
const { failReason, stepGen } = require('./step')
const { needsFood } = require('./budget')
const waits = require('./wait')

const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const JOB = '.shelter-shaft-egress'
const RECOVERIES = '.shelter-shaft-recoveries'
const MAX_RECOVERIES = 8
const MAX_RISE = 16
const POCKET_RADIUS = 6
const COVERED_STANCES = 7
const RETRY_MS = 30000
const UNREACHABLE_RETRY_MS = 5000
const UNREACHABLE_GIVE_UP_MS = 15000
const PICKUP_MS = 12000
const CENTER_MARGIN = 0.36 // Half the native player's width plus room for small position corrections.
const CENTER_MS = 450
const WALK_KEY = 'shaft-egress-walk'
const OUTWARD_WALK_KEY = 'shaft-exterior-walk'
const SHALLOW_WALK_KEY = 'shallow-shaft-egress-walk'
const LEDGE_WALK_KEY = 'shaft-ledge-walk'
const TOP = new Vec3(0, 1, 0)
const NATURAL_CAPS = new Set(['dirt', 'stone', 'andesite', 'diorite', 'granite', 'tuff', 'deepslate', 'calcite'])
const states = new WeakMap()

const isCell = p => [p?.x, p?.y, p?.z].every(Number.isSafeInteger)
const atY = (base, y) => T.shift(base, 0, y - base.y)
const exactAir = (bot, p) => {
  const air = bot.registry?.blocksByName?.air?.defaultState
  return Number.isSafeInteger(air) && T.at(bot, p)?.stateId === air
}
const matches = (bot, p) => T.at(bot, p)?.stateId === p.state
const changedRingCell = (bot, j, ordinary = false) => j.ring.find(p => {
  const b = T.at(bot, p)
  return Number.isSafeInteger(b?.stateId) && (ordinary ? !ringMatches(bot, j, p, b) : b.stateId !== p.state)
})
const grounded = (bot, p) => bot.entity.onGround === true && T.same(T.feet(bot), p)
const item = (bot, name) => bot.inventory.items().find(i => i.name === name && i.count > 0)
const full = b => T.solid(b) || (b?.boundingBox === 'block' && (b.name === 'grass_block' || b.name.endsWith('_ore')))
const countMaterial = (bot, name) => bot.inventory.items().reduce((n, i) => n + (i.name === name ? i.count : 0), 0)
const countDirt = bot => countMaterial(bot, 'dirt')
const isPlank = name => typeof name === 'string' && /^[a-z0-9_]+_planks$/.test(name)

function exactPlank(bot, name) {
  if (!isPlank(name)) return null
  const b = bot.registry?.blocksByName?.[name]
  return b?.boundingBox === 'block' && b.minStateId === b.maxStateId && b.defaultState === b.minStateId &&
    Number.isSafeInteger(b.defaultState) && bot.registry.itemsByName?.[name] ? { name, state: b.defaultState } : null
}

function selectedSupport(bot, j) {
  if (j.v === 2) {
    const plank = exactPlank(bot, j.support?.name)
    return plank?.state === j.support?.state ? plank : null
  }
  const state = bot.registry?.blocksByName?.dirt?.defaultState
  return Number.isSafeInteger(state) ? { name: 'dirt', state } : null
}

function stockedSupport(bot, j, y) {
  const support = selectedSupport(bot, j)
  return !!support && countMaterial(bot, support.name) >= j.cap.y - y + 1
}

function plankKit(bot, needed) {
  for (const name of new Set(bot.inventory.items().map(i => i.name))) {
    const material = exactPlank(bot, name)
    if (material && countMaterial(bot, name) >= needed) return material
  }
  return null
}

function exactPlaceable(bot, b) {
  return Number.isSafeInteger(b.stateId) && bot.registry.blocksByName[b.name]?.defaultState === b.stateId &&
    !!bot.registry.itemsByName[b.name]
}

function fleetWork(bot, ctx, allowSelfBring = false) {
  const c = ctx.castle
  return ordinaryStorageWork(ctx, allowSelfBring) && c?.fleetProject && !c.parked &&
    bot.supportsGuardedDig === true && !(ctx.home?.ownerRequestedBuild && !ctx.home.built)
}

function journalWork(bot, ctx, allowSelfBring = false) {
  return (ctx.castle?.phase === 'prep' || (ctx.castle?.phase === 'complete' &&
    states.get(ctx)?.job?.proof === 'escape')) && fleetWork(bot, ctx, allowSelfBring)
}

function allowed(bot, ctx) {
  const s = states.get(ctx)
  const shelterExit = ctx.shelter?.dugIn &&
    (ctx.step === 'shelter' || (s && selectShaft(bot, ctx, s, T.feet(bot))))
  return journalWork(bot, ctx, !!(s?.job || s?.recoveries.flights.length || s?.ledge.job)) &&
    (!ctx.inShelter || shelterExit) && !ctx.retreat && !ctx.capacityBank && !ctx.stockpileInFlight &&
    !ctx.bring?.chestInFlight && !ctx.bring?.fillInFlight && !ctx.bring?.plantInFlight && !ctx.bring?.shearInFlight &&
    !ctx.toolPrepActive && !ctx.castleBuildFlight &&
    !ctx.buildCellsInFlight && !ctx.placeInFlight && !ctx.digInFlight &&
    !ctx.castleFetchInFlight && !ctx.castleFetchMine &&
    (!ctx.body?.owner || ['idle', 'work', 'recover'].includes(ctx.body.owner) || (shelterExit && ctx.body.owner === 'shelter')) &&
    timeWord(bot) === 'day'
}

function outsideEstates(bot, ctx, exemptFleetId) {
  try {
    const saved = memory.personalSites(bot, true)
    const castles = [ctx.castle, ...(ctx.knownCastles || []), ...saved.castles]
    const homes = [ctx.home, ...saved.homes]
    const farms = [ctx.farmBuild, ...saved.farms]
    return p => {
      try {
        if (castles.some(c => c?.site && !(exemptFleetId && c.fleetId === exemptFleetId) && blueprint.onSite(c, { ...p, y: c.site.y })) ||
            homes.some(home => inHouseFootprint(home, p))) return false
        return !farms.some(f => {
          const s = f?.site || f?.at
          return s && p.x >= s.x - 1 && p.x <= s.x + farm.W && p.z >= s.z - 1 && p.z <= s.z + farm.D
        })
      } catch (_) { return false }
    }
  } catch (_) { return () => false }
}

function unclaimed(bot, ctx, p) {
  return outsideEstates(bot, ctx)(p)
}

function shelterEstate(bot, ctx) {
  if (ctx.step !== 'shelter' || !ctx.castle?.fleetProject || !ctx.castle.fleetId || ctx.castle.parked || bot.supportsGuardedDig !== true ||
      !ordinaryStorageWork(ctx)) return null
  return outsideEstates(bot, ctx)
}

function clearSky(bot, p) {
  const limit = bot.game?.minY + bot.game?.height
  if (!Number.isSafeInteger(limit) || limit <= p.y + 2) return false
  for (let y = p.y; y < limit; y++) if (!T.air(T.at(bot, atY(p, y)))) return false
  return true
}

function rootedCapPlant(bot, p) {
  const b = T.at(bot, p)
  const properties = b?.getProperties?.()
  if (!['short_grass', 'fern'].includes(b?.name) || b.boundingBox !== 'empty' || b.shapes?.length !== 0 ||
      !properties || String(properties.waterlogged) === 'true') return false
  const soil = T.at(bot, T.shift(p, 0, -1))
  return ['dirt', 'grass_block'].includes(soil?.name) && dryCube(soil) &&
    soil.stateId === bot.registry?.blocksByName?.[soil.name]?.defaultState
}

function sides(bot, base, cap, confirmedCapRim, escape) {
  const guards = []
  for (let y = base.y; y <= cap.y + 1; y++) {
    for (const [dx, dz] of STEPS) {
      const p = T.shift(atY(base, y), dx, 0, dz)
      const b = T.at(bot, p)
      // Short lower recesses are part of the observed pocket. A high side
      // exit needs its own route proof and is outside this straight shaft.
      // Dry, noncolliding flora can remain untouched at the top perimeter.
      const rimPlant = y === cap.y + 1 && CLEAR_FLORA.has(b?.name) && b.boundingBox === 'empty' &&
        b.shapes?.length === 0 && b.getProperties?.()?.waterlogged !== true
      const observedPlant = confirmedCapRim && y === cap.y && rootedCapPlant(bot, p)
      // A farm cellar can be open at every height. Its side cells are
      // witnesses only. The climb and return never edit them.
      if (escape && (!b || /lava|water/.test(b.name) || String(b.getProperties?.()?.waterlogged) === 'true' ||
          (y === cap.y && !T.air(b) && !full(b)))) return null
      if (escape && Number.isSafeInteger(b.stateId)) {
        guards.push({ ...p, state: b.stateId })
        continue
      }
      if (!Number.isSafeInteger(b?.stateId) || (!full(b) && !rimPlant && !observedPlant && (!T.air(b) || (y > base.y + 2 && y <= cap.y)))) return null
      guards.push({ ...p, state: b.stateId })
    }
  }
  return guards
}

function peerInShaft(bot, j) {
  return Object.values(bot.players || {}).some(player => {
    if (player?.username === bot.username || player?.entity === bot.entity) return false
    const p = T.feet({ entity: player?.entity })
    return p && (j.pocket.some(stand => T.same(stand, p)) ||
      (Math.abs(p.x - j.base.x) <= 1 && Math.abs(p.z - j.base.z) <= 1 && p.y < j.landing.y && p.y >= j.base.y - 1))
  }) || j.pocket.some(p => flat.cellOccupiedByMob(bot, p.x, p.y, p.z))
}

function capReceipt(bot, ctx, cap, permit) {
  return permit?.v === 1 && permit.world === T.identity(bot) && permit.owner === bot.username &&
    permit.project === ctx.castle.fleetId && permit.cap?.name === cap.name && permit.cap.state === cap.state && T.same(permit.cap, cap)
}

function confirmedCap(bot, ctx, cap, permit) {
  try {
    const receipt = permit === undefined ? record.read(bot, '.shelter-shaft-cap') : permit
    return receipt?.source === 'server-confirmed' && capReceipt(bot, ctx, cap, receipt)
  } catch (_) { return false }
}

const enclosedFeet = (bot, p) => STEPS.every(([dx, dz]) => full(T.at(bot, T.shift(p, dx, 0, dz))))

function ownership(bot, ctx, b, permit) {
  if (NATURAL_CAPS.has(b.name) && protectedReason(bot, b, { ...ctx, recovery: null, castleClear: false }) === null) return 'natural'
  if (b.name !== 'cobblestone') return null
  if (isOwnPlaced(ctx, b) || (['server-confirmed', 'surveyed-current'].includes(permit?.source) &&
      capReceipt(bot, ctx, { ...b.position, name: b.name, state: b.stateId }, permit))) return 'owned'
  return null
}

// The outside geometry is identical before the three-cell night dig and
// after it is capped. No block or receipt needs projecting into the world.
function surfaceExit(bot, base, cap, higherExitCtx = null, confirmedCapRim = false, escape = false) {
  const ring = sides(bot, base, cap, confirmedCapRim, escape)
  const headroom = p => escape ? [0, 1, 2].every(y => T.air(T.at(bot, T.shift(p, 0, y)))) : clearSky(bot, p)
  if (!ring || !headroom(T.shift(cap, 0, 1))) return null
  const floor = T.at(bot, T.shift(base, 0, -1))
  if (!Number.isSafeInteger(floor?.stateId) || !full(floor)) return null
  const turns = []
  const route = (landing, dx, dz, capRef, turning = false) => {
    const exit = T.stance(bot, T.shift(landing, dx, 0, dz))
    if (!exit || T.routeObstruction(bot, [landing, exit]) || ((turning || capRef) && !clearSky(bot, exit))) return null
    if (capRef && !unclaimed(bot, higherExitCtx, exit)) return null
    return { ring, floor: floor.stateId, landing, exit, ...(capRef && { capRef }) }
  }
  for (const [dx, dz] of STEPS) {
    const landing = T.stance(bot, T.shift(cap, dx, higherExitCtx ? 2 : 1, dz))
    if (!landing || !headroom(landing)) continue
    // The higher landing's floor is above the cap. Restore against its
    // original full side block at cap elevation instead.
    let ref = null
    if (higherExitCtx) {
      const b = T.at(bot, T.shift(cap, dx, 0, dz))
      if (!full(b) || !unclaimed(bot, higherExitCtx, landing)) continue
      ref = { ...b.position, state: b.stateId }
    }
    const straight = route(landing, dx, dz, ref)
    if (straight) return straight
    turns.push({ landing, dx, dz, ref })
  }
  for (const { landing, dx, dz, ref } of turns) {
    const turning = route(landing, dz, -dx, ref, true) || route(landing, -dz, dx, ref, true)
    if (turning) return turning
  }
  return null
}

function coveredStance(bot, p) {
  const floor = T.at(bot, T.shift(p, 0, -1))
  const foot = T.at(bot, p)
  const head = T.shift(p, 0, 1)
  if (!dryCube(floor) ||
      !(T.solid(floor) || floor.name === 'grass_block' || blueprint.isStone(floor.name) || isPlank(floor.name)) ||
      !T.air(T.at(bot, head)) || T.routeOccupied(bot, head) || T.routeOccupied(bot, p)) return null
  if (T.air(foot)) return { ...p, floor: floor.stateId }
  if (Number.isSafeInteger(foot?.stateId) && dryLeafLitter(foot)) return { ...p, floor: floor.stateId, litter: foot.stateId }
  return null
}

function clearAperture(bot, cap) {
  return [1, 2].every(dy => {
    const p = T.shift(cap, 0, dy)
    return exactAir(bot, p) && !T.routeOccupied(bot, p)
  })
}

function coveredExit(bot, ctx, base, cap) {
  const top = T.shift(cap, 0, 1)
  if (!clearAperture(bot, cap)) return null
  // The climb still has its ordinary two clear blocks. Only the sky check
  // moves outward, along supported ground beneath the canopy.
  const limit = bot.game?.minY + bot.game?.height
  let roof
  for (let y = top.y + 2; y < limit; y++) {
    roof = T.at(bot, atY(top, y))
    if (!T.air(roof)) break
  }
  if (!roof?.name.endsWith('_leaves') || String(roof.getProperties?.()?.waterlogged) === 'true') return null
  const ring = sides(bot, base, cap, true)
  const floor = T.at(bot, T.shift(base, 0, -1))
  if (!ring || !dryCube(floor) || !full(floor)) return null
  const allowedStance = outsideEstates(bot, ctx)
  const seen = new Set([T.key(top)])
  const queue = [[]]
  for (const path of queue) {
    const here = path.at(-1) || top
    if (path.length >= 2 && clearSky(bot, here)) return { ring, floor: floor.stateId, landing: path[0], exit: path[1], coveredRoute: path }
    if (path.length === COVERED_STANCES) continue
    for (const [dx, dz] of STEPS) {
      const p = T.shift(here, dx, 0, dz), key = T.key(p)
      if (seen.has(key)) continue
      seen.add(key)
      const next = coveredStance(bot, p)
      if (next && allowedStance(p)) queue.push([...path, next])
    }
  }
  return null
}

function futureShelterExit(bot, ctx, surface, depth) {
  const cap = T.shift(surface, 0, -1), base = T.shift(surface, 0, -depth)
  const stand = T.stance(bot, surface)
  if (!stand || T.routeObstruction(bot, [stand]) || !unclaimed(bot, ctx, cap)) return false
  const exit = surfaceExit(bot, base, cap)
  return !!exit && !peerInShaft(bot, { base, landing: exit.landing, pocket: [base] })
}

// A failed walk under a flooded field can have a dry vertical exit a
// few steps away. Cross the beds without digging. Borrow one plain cube
// at grade, then use the same persistent support removal and cap restore
// sequence as a shelter. Require the replacement before starting.
function cellarPaths(bot, from) {
  // Farmland is 15/16 high. Convert the body sample to the air cell
  // above the bed for both the initial route and subsequent waypoints.
  if (T.at(bot, from)?.name === 'farmland') from = T.shift(from, 0, 1)
  const stand = (bot, p) => T.air(T.at(bot, p)) && T.air(T.at(bot, T.shift(p, 0, 1))) &&
    (T.stance(bot, p) || T.at(bot, T.shift(p, 0, -1))?.name === 'farmland')
  return T.routes(bot, from, 6, null, [0, -1, 1], { stand, limit: 48 })
}

function cellarPlan(bot, ctx, from) {
  const grade = ctx.castle.site.y
  const paths = cellarPaths(bot, from)
  const pocket = [...paths.values()].map(n => n.p)
  if (!pocket.some(p => STEPS.some(([x, z]) => [0, -1, -2].some(y => T.at(bot, T.shift(p, x, y, z))?.name === 'water')))) return null
  for (const base of pocket) {
    if (grade - base.y < 3 || grade - base.y > MAX_RISE || from.y < base.y - 1) continue
    const cap = atY(base, grade - 1)
    const b = T.at(bot, cap)
    if (!full(T.at(bot, T.shift(base, 0, -1))) || !full(b) || !exactPlaceable(bot, b) ||
        !item(bot, b.name) || countDirt(bot) < grade - base.y + Number(b.name === 'dirt')) continue
    let y = base.y
    while (y < cap.y && exactAir(bot, atY(base, y))) y++
    if (y !== cap.y) continue
    const surface = surfaceExit(bot, base, cap, null, false, true)
    if (!surface) continue
    const j = { v: 1, owner: bot.username, world: T.identity(bot), project: ctx.castle.fleetId,
      base, cap: { ...cap, name: b.name, state: b.stateId }, proof: 'escape', ...surface, pocket: [base], supports: [], opened: false }
    if (valid(j) && !peerInShaft(bot, j)) return j
  }
  return null
}

function startCellar(bot, ctx, now) {
  if (ctx.castle?.phase !== 'complete' || !fleetWork(bot, ctx) || ctx.retreat || ctx.inShelter ||
      ctx.breath || ctx.recovery || ctx.digInFlight || ctx.placeInFlight || !bot.entity.onGround ||
      timeWord(bot) !== 'day' || (ctx.lastPathStatus !== 'noPath' && failReason(ctx.stepStatus) !== 'unreachable')) return
  const here = T.feet(bot)
  const rise = ctx.castle.site?.y - here?.y
  if (!(rise >= 3 && rise <= MAX_RISE)) return
  const s = state(bot, ctx)
  if (s.job || s.error || s.recoveries.error || s.recoveries.flights.length || s.ledge.job || s.shallow.job ||
      s.dirt.job || now < s.cellarRetry) return
  s.cellarRetry = now + 5000
  if (!fleet.isCurrent(bot, ctx.castle)) return
  const j = cellarPlan(bot, ctx, here)
  if (j && save(bot, s, j)) console.log(`shaft egress cellar base=${T.key(j.base)} cap=${T.key(j.cap)}`)
}

function plan(bot, ctx, from) {
  const seen = T.routes(bot, from, POCKET_RADIUS)
  // The generic temporary-opening flood only accepts its own natural solid
  // floors. A confirmed single-cell shelter can preserve an exact grass floor.
  const grass = bot.registry?.blocksByName?.grass_block?.defaultState
  const grassPocket = !seen.size && Number.isSafeInteger(grass) && T.stance(bot, from)?.floor === grass
  if ((!seen.size && !grassPocket) || seen.size > 12) return null
  const pocket = grassPocket ? [from] : [...seen.values()].map(({ p }) => p)
  let permit
  try { permit = record.read(bot, '.shelter-shaft-cap') } catch (_) { return null }
  for (const base of pocket) {
    let b, rise = 0
    while (rise <= MAX_RISE && exactAir(bot, atY(base, base.y + rise))) rise++
    if (rise < 2 || rise > MAX_RISE) continue
    const cap = atY(base, base.y + rise)
    b = T.at(bot, cap)
    if (!full(b) || !exactPlaceable(bot, b) || !unclaimed(bot, ctx, cap)) continue
    const proof = ownership(bot, ctx, b, permit)
    if (!proof) continue
    const capState = { ...cap, name: b.name, state: b.stateId }
    const dirtOnGrass = grassPocket && b.name === 'dirt' && !needsFood(bot)
    const confirmedShallow = pocket.length === 1 && rise === 2 && (b.name === 'cobblestone' || dirtOnGrass) &&
      confirmedCap(bot, ctx, capState, permit) && enclosedFeet(bot, base)
    if (grassPocket && !confirmedShallow) continue
    // Both exits require a separate full block on the chosen side at cap
    // elevation, as the landing floor or the face used to restore the cap.
    const confirmedCobble = confirmedShallow && b.name === 'cobblestone'
    const surface = surfaceExit(bot, base, cap, null, confirmedCobble) ||
      (confirmedCobble && (surfaceExit(bot, base, cap, ctx, true) || coveredExit(bot, ctx, base, cap)))
    if (!surface) continue
    const j = { v: 1, owner: bot.username, world: T.identity(bot), project: ctx.castle.fleetId, base, cap: capState,
      proof, ...surface, pocket, supports: [], opened: false }
    if (!peerInShaft(bot, j)) return j
  }
  return null
}

function valid(j) {
  const { base, cap, landing, exit, pocket, ring, supports, pending } = j || {}
  const plank = j?.v === 2 && !j.shallow && isPlank(j.support?.name) && Number.isSafeInteger(j.support.state)
  if (!((j?.v === 1 || plank) && typeof j.world === 'string' && typeof j.owner === 'string' && typeof j.project === 'string' &&
    [base, cap, landing, exit].every(isCell) && base.x === cap.x && base.z === cap.z &&
    cap.y - base.y >= 2 && cap.y - base.y <= MAX_RISE && landing.y === cap.y + (j.capRef ? 2 : 1) && exit.y === landing.y &&
    Math.abs(base.x - landing.x) + Math.abs(base.z - landing.z) === 1 &&
    Math.abs(exit.x - landing.x) + Math.abs(exit.z - landing.z) === 1 && Math.abs(exit.x - cap.x) + Math.abs(exit.z - cap.z) === 2 &&
    typeof j.opened === 'boolean' && [j.floor, cap.state, landing.floor, exit.floor].every(Number.isSafeInteger) &&
    (j.proof === 'escape' ? (j.v === 1 && !j.shallow && !j.capRef && !j.coveredRoute &&
      (NATURAL_CAPS.has(cap.name) || cap.name === 'cobblestone')) : NATURAL_CAPS.has(cap.name) ? j.proof === 'natural' : cap.name === 'cobblestone' && j.proof === 'owned') &&
    Array.isArray(pocket) && pocket.length > 0 && pocket.length <= 12 && pocket.every(p => isCell(p) && p.y === base.y) && pocket.some(p => T.same(p, base)) &&
    Array.isArray(ring) && ring.length === 4 * (cap.y - base.y + 2) && ring.every(p => isCell(p) && Number.isSafeInteger(p.state)) &&
    Array.isArray(supports) && supports.length <= 2 && supports.every((y, i) => Number.isSafeInteger(y) && y >= base.y &&
      y <= (j.opened ? cap.y : cap.y - 3) && (!i || y === supports[i - 1] + 1)))) return false
  if (!ring.every((p, i) => {
    const [dx, dz] = STEPS[i % STEPS.length]
    return p.x === base.x + dx && p.y === base.y + Math.floor(i / STEPS.length) && p.z === base.z + dz
  })) return false
  if (j.capRef && !(cap.y === base.y + 2 && cap.name === 'cobblestone' && j.proof === 'owned' &&
    isCell(j.capRef) && T.same(j.capRef, T.shift(landing, 0, -2)) && ring.some(p => T.same(p, j.capRef) && p.state === j.capRef.state))) return false
  if (j.coveredRoute !== undefined) {
    const route = j.coveredRoute
    if (j.shallow || j.capRef || cap.y !== base.y + 2 || cap.name !== 'cobblestone' || pocket.length !== 1 ||
        !Array.isArray(route) || route.length < 2 || route.length > COVERED_STANCES ||
        !route.every((p, i) => isCell(p) && p.y === landing.y && Number.isSafeInteger(p.floor) &&
          (p.litter === undefined || Number.isSafeInteger(p.litter)) && !T.same(p, T.shift(cap, 0, 1)) &&
          (!i || Math.abs(p.x - route[i - 1].x) + Math.abs(p.z - route[i - 1].z) === 1)) ||
        new Set(route.map(T.key)).size !== route.length ||
        ![landing, exit].every((p, i) => T.same(p, route[i]) && p.floor === route[i].floor && p.litter === route[i].litter)) return false
  }
  if (!pending) return true
  if (!Number.isSafeInteger(pending.y) || pending.y < base.y || pending.y > cap.y) return false
  if (pending.op === 'open') return !j.opened && pending.y === cap.y
  if (pending.op === 'restore') return j.opened && !supports.length && pending.y === cap.y
  if (pending.op === 'clear') return supports.includes(pending.y) && (!plank || pending.state === j.support.state)
  return pending.op === 'stage' && supports.length <= 1 && pending.y <= (j.opened ? cap.y : cap.y - 3) &&
    [pending.before, pending.placed, pending.floor].every(Number.isSafeInteger) && pending.before !== pending.placed &&
    (!plank || pending.placed === j.support.state) &&
    (!supports.length ? pending.y === base.y : pending.y === supports[0] + 1)
}

function inShaftColumn(j, p) {
  return p && p.x === j.base.x && p.z === j.base.z && p.y >= j.base.y && p.y <= j.cap.y
}

function witnesses(j) {
  const cells = [...j.ring, j.capRef].filter(Boolean)
  for (const p of [...j.pocket, ...(j.coveredRoute || [j.landing, j.exit])]) cells.push(T.shift(p, 0, -1), p, T.shift(p, 0, 1))
  for (let y = j.base.y - 1; y <= j.cap.y + 2; y++) cells.push(atY(j.base, y))
  return cells
}

function overlaps(a, b) {
  return a.world === b.world && (witnesses(a).some(p => inShaftColumn(b, p)) || witnesses(b).some(p => inShaftColumn(a, p)))
}

function readRecoveries(bot, primary) {
  const recoveries = { flights: [], error: false }
  try {
    const saved = record.read(bot, RECOVERIES)
    if (saved === null) return recoveries
    if (saved.v !== 1 || !Array.isArray(saved.jobs) || saved.jobs.length > MAX_RECOVERIES || !saved.jobs.every(valid) ||
        saved.jobs.some((j, i) => (primary && overlaps(j, primary)) || saved.jobs.slice(0, i).some(other => overlaps(j, other)))) {
      throw Error('invalid shaft recovery registry')
    }
    recoveries.flights = saved.jobs.map(job => ({ job, queue: recoveries, active: false, epoch: 0 }))
  } catch (_) {
    recoveries.error = true
    console.log('shaft egress held: unreadable or overlapping recovery journals')
  }
  return recoveries
}

function state(bot, ctx) {
  let s = states.get(ctx)
  if (!s) {
    s = { active: false, epoch: 0, job: null }
    try { s.job = record.read(bot, JOB); if (s.job !== null && !valid(s.job)) throw Error('invalid shaft journal') }
    catch (_) { s.job = null; s.error = true; console.log('shaft egress held: unreadable journal') }
    s.recoveries = readRecoveries(bot, s.job)
    s.shallow = { file: shallow.FILE, active: false, epoch: 0 }
    try {
      s.shallow.job = record.read(bot, shallow.FILE)
      if (s.shallow.job && !shallow.valid(s.shallow.job)) throw Error('invalid shallow journal')
    } catch (_) { s.shallow.error = true; console.log('shallow shaft held: unreadable journal') }
    s.ledge = { file: ledge.FILE, active: false, epoch: 0 }
    try {
      s.ledge.job = record.read(bot, ledge.FILE)
      if (s.ledge.job && !ledge.valid(bot, s.ledge.job)) throw Error('invalid ledge journal')
    } catch (_) { s.ledge.error = true; console.log('ledge egress held: unreadable journal') }
    s.dirt = { file: dirtShelter.FILE, active: false, epoch: 0 }
    try {
      s.dirt.job = record.read(bot, dirtShelter.FILE)
      if (s.dirt.job !== null && !dirtShelter.valid(bot, s.dirt.job)) throw Error('invalid dirt shelter')
      // A restart never continues excavating an unfinished night shelter.
      s.dirt.recover = !!s.dirt.job && !s.dirt.job.capped
    } catch (_) { s.dirt.error = true; console.log('dirt shelter held: unreadable construction journal') }
    states.set(ctx, s)
  }
  return s
}

function save(bot, s, next) {
  s.lastHeld = 0 // a journal change is progress: restart the give-up clock
  if (s.file === dirtShelter.FILE) {
    // A replacement session or a changed file must never be overwritten by
    // this process's delayed acknowledgment.
    try {
      if (JSON.stringify(record.read(bot, s.file)) !== JSON.stringify(s.job)) throw Error('different dirt shelter')
    } catch (_) {
      s.error = true
      return false
    }
  }
  if (s.queue) {
    if (s.retired) return false
    const present = s.queue.flights.includes(s)
    const jobs = s.queue.flights.map(f => f === s ? next : f.job).filter(Boolean)
    if (next && !present) jobs.push(next)
    if (!record.write(bot, RECOVERIES, { v: 1, jobs })) { s.error = true; return false }
    if (next && !present) s.queue.flights.push(s)
    if (!next) {
      s.retired = true
      s.queue.flights = s.queue.flights.filter(f => f !== s)
    }
  } else if (!record.write(bot, s.file || JOB, next)) { s.error = true; return false }
  s.job = next
  return true
}

function stopWalk(bot, ctx) {
  if ([WALK_KEY, OUTWARD_WALK_KEY, SHALLOW_WALK_KEY, LEDGE_WALK_KEY].includes(ctx.lastGoalKey)) T.clearWalk(bot, ctx)
}

function suspend(bot, ctx) {
  const s = states.get(ctx)
  for (const flight of [s, ...(s?.recoveries.flights || []), s?.shallow, s?.ledge, s?.dirt]) {
    if (!flight?.active) continue
    if (flight === s.dirt) { flight.recover = true; stopDirtWalk(bot, ctx, flight) }
    flight.active = false
    flight.departure = null
    flight.epoch++
    stopWalk(bot, ctx)
    releaseCenter(bot, flight)
    if (flight.jumping) bot.setControlState?.('jump', false)
    if (flight.digging) bot.stopDigging?.()
  }
}

function hold(bot, ctx, s, now, reason, retryMs = RETRY_MS, giveUpMs) {
  stopWalk(bot, ctx)
  if (s.reason !== reason) console.log(`shaft egress held: ${reason}`)
  ctx.shaftHold = { until: now + retryMs, ms: retryMs } // h0lo.31: tick() declares it on every cooldown tick
  // Park only this state. Never wait forever: an opened cap stays in the journal and its restore resumes after the park.
  if (stuckHold(s, now, reason, retryMs, 'shaft egress', giveUpMs)) s.parkUntil = now + PARK_MS
  s.reason = reason
  s.retryAt = now + retryMs
  return true
}

function currentScope(bot, ctx, s, j) {
  return s.active && allowed(bot, ctx) && ownedJournal(bot, ctx, j) && fleet.isCurrent(bot, ctx.castle) && !peerInShaft(bot, j) &&
    (j.proof === 'escape' || unclaimed(bot, ctx, j.cap))
}

function current(bot, ctx, s, j) {
  return currentScope(bot, ctx, s, j) && currentGeometry(bot, ctx, j)
}

// The ring records the sides of the shaft; ordinary climbing never edits
// them. A side that also supplies a route floor or placement face stays exact.
function ringMatches(bot, j, p, b = T.at(bot, p)) {
  if (b?.stateId === p.state) return true
  const types = bot.registry?.blocksByName
  if (j.shallow || j.coveredRoute || j.proof !== 'owned' || p.state !== types?.dirt?.defaultState ||
      b?.name !== 'grass_block' || b.stateId !== types?.grass_block?.defaultState ||
      String(b.getProperties?.()?.snowy) !== 'false' || !dryCube(b)) return false
  if (T.same(p, j.capRef) || [j.landing, j.exit, ...j.pocket].some(s =>
    p.x === s.x && p.z === s.z && p.y >= s.y - 1 && p.y <= s.y + 1)) return false
  return dryCube(T.at(bot, T.shift(p, 0, -1))) && !T.routeObstruction(bot, [j.landing, j.exit])
}

function dryCube(b) {
  return Number.isSafeInteger(b?.stateId) && b.boundingBox === 'block' &&
    String(b.getProperties?.()?.waterlogged) !== 'true' && fullBlock(b)
}

function currentCoveredRoute(bot, ctx, j) {
  if (!clearAperture(bot, j.cap) || !clearSky(bot, j.coveredRoute.at(-1))) return false
  const allowedStance = outsideEstates(bot, ctx)
  return j.coveredRoute.every(p => {
    const stand = coveredStance(bot, p)
    return stand?.floor === p.floor && stand.litter === p.litter && allowedStance(p)
  })
}

function currentGeometry(bot, ctx, j) {
  const grassFloor = j.floor === bot.registry?.blocksByName?.grass_block?.defaultState
  const dirtPocket = grassFloor && j.cap.name === 'dirt' && j.cap.y === j.base.y + 2
  const capPlants = !j.shallow && j.cap.name === 'cobblestone'
    ? j.ring.filter(p => p.y === j.cap.y && CLEAR_FLORA.has(T.at(bot, p)?.name))
    : []
  const observedPlant = j.proof !== 'escape' && capPlants.length > 0
  const needsReceipt = j.proof !== 'escape' && (j.capRef || j.coveredRoute || dirtPocket || (grassFloor && j.cap.name === 'cobblestone') || observedPlant)
  const turning = j.exit.x !== 2 * j.landing.x - j.cap.x || j.exit.z !== 2 * j.landing.z - j.cap.z
  const clearRoute = j.coveredRoute
    ? currentCoveredRoute(bot, ctx, j)
    : (!(turning || j.capRef || observedPlant) || !T.routeObstruction(bot, [j.landing, j.exit])) &&
      (!turning || (clearSky(bot, j.exit) && (!j.capRef ||
        (clearSky(bot, T.shift(j.cap, 0, 1)) && clearSky(bot, j.landing)))))
  return (j.v !== 2 || !!selectedSupport(bot, j)) && j.ring.every(p => ringMatches(bot, j, p)) &&
    clearRoute &&
    (!observedPlant || (capPlants.every(p => (p.x !== j.landing.x || p.z !== j.landing.z) && rootedCapPlant(bot, p) &&
      j.ring.some(soil => T.same(soil, T.shift(p, 0, -1)) && matches(bot, soil))) &&
      unclaimed(bot, ctx, j.landing) && unclaimed(bot, ctx, j.exit))) &&
    // A cold dirt admission defers to survival before the first opening.
    (!needsReceipt || j.opened || (j.pending?.op === 'open' && exactAir(bot, j.cap)) ||
      ((!dirtPocket || !needsFood(bot)) && confirmedCap(bot, ctx, j.cap))) &&
    (!j.capRef || (matches(bot, j.capRef) &&
      unclaimed(bot, ctx, j.landing) && unclaimed(bot, ctx, j.exit))) &&
    (!j.shallow || ((j.opened || j.pending?.op === 'open' || shallow.receipt(bot, j)) && clearSky(bot, T.shift(j.cap, 0, 1)) &&
      clearSky(bot, j.exit) && shallow.grass(bot, T.shift(j.landing, 0, -1)) &&
      !T.routeObstruction(bot, [j.exit]) && shallow.intact(bot, j)))
}

function ownedJournal(bot, ctx, j) {
  return !!j && j.owner === bot.username && j.world === T.identity(bot) && j.project === ctx.castle?.fleetId
}

function nearbyJob(bot, ctx, j, here) {
  return ownedJournal(bot, ctx, j) && here &&
    Math.abs(here.x - j.base.x) + Math.abs(here.z - j.base.z) <= POCKET_RADIUS && here.y >= j.base.y - 1 && here.y <= j.exit.y + 2
}

function awaitingGrass(repair) { return repair && repair.next === repair.operations.length }

function localJob(bot, ctx, j, here, repair) {
  if (!nearbyJob(bot, ctx, j, here)) return false
  if (repair) return !awaitingGrass(repair)
  // An externally changed route can still need repair even after the bot
  // is safely outside it. Keep the record without sending it back into a
  // known conflict from a different outdoor stance above the landing.
  return !(here.y > j.landing.y && (here.x !== j.base.x || here.z !== j.base.z) &&
    bot.entity.onGround === true && changedRingCell(bot, j) &&
    T.stance(bot, here) && clearSky(bot, here))
}

function ordinaryFlights(s) { return [s, ...s.recoveries.flights] }

function exactShaftPose(bot, s, here) {
  const j = s.job
  if (s.repair) return T.same(s.repair.operations[s.repair.next]?.from, here)
  if (inShaftColumn(j, here) || j.pocket.some(p => T.same(p, here))) return true
  if (!j.opened) return false
  // Independent shafts can share a dry outdoor stance. Reserve it for the
  // journal whose current phase can actually act from that stance.
  const atExit = T.same(j.exit, here)
  const atTop = T.same(atY(j.base, j.cap.y + 1), here)
  const op = j.pending
  if (op) return (atExit && (op.op === 'restore' || (op.op === 'clear' && op.y === j.cap.y))) ||
    (atTop && op.op === 'stage' && op.y === j.cap.y)
  const lastSupport = j.supports.length === 1 && j.supports[0] === j.cap.y
  return ((atExit && !j.supports.length) || (lastSupport && (atExit || atTop || T.same(j.landing, here)))) &&
    !!item(bot, j.cap.name)
}

function ownsShaftMotion(bot, ctx, primary, s) {
  return s.busy || (primary.selected === s && ctx.lastGoalKey === WALK_KEY && !!ctx.temporaryEgressGoal &&
    ctx.temporaryEgressGoal === bot.pathfinder?.goal)
}

function witnessedShaft(bot, ctx, s) {
  const j = s.job
  if (s.error || peerInShaft(bot, j) || !(j.proof === 'escape' || unclaimed(bot, ctx, j.cap))) return false
  return s.repair ? incident.observed(bot, s.repair) : currentGeometry(bot, ctx, j)
}

function pendingClearState(bot, j) {
  return j.pending.state ?? selectedSupport(bot, j)?.state
}

// A pending clear can neither confirm removal nor retry against a different
// full block. Walk away on dry, level ground before ordinary work can
// quarry beside the exit. The ambiguous receipt remains unchanged.
function exteriorDeparture(bot, s, here) {
  const j = s.job
  if (s.error || s.repair || j.shallow || !j.opened || j.pending?.op !== 'clear' || j.pending.y !== j.cap.y ||
      j.supports.length !== 1 || j.supports[0] !== j.cap.y || !grounded(bot, here) || here.y < j.exit.y) return false
  const cap = T.at(bot, j.cap)
  const expected = pendingClearState(bot, j)
  if (!Number.isSafeInteger(expected) || !Number.isSafeInteger(cap?.stateId) || cap.stateId === expected || !full(cap)) return false
  const distance = p => Math.abs(p.x - j.cap.x) + Math.abs(p.z - j.cap.z)
  const start = T.stance(bot, here)
  if (distance(here) < 2 || !start || T.routeObstruction(bot, [j.landing, j.exit]) ||
      T.routeObstruction(bot, [start]) || peerInShaft(bot, j) || !clearSky(bot, here) ||
      (!T.same(here, j.exit) && !clearSky(bot, j.exit))) return false
  const outward = (next, from) => next.y === from.y && distance(next) > distance(from)
  for (const path of ledge.groundedPaths(bot, start, 32, outward)) {
    if (distance(path.at(-1)) > POCKET_RADIUS) return path
  }
  return false
}

function blockedShaft(bot, s) {
  const j = s.job
  if (s.error || s.repair || j.shallow || !j.opened || j.pending || peerInShaft(bot, j)) return false
  const support = selectedSupport(bot, j)
  const supportStates = j.supports.map(y => T.at(bot, atY(j.base, y))?.stateId)
  if (!support || !supportStates.every(Number.isSafeInteger)) return false
  let changed = supportStates.some(state => state !== support.state)
  for (const p of j.ring) {
    const b = T.at(bot, p)
    if (!Number.isSafeInteger(b?.stateId)) return false
    if (!ringMatches(bot, j, p, b)) changed = true
  }
  return changed
}

function untouchedShaft(s) {
  const j = s.job
  return !s.busy && !s.repair && !j.shallow && !j.opened && !j.pending && !j.supports.length
}

function canLeaveShaft(bot, ctx, s) {
  return blockedShaft(bot, s) || (untouchedShaft(s) && matches(bot, s.job.cap) && witnessedShaft(bot, ctx, s))
}

function outsideCells(parent) {
  const jobs = [...ordinaryFlights(parent).map(s => s.job), parent.shallow.job].filter(Boolean)
  const columns = new Set(jobs.map(j => `${j.base.x},${j.base.z}`))
  const cells = new Set(jobs.flatMap(witnesses).concat(parent.ledge.job?.baseline || []).map(T.key))
  const clear = p => !columns.has(`${p.x},${p.z}`) && !cells.has(T.key(p))
  return (p, from) => [-1, 0, 1].every(dy => clear(T.shift(p, 0, dy))) &&
    (!from || p.y === from.y || clear(T.shift(p.y < from.y ? p : from, 0, 2)))
}

function exteriorPath(bot, parent, j, here, previous) {
  const distance = p => Math.abs(p.x - j.base.x) + Math.abs(p.z - j.base.z)
  const start = T.stance(bot, here)
  const clear = outsideCells(parent)
  if (distance(here) < 2 || !start || !clear(start) || !clearSky(bot, start) || T.routeObstruction(bot, [start])) return null
  const index = previous?.findIndex(p => T.same(p, start)) ?? -1
  if (index >= 0) {
    const remaining = previous.slice(index)
    if (remaining.every((p, i) => clear(p, remaining[i - 1])) && !T.routeObstruction(bot, remaining) &&
        clearSky(bot, remaining.at(-1))) return remaining
  }
  // The first two edges may turn around a lip without looping back
  // towards the shaft. Only the starting and destination columns need a
  // full sky scan; all steps still prove dry footing and swept air.
  const outward = (next, from, path) => distance(next) >= Math.max(2, distance(start) - 1) &&
    (path.length <= 2 || distance(next) > distance(from)) && clear(next, from)
  for (const path of ledge.groundedPaths(bot, start, 96, outward)) {
    const end = path.at(-1)
    if (distance(end) > POCKET_RADIUS && end.y >= j.landing.y && clearSky(bot, end)) return path
  }
  return null
}

function lowerDeparture(bot, ctx, parent, s, here) {
  const j = s.job
  if (parent.shallow.error || parent.ledge.error || !grounded(bot, here) || bot.entity.isInWater === true ||
      (!j.opened && here.y < j.landing.y) || !canLeaveShaft(bot, ctx, s) || !(j.proof === 'escape' || unclaimed(bot, ctx, j.cap))) return null
  return exteriorPath(bot, parent, j, here)
}

function ordinaryExterior(bot, ctx, parent, s, here) {
  const j = s.job
  if (ctx.inShelter || parent.shallow.error || parent.ledge.error || bot.entity.isInWater === true ||
      !matches(bot, j.cap) || !witnessedShaft(bot, ctx, s)) return false
  let candidates = [here]
  if (!grounded(bot, here)) {
    const walk = ctx.fleetCastleWalk
    // At a jump or step edge, only an installed ordinary work walk can
    // borrow a stance immediately below the current loaded feet column.
    if (ctx.step !== 'castle' || ctx.body?.owner !== 'work' || walk?.project !== ctx.castle ||
        walk.gen !== stepGen(ctx) || !walk.goal || walk.goal !== ctx.castleGoal || walk.goal !== bot.pathfinder?.goal ||
        (walk.until && Date.now() >= walk.until) || !T.air(T.at(bot, T.shift(here, 0, 1)))) return false
    candidates = [here, T.shift(here, 0, -1)]
  } else if (!T.stance(bot, here) && Math.abs(bot.entity.position.y - here.y) < 0.02 &&
      outsideCells(parent)(here) && ![here, T.shift(here, 0, 1)].some(p => T.routeOccupied(bot, p))) {
    // Native arrival can coast beyond the centre of its full floor while
    // retaining positive hitbox contact. This only proves exterior passage.
    candidates = STEPS.map(([dx, dz]) => here.offset(dx, 0, dz)).filter(p => rejoinLanding(bot, here, p, T.stance))
  }
  for (const p of candidates) {
    if (p.y < j.landing.y) continue
    const path = exteriorPath(bot, parent, j, p, s.exteriorPath)
    if (path) { s.exteriorPath = path; return true }
  }
  s.exteriorPath = null
  return false
}

function leavesWithWork(bot, ctx, s) {
  const walk = ctx.fleetCastleWalk
  return ctx.step === 'castle' && Number.isInteger(walk?.stone) && walk.stone >= 0 && walk.project === ctx.castle &&
    walk.gen === stepGen(ctx) && walk.until > Date.now() && walk.goal && walk.goal === bot.pathfinder?.goal &&
    walk.goal === ctx.castleGoal && bot.pathfinder.isMoving() &&
    Math.abs(walk.goal.x - s.job.base.x) + Math.abs(walk.goal.z - s.job.base.z) > POCKET_RADIUS
}

function selectShaft(bot, ctx, primary, here, onDeparture) {
  const flights = ordinaryFlights(primary)
  const ongoing = flights.find(s => s.departure && ownedJournal(bot, ctx, s.job))
  if (ongoing) {
    const repair = flights.find(s => s !== ongoing && localJob(bot, ctx, s.job, here, s.repair) &&
      (ownsShaftMotion(bot, ctx, primary, s) || (exactShaftPose(bot, s, here) && witnessedShaft(bot, ctx, s))))
    if (repair) return repair
    onDeparture?.(ongoing.departure.path, true)
    return ongoing
  }
  let exact = null, nearby = null, departure = null, lower = null
  for (const s of flights) {
    if (!localJob(bot, ctx, s.job, here, s.repair)) continue
    if (ownsShaftMotion(bot, ctx, primary, s)) return s
    const path = !primary.error && !primary.recoveries.error && exteriorDeparture(bot, s, here)
    if (path) {
      if (!leavesWithWork(bot, ctx, s)) departure ||= { s, path }
      continue
    }
    const exactPose = exactShaftPose(bot, s, here)
    if (exactPose && (!exact || (!witnessedShaft(bot, ctx, exact) && witnessedShaft(bot, ctx, s)))) exact = s
    if (!primary.error && !primary.recoveries.error && timeWord(bot) === 'day') {
      if (untouchedShaft(s)) {
        if (!exactPose && ordinaryExterior(bot, ctx, primary, s, here)) continue
      } else if (!lower) {
        const path = lowerDeparture(bot, ctx, primary, s, here)
        if (path) {
          lower = { s, path, moving: leavesWithWork(bot, ctx, s) }
          continue
        }
      }
    }
    nearby ||= s
  }
  if (lower && !exact) {
    const repair = flights.find(s => s !== lower.s && localJob(bot, ctx, s.job, here, s.repair) &&
      witnessedShaft(bot, ctx, s) && (s.repair || !canLeaveShaft(bot, ctx, s)))
    if (repair) return repair
    if (!lower.moving) { onDeparture?.(lower.path, true); return lower.s }
  }
  if (exact || nearby) return exact || nearby
  if (departure) onDeparture?.(departure.path)
  return departure?.s
}

function admissionBlock(primary, j) {
  const flights = ordinaryFlights(primary)
  if (primary.error || primary.recoveries.error || primary.shallow.error || primary.ledge.error ||
      flights.some(s => s.error)) return 'another recovery journal is unreadable'
  if (flights.some(s => s.busy)) return 'another shaft interaction is settling'
  if (primary.job && primary.recoveries.flights.length >= MAX_RECOVERIES) return 'shaft recovery journal registry is full'
  const shallowJob = primary.shallow.job
  const ledgeJob = primary.ledge.job
  if (flights.some(s => s.job && overlaps(s.job, j)) || (shallowJob && overlaps(shallowJob, j)) ||
      (ledgeJob?.world === j.world && ledgeJob.baseline.some(p => inShaftColumn(j, p)))) return 'another recovery overlaps this shaft'
  return null
}

function loadIncident(bot, ctx, s, here) {
  if (!s.error && !s.repair && ownedJournal(bot, ctx, s.job) && Date.now() >= (s.repairReadAt || 0)) {
    s.repairReadAt = Date.now() + 2000
    if (nearbyJob(bot, ctx, s.job, here) || T.at(bot, s.job.cap)) s.repair = incident.read(bot, s.job)
  }
}

function observeIncident(bot, ctx, s) {
  const r = s.repair
  if (Date.now() < (s.grassReadAt || 0)) return
  s.grassReadAt = Date.now() + 2000
  // The last interaction could only be armed from the exterior exit.
  // Re-observation owns no movement or block writes.
  const state = incident.stateAt(bot, r.sideGrass)
  if (state !== r.grass) {
    if (state === r.dirt && !s.grassLogged) {
      s.grassLogged = true
      console.log('shaft egress surveyed repair is observing natural grass restoration')
    }
    return
  }
  if (!ownedJournal(bot, ctx, s.job) || !fleet.isCurrent(bot, ctx.castle) || !incident.observed(bot, r)) return
  if (save(bot, s, null)) {
    s.repair = null
    console.log(`shaft egress restored surveyed incident ${T.key(r.job.cap)} and observed the exact original ring and pocket`)
  }
}

// Keep a local transaction reserved when editing has to wait for daylight.
// The cap receipt alone gives ordinary night work no such reservation.
function ownsShallowWalk(bot, ctx, j) {
  const goal = bot.pathfinder?.goal
  return ctx.lastGoalKey === SHALLOW_WALK_KEY && goal === ctx.temporaryEgressGoal && T.same(goal, j.exit)
}

function ledgeReserved(bot, ctx, flight, here, observe = true) {
  const j = flight.job
  if (flight.error || !ownedJournal(bot, ctx, j) || !fleet.isCurrent(bot, ctx.castle)) return false
  flight.ops ||= ledge.operations(j.legs)
  if (j.next < flight.ops.length) return ledge.local(j, here)
  if (!observe) return false
  if (Date.now() < (flight.observeAt || 0)) return false
  flight.observeAt = Date.now() + 2000
  if (!T.at(bot, j.exit[0])) return false
  const read = ledge.terrain(bot, j, flight.ops)
  if (read && !read.observingGrass && save(bot, flight, null)) {
    flight.ops = null
    console.log('ledge egress verified original air and flooring after all temporary supports')
  }
  return false
}

function dirtReserved(bot, ctx, s) {
  const j = s.dirt.job
  return dirtShelter.valid(bot, j) && ownedJournal(bot, ctx, j) && j.generation === ctx.castle.fleetProject &&
    (dirtShelter.local(bot, j) || (s.dirt.departing && T.same(T.feet(bot), s.dirt.departing))) && fleet.isCurrent(bot, ctx.castle)
}

// A cold corrupt or foreign construction record grants no excavation
// authority. It also must not turn its own three-deep pocket into a fresh
// "natural cap" for an older recovery algorithm. Other work outside proceeds.
function uncertainDirtPocket(bot, ctx, parent, here) {
  const d = parent.dirt
  if ((!d.error && !d.job) || dirtReserved(bot, ctx, parent) || !here || !grounded(bot, here)) return false
  if (!d.error && (!dirtShelter.valid(bot, d.job) || !T.same(here, dirtShelter.column(d.job, 3)))) return false
  if (!exactAir(bot, here) || !exactAir(bot, T.shift(here, 0, 1)) ||
      !enclosedFeet(bot, here) || !enclosedFeet(bot, T.shift(here, 0, 1))) return false
  const p = T.shift(here, 0, 2), cap = T.at(bot, p)
  if (!cap || !['air', 'dirt', 'grass_block'].includes(cap.name)) return false
  // A previously authenticated recovery can still finish using its own
  // receipt and unchanged validation. No new right derives from the dirt file.
  if (confirmedCap(bot, ctx, { ...p, state: cap.stateId, name: cap.name }) ||
      [parent, ...parent.recoveries.flights, parent.shallow].some(f =>
        !f.error && ownedJournal(bot, ctx, f.job) && T.same(f.job.base, here))) return false
  return true
}

function dirtWork(bot, ctx) {
  return fleetWork(bot, ctx) && bot.health > 0 && !ctx.retreat && !ctx.breath && !ctx.eatInFlight &&
    !ctx.capacityBank && !ctx.stockpileInFlight && !ctx.toolPrepActive && !ctx.placeInFlight &&
    !ctx.digInFlight && !ctx.castleBuildFlight && !ctx.buildCellsInFlight && !ctx.castleFetchInFlight &&
    !ctx.castleFetchMine && !ctx.castle.quarryEntrance && !ctx.sleepInFlight &&
    (!ctx.body?.owner || ['idle', 'work', 'shelter', 'recover'].includes(ctx.body.owner))
}

function startDirtShelter(bot, ctx, now) {
  if (ctx.castle?.phase !== 'prep' || !dirtWork(bot, ctx) || ctx.step !== 'shelter' || needsFood(bot) || dirtShelter.countDirt(bot) < 4 ||
      !['dusk', 'night'].includes(timeWord(bot)) || !fleet.isCurrent(bot, ctx.castle)) return false
  const parent = state(bot, ctx), s = parent.dirt
  if (s.job || s.error || now < (s.tryAt || 0) || bot.pathfinder?.goal) return false
  s.tryAt = now + 10000
  const j = dirtShelter.plan(bot, ctx, unclaimed, clearSky)
  if (!j || !dirtUnreserved(bot, ctx, j)) return false
  // A later geometry-only match must not borrow a legacy receipt for this cap.
  try {
    const prior = record.read(bot, '.shelter-shaft-cap')
    if (prior?.world === j.world && T.same(prior.cap, dirtShelter.column(j, 1))) return false
  } catch (_) { return false }
  s.recover = false
  s.reason = null
  s.gen = stepGen(ctx)
  return save(bot, s, j)
}

function dirtUnreserved(bot, ctx, j) {
  const footprint = dirtShelter.footprint(j)
  const access = require('./fleet-access-record').snapshot(bot, ctx.castle)
  return !access.error && witnesses(footprint).every(p => !access.reserved.has(T.key(p))) &&
    !admissionBlock(state(bot, ctx), footprint)
}

function ownsDirtReply(bot, ctx, s, j) {
  return !s.error && ownedJournal(bot, ctx, j) && j.generation === ctx.castle.fleetProject && fleet.isCurrent(bot, ctx.castle)
}

function activeDirtIntent(bot, ctx, s) {
  return s.active && dirtWork(bot, ctx) && stepGen(ctx) === s.gen
}

function dirtCurrent(bot, ctx, s, j) {
  const threats = require('./perception').snapHostiles(bot)
  return !(threats.count && threats.dist <= 8) && ownsDirtReply(bot, ctx, s, j) && activeDirtIntent(bot, ctx, s) && dirtShelter.local(bot, j) &&
    (!bot.pathfinder?.goal || (bot.pathfinder.goal === s.goal && ctx.temporaryEgressGoal === s.goal)) &&
    (j.restore || (!s.recover && ctx.castle.phase === 'prep' && ['dusk', 'night'].includes(timeWord(bot)))) &&
    unclaimed(bot, ctx, dirtShelter.column(j, 1)) && unclaimed(bot, ctx, j.exit) &&
    clearSky(bot, j.exit) && dirtUnreserved(bot, ctx, j) && !dirtShelter.occupied(bot, j) && dirtShelter.intact(bot, j)
}

function stopDirtWalk(bot, ctx, s) {
  if (s.goal && ctx.temporaryEgressGoal === s.goal) T.clearWalk(bot, ctx)
  s.goal = null
}

// An unacknowledged packet cannot authorize a repair. Outside in daylight,
// hand the body back a single strict, verified step away from the column.
function leavePendingDirt(bot, ctx, s, j, now) {
  if (timeWord(bot) !== 'day' || bot.entity.isInWater || !bot.entity.onGround) return false
  if (s.departing && grounded(bot, s.departing)) {
    stopDirtWalk(bot, ctx, s)
    s.departing = null
    s.active = false
    return true
  }
  if (!grounded(bot, j.exit) || !unclaimed(bot, ctx, j.exit) || !clearSky(bot, j.exit)) return false
  const to = T.stance(bot, T.shift(j.exit, -j.dx, 0, -j.dz))
  const access = require('./fleet-access-record').snapshot(bot, ctx.castle)
  if (!to || access.error || !unclaimed(bot, ctx, to) || !clearSky(bot, to) ||
      T.routeObstruction(bot, [j.exit, to]) || ![j.exit, to].every(p => [-1, 0, 1].every(dy =>
        !access.reserved.has(T.key(T.shift(p, 0, dy)))))) return false
  if (bot.pathfinder?.goal && bot.pathfinder.goal !== s.goal) return false
  if (!T.waypoint(bot, ctx, s, to, now, 'shelter-dirt-walk')) {
    stopDirtWalk(bot, ctx, s)
    return false
  }
  if (!s.departing) console.log('unconfirmed shelter edit retained; leaving on verified dry exterior')
  s.goal = ctx.temporaryEgressGoal
  s.departing = to
  return true
}

function dirtTick(bot, ctx, s, now) {
  s.active = true
  const j = s.job
  if (s.busy || now < (s.retryAt || 0)) return true
  if (s.gen != null && s.gen !== stepGen(ctx)) s.recover = true
  s.gen = stepGen(ctx)
  if (s.error || j.pending) {
    if (!s.error) {
      try {
        const observed = record.read(bot, s.file)
        if (dirtShelter.acknowledged(j, observed)) { s.job = observed; return true }
      } catch (_) { s.error = true }
    }
    if (j.pending && leavePendingDirt(bot, ctx, s, j, now)) return true
    stopDirtWalk(bot, ctx, s)
    return hold(bot, ctx, s, now, 'unconfirmed shelter operation; ownership unresolved', 2000)
  }
  if (!j.restore && (s.recover || ctx.castle.phase !== 'prep' || timeWord(bot) === 'day' || (!j.capped && dirtShelter.countDirt(bot) < 4))) {
    stopDirtWalk(bot, ctx, s)
    save(bot, s, { ...j, restore: true })
    return true
  }
  if (!dirtCurrent(bot, ctx, s, j)) {
    stopDirtWalk(bot, ctx, s)
    const wait = s.reason === 'shelter terrain, authority or occupancy changed' ? RETRY_MS : 1000
    return hold(bot, ctx, s, now, 'shelter terrain, authority or occupancy changed', wait)
  }
  if (!bot.entity.onGround) return true
  const action = dirtShelter.next(bot, j)
  if (!action) return hold(bot, ctx, s, now, 'waiting for a grounded recorded shelter stance')
  if (action.op === 'walk') {
    if (bot.pathfinder?.goal && bot.pathfinder.goal !== s.goal) return hold(bot, ctx, s, now, 'another movement owns the body')
    if (!T.waypoint(bot, ctx, s, action.target, now, 'shelter-dirt-walk')) {
      stopDirtWalk(bot, ctx, s)
      s.recover = true
      return hold(bot, ctx, s, now, 'no verified movement to the shelter stance')
    }
    s.goal = ctx.temporaryEgressGoal
    return true
  }
  stopDirtWalk(bot, ctx, s)
  if (action.op === 'sheltered') {
    ctx.inShelter = true
    return true
  }
  ctx.inShelter = false
  if (action.op === 'done') {
    if (save(bot, s, null)) {
      s.tryAt = now + RETRY_MS
      console.log('dirt shelter restored original column from confirmed edits')
    }
    return true
  }
  return dirtShelter.writeCell(bot, ctx, s, j, action, now, { current: dirtCurrent, ownsReply: ownsDirtReply, activeIntent: activeDirtIntent, jump: jumpSupport, save, mutate, hold })
}

const parked = (s, now = Date.now()) => now < (s?.parkUntil || 0)

function reserved(bot, ctx) {
  if (!fleetWork(bot, ctx, true)) return false
  const here = T.feet(bot)
  if (!here) return false
  const s = state(bot, ctx)
  if (!parked(s.dirt) && (dirtReserved(bot, ctx, s) || uncertainDirtPocket(bot, ctx, s, here))) return true
  if (ctx.castle.phase !== 'prep') return s.job?.proof === 'escape' && !parked(s) &&
    localJob(bot, ctx, s.job, here) && fleet.isCurrent(bot, ctx.castle)
  const shallowJob = !s.shallow.error && ownedJournal(bot, ctx, s.shallow.job) &&
    fleet.isCurrent(bot, ctx.castle) && !parked(s.shallow) && s.shallow.job
  if (shallowJob && shallow.local(shallowJob, here, ownsShallowWalk(bot, ctx, shallowJob))) return true
  if (!parked(s.ledge) && ledgeReserved(bot, ctx, s.ledge, here, false)) return true
  loadIncident(bot, ctx, s, here)
  let departing = false
  const flight = selectShaft(bot, ctx, s, here, (_path, lower) => { departing = lower === true })
  if (departing && !parked(flight)) return fleet.isCurrent(bot, ctx.castle)
  if (shallowJob?.observing && nowObserved(bot, shallowJob) && save(bot, s.shallow, null)) {
    console.log('shallow shaft observed original cap, footing and interior')
  }
  ledgeReserved(bot, ctx, s.ledge, here)
  if (!s.error && awaitingGrass(s.repair)) {
    observeIncident(bot, ctx, s)
  }
  return !!flight?.job && !parked(flight) && fleet.isCurrent(bot, ctx.castle)
}

// An exterior quarry entrance can be reachable from an unfinished climbing
// aid. Finish the local, actionable restore before resuming that return.
function restoringAtFooting(bot, ctx) {
  if (!allowed(bot, ctx) || !fleet.isCurrent(bot, ctx.castle)) return false
  const here = T.feet(bot)
  const parent = state(bot, ctx)
  if (!here || parent.error || parent.recoveries.error) return false
  const s = selectShaft(bot, ctx, parent, here)
  const j = s?.job
  if (!j?.opened || s.repair || j.shallow || !item(bot, j.cap.name)) return false
  if (ownsShaftMotion(bot, ctx, parent, s)) return true
  const onAid = here.x === j.base.x && here.z === j.base.z && j.supports.includes(here.y - 1)
  if (j.pending || !grounded(bot, here) || (!onAid && !exactShaftPose(bot, s, here)) || !witnessedShaft(bot, ctx, s) ||
      (!j.coveredRoute && T.routeObstruction(bot, [j.landing, j.exit]))) return false
  const support = selectedSupport(bot, j)
  if (!support || !j.supports.every(y => T.at(bot, atY(j.base, y))?.stateId === support.state) ||
      (!j.supports.includes(j.cap.y) && !exactAir(bot, j.cap))) return false
  if (here.x !== j.base.x || here.z !== j.base.z) return T.same(here, j.landing) || T.same(here, j.exit)
  const needsLift = here.y <= j.cap.y && !j.supports.includes(here.y - 2)
  if (needsLift && (!item(bot, support.name) || (j.v === 2 && !stockedSupport(bot, j, here.y)) || !jumpClear(bot, here))) return false
  const floor = T.shift(here, 0, -1)
  const expected = supportState(bot, j, floor)
  return Number.isSafeInteger(expected) && T.stance(bot, here)?.floor === expected
}

function reclosed(bot, j) {
  return shallow.grass(bot, j.cap) || T.at(bot, j.cap)?.stateId === bot.registry.blocksByName.dirt.defaultState
}

function nowObserved(bot, j) {
  return shallow.grass(bot, j.cap) && matches(bot, { ...T.shift(j.base, 0, -1), state: j.floor }) && exactAir(bot, j.base) && exactAir(bot, T.shift(j.base, 0, 1)) &&
    j.ring.every(p => matches(bot, p))
}

function knownDawn(bot, ctx, here) {
  if (!here) return false
  const cap = T.at(bot, T.shift(here, 0, 2))
  if (ctx.step !== 'shelter' || !ctx.shelter?.dugIn) {
    if (cap?.name !== 'cobblestone' && cap?.name !== 'dirt') return false
    const stand = T.stance(bot, here)
    const grassDirt = stand?.floor === bot.registry?.blocksByName?.grass_block?.defaultState && !needsFood(bot)
    return !!stand && (cap.name === 'cobblestone' || grassDirt) && grounded(bot, here) &&
      enclosedFeet(bot, here) &&
      confirmedCap(bot, ctx, { ...cap.position, name: cap.name, state: cap.stateId })
  }
  if (!full(cap)) return false
  try { return !!ownership(bot, ctx, cap, record.read(bot, '.shelter-shaft-cap')) }
  catch (_) { return false }
}

// The ordinary watchdog may clear a stale task while the actor still
// needs its own shelter exit. Survival and explicit orders still win.
function priority(bot, ctx) {
  if (!allowed(bot, ctx)) return false
  const here = T.feet(bot)
  const s = state(bot, ctx)
  const flight = selectShaft(bot, ctx, s, here)
  return ((!s.shallow.error && !parked(s.shallow) && ownedJournal(bot, ctx, s.shallow.job) && shallow.local(s.shallow.job, here, ownsShallowWalk(bot, ctx, s.shallow.job))) ||
    (flight && !parked(flight)) || knownDawn(bot, ctx, here) ||
    ((!s.job || parked(s)) && !s.shallow.job && !s.ledge.job && ledgeCandidate(bot, ctx, s.ledge, here, Date.now()))) && fleet.isCurrent(bot, ctx.castle)
}

function mutate(bot, ctx, s, now, run, stageTarget, check = current) {
  const epoch = s.epoch
  const live = () => s.epoch === epoch && check(bot, ctx, s, s.job)
  s.busy = true
  void (async () => {
    try { await run(live) }
    catch (e) {
      if (s.epoch === epoch) {
        const key = stageTarget && T.key(stageTarget)
        if (key !== s.stageFailure?.key) s.stageFailure = { key, count: 0 }
        const quick = stageTarget && exactAir(bot, stageTarget) && ++s.stageFailure.count <= 2
        hold(bot, ctx, s, now, `interaction ${e.code === 'STALE_INTERACTION' ? 'interrupted' : 'unconfirmed'}`, quick ? 1000 : RETRY_MS)
      }
    }
    finally { s.digging = s.busy = false }
  })()
  return true
}

function supportState(bot, j, pos) {
  if (j.shallow && pos.y === j.base.y - 1) return shallow.footing(bot, j)
  const { dirt, grass_block: grass } = bot.registry.blocksByName
  if (pos.y !== j.base.y - 1) return j.supports.includes(pos.y) ? (selectedSupport(bot, j)?.state ?? null) : null
  // The climb never edits the natural foundation. Opening the cap lets
  // grass spread onto dirt. Pin its actual state for the next interaction.
  if (j.floor === dirt.defaultState && pos.x === j.base.x && pos.z === j.base.z) {
    const b = T.at(bot, pos)
    if (b?.name === 'grass_block' && b.boundingBox === 'block' && Number.isSafeInteger(b.stateId) && b.stateId === grass?.defaultState) return b.stateId
  }
  return j.floor
}

function placeSupport(bot, ctx, s, here, now) {
  const j = s.job
  const target = atY(j.base, here.y)
  return jumpSupport(bot, ctx, s, here, now, {
    target,
    footing: supportState(bot, j, T.shift(target, 0, -1)),
    material: selectedSupport(bot, j),
    funded: () => j.v === 2 ? stockedSupport(bot, j, here.y) : (!j.shallow || countDirt(bot) >= 2 || !!item(bot, 'grass_block')),
    pending: (observed, placed) => save(bot, s, { ...j, pending: { op: 'stage', y: here.y, floor: observed,
      before: bot.registry.blocksByName.air.defaultState, placed } }),
    confirmed: () => save(bot, s, { ...j, supports: [...j.supports, here.y], pending: null }),
  })
}

function jumpClear(bot, target) {
  return exactAir(bot, target) && exactAir(bot, T.shift(target, 0, 1)) && exactAir(bot, T.shift(target, 0, 2))
}

function jumpSupport(bot, ctx, s, here, now, action) {
  const j = s.job
  const { target, footing, funded, pending, confirmed, check = current, material = selectedSupport(bot, j) } = action
  const stack = material && item(bot, material.name)
  const floor = T.at(bot, T.shift(target, 0, -1))
  if (!stack || !funded() || footing === null || floor?.stateId !== footing || !jumpClear(bot, target)) {
    return hold(bot, ctx, s, now, 'support material, footing or jump clearance unavailable')
  }
  stopWalk(bot, ctx)
  return mutate(bot, ctx, s, now, async live => {
    const epoch = s.epoch
    await bot.equip(stack, 'hand')
    if (!live() || !grounded(bot, here) || bot.heldItem?.name !== material.name) return
    if (!await centerShaft(bot, s, here, footing, live)) {
      if (live()) hold(bot, ctx, s, now, 'cannot center above the verified shaft footing')
      return
    }
    const rising = () => {
      const p = bot.entity.position
      return bot.entity.onGround === false && Math.floor(p.x) === here.x && Math.floor(p.z) === here.z &&
        p.y >= here.y + 0.9 && p.y <= here.y + 1.4 &&
        exactAir(bot, target) && matches(bot, { ...floor.position, state: footing })
    }
    s.jumping = true
    try {
      bot.setControlState('jump', true)
      const until = Date.now() + 1200
      while (s.epoch === epoch && !rising() && Date.now() < until) await delay(25)
      if (s.epoch !== epoch) return
      bot.setControlState('jump', false)
      if (!rising()) throw Error('unconfirmed jump')
      await bot.placeBlock(floor, TOP, {
        canPlace: () => live() && rising() && funded() && bot.heldItem?.name === material.name && exactAir(bot, T.shift(target, 0, 1)) &&
          exactAir(bot, T.shift(target, 0, 2)) && !flat.cellOccupiedByMob(bot, target.x, target.y, target.z) &&
          pending(footing, material.state),
      })
      if (j.world === T.identity(bot) && matches(bot, { ...target, state: material.state })) confirmed()
    } finally {
      if (s.epoch === epoch) bot.setControlState('jump', false)
      s.jumping = false
    }
  }, target, check)
}

function centered(bot, here) {
  const p = bot.entity.position
  const inset = (n, cell) => n >= cell + CENTER_MARGIN && n <= cell + 1 - CENTER_MARGIN
  return inset(p.x, here.x) && inset(p.z, here.z)
}

function releaseCenter(bot, s) {
  if (!s.centering) return
  bot.setControlState('forward', false)
  if (!s.centering.sneak) bot.setControlState('sneak', false)
  s.centering = null
}

async function centerShaft(bot, s, here, footing, live) {
  const safe = () => live() && grounded(bot, here) && !bot.entity.isInWater &&
    T.at(bot, T.shift(here, 0, -1))?.stateId === footing && exactAir(bot, here) && exactAir(bot, T.shift(here, 0, 1))
  if (!safe()) return false
  if (centered(bot, here)) return true
  if (typeof bot.lookAt !== 'function' || bot.getControlState?.('forward')) return false
  await bot.lookAt(new Vec3(here.x + 0.5, here.y + 1.6, here.z + 0.5), true)
  if (!safe()) return false
  s.centering = { sneak: bot.getControlState?.('sneak') }
  try {
    bot.setControlState('sneak', true)
    bot.setControlState('forward', true)
    const until = Date.now() + CENTER_MS
    while (s.centering && safe() && !centered(bot, here) && Date.now() < until) await delay(25)
  } finally { releaseCenter(bot, s) }
  await delay(100)
  return safe() && centered(bot, here)
}

function dig(bot, ctx, s, target, here, now, opening = false) {
  const j = s.job
  const b = T.at(bot, target)
  const outside = T.same(here, j.exit)
  const footing = outside ? j.exit.floor : supportState(bot, j, T.shift(here, 0, -1))
  const floor = { ...T.shift(here, 0, -1), state: footing }
  const expected = opening ? j.cap.state : (j.shallow ? shallow.liftState(bot, j) : selectedSupport(bot, j)?.state)
  if (!Number.isSafeInteger(expected) || b?.stateId !== expected || footing === null || !matches(bot, floor)) {
    return hold(bot, ctx, s, now, 'dig footing or exact block changed')
  }
  const replacement = () => j.shallow ? (countDirt(bot) >= (item(bot, 'grass_block') ? 1 : 2)) : item(bot, j.cap.name)
  const cobbleCap = opening && b.name === 'cobblestone'
  const relyingOnDrop = cobbleCap && j.v !== 2 && !replacement()
  const tool = relyingOnDrop ? bot.pathfinder.bestHarvestTool?.(b) : null
  const pickupSlot = () => bot.inventory.emptySlotCount?.() > 0
  if (relyingOnDrop && (!/_pickaxe$/.test(tool?.name || '') || !pickupSlot())) return hold(bot, ctx, s, now, 'cap pickup needs a working pick or an inventory slot')
  return mutate(bot, ctx, s, now, async live => {
    if (opening && !await centerShaft(bot, s, here, footing, live)) {
      if (live()) hold(bot, ctx, s, now, 'cannot center above the verified shaft footing')
      return
    }
    if (tool) await bot.equip(tool, 'hand')
    const canRestore = () => (relyingOnDrop ? /_pickaxe$/.test(bot.heldItem?.name || '') && pickupSlot() : !!replacement()) &&
      (j.v !== 2 || stockedSupport(bot, j, here.y))
    const safe = () => live() && grounded(bot, here) && matches(bot, floor) && T.at(bot, target)?.stateId === expected &&
      !T.occupied(bot, target) && (opening ? (here.y === target.y - 2 && centered(bot, here) && canRestore()) :
        (j.supports.includes(target.y) && (outside || here.y === target.y + 2)))
    if (!safe()) return
    const pending = { op: opening ? 'open' : 'clear', y: target.y }
    if (!opening && (j.shallow || j.v === 2)) pending.state = expected
    s.digging = true
    // A hand break can span several inventory polls. Keep the spare until
    // the server finishes, and let the existing journal handle a lost reply.
    const watchStock = opening && ((cobbleCap && !relyingOnDrop) || j.shallow || j.v === 2)
    const checkStock = () => { if (!canRestore()) bot.stopDigging?.() }
    if (watchStock) bot.on?.('physicsTick', checkStock)
    try {
      await bot.dig(b, undefined, opening ? new Vec3(0, -1, 0) : TOP, safe, {
        expectedStateId: expected, dimension: bot.game.dimension,
        consume: () => safe() && save(bot, s, { ...j, pending }),
      })
    } finally { if (watchStock) bot.removeListener?.('physicsTick', checkStock) }
    if (j.world !== T.identity(bot) || !exactAir(bot, target)) return
    if (opening) {
      if (save(bot, s, { ...j, opened: true, pending: null })) {
        s.pickupUntil = Date.now() + PICKUP_MS
        console.log(`shaft egress opened exact cap ${T.key(j.cap)}`)
      }
    } else save(bot, s, { ...j, supports: j.supports.filter(y => y !== target.y), ...(j.shallow && { clearedLift: true }), pending: null })
  })
}

function announceQuarryRelease(bot, ctx, j) {
  if (j.shallow || !j.opened || j.supports.length || !ctx.castle?.quarryEntrance || !ownedJournal(bot, ctx, j) ||
      !fleet.isCurrent(bot, ctx.castle) || !grounded(bot, j.exit)) return
  for (let y = j.base.y; y < j.cap.y; y++) if (!exactAir(bot, atY(j.base, y))) return
  noteQuarryRelease(bot, ctx, j.exit)
}

function restore(bot, ctx, s, now) {
  const j = s.job
  const project = ctx.castle, entry = project?.quarryEntrance, gen = stepGen(ctx)
  const material = item(bot, j.cap.name) || (j.shallow && item(bot, 'dirt'))
  const refCell = j.capRef || { ...T.shift(j.landing, 0, -1), state: j.landing.floor }
  const ref = T.at(bot, refCell)
  if (!material || ref?.stateId !== refCell.state || !exactAir(bot, j.cap)) return hold(bot, ctx, s, now, 'exact cap repair material or reference unavailable')
  return mutate(bot, ctx, s, now, async live => {
    await bot.equip(material, 'hand')
    const face = new Vec3(j.cap.x - j.landing.x, 0, j.cap.z - j.landing.z)
    const ready = () => live() && grounded(bot, j.exit) && exactAir(bot, j.cap) && !T.occupied(bot, j.cap) &&
      matches(bot, refCell) && bot.heldItem?.name === material.name
    if (!ready()) return
    await bot.placeBlock(ref, face, { canPlace: () => ready() && save(bot, s, { ...j, pending: { op: 'restore', y: j.cap.y } }) })
    if (j.shallow && j.world === T.identity(bot) && reclosed(bot, j)) {
      if (save(bot, s, { ...j, observing: true, pending: null })) console.log('shallow shaft resealed; observing original cap and footing')
    } else if (j.world === T.identity(bot) && matches(bot, j.cap) && save(bot, s, null)) {
      if (ctx.castle === project && project?.quarryEntrance === entry && stepGen(ctx) === gen) announceQuarryRelease(bot, ctx, j)
      console.log(`shaft egress restored ${T.key(j.cap)} and removed the climbing supports`)
    }
  })
}

function retryPending(bot, ctx, s, now) {
  const j = s.job
  const { op, y } = j.pending
  const p = atY(j.base, y)
  const air = exactAir(bot, p)
  const reset = changes => save(bot, s, { ...j, ...changes, pending: null })
  if (j.shallow && op === 'restore' && reclosed(bot, j)) return reset({ observing: true })
  if (op === 'restore' && matches(bot, j.cap) && save(bot, s, null)) {
    announceQuarryRelease(bot, ctx, j)
    console.log(`shaft egress re-observed exact restoration ${T.key(j.cap)}`)
    return true
  }
  if (op === 'clear' && air) return reset({ supports: j.supports.filter(a => a !== y), ...(j.shallow && { clearedLift: true }) })
  if (j.shallow && op === 'clear' && shallow.liftState(bot, j) !== null) return reset({})
  if (op === 'open' && air) return reset({ opened: true })
  if (op === 'stage') {
    const { before, placed, floor } = j.pending
    const below = atY(j.base, y - 1)
    const footing = supportState(bot, j, below)
    if (before === bot.registry.blocksByName.air.defaultState && placed === selectedSupport(bot, j)?.state &&
        (floor === footing || (y === j.base.y && floor === j.floor)) && matches(bot, { ...below, state: footing })) {
      if (air) return reset({})
      // The write-ahead record was armed from this actor's actual jump over
      // exact air and support. A grounded arrival on the intended block,
      // with the original support still below and the same empty chamber,
      // supplies the physical receipt if the process missed the reply.
      if (matches(bot, { ...p, state: placed }) && grounded(bot, atY(j.base, y + 1)) &&
          exactAir(bot, atY(j.base, y + 1)) && exactAir(bot, atY(j.base, y + 2))) {
        if (reset({ supports: [...j.supports, y] })) {
          console.log(`shaft egress re-observed grounded support ${T.key(p)}`)
          return true
        }
      }
    }
    return hold(bot, ctx, s, now, 'staged support lacks its grounded placement witness')
  }
  if (op === 'restore' ? air : matches(bot, { ...p, state: op === 'open' ? j.cap.state : pendingClearState(bot, j) })) {
    return reset({})
  }
  return hold(bot, ctx, s, now, 'unconfirmed placement or terrain changed after dispatch')
}

function walk(bot, ctx, s, here, now) {
  const j = s.job
  if (j.proof === 'escape' && T.at(bot, here)?.name === 'farmland') here = T.shift(here, 0, 1)
  const nodes = j.proof === 'escape' ? cellarPaths(bot, here) : T.routes(bot, here, POCKET_RADIUS)
  let node = nodes.get(T.key(j.base))
  // h0lo.31 (prod bot2: 123 s standing): a still body's route never changes; park fast so enclosed/planner dig or walk out.
  if (!node) return hold(bot, ctx, s, now, 'shaft footing unreachable', UNREACHABLE_RETRY_MS, UNREACHABLE_GIVE_UP_MS)
  while (node.parent && !T.same(node.parent, here)) node = nodes.get(T.key(node.parent))
  if (!node.parent || !T.waypoint(bot, ctx, s, node.p, now, WALK_KEY)) return hold(bot, ctx, s, now, 'approach stalled')
  return true
}

function repairWalk(bot, ctx, s, r, here, destination, now) {
  const { job, inner } = r
  const current = T.stance(bot, here)
  if (!current) {
    // The native executor can briefly report the crossed lip without a
    // support directly under its centre. Keep only the checked live edge.
    const leg = r.leg
    const goal = ctx.temporaryEgressGoal
    return leg && T.same(destination, leg.destination) && goal === bot.pathfinder?.goal &&
      T.same(goal, leg.to) && now < s.walkUntil &&
      (T.same(here, T.shift(leg.to, 0, leg.from.y - leg.to.y)) ||
        T.same(here, T.shift(leg.from, 0, leg.to.y - leg.from.y))) &&
      !T.routeObstruction(bot, [leg.from, leg.to])
  }
  const waypoint = to => {
    if (!T.waypoint(bot, ctx, s, to, now, WALK_KEY)) return false
    r.leg = { from: current, to, destination }
    return true
  }
  const target = T.same(destination, inner) && !T.same(here, job.landing) ? job.landing : destination
  if (T.same(here, inner) || T.same(target, inner)) {
    const next = T.stance(bot, T.same(here, inner) ? job.landing : inner)
    return next && T.stepClear(bot, current, next) && !T.routeObstruction(bot, [current, next]) &&
      waypoint(next)
  }
  if (here.y < job.landing.y || !clearSky(bot, here)) return false
  const queue = [{ p: current, first: null }]
  const seen = new Set([T.key(current)])
  for (const { p, first } of queue) {
    if (first && T.same(p, target)) return waypoint(first)
    for (const [dx, dz] of STEPS) for (const dy of [0, -1, 1]) {
      const n = T.shift(p, dx, dy, dz)
      const key = T.key(n)
      if (seen.has(key) || n.y < job.landing.y || n.y > job.landing.y + 2 ||
          Math.abs(n.x - job.base.x) + Math.abs(n.z - job.base.z) > POCKET_RADIUS ||
          (n.x === job.base.x && n.z === job.base.z)) continue
      const stand = T.stance(bot, n)
      if (!stand || !T.stepClear(bot, p, stand) || T.routeObstruction(bot, [p, stand])) continue
      seen.add(key)
      queue.push({ p: stand, first: first || stand })
    }
  }
  return false
}

function repairTick(bot, ctx, s, r, here, now) {
  const { job } = r
  const scope = (bot, ctx, s, j) => currentScope(bot, ctx, s, j) &&
    unclaimed(bot, ctx, r.cover) && incident.observed(bot, r) &&
    T.stance(bot, j.landing)?.floor === j.landing.floor && T.stance(bot, j.exit)?.floor === j.exit.floor &&
    exactAir(bot, T.shift(j.cap, 0, 2))
  const wait = reason => hold(bot, ctx, s, now, 'surveyed repair ' + reason)
  if (!scope(bot, ctx, s, job)) {
    if (T.same(here, r.inner) && repairWalk(bot, ctx, s, r, here, job.landing, now)) return true
    return wait('current witness, estate or occupancy changed')
  }
  const op = r.operations[r.next]
  if (r.pending !== null) {
    if (!incident.save(bot, r, r.next + (incident.stateAt(bot, op.p) === op.after ? 1 : 0))) return wait('journal unavailable')
    return true
  }
  const from = op.from
  const material = item(bot, job.cap.name)
  if (!material) {
    if (T.same(here, r.inner)) return repairWalk(bot, ctx, s, r, here, job.landing, now) || wait('inner exit is obstructed')
    return wait('needs the exact cap replacement in inventory')
  }
  if (!T.same(here, from)) return repairWalk(bot, ctx, s, r, here, from, now) || wait('has no verified dry surface approach')
  stopWalk(bot, ctx)
  const footing = T.stance(bot, from)
  const b = T.at(bot, op.p)
  const placing = op.after === job.cap.state
  const ref = placing ? T.at(bot, T.shift(job.landing, 0, -1)) : null
  if (!footing || (Number.isSafeInteger(from.floor) && from.floor !== footing.floor) || !b ||
      (placing && ref?.stateId !== job.landing.floor)) return wait('footing or exact reference changed')
  return mutate(bot, ctx, s, now, async live => {
    const replacement = () => item(bot, job.cap.name)
    const safe = () => live() && grounded(bot, from) && T.stance(bot, from)?.floor === footing.floor &&
      incident.stateAt(bot, op.p) === b.stateId && !T.occupied(bot, op.p) && !!replacement()
    const commit = () => safe() && r.pending === null && incident.save(bot, r, r.next, b.stateId)
    if (!safe()) return
    if (placing) {
      await bot.equip(material, 'hand')
      const face = new Vec3(job.cap.x - job.landing.x, 0, job.cap.z - job.landing.z)
      await bot.placeBlock(ref, face, { canPlace: () =>
        bot.heldItem?.name === job.cap.name && incident.stateAt(bot, ref.position) === ref.stateId && commit() })
    } else {
      s.digging = true
      const checkStock = () => { if (!replacement()) bot.stopDigging?.() }
      bot.on?.('physicsTick', checkStock)
      try {
        await bot.dig(b, undefined, undefined, safe, {
          expectedStateId: b.stateId, dimension: bot.game.dimension, consume: commit,
        })
      } finally { bot.removeListener?.('physicsTick', checkStock) }
    }
    if (live() && incident.stateAt(bot, op.p) === op.after && incident.save(bot, r, r.next + 1)) {
      console.log(`shaft egress surveyed repair verified ${T.key(op.p)} state=${op.after}`)
    }
  }, null, scope)
}

// A later authenticated cap can enclose the worker inside the older repair's
// radius. Only the occupied shallow pocket takes precedence over that job.
function shallowTick(bot, ctx, parent, here, now) {
  const s = parent.shallow
  if (s.error || parent.error || parent.busy || parked(s, now)) return null
  let j = s.job
  if (!j) {
    if (now < (s.tryAt || 0) || !nearbyJob(bot, ctx, parent.job, here) ||
        (here.x === parent.job.base.x && here.z === parent.job.base.z)) return null
    s.tryAt = now + 2000
    if (!shallow.grass(bot, T.shift(here, 0, 2)) || !changedRingCell(bot, parent.job)) return null
    j = shallow.plan(bot, ctx, parent.job, here, clearSky, unclaimed, sides)
    if (!j || peerInShaft(bot, j)) return null
    if (!save(bot, s, j)) return true
    console.log(`shallow shaft verified newer cap ${T.key(j.cap)} and one-step exterior`)
  }
  if (s.busy) return true
  if (!ownedJournal(bot, ctx, j) || !shallow.local(j, here, ownsShallowWalk(bot, ctx, j))) return null
  if (bot.pathfinder?.goal && !ownsShallowWalk(bot, ctx, j)) bot.pathfinder.setGoal(null)
  if (now < (s.retryAt || 0) || !bot.entity.onGround) return true
  s.active = true
  if (!current(bot, ctx, s, j)) return hold(bot, ctx, s, now, 'shallow shaft surroundings, receipt or occupancy changed')
  if (ownsShallowWalk(bot, ctx, j) && !T.same(here, j.exit) && bot.pathfinder.isMoving() && now < s.walkUntil) return true
  if (j.pending) return retryPending(bot, ctx, s, now)
  if (!j.opened) {
    if (!grounded(bot, j.base) || countDirt(bot) < (item(bot, 'grass_block') ? 1 : 2)) return hold(bot, ctx, s, now, 'shallow shaft needs lift and cap stock')
    return dig(bot, ctx, s, j.cap, here, now, true)
  }
  if (T.same(here, j.exit)) {
    stopWalk(bot, ctx)
    if (j.supports.length) return dig(bot, ctx, s, j.base, here, now)
    return restore(bot, ctx, s, now)
  }
  if (T.same(here, j.base) && !j.supports.length) return placeSupport(bot, ctx, s, here, now)
  const from = T.stance(bot, here)
  if (here.y === j.base.y + 1 && j.supports.length && from && T.stepClear(bot, here, j.exit) &&
      !T.routeObstruction(bot, [from, j.exit]) && T.waypoint(bot, ctx, s, j.exit, now, SHALLOW_WALK_KEY)) return true
  return hold(bot, ctx, s, now, 'shallow shaft awaiting verified grounded lift or exterior')
}

function ledgeCandidate(bot, ctx, s, here, now) {
  if (!here || here.y >= ctx.castle.site?.y || !(ctx.step === 'castle' || ctx.step === 'gocastle') ||
      !bot.entity.onGround || !item(bot, 'dirt') || now < (s.tryAt || 0) || bot.pathfinder?.isMoving?.()) return false
  const head = T.at(bot, T.shift(here, 0, 2))
  return head?.boundingBox === 'block' && NATURAL_SOLID.has(head.name)
}

// Only journalled ledge supports replace exact air and remove their own dirt.
// The active prep footprint can span the whole ravine, including its exit.
function ledgeSpace(bot, ctx, p) {
  const c = ctx.castle
  const own = c.phase === 'prep' && p.y < c.site.y && fleet.isCurrent(bot, c)
  return outsideEstates(bot, ctx, own ? c.fleetId : undefined)(p)
}

function ledgePlan(bot, ctx, s, here, now) {
  if (!bot.entity.onGround || !item(bot, 'dirt') || now < (s.tryAt || 0)) return null
  if (!T.same(here, s.search?.from)) {
    if (bot.pathfinder?.goal) bot.pathfinder.setGoal(null)
    s.search = { from: here, scan: ledge.plan(bot, ctx, here, clearSky, p => ledgeSpace(bot, ctx, p)) }
  }
  const end = performance.now() + 8
  do {
    const result = s.search.scan.next()
    if (!result.done) continue
    s.search = null
    s.tryAt = now + RETRY_MS
    const j = result.value
    if (!j || countDirt(bot) < j.legs.reduce((n, leg) => n + leg.rise, 0) || ledge.occupied(bot, j)) return null
    const ops = ledge.operations(j.legs)
    if (!ledge.terrain(bot, j, ops) || !save(bot, s, j)) return null
    s.ops = ops
    console.log(`ledge egress verified ${j.legs.map(leg => leg.rise).join('+')} temporary supports and an independent surface route`)
    return true
  } while (performance.now() < end)
  return true
}

function ledgeWalk(bot, ctx, s, o, here, now, advance) {
  const from = T.stance(bot, o.from), to = T.stance(bot, o.to)
  if (!from || !to || !T.stepClear(bot, from, to) || T.routeObstruction(bot, [from, to])) {
    return hold(bot, ctx, s, now, 'ledge walkway lost exact footing or is occupied', 2000)
  }
  if (grounded(bot, o.to)) { stopWalk(bot, ctx); return advance() }
  const g = ctx.temporaryEgressGoal
  if (g && g === bot.pathfinder?.goal && T.same(g, o.to) && now < s.walkUntil &&
      [from, to].some(p => here.x === p.x && here.z === p.z && Math.abs(here.y - p.y) <= 1)) return true
  if (grounded(bot, o.from) && T.waypoint(bot, ctx, s, to, now, LEDGE_WALK_KEY)) return true
  return hold(bot, ctx, s, now, 'ledge walkway did not reach its verified next stance', 2000)
}

function ledgeTick(bot, ctx, parent, here, now, arm) {
  const s = parent.ledge
  if (s.error || parent.error || parent.shallow.error || parked(s, now)) return null
  const j = s.job
  if (!j) return arm && (!parent.job || parked(parent)) && (!parent.shallow.job || parent.shallow.job.observing) ? ledgePlan(bot, ctx, s, here, now) : null
  if (!ownedJournal(bot, ctx, j) || !ledge.local(j, here)) return null
  const ops = s.ops ||= ledge.operations(j.legs)
  const o = ops[j.next]
  if (!o) return null // grass-only re-observation lives in reserved()
  if (s.busy || !bot.entity.onGround || now < (s.retryAt || 0)) return true
  s.active = true
  const check = (bot, ctx, s, job) => s.active && allowed(bot, ctx) && ownedJournal(bot, ctx, job) &&
    fleet.isCurrent(bot, ctx.castle) && ledge.local(job, T.feet(bot)) && !ledge.occupied(bot, job) &&
    (!o.p || ledgeSpace(bot, ctx, o.p)) && clearSky(bot, job.exit[0]) && !!ledge.terrain(bot, job, ops)
  if (!check(bot, ctx, s, j)) return hold(bot, ctx, s, now, 'ledge terrain, estate or occupancy changed', 2000)
  const advance = () => save(bot, s, { ...j, next: j.next + 1, pending: null })
  const retry = () => save(bot, s, { ...j, pending: null })
  if (j.pending) {
    if (o.op === 'clear') return exactAir(bot, o.p) ? advance() : retry()
    if (exactAir(bot, o.p)) return retry()
    const a = T.shift(o.p, 0, 1)
    const base = T.shift(o.p, 0, -1)
    const floor = T.at(bot, base)?.stateId
    const original = j.baseline.find(p => T.same(p, base))?.state
    const { dirt, grass_block: grass } = bot.registry.blocksByName
    if (grounded(bot, a) && exactAir(bot, a) && exactAir(bot, T.shift(a, 0, 1)) &&
        (floor === j.pending.floor || (original === grass?.defaultState && floor === dirt.defaultState))) {
      if (advance()) console.log(`ledge egress re-observed grounded support ${T.key(o.p)}`)
      return true
    }
    return hold(bot, ctx, s, now, 'ledge pending support lacks its grounded placement witness', 2000)
  }
  if (o.op === 'walk') return ledgeWalk(bot, ctx, s, o, here, now, advance)
  const footing = T.stance(bot, o.from)
  if (!footing || !grounded(bot, o.from)) return hold(bot, ctx, s, now, 'ledge interaction needs its verified grounded stance', 2000)
  if (o.op === 'place') return jumpSupport(bot, ctx, s, here, now, {
    target: o.p,
    footing: footing.floor,
    funded: () => !!item(bot, 'dirt'),
    pending: (floor, state) => save(bot, s, { ...j, pending: { op: 'place', state, floor } }),
    confirmed: advance,
    check,
  })
  stopWalk(bot, ctx)
  const observed = ledge.terrain(bot, j, ops)
  const b = T.at(bot, o.p)
  if (!b || !observed?.aids.has(T.key(o.p))) return hold(bot, ctx, s, now, 'ledge clearance lacks an owned support', 2000)
  return mutate(bot, ctx, s, now, async live => {
    const safe = () => live() && grounded(bot, o.from) && T.stance(bot, o.from)?.floor === footing.floor &&
      T.at(bot, o.p)?.stateId === b.stateId && !T.occupied(bot, o.p)
    if (!safe()) return
    s.digging = true
    await bot.dig(b, undefined, undefined, safe, { expectedStateId: b.stateId, dimension: bot.game.dimension,
      consume: () => safe() && save(bot, s, { ...j, pending: { op: 'clear', state: b.stateId, floor: footing.floor } }),
    })
    if (j.world === T.identity(bot) && exactAir(bot, o.p) && advance() && j.next + 1 === ops.length) {
      console.log('ledge egress reached verified connected surface and removed its last owned aid')
    }
  }, null, check)
}

function followLowerDeparture(bot, ctx, parent, s, here, path, now) {
  if (!s.departure && s.reason === 'verified exterior departure interrupted' && now < s.retryAt) return true
  s.active = true
  const travel = s.departure ||= { path, index: 0 }
  const interrupt = () => {
    s.departure = null
    return hold(bot, ctx, s, now, 'verified exterior departure interrupted', 2000)
  }
  const remaining = travel.path.slice(travel.index)
  const clear = outsideCells(parent)
  if (ctx.inShelter || bot.entity.isInWater === true || !currentScope(bot, ctx, s, s.job) || !canLeaveShaft(bot, ctx, s) ||
      T.routeObstruction(bot, remaining) || !remaining.every((p, i) => clear(p, remaining[i - 1])) ||
      !clearSky(bot, remaining.at(-1))) return interrupt()
  let [from, to] = remaining
  if (grounded(bot, to)) {
    travel.index++
    from = to
    to = travel.path[travel.index + 1]
  }
  if (!to) {
    if (!grounded(bot, from)) return interrupt()
    stopWalk(bot, ctx)
    s.departure = null
    s.active = false
    console.log('shaft egress walked beyond the blocked journal on verified exterior footing')
    return true
  }
  const goal = bot.pathfinder?.goal
  const owned = goal && goal === ctx.temporaryEgressGoal && T.same(goal, to)
  if (!grounded(bot, from)) {
    // The native hitbox can straddle these two columns during a one-block
    // height change. Keep that exact goal until observed grounded arrival.
    const crossing = [from, to].some(p => here.x === p.x && here.z === p.z) &&
      here.y >= Math.min(from.y, to.y) && here.y <= Math.max(from.y, to.y) + 1
    return owned && crossing && !bot.entity.onGround && now < s.walkUntil ? true : interrupt()
  }
  return T.waypoint(bot, ctx, s, to, now, OUTWARD_WALK_KEY) || interrupt()
}

// h0lo.31: a tick the shaft keeps while a hold's retry is pending is a declared, bounded stand.
function tick(bot, ctx, now, covered) {
  const r = tickInner(bot, ctx, now, covered)
  const h = ctx.shaftHold
  if (r === true && h && now < h.until) waits.wait(ctx, 'shaft-hold', h.ms, now)
  return r
}

function tickInner(bot, ctx, now, covered) {
  if (dirtWork(bot, ctx) && !parked(state(bot, ctx).dirt, now)) {
    const parent = state(bot, ctx)
    if (dirtReserved(bot, ctx, parent)) return dirtTick(bot, ctx, parent.dirt, now)
    if (uncertainDirtPocket(bot, ctx, parent, T.feet(bot))) {
      return hold(bot, ctx, parent.dirt, now, 'unauthenticated shelter column; no natural cap admission')
    }
  }
  startCellar(bot, ctx, now)
  if (!allowed(bot, ctx)) { suspend(bot, ctx); return null }
  const parent = state(bot, ctx)
  const here = T.feet(bot)
  const cellar = parent.job?.proof === 'escape'
  const dawn = !cellar && knownDawn(bot, ctx, here)
  const arm = (!cellar && covered && failReason(ctx.stepStatus) === 'castle-surface-route') || dawn
  const armLedge = !cellar && !dawn && (arm || ledgeCandidate(bot, ctx, parent.ledge, here, now))
  if (!parent.job && !parent.recoveries.flights.length && !parent.shallow.job && !parent.ledge.job && !arm && !armLedge) return null
  if (!fleet.isCurrent(bot, ctx.castle)) { suspend(bot, ctx); return null }
  if (!here) return null
  const newer = shallowTick(bot, ctx, parent, here, now)
  if (newer) return true
  loadIncident(bot, ctx, parent, here)
  let outward, lower
  let s = selectShaft(bot, ctx, parent, here, (path, below) => { outward = path; lower = below })
  if (parked(s, now)) { s = null; outward = lower = undefined }
  if (lower && !ledgeReserved(bot, ctx, parent.ledge, here, false)) {
    return followLowerDeparture(bot, ctx, parent, s, here, outward, now)
  }
  for (const flight of ordinaryFlights(parent)) {
    if (!flight.departure) continue
    flight.departure = null
    flight.active = false
    stopWalk(bot, ctx)
  }
  if (outward) {
    s.active = true
    if (s.reason === 'exterior waypoint stalled' && now < s.retryAt) return true
    if (!T.waypoint(bot, ctx, s, outward[1], now, OUTWARD_WALK_KEY)) hold(bot, ctx, s, now, 'exterior waypoint stalled')
    return true
  }
  const cutFree = ledgeTick(bot, ctx, parent, here, now, armLedge && !arm && !s)
  if (cutFree) return true
  const canPlan = arm && bot.entity.onGround && (!s || (!exactShaftPose(bot, s, here) && !ownsShaftMotion(bot, ctx, parent, s))) &&
    (!T.same(parent.admission?.here, here) || (now >= parent.admission.retryAt && !parked(parent.admission, now)))
  if (canPlan) {
    if (!T.same(parent.admission?.here, here)) parent.admission = { here }
    const admission = parent.admission
    admission.retryAt = now + RETRY_MS
    let j = plan(bot, ctx, here)
    if (!j && !s) {
      if (armLedge && ledgeTick(bot, ctx, parent, here, now, true)) return true
      hold(bot, ctx, admission, now, 'no verified owned or restorable natural shaft cap')
      return dawn || null
    }
    const d = parent.dirt
    const overlapsDirt = j && dirtShelter.valid(bot, d.job) && overlaps(dirtShelter.footprint(d.job), j)
    const blocked = j && (admissionBlock(parent, j) || (overlapsDirt && 'another construction record overlaps the shaft') ||
      (d.error && !confirmedCap(bot, ctx, j.cap) && 'unreadable construction record; unreceipted cap'))
    if (blocked && !s) hold(bot, ctx, admission, now, blocked)
    if (j && !blocked) {
      const climbNeeded = j.cap.y - j.base.y + 1
      const dirtNeeded = climbNeeded + (j.cap.name === 'dirt' ? 1 : 0)
      const dirtStocked = countDirt(bot) >= dirtNeeded
      const support = !dirtStocked && plankKit(bot, climbNeeded)
      const spare = item(bot, j.cap.name)
      const capDrop = j.cap.name === 'cobblestone' && bot.inventory.emptySlotCount?.() > 0 &&
        /_pickaxe$/.test(bot.pathfinder.bestHarvestTool?.(T.at(bot, j.cap))?.name || '')
      if ((!dirtStocked && !support) || (!spare && (support || !capDrop))) {
        hold(bot, ctx, admission, now, 'complete climb or exact cap replacement stock unavailable')
        return dawn || null
      }
      if (support) j = { ...j, v: 2, support }
      const queue = parent.recoveries
      s = parent.job ? { queue, active: false, epoch: 0 } : parent
      if (!save(bot, s, j)) return dawn || null
      console.log(`shaft egress started ${T.key(j.base)} cap=${T.key(j.cap)}`)
    }
  }
  if (!s) { suspend(bot, ctx); return dawn || null }
  if (bot.pathfinder?.goal && (ctx.lastGoalKey !== WALK_KEY || bot.pathfinder.goal !== ctx.temporaryEgressGoal)) bot.pathfinder.setGoal(null)
  if (s.busy || now < (s.retryAt || 0) || !bot.entity.onGround) return true
  if (s.error || parent.error || parent.recoveries.error) return hold(bot, ctx, s, now, 'shaft recovery journal is unreadable')
  parent.selected = s
  const j = s.job
  s.active = true
  if (s.repair) return repairTick(bot, ctx, s, s.repair, here, now)
  if (!current(bot, ctx, s, j)) {
    const changed = changedRingCell(bot, j, true)
    return hold(bot, ctx, s, now, changed ? `shaft ring changed at ${T.key(changed)}` : 'world, protected estate, peer occupancy or shaft unavailable')
  }
  if (j.pending) return retryPending(bot, ctx, s, now)
  if (j.opened && !item(bot, j.cap.name)) {
    return now < (s.pickupUntil ||= now + PICKUP_MS) || hold(bot, ctx, s, now, 'original cap drop not secured')
  }
  if (here.x === j.base.x && here.z === j.base.z && j.supports.includes(here.y - 2)) {
    return dig(bot, ctx, s, atY(j.base, here.y - 2), here, now)
  }
  if (T.same(here, j.exit)) {
    stopWalk(bot, ctx)
    if (j.supports.length === 1 && j.supports[0] === j.cap.y) return dig(bot, ctx, s, j.cap, here, now)
    return j.opened && !j.supports.length ? restore(bot, ctx, s, now) : hold(bot, ctx, s, now, 'unexpected outdoor repair state')
  }
  if (T.same(here, j.landing) || (here.y === j.cap.y + 1 && T.same(here, atY(j.base, here.y)))) {
    const to = T.same(here, j.landing) ? j.exit : j.landing
    const from = j.coveredRoute ? coveredStance(bot, here) : T.stance(bot, here)
    const clear = from && (j.coveredRoute || !T.routeObstruction(bot, [from, to]))
    if (!clear || !T.stepClear(bot, here, to) || !T.waypoint(bot, ctx, s, to, now, WALK_KEY)) return hold(bot, ctx, s, now, 'outside stance or walk unavailable')
    return true
  }
  if (here.x !== j.base.x || here.z !== j.base.z) return walk(bot, ctx, s, here, now)
  stopWalk(bot, ctx)
  if (here.y === j.cap.y - 2 && !j.opened) return dig(bot, ctx, s, j.cap, here, now, true)
  if (here.y < j.base.y || here.y > j.cap.y || j.supports.length > 1) return hold(bot, ctx, s, now, 'verified climbing stance unavailable')
  return placeSupport(bot, ctx, s, here, now)
}

module.exports = { centered, centerShaft, tick, suspend, plan, valid, priority, reserved, restoringAtFooting, futureShelterExit, startDirtShelter, shelterEstate, PARK_MS }
