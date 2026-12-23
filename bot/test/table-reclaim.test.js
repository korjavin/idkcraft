'use strict'
const test = require('node:test')
const assert = require('node:assert')
const Vec3 = require('vec3')
const { reclaimTable, tableStation, tableFor } = require('../src/behaviours/tablespot')

function fakeBot(blocks) {
  const dug = []
  return {
    dug,
    entity: { position: new Vec3(0.5, 64, 0.5) },
    inventory: { items: () => [] },
    registry: { blocksByName: { crafting_table: { id: 7 } } },
    findBlocks: () => Object.keys(blocks).filter((k) => blocks[k] === 'crafting_table').map((k) => { const [x, y, z] = k.split(',').map(Number); return new Vec3(x, y, z) }),
    blockAt: (p) => ({ name: blocks[`${p.x},${p.y},${p.z}`] || 'air', position: p }),
    dig: async (b) => { dug.push(b.position) },
  }
}

test('tableStation finds the nearest standing table', () => {
  const bot = fakeBot({ '5,64,0': 'crafting_table', '2,64,0': 'crafting_table' })
  const { pos: p } = tableStation(bot, {})
  assert.deepStrictEqual([p.x, p.y, p.z], [2, 64, 0])
})

test('reclaimTable digs an idle roadside table, not a busy one', async () => {
  const bot = fakeBot({ '1,64,0': 'crafting_table' })
  const ctx = { roadsideTable: { x: 1, y: 64, z: 0, used: 1000 }, claimedTable: new Vec3(1, 64, 0) }
  assert.strictEqual(reclaimTable(bot, ctx, 5000), false) // used 4 s ago
  ctx.equipInFlight = true
  assert.strictEqual(reclaimTable(bot, ctx, 20000), false)
  ctx.equipInFlight = false
  assert.strictEqual(reclaimTable(bot, ctx, 20000), true)
  await new Promise((r) => setImmediate(r))
  assert.strictEqual(bot.dug.length, 1)
  assert.strictEqual(ctx.claimedTable, undefined)
  bot.inventory.items = () => [{ name: 'crafting_table' }]
  reclaimTable(bot, ctx, 21000)
  assert.strictEqual(ctx.roadsideTable, null)
})

test('craft planning and placement both reuse a reachable unclaimed table', async () => {
  const bot = fakeBot({ '12,64,0': 'crafting_table', '2,64,0': 'crafting_table' })
  const ctx = { home: { table: new Vec3(12, 64, 0) } }
  const { planCraft } = require('../src/behaviours/craftany')
  bot.registry.itemsByName = { wheat: { id: 1 }, bread: { id: 2 } }
  bot.recipesAll = () => [{ delta: [{ id: 1, count: -3 }], result: { count: 1 }, requiresTable: true }]
  bot.inventory.items = () => [{ name: 'wheat', count: 3 }]
  assert.strictEqual(planCraft(bot, {}, 'bread', 1).ok, true, 'plan a 3x3 recipe with no table claim or item')
  bot.inventory.items = () => [{ name: 'crafting_table' }]
  bot.placeBlock = async () => assert.fail('already has a table in reach')
  assert.strictEqual((await tableFor(bot, ctx)).pos.x, 2, 'reuse the nearer table instead of walking home')
})

test('reclaim clears the only level exit before the idle timeout', async () => {
  const bot = fakeBot({
    '1,64,0': 'crafting_table', '1,63,0': 'stone', '0,66,0': 'stone',
    '-1,64,0': 'stone', '-1,65,0': 'stone',
    '0,64,-1': 'stone', '0,65,-1': 'stone',
    '0,64,1': 'stone', '0,65,1': 'stone',
  })
  const read = bot.blockAt
  bot.blockAt = (p) => {
    const block = read(p)
    block.boundingBox = block.name === 'air' ? 'empty' : 'block'
    return block
  }
  bot.inventory.items = () => [{ name: 'crafting_table' }]
  const ctx = { roadsideTable: { x: 1, y: 64, z: 0, used: 1000 } }
  assert.strictEqual(reclaimTable(bot, ctx, 1000), true)
  await new Promise((r) => setImmediate(r))
  assert.deepStrictEqual(bot.dug, [new Vec3(1, 64, 0)])
})

test('bread walks prefer an open bench at grade over the two capped stations near the castle', t => {
  const prior = process.env.BOT_BODY
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  process.env.BOT_BODY = 'baritone'
  const blocks = {
    '-125,69,410': 'crafting_table', '-125,70,410': 'grass_block',
    '-135,68,397': 'crafting_table', '-135,69,397': 'dirt',
    '-145,70,417': 'crafting_table', '-133,63,382': 'crafting_table',
  }
  const bot = fakeBot(blocks)
  bot.entity.position = new Vec3(-133, 70, 407)
  const ctx = { step: 'foodRecovery' }
  assert.equal(tableStation(bot, ctx).pos.x, -145)
  assert.equal(tableStation(bot, {}).pos.x, -125)
  assert.equal(tableStation(bot, ctx, { skipTables: new Set(['-145,70,417']) }).pos.x, -125)
  bot.entity.position = new Vec3(-126, 69, 410)
  assert.equal(tableStation(bot, ctx).pos.x, -125)
})
