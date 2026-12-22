'use strict'
// idkcraft-8hpy: goals without a progress metric (complete-castle upkeep,
// reflex episodes) still reach the stall chooser when flat.
const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const taskMod = require('../src/task')
const { createTicker } = require('../src/index')

function pos(x, y, z) {
  return { x, y, z, distanceTo: (q) => Math.hypot(x - q.x, y - q.y, z - q.z) }
}
function makeBot() {
  return {
    username: 'IdkBot', chats: [], chat(m) { this.chats.push(String(m)) },
    entity: { position: pos(2, 64, 2), onGround: true, isInWater: false },
    inventory: { items: () => [{ name: 'oak_planks', count: 3 }] },
    time: { timeOfDay: 6000, day: 1 }, health: 20, food: 20, oxygenLevel: 20,
    spawnPoint: pos(0, 64, 0), players: {}, entities: {},
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    pathfinder: { isMoving: () => false, setGoal() {}, stop() {}, goal: null },
    clearControlStates() {},
  }
}
function workCtx(bot) {
  const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
  ticker.setHome({ site: { x: 0, y: 64, z: 0 }, built: false, v: 2 })
  ticker.work()
  const ctx = bot._tickerCtx
  // A complete castle with upkeep owed: no goal kind owns the body.
  ctx.castle = { site: { x: 0, y: 64, z: 0 }, rot: 0, phase: 'complete', upkeepOwed: true }
  ctx.home.built = true
  return ctx
}
const flush = () => new Promise((r) => setImmediate(r))
let lines = []
let origLog = null
const ENV = ['STALL_DECIDE', 'GOAL_WATCHDOG_MS', 'GOAL_COMMIT_MS', 'LLM_ESCALATION', 'GOAL_WATCHDOG_MAX_ROUNDS']
let saved = {}
beforeEach(() => {
  lines = []
  origLog = console.log
  console.log = (m) => { lines.push(String(m)) }
  saved = {}
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k] }
})
afterEach(() => {
  console.log = origLog
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})
const decides = () => lines.filter((l) => l.startsWith('stall decide'))
async function round(bot, ctx, t) {
  let guard = 0
  while (!(ctx.stallGen && ctx.stallGen.pending) && guard++ < 20) { t += 10000; taskMod.taskTick(bot, ctx, t) }
  assert.ok(ctx.stallGen && ctx.stallGen.pending, `fired\n${lines.join('\n')}`)
  await flush()
  t += 1000
  taskMod.taskTick(bot, ctx, t)
  return t
}

describe('generic stall clock (8hpy)', () => {
  it('castle upkeep flat -> stall decide goal=castle, progress resets the clock', async () => {
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.step = 'castle'
    let asked = null
    ctx.brain = { plan: async (req) => { asked = req; return { step: Object.keys(req.criteria)[0], confidence: 0.9, source: 'jev' } } }
    let t = 1000000000000
    taskMod.taskTick(bot, ctx, t)
    assert.equal(taskMod.goalKind(ctx), null)
    t = await round(bot, ctx, t)
    const d = decides()
    assert.equal(d.length, 1, lines.join('\n'))
    assert.match(d[0], /^stall decide goal=castle round=1 by=jev choice=\S+ conf=0\.90 /)
    assert.match(asked.state.goal, /unstick castle/)
    assert.ok(asked.state.context, 'plan-context attached')
    assert.equal(ctx.taskPlanStep, Object.keys(asked.criteria)[0])
    // An upkeep cell fixed: the episode resets, no round fires on the next window.
    ctx.progressMarks = (ctx.progressMarks || 0) + 1
    taskMod.taskTick(bot, ctx, t + 1000)
    assert.equal(ctx.stallGen.rounds, 0)
  })

  it('enclosed loop flat -> stall decide goal=reflex:enclosed and the pick preempts the reflex', async () => {
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.castle = null
    ctx.step = 'gather'
    ctx.brain = { plan: async (req) => ({ step: Object.keys(req.criteria)[0], confidence: 0.8, source: 'jev' }) }
    let t = 1000000000000
    ctx.enclosedUntil = t + 10 * 60 * 1000
    taskMod.taskTick(bot, ctx, t)
    t = await round(bot, ctx, t)
    assert.match(decides()[0] || '', /^stall decide goal=reflex:enclosed round=1 by=jev /, lines.join('\n'))
    assert.ok(ctx.stallPreempt && ctx.stallPreempt.until > t, 'reflex preempted for the window')
    assert.equal(ctx.enclosedUntil, 0, 'enclosed episode ended')
  })

  for (const order of ['demolish', 'deforest']) {
    it(`drops a pending stall answer and suppresses autonomous fetch during ${order}`, async () => {
      const bot = makeBot()
      const ctx = workCtx(bot)
      ctx.step = 'digin'
      ctx.stepStatus = 'running'
      let asks = 0, brings = 0
      ctx.ordersTicker = { setBring: () => { brings++ } }
      ctx.brain = { plan: async () => {
        asks++
        return { step: 'fetch:torch@chest(6m,8)', confidence: 1, source: 'jev' }
      } }
      let t = 1000000000000
      taskMod.taskTick(bot, ctx, t)
      t += taskMod.goalWatchdogMs() + 1
      taskMod.taskTick(bot, ctx, t)
      assert.ok(ctx.stallGen.pending)
      const job = ctx[order] = {}
      taskMod.taskTick(bot, ctx, ++t)
      await flush()
      const pc = require('../src/plan-context')
      const fetch = { resolver: 'chest', item: 'torch', want: 8 }
      assert.equal(pc.applySource(ctx, fetch), false)
      t += taskMod.goalWatchdogMs() * 2
      taskMod.taskTick(bot, ctx, t)
      await flush()
      assert.equal(ctx[order], job)
      assert.equal(asks, 1)
      assert.equal(brings, 0)
      assert.ok(!ctx.stallGen && !ctx.stallPreempt)
      ctx[order] = null
      taskMod.taskTick(bot, ctx, ++t)
      assert.ok(!ctx.stallGen.answer && !ctx.stallGen.pending)
      assert.equal(pc.applySource(ctx, fetch), true)
      assert.equal(brings, 1)
    })
  }

  it('a running step whose body stands still counts as stalled (step:<name>)', async () => {
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.castle = null
    ctx.step = 'explore'
    ctx.stepStatus = 'running'
    ctx.brain = { plan: async (req) => ({ step: Object.keys(req.criteria).find((k) => k !== 'explore'), confidence: 0.9, source: 'jev' }) }
    let t = 1000000000000
    taskMod.taskTick(bot, ctx, t)
    t = await round(bot, ctx, t)
    assert.match(decides()[0] || '', /^stall decide goal=step:explore round=1 by=jev /, lines.join('\n'))
  })

  it('no step at all (nogoal:none) is a stall: stall decide goal=idle:none acts', async () => {
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.castle = null
    ctx.step = null
    ctx.stepStatus = null
    ctx.brain = { plan: async (req) => ({ step: Object.keys(req.criteria)[0], confidence: 0.9, source: 'jev' }) }
    let t = 1000000000000
    taskMod.taskTick(bot, ctx, t)
    t = await round(bot, ctx, t)
    assert.match(decides()[0] || '', /^stall decide goal=idle:none round=1 by=jev choice=\S+/, lines.join('\n'))
    assert.ok(ctx.taskPlanStep, 'the pick pins a step')
  })

  it('an empty done (facts text as picked) does not reset the stall clock', () => {
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.castle = null
    ctx.step = 'castlefetch'
    ctx.stepStatus = 'running'
    ctx.brain = { plan: async () => null }
    const goal = require('../src/goal')
    ctx.stepPickText = goal.goalText(goal.goalFacts(bot, ctx), ctx.home)
    const t = 1000000000000
    taskMod.taskTick(bot, ctx, t)
    const m0 = ctx.progressMarks || 0
    ctx.stepStatus = 'done'
    taskMod.taskTick(bot, ctx, t + 1000)
    assert.equal(ctx.progressMarks || 0, m0)
  })

  it('a step oscillating in place with moving=true still stalls (net displacement, bot2 2026-11-18)', async () => {
    const bot = makeBot()
    bot.pathfinder.isMoving = () => true
    const ctx = workCtx(bot)
    ctx.castle = null
    ctx.step = 'explore'
    ctx.stepStatus = 'running'
    ctx.brain = { plan: async (req) => ({ step: Object.keys(req.criteria).find((k) => k !== 'explore'), confidence: 0.9, source: 'jev' }) }
    let t = 1000000000000
    taskMod.taskTick(bot, ctx, t)
    let guard = 0
    while (!(ctx.stallGen && ctx.stallGen.pending) && guard++ < 40) {
      bot.entity.position = pos(guard % 2 ? 3.5 : 1.5, 64, 2) // back and forth one stride
      t += 5000
      taskMod.taskTick(bot, ctx, t)
    }
    assert.ok(ctx.stallGen.pending, lines.join('\n'))
    await flush()
    taskMod.taskTick(bot, ctx, t + 1000)
    assert.match(decides()[0] || '', /^stall decide goal=step:explore /, lines.join('\n'))
  })

  it('JEV none/low-confidence still acts: by=fallback picks an untried option', async () => {
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.step = 'castle'
    ctx.brain = { plan: async () => ({ step: 'nonsense', confidence: 0.1, source: 'jev' }) }
    let t = 1000000000000
    taskMod.taskTick(bot, ctx, t)
    t = await round(bot, ctx, t)
    const d = decides()
    assert.match(d[0] || '', /^stall decide goal=castle round=1 by=fallback choice=(\S+) /, lines.join('\n'))
    const pick = /choice=(\S+)/.exec(d[0])[1]
    assert.notEqual(pick, 'none')
    assert.notEqual(pick, 'castle')
    assert.deepEqual(ctx.stallGen.tried, [pick])
  })

  it('h0lo.91: by=fallback skips the step whose last run just failed', async () => {
    const pickWith = async (stepFail) => {
      lines = []
      const bot = makeBot()
      const ctx = workCtx(bot)
      ctx.step = 'castle'
      if (stepFail) ctx.stepFail = stepFail
      ctx.brain = { plan: async () => ({ step: 'nonsense', confidence: 0.1, source: 'jev' }) }
      let t = 1000000000000
      taskMod.taskTick(bot, ctx, t)
      t = await round(bot, ctx, t)
      return /choice=(\S+)/.exec(decides()[0] || '')[1]
    }
    const first = await pickWith(null)
    const next = await pickWith({ [first]: { status: `failed:${first}-blocks`, at: Date.now() } })
    assert.notEqual(next, first, lines.join('\n'))
  })

  it('h0lo.91: the complete-castle stall request and startup log agree on the restored gauge', async () => {
    const bot = makeBot()
    bot.blockAt = () => null
    const ctx = workCtx(bot)
    ctx.step = 'castle'
    ctx.castle.blueprintVersion = 2
    let asked
    ctx.brain = { plan: async (req) => { asked = req; return { step: Object.keys(req.criteria)[0], confidence: 0.9, source: 'jev' } } }
    const start = 1000000000000
    taskMod.taskTick(bot, ctx, start)
    await round(bot, ctx, start)
    assert.equal(asked.state.progress, '2048/2048') // v2 gauge excludes keep-clear air
    assert.equal(asked.state.context.goal.progress, '2048/2048')
    assert.equal(asked.state.progressPct, 100)
    assert.match(asked.state.situation, /2048\/2048 phase=complete/)
    assert.ok(lines.some((line) => /castle phase=complete .*progress=2048\/2048/.test(line)))
  })

  it('h0lo.91: a recent scaffold failure is absent from the model table and cannot be pinned', async () => {
    const bot = makeBot()
    bot.blockAt = () => null
    bot.inventory.items = () => [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]
    const ctx = workCtx(bot)
    ctx.step = 'castle'
    ctx.stepFail = { equip: { status: 'failed:equip-blocks', at: Date.now() } }
    let criteria
    ctx.brain = { plan: async (req) => { criteria = req.criteria; return { step: 'equip', confidence: 0.9, source: 'jev' } } }
    const start = 1000000000000
    taskMod.taskTick(bot, ctx, start)
    await round(bot, ctx, start)
    assert.ok(!Object.hasOwn(criteria, 'equip'))
    assert.match(decides()[0] || '', /by=fallback choice=\S+.*stale:equip/)
    assert.notEqual(ctx.taskPlanStep, 'equip')
  })

  it('h0lo.91: a scaffold failure while the model answers invalidates the pick before outcome bookkeeping', async () => {
    const bot = makeBot()
    bot.blockAt = () => null
    bot.inventory.items = () => [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]
    const ctx = workCtx(bot)
    ctx.step = 'castle'
    ctx.brain = { plan: async (req) => {
      assert.ok(Object.hasOwn(req.criteria, 'equip'))
      ctx.step = 'equip'
      ctx.stepStatus = 'failed:equip-blocks'
      return { step: 'equip', confidence: 0.9, source: 'jev' }
    } }
    const start = 1000000000000
    taskMod.taskTick(bot, ctx, start)
    await round(bot, ctx, start)
    assert.match(decides()[0] || '', /by=fallback choice=\S+.*stale:equip/)
    assert.notEqual(ctx.taskPlanStep, 'equip')
  })

  it('h0lo.91: retries sole runnable equip immediately, including when it just finished failing', async (t) => {
    const wall = Date.now()
    t.mock.method(Date, 'now', () => wall)
    t.mock.method(require('../src/goal'), 'registered', (name) => name === 'equip')
    t.mock.method(require('../src/behaviours/fun'), 'stallProjectFeasible', () => false)
    process.env.GOAL_WATCHDOG_MS = '1000'
    for (const step of ['castle', 'equip']) {
      lines = []
      const bot = makeBot()
      bot.blockAt = () => null
      bot.inventory.items = () => [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]
      const ctx = workCtx(bot)
      ctx.step = step
      if (step === 'equip') ctx.stepStatus = 'failed:equip-blocks'
      ctx.stepFail = { equip: { status: 'failed:equip-blocks', at: wall } }
      let criteria
      ctx.brain = { plan: async (req) => { criteria = req.criteria; return { step: 'nonsense', confidence: 0.1, source: 'jev' } } }
      taskMod.taskTick(bot, ctx, wall)
      taskMod.taskTick(bot, ctx, wall + 1000)
      await flush()
      taskMod.taskTick(bot, ctx, wall + 2000)
      assert.deepEqual(Object.keys(criteria || {}), ['equip'], lines.join('\n'))
      assert.match(decides()[0] || '', /by=fallback choice=equip/)
      assert.equal(ctx.taskPlanStep, 'equip')
    }
  })

  it('h0lo.91: an escalation option does not displace sole runnable work during cooldown', async (t) => {
    const wall = Date.now()
    t.mock.method(Date, 'now', () => wall)
    t.mock.method(require('../src/goal'), 'registered', (name) => name === 'equip')
    t.mock.method(require('../src/behaviours/fun'), 'stallProjectFeasible', () => false)
    process.env.LLM_ESCALATION = '1'
    const bot = makeBot()
    bot.blockAt = () => null
    bot.inventory.items = () => [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]
    const ctx = workCtx(bot)
    ctx.step = 'equip'
    ctx.stepStatus = 'failed:equip-blocks'
    ctx.brain = {
      plan: async (req) => {
        assert.deepEqual(Object.keys(req.criteria).sort(), ['equip', 'escalate_llm'])
        return { step: 'equip', confidence: 0.9, source: 'jev' }
      },
      stallPlan: async () => assert.fail('sole runnable work should stay on the menu'),
    }
    taskMod.taskTick(bot, ctx, wall)
    await round(bot, ctx, wall)
    assert.match(decides()[0] || '', /by=jev choice=equip/)
    assert.equal(ctx.taskPlanStep, 'equip')
  })

  it('no long silence after max rounds: rotation over untried, brief backoff only once all were tried', async () => {
    process.env.GOAL_WATCHDOG_MS = '60000'
    process.env.GOAL_WATCHDOG_MAX_ROUNDS = '1'
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.farmBuild = { ordered: true } // Keep a third feasible option for rotation.
    ctx.step = 'castle'
    ctx.brain = { plan: async () => ({ step: 'nonsense', confidence: 0.1, source: 'jev' }) }
    let t = 1000000000000
    taskMod.taskTick(bot, ctx, t)
    for (let i = 0; i < 40 && !decides().some((l) => /all-tried/.test(l)); i++) {
      t = await round(bot, ctx, t)
      t += 200000 // past the commit window
    }
    const d = decides()
    const cut = d.findIndex((l) => /all-tried/.test(l))
    const picks = d.slice(0, cut).filter((l) => /by=fallback/.test(l)).map((l) => /choice=(\S+)/.exec(l)[1])
    assert.ok(picks.length >= 3, `rotated past max rounds: ${picks}`)
    assert.equal(new Set(picks).size, picks.length, 'each pick untried in the episode')
    const end = decides().find((l) => /all-tried/.test(l))
    assert.ok(end, lines.join('\n'))
    assert.equal(picks.length, new Set(d.slice(cut).join(' ').match(/options=\[([^\]]*)\]/)[1].split(',')).size, 'every option tried once before the backoff')
  })

  it('STALL_DECIDE=0 keeps the generic clock off', () => {
    process.env.STALL_DECIDE = '0'
    const bot = makeBot()
    const ctx = workCtx(bot)
    ctx.step = 'castle'
    ctx.brain = { plan: async () => ({ step: 'gather', confidence: 0.9 }) }
    let t = 1000000000000
    for (let i = 0; i < 20; i++) { t += 10000; taskMod.taskTick(bot, ctx, t) }
    assert.equal(ctx.stallGen, undefined)
  })
})
