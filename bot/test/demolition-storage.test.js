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
test('reach storage ten blocks from the perimeter and skip more distant chests', async () => {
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
