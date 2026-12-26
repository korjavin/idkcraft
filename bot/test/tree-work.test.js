'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const registry = require('prismarine-registry')('26.1.2')
const { createTicker } = require('../src/index')
const { stubBrain } = require('../src/brain')
const { stepDone } = require('../src/step')
const gather = require('../src/behaviours/gather')
const forest = require('../src/behaviours/deforest')
const work = require('../src/behaviours/tree-work')
const { planTree } = require('../src/behaviours/tree-plan')
const { NEED_LOGS } = require('../src/budget')
process.env.BOT_BODY = 'baritone'

function fixture() {
  const stump = new Vec3(1, 64, 0)
  const blocks = new Map(), cuts = [], planted = []
  const pack = { oak_sapling: 1, oak_log: NEED_LOGS - 1, stone_axe: 1 }
  const pos = new Vec3(0.5, 64, 0.5)
  const logs = [0, 1, 2, 3].map(dy => stump.offset(0, dy, 0)).concat(stump.offset(1, 3, 0))
  const other = stump.offset(5, 0, 0)
  for (const p of [...logs, other, other.offset(0, 1, 0)]) blocks.set(String(p), 'oak_log')
  for (const p of [stump.offset(0, 4, 0), other.offset(0, 2, 0)]) blocks.set(String(p), 'oak_leaves')
  const ctx = { step: 'gather', work: true, chests: [], peerChests: [], peerChestsAt: Date.now() }
  const bot = {
    registry, username: 'Worker', health: 20, food: 20, time: { timeOfDay: 500 }, entities: {}, players: {},
    entity: { position: pos, onGround: true }, heldItem: { name: 'stone_axe' },
    pathfinder: { setGoal(g) { this.goal = g }, isMoving: () => false, stop() {} },
    inventory: {
      items: () => Object.entries(pack).filter(([,n]) => n).map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id })),
      emptySlotCount: () => 10,
    },
    setControlState() {}, clearControlStates() {}, chat() {},
    findBlocks: ({ matching }) => [matching].flat().includes(registry.blocksByName.oak_log.id) ? logs.filter(p => blocks.has(String(p))) : [],
    blockAt(p) {
      const name = blocks.get(String(p)) || (p.y === 63 ? 'grass_block' : 'air')
      return { position: p.floored(), name, type: registry.blocksByName[name].id, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    canDigBlock: () => true,
    async dig(b) {
      cuts.push(b.position)
      blocks.delete(String(b.position))
      if (b.name === 'oak_log') pack.oak_log++
    },
    async equip(i) { this.heldItem = i },
    async placeBlock(ref, face) {
      const p = ref.position.plus(face)
      planted.push({ p, logs: pack.oak_log })
      blocks.set(String(p), this.heldItem.name)
      pack[this.heldItem.name]--
    },
  }
  async function finish() {
    assert.ok(ctx.deforest)
    for (let i = 0; i < 50 && ctx.deforest; i++) {
      forest.tick(bot, ctx, Date.now() + i * 1000)
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(ctx.deforest, null)
  }
  return { bot, ctx, stump, logs, other, blocks, cuts, planted, pack, finish }
}

test('routine gather commits to a single whole tree past its quota and plants after the last branch', async () => {
  const { bot, ctx, logs, stump, other, blocks, pack, planted, finish } = fixture()
  for (let i = 0; i < 10 && !ctx.deforest; i++) gather(bot, ctx)
  await finish()
  assert.equal(pack.oak_log, NEED_LOGS - 1 + logs.length)
  assert.deepEqual(planted, [{ p: stump, logs: pack.oak_log }])
  assert.equal(blocks.get(String(other)), 'oak_log')
})

test('idle day scans and restores a floating tree with a full wood quota', async t => {
  const { bot, stump, blocks, planted, pack } = fixture()
  blocks.delete(String(stump))
  pack.oak_log = 48
  Object.assign(bot, { game: { dimension: 'overworld' }, on() {}, once() {}, removeListener() {}, world: { getBlock: p => bot.blockAt(p) } })
  bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  const ticker = createTicker({ bot, brain: stubBrain, autonomous: true })
  t.after(() => ticker.destroy())
  ticker.work()
  const ctx = bot._tickerCtx
  Object.assign(ctx, { adoptDone: true, step: 'explore', movements: bot.pathfinder.movements })
  stepDone(ctx)
  assert.equal((await ticker.tick()).decision.action, 'gather')
  assert.equal(ctx.stepPick.why, 'whole-tree')
  assert.ok(ctx.deforest)
  for (let i = 0; i < 30 && ctx.deforest; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.deforest, null)
  assert.equal(pack.oak_log, 52)
  assert.deepEqual(planted, [{ p: stump, logs: 52 }])
})

test('a single-block task leaves one queued tree and a missing sapling retries only the planting', async () => {
  const { bot, ctx, logs, stump, blocks, planted, pack, finish, cuts } = fixture()
  const plan = planTree(bot, stump)
  blocks.delete(String(stump))
  work.enqueue(ctx, plan)
  work.enqueue(ctx, planTree(bot, logs[1]))
  assert.equal(ctx.treeQueue.length, 1)
  pack.oak_sapling = 0
  forest.startTree(bot, ctx, work.ready(bot, ctx, Date.now()))
  await finish()
  assert.equal(planted.length, 0)
  const n = cuts.length
  assert.ok(!work.ready(bot, ctx, Date.now()))
  pack.oak_sapling = 1
  plan.retryAt = 0
  forest.startTree(bot, ctx, work.ready(bot, ctx, Date.now()))
  await finish()
  assert.equal(cuts.length, n)
  assert.equal(planted.length, 1)
  assert.deepEqual(ctx.treeQueue, [])
})

test('unread branch survives interruption and prevents early planting', async () => {
  const { bot, ctx, stump, logs, planted, finish } = fixture()
  const plan = planTree(bot, stump)
  assert.ok(forest.startTree(bot, ctx, plan))
  forest.tick(bot, ctx, Date.now())
  await new Promise(resolve => setImmediate(resolve))
  forest.cancel(bot, ctx)
  assert.equal(ctx.treeQueue.length, 1)
  assert.equal(planted.length, 0)
  assert.ok(forest.startTree(bot, ctx, work.ready(bot, ctx, Date.now())))
  const read = bot.blockAt
  bot.blockAt = p => p.equals(logs.at(-1)) ? null : read(p)
  ctx.deforest.logs = ctx.deforest.logs.filter(t => !t.pos.equals(logs.at(-1)))
  await finish()
  assert.equal(planted.length, 0)
  assert.ok(plan.retryAt > Date.now())
  assert.ok(!work.ready(bot, ctx, Date.now()))
})

test('idle detection yields to an owner task and a nearer worker', t => {
  const { bot, ctx, stump, blocks } = fixture()
  blocks.delete(String(stump))
  ctx.bring = {}
  assert.ok(!work.ready(bot, ctx, Date.now()))
  ctx.bring = null
  t.mock.method(require('../src/fleet-castle'), 'roster', () => ['Other', bot.username])
  bot.players.Other = { entity: { position: stump } }
  assert.ok(!work.ready(bot, ctx, Date.now()))
  delete bot.players.Other
  assert.ok(work.ready(bot, ctx, Date.now() + 31000))
})

test('a blocked recipe cannot send the bot to mine a tree as stairs or a chest', () => {
  const { acquire } = require('../src/behaviours/acquire')
  const mined = []
  const bot = { inventory: { items: () => [] }, async dig() {}, async mine(names) { mined.push(names) } }
  for (const item of ['chest', 'oak_stairs']) {
    const ctx = {}
    assert.equal(acquire(bot, ctx, item, 1), 'failed:no-mine-' + item)
    assert.equal(ctx.acquire.expedition, undefined)
  }
  assert.equal(acquire(bot, {}, 'sand', 1, [], ['sand', 'oak_log']), 'running')
  assert.deepEqual(mined, [['sand']])
})

test('a chest only beside the root does not authorize nearby suspended beams', () => {
  const { bot, stump, blocks } = fixture()
  blocks.set(String(stump.offset(0, 0, 1)), 'chest')
  assert.ok(planTree(bot, stump))
  blocks.delete(String(stump))
  blocks.set(String(stump.offset(0, 1, 1)), 'chest')
  assert.equal(planTree(bot, stump.offset(0, 1, 0)), null)
})

test('canopy drops share a single wait, reachable drops and new landings take priority over planting', async () => {
  const { bot, ctx, stump, blocks, planted } = fixture()
  blocks.clear()
  const crown = stump.offset(0, 8, 0)
  assert.ok(forest.startTree(bot, ctx, { name: 'oak_log', logs: [], stump }))
  const job = ctx.deforest
  job.leafQueue = []
  job.felled.push(crown)
  const walks = []
  bot.pathfinder.setGoal = goal => { if (goal) walks.push([goal.x, goal.y]) }
  const drop = (id, x, name) => ({ id, position: new Vec3(x, 72, 0), getDroppedItem: () => ({ name }) })
  const log = drop(1, 2, 'oak_log')
  const sapling = drop(2, 3, 'oak_sapling')
  const ground = drop(3, 4, 'oak_log')
  ground.position.y = 64
  bot.entities = [log, sapling, ground]
  for (const e of [log, sapling]) blocks.set(String(e.position.offset(0, -1, 0)), 'oak_leaves')
  forest.tick(bot, ctx, 1000)
  assert.deepEqual(walks, [[4, 64]])
  bot.entities.pop()
  forest.tick(bot, ctx, 2000)
  assert.equal(job.decayUntil, 7000)
  blocks.delete(String(sapling.position.offset(0, -1, 0)))
  sapling.position.y = 69
  forest.tick(bot, ctx, 3000)
  assert.equal(walks.length, 1)
  sapling.position.y = 64
  forest.tick(bot, ctx, 4000)
  assert.deepEqual(walks, [[4, 64], [3, 64]])
  bot.entities.pop()
  forest.tick(bot, ctx, 6000)
  assert.equal(planted.length, 0)
  forest.tick(bot, ctx, 7000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(planted.length, 1)
  assert.equal(ctx.deforest, null)
  assert.equal(walks.length, 2)
})
