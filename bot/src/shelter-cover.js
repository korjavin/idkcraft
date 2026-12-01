'use strict'

const { terrain: T } = require('./temporary-egress')
const { fullBlock } = require('./fleet-stone-stance')
const { isStone } = require('./castle')
const fleet = require('./fleet-castle')
const { ordinaryStorageWork } = require('./behaviours/packroom')
const { isOwnPlaced } = require('./behaviours/util')
const { timeWord } = require('./site')
const body = require('./body')

const MAX_STEPS = 8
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
    bot.entity?.onGround === true && T.same(T.feet(bot), end) && roof(bot, end) && !T.routeObstruction(bot, [end])
}

function tick(bot, ctx, vulnerable, state) {
  const st = ctx.shelter
  if (!st.cover && !vulnerable) return false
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
    if (!route) return cancel()
    c = st.cover = { route, project: ctx.castle.fleetId }
    st.perched = st.pillared = false
    st.pillarAt = null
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

module.exports = { tick, release, sheltered }
