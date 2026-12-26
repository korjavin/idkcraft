'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const registry = require('prismarine-registry')('26.1.2')
const { createTicker } = require('../src/index')
const { stubBrain } = require('../src/brain')
const { stepDone } = require('../src/step')
const feed = require('../src/behaviours/nearby-feed')
process.env.BOT_BODY = 'baritone'

function fixture(pack = { carrot: 1, potato: 1 }) {
  const uses = []
  const bot = {
    registry, username: 'Worker', health: 20, food: 20, time: { timeOfDay: 500 }, entities: {}, players: {},
    game: { dimension: 'overworld' }, entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
    pathfinder: { setGoal(g) { this.goal = g }, isMoving: () => false, stop() {}, movements: { canDig: true } },
    inventory: {
      items: () => Object.entries(pack).filter(([,n]) => n).map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id })),
      emptySlotCount: () => 10,
    },
    setControlState() {}, clearControlStates() {}, chat() {}, on() {}, once() {}, removeListener() {},
    findBlocks: () => [],
    blockAt(p) {
      const name = p.y === 63 ? 'grass_block' : 'air'
      return { position: p.floored(), name, type: registry.blocksByName[name].id, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    async equip(i) { this.heldItem = i },
    async activateEntity(e) { uses.push([e.id, this.heldItem.name]); pack[this.heldItem.name]-- },
    attack() { assert.fail('must never strike the animal') }
  }
  bot.world = { getBlock: p => bot.blockAt(p) }
  const add = (id, x, name = 'pig', extra = {}) => { bot.entities[id] = { id, name, position: new Vec3(x, 64, 0.5), ...extra } }
  const ctx = { step: 'farm', work: true, body: { owner: 'work' }, stepPick: {} }
  const start = () => { ctx.stepPick.feed = feed.ready(bot, ctx, Date.now()) }
  const tick = async () => { feed.run(bot, ctx); await new Promise(resolve => setImmediate(resolve)) }
  return { bot, ctx, add, uses, tick, start }
}

test('a free daytime tick selects a pig pair and confirms different vegetables for distinct adults', async t => {
  const { bot, add, uses } = fixture()
  add(1, 0.9, 'pig', { baby: true })
  add(2, 1.5)
  add(3, 2.5)
  const ticker = createTicker({ bot, brain: stubBrain, autonomous: true })
  t.after(() => ticker.destroy())
  ticker.work()
  const ctx = bot._tickerCtx
  Object.assign(ctx, { adoptDone: true, step: 'explore', movements: bot.pathfinder.movements })
  stepDone(ctx)
  assert.equal((await ticker.tick()).decision.action, 'farm')
  assert.equal(ctx.stepPick.why, 'nearby-feed')
  for (let i = 0; i < 10 && ctx.stepStatus !== 'done'; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(uses, [[2, 'carrot'], [3, 'potato']])
  assert.equal(ctx.stepPick.feed.fed, 2)
  assert.equal(ctx.stepStatus, 'done')
})

test('one visible pig gets one beetroot and cools down only after confirmed consumption', async () => {
  const { bot, ctx, add, uses, tick, start } = fixture({ beetroot: 2 })
  add(4, 1)
  start()
  await tick()
  await tick()
  assert.equal(ctx.stepPick.feed.fed, 0)
  await tick()
  assert.equal(ctx.stepPick.feed.fed, 1)
  assert.deepEqual(uses, [[4, 'beetroot']])
  assert.equal(feed.ready(bot, ctx, Date.now()), undefined)
  assert.deepEqual(feed.ready(bot, ctx, Date.now() + 400000)?.ids, [4])
})

test('prioritizes tamed pairs and breeding foods ahead of closer growth and healing targets', async () => {
  const { bot, ctx, add, start, uses, tick } = fixture({ wheat: 12, golden_carrot: 1, golden_apple: 1 })
  add(1, 0.9, 'horse', { tamed: false })
  add(2, 1.3, 'donkey', { baby: true, tamed: true })
  add(3, 1.5, 'horse', { tamed: true })
  add(4, 2.4, 'horse', { tamed: true })
  start()
  for (let i = 0; i < 6; i++) await tick()
  assert.deepEqual(uses, [[3, 'golden_carrot'], [4, 'golden_apple']])
  assert.equal(ctx.stepPick.feed.fed, 2)
  assert.equal(feed.ready(bot, ctx, Date.now())?.ids.length, 1)
})

test('an interaction with no consumption backs off and cannot credit a second animal', async () => {
  const { bot, add, start, tick, ctx } = fixture({ cod: 3 })
  add(1, 1, 'cat', { tamed: true })
  add(2, 2, 'cat', { tamed: true })
  const interactions = []
  bot.activateEntity = async e => { interactions.push(e.id) }
  start()
  for (let i = 0; i < 7; i++) await tick()
  assert.equal(ctx.stepPick.feed.fed, 0)
  assert.deepEqual(interactions, [1])
  assert.equal(ctx.stepStatus, 'done')
  assert.deepEqual(feed.ready(bot, ctx, Date.now() + 10000)?.ids, [2])
})

test('approach expires or yields immediately when the body has other work', async () => {
  const { bot, ctx, add, start, tick, uses } = fixture()
  add(1, 9)
  add(2, 12)
  ctx.demolish = {}
  assert.equal(feed.ready(bot, ctx, Date.now()), undefined)
  delete ctx.demolish
  start()
  await tick()
  await tick()
  assert.ok(bot.pathfinder.goal)
  ctx.stepPick.feed.start -= 21000
  await tick()
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(bot.pathfinder.goal, null)
  assert.deepEqual(uses, [])
})

test('a teammate closer to the pair handles both', () => {
  const { bot, ctx, add } = fixture()
  add(1, 2)
  add(2, 4)
  bot.players.Peer = { entity: { position: new Vec3(3, 64, 0.5) } }
  const fleet = process.env.BOT_FLEET
  try {
    process.env.BOT_FLEET = 'Worker,Peer'
    const now = Date.now()
    assert.equal(feed.ready(bot, ctx, now), undefined)
    assert.equal(feed.ready(bot, ctx, now + 19000), undefined)
    assert.deepEqual(feed.ready(bot, ctx, now + 21000)?.ids, [1, 2])
  } finally {
    if (fleet === undefined) delete process.env.BOT_FLEET
    else process.env.BOT_FLEET = fleet
  }
})

test('night or a fresh owner plan preempts an active feed before the first interaction', async t => {
  for (const reason of ['night', 'owner']) {
    const { bot, add, uses } = fixture()
    add(1, 1)
    const ticker = createTicker({ bot, brain: stubBrain, autonomous: true })
    t.after(() => ticker.destroy())
    ticker.work()
    const ctx = bot._tickerCtx
    Object.assign(ctx, { adoptDone: true, step: 'explore', movements: bot.pathfinder.movements })
    stepDone(ctx)
    await ticker.tick()
    assert.equal(ctx.stepPick.why, 'nearby-feed')
    if (reason === 'night') bot.time.timeOfDay = 16000
    else Object.assign(ctx, { taskPlanStep: 'farm', taskPlanArgs: { by: 'Owner' } })
    await ticker.tick()
    assert.equal(ctx.stepPick?.feed, undefined)
    assert.deepEqual(uses, [])
  }
})
