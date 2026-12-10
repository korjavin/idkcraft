'use strict'

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { fullBlock } = require('../block-shape')
const { cellOccupiedByMob } = require('./flat')
const { clearGoal, issueGoal } = require('./util')
const { done } = require('./bringbase')

const PICKUP_WINDOW_MS = 4000
const RETREAT_MS = 4000
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const AIR = new Set(['air', 'cave_air', 'void_air'])
const UNSAFE_FLOOR = new Set(['magma_block', 'cactus', 'cactus_flower', 'campfire', 'soul_campfire', 'powder_snow', 'ice', 'packed_ice', 'blue_ice', 'frosted_ice', 'slime_block', 'honey_block', 'soul_sand'])
const center = p => p.offset(0.5, 0, 0.5)
const horizontal = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
const grounded = (bot, p) => bot.entity.onGround === true && Math.abs(bot.entity.position.y - p.y) < 0.02

function footing(bot, p, launch, recipient) {
  const floor = bot.blockAt(p.offset(0, -1, 0))
  if (!Number.isSafeInteger(floor?.stateId) || !fullBlock(floor) || UNSAFE_FLOOR.has(floor.name) ||
      String(floor.getProperties?.()?.waterlogged) === 'true' ||
      !AIR.has(bot.blockAt(p)?.name) || !AIR.has(bot.blockAt(p.offset(0, 1, 0))?.name)) return null
  for (const [name, player] of Object.entries(bot.players || {})) {
    const e = player?.entity
    const q = e?.position
    if (!q || e === bot.entity || name === bot.username) continue
    if (p.equals(launch) && e.id === recipient.id) continue
    if (Math.abs(q.x - p.x - 0.5) < 0.8 && Math.abs(q.z - p.z - 0.5) < 0.8 &&
        q.y < p.y + 2 && q.y + 1.8 > p.y) return null
  }
  if (cellOccupiedByMob(bot, p.x, p.y, p.z) || cellOccupiedByMob(bot, p.x, p.y + 1, p.z)) return null
  return floor.stateId
}

function plan(bot, recipient) {
  const pos = bot.entity.position
  if (!grounded(bot, pos.floored()) || !Number.isInteger(recipient.id)) return null
  const origin = pos.floored()
  const support = footing(bot, origin, origin, recipient)
  if (support === null) return null
  for (const [dx, dz] of SIDES) {
    const first = origin.offset(dx, 0, dz), end = first.offset(dx, 0, dz)
    if (horizontal(center(first), recipient.position) <= horizontal(pos, recipient.position) ||
        horizontal(center(end), recipient.position) <= horizontal(center(first), recipient.position)) continue
    const cells = [origin, first, end]
    const floors = [support, footing(bot, first, origin, recipient), footing(bot, end, origin, recipient)]
    if (floors.some(state => state === null)) continue
    const firstSweep = []
    const dest = center(first)
    for (let x = Math.floor(Math.min(pos.x, dest.x) - 0.3); x <= Math.floor(Math.max(pos.x, dest.x) + 0.3); x++) {
      for (let z = Math.floor(Math.min(pos.z, dest.z) - 0.3); z <= Math.floor(Math.max(pos.z, dest.z) + 0.3); z++) {
        const p = new Vec3(x, origin.y, z)
        if (!p.equals(origin) && !p.equals(first)) firstSweep.push({ p, state: footing(bot, p, origin, recipient) })
      }
    }
    if (firstSweep.every(cell => cell.state !== null)) return { cells, floors, firstSweep, from: pos.clone(), recipient: recipient.id }
  }
  return null
}

function valid(bot, route, start = 0) {
  const origin = route.cells[0], recipient = { id: route.recipient }
  return route.cells.slice(start).every((p, i) => footing(bot, p, origin, recipient) === route.floors[i + start]) &&
    (start !== 0 || route.firstSweep.every(({ p, state }) => footing(bot, p, origin, recipient) === state))
}

function canToss(bot, ctx, order, route, recipient) {
  const [origin, first, end] = route.cells
  return stillOwns(ctx, order) && !bot.pathfinder.goal && grounded(bot, route.cells[0]) &&
    bot.entity.position.distanceTo(recipient.position) <= 2.5 &&
    horizontal(center(first), recipient.position) > horizontal(bot.entity.position, recipient.position) &&
    horizontal(center(end), recipient.position) > horizontal(center(first), recipient.position) &&
    origin.equals(bot.entity.position.floored()) && horizontal(bot.entity.position, route.from) <= 0.01 && valid(bot, route)
}

function stillOwns(ctx, order) {
  return ctx.bring === order && ctx.body?.owner === 'bring' && !order.shareSuspended && !ctx.paused && !ctx.lead && !ctx.comehome &&
    !ctx.gocastle && !ctx.breath && !ctx.retreat && !ctx.inShelter
}

function finish(bot, ctx, retreat, safe) {
  if (retreat.goal === bot.pathfinder.goal && retreat.goal) clearGoal(bot, ctx)
  if (!safe) bot.chat('I could not finish stepping away from the share')
  const outcome = safe ? 'clear' : 'blocked'
  console.log(`share retreat outcome=${outcome}`)
  done(bot, ctx, { ...retreat.evidence, retreat: outcome }, false)
}

function blocked(bot, ctx, retreat, now) {
  if (retreat.goal && retreat.goal === bot.pathfinder.goal) clearGoal(bot, ctx)
  retreat.goal = null
  retreat.blocked = true
  if (now >= retreat.holdUntil) finish(bot, ctx, retreat, false)
}

function tick(bot, ctx, order, now = Date.now()) {
  const retreat = order.shareRetreat
  if (!stillOwns(ctx, order)) return
  const { cells, next } = retreat
  const goal = bot.pathfinder.goal
  if (retreat.blocked || (goal && goal !== retreat.goal)) { blocked(bot, ctx, retreat, now); return }
  // Step completion is observed from the actual grounded body, never from
  // Baritone's path status alone.
  const pos = bot.entity.position
  const target = cells[next]
  if (!grounded(bot, cells[0]) || !valid(bot, retreat, retreat.arrived ? next : next - 1) ||
      ![cells[next - 1], target].some(cell => cell.equals(pos.floored())) ||
      (goal && !cellCenterline(pos, next === 1 ? retreat.from : center(cells[next - 1]), center(target), cells[next - 1].x === target.x))) {
    blocked(bot, ctx, retreat, now)
    return
  }
  if (retreat.arrived && !target.equals(pos.floored())) { blocked(bot, ctx, retreat, now); return }
  if (target.equals(pos.floored()) && horizontal(pos, center(target)) <= 0.19) {
    if (goal) clearGoal(bot, ctx)
    retreat.goal = null
    if (next === cells.length - 1) {
      retreat.arrived = true
      if (now >= retreat.holdUntil) finish(bot, ctx, retreat, true)
      return
    }
    retreat.next++
  }
  if (now >= retreat.moveUntil) { blocked(bot, ctx, retreat, now); return }
  if (retreat.goal) {
    if (!goal) blocked(bot, ctx, retreat, now)
    return
  }
  const p = cells[retreat.next]
  retreat.goal = new goals.GoalBlock(p.x, p.y, p.z)
  retreat.goal.shareRetreat = true
  require('../body').claimBody(bot, ctx, 'bring', { noEditWalk: true })
  issueGoal(bot, ctx, retreat.goal, `share-retreat:${retreat.next}`, false)
}

function cellCenterline(pos, from, to, alongZ) {
  const across = alongZ ? 'x' : 'z'
  return pos[across] >= Math.min(from[across], to[across]) - 0.2 && pos[across] <= Math.max(from[across], to[across]) + 0.2
}

function start(bot, ctx, order, route, evidence, now = Date.now()) {
  order.phase = 'share-retreat'
  order.shareRetreat = { ...route, evidence, next: 1, goal: null, holdUntil: now + PICKUP_WINDOW_MS, moveUntil: now + RETREAT_MS }
  tick(bot, ctx, order, now)
}

function pause(bot, ctx) {
  const order = ctx.bring
  if (process.env.BOT_BODY !== 'baritone' || order?.kind !== 'share') return
  order.shareSuspended = true
  const goal = bot.pathfinder.goal
  if (goal && (goal === order.shareRetreat?.goal || goal === order.shareApproach)) clearGoal(bot, ctx)
}

function busy(ctx) {
  const order = ctx?.bring
  return process.env.BOT_BODY === 'baritone' && order?.kind === 'share' && (order.tossInFlight || order.shareRetreat)
}

module.exports = { plan, canToss, start, tick, pause, busy }
