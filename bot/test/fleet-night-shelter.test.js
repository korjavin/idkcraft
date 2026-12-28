'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { setup, names, key } = require('./fixtures/fleet-castle')
const body = require('../src/body')
const fleet = require('../src/fleet-castle')
const record = require('../src/shaft-egress-record')
const shaft = require('../src/shaft-egress')
const home = require('../src/behaviours/home')
const recover = require('../src/behaviours/recover')

function nightFixture(t, position) {
  const { client, blocks } = setup(t), { bot, ctx, ticker, item } = client(names[0])
  ticker.work()
  ctx.castle = { ...fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  ctx.step = 'shelter'
  ctx.body = { owner: 'work' }
  Object.assign(bot.game, { minY: -64, height: 384 })
  bot.entity.position = position
  bot.entity.onGround = true
  bot.supportsGuardedDig = true
  bot.time.timeOfDay = 15000
  bot.players = {}
  bot.inventory.items = () => [{ name: 'dirt', count: 16 }, item]
  bot.registry = require('minecraft-data')('26.1.2')
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p), type = bot.registry.blocksByName[b.name]
    return { ...b, stateId: type.defaultState, boundingBox: type.boundingBox }
  }
  bot.equip = async it => { bot.heldItem = it }
  return { bot, ctx, ticker, blocks }
}

async function shelterTick(bot, ctx) {
  home.shelter(bot, ctx, null, { hostile: true, hostile_distance: 3, hostile_reachable: true })
  await new Promise(resolve => setImmediate(resolve))
}

test('threatened fleet shelter keeps its chosen exterior and records only the confirmed cap', async t => {
  const { bot, ctx, blocks } = nightFixture(t, new Vec3(15.5, 64, 22.5))
  const nearest = home.offCastleSpot(bot, ctx)
  assert.ok(nearest.dawnExit)
  const fringe = new Vec3(nearest.x + 1, nearest.y, nearest.z)
  blocks.set(key(fringe), 'short_grass')
  const alternate = home.offCastleSpot(bot, ctx)
  assert.ok(alternate.dawnExit)
  assert.notDeepEqual(alternate, nearest)
  const { x, y, z } = alternate
  const floor = new Vec3(x, y - 4, z)
  blocks.set(key(floor), 'water')
  assert.equal(shaft.futureShelterExit(bot, ctx, alternate, recover.DIG_IN_DEPTH), false)
  blocks.delete(key(floor))
  const unknown = t.mock.method(shaft, 'futureShelterExit', () => false)
  assert.deepEqual(home.offCastleSpot(bot, ctx), { x: nearest.x, y: nearest.y, z: nearest.z })
  assert.ok(unknown.mock.callCount() > 0 && unknown.mock.callCount() <= 16)
  unknown.mock.restore()

  const cap = new Vec3(x, y - 1, z), arrived = new Vec3(x + 0.5, y, z + 0.5)
  bot.pathfinder.setGoal = function (g) { this.goal = g; if (g) bot.entity.position = arrived.clone() }
  bot.dig = async b => {
    assert.equal(b.position.x, x)
    assert.equal(b.position.z, z)
    blocks.set(key(b.position), 'air')
    bot.entity.position.y--
  }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.deepEqual(ref.position.plus(face), cap)
    assert.equal(bot.heldItem.name, 'cobblestone')
    assert.equal(record.read(bot, '.shelter-shaft-cap'), null)
    assert.ok(canPlace())
    bot.players.Neighbor = { entity: { position: cap } }
    assert.equal(canPlace(), false)
    delete bot.players.Neighbor
    ctx.step = 'follow'
    assert.equal(canPlace(), false)
    ctx.step = 'shelter'
    blocks.set(key(cap), 'grass_block')
    assert.equal(canPlace(), false)
    blocks.set(key(cap), 'air')
    assert.ok(canPlace())
    blocks.set(key(cap), bot.heldItem.name)
  }
  for (let i = 0; i < 15 && !ctx.shelter?.dugIn; i++) await shelterTick(bot, ctx)
  assert.equal(ctx.shelter?.dugIn, true)
  const receipt = record.read(bot, '.shelter-shaft-cap')
  assert.equal(receipt?.source, 'server-confirmed')
  assert.deepEqual(receipt.cap, { x, y: y - 1, z, name: 'cobblestone', state: bot.registry.blocksByName.cobblestone.defaultState })
  const base = bot.entity.position.floored()
  assert.ok(shaft.plan(bot, ctx, base)?.exit)
  for (const changed of ['grass_block', 'air']) {
    blocks.set(key(cap), changed)
    assert.equal(shaft.plan(bot, ctx, base), null)
  }
})

function emergencyFixture(t, start) {
  const { bot, ctx, ticker, blocks } = nightFixture(t, start)
  ctx.shelter = { dig: {}, bandTried: true, refailTried: true }
  const actions = []
  bot.pathfinder.setGoal = function (goal) { this.goal = goal }
  bot.pathfinder.movements = { canDig: true, allowParkour: true, allow1by1towers: true }
  bot.dig = async (block, _look, _face, safe, permit) => {
    assert.ok(safe() && permit.consume())
    assert.equal(permit.expectedStateId, block.stateId)
    actions.push(['dig', block.position])
    blocks.set(key(block.position), 'air')
    bot.entity.position.y--
  }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace())
    const cap = ref.position.plus(face)
    actions.push(['cap', cap])
    blocks.set(key(cap), bot.heldItem.name)
  }
  return { bot, ctx, ticker, blocks, actions }
}

function refusedPillar(t, reason) {
  const scene = emergencyFixture(t, new Vec3(55.5, 64, 22.5))
  const { bot, ctx, blocks } = scene
  const feet = bot.entity.position.floored()
  ctx.shelter.dig = null
  bot.inventory.items = () => [{ name: 'cobblestone', count: 8 }]
  if (reason === 'no-scaffold') bot.inventory.items = () => []
  if (reason === 'head-blocked') blocks.set(key(feet.offset(0, 2, 0)), 'stone')
  if (reason === 'no-reference') {
    blocks.set(key(feet.offset(0, -1, 0)), 'air')
    // The jump timer has already reported its terminal verdict (recover.pillarUpRun).
    ctx.recovery = { action: 'pillar_up', status: 'failed:no-reference' }
  }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const tick = (ms = 1000) => {
    now += ms
    require('../src/wait').begin(ctx)
    home.shelter(bot, ctx, null, {})
  }
  const exit = t.mock.method(shaft, 'futureShelterExit', () => false)
  tick()
  assert.equal(ctx.shelter.failedPillar, 'failed:' + reason)
  tick()
  assert.equal(ctx.wait?.reason, 'shelter-exhausted')
  return { ...scene, tick, exit, feet }
}

test('exhausted fleet shelter retries a pillar only after its prerequisites recover', async t => {
  for (const reason of ['head-blocked', 'no-reference', 'no-scaffold']) await t.test(reason, t => {
    const { bot, ctx, blocks, tick, exit, actions, feet } = refusedPillar(t, reason)
    const run = t.mock.method(recover, 'run')
    const facts = t.mock.method(recover, 'recoverFacts')
    const first = exit.mock.callCount()
    assert.ok(first > 0 && first <= 64)
    for (let i = 0; i < 20; i++) tick()
    assert.equal(run.mock.callCount(), 0)
    assert.ok(facts.mock.callCount() <= 4)
    assert.ok(exit.mock.callCount() > first && exit.mock.callCount() <= first + 64)
    assert.equal(ctx.inShelter, false)
    assert.equal(ctx.wait.reason, 'shelter-exhausted')
    assert.deepEqual(actions, [])

    blocks.delete(key(feet.offset(0, 2, 0)))
    blocks.delete(key(feet.offset(0, -1, 0)))
    bot.inventory.items = () => [{ name: 'cobblestone', count: 8 }]
    bot.setControlState = t.mock.fn()
    tick(5000)
    assert.equal(ctx.recovery?.action, 'pillar_up')
    assert.ok(bot.setControlState.mock.calls.some(({ arguments: [control, on] }) => control === 'jump' && on))
    ctx.recovery = null // release the recovery timer
  })
})

test('a timed-out walk checks restored headroom before taking another unreachable exit', t => {
  const { bot, ctx, tick, exit, blocks, feet, actions } = refusedPillar(t, 'head-blocked')
  exit.mock.restore()
  const verified = shaft.futureShelterExit
  t.mock.method(shaft, 'futureShelterExit', (bot, ctx, spot, depth) =>
    Math.abs(spot.x - feet.x) >= 4 && verified(bot, ctx, spot, depth))
  const goals = t.mock.method(bot.pathfinder, 'setGoal')
  tick(15000)
  assert.ok(ctx.shelter.dig?.walk?.dawnExit)
  blocks.delete(key(feet.offset(0, 2, 0)))
  // Neither side is reachable. The walk outlasts the exit scan interval.
  for (let i = 0; i < 16; i++) tick()
  assert.equal(goals.mock.calls.filter(call => call.arguments[0]).length, 1)
  assert.equal(ctx.recovery?.action, 'pillar_up')
  ctx.recovery = null
  assert.deepEqual(actions, [])
})

test('exhausted fleet shelter refuses an exit lost during the walk', t => {
  const { bot, ctx, tick, exit, actions } = refusedPillar(t, 'head-blocked')
  exit.mock.restore()
  tick(15000)
  const goal = bot.pathfinder.goal
  assert.ok(goal)
  bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  t.mock.method(shaft, 'futureShelterExit', () => false)
  tick()
  tick()
  assert.equal(ctx.shelter.openShaftRefused, true)
  assert.equal(ctx.inShelter, false)
  assert.deepEqual(actions, [])
})

test('a later verified exit leads exhausted fleet shelter to a guarded, capped pit', async t => {
  const { bot, ctx, tick, exit, actions } = refusedPillar(t, 'head-blocked')
  exit.mock.restore()
  tick(15000)
  const goal = bot.pathfinder.goal
  assert.equal(ctx.shelter.dig?.walk?.goal, goal)
  assert.ok(ctx.shelter.dig?.walk?.dawnExit)
  assert.deepEqual(actions, [])
  bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  for (let i = 0; i < 12 && !ctx.shelter.dugIn; i++) {
    tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.shelter.dugIn, true)
  assert.deepEqual(actions.map(([action]) => action), ['dig', 'dig', 'dig', 'cap'])
  assert.ok(shaft.plan(bot, ctx, bot.entity.position.floored())?.exit)
})

test('emergency descent walks past the fleet estate before editing and seals an approved alternate', async t => {
  const { bot, ctx, actions } = emergencyFixture(t, new Vec3(-0.5, 64, 22.5))
  const original = bot.entity.position.floored()
  assert.equal(recover.digInVeto(bot, ctx, 0, 0, 0, true), null, 'the generic terrain veto permits this column')
  assert.equal(shaft.shelterEstate(bot, ctx)(original.offset(0, -1, 0)), false)
  await shelterTick(bot, ctx)
  const goal = bot.pathfinder.goal
  assert.ok(goal)
  assert.equal(ctx.shelter.dig.walk.noEdit, true)
  body.claimBody(bot, ctx, ctx.body.owner)
  assert.equal(bot.pathfinder.movements.canDig, false)
  const alternate = new Vec3(goal.x, goal.y, goal.z)
  const cap = alternate.offset(0, -1, 0)
  assert.ok(shaft.shelterEstate(bot, ctx)(cap))
  assert.deepEqual(actions, [])
  bot.entity.position = alternate.offset(0.5, 0, 0.5)
  for (let i = 0; i < 10 && !ctx.shelter.dugIn; i++) await shelterTick(bot, ctx)
  assert.equal(ctx.shelter.dugIn, true)
  assert.deepEqual(actions, [['dig', cap], ['dig', cap.offset(0, -1, 0)], ['dig', cap.offset(0, -2, 0)], ['cap', cap]])
  assert.ok(record.read(bot, '.shelter-shaft-cap'))
})

test('ordinary fleet ticker completes an outside emergency shelter without losing the work lease', async t => {
  const { bot, ctx, ticker, actions } = emergencyFixture(t, new Vec3(-6.5, 64, 22.5))
  ctx.stepStatus = 'running'
  ctx.adoptDone = ctx.autonomous = true
  bot.entities = { 7: { name: 'phantom', position: bot.entity.position.offset(0, 20, 0) } }
  for (let i = 0; i < 10 && !ctx.shelter?.dugIn; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.shelter.dugIn, true)
  assert.deepEqual(actions.map(([action]) => action), ['dig', 'dig', 'dig', 'cap'])
  assert.ok(record.read(bot, '.shelter-shaft-cap'))
})

test('emergency shelter rechecks estate and body ownership after a walk, before a dig and before a cap', async t => {
  const claim = (ctx, p) => {
    ctx.knownCastles = [{ site: { x: p.x, y: p.y, z: p.z }, rot: 0, blueprintVersion: 2 }]
  }
  await t.test('new estate while walking leaves the bot free to fight', async t => {
    const { bot, ctx, actions } = emergencyFixture(t, new Vec3(-0.5, 64, 22.5))
    await shelterTick(bot, ctx)
    const { x, y, z } = bot.pathfinder.goal
    claim(ctx, new Vec3(x, y, z))
    bot.entity.position = new Vec3(x + 0.5, y, z + 0.5)
    await shelterTick(bot, ctx)
    await shelterTick(bot, ctx)
    assert.deepEqual(actions, [])
    assert.equal(ctx.inShelter, false)
    assert.equal(home.shelterOpen(ctx), true)
    assert.equal(bot.pathfinder.goal, null)
  })
  for (const reason of ['new estate', 'flooded ring', 'fight lease']) await t.test(reason + ' during bridge dig wait', async t => {
    const { bot, ctx, blocks, actions } = emergencyFixture(t, new Vec3(-6.5, 64, 22.5))
    let checked = false
    bot.dig = async (block, _look, _face, safe, permit) => {
      assert.ok(safe())
      if (reason === 'new estate') claim(ctx, block.position)
      if (reason === 'flooded ring') blocks.set(key(block.position.offset(-1, 0, 0)), 'water')
      if (reason === 'fight lease') ctx.body = { owner: 'fight' }
      assert.equal(permit.consume(), false)
      checked = true
      throw Object.assign(new Error('guard cancelled the dig'), { code: 'STALE_INTERACTION' })
    }
    await shelterTick(bot, ctx)
    await shelterTick(bot, ctx)
    assert.equal(checked, true)
    assert.deepEqual(actions, [])
    assert.equal(record.read(bot, '.shelter-shaft-cap'), null)
    assert.equal(ctx.inShelter, false)
    assert.equal(home.shelterOpen(ctx), true)
  })
  for (const reason of ['after equip', 'before packet', 'lease preemption', 'owner preemption']) await t.test(reason, async t => {
    const { bot, ctx, blocks, actions } = emergencyFixture(t, new Vec3(-6.5, 64, 22.5))
    const cap = bot.entity.position.floored().offset(0, -1, 0)
    const saved = { v: 1, source: 'server-confirmed', owner: bot.username, cap: { x: 7, y: 61, z: -35 } }
    assert.ok(record.write(bot, '.shelter-shaft-cap', saved))
    if (reason === 'after equip') bot.equip = async item => { bot.heldItem = item; claim(ctx, cap) }
    bot.placeBlock = async (_ref, _face, { canPlace }) => {
      assert.ok(canPlace())
      if (reason === 'owner preemption') ctx.paused = true
      else if (reason === 'lease preemption') ctx.body = { owner: 'fight' }
      else claim(ctx, cap)
      assert.equal(canPlace(), false)
      throw new Error('guard cancelled the placement')
    }
    for (let i = 0; i < 5; i++) await shelterTick(bot, ctx)
    assert.deepEqual(actions.map(([action]) => action), ['dig', 'dig', 'dig'])
    assert.equal(blocks.get(key(cap)), 'air')
    assert.deepEqual(record.read(bot, '.shelter-shaft-cap'), saved)
    assert.equal(ctx.shelter.dugIn, undefined)
  })
  for (const transition of ['replacement project', 'same project at dawn']) await t.test(transition + ' while server reply is in flight', async t => {
    const { bot, ctx, actions } = emergencyFixture(t, new Vec3(-6.5, 64, 22.5))
    const project = ctx.castle.fleetId
    const prior = { v: 1, source: 'server-confirmed', owner: bot.username, project }
    if (transition === 'replacement project') assert.ok(record.write(bot, '.shelter-shaft-cap', prior))
    const place = bot.placeBlock
    bot.placeBlock = async (...args) => {
      await place(...args)
      await new Promise(resolve => setImmediate(resolve))
      if (transition === 'replacement project') ctx.castle = { ...ctx.castle, fleetId: 'new-project' }
      else {
        ctx.castle = { ...ctx.castle }
        bot.time.timeOfDay = 1000
        ctx.step = 'castle'
        ctx.shelter = null
      }
    }
    for (let i = 0; i < 4; i++) await shelterTick(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(actions.map(([action]) => action), ['dig', 'dig', 'dig', 'cap'])
    const receipt = record.read(bot, '.shelter-shaft-cap')
    if (transition === 'replacement project') assert.deepEqual(receipt, prior)
    else assert.equal(receipt?.project, project)
  })
})

test('two failed surface walks cool down together and become eligible again', t => {
  const { ctx, tick, exit, feet } = refusedPillar(t, 'head-blocked')
  exit.mock.mockImplementation((bot, ctx, p) => p.z === feet.z && Math.abs(p.x - feet.x) === 4)
  const walks = []
  t.mock.method(recover, 'digInRun', (bot, ctx, dig) => {
    walks.push(dig.walk.x)
    return 'failed:no-walk'
  })
  tick(15000)
  tick(15000)
  assert.equal(new Set(walks).size, 2)
  tick(15000)
  assert.equal(walks.length, 2)
  assert.equal(ctx.wait.reason, 'shelter-exhausted')
  tick(60000)
  assert.equal(walks.length, 3)
})

test('repeated surface break failures pause even with fresh exits nearby', t => {
  const { ctx, tick, exit } = refusedPillar(t, 'no-scaffold')
  ctx.shelter.digErrorRetry = true
  exit.mock.mockImplementation(() => true)
  const run = t.mock.method(recover, 'digInRun', (bot, ctx, dig) => {
    dig.walk = null
    dig.floor0 = Math.floor(bot.entity.position.y)
    dig.digs = 1
    return 'failed:dig-error'
  })
  tick(15000)
  tick(15000)
  assert.equal(run.mock.callCount(), 2)
  tick(15000)
  assert.equal(run.mock.callCount(), 2)
  assert.equal(ctx.wait.reason, 'shelter-exhausted')
  tick(45000)
  assert.equal(run.mock.callCount(), 3)
})
