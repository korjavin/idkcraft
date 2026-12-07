'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { BaritoneBot } = require('../src/bridge')
const { FakeTransport } = require('../src/bridge/transport')
const castle = require('../src/behaviours/castle')
const fleet = require('../src/fleet-castle')
const blueprint = require('../src/castle')
const goal = require('../src/goal')
const body = require('../src/body')
const { nextStepGen } = require('../src/step')
require('../src/index') // register the ticker's actual fun menu

const CUT = '13,64,13'
const NEXT = '13,64,21'
const settle = () => new Promise(resolve => setImmediate(resolve))

async function fixture(t, shared = true) {
  const previous = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    if (previous === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = previous
  })
  t.mock.method(fleet, 'isCurrent', () => true)
  const st = {
    site: { x: 0, y: 64, z: 0 },
    rot: 0, blueprintVersion: blueprint.scaledVersion(3, 80), phase: 'prep', blocked: {},
    ...(shared && { fleetProject: 1, fleetId: 'shared-castle' }),
  }
  const ctx = { castle: st, step: 'castle', stepStatus: 'running', work: true, lastPathStatus: 'none' }
  const transport = new FakeTransport({ pos: { x: 28.5, y: 64, z: -37.5, onGround: true } })
  const registry = { blocksByName: {}, blocks: [], itemsByName: {}, items: [] }
  const bot = new BaritoneBot(transport, { Vec3, registry, username: 'CastleTest' })
  await bot.start({ pollMs: 0 })
  t.after(() => bot.stop())
  bot.on('path_update', ({ status }) => { ctx.lastPathStatus = status })
  bot.chat = () => {}
  bot.inventory.items = () => [{ name: 'diamond_shovel', count: 1 }]
  const world = new Map([[CUT, 'dirt']])
  bot.blockAt = p => {
    const name = world.get(`${p.x},${p.y},${p.z}`) || (p.y < st.site.y ? 'dirt' : 'air')
    return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const dig = t.mock.method(bot, 'dig', async () => {})
  const place = t.mock.method(bot, 'placeBlock', async () => {})
  const movements = { canDig: true, allow1by1towers: true, exclusionAreasBreak: [], exclusionAreasPlace: [] }
  bot.pathfinder.setMovements(movements)
  const tick = () => castle(bot, ctx)
  const noPath = id => transport.inject('baritone.event', { id: id ?? bot._goalId, status: 'noPath' })
  assert.equal(castle.siteDist(bot, st), 37.5)
  assert.equal(goal.displacedFromCastle(bot, ctx), false, 'exercise castle rather than the centre-distance gocastle step')
  return { bot, ctx, st, transport, world, tick, noPath, movements, dig, place }
}

test('fleet site walk stays owned across peer cell changes, tries one safe apron, then backs off', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st, transport, world, tick, noPath, movements, dig, place } = await fixture(t)
  tick()
  await settle()
  const original = bot.pathfinder.goal
  const oldId = bot._goalId
  assert.deepEqual([original.x, original.z], [13, 13])
  assert.equal(movements.canDig, false)
  assert.equal(movements.allow1by1towers, false)
  assert.ok(transport.state.baritoneSets.includes('#set allowBreak false'))
  assert.ok(transport.state.baritoneSets.includes('#set allowPlace false'))
  noPath()
  assert.equal(bot.pathfinder.goal, original, 'V2 retains the completed goal')
  tick()
  world.delete(CUT)
  world.set(NEXT, 'dirt')
  tick()
  assert.equal(bot.pathfinder.goal, original)
  assert.equal(ctx.castlePrep.list[0].z, 21, 'peer action changed the live prep target')

  tick()
  await settle()
  const apron = bot.pathfinder.goal
  const e = castle.entrance(st)
  assert.deepEqual([apron.x, apron.z], [e.x, e.z])
  assert.equal(transport.state.baritoneSeq, 2)
  assert.equal(ctx.lastPathStatus, 'none')
  body.claimBody(bot, ctx, 'work', { sprint: true })
  assert.equal(movements.canDig, false)
  assert.equal(movements.allow1by1towers, false)
  noPath(oldId)
  tick()
  assert.equal(ctx.lastPathStatus, 'none', 'late verdict belongs to the original goal')
  assert.equal(ctx.stepStatus, 'running')

  noPath()
  tick()
  tick()
  tick()
  assert.equal(ctx.stepStatus, 'failed:castle-site-route')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.castle, st)
  assert.equal(st.phase, 'prep')
  assert.equal(st.parked, undefined)
  assert.deepEqual(st.blocked, {})
  assert.equal(world.get(NEXT), 'dirt')
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)

  goal.recordOutcome(bot, ctx, {}, 'castle', ctx.stepStatus, true, 'prep')
  assert.equal(goal.failHolds(ctx, 'castle', 'changed facts', bot), true)
  bot.entity.position.z = -31
  assert.equal(goal.failHolds(ctx, 'castle', 'changed facts', bot), false, 'arrival releases the retry hold')
  bot.entity.position.z = -37.5
  t.mock.timers.tick(30000)
  assert.equal(goal.failHolds(ctx, 'castle', 'changed facts', bot), false)
  nextStepGen(ctx)
  ctx.stepStatus = 'running'
  tick()
  await settle()
  assert.deepEqual([bot.pathfinder.goal.x, bot.pathfinder.goal.z], [13, 21])
  assert.equal(transport.state.baritoneSeq, 3)
})

test('progress and genuine new goals reset the fleet route defence', async t => {
  const { bot, ctx, st, tick, noPath } = await fixture(t)
  tick()
  await settle()
  const original = bot.pathfinder.goal
  noPath()
  tick()
  tick()
  bot.entity.position.z += 2
  tick()
  tick()
  assert.equal(bot.pathfinder.goal, original)
  assert.equal(ctx.stepStatus, 'running')

  const borrower = new goals.GoalXZ(-8, -42)
  bot.pathfinder.setGoal(borrower)
  await settle()
  const borrowedId = bot._goalId
  noPath()
  ctx.paused = true
  tick()
  assert.equal(bot.pathfinder.goal, borrower, 'paused castle yields to the other executor')
  ctx.paused = false
  nextStepGen(ctx)
  tick()
  await settle()
  assert.notEqual(bot.pathfinder.goal, borrower)
  assert.notEqual(bot.pathfinder.goal, original)
  assert.deepEqual([bot.pathfinder.goal.x, bot.pathfinder.goal.z], [13, 13])
  noPath(borrowedId)
  tick()
  assert.equal(ctx.lastPathStatus, 'none')
  assert.equal(ctx.stepStatus, 'running')
  assert.deepEqual(st.blocked, {})
})

test('the normal arbiter retries the site route after 30 seconds with unchanged facts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st, world, tick, noPath } = await fixture(t)
  bot.inventory.items = () => [
    { name: 'diamond_shovel', count: 1 }, { name: 'diamond_pickaxe', count: 1 },
    { name: 'diamond_sword', count: 1 }, { name: 'bread', count: 16 },
  ]
  const e = castle.entrance(st)
  world.set(`${e.x},${e.y},${e.z}`, 'water')
  ctx.stepPick = { step: 'castle', workUntil: 190000 }
  tick()
  await settle()
  noPath()
  tick()
  tick()
  tick()
  assert.equal(ctx.stepStatus, 'failed:castle-site-route')

  const fallback = (await goal.decide(bot, ctx)).action
  assert.notEqual(fallback, 'castle')
  assert.equal(ctx.stepFail.castle.workRetryAt, 130000)
  t.mock.timers.tick(29999)
  assert.equal((await goal.decide(bot, ctx)).action, fallback)
  t.mock.timers.tick(1)
  ctx.equipInFlight = true
  assert.equal((await goal.decide(bot, ctx)).action, fallback, 'an in-flight action still owns the body')
  assert.equal(ctx.stepFail.castle.workRetryAt, 130000)
  ctx.equipInFlight = false
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  tick()
  await settle()
  assert.deepEqual([bot.pathfinder.goal.x, bot.pathfinder.goal.z], [13, 13])
  assert.deepEqual(st.blocked, {})
})

test('a due fleet retry reclaims a runnable route from an active fun project', async t => {
  const prevFun = process.env.BOT_FUN
  process.env.BOT_FUN = '1'
  t.after(() => { if (prevFun === undefined) delete process.env.BOT_FUN; else process.env.BOT_FUN = prevFun })
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st } = await fixture(t)
  bot.inventory.items = () => [
    { name: 'diamond_pickaxe', count: 1 }, { name: 'diamond_sword', count: 1 },
    { name: 'cobblestone', count: 448 }, { name: 'oak_planks', count: 192 }, { name: 'bread', count: 16 },
  ]
  st.phase = 'body'
  ctx.stepStatus = 'failed:castle-site-route'
  await goal.decide(bot, ctx)
  assert.equal(ctx.stepFail.castle.workRetryAt, 130000)

  // Match the live fallback after stockpile yielded to a project walk.
  ctx.step = 'fun'
  ctx.stepStatus = 'running'
  ctx.stepPick = { step: 'fun', fsm: 'fun', workUntil: 190000 }
  ctx.funProject = { id: 'mob-trap', site: { x: -200, y: 64, z: -200 } }
  const facts = goal.goalFacts(bot, ctx)
  assert.equal(goal.MENU.fun.feasible(facts, bot, ctx), true)
  assert.equal(goal.MENU.castle.feasible(facts, bot, ctx), true)
  assert.equal((await goal.decide(bot, ctx)).action, 'fun')

  t.mock.timers.tick(30000)
  ctx.home = { site: new Vec3(-20, 64, -40), ownerRequestedBuild: true }
  assert.equal((await goal.decide(bot, ctx)).action, 'fun', 'the retry waits for an explicit home order')
  assert.equal(ctx.stepFail.castle.workRetryAt, 130000)
  ctx.home = null
  const unavailable = t.mock.method(goal.MENU.castle, 'feasible', () => false)
  assert.equal((await goal.decide(bot, ctx)).action, 'fun', 'the retry waits for an available castle step')
  assert.equal(ctx.stepFail.castle.workRetryAt, 130000)
  unavailable.mock.restore()
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(ctx.stepPick.source, 'castle-route-retry')
  assert.equal(ctx.stepFail.castle.workRetryAt, undefined)
})

test('a flooded apron skips the alternative and noPath remains private to the fleet route', async t => {
  const { bot, ctx, st, transport, world, tick, noPath } = await fixture(t)
  const e = castle.entrance(st)
  world.set(`${e.x},${e.y},${e.z}`, 'water')
  tick()
  await settle()
  noPath()
  tick()
  tick()
  tick()
  assert.equal(transport.state.baritoneSeq, 1, 'never issues a walk to the flooded apron')
  assert.equal(ctx.stepStatus, 'failed:castle-site-route')
  assert.deepEqual(st.blocked, {})
  assert.equal(bot.pathfinder.goal, null)
})

test('solo castle keeps its existing far-cell behavior', async t => {
  const { bot, ctx, st, tick, noPath } = await fixture(t, false)
  tick()
  await settle()
  const original = bot.pathfinder.goal
  assert.ok(original)
  noPath()
  for (let i = 0; i < 8; i++) tick()
  assert.equal(bot.pathfinder.goal, original)
  assert.equal(ctx.stepStatus, 'running')
  assert.equal(ctx.fleetCastleWalk, undefined)
  assert.deepEqual(st.blocked, {})
})
