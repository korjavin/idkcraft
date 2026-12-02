'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { setup, names, key } = require('./fixtures/fleet-castle')
const shelter = require('../src/dirt-shelter')
const shaft = require('../src/shaft-egress')
const record = require('../src/shaft-egress-record')
const home = require('../src/behaviours/home')
const fleet = require('../src/fleet-castle')
const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture(t) {
  const { client, blocks } = setup(t), { bot, ctx, ticker, item } = client(names[0])
  ticker.work()
  bot.supportsGuardedDig = true
  bot.health = bot.food = 20
  bot.players = {}
  bot.entities = {}
  bot.time.timeOfDay = 15000
  Object.assign(bot.game, { minY: 0, height: 100 })
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.entity.onGround = true
  Object.assign(item, { name: 'dirt', count: 4 })
  bot.inventory.items = () => item.count ? [item] : []
  const ids = { dirt: 10, air: 0, stone: 1, grass_block: 9 }
  bot.registry = { blocksByName: Object.fromEntries(Object.entries(ids).map(([name, defaultState]) => [name, { defaultState }])) }
  const old = bot.blockAt
  bot.blockAt = function (p) {
    const b = old.call(this, p)
    return b && { ...b, stateId: ids[b.name], shapes: b.name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }
  }
  ctx.castle = { ...fleet.publish(bot, fleet.begin(bot), { site: { x: 80, y: 64, z: 80 }, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  ctx.step = 'shelter'
  ctx.stepStatus = 'running'
  const ops = []
  bot.lookAt = async () => {}
  bot.equip = async i => { bot.heldItem = i }
  bot.pathfinder.setGoal = function (g) {
    this.goal = g
    if (g) bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
  }
  bot.setControlState = (control, v) => {
    if (control !== 'jump' || !v) return
    bot.entity.onGround = false
    bot.entity.position.y += 1.15
  }
  bot.dig = async (b, _look, _face, safe, guard) => {
    assert.equal(safe(), true)
    assert.equal(guard.consume(), true)
    assert.ok(record.read(bot, shelter.FILE)?.pending || record.read(bot, '.shelter-shaft-egress')?.pending)
    assert.equal(b.stateId, guard.expectedStateId)
    blocks.set(key(b.position), 'air')
    ops.push(['dig', b.position.y])
  }
  bot._placeBlockWithOptions = bot.placeBlock = async (b, face, { canPlace }) => {
    assert.equal(canPlace(), true)
    assert.ok(record.read(bot, shelter.FILE).pending)
    const p = b.position.plus(face)
    assert.equal(bot.blockAt(p).stateId, 0)
    blocks.set(key(p), 'dirt')
    item.count--
    ops.push(['place', p.y])
    if (!bot.entity.onGround) {
      bot.entity.position.y = p.y + 1
      bot.entity.onGround = true
    }
  }
  const start = () => { home.shelter(bot, ctx, null, {}); return record.read(bot, shelter.FILE) }
  const tick = async (c = ctx) => { shaft.tick(bot, c, Date.now(), true); await flush(); return record.read(bot, shelter.FILE) }
  return { bot, ctx, blocks, item, start, tick, ops }
}

test('normal night shelters in a recorded column and restores each original block from actual packed dirt', async t => {
  const { bot, ctx, start, tick, item, ops } = fixture(t)
  const armed = start()
  assert.equal(armed?.open, 0)
  assert.equal(armed?.pending, null)
  assert.deepEqual(ops, [])
  for (let i = 0; i < 10 && !ctx.inShelter; i++) await tick()
  assert.equal(ctx.inShelter, true)
  assert.equal(bot.entity.position.y, 61)
  assert.deepEqual(ops, [['dig', 63], ['dig', 62], ['dig', 61], ['place', 63]])
  bot.time.timeOfDay = 1000
  for (let i = 0; i < 12 && await tick(); i++) {}
  assert.equal(record.read(bot, shelter.FILE), null)
  assert.equal(record.read(bot, '.shelter-shaft-cap'), null)
  assert.deepEqual(ops.slice(4), [['dig', 63], ['place', 61], ['place', 62], ['place', 63]])
  assert.equal(item.count, 0)
  assert.deepEqual(bot.entity.position.toArray(), [0.5, 64, 0.5])
})

test('cold interruption after every open prefix restores only confirmed dirt from the recorded exterior', async t => {
  for (let depth = 0; depth <= 3; depth++) await t.test(String(depth), async t => {
    const { bot, ctx, start, tick, ops } = fixture(t)
    const j = start()
    for (let i = 0; i < depth; i++) await tick()
    assert.equal(record.read(bot, shelter.FILE).open, depth)
    const cold = { ...ctx, shelter: null }
    for (let i = 0; i < 6 && await tick(cold); i++) {}
    assert.equal(record.read(bot, shelter.FILE), null)
    assert.deepEqual(ops.map(v => v[0]), [...Array(depth).fill('dig'), ...Array(depth).fill('place')])
    for (let i = 1; i <= 3; i++) assert.equal(bot.blockAt(shelter.column(j, i)).name, 'dirt')
    assert.deepEqual(bot.entity.position.toArray(), [0.5, 64, 0.5])
  })
})

test('cold lower chamber can recover either before or after a confirmed cap', async t => {
  for (const sealed of [false, true]) await t.test(sealed ? 'capped' : 'open', async t => {
    const { bot, ctx, start, tick, ops } = fixture(t)
    const j = start()
    for (let i = 0; i < 4; i++) await tick()
    assert.equal(bot.entity.position.y, 61)
    if (sealed) await tick()
    // The restarted bridge has no active native path after the landing.
    bot.pathfinder.goal = null
    const cold = { ...ctx, shelter: null, temporaryEgressGoal: null }
    if (sealed) {
      await tick(cold)
      assert.equal(cold.inShelter, true)
      assert.equal(ops.length, 4)
      bot.time.timeOfDay = 1000
    }
    for (let i = 0; i < 12 && await tick(cold); i++) {}
    assert.equal(record.read(bot, shelter.FILE), null)
    for (let i = 1; i <= 3; i++) assert.equal(bot.blockAt(shelter.column(j, i)).name, 'dirt')
    assert.deepEqual(bot.entity.position.toArray(), [0.5, 64, 0.5])
  })
})

test('interrupted acknowledgment of an actual dig cannot claim the air on restart', async t => {
  const { bot, ctx, start, tick, blocks, ops } = fixture(t)
  const j = start(), first = shelter.column(j, 1)
  const dig = bot.dig
  bot.dig = async (...args) => { await dig(...args); return new Promise(() => {}) }
  await tick()
  const pending = record.read(bot, shelter.FILE)
  assert.equal(pending.pending, 'dig')
  assert.equal(pending.open, 0)
  assert.equal(blocks.get(key(first)), 'air')
  bot.time.timeOfDay = 1000
  await tick({ ...ctx, shelter: null })
  assert.deepEqual(record.read(bot, shelter.FILE), pending)
  assert.deepEqual(ops, [['dig', 63]])
})

test('unguarded terrain, unearned stock and conflicting estate cannot admit routine digging', async t => {
  for (const condition of ['stock', 'surface grass', 'unknown', 'estate', 'peer', 'water', 'unwritable']) await t.test(condition, t => {
    const { bot, ctx, item, blocks, ops } = fixture(t)
    if (condition === 'stock') item.count = 3
    if (condition === 'unknown') bot.unloaded = true
    if (condition === 'water') bot.entity.isInWater = true
    if (condition === 'estate') ctx.farmBuild = { site: { x: 0, y: 64, z: 0 } }
    if (condition === 'peer') bot.players.peer = { entity: { position: new Vec3(0.5, 64, 0.5) } }
    if (condition === 'surface grass') for (const [x, z] of [[0, 1], [1, 0], [0, -1], [-1, 0]]) blocks.set(key(new Vec3(x, 63, z)), 'grass_block')
    if (condition === 'unwritable') t.mock.method(record, 'write', () => false)
    assert.equal(shaft.startDirtShelter(bot, ctx, Date.now()), false)
    assert.equal(record.read(bot, shelter.FILE), null)
    assert.deepEqual(ops, [])
  })
})

test('before the first packet ownership, stock and every measured witness stay current', async t => {
  for (const condition of ['stop', 'hostile', 'foreign goal', 'estate', 'foundation', 'reference', 'stock', 'project', 'world']) await t.test(condition, async t => {
    const { bot, ctx, start, tick, item, blocks, ops } = fixture(t)
    const j = start()
    bot.lookAt = async () => {
      if (condition === 'stop') ctx.paused = true
      if (condition === 'hostile') bot.entities.mob = { name: 'zombie', position: new Vec3(0.5, 64, 4.5) }
      if (condition === 'foreign goal') bot.pathfinder.goal = { x: 10 }
      if (condition === 'estate') ctx.farmBuild = { site: { x: 0, y: 64, z: 0 } }
      if (condition === 'foundation') blocks.set(key(shelter.column(j, 4)), 'air')
      if (condition === 'reference') blocks.set(key(shelter.column(j, 2).offset(j.dx, 0, j.dz)), 'stone')
      if (condition === 'stock') item.count = 1
      if (condition === 'project') ctx.castle.fleetProject++
      if (condition === 'world') bot.game.dimension = 'the_nether'
    }
    await tick()
    assert.deepEqual(ops, [])
    assert.deepEqual(record.read(bot, shelter.FILE), j)
  })
})

test('losing surplus stock reverses an acknowledged prefix with only remaining actual dirt', async t => {
  const { start, tick, item, ops } = fixture(t)
  start()
  await tick()
  item.count = 1
  for (let i = 0; i < 5 && await tick(); i++) {}
  assert.deepEqual(ops, [['dig', 63], ['place', 63]])
  assert.equal(item.count, 0)
})

test('same fleet generation completes its restoration across project phase advancement', async t => {
  const { ctx, bot, start, tick, ops } = fixture(t)
  start()
  for (let i = 0; i < 10 && !ctx.inShelter; i++) await tick()
  assert.equal(record.read(bot, shelter.FILE).capped, true)
  ctx.castle.phase = 'body'
  assert.equal(shaft.reserved(bot, ctx), true)
  for (let i = 0; i < 12 && await tick(); i++) {}
  assert.deepEqual(ops.slice(4), [['dig', 63], ['place', 61], ['place', 62], ['place', 63]])
  assert.equal(record.read(bot, shelter.FILE), null)
  assert.equal(shaft.startDirtShelter(bot, ctx, Date.now() + 60000), false)
})

test('in daylight an ambiguous receipt can release only a verified independent grounded exterior', async t => {
  const { ctx, bot, blocks, start, tick, ops } = fixture(t)
  const j = start(), first = shelter.column(j, 1)
  blocks.set(key(first), 'air')
  const pending = { ...j, pending: 'dig' }
  assert.equal(record.write(bot, shelter.FILE, pending), true)
  bot.time.timeOfDay = 1000
  const away = new Vec3(-0.5, 64, 0.5)
  blocks.set(key(away.offset(0, -1, 0)), 'air')
  const noExit = { ...ctx }
  await tick(noExit)
  assert.deepEqual(bot.entity.position.toArray(), [0.5, 64, 0.5])
  blocks.set(key(away.offset(0, -1, 0)), 'dirt')
  const cold = { ...ctx }
  await tick(cold)
  assert.deepEqual(bot.entity.position.toArray(), away.toArray())
  await tick(cold)
  assert.equal(shaft.reserved(bot, cold), false)
  assert.deepEqual(record.read(bot, shelter.FILE), pending)
  assert.deepEqual(ops, [])
})

test('stop and reissue between ticks restores an acknowledged excavation instead of extending it', async t => {
  const { bot, ctx, start, tick, ops } = fixture(t)
  start()
  await tick()
  require('../src/step').nextStepGen(ctx)
  for (let i = 0; i < 6 && await tick(); i++) {}
  assert.deepEqual(ops, [['dig', 63], ['place', 63]])
  assert.equal(record.read(bot, shelter.FILE), null)
})

test('a replaced or unreadable construction journal cannot authorize another write', async t => {
  for (const corrupt of [false, true]) await t.test(corrupt ? 'malformed' : 'different owner', async t => {
    const { ctx, bot, start, tick, ops } = fixture(t)
    const j = start(), other = corrupt ? { invalid: true } : { ...j, owner: 'another builder' }
    record.write(bot, shelter.FILE, other)
    // An already running executor and a newly started one both leave it alone.
    await tick()
    await tick({ ...ctx })
    assert.deepEqual(ops, [])
    assert.deepEqual(record.read(bot, shelter.FILE), other)
  })
})

test('invalid construction data cannot reopen its sealed cap through legacy natural-shaft admission', async t => {
  for (const bad of [{ invalid: true }, false, 0, '', 'foreign owner', 'older generation']) await t.test(JSON.stringify(bad), async t => {
    const { ctx, bot, blocks, item, start, tick, ops } = fixture(t)
    item.count = 64
    bot.registry.itemsByName = { dirt: {} }
    start()
    for (let i = 0; i < 10 && !ctx.inShelter; i++) await tick()
    const j = record.read(bot, shelter.FILE)
    const file = bad === 'foreign owner' ? { ...j, owner: 'another builder' } :
      bad === 'older generation' ? { ...j, generation: j.generation + 1 } : bad
    record.write(bot, shelter.FILE, file)
    bot.time.timeOfDay = 1000
    const cold = { ...ctx, inShelter: false, shelter: null, step: 'castle', stepStatus: 'failed:castle-surface-route' }
    for (let i = 0; i < 3; i++) await tick(cold)
    assert.equal(shaft.reserved(bot, cold), true)
    assert.equal(ops.length, 4)
    assert.equal(blocks.get(key(shelter.column(j, 1))), 'dirt')
    assert.deepEqual(record.read(bot, shelter.FILE), file)
    assert.equal(record.read(bot, '.shelter-shaft-egress'), null)
    // An ambiguous file cannot arm another fresh construction outside, and
    // must not take ownership of normal daytime surface work elsewhere.
    bot.entity.position = new Vec3(3.5, 64, 0.5)
    assert.equal(shaft.reserved(bot, cold), false)
    bot.time.timeOfDay = 15000
    cold.step = 'shelter'
    assert.equal(shaft.startDirtShelter(bot, cold, Date.now()), false)
    assert.deepEqual(record.read(bot, shelter.FILE), file)
  })
})

test('a genuine late acknowledgment after stop records only the original pending episode', async t => {
  for (const replace of [false, true]) await t.test(replace ? 'replacement journal' : 'same original journal', async t => {
    const { ctx, bot, start, tick, ops } = fixture(t)
    start()
    let acknowledge
    const prior = bot.dig
    bot.dig = async (...args) => { await prior(...args); await new Promise(resolve => { acknowledge = resolve }) }
    await tick()
    const pending = record.read(bot, shelter.FILE)
    assert.equal(pending.pending, 'dig')
    assert.deepEqual(ops, [['dig', 63]])
    ctx.paused = true
    shaft.suspend(bot, ctx)
    const replacement = { ...pending, id: require('node:crypto').randomUUID() }
    if (replace) record.write(bot, shelter.FILE, replacement)
    const cold = { ...ctx, paused: false }
    await tick(cold) // cache the immutable pending row while no ACK is available
    acknowledge()
    await flush()
    const observed = record.read(bot, shelter.FILE)
    assert.deepEqual(observed, replace ? replacement : { ...pending, pending: null, open: 1, restore: true })
    assert.deepEqual(ops, [['dig', 63]])
    if (!replace) {
      // The next process may consume that actual durable receipt.
      await shaft.tick(bot, cold, Date.now() + 5000, true)
      await shaft.tick(bot, cold, Date.now() + 5100, true)
      await flush()
      assert.deepEqual(ops, [['dig', 63], ['place', 63]])
    }
  })
})

test('an independently confirmed legacy cap can still open beside an unreadable construction record', async t => {
  const { ctx, bot, start, tick, item, ops } = fixture(t)
  item.count = 64
  bot.registry.itemsByName = { dirt: {} }
  start()
  for (let i = 0; i < 10 && !ctx.inShelter; i++) await tick()
  const j = record.read(bot, shelter.FILE), cap = bot.blockAt(shelter.column(j, 1))
  assert.equal(record.receipt(bot, cap, ctx.castle.fleetId), true)
  record.write(bot, shelter.FILE, false)
  bot.time.timeOfDay = 1000
  const cold = { ...ctx, inShelter: false, shelter: null, step: 'castle', stepStatus: 'failed:castle-surface-route' }
  for (let i = 0; i < 3 && ops.length === 4; i++) await tick(cold)
  assert.deepEqual(ops[4], ['dig', 63])
  assert.equal(record.read(bot, shelter.FILE), false)
  assert.ok(record.read(bot, '.shelter-shaft-egress'))
})
