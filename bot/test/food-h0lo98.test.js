'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const food = require('../src/behaviours/food-recovery')

process.env.BOT_BODY = 'baritone'
const facts = { time: 'day', health: 15 }
const pos = x => new Vec3(x, 64, 0)
const tick = () => new Promise(resolve => setImmediate(resolve))

function fixture() {
  const blocks = [], goals = [], inventory = []
  const add = (name, x) => blocks.push({ name, position: pos(x) })
  const bot = {
    entity: { position: pos(0) }, health: facts.health, food: 10, entities: {},
    inventory: { items: () => inventory },
    registry: { blocksByName: { oak_leaves: { id: 1 }, dark_oak_leaves: { id: 2 } } },
    findBlocks: () => blocks.map(b => b.position),
    blockAt: p => blocks.find(b => b.position.equals(p)),
    dig: async b => blocks.splice(blocks.indexOf(b), 1),
    pathfinder: { isMoving: () => false, setGoal(g) { this.goal = g; if (g) goals.push(g) } },
  }
  const ctx = { step: 'foodRecovery', work: true, chests: [] }
  return { bot, ctx, goals, add, blocks, inventory }
}

it('leaves stay local and share a budget across interrupted runs, then a new chest earns a walk', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { bot, ctx, goals, add, blocks } = fixture()
  add('oak_leaves', 20)
  assert.equal(food.available(bot, ctx, facts), false)
  for (const x of [1, 2, 3, -1]) add(x % 2 ? 'oak_leaves' : 'dark_oak_leaves', x)
  ctx.home = { site: pos(100) }
  assert.equal(food.available(bot, ctx, facts), false)
  delete ctx.home
  for (let i = 0; i < 3; i++) {
    assert.equal(food.available(bot, ctx, facts), true)
    for (let j = 0; j < 5 && blocks.length === 5 - i; j++) { food.run(bot, ctx); await tick() }
    assert.equal(blocks.length, 4 - i)
    food.invalidate(ctx, true)
  }
  assert.equal(food.available(bot, ctx, facts), false)
  now += 3000
  ctx.chests.push({ ...pos(8), contents: { bread: 1 }, at: now })
  assert.equal(food.available(bot, ctx, facts), true)
  food.run(bot, ctx)
  assert.equal(goals.at(-1).x, 8)
})

it('a closer chest gets one adjacent retry before the next pantry supplies bread', async () => {
  const { bot, ctx, goals, add, inventory } = fixture()
  ctx.home = { chest: pos(12) }
  ctx.chests.push(pos(2))
  add('chest', 2)
  add('chest', 12)
  const opens = []
  // baritone/bridge/PROTOCOL.md:694 (window.open) specifies the missing-window error.
  // bot/src/bridge/transport.js:451 supplies the bridge prefix in the fake transport.
  bot.openChest = async b => {
    opens.push(b.position.x)
    if (b.position.x === 2) throw Error('bridge: window.open: no window opened')
    return {
      containerItems: () => [{ name: 'bread', type: 1, count: 1 }],
      withdraw: async () => inventory.push({ name: 'bread', count: 1 }),
      close: async () => {},
    }
  }
  for (let i = 0; i < 8 && !inventory.length; i++) {
    food.run(bot, ctx)
    await tick()
    // Both test radii are integers. See baritone/bridge/PROTOCOL.md:299 (GoalNear)
    // and bot/src/bridge/index.js:191 for the conversion from rangeSq to #near radius.
    if (goals.length) bot.entity.position = pos(goals.at(-1).x - Math.sqrt(goals.at(-1).rangeSq))
  }
  assert.deepEqual(goals.map(g => [g.x, g.rangeSq]), [[2, 4], [2, 1], [12, 4]])
  assert.deepEqual(opens, [2, 2, 12])
  assert.equal(inventory[0].name, 'bread')
})

it('retries stocked bread once after freeing a full pack without dropping building supplies', async () => {
  const { bot, ctx, add, inventory } = fixture()
  ctx.chests.push(pos(1))
  add('chest', 1)
  for (let slot = 9; slot < 45; slot++) inventory.push({ slot, name: slot === 44 ? 'gravel' : 'tuff', count: 1 })
  bot.inventory.items = () => inventory.slice()
  bot._syncWindow = async () => {}
  bot.inventory.emptySlotCount = () => 36 - inventory.length
  bot.tossStack = async (item, guard) => {
    if (!guard(item)) return false
    inventory.splice(inventory.indexOf(item), 1)
  }
  let draws = 0
  bot.openChest = async () => ({
    containerItems: () => [{ name: 'bread', type: 1, count: 1 }],
    withdraw: async () => {
      draws++
      if (inventory.length === 36) throw Error('Unable to withdraw, Bot inventory is full.')
      inventory.push({ name: 'bread', count: 1 })
    },
    close: async () => {},
  })
  for (let i = 0; i < 6; i++) { food.run(bot, ctx); await tick() }
  assert.equal(draws, 2)
  assert.equal(inventory.filter(i => i.name === 'tuff').length, 35)
  assert.equal(inventory.at(-1).name, 'bread')
})

for (const item of ['bread', 'wheat']) it(`banks one surplus cobble stack and draws ${item} in the same visit`, async () => {
  const { bot, ctx, add, inventory } = fixture()
  ctx.chests.push(pos(1))
  add('chest', 1)
  for (let slot = 9; slot < 45; slot++) inventory.push({ slot, name: 'cobblestone', type: 2, count: 64, stackSize: 64 })
  bot.inventory.emptySlotCount = () => 36 - inventory.length
  inventory.at(-1).count = 12
  const slots = [{ name: item, type: 1, count: item === 'wheat' ? 3 : 1 }, ...Array(26).fill(null), ...inventory]
  bot.openChest = async () => ({
    inventoryStart: 27, inventoryEnd: 63, slots,
    containerItems: () => slots.slice(0, 27).filter(Boolean),
    deposit: async (type, meta, count) => {
      assert.deepEqual([type, count], [2, 64])
      slots[1] = inventory.shift()
      slots[27] = null
    },
    withdraw: async () => {
      if (inventory.length === 36) throw Error('Unable to withdraw, Bot inventory is full.')
      inventory.push(slots[0])
      slots[0] = null
    },
    close: async () => {},
  })
  for (let i = 0; i < 6; i++) { food.run(bot, ctx); await tick() }
  assert.equal(slots[1]?.count, 64)
  assert.equal(inventory.length, 36)
  assert.equal(inventory.at(-1).name, item)
})

it('banks surplus for carried wheat after bread failed at a full pack', async () => {
  const { bot, ctx, add, inventory } = fixture()
  add('chest', 1)
  ctx.foodRecovery = { bread: { item: 'bread' } }
  inventory.push({ name: 'wheat', count: 15 })
  for (let slot = 10; slot < 45; slot++) inventory.push({ slot, name: 'cobblestone', type: 2, count: 64, stackSize: 64 })
  bot.inventory.emptySlotCount = () => 36 - inventory.length
  const slots = [...Array(27).fill(null), ...inventory]
  bot.openChest = async () => ({
    inventoryStart: 27, inventoryEnd: 63, slots,
    containerItems: () => [],
    deposit: async () => { slots[0] = inventory.splice(1, 1)[0]; slots[28] = null },
    close: async () => {},
  })
  await require('../src/behaviours/stockpile').withdrawEdible(bot, ctx, 1, pos(1), () => true)
  assert.equal(ctx.foodRecovery.breadBanked, true)
  assert.equal(bot.inventory.emptySlotCount(), 1)
  assert.equal(slots[0].name, 'cobblestone')
})
