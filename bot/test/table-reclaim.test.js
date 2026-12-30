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

async function fieldTable(t, at = new Vec3(1, 64, 0)) {
  const prior = process.env.BOT_BODY
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  process.env.BOT_BODY = 'baritone'
  const blocks = {}
  const bot = fakeBot(blocks)
  const ctx = { step: 'craft' }
  const column = {}
  bot.entity.position = at.offset(-1, 0, 0)
  bot.heldItem = { name: 'crafting_table' }
  bot.game = { dimension: 'overworld' }
  bot.world = { getColumnAt: () => column }
  bot.supportsGuardedDig = true
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), stateId: 123 })
  bot.dig = async (block, look, face, valid, guard) => {
    assert.equal(guard.expectedStateId, 123)
    assert.equal(guard.dimension, 'overworld')
    assert.ok(valid() && guard.consume())
    bot.dug.push(block.position)
  }
  bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face)
    blocks[[p.x, p.y, p.z]] = 'crafting_table'
  }
  require('../src/behaviours/util').trackPlaced(bot, ctx)
  await bot.placeBlock({ position: at.offset(0, -1, 0) }, new Vec3(0, 1, 0))
  require('../src/behaviours/tablespot').rememberRoadsideTable(ctx, at)
  ctx.step = 'explore'
  return { bot, ctx, at }
}

test('departure collects a portable bench even with a spare and verifies a count increase', async t => {
  const { bot, ctx } = await fieldTable(t)
  let count = 1
  bot.inventory.items = () => [{ name: 'crafting_table', count }]
  assert.equal(reclaimTable(bot, ctx), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.dug.length, 1)
  assert.equal(reclaimTable(bot, ctx), true)
  count++
  assert.equal(reclaimTable(bot, ctx), false)
  assert.equal(ctx.roadsideTable, null)
})

test('reclaim protects shared work, late arrivals, replacement blocks and full packs', async t => {
  const { bot, ctx, at } = await fieldTable(t)
  const peer = { entity: { position: at } }
  bot.players = { peer }
  assert.equal(reclaimTable(bot, ctx), false)
  bot.players = {}
  bot.inventory.emptySlotCount = () => 0
  assert.equal(reclaimTable(bot, ctx), false)
  bot.inventory.emptySlotCount = () => 1
  assert.equal(reclaimTable(bot, ctx), true)
  bot.players.peer = peer
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.dug.length, 0)
  bot.players = {}
  bot.world.getColumnAt = () => ({})
  assert.equal(reclaimTable(bot, ctx), false)
})

test('large castle keeps the same storeroom station for every resident', async t => {
  const castle = { site: { x: -184, y: 71, z: 386 }, rot: 0, blueprintVersion: 100003, phase: 'complete' }
  const at = require('../src/residence').CASTLE.table({ ...castle, castle })
  assert.deepEqual([at.x, at.y, at.z], [-150, 71, 424])
  const { bot, ctx } = await fieldTable(t, new Vec3(at.x, at.y, at.z))
  ctx.knownCastles = [castle]
  assert.equal(reclaimTable(bot, ctx), false)
})

test('a later placement does not orphan a verified portable table on return', async t => {
  const { bot, ctx, at } = await fieldTable(t)
  require('../src/behaviours/tablespot').rememberRoadsideTable(ctx, at.offset(10, 0, 0))
  assert.equal(reclaimTable(bot, ctx), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(bot.dug, [at])
  assert.equal(ctx.pendingTables[0].x, 11)
})

test('placement rechecks the shared table after equipping', async t => {
  const prior = process.env.BOT_BODY
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  process.env.BOT_BODY = 'baritone'
  const blocks = { '1,63,0': 'stone' }
  const bot = fakeBot(blocks)
  bot.inventory.items = () => [{ name: 'crafting_table', count: 1 }]
  bot.equip = async () => { blocks['2,64,0'] = 'crafting_table' }
  bot.placeBlock = async () => assert.fail('peer just placed one')
  const result = await tableFor(bot, {})
  assert.equal(result.pos.x, 2)
})

test('a delayed first tick after digging still gets one bounded pickup walk', async t => {
  const { bot, ctx } = await fieldTable(t)
  const r = ctx.roadsideTable
  r.dug = 10000
  r.before = 0
  bot.entity.position = new Vec3(-2.5, 64, 0.5)
  let walks = 0
  bot.pathfinder = { setGoal(goal) { this.goal = goal; if (goal) walks++ } }
  assert.equal(reclaimTable(bot, ctx, 14000), true)
  assert.equal(ctx.lastGoalKey, 'reclaim-table:1,64,0')
  assert.equal(reclaimTable(bot, ctx, 16000), true)
  assert.equal(walks, 1)
  assert.equal(reclaimTable(bot, ctx, 17000), false)
  assert.equal(reclaimTable(bot, ctx, 26000), false)
  assert.equal(ctx.roadsideTable, null)
})

test('fleet prep fetch and equip avoid cave walks but retain usable stations (vdwa, uutx)', t => {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const blocks = { '161,52,1': 'crafting_table' }
  const bot = fakeBot(blocks)
  bot.entity.position = new Vec3(162, 64, 3)
  const claim = new Vec3(161, 52, 1)
  const ctx = { step: 'castlefetch', claimedTable: claim, castle: { fleetProject: 200003, phase: 'prep', site: { y: 64 } } }
  const self = { ...ctx, step: null, bring: { self: true, by: 'self', item: 'oak_stairs' } }
  assert.equal(tableStation(bot, self), null)
  const equip = { ...ctx, step: 'equip' }
  assert.equal(tableStation(bot, equip), null)
  assert.equal(tableStation(bot, ctx), null)
  assert.equal(ctx.claimedTable, claim)
  assert.equal(tableStation(bot, { ...ctx, step: 'foodRecovery' }).pos.y, 52)
  blocks['168,64,3'] = 'crafting_table'
  assert.equal(tableStation(bot, ctx).pos.y, 64)
  assert.equal(tableStation(bot, equip).pos.y, 64)
  assert.equal(tableStation(bot, self).pos.y, 64)
  bot.inventory.items = () => [{ name: 'crafting_table', count: 1 }]
  assert.equal(tableStation(bot, self), null)
  assert.equal(tableStation(bot, { ...self, bring: { self: true, by: 'player' } }).pos.y, 64)
  bot.entity.position = new Vec3(162, 52, 1)
  assert.equal(tableStation(bot, self).pos.y, 52)
  assert.equal(tableStation(bot, ctx).pos.y, 52)
  assert.equal(tableStation(bot, equip).pos.y, 52)
})

test('portable bench refreshes the slot and never places a sword after failed equip', async t => {
  const prior = process.env.BOT_BODY
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  process.env.BOT_BODY = 'baritone'
  const blocks = { '1,63,0': 'stone' }
  const bot = fakeBot(blocks)
  bot.heldItem = { name: 'stone_sword' }
  let slot = 36
  const slots = []
  bot.inventory.items = () => [{ name: 'crafting_table', slot, count: 1 }]
  bot.equip = async item => {
    slots.push(item.slot)
    if (slot++ === 36) throw new Error('slot changed')
    if (item.slot === 39) bot.heldItem = item
  }
  let places = 0
  bot.placeBlock = async () => {
    places++
    blocks['1,64,0'] = bot.heldItem.name
  }
  const ctx = {}
  await assert.rejects(tableFor(bot, ctx), /table-equip/)
  assert.equal(places, 0)
  assert.equal(ctx.equipTableSkip.size, 0)
  assert.equal((await tableFor(bot, ctx)).block.name, 'crafting_table')
  assert.deepEqual(slots, [36, 37, 38, 39])
  assert.equal(places, 1)
})

test('portable table on carpet targets the landing at carpet level', async t => {
  const { bot, ctx } = await fieldTable(t, new Vec3(199, 65, 32))
  Object.assign(ctx.roadsideTable, { dug: 10000, before: 0 })
  bot.entity.position = new Vec3(200.5, 64.0625, 32.5)
  bot.blockAt = p => ({ name: p.y === 64 ? 'white_carpet' : 'air' })
  bot.pathfinder = { setGoal(goal) { this.goal = goal } }
  assert.equal(reclaimTable(bot, ctx, 11000), true)
  assert.equal(bot.pathfinder.goal.y, 64)
})

test('portable table under a low ceiling allows pickup from the adjacent cell', async t => {
  const { bot, ctx } = await fieldTable(t, new Vec3(201, 90, 38))
  Object.assign(ctx.roadsideTable, { dug: 10000, before: 0 })
  bot.entity.position = new Vec3(199.5, 90, 38.5)
  bot.blockAt = p => ({ boundingBox: p.x === 201 && p.z === 38 && p.y === 91 ? 'block' : 'empty' })
  bot.pathfinder = { setGoal(goal) { this.goal = goal } }
  assert.equal(reclaimTable(bot, ctx, 11000), true)
  assert.equal(bot.pathfinder.goal.isEnd(new Vec3(200, 90, 38)), true)
  assert.equal(bot.pathfinder.goal.isEnd(new Vec3(199, 90, 38)), false)
})
