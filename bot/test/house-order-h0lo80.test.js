'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const task = require('../src/task')
const castle = require('../src/behaviours/castle')
const build = require('../src/behaviours/build')
const { BEHAVIOURS } = require('../src/behaviours')
const { stepFailed } = require('../src/step')
const { setup, names, key } = require('./fixtures/fleet-castle')

const HALF_HOUR = 30 * 60 * 1000
const TICK = 10000

function ordered(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.method(console, 'log', () => {})
  const fixture = setup(t)
  const client = fixture.client(names[0])
  const { bot, ctx, say } = client
  bot.health = bot.food = 20
  bot.entity.onGround = true
  bot.inventory.items = () => [client.item, ...['crafting_table', 'oak_door', 'diamond_pickaxe', 'diamond_sword', 'oak_planks'].map(name => ({ name, count: 64 }))]
  say('build castle 80')
  say('build here')
  assert.equal(ctx.home.ownerRequestedBuild, true, 'the real order accepted the designated house')
  t.mock.method(castle, 'menuFact', () => 'clear')
  t.mock.method(BEHAVIOURS, 'build', () => {})
  t.mock.method(BEHAVIOURS, 'castle', () => {})
  function advance(ms) {
    for (let elapsed = 0; elapsed < ms; elapsed += TICK) {
      t.mock.timers.tick(Math.min(TICK, ms - elapsed))
      task.taskTick(bot, ctx)
    }
  }
  return { ...client, fixture, advance }
}

test('stop cancels the explicit house order through memory restore', t => {
  const { ctx, fixture, say } = ordered(t)
  const house = ctx.home
  say('stop')
  assert.equal(ctx.home, house)
  assert.equal(ctx.home.ownerRequestedBuild, undefined)
  assert.equal(ctx.home.ownerBuildRetryAt, undefined)
  const restored = fixture.client(names[0])
  restored.restore()
  assert.equal(restored.ctx.home.ownerRequestedBuild, undefined)
  assert.equal(task.taskKind(restored.ctx), 'castle')
})

test('an unread house that keeps failing yields once, then retries', async t => {
  const { bot, ctx, ticker, advance } = ordered(t)
  await ticker.tick()
  bot.unloaded = true
  const house = ctx.home
  const project = ctx.castle
  for (let i = 0; i < 3; i++) {
    stepFailed(ctx, 'no-safe-route')
    advance(HALF_HOUR / 3 - (i === 2 ? TICK : 0))
  }
  assert.equal(task.applyCommit(bot, ctx, 'house', 'build', 'build', Date.now()), true)
  ctx.taskPlanStep = 'build'
  advance(TICK)
  assert.equal(ctx.home, house)
  assert.equal(ctx.castle, project)
  assert.equal(ctx.home.ownerRequestedBuild, undefined)
  assert.ok(ctx.home.ownerBuildRetryAt > Date.now())
  assert.equal(ctx.goal, null, 'the previous goal cannot publish a late answer')
  assert.equal(ctx.taskPlanStep, null, 'the previous plan cannot pin the house')
  assert.equal(task.taskKind(ctx), 'castle')
  assert.equal(bot.chats.filter(line => line.includes('retry the house')).length, 1)
  advance(60000)
  assert.equal(bot.chats.filter(line => line.includes('retry the house')).length, 1)
  bot.unloaded = false
  assert.equal((await ticker.tick()).decision?.action, 'castle')
  advance(ctx.home.ownerBuildRetryAt - Date.now())
  assert.equal(ctx.home.ownerBuildRetryAt, undefined)
  assert.equal(ctx.home.ownerRequestedBuild, true)
  assert.equal(task.taskKind(ctx), 'house')
  assert.equal((await ticker.tick()).decision?.action, 'build')
})

test('a late placed house cell resets the bound and an in-flight batch finishes before yield', async t => {
  const { ctx, fixture, ticker, advance } = ordered(t)
  await ticker.tick()
  advance(HALF_HOUR - TICK)
  const { site } = ctx.home
  const cell = build.blueprintFor(ctx.home).find(p => p.kind === 'planks' && p.dy >= 0)
  ctx.task.houseCache.at = Date.now() // the cell lands after the most recent gauge read
  fixture.blocks.set(key({ x: site.x + cell.dx, y: site.y + cell.dy, z: site.z + cell.dz }), 'oak_planks')
  advance(TICK)
  assert.equal(ctx.home.ownerRequestedBuild, true, 'the deadline rechecks the just-placed cell')
  ctx.buildCellsInFlight = true
  advance(HALF_HOUR)
  assert.equal(ctx.home.ownerRequestedBuild, true, 'active placement keeps its lease')
  ctx.buildCellsInFlight = false
  advance(TICK)
  assert.equal(task.taskKind(ctx), 'castle')
})

test('the ordinary watchdog round cap leaves an explicit house order to its bounded yield', async t => {
  const { bot, ctx, ticker, advance } = ordered(t)
  await ticker.tick()
  ctx.task.house.wd = { rounds: task.goalMaxRounds() - 1 }
  assert.equal(task.applyCommit(bot, ctx, 'house', 'build', 'build', Date.now()), true)
  task.commitFinished(bot, ctx, 'failed:no-safe-route')
  assert.equal(ctx.home.ownerRequestedBuild, true)
  assert.equal(ctx.home.taskPark, undefined)
  advance(HALF_HOUR)
  assert.equal(task.taskKind(ctx), 'castle')
})

test('safety and explicit errands pause the order, and a parked castle cannot receive a yield', async t => {
  const { ctx, ticker, advance } = ordered(t)
  await ticker.tick()
  ctx.inShelter = true
  advance(HALF_HOUR)
  assert.equal(ctx.home.ownerRequestedBuild, true)
  ctx.inShelter = false
  ctx.llmOrder = { explicit: true }
  advance(HALF_HOUR)
  assert.equal(ctx.home.ownerRequestedBuild, true)
  ctx.llmOrder = null
  ctx.castle.parked = true
  advance(HALF_HOUR)
  assert.equal(ctx.home.ownerRequestedBuild, true)
  ctx.castle.parked = false
  advance(TICK)
  assert.equal(task.taskKind(ctx), 'castle')
})

test('a saved house retry keeps the deadline across restart and resumes at expiry', async t => {
  const { ctx, fixture, ticker, advance } = ordered(t)
  await ticker.tick()
  advance(HALF_HOUR)
  const retryAt = ctx.home.ownerBuildRetryAt
  assert.ok(retryAt > Date.now())
  const restored = fixture.client(names[0])
  restored.restore()
  restored.ticker.work('resume')
  task.taskTick(restored.bot, restored.ctx)
  assert.equal(task.taskKind(restored.ctx), 'castle')
  assert.equal(restored.ctx.home.ownerBuildRetryAt, retryAt)
  t.mock.timers.tick(retryAt - Date.now())
  task.taskTick(restored.bot, restored.ctx)
  assert.equal(restored.ctx.home.ownerBuildRetryAt, undefined)
  assert.equal(restored.ctx.home.ownerRequestedBuild, true)
  assert.equal(task.taskKind(restored.ctx), 'house')
})

for (const replacement of ['stop', 'castle', 'farm']) {
  test(`a saved house retry is cancelled by ${replacement}`, async t => {
    const { ctx, fixture, ticker, advance } = ordered(t)
    await ticker.tick()
    advance(HALF_HOUR)
    const retryAt = ctx.home.ownerBuildRetryAt
    assert.ok(retryAt > Date.now())
    const restored = fixture.client(names[0])
    restored.restore()
    assert.equal(restored.ctx.home.ownerBuildRetryAt, retryAt)
    assert.equal(restored.ctx.home.ownerRequestedBuild, undefined)
    assert.equal(restored.ctx.hutHome.ownerBuildRetryAt, undefined)
    if (replacement === 'stop') restored.say('stop')
    else restored.ticker.work(replacement)
    const again = fixture.client(names[0])
    again.restore()
    assert.equal(again.ctx.home.ownerBuildRetryAt, undefined)
    assert.equal(again.ctx.home.ownerRequestedBuild, undefined)
  })
}
