'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { installLook } = require('../src/bridge/look')
const farm = require('../src/behaviours/farm')
const reforest = require('../src/behaviours/reforest')

// Use the real bridge/look.js dispatch guard. Inventory slots mirror
// bridge/inventory.js makeItem and blockUpdate follows bridge/chunks.js.
function fixture(t, step = 'farm') {
  const prev = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prev === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prev })
  const tree = step === 'gather' || step === 'reforest'
  const ctx = { step, work: true, stepGen: 1, stepStatus: 'running', body: { owner: 'work' }, lastGoalKey: 'plant', gather: {} }
  const seed = { name: tree ? 'oak_sapling' : 'wheat_seeds', count: 4, slot: 36 }
  const meal = { name: 'bone_meal', count: 8, slot: 37, hasCustomComponents: false }
  const at = new Vec3(2, 1, 0)
  const soil = at.offset(0, -1, 0)
  const cells = new Map()
  const bot = new EventEmitter()
  const blockAt = position => cells.get(position.toString()) || { position, name: 'air', stateId: 0 }
  const set = (position, name, age = 0) => {
    const old = blockAt(position)
    cells.set(position.toString(), { position, name, stateId: 10 + age, getProperties: () => tree ? { stage: age } : { age } })
    bot.emit('blockUpdate', old, blockAt(position))
  }
  set(soil, tree ? 'dirt' : 'farmland')
  if (!tree) set(soil.offset(0, 0, 1), 'farmland')
  const calls = []
  const column = {}
  const plant = p => { seed.count--; set(p, tree ? seed.name : 'wheat') }
  Object.assign(bot, {
    Vec3, blockAt, canSeeBlock: () => true, world: { getColumnAt: () => column },
    entity: { position: new Vec3(0, 1, 0), onGround: true }, game: { dimension: 'overworld' },
    pathfinder: { isMoving: () => false }, inventory: { items: () => [seed, meal], emptySlotCount: () => 10 },
    registry: { blocksByName: { farmland: { id: 1 } } },
    findBlocks: ({ matching }) => matching.includes(1) ? [soil, soil.offset(0, 0, 1)] : [],
    equip: async item => { bot.heldItem = item; if (item === meal) bot.onMealEquip?.() },
    placeBlock: async (ref, face) => plant(ref.position.plus(face)),
    transport: { call: async (method, args) => {
      if (method !== 'interact.block') return
      const p = new Vec3(args.x, args.y, args.z)
      if (bot.heldItem === seed) {
        if (bot.onPlant) bot.onPlant()
        else plant(p.offset(0, 1, 0))
      } else {
        calls.push(args)
        if (bot.onMeal) return bot.onMeal()
        meal.count--
        if (!tree) set(p, 'wheat', 3)
      }
      return { ok: true, result: 'SUCCESS' }
    } },
  })
  installLook(bot)
  bot.lookAt = async () => { if (bot.heldItem === meal) bot.onMealLook?.() }
  return { bot, ctx, at, set, seed, meal, calls }
}

test('one boost across consecutive plantings, even when the first reply arrives before the seed update', async t => {
  const { bot, ctx, at, set, seed, meal, calls } = fixture(t)
  bot.onPlant = () => { set(at, 'wheat'); setImmediate(() => seed.count--) }
  await farm(bot, ctx)
  assert.equal(bot.blockAt(at).getProperties().age, 3)
  assert.equal(calls[0].requirePrimaryUse, true)
  delete bot.onPlant
  await farm(bot, ctx)
  assert.equal(bot.blockAt(at.offset(0, 0, 1)).name, 'wheat')
  assert.equal(calls.length, 1)
  assert.equal(meal.count, 7)
  assert.equal(bot.listenerCount('blockUpdate'), 0)
})

test('replant on farm upkeep continues after an ambiguous meal reply', async t => {
  const { bot, ctx, at, calls } = fixture(t, 'farmbuild')
  ctx.farm = { replant: at.offset(0, -1, 0) }
  bot.onMeal = () => { throw new Error('lost reply') }
  await farm(bot, ctx)
  await farm(bot, ctx)
  assert.equal(ctx.farm.planted, 2)
  assert.equal(calls.length, 1)
  assert.equal(ctx.farm.busy, false)
})

test('stump planting consumes a single meal even with no visible growth', async t => {
  const { bot, ctx, at, meal } = fixture(t, 'gather')
  const logs = t.mock.method(console, 'log', () => {})
  assert.equal(await reforest.replantStump(bot, ctx, at, ctx.lastGoalKey), true)
  assert.equal(meal.count, 7)
  assert.equal(ctx.placeInFlight, false)
  assert.ok(logs.mock.calls.some(c => /consumed=true growth=false/.test(c.arguments[0])))
})

test('grove flight releases placement and continues picking', async t => {
  const { bot, ctx, at, meal } = fixture(t, 'reforest')
  ctx.reforest = { phase: 'plant-place', spot: at, plantKey: ctx.lastGoalKey }
  reforest(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(meal.count, 7)
  assert.equal(ctx.reforest.phase, 'plant-pick')
  assert.equal(ctx.reforest.planted, 1)
  assert.equal(ctx.placeInFlight, false)
})

test('skip blocked tree growth without failing placement', async t => {
  const { bot, ctx, at, set, calls } = fixture(t, 'gather')
  set(at.offset(1, 3, 0), 'chest')
  assert.equal(await reforest.replantStump(bot, ctx, at, ctx.lastGoalKey), true)
  assert.equal(calls.length, 0)
})

for (const [reason, change] of Object.entries({
  'foreign plant without seed debit': ({ bot, set, at }) => { bot.onPlant = () => set(at, 'wheat') },
  mature: ({ bot, set, at, seed }) => { bot.onPlant = () => { seed.count--; set(at, 'wheat', 7) } },
  custom: ({ meal }) => { meal.hasCustomComponents = true },
  preempted: ({ bot, ctx }) => { bot.onMealEquip = () => { ctx.body.owner = 'fight' } },
  stale: ({ bot, ctx }) => { bot.onMealLook = () => ctx.stepGen++ },
  replaced: ({ bot, set, at }) => { bot.onMealLook = () => { set(at, 'air'); set(at, 'wheat') } },
  unloaded: ({ bot }) => { bot.onMealLook = () => { bot.world.getColumnAt = () => null } },
  moved: ({ bot }) => { bot.onMealLook = () => { bot.entity.position.x++ } },
  swapped: ({ bot, seed }) => { bot.onMealLook = () => { bot.heldItem = seed } },
  v1: () => { process.env.BOT_BODY = 'mineflayer' },
})) test('no meal click when ' + reason, async t => {
  const f = fixture(t)
  change(f)
  await farm(f.bot, f.ctx)
  assert.equal(f.calls.length, 0)
  assert.equal(f.ctx.farm.busy, false)
  assert.equal(f.bot.listenerCount('blockUpdate'), 0)
})
