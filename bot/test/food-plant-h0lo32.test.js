'use strict'

// idkcraft-h0lo.32: dry chests, no prey: food recovery breaks wild leaves
// (apples) and picks mushrooms, walks onto the drops, then crafts a bowl and mushroom stew.
const { it, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')

const craftPath = require.resolve('../src/behaviours/craftany')
const crafts = []
let inv
const fakeCraft = (bot, ctx, name) => { crafts.push(name); inv.push({ name, count: 1 }); return { done: true } }
fakeCraft.planCraft = (bot, ctx, names) => ({ ok: names[0] === 'bowl' || inv.some((i) => i.name === 'bowl') })
fakeCraft.standingTable = () => ({ pos: { x: 1, y: 64, z: 0 } })
require(craftPath)
require.cache[craftPath].exports = fakeCraft
const bring = require('../src/behaviours/bring')
const forage = require('../src/behaviours/forage')
const farm = require('../src/behaviours/farm')
const loot = require('../src/loot')
bring.pickChest = () => null
forage.foodTarget = () => null
const fr = require('../src/behaviours/food-recovery')

process.env.BOT_BODY = 'baritone'
const facts = { time: 'day', health: 20 }
let blocks
let nextId
// The dig leaves an item entity on the ground; nothing enters the pack until
// the body stands on it (vanilla pickup ~1 block), as in the game.
function mkBot() {
  const bot = {
    health: 20, food: 10, entity: { position: new Vec3(0.5, 64, -2.5) }, inventory: { items: () => inv }, entities: {},
    registry: { blocksByName: Object.fromEntries(['oak_leaves', 'brown_mushroom', 'red_mushroom'].map((n, i) => [n, { id: i + 1 }])) },
    findBlocks: () => blocks.map((b) => b.position),
    blockAt: (p) => blocks.find((b) => b.position.x === p.x && b.position.y === p.y && b.position.z === p.z) || null,
    dig: async (b) => {
      blocks = blocks.filter((x) => x !== b)
      if (b.name.endsWith('mushroom')) { const id = nextId++; bot.entities[id] = { id, name: 'item', drop: b.name, position: new Vec3(b.position.x + 0.5, 64, b.position.z + 0.5) } }
    },
    pathfinder: {
      setGoal: (g) => {
        if (!g) return
        // a GoalNear walk stops in dig reach, out of pickup range; only a walk onto the cell picks up
        const near = g.constructor.name !== 'GoalBlock'
        bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5 - (near ? 3 : 0))
        for (const e of Object.values(bot.entities)) {
          if (e.position.distanceTo(bot.entity.position) <= 1.2) { inv.push({ name: e.drop, count: 1 }); delete bot.entities[e.id] }
        }
      },
    },
  }
  return bot
}
const blk = (name, x, persistent = false) => ({ name, position: { x, y: 64, z: 1 }, getProperties: () => ({ persistent }) })
const tick = () => new Promise((r) => setImmediate(r))
beforeEach(() => { inv = []; crafts.length = 0; blocks = []; nextId = 100 })

it('wild leaves are an apple source; player leaves are not', async () => {
  blocks = [blk('oak_leaves', 1, true)]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), false)
  blocks.push(blk('oak_leaves', 2))
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest' // no prey: hunt falls through to harvest
  bot.entity.position = new Vec3(2.5, 64, -1.5) // within dig reach
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(ctx.foodRecovery.harvest.dug, { oak_leaves: 1 })
  assert.ok(ctx.loot, 'the dig hands its drop to the loot walk')
  assert.deepEqual(blocks.map((b) => b.position.x), [1], 'persistent leaf kept')
})

it('mushrooms are picked up by walking onto the drop, then bowl -> stew', async () => {
  blocks = [blk('brown_mushroom', 1), blk('red_mushroom', 4)]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  // bridge/chunks.js exposes the solid floor under the mushroom drops.
  const blockAt = bot.blockAt
  bot.blockAt = p => p.y === 63 ? { name: 'dirt', boundingBox: 'block' } : blockAt(p)
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest'
  // the index loop: loot first, else the step
  for (let i = 0; i < 20 && ctx.stepStatus !== 'done'; i++) {
    if (!loot.tick(bot, ctx, false)) fr.run(bot, ctx)
    await tick()
  }
  assert.deepEqual(crafts, ['bowl', 'mushroom_stew'])
  assert.equal(ctx.stepStatus, 'done')
  assert.deepEqual(ctx.foodRecovery.harvest.dug, { brown_mushroom: 1, red_mushroom: 1 }, 'cap per mushroom kind')
})

it('h0lo.59: an unreachable leaf is blacklisted; leaves above ground reach are no source', () => {
  blocks = [blk('oak_leaves', 4), { ...blk('oak_leaves', 3), position: { x: 3, y: 70, z: 1 } }]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  bot.pathfinder.setGoal = () => {} // never arrives
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest'
  for (let i = 0; i < 45 && ctx.foodRecovery.valid; i++) fr.run(bot, ctx)
  assert.ok(ctx.foodUnreachable['4,64,1'] > Date.now(), 'walk timeout marks the cell')
  ctx.foodRecoveryRetryAt = 0
  assert.equal(fr.available(bot, ctx, facts), false, 'the high leaf (y+6) and the marked leaf are no source')
})

it('h0lo.59: a ripe crop goes before chests; another ripe cell does not lift the cooldown', () => {
  const crop = (x) => ({ name: 'wheat', position: { x, y: 64, z: 1 }, getProperties: () => ({ age: 7 }) })
  blocks = [crop(2)]
  const bot = mkBot(); bot.registry.blocksByName.wheat = { id: 9 }
  const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'harvest')
  ctx.foodRecoveryRetryAt = Date.now() + 60000; ctx.foodRecoverySig = ['crop']
  blocks = [crop(3)]
  assert.equal(fr.available(bot, ctx, facts), false)
})

it('h0lo.59: a crop dug by food recovery is replanted on its farmland', async () => {
  const soil = { name: 'farmland', position: { x: 2, y: 63, z: 1 } }
  blocks = [{ name: 'wheat', position: { x: 2, y: 64, z: 1 }, getProperties: () => ({ age: 7 }) }, soil]
  const bot = mkBot(); bot.registry.blocksByName.wheat = { id: 9 }
  bot.findBlocks = () => blocks.filter((b) => b.name === 'wheat').map((b) => b.position)
  const planted = []
  bot.equip = async () => {}
  bot.activateBlock = async (b) => { planted.push(b) }
  const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  bot.entity.position = new Vec3(2.5, 64, -1.5)
  fr.run(bot, ctx)
  await tick()
  inv.push({ name: 'wheat_seeds', count: 1 }) // the loot walk picked the drop up
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(planted, [soil])
})

it('h0lo.90: full health with food to spare does not start a hungry run', () => {
  blocks = [blk('oak_leaves', 2)]
  const bot = mkBot(); bot.food = 16
  assert.equal(fr.available(bot, { work: true }, facts), false)
  bot.food = 13
  assert.equal(fr.available(bot, { work: true }, facts), true)
})

it('h0lo.90: crop and plant alternating do not lift the cooldown after both struck', () => {
  const crop = { name: 'wheat', position: { x: 2, y: 64, z: 1 }, getProperties: () => ({ age: 7 }) }
  blocks = [crop]
  const bot = mkBot(); bot.registry.blocksByName.wheat = { id: 9 }
  const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx); fr.invalidate(ctx) // struck with sig [crop]
  blocks = [blk('oak_leaves', 3)]
  assert.equal(fr.available(bot, ctx, facts), true, 'a new kind lifts once')
  fr.run(bot, ctx); fr.invalidate(ctx) // struck with plant
  blocks = [crop]
  assert.equal(fr.available(bot, ctx, facts), false, 'crop again is no new source')
  blocks = [blk('oak_leaves', 3)]
  assert.equal(fr.available(bot, ctx, facts), false, 'plant again is no new source')
})

it('farm.nearestBlock is exported',() => assert.equal(typeof farm.nearestBlock, 'function'))

for (const [crop, seed] of [['potatoes', 'potato'], ['carrots', 'carrot']]) {
  it('hungry worker sees ripe ' + crop + ' behind immature rows and replants after pickup', async () => {
    const bot = mkBot()
    const ctx = { step: 'foodRecovery', work: true }
    bot.food = 1
    Object.assign(bot.registry.blocksByName, { wheat: { id: 8 }, [crop]: { id: 9 } })
    const plant = (name, x, y, z, age) => ({ name, position: new Vec3(x, y, z), getProperties: () => ({ age }) })
    const ripe = plant(crop, 32, 57, 1, 7)
    const soil = { name: 'farmland', position: ripe.position.offset(0, -1, 0) }
    blocks = [plant('wheat', 1, 64, 1, 7), ...Array.from({ length: 36 }, (_, i) =>
      plant(crop, i % 6 + 2, 64, Math.floor(i / 6), 6)), ripe, soil]
    bot.findBlocks = ({ matching, maxDistance, count }) => blocks.filter(b =>
      matching.includes(bot.registry.blocksByName[b.name]?.id) && b.position.distanceTo(bot.entity.position) <= maxDistance
    ).slice(0, count).map(b => b.position)
    const plants = []
    bot.equip = async item => assert.equal(item.name, seed)
    bot.activateBlock = async b => plants.push(b)
    fr.run(bot, ctx)
    assert.equal(bot.entity.position.x, 32.5)
    fr.run(bot, ctx)
    await tick()
    assert.ok(!blocks.includes(ripe))
    assert.ok(blocks.some(b => b.name === 'wheat'))
    fr.run(bot, ctx) // delayed pickup
    inv.push({ name: seed, count: 3 })
    assert.equal(fr.needed(bot, ctx, facts), true)
    fr.run(bot, ctx)
    await tick()
    assert.deepEqual(plants, [soil])
    assert.equal(fr.needed(bot, ctx, facts), false)
    assert.equal(ctx.farmBuild, undefined)
  })
}

it('confirmed chest food comes before ripe crops, then a dry chest falls back to the field', t => {
  const bot = mkBot()
  const pos = new Vec3(12, 64, 0)
  const ctx = { step: 'foodRecovery', work: true, chests: [{ ...pos, at: Date.now(), contents: { bread: 2 } }] }
  bot.registry.blocksByName.carrots = { id: 9 }
  blocks = [{ name: 'carrots', position: new Vec3(1, 64, 0), getProperties: () => ({ age: 7 }) }]
  t.mock.method(bring, 'pickChest', () => ({ pos }))
  t.mock.method(bring, 'chestFetch', (_bot, _ctx, order) => { order.phase = 'find' })
  fr.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'chest')
  fr.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'harvest')
})

it('a brief combat detour preserves a nearby wheat replant before another harvest', async () => {
  const bot = mkBot()
  const ctx = { step: 'foodRecovery', work: true }
  bot.registry.blocksByName.wheat = { id: 8 }
  const soil = { name: 'farmland', position: new Vec3(1, 63, 0) }
  blocks = [1, 2].map(x => ({ name: 'wheat', position: new Vec3(x, 64, 0), getProperties: () => ({ age: 7 }) }))
  blocks.push(soil)
  const plants = []
  bot.equip = async () => {}
  bot.activateBlock = async b => plants.push(b)
  fr.run(bot, ctx)
  await tick()
  fr.invalidate(ctx, true)
  inv.push({ name: 'wheat_seeds', count: 1 })
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(plants, [soil])
  assert.equal(blocks.filter(b => b.name === 'wheat').length, 1)
})

it('walks to a visible vegetable plot beyond buried wheat and rechecks the crop before digging', async () => {
  const bot = mkBot()
  bot.food = 0
  Object.assign(bot.registry.blocksByName, { wheat: { id: 8 }, carrots: { id: 9 }, potatoes: { id: 10 } })
  const ctx = { step: 'foodRecovery', work: true }
  const ripe = (name, x) => ({ name, position: new Vec3(x, 64, 1), getProperties: () => ({ age: 7 }) })
  blocks = [ripe('wheat', 30), ripe('carrots', 90), ripe('potatoes', 92)]
  let scans = 0
  bot.findBlocks = ({ matching, maxDistance }) => {
    if (!matching.includes(9)) return []
    scans++
    return blocks.filter(b => b.position.distanceTo(bot.entity.position) <= maxDistance).map(b => b.position)
  }
  let goal
  bot.pathfinder.setGoal = g => { goal = g }
  for (let i = 0; i < 50; i++) {
    fr.run(bot, ctx)
    assert.equal(goal?.x, 90)
    bot.entity.position.x++
  }
  assert.ok(scans < 12)
  blocks.splice(1, 1) // a peer got the carrot
  fr.run(bot, ctx)
  assert.equal(goal.x, 92)
  bot.entity.position.x = 92
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(blocks.map(b => b.name), ['wheat'])
})

it('takes the last wheat for bread within reach before walking to a distant carrot', () => {
  const bot = mkBot()
  Object.assign(bot.registry.blocksByName, { wheat: { id: 8 }, carrots: { id: 9 } })
  blocks = ['wheat', 'carrots'].map((name, i) => ({ name, position: new Vec3(i ? 85 : 1, 64, 0), getProperties: () => ({ age: 7 }) }))
  inv.push({ name: 'wheat', count: 2 })
  assert.equal(farm.mealCrop(bot, { step: 'foodRecovery' }).x, 1)
  assert.equal(farm.mealCrop(bot, { step: 'foodRecovery', foodBreadRetryAt: Date.now() + 5000 }).x, 85)
})

it('a starving swimmer changes plots immediately after a failed route and backs off after the last plot', () => {
  const bot = mkBot()
  bot.food = 3
  bot.entity.position.y = 54
  bot.registry.blocksByName.carrots = { id: 9 }
  blocks = [24, 25, 85].map(x => ({ name: 'carrots', position: new Vec3(x, 65, 1), getProperties: () => ({ age: 7 }) }))
  const ctx = { step: 'foodRecovery', work: true }
  let goal
  bot.pathfinder.setGoal = g => { goal = g }
  fr.run(bot, ctx)
  assert.equal(goal?.x, 24)
  fr.failed(ctx)
  assert.ok(fr.available(bot, ctx, facts))
  fr.run(bot, ctx)
  assert.equal(goal?.x, 85)
  fr.failed(ctx)
  assert.ok(ctx.foodRecoveryRetryAt > Date.now())
})

it('a carrot still gets planted after the eight-second loot walk and an intervening meal', async t => {
  const bot = mkBot()
  const ctx = { step: 'foodRecovery', work: true }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  bot.registry.blocksByName.carrots = { id: 9 }
  const soil = { name: 'farmland', position: new Vec3(1, 63, 0) }
  blocks = [{ name: 'carrots', position: new Vec3(1, 64, 0), getProperties: () => ({ age: 7 }) }, soil]
  const plants = []
  bot.equip = async () => {}
  bot.activateBlock = async b => plants.push(b)
  fr.run(bot, ctx)
  await tick()
  now += loot.LOOT_MS
  bot.food = 20
  assert.equal(fr.needed(bot, ctx, facts), false)
  inv.push({ name: 'carrot', count: 2 })
  assert.equal(fr.needed(bot, ctx, facts), true)
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(plants, [soil])
  assert.equal(fr.needed(bot, ctx, facts), false)
})

for (const result of ['clear', 'occupied', 'rejected']) {
  it('uses spare carrots from the next pickup on a missed adjacent row, result=' + result, async t => {
    const bot = mkBot()
    const ctx = { step: 'foodRecovery', work: true }
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    bot.registry.blocksByName.carrots = { id: 9 }
    const soil = [0, 1].map(x => ({ name: 'farmland', position: new Vec3(x, 63, 0) }))
    blocks = [...soil, ...soil.map(b => ({ name: 'carrots', position: b.position.offset(0, 1, 0), getProperties: () => ({ age: 7 }) }))]
    const plants = []
    bot.equip = async () => {}
    bot.activateBlock = async b => {
      plants.push(b)
      if (result === 'rejected' && b === soil[0]) throw new Error('placement refused')
    }
    fr.run(bot, ctx)
    await tick()
    now += loot.LOOT_MS
    blocks.push({ name: result === 'occupied' ? 'wheat' : 'air', position: new Vec3(0, 64, 0) })
    fr.run(bot, ctx)
    await tick()
    now += 4000
    bot.food = 20
    inv.push({ name: 'carrot', count: 4 })
    for (let i = 0; i < 2; i++) {
      assert.equal(fr.needed(bot, ctx, facts), true)
      fr.run(bot, ctx)
      await tick()
    }
    assert.deepEqual(plants, result === 'occupied' ? [soil[1]] : [soil[1], soil[0]])
    assert.equal(ctx.foodRecovery.harvest.busy, false)
    assert.equal(fr.needed(bot, ctx, facts), false)
  })
}

it('prefers a level vegetable plot to potatoes overhead and keeps the high plot as fallback', () => {
  const bot = mkBot()
  Object.assign(bot.registry.blocksByName, { potatoes: { id: 8 }, carrots: { id: 9 } })
  blocks = ['potatoes', 'carrots'].map((name, i) => ({ name, position: new Vec3(i ? 70 : 1, i ? 64 : 79, 0), getProperties: () => ({ age: 7 }) }))
  const ctx = { step: 'foodRecovery' }
  assert.equal(farm.mealCrop(bot, ctx).x, 70)
  blocks.pop()
  assert.equal(farm.mealCrop(bot, ctx).x, 1)
})

for (const [health, food] of [[4.96, 13], [8.215664, 10]]) it(`a wounded worker at ${health} hp with food ${food} switches fields without the hunger cooldown`, () => {
  const bot = mkBot()
  bot.health = health
  bot.food = food
  bot.registry.blocksByName.carrots = { id: 9 }
  blocks = [24, 25, 85].map(x => ({ name: 'carrots', position: new Vec3(x, 65, 1), getProperties: () => ({ age: 7 }) }))
  const ctx = { step: 'foodRecovery', work: true }
  let goal
  bot.pathfinder.setGoal = g => { goal = g }
  fr.run(bot, ctx)
  assert.equal(goal?.x, 24)
  fr.failed(ctx)
  assert.ok(fr.available(bot, ctx, { ...facts, health: bot.health, food: bot.food }))
  fr.run(bot, ctx)
  assert.equal(goal?.x, 85)
  fr.failed(ctx)
  assert.ok(ctx.foodRecoveryRetryAt > Date.now())
})

for (const mode of ['resume', 'pause', 'last meal']) it('slow equip overlaps a meal: ' + mode, async t => {
  const bot = mkBot()
  const ctx = { step: 'foodRecovery', work: true }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  bot.registry.blocksByName.carrots = { id: 9 }
  const soil = { name: 'farmland', position: new Vec3(1, 63, 0) }
  blocks = [{ name: 'carrots', position: new Vec3(1, 64, 0), getProperties: () => ({ age: 7 }) }, soil]
  const plants = []
  let finish
  bot.equip = () => new Promise(resolve => { finish = resolve })
  bot.activateBlock = async b => plants.push(b)
  fr.run(bot, ctx)
  await tick()
  now += loot.LOOT_MS
  inv.push({ name: 'carrot', count: 4 })
  fr.run(bot, ctx)
  await tick()
  now += 1000
  assert.equal(fr.needed(bot, ctx, facts), true)
  if (mode === 'last meal') {
    inv[0].count = 1
    finish()
    await tick()
    assert.deepEqual(plants, [])
    return
  }
  const paused = mode === 'pause'
  ctx.eatInFlight = true
  finish()
  await tick()
  assert.deepEqual(plants, [])
  ctx.eatInFlight = false
  bot.food = 20
  assert.equal(fr.needed(bot, ctx, facts), true)
  fr.run(bot, ctx)
  await tick()
  ctx.paused = paused
  assert.equal(fr.needed(bot, ctx, facts), !paused)
  finish()
  await tick()
  assert.deepEqual(plants, paused ? [] : [soil])
  assert.equal(fr.needed(bot, ctx, facts), false)
})

it('a potato pickup walk that only yields the previous carrot still replants the carrot', async t => {
  const bot = mkBot()
  const ctx = { step: 'foodRecovery', work: true }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  Object.assign(bot.registry.blocksByName, { carrots: { id: 9 }, potatoes: { id: 8 } })
  const soil = [0, 1].map(x => ({ name: 'farmland', position: new Vec3(x, 63, 0) }))
  blocks = [...soil, ...soil.map((b, i) => ({ name: i ? 'potatoes' : 'carrots', position: b.position.offset(0, 1, 0), getProperties: () => ({ age: 7 }) }))]
  const plants = []
  bot.equip = async () => {}
  bot.activateBlock = async b => plants.push(b)
  for (const seed of ['carrot', 'potato']) {
    fr.run(bot, ctx)
    await tick()
    assert.equal(ctx.foodRecovery.harvest.replant.seed, seed)
    now += loot.LOOT_MS
  }
  blocks.push({ name: 'air', position: new Vec3(0, 64, 0) })
  bot.food = 20
  inv.push({ name: 'carrot', count: 2 })
  assert.equal(fr.needed(bot, ctx, facts), true)
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(plants, [soil[0]])
  assert.equal(fr.needed(bot, ctx, facts), false)
})

it('keeps mild prep hunger local but preserves distant emergency meals', () => {
  const bot = mkBot()
  bot.food = 17
  bot.health = 16
  bot.registry.blocksByName.wheat = { id: 8 }
  blocks = [58, 12].map(x => ({ name: 'wheat', position: new Vec3(x, 64, 0), getProperties: () => ({ age: 7 }) }))
  const ctx = { step: 'foodRecovery', castle: { phase: 'prep', fleetId: 'site' } }
  assert.equal(farm.mealCrop(bot, ctx).x, 12)
  blocks.pop()
  assert.equal(farm.mealCrop(bot, ctx), null)
  assert.equal(farm.mealCrop(bot, { step: 'foodRecovery' }).x, 58)
  bot.health = 4
  assert.equal(farm.mealCrop(bot, ctx).x, 58)
  bot.health = 20
  bot.food = 5
  assert.equal(farm.mealCrop(bot, ctx).x, 58)
})

it('after three chest misses a newly visible ripe crop beats another distant unread chest', t => {
  const bot = mkBot()
  const ctx = { step: 'foodRecovery', work: true }
  bot.registry.blocksByName.carrots = { id: 9 }
  t.mock.method(bring, 'pickChest', () => ({ pos: new Vec3(30, 64, 0) }))
  t.mock.method(bring, 'chestFetch', () => {})
  fr.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'chest')
  ctx.foodRecoveryChestSeen.push('1,64,0', '2,64,0', '3,64,0')
  blocks = [{ name: 'carrots', position: new Vec3(1, 64, 0), getProperties: () => ({ age: 7 }) }]
  fr.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'harvest')
  blocks = []
  fr.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'chest')
})
