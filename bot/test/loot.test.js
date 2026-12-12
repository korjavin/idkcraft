'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const loot = require('../src/loot')
const { installInventory, applyInventory } = require('../src/bridge/inventory')

function mkBot() {
  const goals = []
  const sheep = { id: 1, name: 'sheep', position: new Vec3(10, 64, 10) }
  return {
    goals,
    entity: { position: new Vec3(8, 64, 10) },
    entities: { 1: sheep },
    pathfinder: { setGoal: (g) => goals.push(g) },
    sheep,
  }
}

function fullPack(t) {
  // bridge/windows.js omits _syncWindow, so craft.syncInventory waits a timer.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const body = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
  const bot = mkBot()
  const ctx = {}
  // bridge/inventory.js makeItem and tossStack use window slots and update the
  // inventory before resolving. Entities.java sends itemId.getPath() as item.
  const pack = Array.from({ length: 36 }, (_, i) => ({
    slot: i + 9, name: i ? 'cobblestone' : 'oak_leaves', count: 64, stackSize: 64,
  }))
  bot.transport = { call: async (method, { slot }) => {
    if (method === 'inventory.toss') await bot.onToss(pack.find(s => s.slot === slot))
  } }
  installInventory(bot)
  bot.inventory = { items: () => pack.slice(), slots: [] }
  function drop(id, item, offset) {
    bot.entities[id] = { id, name: 'item', item, position: bot.entity.position.offset(offset, 0, 0) }
  }
  loot.noteDig(bot, ctx, bot.sheep.position)
  return { bot, ctx, drop, pack }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('V2 reclaimed toss releases to work once settled, even with closer discarded leaves', async t => {
  const { bot, ctx, drop } = fullPack(t)
  let attempts = 0
  const pending = Promise.withResolvers()
  bot.onToss = async () => { attempts++; drop(3, 'oak_leaves', 1); await pending.promise }
  drop(2, 'bone', 3)
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.goals.length, 1)
  pending.resolve()
  await settle()
  t.mock.timers.tick(1000)
  await settle()
  for (let i = 0; i < 6; i++) assert.equal(loot.tick(bot, ctx, false), false)
  assert.equal(loot.active(ctx), false)
  assert.equal(attempts, 1)
  loot.noteDig(bot, ctx, bot.sheep.position)
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  assert.equal(attempts, 2)
  assert.equal(bot.goals.at(-1).x, bot.entity.position.x + 3, 'same original target across digs')
  t.mock.timers.tick(1000)
  await settle()
})

test('V2 keeps delayed, original and unrelated drops eligible, then stacks after refill', async t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  let attempts = 0
  bot.onToss = async item => {
    attempts++
    pack.splice(pack.indexOf(item), 1)
    drop(3, item.name, 1)
  }
  assert.equal(loot.tick(bot, ctx, false), false)
  drop(2, 'oak_leaves', 3)
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  t.mock.timers.tick(1000)
  await settle()
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.goals.length, 1)
  drop(4, 'bone', 2)
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.goals.at(-1).x, bot.entity.position.x + 2)
  pack.push({ slot: 9, name: 'apple', count: 1, stackSize: 64 })
  drop(5, 'apple', 4)
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.goals.at(-1).x, bot.entity.position.x + 4)
  delete bot.entities[5]
  assert.equal(loot.tick(bot, ctx, false), false)
  await settle()
  assert.equal(attempts, 1)
})

test('V2 danger during look cancels stale toss and fresh episode rechecks slot contents', async t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  let attempts = 0
  bot.onToss = async () => { attempts++ }
  const pending = Promise.withResolvers()
  bot.look = () => pending.promise
  drop(2, 'bone', 3)
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  assert.equal(loot.tick(bot, ctx, true), false)
  loot.noteDig(bot, ctx, bot.sheep.position)
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.ok(loot.active(ctx), 'previous look yields to work without losing this dig')
  pending.resolve()
  await settle()
  bot.look = async () => { pack[0] = { ...pack[0], name: 'diamond' } }
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  assert.equal(attempts, 0)
  assert.equal(pack[0].name, 'diamond')
  assert.equal(loot.tick(bot, ctx, false), false)
})

test('V2 identifies a discard arriving after danger ended pickup', async t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  bot.onToss = async item => { pack.splice(pack.indexOf(item), 1) }
  drop(2, 'bone', 3)
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  assert.equal(loot.tick(bot, ctx, true), false)
  drop(3, 'oak_leaves', 1)
  assert.equal(loot.tick(bot, ctx, false), false)
  t.mock.timers.tick(1000)
  await settle()
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + loot.LOOT_MS)
  loot.noteDig(bot, ctx, bot.sheep.position)
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.goals.at(-1).x, bot.entity.position.x + 3)
})

test('V2 delayed equip swaps a diamond into the queued toss slot', async t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  const pending = Promise.withResolvers()
  const calls = []
  // bridge/inventory.js equip applies the returned slots before the next RPC.
  bot.transport.call = async method => {
    calls.push(method)
    if (method === 'inventory.equip') return pending.promise
  }
  installInventory(bot)
  pack.find(s => s.slot === 36).name = 'diamond'
  applyInventory(bot, { slots: pack })
  const equipped = bot.equip(bot.inventory.slots[9], 'hand')
  drop(2, 'bone', 3)
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  pending.resolve({ slots: pack.map(s => ({ ...s, slot: s.slot === 9 ? 36 : s.slot === 36 ? 9 : s.slot })) })
  await equipped
  await settle()
  assert.equal(bot.inventory.slots[9].name, 'diamond')
  assert.deepEqual(calls, ['inventory.equip'])
  assert.equal(loot.tick(bot, ctx, false), false)
})

test('kill -> walks onto each drop, logs picked/left, then releases the body', () => {
  const bot = mkBot()
  const ctx = {}
  loot.noteSwing(bot, bot.sheep)
  assert.strictEqual(loot.tick(bot, ctx, false), false) // still alive
  delete bot.entities[1]
  bot.entities[2] = { id: 2, name: 'item', position: new Vec3(10.3, 64, 10.6) }
  bot.entities[3] = { id: 3, name: 'item', position: new Vec3(11.2, 64, 9.4) }
  bot.entities[4] = { id: 4, name: 'item', position: new Vec3(40, 64, 40) } // far: not ours
  assert.strictEqual(loot.tick(bot, ctx, false), true)
  assert.strictEqual(bot.goals.length, 1)
  delete bot.entities[2]
  assert.strictEqual(loot.tick(bot, ctx, false), true)
  assert.strictEqual(bot.goals.length, 2)
  delete bot.entities[3]
  const logs = []
  const orig = console.log
  console.log = (l) => logs.push(l)
  try { assert.strictEqual(loot.tick(bot, ctx, false), false) } finally { console.log = orig }
  assert.deepStrictEqual(logs, ['loot picked n=2 left=0 free=-1'])
  assert.strictEqual(ctx.loot, null)
})

test('danger ends the pickup at once', () => {
  const bot = mkBot()
  const ctx = {}
  loot.noteSwing(bot, bot.sheep)
  delete bot.entities[1]
  bot.entities[2] = { id: 2, name: 'item', position: new Vec3(10, 64, 10) }
  const orig = console.log
  const logs = []
  console.log = (l) => logs.push(l)
  try { assert.strictEqual(loot.tick(bot, ctx, true), false) } finally { console.log = orig }
  assert.deepStrictEqual(logs, ['loot picked n=0 left=1 free=-1'])
})

test('full pack at the drop: a junk stack is tossed, then the drop is picked', async () => {
  const bot = mkBot()
  const ctx = {}
  const pack = Array.from({ length: 36 }, (_, i) => ({ name: i === 0 ? 'leaf_litter' : 'cobblestone', count: 1, type: i }))
  bot.inventory = { items: () => pack.slice(), slots: [] }
  bot.tossStack = async (s) => { pack.splice(pack.indexOf(s), 1) }
  bot.look = async () => {}
  loot.noteSwing(bot, bot.sheep)
  delete bot.entities[1]
  bot.entities[2] = { id: 2, name: 'item', position: new Vec3(8.2, 64, 10.1) }
  const orig = console.log
  const logs = []
  console.log = (l) => logs.push(l)
  try {
    assert.strictEqual(loot.tick(bot, ctx, false), true)
    for (let i = 0; i < 50 && pack.length === 36; i++) await new Promise((r) => setImmediate(r))
    assert.strictEqual(pack.length, 35, 'one stack tossed')
    assert.ok(!pack.some((s) => s.name === 'leaf_litter'), 'junk went first')
    delete bot.entities[2] // the server picks it up into the freed slot
    pack.push({ name: 'porkchop', count: 1 })
    assert.strictEqual(loot.tick(bot, ctx, false), false)
  } finally { console.log = orig }
  assert.ok(logs.includes('loot picked n=1 left=0 free=0'), logs.join('\n'))
})

test('goal reached but the drop sits 2 blocks away: walks onto it again', () => {
  const bot = mkBot()
  const ctx = {}
  loot.noteSwing(bot, bot.sheep)
  delete bot.entities[1]
  bot.entities[2] = { id: 2, name: 'item', position: new Vec3(10.5, 63.2, 10.5) }
  assert.strictEqual(loot.tick(bot, ctx, false), true)
  assert.strictEqual(bot.goals.length, 1)
  assert.strictEqual(loot.tick(bot, ctx, false), true)
  assert.strictEqual(bot.goals.length, 1, 'no re-issue inside the grace')
  ctx.loot.goalAt -= 2500 // "reached" beside it, 2 blocks off
  assert.strictEqual(loot.tick(bot, ctx, false), true)
  assert.strictEqual(bot.goals.length, 2)
  const g = bot.goals[1]
  assert.deepStrictEqual([g.x, g.y, g.z], [10, 63, 10])
})
