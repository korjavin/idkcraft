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
  return { bot, ctx, items, put, dug, run: () => tick(bot, ctx) }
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

test('no storage: digs into the pack and stops only when it is full', async () => {
  const { bot, ctx, items, put, dug, run } = fixture()
  put(0, 2, 'stone'); put(1, 2, 'stone')
  bot.registry = { blocksByName: { chest: { id: 2 } } }
  bot.findBlocks = () => []
  for (let i = 0; i < 35; i++) items.push({ name: 'stone', type: i + 1, count: 1, stackSize: 64 })
  // A full pack with nowhere to bank: storage fails once, and the job goes on.
  let result
  for (let i = 0; i < 10 && !ctx.demolish.noStorage && !result; i++) {
    if (ctx.demolish.deadline) ctx.demolish.deadline = 1
    result = await run()
  }
  assert.equal(result, undefined)
  assert.ok(ctx.demolish.noStorage)
  items.splice(0, 2)
  await run()
  assert.equal(dug.length, 1)
  items.push({ name: 'dirt', type: 98, count: 1, stackSize: 64 }, { name: 'dirt', type: 99, count: 1, stackSize: 64 })
  result = await run()
  assert.ok(['need-chest-or-wood', 'no-storage-site'].includes(result.reason), result.reason)
  assert.equal(result.removed, 1)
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
  await run(); await run()
  assert.equal(ctx.demolish.deposited, 2)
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
  assert.equal((await run()).deposited, 5)
  assert.deepEqual(banked, [[1, 1], [2, 1], [3, 3]])
  assert.equal(items.length, 34)
  assert.equal(items[0].count, 1)
})

test('unreachable block is left and the rest is still demolished', async () => {
  const { ctx, put, dug, run } = fixture()
  put(0, 16, 'stone'); put(1, 2, 'stone')
  await run()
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
