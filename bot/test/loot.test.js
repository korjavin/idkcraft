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
    // bridge/index.js _setGoal stores the exact goal, including null on stop.
    pathfinder: { setGoal(g) { this.goal = g; goals.push(g) } },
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
  // bridge/chunks.js supplies prismarine boundingBox or null for unloaded cells.
  bot.blockAt = p => ({ boundingBox: p.y < bot.entity.position.y ? 'block' : 'empty' })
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

test('V2 dig yields to work over a cleared column, then walks to the landed drop', async t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  const dig = bot.entity.position.offset(1, 0, 0)
  bot.entity.position = dig.offset(-1, 1, 0)
  loot.noteDig(bot, ctx, dig)
  drop(2, 'stone', 1)
  const item = bot.entities[2]
  item.position = dig.offset(0.5, 0.2, 0.5)
  bot.blockAt = p => ({ boundingBox: p.y <= (p.x === dig.x ? dig.y - 2 : dig.y) ? 'block' : 'empty' })
  bot.onToss = t.mock.fn()
  if (!loot.tick(bot, ctx, false)) bot.pathfinder.setGoal({ work: true })
  await settle()
  assert.deepEqual(bot.goals, [{ work: true }])
  assert.equal(bot.onToss.mock.callCount(), 0)
  pack.pop()
  item.position = item.position.offset(0, -1, 0)
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.goals.at(-1).y, dig.y - 1)
})

test('V2 dig skips an unknown nearer floor and cancels only its own walk on support loss', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  pack.pop()
  drop(2, 'stone', 1)
  drop(3, 'stone', 3)
  const far = bot.entities[3].position
  bot.blockAt = p => p.x === far.x ? { boundingBox: p.y < far.y ? 'block' : 'empty' } : null
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.goals.at(-1).x, far.x)
  bot.blockAt = () => null
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.lastGoalKey, '')
  bot.pathfinder.setGoal({ work: true })
  ctx.lastGoalKey = 'work'
  const expired = ctx.loot.at + loot.LOOT_MS + 1
  t.mock.method(Date, 'now', () => expired)
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.equal(loot.active(ctx), false)
  assert.equal(bot.pathfinder.goal.work, true)
  assert.equal(ctx.lastGoalKey, 'work')
})

test('V2 dig can walk over a closed top trapdoor but not its vertical open panel', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  pack.pop()
  drop(2, 'stone', 2)
  const Block = require('prismarine-block')(require('minecraft-data')('26.1.2'))
  let open = true
  bot.blockAt = () => Block.fromProperties('oak_trapdoor', { half: 'top', open, waterlogged: false }, 0)
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.deepEqual(bot.goals, [])
  open = false
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.pathfinder.goal.x, bot.entities[2].position.x)
})

test('V2 dig above a deep shaft expires without walking or making room', async t => {
  const { bot, ctx, drop } = fullPack(t)
  drop(2, 'stone', 2)
  const dig = bot.entities[2].position
  bot.blockAt = p => ({ boundingBox: p.y < dig.y - (p.x === dig.x ? 20 : 0) ? 'block' : 'empty' })
  bot.onToss = t.mock.fn()
  const start = ctx.loot.at
  let elapsed = 0
  t.mock.method(Date, 'now', () => start + elapsed)
  for (; elapsed <= loot.LOOT_MS + 1000; elapsed += 1000) {
    assert.equal(loot.tick(bot, ctx, false), false)
    await settle()
  }
  assert.equal(loot.active(ctx), false)
  assert.deepEqual(bot.goals, [])
  assert.equal(bot.onToss.mock.callCount(), 0)
})

test('V2 dig rechecks support after looking and before tossing', async t => {
  const { bot, ctx, drop } = fullPack(t)
  drop(2, 'bone', 3)
  bot.look = async () => { bot.blockAt = () => null }
  bot.onToss = t.mock.fn()
  assert.ok(loot.tick(bot, ctx, false))
  await settle()
  assert.equal(bot.onToss.mock.callCount(), 0)
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.equal(bot.pathfinder.goal, null)
})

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

test('V2 crop pickup stays above the farmland even with dirt below the drop', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  pack.pop()
  drop(2, 'wheat', 2)
  const item = bot.entities[2]
  item.position = item.position.offset(0, -1 / 16, 0)
  let above = 'air'
  bot.blockAt = p => ({ name: p.y === 63 ? 'farmland' : p.y < 63 ? 'dirt' : above,
    boundingBox: p.y < 64 || above !== 'air' ? 'block' : 'empty' })
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.pathfinder.goal.y, 64)
  assert.equal(item.position.y, 63.9375)
  above = 'stone'
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.equal(bot.pathfinder.goal, null)
})

test('food pickup approaches the harvested air cell instead of a nearer planted row', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  pack.pop()
  ctx.step = 'foodRecovery'
  ctx.foodRecovery = { valid: true, harvest: { replant: { x: 10, y: 63, z: 10, seed: 'carrot' } } }
  drop(2, 'wheat', 1)
  drop(3, 'carrot', 2)
  bot.entities[3].position = new Vec3(10.5, 63.9375, 10.5)
  let above = 'air'
  bot.blockAt = p => ({ name: p.y === 63 ? 'farmland' : p.y < 63 ? 'dirt' : p.x === 9 ? 'wheat' : above,
    boundingBox: p.y < 64 || above !== 'air' ? 'block' : 'empty' })
  const carrot = bot.entities[3]
  delete bot.entities[3]
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.ok(!bot.pathfinder.goal)
  bot.entities[3] = carrot
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.pathfinder.goal.x, 10)
  assert.equal(bot.pathfinder.goal.y, 64)
  bot.entities[3].position = new Vec3(9.9, 64, 10.5)
  assert.ok(loot.tick(bot, ctx, false))
  assert.equal(bot.pathfinder.goal.x, 10)
  above = 'stone'
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.equal(bot.pathfinder.goal, null)
  above = 'air'
  delete bot.entities[3]
  assert.equal(loot.tick(bot, ctx, false), false)
  assert.equal(ctx.loot, null)
  assert.equal(bot.pathfinder.goal, null)
})

test('castle prep sweeps supported salvage after unloading and releases the same order', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  const castle = { fleetProject: 23, site: { x: 6, y: 64, z: 6 }, rot: 0, phase: 'prep' }
  Object.assign(ctx, { loot: null, step: 'castle', work: true, castle, body: { owner: 'work' } })
  drop(2, 'oak_planks', 7)
  assert.equal(loot.tick(bot, ctx), false)
  pack.length = 26
  const lift = t.mock.method(require('../src/behaviours/castle'), 'liftActive', st => st === castle)
  assert.equal(loot.tick(bot, ctx), false)
  assert.equal(ctx.loot, null)
  lift.mock.restore()
  assert.equal(loot.tick(bot, ctx), true)
  assert.equal(bot.pathfinder.goal.x, 15)
  delete bot.entities[2]
  assert.equal(loot.tick(bot, ctx), false)
  assert.equal(ctx.loot, null)
  assert.equal(ctx.castle, castle)
  drop(3, 'oak_planks', 7)
  assert.equal(loot.tick(bot, ctx), false)
})

test('empty prep sweep backs off the missed drops while fresh salvage stays eligible', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const castle = { fleetProject: 23, site: { x: 6, y: 64, z: 6 }, rot: 0, phase: 'prep' }
  Object.assign(ctx, { loot: null, step: 'castle', work: true, castle, body: { owner: 'work' } })
  pack.length = 26
  drop(2, 'cobblestone', 7)
  assert.equal(loot.tick(bot, ctx), true)
  now += 9000
  assert.equal(loot.tick(bot, ctx), false)
  now += 17000
  assert.equal(loot.tick(bot, ctx), false)
  drop(3, 'birch_log', 8)
  assert.equal(loot.tick(bot, ctx), true)
  assert.equal(bot.pathfinder.goal.x, 16)
  delete bot.entities[3]
  assert.equal(loot.tick(bot, ctx), false)
  now += 100000
  assert.equal(loot.tick(bot, ctx), true)
  assert.equal(bot.pathfinder.goal.x, 15)
})

test('prep salvage avoids deep drops both at selection and during a sweep', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  const castle = { fleetProject: 23, site: { x: 6, y: 64, z: 6 }, rot: 0, phase: 'prep' }
  Object.assign(ctx, { loot: null, step: 'castle', work: true, castle, body: { owner: 'work' } })
  pack.length = 26
  bot.entity.position.y += 3
  drop(2, 'andesite', 7)
  bot.entities[2].position.y = bot.entity.position.y - 3
  assert.equal(loot.tick(bot, ctx), false)
  drop(3, 'tuff', 8)
  bot.entities[3].position.y = bot.entity.position.y - 1
  assert.equal(loot.tick(bot, ctx), true)
  assert.equal(bot.pathfinder.goal.x, 16)
  bot.entities[3].position.y--
  assert.equal(loot.tick(bot, ctx), false)
  assert.equal(ctx.loot, null)
})

test('prep releases unreachable salvage immediately and skips the same drop on later sweeps', t => {
  const { bot, ctx, drop, pack } = fullPack(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const castle = { fleetProject: 23, site: { x: 6, y: 64, z: 6 }, rot: 0, phase: 'prep' }
  Object.assign(ctx, { loot: null, step: 'castle', work: true, castle, body: { owner: 'work' } })
  pack.length = 26
  drop(2, 'cobblestone', 7)
  assert.equal(loot.tick(bot, ctx), true)
  ctx.lastPathStatus = 'noPath'
  now += 1000
  assert.equal(loot.tick(bot, ctx), false)
  assert.equal(ctx.loot, null)
  ctx.lastPathStatus = 'none'
  now += 110000
  assert.equal(loot.tick(bot, ctx), false)
  drop(3, 'dirt', 8)
  assert.equal(loot.tick(bot, ctx), true)
  assert.equal(bot.pathfinder.goal.x, 16)
})
