'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { setTimeout: sleep } = require('node:timers/promises')
const { BaritoneBot } = require('../src/bridge')
const { FakeTransport } = require('../src/bridge/transport')
const { trackPlaced } = require('../src/behaviours/util')
const { BEHAVIOURS } = require('../src/behaviours')
const retry = require('../src/bridge/placement-retry')
const water = require('../src/behaviours/water-obstacle')
const registry = require('minecraft-data')('26.1.2')
const p = new Vec3(6, 64, 5)
const torch = p.offset(-1, 0, 0)
const table = p.offset(-2, 0, 2)
const key = q => [q.x, q.y, q.z].join(',')

async function setup(t, item = 'bucket', { own = true, craft = false, batch = false, spill = !batch && item !== 'water_bucket', outlet = false } = {}) {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  const transport = new FakeTransport({
    pos: { x: 4.5, y: 64, z: 5.5, yaw: 0, pitch: 0, onGround: true },
    blocks: { '6,62,5': 'stone', '5,63,5': 'oak_planks', '4,63,4': 'stone', ...(craft && { [key(table)]: 'crafting_table' }) },
    inventory: [{ slot: 36, name: item === 'dirt' ? 'cobblestone' : 'oak_planks', count: 2 },
      { slot: 37, name: item, count: item === 'iron_ingot' ? 3 : 1 },
      { slot: 38, name: 'torch', count: 2 },
      ...(spill ? [{ slot: 40, name: 'water_bucket', count: 1 }] : []),
      ...(item === 'water_bucket' ? [{ slot: 39, name: 'bucket', count: 1 }] : [])],
    recipes: [{ grid: { iron_ingot: 3 }, result: { name: 'bucket', count: 1 } }],
    containers: { [key(table)]: { type: 'minecraft:crafting', size: 10, title: 'Crafting', slots: [] } },
  })
  const bot = new BaritoneBot(transport, { Vec3, registry, username: 'test' })
  t.after(async () => {
    if (prior === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prior
    await bot.stop()
  })
  await bot.start({ pollMs: 0 })
  const ticker = batch && require('../src').createTicker({ bot, brain: null, autonomous: true })
  const ctx = batch ? bot._tickerCtx : { step: 'castle', home: craft ? { table } : null }
  if (own) trackPlaced(bot, ctx)
  water.install(bot, ctx)
  if (batch) {
    Object.assign(ctx, { work: true, step: 'castle', castle: { site: new Vec3(0, 60, 0), blueprintVersion: 1, phase: 'lay' } })
    await bot.buildCells('castle', p.offset(0, -1, 0), [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }])
    assert.ok(!ctx.placedByBot?.has(key(p.offset(0, -1, 0))))
    await bot.equip(bot.inventory.items().find(i => i.name === 'water_bucket'), 'hand')
  } else await bot.placeBlock(bot.blockAt(p.offset(0, -2, 0)), new Vec3(0, 1, 0))

  // bridge/chunks.handleChunkEvent and bridge/inventory.handleInventoryEvent
  // consume the mod's block.update and inventory.update notifications.
  const update = (q, name, n = 0) => transport.inject('block.update', { ...q, stateId: registry.blocksByName[name].minStateId + n })
  const flow = (q, n) => update(q, 'water', n)
  // Inventory.java publishes selected plus slot diffs, independently of
  // block.update. Keep FakeTransport's subsequent equip snapshots coherent.
  const change = (slot, name) => {
    const stack = transport.state.inventory.find(i => i.slot === slot)
    stack.name = name
    transport.inject('inventory.update', { slot, item: { ...stack }, selected: bot.quickBarSlot })
  }
  if (spill) await bot.equip(bot.inventory.items().find(i => i.name === 'water_bucket'), 'hand')
  if (outlet) update(p.offset(1, 0, 0), 'dispenser', 6)
  flow(p, 0)
  flow(torch, 1)
  if (spill) change(bot.heldItem.slot, 'bucket')
  if (!batch) {
    const settled = Date.now() + 1500
    t.mock.method(Date, 'now', () => settled)
    if (spill && (item === 'iron_ingot' || item === 'dirt')) {
      // The confirmed spill outlives the empty bucket being put in storage.
      assert.equal(water.clear(bot, ctx), false)
      transport.state.inventory = transport.state.inventory.filter(i => i.slot !== 40)
      transport.inject('inventory.update', { slot: 40, item: null, selected: bot.quickBarSlot })
    }
    if (!outlet) assert.equal(retry.deferred(bot, torch, 'torch', 'water'), true)
  }
  const collect = () => {
    const slot = bot.heldItem.slot
    transport.inject('inventory.update', { slot, item: { slot, name: 'water_bucket', count: 1 } })
    update(p, 'air')
    update(torch, 'air')
  }
  return { bot, ctx, flow, update, collect, change, ticker, state: transport.state }
}

async function until(test) {
  for (let i = 0; i < 100 && !test(); i++) await sleep(20)
  assert.ok(test())
}

it('a real wet torch signal traces to an observed spill on our adjacent planned floor, then the dry torch places', async t => {
  const { bot, ctx, collect, state } = await setup(t)
  const log = t.mock.method(console, 'log')
  ctx.castle = { site: new Vec3(0, 60, 0), blueprintVersion: 1, phase: 'lay' }
  await bot.equip(bot.inventory.items().find(i => i.name === 'torch'), 'hand')
  await assert.rejects(bot.placeBlock(bot.blockAt(torch.offset(0, -1, 0)), new Vec3(0, 1, 0)), { code: 'PLACE_DEFERRED' })
  assert.equal(state.placeLog.length, 1)
  assert.ok(water.source(bot, torch).equals(p))
  assert.equal(water.clear(bot, ctx), true)
  await until(() => state.itemUses?.length)
  assert.deepEqual(state.itemUses, [{ hand: 'main', expectedItem: 'bucket', expectedSource: { ...p } }])
  collect()
  await until(() => log.mock.calls.some(c => c.arguments[0] === 'water obstacle method=bucket verified=true'))
  assert.equal(water.clear(bot, ctx), false)
  await bot.equip(bot.inventory.items().find(i => i.name === 'torch'), 'hand')
  await bot.placeBlock(bot.blockAt(torch.offset(0, -1, 0)), new Vec3(0, 1, 0))
  assert.equal(bot.blockAt(torch).name, 'torch')
})

it('crafts a missing bucket with three ingots at a usable table, then scoops', async t => {
  const { bot, ctx, collect, state } = await setup(t, 'iron_ingot', { craft: true })
  const log = t.mock.method(console, 'log')
  assert.equal(water.clear(bot, ctx), true)
  await until(() => state.itemUses?.length)
  assert.equal(bot.heldItem.name, 'bucket')
  assert.equal(bot.inventory.items().some(i => i.name === 'iron_ingot'), false)
  collect()
  await until(() => log.mock.calls.some(c => c.arguments[0] === 'water obstacle method=bucket verified=true'))
})

it('follows falling then horizontal flow and rejects a second upstream source or unknown cell', async t => {
  const { bot, flow } = await setup(t)
  const below = torch.offset(0, -1, 0)
  flow(below, 8)
  assert.ok(water.source(bot, below).equals(p))
  flow(torch.offset(-1, 0, 0), 0)
  assert.equal(water.source(bot, torch), undefined)
  assert.equal(water.source(bot, new Vec3(100, 64, 100)), undefined)
})

it('recovery fills only the source and next tick runs the normal primitive', async t => {
  const { bot, ctx, flow, state } = await setup(t, 'dirt')
  ctx.recovery = { action: 'wait', status: 'running' }
  flow(bot.entity.position.floored(), 2)
  BEHAVIOURS.wait(bot, ctx)
  await until(() => state.placeLog.length === 2)
  assert.equal(key(state.placeLog[1]), key(p))
  await until(() => bot.blockAt(p).name === 'dirt')
  BEHAVIOURS.wait(bot, ctx)
  assert.equal(ctx.recovery.st.n, 1)
})

for (const item of ['bucket', 'dirt']) {
  for (const [cause, spill, outlet] of [['unrelated water', false, false], ['dispenser', false, true], ['dispenser with coincident hand change', true, true]]) {
    it(`leaves ${cause} over owned support untouched with ${item} and runs the next recovery action`, async t => {
      const { bot, ctx, flow, state } = await setup(t, item, { spill, outlet })
      if (outlet) assert.equal(bot.blockAt(p.offset(1, 0, 0)).getProperties().facing, 'west')
      ctx.recovery = { action: 'wait', status: 'running' }
      flow(bot.entity.position.floored(), 2)
      BEHAVIOURS.wait(bot, ctx)
      await sleep(20)
      assert.equal(state.placeLog.length, 1)
      assert.equal(state.itemUses, undefined)
      assert.equal(bot.blockAt(p).name, 'water')
      assert.equal(ctx.recovery.st.n, 1)
    })
  }
}

it('no usable table yields the recovery tick', async t => {
  const { bot, ctx, flow, state } = await setup(t, 'iron_ingot')
  ctx.recovery = { action: 'wait', status: 'running' }
  flow(bot.entity.position.floored(), 2)
  BEHAVIOURS.wait(bot, ctx)
  assert.equal(ctx.recovery.st.n, 1)
  assert.equal(state.itemUses, undefined)
})

it('rechecks for a dispenser between aim and use on a confirmed spill', async t => {
  const { bot, ctx, update, state } = await setup(t)
  const look = bot.lookAt.bind(bot)
  bot.lookAt = async (...args) => {
    await look(...args)
    update(p.offset(1, 0, 0), 'dispenser', 7)
  }
  assert.equal(water.clear(bot, ctx), true)
  await until(() => bot.blockAt(p.offset(1, 0, 0)).name === 'dispenser')
  assert.equal(state.itemUses, undefined)
  assert.equal(bot.blockAt(p).name, 'water')
})

it('never adopts an unowned spill', async t => {
  const { bot, ctx } = await setup(t, 'bucket', { own: false })
  assert.equal(water.clear(bot, ctx), false)
})

it('does not adopt water that appeared while a player was in reach', async t => {
  const { bot, ctx, update, flow } = await setup(t)
  update(p, 'air')
  bot.entities[42] = { type: 'player', position: p }
  flow(p, 0)
  delete bot.entities[42]
  assert.equal(water.clear(bot, ctx), false)
})

it('protects known farms, peers, hidden, replaced and ambiguous sources', async t => {
  const { bot, ctx, update, flow } = await setup(t)
  const { WATER } = require('../src/farm-plan')
  ctx.farmBuild = { site: p.offset(-WATER.dx, 1, -WATER.dz) }
  assert.equal(water.clear(bot, ctx), false)
  ctx.farmBuild = null
  ctx.knownCastles = [{ site: p }]
  assert.equal(water.clear(bot, ctx), false)
  ctx.knownCastles = []
  update(torch.offset(0, 1, 0), 'stone')
  assert.equal(water.clear(bot, ctx), false)
  update(torch.offset(0, 1, 0), 'air')
  flow(p.offset(0, 0, 1), 0)
  assert.equal(water.clear(bot, ctx), false)
  update(p.offset(0, 0, 1), 'air')
  update(p.offset(0, -1, 0), 'dirt')
  assert.equal(water.clear(bot, ctx), false)
})

it('preemption after aim cancels use and retry backoff yields immediately', async t => {
  const { bot, ctx, state } = await setup(t)
  const look = bot.lookAt.bind(bot)
  bot.lookAt = async (...args) => { await look(...args); ctx.stepGen = 1 }
  assert.equal(water.clear(bot, ctx), true)
  await until(() => ctx.stepGen)
  assert.equal(water.clear(bot, ctx), false)
  assert.equal(state.itemUses, undefined)
})

it('drops ownership on a column replacement even if the identical water returns', async t => {
  const { bot, ctx } = await setup(t)
  const { applyChunk, unloadChunk } = require('../src/bridge/chunks')
  const cells = [torch, p, p.offset(0, -1, 0)].map(q => [q, bot.blockAt(q).stateId])
  unloadChunk(bot, 0, 0)
  applyChunk(bot, { cx: 0, cz: 0, sections: [] })
  for (const [q, state] of cells) bot.world.setBlockStateId(q, state)
  assert.ok(water.source(bot, torch).equals(p))
  assert.equal(water.clear(bot, ctx), false)
})

it('drops support proof when a same-name floor reloads before a fresh spill', async t => {
  const { bot, ctx, flow } = await setup(t)
  const { applyChunk, unloadChunk } = require('../src/bridge/chunks')
  const support = p.offset(0, -1, 0)
  const name = bot.blockAt(support).name
  unloadChunk(bot, 0, 0)
  applyChunk(bot, { cx: 0, cz: 0, sections: [] })
  bot.world.setBlockStateId(support, registry.blocksByName[name].defaultState)
  flow(p, 0)
  flow(torch, 1)
  assert.ok(ctx.placedByBot.has(key(support)))
  assert.equal(water.clear(bot, ctx), false)
})

async function wetBatch(t, mode) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const fixture = await setup(t, 'water_bucket', { batch: true })
  const { bot, change, flow, ctx } = fixture
  if (mode === 'late') now += 750
  if (mode === 'irrigation') ctx.step = 'farm'
  if (mode !== 'missing') change(bot.heldItem.slot, 'bucket')
  ctx.step = 'castle'
  if (mode === 'swap') change(39, 'water_bucket')
  if (mode === 'ambiguous') flow(p.offset(2, 0, 0), 0)
  await bot.equip(bot.inventory.items().find(i => i.name === 'torch'), 'hand')
  assert.equal(retry.wetTarget(bot), null)
  await assert.rejects(bot.placeBlock(bot.blockAt(torch.offset(0, -1, 0)), new Vec3(0, 1, 0)), { code: 'PLACE_DEFERRED' })
  assert.deepEqual(retry.wetTarget(bot), { ...torch })
  now += 1500
  return fixture
}

it('ticker reclaims a unique spill on a batch-built floor after productive dry work and allows the dry retry', async t => {
  const { bot, ctx, state, ticker, collect } = await wetBatch(t)
  const log = t.mock.method(console, 'log')
  const dry = p.offset(-2, -1, -1)
  await bot.placeBlock(bot.blockAt(dry), new Vec3(0, 1, 0))
  assert.equal(bot.blockAt(dry.offset(0, 1, 0)).name, 'torch')
  assert.equal((await ticker.tick()).decision.action, 'recover-water')
  await until(() => state.itemUses?.length)
  assert.deepEqual(state.itemUses, [{ hand: 'main', expectedItem: 'bucket', expectedSource: { ...p } }])
  collect()
  await until(() => log.mock.calls.some(c => c.arguments[0] === 'water obstacle method=bucket verified=true'))
  assert.equal(water.clear(bot, ctx), false)
  await bot.equip(bot.inventory.items().find(i => i.name === 'torch'), 'hand')
  await bot.placeBlock(bot.blockAt(torch.offset(0, -1, 0)), new Vec3(0, 1, 0))
  assert.equal(bot.blockAt(torch).name, 'torch')
})

for (const mode of ['late', 'missing', 'swap', 'ambiguous', 'irrigation']) {
  it(`rejects batch spill ownership for bucket transition ${mode}`, async t => {
    const { bot, ctx } = await wetBatch(t, mode)
    assert.equal(water.clear(bot, ctx), false)
  })
}

it('does not adopt pending ascent water even when the protection later expires', async t => {
  const { bot, ctx, update, flow } = await setup(t, 'water_bucket')
  const temporary = require('../src/behaviours/temporary-water')
  update(p, 'air')
  await bot.equip(bot.inventory.items().find(i => i.name === 'water_bucket'), 'hand')
  assert.equal(temporary.beginPour(bot, ctx, p, {}), true)
  flow(p, 0)
  temporary.observe(bot, Date.now() + 7000)
  assert.equal(temporary.reserved(bot, p), false)
  assert.equal(water.clear(bot, ctx), false)
})

it('rejects a changed aim or a new walk and caps attempts on the same spill', async t => {
  const { bot, ctx, state } = await setup(t)
  const look = bot.lookAt.bind(bot)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let attempts = 0
  bot.lookAt = async (...args) => {
    await look(...args)
    if (++attempts === 1) bot.entity.yaw += 1
    else bot._pathing = true
  }
  for (let i = 1; i <= 2; i++) {
    assert.equal(water.clear(bot, ctx), true)
    await until(() => attempts === i)
    bot._pathing = false
    now += 5000
  }
  assert.equal(water.clear(bot, ctx), false)
  assert.equal(state.itemUses, undefined)
})
