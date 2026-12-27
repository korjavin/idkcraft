'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { setup, names, key } = require('./fixtures/fleet-castle')
const fleet = require('../src/fleet-castle')
const home = require('../src/behaviours/home')
const unreachable = require('../src/unreachable')

function field(t, count = 1) {
  const { client, blocks } = setup(t)
  const { bot, ctx, ticker } = client(names[0])
  ticker.work()
  ctx.castle = { ...fleet.publish(bot, fleet.begin(bot), { site: bot.spawnPoint, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  Object.assign(ctx, { step: 'shelter', stepStatus: 'running', body: { owner: 'work' } })
  Object.assign(bot, { supportsGuardedDig: true, health: 20, food: 20, players: {}, entities: {}, sleep() { assert.fail('out of reach') } })
  Object.assign(bot.game, { minY: -64, height: 384 })
  bot.entity.position = new Vec3(15.5, 64, 22.5)
  bot.entity.onGround = true
  bot.time.timeOfDay = 15000
  // bridge/index.js _setGoal keeps object identity. findBlocks returns Vec3
  // hits for both halves, which bedfacts.bedAt checks against live blockAt.
  bot.pathfinder.setGoal = function (g) { this.goal = g }
  bot.registry = require('minecraft-data')('26.1.2')
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p)
    return { ...b, stateId: bot.registry.blocksByName[b.name].defaultState }
  }
  const feet = Array.from({ length: count }, (_, i) => bot.entity.position.floored().offset(7 + i * 4, 0, 0))
  const hits = feet.flatMap(p => [p, p.offset(1, 0, 0)])
  for (const p of hits) blocks.set(key(p), 'red_bed')
  bot.findBlocks = ({ matching }) => matching?.includes?.(bot.registry.blocksByName.red_bed.id) ? hits : []
  const shelter = () => home.shelter(bot, ctx, null, {})
  shelter()
  shelter()
  assert.equal(bot.pathfinder.goal.x, feet[0].x + 1)
  ctx.lastPathStatus = 'noPath'
  return { bot, ctx, shelter, feet, blocks }
}

function rejectWalk({ bot, ctx, shelter }) {
  ctx.lastPathStatus = 'noPath'
  for (let i = 0; i < unreachable.GRACE_TICKS; i++) {
    assert.equal(unreachable.tick(bot, ctx), false)
    shelter()
    assert.equal(ctx.stepStatus, 'running')
  }
}

test('fleet shelter walks to a different verified bed then starts cover even with more beds in sight', t => {
  const f = field(t, 3)
  const { bot, ctx, feet } = f
  rejectWalk(f)
  assert.equal(ctx.shelter.badBeds.size, 2)
  assert.equal(bot.pathfinder.goal.x, feet[1].x + 1)
  assert.equal(ctx.shelter.sleepStalls, 0)
  assert.equal(ctx.unreachable?.length || 0, 0)
  rejectWalk(f)
  assert.equal(ctx.shelter.badBeds.size, 4)
  assert.ok(ctx.shelter.dig?.walk?.goal)
  assert.equal(bot.pathfinder.goal, ctx.shelter.dig.walk.goal)
})

test('a local movement stall releases the old walk before the alternate reports noPath', t => {
  const f = field(t, 2)
  f.ctx.lastPathStatus = 'partial'
  for (let i = 0; i < 30; i++) f.shelter()
  f.shelter()
  assert.equal(f.bot.pathfinder.goal.x, f.feet[1].x + 1)
  rejectWalk(f)
  assert.equal(f.ctx.shelter.badBeds.size, 4)
  assert.ok(f.ctx.shelter.dig?.walk?.goal)
})

test('a missing alternate half sends shelter directly to a walk-off', t => {
  const f = field(t, 2)
  f.blocks.delete(key(f.feet[1]))
  rejectWalk(f)
  assert.ok(f.ctx.shelter.dig?.walk?.goal)
  assert.equal(f.bot.pathfinder.goal, f.ctx.shelter.dig.walk.goal)
})

test('dawn ends shelter without breaking the known bed', t => {
  const { bot, ctx, shelter } = field(t)
  unreachable.tick(bot, ctx)
  bot.time.timeOfDay = 1000
  assert.equal(unreachable.tick(bot, ctx), false)
  shelter()
  assert.equal(ctx.stepStatus, 'done')
})

for (const [name, change] of Object.entries({
  'replacement goal': bot => { bot.pathfinder.goal = { ...bot.pathfinder.goal } },
  'other work': (_, ctx) => { ctx.step = 'farm' },
  'owner order': (_, ctx) => { ctx.lead = {} },
  'parked project': (_, ctx) => { ctx.castle.parked = true },
  'V1': () => { process.env.BOT_BODY = 'mineflayer' }
})) {
  test(`shared noPath still handles ${name}`, t => {
    const { bot, ctx } = field(t)
    change(bot, ctx)
    assert.equal(unreachable.tick(bot, ctx), false)
    assert.equal(unreachable.tick(bot, ctx), true)
    assert.equal(ctx.stepStatus, 'failed:unreachable')
    assert.ok(!ctx.shelter.badBeds)
  })
}

test('a roaming threat allows one clear bed already within reach without a night walk', t => {
  const { bot, ctx, feet, shelter } = field(t, 2)
  bot.entity.position = feet[0].offset(3.5, 0, 0.5)
  bot.entities = { 1: { name: 'creeper', position: feet[0].offset(-13, 0, 0.5) } }
  ctx.lastPathStatus = 'success'
  ctx.shelter.fieldHolds = 30
  ctx.shelter.ringHolds = 30
  shelter()
  assert.deepEqual(ctx.shelter.fieldBed?.foot, feet[1])
  assert.equal(ctx.shelter.triedAlternate, true)
})

test('the clear foot of a threatened bed is not another bed', t => {
  const { bot, ctx, feet, shelter } = field(t)
  bot.entity.position = feet[0].offset(0.5, 0, 0.5)
  bot.entities = { 1: { name: 'creeper', position: feet[0].offset(17, 0, 0.5) } }
  ctx.lastPathStatus = 'success'
  ctx.shelter.fieldHolds = 30
  ctx.shelter.ringHolds = 30
  shelter()
  assert.deepEqual(ctx.shelter.fieldBed?.foot, feet[0])
  assert.ok(!ctx.shelter.triedAlternate)
})
