'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createJob } = require('../src/demolition')
const { evacuate } = require('../src/demolition-evacuation')

function fixture(name = 'chest', size = 27) {
  const p = new Vec3(1, 1, 0), bank = new Vec3(3, 1, 0)
  const source = Array(size).fill(null), pack = [], state = {}
  const blocks = new Map()
  const put = (q, name) => blocks.set(String(q), { name, position: q })
  put(p, name)
  put(bank, 'chest')
  const controls = { active: () => true, move: async () => false }
  const banked = []
  function take(i) {
    assert.equal(pack.length, 0)
    pack.push(source[i])
    source[i] = null
  }
  const bot = {
    game: { dimension: 'overworld', minY: 0, height: 128 },
    entity: { position: new Vec3(1, 1, 1) },
    inventory: { items: () => pack, emptySlotCount: () => 1 - pack.length },
    registry: { blocksByName: { chest: { id: 1 } } },
    findBlocks: () => [bank],
    blockAt: q => blocks.get(String(q)) || { name: 'air' },
    async openChest(b) {
      if (b.position.equals(bank)) return {
        slots: Array(27).fill(null), inventoryStart: 27, close() {},
        deposit(type, metadata, n) { banked.push(n); pack.pop() },
      }
      return { slots: source, inventoryStart: size, close() {}, withdraw(type) { take(source.findIndex(i => i?.type === type)) } }
    },
    async openFurnace() {
      return { slots: source, inventoryStart: size, close() {},
        takeInput: () => take(0), takeFuel: () => take(1), takeOutput: () => take(2) }
    },
  }
  const job = createJob(bot, new Vec3(0, 1, 0), 1)
  const run = (pos = p) => evacuate(bot, {}, job, pos, state, controls)
  return { p, bot, source, put, run, pack, controls, banked }
}
const stack = count => ({ type: 42, name: 'stone', count, stackSize: 64 })

test('drains both halves through one free slot and reopens after the last deposit', async () => {
  const { p, source, put, run, banked } = fixture('chest', 54)
  put(p.offset(-1, 0, 0), 'chest')
  source[0] = stack(5)
  source[53] = stack(7)
  assert.equal((await run()).deposited, 5)
  assert.equal((await run()).deposited, 7)
  source[1] = stack(1)
  assert.equal((await run()).ready, false)
  assert.equal((await run()).ready, true)
  assert.deepEqual(banked, [5, 7, 1])
})
test('furnace takes all three slots with the corresponding body methods', async () => {
  const { source, run, banked } = fixture('furnace', 3)
  source.splice(0, 3, stack(1), stack(2), stack(3))
  for (let i = 0; i < 3; i++) assert.equal((await run()).reason, 'progress')
  assert.equal((await run()).ready, true)
  assert.deepEqual(banked, [1, 2, 3])
})
test('interruption after withdrawal retains the batch for one retry', async () => {
  const { bot, source, run, pack, controls, banked } = fixture()
  source[0] = stack(8)
  const open = bot.openChest
  bot.openChest = async b => ({ ...await open(b), close() { controls.active = () => false } })
  assert.equal((await run()).reason, 'cancelled')
  assert.equal(pack.length, 1)
  controls.active = () => true
  bot.openChest = open
  assert.equal((await run()).deposited, 8)
  assert.equal((await run()).ready, true)
  assert.deepEqual(banked, [8])
})
test('unresolved containers and supports stay protected', async () => {
  const { bot, source, run, pack, put, p } = fixture()
  source[0] = stack(8)
  pack.push(stack(1))
  assert.equal((await run()).reason, 'inventory-full')
  bot.openChest = async () => { throw Error('locked') }
  assert.equal((await run()).reason, 'container-failed')
  put(p.offset(1, 0, 0), 'chest')
  assert.equal((await run()).reason, 'unsafe-pair')
  put(p, 'brewing_stand')
  assert.equal((await run()).reason, 'unsupported-container')
  put(p.offset(0, 1, 0), 'hopper')
  assert.equal((await run()).reason, 'container-support')
  assert.equal(source[0].count, 8)
})

// c4o4: own scaffold outside the area digs back; a container there stays out.
test('outside the area: a plain block is ready, a container is refused', async () => {
  const { put, run } = fixture()
  const out = new Vec3(9, 1, 0)
  put(out, 'cobblestone')
  assert.equal((await run(out)).ready, true)
  put(out, 'chest')
  assert.equal((await run(out)).reason, 'outside')
})

test('interruption during a batch preserves all receipts, including a rejected click that landed', async () => {
  const { bot, source, run, pack, controls, banked } = fixture()
  pack.push(stack(11))
  bot.inventory.emptySlotCount = () => 10
  source.splice(0, 3, stack(4), stack(7), stack(9))
  const visits = []
  let active = true
  controls.active = () => active
  bot.openChest = async b => {
    visits.push(b.position.x)
    if (b.position.x === 1) return {
      slots: source, inventoryStart: 27, close() {},
      withdraw(type, metadata, n) {
        const i = source.findIndex(Boolean)
        pack[0].count += n
        source[i] = null
        if (i === 1) { active = false; throw Error('reply late') }
      },
    }
    return {
      slots: Array(27).fill(null), inventoryStart: 27, close() {},
      deposit(type, metadata, n) {
        const moved = banked.length ? n : 2
        banked.push(moved)
        pack[0].count -= moved
      },
    }
  }
  assert.equal((await run()).reason, 'cancelled')
  assert.equal(pack[0].count, 22)
  assert.equal(source[2].count, 9)
  active = true
  for (const n of [2, 2, 7]) assert.equal((await run()).deposited, n)
  assert.deepEqual(visits, [1, 3, 3, 3])
  assert.equal((await run()).deposited, 9)
  assert.equal((await run()).ready, true)
  assert.equal(pack[0].count, 11)
})

test('a loaded pack leaves one recovery slot and carries each receipt through one bank walk', async () => {
  const { bot, source, run, pack, controls, banked } = fixture()
  bot.inventory.emptySlotCount = () => 3 - pack.length
  const walks = []
  controls.move = async p => { walks.push(p.x); bot.entity.position = p }
  bot.entity.position = new Vec3(-2, 1, 0)
  source.splice(0, 3, stack(3), stack(4), stack(5))
  const open = bot.openChest
  bot.openChest = async b => {
    const win = await open(b)
    if (b.position.x === 1) win.withdraw = () => {
      const i = source.findIndex(Boolean)
      pack.push(source[i])
      source[i] = null
    }
    else win.deposit = () => banked.push(pack.shift().count)
    return win
  }
  assert.equal((await run()).deposited, 3)
  assert.equal(source[2].count, 5)
  assert.equal((await run()).deposited, 4)
  assert.deepEqual(walks, [3])
  assert.deepEqual(banked, [3, 4])
})
