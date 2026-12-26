'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const step = require('../src/yard-step')

function setup(t) {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prior
  })
  const blocks = new Map()
  const key = p => [p.x, p.y, p.z].join()
  const set = (p, name) => blocks.set(key(p), name)
  const p = new Vec3(10, 61, 10)
  const gap = new Vec3(10, 59, 9)
  set(p.offset(0, -2, 0), 'stone')
  for (const [x, y, z] of [[10, 61, 10], [10, 59, 8], [10, 60, 7], [10, 61, 6], [10, 61, 5], [10, 61, 4], [11, 62, 4], [11, 63, 5], [11, 63, 6], [11, 63, 7], [11, 63, 8], [11, 63, 9], [11, 63, 10], [11, 64, 11], [10, 65, 11]]) {
    set(new Vec3(x, y - 1, z), 'cobblestone')
  }
  const bot = {
    game: { dimension: 'overworld' }, entity: { position: p.offset(0.5, 0, 0.5), onGround: true },
    blockAt(position) {
      const name = blocks.get(key(position)) || 'air'
      return { position, name, boundingBox: name === 'air' ? 'empty' : 'block', shapes: [[0, 0, 0, 1, 1, 1]], stateId: 1 }
    },
    inventory: { items: () => [{ name: 'cobblestone', count: 28 }] },
    equip: async item => { bot.heldItem = item },
    async placeBlock(ref, face, { canPlace }) {
      assert.deepEqual(ref.position.plus(face), gap)
      if (canPlace()) set(gap, 'cobblestone')
    },
  }
  const ctx = { castle: { site: { x: 8, y: 65, z: -12 }, blueprintVersion: 3, fleetProject: 21, phase: 'complete' } }
  const plan = () => step.plan(bot, ctx, p)
  const start = () => step.tick(bot, ctx, { stair: plan(), start: 0 }, 1, () => true, assert.fail)
  return { bot, ctx, gap, set, plan, start }
}

test('one stocked tread connects the underground pocket to grade', async t => {
  const { bot, gap, plan, start } = setup(t)
  assert.equal(plan().path.at(-1).y, 65)
  start()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.blockAt(gap).name, 'cobblestone')
  assert.equal(plan(), undefined)
})

test('no step on obstructed, unloaded or wet return', t => {
  const { set, gap, plan, bot } = setup(t)
  set(gap, 'water')
  assert.equal(plan(), undefined)
  set(gap, 'air')
  set(new Vec3(11, 64, 8), 'oak_fence')
  assert.equal(plan(), undefined)
  bot.blockAt = () => null
  assert.equal(plan(), undefined)
})

test('preemption during equip cancels placement', async t => {
  const { ctx, start, bot, gap } = setup(t)
  start()
  ctx.paused = true
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.blockAt(gap).name, 'air')
})

test('follows checked adjacent goals and stops upon reaching grade', async t => {
  const { bot, ctx, plan } = setup(t)
  const ep = { stair: plan(), start: 0 }
  bot.pathfinder = { setGoal(g) { this.goal = g } }
  let outcome
  const tick = () => step.tick(bot, ctx, ep, 1, () => true, result => { outcome = result })
  tick()
  await new Promise(resolve => setImmediate(resolve))
  for (const p of ep.stair.path.slice(1)) {
    assert.equal(tick(), true)
    const g = bot.pathfinder.goal
    assert.deepEqual([g.x, g.y, g.z], [p.x, p.y, p.z])
    bot.entity.position = p.offset(0.5, 0, 0.5)
  }
  tick()
  assert.equal(outcome, 'out')
})

test('grounded edge over a lower stair waits briefly without placing or walking', t => {
  const { bot, ctx, plan, gap } = setup(t)
  const ep = { stair: plan(), start: 0 }
  bot.entity.position = gap.offset(0.5, 2, 0.7)
  const tick = now => step.tick(bot, ctx, ep, now, () => true, reason => reason)
  assert.equal(tick(1000), true)
  assert.equal(tick(2000), true)
  assert.equal(tick(4000), 'changed')
  assert.equal(bot.blockAt(gap).name, 'air')
})
