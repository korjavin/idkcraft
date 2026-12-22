'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const recover = require('../src/behaviours/recover')
const retreat = require('../src/behaviours/retreat')
const scars = require('../src/scars')
const { stepFailed } = require('../src/step')
const litter = require('../src/litter')
const { allowed } = require('../src/apron-exit')

function pit(t) {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  const dim = 'overworld'
  const ctx = {
    work: true, step: 'gohome',
    home: { built: true, site: { x: -30, y: 71, z: 0 } },
    castle: { fleetProject: 1, phase: 'complete', site: { x: -32, y: 71, z: -10 }, rot: 0, blueprintVersion: 2 },
    scars: scars.entriesOf([70, 69, 68].map(y => ({ x: 0, y, z: 0, dim, name: y === 70 ? 'grass_block' : 'dirt', cause: 'dig', t: 1 }))),
  }
  const changes = new Map()
  const bot = {
    game: { dimension: dim }, health: 2, entity: { position: new Vec3(0.5, 67, 0.6), onGround: true },
    entities: { 3: { type: 'mob', name: 'creeper', position: new Vec3(2, 64, 1) } },
    inventory: { items: () => [{ name: 'dirt', count: 15 }] },
    blockAt(p) {
      const name = changes.get(String(p)) || (p.y < 67 ? 'stone' : p.y > 70 || (!p.x && !p.z) ? 'air' : 'dirt')
      const air = name === 'air'
      return { position: p, name, boundingBox: air ? 'empty' : 'block', shapes: air ? [] : [[0, 0, 0, 1, 1, 1]] }
    },
    pathfinder: { isMoving: () => false },
    equip: async () => {},
    placeBlock: t.mock.fn(async (ref, face, { canPlace }) => {
      assert.ok(canPlace())
      const p = ref.position.plus(face)
      const before = bot.blockAt(p)
      changes.set(String(p), 'dirt')
      scars.onBlockUpdate(bot, ctx, before, bot.blockAt(p))
      litter.onBlockUpdate(bot, ctx, before, bot.blockAt(p))
    }),
  }
  return { bot, ctx, changes }
}

test('low health retreat after a failed home leg fills the open pit only up to grade', async t => {
  const { bot, ctx } = pit(t)
  for (let y = 67; y <= 71; y++) {
    ctx.retreat = { action: 'gohome' }
    stepFailed(ctx, 'cannot-reach-home')
    const pick = await retreat.chooseRetreat(null, bot, ctx, { bot_health: 2, hostile_distance: 4, hostile_reachable: false })
    if (y === 71 && pick.action !== 'pillar') break
    assert.equal(pick.action, 'pillar')
    ctx.step = pick.action
    ctx.recovery.st = { phase: 'place', startFloor: y }
    bot.entity.position.y = y + 1
    retreat.pillar(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    retreat.pillar(bot, ctx)
    if (y < 71) assert.equal(ctx.stepStatus, 'done')
  }
  assert.equal(bot.placeBlock.mock.callCount(), 4)
  assert.equal(bot.blockAt(new Vec3(0, 71, 0)).name, 'air')
  assert.deepEqual(ctx.scars, [])
  assert.deepEqual(ctx.litter || [], [])
})

test('apron exception refuses unproved, open-sided, occupied or planned columns and prevents fresh pits', t => {
  const { bot, ctx, changes } = pit(t)
  ctx.retreat = { action: 'pillar' }
  ctx.recovery = { action: 'pillar_up', retreatOwner: ctx.retreat }
  const ok = () => allowed(bot, ctx, new Vec3(0, 67, 0))
  assert.ok(ok())
  const wall = String(new Vec3(1, 67, 0))
  for (const name of ['air', 'oak_planks', 'water']) {
    changes.set(wall, name)
    assert.equal(ok(), false)
  }
  changes.clear()
  bot.players = { visitor: { entity: { position: new Vec3(0, 70, 0) } } }
  assert.equal(ok(), false)
  bot.players = {}
  ctx.knownCastles = [{ site: { x: 0, y: 71, z: 0 }, blueprintVersion: 2 }]
  assert.equal(ok(), false)
  ctx.knownCastles = []
  ctx.scars = ctx.scars.filter(e => e.y !== 70)
  assert.ok(ok(), 'two confirmed dirt cuts above the unrecorded bottom')
  ctx.scars = []
  assert.equal(ok(), false)
  bot.entity.position.y = 71
  assert.equal(recover.digInVeto(bot, ctx, 1, 0, 0, true), 'protected')
})

test('a late terrain change while equipping cancels the fill', async t => {
  const { bot, ctx, changes } = pit(t)
  ctx.retreat = { action: 'pillar' }
  ctx.recovery = { action: 'pillar_up', retreatOwner: ctx.retreat, st: { phase: 'place', startFloor: 67 } }
  bot.entity.position.y = 68
  bot.equip = async () => { changes.set(String(new Vec3(0, 68, 0)), 'oak_planks') }
  recover.run(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.recovery.st.syncFail, 'preempted')
  assert.equal(bot.placeBlock.mock.callCount(), 0)
})
