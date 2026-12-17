// idkcraft-neuc.6: chunk cache tests — FakeTransport serves a tiny world
// (stone floor, one oak tree, one water cell, all-air sections null) as
// wire-shaped chunk.get payloads; the adapter must give the sync
// mineflayer reads (blockAt/findBlocks/findBlock/world.raycast/
// canDigBlock/canSeeBlock) with prismarine-block parity, and the REAL
// gather.js find phase must run unchanged through it.
'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

const { BaritoneBot } = require('../src/bridge/index')
const { FakeTransport, NOT_IN_WORLD } = require('../src/bridge/transport')
const Vec3 = require('vec3')
const registry = require('minecraft-data')('26.1.2')
const Block = require('prismarine-block')(registry)
const gather = require('../src/behaviours/gather')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function tinyWorld() {
  const blocks = {}
  for (let x = -2; x <= 8; x++) for (let z = -2; z <= 4; z++) blocks[`${x},63,${z}`] = 'stone'
  blocks['3,64,0'] = 'oak_log'
  blocks['3,65,0'] = 'oak_log'
  blocks['3,66,0'] = 'oak_log'
  blocks['3,67,0'] = 'oak_leaves'
  blocks['1,64,1'] = 'water'
  blocks['2,63,2'] = 'bedrock' // under the floor plane, within reach of (1,64,2)
  blocks['160,64,0'] = 'oak_log' // far column (10,0): background fill only
  return blocks
}

async function rigBot(timeChunkApply) {
  const transport = new FakeTransport({
    pos: { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true },
    blocks: tinyWorld(),
  })
  const bot = new BaritoneBot(transport, { Vec3, registry, username: 'IdkBody' })
  if (timeChunkApply) bot.setChunkApplyTimer(timeChunkApply)
  await bot.start({ pollMs: 0 })
  return { transport, bot }
}

it('records synchronous application through the optional timer and preserves native chunk reads', async () => {
  const metrics = require('../src/metrics')
  const metric = metrics.client.register.getSingleMetric('idkcraft_bot_runtime_stage_seconds_total')
  const wall = async () => (await metric.get()).values.find(v => v.labels.stage === 'chunk_apply' && v.labels.clock === 'wall')?.value || 0
  const before = await wall()
  const { bot } = await rigBot(metrics.timeChunkApply)
  try {
    assert.ok(await wall() > before)
    assert.equal(bot.blockAt(new Vec3(3, 64, 0)).name, 'oak_log')
  } finally { await bot.stop() }
})

it('a failing optional observer cannot prevent applying the native column', async () => {
  for (const timer of [() => { throw Error('timer') }, () => () => { throw Error('observer') }]) {
    const { bot } = await rigBot(timer)
    try { assert.equal(bot.blockAt(new Vec3(3, 64, 0)).name, 'oak_log') } finally { await bot.stop() }
  }
})

it('uses blockAt for block definitions when the adapter has no native world', () => {
  const tinyRegistry = { blocksByName: {}, blocks: [], itemsByName: {}, items: [] }
  const bot = new BaritoneBot(new FakeTransport(), { Vec3, registry: tinyRegistry, username: 'IdkBody' })
  const pos = new Vec3(3, 64, 0)
  const block = { name: 'oak_log', boundingBox: 'block' }
  bot.blockAt = p => {
    assert.equal(p, pos)
    return block
  }
  assert.equal(bot.blockDefinitionAt(pos), block)
})

describe('bridge body column recovery', () => {
  for (const omitted of [true, false]) {
    it(`reconciles an ${omitted ? 'omitted' : 'exhausted'} body column without a push and resumes gathering`, async t => {
      t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 })
      const blocks = tinyWorld()
      delete blocks['160,64,0']
      const transport = new FakeTransport({ pos: { x: 0, y: 64, z: 0 }, blocks })
      const bot = new BaritoneBot(transport, { Vec3, registry })
      t.after(() => bot.stop())
      const call = transport.call.bind(transport)
      let lists = 0
      let reads = 0
      // Chunks.java reconcileLoaded runs on chunks.list. chunkGet rejects
      // absent entries before asking the client for a snapshot.
      transport.call = async (method, p) => {
        if (method === 'chunks.list' && ++lists === 1 && omitted) return { columns: [{ cx: -1, cz: 0 }] }
        if (method === 'chunk.get' && !p.cx && !p.cz) {
          reads++
          if (lists === 1) throw Object.assign(Error('chunk not loaded'), { code: NOT_IN_WORLD })
        }
        return call(method, p)
      }
      await bot.start({ pollMs: 0 })
      const log = new Vec3(3, 64, 0)
      t.mock.timers.tick(100)
      for (let i = 0; i < 40; i++) {
        await bot.prefetch([log, log.offset(1, 0, 0)])
        await bot.refresh()
        t.mock.timers.tick(100)
      }
      assert.equal(bot.blockAt(log), null)
      assert.deepEqual([lists, reads], [1, omitted ? 0 : 2])
      t.mock.timers.tick(1000)
      await bot.refresh()
      assert.equal(bot.blockAt(log)?.name, 'oak_log')
      const ctx = { lastGoalKey: '', stepStatus: 'running' }
      gather(bot, ctx, null, {})
      assert.ok(ctx.lastGoalKey.startsWith('gather:') || ctx.gather?.pos?.x === log.x)
      t.mock.timers.tick(10000)
      await bot.refresh()
      assert.deepEqual([lists, reads], [2, omitted ? 1 : 3])
    })
  }

  it('keeps recovery and prefetch enabled when a column number matches METHOD_NOT_FOUND', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 })
    const { transport, bot } = await rigBot()
    t.after(() => bot.stop())
    const cx = -32601
    const pos = new Vec3(cx * 16, 64, 0)
    transport.state.pos.x = pos.x
    transport.state.blocks[`${pos.x},64,0`] = 'oak_log'
    const call = transport.call.bind(transport)
    let reads = 0
    transport.call = (method, p) => {
      if (method === 'chunk.get' && p.cx === cx && ++reads <= 2) {
        // Chunks.java chunkGet includes both coordinates in NOT_IN_WORLD.
        throw Object.assign(Error(`bridge: chunk not loaded: ${p.cx},${p.cz}`), { code: NOT_IN_WORLD })
      }
      return call(method, p)
    }
    await bot.refresh()
    transport.inject('chunk.loaded', { cx, cz: 0 })
    t.mock.timers.tick(100)
    assert.equal(reads, 2)
    const neighbor = pos.offset(16, 0, 0)
    transport.state.blocks[`${neighbor.x},64,0`] = 'stone'
    await bot.prefetch([neighbor])
    assert.equal(bot.blockAt(neighbor)?.name, 'stone')
    t.mock.timers.tick(5000)
    await bot.refresh()
    assert.equal(bot.blockAt(pos)?.name, 'oak_log')
  })

  it('discards a relist raced by unload and disables unsupported relists', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 })
    const { transport, bot } = await rigBot()
    t.after(() => bot.stop())
    const call = transport.call.bind(transport)
    let lists = 0
    let reads = 0
    transport.call = async (method, p) => {
      if (method === 'chunks.list') {
        if (++lists > 1) throw Error('unknown method')
        transport.inject('chunk.unloaded', { cx: 0, cz: 0 })
      }
      if (method === 'chunk.get' && !p.cx && !p.cz) reads++
      return call(method, p)
    }
    transport.inject('chunk.unloaded', { cx: 0, cz: 0 })
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(5000)
      await bot.refresh()
    }
    assert.deepEqual([lists, reads], [2, 0])
    assert.equal(bot.blockAt(bot.entity.position), null)
  })

  it('drops old snapshots across a dimension change and skips a missing world', async t => {
    const { transport, bot } = await rigBot()
    t.after(() => bot.stop())
    const call = transport.call.bind(transport)
    const pending = Promise.withResolvers()
    let lists = 0
    transport.call = (method, p) => {
      if (method === 'chunks.list') lists++
      if (method === 'chunk.get' && p.cx === 2) return pending.promise
      return call(method, p)
    }
    const pos = new Vec3(32, 64, 0)
    const fetch = bot.prefetch([pos])
    transport.state.dimension = 'minecraft:the_nether'
    transport.state.blocks = { '3,64,0': 'stone' }
    await bot.refresh()
    pending.resolve(await call('chunk.get', { cx: 2, cz: 0 }))
    await fetch
    assert.equal(bot.blockAt(pos), null)
    assert.equal(bot.blockAt(new Vec3(3, 64, 0))?.name, 'stone')
    transport.state.pos = null
    await bot.refresh()
    assert.equal(lists, 1)
  })
})

describe('bridge chunk cache (neuc.6)', () => {
  let transport
  let bot
  beforeEach(async () => { ({ transport, bot } = await rigBot()) })
  afterEach(async () => { await bot.stop() })

  it('blockAt matches a mineflayer prismarine-block for the same stateId', () => {
    for (const [pos, name] of [
      [new Vec3(0, 63, 0), 'stone'],
      [new Vec3(3, 64, 0), 'oak_log'],
      [new Vec3(1, 64, 1), 'water'],
      [new Vec3(0, 64, 0), 'air'],
    ]) {
      const got = bot.blockAt(pos)
      assert.ok(got, `${name} at ${pos}`)
      const want = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
      assert.equal(got.name, want.name)
      assert.equal(got.type, want.type)
      assert.equal(got.stateId, want.stateId)
      assert.equal(got.hardness, want.hardness)
      assert.deepEqual(got.harvestTools, want.harvestTools)
      assert.equal(got.material, want.material)
      assert.equal(got.boundingBox, want.boundingBox)
      assert.deepEqual(got.shapes, want.shapes)
      assert.equal(got.transparent, want.transparent)
      assert.equal(got.diggable, want.diggable)
      assert.deepEqual([got.position.x, got.position.y, got.position.z], [pos.x, pos.y, pos.z])
    }
    assert.equal(bot.blockAt(new Vec3(0, 63, 0)).name, 'stone') // feet-1 probe shape (bot stands at y=64)
  })

  it('unloaded columns read null; chunk.unloaded returns a column to null', async () => {
    assert.equal(bot.blockAt(new Vec3(500, 64, 500)), null)
    assert.equal(bot.blockAt(new Vec3(3, 64, 0)).name, 'oak_log')
    transport.inject('chunk.unloaded', { cx: 0, cz: 0 })
    assert.equal(bot.blockAt(new Vec3(3, 64, 0)), null)
  })

  it('reads current block definitions without materializing blocks or treating unloaded columns as air', async () => {
    const changed = new Vec3(-1, 64, -1)
    await bot.prefetch([changed])
    const cases = [changed, new Vec3(-1, 63, -1), new Vec3(1, 64, 1)]
    const before = cases.map(p => bot.blockAt(p))
    bot.blockAt = () => { assert.fail('known state IDs should not need a full block') }
    for (const [i, pos] of cases.entries()) {
      const got = bot.blockDefinitionAt(pos)
      assert.equal(got.name, before[i].name)
      assert.equal(got.boundingBox, before[i].boundingBox)
    }
    transport.inject('block.update', { x: changed.x, y: changed.y, z: changed.z, stateId: registry.blocksByName.stone.defaultState })
    assert.equal(bot.blockDefinitionAt(changed).name, 'stone')
    transport.inject('chunk.unloaded', { cx: -1, cz: -1 })
    assert.equal(bot.blockDefinitionAt(changed), null)
  })

  it('findBlocks finds the log, respects maxDistance and count; findBlock wraps it', () => {
    const logId = registry.blocksByName.oak_log.id
    const hits = bot.findBlocks({ matching: [logId], maxDistance: 16, count: 64 })
    assert.ok(hits.length >= 3, `expected the tree, got ${hits.length}`)
    assert.deepEqual([hits[0].x, hits[0].y, hits[0].z], [3, 64, 0]) // nearest first
    const one = bot.findBlocks({ matching: [logId], maxDistance: 16, count: 1 })
    assert.equal(one.length, 1)
    const none = bot.findBlocks({ matching: [logId], maxDistance: 2, count: 64 })
    assert.equal(none.length, 0)
    const byFn = bot.findBlocks({ matching: (b) => b && b.name === 'oak_log', maxDistance: 16, count: 1 })
    assert.equal(byFn.length, 1)
    const found = bot.findBlock({ matching: [logId], maxDistance: 16 })
    assert.equal(found.name, 'oak_log')
    assert.deepEqual([found.position.x, found.position.y, found.position.z], [3, 64, 0])
  })

  it('numeric matching scans raw state ids with closure parity (nn2s)', () => {
    const logId = registry.blocksByName.oak_log.id
    const byFn = bot.findBlocks({ matching: (b) => b && b.name === 'oak_log', maxDistance: 16, count: 64 })
    const byId = bot.findBlocks({ matching: [logId], maxDistance: 16, count: 64 })
    assert.deepEqual(byId.map(String), byFn.map(String), 'raw stateId scan matches the Block scan')
    assert.ok(byId.length >= 3, `expected the tree, got ${byId.length}`)
    // useExtraInfo keeps the Block path with identical results.
    const extra = bot.findBlocks({ matching: [logId], maxDistance: 16, count: 64, useExtraInfo: true })
    assert.deepEqual(extra.map(String), byFn.map(String))
    // Single (non-array) numeric matching works too.
    assert.deepEqual(bot.findBlocks({ matching: logId, maxDistance: 16, count: 1 }).map(String),
      byFn.slice(0, 1).map(String))
  })

  it('times both native scan entry points with a fixed decision label', t => {
    const { startTickTiming, startDecisionCall } = require('../src/metrics')
    let clock = performance.now()
    t.mock.method(performance, 'now', () => clock)
    const log = t.mock.method(console, 'log', () => {})
    bot.setFindBlocksTimer(startDecisionCall)
    const timing = startTickTiming(null, bot)
    timing.enter('decision')

    let span = 300
    const options = { matching: block => {
      clock += span
      span = 0
      return block?.name === 'oak_log'
    } }
    assert.ok(bot.findBlocks(options).length)
    span = 220
    assert.equal(bot.findBlock(options).name, 'oak_log')
    timing.finish()
    assert.deepEqual(log.mock.calls.map(call => call.arguments[0]), [
      'slow decision wallMs=520 callsMs=[findBlocks=300 findBlocks=220]'
    ])
  })

  it('numeric matching agrees with the closure outside chunk (0,0) (nn2s)', async () => {
    const ext = tinyWorld()
    ext['-13,64,-11'] = 'oak_log' // column (-1,-1)
    ext['35,64,20'] = 'oak_log' // column (2,1)
    const t2 = new FakeTransport({
      pos: { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true },
      blocks: ext,
    })
    const bot2 = new BaritoneBot(t2, { Vec3, registry, username: 'IdkBody2' })
    await bot2.start({ pollMs: 0 })
    await sleep(350) // queued near columns land via the background fill
    try {
      const byFn = bot2.findBlocks({ matching: (b) => b && b.name === 'oak_log', maxDistance: 48, count: 64 })
      const byId = bot2.findBlocks({ matching: [registry.blocksByName.oak_log.id], maxDistance: 48, count: 64 })
      assert.deepEqual(byId.map(String), byFn.map(String), 'raw scan matches the Block scan in every column')
      assert.ok(byId.some((p) => p.x === -13 && p.z === -11), 'negative-column log found')
      assert.ok(byId.some((p) => p.x === 35 && p.z === 20), 'non-zero-column log found')
    } finally {
      await bot2.stop()
    }
  })

  it('cold-first numeric scan fits the 50 ms skill budget via the raw path (nn2s)', async () => {
    // A cold keeper registry carries min/maxStateId ranges, so the first
    // full-sphere scan takes the raw stateId path (no Block per cell).
    for (const n of ['oak_log', 'stone', 'dirt']) {
      const e = registry.blocksByName[n]
      assert.ok(e && typeof e.minStateId === 'number' && typeof e.maxStateId === 'number',
        `${n} carries state-id ranges`)
    }
    const t = new FakeTransport({
      pos: { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true },
      blocks: tinyWorld(),
    })
    const cold = new BaritoneBot(t, { Vec3, registry, username: 'IdkBodyCold' })
    await cold.start({ pollMs: 0 })
    try {
      let blockAtCalls = 0
      const blockAt = cold.blockAt
      cold.blockAt = (...a) => { blockAtCalls++; return blockAt.call(cold, ...a) }
      const t0 = process.hrtime.bigint()
      const hits = cold.findBlocks({ matching: [registry.blocksByName.oak_log.id], maxDistance: 32, count: 64 })
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      assert.ok(hits.length >= 3, `expected the tree, got ${hits.length}`)
      assert.equal(blockAtCalls, 0, 'raw stateId scan builds no Block per cell')
      assert.ok(ms < 50, `cold-first scan took ${ms.toFixed(1)} ms, over the 50 ms skill budget`)
    } finally {
      await cold.stop()
    }
  })

  it('numeric matching with useExtraInfo keeps the Block path (nn2s)', () => {
    let blockAtCalls = 0
    const blockAt = bot.blockAt
    bot.blockAt = (...a) => { blockAtCalls++; return blockAt.call(bot, ...a) }
    try {
      const hits = bot.findBlocks({
        matching: [registry.blocksByName.oak_log.id], maxDistance: 16, count: 64, useExtraInfo: true,
      })
      assert.ok(hits.length >= 3, `expected the tree, got ${hits.length}`)
      assert.ok(blockAtCalls > 0, 'the Block fallback builds a Block per visited cell')
    } finally {
      bot.blockAt = blockAt
    }
  })

  it('block.update flips a cell and emits blockUpdate(old, new)', async () => {
    const seen = []
    bot.on('blockUpdate', (oldB, newB) => seen.push([oldB && oldB.name, newB && newB.name]))
    assert.equal(bot.blockAt(new Vec3(2, 64, 0)).name, 'air')
    transport.inject('block.update', { x: 2, y: 64, z: 0, stateId: registry.blocksByName.stone.defaultState })
    assert.equal(bot.blockAt(new Vec3(2, 64, 0)).name, 'stone')
    assert.deepEqual(seen, [['air', 'stone']])
    // An update for an unloaded column is silent, like mineflayer.
    transport.inject('block.update', { x: 500, y: 64, z: 500, stateId: 1 })
    assert.equal(seen.length, 1)
  })

  it('only a server-confirmed native placement signals ownership after the cache update', () => {
    const seen = []
    bot.on('nativeBlockPlaced', (old, block) => seen.push([old.name, bot.blockAt(block.position).name]))
    const stateId = registry.blocksByName.stone.defaultState
    transport.inject('block.update', { x: 2, y: 64, z: 0, stateId })
    assert.deepEqual(seen, [])
    transport.inject('block.update', { x: 2, y: 65, z: 0, stateId, placedByClient: true })
    assert.deepEqual(seen, [['air', 'stone']])
  })

  it('canDigBlock: diggable+reach, liquids and bedrock refused', () => {
    bot.entity.position = new Vec3(0, 64, 0)
    assert.equal(bot.canDigBlock(bot.blockAt(new Vec3(0, 63, 0))), true) // stone underfoot
    assert.equal(bot.canDigBlock(bot.blockAt(new Vec3(1, 64, 1))), false) // water
    assert.equal(bot.canDigBlock(bot.blockAt(new Vec3(2, 63, 2))), false) // bedrock
    assert.equal(bot.canDigBlock(bot.blockAt(new Vec3(8, 63, 4))), false) // stone, out of reach
    assert.equal(bot.canDigBlock(null), false)
    assert.equal(bot.canDigBlock({ name: 'bedrock' }), false)
  })

  it('world.raycast and canSeeBlock read the same cache', () => {
    const eye = bot.entity.position.offset(0, 1.62, 0)
    const hit = bot.world.raycast(eye, new Vec3(0, -1, 0), 4)
    assert.ok(hit)
    assert.equal(hit.name, 'stone')
    assert.deepEqual([hit.position.x, hit.position.y, hit.position.z], [0, 63, 0])
    assert.equal(bot.canSeeBlock(bot.blockAt(new Vec3(3, 64, 0))), true)
    assert.equal(bot.canSeeBlock(bot.blockAt(new Vec3(0, 63, 0))), true)
  })

  it('far columns trickle in via the background fill (<=4/100 ms)', async () => {
    assert.equal(bot.blockAt(new Vec3(160, 64, 0)), null) // column (10,0), past the near radius
    await sleep(350)
    const b = bot.blockAt(new Vec3(160, 64, 0))
    assert.ok(b && b.name === 'oak_log', `background fill landed, got ${b && b.name}`)
  })

  it('chunk.loaded fetches a new column (far ones via the throttled queue)', async () => {
    transport.state.blocks['80,64,0'] = 'oak_log' // column (5,0), not listed at start
    transport.inject('chunk.loaded', { cx: 5, cz: 0 })
    await sleep(20)
    assert.equal(bot.blockAt(new Vec3(80, 64, 0)), null) // queued, not an immediate flood fetch
    await sleep(300)
    assert.equal(bot.blockAt(new Vec3(80, 64, 0)).name, 'oak_log')
  })

  it('a chunk.get reply that races chunk.unloaded is dropped, next load refetches (revmux 01 core-2)', async () => {
    const origCall = transport.call.bind(transport)
    transport.call = async (method, params) => {
      if (method === 'chunk.get') await sleep(40) // in flight long enough to race
      return origCall(method, params)
    }
    transport.state.blocks['32,64,0'] = 'oak_log' // column (2,0), near
    transport.inject('chunk.loaded', { cx: 2, cz: 0 })
    await sleep(10)
    transport.inject('chunk.unloaded', { cx: 2, cz: 0 })
    await sleep(80)
    assert.equal(bot.blockAt(new Vec3(32, 64, 0)), null, 'stale reply must not resurrect the column')
    transport.inject('chunk.loaded', { cx: 2, cz: 0 })
    await sleep(80)
    assert.equal(bot.blockAt(new Vec3(32, 64, 0)).name, 'oak_log', 'the next load refetches')
  })

  it('loaded/unloaded/loaded inside one in-flight fetch still lands the column (revmux 02 core-1)', async () => {
    const origCall = transport.call.bind(transport)
    transport.call = async (method, params) => {
      if (method === 'chunk.get') await sleep(40)
      return origCall(method, params)
    }
    transport.state.blocks['48,64,0'] = 'oak_log' // column (3,0), near
    transport.inject('chunk.loaded', { cx: 3, cz: 0 })
    await sleep(10)
    transport.inject('chunk.unloaded', { cx: 3, cz: 0 })
    transport.inject('chunk.loaded', { cx: 3, cz: 0 }) // mid-fetch reload: armed, not dropped
    await sleep(200)
    assert.equal(bot.blockAt(new Vec3(48, 64, 0)).name, 'oak_log')
  })

  it('a failed chunk.get retries once in the background and lands (revmux 03 minor)', async () => {
    const origCall = transport.call.bind(transport)
    let fails = 1
    transport.call = async (method, params) => {
      if (method === 'chunk.get' && params.cx === 4 && fails-- > 0) throw new Error('busy')
      return origCall(method, params)
    }
    transport.state.blocks['64,64,0'] = 'oak_log' // column (4,0), near
    transport.inject('chunk.loaded', { cx: 4, cz: 0 })
    await sleep(300)
    assert.equal(bot.blockAt(new Vec3(64, 64, 0)).name, 'oak_log')
  })

  it('an empty chunks.list while in world retries on the next round', async () => {
    // Fresh bot whose first list sees nothing (mod set not caught up):
    // simulate by clearing the scripted world, then restoring it.
    const saved = transport.state.blocks
    transport.state.blocks = {}
    bot._chunks.listed = false
    await bot.refresh()
    assert.equal(bot._chunks.listed, false)
    transport.state.blocks = saved
    await bot.refresh()
    assert.equal(bot._chunks.listed, true)
    assert.equal(bot.blockAt(new Vec3(3, 64, 0)).name, 'oak_log')
  })

  it('the REAL gather.js find phase runs unchanged through the adapter', () => {
    const ctx = { lastGoalKey: '', stepStatus: 'running' }
    gather(bot, ctx, null, {})
    // gather found the tree through findBlocks+blockAt and committed to it:
    // either it is walking to the nearest log or already in dig phase.
    const g = ctx.gather
    assert.ok(g, 'gather state exists')
    assert.ok(ctx.lastGoalKey.startsWith('gather:') || (g.pos && g.pos.x === 3),
      `gather committed to the tree: key=${ctx.lastGoalKey} pos=${g.pos && `${g.pos.x},${g.pos.y},${g.pos.z}`}`)
    if (g.pos) assert.deepEqual([g.pos.x, g.pos.z], [3, 0])
  })
})

// idkcraft-neuc.33: an order right after a teleport/respawn must not be
// answered from a half-filled cache (MOAT-EXIT/HOME-* failed in 1 s on v2).
describe('bridge chunk cache after a teleport (neuc.33)', () => {
  let transport
  let bot
  beforeEach(async () => { ({ transport, bot } = await rigBot()) })
  afterEach(async () => { await bot.stop() })

  it('chat with nothing pending is delivered synchronously (unchanged)', () => {
    let seen = null
    bot.on('chat', (u, m) => { seen = [u, m] })
    transport.inject('chat', { username: 'Owner', message: 'come home' })
    assert.deepEqual(seen, ['Owner', 'come home'])
  })

  it('chat waits, in order, until the near columns announced before it land', async () => {
    const origCall = transport.call.bind(transport)
    transport.call = async (method, params) => {
      if (method === 'chunk.get') await sleep(40)
      return origCall(method, params)
    }
    transport.state.blocks['20,64,20'] = 'oak_door' // column (1,1): announced by chunk.loaded only
    transport.inject('chunk.loaded', { cx: 1, cz: 1 })
    const seen = []
    bot.on('chat', (u, m) => {
      const b = bot.blockAt(new Vec3(20, 64, 20))
      seen.push([m, b && b.name])
    })
    transport.inject('chat', { username: 'Guide', message: 'come home' })
    transport.inject('chat', { username: 'Guide', message: 'stop' })
    assert.deepEqual(seen, [], 'held while the column is in flight')
    await sleep(150)
    assert.deepEqual(seen, [['come home', 'oak_door'], ['stop', 'oak_door']])
  })

  it('the hold is capped: a column that never lands cannot swallow an order', async () => {
    const origCall = transport.call.bind(transport)
    transport.call = (method, params) => (method === 'chunk.get' ? new Promise(() => {}) : origCall(method, params))
    transport.inject('chunk.loaded', { cx: 1, cz: 1 })
    let seen = null
    bot.on('chat', (u, m) => { seen = m })
    const realNow = Date.now
    try {
      transport.inject('chat', { username: 'Guide', message: 'come home' })
      await sleep(80)
      assert.equal(seen, null)
      Date.now = () => realNow() + 11000
      await sleep(80)
      assert.equal(seen, 'come home')
    } finally {
      Date.now = realNow
    }
  })

  it('the background queue fetches nearest-to-the-body first (tp: stream classified against the old pos)', async () => {
    // The new view streams in while the body still reads the old position:
    // every column is "far" and queued, the body's own column (40,0) last.
    for (const cx of [36, 44, 37, 43, 38, 42, 39, 41, 40]) transport.inject('chunk.loaded', { cx, cz: 0 })
    bot.entity.position.x = 40 * 16 + 8 // the poll catches up
    await sleep(150) // <= 2 background ticks (8 columns): FIFO would not reach (40,0)
    assert.ok(bot.blockAt(new Vec3(648, 64, 8)), 'body column fetched first')
    assert.equal(bot.blockAt(new Vec3(36 * 16, 64, 8)), null, 'the farthest still waits')
  })

  it('chunk.unloaded drops a queued fetch of that column', () => {
    transport.inject('chunk.loaded', { cx: 20, cz: 0 })
    assert.ok(bot._chunks.queued.has('20,0'))
    transport.inject('chunk.unloaded', { cx: 20, cz: 0 })
    assert.ok(!bot._chunks.queued.has('20,0'))
    assert.ok(!bot._chunks.queue.some(([cx, cz]) => cx === 20 && cz === 0))
  })

  it('a block.update that lands while its column is in flight is replayed onto the reply', async () => {
    const origCall = transport.call.bind(transport)
    transport.call = async (method, params) => {
      const r = await origCall(method, params) // snapshot first, like the mod's client-thread copy
      if (method === 'chunk.get') await sleep(40)
      return r
    }
    transport.inject('chunk.loaded', { cx: 2, cz: 2 })
    await sleep(10)
    transport.inject('block.update', { x: 40, y: 64, z: 40, stateId: registry.blocksByName.oak_door.defaultState })
    await sleep(80)
    assert.equal(bot.blockAt(new Vec3(40, 64, 40)).name, 'oak_door')
  })

  it('a cached column being re-fetched still emits blockUpdate now and keeps the update after the reply', async () => {
    const origCall = transport.call.bind(transport)
    transport.call = async (method, params) => {
      const r = await origCall(method, params)
      if (method === 'chunk.get') await sleep(40)
      return r
    }
    const seen = []
    bot.on('blockUpdate', (o, n) => seen.push(n && n.name))
    transport.inject('chunk.loaded', { cx: 0, cz: 0 }) // re-send of a cached column
    await sleep(10)
    transport.inject('block.update', { x: 3, y: 64, z: 0, stateId: 0 }) // the log is dug mid-refetch
    assert.deepEqual(seen, ['air'], 'emitted at once (placement/dig waiters)')
    await sleep(80)
    assert.equal(bot.blockAt(new Vec3(3, 64, 0)).name, 'air', 'the stale snapshot did not resurrect the log')
  })
})
