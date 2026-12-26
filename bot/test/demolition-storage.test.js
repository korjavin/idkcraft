'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { unload } = require('../src/demolition-storage')

function fixture() {
  const job = { cx: 0, cz: 0, radius: 2, minX: -2, minZ: -2, maxX: 2, maxZ: 2, minY: 1, dimension: 'overworld' }
  const item = { type: 1, name: 'stone', count: 10, stackSize: 64 }
  const items = [item]
  const blocks = new Map(), opened = []
  const put = (p, name) => blocks.set(String(p), { name, position: p })
  const bot = {
    game: job, entity: { position: new Vec3(3, 1, 0) },
    registry: { blocksByName: { chest: { id: 2 } } },
    inventory: { items: () => items },
    findBlocks: () => [...blocks.values()].filter(b => b.name === 'chest').map(b => b.position),
    blockAt: p => blocks.get(String(p)) || { position: p, name: p.y === 0 ? 'stone' : 'air', boundingBox: p.y === 0 ? 'block' : 'empty' },
    async openChest(b, direction) {
      assert.equal(direction, undefined)
      opened.push(b.position)
      return { slots: [b.slots || null], inventoryStart: 1, close() {},
        deposit(type, meta, n) { if (!b.fail) item.count -= n } }
    },
    async equip(i) { this.heldItem = i },
    async placeBlock(b, face) { put(b.position.plus(face), this.heldItem.name) },
  }
  const run = () => unload(bot, {}, job, item, { active: () => true, move: async () => false })
  return { bot, items, run, opened, put, p: new Vec3(3, 1, 1) }
}

test('reuse with partial capacity and verify change', async () => {
  const { bot, run, p, put } = fixture()
  put(p, 'chest')
  bot.blockAt(p).slots = { type: 1, count: 60 }
  assert.deepEqual(await run(), { deposited: 4, position: p })
  bot.blockAt(p).fail = true
  assert.equal((await run()).reason, 'deposit-failed')
})
for (const mode of ['absent', 'full', 'crossing', 'blocked']) {
  test('expand outside for ' + mode, async () => {
    const { bot, items, run, opened, p, put } = fixture()
    if (mode !== 'absent') put(p, 'chest')
    if (mode === 'full') bot.blockAt(p).slots = { type: 1, count: 64 }
    if (mode === 'crossing') put(p.offset(-1, 0, 0), 'chest')
    if (mode === 'blocked') put(p.offset(0, 1, 0), 'stone')
    items.push({ name: 'chest', count: 1, type: 2 })
    const result = await run()
    assert.equal(result.deposited, 10, result.reason)
    assert.ok(Math.max(Math.abs(result.position.x), Math.abs(result.position.z)) > 2)
    assert.equal(opened.length, mode === 'full' ? 2 : 1)
  })
}
test('no stock preserves cargo', async () => {
  const { run, items } = fixture()
  assert.equal((await run()).reason, 'need-chest-or-wood')
  assert.equal(items[0].count, 10)
})
test('no supported site leaves inventory alone', async () => {
  const { bot, run, items } = fixture()
  bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' })
  assert.equal((await run()).reason, 'no-storage-site')
  assert.equal(items[0].count, 10)
})
test('storage ten blocks from the perimeter goes before farther chests', async () => {
  const { bot, put, items } = fixture()
  const p = new Vec3(12, 1, 0)
  put(new Vec3(-13, 1, 0), 'chest')
  put(p, 'chest')
  let live = true
  const run = () => unload(bot, {}, bot.game, items[0], {
    active: () => live,
    move: async at => { assert.deepEqual(at, p); bot.entity.position = at; live = false },
  })
  assert.equal((await run()).reason, 'cancelled')
  assert.equal(items[0].count, 10)
  live = true
  assert.deepEqual(await run(), { deposited: 10, position: p })
})

// 4fup: the bot's own storage beside the area is a double chest when it
// carries (or can craft) two; a custom chest is never spent and fails nothing.
test('own storage: two plain chests make a double chest outside the area, a custom chest stays', async () => {
  const { bot, items, run, opened } = fixture()
  const custom = { name: 'chest', count: 1, type: 2, customName: 'Loot' }
  const chests = { name: 'chest', count: 2, type: 2 }
  items.unshift(custom)
  items.push(chests)
  const place = bot.placeBlock
  bot.placeBlock = async function (b, face) {
    assert.equal(this.heldItem, chests)
    chests.count--
    return place.call(this, b, face)
  }
  const result = await run()
  assert.equal(result.deposited, 10, result.reason)
  assert.equal(chests.count, 0)
  assert.equal(custom.count, 1)
  const placed = bot.findBlocks()
  assert.equal(placed.length, 2)
  assert.equal(placed[0].distanceTo(placed[1]), 1) // side by side
  for (const p of placed) assert.ok(Math.max(Math.abs(p.x), Math.abs(p.z)) > 2)
  assert.equal(opened.length, 1)
})

test('one chest and no wood: a single chest, no failure for the pair', async () => {
  const { items, run, bot } = fixture()
  items.push({ name: 'chest', count: 1, type: 2 })
  const place = bot.placeBlock
  bot.placeBlock = async function (b, face) { items.at(-1).count--; return place.call(this, b, face) }
  bot.inventory.items = () => items.filter(i => i.count)
  assert.equal((await run()).deposited, 10)
  assert.equal(bot.findBlocks().length, 1)
})

test('no wood and no ring chest: a farther chest (or a fleet mate\'s known one) is used', async () => {
  const { bot, items, put } = fixture()
  const far = new Vec3(30, 1, 0)
  put(far, 'chest')
  bot.findBlocks = () => []
  const run = () => unload(bot, {}, bot.game, items[0], {
    active: () => true, known: () => [far],
    move: async at => { assert.deepEqual(at, far); bot.entity.position = at },
  })
  assert.deepEqual(await run(), { deposited: 10, position: far })
})

// fyak: helpers walked to one unreachable chest every retry for 10+ minutes.
test('a chest the walk cannot reach is dropped for a while after one failed walk', async () => {
  const { bot, items, put } = fixture()
  const p = new Vec3(9, 1, 0)
  put(p, 'chest')
  bot.entity.position = new Vec3(-3, 1, -9) // no ring cell in reach, no wood
  bot.blockAt = (lookup => q => q.y === 0 && q.x < 0 ? { position: q, name: 'air', boundingBox: 'empty' } : lookup(q))(bot.blockAt)
  const walks = [], avoid = new Map()
  const run = () => unload(bot, {}, bot.game, items[0], { active: () => true, avoid, move: async at => { walks.push(String(at)); return false } })
  await run()
  assert.equal(walks.filter(w => w === String(p)).length, 1)
  walks.length = 0
  await run()
  assert.ok(!walks.includes(String(p)), walks.join(' '))
  avoid.set(String(p), Date.now() - 1) // the hold expires
  await run()
  assert.ok(walks.includes(String(p)))
})

test('a rejected transfer preserves cargo and the next retry avoids both lids', async () => {
  const { bot, items, p, put, opened } = fixture()
  const pair = p.offset(1, 0, 0), other = p.offset(0, 0, -3)
  for (const q of [p, pair, other]) put(q, 'chest')
  bot.blockAt(p).fail = true
  const avoid = new Map()
  const retry = () => unload(bot, {}, bot.game, items[0], { active: () => true, avoid, move: async () => false })
  assert.equal((await retry()).reason, 'deposit-failed')
  assert.equal(items[0].count, 10)
  assert.deepEqual(opened, [p])
  assert.deepEqual(await retry(), { deposited: 10, position: other })
  assert.deepEqual(opened, [p, other])
})

test('an elevated strip descends to ground instead of placing storage on a roof ledge', async () => {
  const { bot, items } = fixture()
  bot.entity.position = new Vec3(-2, 16, 0)
  items.push({ name: 'chest', count: 1, type: 2 })
  const lookup = bot.blockAt
  bot.blockAt = p => p.y === 15 && p.x >= 3
    ? { position: p, name: 'stone', boundingBox: 'block' } : lookup(p)
  const walks = []
  const result = await unload(bot, {}, bot.game, items[0], {
    active: () => true,
    move: async p => {
      walks.push(p)
      if (p.y !== 1) return false
      bot.entity.position = p
      return true
    },
  })
  assert.deepEqual(walks, [new Vec3(-3, 1, 0)])
  assert.equal(result.deposited, 10)
  assert.equal(result.position.y, 1)
})

test('after a yielded walk the bot does not turn back to the full chest', async () => {
  const { bot, items, p, put, opened } = fixture()
  const next = new Vec3(12, 1, 0)
  put(p, 'chest')
  put(next, 'chest')
  bot.blockAt(p).slots = { type: 1, count: 64 }
  const avoid = new Map()
  const run = move => unload(bot, {}, bot.game, items[0], { active: () => true, avoid, move })
  await assert.rejects(run(async () => { throw Error('walking') }), /walking/)
  bot.entity.position = new Vec3(7, 1, 0)
  const result = await run(async q => { assert.deepEqual(q, next); bot.entity.position = q })
  assert.equal(result.deposited, 10)
  assert.deepEqual(opened, [p, next])
})

test('a lone chest cell with no table space triggers a different edge walk', async () => {
  const { bot, items, p } = fixture()
  const job = { cx: 0, cz: 0, radius: 2, minX: -2, minZ: -2, maxX: 2, maxZ: 2, minY: 1, dimension: 'overworld' }
  const read = bot.blockAt
  bot.blockAt = q => q.y === 0 && !q.equals(p.offset(0, -1, 0))
    ? { name: 'air', boundingBox: 'empty' } : read(q)
  bot.craft = async () => assert.fail('no table space')
  items.push({ name: 'oak_planks', count: 16 })
  const walks = []
  const result = await unload(bot, {}, job, items[0], {
    active: () => true,
    move: async q => {
      walks.push(q)
      bot.entity.position = q

      return true
    },
  })
  assert.ok(walks.length > 0 && walks.length <= 4)
  assert.equal(result.reason, 'no-storage-site')
  assert.equal(items[0].count, 10)
})

test('a roof walk keeps the same edge after a yielded step across the site', async () => {
  const { bot, items } = fixture()
  bot.entity.position = new Vec3(0, 9, 1)
  const walks = []
  const controls = { active: () => true, route: {}, avoid: new Map(), move(p) { walks.push(p); throw Error('walking') } }
  const attempt = () => unload(bot, {}, bot.game, items[0], controls)
  await assert.rejects(attempt(), /walking/)
  bot.entity.position = new Vec3(1, 9, 0)
  await assert.rejects(attempt(), /walking/)
  assert.deepEqual(walks[1], walks[0])
  const failed = []
  controls.move = p => { failed.push(p); return false }
  assert.equal((await attempt()).reason, 'no-storage-site')
  assert.equal(failed.length, 4)
})

test('an unreachable chest from the roof can be used after returning to ground', async () => {
  const { bot, items, put } = fixture()
  const p = new Vec3(9, 1, 0)
  put(p, 'chest')
  const avoid = new Map()
  bot.entity.position = new Vec3(0, 9, 0)
  await unload(bot, {}, bot.game, items[0], { active: () => true, avoid, move: () => false })
  bot.entity.position = new Vec3(0, 1, 0)
  const result = await unload(bot, {}, bot.game, items[0], { active: () => true, avoid, move(q) {
    if (!p.equals(q)) return false
    bot.entity.position = p
    return true
  } })
  assert.equal(result.deposited, 10)
})

test('a descent that times out on a ledge does not block the ground approach', async () => {
  const { bot, items, put } = fixture()
  const p = new Vec3(9, 1, 0)
  put(p, 'chest')
  const avoid = new Map(), route = {}
  const run = move => unload(bot, {}, bot.game, items[0], { active: () => true, avoid, route, move })
  bot.entity.position = new Vec3(0, 9, 0)
  await assert.rejects(run(() => { throw Error('walking') }), /walking/)
  bot.entity.position = new Vec3(0, 5, 0)
  await run(() => false)
  bot.entity.position = new Vec3(0, 1, 0)
  const result = await run(q => { if (!q.equals(p)) return false; bot.entity.position = p; return true })
  assert.equal(result.deposited, 10)
})

test('demolition selects a confirmed double before a nearer single', async () => {
  const { bot, run, opened, put, p } = fixture()
  put(p, 'chest')
  const left = new Vec3(4, 1, -2)
  for (const [dx, type] of [[0, 'left'], [1, 'right']]) {
    const at = left.offset(dx, 0, 0)
    put(at, 'chest')
    bot.blockAt(at).getProperties = () => ({ facing: 'north', type })
  }
  assert.equal((await run()).deposited, 10)
  assert.deepEqual(opened, [left])
})

test('demolition extends a ring single using one plain chest from the same store', async () => {
  const { bot, run, items, p, put } = fixture()
  put(p, 'chest')
  bot.blockAt(p).getProperties = () => ({ facing: 'north', type: 'single' })
  bot.entity.position = new Vec3(3.5, 1, -1.5)
  bot.craft = async () => assert.fail('already supplied')
  bot.inventory.emptySlotCount = () => 10
  const take = []
  const open = bot.openChest
  bot.openChest = async block => ({
    ...await open(block), inventoryStart: bot.findBlocks().length === 2 ? 54 : 27,
    containerItems: () => [{ name: 'chest', count: 8, type: 2 }],
    withdraw(type, _, n) { take.push([type, n]); items.push({ name: 'chest', type, count: n }) },
  })
  assert.equal((await run()).deposited, 10)
  assert.deepEqual(take, [[2, 1]])
  assert.deepEqual(bot.findBlocks(), [p, p.offset(1, 0, 0)])
})

test('a refused merge reuses the 27-slot store on the next unload', async t => {
  const { bot, put, items } = fixture()
  items.push({ name: 'chest', type: 2, count: 6 })
  const avoid = new Map()
  const run = () => unload(bot, {}, bot.game, items[0], { active: () => true, avoid, move: async () => false })
  const lines = []
  t.mock.method(console, 'log', line => lines.push(line))
  const open = bot.openChest
  bot.openChest = async block => ({ ...await open(block), inventoryStart: 27 })
  bot.placeBlock = async (block, face) => put(block.position.plus(face), 'chest')
  assert.equal((await run()).deposited, 10)
  assert.ok(lines.some(line => /demolition storage single .*slots=27/.test(line)))
  items[0].count = 10
  assert.equal((await run()).deposited, 10)
  assert.equal(bot.findBlocks().length, 2)
})

test('a yielded approach to a ring single does not start another approach before using it', async () => {
  const { bot, put, items } = fixture()
  for (const p of [new Vec3(8, 1, 0), new Vec3(0, 1, 10)]) {
    put(p, 'chest')
    bot.blockAt(p).getProperties = () => ({ type: 'single', facing: 'north' })
  }
  const route = {}, walks = []
  const run = move => unload(bot, {}, bot.game, items[0], { active: () => true, route, move })
  await assert.rejects(run(async q => { walks.push(q); throw Error('walking') }), /walking/)
  bot.entity.position = walks[0].offset(0, 0, 1)
  assert.equal((await run(async q => { walks.push(q); return false })).deposited, 10)
  assert.equal(walks.length, 1)
})

test('demolition draws only missing plain wood from the outer store for an extension', async t => {
  const { bot, run, opened, put, p, items } = fixture()
  put(p, 'chest')
  bot.blockAt(p).getProperties = () => ({ facing: 'north', type: 'single' })
  bot.entity.position = new Vec3(3.5, 1, -1.5)
  bot.craft = async () => {}
  bot.inventory.emptySlotCount = () => 3
  items.push({ name: 'oak_planks', count: 4, type: 3 }, { name: 'crafting_table', type: 4, count: 1 })
  const take = []
  const open = bot.openChest
  bot.openChest = async block => ({
    ...await open(block), inventoryStart: bot.findBlocks().length === 2 ? 54 : 27,
    containerItems: () => [{ name: 'chest', count: 1, type: 2, customName: 'Keep' }, { name: 'oak_log', count: 26, type: 5 }],
    withdraw(type, _, n) { take.push([type, n]); items.push({ name: 'oak_log', type, count: n }) },
  })
  t.mock.method(require('../src/behaviours/field-storage'), 'provisionFieldChest', async (_, ctx, at, supplies, valid) => {
    if (!valid() || !supplies().some(i => i.name === 'oak_log')) return false
    put(at, 'chest')
    return true
  })
  assert.equal((await run()).deposited, 10)
  assert.deepEqual(take, [[5, 1]])
  assert.deepEqual(opened, [p, p])
  assert.equal(bot.findBlocks().length, 2)
})

test('the second-half retry stops on lost stock, changed facing or a second refusal', async () => {
  for (const change of ['stock', 'facing', 'refused']) {
    const { bot, items, p, put, run } = fixture()
    bot.entity.position = new Vec3(3.5, 1, -1.5)
    put(p, 'chest')
    let facing = 'north'
    bot.blockAt(p).getProperties = () => ({ facing, type: 'single' })
    const chest = { name: 'chest', type: 2, count: 2, slot: 36, hasCustomComponents: false }
    items.push(chest)
    bot.inventory.slots = { 36: chest }
    bot._syncWindow = async () => {
      if (change === 'stock') chest.count--
      if (change === 'facing') facing = 'south'
    }
    let attempts = 0
    bot.placeBlock = async () => {
      attempts++
      throw Object.assign(new Error('air'), { code: 'PLACE_UNCONFIRMED' })
    }
    assert.equal((await run()).deposited, 10)
    assert.equal(attempts, change === 'refused' ? 2 : 1)
  }
})

test('skip an existing canopy chest and refuse new storage on leaves even at floor height', async () => {
  const { bot, items, opened, put } = fixture()
  bot.entity.position = new Vec3(3, 11, 0)
  put(new Vec3(4, 11, 0), 'chest')
  items.push({ name: 'chest', count: 2, type: 2 })
  const lookup = bot.blockAt
  bot.blockAt = p => [10, 0].includes(p.y)
    ? { position: p, name: 'oak_leaves', boundingBox: 'block' } : lookup(p)
  const result = await unload(bot, {}, bot.game, items[0], {
    active: () => true,
    move(p) { assert.equal(p.y, 1); bot.entity.position = p; return true },
  })
  assert.equal(result.reason, 'no-storage-site')
  assert.deepEqual(opened, [])
  assert.equal(bot.findBlocks().length, 1)
})
