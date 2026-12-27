'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Vec3 } = require('vec3')
const castlefetch = require('../src/behaviours/castlefetch')
const castle = require('../src/behaviours/castle')
const { movementsToSettings } = require('../src/bridge')
const { createTicker } = require('../src/index')
const { stubBrain } = require('../src/brain')
const memory = require('../src/memory')
const enclosed = require('../src/enclosed')
const egress = require('../src/temporary-egress')
const quarry = require('../src/castle-quarry')
const goal = require('../src/goal')
const { isFinished, IDLE_RUN_MS, idleRunGuard } = require('../src/step')

const v = (x, y, z) => new Vec3(x, y, z)
const k = p => [p.x, p.y, p.z].join(',')
const states = { air: 0, bedrock: 1, andesite: 2, dirt: 3, grass_block: 4, gravel: 5, water: 6, diorite: 7 }

function game(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'castle-quarry-'))
  const prevFile = process.env.BOT_MEMORY_FILE
  process.env.BOT_MEMORY_FILE = path.join(tmp, 'quarry.json')
  t.after(() => {
    if (prevFile == null) delete process.env.BOT_MEMORY_FILE
    else process.env.BOT_MEMORY_FILE = prevFile
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => prior == null ? delete process.env.BOT_BODY : process.env.BOT_BODY = prior)
  t.mock.method(castle, 'menuFact', () => 'stone-none')
  const cells = new Map(), cuts = [], goals = [], native = []
  const put = (p, name) => cells.set(k(p), name)
  const entry = v(0, 40, 0)
  const open = (p, head = 2) => { for (let i = 0; i <= head; i++) put(p.offset(0, i, 0), 'air') }
  open(entry, 20)
  open(entry.offset(0, 0, -1), 20)
  const items = [{ name: 'stone_pickaxe', count: 1 }, { name: 'andesite', count: 0 }]
  const bot = {
    username: 'quarry', supportedFeatures: {}, supportsGuardedDig: true,
    game: { dimension: 'overworld', minY: 0, height: 61 }, spawnPoint: entry, heldItem: items[0],
    entity: { position: entry.offset(0.5, 0, 0.5), onGround: true }, entities: {}, players: {},
    inventory: { items: () => items }, registry: { itemsByName: {}, blocksByName: {} },
    blockAt(p) {
      const n = cells.has(k(p)) ? cells.get(k(p)) : 'bedrock'
      return n && { position: p, name: n, stateId: states[n], type: states[n], boundingBox: n === 'air' ? 'empty' : 'block', diggable: n !== 'bedrock' }
    },
    mine(...args) { native.push(args); return new Promise(() => {}) },
    findBlocks: () => [], chat() {}, equip: async it => { bot.heldItem = it },
    pathfinder: { goal: null, movements: { canDig: true, allowParkour: true, allow1by1towers: true, exclusionAreasBreak: [] },
      isMoving() { return !!this.goal }, setGoal(g) {
        this.goal = g
        if (g) goals.push({ p: v(g.x, g.y, g.z), flags: movementsToSettings(this.movements, bot.registry) })
      } },
    async dig(b, _look, _face, check, guard) {
      assert.equal(guard.dimension, bot.game.dimension)
      assert.equal(guard.expectedStateId, b.stateId)
      assert.ok(check())
      await bot.beforeSend?.(b)
      if (!guard.consume()) throw new Error('stale operation')
      assert.equal(guard.consume(), false)
      cuts.push({ p: b.position, name: b.name })
      put(b.position, 'air')
      if (b.name === 'andesite') items[1].count++
    },
  }
  const ctx = { step: 'castlefetch', stepStatus: 'running', work: true, castleWord: { kind: 'stone', left: 3 },
    castle: { site: v(150, 40, 150), rot: 0, blueprintVersion: 1, phase: 'body' } }
  async function tick() {
    castlefetch(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    const g = bot.pathfinder.goal
    if (g && Number.isInteger(g.x)) bot.entity.position = v(g.x + 0.5, g.y, g.z + 0.5)
  }
  async function run(n = 500) {
    for (let i = 0; i < n && !isFinished(ctx.stepStatus); i++) await tick()
    return ctx.stepStatus
  }
  return { bot, ctx, items, cuts, goals, native, put, open, tick, run, entry }
}

test('ordinary castlefetch collects a batch at the deep returnable face and walks back past a tempting shaft', async t => {
  const f = game(t)
  const ramp = [f.entry]
  for (let i = 1; i <= 10; i++) {
    const p = v(i, 40 - i, 0)
    f.open(p)
    ramp.push(p)
  }
  const end = ramp.at(-1)
  const seam = [end.offset(1, 0, 0), end.offset(0, 0, 1), end.offset(0, 0, -1)]
  for (const p of seam) f.put(p, 'andesite')
  const shaft = v(-1, 32, 0)
  f.open(shaft, 28)
  f.put(shaft.offset(-1, 0, 0), 'andesite')
  assert.equal(await f.run(), 'done')
  assert.equal(f.items[1].count, 3)
  assert.deepEqual(f.cuts.map(c => k(c.p)).sort(), seam.map(k).sort())
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  assert.ok(f.goals.every(g => g.flags.allowBreak === 'false' && g.flags.allowPlace === 'false'))
  assert.ok(f.goals.some(g => g.p.y === 30))
  assert.equal(f.native.length, 0)
  for (const p of ramp) assert.equal(f.bot.blockAt(p.offset(0, -1, 0)).name, 'bedrock')
})

function useExactBlocks(f, lostShapeAt) {
  const { bot } = f
  const registry = require('minecraft-data')('26.1.2')
  const Block = require('prismarine-block')(registry)
  let snowy = false
  const original = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = original(p)
    if (!b) return null
    const props = b.name === 'grass_block' ? { snowy } : {}
    const exact = Block.fromProperties(registry.blocksByName[b.name].id, props, 0)
    exact.position = b.position
    if (lostShapeAt && b.name === 'dirt' && k(p) === k(lostShapeAt)) exact.shapes = null
    return exact
  }
  bot.registry = registry
  bot.inventory.emptySlotCount = () => 30
  for (const it of f.items) it.type = registry.itemsByName[it.name].id
  return () => { snowy = true }
}

test('durable quarry return rejoins its verified tread after coasting onto the lip', async t => {
  for (const kind of ['dry contact', 'correction timeout', 'failed waypoint', 'changed floor', 'occupied tread', 'airborne', 'different goal', 'outside contact']) await t.test(kind, st => {
    const f = game(st)
    useExactBlocks(f)
    const { bot, ctx, entry } = f
    ctx.step = 'castle'
    const tread = entry.offset(1, 0, 0)
    const start = tread.offset(1, 0, 0)
    const lip = tread.offset(0, 0, 1)
    for (const p of [tread, start, lip]) f.open(p)
    f.put(lip.offset(0, -1, 0), 'air')
    bot.entity.position = start.offset(0.5, 0, 0.5)
    const receipt = ctx.castle.quarryEntrance = { ...egress.terrain.stance(bot, entry), world: egress.terrain.identity(bot) }
    let moving = true
    bot.pathfinder.isMoving = () => moving
    // Let each search call visit one node, regardless of runner load.
    let scanMs = 0
    st.mock.method(performance, 'now', () => (scanMs += 8))
    const nextWaypoint = now => {
      const sent = f.goals.length
      for (let i = 0; i < 10 && f.goals.length === sent; i++) {
        assert.equal(quarry.resume(bot, ctx, now), true)
      }
      assert.equal(f.goals.length, sent + 1, 'the sliced search issues a return waypoint')
      return f.goals.at(-1).p
    }
    assert.deepEqual(nextWaypoint(1000), tread)
    const first = bot.pathfinder.goal
    bot.entity.position = lip.offset(0.5, 0, kind === 'outside contact' ? 0.31 : 0.2)
    moving = false
    ctx.lastPathStatus = kind === 'failed waypoint' ? 'noPath' : 'success'
    if (kind === 'changed floor') f.put(tread.offset(0, -1, 0), 'dirt')
    if (kind === 'occupied tread') bot.players.peer = { entity: { position: tread.offset(0.5, 0, 0.5) } }
    if (kind === 'airborne') bot.entity.onGround = false
    const other = { x: 9, y: 40, z: 0 }
    if (kind === 'different goal') bot.pathfinder.setGoal(other)

    const corrects = kind === 'dry contact' || kind === 'correction timeout'
    assert.equal(quarry.resume(bot, ctx, 1100), corrects ? true : null)
    assert.equal(ctx.castle.quarryEntrance, receipt)
    assert.deepEqual(f.cuts, [])
    assert.equal(f.native.length, 0)
    if (!corrects) {
      assert.equal(bot.pathfinder.goal, kind === 'different goal' ? other : kind === 'airborne' ? first : null)
      return
    }
    assert.notEqual(bot.pathfinder.goal, first)
    assert.deepEqual(f.goals.at(-1).p, tread)
    const rejoin = bot.pathfinder.goal
    moving = true
    assert.equal(quarry.resume(bot, ctx, 1200), true)
    assert.equal(bot.pathfinder.goal, rejoin)
    if (kind === 'correction timeout') {
      assert.equal(quarry.resume(bot, ctx, 13100), null)
      assert.equal(quarry.resume(bot, ctx, 13200), null)
      assert.equal(bot.pathfinder.goal, null)
      assert.equal(ctx.castle.quarryEntrance, receipt)
      assert.equal(f.goals.length, 2)
      return
    }
    bot.entity.position = tread.offset(0.5, 0, 0.5)
    assert.deepEqual(nextWaypoint(1300), entry)
    assert.equal(ctx.castle.quarryEntrance, receipt)
    bot.entity.position = entry.offset(0.5, 0, 0.5)
    assert.equal(quarry.resume(bot, ctx, 1400), null)
    assert.equal(ctx.castle.quarryEntrance, undefined)
    assert.equal(bot.pathfinder.goal, null)
    assert.ok(f.goals.every(g => g.flags.allowBreak === 'false' && g.flags.allowPlace === 'false'))
  })
})

test('a fresh process returns from a grounded quarry lip only with a verified route', async t => {
  for (const kind of ['dry contact', 'turned ramp', 'far outdoor contact', 'outside contact', 'diagonal contact', 'airborne', 'stale world',
    'changed entrance', 'occupied tread', 'blocked body', 'disconnected route', 'foreign goal', 'urgent owner',
    'explicit order', 'changed during rejoin', 'order during rejoin', 'replacement during rejoin',
    'airborne during rejoin', 'rejoin timeout']) await t.test(kind, st => {
    const f = game(st)
    useExactBlocks(f)
    const { bot, ctx, entry } = f
    const T = egress.terrain
    ctx.step = 'castle'
    const far = kind === 'far outdoor contact'
    const turn = entry.offset(far ? 129 : 1, 0, 0)
    const tread = kind === 'turned ramp' ? turn.offset(0, -1, 1) : turn
    const lip = kind === 'turned ramp' ? tread.offset(1, 0, 0) : tread.offset(0, 0, 1)
    for (const p of [turn, tread, lip]) f.open(p)
    if (far) for (let x = 1; x <= 129; x++) f.open(entry.offset(x, 0, 0), 20)
    f.put(lip.offset(0, -1, 0), 'air')
    const receipt = ctx.castle.quarryEntrance = { ...T.stance(bot, entry), world: T.identity(bot) }
    bot.entity.position = kind === 'turned ramp' ? lip.offset(0.2, 0, 0.5) :
      lip.offset(kind === 'diagonal contact' ? 0.2 : 0.5, 0, kind === 'outside contact' ? 0.31 : 0.2)
    if (kind === 'airborne') bot.entity.onGround = false
    if (kind === 'stale world') receipt.world += 'stale'
    if (kind === 'changed entrance') f.put(entry.offset(0, -1, 0), 'dirt')
    if (kind === 'occupied tread') bot.players.peer = { entity: { position: tread.offset(0.5, 0, 0.5) } }
    if (kind === 'blocked body') f.put(lip.offset(0, 1, 0), 'bedrock')
    if (kind === 'disconnected route') {
      f.open(entry.offset(-1, 0, 0), 20)
      f.put(turn.offset(0, 1, 0), 'bedrock')
    }
    if (kind === 'urgent owner') ctx.body = { owner: 'fight' }
    if (kind === 'explicit order') ctx.gocastle = true
    const other = { x: 9, y: 40, z: 0 }
    if (kind === 'foreign goal') bot.pathfinder.goal = other

    const corrects = ['dry contact', 'turned ramp', 'far outdoor contact', 'rejoin timeout'].includes(kind) || kind.endsWith('during rejoin')
    let now = 1000
    for (let i = 0; i < 100 && !bot.pathfinder.goal; i++) quarry.resume(bot, ctx, now += 100)
    assert.equal(ctx.castle.quarryEntrance, receipt)
    if (!corrects) {
      assert.equal(bot.pathfinder.goal, kind === 'foreign goal' ? other : null)
      assert.deepEqual(f.goals, [])
      return
    }
    assert.deepEqual(f.goals.at(-1)?.p, tread)
    const first = bot.pathfinder.goal
    assert.equal(quarry.resume(bot, ctx, now += 100), true)
    assert.equal(bot.pathfinder.goal, first)
    if (kind === 'changed during rejoin') f.put(tread.offset(0, -1, 0), 'dirt')
    if (kind === 'order during rejoin') ctx.gocastle = true
    if (kind === 'replacement during rejoin') bot.pathfinder.goal = other
    if (kind === 'airborne during rejoin') bot.entity.onGround = false
    if (kind === 'rejoin timeout') now += 12000
    if (kind.endsWith('during rejoin') || kind === 'rejoin timeout') {
      assert.equal(quarry.resume(bot, ctx, now += 100), null)
      assert.equal(quarry.resume(bot, ctx, now += 100), null)
      assert.equal(bot.pathfinder.goal, kind === 'replacement during rejoin' ? other : null)
      assert.equal(ctx.castle.quarryEntrance, receipt)
      assert.equal(f.goals.length, 1)
      return
    }
    for (let i = 0; i < 140 && ctx.castle.quarryEntrance; i++) {
      const g = bot.pathfinder.goal
      assert.ok(g)
      bot.entity.position = v(g.x + 0.5, g.y, g.z + 0.5)
      quarry.resume(bot, ctx, now += 100)
    }
    assert.deepEqual(T.feet(bot), entry)
    assert.equal(ctx.castle.quarryEntrance, undefined)
    assert.equal(bot.pathfinder.goal, null)
    assert.deepEqual(f.cuts, [])
    assert.deepEqual(f.native, [])
    assert.ok(f.goals.every(g => g.flags.allowBreak === 'false' && g.flags.allowPlace === 'false'))
  })
})

function agingRoute(t, lostShape = false) {
  const f = game(t), { entry } = f
  const turf = entry.offset(1, -1, 0), target = entry.offset(5, 0, 1)
  const makeSnowy = useExactBlocks(f, lostShape && turf)
  for (let x = 1; x <= 6; x++) f.open(entry.offset(x, 0, 0))
  f.put(turf, 'dirt')
  f.put(target, 'andesite')
  return { ...f, turf, target, makeSnowy }
}

test('ordinary quarry refreshes only the dry full turf already walked behind the worker', async t => {
  for (const change of ['dry grass', 'water', 'holes', 'unknown', 'snow', 'original shape unknown', 'occupied', 'headroom', 'reserved', 'face', 'face support']) {
    await t.test(change, async t => {
      const f = agingRoute(t, change === 'original shape unknown')
      const { bot, ctx, entry, turf, target } = f
      let trip
      for (let n = 0; n < 36; n++) {
        await f.tick()
        trip = ctx.castleFetch?.quarryTrip
        if (trip?.trail.length >= 3 && !f.cuts.length) break
      }
      assert.equal(trip.mode, 'face')
      assert.equal(trip.trail.length, 3)
      assert.ok(trip.plan.face)
      assert.deepEqual(trip.plan.face.pos, target)
      const saved = ctx.castle.quarryEntrance, old = trip.trail
      assert.equal(old[1].floor, bot.registry.blocksByName.dirt.defaultState)
      const oldFace = trip.plan.face.state, oldSupport = trip.plan.face.floor
      const observed = { water: 'water', holes: 'air', unknown: null }
      f.put(turf, Object.hasOwn(observed, change) ? observed[change] : 'grass_block')
      if (change === 'snow') f.makeSnowy()
      if (change === 'occupied') bot.players.Peer = { entity: { position: turf.offset(0.5, 1, 0.5) } }
      if (change === 'headroom') f.put(turf.offset(0, 2, 0), 'bedrock')
      if (change === 'reserved') t.mock.method(require('../src/fleet-access-record'), 'snapshot', () =>
        ({ reserved: new Set([k(turf)]) }))
      if (change === 'face') f.put(target, 'dirt')
      if (change === 'face support') f.put(target.offset(0, -1, 0), 'water')

      await f.tick()
      assert.equal(ctx.castle.quarryEntrance, saved)
      assert.equal(old[1].floor, bot.registry.blocksByName.dirt.defaultState, 'do not rewrite original plans and witnesses')
      const valid = change === 'dry grass'
      if (valid) {
        assert.equal(trip.mode, 'face')
        assert.equal(trip.trail[1].floor, bot.registry.blocksByName.grass_block.defaultState)
        assert.equal(trip.plan.face.state, oldFace)
        assert.equal(trip.plan.face.floor, oldSupport)
      } else if (change !== 'face' && change !== 'face support') {
        assert.equal(trip.trail, old, 'do not publish a partial witness on a changed or occupied route')
      }
      const status = await f.run()
      assert.equal(f.items[1].count, Number(valid))
      assert.deepEqual(f.cuts.map(c => k(c.p)), valid ? [k(target)] : [])
      if (valid) {
        assert.equal(status, 'done')
        assert.deepEqual(bot.entity.position.floored(), entry)
        assert.equal(ctx.castle.quarryEntrance, undefined)
        assert.equal(bot.blockAt(turf).name, 'grass_block')
      }
    })
  }
})

function longBench(t, length, direction, setup = game) {
  const f = setup(t)
  if (f.seam) f.put(f.seam, 'air')
  useExactBlocks(f)
  f.open(f.entry.offset(1, 0, 0), 20)
  const stands = [f.entry]
  for (let i = 1; i <= length; i++) {
    const next = f.entry.offset(0, -Math.ceil(i / 2), i * direction)
    stands.push(next)
    f.open(next)
    f.put(next, i === length ? 'andesite' : 'dirt')
    f.put(next.offset(0, -1, 0), 'dirt')
  }
  return { ...f, stands }
}

async function replanBench(f, tick, changed) {
  let trip
  for (let n = 0; n < 100; n++) {
    await tick()
    trip = f.ctx.castleFetch?.quarryTrip
    if (f.cuts.length && egress.terrain.same(trip?.trail.at(-1), f.stands[1]) && trip.plan?.steps?.length) break
  }
  assert.ok(trip?.plan?.steps?.length)
  const next = trip.plan.steps[0].next
  const floor = egress.terrain.shift(next, 0, -1)
  assert.equal(f.bot.blockAt(floor).name, 'dirt')
  f.put(floor, changed)
  await tick()
  assert.equal(trip.plan, null, 'the changed future tread invalidates the exact old plan')
  assert.ok(f.ctx.castle.quarryEntrance)
  assert.ok(f.bot.entity.position.floored().equals(f.stands[1]))
  assert.equal(f.items[1].count, 0)
  return trip
}

test('ordinary quarry settles on its certified tread and replans to real stone', async t => {
  for (const [direction, steps, changed] of [[1, 7, 'bedrock'], [-1, 5, 'grass_block']]) await t.test(changed, async st => {
    const f = longBench(st, steps, direction)
    const trip = await replanBench(f, f.tick, changed)
    const receipt = f.ctx.castle.quarryEntrance
    const before = f.cuts.length, goals = f.goals.length
    f.bot.entity.onGround = false
    f.bot.entity.position.y += 0.1
    await f.tick()
    assert.equal(f.ctx.stepStatus, 'running')
    assert.equal(trip.plan, null)
    assert.equal(f.ctx.castle.quarryEntrance, receipt)
    assert.equal(f.cuts.length, before)
    assert.equal(f.goals.length, goals)

    f.bot.entity.position.y -= 0.1
    f.bot.entity.onGround = true
    assert.equal(await f.run(), 'done')
    assert.ok(f.cuts.some(c => c.name === 'andesite' && k(c.p) === k(f.stands.at(-1))))
    assert.equal(f.items[1].count, 1)
    assert.ok(f.bot.entity.onGround && f.bot.entity.position.floored().equals(f.entry))
    assert.equal(f.ctx.castle.quarryEntrance, undefined)
  })
})

test('ordinary quarry settle keeps strict footing and releases an unsafe or overdue replan', async t => {
  for (const reason of ['grounded', 'floor', 'fall', 'occupied', 'timeout']) await t.test(reason, async st => {
    const f = longBench(st, 7, 1)
    let now = Date.now()
    st.mock.method(Date, 'now', () => now)
    const trip = await replanBench(f, f.tick, 'bedrock')
    const receipt = f.ctx.castle.quarryEntrance
    const before = f.cuts.length, goals = f.goals.length
    const feet = f.bot.entity.position.floored()
    if (reason === 'grounded') {
      assert.equal(await f.run(), 'done')
      assert.equal(f.items[1].count, 1)
      assert.equal(f.ctx.castle.quarryEntrance, undefined)
      return
    }
    f.bot.entity.onGround = false
    if (reason === 'floor') f.put(feet.offset(0, -1, 0), 'water')
    if (reason === 'fall') f.bot.entity.position.y -= 1
    if (reason === 'occupied') f.bot.players.peer = { entity: { position: f.bot.entity.position.clone() } }
    await f.tick()
    if (reason === 'timeout') {
      assert.equal(f.ctx.stepStatus, 'running')
      now += 3000
      await f.tick()
    } else {
      assert.equal(trip.replanSettleUntil, undefined)
      if (reason === 'floor') {
        assert.equal(trip.mode, 'return')
        await f.tick()
      }
    }
    assert.equal(f.ctx.stepStatus, 'failed:quarry-no-stance')
    assert.equal(f.ctx.castle.quarryEntrance, receipt)
    assert.equal(f.cuts.length, before)
    assert.equal(f.goals.length, goals)
  })
})

test('ordinary ticker lets stop and urgent defense preempt a stationary quarry replan', async t => {
  for (const action of ['stop', 'fight']) await t.test(action, async st => {
    const f = longBench(st, 7, 1, idleQuarry)
    const { bot, ctx } = f
    await replanBench(f, () => f.dispatch(100), 'bedrock')
    const receipt = ctx.castle.quarryEntrance, before = f.cuts.length, goals = f.goals.length
    bot.entity.onGround = false
    assert.equal((await f.dispatch(100)).action, 'castlefetch')
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(f.cuts.length, before)
    assert.equal(f.goals.length, goals)

    if (action === 'stop') {
      f.ticker.stop()
      assert.notEqual((await f.dispatch(100, false))?.action, 'castlefetch')
      assert.equal(bot.pathfinder.goal, null)
      assert.equal(f.goals.length, goals)
    } else {
      const sword = { name: 'wooden_sword', count: 1 }
      const mob = { id: 91, type: 'mob', name: 'skeleton', height: 1.8, position: bot.entity.position.offset(0, 0, 1) }
      let swings = 0
      bot.heldItem = sword
      f.items.push(sword)
      bot.lookAt = async () => {}
      bot.attack = target => { assert.equal(target, mob); swings++ }
      bot.entities[mob.id] = mob
      assert.equal((await f.dispatch(100, false)).action, 'fight')
      assert.equal(swings, 1)
    }
    assert.equal(f.cuts.length, before)
    assert.equal(ctx.castle.quarryEntrance, receipt)
    assert.equal(f.items[1].count, 0)
  })
})

test('grounded completed bench treads become walking-only after the next step', async t => {
  for (const [length, direction] of [[7, -1], [5, 1]]) await t.test(`bench of ${length}`, async t => {
    const f = longBench(t, length, direction), { bot, stands } = f
    const floor = stands[2].offset(0, -1, 0)
    let trip
    for (let n = 0; n < 80; n++) {
      await f.tick()
      trip = f.ctx.castleFetch?.quarryTrip
      if (trip?.trail.some(p => k(p) === k(stands[3]))) break
    }
    assert.equal(k(trip.trail.at(-1)), k(stands[3]))
    assert.deepEqual(trip.plan.witness.pos, stands.at(-1))
    const witness = trip.plan.witness, saved = f.ctx.castle.quarryEntrance, old = trip.trail
    f.put(floor, 'grass_block')
    await f.tick()
    assert.equal(trip.mode, 'face')
    assert.equal(trip.plan.witness, witness)
    assert.equal(f.ctx.castle.quarryEntrance, saved)
    assert.equal(old[2].floor, bot.registry.blocksByName.dirt.defaultState)
    assert.equal(trip.trail[2].floor, bot.registry.blocksByName.grass_block.defaultState)
    assert.equal(await f.run(), 'done')
    assert.equal(f.items[1].count, 1)
    assert.equal(bot.blockAt(floor).name, 'grass_block')
    assert.deepEqual(f.cuts.map(c => k(c.p)), stands.slice(1).map(k))
    assert.deepEqual(bot.entity.position.floored(), f.entry)
    assert.equal(f.ctx.castle.quarryEntrance, undefined)
  })
})

test('a bench floor stays exact without a grounded handoff or when reused for work', async t => {
  for (const change of ['in transit', 'standing on last', 'coasted past', 'above floor', 'reused for work', 'estate']) await t.test(change, async t => {
    const f = longBench(t, 7, 1), { bot, stands } = f
    const floor = stands[2].offset(0, -1, 0), later = stands[3].offset(0, -1, 0)
    let trip
    for (let n = 0; n < 80; n++) {
      await f.tick()
      trip = f.ctx.castleFetch?.quarryTrip
      if (k(bot.entity.position.floored()) === k(stands[2])) break
    }
    assert.equal(k(trip.trail.at(-1)), k(stands[1]))
    const original = trip.plan
    assert.deepEqual(original.clearedStep.next, { ...stands[2], floor: bot.registry.blocksByName.dirt.defaultState })
    let workFace
    if (change === 'in transit') {
      // The waypoint has been sent but has not settled on the certified tread.
      bot.entity.onGround = false
      f.put(floor, 'grass_block')
      await f.tick()
      assert.equal(trip.trail.some(p => k(p) === k(stands[2])), false)
      assert.ok(f.cuts.every(c => c.name !== 'andesite'))
      return
    }
    if (change === 'coasted past') {
      // The descent crossed a valid midpoint but the body never settled on it.
      f.open(stands[3])
      bot.entity.position = stands[3].offset(0.5, 0, 0.5)
      await f.tick()
      assert.equal(k(trip.trail.at(-1)), k(stands[3]))
      assert.ok(trip.trail.some(p => k(p) === k(stands[2])))
      f.put(floor, 'grass_block')
      await f.tick()
      assert.equal(trip.mode, 'return')
      assert.equal(bot.blockAt(stands.at(-1)).name, 'andesite')
      return
    }
    if (change === 'above floor') bot.entity.position.y += 0.25
    // A changed upcoming landing discards the original plan before its next cut.
    if (change === 'reused for work') f.put(later, 'bedrock')
    await f.tick()
    assert.equal(k(trip.trail.at(-1)), k(stands[2]))
    if (change === 'reused for work') {
      assert.equal(trip.plan, null)
      workFace = stands[2].offset(1, 0, 0)
      f.put(workFace, 'andesite')
      f.put(later, 'dirt')
      for (let n = 0; n < 30 && !f.cuts.some(c => k(c.p) === k(workFace)); n++) await f.tick()
      assert.ok(f.cuts.some(c => k(c.p) === k(workFace)))
      assert.equal(trip.actionCells.get(k(floor)), null, 'the new face keeps its working stand exact')
      assert.equal(trip.actionCells.get(k(workFace)), null, 'the rock and actual dig stay recorded')
    }
    if (change !== 'standing on last') {
      for (let n = 0; n < 50 && !trip.trail.some(p => k(p) === k(stands[3])); n++) await f.tick()
      assert.equal(k(trip.trail.at(-1)), k(stands[3]))
    }
    if (change === 'estate') t.mock.method(memory, 'personalSites', () =>
      ({ homes: [{ site: floor }], farms: [], castles: [] }))
    const before = f.cuts.length
    f.put(floor, 'grass_block')
    await f.tick()
    assert.equal(trip.mode, 'return')
    assert.equal(f.cuts.length, before)
    assert.equal(bot.blockAt(stands.at(-1)).name, 'andesite')
  })
})

test('a later trip segment keeps its earlier cut footing exact', async t => {
  const f = agingRoute(t)
  const { bot, ctx, entry, target } = f
  const first = entry.offset(2, 0, 1), workFloor = entry.offset(2, -1, 0)
  f.put(first, 'andesite')
  f.put(workFloor, 'dirt')
  let trip
  for (let n = 0; n < 32; n++) {
    await f.tick()
    trip = ctx.castleFetch?.quarryTrip
    if (f.cuts.length === 1 && trip.trail.at(-1).x > 2) break
  }
  assert.deepEqual(f.cuts.map(c => k(c.p)), [k(first)])
  assert.ok(trip.trail.slice(1, -1).some(p => k(p) === k(workFloor.offset(0, 1, 0))))
  f.put(workFloor, 'grass_block')
  await f.tick()
  assert.equal(trip.mode, 'return')
  await f.run()
  assert.deepEqual(f.cuts.map(c => k(c.p)), [k(first)])
  assert.equal(bot.blockAt(target).name, 'andesite')
})

test('a new stone extends the outbound batch, then an idle funded leg returns before handing it over', async t => {
  const f = game(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  f.ctx.castleWord.left = 100
  f.items[1].count = 40
  castle.menuFact.mock.mockImplementation(() => 'stone-batch')
  for (let x = 1; x <= 6; x++) f.open(f.entry.offset(x, 0, 0))
  const first = f.entry.offset(3, 0, 1)
  const next = f.entry.offset(6, 0, 1)
  f.put(first, 'andesite')
  f.put(next, 'andesite')
  for (let i = 0; i < 20 && !f.cuts.length; i++) await f.tick()
  assert.equal(f.items[1].count, 41)
  const trip = f.ctx.castleFetch.quarryTrip
  now += castlefetch.LEG_MAX_MS + 1
  await f.tick() // the just-confirmed inventory gain extends the trip
  assert.equal(trip.mode, 'face')
  assert.equal(trip.deadline, now + castlefetch.LEG_MAX_MS)
  assert.ok(!f.bot.entity.position.floored().equals(f.entry))
  now += castlefetch.LEG_MAX_MS + 1
  await f.tick()
  assert.equal(trip.mode, 'return')
  assert.equal(f.ctx.stepStatus, 'running')
  assert.equal(await f.run(), 'done')
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  assert.equal(f.cuts.length, 1)
  assert.equal(f.bot.blockAt(next).name, 'andesite')
})

function steppedSeam(f) {
  // Two descending landings slope away from the outdoor entrance.
  const first = f.entry.offset(1, -1, 0), landing = first.offset(1, 0, 0), second = landing.offset(1, -1, 0)
  f.put(first, 'grass_block')
  f.open(first.offset(0, 1, 0))
  f.put(landing, 'dirt')
  f.open(landing.offset(0, 1, 0))
  f.put(second.offset(0, 2, 0), 'dirt')
  f.put(second.offset(0, 1, 0), 'dirt')
  f.put(second, 'andesite')
  return { first, second }
}

function shovelForSoil(f) {
  const shovel = { name: 'stone_shovel', count: 1 }
  f.items.push(shovel)
  f.bot.beforeSend = b => { if (b.name !== 'andesite') f.bot.heldItem = shovel }
  return shovel
}

test('natural overburden is opened as supported stairs only for a confirmed reachable stone seam', async t => {
  const f = game(t), { first, second } = steppedSeam(f)
  const shovel = shovelForSoil(f)
  f.bot.beforeSend = b => {
    if (b.name === 'andesite') assert.equal(f.bot.heldItem.name, 'stone_pickaxe')
    else f.bot.heldItem = shovel
  }
  assert.equal(await f.run(), 'done')
  assert.equal(f.items[1].count, 1)
  assert.deepEqual(f.cuts.map(c => c.name), ['grass_block', 'dirt', 'dirt', 'dirt', 'andesite'])
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  for (const p of [f.entry, first, second]) assert.equal(f.bot.blockAt(p.offset(0, -1, 0)).name, 'bedrock')
})

test('a quarry with a lost or exhausted pick returns from its verified soil tread', async t => {
  for (const loss of ['missing', 'broken']) await t.test(loss, async tt => {
    const f = game(tt), { first, second } = steppedSeam(f)
    shovelForSoil(f)
    const pick = f.items[0]
    f.bot.registry.itemsByName.stone_pickaxe = { maxDurability: 131 }
    const dig = f.bot.dig.bind(f.bot)
    f.bot.dig = async (...args) => {
      await dig(...args)
      if (f.cuts.length !== 2) return
      assert.deepEqual(f.bot.entity.position.floored(), first)
      if (loss === 'missing') f.items.splice(0, 1)
      else pick.durabilityUsed = 131
    }
    assert.equal(await f.run(), 'failed:quarry-no-supply')
    assert.deepEqual(f.cuts.map(c => c.name), ['grass_block', 'dirt'])
    assert.deepEqual(f.bot.entity.position.floored(), f.entry)
    assert.equal(f.bot.blockAt(second).name, 'andesite')
  })
})

test('rock equip cannot dispatch after a changed order, target or return tread', async t => {
  for (const change of ['stop', 'plan', 'target', 'trail', 'held tool']) await t.test(change, async tt => {
    const f = game(tt), { second } = steppedSeam(f)
    shovelForSoil(f)
    let release
    const equip = f.bot.equip
    f.bot.equip = item => {
      if (!f.ctx.castleFetch?.quarryTrip) return equip(item)
      return new Promise(resolve => {
        release = async () => {
          if (change !== 'held tool') await equip(item)
          resolve()
        }
      })
    }
    for (let i = 0; i < 80 && !release; i++) await f.tick()
    assert.ok(release, 'ordinary quarry must ask for the carried pick before rock')
    const trip = f.ctx.castleFetch.quarryTrip, attempts = f.ctx.castleFetch.starts
    const replacement = { ...trip.plan }
    if (change === 'stop') f.ctx.work = false
    if (change === 'plan') trip.plan = replacement
    if (change === 'target') f.put(second, 'dirt')
    if (change === 'trail') f.put(f.entry.offset(0, -1, 0), 'dirt')
    await release()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(trip.busy, false)
    assert.equal(f.ctx.castleFetch.starts, attempts)
    assert.ok(f.cuts.every(c => c.name !== 'andesite'))
    assert.equal(f.items[1].count, 0)
    if (change === 'plan') assert.equal(trip.plan, replacement)
  })
})

test('a tool change inside the bridge can still revoke the guarded rock packet', async t => {
  const f = game(t), { second } = steppedSeam(f), shovel = shovelForSoil(f)
  let rockAttempts = 0
  f.bot.beforeSend = b => {
    if (b.name === 'andesite') rockAttempts++
    f.bot.heldItem = shovel
  }
  assert.equal(await f.run(), 'failed:quarry-no-supply')
  assert.ok(rockAttempts > 0)
  assert.ok(f.cuts.every(c => c.name !== 'andesite'))
  assert.equal(f.bot.blockAt(second).name, 'andesite')
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
})

test('an isolated shaft, unknown side or unstable overburden cannot authorize a quarry cut', async t => {
  const f = game(t)
  const hole = v(-1, 31, 0)
  f.open(hole, 29)
  f.put(hole.offset(-1, 0, 0), 'andesite')
  f.put(f.entry.offset(1, 0, 0), 'andesite')
  f.put(f.entry.offset(1, 1, 0), 'gravel')
  f.put(f.entry.offset(0, 0, 1), 'andesite')
  f.put(f.entry.offset(0, 0, 2), null)
  assert.equal(await f.run(), 'failed:quarry-no-supply')
  assert.deepEqual(f.cuts, [])
  assert.deepEqual(f.native, [])
  assert.deepEqual(f.goals, [])
})

test('a replaced project or changed support immediately revokes a prepared guarded cut', async t => {
  for (const change of ['project', 'floor', 'stop', 'state']) await t.test(change, async tt => {
    const f = game(tt)
    const p = f.entry.offset(1, 0, 0)
    f.put(p, 'andesite')
    f.bot.beforeSend = () => {
      if (change === 'project') f.ctx.castle = { ...f.ctx.castle }
      if (change === 'floor') f.put(f.entry.offset(0, -1, 0), 'dirt')
      if (change === 'stop') f.ctx.work = false
      if (change === 'state') f.put(p, 'dirt')
    }
    await f.run(8)
    assert.deepEqual(f.cuts, [])
    assert.deepEqual(f.native, [])
  })
})

test('a process restart returns a partially funded leg to its saved entrance before releasing old egress work', async t => {
  const f = game(t)
  for (let i = 1; i <= 5; i++) f.open(f.entry.offset(i, -i, 0))
  const end = f.entry.offset(5, -5, 0)
  for (const p of [end.offset(1, 0, 0), end.offset(0, 0, 1)]) f.put(p, 'andesite')
  for (let i = 0; i < 80 && f.items[1].count === 0; i++) await f.tick()
  assert.equal(f.items[1].count, 1)
  const restored = { work: true, step: 'castle', stepStatus: 'running' }
  memory.restore(f.bot, restored)
  assert.deepEqual(restored.castle.quarryEntrance, f.ctx.castle.quarryEntrance)
  const entry = restored.castle.quarryEntrance
  egress.noteQuarry(f.bot, restored)
  f.bot.pathfinder.setGoal(null)
  const before = f.goals.length
  restored.paused = true
  assert.equal(quarry.resume(f.bot, restored, Date.now()), null)
  assert.equal(f.goals.length, before)
  restored.paused = false
  for (let i = 0; i < 50 && restored.castle.quarryEntrance; i++) {
    enclosed.tick(f.bot, restored, Date.now(), quarry.resume)
    const p = f.bot.pathfinder.goal
    if (p) f.bot.entity.position = v(p.x + 0.5, p.y, p.z + 0.5)
  }
  assert.equal(egress.isQuarryReturn(f.bot, restored, Date.now()), false)
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  assert.equal(f.cuts.length, 1)
  assert.ok(entry)
  assert.equal(restored.castle.quarryEntrance, undefined)
  assert.equal(JSON.parse(fs.readFileSync(process.env.BOT_MEMORY_FILE)).castle.quarryEntrance, undefined)
})

function warmQuarryReturn(t) {
  const f = game(t)
  const interior = f.entry.offset(4, -4, 0), exterior = f.entry.offset(-1, 0, 0)
  f.open(interior, 1)
  f.open(exterior, 20)
  const terrain = egress.terrain
  const entrance = { ...terrain.stance(f.bot, f.entry), world: terrain.identity(f.bot) }
  const returning = { work: true, step: 'castle', stepStatus: 'running', castle: { ...f.ctx.castle, quarryEntrance: entrance } }
  const move = p => { f.bot.entity.position = p.offset(0.5, 0, 0.5) }
  const at = Date.now()

  move(interior)
  assert.equal(enclosed.tick(f.bot, returning, at, quarry.resume), false)
  f.bot.entity.position.x += 0.2
  assert.equal(enclosed.tick(f.bot, returning, at + 500, quarry.resume), false)
  assert.equal(f.goals.length, 0)
  assert.equal(returning.castle.quarryEntrance, entrance)

  return { ...f, interior, exterior, entrance, returning, move, at, terrain }
}

test('a failed enclosed quarry search does not hold a newly grounded exterior after confirmed cleanup', t => {
  const f = warmQuarryReturn(t)
  const { exterior, entrance, returning, move, at, terrain } = f

  move(exterior)
  const control = { ...returning, castle: { ...returning.castle } }
  assert.equal(enclosed.tick(f.bot, control, at + 1000, quarry.resume), true)
  assert.deepEqual(f.goals.at(-1).p, f.entry)
  f.bot.pathfinder.setGoal(null)

  assert.equal(enclosed.tick(f.bot, returning, at + 1000, quarry.resume), false, 'changed footing alone gives no early retry')
  egress.noteQuarryRelease(f.bot, returning, terrain.stance(f.bot, exterior), at + 1000)
  assert.equal(enclosed.tick(f.bot, returning, at + 1000, quarry.resume), true)
  assert.deepEqual(f.goals.at(-1).p, f.entry)
  assert.equal(f.goals.at(-1).flags.allowBreak, 'false')
  assert.equal(f.goals.at(-1).flags.allowPlace, 'false')
  assert.equal(returning.castle.quarryEntrance, entrance, 'the real entry has yet to be reached')
  move(f.entry)
  enclosed.tick(f.bot, returning, at + 1500, quarry.resume)
  assert.equal(returning.castle.quarryEntrance, undefined)
  assert.deepEqual(f.cuts, [])
})

test('a failed chest interaction leaves a verified quarry available on the next prep dispatch', async t => {
  const f = idleQuarry(t)
  const { bot, ctx } = f
  const chest = f.entry.offset(-1, 0, 0)
  f.put(chest, 'barrel')
  bot.canSeeBlock = () => true
  const open = bot.openChest = t.mock.fn(async () => { throw Error('Window did not open') })
  ctx.castle.siteChest = chest
  castlefetch.snapshotChest(ctx, k(chest), { cobblestone: 64 })

  for (let n = 0; n < 60 && !f.cuts.length; n++) await f.dispatch()
  assert.equal(open.mock.callCount(), 1)
  assert.equal(ctx.stepFail?.castlefetch?.kinds?.stone, undefined)
  assert.ok(f.cuts.some(cut => cut.name === 'andesite'))
})

test('the retry hold remains when a receipt repeats the failed cell at a different fractional pose', t => {
  const f = warmQuarryReturn(t)
  const { interior, entrance, returning, at, terrain } = f
  for (let i = 0; i < 4; i++) f.open(interior.offset(-i, i, 0), 30)
  egress.noteQuarryRelease(f.bot, returning, terrain.stance(f.bot, interior), at + 1000)
  assert.equal(enclosed.tick(f.bot, returning, at + 1000, quarry.resume), false)
  assert.equal(f.goals.length, 0)
  assert.equal(returning.castle.quarryEntrance, entrance)
  assert.equal(enclosed.tick(f.bot, returning, at + 31000, quarry.resume), true)
  assert.equal(f.goals.length, 1)
  assert.deepEqual(f.cuts, [])
})

test('confirmed release cannot bypass an active repair, changed route, or interrupted authority', async t => {
  for (const change of ['active repair', 'exit floor', 'entrance floor', 'saved entry', 'interruption', 'not grounded']) {
    await t.test(change, st => {
      const f = warmQuarryReturn(st)
      const { exterior, entrance, returning, move, at, terrain } = f
      move(exterior)
      const stand = terrain.stance(f.bot, exterior)
      if (change === 'not grounded') f.bot.entity.onGround = false
      egress.noteQuarryRelease(f.bot, returning, stand, at + 1000)
      f.bot.entity.onGround = true
      let repairPending = change === 'active repair'
      st.mock.method(require('../src/shaft-egress'), 'reserved', () => repairPending)
      if (change === 'exit floor') f.put(exterior.offset(0, -1, 0), 'dirt')
      if (change === 'entrance floor') f.put(f.entry.offset(0, -1, 0), 'dirt')
      if (change === 'saved entry') entrance.floor++
      if (change === 'interruption') egress.suspend(f.bot, returning)
      assert.equal(enclosed.tick(f.bot, returning, at + 1000, quarry.resume), false)
      assert.equal(f.goals.length, 0)
      assert.equal(returning.castle.quarryEntrance, entrance)
      assert.deepEqual(f.cuts, [])

      repairPending = false
      f.put(exterior.offset(0, -1, 0), 'bedrock')
      f.put(f.entry.offset(0, -1, 0), 'bedrock')
      if (change === 'saved entry') entrance.floor--
      assert.equal(enclosed.tick(f.bot, returning, at + 1500, quarry.resume), false, 'the refused receipt is not replayed')
      assert.equal(enclosed.tick(f.bot, returning, at + 31000, quarry.resume), true)
      assert.deepEqual(f.goals.at(-1).p, f.entry)
    })
  }
})

test('no safe quarry stamps the site so a known castle chest can supply the next leg', async t => {
  const f = game(t)
  assert.equal(await f.run(), 'failed:quarry-no-supply')
  assert.equal(f.ctx.castleFetchFailSite.kind, 'stone')
  goal.recordOutcome(f.bot, f.ctx, {}, 'castlefetch', f.ctx.stepStatus, true, 'castle=stone-none')
  f.ctx.castle.siteChest = { x: 2, y: 40, z: 2 }
  assert.equal(castlefetch.demand(f.bot, f.ctx)?.hop, true)
})

test('h0lo.39: a roofed deck start with no stone in the pack mines from anywhere instead of failing no-entrance', async t => {
  const f = game(t)
  f.put(f.entry.offset(0, 3, 0), 'bedrock')
  f.put(f.entry.offset(0, 3, -1), 'bedrock')
  f.put(f.entry.offset(1, 0, 0), 'andesite')
  t.mock.method(Date, 'now', (() => { let now = 1e12; return () => (now += 1000) })())
  assert.equal(await f.run(200), 'running')
  assert.ok(f.ctx.castleFetch?.quarryFallback)
  assert.equal(f.native.length, 1, 'the fallback mine armed from the roofed stance')
})

test('h0lo.39: a raised deck start inside the site guard drops to ground outside, then mines', async t => {
  const f = game(t)
  f.ctx.castle.site = f.entry.offset(-3, -8, -3) // the start stands on the castle deck, 8 above the site floor
  f.put(f.entry.offset(0, 3, 0), 'bedrock')
  f.put(f.entry.offset(0, 3, -1), 'bedrock')
  t.mock.method(Date, 'now', (() => { let now = 1e12; return () => (now += 1000) })())
  const xz = []
  f.bot.pathfinder.setGoal = g => { f.bot.pathfinder.goal = g; if (g) xz.push(g) }
  for (let i = 0; i < 40 && !xz.length; i++) await f.tick()
  const g = xz.at(-1)
  assert.ok(g && g.y === undefined, 'an XZ goal: the pathfinder picks the ground height and may drop')
  assert.equal(f.native.length, 0, 'no mine armed on the castle')
  // noPath on the nearest side rotates to the next side.
  f.ctx.lastPathStatus = 'noPath'
  await f.tick()
  assert.notDeepEqual([xz.at(-1).x, xz.at(-1).z], [g.x, g.z])
  // The body reaches ground outside the guard: the mine arms there.
  f.bot.pathfinder.goal = null
  f.bot.entity.position = v(xz.at(-1).x + 0.5, f.ctx.castle.site.y, xz.at(-1).z + 0.5)
  for (let i = 0; i < 40 && !f.native.length; i++) await f.tick()
  assert.equal(f.native.length, 1)
  assert.equal(f.ctx.stepStatus, 'running')
})

test('h0lo.39: the prep phase keeps the roofed no-entrance release', async t => {
  const f = game(t)
  f.ctx.castle.phase = 'prep'
  f.put(f.entry.offset(0, 3, 0), 'bedrock')
  f.put(f.entry.offset(0, 3, -1), 'bedrock')
  f.put(f.entry.offset(1, 0, 0), 'andesite')
  assert.equal(await f.run(), 'failed:quarry-no-entrance')
  assert.deepEqual(f.cuts, [])
})

test('a peer who cuts the selected face first cannot create a phantom pickup or a second dispatch', async t => {
  const f = game(t)
  const first = f.entry.offset(1, 0, 0)
  const second = f.entry.offset(-1, 0, 0)
  f.put(first, 'andesite')
  f.put(second, 'andesite')
  f.bot.beforeSend = b => { if (k(b.position) === k(first)) f.put(first, 'air') }
  assert.equal(await f.run(), 'done')
  assert.equal(f.items[1].count, 1)
  assert.deepEqual(f.cuts.map(c => k(c.p)), [k(second)])
})

test('a full inventory with room only in the wrong stack returns capacity to banking', async t => {
  const f = game(t)
  f.items[1] = { name: 'dirt', count: 32 }
  while (f.items.length < 36) f.items.push({ name: 'bone', count: 64 })
  f.put(f.entry.offset(1, 0, 0), 'andesite')
  assert.equal(await f.run(), 'failed:castlefetch-pack-full')
  assert.deepEqual(f.cuts, [])
})

// A real matched project supplies the guarded quarry, even though its current
// placement menu has no usable cell. The target count comes from loaded air.
function prepProject(t, site = null) {
  const f = game(t)
  const prev = process.env.BOT_FLEET
  process.env.BOT_FLEET = 'quarry,peer'
  t.after(() => prev === undefined ? delete process.env.BOT_FLEET : process.env.BOT_FLEET = prev)
  const fleet = require('../src/fleet-castle')
  const st = site ? { ...f.ctx.castle, site } : f.ctx.castle
  const ticket = fleet.begin(f.bot)
  f.ctx.castle = { ...fleet.publish(f.bot, ticket, { site: st.site, rot: 0, blueprintVersion: 1 }), phase: 'prep' }
  f.ctx.castleWord = { word: 'blocked', prepSupply: true }
  f.ctx.stepPick = { source: 'fleet-prep-supply' }
  const plan = require('../src/castle').absPlan(st.site, 0, 1)
  const missing = plan.cells.find(c => c.kind === 'stone')
  f.put(new Vec3(missing.x, missing.y, missing.z), 'air')
  return f
}

function idleQuarry(t, wide = true) {
  const f = prepProject(t, v(22, 40, 20))
  const { bot } = f
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  Object.assign(bot, {
    on() {}, once() {}, clearControlStates() {}, health: 20, food: 20,
    time: { timeOfDay: 6000, day: 1 }, world: { getBlock: p => bot.blockAt(p) },
  })
  bot.pathfinder.stop = () => bot.pathfinder.setGoal(null)
  const ticker = createTicker({ bot, brain: stubBrain, autonomous: true })
  ticker.work()
  const ctx = bot._tickerCtx
  castle.menuFact.mock.mockImplementation(() => {
    ctx.castleWord = { word: 'blocked', prepSupply: true, prepBlocker: { prep: 'protected', placement: 'no-connected-stance' } }
    return 'blocked'
  })
  Object.assign(ctx, { castle: f.ctx.castle, adoptDone: true, movements: bot.pathfinder.movements })
  if (wide) for (let x = -26; x <= 26; x++) for (let z = -26; z <= 26; z++) f.open(f.entry.offset(x, 0, z), 2)
  f.open(f.entry, 20)
  f.open(f.entry.offset(0, 0, -1), 20)
  const seam = f.entry.offset(4, 0, 1)
  f.put(seam, 'andesite')
  // Bedrock prep cells are gaps since qxql.127.15: hold one in backoff so prep stays held.
  const held = castle.prepTargets(bot, ctx, ctx.castle, now, true).find(c => !c.optionalYard && c.prep !== 'fill')
  if (held) (ctx.castle.blocked ||= {})[`${ctx.castle.blueprintVersion}:${held.idx}`] = { until: Infinity, why: 'test hold' }
  return { ...f, ctx, ticker, seam, async dispatch(ms = 0, walk = true) {
    now += ms
    const result = await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    const g = bot.pathfinder.goal
    if (walk && g && Number.isInteger(g.x)) bot.entity.position = v(g.x + 0.5, g.y, g.z + 0.5)
    return result.decision
  } }
}

for (const sliced of [false, true]) test('stale fleet prep equip yields to a guarded supply trip and returns with stone' +
  (sliced ? ' (multiple scout slices)' : ' (single scout slice)'), async t => {
  const f = idleQuarry(t)
  const { bot, ctx } = f
  f.items.push({ name: 'stone_sword', count: 1 })
  Object.assign(ctx, { step: 'equip', stepStatus: 'running', stepPick: { step: 'equip', source: 'task-plan' } })
  require('../src/behaviours/equip')(bot, ctx)
  assert.equal(f.native.length, 0)
  assert.equal(ctx.stepStatus, 'done')
  // The scout has 8 ms per tick. Exercise both schedules independently of host load.
  let ms = 0
  const clock = t.mock.method(performance, 'now', () => (ms += sliced ? 2 : 0.1))
  let decision = await f.dispatch()
  if (sliced) {
    assert.equal(decision.action, 'castle')
    for (let i = 0; i < 15 && decision.action === 'castle'; i++) {
      assert.equal(ctx.stepPick.why, 'prep-blocked')
      assert.equal(f.goals.length, 0)
      assert.equal(f.cuts.length, 0)
      decision = await f.dispatch(1000)
    }
  }
  clock.mock.restore()
  assert.equal(decision.action, 'castlefetch')
  assert.equal(ctx.stepPick.source, 'fleet-prep-supply')
  for (let i = 0; i < 250 && !isFinished(ctx.stepStatus); i++) await f.dispatch(50)
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(f.items[1].count, 1)
  assert.deepEqual(bot.entity.position.floored(), f.entry)
  assert.equal(ctx.castle.quarryEntrance, undefined)
  assert.equal(f.native.length, 0)
})

async function failedPrepRoute(f) {
  for (let i = 0; i < 80 && !f.ctx.castleFetch?.quarryTrip?.walkGoal; i++) await f.dispatch()
  const q = f.ctx.castleFetch?.quarryTrip
  assert.ok(q?.walkGoal)
  assert.ok(f.ctx.castle.quarryEntrance)
  const source = q.plan.face.pos
  egress.terrain.clearWalk(f.bot, f.ctx)
  for (let i = 0; i < 60 && f.ctx.stepStatus !== 'failed:quarry-route-changed'; i++) await f.dispatch()
  assert.equal(f.ctx.stepStatus, 'failed:quarry-route-changed')
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  assert.equal(f.ctx.castle.quarryEntrance, undefined)
  return source
}

test('ordinary fleet work continues past a saved peer estate to a legal face', async t => {
  const f = idleQuarry(t)
  const denied = f.entry.offset(1, 0, 0)
  const allowed = f.entry.offset(-1, 0, 0)
  f.put(f.seam, 'air')
  f.put(denied, 'andesite')
  f.put(allowed, 'andesite')
  const peerFile = path.join(path.dirname(process.env.BOT_MEMORY_FILE), 'peer.json')
  fs.writeFileSync(peerFile, JSON.stringify({
    v: 1, world: memory.worldKey(f.bot), homes: [{ site: f.entry.offset(4, 0, 0) }],
  }))
  assert.equal(egress.terrain.clearEstate(f.bot, f.ctx, f.bot.blockAt(denied)), true)
  assert.equal(castle.savedEstateDeny(f.bot, f.ctx, denied, {}), 'protected house or porch')
  assert.equal(castle.savedEstateDeny(f.bot, f.ctx, allowed, {}), null)

  assert.equal((await f.dispatch()).action, 'castlefetch')
  assert.ok(f.ctx.castleFetch.quarryTrip.firstSource.startsWith(`${k(allowed)}@`))
  for (let i = 0; i < 250 && !isFinished(f.ctx.stepStatus); i++) await f.dispatch(50)
  assert.equal(f.ctx.stepStatus, 'done')
  assert.deepEqual(f.cuts.map(c => c.p), [allowed])
  assert.equal(f.bot.blockAt(denied).name, 'andesite')
  assert.equal(f.items[1].count, 1)
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  assert.equal(f.ctx.castle.quarryEntrance, undefined)
})

function leafQuarry(t, side, raised = false) {
  const f = idleQuarry(t)
  const { entry, bot } = f
  for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) {
    for (let y = -1; y <= 20; y++) f.put(entry.offset(x, y, z), 'bedrock')
  }
  const dy = Number(raised)
  const ground = [entry, entry.offset(side, 0, 0), entry.offset(2 * side, dy, 0), entry.offset(3 * side, dy, 0)]
  for (const p of ground) f.open(p)
  const leaves = raised ? ground.slice(1, 3) : ground.slice(0, 3)
  for (const p of leaves) f.put(p, 'leaf_litter')
  const decoy = entry.offset(-2 * side, 0, 0)
  f.open(entry.offset(-side, 0, 0))
  f.put(entry.offset(-side, 0, 0), 'leaf_litter')
  f.open(decoy, 20)
  f.open(decoy.offset(0, 0, -1), 20)
  const landing = ground.at(-1).offset(0, 0, -1)
  const ear = landing.offset(0, 0, -1)
  const seam = ear.offset(side, 0, 0)
  for (const p of [landing, ear]) f.open(p, 20)
  f.put(seam, 'andesite')
  const read = bot.blockAt.bind(bot)
  bot.blockAt = (p) => {
    const b = read(p)
    if (b?.name === 'leaf_litter') return { ...b, stateId: 60, boundingBox: 'empty', shapes: [], getProperties: () => ({ waterlogged: false }) }
    return b
  }
  return { ...f, ground, leaves, landing, ear, rock: seam }
}

function picklessPrep(t, initial = [['oak_planks', 10]]) {
  const f = idleQuarry(t)
  useExactBlocks(f)
  const { bot, items } = f
  const wire = (name, count) => ({ name, count, type: bot.registry.itemsByName[name].id,
    stackSize: bot.registry.itemsByName[name].stackSize, hasCustomComponents: false })
  items.splice(0, items.length, ...initial.map(([name, count]) => wire(name, count)))
  bot.heldItem = null
  const World = require('prismarine-world')('26.1.2')
  bot.world.getBlock = p => bot.blockAt(p.floored())
  bot.world.raycast = new World(null).sync.raycast.bind(bot.world)
  require('../src/bridge/craft').installCraft(bot, () => { throw new Error('test output only') })
  bot.inventory.count = id => items.filter(it => it.type === id).reduce((n, it) => n + it.count, 0)
  bot.inventory.emptySlotCount = () => 36 - items.length
  bot._syncWindow = async () => {}
  const writes = []
  bot.craft = async (recipe, n, table, opts) => {
    if (opts?.canCraft && !opts.canCraft()) return
    assert.equal(n, 1)
    assert.ok(!recipe.requiresTable || table?.name === 'crafting_table')
    for (const part of recipe.delta) {
      const current = items.find(it => it.type === part.id)
      if (current) {
        current.count += part.count
        assert.ok(current.count >= 0)
        if (current.count === 0) items.splice(items.indexOf(current), 1)
      } else {
        assert.ok(part.count > 0)
        items.push(wire(bot.registry.items[part.id].name, part.count))
      }
    }
    writes.push(bot.registry.items[recipe.result.id].name)
  }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace(), 'live pre-send evidence is required')
    const at = ref.position.plus(face)
    assert.equal(bot.blockAt(at).name, 'air')
    assert.equal(bot.heldItem.name, 'crafting_table')
    f.put(at, 'crafting_table')
    items.splice(items.indexOf(bot.heldItem), 1)
    bot.heldItem = null
    writes.push('placed table')
  }
  return { ...f, writes, async tickPrep() {
    const decision = await f.dispatch(500, false)
    for (let i = 0; i < 60 && f.ctx.equipInFlight; i++) await new Promise(resolve => setTimeout(resolve, 10))
    return decision
  } }
}

test('ordinary fleet prep makes one guarded pick from ten planks and resumes the verified quarry', async t => {
  const f = picklessPrep(t)
  let choseTool = false
  for (let i = 0; i < 80 && !f.ctx.castleFetch?.prepSupply; i++) {
    const decision = await f.tickPrep()
    choseTool ||= decision.action === 'equip'
  }
  assert.ok(choseTool)
  assert.deepEqual(f.writes, ['crafting_table', 'placed table', 'stick', 'wooden_pickaxe'])
  assert.deepEqual(f.items.map(it => [it.name, it.count]), [['oak_planks', 1], ['stick', 2], ['wooden_pickaxe', 1]])
  assert.equal(f.ctx.stepPick.source, 'fleet-prep-supply')
  const { offer } = f.ctx.castleFetch.prepSupply
  assert.ok(offer.plan.face || offer.plan.steps?.length)
  assert.deepEqual(f.native, [])
})

test('guarded first-pick leg leaves other prep, existing tools and unavailable workstations alone', async t => {
  for (const blocked of ['sand', 'no bench', 'no source', 'existing pick', 'receipt', 'dusk', 'late owner order', 'late bed']) await t.test(blocked, async st => {
    const initial = blocked === 'sand' ? [['sand', 5]] : [['oak_planks', 10]]
    if (blocked === 'existing pick') initial.push(['wooden_pickaxe', 1])
    const f = picklessPrep(st, initial)
    if (blocked === 'no bench') {
      const original = f.bot.blockAt.bind(f.bot)
      f.bot.blockAt = p => p.y >= f.entry.y - 1 && p.y <= f.entry.y + 1 && (p.x !== f.entry.x || p.z !== f.entry.z) &&
        Math.abs(p.x - f.entry.x) <= 2 && Math.abs(p.z - f.entry.z) <= 2 ? null : original(p)
    }
    if (blocked === 'no source') f.put(f.seam, 'bedrock')
    if (blocked === 'receipt') f.ctx.castle.quarryEntrance = {
      ...egress.terrain.stance(f.bot, f.entry.offset(0, 0, -1)), world: egress.terrain.identity(f.bot),
    }
    if (blocked === 'dusk') f.bot.time.timeOfDay = 13000
    let orderHeld = false
    if (blocked === 'late owner order' || blocked === 'late bed') {
      const equip = f.bot.equip
      f.bot.equip = async item => {
        await equip(item)
        if (blocked === 'late owner order') f.ctx.paused = true
        else {
          const { site } = require('../src/behaviours/quarry-pick').plan(f.bot, f.ctx, f.ctx.equip.quarryPick.source)
          f.put(site.at.offset(-1, 0, 0), 'black_bed')
          assert.ok(require('../src/behaviours/placesafe').blocksAccess(f.bot, site.at.x, site.at.y, site.at.z))
        }
        orderHeld = true
      }
    }
    const ticks = blocked === 'receipt' ? 1 : 24
    for (let i = 0; i < ticks && !f.ctx.castleFetch?.prepSupply && !orderHeld; i++) await f.tickPrep()
    if (blocked === 'late owner order' || blocked === 'late bed') {
      assert.equal(orderHeld, true)
      assert.deepEqual(f.writes, ['crafting_table'])
      assert.deepEqual(f.items.map(it => [it.name, it.count]), [['oak_planks', 6], ['crafting_table', 1]])
    } else {
      assert.deepEqual(f.writes, [])
      assert.notEqual(f.ctx.stepPick?.source, 'fleet-prep-pick')
      if (blocked === 'existing pick') assert.equal(f.ctx.stepPick.source, 'fleet-prep-supply')
    }
  })
})

for (const [name, side, raised] of [['covered origin and level turn', 1, false], ['clear outdoor origin and uphill approach', -1, true]]) {
  test(`ordinary fleet prep finds stone past a dry leaf-litter ${name}`, async t => {
    const f = leafQuarry(t, side, raised)
    if (raised) {
      f.open(f.entry, 20)
      f.open(f.entry.offset(0, 0, 1), 20) // a strict outdoor component has no cuts to offer
    }
    let sawSupply = false
    let entrance
    for (let i = 0; i < 80 && !f.ctx.fleetCastleWalk; i++) {
      const decision = await f.dispatch(100)
      sawSupply ||= decision.action === 'castlefetch'
    }
    const offer = f.ctx.castleFetch?.prepSupply?.offer
    assert.ok(sawSupply && offer?.approach)
    assert.ok(offer.approach.length >= 5, 'the closer air-only decoy does not end the scout')
    assert.ok(offer.approach.some(p => f.bot.blockAt(p).name === 'leaf_litter'))
    entrance = offer.entry
    assert.equal(f.bot.blockAt(entrance).name, 'air')
    assert.equal(f.ctx.castle.quarryEntrance, undefined, 'walking has no durable quarry state')
    assert.deepEqual(f.cuts, [])
    for (let i = 0; i < 250 && !isFinished(f.ctx.stepStatus); i++) await f.dispatch(100)
    assert.equal(f.ctx.stepStatus, 'done')
    assert.deepEqual(f.cuts.map(c => k(c.p)), [k(f.rock)])
    assert.equal(f.items[1].count, 1)
    assert.equal(k(f.bot.entity.position.floored()), k(entrance))
    assert.equal(f.ctx.castle.quarryEntrance, undefined)
    for (const p of f.leaves) assert.equal(f.bot.blockAt(p).name, 'leaf_litter')
    for (const g of f.goals) assert.deepEqual([g.flags.allowBreak, g.flags.allowBreakAnyway, g.flags.allowPlace], ['false', 'air', 'false'])
  })
}

test('ordinary stone demand checks an empty bank, then uses a witnessed approach before the entrance hold expires', async t => {
  const f = leafQuarry(t, 1)
  const chest = f.entry.offset(0, 0, 1)
  f.put(chest, 'chest')
  f.ctx.castle.siteChest = chest
  let opened = 0
  f.bot.openChest = async () => ({ containerItems: () => { opened++; return [] }, close() {} })
  f.bot.food = 18
  const scout = quarry.supplyOffer
  let slices = 0
  t.mock.method(quarry, 'supplyOffer', (...args) => {
    let ms = 0
    const clock = t.mock.method(performance, 'now', () => { ms += 2; return ms })
    try { return scout(...args) } finally { clock.mock.restore(); slices++ }
  })
  castle.menuFact.mock.mockImplementation(() => {
    f.ctx.castleWord = { kind: 'stone', left: 3, prepWait: true }
    return 'stone-none'
  })
  assert.equal((await f.dispatch()).action, 'castlefetch')
  assert.equal(f.ctx.stepPick.source, 'castle-rule')
  let held = false
  let waiting = 0
  for (let i = 0; i < 80 && !f.ctx.fleetCastleWalk; i++) {
    const goals = f.goals.length
    const decision = await f.dispatch(1000)
    held ||= f.ctx.stepStatus === 'failed:quarry-no-entrance'
    if (held && decision.action === 'idle') {
      waiting++
      assert.equal(f.ctx.stepFail.castlefetch.kind, 'stone')
      assert.equal(f.goals.length, goals)
      assert.ok(f.bot.entity.position.floored().equals(f.entry))
      assert.deepEqual(f.cuts, [])
    }
  }
  assert.ok(opened > 0, 'ordinary demand read the empty bank before quarry fallback')
  assert.ok(held, 'the existing quarry rejected the initial non-air stance')
  assert.ok(waiting >= 2 && slices > waiting, 'the real scout needs multiple stationary ticks')
  assert.ok(f.ctx.castleFetch?.prepSupply?.offer.approach, 'a verified route superseded the still-active entrance hold')
  assert.ok(castlefetch.holdFor(f.bot, f.ctx, 'stone'))
  for (let i = 0; i < 120 && !isFinished(f.ctx.stepStatus); i++) await f.dispatch(100)
  assert.equal(f.ctx.stepStatus, 'done')
  assert.deepEqual(f.cuts.map(c => k(c.p)), [k(f.rock)])
  assert.equal(f.items[1].count, 1)
  assert.equal(k(f.bot.entity.position.floored()), k(f.landing))
})

test('ordinary entrance scouting releases its stationary wait', async t => {
  for (const reason of ['exhausted', 'deferred', 'deadline', 'material', 'hunger', 'dusk', 'flat', 'newer step']) await t.test(reason, async st => {
    const f = leafQuarry(st, 1)
    let word = 'stone-none'
    castle.menuFact.mock.mockImplementation(() => {
      f.ctx.castleWord = { kind: 'stone', left: 3, prepWait: true }
      return word
    })
    let state = 'searching', calls = 0
    st.mock.method(quarry, 'supplyOffer', () => { calls++; return { state, reason: 'test-scout' } })
    for (let i = 0; i < 60 && !calls; i++) await f.dispatch(1000)
    assert.equal(calls, 1)
    const llmOrders = require('../src/llm-orders')
    st.mock.method(llmOrders, 'shouldChoose', pick => pick === 'idle')
    const ask = st.mock.method(llmOrders, 'ask', () => {})
    assert.deepEqual(await f.dispatch(1000), { action: 'idle', sprint: false, source: 'fleet-prep-scout' })
    assert.equal(ask.mock.callCount(), 0)
    assert.equal(calls, 2)
    assert.deepEqual(f.goals, [])
    assert.deepEqual(f.cuts, [])
    assert.equal(f.ctx.stepFail.castlefetch.kind, 'stone')

    if (reason === 'exhausted' || reason === 'deferred') state = reason
    if (reason === 'material') word = 'stone-some'
    if (reason === 'hunger') f.bot.food = 1
    if (reason === 'dusk') f.bot.time.timeOfDay = 13000
    if (reason === 'flat') {
      f.bot.players.Owner = { username: 'Owner', entity: { position: f.entry.offset(0.5, 0, 0.5) } }
      assert.match(f.ticker.setFlat({ radius: 64, explicit: true, by: 'Owner' }), /scanning/)
    }
    if (reason === 'newer step') {
      require('../src/step').nextStepGen(f.ctx)
      f.ctx.step = 'forage'
      f.ctx.stepStatus = 'running'
    }
    const decision = await f.dispatch(reason === 'deadline' ? 20_000 : 1000)
    assert.notEqual(decision.source, 'fleet-prep-scout')
    assert.ok(!f.ctx.castleFetch?.prepSupply)
    assert.deepEqual(f.cuts, [])
    if (['deadline', 'material', 'hunger', 'dusk', 'flat', 'newer step'].includes(reason)) assert.equal(calls, 2)
    if (reason === 'flat') assert.equal(decision.action, 'flat')
  })
})

test('ordinary leaf-litter supply refuses stale transit or source before sending another waypoint', async t => {
  for (const change of ['water', 'actor', 'source', 'stop', 'new step', 'no-source']) await t.test(change, async st => {
    const f = leafQuarry(st, 1)
    if (change === 'no-source') f.put(f.rock, 'bedrock')
    for (let i = 0; i < 30 && !f.ctx.fleetCastleWalk && goal.fleetPrepResult(f.bot, f.ctx)?.state !== 'exhausted'; i++) await f.dispatch(100)
    if (change === 'no-source') {
      assert.equal(goal.fleetPrepResult(f.bot, f.ctx)?.reason, 'no-source')
      assert.ok(!f.ctx.fleetCastleWalk)
      assert.deepEqual(f.goals, [])
    } else {
      const path = f.ctx.castleFetch.prepSupply.offer.approach
      assert.ok(path)
      const next = new Vec3(path[2].x, path[2].y, path[2].z)
      if (change === 'water') f.put(next, 'water')
      if (change === 'actor') f.bot.players.peer = { username: 'peer', entity: { position: next.offset(0.5, 0, 0.5) } }
      if (change === 'source') f.put(f.rock, 'air')
      if (change === 'stop') {
        const old = f.bot.pathfinder.goal
        assert.ok(old)
        f.ticker.stop()
        assert.notEqual(f.bot.pathfinder.goal, old, 'stop cancels the existing native waypoint immediately')
      }
      if (change === 'new step') {
        const unstick = require('../src/behaviours/unstick')
        assert.ok(unstick.quarryBusy(f.ctx))
        f.ctx.step = 'explore'
        assert.ok(!unstick.quarryBusy(f.ctx), 'a stale approach cannot suppress recovery for newer work')
        return
      }
      const before = f.goals.length
      await f.dispatch()
      assert.equal(f.goals.length, before)
      if (change !== 'stop') assert.equal(f.ctx.stepStatus, 'failed:quarry-route-changed')
    }
    assert.deepEqual(f.cuts, [])
    assert.equal(f.ctx.castle.quarryEntrance, undefined)
  })
})

test('flat can preempt an approach while scanning and leaves any newer goal alone', async t => {
  for (const newerGoal of [false, true]) await t.test(String(newerGoal), async st => {
    const f = leafQuarry(st, 1)
    for (let i = 0; i < 80 && !f.ctx.fleetCastleWalk; i++) await f.dispatch(100)
    const approach = f.ctx.fleetCastleWalk?.goal
    assert.ok(approach)
    f.bot.players.Owner = { username: 'Owner', entity: { position: f.entry.offset(0.5, 0, 0.5) } }
    assert.match(f.ticker.setFlat({ radius: 64, explicit: true, by: 'Owner' }), /scanning/)
    const next = { newer: true }
    if (newerGoal) f.bot.pathfinder.setGoal(next)
    assert.equal((await f.dispatch()).action, 'flat')
    assert.equal(f.bot.pathfinder.goal, newerGoal ? next : null)
    assert.equal(f.ctx.fleetCastleWalk, null)
    assert.deepEqual(f.cuts, [])
  })
})

test('ordinary fleet work skips a drop that fails a witnessed pack constraint', async t => {
  const f = idleQuarry(t)
  const denied = f.entry.offset(1, 0, 0), allowed = f.entry.offset(-1, 0, 0)
  f.put(f.seam, 'air')
  f.put(denied, 'diorite')
  f.put(allowed, 'andesite')
  f.items[1].count = 12
  while (f.items.length < 36) f.items.push({ name: 'bone', count: 64, stackSize: 64 })
  const stockpile = require('../src/behaviours/stockpile')
  stockpile.holdAcquireCapacity(f.ctx, 'stone', 'dirt')
  assert.equal(stockpile.acquireCanResume(f.bot, f.ctx, stockpile.acquireCapacity(f.ctx, 'stone')), false)

  assert.equal((await f.dispatch()).action, 'castlefetch')
  assert.ok(f.ctx.castleFetch.quarryTrip.firstSource.startsWith(`${k(allowed)}@`))
  assert.equal(stockpile.acquireCapacity(f.ctx, 'stone'), undefined)
  for (let i = 0; i < 250 && !isFinished(f.ctx.stepStatus); i++) await f.dispatch(50)
  assert.equal(f.ctx.stepStatus, 'done')
  assert.deepEqual(f.cuts.map(c => c.p), [allowed])
  assert.equal(f.bot.blockAt(denied).name, 'diorite')
  assert.equal(f.items[1].count, 13)
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
})

function stalledFleetQuarry(t) {
  const f = idleQuarry(t)
  const log = t.mock.method(console, 'log', () => {})
  f.put(f.seam, 'air')
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [1, -1], [-1, -1], [0, -2]]) {
    for (let y = 0; y < 3; y++) f.put(f.entry.offset(x, y, z), 'bedrock')
  }
  const flags = { LLM_ESCALATION: '1', STALL_DECIDE: '', GOAL_WATCHDOG_MS: '500' }
  for (const [key, val] of Object.entries(flags)) {
    const old = process.env[key]
    process.env[key] = val
    t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old)
  }
  return { ...f, log }
}

test('fleet prep reports measured no-work and does not ask a model to recheck', async t => {
  const f = stalledFleetQuarry(t)
  const plan = t.mock.fn(async () => ({ steps: ['castle'] }))
  f.ctx.brain = { stallPlan: plan, plan, workChoice: plan }
  assert.equal((await f.dispatch()).action, 'castle')
  assert.deepEqual(goal.fleetPrepResult(f.bot, f.ctx), { state: 'exhausted', reason: 'no-source', measured: true })
  for (let i = 0; i < 10; i++) assert.equal((await f.dispatch(200)).action, 'castle')
  await f.dispatch(13000)
  await f.dispatch(13000)
  assert.equal(plan.mock.callCount(), 0)
  assert.ok(f.log.mock.calls.some(c => c.arguments[0]?.includes('state=exhausted reason=no-source placement=no-verified-work decision=local-recheck')))

  const report = goal.castlePlanningEvidence(f.bot, f.ctx)
  assert.deepEqual(report.localQuarry, { state: 'exhausted', reason: 'no-source', measured: true })
  assert.deepEqual(report.localPlacement, { state: 'no-verified-work', prep: 'protected', placement: 'no-connected-stance' })
  assert.equal(report.supply, 'no admitted quarry offer')
  assert.equal(f.ctx.goal.commit ?? null, null)
  assert.equal(f.ctx.taskPlanStep ?? null, null)
  assert.deepEqual(f.cuts, [])

  // No stale report when the worker is observed at a different stance.
  f.bot.entity.position = f.entry.offset(1.5, 0, 0.5)
  assert.equal(goal.castlePlanningEvidence(f.bot, f.ctx).localQuarry, undefined)
  f.bot.entity.position = f.entry.offset(0.5, 0, 0.5)
  f.ctx.castle.phase = 'body'
  assert.equal(goal.castlePlanningEvidence(f.bot, f.ctx).localPlacement, undefined)
})

test('fresh reachable work is admitted and delivered without model advice', async t => {
  const f = stalledFleetQuarry(t)
  const plan = t.mock.fn(async () => ({ steps: ['castle'] }))
  f.ctx.brain = { stallPlan: plan, plan, workChoice: plan }
  await f.dispatch()
  await f.dispatch(200)
  await f.dispatch(200)
  assert.equal(goal.fleetPrepResult(f.bot, f.ctx).state, 'exhausted')
  const quarryFace = f.entry.offset(-1, 0, 0)
  f.put(quarryFace, 'andesite')
  assert.equal((await f.dispatch(200)).action, 'castle')
  assert.equal(plan.mock.callCount(), 0, 'new terrain is still ahead of the scheduled rescan')
  assert.equal((await f.dispatch(13000)).action, 'castlefetch')
  const report = goal.castlePlanningEvidence(f.bot, f.ctx)
  assert.equal(report.supply, 'admitted quarry offer, rechecked before work')
  assert.equal(report.localPlacement, undefined)
  for (let i = 0; i < 150 && !isFinished(f.ctx.stepStatus); i++) await f.dispatch(50)
  assert.equal(f.ctx.stepStatus, 'done')
  assert.deepEqual(f.cuts.map(c => c.p), [quarryFace])
  assert.equal(f.items[1].count, 1)
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  assert.equal(plan.mock.callCount(), 0)
})

test('normal prep supply can use fresh distinct rock before its previous cooldown expires', async t => {
  const f = idleQuarry(t)
  const first = await failedPrepRoute(f)
  assert.deepEqual(first, f.seam)
  const alternate = f.entry.offset(-1, 0, 0)
  const blocked = f.entry.offset(1, 0, 0)
  f.put(blocked, 'diorite')
  f.put(alternate, 'andesite')
  while (f.items.length < 36) f.items.push({ name: 'bone', count: 64 })
  // Only the fresh rock can be mined; the original witness remains in place.
  for (let i = 0; i < 80 && !f.cuts.length; i++) await f.dispatch()
  assert.equal(castlefetch.holdFor(f.bot, f.ctx, 'stone'), true)
  assert.deepEqual(f.cuts.map(c => c.p), [alternate])
  assert.equal(f.bot.blockAt(first).name, 'andesite')
  assert.equal(f.bot.blockAt(blocked).name, 'diorite')
  assert.equal(require('../src/behaviours/stockpile').acquireCapacity(f.ctx, 'stone'), null)
  assert.equal(f.items[1].count, 1)
  for (let i = 0; i < 250 && !isFinished(f.ctx.stepStatus); i++) await f.dispatch(50)
  assert.equal(f.ctx.stepStatus, 'done')
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
})

test('a consumed soil prefix and a shifted entrance do not release the same remaining rock', async t => {
  const f = prepProject(t)
  const { first, second } = steppedSeam(f)
  const supply = castlefetch.prepSupply(f.bot, f.ctx)
  const initialCuts = supply.offer.plan.steps.flatMap(step => step.cuts.map(c => k(c.pos)))
  castlefetch.beginPrepSupply(f.bot, f.ctx, supply)
  for (let i = 0; i < 50 && !f.ctx.castleFetch.quarryTrip?.walkGoal; i++) await f.tick()
  assert.deepEqual(f.cuts.map(c => c.p), [first])
  assert.ok(supply.offer.plan.steps.length < 3)
  egress.terrain.clearWalk(f.bot, f.ctx)
  assert.equal(await f.run(), 'failed:quarry-route-changed')
  goal.recordOutcome(f.bot, f.ctx, {}, 'castlefetch', f.ctx.stepStatus, true, 'castle=blocked')
  assert.deepEqual([...quarry.failedSupply(f.bot, f.ctx).cuts].sort(), initialCuts.sort())
  assert.equal(castlefetch.prepSupply(f.bot, f.ctx), null)
  assert.equal(f.bot.blockAt(second).name, 'andesite')
  assert.equal(f.bot.blockAt(first).name, 'air')
})

test('an alternate forecast rechecks its pack, park, interruption and current failure owner before entering', async t => {
  const f = idleQuarry(t)
  await failedPrepRoute(f)
  goal.recordOutcome(f.bot, f.ctx, {}, 'castlefetch', f.ctx.stepStatus, true, 'castle=blocked')
  f.put(f.entry.offset(-1, 0, 0), 'andesite')
  const supply = castlefetch.prepSupply(f.bot, f.ctx)
  assert.ok(supply?.offer.prior)
  assert.ok(quarry.offerOpen(f.bot, f.ctx, supply.offer))
  f.items[1] = { name: 'dirt', count: 12 }
  while (f.items.length < 36) f.items.push({ name: 'bone', count: 64 })
  assert.equal(quarry.offerOpen(f.bot, f.ctx, supply.offer), false)
  f.items[1] = { name: 'andesite', count: 12 }
  const sf = f.ctx.stepFail.castlefetch
  sf.parked = { stone: require('../src/castle-park').parkDay() }
  assert.equal(quarry.offerOpen(f.bot, f.ctx, supply.offer), false)
  delete sf.parked
  f.ctx.paused = true
  assert.equal(quarry.offerOpen(f.bot, f.ctx, supply.offer), false)
  f.ctx.paused = false
  sf.kinds.stone = { at: sf.at }
  assert.equal(quarry.offerOpen(f.bot, f.ctx, supply.offer), false)
  assert.equal(f.cuts.length, 0)
})

test('failed sources accumulate on a second real return and an old offer cannot bypass another hold', async t => {
  const f = idleQuarry(t)
  assert.deepEqual(await failedPrepRoute(f), f.seam)
  const b = f.entry.offset(-4, 0, 1)
  f.put(b, 'andesite')
  assert.deepEqual(await failedPrepRoute(f), b)
  await f.dispatch()
  const failed = quarry.failedSupply(f.bot, f.ctx)
  assert.ok(failed)
  assert.ok(failed.cuts.has(k(f.seam)) && failed.cuts.has(k(b)))
  const old = f.ctx.stepFail.castlefetch.kinds.stone
  f.bot.entity.position = f.entry.offset(0.5, 0, -0.5)
  for (let i = 0; i < 15; i++) assert.equal(castlefetch.prepSupply(f.bot, f.ctx), null)
  assert.deepEqual(f.cuts, [])
  f.ctx.stepFail.castlefetch.kinds.stone = { at: old.at, pos: old.pos }
  assert.equal(quarry.failedSupply(f.bot, f.ctx), null)
  f.ctx.stepFail.castlefetch.kinds.stone = old
  f.ctx.castle = { ...f.ctx.castle }
  assert.equal(quarry.failedSupply(f.bot, f.ctx), null)
})

test('ordinary dispatch returns a funded advancing quarry at the generic idle boundary', async t => {
  const f = idleQuarry(t)
  for (let n = 0; n < 60 && !f.cuts.length; n++) await f.dispatch()
  const q = f.ctx.castleFetch.quarryTrip
  assert.equal(f.ctx.stepPick.source, 'fleet-prep-supply')
  assert.equal(f.items[1].count, 1)
  assert.equal(q.trail.length, 5)
  assert.ok(f.ctx.castle.quarryEntrance)
  let perf = 0
  t.mock.method(require('node:perf_hooks').performance, 'now', () => (perf += 0.2))
  const first = await f.dispatch()
  assert.deepEqual([first.action, first.source], ['castlefetch', 'goal-fsm'])
  const index = q.search.index
  for (let n = 0; n < 9; n++) await f.dispatch(IDLE_RUN_MS / 10)
  assert.ok(q.search.index > index)
  assert.equal(q.mode, 'face')
  await f.dispatch(IDLE_RUN_MS / 10)
  assert.equal(f.ctx.stepStatus, 'running')
  assert.equal(q.mode, 'return')
  assert.ok(f.ctx.castle.quarryEntrance)
  for (let n = 0; n < 12 && !isFinished(f.ctx.stepStatus); n++) await f.dispatch(250)
  assert.equal(f.ctx.stepStatus, 'done')
  assert.deepEqual(f.bot.entity.position.floored(), f.entry)
  assert.equal(f.ctx.castle.quarryEntrance, undefined)
  assert.equal(f.cuts.length, 1)
})

function incompatiblePrepPack(t, partial = true) {
  const f = idleQuarry(t, false)
  const { second: rock } = steppedSeam(f)
  f.put(rock, 'diorite')
  if (partial) {
    f.items[1].count = castle.reserveOf('stone')
    f.items.push({ name: 'dirt', count: 8, stackSize: 64 })
  } else f.items.pop()
  while (f.items.length < 36) f.items.push({ name: 'bone', count: 64, stackSize: 64 })
  f.bot.inventory.emptySlotCount = () => 36 - f.items.length
  f.bot.tossStack = t.mock.fn()
  return { ...f, rock }
}

test('ordinary prep banks for a verified incompatible rock drop before cutting the soil route', async t => {
  for (const layout of ['partial unrelated stacks', 'no usable partial stack',
    'alternate exposed face', 'alternate soil bench', 'alternate bench with reserve']) await t.test(layout, async t => {
    const env = { ANTHROPIC_API_KEY: 'test-anthropic', TYPESAFE_API_KEY: 'test-typesafe', LLM_CHOOSE: '1', LLM_CHOOSE_MIN_MS: '0' }
    const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
    Object.assign(process.env, env)
    t.after(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected model request') })
    const alternate = layout.startsWith('alternate')
    const partial = layout === 'partial unrelated stacks'
    const reserve = layout === 'alternate bench with reserve'
    const bench = reserve || layout === 'alternate soil bench'
    const empty = reserve ? 2 : bench ? 1 : 0
    const f = alternate ? idleQuarry(t, false) : incompatiblePrepPack(t, partial)
    let rock = f.rock
    if (alternate) {
      f.put(f.seam, 'air')
      f.seam = f.entry.offset(-4, 0, 1)
      for (let x = -4; x < 0; x++) f.open(f.entry.offset(x, 0, 0))
      f.put(f.seam, 'andesite')
      await failedPrepRoute(f)
      rock = bench ? steppedSeam(f).second : f.entry.offset(1, 0, 0)
      f.put(rock, 'diorite')
      if (reserve) f.ctx.home = { built: true, site: f.entry.offset(300, 0, 300) }
      while (f.items.length < 36 - empty) f.items.push({ name: 'bone', count: 64, stackSize: 64 })
      f.bot.inventory.emptySlotCount = () => 36 - f.items.length
      f.bot.tossStack = t.mock.fn()
    }
    const { bot, ctx, items } = f
    const chest = f.entry.offset(0, 0, 1)
    f.put(chest, 'chest')
    ctx.castle.siteChest = chest
    bot._syncWindow = async () => {}
    const moving = bot.pathfinder.isMoving
    bot.pathfinder.isMoving = () => ctx.step !== 'stockpile' && moving.call(bot.pathfinder)
    const stockpile = require('../src/behaviours/stockpile')
    const types = Object.fromEntries([...new Set(items.map(item => item.name))].map((name, index) => [name, { id: index + 10, stackSize: 64 }]))
    Object.assign(bot.registry.itemsByName, types)
    const stored = []
    bot.openChest = async block => {
      assert.deepEqual(block.position, chest)
      return {
        inventoryStart: 27,
        inventoryEnd: 63,
        get slots() {
          const slots = Array(63).fill(null)
          const stack = item => ({ ...item, type: types[item.name].id, stackSize: 64 })
          stored.forEach((item, index) => { slots[index] = stack(item) })
          items.forEach((item, index) => { slots[27 + index] = stack(item) })
          return slots
        },
        containerItems: () => stored,
        async deposit(type, _metadata, count) {
          const index = items.findIndex(item => types[item.name].id === type)
          const item = items[index]
          assert.equal(item.name, 'bone')
          assert.equal(count, item.count)
          stored.push(items.splice(index, 1)[0])
        },
        close() {},
      }
    }
    const dig = bot.dig
    bot.dig = async (...args) => {
      await dig(...args)
      if (args[0].name === 'diorite') items.push({ name: 'diorite', count: 1 })
    }
    for (let n = 0; n < 20 && !stockpile.acquireCapacity(ctx, 'stone'); n++) {
      const decision = await f.dispatch(100)
      assert.notEqual(decision.action, 'castlefetch', 'capacity must be identified before the quarry dispatches')
      assert.equal(ctx.castle.quarryEntrance, undefined, 'capacity must be identified before the quarry claims an entrance')
    }
    const hold = stockpile.acquireCapacity(ctx, 'stone')
    assert.equal(hold?.prepDrop, partial || alternate ? 'diorite' : 'dirt')
    if (alternate) {
      assert.equal(hold?.prepSlots, bench ? 2 : 1)
      assert.equal(stockpile.acquireCanResume(bot, ctx, hold), false)
    }
    assert.equal(bot.inventory.emptySlotCount(), empty)
    assert.deepEqual(f.cuts, [])
    for (let n = 0; n < 60 && stockpile.acquireCapacity(ctx, 'stone'); n++) await f.dispatch(100, false)
    assert.ok(stored.some(item => item.name === 'bone'))
    assert.ok(bot.inventory.emptySlotCount() > 0)
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), undefined)
    for (let n = 0; n < 180 && !items.some(item => item.name === 'diorite'); n++) await f.dispatch(100)
    for (let n = 0; n < 50 && !isFinished(ctx.stepStatus); n++) await f.dispatch(100)
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(f.cuts.length >= (alternate && !bench ? 1 : 2))
    if (alternate) assert.equal(bot.blockAt(f.seam).name, 'andesite')
    assert.deepEqual(f.cuts.at(-1), { p: rock, name: 'diorite' })
    assert.equal(items.find(item => item.name === 'diorite')?.count, 1)
    assert.ok(bot.entity.onGround)
    assert.deepEqual(bot.entity.position.floored(), f.entry)
    assert.equal(ctx.castle.quarryEntrance, undefined)
    assert.equal(bot.tossStack.mock.callCount(), 0)
    assert.equal(fetch.mock.callCount(), 0)
  })
})

test('ordinary prep respects bank availability, stop and a matching rock stack', async t => {
  const stockpile = require('../src/behaviours/stockpile')
  for (const reason of ['no bank', 'full without bank', 'stop', 'matching stack']) await t.test(reason, async t => {
    const f = incompatiblePrepPack(t, reason !== 'full without bank')
    const { bot, ctx, items } = f
    bot.openChest = t.mock.fn(async () => { throw Error('unexpected chest open') })
    if (reason === 'stop') {
      const chest = f.entry.offset(0, 0, 1)
      f.put(chest, 'chest')
      ctx.castle.siteChest = chest
    }
    if (reason === 'matching stack') {
      items[1].count--
      items[3] = { name: 'diorite', count: 1, stackSize: 64 }
      assert.equal((await f.dispatch()).action, 'castlefetch')
      assert.ok(!stockpile.acquireCapacity(ctx, 'stone'))
    } else {
      assert.equal((await f.dispatch()).action, 'castle')
      const hold = stockpile.acquireCapacity(ctx, 'stone')
      assert.equal(hold?.prepDrop, reason === 'full without bank' ? 'dirt' : 'diorite')
      if (reason === 'stop') f.ticker.stop()
      for (let n = 0; n < 20; n++) assert.notEqual((await f.dispatch(1000)).action, 'stockpile')
      assert.equal(ctx.castle.quarryEntrance, undefined)
      assert.equal(f.cuts.length, 0)
      if (reason.endsWith('bank')) assert.equal(stockpile.acquireCapacity(ctx, 'stone'), hold)
    }
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.equal(bot.openChest.mock.callCount(), 0)
    assert.equal(bot.tossStack.mock.callCount(), 0)
  })
})

test('ordinary prep draws from a stocked chest without a quarry, banking a full inventory first', async t => {
  const f = idleQuarry(t, false)
  const { bot, ctx, items } = f
  f.put(f.seam, 'air')
  while (items.length < 36) items.push({ name: 'bone', count: 64, stackSize: 64 })
  bot.inventory.emptySlotCount = () => 36 - items.length
  bot.canSeeBlock = () => true
  bot._syncWindow = async () => {}
  const moving = bot.pathfinder.isMoving
  bot.pathfinder.isMoving = () => ctx.step !== 'stockpile' && moving.call(bot.pathfinder)

  const chest = f.entry.offset(0, 0, 1)
  f.put(chest, 'chest')
  f.put(chest.offset(0, 1, 0), 'air')
  ctx.castle.siteChest = chest
  const stored = [{ name: 'cobblestone', count: 64 }]
  const names = [...new Set(['cobblestone', 'bone', ...items.map(item => item.name)])]
  const types = Object.fromEntries(names.map((name, i) => [name, { id: i + 1, stackSize: 64 }]))
  Object.assign(bot.registry.itemsByName, types)
  const stack = item => ({ ...item, type: types[item.name].id, stackSize: 64 })
  castlefetch.snapshotChest(ctx, k(chest), { cobblestone: 64 })
  castlefetch.noteStoneChest(ctx, 'stone', false)
  castlefetch.noteStoneChest(ctx, 'stone', false)
  let blocked = 0
  let withdrawn = 0
  bot.openChest = async block => {
    assert.deepEqual(block.position, chest)
    return {
      inventoryStart: 27,
      inventoryEnd: 63,
      get slots() {
        const slots = Array(63).fill(null)
        stored.forEach((item, index) => { slots[index] = stack(item) })
        items.forEach((item, index) => { slots[27 + index] = stack(item) })
        return slots
      },
      containerItems: () => stored.map(stack),
      async withdraw(type, _metadata, count) {
        if (items.length === 36) {
          blocked++
          throw new Error('Unable to withdraw, Bot inventory is full.')
        }
        assert.equal(type, 1)
        stored[0].count -= count
        items.push({ name: 'cobblestone', count })
        withdrawn += count
      },
      async deposit(type, _metadata, count) {
        assert.equal(type, 2)
        assert.equal(count, 64)
        stored.push(items.splice(items.findIndex(item => item.name === 'bone'), 1)[0])
      },
      close() {},
    }
  }

  const stockpile = require('../src/behaviours/stockpile')
  for (let n = 0; n < 60 && !withdrawn; n++) await f.dispatch(100, false)
  assert.equal(blocked, 1)
  assert.ok(stored.some(item => item.name === 'bone'))
  assert.ok(withdrawn > 0)
  assert.equal(stockpile.acquireCapacity(ctx, 'stone'), undefined)
  assert.equal(ctx.castle.quarryEntrance, undefined)
  assert.deepEqual(f.cuts, [])
})

function stockedFootpath(t, shaded) {
  const f = idleQuarry(t, false)
  const { bot, ctx, entry } = f
  f.put(f.seam, 'air')
  const route = shaded ? [[0, 0, 0], [-1, -1, 0], [-1, -2, 1], [0, -3, 1], [1, -3, 1], [2, -3, 1], [3, -3, 1]]
    : [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0]]
  const feet = route.map(xyz => entry.offset(...xyz))
  for (const p of feet) f.open(p)
  for (const [i, p] of feet.entries()) f.put(p.offset(0, -1, 0), shaded && i < 2 ? 'acacia_log' : 'grass_block')
  if (shaded) f.put(feet[5], 'leaf_litter')
  const chest = feet.at(-1).offset(shaded ? 1 : 2, 0, shaded ? -1 : 0)
  f.put(chest, 'barrel')
  useExactBlocks(f)
  bot.canSeeBlock = function (block) {
    // A witness on the final dry platform can see the stock; the approach
    // cannot complete by treating a log top as a workstation.
    return block.position.equals(chest) && this.entity.position.floored().equals(feet.at(-1))
  }
  ctx.castle.siteChest = chest
  castlefetch.snapshotChest(ctx, k(chest), { cobblestone: 64 })
  const draw = bot.openChest = t.mock.fn(async block => {
    assert.ok(block.position.equals(chest))
    return {
      containerItems: () => [{ name: 'cobblestone', count: 64, type: bot.registry.itemsByName.cobblestone.id }],
      async withdraw(_type, _meta, count) { f.items.push({ name: 'cobblestone', count }) },
      close() {},
    }
  })
  return { ...f, feet, chest, draw }
}

test('a protected prep wait follows only a witnessed no-edit route to known stock', async t => {
  for (const shaded of [true, false]) await t.test(shaded ? 'dry logs and litter on a descent' : 'level dry ground', async t => {
    const f = stockedFootpath(t, shaded)
    const wait = await f.dispatch(0, false)
    assert.equal(wait.action, 'castlefetch')
    assert.ok(f.ctx.castleFetch.prepSupply.offer.chest.at.equals(f.chest))
    assert.equal(f.draw.mock.callCount(), 0)
    for (let i = 0; i < 20 && !f.draw.mock.callCount(); i++) await f.dispatch(1000)
    assert.ok(f.draw.mock.callCount() > 0)
    assert.ok(f.items.some(item => item.name === 'cobblestone' && item.count > 0))
    assert.deepEqual(f.goals.map(g => k(g.p)), f.feet.slice(1).map(k))
    assert.ok(f.goals.every(g => g.flags.allowBreak === 'false' && g.flags.allowPlace === 'false'))
    assert.deepEqual(f.cuts, [])
    assert.equal(f.ctx.castle.quarryEntrance, undefined)
  })
})

test('a changed stock approach or a stop cancels before opening the container', async t => {
  for (const reason of ['terrain change', 'stop']) await t.test(reason, async t => {
    const f = stockedFootpath(t, true)
    await f.dispatch(0, false)
    assert.ok(f.bot.pathfinder.goal)
    if (reason === 'stop') f.ticker.stop()
    else f.put(f.feet[1].offset(0, -1, 0), 'water')
    await f.dispatch(1000, false)
    assert.equal(f.bot.pathfinder.goal, null)
    assert.equal(f.draw.mock.callCount(), 0)
    assert.deepEqual(f.cuts, [])
  })
})

test('ordinary dispatch finishes an advancing quarry replan after the generic idle boundary', async t => {
  for (const height of [0, 1]) await t.test(`later face height ${height}`, async t => {
    const f = idleQuarry(t)
    const second = f.entry.offset(4, height, 7)
    f.put(second, 'andesite')
    for (let n = 0; n < 60 && !f.ctx.castleFetch?.quarryTrip?.walkGoal; n++) await f.dispatch()
    const q = f.ctx.castleFetch.quarryTrip
    assert.deepEqual(q.plan.face.pos, f.seam)
    assert.ok(f.ctx.castle.quarryEntrance)
    // The verified first face changes before the body reaches it. Keep the
    // original runtime route and force the replacement search to slice.
    f.put(f.seam, 'bedrock')
    let cpu = 0
    t.mock.method(require('node:perf_hooks').performance, 'now', () => (cpu += 9))
    for (let n = 0; n < 32; n++) await f.dispatch(1000)
    assert.equal(q.mode, 'face')
    assert.ok(q.search?.index > 0)
    assert.equal(f.cuts.length, 0)
    for (let n = 0; n < 180 && !isFinished(f.ctx.stepStatus); n++) await f.dispatch(1000)
    assert.equal(f.ctx.stepStatus, 'done')
    assert.deepEqual(f.cuts.map(c => c.p), [second])
    assert.equal(f.items[1].count, 1)
    assert.ok(f.bot.entity.onGround)
    assert.deepEqual(f.bot.entity.position.floored(), f.entry)
    assert.equal(f.ctx.castle.quarryEntrance, undefined)
  })
})

test('ordinary dispatch stops an unproductive quarry replan and keeps the guarded return', async t => {
  for (const reason of ['exhausted', 'same prefix', 'deadline', 'stop']) await t.test(reason, async t => {
    const f = idleQuarry(t)
    for (let n = 0; n < 60 && !f.ctx.castleFetch?.quarryTrip?.walkGoal; n++) await f.dispatch()
    const q = f.ctx.castleFetch.quarryTrip
    const entryReceipt = f.ctx.castle.quarryEntrance
    assert.ok(entryReceipt)
    assert.deepEqual(q.plan.face.pos, f.seam)
    f.put(f.seam, 'bedrock')
    if (reason === 'exhausted') {
      for (let x = -26; x <= 26; x++) for (let z = -26; z <= 26; z++) {
        if (z === 0 && x >= 0 && x <= 4 || x === 0 && z === -1) continue
        for (let y = 0; y < 3; y++) f.put(f.entry.offset(x, y, z), 'bedrock')
      }
    }
    let cpu = 0
    t.mock.method(require('node:perf_hooks').performance, 'now', () => (cpu += 9))
    let elapsed = 0
    while (q.mode === 'face' && elapsed < 100) {
      // Model a stale bench resetting the scan to the already-read prefix.
      if (reason === 'same prefix' && q.search) q.search.index = 0
      if (reason === 'stop' && elapsed === 40) break
      await f.dispatch(1000)
      elapsed++
    }
    assert.deepEqual(f.cuts, [])
    if (reason === 'stop') {
      assert.equal(q.mode, 'face')
      assert.ok(q.search?.index > 30)
      f.ticker.stop()
      const goals = f.goals.length
      await f.dispatch(1000)
      assert.deepEqual(f.cuts, [])
      assert.equal(f.goals.length, goals)
      assert.equal(f.ctx.castle.quarryEntrance, entryReceipt)
      return
    }
    assert.equal(q.mode, 'return')
    assert.equal(q.status, reason === 'exhausted' ? 'failed:quarry-no-supply' : 'failed:quarry-idle')
    assert.ok(elapsed < (reason === 'deadline' ? 100 : reason === 'same prefix' ? 40 : 20))
    if (reason === 'deadline') assert.ok(elapsed >= 90)
    assert.equal(f.ctx.castle.quarryEntrance, entryReceipt)
    for (let n = 0; n < 20 && !isFinished(f.ctx.stepStatus); n++) await f.dispatch(250)
    assert.equal(f.ctx.stepStatus, q.status)
    assert.deepEqual(f.bot.entity.position.floored(), f.entry)
    assert.equal(f.ctx.castle.quarryEntrance, undefined)
  })
})

test('ordinary quarry defends itself and gives the funded return priority over post-fight loot', async t => {
  for (const route of ['level', 'descent', 'receipt only', 'invalid', 'owner flat', 'dusk']) await t.test(route, async st => {
    const f = idleQuarry(st)
    const { bot, ctx, entry } = f
    if (route === 'descent') {
      f.put(f.seam, 'air')
      const ledge = [entry.offset(-1, -1, 0), entry.offset(-2, -2, 0), entry.offset(-3, -2, 0)]
      for (const stand of ledge) f.open(stand)
      f.put(ledge.at(-1).offset(-1, 0, 0), 'andesite')
    }
    for (let n = 0; n < 100 && !f.items[1].count; n++) await f.dispatch(100)
    assert.equal(f.items[1].count, 1)
    const entryReceipt = ctx.castle.quarryEntrance
    assert.ok(entryReceipt)
    if (route === 'descent') assert.ok(bot.entity.position.y < entry.y)
    assert.ok(quarry.yieldIdle(bot, ctx, Date.now()))
    assert.ok(quarry.returningSupply(bot, ctx))

    const hostile = { id: 91, type: 'mob', name: 'skeleton', height: 1.8, position: bot.entity.position.offset(0, 0, 1) }
    const drop = { id: 92, name: 'item', position: bot.entity.position.offset(1, -2, 2) }
    const sword = { name: 'wooden_sword', count: 1 }
    bot.entities[hostile.id] = hostile
    bot.heldItem = sword
    f.items.push(sword)
    let swings = 0, tossed = 0
    bot.look = async () => {}
    bot.lookAt = async () => {}
    bot.attack = entity => {
      assert.equal(entity, hostile)
      swings++
    }
    while (f.items.length < 36) f.items.push({ name: 'leaf_litter', count: 1, type: f.items.length })
    bot.tossStack = async item => { tossed++; f.items.splice(f.items.indexOf(item), 1) }
    assert.equal((await f.dispatch(100, false)).action, 'fight') // the hostile is already within swing range
    assert.equal(swings, 1)
    assert.equal(ctx.castle.quarryEntrance, entryReceipt)
    delete bot.entities[hostile.id]
    bot.entities[drop.id] = drop

    if (route === 'receipt only') {
      ctx.castleFetch = null
      ctx.step = 'castle'
    }
    if (route === 'invalid') {
      // Isolate two connected stances before the live return scans. A wide
      // failed search could otherwise outlast the test's independent stuck
      // detector and bypass the saved-entrance verification under load.
      const feet = bot.entity.position.floored()
      const end = feet.offset(0, 0, 1)
      f.open(end)
      f.put(end.offset(0, -1, 0), 'bedrock')
      for (const p of [feet, end]) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const wall = p.offset(dx, 0, dz)
        if (!wall.equals(feet) && !wall.equals(end)) for (const dy of [-1, 0, 1]) f.put(wall.offset(0, dy, 0), 'bedrock')
      }
      f.put(entry.offset(0, -1, 0), 'water')
    }
    if (route === 'owner flat') {
      bot.players.Owner = { username: 'Owner', entity: { position: bot.entity.position } }
      assert.match(f.ticker.setFlat({ radius: 64, explicit: true, by: 'Owner' }), /scanning/)
    }
    if (route === 'dusk') bot.time.timeOfDay = 13000
    const first = await f.dispatch(100)
    assert.notEqual(first.action, 'loot')
    assert.equal(tossed, 0)
    if (route === 'owner flat' || route === 'dusk') {
      assert.equal(first.action, route === 'owner flat' ? 'flat' : 'shelter')
      assert.equal(ctx.castle.quarryEntrance, entryReceipt)
      return
    }
    let looted = false
    let lootOrigin
    const setGoal = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = function (goal, dynamic) {
      if (goal && k(goal) === k(drop.position.floored())) lootOrigin = bot.entity.position.floored()
      setGoal.call(this, goal, dynamic)
    }
    for (let n = 0; n < 20 && ctx.castle.quarryEntrance && !isFinished(ctx.stepStatus); n++) {
      const decision = await f.dispatch(100)
      if (decision.action === 'loot') {
        assert.equal(route, 'receipt only')
        assert.equal(ctx.castle.quarryEntrance, undefined)
        looted = true
        break
      }
      assert.equal(tossed, 0)
    }
    assert.equal(f.cuts.length, 1)
    assert.equal(f.items[1].count, 1)
    if (route === 'invalid') {
      assert.equal(ctx.stepStatus, 'failed:quarry-return-blocked')
      assert.equal(ctx.castle.quarryEntrance, entryReceipt)
      // Spend one verification node per tick, regardless of runner speed.
      let cpu = 0
      st.mock.method(require('node:perf_hooks').performance, 'now', () => (cpu += 9))
      assert.equal((await f.dispatch(100)).action, 'enclosed')
      assert.equal(tossed, 0)
      assert.equal((await f.dispatch(100)).action, 'loot', 'an unreachable saved entrance releases the body after the scan')
      assert.equal(ctx.castle.quarryEntrance, entryReceipt)
      return
    }
    if (route === 'receipt only') assert.equal(first.action, 'enclosed')
    else assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.castle.quarryEntrance, undefined)
    if (!looted) {
      assert.ok(bot.entity.onGround && bot.entity.position.floored().equals(entry))
      assert.equal((await f.dispatch(100)).action, 'loot')
    }
    assert.equal(tossed, 1)
    assert.ok(lootOrigin?.equals(entry))
    assert.equal(f.items[1].count, 1)
  })
})

test('idle boundary fences a waiting cut and retains a blocked receipt', async t => {
  for (const change of ['refused', 'late reply', 'late pickup', 'entrance floor', 'native cut', 'other order', 'different movement']) await t.test(change, async t => {
    const f = idleQuarry(t)
    let release
    if (change === 'late reply' || change === 'late pickup') {
      const dig = f.bot.dig
      f.bot.dig = async (...args) => {
        await dig(...args)
        if (change === 'late pickup') f.items[1].count--
        await new Promise(resolve => { release = resolve })
      }
    } else {
      f.bot.beforeSend = () => new Promise(resolve => { release = resolve })
    }
    for (let n = 0; n < 60 && !release; n++) await f.dispatch()
    assert.ok(release)
    const fetch = f.ctx.castleFetch, q = fetch.quarryTrip, receipt = f.ctx.castle.quarryEntrance
    assert.ok(receipt && q.busy)
    const gained = change === 'late reply'
    assert.equal(f.items[1].count, Number(gained))
    if (change === 'entrance floor') f.put(f.entry.offset(0, -1, 0), 'dirt')
    if (change === 'native cut') {
      f.bot.targetDigBlock = f.bot.blockAt(f.seam)
      await f.dispatch()
      await f.dispatch(IDLE_RUN_MS + 1)
      assert.equal(q.mode, 'face')
      assert.equal(q.busy, true)
      assert.equal(f.ctx.castle.quarryEntrance, receipt)
      delete f.bot.targetDigBlock
      release()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(f.cuts.length, 1)
      return
    }
    if (change === 'other order') f.ctx.bring = { item: 'stone' }
    if (change === 'different movement') f.ctx.temporaryEgressGoal = { x: 8, y: 1, z: 7 }
    if (change === 'other order' || change === 'different movement') {
      assert.equal(quarry.yieldIdle(f.bot, f.ctx, Date.now()), false)
      assert.equal(q.mode, 'face')
      assert.equal(q.busy, true)
      assert.equal(f.ctx.castle.quarryEntrance, receipt)
      return
    }
    await f.dispatch()
    await f.dispatch(IDLE_RUN_MS)
    assert.equal(q.mode, 'return')
    assert.equal(q.busy, false)
    assert.equal(f.ctx.castle.quarryEntrance, receipt)
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fetch.dug || 0, 0, 'a retired cut cannot update the new return phase')
    assert.equal(f.cuts.length, Number(gained || change === 'late pickup'))
    if (change === 'late pickup') f.items[1].count++
    for (let n = 0; n < 20 && !isFinished(f.ctx.stepStatus); n++) await f.dispatch(250)
    if (change === 'entrance floor') {
      assert.equal(f.ctx.stepStatus, 'failed:quarry-return-blocked')
      assert.equal(f.ctx.castle.quarryEntrance, receipt)
      assert.equal(quarry.resume(f.bot, { ...f.ctx, step: 'castle' }, Date.now()), null)
      assert.equal(f.ctx.castle.quarryEntrance, receipt)
    } else {
      assert.equal(f.ctx.stepStatus, gained || change === 'late pickup' ? 'done' : 'failed:quarry-idle')
      assert.deepEqual(f.bot.entity.position.floored(), f.entry)
      assert.equal(f.ctx.castle.quarryEntrance, undefined)
    }
  })
})

test('a stalled safe-return search hits a second idle boundary without retiring its entrance', async t => {
  const f = idleQuarry(t)
  for (let n = 0; n < 60 && !f.cuts.length; n++) await f.dispatch()
  const q = f.ctx.castleFetch.quarryTrip, receipt = f.ctx.castle.quarryEntrance
  let perf = 0
  t.mock.method(require('node:perf_hooks').performance, 'now', () => (perf += 0.4))
  await f.dispatch()
  await f.dispatch(IDLE_RUN_MS)
  assert.equal(q.mode, 'return')
  const original = JSON.parse(fs.readFileSync(process.env.BOT_MEMORY_FILE)).fleetCastle.quarryEntrance
  f.put(f.entry.offset(0, -1, 0), null)
  await f.dispatch()
  await f.dispatch(1)
  assert.ok(q.search?.index > 0)
  await f.dispatch(IDLE_RUN_MS)
  assert.equal(f.ctx.stepStatus, 'running')
  await f.dispatch(1)
  assert.equal(f.ctx.stepStatus, 'failed:quarry-return-blocked')
  assert.equal(f.ctx.castle.quarryEntrance, receipt)
  assert.deepEqual(JSON.parse(fs.readFileSync(process.env.BOT_MEMORY_FILE)).fleetCastle.quarryEntrance, original)
  assert.equal(f.cuts.length, 1)
})

test('a different idle running step still expires after the original threshold', t => {
  const f = game(t)
  f.ctx.step = 'explore'
  assert.equal(idleRunGuard(f.bot, f.ctx, 1, quarry.yieldIdle), false)
  assert.equal(idleRunGuard(f.bot, f.ctx, 1 + IDLE_RUN_MS, quarry.yieldIdle), true)
  assert.equal(f.ctx.stepStatus, 'failed:no-target')
})

test('blocked project fetch requires actual demand, carried pick, available room and a returnable live rock witness', t => {
  const f = prepProject(t)
  f.items[1].count = castle.reserveOf('stone') + 1
  const seam = f.entry.offset(1, 0, 0)
  f.put(seam, 'andesite')
  assert.equal(castlefetch.prepSupply(f.bot, f.ctx), null, 'already funded')
  f.items[1].count = castle.reserveOf('stone') - 2
  f.ctx.castleWord = { kind: 'stone', left: 1 }
  assert.equal(castlefetch.prepSupply(f.bot, f.ctx), null, 'normal actionable work')
  f.ctx.castleWord = { word: 'blocked', prepSupply: true }
  const pick = f.items.shift()
  assert.equal(castlefetch.prepSupply(f.bot, f.ctx), null, 'no pick')
  f.items.unshift(pick)
  const supply = castlefetch.prepSupply(f.bot, f.ctx)
  assert.ok(supply)
  assert.equal(supply.need, 3, 'two reserve plus the single observed missing stone')
  assert.deepEqual(supply.offer.plan.face.pos, seam)
  assert.deepEqual(f.goals, [])
  assert.deepEqual(f.cuts, [])
})

test('prep supply holds the actual inaccessible drop and rearms only on a fitting verified source', async t => {
  const f = prepProject(t)
  const now = Date.now()
  let at = now
  t.mock.method(Date, 'now', () => at)
  const seam = f.entry.offset(1, 0, 0)
  f.put(seam, 'andesite')
  f.items[1] = { name: 'cobblestone', count: 12, stackSize: 64 }
  while (f.items.length < 36) f.items.push({ name: 'bone', count: 64 })
  assert.equal(castlefetch.prepSupply(f.bot, f.ctx), null)
  assert.equal(f.ctx.castle.quarryEntrance, undefined)
  const stockpile = require('../src/behaviours/stockpile')
  assert.equal(stockpile.acquireCapacity(f.ctx, 'stone').prepDrop, 'andesite')
  at += 60000
  assert.equal(castlefetch.prepSupply(f.bot, f.ctx), null)
  assert.deepEqual(f.cuts, [])
  // An actual alternative face whose drop fits the existing stack.
  f.put(seam, 'air')
  const other = f.entry.offset(-1, 0, 0)
  f.put(other, 'andesite')
  f.items[2] = { name: 'andesite', count: 1, stackSize: 64 }
  at += 60000
  assert.deepEqual(castlefetch.prepSupply(f.bot, f.ctx)?.offer.plan.face.pos, other)
  assert.equal(stockpile.acquireCapacity(f.ctx, 'stone'), undefined)
})

test('verified approach checks all expected soil drops, stack capacity and a real alternative tool', t => {
  const f = prepProject(t)
  while (f.items.length < 36) f.items.push({ name: 'bone', count: 64, stackSize: 64 })
  const cuts = [1, 2].map(x => {
    const pos = f.entry.offset(x, 0, 0)
    f.put(pos, 'grass_block')
    return { pos, state: states.grass_block }
  })
  const offer = { plan: { steps: [{ cuts }] } }
  f.items[2] = { name: 'dirt', count: 63 }
  assert.equal(quarry.offerFitsPack(f.bot, offer), false)
  f.items[2].count = 62
  assert.equal(quarry.offerFitsPack(f.bot, offer), true)
  f.items[3] = { name: 'iron_shovel', count: 1, enchants: [{ name: 'silk_touch' }] }
  assert.equal(quarry.offerFitsPack(f.bot, offer), false)
  f.items[4] = { name: 'grass_block', count: 1 }
  assert.equal(quarry.offerFitsPack(f.bot, offer), true)
  f.put(cuts[0].pos, 'air')
  assert.equal(quarry.offerFitsPack(f.bot, offer), false)
})

test('no quarry trip for dry but sourceless terrain; new rock and a new scan offer a real leg', t => {
  const f = prepProject(t)
  const now = Date.now()
  assert.deepEqual(quarry.supplyOffer(f.bot, f.ctx, { now }), { state: 'exhausted', reason: 'no-source', measured: true })
  f.put(f.entry.offset(1, 0, 0), 'andesite')
  assert.ok(quarry.supplyOffer(f.bot, f.ctx, { now: now + 60000 }).offer?.plan.face)
})

test('a stale route or newly saved peer estate refuses the pending fallback before a dig', async t => {
  const f = prepProject(t)
  const seam = f.entry.offset(2, 0, 0)
  f.open(f.entry.offset(1, 0, 0))
  f.put(seam, 'andesite')
  const supply = castlefetch.prepSupply(f.bot, f.ctx)
  assert.ok(supply)
  castlefetch.beginPrepSupply(f.bot, f.ctx, supply)
  t.mock.method(memory, 'personalSites', () => ({ homes: [{ site: seam }], castles: [], farms: [] }))
  await f.tick()
  assert.equal(f.ctx.stepStatus, 'failed:quarry-route-changed')
  assert.deepEqual(f.goals, [])
  assert.deepEqual(f.cuts, [])
})


test('fallback prefers only directly usable stock; deep, absent or obstructed chests leave the verified quarry available', t => {
  const f = prepProject(t)
  const near = f.entry.offset(2, 0, 0)
  const deep = f.entry.offset(0, -20, 0)
  f.ctx.castle.siteChest = deep
  f.ctx.home = { chest: near }
  f.ctx.castleChestState = Object.fromEntries([deep, near].map(p => [k(p), { ts: Date.now(), counts: { andesite: 8 } }]))
  f.bot.canSeeBlock = () => true
  f.put(near, 'chest')
  f.put(near.offset(0, 1, 0), 'air')
  f.put(deep, 'barrel')
  const choose = () => castlefetch.pickChest(f.bot, f.ctx, { nearOnly: true, prepSupply: {} }, 'stone')
  assert.equal(choose()?.k, k(near))
  f.put(near.offset(0, 1, 0), 'bedrock')
  assert.equal(choose(), null)
  f.put(near.offset(0, 1, 0), 'air')
  f.bot.canSeeBlock = () => false
  assert.equal(choose(), null)
  f.bot.canSeeBlock = () => true
  f.put(near, 'air')
  assert.equal(choose(), null)
})


test('only the current project, member and running return can retain its work lease through a stale stuck flag', async t => {
  const f = prepProject(t)
  const seam = f.entry.offset(1, 0, 0)
  f.put(seam, 'andesite')
  const supply = castlefetch.prepSupply(f.bot, f.ctx)
  castlefetch.beginPrepSupply(f.bot, f.ctx, supply)
  await f.tick()
  const q = f.ctx.castleFetch.quarryTrip
  assert.ok(q)
  f.ctx.stuck = { by: 'work' }
  assert.equal(quarry.returningSupply(f.bot, f.ctx), false, 'ordinary outbound work')
  q.mode = 'return'
  assert.equal(quarry.returningSupply(f.bot, f.ctx), true)
  f.ctx.bring = { item: 'stone' }
  assert.equal(quarry.returningSupply(f.bot, f.ctx), false, 'explicit order')
  f.ctx.bring = null
  f.ctx.stepGen = 1
  assert.equal(quarry.returningSupply(f.bot, f.ctx), false, 'retired generation')
})

function coveredQuarry(t) {
  const f = prepProject(t), landing = f.entry.offset(0, 0, -1), seam = landing.offset(1, 0, 0)
  f.put(f.entry, 'short_grass')
  f.open(landing.offset(0, 0, -1), 20)
  f.put(seam, 'andesite')
  const raw = f.bot.blockAt.bind(f.bot)
  f.bot.blockAt = p => {
    const b = raw(p)
    if (!b) return b
    if (b.name === 'short_grass') return { ...b, stateId: 7, boundingBox: 'empty', shapes: [] }
    return { ...b, shapes: b.name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }
  }
  f.ctx.body = { owner: 'work' }
  castle.menuFact.mock.mockImplementation(() => 'blocked')
  const stances = require('../src/fleet-stone-stance')
  landing.edgeSupport = stances.grassSupport(f.bot, f.entry)
  f.ctx.castleWord.departure = landing
  return { ...f, landing, seam }
}

test('verified supply previews from a reachable landing and waits for the real arrival before harvesting', async t => {
  const f = coveredQuarry(t)
  const { bot, ctx, landing, seam } = f
  assert.equal(egress.terrain.stance(bot, f.entry), null)
  const supply = castlefetch.prepSupply(bot, ctx)
  assert.ok(supply)
  assert.equal(supply.offer.departure, landing)
  assert.deepEqual(supply.offer.plan.face.pos, seam)
  assert.deepEqual(f.goals, [])
  castlefetch.beginPrepSupply(bot, ctx, supply)
  castle.menuFact.mock.mockImplementation(() => 'blocked')
  await f.tick()
  assert.equal(k(f.goals[0]?.p), k(landing))
  assert.equal(f.goals[0].flags.allowBreak, 'false')
  assert.deepEqual(f.cuts, [])
  assert.equal(ctx.castleFetch.quarryTrip, undefined)
  assert.equal(await f.run(), 'done')
  assert.deepEqual(f.cuts.map(c => k(c.p)), [k(seam)])
  assert.equal(f.items[1].count, 1)
  assert.deepEqual(bot.entity.position.floored(), new Vec3(landing.x, landing.y, landing.z))
  assert.equal(bot.blockAt(f.entry).name, 'short_grass')
})

for (const interruption of ['peer before dispatch', 'peer after walk', 'construction before dispatch', 'construction ready', 'owner stop', 'fight', 'shaft recovery', 'replaced order']) {
  test('projected quarry refuses stale edits on ' + interruption, async t => {
    const f = coveredQuarry(t)
    const supply = castlefetch.prepSupply(f.bot, f.ctx)
    assert.ok(supply)
    castlefetch.beginPrepSupply(f.bot, f.ctx, supply)
    if (!interruption.endsWith('before dispatch')) {
      await f.tick()
      assert.equal(k(f.goals[0].p), k(f.landing))
    }
    if (interruption.startsWith('peer')) f.put(f.seam, 'air')
    else if (interruption === 'owner stop') f.ctx.work = false
    else if (interruption === 'fight') f.ctx.body.owner = 'fight'
    else if (interruption === 'shaft recovery') f.ctx.inShelter = true
    else if (interruption === 'replaced order') {
      f.ctx.step = 'follow'
      f.bot.pathfinder.setGoal({ owner: 'player' })
    } else castle.menuFact.mock.mockImplementation(() => 'clear')
    await f.tick()
    if (interruption === 'replaced order') {
      assert.equal(f.ctx.stepStatus, 'running')
      assert.equal(f.bot.pathfinder.goal.owner, 'player')
    } else assert.ok(isFinished(f.ctx.stepStatus))
    assert.deepEqual(f.cuts, [])
    assert.ok(!f.ctx.fleetCastleWalk)
    if (interruption.endsWith('before dispatch')) assert.deepEqual(f.goals, [])
  })
}

function returningOnDownhillStep(t) {
  const f = game(t)
  const to = f.entry.offset(1, -1, 0)
  f.open(to, 4)
  f.put(to.offset(1, 0, 0), 'andesite')
  const leg = f.ctx.castleFetch = { kind: 'stone', t0: Date.now() }
  const tick = (now = Date.now()) => quarry.tick(f.bot, f.ctx, leg, 1, () => false, now)
  for (let i = 0; i < 10 && !f.ctx.temporaryEgressGoal; i++) assert.equal(tick(), 'running')
  const goal = f.ctx.temporaryEgressGoal
  assert.ok(goal)
  assert.equal(k(goal), k(to))
  const receipt = f.ctx.castle.quarryEntrance
  assert.ok(receipt)
  f.bot.entity.position = to.offset(0.35, 0.2315, 0.5)
  f.bot.entity.onGround = false
  f.items[1].count++
  return { ...f, tick, to, goal, receipt, leg }
}

test('last quarry pickup during a downhill step settles the existing goal before reversing the trail', t => {
  const f = returningOnDownhillStep(t)
  const issued = f.goals.length
  assert.equal(f.tick(), 'running')
  assert.equal(f.tick(), 'running')
  assert.equal(f.bot.pathfinder.goal, f.goal)
  assert.equal(f.ctx.castle.quarryEntrance, f.receipt)
  assert.equal(f.goals.length, issued)
  assert.deepEqual(f.cuts, [])
  f.bot.entity.position = f.to.offset(0.45, 0, 0.5)
  f.bot.entity.onGround = true
  assert.equal(f.tick(), 'running')
  assert.equal(f.leg.quarryTrip.mode, 'return')
  assert.deepEqual(f.leg.quarryTrip.trail.map(k), [k(f.entry), k(f.to)])
  assert.equal(f.tick(), 'running')
  assert.equal(k(f.bot.pathfinder.goal), k(f.entry))
  f.bot.entity.position = f.entry.offset(0.5, 0, 0.5)
  assert.equal(f.tick(), 'done')
  assert.equal(f.ctx.castle.quarryEntrance, undefined)
  assert.deepEqual(f.cuts, [])
})

for (const why of ['changed floor', 'foreign goal', 'new recovery goal', 'timeout', 'outside corridor', 'false grounding', 'owner stop']) {
  test('pending quarry return preserves the entrance on ' + why, t => {
    const f = returningOnDownhillStep(t)
    assert.equal(f.tick(), 'running')
    const foreign = { x: 7, y: 7, z: 7 }
    if (why === 'changed floor') f.put(f.to.offset(0, -1, 0), 'water')
    if (why === 'foreign goal' || why === 'new recovery goal') f.bot.pathfinder.setGoal(foreign)
    if (why === 'new recovery goal') f.ctx.temporaryEgressGoal = foreign
    if (why === 'outside corridor') f.bot.entity.position = f.to.offset(0, 0.24, 1.1)
    if (why === 'false grounding') f.bot.entity.onGround = true
    if (why === 'owner stop') f.ctx.work = false
    const issued = f.goals.length
    if (why === 'timeout') f.leg.quarryTrip.walkUntil = Date.now() - 1
    castlefetch(f.bot, f.ctx)
    assert.ok(isFinished(f.ctx.stepStatus))
    assert.equal(f.ctx.castle.quarryEntrance, f.receipt)
    assert.equal(f.goals.length, issued)
    assert.deepEqual(f.cuts, [])
    assert.equal(f.bot.pathfinder.goal, ['foreign goal', 'new recovery goal'].includes(why) ? foreign : null)
    if (why === 'new recovery goal') assert.equal(f.ctx.temporaryEgressGoal, foreign)
  })
}

// qxql.118: an overhead cut's drop rests on the lower tread, not the mined voxel.
for (const [elevated, dropName] of [[false, 'andesite'], [true, 'andesite'], [true, 'granite']]) {
  test(`guarded quarry picks up a settled drop below the cut elevated=${elevated} drop=${dropName}`, async t => {
    const f = idleQuarry(t)
    const { bot } = f
    let drop
    const source = f.seam.offset(0, Number(elevated), 0)
    f.put(f.seam, 'air')
    f.put(source, 'andesite')
    const dig = bot.dig.bind(bot)
    const itemCount = f.items[1]
    bot.dig = async (block, ...args) => {
      await dig(block, ...args)
      if (block.name !== 'andesite') return
      itemCount.count--
      drop = { id: 2201, name: 'item', isValid: true, onGround: true,
        position: f.seam.offset(0.82, 0.1, 0.5), getDroppedItem() { return { name: dropName } } }
      bot.entities[drop.id] = drop
    }
    let reachedWrong = false
    for (let n = 0; n < 180 && !isFinished(f.ctx.stepStatus); n++) {
      await f.dispatch(500)
      if (drop && dropName !== 'andesite' && bot.entity.position.distanceTo(drop.position) <= 0.9) reachedWrong = true
      if (drop && dropName === 'andesite' && bot.entity.position.distanceTo(drop.position) <= 0.9) {
        delete bot.entities[drop.id]
        drop = null
        itemCount.count++
      }
    }
    assert.equal(f.cuts.length, 1)
    assert.equal(f.ctx.castle.quarryEntrance, undefined, 'the trip gets home safely')
    if (dropName === 'andesite') {
      assert.equal(itemCount.count, 1)
      assert.equal(f.ctx.stepStatus, 'done')
    } else {
      assert.notEqual(f.ctx.stepStatus, 'done', 'a non-matching drop is no gain')
      assert.equal(reachedWrong, false, 'no pickup waypoint toward a non-matching drop')
    }
  })
}

test('covered return crosses gravel only while its fixed support is loaded', t => {
  const { bot, entry, put } = game(t)
  const floor = entry.offset(0, -1, 0)
  put(floor, 'gravel')
  put(entry.offset(0, -2, 0), 'andesite')
  assert.equal(egress.terrain.stance(bot, entry)?.floor, states.gravel)
  assert.equal(egress.terrain.solid(bot.blockAt(floor)), false)
  for (const name of ['air', 'water', 'gravel', null]) {
    put(entry.offset(0, -2, 0), name)
    assert.equal(egress.terrain.stance(bot, entry), null)
  }
})

test('covered return can walk through a sunflower without treating it as air', t => {
  const { bot, entry } = game(t)
  const from = egress.terrain.stance(bot, entry.offset(0, 0, -1))
  const read = bot.blockAt.bind(bot)
  const flower = { name: 'sunflower', boundingBox: 'empty', shapes: [] }
  bot.blockAt = p => p.x === entry.x && p.z === entry.z && [entry.y, entry.y + 1].includes(p.y) ? flower : read(p)
  const stand = egress.terrain.stance(bot, entry)
  assert.ok(stand)
  assert.equal(egress.terrain.air(flower), false)
  assert.equal(egress.terrain.routeObstruction(bot, [from, stand]), null)
  flower.shapes = [[0, 0, 0, 1, 1, 1]]
  assert.equal(egress.terrain.stance(bot, entry), null)
  assert.equal(egress.terrain.routeObstruction(bot, [from, stand]), 'changed')
})

test('covered return crosses sandstone and supported sand but rechecks the base', t => {
  const { bot, entry } = game(t)
  const read = bot.blockAt.bind(bot)
  const terrain = egress.terrain
  let base = 'sandstone'
  bot.blockAt = p => p.y >= entry.y ? read(p) : p.y > entry.y - 3
    ? { name: 'sand', boundingBox: 'block', stateId: 20 }
    : base && { name: base, boundingBox: 'block', stateId: 21 }
  const stand = terrain.stance(bot, entry)
  assert.equal(stand.floor, 20)
  assert.equal(terrain.routeObstruction(bot, [stand]), null)
  for (base of [null, 'air', 'water', 'sand']) {
    assert.equal(terrain.routeObstruction(bot, [stand]), 'changed')
  }
  bot.blockAt = p => p.y >= entry.y ? read(p) : { name: 'sandstone', boundingBox: 'block', stateId: 21 }
  assert.equal(terrain.stance(bot, entry).floor, 21)
  assert.equal(terrain.solid(bot.blockAt(entry.offset(0, -1, 0))), false)
})
