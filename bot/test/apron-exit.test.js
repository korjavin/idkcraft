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

function flatPit(t) {
  const { bot, ctx, changes } = pit(t)
  const p = new Vec3(3, 63, 22)
  ctx.castle.site = new Vec3(-184, 71, 386)
  ctx.knownCastles = [{ site: new Vec3(8, 65, -12), phase: 'complete', rot: 2, blueprintVersion: 3 }]
  ctx.step = ''
  ctx.stuck = { by: 'very-long' }
  ctx.body = { owner: 'recover' }
  ctx.flat = { cx: 5, cz: 20, r: 15, level: 64, phase: 'fill' }
  bot.entity.position = new Vec3(3.3, 63, 22.5)
  bot.equip = async item => { bot.heldItem = item }
  changes.set(String(p.offset(0, -1, 0)), 'oak_log')
  for (let dy = 0; dy <= 3; dy++) {
    changes.set(String(p.offset(0, dy, 0)), 'air')
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      changes.set(String(p.offset(x, dy, z)), dy === 1 ? 'cobblestone' : 'air')
    }
  }
  return { bot, ctx, changes, p }
}

test('flat: escape beneath four caps in a peer apron without cutting the log floor', async t => {
  const { bot, ctx, changes, p } = flatPit(t)
  const facts = recover.recoverFacts(bot, ctx)
  assert.equal(recover.recoverFacts(bot, { ...ctx, flat: null }).pillarDeny, 'place-protected')
  assert.equal(facts.pillarDeny, null)
  assert.equal(facts.pit, false)
  assert.equal(facts.walls, 4)
  assert.equal(facts.hopStep, null)
  assert.equal((await recover.decide(bot, ctx)).action, 'pillar_up')
  ctx.recovery.st = { phase: 'place', startFloor: p.y }
  bot.entity.position.y++
  recover.run(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  recover.run(bot, ctx)
  assert.equal(ctx.recovery.status, 'done')
  assert.equal(changes.get(String(p)), 'dirt')
  assert.equal(changes.get(String(p.offset(0, -1, 0))), 'oak_log')
  assert.equal(changes.get(String(p.offset(0, 1, 0))), 'air')
  assert.deepEqual(ctx.litter || [], [])
})

test('flat: only the active ordered square below castle grade and away from the fence permits a rise', t => {
  const { bot, ctx, changes, p } = flatPit(t)
  const offered = () => recover.RECOVER_MENU.pillar_up.feasible(recover.recoverFacts(bot, ctx), ctx)
  const f = ctx.flat
  assert.ok(offered())
  for (const patch of [{ level: 62 }, { level: null }, { cx: 25 }, { parked: true }, { phase: 'scan' }]) {
    ctx.flat = { ...f, ...patch }
    assert.ok(!offered())
  }
  ctx.flat = null
  assert.ok(!offered())
  ctx.flat = f
  for (const name of ['water', 'oak_planks', 'chest', 'lava']) {
    changes.set(String(p.offset(1, 1, 0)), name)
    assert.ok(!offered())
  }
  changes.set(String(p.offset(1, 1, 0)), 'dirt')
  assert.ok(offered())
  ctx.knownCastles[0].site = new Vec3(5, 65, 20)
  assert.ok(!offered())
})

for (const reason of ['replacement', 'occupant', 'dimension']) {
  test('flat: recheck before clicking after ' + reason, async t => {
    const { bot, ctx, p } = flatPit(t)
    await recover.decide(bot, ctx)
    ctx.recovery.st = { phase: 'place', startFloor: p.y }
    bot.entity.position.y++
    bot.equip = async item => {
      bot.heldItem = item
      if (reason === 'replacement') ctx.flat = { ...ctx.flat }
      if (reason === 'occupant') bot.players = { visitor: { entity: { position: p } } }
      if (reason === 'dimension') bot.game.dimension = 'the_nether'
    }
    recover.run(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(bot.placeBlock.mock.callCount(), 0)
    assert.equal(ctx.recovery.st.syncFail, 'preempted')
  })
}

test('enclosed fallback leaves the flat worker’s log floor over water intact', async t => {
  const { bot, ctx, p, changes } = flatPit(t)
  const enclosed = require('../src/enclosed')
  changes.set(String(p.offset(0, -2, 0)), 'water')
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) changes.set(String(p.offset(x, -1, z)), 'air')
  bot.dig = t.mock.fn(async () => {})
  ctx.lastPathStatus = 'noPath'
  for (let i = 0; i < enclosed.DISTINCT; i++) {
    bot.pathfinder.goal = new Vec3(i, 64, 18)
    enclosed.tick(bot, ctx, 1000 + i)
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.dig.mock.callCount(), 0)
})

for (const scenario of ['ordered fill', 'outside square', 'pillar banned', 'stranded backoff']) {
  test('flat: live goal routing with ' + scenario, async t => {
    const safe = scenario === 'ordered fill'
    const unstick = require('../src/behaviours/unstick')
    const { bot, ctx } = flatPit(t)
    ctx.body.owner = 'flat'
    if (scenario === 'outside square') ctx.flat.cx = 25
    if (scenario === 'stranded backoff') ctx.strandedBackoffUntil = Date.now() + 60000
    if (scenario === 'pillar banned') {
      for (let i = 0; i < recover.RECOVER_BAN_FAILS; i++) {
        recover.noteRecoverFail(ctx, bot.entity.position, 'pillar_up', 'failed:place-error')
      }
    }
    const { goals } = require('mineflayer-pathfinder')
    bot.pathfinder.goal = new goals.GoalPlaceBlock(new Vec3(-1, 64, 24), { getBlock: bot.blockAt }, { range: 4 })
    ctx.stuck.goal = bot.pathfinder.goal.pos
    ctx.stuck.key = 'flat:-1,64,24'
    assert.equal(unstick.tick(bot, ctx), 'recover')
    const trial = unstick.localTrial(ctx)
    assert.equal(!!trial, !safe)
    assert.equal(!!ctx.unstickNoEdit, !safe)
    ctx.body.owner = 'recover'
    const decision = await recover.decide(bot, ctx, {}, null, trial)
    assert.equal(decision?.action === 'pillar_up', safe)
  })
}
