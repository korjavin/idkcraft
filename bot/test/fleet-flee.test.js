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
