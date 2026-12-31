'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createTicker, handleChat, BEHAVIOURS } = require('../src/index')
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
  const plankCell = { id: 4, metadata: null }
  const plankRow = [plankCell, plankCell, plankCell]
  const recipes = {
    4: { delta: [{ id: 1, count: -1 }, { id: 4, count: 4 }], ingredients: [{ id: 1 }], result: { id: 4, name: 'oak_planks', count: 4 } },
    3: { delta: [{ id: 4, count: -8 }, { id: 3, count: 1 }], inShape: [plankRow, [plankCell, { id: -1 }, plankCell], plankRow], result: { id: 3, count: 1 }, requiresTable: true },
    5: { delta: [{ id: 4, count: -4 }, { id: 5, count: 1 }], inShape: [[plankCell, plankCell], [plankCell, plankCell]], result: { id: 5, count: 1 } },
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
    async dig(block) {
      const name = blocks.get(String(block.position))?.name
      blocks.delete(String(block.position))
      if (name?.endsWith('_log')) pack[name] = (pack[name] || 0) + 1
    },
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
  return { bot, pack, blocks, built, outside, natural, opened, place, placed, stored: () => stored }
}

function fillPack(game, freeSlots) {
  const { bot, pack } = game
  const registry = bot.registry.itemsByName
  const stackCount = () => Object.entries(pack).reduce((n, [name, count]) =>
    n + Math.ceil(Math.max(0, count) / registry[name].stackSize), 0)
  for (let i = 0; stackCount() < 36 - freeSlots; i++) {
    const name = `filler_${i}`
    registry[name] ||= { id: 100 + i, stackSize: 64 }
    pack[name] = 64
  }
  bot.inventory.inventoryStart = 9
  bot.inventory.inventoryEnd = 45
  bot.inventory.emptySlotCount = () => 36 - stackCount()
  bot.inventory.items = () => Object.entries(pack).flatMap(([name, count]) => {
    const size = registry[name].stackSize
    return Array.from({ length: Math.ceil(Math.max(0, count) / size) },
      (_, i) => ({ name, count: Math.min(size, count - i * size) }))
  })
  let offHand = null
  Object.defineProperty(bot.inventory, 'slots', {
    configurable: true,
    get() {
      const slots = Array(46).fill(null)
      bot.inventory.items().forEach((item, index) => { slots[9 + index] = { ...item, type: registry[item.name].id } })
      slots[45] = offHand
      return slots
    },
  })
  const equip = bot.equip
  bot.equip = async (item, dest) => {
    if (dest !== 'off-hand') return equip(item)
    assert.equal(offHand, null)
    offHand = item
    pack[item.name] -= item.count
  }
  bot.unequip = async dest => {
    assert.equal(dest, 'off-hand')
    pack[offHand.name] += offHand.count
    offHand = null
  }
}

function pressureWindows(game, { refuseFirst = false } = {}) {
  const { bot, pack } = game
  bot._syncWindow = async () => {}
  const bank = {}
  const contents = new Map()
  bot.openChest = async block => {
    game.opened.push(block.position)
    if (block.position.equals(new Vec3(0, 64, 2))) {
      if (refuseFirst) throw new Error('blocked lid')
      return { inventoryStart: 1, slots: [{ type: 4, count: 64 }], close() {} }
    }
    const key = String(block.position)
    if (!contents.has(key)) contents.set(key, Array(27).fill(null))
    const slots = contents.get(key)
    const transfers = []
    return {
      inventoryStart: slots.length,
      slots,
      async deposit(type, metadata, amount) {
        const name = Object.keys(bot.registry.itemsByName).find(n => bot.registry.itemsByName[n].id === type)
        for (let i = 0; i < slots.length && amount; i++) {
          if (slots[i] && slots[i].type !== type) continue
          const moved = Math.min(amount, bot.registry.itemsByName[name].stackSize - (slots[i]?.count || 0))
          if (moved === 0) continue
          slots[i] ||= { type, name, count: 0 }
          slots[i].count += moved
          transfers.push({ name, moved })
          amount -= moved
        }
        assert.equal(amount, 0)
      },
      close() {
        for (const { name, moved } of transfers) {
          pack[name] -= moved
          bank[name] = (bank[name] || 0) + moved
          assert.ok(pack[name] >= 0)
        }
      },
    }
  }
  return bank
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

test('fleet favours different nearby columns bottom up, with solo and distant fallback', t => {
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'role', bot => bot.username === 'solo' ? 'solo' : 'member')
  t.mock.method(fleet, 'roster', () => ['0', '1', '2', '3'])
  t.mock.method(fleet, 'memberIndex', bot => Number(bot.username))
  const pick = (username, xs) => {
    const { bot, place } = fixture()
    bot.username = username
    for (const x of xs) {
      place(new Vec3(x, 64, 0), 'oak_log')
      place(new Vec3(x, 65, 0), 'oak_log')
      place(new Vec3(x, 66, 0), 'oak_leaves')
    }
    const job = deforest.prepare(bot, new Vec3(0, 64, 0), 15)
    bot.canDigBlock = () => false
    deforest.tick(bot, { deforest: job }, Date.now())
    return job.target.pos
  }
  for (const x of [1, 2, 3, 4]) assert.deepEqual(pick(String(x % 4), [2, 3, 4]), new Vec3(x, 64, 0))
  assert.equal(pick('solo', [2, 3, 4]).x, 1)
  assert.equal(pick('0', [12]).x, 1)
})

test('a higher fleet peer at the trunk delays only the pillar, once per log', t => {
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'role', () => 'member')
  t.mock.method(fleet, 'roster', () => ['IdkBot2', 'IdkBot3'])
  const { bot } = fixture({ logs: 9 })
  const job = deforest.prepare(bot, new Vec3(0, 64, 0), 8)
  const ctx = { deforest: job }
  job.target = job.logs.find(t => t.pos.y === 71)
  job.logs = [job.target]
  job.target.rung = 'd'
  bot.canDigBlock = () => false
  bot.players.IdkBot3 = { entity: { position: new Vec3(2, 68, 0) } }
  const now = Date.now()
  deforest.tick(bot, ctx, now)
  deforest.tick(bot, ctx, now + 19000)
  assert.ok(!job.reachAt)
  assert.ok(!bot.pathfinder.goal)
  deforest.tick(bot, ctx, now + 21000)
  assert.equal(job.reachAt, job.target.pos)
})

for (const state of ['still', 'walking', 'moving', 'pending', 'missed']) test('next cut after log pickup: ' + state, async () => {
  const { bot, pack } = fixture()
  const job = deforest.prepare(bot, new Vec3(0, 64, 0), 8)
  const ctx = { deforest: job }
  deforest.tick(bot, ctx, Date.now())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(job.cut, 1)
  if (state === 'walking') bot.pathfinder.goal = {}
  if (state === 'moving') bot.pathfinder.isMoving = () => true
  if (state === 'pending' || state === 'missed') pack.oak_log--
  deforest.tick(bot, ctx, job.pickup.until - (state === 'missed' ? 0 : 1))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(job.cut, state === 'still' ? 2 : 1)
  assert.equal(job.batch, state === 'pending' || state === 'missed' ? 0 : 1)
  assert.equal(job.missed, state === 'missed' ? 1 : 0)
})

for (const outcome of ['timeout', 'gone']) test('bounded no-edit pickup between cuts: ' + outcome, async () => {
  const { bot } = fixture({ logs: 9 })
  const job = deforest.prepare(bot, new Vec3(0, 64, 0), 8)
  const ctx = { deforest: job }
  const now = Date.now()
  deforest.tick(bot, ctx, now)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(job.cut, 1)
  const item = (id, x, name) => ({ id, position: new Vec3(x, 64, 0), getDroppedItem: () => ({ name }) })
  bot.entities = [item(1, 1, 'diamond'), item(2, 5, 'stick'), item(3, 3, 'oak_sapling')]
  deforest.tick(bot, ctx, now + 2000)
  assert.equal(ctx.lastGoalKey, 'deforest:item:3:3,64,0')
  assert.equal(bot.pathfinder.goal.tidyWalk, true)
  if (outcome === 'gone') {
    bot.entities.pop()
    deforest.tick(bot, ctx, now + 3000)
  } else {
    bot.entities[2].position.x = 4
    deforest.tick(bot, ctx, now + 4000)
    assert.equal(bot.pathfinder.goal.x, 4)
    ctx.lastPathStatus = 'noPath'
    deforest.tick(bot, ctx, now + 6000)
    assert.equal(bot.pathfinder.goal.x, 3)
    assert.equal(bot.pathfinder.goal.tidyWalk, true)
    deforest.tick(bot, ctx, now + 11000)
    assert.ok(!job.itemTried?.has(3))
    deforest.tick(bot, ctx, now + 12000)
  }
  assert.equal(bot.pathfinder.goal, null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(job.cut, 2)
})

for (const radius of [16, 64]) {
  test(`deforest ${radius} tracks dense tall crowns through bare branch interiors across chunks`, async () => {
    const { bot, place, natural, outside } = fixture({ logs: 2 })
    const inventory = [...natural, ...outside]
    for (const z of [4, 6]) {
      for (let y = 64; y <= 98; y++) inventory.push(new Vec3(12, y, z))
      place(new Vec3(12, 99, z), 'oak_leaves')
      for (let x = 13; x <= 16; x++) inventory.push(new Vec3(x, 98, z))
      place(new Vec3(16, 99, z), 'oak_leaves')
    }
    for (const p of inventory) place(p, 'oak_log')
    const bare = new Vec3(12, 95, 3)
    place(bare, 'oak_log')
    const find = bot.findBlocks
    bot.findBlocks = opts => find(opts).filter(p => !opts.point || p.distanceTo(opts.point) <= opts.maxDistance)
    const ticker = createTicker({ bot, brain: {} })
    handleChat(bot, ticker, 'Owner', `deforest ${radius}`)
    const ctx = bot._tickerCtx
    const job = ctx.deforest
    const coords = inventory.map(p => p.toArray().join(','))
    if (radius === 16) assert.deepEqual([...job.members].sort(), coords.sort())
    else {
      // A confirmed climbing plank beneath the bare span must not taint
      // the branch as a player beam when the next survey tile loads.
      const pos = new Vec3(14, 97, 4)
      bot.registry.blocksByName.oak_planks = { name: 'oak_planks', id: 4 }
      place(pos, 'oak_planks')
      const id = pos.toArray().join(',')
      ctx.placedByBot = new Set([id])
      ctx.placedNames = new Map([[id, 'oak_planks']])
      job.supports = new Map([[id, { pos, name: 'oak_planks' }]])
    }
    for (let i = 0; i < 1200 && ctx.deforest; i++) {
      deforest.tick(bot, ctx, Date.now() + i * 3000)
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(ctx.deforest, null)
    assert.deepEqual([...job.members].sort(), coords.sort())
    assert.deepEqual(inventory.filter(p => bot.blockAt(p).name === 'oak_log'), [])
    assert.equal(bot.blockAt(bare).name, 'oak_log')
    assert.match(bot.chats.at(-1), /done.*cut 82,/)
  })
}

test('a known crown tip stays deferred after its branch and leaves are gone', async t => {
  const game = fixture({ logs: 4 })
  const { bot, place } = game
  const tip = new Vec3(6, 68, 0)
  for (let x = 2; x <= tip.x; x++) place(new Vec3(x, 68, 0), 'oak_log')
  place(tip.offset(0, 1, 0), 'oak_leaves')
  mover(game, { moves: false })
  bot.canDigBlock = block => !block.position.equals(tip)
  const lines = []
  t.mock.method(console, 'log', line => lines.push(String(line)))
  await drive(game)
  assert.equal(bot.blockAt(tip).name, 'oak_log')
  assert.equal(bot.blockAt(tip.offset(0, 1, 0)).name, 'air')
  assert.match(bot.chats.at(-1), /partly complete.*cut 8,.*1 logs left/)
  assert.ok(lines.some(line => /deforest end .*left=1 .*at 6,68,0$/.test(line)))
})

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

test('deforest 64 surveys unloaded chunks and cuts distant corners inside the original square', async () => {
  const { bot, place } = fixture({ logs: 0 })
  const tree = (x, y, z) => {
    const root = new Vec3(x, y, z)
    place(root, 'oak_log')
    place(root.offset(0, 1, 0), 'oak_log')
    place(root.offset(0, 2, 0), 'oak_leaves')
    return root
  }
  const lowerCorner = tree(-64, 52, -64)
  const upperCorner = tree(64, 95, 64)
  const outside = tree(65, 64, 64)
  const high = tree(48, 97, 60)
  const originalBlockAt = bot.blockAt
  const originalFindBlocks = bot.findBlocks
  // Both bodies search only loaded chunks and filter by Euclidean distance.
  bot.blockAt = p => bot.entity.position.xzDistanceTo(p) <= 42 ? originalBlockAt(p) : null
  bot.findBlocks = options => originalFindBlocks(options).filter(p =>
    bot.blockAt(p) && p.distanceTo(options.point) <= options.maxDistance).slice(0, options.count)
  const paths = []
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (!goal) return
    paths.push(goal)
    bot.entity.position = new Vec3(goal.x, goal.y ?? 64, goal.z)
  }
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  handleChat(bot, ticker, 'Owner', 'help deforest')
  assert.match(bot.chats.at(-1), /1–64/)
  for (const radius of [0, 65, -1]) {
    handleChat(bot, ticker, 'Owner', `deforest ${radius}`)
    assert.match(bot.chats.at(-1), /radius 1–64/)
    assert.ok(!bot._tickerCtx.deforest)
  }
  handleChat(bot, ticker, 'Owner', 'deforest 64')
  const ctx = bot._tickerCtx
  assert.ok(ctx.deforest)
  assert.match(bot.chats.at(-1), /129x129 square around 0,0/)
  bot.players.Owner.entity.position = new Vec3(200, 64, 200)
  for (let i = 0; i < 250 && ctx.deforest; i++) {
    assert.equal((await ticker.tick()).decision.action, 'deforest')
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  assert.ok(paths.some(goal => goal.constructor.name === 'GoalNearXZ'))
  for (const p of [lowerCorner, upperCorner]) {
    assert.equal(originalBlockAt(p).name, 'air')
    assert.equal(originalBlockAt(p.offset(0, 1, 0)).name, 'air')
  }
  for (const p of [outside, high]) assert.equal(originalBlockAt(p).name, 'oak_log')
  assert.match(bot.chats.at(-1), /done.*cut 6, stored 24 planks/)
})

test('a large deforest order reports chunks it cannot approach', () => {
  const { bot } = fixture()
  bot.blockAt = () => null
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 17')
  const ctx = bot._tickerCtx
  assert.ok(ctx.deforest)
  for (let i = 0; i < 40 && ctx.deforest; i++) deforest.tick(bot, ctx, i * 21000)
  assert.equal(ctx.deforest, null)
  assert.match(bot.chats.at(-1), /partly complete.*16 chunks not surveyed/)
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

test('an initially full pack banks starting stock and resumes the original clearing', async () => {
  const game = fixture()
  fillPack(game, 0)
  const bank = pressureWindows(game)
  await complete(game.bot)
  assert.ok(bank.filler_0 > 0)
  assert.equal(bank.oak_log, 5)
  assert.equal(bank.oak_planks, 20)
  assert.match(game.bot.chats.at(-1), /done.*cut 2, stored 8 planks/)
  assert.ok(game.natural.every(p => game.bot.blockAt(p).name === 'air'))
})

test('a full pack before log conversion banks other stacks and keeps the harvest', async () => {
  const game = fixture()
  fillPack(game, 2)
  const bank = pressureWindows(game, { refuseFirst: true })
  const dig = game.bot.dig
  let filled = false
  game.bot.dig = async block => {
    await dig(block)
    if (!filled) {
      fillPack(game, 0)
      filled = true
    }
  }
  await complete(game.bot)
  assert.ok(bank.filler_0 > 0)
  assert.equal(bank.oak_log, undefined)
  assert.equal(bank.oak_planks, 8)
  assert.equal(game.pack.oak_log, 5)
  assert.equal(game.pack.oak_planks, 12)
  assert.match(game.bot.chats.at(-1), /done.*cut 2, stored 8 planks/)
})

test('provisions storage with a carried chest when the only other chest is full', async () => {
  const game = fixture({ storage: 'full', carriedChest: true })
  fillPack(game, 0)
  const bank = pressureWindows(game)
  await complete(game.bot)
  assert.deepEqual(game.placed, ['chest'])
  assert.ok(bank.filler_0 > 0)
  assert.match(game.bot.chats.at(-1), /done.*cut 2, stored 8 planks/)
})

test('makes and fills a chest from starting logs on a full pack using an empty off-hand', async () => {
  const game = fixture({ storage: 'none', logs: 3 })
  game.pack.oak_planks = 0
  fillPack(game, 0)
  const bank = pressureWindows(game)
  await complete(game.bot)
  assert.deepEqual(game.placed, ['crafting_table', 'chest'])
  assert.equal(game.bot.inventory.slots[45], null)
  assert.ok(bank.filler_0 > 0)
  assert.equal(bank.oak_planks, 12)
  assert.match(game.bot.chats.at(-1), /done.*cut 3, stored 12 planks, used 12 planks for storage/)
})

test('one free slot is enough to stage a table and chest from logs', async () => {
  const game = fixture({ storage: 'none', logs: 3 })
  game.pack.oak_planks = 0
  fillPack(game, 1)
  pressureWindows(game)
  const equip = game.bot.equip
  game.bot.equip = (item, destination) => {
    assert.notEqual(destination, 'off-hand')
    return equip(item, destination)
  }
  await complete(game.bot)
  assert.deepEqual(game.placed, ['crafting_table', 'chest'])
  assert.match(game.bot.chats.at(-1), /done.*cut 3, stored 12 planks/)
})

test('the full pack can temporarily buffer surplus wood and keep the working axe', async () => {
  const game = fixture({ storage: 'none', logs: 3 })
  const startingLogs = 35 * 64
  game.pack.oak_log = startingLogs
  game.pack.oak_planks = 0
  game.bot.registry.itemsByName.iron_axe = { id: 7, stackSize: 1 }
  game.pack.iron_axe = 1
  fillPack(game, 0)
  const bank = pressureWindows(game)
  await complete(game.bot)
  assert.deepEqual(game.placed, ['crafting_table', 'chest'])
  assert.equal(game.bot.inventory.slots[45], null)
  assert.equal(game.pack.iron_axe, 1)
  assert.equal(game.pack.oak_log + bank.oak_log, startingLogs - 3)
  assert.equal(bank.oak_planks, 12)
  assert.match(game.bot.chats.at(-1), /done.*cut 3, stored 12 planks/)
})

test('returns a refused deposit cursor before closing and retries with another chest', async () => {
  const game = fixture()
  const { bot, pack } = game
  fillPack(game, 0)
  const bank = pressureWindows(game)
  const open = bot.openChest
  const sync = bot._syncWindow
  let returned = 0
  let syncedAfterReturn = false
  bot._syncWindow = async inventory => {
    if (returned) syncedAfterReturn = true
    return sync(inventory)
  }
  bot.openChest = async block => {
    if (!block.position.equals(new Vec3(0, 64, 2))) return open(block)
    const window = {
      slots: [null, ...bot.inventory.items()],
      inventoryStart: 1,
      inventoryEnd: 37,
      selectedItem: null,
      async deposit(type) {
        const src = window.slots.findIndex((item, i) => i >= 1 && bot.registry.itemsByName[item.name].id === type)
        window.selectedItem = window.slots[src]
        window.slots[src] = null
        pack[window.selectedItem.name] -= window.selectedItem.count
        throw new Error('server refused the chest click')
      },
      close() { assert.equal(window.selectedItem, null) },
    }
    bot.clickWindow = async slot => {
      assert.ok(slot >= 1 && !window.slots[slot])
      pack[window.selectedItem.name] += window.selectedItem.count
      window.slots[slot] = window.selectedItem
      window.selectedItem = null
      returned++
    }
    return window
  }
  await complete(bot)
  assert.equal(returned, 3) // the refusing chest is retried twice before the next one
  assert.equal(syncedAfterReturn, true)
  assert.equal(bank.oak_log, 5)
  assert.match(bot.chats.at(-1), /done.*cut 2, stored 8 planks/)
})

function tosser(game) {
  const tossed = {}
  game.bot.toss = async (type, metadata, amount) => {
    const name = Object.keys(game.bot.registry.itemsByName).find(n => game.bot.registry.itemsByName[n].id === type)
    game.pack[name] -= amount
    tossed[name] = (tossed[name] || 0) + amount
  }
  return tossed
}

test('full pack, no planks, no table: stop before creating drops and keep owner stacks', async () => {
  const game = fixture({ storage: 'none', emptyPack: true })
  fillPack(game, 0)
  const tossed = tosser(game)
  const before = { ...game.pack }
  await complete(game.bot)
  assert.equal(game.bot.inventory.slots[45], null)
  assert.ok(game.natural.every(p => game.bot.blockAt(p).name === 'oak_log'))
  assert.deepEqual(tossed, {})
  assert.deepEqual(game.pack, before)
  assert.match(game.bot.chats.at(-1), /^deforest partly complete — cut 0, .*inventory full.*2 logs left/)
})

test('stop while opening a full-pack storage window prevents its late deposit', async () => {
  const game = fixture({ storage: 'full' })
  const { bot, pack } = game
  fillPack(game, 0)
  const before = { ...pack }
  let open
  let deposited = false
  bot.openChest = () => new Promise(resolve => { open = resolve })
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  deforest.tick(bot, bot._tickerCtx, Date.now())
  assert.equal(typeof open, 'function')
  handleChat(bot, ticker, 'Owner', 'stop')
  open({ slots: [null], inventoryStart: 1, deposit() { deposited = true }, close() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot._tickerCtx.deforest, null)
  assert.equal(deposited, false)
  assert.deepEqual(pack, before)
})

test('a bring order waits for deforest to return a picked-up stack and close its window', async t => {
  const game = fixture({ storage: 'full' })
  const { bot, pack } = game
  fillPack(game, 0)
  const before = { ...pack }
  let settleTransfer
  let closed = false
  const window = {
    slots: [null, ...bot.inventory.items()], inventoryStart: 1, inventoryEnd: 37,
    deposit(type) {
      const src = window.slots.findIndex((item, i) => i >= 1 && item && bot.registry.itemsByName[item.name].id === type)
      window.selectedItem = window.slots[src]
      window.slots[src] = null
      pack[window.selectedItem.name] -= window.selectedItem.count
      return new Promise((resolve, reject) => { settleTransfer = () => reject(new Error('refused deposit')) })
    },
    close() {
      assert.equal(window.selectedItem, null)
      bot.currentWindow = null
      closed = true
    },
  }
  bot.openChest = async () => { bot.currentWindow = window; return window }
  bot._syncWindow = async () => {}
  bot.clickWindow = async (slot, button, mode, expected) => {
    assert.equal(expected, bot.currentWindow)
    assert.ok(slot >= window.inventoryStart && slot < window.inventoryEnd && !window.slots[slot])
    pack[window.selectedItem.name] += window.selectedItem.count
    window.slots[slot] = window.selectedItem
    window.selectedItem = null
  }
  const bring = t.mock.method(BEHAVIOURS, 'bring', async () => {
    assert.equal(bot.currentWindow, null)
    bot.currentWindow = { title: 'order chest' }
  })
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'idle', source: 'stub' }) } })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  assert.equal((await ticker.tick()).decision.action, 'deforest')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof settleTransfer, 'function')
  assert.ok(window.selectedItem?.count > 0)
  handleChat(bot, ticker, 'Owner', 'bring me food')
  assert.equal((await ticker.tick()).decision.source, 'bank-window')
  assert.equal(bring.mock.callCount(), 0)
  assert.equal(bot._tickerCtx.deforest, null)
  settleTransfer()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, true)
  assert.deepEqual(pack, before)
  assert.equal((await ticker.tick()).decision.action, 'bring')
  assert.equal(bring.mock.callCount(), 1)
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
  assert.match(bot.chats.at(-1), /^deforest done — cut 2/)
})

test('bounds replacement chests when freshly placed chests cannot be opened', async () => {
  const { bot, pack, placed } = fixture({ storage: 'none', carriedChest: true })
  pack.chest = 3
  bot.openChest = async () => { throw new Error('blocked lid') }
  await complete(bot)
  assert.deepEqual(placed, ['chest', 'chest'])
  assert.equal(pack.chest, 1)
  assert.equal(pack.oak_planks, 20)
  assert.match(bot.chats.at(-1), /^deforest done — cut 2/)
})

test('full slots still allow stacking harvest without tossing wood', async () => {
  const game = fixture({ storage: 'none' })
  game.pack.oak_log = 20
  game.bot.recipesFor = () => []
  game.bot.recipesAll = () => []
  fillPack(game, 0)
  const tossed = tosser(game)
  await complete(game.bot)
  assert.ok(game.natural.every(p => game.bot.blockAt(p).name === 'air'))
  assert.deepEqual(tossed, {})
  assert.equal(game.pack.oak_log, 22)
  assert.equal(game.pack.oak_planks, 12)
})

test('a chest that breaks mid-deposit is retried, then the next chest takes the harvest', async () => {
  const { bot, stored } = fixture()
  const openChest = bot.openChest
  let broken = 0
  bot.openChest = async block => {
    if (block.position.equals(new Vec3(0, 64, 2))) { broken++; throw new Error('chest gone') }
    return openChest(block)
  }
  await complete(bot)
  assert.equal(broken, 3)
  assert.equal(stored(), 8)
  assert.match(bot.chats.at(-1), /^deforest done — cut 2, stored 8 planks/)
})

test('deforest is accepted with the speaker out of sight, during a dig, and on an unloaded square', () => {
  const { bot } = fixture()
  const ticker = createTicker({ bot, brain: {} })
  delete bot.players.Owner
  bot._tickerCtx.deforestFlight = 'dig'
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  assert.ok(bot._tickerCtx.deforest)
  assert.match(bot.chats.at(-1), /square around my spot 0,0/)
  bot.blockAt = () => null
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  assert.ok(bot._tickerCtx.deforest.survey.length > 0)
  assert.ok(bot.chats.every(l => !/can't|cannot|failed|no room|no safe|busy/.test(l)), bot.chats.join('\n'))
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

// h0lo.68: fake-time driver and movement model for the reach ladder.
async function drive(game, { ticks = 600, step = 3000 } = {}) {
  const { bot } = game
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  assert.ok(ctx.deforest)
  let now = Date.now()
  for (let i = 0; i < ticks && ctx.deforest; i++) {
    deforest.tick(bot, ctx, now += step)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  for (const line of bot.chats) assert.doesNotMatch(line, /can't|cannot|failed|unreachable/i)
  return ctx
}

// Teleports to a goal unless it is above the ground and no carried item is
// in the scaffold set (no pillar material), or moving is off altogether.
function mover(game, { moves = true } = {}) {
  const { bot, pack } = game
  bot.pathfinder.movements = { scafoldingBlocks: [] }
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (!goal || !moves) return
    const y = goal.y ?? 64
    const ids = this.movements.scafoldingBlocks
    const kit = Object.entries(pack).some(([name, n]) => n > 0 && ids.includes(bot.registry.itemsByName[name]?.id))
    if (y > 65 && !kit) return
    bot.entity.position = new Vec3(goal.x, y, goal.z)
  }
}

const reach = bot => b => bot.entity.position.offset(0, 1.6, 0).distanceTo(b.position.offset(0.5, 0.5, 0.5)) <= 4.5

test('cleans the first reachable crown before walking to the second trunk', async () => {
  const game = fixture()
  const { bot, place } = game
  mover(game)
  bot.canDigBlock = reach(bot)
  const side = new Vec3(3, 66, 0)
  const decor = new Vec3(2, 66, 0)
  const next = new Vec3(-7, 64, 0)
  place(side, 'oak_leaves')
  place(decor, 'oak_leaves')
  bot.blockAt(decor).getProperties = () => ({ persistent: true })
  place(next, 'oak_log')
  place(next.offset(0, 1, 0), 'oak_log')
  place(next.offset(0, 2, 0), 'oak_leaves')
  const actions = []
  const dig = bot.dig
  bot.dig = async b => {
    actions.push(String(b.position))
    await dig(b)
  }
  await drive(game)
  assert.ok(actions.includes(String(side)))
  assert.ok(actions.indexOf(String(side)) < actions.indexOf(String(next)))
  assert.equal(bot.blockAt(decor).name, 'oak_leaves')
  assert.equal(bot.blockAt(next.offset(0, 2, 0)).name, 'air')
})

test('a dense crown spends at most six digs before the next tree', async () => {
  const game = fixture()
  const { bot, place } = game
  mover(game)
  bot.canDigBlock = reach(bot)
  for (let x = 0; x <= 2; x++) for (let z = -1; z <= 1; z++) place(new Vec3(x, 66, z), 'oak_leaves')
  const next = new Vec3(-7, 64, 0)
  place(next, 'oak_log')
  place(next.offset(0, 1, 0), 'oak_log')
  place(next.offset(0, 2, 0), 'oak_leaves')
  const dig = bot.dig
  let leaves = 0
  let beforeNext
  bot.dig = async b => {
    if (b.position.equals(next)) beforeNext = leaves
    if (b.name === 'oak_leaves') leaves++
    await dig(b)
  }
  await drive(game, { step: 500 })
  assert.equal(beforeNext, 6)
})

test('a 9-high trunk with no dirt or stone is cut to the top by pillaring with harvested planks', async () => {
  const game = fixture({ logs: 9, emptyPack: true })
  const { bot, natural } = game
  mover(game)
  bot.canDigBlock = reach(bot)
  await drive(game)
  for (const p of natural) assert.equal(bot.blockAt(p).name, 'air', `log ${p}`)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [])
  assert.match(bot.chats.at(-1), /done.*cut 9/)
})

test('fancy oak branch logs with no log above or below are cut too', async () => {
  const game = fixture({ logs: 4 })
  const { bot, place } = game
  mover(game)
  const branches = [new Vec3(2, 67, 1), new Vec3(3, 68, 2), new Vec3(0, 67, -1)]
  for (const p of branches) place(p, 'oak_log')
  for (const p of [new Vec3(3, 67, 1), new Vec3(4, 68, 2), new Vec3(-1, 67, -1)]) place(p, 'oak_leaves')
  await drive(game)
  for (const p of [...game.natural, ...branches]) assert.equal(bot.blockAt(p).name, 'air', `log ${p}`)
  assert.equal(bot.blockAt(game.built).name, 'oak_log')
})

test('a 2x2 jungle trunk is cut completely', async () => {
  const game = fixture({ logs: 0 })
  const { bot, place } = game
  mover(game)
  const logs = []
  for (const [x, z] of [[1, 0], [2, 0], [1, 1], [2, 1]]) {
    for (let y = 64; y < 70; y++) { logs.push(new Vec3(x, y, z)); place(logs.at(-1), 'oak_log') }
    place(new Vec3(x, 70, z), 'oak_leaves')
  }
  await drive(game)
  for (const p of logs) assert.equal(bot.blockAt(p).name, 'air', `log ${p}`)
  assert.match(bot.chats.at(-1), /done.*cut 24/)
})

test('a log under the feet in a walled pit is cut after a sidestep', async () => {
  const game = fixture({ logs: 3 })
  const { bot, place } = game
  mover(game)
  bot.entity.position = new Vec3(0, 65, 0)
  bot.registry.blocksByName.dirt = { name: 'dirt', id: 9 }
  for (const p of [new Vec3(0, 64, 0), new Vec3(-1, 65, 0), new Vec3(0, 65, 1), new Vec3(0, 65, -1)]) place(p, 'dirt')
  const lines = []
  const log = console.log
  console.log = line => { lines.push(String(line)); log(line) }
  try { await drive(game) } finally { console.log = log }
  assert.ok(lines.some(l => /deforest log 1 64 0 rung=a result=below-feet/.test(l)), lines.join('\n'))
  for (const p of game.natural) assert.equal(bot.blockAt(p).name, 'air', `log ${p}`)
})

test('a log reachable only through leaves is cut after the leaves', async () => {
  const game = fixture({ logs: 2 })
  const { bot, place } = game
  mover(game, { moves: false })
  const leaf = new Vec3(0, 65, 0)
  place(leaf, 'oak_leaves')
  bot.canDigBlock = b => !(b.position.equals(game.natural[1]) && bot.blockAt(leaf).name === 'oak_leaves')
  await drive(game)
  for (const p of game.natural) assert.equal(bot.blockAt(p).name, 'air', `log ${p}`)
  assert.match(bot.chats.at(-1), /done.*cut 2/)
})

test('a sealed log ends the job within the pass bound and the log line says where', async (t) => {
  const game = fixture({ logs: 2 })
  const { bot } = game
  mover(game, { moves: false })
  bot.canDigBlock = b => !b.name.endsWith('_log')
  const lines = []
  t.mock.method(console, 'log', line => lines.push(String(line)))
  await drive(game)
  assert.match(bot.chats.at(-1), /partly complete.*2 logs left/)
  assert.ok(lines.some(l => /^deforest end .*left=2 .*at 1,64,0 1,65,0/.test(l)), lines.join('\n'))
  assert.ok(lines.some(l => /deforest log 1 64 0 rung=e result=deferred/.test(l)))
  assert.equal(game.pack.oak_planks, 12) // no harvest, the starting planks stay
})

test('a dig the server keeps refusing climbs the ladder and defers instead of stalling', async () => {
  const game = fixture({ logs: 2 })
  const { bot } = game
  mover(game)
  const dig = bot.dig
  bot.dig = async block => { if (!block.name.endsWith('_log')) return dig(block); throw new Error('refused') }
  await drive(game)
  assert.match(bot.chats.at(-1), /partly complete.*2 logs left/)
})

test('a log standing on the ground beside a crown is not taken for a branch', async () => {
  const game = fixture({ logs: 3 })
  const { bot, place } = game
  mover(game)
  const wall = new Vec3(2, 64, 1)
  place(wall, 'oak_log')
  place(new Vec3(3, 65, 1), 'oak_leaves')
  await drive(game)
  assert.equal(bot.blockAt(wall).name, 'oak_log')
  for (const p of game.natural) assert.equal(bot.blockAt(p).name, 'air')
})

test('a player log beam over air beside a crown is never cut', async () => {
  const game = fixture({ logs: 4 })
  const { bot, place } = game
  mover(game)
  bot.registry.blocksByName.oak_planks = { name: 'oak_planks', id: 4 }
  const beam = [2, 3, 4, 5, 6].map(x => new Vec3(x, 67, 0))
  for (const p of beam) { place(p, 'oak_log'); place(p.offset(0, 1, 0), 'oak_leaves') }
  place(new Vec3(2, 67, 1), 'oak_planks')
  await drive(game)
  for (const p of beam) assert.equal(bot.blockAt(p).name, 'oak_log', `beam ${p}`)
  for (const p of game.natural) assert.equal(bot.blockAt(p).name, 'air')
})

test('a partial clearing banks the pillar plank reserve before the end line', async () => {
  const game = fixture({ logs: 3 })
  const { bot, natural } = game
  mover(game)
  bot.canDigBlock = b => !b.position.equals(natural[2])
  await drive(game)
  assert.match(bot.chats.at(-1), /partly complete.*cut 2, stored 8 planks.*1 logs left/)
})

// A real inventory-backed tower. The movement engine emits its placement
// acknowledgement after setGoal, then gravity follows every successful dig.
function climbingMover(game, material, abandon = false) {
  const { bot, pack, place } = game
  const events = new (require('node:events').EventEmitter)()
  for (const method of ['on', 'emit', 'once', 'removeListener']) bot[method] = events[method].bind(events)
  bot.players.Owner.entity.position = new Vec3(-1, 64, 0)
  bot.registry.blocksByName[material] = { name: material, id: 8 }
  bot.registry.itemsByName[material] ||= { id: 8 }
  pack[material] = 32
  bot.pathfinder.movements = { scafoldingBlocks: material === 'dirt' ? [8] : [] }
  const tower = []
  const removed = []
  bot.canDigBlock = b => !(abandon && b.name === 'oak_log' && b.position.y > 69) && reach(bot)(b)
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (!goal || goal.y < 69 || !this.movements.scafoldingBlocks.includes(bot.registry.itemsByName[material].id)) return
    queueMicrotask(() => {
      while (bot.entity.position.y < goal.y - 3 && pack[material]) {
        const pos = bot.entity.position.floored()
        const old = bot.blockAt(pos)
        assert.equal(old.name, 'air')
        place(pos, material)
        pack[material]--
        tower.push(pos)
        bot.entity.position = pos.offset(0.5, 1, 0.5)
        bot.emit('blockUpdate', old, bot.blockAt(pos))
        // The last placement can arrive after the next cut clears the goal.
        bot._tickerCtx.lastGoalKey = ''
        bot.emit('blockPlaced', old, bot.blockAt(pos))
      }
    })
  }
  const dig = bot.dig
  bot.dig = async b => {
    await dig(b)
    if (b.name !== material) return
    removed.push(b.position)
    assert.equal(b.position.y, bot.entity.position.y - 1)
    assert.equal(bot.blockAt(b.position.offset(0, -1, 0)).boundingBox, 'block')
    bot.entity.position = b.position.offset(0.5, 0, 0.5)
    bot.emit('blockUpdate', b, bot.blockAt(b.position))
  }
  return { tower, removed }
}

for (const abandon of [false, true]) {
  test('confirmed tower descends one cell at a time after ' + (abandon ? 'abandonment' : 'cutting'), async () => {
    const game = fixture({ logs: 9 })
    const { bot } = game
    const { tower, removed } = climbingMover(game, abandon ? 'dirt' : 'oak_planks', abandon)
    await drive(game)
    assert.ok(tower.length >= 3)
    assert.equal(removed.length, tower.length)
    for (const p of tower) assert.equal(bot.blockAt(p).name, 'air')
    assert.equal(bot.entity.position.y, 64)
    assert.match(bot.chats.at(-1), abandon ? /partly complete/ : /done.*cut 9/)
  })
}

test('pause retains placements, player replacements and occupied supports survive, stop releases tracking', async () => {
  const game = fixture({ logs: 9 })
  const { bot, place } = game
  const { tower, removed } = climbingMover(game, 'dirt')
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  const job = ctx.deforest
  let now = Date.now()
  for (let i = 0; i < 80 && !tower.length; i++) {
    deforest.tick(bot, ctx, now += 3000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(tower.length >= 3)
  deforest.pause(ctx)
  assert.equal(job.supports.size, tower.length)
  const base = tower[0]
  bot.emit('blockUpdate', bot.blockAt(base), { name: 'air', position: base })
  place(base, 'dirt')
  assert.equal(job.supports.size, tower.length - 1)
  const nearby = base.offset(1, 0, 1)
  place(nearby, 'dirt')
  bot.emit('blockUpdate', { name: 'air', position: nearby }, bot.blockAt(nearby))
  bot.players.Owner.entity.position = bot.entity.position
  for (let i = 0; i < 10; i++) {
    deforest.tick(bot, ctx, now += 3000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(removed.length, 0)
  bot.players.Owner.entity.position = new Vec3(-1, 64, 0)
  deforest.tick(bot, ctx, now += 3000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(removed.length, 1)
  deforest.cancel(bot, ctx)
  deforest.tick(bot, ctx, now += 3000)
  assert.equal(removed.length, 1)
  assert.equal(bot.blockAt(base).name, 'dirt')
  assert.equal(bot.blockAt(nearby).name, 'dirt')
})

test('stop while aiming at a support prevents the dig from starting', async () => {
  const game = fixture({ logs: 9 })
  const { bot } = game
  const { tower, removed } = climbingMover(game, 'dirt')
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  bot.lookAt = async () => deforest.cancel(bot, ctx)
  for (let i = 0; i < 80 && ctx.deforest; i++) {
    deforest.tick(bot, ctx, Date.now() + i * 3000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  assert.ok(tower.length)
  assert.equal(removed.length, 0)
})

test('three refused support digs retire the column and report unfinished cleanup', async () => {
  const game = fixture({ logs: 7 })
  const { bot } = game
  const { tower } = climbingMover(game, 'dirt')
  const dig = bot.dig
  let refused = 0
  bot.dig = async b => {
    if (b.name !== 'dirt') return dig(b)
    refused++
    throw new Error('refused')
  }
  await drive(game)
  assert.ok(tower.length)
  assert.equal(refused, 3)
  assert.match(bot.chats.at(-1), /partly complete.*supports? left/)
})

test('one continuous tower across the batch threshold, no second climb for high leaves', async () => {
  const game = fixture({ logs: 15 })
  const { bot } = game
  const { tower, removed } = climbingMover(game, 'dirt')
  const side = new Vec3(-1, 76, 0)
  game.place(side, 'oak_leaves')
  const dig = bot.dig
  let landing
  bot.dig = async b => {
    const feet = bot.entity.position
    await dig(b)
    if (b.name !== 'dirt') return
    landing = bot.entity.position
    bot.entity.position = feet
    bot.entity.onGround = false
  }
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  for (let i = 0; i < 250 && ctx.deforest; i++) {
    const settling = landing
    deforest.tick(bot, ctx, Date.now() + i * 3000)
    await new Promise(resolve => setImmediate(resolve))
    if (settling) {
      bot.entity.position = settling
      bot.entity.onGround = true
      landing = null
    }
  }
  assert.equal(ctx.deforest, null)
  assert.ok(tower.length >= 8)
  assert.equal(new Set(tower.map(String)).size, tower.length)
  assert.deepEqual(removed, tower.slice().reverse())
  assert.equal(bot.blockAt(side).name, 'air')
  assert.equal(bot.blockAt(new Vec3(1, 79, 0)).name, 'oak_leaves')
  assert.match(bot.chats.at(-1), /1 wild leaf left at sweep/)
  assert.match(bot.chats.at(-1), /done.*cut 15/)
})

test('replacement and stop release scaffold settings and retain only unchanged in-area placements', async () => {
  const game = fixture({ logs: 9 })
  const { bot } = game
  const { tower, removed } = climbingMover(game, 'oak_planks')
  const ticker = createTicker({ bot, brain: {} })
  const order = () => handleChat(bot, ticker, 'Owner', 'deforest 8')
  order()
  const ctx = bot._tickerCtx
  const first = ctx.deforest
  let now = Date.now()
  for (let i = 0; i < 80 && !tower.length; i++) {
    deforest.tick(bot, ctx, now += 3000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(tower.length >= 3)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [4])
  order()
  assert.notEqual(ctx.deforest, first)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [])
  assert.equal(first.reachAt, null)
  assert.equal(ctx.deforest.supports.size, tower.length)
  handleChat(bot, ticker, 'Owner', 'stop')
  assert.equal(ctx.deforest, null)
  assert.equal(removed.length, 0)
  const base = tower[0]
  bot.emit('blockUpdate', bot.blockAt(base), { name: 'air', position: base })
  bot.emit('blockUpdate', { name: 'air', position: base }, bot.blockAt(base))
  order()
  assert.equal(ctx.deforest.supports.size, tower.length - 1)
  for (let i = 0; i < 100 && ctx.deforest; i++) {
    deforest.tick(bot, ctx, now += 3000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  assert.equal(bot.blockAt(base).name, 'oak_planks')
  assert.ok(removed.length >= 2)
  assert.ok(!removed.some(p => p.equals(base)))
})

test('older bridge reports unverified cleanup instead of adopting nearby dirt', async () => {
  const game = fixture({ logs: 9 })
  const { bot } = game
  bot.supportsNativePlacement = false
  const { tower, removed } = climbingMover(game, 'dirt')
  const emit = bot.emit
  bot.emit = (event, ...args) => event !== 'blockPlaced' && emit(event, ...args)
  await drive(game)
  assert.ok(tower.length)
  assert.equal(removed.length, 0)
  assert.match(bot.chats.at(-1), /partly complete.*old bridge: support cleanup unverified/)
})

test('a detached floating tip needs two natural matching side leaves and no build contact', async () => {
  const game = fixture()
  const { bot, place } = game
  const tips = [-6, -3, 0, 3].map(x => new Vec3(x, 69, 5))
  for (const p of tips) {
    place(p, 'oak_log')
    for (const dz of [-1, 1]) {
      const q = p.offset(0, 0, dz)
      place(q, 'oak_leaves')
      bot.blockAt(q).getProperties = () => ({ persistent: p === tips[1], distance: p === tips[2] ? 2 : 1 })
    }
  }
  place(tips[3].offset(1, 0, 0), 'chest')
  await drive(game)
  assert.deepEqual(tips.map(p => bot.blockAt(p).name), ['air', 'oak_log', 'oak_log', 'oak_log'])
})

test('elevated harvest drops get a bounded no-edit sweep, unrelated objects stay put', async () => {
  const game = fixture()
  const { bot } = game
  const item = (id, x, name) => ({ id, position: new Vec3(x, 66, 0), getDroppedItem: () => ({ name }) })
  const walks = []
  const dig = bot.dig
  bot.dig = async b => {
    await dig(b)
    if (b.name === 'oak_leaves') bot.entities = [item(1, 2, 'diamond'), item(2, 8, 'stick'), item(3, 3, 'minecraft:oak_sapling')]
  }
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (goal) walks.push([goal.x, goal.tidyWalk])
  }
  await drive(game, { ticks: 50 })
  assert.deepEqual(walks, [[3, true]])
  assert.match(bot.chats.at(-1), /partly complete.*1 visible drops left/)
})

for (const outcome of ['landed', 'magma', 'unchanged', 'persistent', 'supported', 'unknown']) test('final sapling sweep: ' + outcome, () => {
  const { bot, blocks, place } = fixture()
  const job = deforest.prepare(bot, bot.entity.position, 8)
  const ctx = { deforest: job }
  job.finishing = true
  job.felled.push(new Vec3(1, 65, 0))
  job.logs = []
  const leaf = new Vec3(3, 66, 0)
  place(leaf, 'oak_leaves')
  if (outcome !== 'unknown') bot.blockAt(leaf).getProperties = () => ({
    persistent: outcome === 'persistent', distance: outcome === 'supported' ? 6 : 7,
  })
  const sapling = { id: 1, position: leaf.offset(0, 1, 0), getDroppedItem: () => ({ name: 'minecraft:oak_sapling' }) }
  bot.entities = [sapling, { id: 2, position: leaf.offset(0, -2, 0), getDroppedItem: () => ({ name: 'diamond' }) }]
  const walks = []
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (goal) walks.push([goal.x, goal.y, goal.tidyWalk])
  }
  deforest.tick(bot, ctx, 1000)
  deforest.tick(bot, ctx, 9000)
  deforest.tick(bot, ctx, 10000)
  assert.deepEqual(walks, [[3, 67, true]])
  if (outcome === 'unchanged') {
    assert.ok(ctx.deforest)
    deforest.tick(bot, ctx, 15000)
    assert.equal(walks.length, 1)
  } else if (outcome === 'magma') {
    blocks.delete(String(leaf))
    const floor = new Vec3(3, 63, 0)
    blocks.set(String(floor), { name: 'magma_block', position: floor, boundingBox: 'block' })
    sapling.position.y = 64
    deforest.tick(bot, ctx, 16000)
    assert.equal(walks.length, 1)
  } else if (outcome === 'landed') {
    blocks.delete(String(leaf))
    sapling.position.y = 65
    deforest.tick(bot, ctx, 11000)
    assert.equal(walks.length, 1) // still falling
    sapling.position.y = 64
    deforest.tick(bot, ctx, 12000)
    deforest.tick(bot, ctx, 20000)
    sapling.position = new Vec3(3, 62, 0)
    place(new Vec3(3, 61, 0), 'oak_log')
    deforest.tick(bot, ctx, 21000)
    assert.deepEqual(walks, [[3, 67, true], [3, 64, true]])
  }
  assert.equal(ctx.deforest, null)
})

test('one cleanup return recovers a confirmed distant support and its drop without another tower', async () => {
  const game = fixture()
  const { bot, place } = game
  const events = new (require('node:events').EventEmitter)()
  for (const method of ['on', 'emit', 'once', 'removeListener']) bot[method] = events[method].bind(events)
  bot.registry.blocksByName.dirt = { name: 'dirt', id: 8 }
  bot.canDigBlock = reach(bot)
  const pos = new Vec3(7, 64, 0)
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  deforest.tick(bot, ctx, Date.now())
  await new Promise(resolve => setImmediate(resolve))
  ctx.deforest.walk = { key: 'deforest:test' }
  const old = bot.blockAt(pos)
  place(pos, 'dirt')
  bot.emit('blockPlaced', old, bot.blockAt(pos))
  assert.equal(ctx.deforest.supports.size, 1)
  const digs = bot.dig
  bot.dig = async b => {
    await digs(b)
    if (b.name === 'dirt') {
      bot.emit('blockUpdate', b, bot.blockAt(pos))
      bot.entities = [{ id: 22, position: pos, getDroppedItem: () => ({ name: 'dirt' }) }]
    }
  }
  const goals = []
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (!goal) return
    goals.push(goal.tidyWalk)
    bot.entity.position = pos.offset(-1, 0, 0)
    bot.entities = []
  }
  for (let i = 0; i < 60 && ctx.deforest; i++) {
    deforest.tick(bot, ctx, Date.now() + i * 3000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  assert.equal(bot.blockAt(pos).name, 'air')
  assert.deepEqual(goals, [true, true])
  assert.match(bot.chats.at(-1), /deforest done/)
})

function nativeForest(t, attributed = true) {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prior
  })
  const game = fixture({ logs: 9 })
  const { bot } = game
  const { tower, removed } = climbingMover(game, 'dirt')
  bot.entity.onGround = true
  bot.supportsNativePlacement = attributed
  bot.entity.position = new Vec3(7, 64, 0)
  const { movementsToSettings } = require('../src/bridge')
  const pf = bot.pathfinder
  pf.movements.canDig = true
  const settings = () => movementsToSettings(pf.movements, bot.registry)
  const walks = []
  const emit = bot.emit
  bot.emit = (event, ...args) => emit(event === 'blockPlaced' ? 'nativeBlockPlaced' : event, ...args)
  pf.setGoal = function (goal) {
    this.goal = goal
    if (!goal) return
    const flags = settings()
    walks.push({ goal, flags })
    if (flags.allowPlace !== 'true') { bot.entity.position = new Vec3(0, 64, 0); return }
    while (bot.entity.position.y < goal.y) {
      const p = bot.entity.position.floored()
      const old = bot.blockAt(p)
      game.place(p, 'dirt')
      game.pack.dirt--
      tower.push(p)
      bot.entity.position = p.offset(0.5, 1, 0.5)
      bot.emit('blockUpdate', old, bot.blockAt(p))
      bot.emit('nativeBlockPlaced', old, bot.blockAt(p))
    }
  }
  return { game, walks, tower, removed, settings }
}

test('one-tree cleanup walks beside a blocked column and removes every temporary support', async t => {
  const { game, walks, tower, removed, settings } = nativeForest(t)
  const { bot, natural, place, blocks } = game
  const ticker = createTicker({ bot, brain: {} })
  t.after(() => ticker.destroy())
  const ctx = bot._tickerCtx
  const high = natural.at(-1), stump = natural[0]
  for (const p of natural.slice(0, -1)) blocks.delete(String(p))
  bot.entity.position = stump.offset(0.5, 0, 0.5)
  const leaf = stump.offset(0, 4, 0)
  place(leaf, 'oak_leaves')
  bot.blockAt(leaf).getProperties = () => ({ persistent: true })
  assert.ok(deforest.startTree(bot, ctx, { logs: [high], name: 'oak_log', stump, floating: true }))
  const now = Date.now()
  for (let i = 0; i < 50 && ctx.deforest; i++) {
    deforest.tick(bot, ctx, now + 1000 * i)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  assert.equal(bot.blockAt(high).name, 'air')
  assert.equal(bot.blockAt(leaf).name, 'oak_leaves')
  assert.equal(walks[0].flags.allowPlace, 'false')
  assert.deepEqual([walks[0].goal.x, walks[0].goal.y, walks[0].goal.z], [0, 64, 0])
  assert.ok(tower.length)
  assert.ok(tower.every(p => p.x === 0 && p.z === 0))
  assert.equal(walks.find(w => w.flags.allowPlace === 'true').goal.y, stump.y + 2)
  assert.deepEqual(removed, tower.slice().reverse())
  assert.equal(settings().allowPlace, 'false')
})

test('a sealed canopy still reaches the ordinary tree approach ladder', t => {
  const { game, walks, tower } = nativeForest(t)
  const { bot, natural, place } = game
  const ticker = createTicker({ bot, brain: {} })
  t.after(() => ticker.destroy())
  const ctx = bot._tickerCtx
  const high = natural.at(-1), stump = natural[0]
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (dx || dz) place(stump.offset(dx, 4, dz), 'oak_leaves')
  }
  assert.ok(deforest.startTree(bot, ctx, { logs: [high], name: 'oak_log', stump }))
  deforest.tick(bot, ctx, Date.now())
  assert.equal(walks[0].goal.constructor.name, 'GoalNearXZ')
  assert.equal(walks[0].flags.allowPlace, 'false')
  assert.equal(ctx.deforest.target.pos, high)
  assert.equal(tower.length, 0)
})

test('Baritone settings authorize only the vertical climb and revoke placement on descent', async t => {
  const { game, walks, tower, removed, settings } = nativeForest(t)
  const lines = []
  t.mock.method(console, 'log', line => lines.push(String(line)))
  await drive(game)
  assert.ok(walks.some(w => w.goal.tidyWalk))
  for (const { goal, flags } of walks) {
    assert.equal(flags.allowBreak, 'false')
    assert.equal(flags.allowBreakAnyway, 'air')
    assert.equal(flags.allowPlace, goal.tidyWalk ? 'false' : 'true')
    if (!goal.tidyWalk) {
      assert.equal(goal.constructor.name, 'GoalBlock')
      assert.deepEqual([goal.x, goal.z], [0, 0])
    }
  }
  assert.ok(tower.length)
  assert.equal(new Set(tower.map(String)).size, tower.length)
  assert.deepEqual(removed, tower.slice().reverse())
  assert.equal(settings().allowPlace, 'false')
  assert.ok(lines.includes(`deforest supports placed=${tower.length} removed=${tower.length} remaining=0`))
})

test('Baritone without native placement receipts never gets a tower goal', async t => {
  const { game, walks, tower } = nativeForest(t, false)
  await drive(game)
  assert.ok(walks.length)
  assert.ok(walks.every(w => w.flags.allowPlace === 'false' && w.flags.allowBreakAnyway === 'air'))
  assert.equal(tower.length, 0)
  assert.match(game.bot.chats.at(-1), /partly complete.*logs left/)
})

test('after banking away from a high log, approach its base without placing before allowing a pillar', async t => {
  const { game, walks, tower, removed, settings } = nativeForest(t)
  const { bot } = game
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  const job = ctx.deforest
  const high = game.natural.at(-1)
  job.logs = [{ pos: high, name: 'oak_log', rung: 'd' }]
  job.target = job.logs[0]
  bot.entity.position = new Vec3(7, 64, 0)
  const now = Date.now()
  deforest.tick(bot, ctx, now)
  assert.equal(walks[0].goal.constructor.name, 'GoalNearXZ')
  assert.equal(walks[0].flags.allowPlace, 'false')
  assert.equal(walks[0].flags.allowBreakAnyway, 'air')
  bot.entity.position = new Vec3(0, 64, 0)
  deforest.tick(bot, ctx, now + 1000)
  assert.equal(walks[1].goal.constructor.name, 'GoalBlock')
  assert.equal(walks[1].flags.allowPlace, 'true')
  assert.ok(tower.length)
  deforest.pause(ctx)
  assert.equal(settings().allowPlace, 'false')
  assert.equal(bot.pathfinder.goal, null)
  for (let i = 2; i < 30 && removed.length < tower.length; i++) {
    deforest.tick(bot, ctx, now + i * 1000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(removed, tower.slice().reverse())
  assert.equal(walks.filter(w => w.flags.allowPlace === 'true').length, 1)
  deforest.cancel(bot, ctx)
})

test('leaf cleanup preserves the bot and another player’s footing', async () => {
  const game = fixture()
  const { bot, place } = game
  const under = new Vec3(0, 63, 0), other = new Vec3(2, 63, 0)
  for (const p of [under, other]) place(p, 'oak_leaves')
  bot.players.Owner.entity.position = other.offset(0.5, 1, 0.5)
  await drive(game)
  for (const p of [under, other]) assert.equal(bot.blockAt(p).name, 'oak_leaves')
})

test('graceful restart consumes the exact owner square once and surveys fresh blocks', t => {
  const fs = require('node:fs')
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'forest-'))
  const restart = require('../src/deforest-restart')
  const env = { BOT_MEMORY_FILE: dir + '/bot.json', OWNER_USERNAME: '.owner' }
  for (const [k, v] of Object.entries(env)) {
    const prior = process.env[k]
    process.env[k] = v
    t.after(() => { if (prior === undefined) delete process.env[k]; else process.env[k] = prior })
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const start = () => {
    const { bot } = fixture()
    bot.game = { dimension: 'overworld' }
    bot.spawnPoint = new Vec3(0, 64, 0)
    const ticker = createTicker({ bot, brain: {} })
    t.after(() => ticker.destroy())
    return { bot, ticker, ctx: bot._tickerCtx }
  }
  const prior = start()
  prior.ctx.followName = 'Owner'
  assert.ok(prior.ticker.saveMemory())
  const { bot, ticker, ctx } = start()
  ticker.loadMemory()
  assert.equal(ctx.followName, 'Owner')
  assert.ok(!ticker.getFollowName(), 'the remembered name was never adopted')
  bot.players.Owner.entity.position = new Vec3(-2, 65, 1)
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  assert.ok(ctx.deforest.logs.length)
  assert.equal(ctx.followName, null)
  assert.ok(ticker.saveMemory())
  assert.equal(JSON.parse(fs.readFileSync(env.BOT_MEMORY_FILE)).follow, null)
  const path = env.BOT_MEMORY_FILE + '.deforest'
  restart.save(bot, { ...ctx, deforest: { ...ctx.deforest, tree: {} } })
  assert.equal(fs.existsSync(path), false, 'a one-tree harvest must never resume as area clearing')
  restart.save(bot, ctx)
  const saved = JSON.parse(fs.readFileSync(path))
  assert.equal(saved.logs, undefined)
  const next = start()
  next.ticker.loadMemory()
  assert.equal(require('../src/index').startupFollow(next.bot, next.ctx.followName), '')
  next.bot.players = {}
  next.bot.entity.position = new Vec3(40, 64, 50)
  const order = restart.take(bot.username)
  assert.ok(order)
  assert.equal(restart.take(bot.username), undefined)
  for (const bad of [{ at: Date.now() - 120001 }, { at: Date.now() + 60000 }, { radius: 65 }, { radius: 0 },
    { x: null }, { y: 0.1 }, { z: 30000001 }, { world: 'different' }, { by: 'Other' }, { username: 'Other' }, { server: '' }]) {
    restart.resume(next.bot, next.ticker, { ...order, ...bad })
    assert.ok(!next.ctx.deforest)
  }
  process.env.OWNER_USERNAME = ''
  restart.resume(next.bot, next.ticker, order)
  assert.ok(!next.ctx.deforest)
  process.env.OWNER_USERNAME = 'Owner'
  next.bot.game.dimension = 'the_nether'
  restart.resume(next.bot, next.ticker, order)
  assert.ok(!next.ctx.deforest)
  next.bot.game.dimension = 'overworld'
  restart.resume(next.bot, next.ticker, { ...order, logs: [{ pos: next.bot.entity.position }] })
  assert.deepEqual(next.ctx.deforest.center, new Vec3(-2, 65, 1))
  assert.equal(next.ctx.deforest.radius, 8)
  assert.deepEqual(next.ctx.deforest.logs, [])
  assert.ok(next.ctx.deforest.survey.length)
  for (const command of ['stop', 'go work']) {
    handleChat(bot, ticker, 'Owner', 'deforest 8')
    assert.ok(ctx.deforest)
    handleChat(bot, ticker, 'Owner', command)
    restart.save(bot, ctx)
    assert.equal(restart.take(bot.username), undefined)
  }
})

for (const variant of ['sealed', 'open', 'protected', 'unattributed', 'blocked', 'timeout', 'paused']) {
  test('Baritone noPath in a two-cell pit: ' + variant, async t => {
    const { game, tower, settings } = nativeForest(t, variant !== 'unattributed')
    const { bot, place } = game
    const ticker = createTicker({ bot, brain: {} })
    handleChat(bot, ticker, 'Owner', 'deforest 8')
    const ctx = bot._tickerCtx
    const job = ctx.deforest
    const high = game.natural.at(-1)
    job.logs = [{ pos: high, name: 'oak_log' }]
    job.target = job.logs[0]
    const start = bot.entity.position.floored()
    for (const [dx, dz] of [[-1, 0], [1, 0], [0, 1], [-1, -1], [0, -2]]) {
      if (variant !== 'open' || dz !== -2) place(start.offset(dx, 1, dz), 'dirt')
    }
    const fence = start.offset(1, 2, 0)
    bot.registry.blocksByName.oak_fence = { id: 9 }
    place(fence, 'oak_fence')
    place(start.offset(1, 0, -1), 'dirt')
    place(start.offset(1, 2, -1), 'oak_fence')
    if (variant === 'blocked') place(start.offset(0, 3, 0), 'oak_fence')
    if (variant === 'protected') ctx.castle = { site: start, rot: 0 }
    const pf = bot.pathfinder
    const move = pf.setGoal
    pf.setGoal = function (goal) {
      if (goal?.tidyWalk) {
        this.goal = goal
        if (goal.constructor.name === 'GoalBlock') {
          assert.equal(settings().allowPlace, 'false')
          bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
        }
      } else if (goal && ['timeout', 'paused'].includes(variant)) this.goal = goal
      else move.call(this, goal)
    }
    const now = Date.now()
    deforest.tick(bot, ctx, now)
    assert.equal(pf.goal.constructor.name, 'GoalNearXZ')
    ctx.lastPathStatus = 'noPath'
    deforest.tick(bot, ctx, now + 1000)
    assert.equal(tower.length, 0)
    deforest.tick(bot, ctx, now + 4000)
    if (variant === 'sealed') {
      assert.deepEqual(tower, [start])
      assert.equal(settings().allowBreak, 'false')
      assert.equal(settings().allowBreakAnyway, 'air')
      deforest.tick(bot, ctx, now + 5000)
      assert.equal(bot.entity.position.y, start.y + 2)
      const rimGoal = pf.goal
      bot.entity.onGround = false
      deforest.tick(bot, ctx, now + 5500)
      assert.equal(pf.goal, rimGoal)
      assert.equal(job.supports.size, 1)
      assert.equal(settings().allowPlace, 'false')
      bot.entity.onGround = true
      const removed = []
      bot.dig = async b => {
        removed.push(b.position)
        game.blocks.delete(String(b.position))
        bot.emit('blockUpdate', b, bot.blockAt(b.position))
      }
      deforest.tick(bot, ctx, now + 6000)
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(removed, [start])
      assert.equal(job.supports.size, 0)
      deforest.tick(bot, ctx, now + 7000)
      assert.equal(pf.goal.constructor.name, 'GoalNearXZ')
    } else {
      if (variant === 'timeout' || variant === 'paused') {
        assert.equal(settings().allowPlace, 'true')
        if (variant === 'paused') deforest.pause(ctx)
        else deforest.tick(bot, ctx, now + 25000)
      }
      assert.equal(tower.length, 0)
    }
    assert.equal(settings().allowPlace, 'false')
    assert.equal(bot.blockAt(fence).name, 'oak_fence')
    deforest.cancel(bot, ctx)
  })
}

test('Baritone releases a failed canopy stance after the pit escape window', t => {
  const { game } = nativeForest(t)
  const { bot, place } = game
  const ticker = createTicker({ bot, brain: {} })
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const ctx = bot._tickerCtx
  const high = game.natural.at(-1)
  const target = { pos: high, name: 'oak_log', rung: 'b', stance: 0 }
  ctx.deforest.logs = [target]
  ctx.deforest.target = target
  bot.entity.position = new Vec3(1, 64, 1)
  for (const dx of [1, -1]) place(high.offset(dx, -1, 0), 'oak_leaves')
  bot.pathfinder.setGoal = function (goal) { this.goal = goal }
  const now = Date.now()
  deforest.tick(bot, ctx, now)
  assert.equal(bot.pathfinder.goal.x, high.x + 1)
  ctx.lastPathStatus = 'noPath'
  deforest.tick(bot, ctx, now + 1000)
  assert.equal(target.stance, 0)
  deforest.tick(bot, ctx, now + 3000)
  assert.equal(target.stance, 1)
  deforest.tick(bot, ctx, now + 4000)
  assert.equal(bot.pathfinder.goal.x, high.x - 1)
  deforest.tick(bot, ctx, now + 7000)
  assert.equal(target.stance, 1, 'new goal does not inherit the previous noPath')
})

for (const refused of [false, true]) test('tidy tall shafts use one native climb and descend on receipts, blocked=' + refused, async t => {
  const { game, settings } = nativeForest(t)
  const { bot, place, blocks, pack } = game
  blocks.clear()
  bot.game = { dimension: 'overworld' }
  const ticker = createTicker({ bot, brain: {} })
  t.after(() => ticker.destroy())
  const ctx = bot._tickerCtx
  bot.registry.blocksByName.cobblestone = { name: 'cobblestone', id: 9 }
  bot.entity.position = new Vec3(-40, 64, 10)
  pack.dirt = 64
  const targets = [], cuts = [], supports = []
  const foot = new Vec3(-15, 98, 9)
  for (let y = 118; y >= 98; y--) targets.push({ pos: new Vec3(-15, y, 9), name: 'dirt', kind: 'column', foot })
  if (!refused) {
    targets.push({ pos: new Vec3(-14, 98, 9), name: 'dirt', kind: 'column', foot })
    for (let y = 98; y >= 72; y--) targets.push({ pos: new Vec3(-13, y, 9), name: 'cobblestone', kind: 'column', foot: new Vec3(-13, 72, 9) })
  }
  for (const { pos, name } of targets) place(pos, name)
  for (const x of [-15, -14, -13]) place(new Vec3(x, 69, 9), 'oak_leaves')
  // Three leaves beside the descent used to strand five supports.
  for (const x of [-15, -13]) place(new Vec3(x, 70, 10), 'oak_leaves')
  place(new Vec3(-14, 70, 9), 'oak_leaves')
  const area = { minX: -22, maxX: -6, minZ: 1, maxZ: 17, minY: 64, maxY: 128, dimension: 'overworld' }
  let remaining, interrupted = false
  const legs = []
  ctx.deforest = deforest.prepare(bot, new Vec3(-14, 64, 9), 8, false, {
    targets, area, safe: () => true, afterCuts: (_, left) => { remaining = left },
  })
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (!goal) return
    if (settings().allowPlace === 'true') {
      legs.push(goal)
      return
    }
    assert.equal(supports.length, 0)
    if (goal.rangeSq > 0) { bot.entity.position = new Vec3(goal.x - 3, goal.y, goal.z); return }
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  bot.dig = async b => {
    if (supports.at(-1)?.equals(b.position)) {
      assert.equal(b.position.y, bot.entity.position.y - 1)
      bot.entity.position = supports.pop().offset(0.5, 0, 0.5)
    } else {
      if (refused) return
      cuts.push(b.position)
    }
    blocks.delete(String(b.position))
    bot.emit('blockUpdate', b, bot.blockAt(b.position))
  }
  const now = Date.now()
  for (let i = 0; i < 250 && ctx.deforest; i++) {
    deforest.tick(bot, ctx, now + i * 1000)
    await new Promise(resolve => setImmediate(resolve))
    const g = ctx.deforest?.pillarGoal
    if (!g || bot.entity.position.y >= g.y) continue
    if (!interrupted && !refused) {
      // A poor first native route walks sideways before placing anything.
      bot.entity.position = bot.entity.position.offset(1, 0, 0)
      interrupted = true
      continue
    }
    const p = bot.entity.position.floored(), old = bot.blockAt(p)
    assert.equal(old.name, 'air')
    place(p, 'dirt')
    supports.push(p)
    pack.dirt--
    bot.entity.position = p.offset(0.5, 1, 0.5)
    bot.emit('blockUpdate', old, bot.blockAt(p))
    bot.emit('blockPlaced', old, bot.blockAt(p))
  }
  assert.equal(remaining, 0)
  assert.equal(ctx.scars?.length || 0, 0)
  assert.equal(new Set(legs.map(g => g.x + ',' + g.z)).size, 1)
  assert.equal(legs[0].y, 66)
  assert.equal(legs.at(-1).y, 115)
  assert.ok(legs.every((g, i) => !i || g.y - legs[i - 1].y <= 8))
  assert.deepEqual(cuts, refused ? [] : targets.map(t => t.pos))
  assert.equal(bot.entity.position.y, 64)
  assert.equal(supports.length, 0)
})

test('tidy releases the body on an orphaned support without digging its last foothold', t => {
  const { game, walks } = nativeForest(t)
  const { bot, place, blocks } = game
  blocks.clear()
  bot.game = { dimension: 'overworld' }
  const ticker = createTicker({ bot, brain: {} })
  t.after(() => ticker.destroy())
  const ctx = bot._tickerCtx
  const p = new Vec3(18, 70, 23)
  bot.entity.position = p.offset(0.5, 1, 0.5)
  const area = { minX: 0, maxX: 40, minY: 65, maxY: 129, minZ: 0, maxZ: 40, dimension: 'overworld' }
  const targets = Array.from({ length: 16 }, (_, i) => ({ kind: 'column', pos: p.offset(4 + i, 12, 0), name: 'dirt' }))
  let remaining
  const job = ctx.deforest = deforest.prepare(bot, p, 16, false, {
    targets, area, safe: () => true, afterCuts: (_, left) => { remaining = left },
  })
  place(p, 'dirt')
  job.supports.set('18,70,23', { pos: p, name: 'dirt', dimension: 'overworld' })
  require('../src/litter').markOwn(ctx, '18,70,23', 'dirt')
  deforest.tick(bot, ctx, Date.now())
  assert.equal(remaining, 1)
  assert.equal(ctx.deforest, null)
  assert.equal(bot.blockAt(p).name, 'dirt')
  assert.equal(walks.length, 0)
})

for (const kind of ['column', 'tree']) for (const blocked of [false, true]) test(`tidy ${kind} sweep shares a canopy wait and bounds unreachable stacks, blocked=${blocked}`, () => {
  const name = kind === 'tree' ? 'oak_log' : 'dirt'
  const { bot, blocks, place } = fixture()
  blocks.clear()
  bot.game = { dimension: 'overworld' }
  const pos = new Vec3(3, 74, 0)
  const area = { minX: -8, maxX: 8, minZ: -8, maxZ: 8, minY: 64, maxY: 128, dimension: 'overworld' }
  const job = deforest.prepare(bot, bot.entity.position, 8, false, {
    targets: [{ pos, kind, name }], area, afterCuts() {},
  })
  const ctx = { deforest: job }
  job.finishing = true
  job.logs = []
  if (kind === 'tree') job.felled.push(pos)
  else job.debris.push({ pos, name })
  const drop = (x, y) => ({ id: x, position: new Vec3(x, y, 0), getDroppedItem: () => ({ name }) })
  bot.entities = [drop(5, 72), drop(4, 72), drop(3, 70), drop(2, 64)]
  for (const e of bot.entities.slice(0, 2)) place(e.position.offset(0, -1, 0), 'oak_leaves')
  const walks = []
  bot.pathfinder.setGoal = function (goal) {
    this.goal = goal
    if (goal) walks.push([goal.x, goal.y])
  }
  if (blocked) bot.entities.push(drop(6, 64), drop(1, 64))
  deforest.tick(bot, ctx, 1000)
  if (blocked) {
    ctx.lastPathStatus = 'noPath'
    for (let i = 2; i <= 11; i++) deforest.tick(bot, ctx, i * 1000)
    assert.equal(walks[0][0], 1)
    assert.ok(walks.every(([, y]) => y === 64))
    assert.equal(job.uncollected, 6)
  } else {
    bot.entities.pop()
    deforest.tick(bot, ctx, 2000)
    assert.equal(job.decayUntil, 7000)
    bot.entities[2].position.y = 64
    deforest.tick(bot, ctx, 3000)
    assert.deepEqual(walks, [[2, 64], [3, 64]])
    bot.entities.pop()
    deforest.tick(bot, ctx, 7000)
    assert.equal(job.uncollected, 2)
  }
  assert.equal(ctx.deforest, null)
})

test('combat interrupts the active tree dig and preserves the same rung for resumption', async () => {
  const { bot } = fixture()
  const ticker = createTicker({ bot, brain: {} })
  const ctx = bot._tickerCtx
  handleChat(bot, ticker, 'Owner', 'deforest 8')
  const job = ctx.deforest
  let canDig
  bot.dig = (block, look, face, valid) => new Promise((resolve, reject) => {
    canDig = valid
    bot.targetDigBlock = block
    bot.stopDigging = () => {
      bot.targetDigBlock = null
      reject(new Error('aborted'))
    }
  })
  for (let i = 0; i < 30 && !bot.targetDigBlock; i++) {
    deforest.tick(bot, ctx, Date.now() + i * 1000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforestFlight, 'dig')
  const before = job.logs.map(t => [t.rung, t.hold])
  assert.equal(canDig(), true)
  deforest.pause(ctx, bot)
  assert.equal(canDig(), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.deforestFlight, null)
  assert.equal(ctx.deforest, job)
  assert.deepEqual(job.logs.map(t => [t.rung, t.hold]), before)
})

test('floating oak retries a different climb base once after noPath', t => {
  const { game, tower } = nativeForest(t)
  const { bot, natural, blocks } = game
  const ticker = createTicker({ bot, brain: {} })
  t.after(() => ticker.destroy())
  const ctx = bot._tickerCtx
  const high = natural.at(-1), stump = natural[0]
  for (const p of natural.slice(0, -1)) blocks.delete(String(p))
  bot.entity.position = stump.offset(5.5, 0, 0.5)
  bot.pathfinder.setGoal = function (goal) { this.goal = goal }
  assert.ok(deforest.startTree(bot, ctx, { logs: [high], name: 'oak_log', stump, floating: true }))
  const now = Date.now()
  deforest.tick(bot, ctx, now)
  const target = ctx.deforest.target
  const first = target.base
  assert.ok(first)
  ctx.lastPathStatus = 'noPath'
  deforest.tick(bot, ctx, now + 3000)
  deforest.tick(bot, ctx, now + 4000)
  assert.ok(target.failedBase?.equals(first))
  assert.ok(target.base && !target.base.equals(first))
  ctx.lastPathStatus = 'noPath'
  deforest.tick(bot, ctx, now + 7000)
  assert.ok(target.noColumnPath)
  assert.equal(tower.length, 0)
})

test('unreachable raised stump retries from grade under the oak canopy', t => {
  const { game, tower } = nativeForest(t)
  const { bot, natural, blocks, place } = game
  const ticker = createTicker({ bot, brain: {} })
  t.after(() => ticker.destroy())
  const ctx = bot._tickerCtx
  blocks.clear()
  const grade = natural[0], stump = grade.offset(0, 7, 0), high = stump.offset(0, 5, 0)
  place(high, 'oak_log')
  place(stump.offset(0, -1, 0), 'dirt')
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    if (x || z) place(high.offset(x, -2, z), 'oak_leaves')
  }
  bot.entity.position = grade.offset(1.5, 0, 0.5)
  const rises = []
  const move = bot.pathfinder.setGoal
  bot.pathfinder.setGoal = function (goal) {
    if (goal?.y === stump.y) this.goal = goal
    else {
      if (goal) rises.push(goal.y - bot.entity.position.y)
      move.call(this, goal)
    }
  }
  assert.ok(deforest.startTree(bot, ctx, { logs: [high], name: 'oak_log', stump, floating: true }))
  const now = Date.now()
  deforest.tick(bot, ctx, now)
  ctx.lastPathStatus = 'noPath'
  deforest.tick(bot, ctx, now + 3000)
  ctx.lastPathStatus = null
  deforest.tick(bot, ctx, now + 4000)
  deforest.tick(bot, ctx, now + 5000)
  for (let i = 6; i <= 8; i++) deforest.tick(bot, ctx, now + i * 1000)
  assert.deepEqual(rises, [2, 2, 2, 2])
  assert.equal(tower.length, 8)
  assert.equal(bot.entity.position.y, high.y - 4)
  assert.equal(bot.blockAt(stump.offset(0, -1, 0)).name, 'dirt')
  assert.equal(bot.blockAt(high.offset(1, -2, 0)).name, 'oak_leaves')
})
