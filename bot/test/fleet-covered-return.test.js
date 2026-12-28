'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { setup, names, owner } = require('./fixtures/fleet-castle')
const fleetCastle = require('../src/fleet-castle')
const castle = require('../src/behaviours/castle')
const goal = require('../src/goal')
const task = require('../src/task')
const { terrain } = require('../src/temporary-egress')
const { walkToSurface } = require('../src/castle-quarry')

function failures() {
  return console.log.mock.calls.map(call => call.arguments[0]).filter(line => /^fleet castle surface return failed:/.test(line))
}

function cave(t, open = true, project) {
  t.mock.method(console, 'log', () => {})
  const { client } = setup(t)
  const { bot, ctx, ticker, say } = client(names[0])
  ticker.work()
  bot.entity.position = new Vec3(0.5, 49, -1.5)
  bot.entity.onGround = true
  bot.game.minY = -64
  bot.game.height = 384
  bot.health = bot.food = 20
  bot.entities = {}
  bot.dig = () => assert.fail('covered return dug terrain')
  bot.placeBlock = () => assert.fail('covered return placed terrain')
  bot.mine = () => assert.fail('covered return armed native mining')
  bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  bot.pathfinder.setMovements = () => {}
  const targets = []
  bot.pathfinder.setGoal = function (g) {
    this.goal = g
    if (g) targets.push({ point: [g.x, g.y, g.z], canDig: this.movements.canDig, strict: this.movements.strictNoBreak, place: this.movements.allow1by1towers })
  }
  bot.blockAt = (p) => {
    const surface = p.x === -2 && p.z === -2 ? 49 : 64 // a legitimate natural low bench
    const tread = 49 + p.x
    const corridor = p.z === -2 && p.x >= 0 && p.x <= 14 && p.y >= tread && p.y <= tread + 2 &&
      (open || p.x === 0 && p.y < tread + 2)
    const air = p.y >= surface || corridor
    return { position: p, name: air ? 'air' : 'stone', stateId: air ? 0 : 1, boundingBox: air ? 'empty' : 'block' }
  }
  const anchor = fleetCastle.publish(bot, fleetCastle.begin(bot), project || { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 })
  ctx.castle = { ...anchor, phase: 'prep', progress: { done: 50, total: 700 }, blocked: {} }
  ctx.step = 'castle'
  ctx.stepStatus = 'running'
  ctx.lastGoalKey = 'stay'
  const menu = t.mock.method(castle, 'menuFact', () => {
    ctx.castleWord = { word: 'blocked' }
    return 'blocked'
  })
  say('autonomous on')
  delete bot.players[owner]
  assert.equal(goal.goalFacts(bot, ctx).castle, 'blocked')
  return { bot, ctx, ticker, targets, menu, openRoute: () => { open = true } }
}

async function surfaceWaypoint(bot, ctx, ticker, x) {
  for (let pending = 0; pending < 32; pending++) {
    assert.equal((await ticker.tick()).decision.action, 'gocastle')
    assert.equal(ctx.stepStatus, 'running')
    const goal = bot.pathfinder.goal
    if (goal) {
      assert.deepEqual([goal.x, goal.y, goal.z], [x, 49 + x, -2])
      return { goal, pending }
    }
  }
  assert.fail(`missing surface waypoint ${x}`)
}

async function climbTunnel(bot, ctx, ticker) {
  let pending = 0
  for (let x = 1; x <= 12; x++) {
    const result = await surfaceWaypoint(bot, ctx, ticker, x)
    pending += result.pending
    const g = result.goal
    bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
  }
  return pending
}

test('covered prep worker can leave an iron ore floor without mining it', async t => {
  const { bot, ctx, ticker, targets } = cave(t)
  const blockAt = bot.blockAt
  bot.blockAt = p => p.equals(new Vec3(0, 48, -2))
    ? { position: p, name: 'iron_ore', stateId: 15, boundingBox: 'block' }
    : blockAt(p)
  await surfaceWaypoint(bot, ctx, ticker, 1)
  assert.equal(targets[0].canDig, false)
  assert.equal(targets[0].place, false)
})

test('ordinary fleet work walks out a known tunnel and rejoins prep through strict grounded waypoints', async t => {
  const { bot, ctx, ticker, targets } = cave(t)
  const start = Date.now()
  task.taskTick(bot, ctx, start)
  const fleetProject = ctx.castle.fleetProject
  ctx.castle.fleetProject = null // the solo watchdog window predates the shared order
  assert.equal(task.applyCommit(bot, ctx, 'castle', 'house-build', 'build', start, { houseStep: 'build' }), true)
  ctx.castle.fleetProject = fleetProject
  ctx.taskPlanStep = 'build'
  ctx.stallPreempt = { step: 'build', until: start + 60000 }
  assert.equal(goal.fleetPrepWaiting(bot, ctx), false)
  // Let the real search exhaust its 8ms slice after each node. A pending
  // search owns the tick before it can give the native body a waypoint.
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 10))
  assert.ok(await climbTunnel(bot, ctx, ticker) > 0)
  assert.equal(ctx.goal.commit, null)
  assert.equal(ctx.taskPlanStep, null)
  assert.ok(targets.every(x => x.strict === true && !x.canDig && !x.place))
  assert.equal(ctx.stepStatus, 'running')
  assert.equal((await ticker.tick()).decision.action, 'gocastle')
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(bot.pathfinder.goal ?? null, null)
  assert.equal(goal.fleetPrepWaiting(bot, ctx), true)
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
})

test('low outdoor ground stays in fleet prep and shelter or explicit orders keep priority', async t => {
  const { bot, ctx } = cave(t)
  bot.entity.position = new Vec3(-1.5, 49, -1.5)
  assert.equal(goal.fleetPrepWaiting(bot, ctx), true)
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  bot.entity.position = new Vec3(0.5, 49, -1.5)
  ctx.bring = { item: 'stone' }
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  delete ctx.bring
  ctx.inShelter = true
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  ctx.inShelter = false
  bot.time.timeOfDay = 14500
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
})

test('a recorded active quarry return gets the body before the covered-site return', async t => {
  const { bot, ctx, ticker, targets } = cave(t)
  ctx.castle.quarryEntrance = { x: 15, y: 64, z: -2, floor: 1, world: terrain.identity(bot) }
  const result = await ticker.tick()
  assert.equal(result.decision.action, 'enclosed')
  assert.equal(ctx.lastGoalKey, 'castle-quarry-walk')
  assert.deepEqual(targets.map(x => x.point), [[1, 50, -2]])
  assert.equal(ctx.castle.quarryEntrance.y, 64)
})

test('a sealed covered pocket reports bounded no route without guessing an edit or claiming arrival', async t => {
  const { bot, ctx, ticker, targets, openRoute } = cave(t, false)
  assert.equal((await ticker.tick()).decision.action, 'gocastle')
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  const leg = ctx.gosite
  for (let i = 0; i < 4; i++) {
    ctx.lastPathStatus = 'noPath'
    ctx.stuck = true
    assert.equal((await ticker.tick()).decision.action, 'idle')
    assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
    assert.equal(ctx.gosite, leg)
  }
  assert.equal(bot.pathfinder.goal ?? null, null)
  assert.deepEqual(targets, [])
  assert.equal(goal.fleetPrepWaiting(bot, ctx), false)
  openRoute()
  assert.equal((await ticker.tick()).decision.action, 'idle', 'reuse the bounded retry clock at the same stance')
  ctx.gosite.surface.retryAt = Date.now() - 1
  await climbTunnel(bot, ctx, ticker)
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'done')
  assert.deepEqual(failures(), [
    'fleet castle surface return failed: no verified walkable outlet cause=search-exhausted visited=1 queued=1 atCap=0 rise=0 skyOnly=0 noStance=12 clearance=0 changed=0 occupied=0'
  ])
})

function litterTunnel(t, x = 9) {
  const f = cave(t)
  const { bot } = f
  bot.entity.position = bot.entity.position.offset(6, 6, 0)
  const read = bot.blockAt
  // The bridge decodes blockAt from prismarine-block state IDs (bridge/chunks.js).
  const registry = require('minecraft-data')('26.1.2')
  const Block = require('prismarine-block')(registry)
  const contact = new Vec3(x, 49 + x, -2)
  const litter = Block.fromStateId(registry.blocksByName.leaf_litter.defaultState, 0)
  litter.position = contact
  bot.blockAt = p => terrain.same(p, contact) ? litter : read(p)
  return { ...f, litter }
}

for (const x of [6, 9, 12]) test('covered return crosses dry litter at tread ' + x + ' and resumes prep', async t => {
  const { bot, ctx, ticker, targets } = litterTunnel(t, x)
  // The first outdoor tread is transit only if its feet still contain litter.
  for (let step = 7; step <= (x === 12 ? 13 : 12); step++) {
    const { goal } = await surfaceWaypoint(bot, ctx, ticker, step)
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(bot.pathfinder.goal ?? null, null)
  assert.ok(targets.every(x => x.strict && !x.canDig && !x.place))
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
})

test('a nearby dry log cannot extend a litter crossing on a covered return', async t => {
  const { bot, ctx, ticker, targets, litter } = litterTunnel(t)
  const read = bot.blockAt
  const floor = litter.position.offset(1, 0, 0)
  const registry = require('minecraft-data')('26.1.2')
  const log = require('prismarine-block')(registry).fromStateId(registry.blocksByName.oak_log.defaultState, 0)
  log.position = floor
  bot.blockAt = p => terrain.same(p, floor) ? log : read(p)
  t.mock.method(performance, 'now', () => 0)
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.deepEqual(targets, [])
})

for (const change of ['wet', 'grass', 'unknown', 'occupied', 'protected', 'state', 'cover', 'timeout']) {
  test('covered litter return stops on ' + change, async t => {
    const { bot, ctx, ticker, targets, litter } = litterTunnel(t)
    await surfaceWaypoint(bot, ctx, ticker, 7)
    const read = bot.blockAt
    if (change === 'wet') litter.getProperties = () => ({ waterlogged: true })
    if (change === 'grass') litter.name = 'short_grass'
    if (change === 'unknown') bot.blockAt = p => terrain.same(p, litter.position) ? null : read(p)
    if (change === 'occupied') bot.players.peer = { entity: { position: litter.position.offset(0.5, 0, 0.5) } }
    if (change === 'protected') t.mock.method(castle, 'savedEstateDeny', (_, ctx, cell) => terrain.same(cell, litter.position))
    if (change === 'state') litter.stateId++
    if (change === 'cover') bot.blockAt = p => p.y === 70 ? { position: p, name: 'stone', stateId: 1, boundingBox: 'block' } : read(p)
    if (change === 'timeout') ctx.gosite.surface.walkUntil = 0
    await ticker.tick()
    assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
    assert.equal(bot.pathfinder.goal ?? null, null)
    assert.equal(targets.length, 1)
  })
}

test('invalid starting floor fails before searching', async t => {
  const { bot, ctx, ticker, targets } = cave(t)
  const read = bot.blockAt
  bot.blockAt = p => p.y === 48 ? null : read(p)
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.deepEqual(targets, [])
  assert.equal(failures().length, 1)
  assert.match(failures()[0], /cause=invalid-start$/)
})

test('an occupied first edge counts as a refused search attempt', async t => {
  const { bot, ctx, ticker, targets } = cave(t)
  // temporary-egress.routeOccupied checks player entity bounds at the tread.
  bot.players.peer = { entity: { position: bot.entity.position.offset(1, 1, 0) } }
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.deepEqual(targets, [])
  assert.equal(failures().length, 1)
  assert.match(failures()[0], /cause=search-exhausted visited=1 .* occupied=1$/)
})

test('a newly occupied path only reports failure after the walk wait expires', async t => {
  const { bot, ctx, ticker } = cave(t)
  await surfaceWaypoint(bot, ctx, ticker, 1)
  bot.players.peer = { entity: { position: bot.entity.position.offset(1, 1, 0) } }
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'running')
  assert.deepEqual(failures(), [])
  ctx.gosite.surface.waitUntil = Date.now() - 1
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.equal(failures().length, 1)
  assert.match(failures()[0], /cause=walk-occupied visited=13 .* rise=12 .* occupied=0$/)
})

test('cover added above the last waypoint fails the outdoor recheck', async t => {
  const { bot, ctx, ticker } = cave(t)
  await climbTunnel(bot, ctx, ticker)
  const read = bot.blockAt
  bot.blockAt = p => p.y === 70 ? { position: p, name: 'stone', stateId: 1, boundingBox: 'block' } : read(p)
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.equal(failures().length, 1)
  assert.match(failures()[0], /cause=recheck-failed /)
})

test('surface failures separate position loss, deadline and walk interruptions', t => {
  const { bot, ctx } = cave(t)
  const start = bot.entity.position
  const read = bot.blockAt
  t.mock.method(performance, 'now', () => 0)
  for (const cause of ['missing-feet', 'deadline', 'walk-timeout', 'walk-off-path', 'walk-changed']) {
    const leg = { deadline: 120000 }
    if (cause.startsWith('walk-')) assert.equal(walkToSurface(bot, ctx, leg, 0), 'walking')
    if (cause === 'missing-feet') bot.entity.position = null
    if (cause === 'walk-off-path') bot.entity.position = start.offset(0, 0, 4)
    if (cause === 'walk-changed') bot.blockAt = () => null
    const now = cause === 'deadline' ? leg.deadline : leg.walkUntil || 0
    assert.equal(walkToSurface(bot, ctx, leg, now), 'blocked')
    assert.equal(leg.surfaceCause, cause)
    bot.entity.position = start
    bot.blockAt = read
    terrain.clearWalk(bot, ctx)
  }
})

test('a broad low ceiling reaches the queue cap and separates sky holes from low steps', t => {
  const { bot, ctx } = cave(t)
  t.mock.method(performance, 'now', () => 0)
  bot.blockAt = p => {
    const step = p.x === 1 && p.z === -2
    const hole = p.x === -1 && p.z === -2
    const floor = step ? 50 : 49
    const air = p.y >= floor && (hole || p.y < floor + 2)
    return { position: p, name: air ? 'air' : 'stone', stateId: air ? 0 : 1, boundingBox: air ? 'empty' : 'block' }
  }
  const leg = { deadline: 120000 }
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'blocked')
  assert.equal(leg.surfaceCause, 'search-exhausted')
  assert.equal(leg.surfaceStats.atCap, 1)
  assert.equal(leg.surfaceStats.skyOnly, 1)
  assert.equal(leg.surfaceStats.clearance, 4)
})

test('a floor state change between stance and route checks counts once', t => {
  const { bot, ctx } = cave(t)
  const read = bot.blockAt
  let floorReads = 0
  bot.blockAt = p => {
    const block = read(p)
    if (p.x === 1 && p.z === -2 && p.y === 49) block.stateId = ++floorReads
    return block
  }
  const leg = { deadline: 120000 }
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'blocked')
  assert.equal(leg.surfaceStats.changed, 1)
  assert.equal(floorReads, 3) // level feet, step-up floor, route recheck
})

test('a surfaced body leaves a sealed retry immediately even before its clock opens', async t => {
  const { bot, ctx, ticker } = cave(t, false)
  assert.equal((await ticker.tick()).decision.action, 'gocastle')
  bot.entity.position = new Vec3(-1.5, 49, -1.5)
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
})

test('urgent combat stops the live escape waypoint on the same tick', async t => {
  const { bot, ctx, ticker } = cave(t)
  const { goal: old } = await surfaceWaypoint(bot, ctx, ticker, 1)
  bot.inventory.items = () => [{ name: 'diamond_sword', count: 1 }]
  bot.heldItem = bot.inventory.items()[0]
  bot.attack = () => {}
  bot.lookAt = async () => {}
  bot.entities[9] = { id: 9, name: 'zombie', type: 'mob', position: new Vec3(0.7, 49, -1.5), onGround: true, isValid: true }
  assert.equal((await ticker.tick()).decision.action, 'fight')
  assert.notEqual(bot.pathfinder.goal, old)
  assert.equal(ctx.temporaryEgressGoal ?? null, null)
})

test('a food emergency can preempt the live surface movement immediately', async t => {
  const { bot, ctx, ticker } = cave(t)
  const { goal: old } = await surfaceWaypoint(bot, ctx, ticker, 1)
  bot.food = 2
  bot.health = 7
  t.mock.method(require('../src/behaviours/food-recovery'), 'available', () => true)
  assert.equal((await ticker.tick()).decision.action, 'foodRecovery')
  assert.notEqual(bot.pathfinder.goal, old)
  assert.equal(ctx.temporaryEgressGoal ?? null, null)
})

async function privateRepair(bot, ctx, ticker, y) {
  ctx.castle = { site: { x: 0, y, z: 0 }, rot: 0, blueprintVersion: 3, adopted: true, phase: 'complete', blocked: {} }
  ticker.selectResidence()
  await ticker.tick()
  ctx.step = null
  castle.menuFact.mock.mockImplementation(() => 'fence-batch')
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  bot.world = { getBlock: () => null }
  ctx.lastPathStatus = 'none'
  castle.placeCell(bot, ctx, ctx.castle, { x: 12, y, z: -2, idx: 21, kind: 'fence' }, { name: 'oak_fence' }, Date.now())
  const { GoalPlaceBlock } = require('mineflayer-pathfinder').goals
  assert.ok(bot.pathfinder.goal instanceof GoalPlaceBlock)
  assert.deepEqual(bot.pathfinder.goal.pos, new Vec3(12, y, -2))
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  ticker.setPathStatus('noPath')
}

test('private adopted repair walks out through a verified outlet without editing or striking the fence', async t => {
  const { bot, ctx, ticker, targets } = cave(t)
  await privateRepair(bot, ctx, ticker, 64)
  await climbTunnel(bot, ctx, ticker)
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'done')
  assert.ok(targets.slice(1).every(x => x.strict && !x.canDig && !x.place))
  assert.deepEqual(ctx.castle.blocked, {})
})

test('covered private repair yields at five below grade with no path, without rotating targets', async t => {
  const { bot, ctx, ticker, targets } = cave(t, false)
  await privateRepair(bot, ctx, ticker, 54)
  ctx.step = 'gather'
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  ctx.step = 'castle'
  ctx.castle.parked = true
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  ctx.castle.parked = false
  assert.equal((await ticker.tick()).decision.action, 'gocastle')
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.ok(ctx.castleRepairYieldUntil > Date.now())
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  assert.equal(targets.length, 1)
  assert.deepEqual(ctx.castle.blocked, {})
})

test('private repair leaves reachable work alone and yields a distant blocked approach when travel is vetoed', async t => {
  const { bot, ctx, ticker } = cave(t, false)
  await privateRepair(bot, ctx, ticker, 54)
  const p = ctx.castleGoal.pos
  p.x = 1
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  assert.equal(castle.far(bot, ctx, ctx.castle, { ...p, idx: 21 }, 5.5, Date.now()), false)
  p.x = 12
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), true)
  assert.equal(castle.far(bot, ctx, ctx.castle, { ...p, idx: 21 }, 5.5, Date.now()), true)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.ok(ctx.castleRepairYieldUntil > Date.now())
  assert.deepEqual(ctx.castle.blocked, {})
})

test('a failed yard fill from below the entire fill window diagnoses the tunnel, not the cell', async t => {
  const { bot, ctx, ticker } = cave(t, false)
  await privateRepair(bot, ctx, ticker, 64)
  const read = bot.blockAt
  bot.blockAt = p => p.x === 12 && p.z === -2 && p.y >= 61
    ? { position: p, name: 'air', stateId: 0, boundingBox: 'empty' }
    : read(p)
  const fill = castle.fillTargets(bot, ctx, ctx.castle, Date.now()).find(c => c.x === 12 && c.z === -2)
  assert.equal(fill.y, 61)
  ticker.setPathStatus('none')
  castle.placeCell(bot, ctx, ctx.castle, fill, { name: 'cobblestone' }, Date.now())
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  ticker.setPathStatus('noPath')
  ctx.castleGoalIdx = fill.idx - 1
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false)
  ctx.castleGoalIdx = fill.idx
  const start = bot.entity.position
  bot.entity.position = new Vec3(10.5, 57, -1.5)
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false, 'still in reach from below')
  bot.entity.position = new Vec3(0.5, 58, -1.5)
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), false, 'inside the repair window')
  bot.entity.position = start
  ctx.castleUpkeepWatch = { idx: fill.idx, best: 10, since: Date.now() }
  assert.equal(goal.fleetSurfaceReturning(bot, ctx), true)
  assert.equal((await ticker.tick()).decision.action, 'gocastle')
  assert.equal(ctx.castleUpkeepWatch, null)
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.deepEqual(ctx.castle.blocked, {})
})

test('covered return recentres on the supporting edge without stepping across air', t => {
  const { bot, ctx } = cave(t)
  const read = bot.blockAt
  bot.blockAt = p => p.z === -1 && p.x === 0 && p.y >= 48 && p.y <= 50
    ? { position: p, name: 'air', stateId: 0, boundingBox: 'empty' } : read(p)
  bot.entity.position = new Vec3(0.5, 49, -0.5)
  assert.equal(walkToSurface(bot, ctx, { deadline: 120000 }, 0), 'blocked')
  bot.entity.position.z = -0.718
  const leg = { deadline: 120000 }
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'walking')
  assert.equal(bot.pathfinder.goal.z, -2)
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.equal(walkToSurface(bot, ctx, leg, leg.walkUntil), 'blocked')
})

test('prep walks past an open ravine floor when the same stairs reach working height', t => {
  const { bot, ctx } = cave(t)
  const read = bot.blockAt
  bot.blockAt = p => p.z === -2 && [4, 5].includes(p.x) && p.y >= 49 + p.x
    ? { position: p, name: 'air', stateId: 0, boundingBox: 'empty' } : read(p)
  const leg = { deadline: 120000, project: ctx.castle }
  for (let i = 0; i < 32 && !leg.plan; i++) assert.equal(walkToSurface(bot, ctx, leg, 0), 'walking')
  assert.ok(leg.plan.path.at(-1).y >= 61)
})

test('prep retains a low outdoor exit when the stairs end there', t => {
  const { bot, ctx } = cave(t)
  bot.blockAt = p => {
    const air = p.z === -2 && p.x >= 0 && p.x <= 5 && p.y >= 49 + p.x && (p.x >= 4 || p.y <= 51 + p.x)
    return { position: p, name: air ? 'air' : 'stone', stateId: air ? 0 : 1, boundingBox: air ? 'empty' : 'block' }
  }
  const leg = { deadline: 120000, project: ctx.castle }
  for (let i = 0; i < 32 && !leg.plan; i++) assert.equal(walkToSurface(bot, ctx, leg, 0), 'walking')
  assert.equal(leg.plan.path.at(-1).y, 54)
})

test('covered return steps off a mushroom onto adjacent dry footing without digging', t => {
  const { bot, ctx } = cave(t)
  const read = bot.blockAt
  let plant = 'red_mushroom'
  bot.blockAt = p => p.x === 0 && p.z === -2 && p.y === 49
    ? { position: p, name: plant, boundingBox: 'empty', shapes: [] }
    : p.x === 0 && p.z === -1 && [49, 50].includes(p.y)
      ? { position: p, name: 'air', stateId: 0, boundingBox: 'empty' } : read(p)
  const leg = { deadline: 120000 }
  plant = 'water'
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'blocked')
  plant = 'red_mushroom'
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'walking')
  assert.deepEqual(['x', 'y', 'z'].map(k => bot.pathfinder.goal[k]), [0, 49, -1])
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.equal(walkToSurface(bot, ctx, leg, leg.walkUntil), 'blocked')
})

test('isolated prep pillar permits only a clear two-block descent onto dry connected ground', t => {
  const { bot, ctx } = cave(t, false)
  const read = bot.blockAt
  bot.blockAt = p => p.x === 0 && p.z >= -1 && p.z <= 0 && p.y >= 47 && p.y <= 50
    ? { position: p, name: 'air', stateId: 0, boundingBox: 'empty' } : read(p)
  const leg = { deadline: 120000, project: ctx.castle }
  bot.players.peer = { entity: { position: new Vec3(0.5, 47, -0.5) } }
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'blocked')
  delete bot.players.peer
  assert.equal(walkToSurface(bot, ctx, leg, 1), 'walking')
  assert.deepEqual(['x', 'y', 'z'].map(k => bot.pathfinder.goal[k]), [0, 47, -1])
  assert.equal(bot.pathfinder.movements.canDig, false)
})

test('prep lip with occupied support can sidestep above a shallow dry floor only', t => {
  const { bot, ctx } = cave(t)
  const read = bot.blockAt
  bot.entity.position = new Vec3(0.5, 49, -0.75)
  bot.players.peer = { entity: { position: new Vec3(0.5, 49, -1.5) } }
  let deep = true
  bot.blockAt = p => p.z === -1 && p.x === 0 && p.y >= (deep ? 47 : 48) && p.y <= 50 ||
    p.z === -1 && p.x === 1 && [49, 50].includes(p.y)
    ? { position: p, name: 'air', stateId: 0, boundingBox: 'empty' } : read(p)
  const leg = { deadline: 120000, project: ctx.castle }
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'blocked')
  deep = false
  assert.equal(walkToSurface(bot, ctx, leg, 1), 'walking')
  assert.deepEqual(['x', 'y', 'z'].map(k => bot.pathfinder.goal[k]), [1, 49, -1])
  assert.equal(bot.pathfinder.movements.canDig, false)
})

for (const lip of [true, false]) test('prep descent onto dry connected stairs from ' + (lip ? 'trunk edge' : 'pillar'), t => {
  const { bot, ctx } = cave(t, false)
  bot.entity.position = new Vec3(0.5, 49, lip ? -0.75 : -0.5)
  let floor = 'grass_block'
  bot.blockAt = p => {
    const top = p.x !== 0 || p.z < -2 ? 52 : p.z === -2 ? 48 : p.z === -1 ? (lip ? 46 : 48) : 46 + Number(lip) + (lip ? p.z : -p.z)
    const name = p.y > top ? 'air' : p.z === -2 ? 'oak_log' : lip && p.z === -1 ? floor : 'grass_block'
    return { position: p, name, stateId: 1, boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const leg = { deadline: 120000, project: ctx.castle }
  if (lip) floor = 'water'
  else bot.players.peer = { entity: { position: new Vec3(0.5, 46, 1.5) } }
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'blocked')
  floor = 'grass_block'
  delete bot.players.peer
  assert.equal(walkToSurface(bot, ctx, leg, 1), 'walking')
  assert.deepEqual(['x', 'y', 'z'].map(k => bot.pathfinder.goal[k]), [0, lip ? 48 : 47, 0])
  assert.equal(bot.pathfinder.movements.canDig, false)
})

test('deep prep retreat north of the large footprint still seeks a surface exit', t => {
  const { bot, ctx } = cave(t, true, {
    site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: require('../src/castle').scaledVersion(3, 200)
  })
  const { coveredFleetReturn } = require('../src/behaviours/gocastle')
  bot.entity.position = new Vec3(175.5, 23, -44.5)
  assert.equal(castle.nearSite(bot, ctx.castle), false)
  assert.equal(coveredFleetReturn(bot, ctx), true)
  bot.entity.position.z = -95
  assert.equal(coveredFleetReturn(bot, ctx), false)
})

test('deep prep recognises a high natural ceiling below grade only when loaded', t => {
  const { bot, ctx } = cave(t)
  const { coveredFleetReturn } = require('../src/behaviours/gocastle')
  bot.entity.position = new Vec3(0.5, 32, -1.5)
  let roof = 42
  let material = 'stone'
  let unloaded
  bot.blockAt = p => p.y === unloaded ? null : p.y >= roof
    ? { name: material, boundingBox: 'block' }
    : { name: 'cave_air', boundingBox: 'empty' }
  assert.equal(coveredFleetReturn(bot, ctx), true)
  unloaded = 41
  assert.equal(coveredFleetReturn(bot, ctx), false)
  unloaded = undefined
  material = 'oak_planks'
  assert.equal(coveredFleetReturn(bot, ctx), false)
  material = 'stone'
  roof = 65
  assert.equal(coveredFleetReturn(bot, ctx), false)
})

test('large fleet grading can climb to a verified surface when a sealed cave has no walkable exit', async t => {
  const { bot, ctx, ticker, targets } = cave(t, false, {
    site: { x: -40, y: 64, z: -40 }, rot: 1, blueprintVersion: 200003
  })
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'running')
  const target = targets.at(-1)
  assert.equal(target.canDig, true)
  assert.equal(target.point[1], 64)
  await ticker.tick()
  assert.equal(targets.length, 1)
  bot.entity.position = new Vec3(...target.point).offset(0.5, 0, 0.5)
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.gosite, null)
})

test('a sealed climb releases its goal if the landing is obstructed', async t => {
  const { bot, ctx, ticker, targets, openRoute } = cave(t, false, {
    site: { x: -40, y: 64, z: -40 }, rot: 1, blueprintVersion: 200003
  })
  await ticker.tick()
  const [x, y, z] = targets.at(-1).point
  const read = bot.blockAt
  bot.blockAt = p => p.x === x && p.y === y && p.z === z ? { name: 'chest', boundingBox: 'block' } : read(p)
  await ticker.tick()
  assert.equal(ctx.stepStatus, 'failed:castle-surface-route')
  assert.equal(bot.pathfinder.goal, null)
  assert.ok(!ctx.gosite.climbing)
  // Idle has no live goal. Verify the lease on the next actual route.
  bot.blockAt = read
  openRoute()
  ctx.gosite.surface.retryAt = Date.now() - 1
  await surfaceWaypoint(bot, ctx, ticker, 1)
  assert.equal(targets.at(-1).canDig, false)
  assert.equal(targets.at(-1).strict, true)
})

test('prep pillar can land beside a wall with a clear sideways sandstone exit', t => {
  const { bot, ctx } = cave(t, false)
  const read = bot.blockAt
  bot.blockAt = p => {
    if (p.z !== -1 || ![0, 1].includes(p.x) || p.y < 46) return read(p)
    const air = p.y > 46
    return { position: p, name: air ? 'air' : 'sandstone', stateId: air ? 0 : 1, boundingBox: air ? 'empty' : 'block' }
  }
  const leg = { deadline: 120000, project: ctx.castle }
  bot.players.peer = { entity: { position: new Vec3(1.5, 47, -0.5) } }
  assert.equal(walkToSurface(bot, ctx, leg, 0), 'blocked')
  delete bot.players.peer
  assert.equal(walkToSurface(bot, ctx, leg, 1), 'walking')
  assert.deepEqual(['x', 'y', 'z'].map(k => bot.pathfinder.goal[k]), [0, 47, -1])
  assert.equal(bot.pathfinder.movements.canDig, false)
})

test('Gothic prep reaches natural ground eight blocks away across a graded strip', async t => {
  const { bot, ticker, targets } = cave(t, false, {
    site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006
  })
  bot.entity.position = new Vec3(159.5, 54, 56.5)
  bot.blockAt = p => {
    const air = p.y >= 64 || (p.x === 159 && p.z === 56 && p.y >= 54 && p.y < 59)
    const grade = p.y === 63 && p.x !== 151 && p.x !== 155
    return { position: p, name: air ? 'air' : grade ? 'cobblestone' : 'stone', stateId: air ? 0 : 1, boundingBox: air ? 'empty' : 'block' }
  }
  await ticker.tick()
  assert.deepEqual(targets.at(-1)?.point, [151, 64, 48])
})
