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
