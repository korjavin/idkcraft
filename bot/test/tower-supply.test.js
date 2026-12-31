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
  assert.equal(dirt.count, mode === 'stocked' ? 17 : 1)
  assert.equal(chest.count, mode === 'stocked' ? 2 : mode === 'short' ? 16 : 18)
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

for (const descended of [false, true]) test('tower handback after one retry, descended=' + descended, t => {
  const { ctx, bot, dirt } = setup(t)
  const { menuFact } = require('../src/behaviours/castle')
  t.mock.method(require('../src/memory'), 'towerRelief', () => true)
  t.mock.method(require('../src/castle'), 'absPlan', () => ({ cells: [], at: new Map() }))
  fleet.memberIndex.mock.mockImplementation(() => 0)
  ctx.castleShelf = { fleetProject: 21 }
  bot.entity.position = new Vec3(-33, 119, -9)
  bot.blockAt = position => ({ position, name: 'dirt' })
  ctx.castle.blocked = { '92004:123': { retired: true, why: 'stance' } }
  ctx.castleLitter = { key: '-36,65,-12,0,v92004,apron', acc: [], list: [], next: 100,
    pendNext: 100, pendAt: 100, at: 100, pend: [{ idx: 123, x: -25, y: 72, z: -5, sweepName: 'dirt' }] }
  assert.equal(menuFact(bot, ctx, 100), 'done')
  assert.equal(ctx.castleHandBack, undefined)
  assert.equal(ctx.castle.upkeepOwed, true)
  assert.ok(ctx.castleRepairYieldUntil > 100)
  ctx.castleLitter.at = ctx.castleLitter.pendAt = ctx.castleRepairYieldUntil + 1
  if (descended) {
    bot.entity.position.y = 65
    dirt.count = 16
  }
  assert.equal(menuFact(bot, ctx, ctx.castleRepairYieldUntil + 1), descended ? 'clear' : 'done')
  assert.equal(ctx.castleHandBack, descended ? undefined : true)
})

test('tower worker keeps lift dirt behind a full cobble stack', t => {
  const { ctx, bot } = setup(t)
  const stockpile = require('../src/behaviours/stockpile')
  bot.inventory.items = () => [{ name: 'cobblestone', count: 64 }, { name: 'dirt', count: 3 }, { name: 'dirt', count: 16 }]
  const bank = () => stockpile.depositPlan(bot, ctx).filter(i => i.name === 'dirt').reduce((n, i) => n + i.count, 0)
  assert.equal(bank(), 0)
  ctx.castle.upkeepOwed = false
  assert.equal(bank(), 19)
})

test('tower supply checks peer stock unless a newer local read rules it out', t => {
  const { ctx, bot } = setup(t)
  ctx.peerChestsAt = Date.now()
  ctx.peerChests = [{ ...ctx.chests[0], at: ctx.peerChestsAt - 1000 }]
  ctx.chests = [{ ...ctx.chests[0], contents: {}, at: ctx.peerChestsAt }]
  assert.equal(supplyTower(bot, ctx, 10), false)
  ctx.chests[0].at -= 2000
  assert.equal(supplyTower(bot, ctx, 20), true)
  assert.equal(bot.pathfinder.goal.x, 16)
})

test('tower supply skips a local stock report after a peer found the chest empty', t => {
  const { ctx, bot } = setup(t)
  ctx.peerChestsAt = Date.now()
  ctx.chests[0].at = ctx.peerChestsAt - 1000
  ctx.peerChests = [{ ...ctx.chests[0], contents: {}, at: ctx.peerChestsAt }]
  assert.equal(supplyTower(bot, ctx, 10), false)
})

test('tower supply ignores expired peer sightings', t => {
  const { ctx, bot } = setup(t)
  ctx.peerChestsAt = Date.now() - require('../src/memory').SAVE_MIN_MS
  ctx.peerChests = ctx.chests
  ctx.chests = []
  assert.equal(supplyTower(bot, ctx, 10), false)
})

test('a fresh castle shift can draw peer dirt without a prior food or banking probe', async t => {
  const { ctx, bot, dirt } = setup(t)
  const stockpile = require('../src/behaviours/stockpile')
  const peer = { ...ctx.chests[0], contents: { dirt: 41 }, at: Date.now() - 60000 }
  ctx.chests = [{ x: 16, y: 65, z: -2 }]
  t.mock.method(stockpile, 'refreshPeerChests', () => {
    ctx.peerChestsAt = Date.now()
    ctx.peerChests = [peer]
    return ctx.peerChests
  })
  const choice = { step: 'castle', source: 'castle-rule', fsm: 'castle' }
  require('../src/goal')._applyChoice(bot, ctx, {}, choice, 'gohome', true, 'tower-cleanup', '')
  assert.equal(supplyTower(bot, ctx, 10), true)
  assert.equal(bot.pathfinder.goal.x, 16)
  bot.entity.position = new Vec3(17, 65, -2)
  assert.equal(supplyTower(bot, ctx, 20), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dirt.count, 17)
})

for (const why of ['tower-cleanup', 'step-done']) test('tower departure defers the route for the shelter to work handoff ' + why, t => {
  const { ctx, bot } = setup(t)
  ctx.body.owner = 'shelter'
  ctx.stepPick.why = why
  ctx.peerChestsAt = Date.now()
  ctx.peerChests = ctx.chests
  ctx.chests = []
  assert.equal(supplyTower(bot, ctx, 10), true)
  assert.equal(bot.pathfinder.goal, undefined)
  ctx.body.owner = 'work'
  assert.equal(supplyTower(bot, ctx, 1010), true)
  assert.equal(bot.pathfinder.goal.x, 16)
})

test('the tower supply handoff cannot hold shelter or steal a goal', t => {
  const { ctx, bot } = setup(t)
  ctx.body.owner = 'shelter'
  ctx.stepPick.why = 'tower-cleanup'
  const other = { x: 99 }
  bot.pathfinder.goal = other
  assert.equal(supplyTower(bot, ctx, 10), false)
  assert.equal(bot.pathfinder.goal, other)
  bot.pathfinder.goal = null
  assert.equal(supplyTower(bot, ctx, 20), true)
  assert.equal(supplyTower(bot, ctx, 1020), false)
  assert.equal(bot.pathfinder.goal, null)
})

test('the lead takes enough for a tall pass while the other worker is away', async t => {
  const { ctx, bot, chest, dirt } = setup(t)
  fleet.memberIndex.mock.mockImplementation(() => 0)
  t.mock.method(require('../src/memory'), 'towerRelief', () => false)
  chest.count = 43
  bot.entity.position = new Vec3(17, 65, -2)
  assert.equal(supplyTower(bot, ctx, 10), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dirt.count, 42)
  assert.equal(chest.count, 2)
})

test('tower departure clears only the blocked head above the residence gate', async t => {
  const { clearDeparture } = require('../src/behaviours/castle')
  const { ctx, bot } = setup(t)
  ctx.castleShelf = { phase: 'complete', site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3 }
  const blocks = new Map([['23,65,14', 'oak_fence_gate'], ['23,66,14', 'chest']])
  bot.blockAt = position => ({ position, stateId: 7, name: blocks.get(position.toArray().join()) || 'air' })
  bot.game = { dimension: 'overworld' }
  assert.equal(clearDeparture(bot, ctx, 10), false)
  blocks.set('23,66,14', 'cobblestone')
  assert.equal(clearDeparture(bot, ctx, 20), true)
  assert.equal(bot.pathfinder.goal.z, 12)
  bot.entity.position = new Vec3(23.5, 65, 12.5)
  bot.dig = async (b, _, face, valid, guard) => {
    assert.ok(valid() && guard.consume())
    blocks.delete(b.position.toArray().join())
  }
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  assert.equal(clearDeparture(bot, ctx, 30), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([...blocks], [['23,65,14', 'oak_fence_gate']])
  assert.equal(clearDeparture(bot, ctx, 40), false)
})

test('grade retry tops up a short kit from the tower chest for a tall lift', async t => {
  const { ctx, bot, chest, dirt } = setup(t)
  bot.entity.position = new Vec3(-10, 65, 12)
  dirt.count = 29
  chest.count = 43
  ctx.chests = [{ x: -24, y: 65, z: 0, contents: { dirt: 43 } }]
  assert.equal(supplyTower(bot, ctx, 10), true)
  assert.equal(bot.pathfinder.goal.x, -24)
  bot.entity.position = new Vec3(-23, 65, 0)
  assert.equal(supplyTower(bot, ctx, 20), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dirt.count, 64)
  assert.equal(chest.count, 8)
})

test('short kit skips distant, off-site and insufficient tall lift supplies', t => {
  const { ctx, bot, dirt } = setup(t)
  dirt.count = 29
  assert.equal(supplyTower(bot, ctx, 10), false)
  ctx.chests = [{ x: -24, y: 65, z: 0, contents: { dirt: 43 } }]
  assert.equal(supplyTower(bot, ctx, 20), false)
  bot.entity.position = new Vec3(-10, 65, 12)
  ctx.chests[0].contents.dirt = 15
  assert.equal(supplyTower(bot, ctx, 30), false)
})

test('returning crew only clears dirt immediately over its own gate, with a live guard', async t => {
  const { clearReturnGate } = require('../src/behaviours/home')
  const { ctx, bot } = setup(t)
  ctx.castle = { phase: 'complete', fleetProject: 21, site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3 }
  ctx.step = 'gohome'
  ctx.gohome = { phase: 'walk' }
  bot.game = { dimension: 'overworld' }
  const blocks = new Map([['23,65,14', 'oak_fence_gate'], ['23,66,14', 'chest']])
  bot.blockAt = position => ({ position, stateId: 7, name: blocks.get(position.toArray().join()) || 'air' })
  bot.entity.position = new Vec3(23.5, 65, 15.5)
  assert.equal(clearReturnGate(bot, ctx), false)
  blocks.set('23,66,14', 'dirt')
  blocks.set('23,67,14', 'oak_planks')
  assert.equal(clearReturnGate(bot, ctx), false)
  blocks.delete('23,67,14')
  let guard
  bot.dig = async (b, _, face, valid, g) => {
    assert.equal(b.position.toArray().join(), '23,66,14')
    guard = g
  }
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  assert.equal(clearReturnGate(bot, ctx), true)
  assert.ok(guard.consume())
  ctx.gohome.phase = 'enter'
  assert.equal(guard.consume(), false)
  ctx.gohome.phase = 'walk'
  ctx.step = 'fight'
  assert.equal(guard.consume(), false)
})

for (const [slot, stock] of [[1, 34], [3, 69]]) test('stocked helper ' + slot + ' can lift outside with an interior stripe in backoff', t => {
  const { ctx, bot, dirt } = setup(t)
  const { menuFact } = require('../src/behaviours/castle')
  fleet.memberIndex.mock.mockImplementation(() => slot)
  bot.username = 'helper'
  t.mock.method(fleet, 'roster', () => ['lead', 'helper', 'other', 'last'])
  assert.equal(supplyTower(bot, ctx, 10), false)
  const cell = { idx: 0, x: -33, y: 81, z: -9, kind: 'stone' }
  t.mock.method(require('../src/castle'), 'absPlan', () => ({ cells: [cell], at: new Map() }))
  bot.blockAt = position => ({ position, name: position.x === -25 ? 'dirt' : 'air' })
  ctx.castleLitter = { key: '-36,65,-12,0,v92004,apron', acc: [], list: [], next: 100,
    pendNext: 100, pendAt: 100, at: 100, pend: [72, 73].map(y => ({ idx: y, x: -25, y, z: -5, sweepName: 'dirt' })) }
  ctx.castle.blocked = { '92004:0': { why: 'stance', until: 99999 } }
  dirt.count = stock
  bot.entity.position = new Vec3(45, 65, 6)
  assert.equal(menuFact(bot, ctx, 99), 'tidy')
  bot.entity.position = new Vec3(-37, 65, -12)
  assert.equal(menuFact(bot, ctx, 100), 'clear')
  assert.equal(ctx.castle.upkeepOwed, true)
  assert.equal(ctx.castleHandBack, undefined)
  ctx.castleLitter.pend = []
  assert.notEqual(menuFact(bot, ctx, 101), 'clear')
})

test('understocked lead can reach a loaded peer chest from home only', async t => {
  const { ctx, bot, dirt, chest } = setup(t)
  fleet.memberIndex.mock.mockImplementation(() => 0)
  dirt.count = 3
  chest.count = 71
  ctx.castleShelf = { phase: 'complete', fleetProject: 21, site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3 }
  ctx.chests[0].contents.dirt = 2
  ctx.peerChestsAt = Date.now()
  ctx.peerChests = [{ x: 23, y: 65, z: 35, contents: { dirt: 71 }, at: Date.now() }]
  bot.entity.position = new Vec3(4, 65, 20)
  assert.equal(supplyTower(bot, ctx, 10), false)
  bot.entity.position = new Vec3(23, 65, 5)
  assert.equal(supplyTower(bot, ctx, 20), true)
  assert.equal(bot.pathfinder.goal.z, 35)
  bot.entity.position = new Vec3(23, 65, 34)
  assert.equal(supplyTower(bot, ctx, 18020), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dirt.count, 64)
  assert.equal(chest.count, 10)
})

for (const [y, kit] of [[85, 25], [101, 41]]) test('Gothic lead sizes the lift kit for failed approach at Y' + y, async t => {
  const { ctx, bot, dirt, chest } = setup(t)
  const st = ctx.castle
  Object.assign(st, { blueprintVersion: 200006, rot: 1, site: { x: 143, y: 64, z: -13 } })
  bot.username = 'lead'
  t.mock.method(fleet, 'roster', () => ['lead', 'helper'])
  fleet.memberIndex.mock.mockImplementation(() => 0)
  bot.entity.position = new Vec3(165, 64, 42)
  Object.assign(ctx.chests[0], { x: 166, y: 64, z: 43 })
  chest.count = 64
  assert.equal(supplyTower(bot, ctx, 10), false)
  const c = require('../src/behaviours/castle').litterCell(st, 93, 165, y, 49)
  st.blocked = { [`200006:${c.idx}`]: { why: 'stance', retired: true } }
  bot.username = 'helper'
  assert.equal(supplyTower(bot, ctx, 20), false)
  bot.username = 'lead'
  assert.equal(supplyTower(bot, ctx, 30), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dirt.count, kit)
  assert.equal(chest.count, 65 - kit)
  assert.equal(supplyTower(bot, ctx, 400000), false)
})

test('second supplier stocks for attached debris before any failed walk, using the nearest chest', async t => {
  const { ctx, bot, dirt, chest } = setup(t)
  Object.assign(ctx.castle, { blueprintVersion: 200006, rot: 1, site: { x: 143, y: 64, z: -13 } })
  bot.username = 'helper'
  t.mock.method(fleet, 'roster', () => ['lead', 'other', 'helper'])
  bot.entity.position = new Vec3(165, 64, 42)
  ctx.chests = [194, 166].map(x => ({ x, y: 65, z: 43, contents: { dirt: 64 } }))
  chest.count = 64
  bot.blockAt = position => ({ position, name: position.y === 103 ? 'tuff' : 'chest' })
  ctx.castleLitter = { pend: [{ x: 163, y: 103, z: 42, dy: 39, facade: true, sweepName: 'tuff' }] }
  assert.equal(supplyTower(bot, ctx, 10), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dirt.count, 43)
})
