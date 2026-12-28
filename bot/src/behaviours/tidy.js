'use strict'

// Tidy step (idkcraft-h0lo.64): dig back the due temporary-block ledger
// entries (src/litter.js) top-down. Per column only the highest entry is a
// target, so a pillar never leaves a floating top. A short column is dug
// from a stance beside it; a tall one is climbed and dug down from the top,
// one block underfoot at a time (only with solid support right below, so
// every drop is 1 block). An unreachable column strikes; MAX_FAILS strikes
// retire it (logged).

const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const litter = require('../litter')
const castle = require('../castle')
const { towerCleanup, orderOwnsStep } = require('../house-priority')
const { protectedFloor } = require('../flat-surfaces')
const { stepDone, stepGen } = require('../step')
const { issueGoal, clearGoal, denyReason } = require('./util')

const REACH = 4.5
const WALK_STALL_TICKS = 20
const KEY = 'tidy'

function column(ctx, e) {
  return (ctx.litter || []).filter((o) => o.x === e.x && o.z === e.z && o.dim === e.dim)
}

function strike(ctx, e, why) {
  for (const o of column(ctx, e)) {
    o.fails = (o.fails || 0) + 1
    if (o.fails >= litter.MAX_FAILS) console.log(`tidy retire ${o.x},${o.y},${o.z} ${o.name} why=${why}`)
  }
}

function drop(ctx, e, why) {
  const list = litter.ledger(ctx)
  const i = list.indexOf(e)
  if (i >= 0) list.splice(i, 1)
  console.log(`tidy drop ${e.x},${e.y},${e.z} ${e.name} why=${why}`)
}

// The highest due entry of the nearest due column.
// Column tops only. The highest top in reach (not underfoot) first, so a climb
// helper beside a pillar goes down level by level with it; then the column
// underfoot; else the nearest due column.
// Elevated movement belongs to the lighthouse sweep. Ordinary ledger
// cleanup must not send another body up the spiral or tower onto a pillar.
function highAutonomousWalk(bot, ctx, e) {
  const c = ctx.castle
  return process.env.BOT_BODY === 'baritone' && c?.fleetProject && c.phase === 'complete' &&
    e.y > c.site?.y + REACH && e.y - bot.entity.position.y >= 16 && !orderOwnsStep(ctx, 'tidy')
}

function deferTowerWalk(bot, ctx, e) {
  if (process.env.BOT_BODY !== 'baritone') return false
  // Access receipts can outlive the tower in active castle memory.
  // After handback the residence can still have recovery columns in
  // tunnels below its apron or a full chunk down outside the walls.
  // Only collect those from an existing stance.
  const c = ctx.castle
  // During prep reclaim from the current stance. A short castle backoff
  // otherwise sends workers across the site to old scaffolds.
  const prepWalk = c?.fleetProject && c.phase === 'prep' && !c.parked && !orderOwnsStep(ctx, 'tidy')
  // During masonry keep distant vertical cleanup for a matching level.
  // A blocked placement can otherwise send a builder down an old shaft.
  const remoteLevel = c?.fleetProject && c.phase === 'body' && !c.parked &&
    Math.abs(e.y - bot.entity.position.y) >= 16 && !orderOwnsStep(ctx, 'tidy')
  const deep = e.y < c?.site?.y - REACH && !orderOwnsStep(ctx, 'tidy') &&
    (towerCleanup(ctx) || (c.fleetProject && c.phase === 'complete' &&
      !castle.isLighthouse(c.blueprintVersion) && (e.y <= c.site.y - 16 ||
        castle.apronOf(c, { x: e.x, z: e.z }, castle.apronR(c.blueprintVersion) + Math.ceil(REACH)))))
  // A failed route out of a cave says nothing about a surface column.
  // Leave the receipt available when the worker returns to grade.
  const below = c?.fleetProject && c.phase === 'complete' && bot.entity.position.y < c.site?.y - REACH &&
    e.y >= c.site.y && !orderOwnsStep(ctx, 'tidy')
  // A no-edit route cannot scaffold up a failed high column. Keep
  // the receipt for a higher approach or an explicit cleanup order.
  const high = e.retryHighAt > Date.now() && highAutonomousWalk(bot, ctx, e)
  if (!prepWalk && !remoteLevel && !deep && !below && !high && e.reason !== 'lighthouse-access' && !castle.anyCastle(ctx, c =>
    c.fleetProject && c.phase === 'complete' && castle.isLighthouse(c.blueprintVersion) &&
    e.y >= c.site.y + 2 && castle.apronOf(c, e))) return false
  const p = new Vec3(e.x, e.y, e.z)
  const { side, onTop } = digStance(bot, e, p)
  return !(side || onTop) || !bot.blockAt(p)
}

function pick(bot, ctx) {
  const f = bot.entity.position
  const eye = f.offset(0, 1.62, 0)
  const tops = []
  for (const o of litter.due(bot, ctx)) {
    const top = column(ctx, o).filter((c) => (c.fails || 0) < litter.MAX_FAILS).sort((a, b) => b.y - a.y)[0]
    if (top && !tops.includes(top) && !soleEdge(bot, top) && !deferTowerWalk(bot, ctx, top)) tops.push(top)
  }
  const isUnder = (o) => o.x === Math.floor(f.x) && o.z === Math.floor(f.z) && o.y < f.y
  const near = tops.filter((o) => !isUnder(o) && eye.distanceTo(new Vec3(o.x + 0.5, o.y + 0.5, o.z + 0.5)) <= REACH)
  if (near.length) return near.sort((a, b) => b.y - a.y)[0]
  return tops.find(isUnder) || tops[0] || null
}

// A V2 player's 0.6-wide footprint can rest on a side column even when
// the centre is over air. Only a loaded collision face at foot height
// counts as independent support. Centre-column descent is guarded below.
const CONTACT_EPS = 1e-3 // match unpin.js at collision faces
function soleEdge(bot, e) {
  const f = bot.entity.position
  if (process.env.BOT_BODY !== 'baritone' || e.y !== Math.ceil(f.y - CONTACT_EPS) - 1 ||
      (Math.floor(f.x) === e.x && Math.floor(f.z) === e.z)) return false
  const minX = f.x - 0.3, maxX = f.x + 0.3
  const minZ = f.z - 0.3, maxZ = f.z + 0.3
  if (e.x >= maxX || e.x + 1 <= minX || e.z >= maxZ || e.z + 1 <= minZ) return false
  // Let the usual unloaded/changed-cell handling run for stale entries.
  if (bot.blockAt(new Vec3(e.x, e.y, e.z))?.name !== e.name) return false
  for (let x = Math.floor(minX); x < maxX; x++) {
    for (let z = Math.floor(minZ); z < maxZ; z++) {
      if (x === e.x && z === e.z) continue
      const b = bot.blockAt(new Vec3(x, e.y, z))
      if (b?.boundingBox !== 'block') continue
      const shapes = b.shapes || [[0, 0, 0, 1, 1, 1]]
      if (shapes.some(([x0, , z0, x1, y1, z1]) => Math.abs(e.y + y1 - f.y) <= CONTACT_EPS &&
          x + x0 < maxX - CONTACT_EPS && x + x1 > minX + CONTACT_EPS &&
          z + z0 < maxZ - CONTACT_EPS && z + z1 > minZ + CONTACT_EPS)) return false
    }
  }
  return true
}

function digStance(bot, e, pos) {
  const feet = bot.entity.position
  const y = Math.floor(feet.y + (process.env.BOT_BODY === 'baritone' ? CONTACT_EPS : 0))
  const under = Math.floor(feet.x) === e.x && Math.floor(feet.z) === e.z && y > e.y
  // Only descend the column one supported block at a time.
  const onTop = under && y === e.y + 1 && bot.entity.onGround !== false && solidAt(bot, e.x, e.y - 1, e.z)
  const side = !under && feet.offset(0, 1.62, 0).distanceTo(pos.offset(0.5, 0.5, 0.5)) <= REACH
  return { under, onTop, side }
}

function tidy(bot, ctx) {
  const gen = stepGen(ctx)
  const t = ctx.tidy && ctx.tidy.gen === gen ? ctx.tidy : (ctx.tidy = { gen, target: null, ticks: 0, digging: false })
  if (t.digging) return
  // Recheck even a cached walk target. Try another column this tick.
  if (!t.target || !litter.ledger(ctx).includes(t.target) || soleEdge(bot, t.target) || deferTowerWalk(bot, ctx, t.target)) {
    t.target = pick(bot, ctx)
    t.ticks = 0
  }
  const e = t.target
  if (!e) {
    clearGoal(bot, ctx)
    stepDone(ctx, gen)
    return
  }
  const pos = new Vec3(e.x, e.y, e.z)
  const block = bot.blockAt(pos)
  // Unloaded: the walk below loads it (and strikes it when it never does).
  if (block && block.name !== e.name) { drop(ctx, e, `now-${block.name}`); t.target = null; return }
  // An old scaffold can become part of the floor during a later flat order.
  if (protectedFloor(bot, ctx, pos)) { drop(ctx, e, 'flat-floor'); t.target = null; return }
  if (block) litter.markOwn(ctx, key(e), e.name) // a restored entry is ours too (dig guard exemption)
  const accessCell = e.reason === 'lighthouse-access' ? e : null
  if (block && (litter.planned(ctx, pos, e.name, e.reason) || denyReason(bot, block, ctx, accessCell))) { drop(ctx, e, 'protected'); t.target = null; return }
  const { under, onTop, side } = digStance(bot, e, pos)
  if (block && (onTop || side)) {
    clearGoal(bot, ctx)
    t.digging = true
    // The bridge may await equip and pause before sending dig.start.
    const canDig = () => {
      const live = bot.blockAt(pos)
      if (stepGen(ctx) !== gen || protectedFloor(bot, ctx, pos) || !ctx.litter?.includes(e) || live?.name !== e.name ||
          litter.planned(ctx, pos, e.name, e.reason) || denyReason(bot, live, ctx, accessCell)) return false
      const stance = digStance(bot, e, pos)
      return onTop ? stance.onTop : stance.side && !soleEdge(bot, e)
    }
    const dig = process.env.BOT_BODY === 'baritone' ? bot.dig(block, undefined, undefined, canDig) : bot.dig(block)
    dig.then(() => {
      console.log(`tidy dug ${e.x},${e.y},${e.z} ${e.name} reason=${e.reason}${onTop ? ' from=top' : ''}`)
      ctx.progressMarks = (ctx.progressMarks || 0) + 1
      // Column cleared: the shared bounded pickup walk over its drops.
      if (!column(ctx, e).some((o) => o !== e)) require('../loot').noteDig(bot, ctx, { x: e.x, y: e.y, z: e.z })
    }, (err) => {
      if (err?.code !== 'STALE_INTERACTION') strike(ctx, e, `dig-${(err && err.message) || 'error'}`)
    }).finally(() => { t.digging = false; t.target = null })
    return
  }
  // Walk to a stance beside the column base; a top out of reach from there
  // (tree-climb pillars) is climbed instead: the goal on the top lets the body
  // tower up (its helper blocks land in the ledger, reason tidy) and the top
  // is then dug down from above.
  if (ctx.lastGoalKey !== KEY + key(e)) {
    let goal = under ? stance(bot, ctx, e) : null
    if (!goal) {
      const side = stance(bot, ctx, e)
      const reach = side instanceof goals.GoalBlock && e.y + 0.5 - (side.y + 1.62) <= REACH - 0.5
      goal = reach ? side : new goals.GoalBlock(e.x, e.y + 1, e.z)
      // No edits on the way to a side stance (ledger-only cleanup).
      if (reach) goal.tidyWalk = true
    }
    // After handback, climbing to a high receipt can replace every
    // removed scaffold with another one. Use the existing stairs only.
    const c = ctx.castle
    if (process.env.BOT_BODY === 'baritone' && c?.fleetProject && castle.shelvable(c) &&
        e.y > c.site.y + REACH && !orderOwnsStep(ctx, 'tidy')) {
      goal.tidyWalk = true
      require('../body').claimBody(bot, ctx, ctx.body?.owner || 'work', { noEditWalk: true })
    }
    issueGoal(bot, ctx, goal, KEY + key(e), false)
    t.walkGoal = goal
    t.ticks = 0
    return
  }
  const noPath = ctx.noPathWatch?.goal === t.walkGoal && ctx.noPathWatch?.n >= WALK_STALL_TICKS
  if (++t.ticks >= WALK_STALL_TICKS && (noPath || !bot.pathfinder?.isMoving?.())) {
    if (t.walkGoal?.tidyWalk && highAutonomousWalk(bot, ctx, e)) {
      // Neighbouring high tops often share the same missing approach.
      // Keep ground work and climbs from a higher stance available.
      const retryAt = Date.now() + 300000
      for (const o of litter.ledger(ctx)) {
        if (o.dim === e.dim && Math.hypot(o.x - e.x, o.z - e.z) <= 5 && highAutonomousWalk(bot, ctx, o)) {
          o.retryHighAt = retryAt
        }
      }
    } else strike(ctx, e, 'unreachable')
    clearGoal(bot, ctx)
    t.target = null
  }
}

function key(e) { return `${e.x},${e.y},${e.z}` }

function solidAt(bot, x, y, z) {
  const b = bot.blockAt(new Vec3(x, y, z))
  return !!b && b.boundingBox === 'block'
}

// A standable cell beside the column, at or just below its base; else near the base.
function stance(bot, ctx, e) {
  const base = Math.min(...column(ctx, e).map((o) => o.y))
  const free = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!b && b.boundingBox === 'empty' && !/water|lava/.test(b.name) }
  const solid = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!b && b.boundingBox === 'block' }
  for (let y = base; y >= base - 3; y--) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = e.x + dx
      const z = e.z + dz
      if (free(x, y, z) && free(x, y + 1, z) && solid(x, y - 1, z)) return new goals.GoalBlock(x, y, z)
    }
  }
  return new goals.GoalNear(e.x, base, e.z, 2)
}

function tidyFeasible(facts, bot, ctx) {
  if (!facts || facts.time !== 'day') return false
  // Yield to other work until footing changes, without retiring the column.
  return process.env.BOT_BODY === 'baritone' ? !!pick(bot, ctx) : litter.due(bot, ctx).length > 0
}

module.exports = tidy
module.exports.tidyFeasible = tidyFeasible
