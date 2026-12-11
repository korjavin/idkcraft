'use strict'

// Tidy step (idkcraft-h0lo.64): dig back the due temporary-block ledger
// entries (src/litter.js) top-down. Per column only the highest entry is a
// target, so a pillar never leaves a floating top. A target under the feet
// is never dug: the bot walks down to the column base first. An unreachable
// top strikes its whole column; MAX_FAILS strikes retire it (logged).

const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const litter = require('../litter')
const { stepDone, stepGen } = require('../step')
const { issueGoal, clearGoal, canBreak } = require('./util')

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
function pick(bot, ctx) {
  const first = litter.due(bot, ctx)[0]
  if (!first) return null
  return column(ctx, first).filter((o) => (o.fails || 0) < litter.MAX_FAILS).sort((a, b) => b.y - a.y)[0] || null
}

function tidy(bot, ctx) {
  const gen = stepGen(ctx)
  const t = ctx.tidy && ctx.tidy.gen === gen ? ctx.tidy : (ctx.tidy = { gen, target: null, ticks: 0, digging: false })
  if (t.digging) return
  if (!t.target || !litter.ledger(ctx).includes(t.target)) { t.target = pick(bot, ctx); t.ticks = 0 }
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
  if (block) litter.markOwn(ctx, key(e), e.name) // a restored entry is ours too (dig guard exemption)
  if (block && (litter.planned(ctx, pos, e.name) || !canBreak(bot, block, ctx))) { drop(ctx, e, 'protected'); t.target = null; return }
  const feet = bot.entity.position
  const under = Math.floor(feet.x) === e.x && Math.floor(feet.z) === e.z && Math.floor(feet.y) > e.y
  const eye = feet.offset(0, 1.62, 0)
  if (block && !under && eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= REACH) {
    clearGoal(bot, ctx)
    t.digging = true
    bot.dig(block).then(() => {
      console.log(`tidy dug ${e.x},${e.y},${e.z} ${e.name} reason=${e.reason}`)
      ctx.progressMarks = (ctx.progressMarks || 0) + 1
    }, (err) => {
      strike(ctx, e, `dig-${(err && err.message) || 'error'}`)
    }).finally(() => { t.digging = false; t.target = null })
    return
  }
  // Walk to a stance beside the column base (off the pillar when standing on
  // it). shortcut: a top more than ~5 above the stance is out of reach and
  // retires after MAX_FAILS; a tower climb if tall leftovers show in prod.
  if (ctx.lastGoalKey !== KEY + key(e)) {
    const goal = stance(bot, ctx, e)
    // No edits on the way (ledger-only cleanup); a bot on the pillar may dig down it.
    if (!under) goal.tidyWalk = true
    issueGoal(bot, ctx, goal, KEY + key(e), false)
    t.ticks = 0
    return
  }
  if (++t.ticks >= WALK_STALL_TICKS && !(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving())) {
    strike(ctx, e, 'unreachable')
    clearGoal(bot, ctx)
    t.target = null
  }
}

function key(e) { return `${e.x},${e.y},${e.z}` }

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
  return !!facts && facts.time === 'day' && litter.due(bot, ctx).length > 0
}

module.exports = tidy
module.exports.tidyFeasible = tidyFeasible
