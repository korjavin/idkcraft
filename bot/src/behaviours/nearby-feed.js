'use strict'

const { foods, breedingFoods, chooseMeal } = require('../animal-food')
const { roster } = require('../fleet-castle')
const { inPen } = require('../farm-plan')
const { stepDone, isFinished } = require('../step')
const { clearGoal } = require('./util')
const { walk, BREED_COOLDOWN_MS } = require('./pen')
const { feedSettled, FEED_COOLDOWN_MS, FEED_SETTLE_MS } = require('./farm')

const RADIUS = 10
const REACH = 2.5
const MAX_MS = 20000

function free(bot, ctx) {
  return !ctx.paused && ctx.work && !ctx.bring && !ctx.patch && !ctx.demolish && !ctx.deforest &&
    (!ctx.flat || ctx.flat.parked) && !ctx.llmOrder && !ctx.taskPlanStep && !ctx.placeInFlight && !ctx.digInFlight && !ctx.eatInFlight &&
    !bot.currentWindow && !bot.entity?.isInWater && bot.health >= 12 && bot.food >= 14
}

function nearby(bot, ctx, e) {
  const fb = ctx.farmBuild
  return e?.position && e.isValid !== false && bot.entity.position.distanceTo(e.position) <= RADIUS &&
    !(fb?.built && fb.site && inPen(fb, e.position))
}

// Select one short detour. The same worker keeps both animals, even if a
// different pair comes closer during the walk.
function ready(bot, ctx, now) {
  if (!free(bot, ctx) || !bot.entity?.position?.distanceTo || !bot.activateEntity || !bot.equip || ctx.feedRetry > now) return
  const me = bot.entity.position
  const peers = roster().filter(name => name !== bot.username && bot.players?.[name]?.entity?.position?.distanceTo)
  const owns = pos => !peers.some(name => {
    const d = bot.players[name].entity.position.distanceTo(pos)
    return d < me.distanceTo(pos) || (d === me.distanceTo(pos) && name < bot.username)
  })
  const animals = Object.values(bot.entities || {}).filter(e =>
    !(ctx.fedUntil?.get(e?.id) > now) && nearby(bot, ctx, e) &&
    !(e.name === 'sheep' && now - ctx.farmFedAt < FEED_COOLDOWN_MS))
  const meal = chooseMeal(bot, animals, { owns })
  if (meal) {
    delete ctx.feedYield
    return { ...meal, start: now, fed: 0 }
  }
  // The closer teammate may be busy or have no suitable food. Give it
  // one full approach window, then let the stocked worker take over.
  const backup = peers.length && chooseMeal(bot, animals)
  const key = backup && backup.ids.slice().sort().join(',')
  if (!backup) { delete ctx.feedYield; return }
  if (ctx.feedYield?.key !== key) ctx.feedYield = { key, at: now }
  else if (now - ctx.feedYield.at >= MAX_MS) {
    delete ctx.feedYield
    return { ...backup, start: now, fed: 0 }
  }
}

function run(bot, ctx) {
  const task = ctx.stepPick.feed
  const now = Date.now()
  const finish = () => {
    if (task.walkGoal && bot.pathfinder?.goal === task.walkGoal) clearGoal(bot, ctx)
    stepDone(ctx)
  }
  if (ctx.step !== 'farm' || isFinished(ctx.stepStatus)) return
  if (ctx.body?.owner !== 'work') return stepDone(ctx)
  if (!free(bot, ctx) || now - task.start >= MAX_MS) return finish()
  const until = ctx.fedUntil ??= new Map()
  for (const [id, at] of until) if (at <= now) until.delete(id)
  if (task.pending) {
    const p = task.pending
    const result = feedSettled(bot, p)
    if (result === 'wait') return
    if (result !== 'consumed' || p.error) {
      until.set(p.id, now + 90000)
      ctx.feedRetry = now + FEED_SETTLE_MS // late consumption cannot confirm a different animal
      return finish()
    }
    until.set(p.id, now + BREED_COOLDOWN_MS)
    if (task.name === 'sheep') ctx.farmFedAt = now
    task.pending = null
    task.fed++
    console.log(`farm feed species=${task.name} id=${p.id} food=${p.food} confirmed=${task.fed}/${task.ids.length}`)
    if (task.fed >= task.ids.length) return finish()
  }
  const id = task.ids[task.fed], food = task.food[task.fed]
  const e = bot.entities?.[id]
  const pack = bot.inventory.items().filter(i => i.name === food && i.count > 0)
  until.set(id, now + 30000)
  if (!nearby(bot, ctx, e) || e.name !== task.name ||
      !(task.ids.length === 2 ? breedingFoods(e) : foods(e)).includes(food) || !pack.length) return finish()
  if (task.failed) return finish()
  if (task.equipping) return
  if (bot.heldItem?.name !== food) {
    task.equipping = true
    try {
      Promise.resolve(bot.equip(pack[0], 'hand')).catch(() => { task.failed = true }).finally(() => { task.equipping = false })
    } catch (_) { return finish() }
    return
  }
  if (bot.entity.position.distanceTo(e.position) > REACH) {
    const p = e.position.floored()
    walk(bot, task, 'feed-' + id + '-' + p, p, 1, 1)
    return
  }
  clearGoal(bot, ctx)
  const pending = { id, food, before: pack.reduce((n, i) => n + i.count, 0), at: now, ticks: 0 }
  task.pending = pending
  try {
    Promise.resolve(bot.activateEntity(e)).then(() => { pending.done = true }, () => { pending.error = true; pending.done = true })
  } catch (_) { pending.error = true; pending.done = true }
}

module.exports = { ready, run }
