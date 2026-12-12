'use strict'

const { terrain: T } = require('./temporary-egress')
const { groundedPaths } = require('./shaft-ledge-route')
const { fullBlock } = require('./fleet-stone-stance')
const { isStone } = require('./castle')
const fleet = require('./fleet-castle')
const { ordinaryStorageWork } = require('./behaviours/packroom')
const { isOwnPlaced } = require('./behaviours/util')
const { timeWord } = require('./site')
const body = require('./body')

const MAX_STEPS = 8
const RETURN_NODES = 96
const RETRY_MS = 10000
const DIRECTIONS = [[1, 0], [-1, 0], [0, 1], [0, -1]]

function roof(bot, stand) {
  for (const height of [2, 3]) {
    const covers = (dx, dz) => {
      const b = T.at(bot, T.shift(stand, dx, height, dz))
      return fullBlock(b) && (isStone(b.name) || b.name.endsWith('_planks'))
    }
    if (covers(0, 0) && DIRECTIONS.every(([dx, dz]) => covers(dx, dz)) &&
        [-1, 1].every(dx => [-1, 1].every(dz => covers(dx, dz)))) return true
  }
  return false
}

function pathToCover(bot, start) {
  if (!start || T.routeObstruction(bot, [start])) return null
  const queue = [[start]]
  const seen = new Set([T.key(start)])
  for (const path of queue) {
    const from = path.at(-1)
    if (roof(bot, from)) return path
    if (path.length > MAX_STEPS) continue
    for (const [dx, dz] of DIRECTIONS) for (const dy of [0, 1, -1]) {
      const p = T.shift(from, dx, dy, dz), key = T.key(p)
      if (seen.has(key)) continue
      const next = T.stance(bot, p)
      if (!next || !T.stepClear(bot, from, next) || T.routeObstruction(bot, [next])) continue
      seen.add(key)
      queue.push([...path, next])
    }
  }
  return null
}

function opensToSky(bot, p) {
  const top = bot.game?.minY + bot.game?.height
  if (!Number.isSafeInteger(top) || top <= p.y + 2) return false
  for (let y = p.y + 2; y < top; y++) if (!T.air(T.at(bot, { ...p, y }))) return false
  return true
}

function returnOpen(bot, path) {
  return !T.routeObstruction(bot, path) && opensToSky(bot, path.at(-1))
}

function returnPath(bot, route) {
  const back = [...route].reverse()
  if (returnOpen(bot, back)) return back
  // A fresh worker may already be under cover, or may start under a
  // neighboring overhang. Prove a short dry connection from the roof itself.
  for (const path of groundedPaths(bot, back[0], RETURN_NODES, () => true)) {
    if (opensToSky(bot, path.at(-1))) return path
  }
  return null
}

const returnVerified = (bot, cover) => !cover.returnPath || returnOpen(bot, cover.returnPath)

function release(bot, ctx) {
  const st = ctx.shelter
  if (!st?.cover) return
  if (st.cover.goal && st.cover.goal === ctx.temporaryEgressGoal) T.clearWalk(bot, ctx)
  st.cover = null
}

function sheltered(bot, ctx) {
  const c = ctx.shelter?.cover
  const end = c?.route.at(-1)
  return !!end && c.project === ctx.castle?.fleetId && fleet.isCurrent(bot, ctx.castle) &&
    bot.entity?.onGround === true && T.same(T.feet(bot), end) && roof(bot, end) &&
    !T.routeObstruction(bot, [end]) && returnVerified(bot, c)
}

function recheckPerch(bot, ctx, st) {
  const feet = T.feet(bot)
  if (!feet || !bot.entity.onGround || bot.entity.isInWater || !T.stance(bot, feet)) return
  const hurt = bot.health < st.perchHp
  st.perchHp = bot.health
  if (!Number.isFinite(st.perchY)) st.perchY = feet.y
  const dropped = feet.y < st.perchY
  if (!hurt && !dropped) return
  const floor = T.at(bot, T.shift(feet, 0, -1))
  if (!fullBlock(floor) || (!dropped && isOwnPlaced(ctx, floor))) return
  // A shallow landing can have only uphill exits. Never infer a lost
  // perch from a step down off a real pillar.
  if (!DIRECTIONS.some(([dx, dz]) => {
    const next = T.stance(bot, T.shift(feet, dx, 0, dz)) ||
      (dropped && T.stance(bot, T.shift(feet, dx, 1, dz)))
    return next && T.stepClear(bot, feet, next)
  })) return
  // Keep the spent pillar attempt, but release the fight hold immediately.
  st.perched = false
  st.exposed = st.lostPerch = true
  st.coverRetryAt = 0
}

function tick(bot, ctx, vulnerable, state) {
  const st = ctx.shelter
  if (st.perched && !st.dig && !st.dugIn && !st.pit && !ctx.recovery && ctx.step === 'shelter' &&
      ctx.castle?.fleetProject && ordinaryStorageWork(ctx) && fleet.isCurrent(bot, ctx.castle)) recheckPerch(bot, ctx, st)
  if (st.lostPerch) vulnerable = true
  if (!st.cover && !vulnerable && (ctx.step !== 'shelter' || st.pillared || st.perched || ctx.digInFlight ||
      ctx.sleepInFlight || st.fieldSpot || st.fieldBed || bot.isSleeping)) return false
  if (!ctx.castle?.fleetProject || !ordinaryStorageWork(ctx) || ctx.breath || ctx.stuck || ctx.retreat || ctx.followName || ctx.castle.parked ||
      !['dusk', 'night'].includes(timeWord(bot)) || (state?.hostile && typeof state.hostile_distance === 'number' &&
        state.hostile_distance <= 3 && state.hostile_reachable !== false) ||
      st.dugIn || st.pit || st.dig || ctx.recovery || !fleet.isCurrent(bot, ctx.castle) ||
      require('./shaft-egress').reserved(bot, ctx)) {
    release(bot, ctx)
    return false
  }
  const now = Date.now()
  let c = st.cover
  const cancel = () => { release(bot, ctx); st.coverRetryAt = now + RETRY_MS; return false }
  const feet = T.feet(bot)
  if (c && (c.project !== ctx.castle.fleetId || (c.goal && c.goal !== bot.pathfinder.goal &&
      (bot.pathfinder.goal || !T.same(c.goal, feet))))) return cancel()
  if (c && !returnVerified(bot, c)) return cancel()
  if (!c && now < st.coverRetryAt) return false
  if (!bot.entity?.onGround) return c?.goal && now < c.walkUntil && roof(bot, c.route.at(-1)) &&
    !T.routeObstruction(bot, c.route) ? 'roof-walk' : cancel()
  if (bot.entity.isInWater) return cancel()
  if (!feet) return cancel()
  if (!c) {
    if (st.perched) {
      const floor = T.at(bot, T.shift(feet, 0, -1))
      if (floor?.name !== 'grass_block' || !fullBlock(floor) || isOwnPlaced(ctx, floor) ||
          !DIRECTIONS.some(([dx, dz]) => T.stance(bot, T.shift(feet, dx, 0, dz)))) return false
    }
    const route = pathToCover(bot, T.stance(bot, feet))
    if (!route) return vulnerable || st.openShaftRefused ? cancel() : false
    const back = vulnerable ? null : returnPath(bot, route)
    if (!vulnerable && !back) return st.openShaftRefused ? cancel() : false
    c = st.cover = { route, returnPath: back, project: ctx.castle.fleetId }
    st.perched = false
    st.pillared = !!st.lostPerch
    if (!st.lostPerch) st.pillarAt = null
  }
  const index = c.route.findIndex(p => T.same(p, feet))
  if (!roof(bot, c.route.at(-1))) return cancel()
  if (index < 0) {
    // On a descent the body's centre can cross the edge while its feet
    // are still grounded on the higher block. Leave that single, verified
    // native step in flight briefly and wait for an actual stance.
    const [from, to] = c.route
    const crossing = to && from.y !== to.y && T.same(c.goal, to) && c.goal === bot.pathfinder.goal &&
      [from, to].some(p => feet.x === p.x && feet.z === p.z) && (feet.y === from.y || feet.y === to.y)
    if (crossing && now < (c.settleUntil ??= now + 1000) && !T.routeObstruction(bot, c.route)) return 'roof-walk'
    return cancel()
  }
  c.settleUntil = null
  // Follow verified steps, so a cancelled walk retains a displacement
  // anchor without mistaking the walk itself for a knockback.
  if (st.lostPerch) st.pillarAt = { x: bot.entity.position.x, z: bot.entity.position.z }
  const rest = c.route = c.route.slice(index)
  if (T.routeObstruction(bot, rest) || rest.some((p, i) => i && !T.stepClear(bot, rest[i - 1], p))) return cancel()
  if (rest.length === 1) {
    if (c.goal === ctx.temporaryEgressGoal) T.clearWalk(bot, ctx)
    c.goal = null
    return 'roof'
  }
  // The sheltered-to-work handoff clears the old body's path. Complete
  // that handoff before publishing the first waypoint out of a false perch.
  body.claimBody(bot, ctx, 'work', { egressWalk: true })
  if (!T.waypoint(bot, ctx, c, rest[1], now, 'shelter-roof')) return cancel()
  c.goal = ctx.temporaryEgressGoal
  return 'roof-walk'
}

module.exports = { tick, release, sheltered, RETRY_MS }
