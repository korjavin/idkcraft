'use strict'

const { goals } = require('mineflayer-pathfinder')
const { clearGoal, issueGoal } = require('./behaviours/util')
const { fullBlock } = require('./block-shape')
const body = require('./body')
const danger = require('./danger')
const { HOSTILE_NAMES } = require('./perception')
const { terrain } = require('./temporary-egress')

const KEY = 'hostile-cluster-egress'
const SCAN = danger.MOB_RADIUS + 6
const MAX_CELLS = 1024
const STALL_MS = 12_000
const WALK_MS = 30_000
const RETRY_MS = 5000
const THREAT_REACH = 8
const HAZARDS = new Set([...danger.WATER_BLOCKS, 'lava', 'powder_snow', 'magma_block', 'cactus', 'cactus_flower', 'campfire',
  'soul_campfire', 'fire', 'soul_fire', 'sweet_berry_bush', 'wither_rose', 'pointed_dripstone', 'cobweb'])
const walks = new WeakMap()

function distance(p, area) {
  return Math.hypot(p.x - area.x, p.z - area.z)
}

const dry = (block) => block && !HAZARDS.has(block.name) && String(block.getProperties?.()?.waterlogged) !== 'true'
const passable = (block) => dry(block) && block.boundingBox === 'empty' && block.shapes?.length === 0

function standable(bot, p) {
  const floor = terrain.at(bot, terrain.shift(p, 0, -1))
  return dry(floor) && fullBlock(floor) && passable(terrain.at(bot, p)) && passable(terrain.at(bot, terrain.shift(p, 0, 1)))
}

function destination(bot, ctx, feet, area, tried, now, stand) {
  // The checked walk graph includes only loaded floor, feet and head cells.
  const cells = terrain.routes(bot, feet, SCAN, null, [0, 1, -1], { stand, clear: passable, limit: MAX_CELLS })
  let outward = null
  let far = distance(terrain.shift(feet, 0.5, 0, 0.5), area) + 1
  for (const [key, { p }] of cells) {
    if (tried.has(key)) continue
    const centre = terrain.shift(p, 0.5, 0, 0.5)
    if (!danger.clusterAt(ctx, centre, now)) return p
    const d = distance(centre, area)
    if (d > far) { far = d; outward = p }
  }
  // Move nearer the edge when the loaded terrain cannot prove a full exit.
  return outward
}

function release(bot, ctx) {
  const walk = walks.get(ctx)
  if (walk?.goal && bot.pathfinder?.goal === walk.goal) {
    clearGoal(bot, ctx)
    body.claimBody(bot, ctx, ctx.body?.owner || 'work')
  }
  walks.delete(ctx)
}

function tick(bot, ctx, area, now, hasHostiles) {
  const feet = terrain.feet(bot)
  if (!feet || !bot.pathfinder) return false
  const hostiles = hasHostiles ? Object.values(bot.entities || {}).filter((e) => e?.isValid !== false &&
    e?.type !== 'player' && e?.position && HOSTILE_NAMES.has(e.name) &&
    Math.hypot(feet.x - e.position.x, feet.y - e.position.y, feet.z - e.position.z) <= SCAN + THREAT_REACH + 1) : []
  const stand = (b, p) => standable(b, p) && !hostiles.some(({ position }) =>
    Math.hypot(p.x + 0.5 - position.x, p.y - position.y, p.z + 0.5 - position.z) <= THREAT_REACH)
  let walk = walks.get(ctx)
  const active = bot.pathfinder.goal
  if (danger.safetyGoal(bot) && active !== walk?.goal) return false
  if (!walk) walks.set(ctx, walk = { tried: new Set(), retryAt: 0 })
  if (walk.goal) {
    const arrived = terrain.same(feet, walk.goal)
    if (arrived) {
      walk.tried.clear()
      if (active === walk.goal) clearGoal(bot, ctx)
    } else if (active === walk.goal) {
      if (!terrain.same(feet, walk.feet)) { walk.feet = feet; walk.movedAt = now }
      if (ctx.lastPathStatus !== 'noPath' && ctx.lastPathStatus !== 'timeout' &&
          now - walk.movedAt < STALL_MS && now - walk.startedAt < WALK_MS &&
          stand(bot, walk.goal)) return true
      walk.tried.add(terrain.key(walk.goal))
      clearGoal(bot, ctx)
    } else walk.tried.add(terrain.key(walk.goal))
    walk.goal = null
  }
  if (now < walk.retryAt || bot.entity?.onGround === false) return false
  const next = destination(bot, ctx, feet, area, walk.tried, now, stand)
  if (!next) {
    walk.retryAt = now + RETRY_MS
    walk.tried.clear()
    return false
  }
  const goal = new goals.GoalBlock(next.x, next.y, next.z)
  goal.hostileClusterExit = true
  body.claimBody(bot, ctx, ctx.body?.owner || 'work', { noEditWalk: true })
  ctx.lastPathStatus = 'none'
  danger.safetyWalk(bot, ctx, () => issueGoal(bot, ctx, goal, KEY, false))
  if (bot.pathfinder.goal !== goal) {
    walk.tried.add(terrain.key(next))
    if (!bot.pathfinder.goal) clearGoal(bot, ctx)
    return false
  }
  Object.assign(walk, { goal, feet, movedAt: now, startedAt: now })
  return true
}

module.exports = { tick, release, KEY }
