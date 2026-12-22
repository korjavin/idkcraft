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

test('first rise fits under a flush dirt cap and the existing dig_pillar resumes the climb', async t => {
  const { bot, ctx, changes } = pit(t)
  const cap = new Vec3(0, 70, 0)
  changes.set(String(cap), 'dirt')
  ctx.scars = ctx.scars.filter(e => e.y !== 70)
  bot.players = { self: { entity: bot.entity } }
  bot.dig = t.mock.fn(async b => {
    assert.ok(b.position.equals(cap))
    changes.set(String(cap), 'air')
    scars.onBlockUpdate(bot, ctx, b, bot.blockAt(cap))
  })
  for (let y = 67; y <= 70; y++) {
    ctx.retreat = { action: 'gohome' }
    stepFailed(ctx, 'cannot-reach-home')
    const pick = await retreat.chooseRetreat(null, bot, ctx, { bot_health: 2, hostile_distance: 4, hostile_reachable: false })
    assert.equal(pick.action, 'pillar')
    ctx.step = pick.action
    if (y === 68) {
      assert.equal(ctx.recovery.action, 'dig_pillar')
      retreat.pillar(bot, ctx)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(bot.dig.mock.callCount(), 1)
      retreat.pillar(bot, ctx)
      assert.equal(ctx.recovery.st.dphase, 'pillar')
    } else ctx.recovery.st = {}
    Object.assign(ctx.recovery.st, { phase: 'place', startFloor: y })
    bot.entity.position.y = y + 1
    retreat.pillar(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    retreat.pillar(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
  }
  assert.equal(bot.placeBlock.mock.callCount(), 4)
  assert.equal(bot.dig.mock.callCount(), 1)
})

test('above the yard only scarred cells below the lowest terrace are filled and kept by tidy', async t => {
  const { bot, ctx, changes } = pit(t)
  ctx.castle.site.x = -36
  ctx.retreat = { action: 'pillar' }
  ctx.scars = ctx.scars.map(e => ({ ...e, y: e.y + 3 }))
  changes.set(String(new Vec3(0, 70, 0)), 'dirt')
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (let y = 71; y <= 72; y++) changes.set(String(new Vec3(x, y, z)), y === 72 ? 'grass_block' : 'dirt')
    if (x !== 1) changes.set(String(new Vec3(x, 73, z)), 'grass_block')
  }
  const castle = require('../src/behaviours/castle')
  require('../src/behaviours/util').trackPlaced(bot, ctx)
  for (const y of [71, 72]) {
    const p = new Vec3(0, y, 0)
    ctx.recovery = { action: 'pillar_up', retreatOwner: ctx.retreat, st: { phase: 'place', startFloor: y } }
    bot.entity.position.y = y + 1
    const saved = ctx.scars
    ctx.scars = []
    assert.equal(allowed(bot, ctx, p), false)
    ctx.scars = saved
    ctx.castle.site.x = -32
    assert.equal(allowed(bot, ctx, p), false)
    ctx.castle.site.x = -36
    recover.run(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(bot.blockAt(p).name, 'dirt')
    assert.equal(castle.isLitter(bot, ctx, ctx.castle, 0, y, 0, 31, 27), false)
  }
  assert.equal(allowed(bot, ctx, new Vec3(0, 73, 0)), false)
})

test('empty grass at the surface passes but players, mobs and a built roof still block the first jump', t => {
  const { bot, ctx, changes } = pit(t)
  ctx.retreat = { action: 'pillar' }
  ctx.recovery = { action: 'pillar_up', retreatOwner: ctx.retreat }
  const ok = () => allowed(bot, ctx, new Vec3(0, 67, 0))
  const read = bot.blockAt
  bot.blockAt = p => p.equals(new Vec3(0, 71, 0))
    ? { name: 'short_grass', boundingBox: 'empty', shapes: [] } : read(p)
  assert.ok(ok())
  const roof = String(new Vec3(0, 70, 0))
  changes.set(roof, 'oak_planks')
  assert.equal(ok(), false)
  changes.set(roof, 'dirt')
  bot.entities[5] = { type: 'mob', name: 'sheep', position: new Vec3(0, 71, 0) }
  assert.equal(ok(), false)
  delete bot.entities[5]
  bot.players = { visitor: { entity: { position: new Vec3(0, 71, 0) } } }
  assert.equal(ok(), false)
})
