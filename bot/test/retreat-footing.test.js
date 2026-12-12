'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { buildState } = require('../src/perception')
const escape = require('../src/behaviours/retreat')

function field(t) {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    if (old === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = old
  })
  const position = new Vec3(0.5, 64, 0.5)
  const ctx = {}
  // bridge/index.js BaritoneBot.blockAt, _setGoal, pathfinder.isMoving
  // and installInput's setControlState(control, enabled).
  const bot = {
    health: 4, entity: { position, onGround: true },
    entities: { 1: { id: 1, type: 'mob', name: 'zombie', position: position.offset(4, 0, 0) } },
    inventory: { items: () => [{ name: 'dirt', count: 8 }] },
    floor: () => true,
    blockAt(p) {
      const solid = p.y < position.y && (Math.max(Math.abs(p.x), Math.abs(p.z)) < 3 || this.floor(p))
      return { position: p, name: solid ? 'diorite' : 'air', boundingBox: solid ? 'block' : 'empty' }
    },
    pathfinder: { setGoal(goal) { this.goal = goal }, isMoving() { return !!this.goal } },
    setControlState: t.mock.fn(),
  }
  async function tick(brain = null) {
    const pick = await escape.chooseRetreat(brain, bot, ctx, buildState(bot))
    if (pick) {
      ctx.step = pick.action
      escape[pick.action](bot, ctx)
    }
    return pick?.action
  }
  return { bot, ctx, tick }
}

for (const phase of ['new', 'running', 'held']) {
  test(`V2 ${phase} run with no footing starts the pillar on this tick`, async t => {
    const { bot, ctx, tick } = field(t)
    if (phase !== 'new') {
      assert.equal(await tick(), 'retreat')
      assert.ok(bot.pathfinder.goal.x < 0)
      if (phase === 'held') ctx.retreat = null // non-chain dispatch leaves the latch
    }
    bot.floor = () => false
    assert.equal(await tick(), 'pillar')
    assert.deepEqual(bot.setControlState.mock.calls.at(-1).arguments, ['jump', true])
    assert.ok(!bot.pathfinder.goal)
    assert.ok(!ctx.retreatTurn)
    assert.equal(ctx.retreatLatch.action, 'pillar')
  })
}

test('a blocked run with two alternatives acts without a model round trip', async t => {
  const { bot, ctx, tick } = field(t)
  assert.equal(await tick(), 'retreat')
  ctx.home = { built: true, site: bot.entity.position.offset(10, 0, 0) }
  bot.floor = () => false
  assert.deepEqual(escape.feasibleRetreat(bot, ctx, buildState(bot)), ['pillar', 'gohome'])
  const ask = t.mock.fn(async () => 'no')
  assert.equal(await tick({ ask }), 'pillar')
  assert.equal(ask.mock.callCount(), 0)
  assert.deepEqual(bot.setControlState.mock.calls.at(-1).arguments, ['jump', true])
})

test('a moving run can finish when the threat is gone', async t => {
  const { bot, ctx, tick } = field(t)
  assert.equal(await tick(), 'retreat')
  const goal = bot.pathfinder.goal
  bot.entities = {}
  bot.floor = () => false
  assert.equal(await tick(), 'retreat')
  assert.equal(bot.pathfinder.goal, goal)
  assert.equal(ctx.stepStatus, 'running')
  bot.pathfinder.setGoal(null)
  assert.equal(await tick(), 'retreat')
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(ctx.retreatLatch, null)
})

test('a remaining side starts once and noPath cannot replay the away turn', async t => {
  const { bot, ctx, tick } = field(t)
  assert.equal(await tick(), 'retreat')
  bot.floor = p => p.z > 0
  assert.equal(await tick(), 'retreat')
  assert.ok(bot.pathfinder.goal.z > 0)
  assert.equal(ctx.retreatTurn.i, 2)
  ctx.lastPathStatus = 'noPath'
  bot.floor = () => true
  assert.equal(await tick(), 'pillar')
  assert.deepEqual(bot.setControlState.mock.calls.at(-1).arguments, ['jump', true])
})

test('no alternative yields to arbitration without taking another goal or live recovery', async t => {
  const { bot, ctx, tick } = field(t)
  assert.equal(await tick(), 'retreat')
  const foreign = {}
  bot.pathfinder.setGoal(foreign)
  ctx.lastGoalKey = 'other'
  const rec = ctx.recovery = { action: 'pillar_up', status: 'running', st: { placeInFlight: true } }
  bot.floor = () => false
  assert.equal(await tick(), undefined)
  assert.equal(bot.pathfinder.goal, foreign)
  assert.equal(ctx.recovery, rec)
  assert.equal(ctx.retreat, null)
  assert.equal(ctx.retreatLatch, null)
  assert.equal(ctx.retreatTurn, null)
  assert.equal(bot.setControlState.mock.callCount(), 0)
})

test('V1 keeps executor-side rejection', async t => {
  const { bot, ctx, tick } = field(t)
  process.env.BOT_BODY = 'mineflayer'
  bot.floor = () => false
  assert.equal(await tick(), 'retreat')
  assert.equal(ctx.stepStatus, 'failed:retreat-no-cell')
})
