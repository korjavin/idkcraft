'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { BaritoneBot } = require('../src/bridge')
const { FakeTransport } = require('../src/bridge/transport')
const { createTicker } = require('../src/index')
const { stepDone } = require('../src/step')
const food = require('../src/behaviours/food-recovery')

async function world(t) {
  const prev = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    if (prev === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prev
  })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const transport = new FakeTransport({ health: 13, food: 10 })
  const bot = new BaritoneBot(transport, { Vec3, registry: require('minecraft-data')('26.1.2') })
  await bot.start({ pollMs: 0 })
  const ticker = createTicker({ bot, brain: { decide: async state => ({ action: state.hostile ? 'fight' : 'idle', source: 'stub' }) }, autonomous: true })
  t.after(async () => { ticker.destroy(); await bot.stop() })
  const ctx = bot._tickerCtx
  ctx.work = true
  ctx.adoptDone = true
  const near = bot.entity.position.offset(12, 0, 0)
  const far = bot.entity.position.offset(24, 0, 0)
  ctx.chests = [near, far]
  return { bot, ctx, ticker, near, far, advance: ms => { now += ms } }
}

it('combat then flee replace a repeated walk with a different chest on the next work tick', async t => {
  const { bot, ctx, ticker, near, far } = await world(t)
  for (const [name, action] of [['zombie', 'fight'], ['creeper', 'flee']]) {
    bot.entities = {}
    assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
    assert.equal(bot.pathfinder.goal.x, near.x)
    bot.entities = { 7: { id: 7, name, type: 'mob', position: bot.entity.position.offset(3, 0, 0), height: 1.8 } }
    assert.equal((await ticker.tick()).decision.action, action)
    assert.equal(ctx.foodRecovery.valid, false)
  }
  bot.entities = {}
  assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
  assert.equal(bot.pathfinder.goal.x, far.x)
  assert.ok(!ctx.foodRecoveryFails && !ctx.foodRecoveryRetryAt && !near.failAt)
})

it('a castle corner 32 blocks away does not interrupt work just outside the gate', async t => {
  const { bot, ctx, ticker, near } = await world(t)
  bot.health = 13.5
  bot.food = 15
  const p = bot.entity.position
  ctx.home = require('../src/residence').castleHome({
    site: p.offset(-17, 0, -28), rot: 2, blueprintVersion: 3,
  })
  ctx.castle = { ...ctx.home.castle, phase: 'complete' }
  assert.ok(p.distanceTo(ctx.home.door) < 10)
  for (const id of [14, 15]) {
    bot.entities[id] = { id, name: 'zombie', type: 'mob', position: p.offset(0, 0, id), height: 1.8 }
  }
  assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
  assert.equal(bot.pathfinder.goal.x, near.x)
  bot.entity.position = p.offset(0, 0, 40)
  for (const id of [14, 15]) bot.entities[id].position = bot.entity.position.offset(0, 0, id)
  assert.equal((await ticker.tick()).decision.action, 'gohome')
})

it('a wounded bot still retreats from one hostile near the castle gate', async t => {
  const { bot, ctx, ticker } = await world(t)
  bot.health = 8
  bot.food = 15
  const p = bot.entity.position
  ctx.castle = { site: p.offset(-17, 0, -28), rot: 2, blueprintVersion: 3, phase: 'complete' }
  ctx.home = require('../src/residence').castleHome(ctx.castle)
  bot.entities[14] = { id: 14, name: 'skeleton', type: 'mob', position: p.offset(0, 0, 14), height: 1.8 }
  assert.equal((await ticker.tick()).decision.action, 'gohome')
})

it('two hostile daytime returns divert the food walk without a stock strike', async t => {
  const { bot, ctx, ticker, near, far, advance } = await world(t)
  bot.health = 13.5
  bot.food = 15
  ctx.home = { built: true, site: bot.entity.position.offset(-40, 0, 0) }
  for (let i = 0; i < 2; i++) {
    assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
    assert.equal(bot.pathfinder.goal.x, near.x)
    // Baritone mob snapshots (src/bridge/entities.js), beyond immediate combat.
    for (const id of [14, 15]) {
      bot.entities[id] = { id, name: 'zombie', type: 'mob', position: bot.entity.position.offset(0, 0, id), height: 1.8 }
    }
    assert.equal((await ticker.tick()).decision.action, 'gohome')
    bot.entities = {}
    advance(i === 0 ? 66000 : 40000)
    stepDone(ctx)
  }
  assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
  assert.equal(bot.pathfinder.goal.x, far.x)
  assert.ok(!ctx.foodRecoveryFails && !ctx.foodRecoveryRetryAt && !near.failAt)
})

it('early dusk sends the bot home without counting an interrupted food walk', async t => {
  const { bot, ctx, ticker, near } = await world(t)
  ctx.home = { built: true, site: bot.entity.position.offset(-120, 0, 0) }
  assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
  assert.equal(bot.pathfinder.goal.x, near.x)
  bot.time.timeOfDay = 10800
  assert.equal((await ticker.tick()).decision.action, 'gohome')
  assert.equal(ctx.foodRecovery.valid, false)
  assert.ok(!ctx.foodChestDanger?.size)
})

it('a contested sole chest yields to a hunt without marking all chests dry', async t => {
  const { bot, ctx, ticker, near } = await world(t)
  ctx.chests = [near]
  for (let i = 0; i < 2; i++) {
    ctx.lastGoalKey = ''
    await ticker.tick()
    food.invalidate(ctx, true, bot.pathfinder.goal)
  }
  const position = bot.entity.position.offset(-8, 0, 0)
  bot.entities = { 8: { id: 8, name: 'cow', type: 'mob', position, height: 1.4 } }
  await ticker.tick()
  assert.equal(bot.pathfinder.goal.x, position.x)
  assert.equal(ctx.foodChestDryUntil, undefined)
})

it('only repeated hostile interruptions of a live owned walk count, with bounded expiry', async t => {
  const { bot, ctx, ticker, near, advance } = await world(t)
  ctx.chests = [near]
  await ticker.tick()
  const available = () => food.available(bot, ctx, { time: 'day', health: bot.health, food: bot.food })
  function interrupt(kind) {
    ctx.lastGoalKey = ''
    food.run(bot, ctx)
    const goal = bot.pathfinder.goal
    assert.equal(goal.x, near.x)
    food.invalidate(ctx, true, kind === 'foreign' ? { ...goal } : kind === 'breath' ? null : goal)
    food.invalidate(ctx, true, goal) // more danger ticks in the same encounter
  }
  interrupt('hostile')
  interrupt('breath')
  interrupt('foreign')
  assert.ok(available())
  advance(61000)
  interrupt('hostile')
  assert.ok(available())
  interrupt('hostile')
  assert.equal(available(), false)
  assert.equal(food.needed(bot, ctx, { time: 'day', health: bot.health, food: bot.food }), false)
  bot.food = 4
  assert.ok(available())
  bot.food = 10
  bot.health = 5
  assert.ok(available())
  bot.health = 13
  process.env.BOT_BODY = 'mineflayer'
  assert.ok(food.normalFoodChest(bot, ctx))
  process.env.BOT_BODY = 'baritone'
  bot.entity.position = near.offset(1, 0, 0)
  assert.equal(available(), false)
  // BaritoneBot.blockAt and canSeeBlock (src/bridge/index.js) expose visible containers.
  t.mock.method(bot, 'blockAt', () => ({ name: 'chest', position: near }))
  t.mock.method(bot, 'canSeeBlock', () => true)
  assert.ok(available())
  bot.entity.position = near.offset(-12, 0, 0)
  assert.equal(available(), false)
  advance(61000)
  assert.ok(available())
})

it('critical recovery bypasses a chest with a creeper just beyond it before aggro', async t => {
  const { bot, ctx, ticker, near, far } = await world(t)
  bot.health = 4.85
  bot.food = 17
  ctx.chests[1] = far.offset(-24, 0, 24)
  bot.entities = { 7: { id: 7, name: 'creeper', type: 'mob', position: near.offset(6, 0, -4), height: 1.8 } }
  assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
  assert.equal(bot.pathfinder.goal.z, ctx.chests[1].z)
  assert.ok(!ctx.foodChestDryUntil && !near.failAt)
})

it('an expired dry chest tour uses the prey that reopened recovery', async t => {
  const { bot, ctx, ticker } = await world(t)
  bot.health = 10
  bot.food = 15
  ctx.foodEpisodeAt = Date.now() - food.EPISODE_MS - 1
  ctx.foodDryChests = { '9,64,9': Date.now() }
  const position = bot.entity.position.offset(-8, 0, 0)
  bot.entities = { 8: { id: 8, name: 'cow', type: 'mob', position, height: 1.4 } }
  await ticker.tick()
  assert.equal(bot.pathfinder.goal.x, position.x)
  assert.equal(ctx.foodChestDryUntil, undefined)
})

it('critical recovery diverts repeated walks but keeps the only food route (jxl1)', async t => {
  const { bot, ctx, ticker, near, far, advance } = await world(t)
  bot.health = 4
  bot.food = 8
  for (let i = 0; i < 2; i++) {
    ctx.lastGoalKey = ''
    await ticker.tick()
    assert.equal(bot.pathfinder.goal.x, near.x)
    food.invalidate(ctx, true, bot.pathfinder.goal, ctx.lastGoalKey, true)
    advance(53000)
  }
  ctx.lastGoalKey = ''
  await ticker.tick()
  assert.equal(bot.pathfinder.goal.x, far.x)
  ctx.chests = [near]
  await ticker.tick()
  assert.equal(bot.pathfinder.goal.x, near.x)
})
