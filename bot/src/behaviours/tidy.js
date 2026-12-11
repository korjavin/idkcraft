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
  if (!block) return // unloaded: walk on below
  if (block.name !== e.name) { drop(ctx, e, `now-${block.name}`); t.target = null; return }
  litter.markOwn(ctx, key(e), e.name) // a restored entry is ours too (dig guard exemption)
  if (litter.planned(ctx, pos, e.name) || !canBreak(bot, block, ctx)) { drop(ctx, e, 'protected'); t.target = null; return }
  const feet = bot.entity.position
  const under = Math.floor(feet.x) === e.x && Math.floor(feet.z) === e.z && Math.floor(feet.y) > e.y
  const eye = feet.offset(0, 1.62, 0)
  if (!under && eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= REACH) {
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
  // Walk to the column base (off the pillar when standing on it).
  const base = Math.min(...column(ctx, e).map((o) => o.y))
  if (ctx.lastGoalKey !== KEY + key(e)) {
    issueGoal(bot, ctx, new goals.GoalNear(e.x, base, e.z, 2), KEY + key(e), false)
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

function tidyFeasible(facts, bot, ctx) {
  return !!facts && facts.time === 'day' && litter.due(bot, ctx).length > 0
}

module.exports = tidy
module.exports.tidyFeasible = tidyFeasible
