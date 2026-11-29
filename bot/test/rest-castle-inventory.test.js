'use strict'

// Castle inventory pass: a castle home reads every chest in its box while
// resting, so stored items become known stock.

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const residence = require('../src/residence')
const rest = require('../src/behaviours/rest')

it('a castle home walks to an unread castle chest, opens it and remembers its contents', async () => {
  const home = residence.castleHome({ site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 })
  const chest = new Vec3(18, 64, 18)
  const bot = {
    entity: { position: new Vec3(5, 64, 5) },
    registry: { blocksByName: { chest: { id: 1 } } },
    findBlocks: () => [chest],
    blockAt: (p) => ({ name: p.x === 18 && p.y === 64 && p.z === 18 ? 'chest' : 'air', position: p }),
    pathfinder: { setGoal: () => {}, isMoving: () => true },
    openChest: async () => ({ containerItems: () => [{ name: 'white_wool', count: 20 }], close: async () => {} }),
  }
  const ctx = { home, lastGoalKey: null }
  rest(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'rest-inventory:18,64,18')
  bot.entity.position = new Vec3(17, 64, 17)
  rest(bot, ctx, null, {})
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(ctx.chests[0].contents.white_wool, 20)
  rest(bot, ctx, null, {})
  assert.notEqual(ctx.lastGoalKey, 'rest-inventory:18,64,18', 'read: the pass moves on')
})

const STALE_MS = 30 * 60 * 1000
const settle = () => new Promise((resolve) => setImmediate(resolve))

function rememberedWorld(t, body = 'baritone') {
  const envBody = process.env.BOT_BODY
  process.env.BOT_BODY = body
  t.after(() => {
    if (envBody === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = envBody
  })
  let now = 4 * STALE_MS
  t.mock.method(Date, 'now', () => now)
  const opened = []
  const goals = []
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    findBlocks: t.mock.fn(() => []),
    blockAt: (position) => ({ name: 'chest', position }),
    pathfinder: {
      goal: null,
      movements: { canDig: true },
      setGoal(goal) {
        this.goal = goal
        goals.push({ goal, canDig: this.movements.canDig })
      },
      isMoving() { return this.goal !== null },
    },
    async openChest({ position }) {
      opened.push(position.x)
      return { containerItems: () => [{ name: 'bread', count: 8 }], close: async () => {} }
    },
  }
  const chest = (x, props) => ({ x, y: 64, z: 0, at: now - STALE_MS - 1, ...props })
  const ctx = { work: true, step: 'rest', stepGen: 1, chests: [] }
  return { bot, ctx, chest, opened, goals, advance: (ms) => { now += ms } }
}

it('V2 reads the nearest stale chest without scanning or withdrawing, then respects cooldown', async (t) => {
  const { bot, ctx, chest, opened, goals } = rememberedWorld(t)
  const fresh = chest(1, { at: Date.now() })
  const failed = chest(2, { failAt: Date.now() })
  const stale = chest(3)
  const next = chest(8)
  const far = chest(34)
  ctx.chests = [next, far, fresh, failed, stale]

  rest(bot, ctx, null, {})
  await settle()
  assert.deepEqual(opened, [3])
  assert.deepEqual(stale.contents, { bread: 8 })
  assert.equal(stale.at, Date.now())
  // The container does not provide withdraw or deposit. Only the read is used.
  rest(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'rest-inventory:8,64,0')
  assert.equal(goals[0].canDig, false, 'an optional inventory walk uses the no-dig policy')
  assert.equal(bot.pathfinder.movements.canDig, true, 'the walk does not lend its flags to other work')
  assert.equal(bot.findBlocks.mock.callCount(), 0)
})

it('bounds a moving but stalled optional walk and tries the next chest', async (t) => {
  const { bot, ctx, chest, goals, advance } = rememberedWorld(t)
  const first = chest(8)
  ctx.chests = [first, chest(14)]
  rest(bot, ctx, null, {})
  const firstGoal = bot.pathfinder.goal
  advance(10000)
  rest(bot, ctx, null, {})
  assert.equal(bot.pathfinder.goal, firstGoal)
  assert.equal(goals.length, 1)

  advance(21000)
  rest(bot, ctx, null, {})
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(first.failAt, Date.now())
  rest(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'rest-inventory:14,64,0')
})

it('does not reissue a refresh walk whose goal was cleared by the path watchdog', (t) => {
  const { bot, ctx, chest, goals } = rememberedWorld(t)
  const first = chest(8)
  ctx.chests = [first]
  rest(bot, ctx, null, {})
  bot.pathfinder.setGoal(null)
  ctx.lastPathStatus = 'noPath'
  rest(bot, ctx, null, {})
  assert.equal(first.failAt, Date.now())
  rest(bot, ctx, null, {})
  assert.equal(goals.filter(({ goal }) => goal !== null).length, 1)
})

it('an order can replace the optional chest goal without a later cancellation clearing it', (t) => {
  const { bot, ctx, chest } = rememberedWorld(t)
  ctx.chests = [chest(8)]
  rest(bot, ctx, null, {})
  ctx.orderAside = { x: 4, y: 64, z: 0, until: Date.now() + 10000 }
  rest(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'aside:4,0')
  assert.equal(ctx.restPeekWalk, null)
  const aside = bot.pathfinder.goal
  rest.cancelInventoryWalk(bot, ctx)
  assert.equal(bot.pathfinder.goal, aside)
})

it('late rest chest reads leave the next step and its goal alone', async (t) => {
  const { bot, ctx, chest } = rememberedWorld(t)
  const stale = chest(2)
  ctx.chests = [stale]
  const { promise, resolve } = Promise.withResolvers()
  t.mock.method(bot, 'openChest', () => promise)
  const close = t.mock.fn(async () => {})
  rest(bot, ctx, null, {})
  assert.equal(ctx.restPeekInFlight, true)

  ctx.step = 'craft'
  ctx.stepGen += 1
  ctx.lastGoalKey = 'craft-table:4,64,0'
  resolve({ containerItems: () => [{ name: 'bread', count: 8 }], close })
  await settle()
  assert.equal(ctx.restPeekInFlight, false)
  assert.equal(ctx.lastGoalKey, 'craft-table:4,64,0')
  assert.equal(stale.contents, undefined)
  assert.equal(close.mock.callCount(), 1)
})

it('V1 ordinary rest keeps the existing discovery boundary', async (t) => {
  const { bot, ctx, chest, opened, goals } = rememberedWorld(t, 'mineflayer')
  ctx.chests = [chest(2)]
  rest(bot, ctx, null, {})
  await settle()
  assert.deepEqual(opened, [])
  assert.deepEqual(goals, [])
})
