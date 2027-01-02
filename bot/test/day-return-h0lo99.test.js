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

function farmDay(t) {
  const { bot, ctx } = fixture(t)
  ctx.work = true
  ctx.castle = { phase: 'complete', fleetProject: 1, site: { x: -10, y: 64, z: -10 }, rot: 0, blueprintVersion: 2 }
  ctx.farmBuild = { ordered: true }
  bot.inventory.items = () => [{ name: 'oak_log', count: 64 }]
  ctx.step = ''
  const floor = { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
  const read = bot.blockAt
  bot.blockAt = p => p.y === 63 ? { ...floor, position: p } : read(p)
  bot.world = { raycast: (_eye, _dir, len) => len > 6 ? floor : null }
  bot.entities.a = { id: 1, name: 'creeper', position: new Vec3(8.5, 61, 0.5) }
  bot.entities.b = { id: 2, name: 'zombie', position: new Vec3(11.5, 57, 0.5) }
  return { bot, ctx, floor }
}

test('daytime farm work continues over covered mobs but a mixed group still sends the bot home', async t => {
  const { bot, ctx } = farmDay(t)
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
  bot.entities.c = { name: 'skeleton', position: new Vec3(12, 64, 0) }
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
})

test('farm cover releases only the owned flee and checks the next creeper in the expanded band', t => {
  const { bot, ctx } = farmDay(t)
  const { fleeReflex } = require('../src/reflexes')
  ctx.lastHurtAt = Date.now()
  assert.ok(fleeReflex(bot, ctx))
  assert.ok(bot.pathfinder.goal)
  delete ctx.lastHurtAt
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(bot.pathfinder.goal, null)
  bot.entities.c = { id: 3, name: 'creeper', position: new Vec3(9.5, 64, 0.5) }
  assert.ok(fleeReflex(bot, ctx, { _snap: {}, _creeper: bot.entities.a }))
  assert.equal(ctx.fleeTargetId, 3)
  delete bot.entities.c
  const other = bot.pathfinder.goal = {}
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(bot.pathfinder.goal, other)
})

test('farm cover requires healthy daylight, complete evidence and distance beyond the immediate band', async t => {
  const { bot, ctx, floor } = farmDay(t)
  const { fleeReflex } = require('../src/reflexes')
  for (const change of [
    () => { bot.health = 11 },
    () => { bot.health = 20; bot.entity.onGround = false },
    () => { bot.entity.onGround = true; ctx.farmBuild.built = true },
    () => { ctx.farmBuild.built = false; bot.time.timeOfDay = 13000 },
    () => { bot.time.timeOfDay = 5000; bot.entities.a.position.x = 5.5 },
    () => { bot.entities.a.position.x = 8.5; floor.shapes = [] },
    () => { floor.shapes = [[0, 0, 0, 1, 1, 1]]; bot.world.raycast = () => null },
    () => { bot.world.raycast = () => { throw new Error('unknown') } },
  ]) {
    change()
    assert.ok(fleeReflex(bot, ctx))
  }
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
})

function sharedOrder(t) {
  const { bot, ctx } = farmDay(t)
  Object.assign(ctx.farmBuild, { fleetFarm: true, at: new Vec3(-244, 64, 0) })
  bot.health = bot.food = 17
  bot.entities = {}
  bot.inventory.items = () => [{ name: 'oak_log', count: 64 }, { name: 'wheat', count: 3 }]
  t.mock.method(require('../src/behaviours/craftany'), 'planCraft', () => ({ ok: true }))
  return { bot, ctx }
}

test('legacy owner farm at 17 health and 17 food defers a possible bread run, even one already started', async t => {
  const { bot, ctx } = sharedOrder(t)
  delete ctx.farmBuild.fleetFarm
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
  ctx.lastHurtAt = Date.now()
  assert.equal((await goal.decide(bot, ctx)).action, 'foodRecovery')
  require('../src/behaviours/food-recovery').run(bot, ctx)
  assert.ok(ctx.foodRecovery.valid)
  delete ctx.lastHurtAt
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
  assert.equal(ctx.foodRecovery.valid, false)
  assert.equal(ctx.foodRecoveryRetryAt, undefined)
  delete ctx.foodBreadRetryAt // fixture lacks a recipe book, make the same bread source available again
  bot.food = 5
  assert.equal((await goal.decide(bot, ctx)).action, 'foodRecovery')
})

for (const project of [{ adopted: true }, { fleetProject: 1 }]) {
  test('daytime delivery over a covered cave at a ' + (project.adopted ? 'personal' : 'fleet') + ' castle', t => {
    const { bot, ctx, floor } = farmDay(t)
    const { fleeReflex } = require('../src/reflexes')
    delete ctx.farmBuild
    delete ctx.castle.fleetProject
    Object.assign(ctx.castle, project)
    ctx.bring = { name: 'carrot', want: 1, phase: 'find' }
    const walk = bot.pathfinder.goal = {}
    const threat = bot.entities.a
    for (const x of [8, 5, 6, 8, 4]) {
      threat.position = bot.entity.position.offset(x, -6, 0)
      assert.equal(fleeReflex(bot, ctx), false)
      assert.equal(bot.pathfinder.goal, walk)
    }
    bot.entities.c = { id: 3, name: 'creeper', position: bot.entity.position.offset(9, 0, 0) }
    assert.ok(fleeReflex(bot, ctx, { _snap: {}, _creeper: threat }))
    assert.equal(ctx.fleeTargetId, 3)
    delete bot.entities.c
    threat.position = bot.entity.position.offset(0, -6, 0)
    assert.ok(fleeReflex(bot, ctx))
    threat.position = bot.entity.position.offset(5, -6, 0)
    for (const change of [
      () => { ctx.lastHurtAt = Date.now() },
      () => { delete ctx.lastHurtAt; bot.time.timeOfDay = 13000 },
      () => { bot.time.timeOfDay = 5000; bot.world.raycast = () => null },
      () => { bot.world.raycast = () => ({ ...floor, shapes: [] }) },
      () => { bot.world.raycast = () => floor; ctx.bring = null },
    ]) {
      change()
      assert.ok(fleeReflex(bot, ctx))
    }
  })
}

function fenceWalk(t) {
  const { bot, ctx } = fixture(t)
  ctx.work = true
  ctx.castle = { phase: 'complete', adopted: true, site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3 }
  ctx.home = require('../src/residence').castleHome(ctx.castle)
  ctx.step = 'castle'
  bot.entity.position = new Vec3(30.1, 65, 13.1)
  bot.pathfinder.goal = ctx.castleGoal = {}
  const floor = { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
  const read = bot.blockAt
  bot.blockAt = p => p.y === 64 ? { ...floor, position: p } : read(p)
  bot.world = { raycast: () => floor }
  bot.entities.a = { name: 'enderman', position: new Vec3(31, 58, 15) }
  bot.entities.b = { name: 'enderman', position: new Vec3(32, 59, -1) }
  return { bot, ctx }
}

test('a live castle approach continues above distant covered endermen', async t => {
  const { bot, ctx } = fenceWalk(t)
  assert.notEqual((await goal.decide(bot, ctx)).action, 'gohome')
})

test('a distant covered skeleton alongside the two cave endermen does not reset a castle walk', async t => {
  const { bot, ctx } = fenceWalk(t)
  bot.entities.c = { name: 'skeleton', position: new Vec3(33, 60, -1) }
  assert.notEqual((await goal.decide(bot, ctx)).action, 'gohome')
  bot.entities.c.position.z = 10
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
})

for (const why of ['unseen floor', 'other goal', 'mixed group', 'hurt', 'close', 'exposed']) {
  test('castle still retreats with ' + why, async t => {
    const { bot, ctx } = fenceWalk(t)
    if (why === 'unseen floor') bot.blockAt = () => null
    if (why === 'other goal') bot.pathfinder.goal = {}
    if (why === 'mixed group') bot.entities.c = { name: 'skeleton', position: new Vec3(31, 65, 15) }
    if (why === 'hurt') ctx.lastHurtAt = Date.now()
    if (why === 'close') bot.entities.a.position.y = 61
    if (why === 'exposed') bot.world.raycast = () => null
    assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
  })
}

function guardedDoor(t, secondOffset, dz = -2) {
  const { bot, ctx } = fixture(t)
  const residence = require('../src/residence')
  const { fleeReflex } = require('../src/reflexes')
  ctx.work = true
  ctx.castle = { phase: 'complete', fleetProject: 1, site: { x: -10, y: 64, z: -10 }, rot: 0, blueprintVersion: 2 }
  ctx.home = residence.castleHome(ctx.castle)
  bot.time.timeOfDay = 15000
  const out = residence.of(ctx.home).entrance(ctx.home).outside
  let threat = bot.entities[33] = { id: 33, name: 'creeper', position: new Vec3(out.x + 0.5, out.y - 3, out.z + dz) }
  bot.entity.position = threat.position.offset(0, 3, -13)
  ctx.step = 'gohome'
  const walk = () => home.gohome(bot, ctx, null, {})
  const retreat = () => {
    bot.entity.position = threat.position.offset(0, 3, dz < -10 ? -4 : -6)
    assert.ok(fleeReflex(bot, ctx, { _snap: {}, _creeper: threat }))
    bot.entity.position = threat.position.offset(0, 3, -13)
    assert.equal(fleeReflex(bot, ctx, { _snap: {}, _creeper: threat }), false)
  }
  walk()
  retreat()
  walk()
  assert.equal(ctx.gohome.phase, 'walk')
  if (secondOffset) {
    threat = bot.entities[34] = { ...threat, id: 34, position: threat.position.offset(secondOffset, 0, 0) }
  }
  retreat()
  return { bot, ctx, threat, walk, retreat }
}

test('four interruptions at a distant route hazard spend the castle walk budget', t => {
  const { ctx, walk, retreat } = guardedDoor(t, 0, -12)
  for (let i = 0; i < 2; i++) {
    walk()
    assert.equal(ctx.gohome.phase, 'walk')
    retreat()
  }
  walk()
  assert.equal(ctx.gohome.phase, 'failed')
})

test('repeated retreats inside the ten-block castle guard range stop the return', t => {
  const { ctx, walk } = guardedDoor(t, 0, -7)
  walk()
  assert.equal(ctx.gohome.phase, 'failed')
})

test('alternating creepers at one entrance count as repeated retreats', t => {
  const { ctx, walk } = guardedDoor(t, 0.8)
  walk()
  assert.equal(ctx.gohome.phase, 'failed')
})

test('different approaches do not combine unrelated creeper retreats', t => {
  const { ctx, walk } = guardedDoor(t, 4)
  walk()
  assert.equal(ctx.gohome.phase, 'walk')
})

test('repeated retreats from the castle entrance spend the night walk budget and yield to shelter', async t => {
  const { bot, ctx, walk } = guardedDoor(t)
  for (let i = 0; i < 6; i++) {
    walk()
    assert.equal(ctx.gohome.phase, 'failed')
    assert.equal(ctx.shelterLeg, null)
    const next = await goal.decide(bot, ctx)
    if (next.action === 'shelter') return
    assert.equal(next.action, 'gohome')
  }
  assert.fail('still returning to the guarded door')
})

for (const change of ['departed', 'moved', 'expired']) test(`castle entry resumes when the creeper mark is ${change}`, t => {
  const { bot, ctx, threat, walk } = guardedDoor(t)
  if (change === 'departed') delete bot.entities[33]
  if (change === 'moved') threat.position = threat.position.offset(0, -8, 0)
  if (change === 'expired') ctx.homeFlee.until = Date.now() - 1
  walk()
  assert.equal(ctx.gohome.phase, 'walk')
  assert.equal(ctx.lastGoalKey, 'gohome-walk')
})

for (const mode of ['owned', 'replaced', 'stale', 'exposed', 'mining', 'hurt']) {
  test('stone chest walk over cave endermen — ' + mode, async t => {
    const { bot, ctx } = fenceWalk(t)
    ctx.step = 'castlefetch'
    ctx.castleFetchGoal = bot.pathfinder.goal
    ctx.lastGoalKey = mode === 'mining' ? 'mine:castlefetch' : 'castlefetch-chest:20,65,-4'
    ctx.castleFetch = { kind: 'stone', chestKey: ctx.lastGoalKey }
    if (mode === 'replaced') bot.pathfinder.goal = {}
    if (mode === 'stale') ctx.castleFetch.chestKey = null
    if (mode === 'exposed') bot.world.raycast = () => null
    if (mode === 'hurt') ctx.lastHurtAt = Date.now()
    const result = await goal.decide(bot, ctx)
    assert.equal(result.action === 'gohome', mode !== 'owned')
  })
}

for (const step of ['farm', 'farmbuild']) {
  test(`daytime work selection gives a fresh autonomous ${step} replant a bounded turn`, async t => {
    const { bot, ctx } = fixture(t)
    ctx.step = step
    ctx.farm = { replant: { ticks: 1 }, replantUntil: Date.now() + 5000 }
    ctx.taskPlanStep = 'beds'
    assert.equal((await goal.decide(bot, ctx)).action, step)
    ctx.farm.replantUntil = Date.now() - 1
    assert.equal((await goal.decide(bot, ctx)).action, 'beds')
  })
}

test('castle retreat that lands inside ends the outside walk', t => {
  const { bot, ctx, walk } = guardedDoor(t)
  const layout = require('../src/residence').of(ctx.home)
  const p = layout.entrance(ctx.home).inside
  bot.entity.position = new Vec3(p.x + 0.5, p.y, p.z + 0.5)
  assert.ok(layout.interior(ctx.home, bot.entity.position))
  bot.blockAt = position => ({ position, name: 'oak_door', getProperties: () => ({ open: false }) })
  walk()
  assert.equal(ctx.gohome.phase, 'done')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.shelterLeg, null)
})

for (const danger of ['close', 'hurt']) test('a starving worker passes a distant warning on a food walk until ' + danger, async t => {
  const { bot, ctx } = sharedOrder(t)
  bot.health = 9
  bot.food = 0
  assert.equal((await goal.decide(bot, ctx)).action, 'foodRecovery')
  ctx.foodRecovery = { valid: true, phase: 'harvest' }
  bot.entities.a = { name: 'zombie', position: bot.entity.position.offset(12, 0, 0) }
  assert.equal((await goal.decide(bot, ctx)).action, 'foodRecovery')
  if (danger === 'hurt') ctx.lastHurtAt = Date.now()
  else bot.entities.a.position = bot.entity.position.offset(4, 0, 0)
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
})

test('the early dusk warning defers the return only while starving', async t => {
  const { bot, ctx } = sharedOrder(t)
  bot.health = 9
  bot.food = 0
  assert.equal((await goal.decide(bot, ctx)).action, 'foodRecovery')
  ctx.foodRecovery = { valid: true, phase: 'harvest' }
  bot.time.timeOfDay = 11000
  assert.equal((await goal.decide(bot, ctx)).action, 'foodRecovery')
  bot.food = 12
  assert.equal((await goal.decide(bot, ctx)).action, 'gohome')
})

for (const mode of ['covered', 'visible', 'hurt', 'unfinished', 'outside', 'deep drowned', 'near drowned', 'visible drowned']) {
  test('lighthouse departure through the shelved residence: ' + mode, async t => {
    const { bot, ctx } = fenceWalk(t)
    ctx.castleShelf = ctx.castle
    ctx.castle = { phase: 'complete', site: { x: -36, y: 65, z: -12 }, rot: 2, blueprintVersion: 92004 }
    bot.entity.position = new Vec3(35.1, 63, 11.3)
    const floor = bot.blockAt(new Vec3(35, 64, 11))
    bot.blockAt = p => ({ ...floor, position: p })
    bot.entities.a.position = new Vec3(31, 57, 14)
    bot.entities.b.position = new Vec3(32, 57, 4)
    if (mode === 'visible') bot.world.raycast = () => null
    if (mode === 'hurt') ctx.lastHurtAt = Date.now()
    if (mode === 'unfinished') ctx.castleShelf.phase = 'build'
    if (mode === 'outside') bot.entity.position.x = 41
    if (mode.endsWith('drowned')) {
      bot.entity.position = new Vec3(33.5, 63, 10.5)
      bot.entities.a.position = new Vec3(31, 58, 15)
      bot.entities.b.position = new Vec3(32, 59, -1)
      bot.entities.c = { name: 'drowned', position: new Vec3(38, 54, 22) }
      if (mode === 'near drowned') bot.entities.c.position = new Vec3(38, 58, 12)
      if (mode === 'visible drowned') bot.world.raycast = (eye, dir) => dir.x > 0 ? null : floor
    }
    assert.equal((await goal.decide(bot, ctx)).action === 'gohome', mode !== 'covered' && mode !== 'deep drowned')
  })
}

for (const mode of ['depart', 'near', 'hurt', 'weak']) {
  test('active tower lift crossing above the cave ' + mode, async t => {
    const { bot, ctx } = fenceWalk(t)
    ctx.castleShelf = ctx.castle
    ctx.castle = { phase: 'complete', site: { x: -36, y: 65, z: -12 }, rot: 2, blueprintVersion: 92004, fleetProject: 20, upkeepOwed: true }
    bot.entity.position = new Vec3(33.5, 64.8, 10.5)
    bot.entity.onGround = false
    bot.pathfinder.goal = { tidyWalk: true }
    if (mode === 'hurt') ctx.lastHurtAt = Date.now()
    if (mode === 'weak') bot.health = 12
    if (mode === 'near') {
      bot.entities.a.position = new Vec3(32, 64, 10)
      bot.entities.b.position = new Vec3(35, 64, 11)
    }
    assert.equal((await goal.decide(bot, ctx)).action === 'gohome', mode !== 'depart')
  })
}

for (const step of ['farmbuild', 'carpet']) for (const mode of ['approach', 'construction', 'upkeep', 'near', 'hurt', 'weak', 'dusk']) {
  if (step === 'carpet' && ['construction', 'upkeep'].includes(mode)) continue
  test('daytime ' + step + ' trip over cave endermen ' + mode, async t => {
    const { bot, ctx } = fixture(t)
    ctx.work = true
    ctx.step = step
    const site = { x: 14, y: 64, z: 12 }
    if (step === 'farmbuild') ctx.farmBuild = { ordered: true, pasture: true, built: mode === 'upkeep', site }
    if (mode === 'construction') site.prep = []
    bot.entities.a = { name: 'enderman', position: new Vec3(10, 58, 6) }
    bot.entities.b = { name: 'enderman', position: new Vec3(10, 57, 6) }
    bot.entities.c = { name: 'enderman', position: new Vec3(4, 60, -1) }
    if (mode === 'near') {
      bot.entities.a.position = new Vec3(1, 64, 1)
      bot.entities.b.position = new Vec3(2, 64, 2)
    }
    if (mode === 'hurt') ctx.lastHurtAt = Date.now()
    if (mode === 'weak') bot.health = 12
    if (mode === 'dusk') bot.time.timeOfDay = 11000
    const action = (await goal.decide(bot, ctx)).action
    assert.equal(action, ['approach', 'construction', 'upkeep'].includes(mode) ? step : 'gohome')
  })
}

test('healthy carpet trip passes a covered zombie but keeps surface defense', t => {
  const { bot, ctx, floor } = farmDay(t)
  const { buildState } = require('../src/perception')
  ctx.step = 'carpet'
  delete ctx.farmBuild
  bot._tickerCtx = ctx
  const buried = { id: 2, name: 'zombie', position: bot.entity.position.offset(0, -3, 3) }
  bot.entities = { buried }
  bot.world.raycast = () => floor
  const target = () => buildState(bot).hostile
  assert.equal(target(), null)
  const surface = { id: 3, name: 'zombie', position: bot.entity.position.offset(5, 0, 0) }
  bot.entities.surface = surface
  assert.equal(target(), surface)
  ctx.lastHurtAt = Date.now()
  assert.equal(target(), buried)
  delete ctx.lastHurtAt
  bot.world.raycast = () => null
  assert.equal(target(), buried)
})

for (const step of ['castle', 'gocastle']) for (const mode of ['covered', 'visible', 'near', 'hurt', 'weak', 'parked']) {
  test('fleet lighthouse body trip ' + step + ' ' + mode, async t => {
    const { bot, ctx } = fenceWalk(t)
    ctx.step = step
    ctx.castleShelf = ctx.castle
    ctx.castle = { phase: 'body', site: { x: 226, y: 67, z: 76 }, rot: 0, blueprintVersion: 60004, fleetProject: 22, parked: mode === 'parked' }
    bot.entity.position = new Vec3(35, 65, 20)
    bot.entities.b = { name: 'creeper', position: new Vec3(44, 56, 25) }
    if (mode === 'visible') bot.world.raycast = (eye, dir) => dir.x > 0 ? null : bot.blockAt(new Vec3(35, 64, 20))
    if (mode === 'near') bot.entities.b.position = new Vec3(36, 61, 20)
    if (mode === 'hurt') ctx.lastHurtAt = Date.now()
    if (mode === 'weak') bot.health = 12
    assert.equal((await goal.decide(bot, ctx)).action === 'gohome', mode !== 'covered')
  })
}

for (const phase of ['prep', 'body']) test(phase + ' fleet ignores only confirmed covered cave targets in daylight (28gn)', t => {
  const { bot, ctx, floor } = farmDay(t)
  const { buildState } = require('../src/perception')
  ctx.castle = { phase, fleetProject: 23 }
  ctx.step = 'castle'
  bot._tickerCtx = ctx
  const buried = { id: 2582750, name: 'zombie', position: bot.entity.position.offset(1, -4, 1) }
  bot.entities = { buried }
  const target = () => buildState(bot).hostile
  bot.world.raycast = () => floor
  assert.equal(target(), null)
  buried.name = 'skeleton'
  assert.equal(target(), null)
  buried.name = 'spider'
  assert.equal(target(), buried)
  buried.name = 'zombie'
  ctx.lastHurtAt = Date.now()
  assert.equal(target(), buried)
  delete ctx.lastHurtAt
  bot.world.raycast = () => null
  assert.equal(target(), buried)
  bot.world.raycast = () => floor
  buried.position = bot.entity.position.offset(1, 0, 1)
  assert.equal(target(), buried)
})

test('Gothic return backs off the north fence and crosses at the loaded gate', t => {
  const { bot, ctx } = fixture(t)
  ctx.step = 'gohome'
  ctx.castle = { phase: 'complete', fleetProject: 1, site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006 }
  ctx.home = require('../src/residence').castleHome(ctx.castle)
  bot.time.timeOfDay = 15000
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (p.y === 63) b.shapes = [[0, 0, 0, 1, 1, 1]]
    if (p.y === 64 && p.z === -7) b.name = p.x === 173 ? 'birch_fence_gate' : 'birch_fence'
    return b
  }
  function walk(x, z) {
    bot.entity.position = new Vec3(x, 64, z)
    home.gohome(bot, ctx)
    const g = bot.pathfinder.goal
    return [g.x, g.z]
  }
  assert.deepEqual(walk(200.5, -6.9), [200, -8])
  ctx.gohome.via = new Vec3(211, 64, -9)
  ctx.gohome.viaDone = false
  assert.deepEqual(walk(200.5, -7.5), [173, -8])
  assert.deepEqual(walk(173.5, -7.5), [173, -6])
  assert.deepEqual(walk(173.5, -5.5), [208, 32])
})

for (const mode of ['covered', 'visible', 'near', 'hurt', 'weak', 'other']) {
  test('glazing supply route above cave mobs ' + mode, async t => {
    const { bot, ctx } = fenceWalk(t)
    ctx.step = 'castlefetch'
    ctx.stepPick = { step: ctx.step, why: 'castle-glazing' }
    ctx.castleFetch = { kind: mode === 'other' ? 'stairs' : 'pane' }
    bot.entities.b = { name: 'creeper', position: new Vec3(40, 58, 12) }
    if (mode === 'visible') bot.world.raycast = () => null
    if (mode === 'near') bot.entities.b.position = new Vec3(31, 61, 13)
    if (mode === 'hurt') ctx.lastHurtAt = Date.now()
    if (mode === 'weak') bot.health = 12
    assert.equal((await goal.decide(bot, ctx)).action === 'gohome', mode !== 'covered')
  })
}
