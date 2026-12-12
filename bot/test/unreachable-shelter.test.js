'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { setup, names } = require('./fixtures/fleet-castle')
const fleet = require('../src/fleet-castle')
const home = require('../src/behaviours/home')
const goal = require('../src/goal')
const unreachable = require('../src/unreachable')

function walkOff(t) {
  const { bot, ctx, ticker } = setup(t).client(names[0])
  ticker.work()
  ctx.castle = { ...fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  Object.assign(ctx, { step: 'shelter', stepStatus: 'running', body: { owner: 'work' } })
  Object.assign(bot, { supportsGuardedDig: true, health: 20, food: 20, players: {}, entities: {} })
  Object.assign(bot.game, { minY: -64, height: 384 })
  bot.entity.position = new Vec3(15.5, 64, 22.5)
  bot.entity.onGround = true
  bot.time.timeOfDay = 12500
  // Match bridge/index.js _setGoal (retain the exact goal) and server block states.
  bot.pathfinder.setGoal = function (g) { this.goal = g }
  bot.registry = require('minecraft-data')('26.1.2')
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p)
    return { ...b, stateId: bot.registry.blocksByName[b.name].defaultState }
  }
  home.shelter(bot, ctx, null, {})
  assert.ok(ctx.shelter.dig?.walk?.goal)
  assert.equal(ctx.shelter.dig.walk.goal, bot.pathfinder.goal)
  ctx.lastPathStatus = 'noPath'
  return { bot, ctx }
}

test('a pathless fleet walk-off stays on shelter through the local walk bound and starts a pillar', t => {
  const { bot, ctx } = walkOff(t)
  const dig = ctx.shelter.dig
  for (let i = 0; i < 15 && ctx.shelter.dig; i++) {
    assert.equal(unreachable.tick(bot, ctx), false)
    assert.equal(ctx.stepStatus, 'running')
    const facts = goal.goalFacts(bot, ctx)
    assert.equal(goal.goalFsm(facts, goal.menuNames(facts, bot, ctx, goal.goalText(facts))), 'shelter')
    home.shelter(bot, ctx, null, {})
  }
  assert.equal(dig.walkTicks, 16)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.shelter.dig, null)
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.recovery?.action, 'pillar_up')
  assert.equal(ctx.inShelter, false)
})

test('dawn ends an active walk-off normally', t => {
  const { bot, ctx } = walkOff(t)
  unreachable.tick(bot, ctx)
  bot.time.timeOfDay = 1000
  assert.equal(unreachable.tick(bot, ctx), false)
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(unreachable.tick(bot, ctx), false)
})

for (const [name, change] of Object.entries({
  'same cell, different goal': (bot) => { bot.pathfinder.goal = { ...bot.pathfinder.goal } },
  'ordinary work': (bot, ctx) => { ctx.step = 'farm' },
  'other shelter path': (bot, ctx) => { ctx.shelter.dig.walkOff = false },
  'parked project': (bot, ctx) => { ctx.castle.parked = true },
  'non-fleet castle': (bot, ctx) => { ctx.castle.fleetProject = null },
  'V1': () => { process.env.BOT_BODY = 'mineflayer' }
})) {
  test(`shared noPath still fails for ${name}`, t => {
    const { bot, ctx } = walkOff(t)
    change(bot, ctx)
    assert.equal(unreachable.tick(bot, ctx), false)
    assert.equal(unreachable.tick(bot, ctx), true)
    assert.equal(ctx.stepStatus, 'failed:unreachable')
  })
}
