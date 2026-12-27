'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createJob } = require('../src/demolition')
const { start, cancel, tick } = require('../src/behaviours/demolish')

function fixture() {
  const blocks = new Map(), dug = [], items = []
  const put = (x, y, name, extra) => {
    const position = new Vec3(x, y, 0)
    blocks.set(String(position), { position, name, boundingBox: 'block', ...extra })
  }
  const bot = {
    game: { dimension: 'overworld', minY: 0, height: 20 },
    entity: { position: new Vec3(0, 1, 0) },
    inventory: { items: () => items, emptySlotCount: () => 36 - items.length },
    pathfinder: { movements: { canDig: true, scafoldingBlocks: [1] }, setGoal(g) { this.goal = g } },
    blockAt: p => blocks.get(String(p)) || { position: p, name: p.y ? 'air' : 'stone', boundingBox: p.y ? 'empty' : 'block' },
    async dig(b) { dug.push(b.position); blocks.delete(String(b.position)) },
    async equip(i) { this.heldItem = i },
    async placeBlock(b) { put(b.position.x, b.position.y + 1, this.heldItem.name) },
  }
  const ctx = { demolish: start(bot, createJob(bot, bot.entity.position, 1)) }
  return { bot, ctx, items, put, dug, blocks, run: () => tick(bot, ctx) }
}

// yurx: a walk edits nothing; after its noPath one build approach may place
// scaffold (the old one-block stair, any height), then the walk rules return.
test('a far block: no-edit walk, fast noPath, one build approach, flags restored', async () => {
  const { bot, ctx, items, put, dug, run } = fixture()
  items.push({ name: 'dirt', count: 8, type: 1 })
  put(0, 9, 'stone')
  bot.pathfinder.isMoving = () => false
  await run()
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [])
  assert.equal(bot.pathfinder.goal.build, false)
  ctx.lastPathStatus = 'noPath'
  await run()
  assert.ok(ctx.reachBuild)
  await run()
  assert.equal(bot.pathfinder.goal.build, true)
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [1])
  bot.entity.position = new Vec3(0.5, 6, 0.5) // the body towered up
  await run()
  assert.deepEqual(dug.map(String), ['(0, 9, 0)'])
  assert.equal(ctx.reachBuild, null)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [1])
})

for (const stage of ['walk', 'build']) {
  test('a peer clearing a distant target during ' + stage + ' ends the approach and exposes the next block', async () => {
    const { bot, ctx, items, put, dug, blocks, run } = fixture()
    items.push({ name: 'dirt', count: 8, type: 1 })
    put(0, 9, 'stone')
    bot.pathfinder.isMoving = () => false
    await run()
    if (stage === 'build') {
      ctx.lastPathStatus = 'noPath'
      await run()
      await run()
      assert.equal(bot.pathfinder.goal.build, true)
    }
    blocks.delete(String(new Vec3(0, 9, 0)))
    put(0, 3, 'stone') // a live rescan, absent from the old snapshot
    for (let i = 0; i < 6 && !dug.length; i++) {
      ctx.lastPathStatus = 'noPath'
      await run()
    }
    assert.deepEqual(dug.map(String), ['(0, 3, 0)'])
    assert.equal(ctx.demolish.removed, 1)
    assert.equal(ctx.demolish.skip.size, 0)
    assert.ok(!ctx.reachBuild)
    assert.ok(!bot.pathfinder.goal)
    assert.equal(Object.values(ctx.reachSummary?.by || {}).reduce((sum, b) => sum + b.ok, 0), 0)
  })
}

test('tool loss, failure to dig and cancellation cannot advance counts', async () => {
  for (const stage of ['need-tool', 'dig-unverified', 'cancel']) {
    const { bot, ctx, put, dug, run } = fixture()
    put(0, 2, 'stone', { harvestTools: { 3: true } })
    if (stage !== 'need-tool') bot.heldItem = { type: 3 }
    bot.dig = async () => {}
    if (stage === 'cancel') {
      bot.pathfinder.bestHarvestTool = () => bot.heldItem
      bot.equip = async () => cancel(bot, ctx)
      assert.equal(await run(), undefined)
      assert.equal(ctx.demolish, null)
    } else {
      await run()
      assert.equal(ctx.demolish.skip.size, 1, stage)
      assert.equal(ctx.demolish.removed, 0)
    }
    assert.deepEqual(dug, [])
  }
})

// idkcraft-olfc: one bad block or drop must not end the job.
test('a block without a tool, an unreachable block and a stuck drop are skipped; the rest is removed', async () => {
  const { bot, ctx, put, dug, run } = fixture()
  put(0, 16, 'stone'); put(-1, 2, 'stone', { harvestTools: { 3: true } })
  put(1, 2, 'stone'); put(1, 3, 'stone')
  bot.entities = { 9: { name: 'item', position: new Vec3(1, 1, 0) } }
  let result
  for (let i = 0; i < 30 && !result; i++) {
    ctx.demolish.settle = 0
    if (ctx.demolish.deadline) ctx.demolish.deadline = 1
    result = await run()
  }
  assert.deepEqual(dug.map(String), ['(1, 3, 0)', '(1, 2, 0)'])
  assert.equal(result.reason, 'partial')
  assert.equal(result.removed, 2)
  assert.equal(result.left, 2)
  const lines = []
  require('../src/behaviours/demolish').report({ chat: l => lines.push(l) }, result)
  assert.match(lines[0], /2 removed, 0 deposited, 2 left/)
})

// 4fup: no storage never ends the strip: a full pack digs on (drops stay on
// the floor), storage is retried later and once more at the end.
test('no storage: a full pack keeps digging, retries storage and reports it at the end', async () => {
  const { bot, ctx, items, put, dug, run } = fixture()
  put(0, 2, 'stone'); put(1, 2, 'stone')
  bot.registry = { blocksByName: { chest: { id: 2 } } }
  let searches = 0
  bot.findBlocks = () => { searches++; return [] }
  for (let i = 0; i < 35; i++) items.push({ name: 'stone', type: i + 1, count: 1, stackSize: 64 })
  let result
  for (let i = 0; i < 10 && !ctx.demolish.noStorage; i++) {
    if (ctx.demolish.deadline) ctx.demolish.deadline = 1
    result = await run()
  }
  assert.equal(result, undefined)
  assert.ok(ctx.demolish.noStorage)
  const tried = searches
  for (let i = 0; i < 4; i++) await run()
  assert.equal(dug.length, 2) // still full, still digging
  assert.equal(searches, tried) // no storage walk before the retry time
  ctx.demolish.storageRetry = 0
  for (let i = 0; i < 10 && !result; i++) {
    ctx.demolish.settle = 0
    if (ctx.demolish.deadline) ctx.demolish.deadline = 1
    result = await run()
  }
  assert.ok(searches > tried)
  assert.ok(['need-chest-or-wood', 'no-storage-site'].includes(result.reason), result.reason)
  assert.equal(result.removed, 2)
})

test('a block under the feet over a drop is left for later, not the end of the strip', async () => {
  const { bot, ctx, put, dug, run } = fixture()
  put(0, 2, 'stone'); put(1, 3, 'stone')
  bot.entity.position = new Vec3(0.5, 3, 0.5) // standing on (0, 2, 0), air under it
  bot.blockAt = (lookup => p => p.y === 0 && p.x === 0 ? { position: p, name: 'air', boundingBox: 'empty' } : lookup(p))(bot.blockAt)
  let result
  for (let i = 0; i < 6 && !result; i++) { ctx.demolish.settle = 0; result = await run() }
  assert.ok(dug.some(p => String(p) === '(1, 3, 0)'))
  assert.ok(!result || result.reason !== 'unsafe-footing')
  assert.ok(ctx.demolish === null || ctx.demolish.later.has('(0, 2, 0)') || dug.some(p => String(p) === '(0, 2, 0)'))
})

// d6gd: a big radius digs from the first scan batch on.
test('demolish 25: the bot walks to a top before the scan pass ends', async () => {
  const { bot, ctx, put, run } = fixture()
  ctx.demolish = start(bot, createJob(bot, bot.entity.position, 25))
  put(-25, 5, 'stone') // the strip sweep after nearby columns
  bot.pathfinder.isMoving = () => true
  for (let i = 0; i < 3; i++) await run()
  assert.notEqual(ctx.demolish.next, null) // the pass is still running
  assert.ok(bot.pathfinder.goal)
  assert.equal(bot.pathfinder.goal.x, -25)
})

test('full pack banks before digging and final sweep banks picked up drops', async () => {
  const { bot, ctx, items, put, dug, run } = fixture()
  put(0, 2, 'stone'); put(2, 1, 'chest')
  bot.registry = { blocksByName: { chest: { id: 2 } } }
  bot.findBlocks = () => [new Vec3(2, 1, 0)]
  const banked = []
  bot.openChest = async () => ({ inventoryStart: 1, slots: [null], close() {},
    deposit(type, meta, n) {
      banked.push([type, n])
      const index = items.findIndex(i => i.type === type)
      items[index].count -= n
      if (!items[index].count) items.splice(index, 1)
    } })
  for (let i = 0; i < 36; i++) items.push({ name: 'stone', type: i + 1, count: 1, stackSize: 64 })
  ctx.demolish = start(bot, ctx.demolish.area)
  for (let i = 0; i < 10; i++) await run()
  assert.equal(ctx.demolish.deposited, 10)
  assert.equal(dug.length, 0)
  await run()
  assert.equal(dug.length, 1)
  bot.entities = { 1: { name: 'item', position: new Vec3(0, 1, 0) } }
  await run()
  assert.ok(bot.pathfinder.goal)
  bot.entities = {}
  items[0].count += 3
  ctx.demolish.settle = 0
  await run()
  await run()
  assert.equal((await run()).deposited, 13)
  assert.deepEqual(banked, [...Array.from({ length: 10 }, (_, i) => [i + 1, 1]), [11, 3]])
  assert.equal(items.length, 26)
  assert.equal(items[0].count, 1)
})

test('unreachable block is left and the rest is still demolished', async () => {
  const { ctx, put, dug, run } = fixture()
  put(0, 16, 'stone'); put(1, 2, 'stone')
  await run()
  await run() // the walk to the far block starts on its own budget (fyak)
  ctx.demolish.deadline = 1
  await run()
  assert.equal(ctx.demolish.skip.size, 1)
  for (let i = 0; i < 4; i++) await run()
  assert.deepEqual(dug.map(String), ['(1, 2, 0)'])
  // After that dig the way may have changed: one more try, then it is left.
  let result
  for (let i = 0; i < 10 && !result; i++) {
    ctx.demolish.settle = 0
    if (ctx.demolish.deadline) ctx.demolish.deadline = 1
    result = await run()
  }
  assert.equal(result.reason, 'partial')
  assert.equal(result.left, 1)
})

test('drops below the floor are ignored and do not end the job', async () => {
  const { bot, ctx, put, dug, run } = fixture()
  put(0, 2, 'stone')
  bot.entities = { 7: { name: 'item', position: new Vec3(0, -1, 0) } }
  await run()
  await run()
  assert.equal(dug.length, 1)
  assert.equal(ctx.demolish.removed, 1)
  assert.equal(bot.pathfinder.goal, undefined)
})

test('incomplete cleanup is visible in the final reason', async () => {
  const { ctx, put, run } = fixture()
  // A step the job cannot dig back (an air entry is already gone, yurx).
  ctx.demolish.steps.add('(1, 1, 0)')
  put(1, 1, 'dirt', { harvestTools: { 3: true } })
  put(0, 2, 'water')
  let result
  for (let i = 0; i < 5 && !result; i++) { ctx.demolish.settle = 0; result = await run() }
  assert.equal(result.reason, 'partial-step-remains')
  assert.equal(String(result.blocker), '(0, 2, 0)')
})

// fyak: own scaffold skipped once (a failed dig) gets one more try at the
// end; a step that still cannot go is named with its reason in the log.
test('a skipped own step is retried once at the end, a lasting one is logged with its reason', async () => {
  for (const lasting of [false, true]) {
    const { bot, ctx, put, dug, run } = fixture()
    ctx.demolish.steps.add('(1, 1, 0)')
    put(1, 1, 'dirt')
    const dig = bot.dig
    let fails = lasting ? Infinity : 1
    bot.dig = async b => { if (fails-- > 0) return; return dig(b) }
    const logs = [], log = console.log
    console.log = line => logs.push(line)
    let result
    try {
      for (let i = 0; i < 8 && !result; i++) { ctx.demolish.settle = 0; result = await run() }
    } finally { console.log = log }
    assert.equal(result.reason, lasting ? 'partial-step-remains' : 'done', String(lasting))
    assert.deepEqual(dug.map(String), lasting ? [] : ['(1, 1, 0)'])
    if (lasting) assert.ok(logs.includes('demolish steps left 1,1,0:dig-failed'), logs.join('\n'))
  }
})

// g7kc: prod fell 15 blocks while demolishing at height. A block under the
// body's footprint (not only its floored cell) over a deep drop waits; a
// short step down (no fall damage) is still dug.
test('a support under the footprint over a deep drop is left; a short drop is dug', async () => {
  for (const deep of [true, false]) {
    const { bot, ctx, put, dug, run } = fixture()
    put(1, 2, 'stone')
    bot.entity.position = new Vec3(0.9, 3, 0.5) // floored (0, 3, 0), the box rests on (1, 2, 0)
    bot.blockAt = (lookup => p => deep && p.x === 1 && p.y < 2 ? { position: p, name: 'air', boundingBox: 'empty' } : lookup(p))(bot.blockAt)
    await run()
    assert.equal(dug.length, deep ? 0 : 1, String(deep))
    if (deep) assert.ok(ctx.demolish.later.has('(1, 2, 0)'))
  }
})

test('no dig in mid-air for a few ticks', async () => {
  const { bot, put, dug, run } = fixture()
  put(0, 2, 'stone')
  bot.entity.onGround = false
  await run()
  assert.equal(dug.length, 0)
  bot.entity.onGround = true
  await run()
  assert.equal(dug.length, 1)
})

// g7kc: the order outlives a death: a respawn far away walks back to the
// strip, then digs; a walk that gets no closer for 2 min ends the strip.
test('far from the site (respawn) the bot walks back, then digs; a stalled walk ends it', async () => {
  const { bot, ctx, put, dug, run } = fixture()
  put(0, 2, 'stone')
  bot.entity.position = new Vec3(500, 1, 0)
  await run()
  assert.equal(dug.length, 0)
  assert.equal(ctx.lastGoalKey, 'demolish:travel')
  assert.equal(bot.pathfinder.goal.x, 0)
  bot.entity.position = new Vec3(0, 1, 0)
  await run()
  assert.equal(dug.length, 1)
  assert.notEqual(ctx.lastGoalKey, 'demolish:travel')
  put(1, 2, 'stone')
  bot.entity.position = new Vec3(500, 1, 0)
  await run()
  ctx.demolish.travelAt -= 121000
  const result = await run()
  assert.equal(result.reason, 'site-unreachable')
})

// c4o4: a block that needs a tool the bot lacks sends it to the generic
// acquire (pack, chests incl. the fleet's loot chests, craft) before any skip;
// a helper that still has none hands its strip back at once.
test('a missing tool is acquired before the block is skipped; a helper without one ends its strip', async () => {
  const acquireMod = require('../src/behaviours/acquire')
  const real = acquireMod.acquire
  try {
    for (const outcome of ['done', 'failed:no-materials']) {
      const { bot, ctx, items, put, dug, run } = fixture()
      bot.registry = { items: { 3: { name: 'wooden_pickaxe' }, 4: { name: 'stone_pickaxe' }, 5: { name: 'golden_pickaxe' } } }
      bot.pathfinder.bestHarvestTool = () => items.find(i => i.type === 3)
      put(0, 2, 'stone', { harvestTools: { 3: true, 4: true, 5: true } })
      ctx.demolish.chests.push('(7, 1, 0)')
      ctx.demolish.team = { i: 1, current: () => true, chests: () => [], stop() {} }
      const calls = []
      acquireMod.acquire = (b, c, item, n, path, alts) => {
        calls.push([item, alts.join(',')])
        if (calls.length < 2) return 'running'
        if (outcome === 'done') items.push({ name: 'wooden_pickaxe', type: 3, count: 1 })
        return outcome
      }
      let result
      for (let i = 0; i < 8 && !result; i++) { ctx.demolish && (ctx.demolish.settle = 0); result = await run() }
      assert.deepEqual(calls[0], ['wooden_pickaxe', 'stone_pickaxe,wooden_pickaxe,golden_pickaxe'])
      assert.ok(ctx.chests.some(c => c.x === 7), 'fleet chests known to the chest rung')
      if (outcome === 'done') {
        assert.deepEqual(dug.map(String), ['(0, 2, 0)'])
        assert.equal(calls.length, 2)
      } else {
        assert.deepEqual(dug, [])
        assert.equal(result.reason, 'no-tool')
      }
    }
  } finally { acquireMod.acquire = real }
})

// 1oks: a worn harvest tool is replaced from the pack before it breaks, and
// every tool craft runs in place (ctx.craftanyLocal: own table from the
// pack), never a walk to a far table or chest the perched bot cannot reach.
function withCraftany(fake, fn) {
  const path = require.resolve('../src/behaviours/craftany')
  const real = require(path)
  require.cache[path].exports = fake
  return fn().finally(() => { require.cache[path].exports = real })
}

test('a worn pick is swapped for a crafted stone one in place; a spare or no materials skips the swap', async () => {
  for (const kase of ['swap', 'spare', 'no-mats']) {
    const { bot, ctx, items, put, dug, run } = fixture()
    bot.registry = { items: { 3: { name: 'wooden_pickaxe' }, 4: { name: 'stone_pickaxe' } } }
    const worn = { name: 'wooden_pickaxe', type: 3, count: 1, slot: 36, maxDurability: 59, durabilityUsed: 55 }
    items.push(worn)
    if (kase === 'spare') items.push({ name: 'wooden_pickaxe', type: 3, count: 1, slot: 37 })
    bot.pathfinder.bestHarvestTool = () => worn
    put(0, 2, 'stone', { harvestTools: { 3: true, 4: true } })
    const calls = [], plans = []
    const fake = (b, c, names, n) => {
      calls.push([names.join(','), n, c.craftanyLocal])
      if (calls.length < 2) return 'running'
      items.push({ name: 'stone_pickaxe', type: 4, count: 1, slot: 38 })
      return { done: true, target: 'stone_pickaxe' }
    }
    fake.planCraft = (b, c, names) => { plans.push(c.craftanyLocal); return kase === 'no-mats' ? { ok: false, fail: 'missing' } : { ok: true, target: names[0] } }
    await withCraftany(fake, async () => {
      for (let i = 0; i < 6 && ctx.demolish && !dug.length; i++) { ctx.demolish.settle = 0; await run() }
    })
    assert.deepEqual(dug.map(String), ['(0, 2, 0)'], kase)
    assert.equal(ctx.craftanyLocal, undefined, 'local flag restored')
    if (kase === 'swap') {
      assert.deepEqual(calls, [['stone_pickaxe,wooden_pickaxe', 1, true], ['stone_pickaxe,wooden_pickaxe', 1, true]])
      assert.ok(plans.every(Boolean), 'planned with the local table only')
    } else assert.deepEqual(calls, [], kase)
  }
})

test('a missing tool the pack covers is crafted in place, not through the chest rung', async () => {
  const acquireMod = require('../src/behaviours/acquire')
  const realAcquire = acquireMod.acquire
  acquireMod.acquire = () => { throw new Error('acquire must not run') }
  try {
    const { bot, ctx, items, put, dug, run } = fixture()
    bot.registry = { items: { 3: { name: 'wooden_pickaxe' }, 4: { name: 'stone_pickaxe' } } }
    bot.pathfinder.bestHarvestTool = () => items.find(i => i.type === 3 || i.type === 4)
    put(0, 2, 'stone', { harvestTools: { 3: true, 4: true } })
    const calls = []
    const fake = (b, c, names) => {
      calls.push([names.join(','), c.craftanyLocal])
      items.push({ name: 'stone_pickaxe', type: 4, count: 1 })
      return { done: true }
    }
    fake.planCraft = () => ({ ok: true, target: 'stone_pickaxe' })
    await withCraftany(fake, async () => {
      for (let i = 0; i < 6 && ctx.demolish && !dug.length; i++) { ctx.demolish.settle = 0; await run() }
    })
    assert.deepEqual(calls, [['stone_pickaxe,wooden_pickaxe', true]])
    assert.deepEqual(dug.map(String), ['(0, 2, 0)'])
  } finally { acquireMod.acquire = realAcquire }
})

test('demolish 25 digs a reachable block within three ticks while scanning continues', async () => {
  const { bot, ctx, put, dug, run } = fixture()
  ctx.demolish = start(bot, createJob(bot, bot.entity.position, 25))
  put(1, 2, 'stone')
  for (let i = 0; i < 3 && !dug.length; i++) await run()
  assert.deepEqual(dug.map(String), ['(1, 2, 0)'])
  assert.notEqual(ctx.demolish.next, null)
})

test('sweep retries a rejected deposit once with fresh surplus and a different chest', async () => {
  for (const mode of ['failed', 'late', 'partial']) {
    const { bot, ctx, items, put, run } = fixture()
    bot.registry = { blocksByName: { chest: { id: 2 } } }
    const chests = [2, -2, 3].map(x => new Vec3(x, 1, 0))
    for (const p of chests) put(p.x, p.y, 'chest')
    bot.findBlocks = () => chests
    const cargo = { name: 'stone', type: 1, count: 2, stackSize: 64 }
    items.push(cargo)
    ctx.demolish = start(bot, ctx.demolish.area)
    ctx.demolish.sweep = true
    cargo.count += 5
    const attempts = []
    bot.openChest = async b => ({ inventoryStart: 1, slots: [null], close() {},
      deposit(type, meta, n) {
        attempts.push([b.position.x, n])
        if (attempts.length > 1 && mode === 'partial') cargo.count -= n
      } })
    await run()
    if (mode === 'late') cargo.count -= 5
    if (mode === 'partial') cargo.count -= 3
    let result
    for (let i = 0; i < 4 && !result; i++) result = await run()
    assert.equal(result.reason, mode === 'failed' ? 'deposit-failed' : 'done')
    assert.deepEqual(attempts, mode === 'late' ? [[2, 5]] : [[2, 5], [-2, mode === 'failed' ? 5 : 2]])
    assert.equal(cargo.count, mode === 'failed' ? 7 : 2)
  }
})

test('only real demolition progress reopens unreachable targets', async () => {
  for (const own of [true, false]) {
    const { ctx, put, run, dug } = fixture()
    const job = ctx.demolish
    job.laterAt = 0
    const far = '(0, 9, 0)'
    job.skip.add(far)
    job.later.add(far)
    put(0, 9, 'stone')
    put(1, 1, 'dirt')
    if (own) job.steps.add('(1, 1, 0)')
    await run()
    assert.equal(dug.length, 1)
    job.settle = 0
    await run()
    assert.equal(job.skip.has(far), own)
  }
})

test('stacked barriers stay behind while accessible wall blocks above and below are removed', async () => {
  const { ctx, put, dug, run } = fixture()
  put(1, 5, 'oak_planks')
  put(1, 4, 'barrier', { diggable: false })
  put(1, 3, 'barrier')
  put(1, 2, 'cobblestone')
  put(1, 1, 'oak_log')
  let result
  for (let i = 0; i < 6 && !result; i++) {
    ctx.demolish.settle = 0
    result = await run()
  }
  assert.deepEqual(dug.map(p => p.y), [5, 2, 1])
  assert.equal(result.reason, 'partial')
  assert.equal(result.left, 2)
  assert.equal(String(result.blocker), '(1, 4, 0)')
})

test('liquid, waterlogged barriers and other unbreakable blocks still shield the column below', async () => {
  const { ctx, put, dug, run } = fixture()
  put(-1, 4, 'barrier', { diggable: false, getProperties: () => ({ waterlogged: true }) })
  put(0, 4, 'barrier', { hardness: -1 })
  put(0, 3, 'water')
  put(1, 4, 'bedrock', { hardness: -1 })
  for (const x of [-1, 0, 1]) put(x, 2, 'cobblestone')
  await run()
  const result = await run()
  assert.equal(ctx.demolish.skip.size, 7)
  assert.equal(result.reason, 'partial')
  assert.deepEqual(dug, [])
})

test('a barrier waterlogged during a dig stops the next dig on rescan', async () => {
  const { put, bot, dug, run } = fixture()
  put(1, 4, 'barrier')
  put(1, 3, 'oak_planks')
  put(1, 2, 'cobblestone')
  const dig = bot.dig
  bot.dig = async b => {
    await dig(b)
    put(1, 4, 'barrier', { getProperties: () => ({ waterlogged: true }) })
  }
  await run()
  await run()
  assert.deepEqual(dug.map(p => p.y), [3])
})

test('active cuts prefer a nearby drop, hold its walk, and leave distant loot for periodic and final pickup', async () => {
  const { bot, ctx, put, dug, run } = fixture()
  const job = ctx.demolish = start(bot, createJob(bot, bot.entity.position, 16))
  const item = (x, y = 1) => ({ name: 'item', position: new Vec3(x, y, 0) })
  put(1, 2, 'stone')
  put(1, 3, 'stone')
  put(1, 4, 'stone')
  put(2, 11, 'barrier')
  bot.entities = { roof: item(2, 12), far: item(9), close: item(3), closest: item(2) }
  await run()
  const first = job.goal
  assert.equal(first.x, 2)
  assert.equal(first.y, 1)
  assert.ok(job.deadline <= Date.now() + 4000)
  bot.entities.late = item(-1)
  await run()
  assert.equal(job.goal, first)
  delete bot.entities.closest
  await run()
  assert.equal(dug.length, 1, 'resume cutting before chasing another drop')
  delete bot.entities.close
  delete bot.entities.late
  await run()
  assert.equal(dug.length, 2, 'leave far and high stacks for later')
  job.nextPickup = 0
  await run()
  assert.equal(job.goal.x, 9)
  job.deadline = 1
  await run()
  assert.equal(dug.length, 3, 'a stalled periodic walk resumes work')
  job.settle = 0
  for (let i = 0; i < 40 && !job.sweep; i++) await run()
  assert.equal(job.sweep, true)
  await run()
  assert.equal(job.goal.x, 9)
  delete bot.entities.far
  await run()
  await run()
  assert.equal(job.goal.y, 12)
})

test('sweep waits out both lids of the sole store once and rechecks the original pack floor', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const mode of ['accepted', 'late', 'refused']) {
    const { bot, ctx, items, put, run } = fixture()
    bot.registry = { blocksByName: { chest: { id: 2 } } }
    const lids = [2, 3].map(x => new Vec3(x, 1, 0))
    for (const p of lids) put(p.x, p.y, 'chest')
    bot.findBlocks = () => lids
    const cargo = { name: 'oak_planks', type: 1, count: 2, stackSize: 64 }
    items.push(cargo)
    ctx.demolish = start(bot, ctx.demolish.area)
    ctx.demolish.sweep = true
    cargo.count += 5
    const attempts = []
    bot.openChest = async b => ({ inventoryStart: 1, slots: [null], close() {},
      deposit(type, meta, n) {
        attempts.push([b.position.x, n])
        if (attempts.length === 2 && mode === 'accepted') cargo.count -= n
      } })
    await run()
    now += 1000
    assert.equal(await run(), undefined)
    now += 1000
    assert.equal(await run(), undefined)
    assert.deepEqual(attempts, [[2, 5]])
    cargo.count -= mode === 'late' ? 5 : 3
    now += 4000
    let result
    for (let i = 0; i < 3 && !result; i++) result = await run()
    assert.equal(result.reason, mode === 'refused' ? 'deposit-failed' : 'done')
    assert.deepEqual(attempts, mode === 'late' ? [[2, 5]] : [[2, 5], [2, 2]])
    assert.equal(cargo.count, mode === 'refused' ? 4 : 2)
    assert.equal(result.deposited, mode === 'accepted' ? 2 : 0)
  }
})

test('demolition banks stone before scraps, empties multiple stacks and keeps initial supplies', async () => {
  const { bot, ctx, items, put, dug, run } = fixture()
  put(0, 2, 'stone'); put(2, 1, 'chest')
  const kit = { name: 'cobblestone', type: 1, count: 10, stackSize: 64 }
  items.push(kit, { name: 'iron_pickaxe', type: 2, count: 1, stackSize: 1 })
  ctx.demolish = start(bot, ctx.demolish.area)
  items.push({ name: 'dirt', type: 3, count: 1, stackSize: 64 }, { ...kit, count: 43 }, { ...kit, count: 64 },
    { name: 'andesite', type: 4, count: 8, stackSize: 64 }, { name: 'granite', type: 5, count: 12, stackSize: 64, customName: 'art' })
  while (items.length < 35) items.push({ name: 'stick', type: 6, count: 1, stackSize: 64 })
  const banked = []
  bot.registry = { blocksByName: { chest: { id: 2 } } }
  bot.findBlocks = () => [new Vec3(2, 1, 0)]
  bot.openChest = async () => ({ inventoryStart: 1, slots: [null], close() {},
    deposit(type, meta, n) {
      banked.push([type, n])
      items.splice(items.findIndex(i => i.type === type && i.count === n), 1)
    } })
  for (let n = 0; n < 4; n++) await run()
  assert.deepEqual(banked, [[1, 64], [1, 43], [4, 8]])
  assert.equal(ctx.demolish.deposited, 115)
  assert.equal(items[0], kit)
  assert.equal(items[1].name, 'iron_pickaxe')
  assert.equal(dug.length, 1)
})

test('cargo goes first, then stone at the same stop only, and a refusal never stalls the strip', async () => {
  for (const mode of ['ok', 'full', 'refused', 'moved']) {
    const { bot, ctx, items, put, dug, run } = fixture()
    put(0, 2, 'stone'); put(2, 1, 'chest'); put(9, 1, 'chest')
    const cargo = { name: 'dirt', type: 1, count: 3, stackSize: 64 }
    items.push({ name: 'stone', type: 2, count: 45, stackSize: 64 }, cargo)
    ctx.demolish.evacuation.cargo = [{ ...cargo, keep: 0 }]
    bot.registry = { blocksByName: { chest: { id: 2 } } }
    bot.findBlocks = () => [new Vec3(2, 1, 0), new Vec3(9, 1, 0)]
    const attempts = []
    bot.openChest = async () => ({ inventoryStart: 1, slots: [mode === 'full' && attempts.length ? cargo : null], close() {},
      deposit(type) {
        attempts.push(type)
        if (type !== 2 || mode !== 'refused') items.splice(items.findIndex(i => i.type === type), 1)
      } })
    await run()
    assert.deepEqual(attempts, [1])
    if (mode === 'moved') bot.entity.position = new Vec3(-2, 1, 0)
    await run()
    assert.deepEqual(attempts, ['full', 'moved'].includes(mode) ? [1] : [1, 2])
    assert.equal(ctx.demolish.deposited, mode === 'ok' ? 48 : 3)
    assert.ok(!ctx.demolish.noStorage && !bot.pathfinder.goal)
    await run()
    assert.equal(dug.length, 1)
  }
})

test('ground circuit leaves the roof, visits a shallow pit and banks surplus stone before the pack fills', async () => {
  const { bot, ctx, items, put, run, dug } = fixture()
  bot.entity.position = new Vec3(0, 9, 0)
  const job = ctx.demolish = start(bot, createJob(bot, new Vec3(0, 4, 0), 6))
  job.nextPickup = 0
  put(1, 8, 'stone')
  put(3, 3, 'stone')
  put(7, 1, 'chest')
  const item = (x, y) => ({ name: 'item', position: new Vec3(x, y, 0) })
  bot.entities = { roof: item(1, 9), ground: item(3, 4), pit: item(5, 1), outside: item(11, 1) }
  await run()
  assert.equal(job.goal.y, 4)
  bot.entity.position = bot.entities.ground.position
  delete bot.entities.ground
  await run()
  await run()
  assert.equal(job.goal.y, 1)
  assert.equal(bot.pathfinder.movements.canDig, false)
  bot.entity.position = bot.entities.pit.position
  delete bot.entities.pit
  items.push({ name: 'cobblestone', type: 1, count: 40, stackSize: 64 })
  bot.registry = { blocksByName: { chest: { id: 2 } } }
  bot.findBlocks = () => [new Vec3(7, 1, 0)]
  bot.openChest = async () => ({ inventoryStart: 1, slots: [null], close() {},
    deposit(type, meta, n) { assert.equal(n, 40); items.pop() } })
  for (let i = 0; i < 3; i++) await run()
  assert.equal(job.deposited, 40)
  assert.equal(dug.length, 0)
})

test('ground circuit stops after five targets and resumes cutting even with more items visible', async () => {
  const { bot, ctx, put, run, dug } = fixture()
  const job = ctx.demolish = start(bot, createJob(bot, bot.entity.position, 10))
  job.nextPickup = 0
  put(1, 2, 'stone')
  bot.entities = {}
  for (let x = 1; x <= 6; x++) bot.entities[x] = { name: 'item', position: new Vec3(x, 1, 0) }
  for (let x = 1; x <= 5; x++) {
    await run()
    assert.equal(job.goal.x, x)
    delete bot.entities[x]
    await run()
  }
  await run()
  assert.equal(dug.length, 1)
})
