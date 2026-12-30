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

async function repairFixture(t) {
  const f = await fixture(t)
  const { bot, st, world } = f
  st.phase = 'complete'
  t.mock.method(require('../src/fleet-access-record'), 'snapshot', () => ({ jobs: [], reserved: new Set(), tail: null }))
  st.blueprintVersion = 2
  world.clear()
  const plan = blueprint.absPlan(st.site, 0, 2).cells
  const laid = { stone: 'cobblestone', frame: 'oak_log', planks: 'oak_planks', door: 'oak_door', torch: 'torch', chest: 'chest', fence: 'oak_fence' }
  for (const c of plan) world.set(`${c.x},${c.y},${c.z}`, laid[c.kind] || 'air')
  const sill = plan.find(c => c.kind === 'door')
  world.set(`${sill.x},${sill.y - 1},${sill.z}`, 'oak_planks')
  world.set('4,64,26', 'air')
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (b.name === 'dirt') b.shapes = [[0, 0, 0, 1, 1, 1]]
    return b
  }
  bot.inventory.items = () => [{ name: 'oak_fence', count: 32 }]
  t.mock.method(bot, 'equip', async () => {})
  // A puddle on the dug floor, with dry neighbours at the same grade.
  bot.entity.position = new Vec3(4.5, 62, 4.5)
  bot.entity.isInWater = true
  world.set('4,62,4', 'water')
  return f
}

test('complete fleet castle leaves water for a dry stance before a distant fence repair', async t => {
  const { bot, ctx, st, movements, transport, tick, noPath, dig, place } = await repairFixture(t)
  tick()
  await settle()
  const bank = bot.pathfinder.goal
  assert.ok(bank instanceof goals.GoalBlock)
  assert.equal(bank.tidyWalk, true)
  assert.equal(movements.canDig, false)
  assert.equal(movements.strictNoBreak, true)
  assert.equal(movements.allow1by1towers, false)
  const old = bot._goalId
  assert.ok(Math.hypot(bank.x - 4, bank.z - 4) <= 5)
  bot.entity.position = new Vec3(bank.x + 0.5, bank.y, bank.z + 0.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  tick()
  await settle()
  const yard = bot.pathfinder.goal
  assert.ok(yard instanceof goals.GoalBlock)
  assert.equal(yard.tidyWalk, true)
  assert.ok(yard.z < 26 && yard.z >= 23)
  assert.equal(yard.y, 64)
  noPath(old)
  tick()
  assert.equal(bot.pathfinder.goal, yard)
  assert.deepEqual(st.blocked, {})
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
  assert.ok(transport.state.baritoneSets.includes('#set allowBreak false'))
  assert.ok(transport.state.baritoneSets.includes('#set allowPlace false'))
  bot.entity.position = new Vec3(yard.x + 0.5, yard.y, yard.z + 0.5)
  tick()
  await settle()
  assert.equal(place.mock.callCount(), 1)
  const [ref, face] = place.mock.calls[0].arguments
  assert.deepEqual(ref.position.plus(face), new Vec3(4, 64, 26))
  assert.equal(ctx.stepStatus, 'running')
})

test('deep moat follows water to the first stair past a vertical bank and a low recess', async t => {
  const { bot, world, tick, dig, place, movements } = await repairFixture(t)
  bot.entity.position = new Vec3(4.5, 60, 4.5)
  for (let x = 3; x <= 17; x++) for (let z = 3; z <= 8; z++) {
    for (let y = 60; y <= 63; y++) world.set([x, y, z].join(','), 'dirt')
  }
  for (let x = 4; x <= 16; x++) {
    for (let y = 60; y <= 63; y++) world.set([x, y, 4].join(','), y === 60 ? 'water' : 'air')
  }
  world.set('7,61,5', 'air')
  world.set('7,62,5', 'air')
  for (let z = 5; z <= 7; z++) {
    for (let y = 56 + z; y <= 65; y++) world.set([16, y, z].join(','), 'air')
  }
  tick()
  await settle()
  const bank = bot.pathfinder.goal
  assert.deepEqual([bank.x, bank.y, bank.z], [16, 61, 5])
  assert.equal(bank.tidyWalk, true)
  assert.equal(movements.strictNoBreak, true)
  bot.entity.position = new Vec3(15.5, 60, 4.5)
  bot.entity.isInWater = false
  tick()
  assert.equal(bot.pathfinder.goal, bank)
  // The only viable landing is still available after slipping back in.
  bot.entity.position = new Vec3(16.5, 61, 5.5)
  tick()
  await settle()
  bot.entity.position = new Vec3(4.5, 60, 4.5)
  bot.entity.isInWater = true
  bot.pathfinder.setGoal(null)
  tick()
  await settle()
  const back = bot.pathfinder.goal
  assert.deepEqual([back.x, back.y, back.z], [16, 61, 5])
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
})

test('two failed shore approaches stay on cooldown across a yield without burning repair targets', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st, tick, noPath, dig, place } = await repairFixture(t)
  tick()
  await settle()
  const bank = bot.pathfinder.goal
  noPath()
  tick()
  await settle()
  const second = bot.pathfinder.goal
  const key = g => [g.x, g.y, g.z].join(',')
  assert.notEqual(key(second), key(bank))
  noPath()
  tick()
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(castle.menuFact(bot, ctx), 'done')
  assert.ok(ctx.castleRepairYieldUntil > Date.now())
  t.mock.timers.tick(31000)
  tick()
  await settle()
  assert.ok(![key(bank), key(second)].includes(key(bot.pathfinder.goal)))
  assert.deepEqual(st.blocked, {})
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
})

test('a failed dry upkeep route gets a no-edit alternative, then yields rather than retiring litter', async t => {
  const { bot, ctx, st, tick, world, noPath, dig, place } = await repairFixture(t)
  world.set('4,64,26', 'oak_fence')
  world.set('4,62,4', 'air')
  world.set('6,64,10', 'dirt')
  bot.entity.position = new Vec3(6.5, 64, 20.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  const original = bot.pathfinder.goal
  assert.ok(original instanceof goals.GoalNear)
  noPath()
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalBlock)
  assert.equal(bot.pathfinder.goal.tidyWalk, true)
  assert.deepEqual(st.blocked, {})
  noPath()
  tick()
  assert.equal(ctx.castleRepairYieldUntil > Date.now(), true)
  assert.equal(Object.values(st.blocked)[0].why, 'stance')
  assert.ok(!Object.values(st.blocked)[0].retired)
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
})

test('stalled shore walk times out twice, yields and can resume', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st, tick } = await repairFixture(t)
  tick()
  await settle()
  const first = bot.pathfinder.goal
  t.mock.timers.tick(13000)
  tick()
  await settle()
  assert.notEqual(bot.pathfinder.goal, first)
  t.mock.timers.tick(13000)
  tick()
  assert.equal(castle.menuFact(bot, ctx), 'done')
  t.mock.timers.tick(31000)
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal.tidyWalk, true)
  assert.deepEqual(st.blocked, {})
})

test('a fight replaces the shore walk and its late path event cannot spend the next attempt', async t => {
  const { bot, ctx, st, tick, noPath, movements } = await repairFixture(t)
  tick()
  await settle()
  const old = bot._goalId
  body.claimBody(bot, ctx, 'fight')
  const fight = new goals.GoalBlock(11, 64, 10)
  bot.pathfinder.setGoal(fight)
  await settle()
  noPath(old)
  assert.equal(bot.pathfinder.goal, fight)
  nextStepGen(ctx)
  body.claimBody(bot, ctx, 'work')
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal.tidyWalk, true)
  assert.equal(movements.strictNoBreak, true)
  assert.deepEqual(st.blocked, {})
})

test('upper fence repair clicks the base fence from dry yard grade without changing the route terrain', async t => {
  const { bot, st, tick, world, place, dig } = await repairFixture(t)
  world.set('4,64,26', 'oak_fence')
  world.set('4,62,4', 'air')
  bot.entity.isInWater = false
  for (const c of blueprint.decorPlan(st.site, 0, 2).cells) {
    if (c.kind === 'fence' || c.kind === 'gate') world.set([c.x, c.y, c.z].join(','), c.kind === 'gate' ? 'oak_fence_gate' : 'oak_fence')
  }
  world.set('4,65,26', 'air')
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (b.name === 'oak_fence') b.shapes = [[0.375, 0, 0.375, 0.625, 1.5, 0.625]]
    return b
  }
  castle.manualTidy(st, true)
  tick()
  await settle()
  const yard = bot.pathfinder.goal
  assert.ok(yard instanceof goals.GoalBlock)
  assert.equal(yard.tidyWalk, true)
  assert.equal(yard.y, 64)
  bot.entity.position = new Vec3(yard.x + 0.5, yard.y, yard.z + 0.5)
  tick()
  await settle()
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 1)
  const [ref, face] = place.mock.calls[0].arguments
  assert.equal(ref.name, 'oak_fence')
  assert.deepEqual(ref.position.plus(face), new Vec3(4, 65, 26))
})

test('fleet splits a single damaged fence side, keeps a dry route and releases it on reach, replacement or repair', async t => {
  const { bot, ctx, st, tick, world } = await repairFixture(t)
  const names = [bot.username, 'B3', 'B4', 'B5']
  t.mock.method(fleet, 'role', () => 'member')
  t.mock.method(fleet, 'roster', () => names)
  let index = 0
  t.mock.method(fleet, 'memberIndex', () => index)
  bot.entity.isInWater = false
  bot.entity.position = new Vec3(4.5, 62, 4.5)
  world.set('4,62,4', 'air')
  world.set('4,64,26', 'oak_fence')
  for (const c of blueprint.decorPlan(st.site, 0, 2).cells) {
    if (c.kind === 'fence' || c.kind === 'gate') world.set([c.x, c.y, c.z].join(','), c.kind === 'gate' ? 'oak_fence_gate' : 'oak_fence')
  }
  for (const x of [3, 5, 9, 11, 18, 20, 24, 26]) world.set(x + ',65,26', 'air')
  const pick = () => castle.maintenanceFence(bot, ctx, st)
  const options = names.map((_, i) => { index = i; return pick().x })
  assert.equal(new Set(options).size, 4)
  index = 0
  const target = pick()
  castle.manualTidy(st, true, true)
  tick()
  await settle()
  const walk = bot.pathfinder.goal
  assert.ok(walk?.tidyWalk)
  const other = target.x === 26 ? 24 : 26
  bot.entity.position = new Vec3(other + 0.5, 64, 15.5)
  assert.equal(pick(), target, 'moving closer to another gap retains the dry walk')
  tick()
  assert.equal(bot.pathfinder.goal, walk)
  bot.entity.position = new Vec3(3.5, 64, 24.5)
  assert.equal(pick().x, 3, 'a reachable repair is immediate')
  bot.entity.position = new Vec3(other + 0.5, 64, 15.5)
  bot.pathfinder.setGoal(new goals.GoalBlock(10, 64, 10))
  assert.equal(pick().x, other, 'a replacement goal releases the old target')
  for (const x of [3, 5, 9, 11, 18, 20, 24, 26]) if (x !== 9) world.set(x + ',65,26', 'oak_fence')
  for (index = 0; index < names.length; index++) assert.equal(pick().x, 9)
  world.set('9,65,26', 'oak_fence')
  assert.equal(pick(), null)
})

test('a silent hostile cluster veto yields the repair walk without reissuing or blaming the fence', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st, tick, world, dig, place } = await repairFixture(t)
  const danger = require('../src/danger')
  world.set('4,62,4', 'air')
  bot.entity.isInWater = false
  bot.entity.position = new Vec3(4.5, 64, 26.5)
  const area = danger.noteCluster(bot, ctx, 4, Date.now(), true)
  bot.entity.position = new Vec3(4.5, 64, 4.5)
  const submit = t.mock.method(bot.pathfinder, 'setGoal')
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.lastPathStatus, 'none')
  assert.equal(bot.pathfinder.isMoving(), false)
  assert.equal(castle.menuFact(bot, ctx), 'done')
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(1000); tick() }
  assert.equal(submit.mock.calls.filter(call => call.arguments[0]).length, 1)
  assert.deepEqual(st.blocked, {})
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
  t.mock.timers.tick(area.until - Date.now() + 1)
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal.tidyWalk, true)
})

test('manual repair walks to a safe post while a closer gap is under a hostile cluster hold', async t => {
  const { bot, ctx, st, tick, world } = await repairFixture(t)
  const danger = require('../src/danger')
  bot.entity.isInWater = false
  world.set('4,62,4', 'air')
  world.set('4,64,26', 'oak_fence')
  for (const c of blueprint.decorPlan(st.site, 0, 2).cells) {
    if (c.kind === 'fence' || c.kind === 'gate') world.set([c.x, c.y, c.z].join(','), c.kind === 'gate' ? 'oak_fence_gate' : 'oak_fence')
  }
  world.set('4,65,26', 'air')
  world.set('24,65,26', 'air')
  bot.entity.position = new Vec3(4.5, 64, 26.5)
  const hold = danger.noteCluster(bot, ctx, 4, Date.now(), true)
  bot.entity.position = new Vec3(4.5, 64, 4.5)
  castle.manualTidy(st, true, true)
  assert.equal(castle.maintenanceFence(bot, ctx, st).x, 24)
  tick()
  await settle()
  const walk = bot.pathfinder.goal
  assert.ok(walk?.tidyWalk)
  assert.ok(walk.x >= 21)
  assert.equal(danger.clusterAt(ctx, walk), null)
  assert.equal(castle.maintenanceFence(bot, ctx, st, hold.until + 1)?.x, 24, 'accepted walk stays latched')
  bot.pathfinder.setGoal(null)
  assert.equal(castle.maintenanceFence(bot, ctx, st, hold.until + 1).x, 4)
})

async function gateFixture(t) {
  const f = await repairFixture(t)
  const { bot, world } = f
  world.set('4,64,26', 'oak_fence')
  world.set('4,62,4', 'air')
  world.set('6,64,10', 'dirt')
  world.set('22,64,0', 'oak_fence')
  world.set('22,65,0', 'oak_fence')
  world.set('15,64,0', 'cherry_fence_gate')
  world.set('15,64,1', 'torch')
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (b.name === 'torch') b.boundingBox = 'empty'
    return b
  }
  bot.entity.position = new Vec3(22.5, 64, 0.1)
  bot.entity.isInWater = false
  return f
}

test('outside the double fence, step clear and cross the real gate onto a torch without edits', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, tick, transport, dig, place, movements } = await gateFixture(t)
  const doors = require('../src/doors')
  const toggle = t.mock.method(bot, 'activateBlock', async () => {})
  for (const [x, z] of [[22, -1], [15, -1], [15, 1]]) {
    tick()
    await settle()
    assert.equal(transport.state.baritone, `#goto ${x} 64 ${z}`)
    assert.equal(bot.pathfinder.goal.tidyWalk, true)
    assert.equal(movements.strictNoBreak, true)
    if (z === 1) {
      bot.entity.position = new Vec3(15.5, 64, 0.1)
      doors.doorReflex(bot, ctx)
      t.mock.timers.tick(1100)
      tick()
      doors.doorReflex(bot, ctx)
      assert.equal(toggle.mock.callCount(), 1)
      assert.equal(toggle.mock.calls[0].arguments[0].name, 'cherry_fence_gate')
    }
    bot.entity.position = new Vec3(x + 0.5, 64, z + 0.5)
  }
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalNear)
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
})

test('a stalled fence exit yields without striking the interior job', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st, tick } = await gateFixture(t)
  tick()
  await settle()
  t.mock.timers.tick(13000)
  tick()
  assert.equal(bot.pathfinder.goal, null)
  assert.ok(ctx.castleRepairYieldUntil > Date.now())
  assert.deepEqual(st.blocked, {})
})

test('repair waits out a creeper at the inside gate landing without retiring the roof target', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, st, tick } = await gateFixture(t)
  bot.entity.position = new Vec3(15.5, 64, -0.5)
  ctx.fleetCreeper = { x: 18.5, z: 10.5, radius: 10, until: 130000 }
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.castleRepairYieldUntil, 130000)
  assert.deepEqual(st.blocked, {})
  t.mock.timers.tick(30001)
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal.z, 1)
})

test('a solid obstruction behind the gate prevents the entry walk', async t => {
  const { bot, ctx, st, tick, world, dig } = await gateFixture(t)
  world.set('15,64,1', 'cobblestone')
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal, null)
  assert.ok(ctx.castleRepairYieldUntil > Date.now())
  assert.deepEqual(st.blocked, {})
  assert.equal(dig.mock.callCount(), 0)
})

test('moat litter on a dry top face is reachable from the bank even when its centre is too far', async t => {
  const { bot, st, ctx, world, dig } = await repairFixture(t)
  st.blueprintVersion = 100003
  world.clear()
  const { d } = blueprint.siteDimensions(0, st.blueprintVersion)
  const pos = blueprint.absPlan(st.site, 0, st.blueprintVersion).at.get('8,61,38')
  assert.ok(pos)
  const cell = castle.litterCell(st, d, pos.x, pos.y, pos.z)
  const p = new Vec3(pos.x, pos.y, pos.z)
  const set = (dx, dy, name) => world.set([pos.x + dx, pos.y + dy, pos.z].join(','), name)
  const read = bot.blockAt
  bot.blockAt = q => {
    const b = read(q)
    b.shapes = ['air', 'water'].includes(b.name) ? [] : [[0, 0, 0, 1, 1, 1]]
    return b
  }
  bot.world = { getBlock: p => bot.blockAt(p.floored()), raycast: require('prismarine-world/src/worldsync').prototype.raycast }
  bot.entity.position = p.offset(2.5, 3, 0.4)
  bot.entity.isInWater = false
  bot.entity.onGround = true
  set(0, 0, 'dirt')
  set(0, 1, 'air')
  set(0, 2, 'air')
  set(1, 1, 'water')
  set(1, 2, 'air')
  set(2, 2, 'dirt')
  t.mock.method(require('../src/behaviours/toolprep'), 'ready', () => true)
  const results = []
  dig.mock.mockImplementation(async (block, look, face, check) => {
    results.push(check())
    set(1, 2, 'cobblestone')
    results.push(check())
    set(1, 2, 'air')
    set(0, 1, 'water')
    results.push(check())
    set(0, 1, 'air')
    set(0, 0, 'spruce_planks')
    results.push(check())
  })
  castle.digCell(bot, ctx, st, cell, Date.now())
  await settle()
  assert.equal(dig.mock.callCount(), 1)
  assert.deepEqual(dig.mock.calls[0].arguments[0].position, p)
  assert.deepEqual(results, [true, false, false, false])
})

test('a worker outside the ring repairs from the exterior without routing through the front gate', async t => {
  const { bot, st, tick, world, movements } = await repairFixture(t)
  bot.entity.isInWater = false
  world.set('4,62,4', 'air')
  world.set('4,64,26', 'oak_fence')
  for (const c of blueprint.decorPlan(st.site, 0, 2).cells) {
    if (c.kind === 'fence' || c.kind === 'gate') world.set([c.x, c.y, c.z].join(','), c.kind === 'gate' ? 'oak_fence_gate' : 'oak_fence')
  }
  world.set('24,65,26', 'air')
  bot.entity.position = new Vec3(12.5, 64, 28.5)
  castle.manualTidy(st, true, true)
  tick()
  await settle()
  const walk = bot.pathfinder.goal
  assert.ok(walk?.tidyWalk)
  assert.ok(walk.z > 26, String(walk.z))
  assert.equal(movements.canDig, false)
  assert.equal(movements.strictNoBreak, true)
})

test('a shore landing followed by immediate re-entry uses another exit', async t => {
  const { bot, tick, dig, place } = await repairFixture(t)
  tick()
  await settle()
  const bank = bot.pathfinder.goal
  bot.entity.position = new Vec3(bank.x + 0.5, bank.y, bank.z + 0.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  bot.entity.position = new Vec3(4.5, 62, 4.5)
  bot.entity.isInWater = true
  bot.pathfinder.setGoal(null)
  tick()
  await settle()
  const other = bot.pathfinder.goal
  assert.ok(other instanceof goals.GoalBlock)
  assert.notDeepEqual([other.x, other.y, other.z], [bank.x, bank.y, bank.z])
  // A second immediate re-entry must not send the worker back to the first bank.
  bot.entity.position = new Vec3(other.x + 0.5, other.y, other.z + 0.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  bot.entity.position = new Vec3(4.5, 62, 4.5)
  bot.entity.isInWater = true
  bot.pathfinder.setGoal(null)
  tick()
  await settle()
  const third = bot.pathfinder.goal
  assert.ok(third instanceof goals.GoalBlock)
  for (const previous of [bank, other]) assert.notDeepEqual([third.x, third.y, third.z], [previous.x, previous.y, previous.z])
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
})

test('reissuing a lost shore goal every four seconds cannot renew a stationary walk forever', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, st, tick, dig, place } = await repairFixture(t)
  tick()
  await settle()
  const key = g => [g.x, g.y, g.z].join(',')
  const first = key(bot.pathfinder.goal)
  for (let i = 1; i <= 3; i++) {
    bot.pathfinder.setGoal(null)
    t.mock.timers.tick(4000)
    tick()
    await settle()
    if (i < 3) assert.equal(key(bot.pathfinder.goal), first)
  }
  assert.notEqual(key(bot.pathfinder.goal), first)
  assert.equal(bot.pathfinder.goal.tidyWalk, true)
  assert.deepEqual(st.blocked, {})
  assert.equal(dig.mock.callCount() + place.mock.callCount(), 0)
})

test('failed distant site walk in water takes a dry bank before retrying the site', async t => {
  const { bot, world, tick, noPath, movements, dig, place } = await repairFixture(t)
  bot.entity.position = new Vec3(4.5, 64, -48.5)
  world.set('4,64,-49', 'water')
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalNearXZ)
  noPath()
  tick()
  await settle()
  const bank = bot.pathfinder.goal
  assert.ok(bank instanceof goals.GoalBlock)
  assert.ok(Math.hypot(bank.x - 4, bank.z + 49) <= 2)
  assert.equal(movements.strictNoBreak, true)
  assert.equal(movements.allow1by1towers, false)
  tick()
  assert.equal(bot.pathfinder.goal, bank)
  bot.entity.position = new Vec3(bank.x + 0.5, bank.y, bank.z + 0.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalNearXZ)
  assert.equal(dig.mock.callCount(), 0)
  assert.equal(place.mock.callCount(), 0)
})

test('distant water without a verified bank preserves the bounded site fallback', async t => {
  const { bot, world, tick, noPath, ctx } = await repairFixture(t)
  bot.entity.position = new Vec3(4.5, 58, -48.5)
  world.set('4,58,-49', 'water')
  tick()
  await settle()
  const site = bot.pathfinder.goal
  noPath()
  tick()
  assert.equal(bot.pathfinder.goal, site)
  assert.equal(ctx.castleRepairYieldUntil, undefined)
  for (let i = 0; i < 10 && bot.pathfinder.goal === site; i++) tick()
  assert.notEqual(bot.pathfinder.goal, site)
})

test('failed distant walk below the residence uses its dry outside landing then resumes the site', async t => {
  const { bot, ctx, tick, noPath, movements, dig, place } = await repairFixture(t)
  ctx.castleShelf = { phase: 'complete', site: { x: 0, y: 64, z: -49 }, rot: 0, blueprintVersion: 2 }
  const residence = require('../src/residence')
  const { outside } = residence.CASTLE.entrance(residence.castleHome(ctx.castleShelf))
  bot.entity.position = outside.offset(4.5, -5, 0.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  const site = bot.pathfinder.goal
  assert.ok(site instanceof goals.GoalNearXZ)
  noPath()
  tick()
  await settle()
  const exit = bot.pathfinder.goal
  assert.ok(exit instanceof goals.GoalBlock)
  assert.deepEqual([exit.x, exit.y, exit.z], [outside.x, outside.y, outside.z])
  assert.equal(movements.strictNoBreak, true)
  tick()
  assert.equal(bot.pathfinder.goal, exit)
  bot.entity.position = outside.offset(0.5, 0, 0.5)
  tick()
  await settle()
  const crossing = bot.pathfinder.goal
  assert.ok(crossing instanceof goals.GoalBlock)
  assert.deepEqual([crossing.x, crossing.y, crossing.z], [outside.x, outside.y, outside.z + 8])
  bot.entity.position = outside.offset(0.5, 0, 8.5)
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalNearXZ)
  assert.equal(dig.mock.callCount() + place.mock.callCount(), 0)
})

test('failed residence exit keeps the repair intact and lets the site retry without another detour', async t => {
  const { bot, ctx, tick, noPath, st } = await repairFixture(t)
  ctx.castleShelf = { phase: 'complete', site: { x: 0, y: 64, z: -49 }, rot: 0, blueprintVersion: 2 }
  bot.entity.position = new Vec3(19.5, 59, -43.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  noPath()
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalBlock)
  noPath()
  tick()
  assert.ok(ctx.castleRepairYieldUntil > Date.now())
  tick()
  await settle()
  const retry = bot.pathfinder.goal
  assert.ok(retry instanceof goals.GoalNearXZ)
  noPath()
  tick()
  assert.equal(bot.pathfinder.goal, retry)
  assert.deepEqual(st.blocked, {})
})

test('castle-rule departure at the residence door crosses the apron toward the site before distant routing', async t => {
  const { bot, ctx, tick, dig, place } = await repairFixture(t)
  ctx.castleShelf = { phase: 'complete', site: { x: 0, y: 64, z: -49 }, rot: 0, blueprintVersion: 2 }
  ctx.stepPick = { source: 'castle-rule' }
  const residence = require('../src/residence')
  const { inside, outside } = residence.CASTLE.entrance(residence.castleHome(ctx.castleShelf))
  bot.entity.position = inside.offset(0.5, 0, 0.5)
  bot.entity.isInWater = false
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalBlock)
  assert.equal(bot.pathfinder.goal.z, outside.z)
  bot.entity.position = outside.offset(0.5, 0, 0.5)
  tick()
  await settle()
  assert.equal(bot.pathfinder.goal.z, outside.z + 8)
  bot.entity.position = outside.offset(0.5, 0, 8.5)
  tick()
  await settle()
  assert.ok(bot.pathfinder.goal instanceof goals.GoalNearXZ)
  assert.equal(dig.mock.callCount() + place.mock.callCount(), 0)
})

test('shore arrival preserves the elevated litter clock until actual progress', async t => {
  const { bot, st, ctx, world } = await repairFixture(t)
  const { d } = blueprint.siteDimensions(0, st.blueprintVersion)
  const c = castle.litterCell(st, d, 6, 74, 10)
  world.set('6,74,10', 'dirt')
  ctx.castleUpkeep = c
  const now = Date.now()
  ctx.castleUpkeepWatch = { idx: c.idx, best: 10, since: now - 50000 }
  assert.ok(castle.repairApproach(bot, ctx, st, c, now))
  const bank = bot.pathfinder.goal
  bot.entity.position = new Vec3(bank.x + 0.5, bank.y, bank.z + 0.5)
  bot.entity.isInWater = false
  assert.equal(castle.repairApproach(bot, ctx, st, c, now + 1000), false)
  assert.equal(ctx.castleUpkeepWatch?.since, now - 50000)
  assert.equal(castle.upkeepDone(bot, ctx, st, now + 1000, c), true)
})

test('distant tower walk pressed against the residence fence backs up and exits through its gate', async t => {
  const { bot, ctx, st, world, movements, dig, place } = await gateFixture(t)
  ctx.castleShelf = { ...st }
  st.site = { x: 0, y: 64, z: -90 }
  st.blueprintVersion = blueprint.lighthouseVersion(64)
  const c = { idx: 2200010, x: 8, y: 84, z: -80 }
  bot.entity.position = new Vec3(22.5, 64, 0.93)
  bot.entity.onGround = true
  const goal = new goals.GoalNearXZ(c.x, c.z, 8)
  bot.pathfinder.setGoal(goal)
  ctx.castleGoal = goal
  ctx.fleetCastleWalk = { goal, project: st, gen: require('../src/step').stepGen(ctx) }
  const route = () => castle.repairApproach(bot, ctx, st, c, Date.now())
  world.set('15,65,0', 'oak_fence')
  assert.equal(route(), false)
  world.set('15,65,0', 'air')
  for (const [x, z] of [[22, 1], [15, 1], [15, -1]]) {
    assert.equal(route(), true)
    await settle()
    assert.equal(movements.strictNoBreak, true)
    const next = bot.pathfinder.goal
    assert.deepEqual([next.x, next.y, next.z], [x, 64, z])
    bot.entity.position = new Vec3(x + 0.5, 64, z + 0.5)
  }
  assert.equal(route(), false)
  assert.equal(dig.mock.callCount() + place.mock.callCount(), 0)
})

test('tower swimmer prefers a dry bank toward the scaffold over the opposite shore', async t => {
  const { bot, st, ctx, world } = await repairFixture(t)
  st.blueprintVersion = blueprint.lighthouseVersion(64)
  world.clear()
  world.set('4,62,4', 'water')
  for (let x = 2; x <= 6; x++) world.set(x + ',63,4', 'air')
  for (const x of [3, 5]) world.set(x + ',62,4', 'air')
  for (const x of [2, 6]) world.set(x + ',62,4', 'dirt')
  const target = { x: -8, y: 80, z: 4, idx: 2200010 }
  assert.ok(castle.repairApproach(bot, ctx, st, target, Date.now()))
  assert.equal(bot.pathfinder.goal.x, 3)
})

test('tower re-entry takes a slightly longer swim toward work instead of circling the far shore', async t => {
  const { bot, st, ctx, world } = await repairFixture(t)
  st.blueprintVersion = blueprint.lighthouseVersion(64)
  world.clear()
  const target = { x: -8, y: 80, z: 4, idx: 2200010 }
  for (let x = 0; x <= 6; x++) world.set(x + ',63,4', 'air')
  for (const x of [2, 3, 4]) world.set(x + ',62,4', 'water')
  for (const x of [1, 5]) world.set(x + ',62,4', 'air')
  for (const x of [0, 6]) world.set(x + ',62,4', 'dirt')
  const now = Date.now()
  castle.repairApproach(bot, ctx, st, target, now)
  assert.equal(bot.pathfinder.goal.x, 5)
  bot.entity.position = new Vec3(5.5, 62, 4.5)
  bot.entity.isInWater = false
  castle.repairApproach(bot, ctx, st, target, now + 1000)
  bot.entity.position = new Vec3(4.5, 62, 4.5)
  bot.entity.isInWater = true
  world.set('4,62,5', 'air')
  world.set('4,62,6', 'dirt')
  world.set('4,63,5', 'air')
  world.set('4,63,6', 'air')
  castle.repairApproach(bot, ctx, st, target, now + 2000)
  assert.equal(bot.pathfinder.goal.x, 1)
})

test('5ioz: reclaim an isolated old ceiling tile only over verified grade', async t => {
  t.mock.method(require('../src/fleet-access-record'), 'snapshot', () => ({ jobs: [], reserved: new Set(), tail: null }))
  const { bot, ctx, st, world, dig } = await fixture(t)
  Object.assign(st, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006 })
  bot.entity.position = new Vec3(193.3, 68, 26.7)
  bot.entity.onGround = true
  bot.health = 20
  world.set('193,67,26', 'oak_planks')
  const cell = { x: 193, y: 67, z: 26, kind: 'air', prep: 'obstruction', clearance: true, obstruction: 'oak_planks', reclaim: 'oak_planks', idx: 123 }
  t.mock.method(require('../src/behaviours/toolprep'), 'ready', () => true)
  const checks = []
  dig.mock.mockImplementation(async (block, look, face, check) => {
    checks.push(check())
    world.set('193,63,26', 'air')
    checks.push(check())
    world.set('193,63,26', 'stone')
    bot.health = 8
    checks.push(check())
  })
  castle.digCell(bot, ctx, st, cell, Date.now())
  await settle()
  assert.deepEqual(checks, [true, false, false])
})

test('0cac: outside Gothic prep backs off the east fence and enters before targeting the roof', async t => {
  const { bot, ctx, st, world, dig } = await repairFixture(t)
  Object.assign(st, { site: { x: 143, y: 64, z: -13 }, phase: 'prep', rot: 1, blueprintVersion: 200006 })
  world.set('217,64,35', 'cherry_fence')
  world.set('217,64,32', 'birch_fence_gate')
  world.set('198,104,43', 'cobblestone')
  const cell = { x: 198, y: 104, z: 43, kind: 'air', prep: 'obstruction', clearance: true, obstruction: 'cobblestone', idx: 123 }
  for (const [x, z, tx, tz] of [[217.9, 35, 218, 35], [218.5, 35, 218, 32], [218.5, 32, 216, 32], [216.5, 32, 198, 43]]) {
    bot.entity.isInWater = false
    bot.entity.position = new Vec3(x, 64, z + 0.5)
    castle.digCell(bot, ctx, st, cell, Date.now())
    assert.deepEqual([bot.pathfinder.goal?.x, bot.pathfinder.goal?.z], [tx, tz])
  }
  assert.equal(dig.mock.callCount(), 0)
})

test('Gothic north apron stays outside for verge work but crosses for interior repairs', async t => {
  const { bot, st, ctx, world } = await gateFixture(t)
  Object.assign(st, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006 })
  world.set('173,64,-7', 'birch_fence_gate')
  bot.entity.position = new Vec3(173.5, 64, -7.5)
  const approach = z => castle.repairApproach(bot, ctx, st, { x: 180, y: 65, z, kind: 'air', idx: 2200010 }, Date.now())
  assert.equal(approach(-9), false)
  assert.equal(approach(-8), false)
  assert.ok(approach(5))
  assert.equal(bot.pathfinder.goal.z, -6)
})
