'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { BaritoneBot } = require('../src/bridge')
const { FakeTransport } = require('../src/bridge/transport')
const { handleDeath } = require('../src/index')
const explore = require('../src/behaviours/explore')
const danger = require('../src/danger')
const hurt = require('../src/hurt')
const metrics = require('../src/metrics')

// baritone/bridge/PROTOCOL.md state.get supplies pos.inWater, health and
// oxygen (0–20) together. Drive the real synchronous _noteLife death edge.
async function die(t, { oxygen, inWater, eyes, previous = 20, ctx = {} }) {
  const pos = { x: 0, y: 64.7, z: 0, inWater }
  const transport = new FakeTransport({ pos, health: 0, oxygen })
  const bot = new BaritoneBot(transport, { Vec3 })
  bot.entity.isInWater = true
  bot.oxygenLevel = previous
  bot.blockAt = p => eyes && Math.floor(p.y) === 66 ? { name: 'water' } : null
  bot._tickerCtx = ctx
  ctx.explore = { visited: new Set(), target: { x: 64, z: 0 }, issuedKey: 'leg' }
  bot.once('death', () => handleDeath(bot))
  const causes = t.mock.method(hurt, 'deathCause')
  const counts = t.mock.method(metrics.events, 'inc')
  await bot.refresh()
  assert.equal(causes.mock.callCount(), 1)
  const cause = causes.mock.calls[0].result.split('/')[0]
  const events = counts.mock.calls.map(c => c.arguments[0].event)
  assert.deepEqual(events.filter(e => e.startsWith('death_cause:')), ['death_cause:' + cause])
  assert.equal(ctx.danger.spots.length, 1)
  return { bot, ctx, cause, spot: ctx.danger.spots[0] }
}

for (const sample of [
  { oxygen: 0, inWater: true },
  { oxygen: 7, inWater: true },
  { oxygen: 20, eyes: true },
]) {
  test('missing feet and torso still drop the lethal swim ' + JSON.stringify(sample), async t => {
    const { bot, ctx, cause, spot } = await die(t, sample)
    if (sample.oxygen === 0 || sample.eyes) assert.equal(cause, 'drowning')
    assert.equal(spot.r, danger.WATER_RADIUS)
    assert.equal(spot.fall, undefined)
    assert.equal(ctx.explore.target, null)
    assert.equal(ctx.explore.issuedKey, null)
    assert.ok(ctx.explore.visited.has('4,0'))
    bot.transport.state.health = 20
    bot.transport.state.pos = { x: 48, y: 64, z: 0, inWater: false }
    bot.transport.state.oxygen = 20
    await bot.refresh()
    bot.spawnPoint = bot.entity.position.clone()
    explore(bot, ctx)
    assert.ok(bot.pathfinder.goal)
    assert.notDeepEqual(ctx.explore.target, { x: 64, z: 0 })
    assert.equal(danger.covers(ctx, ctx.explore.target), false)
  })
}

for (const sample of [
  { oxygen: 20, inWater: false, previous: 0 },
  { oxygen: 0, inWater: false },
  { oxygen: 20, inWater: true },
  { inWater: true, previous: 5 },
  { oxygen: 5 },
]) {
  test('incomplete or dry observations preserve the leg ' + JSON.stringify(sample), async t => {
    const ctx = { deathMsg: { at: 0, cause: 'drowning' } }
    const { spot, cause } = await die(t, { ...sample, ctx })
    if (sample.oxygen === 20) assert.equal(cause, 'unknown')
    assert.equal(spot.r, danger.FALL_RADIUS)
    assert.ok(ctx.explore.target)
  })
}

test('a Drowned attacker on dry land keeps the mob disc', async t => {
  const ctx = { lastHostileSnap: { count: 1, name: 'drowned', dist: 1 },
    deathMsg: { at: Date.now(), cause: hurt.causeOfMessage('was slain by Drowned') } }
  const { spot } = await die(t, { oxygen: 20, inWater: false, ctx })
  assert.equal(spot.r, danger.MOB_RADIUS)
  assert.ok(ctx.explore.target)
})

test('non-bridge bodies still use the original block checks', () => {
  const bot = { entity: { position: new Vec3(0, 64, 0), isInWater: true }, oxygenLevel: 0 }
  assert.equal(danger.markWaterDeath(bot, {}), false)
})

test('after a wet fleet death defer blind home exploration but allow a pinned trip', async t => {
  const prior = process.env.BOT_BODY
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prior
  })
  process.env.BOT_BODY = 'baritone'
  const { bot, ctx } = await die(t, { oxygen: 20, eyes: true })
  const { MENU } = require('../src/goal')
  const feasible = () => MENU.explore.feasible({ home: 'built', time: 'day' }, bot, ctx)
  assert.equal(feasible(), false)
  ctx.taskPlanStep = 'explore'
  assert.equal(feasible(), true)
  delete ctx.taskPlanStep
  ctx.waterExploreUntil = Date.now() - 1
  assert.equal(feasible(), true)
})
