'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createTicker, handleChat } = require('../src/index')
const deforest = require('../src/behaviours/deforest')

function fixture({ storage = 'usable', logs = 2, carriedChest = false, emptyPack = false, existingTable = false } = {}) {
  const registry = {
    blocksByName: {
      oak_log: { name: 'oak_log', id: 1 },
      oak_leaves: { name: 'oak_leaves', id: 2 },
      chest: { name: 'chest', id: 3 },
      crafting_table: { name: 'crafting_table', id: 5 },
    },
    itemsByName: {
      oak_log: { id: 1, stackSize: 64 },
      oak_planks: { id: 4, stackSize: 64 },
      chest: { id: 3, stackSize: 64 },
      crafting_table: { id: 5, stackSize: 64 },
    },
  }
  const natural = Array.from({ length: logs }, (_, i) => new Vec3(1, 64 + i, 0))
  const leaves = new Vec3(1, 64 + logs, 0)
  const built = new Vec3(4, 64, 0)
  const outside = [new Vec3(10, 64, 0), new Vec3(10, 65, 0)]
  const full = new Vec3(0, 64, 2)
  const chest = new Vec3(0, 64, 3)
  const blocks = new Map()
  const place = (pos, name) => blocks.set(String(pos), { position: pos, name, type: registry.blocksByName[name].id, boundingBox: 'block' })
  for (const pos of [...natural, built, ...outside]) place(pos, 'oak_log')
  place(leaves, 'oak_leaves')
  place(new Vec3(10, 66, 0), 'oak_leaves')
  if (storage !== 'none') place(full, 'chest')
  if (storage === 'usable') place(chest, 'chest')
  if (existingTable) place(new Vec3(0, 64, -2), 'crafting_table')
  const pack = { oak_log: emptyPack ? 0 : 5, oak_planks: emptyPack ? 0 : 12 }
  if (carriedChest) pack.chest = 1
  const placed = []
  let stored = 0
  const opened = []
  const recipes = {
    4: { delta: [{ id: 1, count: -1 }, { id: 4, count: 4 }] },
    3: { delta: [{ id: 4, count: -8 }, { id: 3, count: 1 }], requiresTable: true },
    5: { delta: [{ id: 4, count: -4 }, { id: 5, count: 1 }] },
  }
  const bot = {
    username: 'IdkBot2',
    entity: { position: new Vec3(0, 64, 0) },
    players: { Owner: { entity: { position: new Vec3(0, 64, 0) } } },
    chats: [],
    chat(line) { this.chats.push(line) },
    registry,
    pathfinder: { setGoal(goal) { this.goal = goal }, isMoving: () => false },
    inventory: {
      items: () => Object.entries(pack).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })),
      emptySlotCount: () => 34,
    },
    findBlocks: ({ matching }) => [...blocks.values()].filter(b => [matching].flat().includes(b.type)).map(b => b.position),
    blockAt: p => blocks.get(String(p)) || { position: p, name: p.y === 63 ? 'dirt' : 'air', boundingBox: p.y === 63 ? 'block' : 'empty' },
    canDigBlock: () => true,
    async dig(block) { blocks.delete(String(block.position)); pack.oak_log++ },
    recipesFor: id => recipes[id] ? [recipes[id]] : [],
    recipesAll: (id, metadata, table) => recipes[id] && (!recipes[id].requiresTable || table) ? [recipes[id]] : [],
    async craft(recipe, amount, table) {
      if (recipe.requiresTable) assert.equal(table.name, 'crafting_table')
      for (const ingredient of recipe.delta) {
        const name = Object.keys(registry.itemsByName).find(n => registry.itemsByName[n].id === ingredient.id)
        pack[name] = (pack[name] || 0) + ingredient.count * amount
        assert.ok(pack[name] >= 0)
      }
    },
    async equip(item) { bot.heldItem = item },
    async placeBlock(ref, face) {
      const p = ref.position.plus(face)
      const name = bot.heldItem.name
      assert.equal(bot.blockAt(p).name, 'air')
      place(p, name)
      pack[name]--
      placed.push(name)
    },
    async openChest(block) {
      opened.push(block.position)
      let moved = 0
      return {
        slots: [block.position.equals(full) ? { type: 4, count: 64 } : null],
        inventoryStart: 1,
        async deposit(type, metadata, amount) {
          assert.equal(type, 4)
          assert.equal(metadata, null)
          moved += amount
        },
        close() {
          stored += moved
          pack.oak_planks -= moved
        },
      }
    },
  }
  return { bot, pack, built, outside, natural, opened, placed, stored: () => stored }
}

async function complete(bot) {
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  assert.ok(ctx.deforest)
  for (let i = 0; i < 80 && ctx.deforest; i++) {
    assert.equal((await ticker.tick()).decision.action, 'deforest')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(ctx.deforest, null)
}

test('deforest chat order clears the bounded trees and banks only the job planks', async () => {
  const { bot, pack, built, outside, natural, opened, stored } = fixture()
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  handleChat(bot, ticker, 'Owner', 'IdkBot2: deforest 8')
  const ctx = bot._tickerCtx
  assert.ok(ctx.deforest)
  bot.players.Owner.entity.position = new Vec3(10, 64, 0)
  for (let i = 0; i < 20 && ctx.deforest; i++) {
    const result = await ticker.tick()
    assert.equal(result.decision.action, 'deforest')
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  assert.equal(stored(), 8)
  assert.equal(opened.length, 2)
  assert.deepEqual(pack, { oak_log: 5, oak_planks: 12 })
  for (const p of natural) assert.equal(bot.blockAt(p).name, 'air')
  for (const p of [built, ...outside]) assert.equal(bot.blockAt(p).name, 'oak_log')
  assert.match(bot.chats.at(-1), /done.*cut 2, stored 8 planks/)
})

test('stop cancels deforest before its next action', () => {
  const { bot, natural } = fixture()
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest')
  assert.ok(bot._tickerCtx.deforest)
  handleChat(bot, ticker, 'Owner', 'stop')
  deforest.tick(bot, bot._tickerCtx, Date.now())
  assert.equal(bot._tickerCtx.deforest, null)
  assert.equal(bot.blockAt(natural[0]).name, 'oak_log')
})

for (const logs of [3, 4]) {
  test(`makes and places a table and chest with ${logs} logs from the clearing`, async () => {
    const { bot, pack, placed, stored } = fixture({ storage: 'none', logs, emptyPack: true })
    await complete(bot)
    assert.deepEqual(placed, ['crafting_table', 'chest'])
    assert.equal(stored(), logs * 4 - 12)
    assert.equal(pack.oak_planks, 0)
    assert.match(bot.chats.at(-1), new RegExp(`done.*cut ${logs}, stored ${stored()} planks, used 12 planks for storage`))
  })
}

test('uses a carried chest when existing chests are full and preserves the starting wood', async () => {
  const { bot, pack, placed, opened, stored } = fixture({ storage: 'full', carriedChest: true })
  await complete(bot)
  assert.deepEqual(placed, ['chest'])
  assert.equal(opened.length, 2)
  assert.equal(stored(), 8)
  assert.equal(pack.oak_log, 5)
  assert.equal(pack.oak_planks, 12)
})

test('places the chest clear of nearby doors that belong to no known build', async () => {
  const { bot, placed, stored } = fixture({ storage: 'none', carriedChest: true })
  const door = new Vec3(-2, 64, 0)
  const blockAt = bot.blockAt
  bot.blockAt = p => p.equals(door) ? { position: p, name: 'oak_door', boundingBox: 'block' } : blockAt(p)
  const placeBlock = bot.placeBlock
  bot.placeBlock = (ref, face) => {
    assert.ok(ref.position.plus(face).manhattanDistanceTo(door) > 1)
    return placeBlock(ref, face)
  }
  await complete(bot)
  assert.deepEqual(placed, ['chest'])
  assert.equal(stored(), 8)
})

test('reuses a standing table and crafts a chest when discovered storage cannot be opened', async () => {
  const { bot, pack, placed, opened, stored } = fixture({ storage: 'full', logs: 3, existingTable: true })
  const openChest = bot.openChest
  bot.openChest = async block => {
    if (block.position.equals(new Vec3(0, 64, 2))) throw new Error('blocked lid')
    return openChest(block)
  }
  await complete(bot)
  assert.deepEqual(placed, ['chest'])
  assert.equal(opened.length, 1)
  assert.equal(stored(), 4)
  assert.equal(pack.oak_planks, 12)
  assert.match(bot.chats.at(-1), /used 8 planks for storage/)
})

test('tries another placement spot when the first crafting table placement is refused', async () => {
  const { bot, placed, stored } = fixture({ storage: 'none', logs: 4, emptyPack: true })
  const placeBlock = bot.placeBlock
  const tableSpots = []
  bot.placeBlock = async (ref, face) => {
    if (bot.heldItem.name === 'crafting_table') {
      tableSpots.push(String(ref.position.plus(face)))
      if (tableSpots.length === 1) throw new Error('placement refused')
    }
    return placeBlock(ref, face)
  }
  await complete(bot)
  assert.deepEqual(placed, ['crafting_table', 'chest'])
  assert.equal(new Set(tableSpots).size, 2)
  assert.equal(stored(), 4)
})

test('keeps the harvest when neither existing storage nor a safe chest spot is available', async () => {
  const { bot, pack, placed, stored } = fixture({ storage: 'none', carriedChest: true })
  const blockAt = bot.blockAt
  bot.blockAt = p => p.y === 63 ? { position: p, name: 'water', boundingBox: 'empty' } : blockAt(p)
  await complete(bot)
  assert.deepEqual(placed, [])
  assert.equal(pack.chest, 1)
  assert.equal(pack.oak_planks, 20)
  assert.equal(stored(), 0)
  assert.match(bot.chats.at(-1), /no safe reachable chest spot; keeping the planks/)
})

test('bounds replacement chests when freshly placed chests cannot be opened', async () => {
  const { bot, pack, placed } = fixture({ storage: 'none', carriedChest: true })
  pack.chest = 3
  bot.openChest = async () => { throw new Error('blocked lid') }
  await complete(bot)
  assert.deepEqual(placed, ['chest', 'chest'])
  assert.equal(pack.chest, 1)
  assert.equal(pack.oak_planks, 20)
  assert.match(bot.chats.at(-1), /new chests could not take the harvest; keeping the planks/)
})

test('stop during chest equip keeps the chest and harvested planks in the pack', async () => {
  const { bot, pack, placed } = fixture({ storage: 'none', carriedChest: true })
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  let finishEquip
  const equip = bot.equip
  bot.equip = item => new Promise(resolve => { finishEquip = () => resolve(equip(item)) })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  for (let i = 0; i < 25 && !finishEquip; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(typeof finishEquip, 'function')
  handleChat(bot, ticker, 'Owner', 'stop')
  finishEquip()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot._tickerCtx.deforest, null)
  assert.deepEqual(placed, [])
  assert.equal(pack.chest, 1)
  assert.equal(pack.oak_planks, 20)
})

test('a place refusal during a safety pause leaves the safety goal active', async () => {
  const { bot } = fixture({ storage: 'none', carriedChest: true })
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  let refusePlacement
  bot.placeBlock = () => new Promise((resolve, reject) => { refusePlacement = reject })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  for (let i = 0; i < 25 && !refusePlacement; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(typeof refusePlacement, 'function')
  const ctx = bot._tickerCtx
  deforest.pause(ctx)
  const safety = { x: -5, y: 64, z: 0 }
  bot.pathfinder.setGoal(safety)
  ctx.lastGoalKey = 'flee'
  refusePlacement(new Error('placement refused'))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(ctx.deforest)
  assert.equal(bot.pathfinder.goal, safety)
  assert.equal(ctx.lastGoalKey, 'flee')
})

test('a timed-out table attempt cannot place later when equip finally resolves', async (t) => {
  const { bot, pack, placed } = fixture({ storage: 'none' })
  const { tableFor } = require('../src/behaviours/tablespot')
  pack.crafting_table = 1
  let finishEquip
  const equip = bot.equip
  bot.equip = item => new Promise(resolve => { finishEquip = () => resolve(equip(item)) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timeout = assert.rejects(tableFor(bot, {}, { local: true, active: () => true, allowDig: false }), /table-timeout/)
  assert.equal(typeof finishEquip, 'function')
  t.mock.timers.tick(15000)
  await timeout
  finishEquip()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(placed, [])
  assert.equal(pack.crafting_table, 1)
})
