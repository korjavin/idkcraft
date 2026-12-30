'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { idleRunGuard, IDLE_RUN_MS } = require('../src/step')

function rig() {
  const bot = { entity: { position: { x: 0, y: 64, z: 0 } }, pathfinder: { goal: null, isMoving: () => false } }
  const ctx = { work: true, step: 'explore', stepStatus: 'running' }
  return { bot, ctx }
}

test('a goalless motionless running step fails no-target after IDLE_RUN_MS', () => {
  const { bot, ctx } = rig()
  assert.equal(idleRunGuard(bot, ctx, 0), false)
  assert.equal(idleRunGuard(bot, ctx, IDLE_RUN_MS - 1), false)
  assert.equal(idleRunGuard(bot, ctx, IDLE_RUN_MS), true)
  assert.equal(ctx.stepStatus, 'failed:no-target')
})

test('a goal, motion, an own wait reason or an exempt step keep the step running', () => {
  for (const tweak of [
    (b) => { b.bot.pathfinder.goal = {} },
    (b) => { b.ctx.idleWhy = 'furnace' },
    (b) => { b.ctx.step = 'rest' },
    (b, t) => { b.bot.entity.position = { x: t / 1000, y: 64, z: 0 } }
  ]) {
    const b = rig()
    for (let t = 0; t <= IDLE_RUN_MS * 2; t += 1000) { tweak(b, t); idleRunGuard(b.bot, b.ctx, t) }
    assert.equal(b.ctx.stepStatus, 'running')
  }
})

test('h0lo.79: standing in a reached goal yields on the next tick; an unreached goal does not', () => {
  const { bot, ctx } = rig()
  let cleared = false
  bot.pathfinder.goal = { isEnd: (p) => p.x === 0 && p.z === 0 }
  bot.pathfinder.setGoal = (g) => { if (g == null) cleared = true; bot.pathfinder.goal = g }
  assert.equal(idleRunGuard(bot, ctx, 0), false) // arrival tick: the behaviour acts
  assert.equal(idleRunGuard(bot, ctx, 1000), false) // async arrival op floor
  ctx.stockpileInFlight = true
  assert.equal(idleRunGuard(bot, ctx, 3000), false)
  ctx.stockpileInFlight = false
  assert.equal(idleRunGuard(bot, ctx, 3000), true)
  assert.equal(ctx.stepStatus, 'failed:goal-reached-idle')
  assert.equal(cleared, true)
  // farm repro: one op per tick from a reached stance (busy, inventory or a near block change) holds
  const f = rig()
  f.ctx.step = 'farm'
  f.ctx.farm = { busy: true }
  f.bot.pathfinder.goal = { isEnd: () => true }
  f.bot.pathfinder.setGoal = () => {}
  const items = []
  f.bot.inventory = { items: () => items }
  const handlers = []
  f.bot.on = (ev, h) => { if (ev === 'blockUpdate') handlers.push(h) }
  for (let t = 0; t <= 12000; t += 1000) {
    f.ctx.farm.busy = t % 2000 === 0
    if (t % 4000 === 1000) items.push({ type: 1, count: 1 })
    else handlers.forEach((h) => h(null, { position: { x: 1, y: 64, z: 0 } }))
    idleRunGuard(f.bot, f.ctx, t)
  }
  assert.equal(f.ctx.stepStatus, 'running')
  const b = rig()
  b.bot.pathfinder.goal = { isEnd: () => false }
  for (let t = 0; t < IDLE_RUN_MS; t += 1000) idleRunGuard(b.bot, b.ctx, t)
  assert.equal(b.ctx.stepStatus, 'running')
  const w = rig()
  w.bot.pathfinder.goal = { isEnd: () => true }
  w.bot.targetDigBlock = { name: 'stone' } // a reasoned wait in the goal keeps it
  for (let t = 0; t < 5000; t += 1000) idleRunGuard(w.bot, w.ctx, t)
  assert.equal(w.ctx.stepStatus, 'running')
})

test('fleet prep releases only a stale unowned reached route without dropping the project', () => {
  for (const hold of ['none', 'moving', 'flight', 'owned', 'key', 'complete', 'unreached', 'entity']) {
    const { bot, ctx } = rig()
    ctx.step = 'castle'
    ctx.castle = { phase: hold === 'complete' ? 'complete' : 'prep', fleetProject: true }
    ctx.idleWhy = 'fleet-prep-wait'
    const goal = { isEnd: () => hold !== 'unreached', entity: hold === 'entity' }
    bot.pathfinder.goal = goal
    bot.pathfinder.setGoal = g => { bot.pathfinder.goal = g }
    bot.pathfinder.isMoving = () => hold === 'moving'
    if (hold === 'owned') ctx.castleGoal = goal
    if (hold === 'key') ctx.lastGoalKey = 'walk'
    if (hold === 'flight') ctx.digInFlight = true
    for (const now of [0, IDLE_RUN_MS - 1]) {
      idleRunGuard(bot, ctx, now)
      assert.equal(bot.pathfinder.goal, goal)
    }
    idleRunGuard(bot, ctx, IDLE_RUN_MS)
    assert.equal(bot.pathfinder.goal, hold === 'none' ? null : goal, hold)
    assert.equal(ctx.stepStatus, 'running')
  }
})
