'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const gear = require('../src/behaviours/gear')
const craft = require('../src/behaviours/craftany')

function repair(t, planks = 30) {
  const tables = [new Vec3(6, 54, 6), new Vec3(6, 52, -2)]
  const inventory = [{ name: 'oak_planks', count: planks }]
  const recipes = {
    1: { delta: [{ id: 2, count: -4 }, { id: 3, count: -2 }, { id: 1, count: 3 }], requiresTable: true, result: { count: 3 } },
    4: { delta: [{ id: 2, count: -4 }, { id: 4, count: 1 }], requiresTable: false, result: { count: 1 } },
  }
  const ops = []
  t.mock.method(gear, 'runOp', (b, ctx, op) => ops.push(op.item))
  const bot = {
    entity: { position: new Vec3(15, 65, 0), onGround: true },
    registry: { itemsByName: { oak_fence: { id: 1 }, oak_planks: { id: 2 }, stick: { id: 3 }, crafting_table: { id: 4 } }, blocksByName: { crafting_table: { id: 4 } } },
    inventory: { items: () => inventory },
    recipesFor: id => id === 3 ? [{ result: { count: 4 } }] : [],
    recipesAll: id => recipes[id] ? [recipes[id]] : [],
    findBlocks: () => tables,
    blockAt: p => {
      const name = tables.some(q => q.equals(p)) ? 'crafting_table' : p.y < 65 ? 'stone' : 'air'
      return { position: p, name, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    pathfinder: { setGoal(g) { this.goal = g } },
    placeBlock: async (ref, face) => { tables.push(ref.position.plus(face)) },
  }
  const ctx = { step: 'castlefetch', castleFetch: { kind: 'fence' }, castle: { phase: 'complete', site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3 } }
  const tick = () => craft(bot, ctx, ['oak_fence'], 3)
  return { bot, ctx, inventory, tables, ops, tick }
}

test('repair uses one portable bench rather than descending to either buried table', async t => {
  const { bot, ctx, inventory, tables, ops, tick } = repair(t)
  assert.equal(tick(), 'running')
  assert.deepEqual(ops, ['crafting_table'])
  inventory[0].count -= 4
  inventory.push({ name: 'crafting_table', count: 1 })
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tables.length, 3)
  assert.equal(ctx.claimedTable.y, 65)
  assert.ok(!bot.pathfinder.goal)
  inventory.pop()
  ctx.craftany = null
  tick()
  assert.deepEqual(ops, ['crafting_table', 'stick'])
})

test('repair walks to a standing surface bench before making one', t => {
  const { bot, tables, ops, tick } = repair(t)
  tables.push(new Vec3(31, 65, 0))
  tick()
  assert.equal(bot.pathfinder.goal.x, 31)
  assert.deepEqual(ops, [])
})

test('repair leaves the two-plank buffer intact when a bench would consume it', t => {
  const { ops, tick } = repair(t, 11)
  assert.equal(tick().fail, 'no-table')
  assert.deepEqual(ops, [])
})

test('normal construction still walks to a known workbench', t => {
  const { bot, ctx, ops, tick } = repair(t)
  ctx.castle.phase = 'build'
  tick()
  assert.equal(bot.pathfinder.goal.y, 54)
  assert.deepEqual(ops, [])
})

test('a late table receipt does not spend the same repair leg twice', t => {
  const { ops, tick, bot } = repair(t)
  bot.entity.position.y = 59
  assert.equal(tick(), 'running')
  assert.equal(tick().fail, 'no-table')
  assert.deepEqual(ops, ['crafting_table'])
})

test('a carried bench cannot widen a sealed passage to make room', async t => {
  const { bot, inventory, tables, tick } = repair(t)
  inventory.push({ name: 'crafting_table', count: 1 })
  bot.blockAt = position => ({ position, name: 'stone', boundingBox: 'block' })
  const dig = bot.dig = t.mock.fn(async () => {})
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tables.length, 2)
  assert.equal(dig.mock.callCount(), 0)
})

test('approach and descent do not unlock lower benches during the same repair walk', t => {
  const { bot, tables, ops, tick } = repair(t)
  const surface = new Vec3(24, 65, 1)
  tables.splice(0, tables.length, new Vec3(42, 58, 9), new Vec3(14, 56, 15), surface)
  for (const p of [new Vec3(29, 65, 20), new Vec3(28, 60, 15), new Vec3(19, 52, 17)]) {
    bot.entity.position = p
    assert.equal(tick(), 'running')
    assert.deepEqual(bot.pathfinder.goal.pos, { x: 24, y: 65, z: 1 })
  }
  assert.deepEqual(ops, [])
})

test('repair can still use a lower bench with direct reach and sight', t => {
  const { bot, tables, ops, tick } = repair(t)
  bot.entity.position = new Vec3(15, 56, 15)
  tables.push(new Vec3(14, 56, 15))
  assert.equal(tick(), 'running')
  assert.deepEqual(ops, ['stick'])
  assert.ok(!bot.pathfinder.goal)
})

for (const [label, feet, allowed] of [
  ['near the gate', new Vec3(23, 65, 18), true],
  ['at a remote location', new Vec3(130, 65, 20), false],
]) {
  test('portable repair table placement ' + label, async t => {
    const { bot, inventory, tables, tick } = repair(t)
    bot.entity.position = feet
    inventory.push({ name: 'crafting_table', count: 1 })
    tables.splice(0, tables.length, new Vec3(42, 58, 9), new Vec3(14, 56, 15))
    tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(tables.length, allowed ? 3 : 2)
    assert.ok(!bot.pathfinder.goal)
  })
}

test('a repair approaching from below carries its table to the castle workbench spot', async t => {
  const { bot, ctx, inventory, tables, tick } = repair(t)
  ctx.home = require('../src/residence').castleHome(ctx.castle)
  bot.entity.position = new Vec3(28, 60, 15)
  inventory.push({ name: 'crafting_table', count: 1 })
  tables.splice(0, tables.length, new Vec3(42, 58, 9), new Vec3(14, 56, 15))
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.lastGoalKey, 'equip-castle-table:22,65,-4')
  assert.equal(tables.length, 2)
  bot.entity.position = new Vec3(22, 65, -3)
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(ctx.claimedTable, new Vec3(22, 65, -4))
})

test('at the repair boundary a rejected east neighbor does not hide a valid west one', async t => {
  const { bot, ctx, inventory, tick } = repair(t)
  bot.entity.position = new Vec3(44, 65, 0)
  inventory.push({ name: 'crafting_table', count: 1 })
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(ctx.claimedTable, new Vec3(43, 65, 0))
})

test('a fresh fence fetch does not charge the previous 18 placed fences to the next batch', t => {
  const { ctx, tables, inventory, tick, ops } = repair(t, 28)
  tables.push(new Vec3(16, 65, 0))
  const sticks = { name: 'stick', count: 10 }
  const fences = { name: 'oak_fence', count: 15 }
  inventory.push(sticks, fences)
  assert.equal(tick(), 'running')
  assert.deepEqual(ops, ['oak_fence'])
  // The last three land, then maintenance lays all eighteen before
  // craftany is called again. Seven gaps remain on the next visit.
  inventory[0].count -= 4
  sticks.count -= 2
  inventory.pop()
  ctx.castleFetch = { kind: 'fence', haul: 7 }
  const result = tick()
  assert.equal(result, 'running', result.line)
  assert.deepEqual(ops, ['oak_fence', 'oak_fence'])
  assert.equal(ctx.craftany.have0, 0)
  assert.equal(ctx.craftany.finalNeed, 3)
})

test('one fence recipe at a standing bench keeps the castle plank buffer', t => {
  const { tables, inventory, tick, ops } = repair(t, 5)
  tables.push(new Vec3(16, 65, 0))
  inventory.push({ name: 'stick', count: 2 })
  assert.equal(tick().fail, 'missing')
  assert.deepEqual(ops, [])
  inventory[0].count++
  assert.equal(tick(), 'running')
  assert.deepEqual(ops, ['oak_fence'])
})

test('a new repair fetch rechecks the reserve even when both visits start with zero fences', t => {
  const { ctx, tables, inventory, tick, ops } = repair(t, 9)
  tables.push(new Vec3(16, 65, 0))
  const sticks = { name: 'stick', count: 4 }
  inventory.push(sticks)
  assert.equal(tick(), 'running')
  assert.deepEqual(ops, ['oak_fence'])
  // All three fences were placed before the next crafting tick.
  inventory[0].count -= 4
  sticks.count -= 2
  ctx.castleFetch = { kind: 'fence' }
  assert.equal(tick().fail, 'missing')
  assert.deepEqual(ops, ['oak_fence'])
  assert.equal(ctx.craftany, null)
})
