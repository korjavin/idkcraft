'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const goal = require('../src/goal')
const { makeHome } = require('../src/site')
const { castleHome } = require('../src/residence')
const { BEHAVIOURS } = require('../src/behaviours')
const { floorCells, ready, run } = require('../src/behaviours/carpet')
const { stepDone, nextStepGen, isFinished } = require('../src/step')
const { installCraft } = require('../src/bridge/craft')
const registry = require('prismarine-registry')('26.1.2')

const key = p => [p.x, p.y, p.z].join()
const facts = { beds: 'both' }
function setup(t, initial = {}) {
  const prev = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prev === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prev })
  const blocks = new Map()
  const items = Object.entries(initial).map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id }))
  const ctx = {
    work: true, step: 'carpet', body: { owner: 'work' }, chests: [], peerChests: [], peerChestsAt: Date.now(),
    home: { ...makeHome(0, 65, 0), built: true },
  }
  const bot = {
    registry, health: 20, food: 20, time: { timeOfDay: 500, day: 1 }, entities: {}, players: {},
    entity: { position: new Vec3(3.5, 65, 1.5), onGround: true },
    pathfinder: { setGoal(g) { this.goal = g }, isMoving: () => false, stop() {} },
    inventory: {
      items: () => items.filter(i => i.count > 0),
      count: type => items.find(i => i.type === type)?.count || 0,
      emptySlotCount: () => 10,
    },
    setControlState() {}, clearControlStates() {}, chat() {}, findBlocks: () => [],
    blockAt(p) {
      const name = blocks.get(key(p)) || (p.y === 64 ? 'grass_block' : 'air')
      return { position: p.floored(), name, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    async equip(i) { this.heldItem = i },
    async placeBlock(ref, face, { canPlace }) {
      assert.ok(canPlace())
      blocks.set(key(ref.position.plus(face)), this.heldItem.name)
      this.heldItem.count--
    },
  }
  installCraft(bot)
  bot.craft = async (recipe, n, table, opts) => {
    assert.equal(table, null)
    assert.ok(opts.canCraft())
    const wool = items.find(i => i.type === recipe.inShape[0][0].id)
    wool.count -= 2 * n
    items.push({ name: registry.items[recipe.result.id].name, count: recipe.result.count * n, type: recipe.result.id })
  }
  const tick = async () => {
    BEHAVIOURS.carpet(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { ctx, bot, blocks, items, tick }
}

test('baritone schedules a batch, makes three matching carpets without a table and lays them on free floor', async t => {
  const { ctx, bot, blocks, tick } = setup(t, { gray_wool: 2, white_wool: 1 })
  ctx.step = 'explore'
  stepDone(ctx)
  ctx.home = { ...makeHome(0, 65, 0, 1), built: true }
  assert.equal((await goal.decide(bot, ctx)).action, 'carpet')
  await tick()
  assert.equal((await goal.decide(bot, ctx)).action, 'carpet')
  await tick()
  await tick()
  assert.deepEqual([...blocks.values()], ['gray_carpet', 'gray_carpet'])
  assert.equal(bot.inventory.items().find(i => i.name === 'white_wool').count, 1)
  assert.equal(bot.inventory.items().find(i => i.name === 'gray_carpet').count, 1)
  assert.equal(ready(bot, ctx, facts, Date.now() + 60000), false)
})

test('starts with closest stocked peer chest, then uses a live reread and respects prior furnishings', async t => {
  const { ctx, bot, blocks, items, tick } = setup(t)
  const chest = (x, name) => ({ x, y: 65, z: 1, contents: { [name]: 3 } })
  ctx.chests.push(chest(60, 'white_wool'))
  ctx.peerChests.push(chest(4, 'blue_carpet'))
  blocks.set('4,65,1', 'chest')
  blocks.set('3,65,2', 'torch')
  bot.openChest = async b => {
    assert.equal(b.position.x, 4)
    return {
      containerItems: () => [{ name: 'red_carpet', count: 3 }, { name: 'blue_carpet', count: 2, type: 42 }],
      async withdraw(type, _, n) { items.push({ name: 'blue_carpet', type, count: n }) },
      async close() {},
    }
  }
  assert.equal(ready(bot, ctx, facts, Date.now()), true)
  await tick()
  assert.equal(items[0].count, 2)
  await tick()
  assert.equal(blocks.get('3,65,2'), 'torch')
  assert.ok([...blocks.values()].includes('blue_carpet'))
})

test('v3 shelved residence and scaled castles use rooms on both levels, skipping doors and beds', t => {
  const { bot, ctx } = setup(t, { red_carpet: 4 })
  ctx.home = null
  ctx.castle = { phase: 'complete', site: { x: -36, y: 65, z: -12 }, rot: 2, blueprintVersion: 92004 }
  assert.equal(ready(bot, ctx, facts, Date.now()), false)
  ctx.castleShelf = { phase: 'complete', site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3 }
  assert.equal(ready(bot, ctx, facts, Date.now() + 40000), true)
  for (const blueprintVersion of [2, 3, 50003]) for (const rot of [0, 1, 2, 3]) {
    const home = castleHome({ ...ctx.castleShelf, rot, blueprintVersion })
    const cells = floorCells(home)
    const room = require('../src/residence').of(home)
    assert.ok(cells.some(p => p.y > 65) && cells.some(p => p.y === 65))
    const blocked = new Set([room.entrance(home).inside, ...room.beds(home).flatMap(b => [b.foot, b.head])].map(key))
    assert.ok(cells.every(p => !blocked.has(key(p))))
  }
})

test('does not pool incompatible wool or consume the last bed supply', t => {
  const { bot, ctx, items } = setup(t, { red_wool: 1, white_wool: 1 })
  const now = Date.now()
  assert.equal(ready(bot, ctx, facts, now), false)
  items[0].count = 3
  assert.equal(ready(bot, ctx, { beds: 'one' }, now + 40000), false)
})

test('an order superseding an equip aborts the place', async t => {
  const { bot, ctx, blocks } = setup(t, { white_carpet: 2 })
  bot.equip = async i => { bot.heldItem = i; nextStepGen(ctx) }
  assert.equal(ready(bot, ctx, facts, Date.now()), true)
  run(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(blocks.size, 0)
})

test('castle work can fetch distant peer wool and return to furnish an existing hall', async t => {
  const { ctx, bot, blocks, items, tick } = setup(t)
  ctx.castle = { phase: 'complete', site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3 }
  ctx.home = castleHome(ctx.castle)
  bot.entity.position = new Vec3(23.5, 65, 5.5)
  ctx.peerChests.push({ x: -32, y: 65, z: -8, contents: { white_wool: 10 } })
  blocks.set('-32,65,-8', 'chest')
  const type = registry.itemsByName.white_wool.id
  bot.openChest = async () => ({
    containerItems: () => [{ name: 'white_wool', count: 10, type }],
    async withdraw(type, _, n) { items.push({ name: 'white_wool', type, count: n }) },
    async close() {},
  })
  ctx.step = 'rest'
  stepDone(ctx)
  assert.equal((await goal.decide(bot, ctx)).action, 'carpet')
  await tick()
  assert.equal(bot.pathfinder.goal.x, -32)
  bot.entity.position = new Vec3(-31.5, 65, -7.5)
  await tick()
  await tick()
  await tick()
  const g = bot.pathfinder.goal
  assert.ok(g.x >= 8)
  bot.entity.position = new Vec3(g.x + 1.5, g.y, g.z + 0.5)
  for (let i = 0; i < 3; i++) await tick()
  assert.ok([...blocks.values()].includes('white_carpet'))
})

test('a started placement yields to a peer occupying the same cell', async t => {
  const { bot, ctx, blocks, tick } = setup(t, { white_carpet: 4 })
  bot.equip = async i => {
    bot.heldItem = i
    for (const p of floorCells(ctx.home)) blocks.set(key(p), 'blue_carpet')
  }
  assert.ok(ready(bot, ctx, facts, Date.now()))
  await tick()
  assert.ok([...blocks.values()].every(name => name === 'blue_carpet'))
})

test('ready flock work comes before decorating on a free day, without overriding an active planting window', async t => {
  const { ctx, bot } = setup(t, { white_carpet: 4 })
  ctx.step = 'rest'
  stepDone(ctx)
  const farm = require('../src/behaviours/farmbuild')
  const original = farm.flockReady
  farm.flockReady = () => true
  t.after(() => { if (original) farm.flockReady = original; else delete farm.flockReady })
  t.mock.method(goal.MENU.farmbuild, 'feasible', () => true)
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
  assert.equal(ctx.stepPick.why, 'flock-upkeep')
  ctx.farm = { replantUntil: Date.now() + 2000, replant: true }
  farm.flockReady = () => false
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
})

test('shelved residence repairs the flush slab and upstairs landing again after damage, leaving the stair path clear', async t => {
  const { ctx, bot, blocks, tick } = setup(t, { white_carpet: 8 })
  ctx.home = null
  ctx.castle = { phase: 'complete', site: { x: -36, y: 65, z: -12 }, rot: 2, blueprintVersion: 92004, parked: true }
  ctx.castleShelf = { phase: 'complete', site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3, parked: true }
  const plan = floorCells(castleHome(ctx.castleShelf)).map(key)
  for (const cell of ['27,69,2', '30,65,1', '21,69,6', '21,69,-4', '23,65,6']) assert.ok(!plan.includes(cell), cell)
  for (const cell of plan) blocks.set(cell, 'white_carpet')
  const holes = ['26,65,6', '26,69,2', '27,69,1']
  for (const cell of holes) blocks.delete(cell)
  blocks.set('26,64,6', 'stone_brick_slab')
  blocks.set('27,68,2', 'cobblestone_stairs')
  for (const cell of ['26,68,2', '27,68,1', '25,68,2', '28,68,1']) blocks.set(cell, 'oak_planks')
  const read = bot.blockAt
  let props = { type: 'top', waterlogged: false }
  bot.blockAt = p => ({ ...read(p), getProperties: () => props })
  bot.entity.position = new Vec3(26.5, 65, 6.5)
  ctx.step = 'rest'
  stepDone(ctx)
  t.mock.method(require('../src/behaviours/farmbuild'), 'flockReady', () => true)
  t.mock.method(goal.MENU.farmbuild, 'feasible', () => true)
  assert.equal((await goal.decide(bot, ctx)).action, 'carpet')
  for (let i = 0; i < 8 && !isFinished(ctx.stepStatus); i++) {
    await tick()
    const g = bot.pathfinder.goal
    if (g) {
      assert.ok(g.tidyWalk)
      assert.ok(!holes.includes(key(g)))
      bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
    }
  }
  for (const cell of holes) assert.equal(blocks.get(cell), 'white_carpet', cell)
  assert.equal(blocks.get('27,68,2'), 'cobblestone_stairs')
  let now = Date.now() + 100000
  assert.ok(!ready(bot, ctx, facts, now))
  blocks.delete(holes[0])
  for (props of [{ type: 'bottom' }, { type: 'top', waterlogged: true }, {}]) {
    assert.ok(!ready(bot, ctx, facts, now += 40000))
  }
  props = { type: 'top', waterlogged: 'false' }
  assert.ok(ready(bot, ctx, facts, now + 40000))
  bot.entity.position = new Vec3(25.5, 65, 6.5)
  await tick()
  assert.equal(blocks.get(holes[0]), 'white_carpet')
})

test('full pack defers surplus wool until there is room for the carpets', t => {
  const { bot, ctx } = setup(t, { white_wool: 5 })
  bot.inventory.emptySlotCount = () => 0
  const now = Date.now()
  assert.equal(ready(bot, ctx, { beds: 'one' }, now), false)
  bot.inventory.emptySlotCount = () => 1
  assert.equal(ready(bot, ctx, { beds: 'one' }, now + 31000), true)
})

test('full pack can still lay carried carpets or consume the last two wool', t => {
  for (const stock of [{ white_carpet: 1 }, { white_wool: 2 }]) {
    const { bot, ctx } = setup(t, stock)
    bot.inventory.emptySlotCount = () => 0
    assert.equal(ready(bot, ctx, facts, Date.now()), true)
  }
})

test('clears only floor weeds and verifies the tile before laying carpet', async t => {
  const { bot, ctx, blocks, tick } = setup(t, { white_carpet: 4 })
  const slots = floorCells(ctx.home)
  for (const p of slots) blocks.set(key(p), 'poppy')
  const p = slots[0]
  bot.entity.position = p.offset(1.5, 0, 0.5)
  blocks.set(key(p), 'short_grass')
  bot.dig = async (b, _, face, guard) => {
    assert.ok(guard())
    assert.equal(b.name, 'short_grass')
    blocks.delete(key(p))
  }
  assert.ok(ready(bot, ctx, facts, Date.now()))
  await tick()
  assert.equal(blocks.get(key(p)), 'white_carpet')
  assert.equal(blocks.get(key(slots[1])), 'poppy')
})

test('wall light is confirmed before lifting a floor torch and both repair checks accept the result', async t => {
  const { bot, ctx, blocks, tick } = setup(t, { red_carpet: 4, torch: 2 })
  for (const q of floorCells(ctx.home)) blocks.set(key(q), 'blue_carpet')
  const p = new Vec3(2, 65, 2)
  blocks.set(key(p), 'torch')
  const wall = p.offset(2, 2, 0)
  blocks.set(key(wall), 'stone')
  const mount = p.offset(1, 2, 0)
  const place = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, opts) => {
    if (bot.heldItem.name !== 'torch') return place(ref, face, opts)
    assert.ok(opts.canPlace())
    assert.equal(key(ref.position.plus(face)), key(mount))
    assert.equal(blocks.get(key(p)), 'torch')
    blocks.set(key(mount), 'wall_torch')
  }
  bot.dig = async (b, _, face, guard) => {
    assert.equal(blocks.get(key(mount)), 'wall_torch')
    assert.ok(guard())
    blocks.delete(key(b.position))
  }
  assert.ok(ready(bot, ctx, facts, Date.now()))
  await tick()
  assert.equal(blocks.get(key(p)), 'torch')
  await tick()
  assert.equal(blocks.get(key(p)), 'red_carpet')
  assert.ok(require('../src/behaviours/light').spotLit(bot, ctx.home, { dx: 2, dz: 2 }))
  const torch = { x: 2, y: 65, z: 2, kind: 'torch' }
  assert.ok(require('../src/behaviours/castle').done(bot, torch))
  blocks.delete(key(mount))
  assert.ok(!require('../src/behaviours/castle').done(bot, torch))
})

test('withdraws a spare torch first and preserves the original when a wall click fails', async t => {
  const { bot, ctx, blocks, items, tick } = setup(t, { red_carpet: 4 })
  for (const q of floorCells(ctx.home)) blocks.set(key(q), 'blue_carpet')
  blocks.set('2,65,2', 'torch')
  blocks.set('4,67,2', 'stone')
  blocks.set('4,65,1', 'chest')
  ctx.chests.push({ x: 4, y: 65, z: 1, contents: { torch: 2 } })
  bot.openChest = async () => ({
    containerItems: () => [{ name: 'torch', count: 2, type: registry.itemsByName.torch.id }],
    async withdraw(type, _, n) { items.push({ name: 'torch', type, count: n }) },
    async close() {},
  })
  let clicks = 0
  bot.placeBlock = async () => { clicks++ }
  bot.dig = async () => { blocks.delete('2,65,2') }
  assert.ok(ready(bot, ctx, facts, Date.now()))
  await tick()
  await tick()
  assert.equal(items.at(-1).name, 'torch')
  await tick()
  assert.equal(clicks, 1)
  assert.equal(blocks.get('2,65,2'), 'torch')
})

test('installed castle guard releases only a live floor torch after wall lighting is verified', async t => {
  const { bot, ctx, blocks } = setup(t)
  ctx.castle = { site: { x: 143, y: 64, z: -13 }, phase: 'complete', blueprintVersion: 200006, rot: 1 }
  const p = new Vec3(181, 64, 17)
  blocks.set(key(p), 'torch')
  const b = bot.blockAt(p)
  bot.dig = async () => blocks.delete(key(p))
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  await assert.rejects(bot.dig(b, undefined, undefined, () => true), /protected/)
  blocks.set('179,66,17', 'wall_torch')
  await assert.rejects(bot.dig(b, undefined, undefined, () => false), /protected/)
  await bot.dig(b, undefined, undefined, () => true)
  assert.ok(!blocks.has(key(p)))
})

test('one Gothic helper can weed a floor without wool, then yields to the sweep', async t => {
  const { ctx, bot, blocks, tick } = setup(t)
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'roster', () => ['other', 'furnisher'])
  bot.username = 'furnisher'
  ctx.castleGoal = { stale: true }
  ctx.castle = { site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 200006, fleetProject: 23, phase: 'complete' }
  const p = floorCells(castleHome(ctx.castle))[0]
  bot.entity.position = p.offset(1.5, 0, 0.5)
  blocks.set(key(p), 'short_grass')
  bot.dig = async (b, _, face, guard) => { if (guard()) blocks.delete(key(b.position)) }
  t.mock.method(require('../src/behaviours/castle'), 'menuFact', () => {
    ctx.castleWord = { word: 'clear', scaffoldSweep: true }
    return 'clear'
  })
  ctx.step = 'rest'
  stepDone(ctx)
  assert.equal((await goal.decide(bot, ctx)).action, 'carpet')
  assert.equal((await goal.decide(bot, ctx)).action, 'carpet')
  await tick()
  assert.ok(!blocks.has(key(p)))
  await tick()
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
})

test('without wool a helper can fetch lighting and move an extra torch, leaving planned lights intact', async t => {
  const { ctx, bot, blocks, items, tick } = setup(t)
  ctx.home = castleHome({ site: { x: 143, y: 64, z: -13 }, phase: 'complete', blueprintVersion: 200006, rot: 1 })
  const p = new Vec3(187, 64, 9)
  const planned = new Vec3(181, 64, 17)
  bot.entity.position = p.offset(1.5, 0, 0.5)
  for (const q of [p, planned]) {
    blocks.set(key(q), 'torch')
    blocks.set(key(q.offset(0, -1, 0)), 'grass_block')
  }
  const plan = require('../src/castle').absPlan(ctx.home.site, 1, 200006)
  for (const c of plan.cells) if (c.kind === 'stone' && c.y >= 65) blocks.set(key(c), 'stone')
  const chest = p.offset(1, 0, 1)
  blocks.set(key(chest), 'chest')
  ctx.chests.push({ x: chest.x, y: chest.y, z: chest.z, contents: { torch: 3 } })
  bot.openChest = async () => ({
    containerItems: () => [{ name: 'torch', count: 3, type: registry.itemsByName.torch.id }],
    async withdraw(type, _, n) { items.push({ name: 'torch', type, count: n }) },
    async close() {},
  })
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace())
    blocks.set(key(ref.position.plus(face)), 'wall_torch')
  }
  bot.dig = async (b, _, face, guard) => { if (guard()) blocks.set(key(b.position), 'air') }
  assert.ok(ready(bot, ctx, facts, Date.now(), true, true))
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(items.at(-1)?.name, 'torch')
  assert.equal(blocks.get(key(p)), 'air')
  assert.equal(blocks.get(key(planned)), 'torch')
})
