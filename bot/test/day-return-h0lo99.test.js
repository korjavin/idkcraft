'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const goal = require('../src/goal')
const home = require('../src/behaviours/home')
const shaft = require('../src/shaft-egress')
const { makeHome } = require('../src/site')
const { stepFailed } = require('../src/step')
require('../src/index')

function fixture(t) {
  const body = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
  const bot = {
    health: 20, food: 20, time: { timeOfDay: 5000, day: 1 }, entities: {}, players: {},
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
    pathfinder: { setGoal(g) { this.goal = g }, isMoving: () => false, stop() {} },
    inventory: { items: () => [{ name: 'dirt', count: 16 }] },
    setControlState() {}, clearControlStates() {}, chat() {}, findBlocks: () => [],
    blockAt(p) {
      const solid = p.y < 64
      return { position: p.floored(), name: solid ? 'dirt' : 'air', boundingBox: solid ? 'block' : 'empty' }
    },
  }
  const ctx = { step: 'light', stepStatus: 'running', home: { ...makeHome(160, 64, 0), built: true } }
  return { bot, ctx }
}

test('a late day far from home starts a real walk before dusk and a failed walk yields to work', async t => {
  const { bot, ctx } = fixture(t)
  bot.time.timeOfDay = 11000
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
  home.gohome(bot, ctx, null, {})
  assert.ok(bot.pathfinder.goal.x > 100)
  assert.equal(ctx.night, undefined)
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
  ctx.gohome.phase = 'failed'
  stepFailed(ctx, 'cannot-reach-home')
  const next = await goal.decide(bot, ctx)
  assert.equal(next.action, 'beds')
  assert.equal(ctx.gohomeLatch, null)
  bot.time.timeOfDay = 12000
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
  home.gohome(bot, ctx, null, {})
  assert.equal(ctx.night.day, bot.time.day)
})

test('no verified alternate goes directly to pillar without a second break', t => {
  const { bot, ctx } = fixture(t)
  bot.time.timeOfDay = 15000
  ctx.step = 'shelter'
  ctx.shelter = { refailWalk: true, dig: { floor0: 64, digs: 1, digError: true, walkOff: true } }
  t.mock.method(shaft, 'futureShelterExit', () => false)
  home.shelter(bot, ctx, null, {})
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.phaseLogged, 'pillar')
})

test('a second nearby mob or injury cuts short day work, invalid entities do not count', async t => {
  const { bot, ctx } = fixture(t)
  bot.entities.a = { name: 'zombie', position: new Vec3(12, 64, 0) }
  bot.entities.b = { name: 'skeleton', position: new Vec3(9, 64, 0), isValid: false }
  assert.notEqual((await goal.decide(bot, ctx)).action, 'gohome')
  bot.entities.b.isValid = true
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
  delete bot.entities.b
  bot.health = 10
  ctx.step = 'heal'
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
})

for (const path of ['descent', 'walk-off', 'dig-in']) test(`${path} break error moves to a different verified column once, then pillars`, t => {
  const { bot, ctx } = fixture(t)
  bot.time.timeOfDay = 15000
  ctx.step = 'shelter'
  const failed = () => ({ floor0: 64, digs: 1, digError: true, walkOff: path === 'walk-off' })
  const st = ctx.shelter = { descended: path === 'descent', refailWalk: path === 'walk-off', dig: failed() }
  t.mock.method(shaft, 'futureShelterExit', () => true)
  const tick = () => home.shelter(bot, ctx, null, {})
  tick()
  assert.ok(st.dig.walk.dawnExit)
  assert.ok(st.dig.walk.x || st.dig.walk.z)
  tick()
  assert.equal(ctx.lastGoalKey, 'dig-in-walk')
  assert.ok(bot.pathfinder.goal)
  st.dig = failed()
  tick()
  tick()
  assert.equal(st.phaseLogged, 'pillar')
})
