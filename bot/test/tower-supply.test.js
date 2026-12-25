'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const fleet = require('../src/fleet-castle')
const { supplyTower } = require('../src/behaviours/castle')

function setup(t) {
  t.mock.method(fleet, 'memberIndex', () => 2)
  t.mock.method(require('../src/behaviours/packroom'), 'ordinaryStorageWork', () => !ctx.bring)
  t.mock.method(fleet, 'isCurrent', () => true)
  const ctx = {
    castle: { site: { x: -36, y: 65, z: -12 }, fleetProject: 20, blueprintVersion: 92004, phase: 'complete', upkeepOwed: true },
    chests: [{ x: 16, y: 65, z: -2, contents: { dirt: 56 } }],
    body: { owner: 'work' }, work: true, step: 'castle', stepPick: { source: 'castle-rule' }
  }
  const dirt = { name: 'dirt', count: 1 }
  const chest = { name: 'dirt', count: 18 }
  const bot = {
    entity: { position: new Vec3(23, 65, 6), onGround: true }, health: 20, food: 20,
    supportsGuardedDig: true, time: { timeOfDay: 500 },
    inventory: { items: () => [dirt], emptySlotCount: () => 3 },
    pathfinder: { setGoal(g) { this.goal = g } },
    blockAt: position => ({ position, name: 'chest' }),
    openChest: async () => ({
      containerItems: () => [chest],
      withdraw: async (_, meta, n) => { chest.count -= n; dirt.count += n },
      close: () => {}
    })
  }
  return { ctx, bot, chest, dirt }
}

for (const mode of ['stocked', 'short', 'preempted']) test('tower supply ' + mode, async t => {
  const { ctx, bot, chest, dirt } = setup(t)
  assert.equal(supplyTower(bot, ctx, 10), true)
  assert.equal(bot.pathfinder.goal.x, 16)
  bot.entity.position = new Vec3(17, 65, -2)
  if (mode === 'short') chest.count = 16
  assert.equal(supplyTower(bot, ctx, 20), true)
  if (mode === 'preempted') ctx.stepGen = 1
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dirt.count, mode === 'stocked' ? 16 : 1)
  assert.equal(chest.count, mode === 'stocked' ? 3 : mode === 'short' ? 16 : 18)
  assert.equal(supplyTower(bot, ctx, 30), false)
})

test('no high, underground or unbounded supply walks', t => {
  const { ctx, bot } = setup(t)
  bot.entity.position.y = 103
  assert.equal(supplyTower(bot, ctx, 10), false)
  bot.entity.position.y = 65
  ctx.chests[0].y = 31
  assert.equal(supplyTower(bot, ctx, 20), false)
  ctx.chests[0].y = 65
  assert.equal(supplyTower(bot, ctx, 30), true)
  assert.equal(supplyTower(bot, ctx, 15031), false)
  assert.equal(bot.pathfinder.goal, null)
})

test('tower lift can reach retired walking targets only after backoff', () => {
  const { liftEligible } = require('../src/behaviours/castle')
  assert.equal(liftEligible(undefined, 20), true)
  for (const why of ['stance', 'unreachable', 'protected', 'build-miss', undefined]) {
    const blocked = Object.freeze({ retired: true, why, until: 20 })
    assert.equal(liftEligible(blocked, 19), false)
    assert.equal(liftEligible(blocked, 20), why === 'stance' || why === 'unreachable')
  }
})
