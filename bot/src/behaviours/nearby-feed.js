'use strict'

const { foods, breedingFoods } = require('../animal-food')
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
  const pack = new Map()
  for (const i of bot.inventory?.items?.() || []) pack.set(i.name, (pack.get(i.name) || 0) + i.count)
  if (!pack.size) return
  const me = bot.entity.position
  const peers = roster().filter(name => name !== bot.username && bot.players?.[name]?.entity?.position?.distanceTo)
  const candidates = []
  for (const e of Object.values(bot.entities || {})) {
    if (!Number.isInteger(e?.id) || ctx.fedUntil?.get(e.id) > now || !nearby(bot, ctx, e)) continue
    if (e.name === 'sheep' && now - ctx.farmFedAt < FEED_COOLDOWN_MS) continue
    const food = foods(e).filter(name => pack.get(name) > 0)
    if (!food.length) continue
    const breed = breedingFoods(e).filter(name => pack.get(name) > 0)
    candidates.push({ id: e.id, name: e.name, food, breed, pos: e.position, distance: me.distanceTo(e.position),
      priority: e.baby ? 2 : e.tamed === false ? 1 : 0 })
  }
  candidates.sort((a, b) => a.priority - b.priority || a.distance - b.distance || a.id - b.id)
  const owns = pos => !peers.some(name => {
    const d = bot.players[name].entity.position.distanceTo(pos)
    return d < me.distanceTo(pos) || (d === me.distanceTo(pos) && name < bot.username)
  })
  const pairs = candidates.filter(a => a.breed.length).slice(0, 32)
  const shared = new Set()
  for (const a of pairs) {
    for (const b of pairs) {
      if (a.id === b.id || a.name !== b.name || a.pos.distanceTo(b.pos) > 6) continue
      const other = b.breed.find(food => food !== a.breed[0] || pack.get(food) >= 2)
      if (!other) continue
      if (!owns(a.pos.plus(b.pos).scaled(0.5))) {
        shared.add(a.id)
        shared.add(b.id)
        continue
      }
      return { name: a.name, ids: [a.id, b.id], food: [a.breed[0], other], start: now, fed: 0 }
    }
  }
  const one = candidates.find(a => !shared.has(a.id) && owns(a.pos))
  if (one) return { name: one.name, ids: [one.id], food: [one.food[0]], start: now, fed: 0 }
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
