'use strict'

const { beforeEach, afterEach, test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const castle = require('../src/castle')
const builder = require('../src/behaviours/castle')
const recover = require('../src/behaviours/recover')
const unstick = require('../src/behaviours/unstick')
const stuck = require('../src/stuck')
const reach = require('../src/reach')
const litter = require('../src/litter')

const setBody = process.env.BOT_BODY
beforeEach(() => { process.env.BOT_BODY = 'baritone' })
afterEach(() => { if (setBody === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = setBody })

const scaffold = 'polished_andesite'
const target = new Vec3(2, 80, 5)
const floor = new Vec3(1, 73, 5)
const wall = new Vec3(2, 73, 5)
const flush = () => new Promise(setImmediate)

function world({ count = 82, side = 'stone', grounded = false, version = castle.lighthouseVersion(24) } = {}) {
  const blockNames = new Map()
  const item = { name: scaffold, count, type: 1 }
  const placements = []
  const controls = []
  const ctx = {
    castle: { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: version, phase: 'build', blocked: {} },
    step: 'castle', work: true, stepStatus: 'running', lastPathStatus: 'success',
    body: { owner: 'work' },
  }
  const bot = {
    entity: { position: new Vec3(1.5, 74, 5.5), velocity: new Vec3(0, 0, 0), onGround: grounded },
    game: { dimension: 'overworld' }, players: {}, entities: {},
    inventory: { items: () => item.count > 0 ? [item] : [] },
    registry: { itemsByName: { [scaffold]: { id: 1 } } },
    pathfinder: {
      movements: { scafoldingBlocks: [1] },
      setGoal(goal) { this.goal = goal },
      isMoving() { return this.goal !== null },
    },
    blockAt(p) {
      const pos = p.floored()
      const name = blockNames.has(pos.toString()) ? blockNames.get(pos.toString()) : pos.y <= 63 ? 'stone' : 'air'
      if (!name) return null
      const solid = name !== 'air' && name !== 'lava'
      return { position: pos, name, boundingBox: solid ? 'block' : 'empty', shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [] }
    },
    async equip(selected) { this.heldItem = selected },
    async placeBlock(ref, face, { canPlace } = {}) {
      assert.ok(!canPlace || canPlace(), 'placement still owns the unchanged cell')
      const pos = ref.position.plus(face)
      assert.equal(this.blockAt(pos).name, 'air')
      const old = this.blockAt(pos)
      placements.push(pos)
      setBlock(pos, this.heldItem.name)
      --item.count
      if (item.count === 0) this.heldItem = null
      litter.onBlockUpdate(bot, ctx, old, this.blockAt(pos))
    },
    setControlState(control, on) { controls.push([control, on]) },
    chat() {},
  }
  function setBlock(pos, name) { blockNames.set(pos.toString(), name) }
  setBlock(wall, side)
  if (grounded) setBlock(floor, 'stone')
  bot.world = { getBlock: (p) => bot.blockAt(p) }
  ctx.castleGoal = new goals.GoalPlaceBlock(target, bot.world, {})
  bot.pathfinder.setGoal(ctx.castleGoal)
  if (!grounded) reach.arm(ctx, target)
  return { bot, ctx, item, controls, placements, setBlock }
}

test('retains the high placement target and catches a stationary v2 body with one tracked foothold', async () => {
  const { bot, ctx, placements } = world()
  ctx.castleGoalIdx = 10
  ctx.lastPos = bot.entity.position.clone()
  ctx.stuckTicks = recover.STUCK_TICKS_ENTRY - 1
  stuck.update(bot, ctx)
  assert.equal(ctx.stuck.goal, null, 'the placement target is not a walking goal')
  assert.deepEqual(ctx.stuck.towerGoal, { x: target.x, y: target.y, z: target.z })
  assert.equal(recover.recoverFacts(bot, ctx).scaffold, 82)
  assert.equal((await recover.decide(bot, ctx)).action, 'pillar_up')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(recover.recoverFacts(bot, ctx).goalDy, 6)

  recover.run(bot, ctx)
  assert.deepEqual(placements, [])
  recover.run(bot, ctx)
  await flush()
  assert.deepEqual(placements, [floor])
  assert.deepEqual(ctx.litter.map(({ name, reason }) => [name, reason]), [[scaffold, 'lighthouse-access']])
  recover.run(bot, ctx)
  assert.equal(ctx.recovery.status, 'running', 'placement alone is no progress')
  bot.entity.onGround = true
  recover.run(bot, ctx)
  assert.equal(ctx.recovery.status, 'done')
  assert.equal((await recover.decide(bot, ctx)).action, 'idle')
  assert.equal(ctx.stuck, null)
  assert.equal(ctx.castleGoalIdx, -1, 'the same work cell can issue its approach again')
  assert.deepEqual(placements, [floor])
})

test('the access-build hold can jump with the last eligible block and waits for verified landing', async () => {
  const { bot, ctx, item, placements, setBlock } = world({ count: 1, grounded: true })
  const cell = { ...target, kind: 'lighthouse_red', idx: 10 }
  const now = Date.now()
  reach.arm(ctx, cell, now)
  ctx.castleFar = { idx: cell.idx, n: 0, build: true }
  for (let i = 0; i < 3; i++) {
    ctx.lastPathStatus = 'noPath'
    assert.equal(builder.far(bot, ctx, ctx.castle, cell, 4.5, now + i), true)
  }
  const pillar = ctx.castleFar.pillar
  assert.ok(pillar)
  assert.equal(ctx.recovery, pillar)
  // Sample the jump inside the valid placement window, as the live timer would.
  pillar.st.phase = 'place'
  bot.entity.position.y = 75.05
  bot.entity.onGround = false
  bot.entity.velocity.y = 0.1
  assert.equal(recover.pillarUpRun(bot, ctx), 'running')
  await flush()
  assert.equal(item.count, 0)
  assert.deepEqual(placements, [floor.offset(0, 1, 0)])
  assert.equal(ctx.litter[0].name, scaffold, 'the last block is ledgered after inventory clears')
  assert.equal(recover.pillarUpRun(bot, ctx), 'running')
  bot.entity.position.y = 75
  bot.entity.onGround = true
  bot.entity.position.x += 1
  assert.equal(recover.pillarUpRun(bot, ctx), 'failed:no-progress')
  bot.entity.position.x -= 1
  setBlock(floor.offset(0, 1, 0), 'stone')
  assert.equal(recover.pillarUpRun(bot, ctx), 'failed:no-place')
  setBlock(floor.offset(0, 1, 0), scaffold)
  assert.equal(recover.pillarUpRun(bot, ctx), 'done')
})

test('without a loaded safe foothold, recovery waits for a solid landing without steering or placing', async () => {
  for (const [side, velocity] of [[null, 0], ['stone', -0.5], ['lava', 0]]) {
    const { bot, ctx, placements, controls, setBlock } = world({ side })
    bot.entity.velocity.y = velocity
    assert.equal((await recover.decide(bot, ctx)).action, 'wait')
    recover.run(bot, ctx)
    bot.entity.position.x += 0.7
    recover.run(bot, ctx)
    assert.equal(ctx.recovery.status, 'running', 'airborne drift is no progress')
    bot.entity.position.y = 64
    bot.entity.onGround = true
    setBlock(bot.entity.position.floored().offset(0, -1, 0), 'stone')
    recover.run(bot, ctx)
    assert.equal(ctx.recovery.status, 'done')
    assert.deepEqual(placements, [])
    assert.deepEqual(controls, [])
  }
})

test('a late equip cannot place a foothold after a new body owner takes over', async () => {
  const { bot, ctx, placements } = world()
  let finishEquip
  bot.equip = (item) => new Promise((resolve) => {
    finishEquip = () => { bot.heldItem = item; resolve() }
  })
  assert.equal((await recover.decide(bot, ctx)).action, 'pillar_up')
  recover.run(bot, ctx)
  recover.run(bot, ctx)
  ctx.body = { owner: 'retreat' }
  finishEquip()
  await flush()
  assert.deepEqual(placements, [])
})

test('grounded tower placement never overwrites a cell filled during equip', async () => {
  const { bot, ctx, placements, setBlock } = world({ grounded: true })
  reach.arm(ctx, target)
  ctx.recovery = { st: null }
  recover.pillarUpRun(bot, ctx)
  ctx.recovery.st.phase = 'place'
  bot.entity.position.y = 74.75
  bot.entity.onGround = false
  bot.entity.velocity.y = 0.1
  bot.equip = async (item) => {
    setBlock(floor.offset(0, 1, 0), 'chest')
    bot.heldItem = item
  }
  assert.equal(recover.pillarUpRun(bot, ctx), 'running')
  await flush()
  assert.equal(recover.pillarUpRun(bot, ctx), 'failed:preempted')
  assert.deepEqual(placements, [])
})

test('a late exact block update remains tidyable after recovery releases and the hand empties', async () => {
  const { bot, ctx, setBlock } = world({ count: 1 })
  let settle
  bot.placeBlock = (_ref, _face, { canPlace }) => new Promise((resolve) => {
    assert.ok(canPlace())
    settle = resolve
  })
  assert.equal((await recover.decide(bot, ctx)).action, 'pillar_up')
  recover.run(bot, ctx)
  recover.run(bot, ctx)
  await flush()
  assert.equal(typeof settle, 'function')
  stuck.clearStuck(ctx)
  bot.entity.position.y -= 3
  bot.heldItem = null
  for (const pos of [floor.offset(0, 0, 1), floor]) {
    const old = bot.blockAt(pos)
    setBlock(pos, scaffold)
    litter.onBlockUpdate(bot, ctx, old, bot.blockAt(pos))
  }
  settle()
  await flush()
  assert.deepEqual(ctx.litter.map(({ x, y, z }) => new Vec3(x, y, z)), [floor])
})

test('an unconfirmed foothold is attempted once and recovery has a bounded wait even if the body never lands', async () => {
  const { bot, ctx } = world()
  let placements = 0
  bot.placeBlock = async (_ref, _face, { canPlace }) => { if (canPlace()) placements++ }
  let decision
  for (let i = 0; i < 40; i++) {
    decision = await recover.decide(bot, ctx)
    if (decision.action === 'idle') break
    recover.run(bot, ctx)
    await flush()
  }
  assert.equal(decision.action, 'idle')
  assert.equal(placements, 1)
  assert.equal(ctx.recovery, null)
})

test('the actual no-edit unstick trial promptly exhausts without trying a tower placement', async (t) => {
  const { bot, ctx, placements } = world()
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  bot.pathfinder.setGoal(new goals.GoalBlock(1, 80, 5))
  assert.equal(unstick.tick(bot, ctx), false)
  ctx.lastPos = bot.entity.position.clone()
  ctx.stuckTicks = recover.STUCK_TICKS_ENTRY - 1
  stuck.update(bot, ctx)
  t.mock.timers.tick(120000)
  assert.equal(unstick.tick(bot, ctx), 'recover')
  assert.equal(ctx.unstickNoEdit, true)
  const local = unstick.localTrial(ctx)
  assert.equal((await recover.decide(bot, ctx, null, null, local)).action, 'idle')
  assert.equal(local.result, 'exhausted')
  assert.equal(local.attempts.size, 0)
  assert.deepEqual(placements, [])
})

test('ordinary castles and disallowed stone retain the old scaffold and goal limits', () => {
  const ordinary = world({ version: castle.FULL_VERSION })
  assert.equal(recover.recoverFacts(ordinary.bot, ordinary.ctx).goalDist, null)
  assert.equal(recover.recoverFacts(ordinary.bot, ordinary.ctx).scaffold, 0)
  const lighthouse = world()
  lighthouse.bot.pathfinder.movements.scafoldingBlocks = []
  assert.equal(recover.recoverFacts(lighthouse.bot, lighthouse.ctx).scaffold, 0)
  lighthouse.bot.pathfinder.movements.scafoldingBlocks = [1, 2]
  lighthouse.bot.registry.itemsByName.calcite = { id: 2 }
  lighthouse.bot.inventory.items = () => [lighthouse.item, { name: 'calcite', count: 40 }]
  lighthouse.ctx.castleCarry = { items: [{ name: scaffold, count: 10 }] }
  assert.equal(recover.recoverFacts(lighthouse.bot, lighthouse.ctx).scaffold, 72)
})
