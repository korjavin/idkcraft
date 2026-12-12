'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const temporary = require('../src/behaviours/temporary-water')
const { waterUpRun } = require('../src/behaviours/waterup')
const { handleChunkEvent } = require('../src/bridge/chunks')
const { installLook, yawPitchFor } = require('../src/bridge/look')

process.env.BOT_BODY = 'baritone'
const drain = () => new Promise(resolve => setImmediate(resolve))

// bridge/look.js lookAt waits for look.at, activateItem is synchronous.
// bridge/chunks.js supplies prismarine block properties and blockUpdate.
function fixture() {
  const bot = new EventEmitter()
  const cell = new Vec3(0, 3, 0)
  const wall = new Vec3(1, 3, 0)
  const water = { name: 'water', position: cell, getProperties: () => ({ level: '0' }) }
  const blocks = new Map([[wall.toString(), { name: 'stone', position: wall }]])
  const full = { name: 'water_bucket', count: 2 }
  const empty = { name: 'bucket', count: 0 }
  const uses = []
  const column = {}
  Object.assign(bot, {
    world: { getColumnAt: () => column },
    pathfinder: { isMoving: () => false },
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 0, 0.5), onGround: true },
    inventory: { items: () => [full, empty].filter(i => i.count) },
    heldItem: full,
    blockAt: p => blocks.get(p.toString()) || { name: 'air', position: p },
    equip: async i => { bot.heldItem = i },
    lookAt: async point => Object.assign(bot.entity, yawPitchFor(bot.entity.position.offset(0, 1.62, 0), point)),
    activateItem: (off, options) => {
      assert.equal(off, false)
      assert.equal(options.canActivate(), true)
      uses.push(options.expectedItem)
    },
  })
  const A = { dest: cell, ref: bot.blockAt(wall), face: [-1, 0, 0] }
  const st = { phase: 'pourA', combo: { A }, equipDone: true, sources: [], waited: 0 }
  const ctx = { recovery: { st } }
  const confirm = () => {
    full.count--
    empty.count++
    blocks.set(cell.toString(), water)
    bot.heldItem = empty
  }
  return { bot, cell, st, ctx, water, blocks, uses, full, empty, confirm }
}

test('abort before aim cancels use, even after a replacement recovery starts', async () => {
  const { bot, ctx, uses } = fixture()
  assert.equal(waterUpRun(bot, ctx), 'running')
  ctx.recovery = { st: {} }
  await drain()
  assert.deepEqual(uses, [])
  assert.equal(temporary.observe(bot).length, 0)
})

test('abort after activation still verifies, defers during stop, and scoops only once safe', async () => {
  const { bot, ctx, cell, confirm, uses, blocks } = fixture()
  waterUpRun(bot, ctx)
  await drain()
  assert.deepEqual(uses, ['water_bucket'])
  ctx.recovery = null
  ctx.paused = true
  confirm()
  assert.equal(temporary.cleanup(bot, ctx), false)
  assert.equal(temporary.owns(bot, cell), true)
  ctx.paused = false
  assert.equal(temporary.cleanup(bot, ctx), true)
  await drain()
  assert.deepEqual(uses, ['water_bucket', 'bucket'])
  blocks.clear()
  assert.equal(temporary.cleanup(bot, ctx), false)
  assert.equal(temporary.reserved(bot, cell), false)
})

test('no foreign water, missing level, flow or source without inventory transition', () => {
  for (const level of [undefined, 1, 8, 0]) {
    const { bot, ctx, cell, st, blocks, confirm } = fixture()
    assert.ok(temporary.beginPour(bot, ctx, cell, st))
    if (level !== 0) confirm()
    blocks.set(cell.toString(), { name: 'water', metadata: level })
    assert.equal(temporary.owns(bot, cell), false)
    assert.equal(temporary.beginPour(bot, ctx, cell, st), false)
  }
})

test('a replaced source, intercepted ray or world switch revokes permission', () => {
  const { bot, cell, ctx, st, confirm, blocks, water } = fixture()
  assert.ok(temporary.beginPour(bot, ctx, cell, st))
  confirm()
  assert.ok(temporary.canScoop(bot, cell))
  blocks.set(new Vec3(0, 2, 0).toString(), water)
  assert.equal(temporary.canScoop(bot, cell), false)
  bot.emit('blockUpdate', water, { position: cell, name: 'air' })
  assert.equal(temporary.owns(bot, cell), false)
  const other = fixture()
  temporary.beginPour(other.bot, other.ctx, cell, other.st)
  other.confirm()
  other.bot.game.dimension = 'the_end'
  assert.equal(temporary.owns(other.bot, cell), false)
})

test('arrival cannot activate a swapped full bucket, even with stale equipDone', async () => {
  const { bot, cell, ctx, st, confirm, full, uses } = fixture()
  temporary.beginPour(bot, ctx, cell, st)
  confirm()
  bot.entity.position = cell.offset(0.5, 0, 0.5)
  st.phase = 'traverse'
  st.combo.B = { dest: cell, below: cell.offset(0, -1, 0) }
  st.sources = [cell]
  st.faced = true
  bot.heldItem = full
  waterUpRun(bot, ctx)
  assert.equal(st.phase, 'strip')
  assert.equal(st.equipDone, false)
  await drain()
  assert.deepEqual(uses, [])
})

test('failed strip retains the source, blocks a new pour and yields during bounded retries', async () => {
  const { bot, cell, ctx, st, confirm, empty, full, uses } = fixture()
  temporary.beginPour(bot, ctx, cell, st)
  confirm()
  assert.ok(temporary.owns(bot, cell))
  st.phase = 'stripFail'
  st.stripLeft = [cell]
  st.equipDone = false
  st.pendingFail = 'failed:no-rise'
  empty.count = 0
  bot.heldItem = full
  waterUpRun(bot, ctx)
  assert.equal(waterUpRun(bot, ctx), 'failed:no-rise')
  ctx.recovery = null
  assert.equal(temporary.beginPour(bot, ctx, cell.offset(0, 1, 0), {}), false)
  assert.equal(temporary.cleanup(bot, ctx), false)
  empty.count++
  const now = Date.now()
  let productive = 0
  for (let t = 0; t < 12; t++) {
    if (!temporary.cleanup(bot, ctx, now + t * 1000)) productive++
    await drain()
  }
  assert.deepEqual(uses, ['bucket', 'bucket', 'bucket'])
  assert.equal(productive, 9)
})

test('preemption or swapped hand during deferred aim prevents a click', async () => {
  for (const stop of [true, false]) {
    const { bot, ctx, st, cell, full, confirm, uses } = fixture()
    temporary.beginPour(bot, ctx, cell, st)
    confirm()
    ctx.recovery = null
    assert.ok(temporary.cleanup(bot, ctx))
    if (stop) ctx.paused = true
    else bot.heldItem = full
    await drain()
    assert.deepEqual(uses, [])
  }
})

test('deferred equip releases its lock on cancellation and keeps the source available', async () => {
  const { bot, cell, ctx, st, confirm, full, uses } = fixture()
  temporary.beginPour(bot, ctx, cell, st)
  confirm()
  ctx.recovery = null
  bot.heldItem = full
  assert.ok(temporary.owns(bot, cell))
  const now = Date.now()
  assert.ok(temporary.cleanup(bot, ctx, now + 180000))
  assert.equal(ctx.equipInFlight, true)
  ctx.paused = true
  await drain()
  assert.equal(ctx.equipInFlight, false)
  assert.deepEqual(uses, [])
  assert.ok(temporary.owns(bot, cell))
})

test('a late successful scoop keeps the original bucket baseline across retries', async () => {
  const { bot, cell, ctx, st, confirm, full, empty, blocks } = fixture()
  temporary.beginPour(bot, ctx, cell, st)
  confirm()
  Object.assign(st, { phase: 'strip', stripLeft: [cell], stripTries: 0 })
  waterUpRun(bot, ctx)
  await drain()
  full.count++
  empty.count--
  for (let i = 0; i < 3; i++) waterUpRun(bot, ctx)
  blocks.clear()
  await drain()
  waterUpRun(bot, ctx)
  assert.deepEqual(st.stripLeft, [])
  assert.equal(st.phase, 'strip')
})

test('a reload between observations invalidates both pending and verified sources', async () => {
  for (const verified of [false, true]) {
    for (const change of ['generation', 'column', 'world']) {
      const { bot, cell, ctx, st, confirm, uses } = fixture()
      assert.ok(temporary.beginPour(bot, ctx, cell, st))
      confirm()
      if (verified) assert.ok(temporary.owns(bot, cell))
      // bridge/chunks.js bumps gens on unload. A fresh snapshot can also
      // replace just the column or reset the whole world between ticks.
      if (change === 'generation') handleChunkEvent(bot, null, 'chunk.unloaded', { cx: 0, cz: 0 })
      if (change === 'column') {
        const replacement = {}
        bot.world.getColumnAt = () => replacement
      }
      if (change === 'world') bot.world = { ...bot.world }
      ctx.recovery = null
      assert.equal(temporary.owns(bot, cell), false, change)
      assert.equal(temporary.cleanup(bot, ctx), false)
      await drain()
      assert.deepEqual(uses, [])
    }
  }
})

test('yield to pathfinding before aim and reject resumed steering after aim or at dispatch', async () => {
  for (const when of ['before', 'after', 'dispatch']) {
    const { bot, cell, ctx, st, confirm, uses } = fixture()
    temporary.beginPour(bot, ctx, cell, st)
    confirm()
    ctx.recovery = null
    let queued
    bot.activateItem = (_, opts) => { queued = opts }
    if (when === 'before') bot.pathfinder.isMoving = () => true
    assert.equal(temporary.cleanup(bot, ctx), when !== 'before')
    if (when === 'after') bot.pathfinder.isMoving = () => true
    await drain()
    if (when === 'dispatch') {
      assert.ok(queued.canActivate())
      assert.deepEqual(queued.expectedSource, { x: cell.x, y: cell.y, z: cell.z })
      bot.entity.pitch = 0
      assert.equal(queued.canActivate(), false)
    } else assert.equal(queued, undefined)
    assert.deepEqual(uses, [])
  }
})

test('real bridge dispatches stationary scoops without a pause queue and skips resumed paths', async () => {
  for (const resume of [true, false]) {
    const { bot, cell, ctx, st, confirm } = fixture()
    temporary.beginPour(bot, ctx, cell, st)
    confirm()
    ctx.recovery = null
    const calls = []
    // bridge/look.js withBaritonePaused takes its synchronous branch
    // when stationary. The old bridge ignores extra activation arguments.
    bot.transport = { call: async method => {
      calls.push(method)
      if (method === 'look.at' && resume) bot.pathfinder.isMoving = () => true
    } }
    installLook(bot)
    assert.ok(temporary.cleanup(bot, ctx))
    await drain()
    assert.deepEqual(calls, resume ? ['look.at'] : ['look.at', 'interact.item'])
  }
})
