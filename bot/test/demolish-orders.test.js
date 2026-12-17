'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createTicker, handleChat } = require('../src/index')

function fixture(action = 'follow') {
  const chats = []
  const bot = {
    username: 'IdkBot', game: { dimension: 'overworld', minY: 0, height: 72 },
    entity: { position: new Vec3(0, 64, 0) },
    players: { Owner: { entity: { position: new Vec3(1.9, 64.5, -0.5) } } },
    chat: line => chats.push(line), registry: { blocksByName: {}, itemsByName: {} },
    pathfinder: { setGoal(goal) { this.goal = goal }, isMoving: () => false },
    inventory: { items: () => [], emptySlotCount: () => 36 },
    blockAt: position => ({ position, name: 'air', boundingBox: 'empty' }),
  }
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action, source: 'stub' }) } })
  const order = msg => handleChat(bot, ticker, 'Owner', msg)
  return { bot, ticker, order, chats, ctx: bot._tickerCtx }
}

test('demolition requires owner, correct address, visible issuer and exact flat radius', t => {
  const { bot, ctx, order } = fixture()
  const old = process.env.OWNER_USERNAME
  t.after(() => { if (old == null) delete process.env.OWNER_USERNAME; else process.env.OWNER_USERNAME = old })
  process.env.OWNER_USERNAME = 'Other'
  order('demolish 5')
  assert.ok(!ctx.demolish)
  process.env.OWNER_USERNAME = 'Owner'
  order('Other: demolish 5')
  for (const arg of ['', '0', '3', '9999', '-4', '4.5', '4 0 0']) order('demolish ' + arg)
  assert.ok(!ctx.demolish)
  delete bot.players.Owner
  order('demolish 5')
  assert.ok(!ctx.demolish)
})

test('demolition keeps the original bounds after disconnect and reports actual progress and blocker', async () => {
  const { bot, ticker, ctx, chats, order } = fixture()
  order('IdkBot: demolish 4')
  bot.players.Owner.entity.position.x = 50
  delete bot.players.Owner
  const { cx, minY, cz } = ctx.demolish.area
  assert.deepEqual([cx, minY, cz], [1, 64, -1])
  ctx.demolish.deposited = 7
  ctx.demolish.chests.push('(8, 64, 0)')
  order('status')
  assert.match(chats.at(-1), /active: 0 removed, 7 deposited \(8, 64, 0\)/)
  bot.blockAt = () => null
  assert.equal((await ticker.tick()).decision.action, 'demolish')
  assert.match(chats.at(-1), /unknown-block: 0 removed, 7 deposited \(8, 64, 0\)/)
  assert.equal(ctx.demolish, null)
})

test('stop and replacement revoke a pending tool equip without a stale dig or summary', async () => {
  for (const cmd of ['stop', 'demolish 5']) {
    const { bot, ticker, ctx, chats, order } = fixture()
    order('demolish 4')
    const job = ctx.demolish
    bot.blockAt = position => ({ position, name: position.equals(new Vec3(1, 64, 0)) ? 'stone' : 'air' })
    bot.pathfinder.bestHarvestTool = () => ({ name: 'pickaxe' })
    bot.equip = async () => order(cmd)
    let digs = 0
    bot.dig = async () => { digs++ }
    for (let i = 0; i < 3; i++) await ticker.tick()
    assert.equal(digs, 0)
    assert.notEqual(ctx.demolish, job)
    assert.equal(ctx.demolish?.area.radius, cmd === 'stop' ? undefined : 5)
    assert.ok(!chats.some(line => line.startsWith('demolition ')))
  }
})

test('fight preempts demolition', async () => {
  const { ticker, ctx, order } = fixture('fight')
  order('demolish 4')
  const mov = { scafoldingBlocks: [] }
  ctx.demolish.scaffolds.set(mov, [9])
  ctx.demolish.deadline = 1
  assert.equal((await ticker.tick()).decision.action, 'fight')
  assert.deepEqual(mov.scafoldingBlocks, [9])
  assert.equal(ctx.demolish.deadline, null)
  assert.equal(ctx.demolish.next, 0)
})

test('accepted errands release a demolition walk immediately, refused orders preserve it', async () => {
  for (const method of ['setComehome', 'setGocastle', 'setLead', 'setShare', 'setBring']) {
    const { bot, ticker, ctx, order } = fixture()
    bot.pathfinder.movements = { scafoldingBlocks: [9] }
    bot.blockAt = position => ({ position, name: position.equals(new Vec3(5, 64, 0)) ? 'stone' : 'air' })
    order('demolish 4')
    const job = ctx.demolish
    for (let i = 0; i < 3; i++) await ticker.tick()
    assert.ok(job.goal)
    assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [])
    order('status')
    order('share')
    order('go castle')
    assert.equal(ctx.demolish, job)
    ctx.home = { built: true, site: new Vec3(42, 64, 42) }
    ctx.castle = { site: new Vec3(42, 64, 42) }
    bot.inventory.items = () => [{ name: 'diamond', count: 10 }]
    ticker[method]({ by: 'Owner', name: 'food', want: 1 })
    assert.equal(ctx.demolish, null, method)
    assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [9])
    assert.equal(job.goal, null)
  }
})

test('a delayed block search takes over a demolition walk before bring dispatch', async t => {
  const { bot, ticker, ctx, order } = fixture()
  bot.pathfinder.movements = { scafoldingBlocks: [9] }
  bot.blockAt = position => ({ position, name: position.equals(new Vec3(5, 64, 0)) ? 'stone' : 'air' })
  order('demolish 4')
  for (let i = 0; i < 3; i++) await ticker.tick()
  assert.ok(ctx.demolish.goal)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [])
  require('../src/chat').startBlockOrder(bot, ctx, { name: 'oak_log', want: 1, by: 'Owner' },
    { name: 'oak_log', position: new Vec3(9, 64, 0) })
  const bring = t.mock.method(require('../src/index').BEHAVIOURS, 'bring', () => {
    assert.equal(ctx.demolish, null)
    assert.equal(bot.pathfinder.goal, null)
    assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [9])
  })
  assert.equal((await ticker.tick()).decision.action, 'bring')
  assert.equal(bring.mock.callCount(), 1)
})
