'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { BaritoneBot } = require('../src/bridge')
const { buildState } = require('../src/perception')
const { chooseRetreat, digin, pillar, retreat } = require('../src/behaviours/retreat')

function field(t, ground) {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    if (old === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = old
  })
  const position = new Vec3(0.5, 64, 0.5)
  // bridge/index.js BaritoneBot.blockAt, canDigBlock, dig and pathfinder.setGoal.
  const bot = {
    health: 5, entity: { position, onGround: true },
    entities: { 1: { id: 1, name: 'skeleton', type: 'mob', position: position.offset(7, 0, 0) } },
    inventory: { items: () => [{ name: 'dirt', count: 8 }] },
    blockAt(p) {
      const name = p.y < position.y ? ground(p) : 'air'
      return { position: p, name, diggable: name !== 'air', boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    canDigBlock: BaritoneBot.prototype.canDigBlock,
    async dig(block) { this.dug = block.position },
    pathfinder: { setGoal(goal) { this.goal = goal }, isMoving: () => false },
  }
  const ctx = {}
  const choose = () => chooseRetreat(null, bot, ctx, buildState(bot, null, null, ctx.fightGivenUpId), 10000)
  return { bot, ctx, choose }
}

test('fresh damage from a still reachable archer reopens cover after the live pillar finishes', async t => {
  const { bot, ctx, choose } = field(t, () => 'dirt')
  assert.equal((await choose()).action, 'pillar')
  const rec = ctx.recovery
  rec.st = { placeInFlight: true }
  ctx.lastHurtAt = 9900
  assert.equal((await choose()).action, 'pillar')
  assert.equal(ctx.recovery, rec)
  rec.st.placeInFlight = false
  rec.status = 'done'
  pillar(bot, ctx)
  assert.equal((await choose()).action, 'digin')
  digin(bot, ctx)
  assert.deepEqual(bot.dug, bot.entity.position.floored().offset(0, -1, 0))
})

test('on diorite the bot walks to a validated nearby column', async t => {
  const { bot, ctx, choose } = field(t, p => p.x === -2 && p.z === 0 ? 'dirt' : 'diorite')
  ctx.lastHurtAt = 9900
  assert.equal((await choose()).action, 'digin')
  digin(bot, ctx)
  assert.equal(bot.pathfinder.goal.x, -2)
  assert.equal(ctx.lastGoalKey, 'dig-in-walk')
})

test('no safe pit in the outer fight band starts a real flee, exhausting three blocked turns hands off to pillar', async t => {
  const { bot, ctx, choose } = field(t, () => 'diorite')
  ctx.fightGivenUpId = 1
  ctx.lastHurtAt = 9900
  assert.equal((await choose()).action, 'retreat')
  retreat(bot, ctx)
  assert.ok(bot.pathfinder.goal.x < 0)
  ctx.lastPathStatus = 'noPath'
  for (let i = 0; i < 3; i++) retreat(bot, ctx)
  assert.equal(ctx.stepStatus, 'failed:retreat-no-path')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal((await choose()).action, 'pillar')
  assert.equal(ctx.recovery.status, 'running')
})

test('lost footing after a target switch releases the old flee goal before another escape', async t => {
  const { bot, ctx, choose } = field(t, () => 'diorite')
  bot.entities[1].position = bot.entity.position.offset(4, 0, 0)
  assert.equal((await choose()).action, 'retreat')
  retreat(bot, ctx)
  assert.ok(bot.pathfinder.goal)
  bot.entities[2] = { ...bot.entities[1], id: 2, position: bot.entity.position.offset(0, 0, 3) }
  const fieldBlock = bot.blockAt
  bot.blockAt = p => Math.max(Math.abs(p.x), Math.abs(p.z)) >= 3 ? null : fieldBlock(p)
  retreat(bot, ctx)
  assert.equal(ctx.stepStatus, 'failed:retreat-no-cell')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal((await choose()).action, 'pillar')
})

test('a cluster snapshot without a chase target starts a pillar instead of an empty flee', async t => {
  const { bot, ctx } = field(t, () => 'diorite')
  bot.entities[1].name = 'enderman'
  const state = buildState(bot)
  assert.equal(state.hostile, null)
  // index.js workTick supplies the snapshot distance even for NO_CHASE mobs.
  const cluster = { ...state, hostile_distance: state._snap.dist, hostile_reachable: false }
  ctx.lastHurtAt = 9900
  const jump = t.mock.fn()
  bot.setControlState = jump
  assert.equal((await chooseRetreat(null, bot, ctx, cluster, 10000)).action, 'pillar')
  pillar(bot, ctx)
  assert.deepEqual(jump.mock.calls.at(-1).arguments, ['jump', true])
})

test('a finished run gives a persistent cluster a fresh escape even after damage ages out', async t => {
  const { bot, ctx } = field(t, () => 'diorite')
  const now = Date.now()
  ctx.lastHurtAt = now - 20000
  const mob = bot.entities[1]
  mob.position = bot.entity.position.offset(5, 0, 0)
  assert.equal((await chooseRetreat(null, bot, ctx, buildState(bot), now)).action, 'retreat')
  retreat(bot, ctx)
  assert.ok(bot.pathfinder.goal.x < 0)
  mob.name = 'enderman'
  bot.pathfinder.goal = null
  retreat(bot, ctx)
  assert.equal(ctx.stepStatus, 'done')
  // index.js workTick keeps reporting the cluster even without a fight target.
  const state = buildState(bot)
  const cluster = { ...state, hostile_distance: state._snap.dist, hostile_reachable: false }
  const jump = t.mock.fn()
  bot.setControlState = jump
  assert.equal((await chooseRetreat(null, bot, ctx, cluster, now + 1000)).action, 'pillar')
  pillar(bot, ctx)
  assert.deepEqual(jump.mock.calls.at(-1).arguments, ['jump', true])
  const rec = ctx.recovery
  assert.equal((await chooseRetreat(null, bot, ctx, cluster, now + 2000)).action, 'pillar')
  assert.equal(ctx.recovery, rec)
  assert.equal(bot.dug, undefined)
})

test('stale damage and v1 keep the original menu', async t => {
  const { bot, ctx, choose } = field(t, () => 'dirt')
  ctx.lastHurtAt = 5000
  assert.equal((await choose()).action, 'pillar')
  process.env.BOT_BODY = 'mineflayer'
  const pick = await chooseRetreat(null, bot, { lastHurtAt: 9900 }, buildState(bot), 10000)
  assert.equal(pick.action, 'pillar')
})
