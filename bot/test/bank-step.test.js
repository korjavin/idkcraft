'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { bankStepRun, findBankStep } = require('../src/behaviours/bank-step')
const recover = require('../src/behaviours/recover')
const stuck = require('../src/stuck')
const { trackPlaced } = require('../src/behaviours/util')

function fixture(native = false) {
  const cells = new Map()
  const edits = []
  const inputs = new Map()
  const ladder = { name: 'ladder', count: 1 }
  const goal = new goals.GoalBlock(5, native ? 66 : 65, 0)
  function block(x, y, z, name) {
    const position = new Vec3(x, y, z)
    cells.set(String(position), { position, name, stateId: cells.size + 1, boundingBox: name === 'water' || name === 'air' ? 'empty' : 'block' })
  }
  block(-1, 64, 0, 'water')
  block(0, 64, 0, 'water')
  block(1, 64, 0, 'stone')
  if (native) {
    block(1, 65, 0, 'dirt')
    block(2, 65, 0, 'stone')
  }
  const bot = {
    entity: { position: new Vec3(0.7, 64.3, 0.5), isInWater: true, onGround: false },
    game: { dimension: 'overworld' },
    oxygenLevel: 20,
    supportsGuardedDig: native,
    inventory: { items: () => native ? [] : [ladder] },
    pathfinder: { goal, isMoving: () => false, setGoal(value) { this.goal = value } },
    blockAt(p) { return cells.get(String(p)) || { name: 'air', position: p } },
    canDigBlock: () => true,
    async lookAt() {},
    async equip(item) { this.heldItem = item },
    async placeBlock() { assert.fail('guarded ladder placement should use the lease check after aiming') },
    async _placeBlockWithOptions(ref, face, options) {
      assert.equal(options.forceLook, 'ignore')
      const p = ref.position.plus(face)
      edits.push('ladder')
      block(p.x, p.y, p.z, 'ladder')
    },
    async dig(ref, _look, _face, canDig, guard) {
      assert.equal(guard.expectedStateId, ref.stateId)
      assert.equal(guard.dimension, this.game.dimension)
      assert.ok(canDig() && guard.consume())
      edits.push('dig')
      block(ref.position.x, ref.position.y, ref.position.z, 'air')
    },
    setControlState(key, enabled) {
      inputs.set(key, enabled)
      if (enabled && key === 'back') this.entity.position.x = -0.25
      if (enabled && key === 'forward') {
        this.entity.position = new Vec3(1.5, 65, 0.5)
        this.entity.isInWater = false
        this.entity.onGround = true
      }
    },
  }
  bot.players = { self: { entity: bot.entity } }
  const ctx = { brain: {}, lastGoalKey: 'follow:test', lastPathStatus: 'noPath', body: { owner: 'recover' } }
  return { bot, ctx, goal, block, edits, inputs }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

it('raises a stalled water approach, backs off and places one owned ladder', async t => {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'mineflayer'
  t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const { bot, ctx, goal, block, edits, inputs } = fixture()
  assert.equal(findBankStep(bot, ctx, new goals.GoalXZ(5, 0)), null)
  block(0, 63, 0, 'water')
  block(-1, 63, 0, 'water')
  bot.entity.position.y = 63.8
  assert.equal(findBankStep(bot, ctx, goal), null, 'an underwater start does not offer a ladder')
  bot.entity.position.y = 64.3
  const drive = bot.setControlState.bind(bot)
  bot.setControlState = (key, enabled) => {
    drive(key, enabled)
    if (enabled && key === 'back') bot.entity.position.y = 63.8
  }
  trackPlaced(bot, ctx)
  await assert.rejects(bot.placeBlock(bot.blockAt(new Vec3(1, 64, 0)), new Vec3(-1, 0, 0), {
    guardedPlacement: true, canPlace: () => false,
  }), { code: 'STALE_INTERACTION' })
  assert.equal(ctx.placedByBot, undefined)
  for (let tick = 0; tick < 5; tick++) stuck.update(bot, ctx)
  assert.equal(ctx.stuck, undefined)
  stuck.update(bot, ctx)
  const decision = await recover.decide(bot, ctx, null, null)
  assert.equal(decision.action, 'bank_step')
  assert.equal(bot.pathfinder.goal, null)
  recover.run(bot, ctx)
  await flush()
  recover.run(bot, ctx)
  assert.equal(ctx.recovery.status, 'done')
  assert.deepEqual(edits, ['ladder'])
  assert.deepEqual([...ctx.placedByBot], ['0,64,0'])
  assert.equal([...inputs.values()].some(Boolean), false)
})

it('offers a guarded native dig only for the upper soil lip of a two-block bank', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const { bot, ctx, goal, block, edits } = fixture(true)
  ctx.unstickNoEdit = true
  assert.equal(findBankStep(bot, ctx, goal), null)
  ctx.unstickNoEdit = false
  bot.oxygenLevel = 10
  assert.equal(findBankStep(bot, ctx, goal), null)
  bot.oxygenLevel = 20
  block(1, 65, 0, 'chest')
  assert.equal(findBankStep(bot, ctx, goal), null)
  block(1, 65, 0, 'air')
  assert.equal(findBankStep(bot, ctx, goal), null)
  block(1, 65, 0, 'dirt')
  block(1, 65, 1, 'lava')
  assert.equal(findBankStep(bot, ctx, goal), null)
  block(1, 65, 1, 'air')
  ctx.home = { site: { x: 1, y: 64, z: 0 }, interior: { min: new Vec3(1, 64, 0), max: new Vec3(3, 67, 2) } }
  assert.equal(findBankStep(bot, ctx, goal), null)
  delete ctx.home
  ctx.farmBuild = { site: new Vec3(-17, 64, 0) }
  assert.equal(findBankStep(bot, ctx, goal), null)
  delete ctx.farmBuild
  assert.equal(findBankStep(bot, ctx, goal)?.kind, 'dig')
  block(0, 63, 0, 'water')
  bot.entity.position.y = 63.8
  bot.entity.isInWater = false // the loaded water column still anchors the surface
  assert.equal(findBankStep(bot, ctx, goal)?.bank.y, 64)
  ctx.stuck = { goal }
  ctx.recovery = { action: 'bank_step' }
  assert.equal(bankStepRun(bot, ctx), 'running')
  await flush()
  t.mock.timers.tick(100)
  await flush()
  assert.equal(bankStepRun(bot, ctx), 'done')
  assert.deepEqual(edits, ['dig'])
})

it('does not send an edit if the bank recovery loses its lease while aiming', async t => {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const { bot, ctx, goal, edits, inputs } = fixture(true)
  let releaseAim
  bot.lookAt = () => new Promise(resolve => { releaseAim = resolve })
  ctx.stuck = { goal }
  ctx.recovery = { action: 'bank_step' }
  assert.equal(bankStepRun(bot, ctx), 'running')
  ctx.body = { owner: 'breath' }
  releaseAim()
  await flush()
  assert.deepEqual(edits, [])
  assert.equal(inputs.size, 0)
})

it('aborts only its own in-flight native dig when the body changes owner', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const { bot, ctx, goal, inputs } = fixture(true)
  let aborted = 0
  bot.dig = ref => { bot.targetDigBlock = ref; return new Promise(() => {}) }
  bot.stopDigging = () => { aborted++; bot.targetDigBlock = null }
  ctx.stuck = { goal }
  ctx.recovery = { action: 'bank_step' }
  assert.equal(bankStepRun(bot, ctx), 'running')
  await flush()
  assert.equal(bot.targetDigBlock?.name, 'dirt')
  ctx.body = { owner: 'breath' }
  t.mock.timers.tick(100)
  await flush()
  assert.equal(aborted, 1)
  assert.equal(inputs.size, 0)
})

it('releases the back-off key when the order clears recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'mineflayer'
  t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  for (const clear of [stuck.clearStuck, ctx => { ctx.recovery = null }]) {
    const { bot, ctx, goal, inputs, edits } = fixture()
    bot.setControlState = (key, enabled) => inputs.set(key, enabled)
    ctx.stuck = { goal }
    ctx.recovery = { action: 'bank_step' }
    assert.equal(bankStepRun(bot, ctx), 'running')
    await flush()
    assert.equal(inputs.get('back'), true)
    clear(ctx)
    t.mock.timers.tick(100)
    await flush()
    assert.equal(inputs.get('back'), false)
    assert.deepEqual(edits, [])
  }
})

it('releases the bank drive when the same owner changes step generation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const { bot, ctx, goal, inputs } = fixture(true)
  bot.setControlState = (key, enabled) => inputs.set(key, enabled)
  ctx.stuck = { goal }
  ctx.recovery = { action: 'bank_step' }
  assert.equal(bankStepRun(bot, ctx), 'running')
  await flush()
  t.mock.timers.tick(100)
  await flush()
  assert.equal(inputs.get('jump'), true)
  assert.equal(inputs.get('forward'), true)
  require('../src/step').nextStepGen(ctx)
  t.mock.timers.tick(100)
  await flush()
  assert.equal(inputs.get('jump'), false)
  assert.equal(inputs.get('forward'), false)
})

it('keeps the rest of the recovery episode edit-free after a bank click', async t => {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const { bot, ctx, goal } = fixture(true)
  ctx.stuck = { goal }
  ctx.recovery = { action: 'bank_step', status: 'failed:no-progress', st: { edited: true } }
  const decision = await recover.decide(bot, ctx, null, null)
  assert.equal(decision.action, 'sidestep')
  assert.equal(ctx.recovery.bankEdited, true)
})
