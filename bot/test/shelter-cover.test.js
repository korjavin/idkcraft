'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { setup, names, key } = require('./fixtures/fleet-castle')
const fleet = require('../src/fleet-castle')
const home = require('../src/behaviours/home')
const cover = require('../src/shelter-cover')
const shaft = require('../src/shaft-egress')

function fixture(t) {
  const { client, blocks } = setup(t)
  const { bot, ctx, ticker } = client(names[0])
  ticker.work()
  ctx.castle = { ...fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  ctx.step = 'shelter'
  ctx.shelter = { perched: true, pillared: true }
  ctx.inShelter = true
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.entity.onGround = true
  bot.health = 7
  bot.time.timeOfDay = 15000
  bot.players = {}
  bot.entities = {}
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p)
    return { ...b, stateId: b.name === 'air' ? 0 : 1, shapes: b.name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }
  }
  blocks.set('0,63,0', 'grass_block')
  for (let x = 3; x <= 5; x++) for (let z = -1; z <= 1; z++) blocks.set(key(new Vec3(x, 67, z)), 'oak_planks')
  return { bot, ctx, ticker, blocks }
}

function routine(t) {
  const f = fixture(t)
  f.bot.health = 20
  f.bot.food = 20
  Object.assign(f.bot.game, { minY: 0, height: 100 })
  Object.assign(f.ctx, { shelter: {}, inShelter: false, stepStatus: 'running' })
  return f
}

test('a healthy ordinary shelter uses an existing roof with an exact dry route back to sky', t => {
  const { bot, ctx } = routine(t)
  for (let i = 0; i < 4; i++) {
    home.shelter(bot, ctx, null, {})
    assert.equal(ctx.lastGoalKey, 'shelter-roof')
    assert.equal(ctx.inShelter, false)
    const goal = bot.pathfinder.goal
    assert.deepEqual([goal.x, goal.y, goal.z], [i + 1, 64, 0])
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  home.shelter(bot, ctx, null, {})
  assert.equal(cover.sheltered(bot, ctx), true)
  assert.equal(ctx.inShelter, true)
  assert.deepEqual(ctx.shelter.cover.returnPath.map(p => p.x), [4, 3, 2, 1, 0])
  assert.equal(ctx.shelter.dig, undefined)
  bot.time.timeOfDay = 1000
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.cover, null)
  assert.equal(ctx.inShelter, false)
  assert.equal(ctx.stepStatus, 'done')
  assert.deepEqual(bot.placed, [])
})

test('a fresh healthy shelter already under a roof can certify a loaded short exit', t => {
  const { bot, ctx } = routine(t)
  bot.entity.position = new Vec3(4.5, 64, 0.5)
  assert.equal(cover.tick(bot, ctx, false), 'roof')
  assert.ok(ctx.shelter.cover.returnPath.length > 1)
  assert.equal(cover.sheltered(bot, ctx), true)
})

test('a known usable bed keeps priority over a healthy worker’s reversible roof', t => {
  const { bot, ctx, blocks } = routine(t)
  const foot = new Vec3(-2, 64, 0)
  blocks.set(key(foot), 'white_bed')
  blocks.set(key(foot.offset(0, 0, -1)), 'white_bed')
  ctx.castle.siteBed = foot
  bot.sleep = async () => {}
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.phaseLogged, 'field-bed')
  assert.equal(ctx.shelter.fieldKnown, true)
  assert.deepEqual(ctx.shelter.fieldBed.foot, foot)
  assert.equal(ctx.shelter.cover, undefined)
})

test('routine roof admission preserves emergency cover and current shelter or ownership', async t => {
  for (const reason of ['covered exit', 'unknown sky', 'field bed', 'armed dig', 'paused', 'melee']) await t.test(reason, sub => {
    const { bot, ctx } = routine(sub)
    let state = {}
    if (reason === 'covered exit' || reason === 'unknown sky') {
      const read = bot.blockAt
      bot.blockAt = p => {
        if (p.y !== 73) return read(p)
        if (reason === 'unknown sky') return null
        return { name: 'dirt', stateId: 1, position: p, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
      }
    }
    if (reason === 'field bed') {
      ctx.sleepInFlight = true
      home.shelter(bot, ctx, null, state)
      assert.equal(ctx.shelter.phaseLogged, 'field-bed')
    }
    const dig = { walk: { x: 9, y: 64, z: 0 } }
    if (reason === 'armed dig') ctx.shelter.dig = dig
    if (reason === 'paused') ctx.paused = true
    if (reason === 'melee') state = { hostile: true, hostile_distance: 2 }
    assert.equal(cover.tick(bot, ctx, false, state), false)
    assert.ok(!ctx.shelter.cover)
    if (reason === 'armed dig') assert.equal(ctx.shelter.dig, dig)
    if (reason === 'covered exit' || reason === 'unknown sky') assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
    assert.deepEqual(bot.placed, [])
  })
})

test('routine cover rechecks the way back even when the remaining path to shelter is clear', async t => {
  for (const reason of ['changed floor', 'visitor', 'roof corner', 'stop']) await t.test(reason, sub => {
    const { bot, ctx, blocks } = routine(sub)
    assert.equal(cover.tick(bot, ctx, false), 'roof-walk')
    bot.entity.position = new Vec3(1.5, 64, 0.5)
    assert.equal(cover.tick(bot, ctx, false), 'roof-walk')
    if (reason === 'changed floor') blocks.set('0,63,0', 'water')
    if (reason === 'visitor') bot.players.Visitor = { entity: { position: new Vec3(0.5, 64, 0.5) } }
    if (reason === 'roof corner') blocks.delete('3,67,-1')
    if (reason === 'stop') ctx.paused = true
    assert.equal(cover.tick(bot, ctx, false), false)
    assert.equal(ctx.shelter.cover, null)
    assert.equal(bot.pathfinder.goal, null)
  })
})

test('a wounded fleet worker takes short observed dry steps to full cover and rechecks the roof', t => {
  const { bot, ctx, blocks } = fixture(t)
  const body = require('../src/body')
  body.claimBody(bot, ctx, 'shelter')
  for (let i = 0; i < 4; i++) {
    home.shelter(bot, ctx, null, {})
    assert.equal(ctx.inShelter, false, 'walking has not reached cover')
    const goal = bot.pathfinder.goal
    body.claimBody(bot, ctx, body.pickOwner(ctx))
    assert.equal(bot.pathfinder.goal, goal, 'the following work tick retains the live roof waypoint')
    assert.equal(goal, ctx.temporaryEgressGoal)
    assert.deepEqual([goal.x, goal.y, goal.z], [i + 1, 64, 0])
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  home.shelter(bot, ctx, null, {})
  assert.equal(cover.sheltered(bot, ctx), true)
  assert.equal(ctx.inShelter, true)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.shelter.perched, false)
  blocks.delete('5,67,1')
  assert.equal(cover.sheltered(bot, ctx), false)
  assert.equal(cover.tick(bot, ctx, true), false)
  assert.deepEqual(bot.placed, [])
})

test('a missing roof corner, an occupied next step or a changed footing cannot qualify the walk', t => {
  const { bot, ctx, blocks } = fixture(t)
  blocks.delete('3,67,-1')
  assert.equal(cover.tick(bot, ctx, true), false)
  blocks.set('3,67,-1', 'oak_planks')
  ctx.shelter.coverRetryAt = 0
  assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
  bot.players.Visitor = { entity: { position: new Vec3(1.5, 64, 0.5) } }
  assert.equal(cover.tick(bot, ctx, true), false)
  assert.equal(bot.pathfinder.goal, null)
  delete bot.players.Visitor
  ctx.shelter.coverRetryAt = 0
  assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
  blocks.set('1,63,0', 'water')
  assert.equal(cover.tick(bot, ctx, true), false)
  assert.equal(bot.pathfinder.goal, null)
})

test('a grounded bounding box crossing the downward edge retains only its verified waypoint', t => {
  const { bot, ctx, blocks } = fixture(t)
  blocks.set('1,64,0', 'stone')
  assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
  bot.entity.position = new Vec3(1.5, 65, 0.5)
  assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
  const lower = bot.pathfinder.goal
  assert.deepEqual([lower.x, lower.y, lower.z], [2, 64, 0])
  bot.entity.position = new Vec3(2.1, 65, 0.5)
  assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
  assert.equal(bot.pathfinder.goal, lower)
  bot.entity.position.y = 64
  assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
  assert.equal(bot.pathfinder.goal.x, 3)
})

test('an active field bed releases the roof walk without replacing the bed action', t => {
  const { bot, ctx } = fixture(t)
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'shelter-roof')
  ctx.sleepInFlight = true
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.phaseLogged, 'field-bed')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.shelter.cover, null)
})

function repillar(t) {
  const f = fixture(t)
  const { bot, ctx, blocks } = f
  blocks.set('0,63,0', 'dirt')
  bot.entity.position = new Vec3(-0.5, 66, -0.5)
  blocks.set('-1,64,-1', 'dirt')
  blocks.set('-1,65,-1', 'dirt')
  ctx.shelter = { descendTried: true, pillarAt: { x: -0.5, z: -0.5 } }
  ctx.recovery = { action: 'pillar_up', status: 'done' }
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.perched, true)
  return f
}

test('a grounded drop inside the pillar radius starts a dry roof walk and releases at dawn', t => {
  const { bot, ctx } = repillar(t)
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.entity.onGround = false
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.perched, true)
  bot.entity.onGround = true
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'shelter-roof')
  assert.equal(bot.pathfinder.goal.x, 1)
  assert.equal(ctx.inShelter, false)
  assert.equal(ctx.shelter.perched, false)
  bot.time.timeOfDay = 1000
  home.shelter(bot, ctx, null, {})
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.stepStatus, 'done')
})

test('a drop into a shallow depression can step up toward a verified roof', t => {
  const { bot, ctx, blocks } = repillar(t)
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  for (const cell of ['1,64,0', '-1,64,0', '0,64,1', '0,64,-1']) blocks.set(cell, 'dirt')
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.perched, false)
  assert.equal(ctx.inShelter, false)
  const goal = bot.pathfinder.goal
  assert.deepEqual([goal.x, goal.y, goal.z], [1, 65, 0])
  assert.deepEqual(bot.placed, [])
})

test('damage on a level dirt landing rechecks cover even above the emergency threshold', t => {
  const { bot, ctx, blocks } = fixture(t)
  blocks.set('0,63,0', 'dirt')
  bot.health = 20
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.perched, true)
  bot.health = 17
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'shelter-roof')
})

test('damage alone preserves an isolated pillar and owned footing, a confirmed drop to a built floor does not', t => {
  const { bot, ctx } = repillar(t)
  bot.health--
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.perched, true)
  ctx.placedByBot = new Set(['-1,65,-1', '0,63,0'])
  bot.health--
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.perched, true)
  assert.equal(ctx.inShelter, true)
  assert.ok(!bot.pathfinder.goal)
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'shelter-roof')
})

test('a lost perch without a complete roof stays open to combat and retries cover without digging', t => {
  const { bot, ctx, blocks } = repillar(t)
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  blocks.delete('5,67,1')
  for (let i = 0; i < 92; i++) home.shelter(bot, ctx, null, {})
  assert.equal(ctx.inShelter, false)
  assert.equal(home.shelterOpen(ctx), true)
  assert.ok(ctx.shelter.coverRetryAt > Date.now())
  assert.ok(!ctx.shelter.dig && !ctx.recovery && !bot.pathfinder.goal)
  assert.deepEqual(bot.placed, [])
  blocks.set('5,67,1', 'oak_planks')
  ctx.shelter.coverRetryAt = 0
  home.shelter(bot, ctx, null, { hostile: true, hostile_distance: 2 })
  assert.ok(!bot.pathfinder.goal)
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'shelter-roof')
  assert.deepEqual(ctx.shelter.pillarAt, { x: 0.5, z: 0.5 })
  blocks.delete('5,67,1')
  home.shelter(bot, ctx, null, {})
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.inShelter, false)
  assert.ok(!ctx.shelter.dig && !ctx.recovery)
})

test('true perches, owned shelters, close combat and explicit orders retain their priority', t => {
  const { bot, ctx, blocks } = fixture(t)
  blocks.set('0,63,0', 'cobblestone')
  assert.equal(cover.tick(bot, ctx, true), false)
  assert.equal(ctx.shelter.perched, true)
  blocks.set('0,63,0', 'grass_block')
  ctx.placedByBot = new Set(['0,63,0'])
  assert.equal(cover.tick(bot, ctx, true), false)
  ctx.placedByBot.clear()
  ctx.shelter.dugIn = true
  assert.equal(cover.tick(bot, ctx, true), false)
  ctx.shelter.dugIn = false
  const reserved = t.mock.method(shaft, 'reserved', () => true)
  assert.equal(cover.tick(bot, ctx, true), false)
  reserved.mock.restore()
  assert.equal(cover.tick(bot, ctx, true, { hostile: {}, hostile_distance: 2 }), false)
  ctx.bring = { by: 'owner' }
  assert.equal(cover.tick(bot, ctx, true), false)
  ctx.bring = null
  assert.equal(cover.tick(bot, ctx, false), false)
  assert.equal(cover.tick(bot, ctx, true), 'roof-walk')
  const other = { x: 15, y: 64, z: 0 }
  bot.pathfinder.goal = other
  assert.equal(cover.tick(bot, ctx, true), false)
  assert.equal(bot.pathfinder.goal, other)
  assert.deepEqual(bot.placed, [])
})

test('calm fleet declines a fresh unjournaled descent and can use new surface cover', t => {
  const { bot, ctx, blocks } = routine(t)
  bot.supportsGuardedDig = true
  const roof = [...blocks.keys()].filter(k => k.split(',')[1] === '67')
  for (const k of roof) blocks.delete(k)
  const work = { x: 9, y: 64, z: 0 }
  bot.pathfinder.goal = work
  ctx.shelter.dig = { walk: { x: 2, y: 64, z: 0, goal: {} } }
  const dig = t.mock.method(require('../src/behaviours/recover'), 'digInRun', () => assert.fail('new descent'))
  t.mock.method(shaft, 'futureShelterExit', () => false) // h0lo.15: no verified-exit spot to fall to
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.phaseLogged, 'exposed-no-recoverable-descent')
  assert.equal(ctx.inShelter, false)
  assert.equal(bot.pathfinder.goal, work)
  assert.equal(ctx.shelter.dig, null)
  for (let i = 0; i < 3; i++) home.shelter(bot, ctx, null, {})
  assert.ok(ctx.shelter.coverRetryAt > now)
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(home.shelterOpen(ctx), true)
  ctx.paused = true
  home.shelter(bot, ctx, null, { hostile: true, hostile_distance: 2 })
  assert.equal(bot.pathfinder.goal, work)
  assert.equal(ctx.inShelter, false)
  ctx.paused = false
  for (const k of roof) blocks.set(k, 'oak_planks')
  now = ctx.shelter.coverRetryAt + 1
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.lastGoalKey, 'shelter-roof')
  assert.deepEqual(bot.placed, [])
})

test('an immediate threat can rearm emergency shelter after a calm pillar failure', t => {
  const { bot, ctx } = routine(t)
  bot.supportsGuardedDig = true
  ctx.shelter.bandTried = true
  ctx.shelter.refailTried = true
  const recover = require('../src/behaviours/recover')
  ctx.recovery = { action: 'pillar_up', status: 'failed:no-scaffold' }
  t.mock.method(recover, 'run', (_bot, c) => { c.recovery.status = 'failed:no-scaffold' })
  const dig = t.mock.method(recover, 'digInRun', () => 'running')
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.openShaftRefused, true)
  assert.equal(dig.mock.callCount(), 0)
  home.shelter(bot, ctx, null, { hostile: true, hostile_distance: 2, hostile_reachable: true })
  assert.equal(dig.mock.callCount(), 1)
  assert.equal(ctx.shelter.openShaftRefused, false)
})

test('water entering a refused shelter stance resumes the ordinary swim to dry ground', t => {
  const { bot, ctx, blocks } = routine(t)
  bot.supportsGuardedDig = true
  ctx.shelter.dig = {}
  const dig = t.mock.method(require('../src/behaviours/recover'), 'digInRun', () => assert.fail('new descent'))
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.openShaftRefused, true)
  blocks.set('0,64,0', 'water')
  home.shelter(bot, ctx, null, {})
  assert.equal(ctx.shelter.phaseLogged, 'swim')
  assert.match(ctx.lastGoalKey, /^shelter-dry/)
  assert.equal(ctx.inShelter, false)
  assert.equal(dig.mock.callCount(), 0)
})

test('surface refusal distinguishes a rejected first break from a committed shelter', async t => {
  for (const stage of ['solid after attempt', 'confirmed air', 'lower feet', 'busy']) await t.test(stage, t => {
    const { bot, ctx, blocks } = routine(t)
    bot.supportsGuardedDig = true
    ctx.shelter.dig = { digs: 1, floor0: 64, digInFlight: stage === 'busy' }
    if (stage === 'confirmed air') blocks.set('0,63,0', 'air')
    if (stage === 'lower feet') bot.entity.position.y--
    const drive = t.mock.method(require('../src/behaviours/recover'), 'digInRun', () => 'running')
    home.shelter(bot, ctx, null, {})
    assert.equal(drive.mock.callCount(), stage === 'solid after attempt' ? 0 : 1)
    assert.equal(ctx.inShelter, stage !== 'solid after attempt')
  })
})

test('h0lo.14: calm fleet castle-band walk-off with a verified exit is driven the same tick, not dropped', async t => {
  for (const exit of [true, false]) await t.test(`exit=${exit}`, t => {
    const { bot, ctx, blocks } = routine(t)
    bot.supportsGuardedDig = true
    for (const k of [...blocks.keys()].filter(k => k.split(',')[1] === '67')) blocks.delete(k)
    t.mock.method(require('../src/castle'), 'nightBand', () => true)
    t.mock.method(shaft, 'futureShelterExit', () => exit)
    const drive = t.mock.method(require('../src/behaviours/recover'), 'digInRun', () => 'running')
    home.shelter(bot, ctx, null, {})
    assert.equal(ctx.shelter.offCastle, true)
    if (!exit) {
      // Unverified pit: the declared calm refusal (surface cover retries), no dig.
      assert.equal(ctx.shelter.openShaftRefused, true)
      assert.equal(drive.mock.callCount(), 0)
      return
    }
    assert.equal(ctx.shelter.dig?.walk?.dawnExit, true)
    assert.notEqual(ctx.shelter.openShaftRefused, true)
    assert.equal(drive.mock.callCount(), 1)
    home.shelter(bot, ctx, null, {})
    assert.equal(drive.mock.callCount(), 2)
    // Arrived without a re-verified exit (no dawnCap): dropped before any break.
    ctx.shelter.dig.walk = null
    home.shelter(bot, ctx, null, {})
    assert.equal(drive.mock.callCount(), 2)
    assert.equal(ctx.shelter.openShaftRefused, true)
  })
})

test('h0lo.15: a refused walk-off falls to the next option within the bound, never idle till dawn', async t => {
  for (const next of ['spot', 'pillar']) await t.test(next, t => {
    const { bot, ctx, blocks } = routine(t)
    bot.supportsGuardedDig = true
    for (const k of [...blocks.keys()].filter(k => k.split(',')[1] === '67')) blocks.delete(k)
    const band = t.mock.method(require('../src/castle'), 'nightBand', () => true)
    const exit = t.mock.method(shaft, 'futureShelterExit', () => false)
    const drive = t.mock.method(require('../src/behaviours/recover'), 'digInRun', () => 'running')
    let now = 1_000_000
    t.mock.method(Date, 'now', () => now)
    home.shelter(bot, ctx, null, {})
    assert.equal(ctx.shelter.openShaftRefused, true)
    if (next === 'spot') {
      // Another spot clear of the band has a verified exit: walked to, same tick.
      band.mock.mockImplementation(() => false)
      exit.mock.mockImplementation(() => true)
      home.shelter(bot, ctx, null, {})
      assert.equal(ctx.shelter.dig?.walk?.dawnExit, true)
      assert.equal(drive.mock.callCount(), 1)
      // The walk to it fails on the surface: the pillar comes next, not a surface hold.
      drive.mock.mockImplementation(() => 'failed:no-walk')
      home.shelter(bot, ctx, null, {})
      assert.notEqual(ctx.shelter.pillared, true)
      home.shelter(bot, ctx, null, {})
      assert.equal(ctx.shelter.phaseLogged, 'pillar')
      return
    }
    home.shelter(bot, ctx, null, {})
    assert.equal(ctx.wait?.reason, 'shelter-fallback')
    assert.ok(ctx.wait.until - ctx.wait.since <= 30_000)
    assert.equal(ctx.recovery, null)
    now += 16_000
    home.shelter(bot, ctx, null, {})
    assert.equal(ctx.shelter.pillarFallback, true)
    assert.notEqual(ctx.shelter.openShaftRefused, true)
    assert.equal(drive.mock.callCount(), 0)
  })
})
