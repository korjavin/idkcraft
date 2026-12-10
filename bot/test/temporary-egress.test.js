'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setImmediate: settle } = require('node:timers/promises')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const { EventEmitter } = require('node:events')
const castlefetch = require('../src/behaviours/castlefetch')
const { goals } = require('mineflayer-pathfinder')
const { movementsToSettings } = require('../src/bridge')
const egress = require('../src/temporary-egress')
const enclosed = require('../src/enclosed')
const body = require('../src/body')

const v = (x, y, z) => new Vec3(x, y, z)
const key = (p) => `${p.x},${p.y},${p.z}`
const lower = v(1, 48, 0)
const upper = v(1, 49, 0)
const defaultStates = { air: 0, stone: 1, andesite: 2, bedrock: 3, gravel: 4, dirt: 5, cave_air: 6 }

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'temporary-egress-'))
  const env = { BOT_BODY: process.env.BOT_BODY, BOT_MEMORY_FILE: process.env.BOT_MEMORY_FILE, LEVEL: process.env.LEVEL }
  process.env.BOT_BODY = 'baritone'
  process.env.BOT_MEMORY_FILE = path.join(dir, 'bot.json')
  process.env.LEVEL = 'quarry-test'
  t.after(() => {
    for (const [k, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[k]
      else process.env[k] = value
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const blocks = new Map()
  const put = (p, name, state = defaultStates[name]) => blocks.set(key(p), name == null ? null : { name, state })
  const items = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone', count: 4 }, { name: 'andesite', count: 2 }]
  const dig = [], place = [], moves = []
  put(v(0, 48, 0), 'air')
  put(v(0, 49, 0), 'air')
  put(v(-1, 48, 0), 'air')
  put(v(-1, 49, 0), 'air')
  put(lower, 'stone')
  put(upper, 'andesite')
  for (let x = 2; x < 14; x++) for (const y of [48, 49]) put(v(x, y, 0), 'air')
  const bot = {
    entity: { position: v(0.5, 48, 0.5) }, players: {}, entities: {},
    spawnPoint: v(0, 60, 0), game: { dimension: 'overworld' }, username: 'test-egress', supportsGuardedDig: true,
    registry: { itemsByName: { stone: { id: 1 }, andesite: { id: 2 } }, blocksByName: Object.fromEntries(Object.entries(defaultStates).map(([name, defaultState]) => [name, { defaultState }])) },
    inventory: { items: () => items },
    blockAt(p) {
      const def = blocks.has(key(p)) ? blocks.get(key(p)) : { name: 'bedrock', state: 3 }
      if (!def) return null
      return { name: def.name, stateId: def.state, position: p, boundingBox: def.name.endsWith('air') ? 'empty' : 'block' }
    },
    pathfinder: {
      movements: { canDig: true, allow1by1towers: true, allowSprinting: true, allowParkour: true, exclusionAreasBreak: [] },
      goal: null,
      isMoving() { return !!this.goal },
      setGoal(goal) {
        this.goal = goal
        if (goal) moves.push({ goal, settings: movementsToSettings(this.movements, bot.registry) })
      },
      bestHarvestTool: () => items[0],
    },
    async equip(item) { this.heldItem = item },
    async dig(b, _look, _face, check, guards) {
      assert.equal(this.blockAt(b.position).stateId, guards.expectedStateId)
      assert.equal(guards.dimension, 'overworld')
      if (!check() || !guards.consume()) throw new Error('stale dig')
      assert.equal(JSON.parse(fs.readFileSync(process.env.BOT_MEMORY_FILE + '.quarry-egress', 'utf8')).cells.find((c) => key(c) === key(b.position)).stage, 'cutting')
      dig.push(key(b.position))
      put(b.position, 'air')
    },
    async placeBlock(ref, face, { canPlace }) {
      assert.ok(canPlace())
      const p = ref.position.plus(face)
      place.push(key(p))
      put(p, this.heldItem.name)
    },
  }
  const ctx = { step: 'castlefetch', stepStatus: 'done', work: true }
  function qualify(context = ctx, now = 100) {
    egress.noteQuarry(bot, context, now - 10)
    context.step = 'castle'
    context.lastPathStatus = 'noPath'
    for (let i = 0; i < 3; i++) {
      bot.pathfinder.goal = new goals.GoalBlock(30 + i, 48, 2)
      enclosed.tick(bot, context, now + i)
    }
  }
  function step(now, context = ctx) { return enclosed.tick(bot, context, now) }
  function followGoal() {
    const goal = bot.pathfinder.goal
    assert.ok(goal && goal.x < 10)
    bot.entity.position = v(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  const file = process.env.BOT_MEMORY_FILE + '.quarry-egress'
  return { bot, ctx, items, put, dig, place, moves, qualify, step, followGoal, file, journal: () => JSON.parse(fs.readFileSync(file, 'utf8')) }
}

// Native Mine is the only wire boundary replaced. The real castlefetch
// arm, move callbacks, rejection/cancel paths and enclosed arbiter run.
function miningRamp(t) {
  const f = fixture(t)
  const { bot, ctx } = f
  const events = new EventEmitter()
  bot.on = events.on.bind(events)
  bot.removeListener = events.removeListener.bind(events)
  bot.entity.onGround = true
  bot.heldItem = f.items[0]
  bot.findBlocks = () => []
  ctx.castle = { site: v(200, 64, 200), phase: 'body', rot: 0, blueprintVersion: 1 }
  const path = [v(-3, 51, 0), v(-2, 50, 0), v(-1, 49, 0), v(0, 48, 0)]
  for (const p of path) {
    f.put(p.offset(0, -1, 0), 'bedrock')
    for (let dy = 0; dy <= 2; dy++) f.put(p.offset(0, dy, 0), 'air')
  }
  function move(p, grounded = true) {
    bot.entity.position = p.offset(0.5, 0, 0.5)
    bot.entity.onGround = grounded
    events.emit('move')
  }
  function arm() {
    ctx.step = 'castlefetch'
    ctx.stepStatus = 'running'
    const mine = Promise.withResolvers()
    bot.mine = t.mock.fn((_names, _count, opts) => { opts.onArm?.(); return mine.promise })
    const leg = ctx.castleFetch = { kind: 'stone', t0: Date.now(), blocks0: 0 }
    castlefetch.digTick(bot, ctx, leg, { kind: 'stone', short: 12, word: 'none' })
    assert.equal(bot.mine.mock.callCount(), 1)
    return mine
  }
  function noPath() {
    ctx.step = 'castle'
    ctx.lastPathStatus = 'noPath'
    for (let i = 0; i < 3; i++) {
      bot.pathfinder.goal = new goals.GoalBlock(45 + i, 50, 9)
      enclosed.tick(bot, ctx)
    }
  }
  move(path[0])
  return { ...f, path, events, arm, move, noPath }
}

for (const terminal of ['success', 'mine-stall', 'lost pick']) {
  test(`native castle Mine retraces its witnessed stair to the arm after ${terminal}`, async t => {
    const f = miningRamp(t)
    const mine = f.arm()
    for (const p of f.path.slice(1)) {
      f.move(p.offset(0, 1, 0)) // grounded lip before the lower landing
      f.move(p)
    }
    if (terminal === 'success') mine.resolve()
    else if (terminal === 'mine-stall') mine.reject(new Error('mine-stall'))
    else {
      f.items.shift()
      f.bot.cancelMine = t.mock.fn(() => {})
      castlefetch(f.bot, f.ctx)
      assert.equal(f.bot.cancelMine.mock.callCount(), 1)
    }
    await settle()
    assert.ok(egress.isQuarryReturn(f.bot, f.ctx, Date.now()))
    f.noPath()
    assert.equal(f.events.listenerCount('move'), 0)
    for (const p of f.path.slice(0, -1).reverse()) {
      assert.equal(f.ctx.lastGoalKey, 'quarry-return-walk')
      assert.equal(key(f.bot.pathfinder.goal), key(p))
      const settings = f.moves.at(-1).settings
      assert.equal(settings.allowBreak, 'false')
      assert.equal(settings.allowPlace, 'false')
      f.move(p)
      f.step(Date.now())
    }
    assert.equal(egress.isQuarryReturn(f.bot, f.ctx, Date.now()), false)
    assert.deepEqual(f.dig, [])
    assert.deepEqual(f.place, [])
    if (terminal === 'lost pick') { mine.reject(new Error('mine-stopped')); await settle() }
  })
}

test('a stopped Mine can coast one witnessed step, then wait for a visitor to leave its stair', async t => {
  const f = miningRamp(t)
  const mine = f.arm()
  for (const p of f.path.slice(1)) f.move(p)
  mine.reject(new Error('mine-stopped'))
  await settle()
  const coast = v(0, 48, -1)
  for (const y of [48, 49]) f.put(v(0, y, -1), 'air')
  f.move(coast)
  const p = f.path[1]
  f.bot.players.visitor = { entity: { position: p.offset(0.5, 0, 0.5) } }
  f.noPath()
  assert.notEqual(f.ctx.lastGoalKey, 'quarry-return-walk')
  assert.deepEqual(f.dig, [])
  delete f.bot.players.visitor
  f.step(Date.now() + 2100)
  assert.equal(key(f.bot.pathfinder.goal), key(f.path.at(-1)))
  f.move(f.path.at(-1))
  f.step(Date.now() + 2200)
  assert.equal(key(f.bot.pathfinder.goal), key(f.path.at(-2)))
  f.move(f.path[0]) // already back at its entry without the pending waypoint
  f.step(Date.now() + 2300)
  assert.equal(egress.isQuarryReturn(f.bot, f.ctx, Date.now()), false)
  assert.deepEqual(f.dig, [])
})

test('a recognized return holds or takes a verified alternative when its recorded route is unusable', async t => {
  for (const why of ['gapped move', 'one-way drop', 'unknown', 'changed floor', 'project', 'different body', 'different world']) {
    await t.test(why, async sub => {
      const f = miningRamp(sub)
      f.bot.supportsGuardedDig = false // no alternate corridor on this body
      const mine = f.arm()
      if (why === 'unknown') f.put(f.path[1].offset(0, -1, 0), null)
      if (why === 'gapped move') f.move(f.path[2])
      if (why === 'one-way drop') f.move(f.path[0].offset(0, -3, 0), false)
      for (const p of f.path.slice(1)) f.move(p)
      mine.reject(new Error('mine-stall'))
      await settle()
      if (why === 'changed floor') f.put(f.path[1].offset(0, -1, 0), 'stone')
      if (why === 'project') f.ctx.castle = { ...f.ctx.castle }
      if (why === 'different world') {
        f.bot.game.dimension = 'the_nether'
        assert.equal(egress.isQuarryReturn(f.bot, f.ctx, Date.now()), false)
        return
      }
      if (why === 'different body') {
        assert.equal(egress.isQuarryReturn({ ...f.bot }, f.ctx, Date.now()), false)
        return
      }
      f.noPath()
      assert.equal(egress.held(f.bot, f.ctx), true)
      assert.notEqual(f.ctx.lastGoalKey, 'quarry-return-walk')
      assert.deepEqual(f.dig, [])
      assert.deepEqual(f.place, [])
    })
  }
})

test('one physically crossed lip can supply a loaded intermediate tread, never a missing floor or blocked jump', async t => {
  for (const obstruction of [null, 'missing support', 'blocked headroom']) await t.test(obstruction || 'intact', async sub => {
    const f = miningRamp(sub)
    f.bot.supportsGuardedDig = false
    const [arm, middle, landed] = f.path
    const mine = f.arm()
    if (obstruction === 'missing support') f.put(middle.offset(0, -1, 0), null)
    if (obstruction === 'blocked headroom') f.put(middle.offset(0, 2, 0), 'bedrock')
    f.move(middle.offset(0, 1, 0)) // actual sampled column, no grounded sample on its lower tread
    f.move(landed)
    mine.resolve()
    await settle()
    f.noPath()
    if (obstruction) {
      assert.equal(egress.held(f.bot, f.ctx), true)
      assert.notEqual(f.ctx.lastGoalKey, 'quarry-return-walk')
    } else {
      assert.equal(key(f.bot.pathfinder.goal), key(middle))
      f.move(middle)
      f.step(Date.now())
      assert.equal(key(f.bot.pathfinder.goal), key(arm))
    }
    assert.deepEqual(f.dig, [])
  })
})

test('suspending the return clears only its goal and leaves a recent same-project route dormant', async t => {
  const f = miningRamp(t)
  const mine = f.arm()
  for (const p of f.path.slice(1)) f.move(p)
  mine.resolve()
  await settle()
  f.noPath()
  assert.equal(f.ctx.lastGoalKey, 'quarry-return-walk')
  f.ctx.paused = true
  enclosed.suspendTemporaryEgress(f.bot, f.ctx)
  assert.equal(f.bot.pathfinder.goal, null)
  assert.equal(egress.held(f.bot, f.ctx), false)
  f.ctx.paused = false
  assert.equal(egress.isQuarryReturn(f.bot, f.ctx, Date.now()), true)
  assert.equal(egress.isQuarryReturn(f.bot, f.ctx, Date.now() + 200000), false)
  assert.equal(egress.isQuarryReturn(f.bot, { ...f.ctx }, Date.now()), false)
})

test('a late canceled Mine cannot retire a replacement flight or capture its movements', async t => {
  const f = miningRamp(t)
  const old = f.arm()
  f.move(f.path[1])
  f.bot.cancelMine = () => {}
  const pick = f.items.shift()
  castlefetch(f.bot, f.ctx)
  f.items.unshift(pick)
  const current = f.arm()
  old.reject(new Error('mine-stopped'))
  await settle()
  assert.ok(f.ctx.castleFetchInFlight)
  f.move(f.path[2])
  f.move(f.path[3])
  current.resolve()
  await settle()
  f.noPath()
  assert.equal(key(f.bot.pathfinder.goal), key(f.path[2]))
  f.move(f.path[2])
  f.step(Date.now())
  assert.equal(key(f.bot.pathfinder.goal), key(f.path[1]))
  f.move(f.path[1])
  f.step(Date.now())
  assert.equal(egress.isQuarryReturn(f.bot, f.ctx, Date.now()), false)
})

async function cross(f) {
  f.qualify()
  await settle()
  assert.deepEqual(f.dig, [key(upper)])
  assert.equal(f.journal().cells[1].stage, 'open')
  f.step(200)
  await settle()
  assert.deepEqual(f.dig, [key(upper), key(lower)])
  for (const now of [300, 400, 450]) {
    f.step(now)
    f.followGoal()
  }
  assert.equal(Math.floor(f.bot.entity.position.x), 3)
}

test('a quarry return selects a reversible 1×2 cut, walks without break or scaffold, and restores exactly', async (t) => {
  const f = fixture(t)
  await cross(f)
  for (const { settings } of f.moves) {
    assert.equal(settings.allowBreak, 'false')
    assert.equal(settings.allowBreakAnyway, 'air')
    assert.equal(settings.allowPlace, 'false')
  }
  f.step(500)
  await settle()
  f.step(600)
  await settle()
  f.step(700)
  assert.deepEqual(f.place, [key(lower), key(upper)])
  assert.equal(f.bot.blockAt(lower).stateId, 1)
  assert.equal(f.bot.blockAt(upper).stateId, 2)
  assert.equal(f.bot.blockAt(v(1, 47, 0)).stateId, 3)
  assert.equal(fs.existsSync(f.file), false)
})

test('restart resumes a partially repaired passage and waits for a peer behind the wall', async (t) => {
  const f = fixture(t)
  await cross(f)
  f.step(500)
  await settle()
  assert.deepEqual(f.place, [key(lower)])
  assert.deepEqual(f.journal().cells.map((c) => c.stage), ['restored', 'open'])
  const restarted = { work: true, step: 'castle' }
  // The peer is on a raised ledge in the same pocket, with room to step down.
  f.put(v(-1, 48, 0), 'bedrock')
  f.put(v(-1, 50, 0), 'air')
  f.put(v(0, 50, 0), 'air')
  f.bot.players.peer = { entity: { position: v(-0.5, 49, 0.5) } }
  f.step(600, restarted)
  await settle()
  assert.deepEqual(f.place, [key(lower)])
  delete f.bot.players.peer
  f.step(31000, restarted)
  await settle()
  f.step(32000, restarted)
  assert.deepEqual(f.place, [key(lower), key(upper)])
  assert.equal(fs.existsSync(f.file), false)
})

test('no outlet holds the quarry without a speculative side break or shaft', async (t) => {
  const f = fixture(t)
  for (const y of [48, 49]) f.put(v(3, y, 0), 'bedrock')
  f.qualify()
  for (let i = 0; i < 10; i++) {
    assert.equal(f.step(250 + i), false)
    assert.equal(enclosed.quarryHeld(f.bot, f.ctx, 250 + i), true)
  }
  await settle()
  assert.deepEqual(f.dig, [])
  assert.equal(fs.existsSync(f.file), false)
})

test('a live ordinary goal pushes strict egress break settings even when placement was already disabled', (t) => {
  const f = fixture(t)
  const { bot, ctx } = f
  ctx.step = 'rest'
  ctx.castle = { site: v(0, 48, 0), rot: 0, blueprintVersion: 3, phase: 'complete' }
  const goal = new goals.GoalBlock(30, 48, 0)
  bot.pathfinder.goal = goal
  const syncs = []
  bot.pathfinder.setMovements = (mov) => syncs.push(movementsToSettings(mov, bot.registry))
  body.claimBody(bot, ctx, 'work')
  assert.equal(bot.pathfinder.movements.allow1by1towers, false)
  syncs.length = 0
  ctx.temporaryEgressHeld = true
  body.claimBody(bot, ctx, 'work')
  ctx.temporaryEgressHeld = false
  body.claimBody(bot, ctx, 'work')
  assert.equal(bot.pathfinder.goal, goal)
  assert.deepEqual(syncs.map(({ allowBreak, allowBreakAnyway, allowPlace }) => [allowBreak, allowBreakAnyway, allowPlace]),
    [['false', 'air', 'false'], ['true', undefined, 'false']])
})

test('changed state, lost reserve, occupied floor, or order replacement prevents the dispatch', async (t) => {
  const cases = {
    'changed state': (f) => f.put(upper, 'andesite', 98),
    'lost reserve': (f) => f.items.splice(2, 1),
    'occupied floor': (f) => { f.bot.players.peer = { entity: { position: v(1.5, 50, 0.5) } } },
    'order replacement': (f) => { f.ctx.stepGen = 1; f.ctx.paused = true },
  }
  for (const [reason, mutate] of Object.entries(cases)) await t.test(reason, async (sub) => {
    const f = fixture(sub)
    f.bot.equip = async (item) => { f.bot.heldItem = item; mutate(f) }
    f.qualify()
    await settle()
    assert.deepEqual(f.dig, [])
    assert.deepEqual(f.journal().cells.map((c) => c.stage), ['planned', 'planned'])
  })
})

test('a rejected placement does not retire the repair on the dispatch cache read', async (t) => {
  const f = fixture(t)
  await cross(f)
  f.bot.placeBlock = async () => {
    f.put(lower, 'stone')
    throw new Error('reply was rejected')
  }
  f.step(500)
  await settle()
  assert.equal(f.journal().cells[0].stage, 'open')
})

test('repair rechecks the exact material at the final placement callback', async (t) => {
  const f = fixture(t)
  await cross(f)
  let allowed = null
  f.bot.placeBlock = async (_ref, _face, { canPlace }) => {
    f.bot.heldItem = { name: 'andesite' }
    allowed = canPlace()
    if (allowed) f.put(lower, 'andesite')
    else throw new Error('placement superseded')
  }
  f.step(500)
  await settle()
  assert.equal(allowed, false)
  assert.equal(f.bot.blockAt(lower).name, 'air')
  assert.equal(f.journal().cells[0].stage, 'open')
})

test('pending repair leaves an independently replaced block and never repairs an ambiguous open cut', async (t) => {
  const f = fixture(t)
  f.qualify()
  await settle()
  const job = f.journal()
  job.cells[1].stage = 'cutting'
  fs.writeFileSync(f.file, JSON.stringify(job))
  const restarted = { work: true, step: 'castle' }
  f.step(200, restarted)
  assert.equal(f.journal().cells[1].stage, 'conflict')
  f.put(upper, 'gravel')
  f.step(400, restarted)
  assert.equal(f.bot.blockAt(upper).name, 'gravel')
  assert.deepEqual(f.place, [])
  assert.deepEqual(f.dig, [key(upper)])
})

test('stored repair waits across dimension changes and later resumes in its original world', async (t) => {
  const f = fixture(t)
  f.qualify()
  await settle()
  assert.deepEqual(f.dig, [key(upper)])
  const restarted = { work: true, step: 'castle' }
  f.bot.game.dimension = 'the_nether'
  assert.equal(f.step(200, restarted), false)
  assert.deepEqual(f.place, [])
  assert.equal(f.journal().cells[1].stage, 'open')
  f.bot.game.dimension = 'overworld'
  f.step(300, restarted)
  await settle()
  f.step(400, restarted)
  assert.deepEqual(f.place, [key(upper)])
  assert.equal(fs.existsSync(f.file), false)
})

test('qxql.127.18: a hold repeating for two minutes gives up; a gap or new reason restarts the clock', () => {
  const s = {}
  let t = 0
  for (; t < 120000; t += 30000) { assert.equal(egress.stuckHold(s, t, 'footing unreachable', 30000, 'x'), false); s.reason = 'footing unreachable' }
  assert.equal(egress.stuckHold(s, t, 'footing unreachable', 30000, 'x'), true)
  assert.equal(egress.stuckHold(s, t + 30000, 'other', 30000, 'x'), false)
  s.reason = 'other'
  assert.equal(egress.stuckHold(s, t + 400000, 'other', 30000, 'x'), false)
})

test('h0lo.31: an unreachable shaft footing gives up after 15 s, not two minutes', () => {
  const s = {}
  let t = 0
  for (; t < 15000; t += 5000) { assert.equal(egress.stuckHold(s, t, 'shaft footing unreachable', 5000, 'x', 15000), false); s.reason = 'shaft footing unreachable' }
  assert.equal(egress.stuckHold(s, t, 'shaft footing unreachable', 5000, 'x', 15000), true)
  const slow = {} // BRAIN_TICK_MS=16000: 16 s gaps still accumulate
  assert.equal(egress.stuckHold(slow, 0, 'r', 5000, 'x', 15000), false)
  slow.reason = 'r'
  assert.equal(egress.stuckHold(slow, 16000, 'r', 5000, 'x', 15000), true)
})
