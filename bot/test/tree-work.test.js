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

function restart(t, bot) {
  const fs = require('node:fs')
  const path = require('node:path')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tree-work-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'memory.json')
  const memory = require('../src/memory')
  bot.game = { dimension: 'overworld' }
  bot.spawnPoint = new Vec3(0, 64, 0)
  return {
    save(ctx, at) { assert.ok(memory.save(bot, ctx, file, at)) },
    load(at) { const ctx = {}; memory.restore(bot, ctx, file, at); return ctx },
    read() { return JSON.parse(fs.readFileSync(file, 'utf8')) },
    write(doc) { fs.writeFileSync(file, JSON.stringify(doc)) },
  }
}

test('restart resumes only the detached tips at their original coordinates, then replants', async t => {
  const { bot, ctx, stump, logs, blocks, other, planted, cuts, finish } = fixture()
  const disk = restart(t, bot)
  assert.ok(forest.startTree(bot, ctx, planTree(bot, stump)))
  for (const p of logs.slice(0, 3)) blocks.delete(String(p))
  assert.equal(planTree(bot, logs.at(-1)), null)
  disk.save(ctx)
  const restored = disk.load()
  assert.equal(restored.deforest, undefined)
  assert.equal(restored.treeQueue.length, 1)
  const plan = work.ready(bot, restored, Date.now())
  assert.deepEqual(plan.stump, stump)
  assert.deepEqual(plan.logs, logs.slice(3))
  // Model the new ticker with no active ladder or support receipts.
  forest.cancel(bot, ctx)
  ctx.treeQueue = restored.treeQueue
  assert.ok(forest.startTree(bot, ctx, plan))
  await finish()
  assert.deepEqual(cuts.filter(p => p.y === 67), logs.slice(3))
  assert.equal(bot.blockAt(other).name, 'oak_log')
  assert.equal(planted.length, 1)
  disk.save(ctx)
  assert.equal(disk.load().treeQueue, undefined)
})

test('plant-only tree survives a restart and an unrelated save without deleting homes', async t => {
  const { bot, ctx, stump, logs, blocks, planted, cuts, finish } = fixture()
  const disk = restart(t, bot)
  const home = require('../src/site').makeHome(40, 64, 40)
  disk.save({ home })
  work.enqueue(ctx, planTree(bot, stump), bot)
  for (const p of logs) blocks.delete(String(p))
  disk.save(ctx)
  assert.equal(disk.read().homes.length, 1)
  disk.save({ home })
  const plan = work.ready(bot, disk.load(), Date.now())
  assert.deepEqual(plan.logs, [])
  ctx.treeQueue = [plan]
  assert.ok(forest.startTree(bot, ctx, plan))
  await finish()
  assert.equal(cuts.length, 0)
  assert.equal(planted.length, 1)
  disk.save(ctx)
  assert.equal(disk.read().homes.length, 1)
  assert.equal(disk.load().treeQueue, undefined)
})

test('pending tree memory rejects mismatched worlds, dimensions, stale and malformed cuts', t => {
  const { bot, ctx, stump } = fixture()
  const disk = restart(t, bot)
  const { at } = work.enqueue(ctx, planTree(bot, stump), bot)
  disk.save(ctx, at)
  const resumed = disk.load(at)
  assert.ok(forest.startTree(bot, resumed, resumed.treeQueue[0]))
  bot.game.dimension = 'the_nether'
  forest.tick(bot, resumed, at)
  assert.equal(resumed.deforest, null)
  assert.equal(bot.blockAt(stump).name, 'oak_log')
  assert.equal(disk.load(at).treeQueue, undefined)
  bot.game.dimension = 'overworld'
  bot.spawnPoint.x++
  assert.equal(disk.load(at).treeQueue, undefined)
  bot.spawnPoint.x--
  disk.save(disk.load(at + 60000), at + 60000)
  assert.equal(disk.load(at + 15 * 60000 + 1).treeQueue, undefined)
  const doc = disk.read()
  const [record] = doc.treeQueue
  for (const bad of [{ name: 'oak_planks' }, { at: at + 1 }, { logs: [null] },
    { logs: [stump.offset(0.5, 0, 0)] }, { logs: [stump.offset(50, 0, 0)] },
    { logs: Array(257).fill(stump) }, { stump: null, logs: [] }]) {
    disk.write({ ...doc, treeQueue: [{ ...record, ...bad }] })
    assert.equal(disk.load(at).treeQueue, undefined)
  }
})

function gateFixture() {
  const f = fixture()
  const { bot, ctx, blocks } = f
  blocks.clear()
  const gate = new Vec3(0, 64, 0), root = gate.offset(0, 0, 1)
  ctx.farmBuild = { site: gate.offset(-4, 0, 0), pasture: true, built: true, visitAt: Date.now() + 10000 }
  bot.entity.position = gate.offset(0, 0, -2)
  blocks.set(String(gate), 'oak_fence_gate')
  for (let dy = 0; dy < 4; dy++) blocks.set(String(root.offset(0, dy, 0)), 'oak_log')
  blocks.set(String(root.offset(0, 4, 0)), 'oak_leaves')
  blocks.set(String(gate.offset(0, 1, 0)), 'oak_leaves')
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), getProperties: () => ({ axis: 'y', distance: 1, persistent: false }) })
  return { ...f, gate, root }
}

test('pasture visit clears only the tree in the doorway and plants on grass outside the approach', async () => {
  const { bot, ctx, gate, root, blocks, cuts, planted, finish } = gateFixture()
  assert.equal(planTree(bot, root), null)
  require('../src/behaviours/farmbuild')(bot, ctx)
  const tree = ctx.deforest.tree
  assert.ok(tree.stump.z <= -4 && Math.abs(tree.stump.x) >= 4)
  bot.pathfinder.setGoal = g => { if (g) bot.entity.position = tree.stump.offset(1, 0, 0) }
  await finish()
  assert.equal(cuts.filter(p => p.x === root.x && p.z === root.z && p.y < 68).length, 4)
  assert.equal(blocks.get(String(gate)), 'oak_fence_gate')
  assert.equal(blocks.has(String(gate.offset(0, 1, 0))), false)
  assert.deepEqual(planted.map(a => a.p), [tree.stump])
  bot.entity.position = gate.offset(0, 0, -2)
  assert.equal(require('../src/behaviours/reforest').plantSpotOk(bot, ctx, root.x, root.y, root.z), false)
})

test('gate exception excludes attached beams, artificial leaves and unconfirmed gates', () => {
  const { bot, ctx, gate, root, blocks } = gateFixture()
  const check = () => require('../src/behaviours/tree-plan').gateTree(bot, ctx.farmBuild)
  assert.ok(check())
  const beam = String(root.offset(1, 2, 0))
  blocks.set(beam, 'oak_log')
  assert.equal(check(), null)
  blocks.delete(beam)
  blocks.delete(String(gate))
  assert.equal(check(), null)
  blocks.set(String(gate), 'oak_fence_gate')
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), getProperties: () => ({ axis: 'y', distance: 1, persistent: true }) })
  assert.equal(check(), null)
})

test('pasture already queued for repair clears the doorway before replacing the gate', () => {
  const { bot, ctx } = gateFixture()
  Object.assign(ctx.farmBuild, { built: false, repairing: true })
  require('../src/behaviours/farmbuild')(bot, ctx)
  assert.equal(ctx.deforest.tree.logs.length, 4)
})

test('refused hanging log over water retries below the crown, leaving its dirt cell free', async () => {
  const { bot, ctx, blocks, cuts, planted, finish } = fixture()
  blocks.clear()
  const stump = new Vec3(44, 65, -33)
  const log = stump.offset(0, 3, 0), stance = stump.offset(0, -1, 1)
  const rim = stump.offset(0, 1, 2), decor = stump.offset(0, 1, 3)
  blocks.set(String(log), 'oak_log')
  blocks.set(String(log.offset(0, 1, 0)), 'oak_leaves')
  for (const p of [rim, rim.offset(0, 1, 0), decor, stance.offset(0, 2, 0)]) blocks.set(String(p), 'oak_leaves')
  blocks.set(String(stump.offset(0, -1, 0)), 'dirt')
  blocks.set(String(stump.offset(0, -1, 2)), 'dirt')
  blocks.set(String(stance.offset(0, -1, 0)), 'cobblestone')
  const read = bot.blockAt
  bot.blockAt = p => {
    if (p.y === 62) return { name: 'water', position: p, boundingBox: 'empty' }
    if (p.y === 63 && !blocks.has(String(p))) return { name: 'air', position: p, boundingBox: 'empty' }
    return { ...read(p), getProperties: () => ({ persistent: p.equals(decor) }) }
  }
  bot.entity.position = stump.offset(0.5, 0, 4.5)
  const dig = bot.dig
  const attempts = []
  bot.dig = async b => {
    if (b.position.equals(log)) {
      attempts.push(bot.entity.position.floored())
      if (!bot.entity.position.floored().equals(stance)) throw new Error('moved')
    }
    await dig(b)
  }
  let goal
  bot.pathfinder.setGoal = g => {
    bot.pathfinder.goal = g
    if (g) goal = g
  }
  const plan = planTree(bot, log)
  assert.ok(forest.startTree(bot, ctx, plan))
  for (let i = 0; i < 6 && !goal; i++) {
    forest.tick(bot, ctx, Date.now() + i * 1000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(goal && goal.isEnd(stance))
  assert.ok(cuts.some(p => p.equals(rim)))
  assert.ok(cuts.some(p => p.equals(rim.offset(0, 1, 0))))
  assert.equal(attempts.length, 1)
  bot.entity.position = stance.offset(0.5, 0, 0.5)
  await finish()
  assert.equal(attempts.length, 2)
  assert.equal(blocks.get(String(decor)), 'oak_leaves')
  assert.deepEqual(planted.map(p => p.p), [stump])
})

for (const lands of [true, false]) test('floating log over water after second landing ' + (lands ? 'succeeds' : 'fails'), async t => {
  const { bot, ctx, blocks, cuts, finish } = fixture()
  blocks.clear()
  const log = new Vec3(44, 68, -33)
  blocks.set(String(log), 'oak_log')
  blocks.set(String(log.offset(0, 1, 0)), 'oak_leaves')
  for (const dz of [-1, 1]) blocks.set(String(log.offset(0, -5, dz)), 'cobblestone')
  const wet = log.offset(1, -5, 0)
  blocks.set(String(wet.offset(0, -1, 0)), 'dirt')
  const read = bot.blockAt
  bot.blockAt = p => p.y === 63 && !blocks.has(String(p))
    ? { name: p.equals(wet) ? 'water' : 'air', position: p, boundingBox: 'empty' }
    : read(p)
  bot.entity.position = new Vec3(45.5, 62.5, -31.5)
  bot.entity.onGround = false
  bot.entity.isInWater = true
  const disk = restart(t, bot)
  work.enqueue(ctx, planTree(bot, log), bot)
  disk.save(ctx)
  ctx.treeQueue = disk.load().treeQueue
  assert.ok(forest.startTree(bot, ctx, ctx.treeQueue[0]))
  const now = Date.now()
  forest.tick(bot, ctx, now)
  assert.ok(bot.pathfinder.goal.isEnd(log.offset(0, -4, 1)))
  ctx.lastPathStatus = 'noPath'
  forest.tick(bot, ctx, now + 4000)
  forest.tick(bot, ctx, now + 5000)
  const landing = log.offset(0, -4, -1)
  assert.ok(bot.pathfinder.goal?.isEnd(landing))
  assert.deepEqual(cuts, [])
  if (!lands) {
    ctx.lastPathStatus = 'noPath'
    forest.tick(bot, ctx, now + 14000)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(cuts, [])
    assert.equal(ctx.deforest.target, null)
    assert.ok(!bot.pathfinder.goal)
    assert.ok(ctx.treeQueue[0].logs.some(p => p.equals(log)))
    await finish()
    assert.ok(ctx.treeQueue[0].retryAt > now)
    return
  }
  Object.assign(bot.entity, { position: landing.offset(0.5, 0, 0.5), onGround: true, isInWater: false })
  forest.tick(bot, ctx, now + 6000)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cuts, [log])
})
