'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const gather = require('../src/behaviours/gather')
const { NEED_LOGS } = require('../src/goal')
const danger = require('../src/danger')
const resources = require('../src/resources')

function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) },
  }
  return p
}

const LOGREG = { oak_log: 17, birch_log: 18, stone: 1 }

// Every named log tops out as a tree (m7ke: gather refuses protected logs
// at selection): an unnamed cell above a log's column reads one more log,
// then leaves — lone fixture logs stay trees for the guard. bare: off.
function treeCell(names, x, y, z) {
  const n = names[`${x},${y},${z}`]
  if (n) return n
  const b1 = names[`${x},${y - 1},${z}`]
  if (b1 && b1.endsWith('_log')) return 'oak_log'
  const b2 = names[`${x},${y - 2},${z}`]
  if (!b1 && b2 && b2.endsWith('_log')) return 'oak_leaves'
  return undefined
}

// registry: { name: id }, spots: [pos], names: { 'x,y,z': blockName }
function mockBot({ registry = LOGREG, spots = [], names = {}, items = [], bare = false } = {}) {
  const lines = []
  const blocksByName = {}
  for (const [name, id] of Object.entries(registry)) blocksByName[name] = { id }
  const calls = { setGoal: 0, goals: [] }
  const bot = {
    lines,
    calls,
    entity: { position: pos(0, 64, 0) },
    registry: { blocksByName },
    _moving: false,
    _items: items,
    digCalls: 0,
    pathfinder: {
      goal: null,
      setGoal: (goal, dynamic) => { calls.setGoal++; calls.goals.push(goal); bot.pathfinder.goal = goal },
      isMoving: () => bot._moving,
      isMining: () => !!bot._mining,
      isBuilding: () => !!bot._building,
    },
    inventory: { items: () => bot._items },
    findBlocks(opts) {
      const want = new Set(Array.isArray(opts.matching) ? opts.matching : [opts.matching])
      return spots.filter((q) => {
        const n = names[`${q.x},${q.y},${q.z}`]
        const id = n && blocksByName[n] ? blocksByName[n].id : undefined
        return want.has(id)
      })
    },
    blockAt(p) {
      const k = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)]
      const n = bare ? names[k.join(',')] : treeCell(names, k[0], k[1], k[2])
      return n ? { name: n, position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
        stateId: n === 'air' ? 0 : 1, boundingBox: n === 'air' ? 'empty' : 'block' } : null
    },
    canDigBlock: () => true,
    dig: async () => { bot.digCalls++ },
    chat(line) { lines.push(String(line)) },
  }
  return bot
}

function freshCtx() {
  return { lastGoalKey: '', stepStatus: 'running' }
}

it('V2 gather yields for storage before digging into a full pack at an adopted home', async t => {
  const previous = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (previous === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = previous })
  const items = Array.from({ length: 36 }, () => ({ name: 'bone', count: 64 }))
  const bot = mockBot({ spots: [pos(1, 64, 0)], names: { '1,64,0': 'oak_log' }, items })
  bot.inventory.emptySlotCount = () => 36 - items.length
  const ctx = { ...freshCtx(), work: true, home: { site: pos(0, 64, 0), built: true, chest: pos(2, 64, 0) } }
  for (let i = 0; i < 12 && ctx.stepStatus === 'running'; i++) {
    gather(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.stepStatus, 'failed:pack-full')
  assert.equal(bot.digCalls, 0)
})

it('v2 gather holds its original target/progress until the axe equips, then digs', async () => {
  const previous = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  try {
    const tool = { name: 'stone_axe', count: 1 }
    const bot = mockBot({ spots: [pos(1, 64, 0)], names: { '1,64,0': 'oak_log' }, items: [tool] })
    const ctx = freshCtx()
    let release, digs = 0
    bot.equip = (item) => new Promise((resolve) => { release = () => { bot.heldItem = item; resolve() } })
    bot.dig = async () => { assert.equal(bot.heldItem, tool); digs++ }
    const tick = async () => { gather(bot, ctx); await new Promise((r) => setImmediate(r)) }
    for (let i = 0; i < 12 && !release; i++) await tick()
    assert.equal(typeof release, 'function')
    const g = ctx.gather, target = g.pos, phase = g.phase, logs = g.atLogs
    bot._items.push({ name: 'oak_log', count: NEED_LOGS }) // a prerequisite/chest can change the pack mid-flight
    for (let i = 0; i < 3; i++) await tick()
    assert.equal(digs, 0)
    assert.equal(ctx.gather, g)
    assert.equal(g.pos, target)
    assert.equal(g.phase, phase)
    assert.equal(g.atLogs, logs)
    assert.equal(ctx.stepStatus, 'running', 'the parent cannot finish past its active prerequisite')
    bot._items = bot._items.filter((it) => it.name !== 'oak_log')
    release()
    for (let i = 0; i < 6 && !digs; i++) await tick()
    assert.equal(digs, 1)
    assert.equal(ctx.gather, g)
  } finally {
    if (previous === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = previous
  }
})

describe('gather step', () => {
  it('(g0z.12) never targets a laid castle beam, even when it is the nearest log', () => {
    const blueprint = require('../src/castle')
    const site = { x: -20, y: 64, z: -20 }
    const beam = blueprint.absPlan(site, 0, 2).cells.find((c) => c.kind === 'frame')
    const bot = mockBot({
      spots: [pos(beam.x, beam.y, beam.z), pos(40, 64, 0)],
      names: { [`${beam.x},${beam.y},${beam.z}`]: 'oak_log', '40,64,0': 'oak_log' },
    })
    bot.entity.position = pos(beam.x, beam.y - 3, beam.z - 1)
    const ctx = { ...freshCtx(), castle: { site, rot: 0, blueprintVersion: 2 } }
    gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:40,64,0$/)
  })

  it('(mnx) skips logs within a gave-up spot', () => {
    // Acceptance: gave-up at X -> no target within R of X.
    const bot = mockBot({
      spots: [pos(12, 64, 0), pos(2, 64, 0)],
      names: { '12,64,0': 'oak_log', '2,64,0': 'birch_log' },
    })
    const ctx = freshCtx()
    danger.mark(ctx, { x: 2, y: 64, z: 0 })
    gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:12,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('drq a trap denial stays in skip, not the sticky set (stance may change)', () => {
    const bot = mockBot({
      spots: [pos(1, 63, 0)],
      // A tree (its column reads on up into leaves) beside a walled stance.
      names: { '1,63,0': 'oak_log', '0,64,-1': 'dirt', '-1,64,0': 'dirt', '0,64,1': 'dirt' },
    })
    const ctx = freshCtx()
    const lines = []
    const orig = console.log
    console.log = (l) => lines.push(String(l))
    try {
      for (let i = 0; i < 6 && !(ctx.gather && ctx.gather.skip && ctx.gather.skip.size > 0); i++) {
        gather(bot, ctx, null, {})
      }
    } finally { console.log = orig }
    assert.ok(lines.some((l) => l.startsWith('selftrap:')), 'denied by the trap rule')
    assert.ok(ctx.gather.skip.has('1,63,0'), 'trap target skipped')
    assert.ok(!ctx.gather.gskip || !ctx.gather.gskip.has('1,63,0'), 'stance denial not sticky')
  })

  it('drq a denied owner log is not re-walked after the next chopped log', () => {
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(8, 64, 0)],
      names: { '2,64,0': 'oak_log', '8,64,0': 'oak_log', '8,65,0': 'oak_log', '9,65,0': 'oak_leaves' },
      bare: true,
    })
    const ctx = freshCtx()
    for (let i = 0; i < 6 && !(ctx.gather && ctx.gather.gskip && ctx.gather.gskip.has('2,64,0')); i++) {
      gather(bot, ctx, null, {})
    }
    assert.ok(ctx.gather.gskip.has('2,64,0'), 'owner log denied')
    // A tree log landed elsewhere: the drop-landed clear wipes skip, the
    // next find must still not re-pick the denied owner log.
    ctx.gather.skip.clear()
    ctx.gather.pos = null
    bot._items = [{ name: 'oak_log', count: 1 }]
    gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:8,64,0$/, 'guard denial survives the clear')
  })

  it('(mnx) remembered logs within a gave-up spot are skipped', () => {
    const bot = mockBot({ spots: [], names: {} })
    const ctx = freshCtx()
    resources.noteSpots(ctx, [{ x: 2, y: 64, z: 0, name: 'oak_log' }, { x: 30, y: 64, z: 0, name: 'oak_log' }])
    danger.mark(ctx, { x: 2, y: 64, z: 0 })
    gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:30,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('(mnx) far-search hits within a gave-up spot are refused', () => {
    // Stone at the probe points so the loaded-radius edge reaches ring 70.
    const bot = mockBot({ spots: [pos(60, 64, 0)], names: { '60,64,0': 'oak_log', '48,64,0': 'stone', '96,64,0': 'stone' } })
    const rawFind = bot.findBlocks.bind(bot)
    bot.findBlocks = (opts) => (opts && opts.point ? rawFind(opts) : []) // sync empty, far sees it
    const ctx = freshCtx()
    danger.mark(ctx, { x: 60, y: 64, z: 0 })
    gather(bot, ctx, null, {}) // sync + memory empty -> far search starts
    assert.equal(ctx.gather.phase, 'searchfar')
    gather(bot, ctx, null, {}) // search completes, banned hit refused
    assert.equal(bot.calls.setGoal, 0)
    assert.match(ctx.stepStatus, /^failed:/)
  })

  it('(a) finds the nearest log and issues a working GoalNear', () => {
    const bot = mockBot({
      spots: [pos(8, 64, 0), pos(2, 64, 0)],
      names: { '8,64,0': 'oak_log', '2,64,0': 'birch_log' },
    })
    const ctx = freshCtx()
    gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.goals[0].constructor.name, 'GoalNear')
    // Regression: GoalBreakBlock.isEnd throws in pathfinder 2.4.5 and would
    // crash-loop the process on the first executor tick. The issued goal
    // must answer isEnd on a plain node without throwing.
    assert.equal(typeof bot.calls.goals[0].isEnd({ x: 0, y: 64, z: 0 }), 'boolean')
    assert.match(ctx.lastGoalKey, /^gather:2,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('(b) digs exactly once while the dig is in flight', async () => {
    let release = null
    const names = { '2,64,0': 'oak_log', '2,65,0': 'oak_log', '3,65,0': 'oak_leaves' }
    const bot = mockBot({
      spots: [pos(2, 64, 0)],
      names,
    })
    bot.dig = () => new Promise((resolve) => { release = resolve; bot.digCalls++ })
    const ctx = freshCtx()
    gather(bot, ctx, null, {}) // search + GoalBreakBlock
    assert.equal(bot.digCalls, 0)
    bot._moving = false // executor arrived
    gather(bot, ctx, null, {}) // -> dig phase, dig starts
    assert.equal(bot.digCalls, 1)
    gather(bot, ctx, null, {}) // still in flight: no second dig
    gather(bot, ctx, null, {})
    assert.equal(bot.digCalls, 1) // fails if dig runs every tick
    names['2,64,0'] = 'air'
    release()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(ctx.gather.phase, 'pickup')
  })

  it('(c) after cutting a ground-level log walks to its supported collection spot', async () => {
    const names = { '2,62,0': 'dirt', '2,63,0': 'oak_log', '2,64,0': 'oak_log',
      '2,65,1': 'oak_leaves', '3,63,0': 'dirt', '3,64,0': 'air', '3,65,0': 'air' }
    const bot = mockBot({
      spots: [pos(2, 64, 0)],
      names, bare: true,
    })
    bot.dig = async () => {
      bot.digCalls++
      names['2,64,0'] = 'air'
      bot.entities = { log: { position: pos(3.5, 64.1, 0.5), onGround: true,
        getDroppedItem: () => ({ name: 'oak_log' }) } }
    }
    const ctx = freshCtx()
    gather(bot, ctx, null, {})
    gather(bot, ctx, null, {}) // dig starts (mock dig resolves at once)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(ctx.gather.phase, 'pickup')
    const n = bot.calls.setGoal
    gather(bot, ctx, null, {}) // pickup goal
    assert.equal(bot.calls.setGoal, n + 1)
    assert.equal(bot.calls.goals[bot.calls.goals.length - 1].constructor.name, 'GoalBlock')
    assert.equal(bot.pathfinder.goal.x, 3)
    assert.equal(bot.pathfinder.goal.y, 64)
  })

  for (const [species, height] of [['oak', 2], ['birch', 5]]) {
    it(`collects a fallen ${species} log from +${height} and cuts the next natural trunk cell`, async t => {
      const { movementsFor } = require('../src/body')
      const priorBody = process.env.BOT_BODY
      process.env.BOT_BODY = 'baritone'
      t.after(() => { if (priorBody === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = priorBody })
      const y = 64 + height
      const name = `${species}_log`
      const names = { '0,63,0': 'dirt', '0,64,0': 'air', '0,65,0': 'air',
        '1,63,0': 'grass_block', '1,64,0': 'air', '1,65,0': 'air',
        [`0,${y - 1},0`]: 'air', [`0,${y},0`]: name, [`0,${y + 1},0`]: name,
        [`0,${y + 2},0`]: `${species}_leaves` }
      const axe = { name: 'stone_axe', count: 1 }
      const bot = mockBot({ spots: [pos(0, y, 0), pos(0, y + 1, 0)], names, bare: true, items: [axe] })
      bot.entity.position = pos(0.5, 64, 0.5)
      bot.entity.onGround = true
      bot.heldItem = axe
      bot.inventory.emptySlotCount = () => 36 - bot._items.length
      bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
      const item = { position: pos(0.5, y, 0.5), onGround: false,
        getDroppedItem: () => ({ name: `minecraft:${name}` }) }
      bot.dig = async block => {
        bot.digCalls++
        names[`0,${block.position.y},0`] = 'air'
        bot.entities = { log: item }
      }
      const ctx = freshCtx()
      gather(bot, ctx)
      gather(bot, ctx)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(bot.digCalls, 1)
      assert.equal(ctx.gather.phase, 'pickup')
      gather(bot, ctx)
      assert.equal(bot.pathfinder.goal, null)
      item.position = pos(1.5, 64.1, 0.5)
      item.onGround = true
      gather(bot, ctx)
      assert.ok(bot.pathfinder.goal.isEnd({ x: 1, y: 64, z: 0 }))
      assert.equal(bot.pathfinder.movements.canDig, false)
      assert.equal(bot.pathfinder.movements.allow1by1towers, false)
      movementsFor('work', bot, ctx)
      assert.equal(bot.pathfinder.movements.strictNoBreak, true)
      bot.entity.position = pos(1.5, 64, 0.5)
      bot._items.push({ name, count: 1 })
      bot.entities = {}
      gather(bot, ctx)
      assert.equal(bot.pathfinder.goal, null)
      assert.equal(ctx.gather.phase, 'walk')
      gather(bot, ctx)
      gather(bot, ctx)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(bot.digCalls, 2)
      assert.equal(names[`0,${y + 1},0`], 'air')
    })
  }

  it('does not send a pickup walk when an overhead drop is missing or already collected', async t => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    for (const picked of [false, true]) {
      const names = { '0,65,0': 'air', '0,66,0': 'oak_log', '0,67,0': 'oak_leaves' }
      const bot = mockBot({ spots: [pos(0, 66, 0)], names, bare: true })
      bot.dig = async () => { names['0,66,0'] = 'air'; if (picked) bot._items.push({ name: 'oak_log', count: 1 }) }
      const ctx = freshCtx()
      gather(bot, ctx)
      gather(bot, ctx)
      await new Promise(resolve => setImmediate(resolve))
      gather(bot, ctx)
      assert.equal(bot.pathfinder.goal, null)
      assert.equal(ctx.gather.phase, picked ? 'walk' : 'pickup')
      now += 6000
      if (!picked) gather(bot, ctx)
      assert.equal(ctx.gather.phase, 'walk')
      assert.ok(!bot.calls.goals.some(goal => goal?.constructor.name === 'GoalBlock'))
    }
  })

  it('moves past an unreachable high crown after collecting a lower log', async () => {
    const names = { '0,65,0': 'air', '0,66,0': 'oak_log', '0,67,0': 'oak_leaves',
      '4,72,0': 'birch_log', '4,73,0': 'birch_log', '4,74,0': 'birch_leaves' }
    const bot = mockBot({ spots: [pos(0, 66, 0), pos(4, 72, 0), pos(4, 73, 0)], names, bare: true })
    bot.canDigBlock = block => block.position.y - bot.entity.position.y <= 6
    bot.dig = async () => {
      bot.digCalls++
      names['0,66,0'] = 'air'
      bot._items.push({ name: 'oak_log', count: 1 })
    }
    const ctx = freshCtx()
    gather(bot, ctx)
    gather(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    gather(bot, ctx)
    gather(bot, ctx)
    assert.match(ctx.lastGoalKey, /^gather:4,72,0$/)
    ctx.lastPathStatus = 'noPath'
    gather(bot, ctx)
    assert.equal(bot.digCalls, 1)
    assert.equal(ctx.gather.pos, null)
    assert.ok(ctx.gather.skip.has('4,72,0'))
    assert.equal(names['4,72,0'], 'birch_log')
    assert.equal(names['4,73,0'], 'birch_log')
  })

  it('neither a refused cut nor a stopped cut creates a pickup goal', async () => {
    const { nextStepGen } = require('../src/step')
    for (const stopped of [false, true]) {
      const names = { '0,65,0': 'air', '0,66,0': 'oak_log', '0,67,0': 'oak_leaves' }
      const bot = mockBot({ spots: [pos(0, 66, 0)], names, bare: true })
      const ctx = freshCtx()
      let release
      bot.dig = stopped ? () => new Promise(resolve => { release = resolve }) :
        async () => { throw new Error('refused') }
      gather(bot, ctx)
      gather(bot, ctx)
      if (stopped) {
        ctx.paused = true
        nextStepGen(ctx)
        const orderGoal = { owner: 'new order' }
        bot.pathfinder.setGoal(orderGoal)
        names['0,66,0'] = 'air'
        release()
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(bot.pathfinder.goal, orderGoal)
      } else {
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(names['0,66,0'], 'oak_log')
        assert.equal(bot.pathfinder.goal, null)
      }
      assert.equal(ctx.gather.phase, 'walk')
      assert.equal(ctx.gather.pickup, null)
      assert.ok(!bot.calls.goals.some(goal => goal?.constructor.name === 'GoalBlock'))
    }
  })

  it('does not replant or collect a stump cleared by a peer during our refused dig', async () => {
    const names = { '2,63,0': 'dirt', '2,64,0': 'oak_log', '2,65,0': 'oak_log', '2,66,0': 'oak_leaves' }
    const bot = mockBot({ spots: [pos(2, 64, 0)], names, bare: true, items: [{ name: 'oak_sapling', count: 1 }] })
    bot.time = { timeOfDay: 6000 }
    let equipCalls = 0, plantCalls = 0
    bot.equip = async () => { equipCalls++ }
    bot.placeBlock = async () => { plantCalls++ }
    bot.dig = async () => {
      names['2,64,0'] = names['2,65,0'] = 'air'
      throw new Error('peer got there first')
    }
    const ctx = freshCtx()
    gather(bot, ctx)
    gather(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(ctx.gather.felled, 0)
    assert.equal(ctx.gather.replanted, 0)
    assert.equal(equipCalls, 0)
    assert.equal(plantCalls, 0)
    assert.equal(ctx.gather.phase, 'walk')
    assert.equal(ctx.gather.pickup, null)
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(names['2,64,0'], 'air')
  })

  it('uses the work lease to collect beside a planted stump and releases it after collection', async t => {
    const { createTicker } = require('../src/index')
    const { stubBrain } = require('../src/brain')
    const { Vec3 } = require('vec3')
    const previousBody = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (previousBody === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = previousBody })
    const warnings = t.mock.method(console, 'warn', () => {})
    const names = { '0,63,0': 'dirt', '0,64,0': 'air', '0,65,0': 'air',
      '1,63,0': 'dirt', '1,64,0': 'air', '1,65,0': 'air', '2,63,0': 'dirt',
      '2,64,0': 'oak_log', '2,65,0': 'oak_log', '2,66,0': 'oak_leaves' }
    const axe = { name: 'stone_axe', count: 1 }
    const bot = mockBot({ spots: [pos(2, 64, 0)], names, items: [axe, { name: 'oak_sapling', count: 1 }], bare: true })
    Object.assign(bot, { username: 'testworker', game: { dimension: 'overworld' }, time: { timeOfDay: 6000, day: 1 }, health: 20, food: 20,
      players: { Owner: { username: 'Owner', entity: { position: new Vec3(0.5, 64, 0.5) } } }, heldItem: axe,
      on() {}, once() {}, clearControlStates() {}, setControlState() {}, world: { getBlock: p => bot.blockAt(p) } })
    Object.assign(bot.entity, { position: new Vec3(0.5, 64, 0.5), onGround: true })
    bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
    bot.pathfinder.stop = () => bot.pathfinder.setGoal(null)
    bot.inventory.emptySlotCount = () => 36 - bot._items.length
    bot.equip = async item => { bot.heldItem = item }
    bot.placeBlock = async (soil, face) => {
      names[[soil.position.x + face.x, soil.position.y + face.y, soil.position.z + face.z].join(',')] = bot.heldItem.name
      bot._items = bot._items.filter(item => item !== bot.heldItem)
    }
    bot.dig = async () => {
      names['2,64,0'] = names['2,65,0'] = 'air'
      bot.entities = { log: { position: new Vec3(2.5, 64.1, 0.5), onGround: true,
        getDroppedItem: () => ({ name: 'oak_log' }) } }
    }
    const ticker = createTicker({ bot, brain: stubBrain, autonomous: true })
    t.after(() => ticker.destroy())
    ticker.work()
    const ctx = bot._tickerCtx
    Object.assign(ctx, { adoptDone: true, step: 'gather', stepStatus: 'running', movements: bot.pathfinder.movements })
    const tick = async () => { await ticker.tick(); await new Promise(resolve => setImmediate(resolve)) }
    for (let i = 0; i < 15 && !ctx.gather?.pickup?.goal; i++) await tick()
    assert.equal(names['2,64,0'], 'oak_sapling')
    assert.ok(bot.pathfinder.goal?.isEnd({ x: 1, y: 64, z: 0 }))
    assert.equal(bot.pathfinder.movements.strictNoBreak, true)
    bot.entity.position = new Vec3(1.5, 64, 0.5)
    bot._items.push({ name: 'oak_log', count: 1 })
    bot.entities = {}
    await tick()
    await tick()
    assert.equal(ctx.gather.pickup, null)
    assert.equal(bot.pathfinder.movements.strictNoBreak, false)
    assert.equal(names['2,64,0'], 'oak_sapling')
    assert.ok(!warnings.mock.calls.some(call => String(call.arguments[0]).includes('body lease violation')))
  })

  it('(d) done at NEED_LOGS with one chat line', () => {
    const bot = mockBot({ items: [{ name: 'oak_log', count: NEED_LOGS }] })
    const ctx = freshCtx()
    gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(bot.lines, [`got ${NEED_LOGS} logs`])
    gather(bot, ctx, null, {})
    assert.deepEqual(bot.lines, [`got ${NEED_LOGS} logs`]) // stays done, chats once
  })

  it('(atl.5) empty 48 with a remembered log at 90: walks to memory, not final', () => {
    // Session 2026-09-24: trees past 48 read as 'no trees within 48 blocks'.
    // A resources-memory log must become the next target before any final.
    const bot = mockBot({ spots: [], names: { '90,64,0': 'oak_log' } })
    const ctx = freshCtx()
    ctx.resources = { items: new Map([['90,64,0', { x: 90, y: 64, z: 0, name: 'oak_log', at: 1 }]]) }
    gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'running')
    assert.match(ctx.lastGoalKey, /^gather:90,64,0$/)
    assert.ok(!bot.lines.some((l) => l.includes('48 blocks')), `lines: ${bot.lines}`)
  })

  it('(atl.5) empty 48 and empty memory with a log at 100 in loaded chunks: far search walks there', () => {
    // No memory: the amb staged search (96 shell) must find it before final.
    const bot = mockBot({
      spots: [pos(100, 64, 0)],
      names: { '48,64,0': 'stone', '96,64,0': 'stone', '100,64,0': 'oak_log' },
    })
    const rawFind = bot.findBlocks.bind(bot)
    bot.findBlocks = (opts) => {
      const origin = opts.point || bot.entity.position
      const maxD = typeof opts.maxDistance === 'number' ? opts.maxDistance : Infinity
      return rawFind(opts).filter((q) => Math.hypot(q.x - origin.x, q.y - origin.y, q.z - origin.z) <= maxD)
    }
    const ctx = freshCtx()
    for (let i = 0; i < 10 && !/^gather:100,64,0$/.test(ctx.lastGoalKey); i++) gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:100,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('(atl.5) a stale memory point is skipped once, search still ends in final', () => {
    // The remembered log is already gone (loaded chunk reads air): re-taking
    // it forever would hang the step — it must join skip and the search must
    // conclude.
    const bot = mockBot({ spots: [], names: { '90,64,0': 'air' } })
    const ctx = freshCtx()
    ctx.resources = { items: new Map([['90,64,0', { x: 90, y: 64, z: 0, name: 'oak_log', at: 1 }]]) }
    for (let i = 0; i < 10; i++) gather(bot, ctx, null, {})
    assert.ok(ctx.gather.skip.has('90,64,0'), `skip: ${[...ctx.gather.skip]}`)
    assert.equal(ctx.stepStatus, 'failed:no-trees')
  })

  it('(atl.5) a remembered log in an unloaded chunk keeps the walk, never skip', () => {
    // Memory's value is trees past view: blockAt null means unloaded, not
    // chopped. The bot must hold the goal and stay running, not skip+final.
    const bot = mockBot({ spots: [], names: { '90,64,0': 'oak_log' } })
    bot.blockAt = () => null // nothing loaded, not even the memory point
    bot.canDigBlock = (b) => !!b // like the real one: nothing diggable unloaded
    const ctx = freshCtx()
    ctx.resources = { items: new Map([['90,64,0', { x: 90, y: 64, z: 0, name: 'oak_log', at: 1 }]]) }
    for (let i = 0; i < 5; i++) gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:90,64,0$/)
    assert.ok(!ctx.gather.skip.has('90,64,0'), `skip: ${[...ctx.gather.skip]}`)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('(atl.5) a skipped memory trunk does not hide a farther remembered log', () => {
    // Bead case: trunk at 40 stalled and skipped, memory holds it plus a
    // log at 200 — the walk must go to 200, not to far search or final.
    const bot = mockBot({
      spots: [pos(40, 64, 0)],
      names: { '40,64,0': 'oak_log' },
    })
    bot._moving = true
    const ctx = freshCtx()
    ctx.resources = { items: new Map([
      ['40,64,0', { x: 40, y: 64, z: 0, name: 'oak_log', at: 1 }],
      ['200,64,0', { x: 200, y: 64, z: 0, name: 'oak_log', at: 2 }],
    ]) }
    for (let i = 0; i < 20 && !/^gather:200,64,0$/.test(ctx.lastGoalKey); i++) gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:200,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('(atl.5) one strike per tree: a stalled acacia crown is skipped whole', () => {
    // Session case: 3 strikes burned on ONE acacia (diagonal branches, 3
    // x,z-columns). A stall must skip the whole crown (~3 blocks), so the
    // next strike is a different tree at 20, not a final.
    const bot = mockBot({
      spots: [pos(10, 64, 0), pos(12, 64, 2), pos(11, 64, 2), pos(20, 64, 0)],
      names: {
        '10,64,0': 'oak_log', '12,64,2': 'oak_log', '11,64,2': 'oak_log',
        '20,64,0': 'birch_log',
      },
    })
    bot._moving = true // wedged executor: every trunk stalls
    const ctx = freshCtx()
    for (let i = 0; i < 20 && !/^gather:20,64,0$/.test(ctx.lastGoalKey); i++) gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:20,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.gather.streak, 1, 'one strike for the whole crown')
  })

  it('(atl.5) a skipped trunk at 40 does not hide a reachable log at 100', () => {
    // The bead's own case: in-48 trees unreachable, a far tree reachable.
    // The staged search must exclude skipped/in-48 hits, not end on them.
    const bot = mockBot({
      spots: [pos(40, 64, 0), pos(100, 64, 0)],
      names: {
        '40,64,0': 'oak_log', '41,64,0': 'air',
        '48,64,0': 'stone', '96,64,0': 'stone', '100,64,0': 'oak_log',
      },
    })
    bot._moving = true // wedged executor: the 40-trunk stalls and is skipped
    const rawFind = bot.findBlocks.bind(bot)
    bot.findBlocks = (opts) => {
      const origin = opts.point || bot.entity.position
      const maxD = typeof opts.maxDistance === 'number' ? opts.maxDistance : Infinity
      return rawFind(opts).filter((q) => Math.hypot(q.x - origin.x, q.y - origin.y, q.z - origin.z) <= maxD)
    }
    const ctx = freshCtx()
    for (let i = 0; i < 30 && !/^gather:100,64,0$/.test(ctx.lastGoalKey); i++) gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:100,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
    // The 100-log stalls too (wedged body): the next far search excludes
    // both struck hits, finds nothing, and the final stays unreachable —
    // walked-and-struck trunks (vmzq.65), not no-trees.
    for (let i = 0; i < 40 && !String(ctx.stepStatus).startsWith('failed'); i++) gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'failed:unreachable')
    assert.equal(bot.lines.at(-1), 'wood: 0/14 logs, 2 blocked trees')
  })

  it('(e) no trees: failed:no-trees with one chat line', () => {
    const bot = mockBot({ spots: [] })
    const ctx = freshCtx()
    gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'failed:no-trees')
    assert.deepEqual(bot.lines, ['no trees within 48 blocks'])
    gather(bot, ctx, null, {})
    gather(bot, ctx, null, {})
    assert.deepEqual(bot.lines, ['no trees within 48 blocks']) // once, not per tick
  })

  it('(vmzq.65) banned sync logs plus empty shells end failed:no-trees, never walked', () => {
    // The prod shape: the 48-shell sees only gave-up logs, the staged
    // shells find nothing walkable, and the bot never approaches a trunk —
    // failed:no-trees (not unreachable) with the stranded record set.
    const bot = mockBot({
      spots: [pos(40, 64, 0)],
      names: { '40,64,0': 'oak_log', '96,64,0': 'stone' }, // stone: loaded probe, the search starts
    })
    const rawFind = bot.findBlocks.bind(bot)
    bot.findBlocks = (opts) => {
      const origin = opts.point || bot.entity.position
      const maxD = typeof opts.maxDistance === 'number' ? opts.maxDistance : Infinity
      return rawFind(opts).filter((q) => Math.hypot(q.x - origin.x, q.y - origin.y, q.z - origin.z) <= maxD)
    }
    const ctx = freshCtx()
    danger.mark(ctx, { x: 40, y: 64, z: 0 })
    for (let i = 0; i < 120 && !(ctx.gather && ctx.gather.final); i++) gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'failed:no-trees')
    assert.equal(ctx.gather.farEmpty, true)
    assert.equal(ctx.gather.streak, 0)
    assert.equal(bot.calls.setGoal, 0, 'nothing walked to')
    // (vmzq.66) only the 96 probe reads loaded, so only ring 70 ran — the
    // line names the 96 actually searched, not 48, and the banned near log.
    assert.deepEqual(bot.lines, ['no trees within 96 of here (1 near one unusable)'])
    assert.equal(ctx.gather.farRadius, 96, 'the narration echoes this radius')
  })

  it('(vmzq.66) empty 48 and empty 96/160 shells chat the searched radius, not 48', () => {
    const bot = mockBot({
      spots: [],
      names: { '48,64,0': 'stone', '96,64,0': 'stone', '128,64,0': 'stone', '160,64,0': 'stone' },
    })
    const ctx = freshCtx()
    for (let i = 0; i < 120 && !(ctx.gather && ctx.gather.final); i++) gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'failed:no-trees')
    assert.deepEqual(bot.lines, ['no trees within 160 of here'])
    assert.equal(ctx.gather.farRadius, 160, 'the narration echoes this radius')
  })

  it('(vmzq.66) unusable near trees are counted in the give-up line', () => {
    const bot = mockBot({
      spots: [pos(40, 64, 0), pos(30, 64, 5)],
      names: {
        '40,64,0': 'oak_log', '30,64,5': 'birch_log',
        '48,64,0': 'stone', '96,64,0': 'stone', '128,64,0': 'stone', '160,64,0': 'stone',
      },
    })
    const ctx = freshCtx()
    danger.mark(ctx, { x: 40, y: 64, z: 0 })
    danger.mark(ctx, { x: 30, y: 64, z: 5 })
    for (let i = 0; i < 120 && !(ctx.gather && ctx.gather.final); i++) gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'failed:no-trees')
    assert.deepEqual(bot.lines, ['no trees within 160 of here (2 near ones unusable)'])
  })

  it('(vmzq.66) the stranded record clears when the log count moves, even with no final', () => {
    // Post-relocation shape (gyw release): final cleared, leash kept —
    // wood landing at the new ground must drop it (codex P2).
    const bot = mockBot({ spots: [pos(10, 64, 0)], names: { '10,64,0': 'oak_log' } })
    bot._items = [{ name: 'oak_log', count: 2 }]
    const ctx = freshCtx()
    ctx.gather = { pos: null, name: 'log', phase: 'walk', skip: new Set(), gskip: new Set(), streak: 0, final: null, atLogs: -1, farEmpty: true, farEmptyAt: 0, failPos: null, seenLogs: 0, lastProgressAt: Date.now() }
    gather(bot, ctx, null, {})
    assert.equal(ctx.gather.farEmpty, false)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('(vmzq.66) the stranded record holds while the log count holds', () => {
    // The same shape with no new wood: the retry keeps the lifted leash.
    const bot = mockBot({ spots: [pos(10, 64, 0)], names: { '10,64,0': 'oak_log' } })
    const ctx = freshCtx()
    ctx.gather = { pos: null, name: 'log', phase: 'walk', skip: new Set(), gskip: new Set(), streak: 0, final: null, atLogs: -1, farEmpty: true, farEmptyAt: 0, failPos: null, seenLogs: 0, lastProgressAt: Date.now() }
    gather(bot, ctx, null, {})
    assert.equal(ctx.gather.farEmpty, true)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('(f) no displacement for N ticks: tree skipped, next tree searched', () => {
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(6, 64, 0)],
      names: { '2,64,0': 'oak_log', '6,64,0': 'birch_log' },
    })
    bot._moving = true // wedged executor: claims moving, body static
    const ctx = freshCtx()
    gather(bot, ctx, null, {}) // goal on tree 1
    for (let i = 0; i < 10; i++) gather(bot, ctx, null, {})
    assert.ok(ctx.gather.skip.has('2,64,0'))
    assert.equal(ctx.stepStatus, 'running')
    const n = bot.calls.setGoal
    gather(bot, ctx, null, {}) // new search skips tree 1
    assert.equal(bot.calls.setGoal, n + 1)
    assert.match(ctx.lastGoalKey, /^gather:6,64,0$/)
  })

  it('one stalled trunk spends one strike: mates skipped together', () => {
    const names = {
      '2,64,0': 'oak_log', '2,65,0': 'oak_log', '2,66,0': 'oak_log',
      '8,64,0': 'birch_log',
    }
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(2, 65, 0), pos(2, 66, 0), pos(8, 64, 0)],
      names,
    })
    bot._moving = true // wedged: body static
    const ctx = freshCtx()
    gather(bot, ctx, null, {}) // goal on the trunk base
    assert.match(ctx.lastGoalKey, /^gather:2,64,0$/)
    for (let i = 0; i < 10; i++) gather(bot, ctx, null, {})
    assert.deepEqual([...ctx.gather.skip].sort(), ['2,64,0', '2,65,0', '2,66,0'])
    assert.equal(ctx.gather.streak, 1)
    assert.equal(ctx.stepStatus, 'running')
    gather(bot, ctx, null, {}) // next search moves to the second tree
    assert.match(ctx.lastGoalKey, /^gather:8,64,0$/)
  })

  it('three skipped trees with no alternatives: failed:unreachable, chat once', () => {
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(6, 64, 0), pos(9, 64, 0)],
      names: { '2,64,0': 'oak_log', '6,64,0': 'oak_log', '9,64,0': 'oak_log' },
    })
    bot._moving = true
    const ctx = freshCtx()
    for (let i = 0; i < 40; i++) gather(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'failed:unreachable')
    assert.deepEqual(bot.lines, ['wood: 0/14 logs, 3 blocked trees'])
  })

  it('tries another tree after the first three blocked trees', () => {
    const spots = [2, 6, 9, 15].map((x) => pos(x, 64, 0))
    const names = Object.fromEntries(spots.map((p) => [`${p.x},64,0`, 'oak_log']))
    const bot = mockBot({ spots, names })
    bot._moving = true
    const ctx = freshCtx()
    for (let i = 0; i < 40 && ctx.lastGoalKey !== 'gather:15,64,0'; i++) gather(bot, ctx, null, {})
    assert.equal(ctx.lastGoalKey, 'gather:15,64,0')
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.gather.streak, 3)
    assert.deepEqual(bot.lines, [])
  })

  it('a vanished block (chopped by someone else) triggers a new search', () => {
    const names = { '2,64,0': 'oak_log', '6,64,0': 'birch_log' }
    const bot = mockBot({ spots: [pos(2, 64, 0), pos(6, 64, 0)], names })
    const ctx = freshCtx()
    gather(bot, ctx, null, {}) // goal on tree 1
    assert.match(ctx.lastGoalKey, /^gather:2,64,0$/)
    names['2,64,0'] = 'air' // someone else chopped it: reads back as air
    bot._moving = false
    gather(bot, ctx, null, {}) // block gone -> forget it
    gather(bot, ctx, null, {}) // search again
    assert.match(ctx.lastGoalKey, /^gather:6,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('progress timer spans the whole step, not each target', () => {
    const bot = mockBot({
      spots: [pos(2, 64, 0)],
      names: { '2,64,0': 'oak_log', '2,65,0': 'oak_log', '3,65,0': 'oak_leaves' },
      items: [{ name: 'oak_log', count: 1 }],
    })
    const ctx = freshCtx()
    // Step started 20 s ago: the first search tick already reports progress.
    ctx.gather = { pos: null, name: 'log', phase: 'walk', skip: new Set(), streak: 0, final: null, atLogs: -1, lastProgressAt: Date.now() - 20000 }
    gather(bot, ctx, null, {})
    assert.deepEqual(bot.lines, ['chopping oak_log 1/14'])
    gather(bot, ctx, null, {})
    assert.deepEqual(bot.lines, ['chopping oak_log 1/14']) // timer restarted: silent again
  })

  it('tower jumps in place do not count as displacement', () => {
    // yvi: the executor pillars (y 64<->65.2, x/z fixed). The old 3D hypot
    // saw dy ~1.2 > MOVE_TOLERANCE every tick, so stalls never reached
    // STALL_TICKS and one tree burned ~4.5 min instead of ~10 s.
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(6, 64, 0)],
      names: { '2,64,0': 'oak_log', '6,64,0': 'birch_log' },
    })
    bot._moving = true // wedged executor: claims moving, body jumping in place
    bot.entity.position = pos(0, 64, 5)
    const ctx = freshCtx()
    gather(bot, ctx, null, {}) // goal on tree 1
    for (let i = 1; i <= 11; i++) {
      bot.entity.position = pos(0, i % 2 ? 65.2 : 64, 5)
      bot.entity.onGround = !(i % 2)
      gather(bot, ctx, null, {})
    }
    assert.ok(ctx.gather.skip.has('2,64,0'), 'jump in place = standing still')
  })

  it('a grounded climb to a new level counts as progress', () => {
    // Genuine pillaring (x/z fixed, standing one block higher each tick)
    // must not burn stalls: only jumps in place are standing still.
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(6, 64, 0)],
      names: { '2,64,0': 'oak_log', '6,64,0': 'birch_log' },
    })
    bot._moving = true
    bot.entity.position = pos(0, 64, 5)
    const ctx = freshCtx()
    gather(bot, ctx, null, {}) // goal on tree 1
    for (let i = 0; i <= 10; i++) {
      bot.entity.position = pos(0, 64 + i, 5)
      bot.entity.onGround = true
      gather(bot, ctx, null, {})
    }
    assert.ok(!ctx.gather.skip.has('2,64,0'), 'climbing is progress, not a stall')
  })

  it('setPathReset counts consecutive place_error, breaks on other reasons', () => {
    const { createTicker } = require('../src/index')
    const bot = mockBot({})
    const ticker = createTicker({
      bot,
      brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) },
      tickMs: 10,
      idleTickMs: 10,
    })
    ticker.setPathReset('place_error')
    ticker.setPathReset('place_error')
    assert.equal(bot._tickerCtx.placeErrors, 2)
    ticker.setPathReset('stuck') // any other reason breaks the streak
    assert.equal(bot._tickerCtx.placeErrors, 0)
    assert.equal(bot._tickerCtx.stuckResets, 1)
  })

  it('place_error loop with tower jumps: columns skipped, then failed with goal cleared', () => {
    // yvi acceptance: upper-log columns, path_reset place_error every tick,
    // body jumping in place. Columns must skip fast and the dead goal must go.
    const names = {}
    const spots = []
    for (const cx of [2, 6, 9]) {
      for (const cy of [64, 65]) {
        names[`${cx},${cy},0`] = 'oak_log'
        spots.push(pos(cx, cy, 0))
      }
    }
    const bot = mockBot({ spots, names })
    bot._moving = true
    const { createTicker } = require('../src/index')
    const ticker = createTicker({
      bot,
      brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) },
      tickMs: 10,
      idleTickMs: 10,
    })
    const ctx = bot._tickerCtx
    let ticks = 0
    const tick = () => {
      bot.entity.position = pos(0, ticks % 2 ? 65.2 : 64, 5)
      bot.entity.onGround = !(ticks % 2)
      ticks++
      ticker.setPathReset('place_error') // what the ticker does on path_reset
      gather(bot, ctx, null, {})
    }
    for (let i = 0; i < 4; i++) tick()
    assert.ok(ctx.gather.skip.has('2,64,0') && ctx.gather.skip.has('2,65,0'),
      'place_error streak skips the column before STALL_TICKS')
    for (let i = 0; i < 8; i++) tick()
    assert.ok(ctx.gather.skip.has('2,64,0') && ctx.gather.skip.has('2,65,0'),
      'first column skipped within STALL_TICKS+2 despite jumps')
    for (let i = 0; i < 24; i++) tick()
    assert.equal(ctx.stepStatus, 'failed:unreachable')
    assert.deepEqual(bot.lines, ['wood: 0/14 logs, 3 blocked trees'])
    assert.equal(bot.pathfinder.goal, null)
    const n = bot.calls.setGoal
    for (let i = 0; i < 5; i++) tick()
    assert.equal(bot.calls.setGoal, n, 'no setGoal past final')
    assert.equal(bot.pathfinder.goal, null)
  })

  it('tick-level yvi: place_error streaks skip columns, no backstop hijack, fact at final', async () => {
    // M1 regression: the ticker place_error backstop must not preempt
    // gather's own column skip (endless ask-episodes on one trunk). Drives
    // real ticker.tick() in work mode: skips happen locally, the stuck fact
    // raises only at the unreachable final, with by=gather (not place_error)
    // — one escape through stuck.request at the give-up (core-1).
    const names = {}
    const spots = []
    for (const cx of [2, 6, 9]) {
      for (const cy of [64, 65]) {
        names[`${cx},${cy},0`] = 'oak_log'
        spots.push(pos(cx, cy, 0))
      }
    }
    const bot = mockBot({ spots, names })
    bot.entities = {}
    bot.username = 'IdkBot'
    bot.players = { Steve: { username: 'Steve' } } // roster online, target unseen
    bot._moving = true
    const { createTicker } = require('../src/index')
    const ticker = createTicker({
      bot,
      brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) },
      tickMs: 10,
      idleTickMs: 10,
    })
    const ctx = bot._tickerCtx
    ctx.work = true // work mode: the goal arbiter dispatches gather
    let ticks = 0
    const tick = async () => {
      bot.entity.position = pos(0, ticks % 2 ? 65.2 : 64, 5)
      bot.entity.onGround = !(ticks % 2)
      ticks++
      ticker.setPathReset('place_error') // what the ticker does on path_reset
      await ticker.tick()
    }
    for (let i = 0; i < 4; i++) await tick()
    assert.ok(ctx.gather && ctx.gather.skip.has('2,64,0') && ctx.gather.skip.has('2,65,0'),
      'place_error streak skips the column through the ticker')
    assert.equal(ctx.stuck, null, 'no backstop episode while gather owns the streak')
    for (let i = 0; i < 32 && ctx.stepStatus !== 'failed:unreachable'; i++) await tick()
    assert.equal(ctx.stepStatus, 'failed:unreachable')
    assert.ok(bot.lines.includes('wood: 0/14 logs, 3 blocked trees'))
    // Asserted on the final tick, not N ticks later: the episode this fact
    // opens ends (gave-up) and clears it, so a later read pins how long the
    // escape takes — not who raised the fact. What matters here is the
    // attribution: by=gather from the give-up request, not the backstop.
    assert.equal(ctx.stuck && ctx.stuck.by, 'gather', 'fact requested at the final, not by the backstop')
  })

  it('registers in BEHAVIOURS under gather (one line in index.js)', () => {
    const { BEHAVIOURS } = require('../src/index')
    assert.equal(BEHAVIOURS.gather, gather)
  })

  it("'go work' clears a stale gather failure so the step retries", () => {
    const { createTicker } = require('../src/index')
    const bot = mockBot({
      spots: [pos(2, 64, 0)],
      names: { '2,64,0': 'oak_log', '2,65,0': 'oak_log', '3,65,0': 'oak_leaves' },
    })
    const ticker = createTicker({
      bot,
      brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) },
      tickMs: 10,
      idleTickMs: 10,
    })
    bot._tickerCtx.gather = { final: 'failed:no-trees', atLogs: 0 }
    ticker.work() // explicit order retries: stale failure forgotten
    assert.equal(bot._tickerCtx.gather, null)
  })
})

describe('stuck-detector blind spots (idkcraft-68p)', () => {
  it('a fight tick every 3rd call still skips the tree within STALL_TICKS walk ticks', () => {
    // 68p acceptance: motionless body, fight steals the body (flips
    // lastGoalKey) every 3rd tick. Today the stalls reset each time and the
    // tree never skips; with the fix the walk continues across the theft.
    const bot = mockBot({ spots: [pos(10, 64, 0)], names: { '10,64,0': 'oak_log' } })
    bot._moving = true // walking, body stands still
    const { createTicker } = require('../src/index')
    const ticker = createTicker({
      bot,
      brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) },
      tickMs: 10,
      idleTickMs: 10,
    })
    const ctx = bot._tickerCtx
    gather(bot, ctx, null, {}) // issues the walk goal
    let skippedAt = -1
    for (let i = 1; i <= 10; i++) {
      if (i % 3 === 0) ctx.lastGoalKey = 'fight:9' // fight owned this tick
      gather(bot, ctx, null, {})
      if (ctx.gather.skip.has('10,64,0')) { skippedAt = i; break }
    }
    assert.equal(skippedAt, 10)
  })

  it('chopping line repeats only when the count grows', () => {
    const bot = mockBot({
      spots: [pos(2, 64, 0)],
      names: { '2,64,0': 'oak_log', '2,65,0': 'oak_log', '3,65,0': 'oak_leaves' },
      items: [{ name: 'oak_log', count: 1 }],
    })
    const ctx = freshCtx()
    ctx.gather = { pos: null, name: 'log', phase: 'walk', skip: new Set(), streak: 0, final: null, atLogs: -1, lastProgressAt: Date.now() - 20000, progressLogs: -1 }
    gather(bot, ctx, null, {})
    assert.deepEqual(bot.lines, ['chopping oak_log 1/14'])
    ctx.gather.lastProgressAt = Date.now() - 20000 // interval elapsed, same count
    gather(bot, ctx, null, {})
    assert.deepEqual(bot.lines, ['chopping oak_log 1/14']) // no repeat without growth
    bot._items[0].count = 2
    ctx.gather.lastProgressAt = Date.now() - 20000
    gather(bot, ctx, null, {})
    assert.deepEqual(bot.lines, ['chopping oak_log 1/14', 'chopping oak_log 2/14'])
  })
})

describe('gather edges (idkcraft-l71)', () => {
  it('plain positions meter by hypot on the first find', () => {
    const bot = mockBot({
      spots: [{ x: 12, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }],
      names: { '12,64,0': 'oak_log', '3,64,0': 'oak_log' },
    })
    bot.entity.position = { x: 0, y: 64, z: 0 } // no distanceTo: hypot fallback
    const ctx = freshCtx()
    gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:3,64,0$/, 'hypot picks the nearer trunk')
    assert.equal(ctx.stepStatus, 'running')
  })

  it('fresh drops clear stale skips and leave the central latch alone', () => {
    // A recovered-then-chopped trunk proves the world changed: old skips
    // go stale, the streak resets. The release latch is the central
    // detector's (per-tree keys scope it) — gather never touches it.
    const bot = mockBot({ items: [{ name: 'oak_log', count: 5 }] })
    const ctx = freshCtx()
    ctx.gather = {
      pos: { x: 12, y: 64, z: 0 }, name: 'oak_log', phase: 'walk',
      skip: new Set(['9,9,9']), streak: 2, final: null, atLogs: -1,
      seenLogs: 0, lastProgressAt: Date.now(),
    }
    const latch = { by: 'gather', key: 'gather:12,64,0' }
    ctx.recoverLatch = latch
    gather(bot, ctx, null, {})
    assert.equal(ctx.gather.skip.size, 0)
    assert.equal(ctx.gather.streak, 0)
    assert.equal(ctx.recoverLatch, latch)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('missing dig skips the cell and re-finds', () => {
    const bot = mockBot({})
    delete bot.dig
    const ctx = freshCtx()
    ctx.gather = {
      pos: { x: 1, y: 64, z: 0 }, name: 'oak_log', phase: 'dig', block: {},
      skip: new Set(), streak: 0, final: null, atLogs: -1,
      seenLogs: 0, lastProgressAt: Date.now(),
    }
    gather(bot, ctx, null, {})
    assert.ok(ctx.gather.skip.has('1,64,0'))
    assert.equal(ctx.gather.pos, null)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('pickup arrival moves to the next tree', () => {
    const bot = mockBot({})
    const ctx = freshCtx()
    ctx.lastGoalKey = 'gather-pickup:1,64,0'
    ctx.gather = {
      pos: { x: 1, y: 64, z: 0 }, name: 'oak_log', phase: 'pickup',
      skip: new Set(), streak: 0, final: null, atLogs: -1,
      seenLogs: 0, lastProgressAt: Date.now(),
    }
    gather(bot, ctx, null, {})
    assert.equal(ctx.gather.pos, null)
    assert.equal(ctx.gather.phase, 'walk')
    assert.equal(ctx.stepStatus, 'running')
  })
})

describe('gather target selection (idkcraft-m7ke)', () => {
  const quiet = (fn) => {
    const orig = console.log
    console.log = () => {}
    try { return fn() } finally { console.log = orig }
  }

  it('a protected log in range is never walked to: the tree further on wins', () => {
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(8, 64, 0)],
      // 2,64,0: a lone log on the ground (decor / acacia branch) — protected.
      names: { '2,64,0': 'acacia_log', '8,64,0': 'oak_log', '8,65,0': 'oak_log', '9,65,0': 'oak_leaves' },
      registry: { ...LOGREG, acacia_log: 19 },
      bare: true,
    })
    const ctx = freshCtx()
    quiet(() => gather(bot, ctx, null, {}))
    assert.match(ctx.lastGoalKey, /^gather:8,64,0$/, 'first walk goes to the real tree')
    assert.ok(ctx.gather.gskip.has('2,64,0'), 'protected log stays refused')
  })

  function cliffRun(items) {
    // One tree 9 up on a cliff; the body keeps displacing (a partial path),
    // so only the planner verdict can strike it.
    const bot = mockBot({ spots: [pos(20, 73, 0)], names: { '20,73,0': 'oak_log' }, items })
    bot._moving = true
    const ctx = freshCtx()
    let x = 0
    const tick = () => { x += 1; bot.entity.position = pos(x, 64, 0); quiet(() => gather(bot, ctx, null, {})) }
    tick() // issue
    ctx.lastPathStatus = 'timeout' // first planner timeout on the climb
    tick()
    return { bot, ctx, tick }
  }

  it('scaffold 0, tree +9, first path timeout: dropped at once, step fails without an episode', () => {
    const { ctx, tick } = cliffRun([])
    assert.equal(ctx.gather.pos, null, 'struck on the first timeout, not after STALL_TICKS')
    assert.ok(ctx.gather.skip.has('20,73,0'))
    for (let i = 0; i < 4 && ctx.stepStatus === 'running'; i++) tick()
    assert.match(ctx.stepStatus, /^failed:/)
    assert.ok(!ctx.stuck, 'no recover episode requested')
    assert.equal(danger.near(ctx, { x: 4, y: 64, z: 0 }), false, 'no danger mark on open ground')
  })

  it('three cliff trees struck in turn: failed:unreachable through the streak, no episode', () => {
    const spots = [pos(20, 73, 0), pos(20, 73, 10), pos(20, 73, 20)]
    const names = {}
    for (const p of spots) names[`${p.x},${p.y},${p.z}`] = 'oak_log'
    const bot = mockBot({ spots, names })
    bot._moving = true
    const ctx = freshCtx()
    let x = 0
    for (let i = 0; i < 12 && ctx.stepStatus === 'running'; i++) {
      x += 1
      bot.entity.position = pos(x, 64, 0)
      quiet(() => gather(bot, ctx, null, {}))
      ctx.lastPathStatus = 'timeout' // every climb times out
    }
    assert.equal(ctx.stepStatus, 'failed:unreachable')
    assert.equal(ctx.gather.streak, 3, 'reached through the strike streak')
    assert.ok(!ctx.stuck, 'cliff strikes request no recover episode')
  })

  it('one cliff verdict strikes one crown, not the whole cliff (6x7.13 reverts kl19)', () => {
    const spots = [pos(20, 73, 0), pos(20, 73, 10), pos(20, 73, 20)]
    const names = {}
    for (const p of spots) names[`${p.x},${p.y},${p.z}`] = 'oak_log'
    const bot = mockBot({ spots, names })
    bot._moving = true
    const ctx = freshCtx()
    bot.entity.position = pos(1, 64, 0)
    quiet(() => gather(bot, ctx, null, {}))
    ctx.lastPathStatus = 'timeout'
    bot.entity.position = pos(2, 64, 0)
    quiet(() => gather(bot, ctx, null, {}))
    assert.equal(ctx.gather.skip.size, 1, 'one verdict, one crown struck')
    assert.equal(ctx.gather.streak, 1, 'one verdict, one streak')
  })

  it('a far shallow +4 candidate survives a cliff strike (kl19, kept: crown-locality)', () => {
    const spots = [pos(20, 73, 0), pos(40, 68, 30)]
    const names = {}
    for (const p of spots) names[`${p.x},${p.y},${p.z}`] = 'oak_log'
    const bot = mockBot({ spots, names })
    bot._moving = true
    const ctx = freshCtx()
    bot.entity.position = pos(1, 64, 0)
    quiet(() => gather(bot, ctx, null, {}))
    ctx.lastPathStatus = 'timeout'
    bot.entity.position = pos(2, 64, 0)
    quiet(() => gather(bot, ctx, null, {}))
    assert.ok(ctx.gather.skip.has('20,73,0'))
    assert.ok(!ctx.gather.skip.has('40,68,30'))
  })

  it('an unloaded memory point keeps its walk on a timeout (stall backstop judges it)', () => {
    const bot = mockBot({ spots: [], names: {} })
    bot._moving = true
    const ctx = freshCtx()
    resources.noteSpots(ctx, [{ x: 90, y: 75, z: 0, name: 'oak_log' }])
    quiet(() => gather(bot, ctx, null, {}))
    ctx.lastPathStatus = 'timeout'
    bot.entity.position = pos(1, 64, 0)
    quiet(() => gather(bot, ctx, null, {}))
    assert.equal(ctx.gather.pos && ctx.gather.pos.x, 90)
  })

  it('a protected memory target refused at the dig stays refused past the drop-landed clear', () => {
    // Memory targets skip the selection guard (not loaded when chosen):
    // the dig-time refusal must still make it sticky (drq).
    const bot = mockBot({ spots: [], names: { '2,64,0': 'oak_log' }, bare: true })
    const ctx = freshCtx()
    resources.noteSpots(ctx, [{ x: 2, y: 64, z: 0, name: 'oak_log' }])
    for (let i = 0; i < 4 && !(ctx.gather && ctx.gather.gskip && ctx.gather.gskip.has('2,64,0')); i++) {
      quiet(() => gather(bot, ctx, null, {}))
    }
    assert.ok(ctx.gather.gskip.has('2,64,0'), 'dig refusal is sticky')
    ctx.gather.skip.clear() // drop-landed clear
    bot._items = [{ name: 'oak_log', count: 1 }]
    quiet(() => gather(bot, ctx, null, {}))
    assert.ok(!/^gather:2,64,0$/.test(ctx.lastGoalKey), 'not re-walked')
  })

  it('with scaffold the same timeout keeps the walk (the executor can pillar)', () => {
    const { ctx } = cliffRun([{ name: 'dirt', count: 16 }])
    assert.equal(ctx.gather.pos && ctx.gather.pos.y, 73)
    assert.equal(ctx.stepStatus, 'running')
  })
})

describe('gather walk re-issue (idkcraft-6x7.14)', () => {
  function stalledWalk() {
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(6, 64, 0)],
      names: { '2,64,0': 'oak_log', '6,64,0': 'birch_log' },
    })
    bot._moving = true // wedged executor: claims moving, body static
    const ctx = freshCtx()
    gather(bot, ctx, null, {}) // goal on tree 1
    assert.match(ctx.lastGoalKey, /^gather:2,64,0$/)
    return { bot, ctx }
  }

  it('two idle no-displacement ticks re-issue the same goal, the tree is kept', () => {
    // JR-BUILD micro-wedge: the executor stands on a stale/failing plan
    // (drop it cannot straight-line) with zero controls until its 3.5 s
    // futility fires — rig-counted — and the replan walks free. The
    // refresh delivers that replan inside the timer window, uncounted.
    const { goals } = require('mineflayer-pathfinder')
    const { bot, ctx } = stalledWalk()
    ctx.lastPathStatus = 'success' // a stale verdict is judging the old plan
    gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 1, 'one idle tick is plan latency, not a stall')
    gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 2, 'second idle tick refreshes the plan')
    const g = bot.calls.goals[1]
    assert.ok(g instanceof goals.GoalNear, 'same walk goal shape')
    assert.equal(`${g.x},${g.y},${g.z}`, '2,64,0', 'same target')
    assert.equal(ctx.lastPathStatus, 'none', 'the next verdict judges the fresh plan')
    assert.match(ctx.lastGoalKey, /^gather:2,64,0$/, 'same key: no fresh budget')
    assert.ok(ctx.gather.pos, 'tree kept, not skipped')
    assert.equal(ctx.gather.skip.size, 0)
    assert.equal(ctx.gather.streak, 0)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('without progress the refresh fires once, the legacy budget still skips on tick 10', () => {
    // A stall pair with no step between is one episode: one refresh, then
    // the 68p pin (skip lands on tick 10) holds through it.
    const { bot, ctx } = stalledWalk()
    for (let i = 0; i < 10; i++) gather(bot, ctx, null, {})
    assert.equal(bot.calls.goals.filter(Boolean).length, 2, 'one refresh, then clear the blocked goal')
    assert.ok(ctx.gather.skip.has('2,64,0'), 'skipped on the 10th stall tick')
    assert.equal(ctx.gather.streak, 1)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('progress re-arms the refresh: a second stall pair refreshes again', () => {
    // JR-BUILD val1: the same tree wedged twice (stale plan, then a stale
    // suffix after a fall). A step between the pairs is a new episode.
    const { bot, ctx } = stalledWalk()
    gather(bot, ctx, null, {})
    gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 2, 'first stall pair refreshes')
    bot.entity.position = pos(1, 64, 0) // a step toward the tree
    gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 2, 'progress re-arms, no refresh yet')
    gather(bot, ctx, null, {})
    gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 3, 'second stall pair refreshes again')
    assert.ok(ctx.gather.pos, 'tree kept through both episodes')
    assert.equal(ctx.gather.streak, 0)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('a dig or place in flight is progress, never a re-issue trigger', () => {
    for (const flag of ['_mining', '_building']) {
      const { bot, ctx } = stalledWalk()
      bot[flag] = true // the executor works through the tree: leaves, a pillar
      for (let i = 0; i < 5; i++) gather(bot, ctx, null, {})
      assert.equal(bot.calls.setGoal, 1, `${flag}: real work is not interrupted`)
      assert.ok(ctx.gather.pos, `${flag}: tree kept`)
    }
  })

  it('displacement resets the re-issue counter', () => {
    const { bot, ctx } = stalledWalk()
    gather(bot, ctx, null, {}) // one idle tick
    bot.entity.position = pos(1, 64, 0) // a step toward the tree
    gather(bot, ctx, null, {})
    gather(bot, ctx, null, {}) // one idle tick after the step
    assert.equal(bot.calls.setGoal, 1, 'no refresh without a stall pair')
    assert.ok(ctx.gather.pos)
  })

  it('an unloaded far point never re-issues (chunks stream, the backstop judges)', () => {
    const bot = mockBot({ spots: [], names: { '90,64,0': 'oak_log' } })
    bot._moving = true
    bot.blockAt = () => null // nothing loaded, not even the memory point
    const ctx = freshCtx()
    ctx.resources = { items: new Map([['90,64,0', { x: 90, y: 64, z: 0, name: 'oak_log', at: 1 }]]) }
    for (let i = 0; i < 5; i++) gather(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^gather:90,64,0$/)
    assert.equal(bot.calls.setGoal, 1, 'no refresh while the target cell is unloaded')
    assert.equal(ctx.stepStatus, 'running')
  })

  it('no refresh inside a place_error streak (the yvi detector owns the storm)', () => {
    // Revmux 01 minor: the refresh setGoal emits goal_updated, which zeroes
    // ctx.placeErrors — firing mid-storm would delay the yvi fast skip to
    // the legacy tick-10 give-up. Drive the ticker resets like the yvi
    // tests: a storm slower than one error per tick still suppresses.
    const bot = mockBot({
      spots: [pos(2, 64, 0), pos(6, 64, 0)],
      names: { '2,64,0': 'oak_log', '6,64,0': 'birch_log' },
    })
    bot._moving = true // wedged executor: claims moving, body static
    const { createTicker } = require('../src/index')
    const ticker = createTicker({
      bot,
      brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) },
      tickMs: 10,
      idleTickMs: 10,
    })
    const ctx = bot._tickerCtx
    gather(bot, ctx, null, {}) // goal on tree 1
    ticker.setPathReset('place_error') // storm opens, slower than 1/tick
    for (let i = 0; i < 4; i++) gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 1, 'streak standing: no refresh steals the verdict')
    assert.ok(ctx.gather.pos, 'tree kept')
    ticker.setPathReset('stuck') // any other reason breaks the streak
    gather(bot, ctx, null, {})
    gather(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 2, 'streak broken: the idle pair refreshes')
    assert.ok(ctx.gather.pos, 'tree kept')
    assert.equal(ctx.gather.streak, 0, 'no strike spent')
  })
})

describe('gather far/memory gate (idkcraft-atl.24)', () => {
  // Prod 10-09: alone with a home at y=65, the far search walked to
  // underground non-tree logs and trees 190 blocks out. Home at the origin;
  // a bare oak_log column 70 out at y=5 (home-60, inside the 96 pool) and a real tree 120 out.
  // Every far scan sees every spot; stone at the probes loads to 160.
  function world(extra = {}) {
    const names = {
      '48,64,0': 'stone', '96,64,0': 'stone', '128,64,0': 'stone', '160,64,0': 'stone',
      '70,5,0': 'oak_log', '70,6,0': 'oak_log',
      '120,64,0': 'oak_log', '120,65,0': 'oak_log', '120,66,0': 'oak_leaves',
      ...extra,
    }
    const spots = Object.keys(names).filter((k) => names[k] === 'oak_log').map((k) => pos(...k.split(',').map(Number)))
    const bot = mockBot({ spots, names, bare: true })
    const rawFind = bot.findBlocks.bind(bot)
    bot.findBlocks = (opts) => (opts && opts.point ? rawFind(opts) : []) // sync 48 empty
    const ctx = { ...freshCtx(), home: { site: { x: 0, y: 65, z: 0 } } }
    return { bot, ctx }
  }
  const run = (bot, ctx) => {
    for (let i = 0; i < 10 && !ctx.lastGoalKey.startsWith('gather:') && !String(ctx.stepStatus).startsWith('failed'); i++) gather(bot, ctx, null, {})
  }

  it('alone: never commits past the 64 leash nor to the deep column, ends failed:no-trees', () => {
    const { bot, ctx } = world()
    run(bot, ctx)
    assert.equal(bot.calls.setGoal, 0, `goal: ${ctx.lastGoalKey}`)
    assert.equal(ctx.stepStatus, 'failed:no-trees')
  })

  it('player online, no task: the 120 tree is still taken, the deep column is not', () => {
    const { bot, ctx } = world()
    bot.players = { Steve: { username: 'Steve' } }
    run(bot, ctx)
    assert.match(ctx.lastGoalKey, /^gather:120,64,0$/)
    assert.equal(ctx.stepStatus, 'running')
  })

  it('a protected far hit lands in gskip and the search takes the next ring hit', () => {
    // Bare column at the surface: above the floor, but no crown (decor).
    const { bot, ctx } = world({ '80,64,0': 'oak_log', '80,65,0': 'oak_log' })
    bot.players = { Steve: { username: 'Steve' } }
    run(bot, ctx)
    assert.ok(ctx.gather.gskip.has('80,64,0'), `gskip: ${[...ctx.gather.gskip]}`)
    assert.match(ctx.lastGoalKey, /^gather:120,64,0$/)
  })
})

describe('stranded-wood leash lift (vmzq.65)', () => {
  const taskFar = gather.taskFar
  function sited() {
    const bot = mockBot({ spots: [], names: {} })
    bot.players = { Steve: { username: 'Steve' } }
    bot.spawnPoint = pos(0, 64, 0)
    const ctx = { ...freshCtx(), home: { site: { x: 0, y: 64, z: 0 }, built: false, v: 2 } }
    return { bot, ctx }
  }

  it('taskFar accepts a 200-block log while stranded, no unlock', () => {
    const { bot, ctx } = sited()
    ctx.gather = { farEmpty: true }
    assert.equal(ctx.goal, undefined, 'no watchdog window armed')
    assert.equal(taskFar(ctx, { x: 200, y: 64, z: 0 }, bot), false)
    assert.equal(taskFar(ctx, { x: 300, y: 64, z: 0 }, bot), true, 'past the outer disk still rejected')
  })

  it('taskFar rejects past 64 once the record clears', () => {
    const { bot, ctx } = sited()
    ctx.gather = { farEmpty: false }
    assert.equal(taskFar(ctx, { x: 200, y: 64, z: 0 }, bot), true)
    assert.equal(taskFar(ctx, { x: 40, y: 64, z: 0 }, bot), false)
  })

  it('taskFar stays leashed alone even while stranded (vmzq.59)', () => {
    const { bot, ctx } = sited()
    bot.players = {}
    ctx.gather = { farEmpty: true }
    assert.equal(taskFar(ctx, { x: 200, y: 64, z: 0 }, bot), true)
  })

  it('a moved log count clears the record through a real tick: back to 64', () => {
    const bot = mockBot({ spots: [pos(10, 64, 0)], names: { '10,64,0': 'oak_log' }, items: [{ name: 'oak_log', count: 1 }] })
    bot.players = { Steve: { username: 'Steve' } }
    bot.spawnPoint = pos(0, 64, 0)
    const ctx = {
      ...freshCtx(),
      home: { site: { x: 0, y: 64, z: 0 }, built: false, v: 2 },
      gather: { pos: null, name: 'log', phase: 'walk', skip: new Set(), gskip: new Set(), streak: 0, final: 'failed:no-trees', atLogs: 0, farEmpty: true, failPos: { x: 0, y: 64, z: 0 }, lastProgressAt: Date.now() },
    }
    gather(bot, ctx, null, {})
    assert.equal(ctx.gather.final, null, 'world-changed reset ran')
    assert.equal(ctx.gather.farEmpty, false)
    assert.equal(taskFar(ctx, { x: 200, y: 64, z: 0 }, bot), true, 'leash back to 64')
  })

  it('the relocation release keeps the record for the retry at new ground', () => {
    const bot = mockBot({ spots: [pos(102, 64, 0)], names: { '102,64,0': 'oak_log' } })
    bot.players = { Steve: { username: 'Steve' } }
    bot.spawnPoint = pos(0, 64, 0)
    bot.entity.position = pos(100, 64, 0)
    const ctx = {
      ...freshCtx(),
      home: { site: { x: 0, y: 64, z: 0 }, built: false, v: 2 },
      gather: { pos: null, name: 'log', phase: 'searchfar', search: null, skip: new Set(), gskip: new Set(), streak: 0, final: 'failed:no-trees', atLogs: 0, farEmpty: true, failPos: { x: 0, y: 64, z: 0 }, lastProgressAt: Date.now() },
    }
    gather(bot, ctx, null, {})
    assert.equal(ctx.gather.final, null, 'relocation released the latch')
    assert.equal(ctx.gather.farEmpty, true, 'the retry keeps the lifted leash')
    assert.match(ctx.lastGoalKey, /^gather:102,64,0$/)
  })
})
