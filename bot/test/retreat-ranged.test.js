'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { BaritoneBot } = require('../src/bridge')
const { buildState } = require('../src/perception')
const { digInVeto } = require('../src/behaviours/recover')
const { nextStepGen } = require('../src/step')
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
  bot.entity.position.x = -1.5
  digin(bot, ctx)
  digin(bot, ctx)
  assert.deepEqual(bot.dug, new Vec3(-2, 63, 0))
})

test('a knock into an open-sided column abandons the dig and starts a flee', async t => {
  const { bot, ctx, choose } = field(t, p => p.x === -1 && p.z === 3 && p.y === 60 ? 'air' : 'dirt')
  ctx.lastHurtAt = 9900
  assert.equal((await choose()).action, 'digin')
  digin(bot, ctx)
  await Promise.resolve()
  bot.entity.position.set(-0.5, 63, 2.5)
  bot.entities[1].position = bot.entity.position.offset(4, 0, 0)
  assert.equal(digInVeto(bot, ctx, 0, 0, 0, true), 'open-side')
  digin(bot, ctx)
  assert.deepEqual(bot.dug, new Vec3(0, 63, 0))
  assert.equal(ctx.retreatDig, null)
  assert.equal((await choose()).action, 'retreat')
  retreat(bot, ctx)
  assert.ok(bot.pathfinder.goal.x < -1)
})

test('a drop in another column cannot count as completed cover', async t => {
  const { bot, ctx } = field(t, () => 'dirt')
  digin(bot, ctx)
  await Promise.resolve()
  bot.entity.position.set(0.5, 61, -0.5)
  const blockAt = bot.blockAt
  bot.blockAt = p => p.y === 63 ? { name: 'dirt', boundingBox: 'block', position: p } : blockAt(p)
  digin(bot, ctx)
  assert.equal(ctx.stepStatus, 'failed:digin-displaced')
  assert.equal(ctx.retreatDig, null)
})

// index.js resetNightStep and workTick can leave the retreatDig object
// intact across a stop and a new dispatch of the same step.
function checkPreemption(ctx, live) {
  const episode = ctx.retreatDig
  ctx.body = { owner: 'fight' }
  assert.equal(live(), false)
  delete ctx.body
  ctx.step = 'shelter'
  assert.equal(live(), false)
  ctx.step = 'digin'
  assert.ok(live())
  ctx.paused = true
  assert.equal(live(), false)
  ctx.step = null
  ctx.stepStatus = null
  nextStepGen(ctx)
  ctx.paused = false
  ctx.step = 'digin'
  ctx.stepStatus = 'running'
  assert.equal(ctx.retreatDig, episode)
  assert.equal(live(), false)
}

test('a queued break respects displacement and step preemption', async t => {
  const { bot, ctx } = field(t, () => 'dirt')
  ctx.step = 'digin'
  // bridge/interact.js checks canDig after tool selection and path pause.
  let live, finish
  bot.dig = (block, look, face, canDig) => new Promise(resolve => {
    live = canDig
    finish = resolve
  })
  digin(bot, ctx)
  assert.ok(live())
  bot.entity.position.x++
  digin(bot, ctx)
  assert.equal(ctx.retreatDig.digs, 1)
  assert.equal(live(), false)
  bot.entity.position.x--
  assert.ok(live())
  checkPreemption(ctx, live)
  ctx.retreatDig = {}
  assert.equal(live(), false)
  finish()
  await Promise.resolve()
  assert.deepEqual(ctx.retreatDig, {})
})

test('descending the checked shaft reaches the cap and guards its dispatch', async t => {
  const { bot, ctx } = field(t, () => 'dirt')
  ctx.step = 'digin'
  const p = bot.entity.position
  for (let i = 0; i < 3; i++) {
    digin(bot, ctx)
    await Promise.resolve()
    assert.deepEqual(bot.dug, p.floored().offset(0, -1, 0))
    p.y--
  }
  const blockAt = bot.blockAt
  bot.blockAt = q => q.y === 63 && (q.x || q.z) ? { position: q, name: 'dirt', boundingBox: 'block' } : blockAt(q)
  // bridge/interact.js checks options.canPlace after pending selection.
  let live
  bot.placeBlock = async (ref, face, options) => { live = options.canPlace }
  digin(bot, ctx)
  assert.ok(live())
  p.z++
  assert.equal(live(), false)
  p.z--
  assert.ok(live())
  checkPreemption(ctx, live)
  p.z++
  await Promise.resolve()
  digin(bot, ctx)
  assert.equal(ctx.stepStatus, 'failed:digin-displaced')
})

test('a protected castle yard cannot be chosen for the initial break', t => {
  const { bot, ctx } = field(t, () => 'dirt')
  ctx.castle = { site: { x: -1, y: 63, z: -1 }, rot: 2, blueprintVersion: 2, phase: 'complete' }
  assert.equal(digInVeto(bot, ctx, 0, 0, 0, true), 'protected')
  digin(bot, ctx)
  assert.equal(bot.dug, undefined)
})

test('V1 keeps the original unguarded dig API', t => {
  const { bot, ctx } = field(t, () => 'dirt')
  process.env.BOT_BODY = 'mineflayer'
  const dig = t.mock.method(bot, 'dig')
  digin(bot, ctx)
  assert.equal(dig.mock.calls[0].arguments.length, 1)
  assert.equal(ctx.retreatDig.coverStart, undefined)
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

test('V2 holds finished cover against an archer at 8.5 until the hold expires', t => {
  const { bot, ctx } = field(t, () => 'dirt')
  bot.entities[1].position = bot.entity.position.offset(8.5, 0, 0)
  ctx.retreatDig = { doneAt: Date.now() }
  digin(bot, ctx)
  assert.equal(ctx.stepStatus, 'running')
  ctx.retreatDig.doneAt -= 31000
  digin(bot, ctx)
  assert.equal(ctx.retreatDig, null)
})
