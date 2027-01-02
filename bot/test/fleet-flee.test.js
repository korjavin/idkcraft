'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { setup, names } = require('./fixtures/fleet-castle')
const { fleeReflex, reflexGuard } = require('../src/reflexes')
const { hasLanding, escapeLeg } = require('../src/fleet-flee')
const { claimBody } = require('../src/body')

function course(t) {
  const c = setup(t).client(names[0])
  c.say('build castle 80')
  const { bot, ctx } = c
  const site = ctx.castle.site
  const p = new Vec3(site.x + 14, site.y + 4, site.z + 14)
  bot.entity.position = p.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  const threat = { id: 33, type: 'mob', name: 'creeper', position: bot.entity.position.offset(4, 0, 0) }
  const floor = new Set()
  for (let z = 0; z < 10; z++) floor.add(p.offset(0, -1, z).toString())
  let reads = 0
  bot.blockAt = q => {
    reads++
    const full = floor.has(q.floored().toString())
    return { position: q.floored(), stateId: full ? 1 : 0, name: full ? 'stone' : 'air', boundingBox: full ? 'block' : 'empty' }
  }
  const issued = []
  let moving = true
  bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  bot.pathfinder.isMoving = () => moving
  bot.pathfinder.setGoal = g => { bot.pathfinder.goal = g; issued.push(g); moving = !!g }
  bot.entities = { 33: threat }
  return { c, bot, ctx, p, threat, floor, issued, reads: () => reads, stopped: () => { moving = false } }
}

test('normal fleet ticker reclaims the actual native goal and keeps a moving witnessed leg', async t => {
  const { c, bot, ctx, threat, issued } = course(t)
  const tick = async () => (await c.ticker.tick()).decision.action
  assert.equal(await tick(), 'flee')
  const initial = bot.pathfinder.goal
  assert.ok(initial instanceof goals.GoalBlock)
  assert.equal(bot.pathfinder.movements.strictNoBreak, true)
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.equal(bot.pathfinder.movements.allow1by1towers, false)
  const count = issued.length
  ctx.lastGoalKey = 'work-label-only'
  assert.equal(await tick(), 'flee')
  assert.equal(issued.length, count)
  const start = threat.position
  threat.position = start.offset(30, 0, 0)
  assert.equal(await tick(), 'castle')
  assert.equal(ctx.fleetFlee, null)
  // The castle executor wrote its own GoalBlock while the diagnostic label
  // still named the same creeper. A fresh range entry must take the body.
  const work = new goals.GoalBlock(0, 0, 0)
  bot.pathfinder.setGoal(work)
  ctx.lastGoalKey = 'flee:33'
  ctx.lastPathStatus = 'noPath'
  threat.position = start
  assert.equal(await tick(), 'flee')
  assert.notEqual(bot.pathfinder.goal, work)
  assert.equal(bot.pathfinder.goal, ctx.fleetFlee.goal)
  assert.equal(ctx.reflexMove.noPath, 0)
  assert.equal(ctx.lastPathStatus, 'none')

  // A work handoff in range also starts a fresh guard, while a continuous
  // owned escape measures increasing separation as physical progress.
  bot.pathfinder.setGoal(work)
  ctx.reflexMove.bestAt = Date.now() - 30000
  assert.equal(await tick(), 'flee')
  assert.notEqual(bot.pathfinder.goal, work)
  const g = bot.pathfinder.goal
  ctx.reflexMove.bestAt = Date.now() - 30000
  threat.position = start.offset(2, 0, 0)
  assert.equal(await tick(), 'flee')
  assert.equal(bot.pathfinder.goal, g)
  claimBody(bot, ctx, 'work')
  assert.equal(bot.pathfinder.movements.strictNoBreak, true)
})

test('only an owned failed projection searches for an alternative on otherwise valid ground', t => {
  const { bot, ctx, p, floor, threat, stopped, reads } = course(t)
  for (let x = -8; x <= 2; x++) for (let z = -8; z <= 8; z++) floor.add(p.offset(x, -1, z).toString())
  ctx.lastPathStatus = 'noPath'
  fleeReflex(bot, ctx)
  const projected = bot.pathfinder.goal
  assert.ok(projected instanceof goals.GoalNear)
  const n = reads()
  fleeReflex(bot, ctx)
  assert.equal(reads(), n)
  stopped()
  ctx.lastPathStatus = 'noPath'
  fleeReflex(bot, ctx)
  const next = bot.pathfinder.goal
  assert.ok(next instanceof goals.GoalBlock)
  assert.ok(bot.entity.position.distanceTo(threat.position) < new Vec3(next.x + .5, next.y, next.z + .5).distanceTo(threat.position))
})

test('a blocked or airborne course retains the ordinary fallback and close defense', t => {
  const { bot, ctx, p, threat } = course(t)
  assert.equal(hasLanding(bot, new goals.GoalNear(p.x - 6, p.y, p.z, 1)), false)
  bot.players.blocker = { entity: { position: p.offset(0.5, 0, 1.5) } }
  assert.equal(escapeLeg(bot, threat.position), null)
  delete bot.players.blocker
  bot.entity.onGround = false
  let hits = 0
  bot.attack = () => { hits++ }
  bot.lookAt = () => {}
  threat.position = bot.entity.position.offset(2, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
  assert.equal(hits, 1)
  assert.ok(bot.pathfinder.goal instanceof goals.GoalNear)
  assert.ok(!ctx.fleetFleeWalk)
  const guard = {}
  assert.equal(reflexGuard(guard, 'flee:33', 4, 0, true), 'go')
  assert.equal(reflexGuard(guard, 'flee:33', 3, 16000, true), 'stale')
  assert.equal(reflexGuard(guard, 'flee:33', 3, 18000, true), 'dropped')
})

function pocket(t) {
  const c = course(t)
  const { bot, threat, ctx } = c
  ctx.castle.phase = 'complete'
  const start = bot.entity.position.offset(1, -7, 6).floored()
  threat.position = start.offset(0.5, 0, 0.5)
  bot.world = { raycast: () => ({}) }
  const holes = new Set([start, start.offset(-1, 0, 0)].flatMap(p => [String(p), String(p.offset(0, 1, 0))]))
  // A low wall with air above is still impassable under the low ceiling.
  holes.add(String(start.offset(1, 1, 0)))
  bot.blockAt = q => holes.has(String(q.floored()))
    ? { name: 'air', boundingBox: 'empty', shapes: [] }
    : { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
  return { ...c, start, holes }
}

test('complete fleet ignores a sealed pocket, releases its own flee and reacts when the roof opens', t => {
  const { bot, ctx, start, holes } = pocket(t)
  const state = require('../src/perception').buildState(bot)
  assert.equal(state._snap.name, 'creeper')
  assert.equal(fleeReflex(bot, ctx, state), false)
  const roof = String(start.offset(-1, 2, 0))
  holes.add(roof)
  assert.ok(fleeReflex(bot, ctx, state))
  assert.ok(bot.pathfinder.goal)
  holes.delete(roof)
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.fleetFlee, null)
  const work = new goals.GoalBlock(1, 2, 3)
  bot.pathfinder.setGoal(work)
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(bot.pathfinder.goal, work)
})

test('a nearer sealed creeper cannot hide a surface threat from either scan', t => {
  const { bot, ctx, threat } = pocket(t)
  bot.entities[34] = { ...threat, id: 34, position: bot.entity.position.offset(9.8, 0, 0) }
  const state = require('../src/perception').buildState(bot)
  assert.equal(state._creeper, threat)
  for (const snapshot of [state, null]) {
    assert.ok(fleeReflex(bot, ctx, snapshot))
    assert.equal(ctx.fleeTargetId, 34)
  }
})

test('visible, unknown, open, close or non-maintenance creepers retain the ordinary flee', t => {
  const { bot, ctx, threat, start, holes } = pocket(t)
  const read = bot.blockAt
  const side = start.offset(0, 0, 1)
  for (const block of [null, { name: 'slab', boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.5, 1]] }]) {
    bot.blockAt = p => p.equals(side) ? block : read(p)
    assert.ok(fleeReflex(bot, ctx))
  }
  bot.blockAt = read
  holes.add(String(start.offset(0, -1, 0)))
  assert.ok(fleeReflex(bot, ctx))
  holes.delete(String(start.offset(0, -1, 0)))
  bot.world.raycast = () => null
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => { throw new Error('unloaded') }
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  ctx.castle.phase = 'body'
  assert.ok(fleeReflex(bot, ctx))
  ctx.castle.phase = 'complete'
  threat.position = bot.entity.position.offset(0, -6, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('fleet return path avoids the creeper after leaving the guard band', t => {
  const { bot, ctx, threat } = course(t)
  const m = { getNeighbors: () => [] }
  require('../src/danger').addPathCost(m, ctx, bot)
  const p = threat.position = bot.entity.position.offset(9.6, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
  bot.entity.position = p.offset(-10.4, 0, 0)
  assert.equal(fleeReflex(bot, ctx), false)
  const discs = goal => m.dangerDiscs(bot.entity.position, goal)
  assert.deepEqual(discs(p.offset(30, 0, 0)), [{ x: p.x, z: p.z, lim: 10 }])
  assert.equal(discs(p)[0].lim, 0)
  bot.entity.position = p.offset(-5, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
  ctx.fleetCreeper.until = Date.now() - 1
  assert.deepEqual(discs(null), [])
})

test('repeated hidden outer guard crossings yield to work, with close and visible threats still guarded', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'complete'
  bot.world = { raycast: () => ({}) }
  const p = bot.entity.position
  threat.position = p.offset(9.5, 0, 0)
  for (let i = 0; i < 3; i++) {
    bot.entity.position = p
    assert.ok(fleeReflex(bot, ctx))
    bot.entity.position = p.offset(-1, 0, 0)
    assert.equal(fleeReflex(bot, ctx), false)
  }
  bot.entity.position = p
  assert.equal(fleeReflex(bot, ctx), false)
  bot.world.raycast = () => null
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  threat.position = p.offset(8, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
})

for (const step of ['gohome', 'explore', 'foodRecovery', 'farmbuild', 'stockpile', 'rest', 'heal']) test(step + ' releases a hidden deep tunnel guard but keeps ordinary and visible threats', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'complete'
  ctx.step = step
  const p = bot.entity.position = bot.entity.position.offset(0, -18, 0)
  threat.position = p.offset(6.1, 0, 0)
  bot.world = { raycast: () => null }
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(ctx.fleetFlee, null)
  const other = { ...threat, id: 34, position: p.offset(8, 0, 0) }
  bot.entities[34] = other
  bot.world.raycast = (_, dir, len) => len < 7 ? {} : null
  assert.ok(fleeReflex(bot, ctx, { _snap: true, _creeper: threat }))
  assert.equal(ctx.fleetFlee.key, 'flee:34')
  bot.world.raycast = () => ({})
  threat.position = p.offset(6, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('low air takes priority over a hidden outer guard while swimming', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'complete'
  ctx.step = 'rest'
  bot.world = { raycast: () => ({}) }
  threat.position = bot.entity.position.offset(9.9, 0, 0)
  bot.entity.isInWater = true
  bot.oxygenLevel = 20
  assert.ok(fleeReflex(bot, ctx))
  bot.oxygenLevel = 8
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(ctx.fleetFlee, null)
  ctx.breath = true
  bot.world.raycast = () => null
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  threat.position = bot.entity.position.offset(6, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('rest seven below grade can return past a hidden deep outer guard', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'complete'
  ctx.step = 'rest'
  const p = bot.entity.position = bot.entity.position.offset(0, -11, 0)
  threat.position = p.offset(-6, -4, 4)
  bot.world = { raycast: () => null }
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(ctx.fleetFlee, null)
  threat.position = p.offset(-6, -4, 3)
  assert.ok(fleeReflex(bot, ctx))
  threat.position = p.offset(-9, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('prep can pass a repeatedly hidden deep guard but still checks a second surface creeper', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'prep'
  ctx.step = 'castle'
  bot.world = { raycast: () => ({}) }
  const p = bot.entity.position
  threat.position = p.offset(6, -7, 0)
  for (let i = 0; i < 3; i++) {
    bot.entity.position = p
    assert.ok(fleeReflex(bot, ctx))
    bot.entity.position = p.offset(-2, 0, 0)
    assert.equal(fleeReflex(bot, ctx), false)
  }
  bot.entity.position = p
  assert.equal(fleeReflex(bot, ctx), false)
  bot.entities[34] = { ...threat, id: 34, position: p.offset(9.5, 0, 0) }
  assert.ok(fleeReflex(bot, ctx))
  assert.equal(ctx.fleeTargetId, 34)
})

for (const step of ['gocastle', 'rest']) test(step + ' during prep yields only the outer band above a hidden shelf after three retreats', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'prep'
  ctx.step = step
  bot.world = { raycast: () => ({}) }
  const p = bot.entity.position
  threat.position = p.offset(8, -3, 0)
  for (let i = 0; i < 3; i++) {
    bot.entity.position = p
    assert.ok(fleeReflex(bot, ctx))
    bot.entity.position = p.offset(-2, 0, 0)
    assert.equal(fleeReflex(bot, ctx), false)
  }
  bot.entity.position = p
  assert.equal(fleeReflex(bot, ctx), false)
  threat.position = p.offset(7, -3, 0)
  assert.ok(fleeReflex(bot, ctx))
  bot.entity.position = p.offset(-3, 0, 0)
  assert.equal(fleeReflex(bot, ctx), false)
  bot.entity.position = p
  threat.position = p.offset(8, -2, 0)
  assert.ok(fleeReflex(bot, ctx))
})

for (const depth of [3, 4, 5, 6]) test('grading above a roofed creeper at depth ' + depth + ' does not bounce at the inner guard', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'prep'
  ctx.step = 'castle'
  const p = bot.entity.position
  threat.position = p.offset(3, -depth, 0)
  const roof = threat.position.floored().offset(0, depth - 1, 0)
  const read = bot.blockAt
  const solid = q => ({ name: 'stone', position: q, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] })
  bot.blockAt = q => q.equals(roof) || q.equals(p.floored().offset(0, -1, 0)) ? solid(q) : read(q)
  bot.world = { raycast: () => ({}) }
  assert.equal(fleeReflex(bot, ctx), false)
  bot.world.raycast = () => null
  assert.ok(fleeReflex(bot, ctx), 'an open sightline reactivates retreat')
  bot.world.raycast = () => ({})
  bot.blockAt = read
  assert.ok(fleeReflex(bot, ctx), 'unverified roof still guarded')
})

for (const step of ['rest', 'shelter']) test(step + ' during prep can cross a verified cave roof outside normal flee range', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'prep'
  ctx.step = step
  const p = bot.entity.position
  threat.position = p.offset(7, -3, 0)
  const read = bot.blockAt
  bot.world = { raycast: () => ({}) }
  bot.blockAt = q => q.y === p.floored().y - 1
    ? { name: 'stone', position: q, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
    : read(q)
  assert.equal(fleeReflex(bot, ctx), false)
  threat.position = p.offset(4, -3, 0)
  assert.ok(fleeReflex(bot, ctx))
  threat.position = p.offset(7, -3, 0)
  bot.blockAt = read
  assert.ok(fleeReflex(bot, ctx))
})

test('castle body crosses a solid roof above a hidden outer guard but retains close defense', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'body'
  ctx.step = 'castle'
  const p = bot.entity.position
  threat.position = p.offset(7, -3, 0)
  bot.world = { raycast: () => ({}) }
  const read = bot.blockAt
  bot.blockAt = q => q.y === p.y - 1
    ? { name: 'andesite', position: q, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
    : read(q)
  assert.equal(fleeReflex(bot, ctx), false)
  bot.world.raycast = () => null
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  threat.position = p.offset(1, -3, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('high fleet deck skips a hidden outer guard but keeps visible and closer creepers', t => {
  const { bot, ctx, threat } = course(t)
  ctx.step = 'castle'
  ctx.castle.phase = 'body'
  bot.entity.position = bot.entity.position.offset(0, 26, 0)
  threat.position = bot.entity.position.offset(9.7, 0, 0)
  bot.world.raycast = () => ({})
  assert.equal(fleeReflex(bot, ctx), false)
  bot.world.raycast = () => null
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  threat.position = bot.entity.position.offset(7, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('roof maintenance keeps working above hidden creepers outside normal flee range', t => {
  const { bot, ctx, threat } = course(t)
  ctx.step = 'castle'
  ctx.castle.phase = 'complete'
  bot.entity.position = bot.entity.position.offset(0, 30, 0)
  threat.position = bot.entity.position.offset(6, -3, 0)
  bot.world.raycast = () => ({})
  assert.equal(fleeReflex(bot, ctx), false)
  bot.world.raycast = () => null
  assert.ok(fleeReflex(bot, ctx))
  bot.world.raycast = () => ({})
  threat.position = bot.entity.position.offset(6, 0, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('cleanup lift approach crosses a covered cave but keeps the inner guard and checks peers', t => {
  const { bot, ctx, threat } = course(t)
  ctx.castle.phase = 'complete'
  ctx.step = 'castle'
  const p = bot.entity.position
  threat.position = p.offset(6, -5, 0)
  bot.world = { raycast: () => ({}) }
  const read = bot.blockAt
  bot.blockAt = q => q.y === p.y - 1
    ? { name: 'andesite', position: q, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
    : read(q)
  const walk = bot.pathfinder.goal = { cleanupLiftWalk: true }
  assert.equal(fleeReflex(bot, ctx), false)
  assert.equal(bot.pathfinder.goal, walk)
  bot.entities[34] = { ...threat, id: 34, position: p.offset(8, 0, 0) }
  assert.ok(fleeReflex(bot, ctx))
  delete bot.entities[34]
  bot.pathfinder.goal = walk
  threat.position = p.offset(2, -5, 0)
  assert.ok(fleeReflex(bot, ctx))
})

test('completed fleet keeps working above a shallow intact roof but guards breaches and close or surface threats', t => {
  const { bot, ctx, threat } = pocket(t)
  const p = bot.entity.position
  ctx.castle.site = { ...ctx.castle.site, y: p.y }
  threat.position = p.offset(7, -3, 0)
  const roof = threat.position.floored().offset(0, 2, 0)
  let gap = false
  const read = bot.blockAt
  bot.blockAt = q => {
    if (gap && q.equals(roof.offset(1, 0, 1))) return null
    if (q.y < roof.y) return { name: 'air', boundingBox: 'empty', shapes: [] }
    return read(q)
  }
  ctx.step = 'farmbuild'
  assert.ok(fleeReflex(bot, ctx))
  ctx.step = 'foodRecovery'
  assert.equal(fleeReflex(bot, ctx), false)
  gap = true
  assert.ok(fleeReflex(bot, ctx))
  gap = false
  ctx.step = 'gather'
  assert.equal(fleeReflex(bot, ctx), false)
  gap = true
  assert.ok(fleeReflex(bot, ctx))
  gap = false
  ctx.farmBuild = { ordered: true }
  assert.ok(fleeReflex(bot, ctx))
  delete ctx.farmBuild
  ctx.step = 'castle'
  assert.equal(fleeReflex(bot, ctx), false)
  gap = true
  assert.ok(fleeReflex(bot, ctx))
  gap = false
  assert.equal(fleeReflex(bot, ctx), false)
  bot.entities[34] = { ...threat, id: 34, position: p.offset(9, 0, 0) }
  assert.ok(fleeReflex(bot, ctx))
  delete bot.entities[34]
  threat.position = p.offset(4, -3, 0)
  assert.ok(fleeReflex(bot, ctx))
})
