'use strict'

// LLM activity chooser (idkcraft-qxql.10): at a nothing-useful FSM pick the
// bot asks the model for 1-3 steps of useful work. Fake fetch only.

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { handleChat, createTicker } = require('../src/index')
const llmOrders = require('../src/llm-orders')
const goal = require('../src/goal')
const { resetLlmBudget, LLM_MODEL } = require('../src/brain')

function pos(x, y, z) {
  const p = { x, y, z, distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z), clone() { return pos(p.x, p.y, p.z) } }
  return p
}

function mockBot(items = []) {
  const lines = []
  const itemsByName = { torch: { id: 1 }, coal: { id: 2 }, stick: { id: 3 } }
  const bot = {
    lines,
    username: 'IdkBot',
    entities: {},
    health: 20,
    food: 20,
    entity: { position: pos(0, 64, 0), onGround: true },
    registry: { blocksByName: {}, itemsByName },
    players: { P: { username: 'P', entity: { position: pos(1, 64, 0) } } },
    pathfinder: { goal: null, setGoal: (g) => { bot.pathfinder.goal = g }, isMoving: () => false },
    inventory: { items: () => items },
    toss: async () => {},
    chat(line) { lines.push(String(line)) },
  }
  return bot
}

function tickerFor(bot) {
  return createTicker({ bot, brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) }, tickMs: 10, idleTickMs: 10 })
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)) }

let calls
let answer
let saved
let origFetch
let origLog
let logs
beforeEach(() => {
  saved = { on: process.env.BOT_LLM_ORDERS, key: process.env.ANTHROPIC_API_KEY, choose: process.env.LLM_CHOOSE, min: process.env.LLM_CHOOSE_MIN_MS }
  process.env.ANTHROPIC_API_KEY = 'test-key'
  delete process.env.LLM_CHOOSE
  delete process.env.LLM_CHOOSE_MIN_MS
  resetLlmBudget()
  calls = []
  answer = '{"plan":[],"need":"test"}'
  logs = []
  origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return {
      ok: true,
      json: async () => ({ id: 'msg_x', type: 'message', role: 'assistant', model: LLM_MODEL, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 40 } }),
    }
  }
  origLog = console.log
  console.log = (m) => { logs.push(String(m)) }
})
afterEach(() => {
  globalThis.fetch = origFetch
  console.log = origLog
  resetLlmBudget()
  for (const [k, v] of [['BOT_LLM_ORDERS', saved.on], ['ANTHROPIC_API_KEY', saved.key], ['LLM_CHOOSE', saved.choose], ['LLM_CHOOSE_MIN_MS', saved.min]]) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

function ctxWith(work = true) {
  const bot = mockBot()
  const ticker = tickerFor(bot)
  const ctx = bot._tickerCtx
  ctx.work = work
  return { bot, ctx, ticker }
}

describe('chooser flag', () => {
  it('on with key, off with LLM_CHOOSE=0 or no key', () => {
    assert.equal(llmOrders.chooseEnabled(), true)
    process.env.LLM_CHOOSE = '0'
    assert.equal(llmOrders.chooseEnabled(), false)
    delete process.env.LLM_CHOOSE
    delete process.env.ANTHROPIC_API_KEY
    assert.equal(llmOrders.chooseEnabled(), false)
  })
})

describe('chooser validatePlan', () => {
  it('keeps why/need, caps plan at 3, rejects order steps', () => {
    const works = ['light', 'gather']
    const ok = llmOrders.validatePlan({ plan: [{ step: 'light' }, { step: 'gather' }], why: 'house is dark', need: 'torches' }, works, { maxSteps: 3, allowOrders: false })
    assert.ok(ok.steps && ok.steps.length === 2)
    assert.equal(ok.why, 'house is dark')
    assert.equal(ok.need, 'torches')
    const tooLong = llmOrders.validatePlan({ plan: [{ step: 'light' }, { step: 'light' }, { step: 'light' }, { step: 'light' }] }, works, { maxSteps: 3, allowOrders: false })
    assert.match(tooLong.error, /plan too long/)
    for (const id of ['bring', 'find', 'flat', 'share']) {
      const r = llmOrders.validatePlan({ plan: [{ step: id }] }, works, { maxSteps: 3, allowOrders: false })
      assert.match(r.error, /no step/, id)
    }
    const empty = llmOrders.validatePlan({ plan: [], need: 'a dig skill' }, works, { maxSteps: 3, allowOrders: false })
    assert.equal(empty.empty, true)
    assert.equal(empty.need, 'a dig skill')
  })
  it('normal orders still allow order steps and up to 6', () => {
    const r = llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'torch', count: 8 }] }, ['light'])
    assert.ok(r.steps)
  })
})

describe('chooser trigger', () => {
  it('fires on idle daytime with no order, never twice inside the window, never with llmAsk', () => {
    const { ctx } = ctxWith(true)
    const facts = { time: 'day', castle: 'none' }
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts, 1000000), true)
    ctx.llmChooseAt = 1000000
    ctx.llmChooseWait = 300000
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts, 1000000 + 1000), false)
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts, 1000000 + 300000), true)
    ctx.llmChooseAt = 0
    ctx.llmAsk = { text: 'x', at: 1 }
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts, 1000000), false)
    ctx.llmAsk = null
    ctx.llmOrder = { text: 'choose work: no-order', steps: [{ step: 'light' }], i: 0 }
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts, 1000000), false)
  })
  it('fires on a house pick with a castle order, never on gohome/shelter', () => {
    const { ctx } = ctxWith(true)
    ctx.castle = { site: { x: 10, y: 64, z: 10 } }
    const castleFacts = { time: 'day', castle: 'stone-none' }
    const homeFacts = { time: 'day', castle: 'none' }
    assert.equal(llmOrders.shouldChoose('craft', ctx, castleFacts, 2000000), true)
    assert.equal(llmOrders.shouldChoose('craft', ctx, homeFacts, 2000000), false)
    assert.equal(llmOrders.shouldChoose('gohome', ctx, castleFacts, 2000000), false)
    assert.equal(llmOrders.shouldChoose('shelter', ctx, castleFacts, 2000000), false)
    assert.equal(llmOrders.shouldChoose('stay', ctx, { time: 'day', castle: 'none' }, 2000000), true)
    assert.equal(llmOrders.shouldChoose('stay', ctx, { time: 'night', castle: 'none' }, 2000000), false)
    assert.equal(llmOrders.shouldChoose('rest', ctx, { time: 'day', castle: 'none' }, 2000000), true)
    assert.equal(llmOrders.shouldChoose('rest', ctx, { time: 'night', castle: 'none' }, 2000000), false)
    assert.equal(llmOrders.shouldChoose('explore', ctx, homeFacts, 2000000), true)
    assert.equal(llmOrders.shouldChoose('gear', ctx, homeFacts, 2000000), false)
    assert.equal(llmOrders.shouldChoose('forage', ctx, homeFacts, 2000000), false)
  })
  it('yields autonomous retries to an ordered farm and preserves explicit plans', () => {
    const { bot, ctx } = ctxWith(true)
    ctx.farmBuild = { ordered: true, built: false }
    assert.equal(llmOrders.shouldChoose('idle', ctx, { time: 'day' }, 1000000), false)
    const order = { choose: true, steps: [{ step: 'farm', count: 3 }], i: 0, cur: {}, aside: { until: 1000001 }, at: 1000000 }
    ctx.llmOrder = order
    ctx.orderAside = order.aside
    ctx.taskPlanStep = 'rest'
    llmOrders.tick(bot, ctx, 1000000)
    assert.equal(ctx.llmOrder, null)
    assert.equal(ctx.orderAside, null)
    assert.equal(ctx.taskPlanStep, null)

    ctx.llmOrder = { ...order, explicit: true, replanning: true }
    llmOrders.tick(bot, ctx, 1000000)
    assert.equal(ctx.llmOrder.explicit, true)
  })

  it('delivers a terminal plan result when the arbiter switches first', async (t) => {
    for (const [name, entry] of Object.entries(goal.MENU)) {
      t.mock.method(entry, 'feasible', () => ['stockpile', 'explore', 'rest'].includes(name))
    }
    for (const seenRunning of [false, true]) {
      const { bot, ctx } = ctxWith(true)
      bot.time = { timeOfDay: 6000, day: 1 }
      llmOrders.installPlan(bot, ctx, { text: 'choose work: no-order', by: 'self', choose: true }, [{ step: 'explore', count: 1 }])
      llmOrders.tick(bot, ctx)
      assert.equal((await goal.decide(bot, ctx)).action, 'explore')
      if (seenRunning) llmOrders.tick(bot, ctx)

      // Recovery can fail the step after the plan observer for this tick.
      ctx.stepStatus = 'failed:unreachable'
      assert.equal((await goal.decide(bot, ctx)).action, 'stockpile')
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null)
      assert.equal(ctx.taskPlanStep, null)
    }
  })

  it('never fires paused or out of work mode', () => {
    const { ctx } = ctxWith(true)
    const facts = { time: 'day', castle: 'none' }
    ctx.paused = true
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts, 3000000), false)
    ctx.paused = false
    ctx.work = false
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts, 3000000), false)
  })
})

describe('chooser ask', () => {
  it('installs a self plan and never chats it, even with a roster player online (h0lo.71)', async () => {
    const { bot, ctx } = ctxWith(true)
    answer = '{"plan":[{"step":"gather","done":"wood held"}],"why":"empty kit","need":""}'
    const fired = llmOrders.ask(bot, ctx, { text: 'choose work: no-order', by: 'self', ticker: null, feed: null, fallback: null, explicit: false, choose: { regime: 'no-order', trigger: 'idle' } })
    assert.ok(fired)
    await flush()
    assert.ok(ctx.llmOrder)
    assert.equal(ctx.llmOrder.by, 'self')
    assert.ok(logs.some((l) => l.startsWith('llm choose regime=no-order trigger=idle outcome=ok plan=gather')), JSON.stringify(logs))
    assert.deepEqual(bot.lines, [], 'chooser plans are internal bookkeeping')
    assert.ok(logs.some((l) => l.includes('llm order chooser plan: gather')), JSON.stringify(logs))
  })
  it('logs only with nobody online', async () => {
    const { bot, ctx } = ctxWith(true)
    bot.players = {}
    answer = '{"plan":[{"step":"gather"}],"why":"empty kit","need":""}'
    llmOrders.ask(bot, ctx, { text: 'choose work: no-order', by: 'self', ticker: null, feed: null, fallback: null, explicit: false, choose: { regime: 'no-order', trigger: 'idle' } })
    await flush()
    assert.ok(ctx.llmOrder)
    assert.deepEqual(bot.lines, [], 'no chat with nobody online')
    assert.ok(logs.some((l) => l.startsWith('llm choose regime=no-order')), JSON.stringify(logs))
  })
  it('empty plan is a fallback: no plan, FSM pick stands', async () => {
    const { bot, ctx } = ctxWith(true)
    answer = '{"plan":[],"need":"a quarry skill"}'
    llmOrders.ask(bot, ctx, { text: 'choose work: no-order', by: 'self', ticker: null, feed: null, fallback: null, explicit: false, choose: { regime: 'no-order', trigger: 'idle' } })
    await flush()
    assert.ok(!ctx.llmOrder)
    assert.ok(logs.some((l) => l.includes('outcome=empty') && l.includes('need="a quarry skill"')), JSON.stringify(logs))
  })
  it('http error logs the reason in err (bv9x: prod attribution)', async () => {
    const { bot, ctx } = ctxWith(true)
    globalThis.fetch = async () => ({ ok: false, status: 401 })
    llmOrders.ask(bot, ctx, { text: 'choose work: no-order', by: 'self', ticker: null, feed: null, fallback: null, explicit: false, choose: { regime: 'no-order', trigger: 'idle' } })
    await flush()
    assert.ok(!ctx.llmOrder, 'no plan on error: FSM pick stands')
    const line = logs.find((l) => l.startsWith('llm choose regime=no-order'))
    assert.ok(line, JSON.stringify(logs))
    assert.ok(line.includes('outcome=error'), line)
    assert.ok(line.includes('tokens=0/0'), line)
    assert.ok(line.includes('err="llm http 401"'), line)
  })
  it('stop cancels a chooser plan and go work does not immediate re-ask', async () => {
    const { bot, ctx, ticker } = ctxWith(true)
    answer = '{"plan":[{"step":"gather"}],"why":"empty kit","need":""}'
    llmOrders.ask(bot, ctx, { text: 'choose work: no-order', by: 'self', ticker: null, feed: null, fallback: null, explicit: false, choose: { regime: 'no-order', trigger: 'idle' } })
    await flush()
    assert.ok(ctx.llmOrder)
    handleChat(bot, ticker, 'P', 'stop')
    assert.equal(ctx.llmOrder, null)
    // go work right after: work resumes unpaused, but the rate limit (just
    // called) blocks an immediate re-ask
    handleChat(bot, ticker, 'P', 'go work')
    ctx.paused = false
    ctx.work = true
    const facts = { time: 'day', castle: 'none' }
    assert.equal(llmOrders.shouldChoose('idle', ctx, facts), false)
  })
})

function choose(bot, ctx) {
  return llmOrders.ask(bot, ctx, { text: 'choose work: no-order', by: 'self', explicit: false, choose: { regime: 'no-order', trigger: 'idle' } })
}

// Loaded fake world, real goalFacts and MENU predicates. A v1 home owes
// no bedroom beds; its torch ring is lit and there is no chest to adopt.
function finishedHome() {
  const world = ctxWith(true)
  world.bot.time = { timeOfDay: 6000 }
  const light = require('../src/behaviours/light')
  world.bot.blockAt = () => ({ name: 'air' })
  world.bot.findBlocks = () => []
  world.ctx.home = { site: pos(0, 64, 0), built: true, v: 1 }
  const spots = light.spotsFor(world.ctx.home).map((spot) => pos(spot.dx, 64 + (spot.dy || 0), spot.dz))
  world.bot.blockAt = (p) => ({ name: spots.some((s) => s.x === p.x && s.y === p.y && s.z === p.z) ? 'torch' : p.y < 64 ? 'dirt' : 'air' })
  return world
}

describe('chooser shared startability contract', () => {
  for (const step of ['beds', 'stockpile', 'gear', 'light']) {
    it(`rejects a known-infeasible ${step} before installing or pinning`, async () => {
      const { bot, ctx } = finishedHome()
      const facts = goal.goalFacts(bot, ctx)
      assert.equal(facts.beds, 'both')
      assert.equal(facts.gear, 'done')
      assert.equal(facts.unlit, 0)
      assert.equal(facts.chestTodo, 'none')
      assert.equal(goal.MENU[step].feasible(facts, bot, ctx), false)
      answer = JSON.stringify({ plan: [{ step }] })
      await choose(bot, ctx)
      assert.ok(!ctx.llmOrder, 'impossible answer is never admitted')
      for (let i = 0; i < 5; i++) llmOrders.tick(bot, ctx)
      assert.ok(!ctx.taskPlanStep, 'no futile pin/re-pin')
      assert.equal(calls.length, 1)
      const prompt = calls[0].messages[0].content
      assert.match(prompt, /beds=both/)
      assert.match(prompt, /gear=done/)
      assert.match(prompt, /unlit=none/)
      assert.match(prompt, /chest=no/)
      assert.match(prompt, /chestTodo=none/)
      assert.match(prompt, new RegExp(`${step}: .*can begin now with count=1: no`))
      assert.ok(logs.some((l) => l.includes('outcome=invalid') && l.includes(`cannot start ${step}`)))
      assert.ok(!logs.some((l) => l.includes('outcome=ok')))
      assert.equal(llmOrders.shouldChoose('idle', ctx, facts), false, 'normal pacing survives rejection')
      assert.equal(ctx.llmChooseWait, llmOrders.chooseMinMs() * 2, 'failed-plan backoff survives rejection')
    })
  }

  it('backs repeated semantic rejections off to the existing 30-minute cap', async () => {
    const { bot, ctx } = finishedHome()
    answer = '{"plan":[{"step":"beds"}]}'
    for (const wait of [600000, 1200000, 1800000, 1800000]) {
      ctx.llmChooseEp = null // 8hpy.2: a new stall episode each round
      await choose(bot, ctx)
      assert.equal(ctx.llmChooseWait, wait)
      assert.equal(llmOrders.shouldChoose('idle', ctx, goal.goalFacts(bot, ctx), ctx.llmChooseAt + wait - 1), false)
      assert.equal(llmOrders.shouldChoose('idle', ctx, goal.goalFacts(bot, ctx), ctx.llmChooseAt + wait), true)
      assert.ok(!ctx.llmOrder)
    }
    assert.equal(calls.length, 4, 'one call per ask, no synthesized retry')
  })

  it('rejects impossible answers during a sticky daytime stay instead of treating it as night', async () => {
    const { bot, ctx } = finishedHome()
    ctx.step = 'stay'
    ctx.stepStatus = 'running'
    ctx.stay = { phase: 'hold' }
    assert.equal(llmOrders.shouldChoose('stay', ctx, goal.goalFacts(bot, ctx)), true)
    answer = '{"plan":[{"step":"beds"}]}'
    await choose(bot, ctx)
    assert.ok(!ctx.llmOrder)
    assert.ok(!ctx.taskPlanStep)
    assert.ok(logs.some((l) => l.includes('outcome=invalid')))
  })

  it('starts a feasible prerequisite through the real pin path without filtering its infeasible tail', async () => {
    const { bot, ctx } = ctxWith(true)
    assert.equal(goal.MENU.craft.feasible(goal.goalFacts(bot, ctx), bot, ctx), false)
    answer = '{"plan":[{"step":"gather"},{"step":"craft"}]}'
    await choose(bot, ctx)
    assert.deepEqual(ctx.llmOrder.steps.map((s) => s.step), ['gather', 'craft'])
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'gather')
    await goal.decide(bot, ctx)
    assert.equal(ctx.step, 'gather', 'shared arbiter applies the plan pin')
    assert.equal(ctx.stepPick.source, 'task-plan')
    // The gather prerequisite supplies the batch that makes craft possible.
    bot.inventory.items = () => [{ name: 'oak_log', count: 14 }]
    assert.equal(goal.MENU.craft.feasible(goal.goalFacts(bot, ctx), bot, ctx), true)
  })

  it('normalizes empty-kit build before admission and installs that same expansion', async () => {
    const { bot, ctx } = ctxWith(true)
    assert.equal(goal.MENU.build.feasible(goal.goalFacts(bot, ctx), bot, ctx), false)
    answer = '{"plan":[{"step":"build"}]}'
    await choose(bot, ctx)
    assert.deepEqual(ctx.llmOrder.steps.map((s) => s.step), ['gather', 'craft', 'equip', 'build'])
    llmOrders.tick(bot, ctx)
    await goal.decide(bot, ctx)
    assert.equal(ctx.step, 'gather')
  })

  it('admits pin-only bank without changing live pins or ownership while evaluating the catalog', async () => {
    const { bot, ctx } = ctxWith(true)
    bot.inventory.items = () => [{ name: 'cobblestone', count: 100 }]
    bot.registry.blocksByName.chest = { id: 7 }
    bot.blockAt = () => ({ name: 'chest' })
    bot.findBlocks = () => [pos(0, 64, 0)]
    ctx.castle = { site: pos(0, 64, 0), phase: 'complete' }
    const before = { pin: ctx.taskPlanStep, args: ctx.taskPlanArgs, order: ctx.llmOrder, step: ctx.step }
    const catalog = llmOrders.chooseStepList(bot, ctx)
    assert.match(catalog, /bank: .*can begin now with count=1: yes/)
    assert.deepEqual({ pin: ctx.taskPlanStep, args: ctx.taskPlanArgs, order: ctx.llmOrder, step: ctx.step }, before)
    assert.equal(goal.MENU.bank.feasible(goal.goalFacts(bot, ctx), bot, ctx), false, 'without candidate overlay bank needs a pin')
    answer = '{"plan":[{"step":"bank"}]}'
    await choose(bot, ctx)
    assert.ok(ctx.llmOrder)
    llmOrders.tick(bot, ctx)
    await goal.decide(bot, ctx)
    assert.equal(ctx.step, 'bank')
  })

  it('revalidates world changes during the async call', async () => {
    const { bot, ctx } = ctxWith(true)
    let reply
    const fetch = globalThis.fetch
    globalThis.fetch = async (...args) => { await new Promise((r) => { reply = r }); return fetch(...args) }
    answer = '{"plan":[{"step":"gather"}]}'
    const pending = choose(bot, ctx)
    assert.equal(goal.MENU.gather.feasible(goal.goalFacts(bot, ctx), bot, ctx), true)
    ctx.home = { built: true, v: 1 }
    ctx.gather = { final: 'failed:no-trees', atLogs: 0 } // woodstarve: a built home alone no longer stops the chop; the held chop does
    reply()
    await pending
    assert.ok(!ctx.llmOrder)
    assert.ok(logs.some((l) => l.includes('outcome=invalid')))
  })

  it('ends boundedly without pinning if facts change between admission and start', async () => {
    const { bot, ctx } = ctxWith(true)
    answer = '{"plan":[{"step":"gather"}]}'
    await choose(bot, ctx)
    assert.ok(ctx.llmOrder)
    ctx.home = { built: true, v: 1 }
    ctx.gather = { final: 'failed:no-trees', atLogs: 0 } // woodstarve: a built home alone no longer stops the chop; the held chop does
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.ok(!ctx.taskPlanStep)
    assert.equal(calls.length, 1)
    assert.ok(!logs.some((l) => l.includes('result=done')))
    assert.equal(ctx.llmChooseWait, llmOrders.chooseMinMs() * 2)
  })

  it('defers an answer arriving at night, then rechecks before the daylight pin', async () => {
    const { bot, ctx } = ctxWith(true)
    let reply
    const fetch = globalThis.fetch
    globalThis.fetch = async (...args) => { await new Promise((r) => { reply = r }); return fetch(...args) }
    answer = '{"plan":[{"step":"gather"}]}'
    const pending = choose(bot, ctx)
    bot.time = { timeOfDay: 18000 }
    ctx.step = 'shelter'
    ctx.stepStatus = 'running'
    reply()
    await pending
    assert.ok(ctx.llmOrder, 'night is a defer, not semantic rejection')
    llmOrders.tick(bot, ctx)
    assert.ok(!ctx.taskPlanStep)
    assert.equal(ctx.llmOrder.cur, null)
    bot.time.timeOfDay = 6000
    ctx.step = 'rest'
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'gather')
    assert.equal(calls.length, 1)
  })

  it('keeps the three-miss backstop when a predicate changes after pinning', async () => {
    const { bot, ctx } = ctxWith(true)
    answer = '{"plan":[{"step":"gather"}]}'
    await choose(bot, ctx)
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'gather')
    ctx.home = { built: true, v: 1 }
    for (let i = 0; i < 3; i++) {
      ctx.taskPlanStep = null // final arbiter refused the now-stale pin
      llmOrders.tick(bot, ctx)
    }
    assert.equal(ctx.llmOrder, null)
    assert.ok(!ctx.taskPlanStep)
  })

  for (const command of ['stop', 'follow me', 'do light']) {
    it(`drops the delayed answer after owner ${command}`, async () => {
      const { bot, ctx, ticker } = ctxWith(true)
      let reply
      const fetch = globalThis.fetch
      globalThis.fetch = async (...args) => { await new Promise((r) => { reply = r }); return fetch(...args) }
      answer = '{"plan":[{"step":"gather"}]}'
      const pending = choose(bot, ctx)
      handleChat(bot, ticker, 'P', command)
      const replacement = ctx.llmOrder
      reply()
      await pending
      assert.equal(ctx.llmOrder, replacement)
      assert.ok(!logs.some((l) => l.startsWith('llm choose') && l.includes('outcome=ok')))
    })
  }

  it('explicit player plans retain their refusal/pin semantics', async () => {
    const { bot, ctx } = finishedHome()
    process.env.BOT_LLM_ORDERS = '1'
    answer = '{"plan":[{"step":"beds"}]}'
    await llmOrders.ask(bot, ctx, { text: 'make beds', by: 'P', explicit: true })
    assert.ok(ctx.llmOrder)
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'beds', 'explicit order admission remains shape-only')
  })

  it('keeps an empty startable menu on the ordinary fallback/cooldown', async () => {
    const { bot, ctx } = finishedHome()
    ctx.home.parked = true
    // woodstarve: a log on hand = not wood-starved (the park vetoes explore); the held chop keeps gather out
    bot.inventory.items = () => [{ name: 'oak_log', count: 1 }]
    ctx.gather = { final: 'failed:no-trees', atLogs: 1 }
    // A remembered tree: not wood-starved, so the park still vetoes explore.
    ctx.resources = { items: new Map([['t', { name: 'oak_log', x: 5000, y: 64, z: 5000 }]]) }
    const catalog = llmOrders.chooseStepList(bot, ctx)
    assert.ok(!catalog.includes('count=1: yes'), catalog)
    answer = '{"plan":[]}'
    await choose(bot, ctx)
    assert.ok(!ctx.llmOrder)
    for (let i = 0; i < 10; i++) {
      llmOrders.tick(bot, ctx)
      assert.equal(llmOrders.shouldChoose('idle', ctx, goal.goalFacts(bot, ctx)), false)
    }
    assert.equal(calls.length, 1)
    assert.ok(!ctx.taskPlanStep)
  })

  it('evaluates an injected promoted skill with its candidate count, preserving enable/ban gates', async (t) => {
    const fs = require('node:fs')
    const os = require('node:os')
    const path = require('node:path')
    const skills = require('../src/skills')
    const { BEHAVIOURS } = require('../src/behaviours')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chooser-skill-'))
    const previous = process.env.BOT_SKILLS
    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true })
      if (previous === undefined) delete process.env.BOT_SKILLS
      else process.env.BOT_SKILLS = previous
    })
    fs.writeFileSync(path.join(dir, 'chooser_fixture.js'), '/* skill {"name":"chooser_fixture","description":"ordered count fixture","kind":"step","body":"any"} */\nfunction feasible(facts) { return facts.pinned === "chooser_fixture" && facts.pinCount === 3 }\nfunction run() { return "failed:fixture" }\n')
    process.env.BOT_SKILLS = '1'
    skills.load({ BOT_SKILLS: '1' }, { force: true, promotedDir: dir })
    const { bot, ctx } = ctxWith(true)
    const order = { explicit: true, steps: [{ step: 'light' }], i: 0 }
    const args = { step: 'light', count: 8, by: 'P' }
    ctx.llmOrder = order
    ctx.taskPlanStep = 'light'
    ctx.taskPlanArgs = args
    const ownedStep = ctx.step
    const catalog = llmOrders.chooseStepList(bot, ctx)
    assert.match(catalog, /chooser_fixture: .*count=1: no/)
    assert.equal(ctx.llmOrder, order)
    assert.equal(ctx.taskPlanArgs, args)
    assert.equal(ctx.taskPlanStep, 'light')
    assert.equal(ctx.step, ownedStep)
    assert.equal(order.explicit, true)
    ctx.llmOrder = null
    ctx.taskPlanStep = null
    ctx.taskPlanArgs = null
    answer = '{"plan":[{"step":"chooser_fixture","count":3}]}'
    await choose(bot, ctx)
    assert.ok(ctx.llmOrder, 'candidate overlay supplies count=3')
    llmOrders.tick(bot, ctx)
    await goal.decide(bot, ctx)
    assert.equal(ctx.step, 'chooser_fixture')
    assert.equal(ctx.taskPlanArgs.count, 3)
    llmOrders.cancel(ctx)
    process.env.BOT_SKILLS = '0'
    assert.ok(!llmOrders.workSteps().includes('chooser_fixture'))
    process.env.BOT_SKILLS = '1'
    await choose(bot, ctx)
    process.env.BOT_SKILLS = '0'
    llmOrders.tick(bot, ctx)
    assert.ok(!ctx.llmOrder, 'disabling a skill before start prevents a pin')
    assert.ok(!ctx.taskPlanStep)
    process.env.BOT_SKILLS = '1'
    for (let i = 0; i < skills.BAN_FAILS; i++) {
      ctx.stepGen = (ctx.stepGen || 0) + 1
      BEHAVIOURS.chooser_fixture(bot, ctx)
    }
    assert.equal(goal.MENU.chooser_fixture.feasible({ pinned: 'chooser_fixture', pinCount: 3 }), false)
    await choose(bot, ctx)
    assert.ok(!ctx.llmOrder, 'banned registered skill is never admitted')
  })
})

// idkcraft-a5xy: the chooser pushes a need onto the bring goal stack for
// the bot itself; the solved need un-parks a watchdog-parked castle.
describe('chooser need step', () => {
  // setBring is faked (no world); clearTaskParks is the real orders seam.
  function fakeTicker(ctx, real) {
    const t = { calls: 0, setBring({ name, want, by, chestFirst }) { if (chestFirst) return 'no chest'; ctx.bring = { kind: 'item', name, want, by } }, clearTaskParks() { t.calls++; return real.clearTaskParks() } }
    return t
  }
  const needAsk = (bot, ctx, ticker) => llmOrders.ask(bot, ctx, { text: 'choose work: castle-stalled', by: 'self', ticker, explicit: false, choose: { regime: 'castle-stalled', trigger: 'idle' } })
  const finish = (ctx, outcome = 'done') => { ctx.bring = null; ctx.bringEnd = { at: Date.now() + 1, outcome } }
  function world(park) {
    const w = ctxWith(true)
    w.items = []
    w.bot.inventory.items = () => w.items
    w.ctx.castle = { site: pos(10, 64, 10), parked: true, ...(park ? { taskPark: park } : {}) }
    w.fake = fakeTicker(w.ctx, w.ticker)
    return w
  }

  it('validates need only with opts.need', () => {
    const plan = { plan: [{ step: 'need', item: 'minecraft:torch', count: 16 }] }
    assert.match(llmOrders.validatePlan(plan, ['light'], { maxSteps: 3, allowOrders: false }).error, /no step/)
    const ok = llmOrders.validatePlan(plan, ['light'], { maxSteps: 3, allowOrders: false, need: true })
    assert.deepEqual(ok.steps.map((s) => [s.step, s.item, s.count]), [['need', 'torch', 16]])
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'acquire', item: 'torch' }] }, ['light'], { maxSteps: 3, allowOrders: false, need: true }).error, /no step/)
  })

  it('a need plan installs a self goal stack, its acquire done un-parks an auto castle park', async () => {
    const { bot, ctx, items, fake } = world({ at: 1, auto: true, diag: 'torch' })
    answer = '{"plan":[{"step":"need","item":"torch","count":16,"done":"16 torches held"},{"step":"light"}],"need":"craft torches"}'
    needAsk(bot, ctx, fake)
    await flush()
    const o = ctx.llmOrder
    assert.ok(o, JSON.stringify(logs))
    assert.ok(logs.some((l) => l.includes('outcome=ok plan=need torch 16')), JSON.stringify(logs))
    assert.equal(o.bringGoal.self, true)
    assert.deepEqual(o.bringGoal.stack, [{ item: 'torch', count: 16 }])
    assert.deepEqual(o.steps.map((s) => s.step), ['acquire'])
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.bring.name, 'torch', 'acquire started the bring ladder')
    assert.equal(ctx.bring.self, true)
    finish(ctx)
    items.push({ name: 'torch', count: 16 })
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.llmOrder, null)
    assert.equal(ctx.castle.parked, false)
    assert.equal(ctx.castle.taskPark, null)
    assert.equal(fake.calls, 1)
    assert.ok(!bot.lines.some((l) => l.startsWith('tossed')), bot.lines.join('|'))
  })

  it('a self need for cooked_beef runs the food (hunt) ladder and any edible meets it', async () => {
    const { bot, ctx, items, fake } = world({ at: 1, auto: true, diag: 'food' })
    answer = '{"plan":[{"step":"need","item":"cooked_beef","count":2}]}'
    needAsk(bot, ctx, fake)
    await flush()
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.bring.name, 'food', 'cooked_* maps to the food ladder')
    finish(ctx)
    items.push({ name: 'beef', count: 2 })
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.llmOrder, null)
    assert.equal(fake.calls, 1)
  })

  it('a day-latched park (auto:false) and an owner park stay parked', async () => {
    for (const park of [{ at: 1, auto: false, diag: 'x' }, null]) {
      const { bot, ctx, items, fake } = world(park)
      answer = '{"plan":[{"step":"need","item":"torch","count":3}]}'
      needAsk(bot, ctx, fake)
      await flush()
      llmOrders.tick(bot, ctx, Date.now())
      finish(ctx)
      items.push({ name: 'torch', count: 3 })
      llmOrders.tick(bot, ctx, Date.now())
      assert.equal(ctx.llmOrder, null)
      assert.equal(ctx.castle.parked, true)
      assert.deepEqual(ctx.castle.taskPark || null, park)
    }
  })

  it('an already-held need keeps the FSM pick: no plan, no unpark, backoff doubles', async () => {
    const { bot, ctx, items, fake } = world({ at: 1, auto: true, diag: 'x' })
    items.push({ name: 'torch', count: 20 })
    answer = '{"plan":[{"step":"need","item":"torch","count":16}]}'
    needAsk(bot, ctx, fake)
    const wait = ctx.llmChooseWait
    await flush()
    assert.ok(!ctx.llmOrder)
    assert.ok(logs.some((l) => l.includes('outcome=held') && l.includes("err=\"need already held torch\"")), JSON.stringify(logs))
    assert.equal(ctx.castle.parked, true)
    assert.equal(fake.calls, 0)
    assert.equal(ctx.llmChooseWait, wait * 2)
  })

  it('h0lo.43: castle word clear refuses an unowed need and expires the castle holds', async () => {
    const { bot, ctx, fake } = world({ at: 1, auto: true, diag: 'x' })
    const now = Date.now()
    ctx.castle.blocked = { '1:2': { tries: 1, until: now + 60000, why: 'unreachable' }, '1:3': { tries: 3, until: now + 60000, retired: true, why: 'unreachable' }, '1:4': { tries: 1, until: now + 60000, why: 'lava' } }
    const real = goal.goalFacts
    goal.goalFacts = (...a) => ({ ...real(...a), castle: 'clear' })
    try {
      answer = '{"plan":[{"step":"need","item":"cobblestone","count":16}]}'
      needAsk(bot, ctx, fake)
      await flush()
    } finally { goal.goalFacts = real }
    assert.ok(!ctx.llmOrder)
    assert.ok(logs.some((l) => l.includes('err="need not owed cobblestone"')), JSON.stringify(logs))
    assert.ok(ctx.castle.blocked['1:2'].until <= Date.now())
    assert.ok(ctx.castle.blocked['1:3'].until > Date.now(), 'retired cells stay')
    assert.ok(ctx.castle.blocked['1:4'].until > Date.now(), 'non-reach holds stay')
    assert.equal(ctx.castleScanAt, 0)
  })

  for (const item of ['bread', 'food']) {
    it(`need ${item} ends done with any edible held`, async () => {
      const { bot, ctx, items, fake } = world({ at: 1, auto: true, diag: 'x' })
      answer = `{"plan":[{"step":"need","item":"${item}","count":3}]}`
      needAsk(bot, ctx, fake)
      await flush()
      assert.ok(ctx.llmOrder, JSON.stringify(logs))
      llmOrders.tick(bot, ctx, Date.now())
      finish(ctx)
      items.push({ name: 'beef', count: 4 })
      llmOrders.tick(bot, ctx, Date.now())
      assert.equal(ctx.llmOrder, null)
      assert.equal(ctx.castle.parked, false)
    })
  }

  it('validateBringPlan on a self root: bring rejected, acquire root accepted', () => {
    const g = { item: 'torch', remaining: 16, self: true, stack: [{ item: 'torch', count: 16 }] }
    const plan = (step) => llmOrders.validatePlan({ plan: [{ step, item: 'torch', count: 16 }] }, ['light'], { bring: true })
    assert.match(llmOrders.validateBringPlan(plan('bring'), g).error, /bring target mismatch/)
    assert.deepEqual(llmOrders.validateBringPlan(plan('acquire'), g).steps.map((s) => s.step), ['acquire'])
    assert.match(llmOrders.validateBringPlan(plan('acquire'), { ...g, self: false }).error, /acquire target mismatch/)
  })

  it('chain: acquire fails -> need coal -> acquire coal -> pop -> acquire torch -> done -> unpark', async () => {
    const { bot, ctx, items, fake } = world({ at: 1, auto: true, diag: 'torch' })
    const step = async (next) => { answer = next; llmOrders.tick(bot, ctx, Date.now()); await flush() }
    answer = '{"plan":[{"step":"need","item":"torch","count":16}]}'
    needAsk(bot, ctx, fake)
    await flush()
    ctx.llmChooseEp = null // stack mechanics only: 4 LLM calls exceed the 8hpy.2 episode cap (tested below)
    llmOrders.tick(bot, ctx, Date.now()) // acquire torch starts
    finish(ctx, 'refused')
    await step('{"plan":[{"step":"need","item":"coal","count":2}]}') // fails -> replan
    assert.equal(ctx.llmOrder.steps[0].step, 'need')
    await step('{"plan":[{"step":"acquire","item":"coal","count":2}]}') // pushes coal -> replan
    assert.deepEqual(ctx.llmOrder.bringGoal.stack.map((x) => x.item), ['torch', 'coal'])
    llmOrders.tick(bot, ctx, Date.now()) // acquire coal starts
    assert.equal(ctx.bring.name, 'coal')
    finish(ctx)
    items.push({ name: 'coal', count: 2 })
    await step('{"plan":[{"step":"acquire","item":"torch","count":16}]}') // pop coal -> replan
    assert.deepEqual(ctx.llmOrder.bringGoal.stack.map((x) => x.item), ['torch'])
    llmOrders.tick(bot, ctx, Date.now()) // acquire torch starts
    assert.equal(ctx.bring.name, 'torch')
    finish(ctx)
    items.push({ name: 'torch', count: 16 })
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.llmOrder, null)
    assert.equal(fake.calls, 1)
    assert.equal(ctx.castle.parked, false)
  })
})

// 8hpy.2: JEV ranks a deterministic candidate list first; the LLM only when
// JEV has no confident pick or nothing is listed, once per stall episode.
describe('chooser JEV-first tier', () => {
  const { JEV_ENDPOINT } = require('../src/brain')
  let jevAns
  let jevCalls
  let llmCalls
  let savedJev
  beforeEach(() => {
    savedJev = process.env.TYPESAFE_API_KEY
    process.env.TYPESAFE_API_KEY = 'test-jev'
    jevCalls = []
    llmCalls = 0
    jevAns = null
    const llmFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (url === JEV_ENDPOINT) {
        const body = JSON.parse(init.body)
        jevCalls.push(body)
        const keys = Object.keys(body.questions.action.criteria)
        const a = jevAns ? jevAns(keys) : { choice: keys[0], confidence: 0.9 }
        return { ok: true, json: async () => ({ answers: { action: a } }) }
      }
      llmCalls++
      return llmFetch(url, init)
    }
  })
  afterEach(() => {
    if (savedJev === undefined) delete process.env.TYPESAFE_API_KEY
    else process.env.TYPESAFE_API_KEY = savedJev
  })
  // Castle stalled on torches with none held: a need_torch candidate.
  function torchCastle() {
    const w = ctxWith(true)
    w.ctx.castle = { site: pos(10, 64, 10), progress: { done: 2041, total: 2048 } }
    w.ctx.castleWord = { kind: 'torch', left: 7 }
    return w
  }
  const ask = (bot, ctx) => llmOrders.ask(bot, ctx, { text: 'choose work: castle-stalled', by: 'self', explicit: false, choose: { regime: 'castle-stalled', trigger: 'idle' } })

  it('lists castle and food needs from facts', () => {
    const { bot, ctx } = torchCastle()
    bot.health = 4
    const c = llmOrders.chooseCandidates(bot, ctx, goal.goalFacts(bot, ctx))
    assert.ok(c.some((x) => x.id === 'need_torch' && x.count === 7), JSON.stringify(c))
    assert.ok(c.some((x) => x.id === 'need_food'), JSON.stringify(c))
  })

  it('JEV picks a need candidate: acquire installed, 0 LLM fetches', async () => {
    const { bot, ctx } = torchCastle()
    bot.health = 4 // a second candidate: JEV is really asked
    jevAns = () => ({ choice: 'need_torch', confidence: 0.8 })
    ask(bot, ctx)
    await flush()
    assert.equal(jevCalls.length, 1)
    assert.equal(llmCalls, 0)
    assert.ok(ctx.llmOrder && ctx.llmOrder.bringGoal && ctx.llmOrder.bringGoal.item === 'torch', JSON.stringify(logs))
    assert.ok(logs.some((l) => /^choose tier=jev pick=need_torch candidates=\d+/.test(l)), JSON.stringify(logs))
  })

  it('JEV unsure: exactly 1 LLM call; a second stall in the same episode: 0 more', async () => {
    const { bot, ctx } = torchCastle()
    ctx.castleWord = { kind: 'stairs', left: 4 } // two candidates: JEV is really asked
    bot.health = 4
    jevAns = (keys) => ({ choice: keys[0], confidence: 0.3 })
    ask(bot, ctx)
    await flush()
    assert.equal(jevCalls.length, 1)
    assert.equal(llmCalls, 1)
    assert.ok(logs.some((l) => l.startsWith('choose tier=llm')), JSON.stringify(logs))
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 1, 'same episode: no second LLM call')
    assert.ok(logs.some((l) => l.startsWith('choose tier=none')), JSON.stringify(logs))
    ctx.castle.progress = { done: 2042, total: 2048 } // progress = new episode
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 2)
  })

  it('keeps the castle planks need generic and crafts with wood acquired after choosing', async () => {
    const { bot, ctx, ticker } = torchCastle()
    bot.registry = require('minecraft-data')('26.1.2')
    const { Recipe } = require('prismarine-recipe')(bot.registry)
    bot.recipesAll = (id, metadata) => Recipe.find(id, metadata)
    const items = []
    bot.inventory.items = () => items
    ctx.castleWord = { kind: 'planks', left: 8 }
    bot.health = 4 // a second candidate makes JEV choose
    jevAns = () => ({ choice: 'need_planks', confidence: 0.8 })
    llmOrders.ask(bot, ctx, { text: 'choose work: castle-stalled', by: 'self', ticker, explicit: false, choose: { regime: 'castle-stalled', trigger: 'idle' } })
    await flush()
    assert.equal(llmCalls, 0)
    assert.equal(ctx.llmOrder?.bringGoal.item, 'planks', JSON.stringify(logs))
    items.push({ name: 'spruce_log', count: 2 })
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.bring?.craftTarget, 'spruce_planks')
    assert.equal(ctx.bring?.craftCount, 8)
  })

  it('offers family needs for logs, doors, fences and gates with an empty pack', () => {
    const { bot, ctx } = torchCastle()
    bot.registry = require('minecraft-data')('26.1.2')
    for (const [kind, item] of [['frame', 'log'], ['door', 'door'], ['fence', 'fence'], ['gate', 'fence_gate']]) {
      ctx.castleWord = { kind, left: 3 }
      const needs = llmOrders.chooseCandidates(bot, ctx, goal.goalFacts(bot, ctx)).filter((c) => c.step === 'need')
      assert.deepEqual(needs.map((c) => [c.item, c.count]), [[item, 3]])
    }
  })

  it('accepts wooden fittings from the LLM fallback and looks for any logs', async () => {
    for (const [kind, item] of [['door', 'door'], ['fence', 'fence'], ['gate', 'fence_gate']]) {
      const { bot, ctx, ticker } = torchCastle()
      bot.registry = require('minecraft-data')('26.1.2')
      const { Recipe } = require('prismarine-recipe')(bot.registry)
      bot.recipesAll = (id, metadata) => Recipe.find(id, metadata)
      ctx.castleWord = { kind, left: 1 }
      bot.health = 4
      jevAns = () => ({ choice: `need_${item}`, confidence: 0.1 })
      answer = JSON.stringify({ plan: [{ step: 'need', item, count: 1 }] })
      llmOrders.ask(bot, ctx, { text: 'choose work: castle-stalled', by: 'self', ticker, explicit: false, choose: { regime: 'castle-stalled', trigger: 'idle' } })
      await flush()
      assert.equal(ctx.llmOrder?.bringGoal.item, item)
      llmOrders.tick(bot, ctx, Date.now())
      assert.equal(ctx.bring?.name, 'logs', JSON.stringify(logs))
      assert.equal(ctx.bring?.parent.name, item)
      const gathered = ctx.bring.want
      bot.inventory.items = () => [{ name: 'spruce_log', count: gathered }]
      require('../src/behaviours/bringitem').resumeSub(bot, ctx, ctx.bring)
      assert.equal(ctx.bring?.craftTarget, `spruce_${item}`)
    }
  })

  it('hunts any logs when the pack has no wood for the planks need', async () => {
    const { bot, ctx, ticker } = torchCastle()
    bot.registry = require('minecraft-data')('26.1.2')
    const { Recipe } = require('prismarine-recipe')(bot.registry)
    bot.recipesAll = (id, metadata) => Recipe.find(id, metadata)
    ctx.castleWord = { kind: 'planks', left: 16 }
    bot.health = 4
    jevAns = () => ({ choice: 'need_planks', confidence: 0.8 })
    llmOrders.ask(bot, ctx, { text: 'choose work: castle-stalled', by: 'self', ticker, explicit: false, choose: { regime: 'castle-stalled', trigger: 'idle' } })
    await flush()
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.bring?.name, 'logs')
    assert.equal(ctx.bring?.parent.name, 'planks')
    assert.equal(ctx.bring?.craftCount, 16)
    assert.ok(ctx.bring?.want >= 4)
    bot.inventory.items = () => [{ name: 'spruce_log', count: ctx.bring.want }]
    require('../src/behaviours/bringitem').resumeSub(bot, ctx, ctx.bring)
    assert.equal(ctx.bring?.phase, 'craft')
    assert.equal(ctx.bring?.name, 'planks')
    assert.equal(ctx.bring?.craftTarget, 'spruce_planks')
  })

  it('finds a non-birch log for a frame need through the real bring order', async () => {
    const { bot, ctx, ticker } = torchCastle()
    const Vec3 = require('vec3').Vec3
    const tree = new Vec3(3, 64, 0)
    bot.registry = require('minecraft-data')('26.1.2')
    const log = bot.registry.blocksByName.spruce_log
    bot.findBlocks = ({ matching }) => matching.includes(log.id) ? [tree] : []
    bot.blockAt = (p) => {
      const d = Math.hypot(p.x - tree.x, p.y - tree.y, p.z - tree.z)
      if (d === 0) return { name: log.name, type: log.id, position: tree }
      return d <= 1 ? { name: 'air', position: p } : null
    }
    ctx.castleWord = { kind: 'frame', left: 3 }
    bot.health = 4
    jevAns = () => ({ choice: 'need_log', confidence: 0.8 })
    llmOrders.ask(bot, ctx, { text: 'choose work: castle-stalled', by: 'self', ticker, explicit: false, choose: { regime: 'castle-stalled', trigger: 'idle' } })
    await flush()
    llmOrders.tick(bot, ctx, Date.now())
    assert.equal(ctx.bring?.kind, 'block', JSON.stringify(logs))
    assert.equal(ctx.bring?.name, 'log')
    assert.equal(ctx.bring?.drop, 'spruce_log')
    assert.equal(ctx.bring?.self, true)
  })

  it('counts mixed wood toward a need and excludes iron doors', () => {
    const { bot, ctx } = torchCastle()
    bot.registry = require('minecraft-data')('26.1.2')
    const items = [{ name: 'spruce_planks', count: 1 }, { name: 'birch_planks', count: 1 }]
    bot.inventory.items = () => items
    ctx.castleWord = { kind: 'planks', left: 2 } // at the castle's planks reserve, so addNeed checks the aggregate
    const candidate = () => llmOrders.chooseCandidates(bot, ctx, goal.goalFacts(bot, ctx)).find((c) => c.step === 'need')?.item
    assert.equal(candidate(), undefined)
    ctx.castleWord = { kind: 'door', left: 1 }
    items.push({ name: 'iron_door', count: 1 })
    assert.equal(candidate(), 'door')
    items.push({ name: 'spruce_door', count: 1 })
    assert.equal(candidate(), undefined)
  })

  it('need_food picked: acquire on the generic food route', async () => {
    const { bot, ctx } = torchCastle()
    bot.health = 4
    jevAns = () => ({ choice: 'need_food', confidence: 0.8 })
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 0)
    assert.equal(ctx.llmOrder && ctx.llmOrder.bringGoal.item, 'food', JSON.stringify(logs))
  })

  it('JEV picks something not in the menu: no install, LLM fallback', async () => {
    const { bot, ctx } = torchCastle()
    bot.health = 4
    jevAns = () => ({ choice: 'flat', confidence: 0.99 })
    ask(bot, ctx)
    await flush()
    assert.equal(jevCalls.length, 1)
    assert.equal(llmCalls, 1)
    assert.ok(!logs.some((l) => l.startsWith('choose tier=jev')), JSON.stringify(logs))
  })

  it('an unrelated pack change keeps the episode; a needed item starts a new one', async () => {
    const { bot, ctx } = torchCastle()
    const items = []
    bot.inventory.items = () => items
    bot.health = 4 // need_food keeps JEV a real (unsure) choice once torch is held
    jevAns = (keys) => ({ choice: keys[0], confidence: 0.1 })
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 1)
    items.push({ name: 'dirt', count: 5 })
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 1, 'dirt: same episode')
    items.push({ name: 'torch', count: 1 })
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 2, 'torch for need_torch: new episode')
  })

  it('JEV picks a work step: installs it as steps[0]', async () => {
    const { bot, ctx } = torchCastle()
    ctx.castleWord = null
    jevAns = (keys) => ({ choice: keys.includes('gather') ? 'gather' : keys[0], confidence: 0.9 })
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 0)
    assert.equal(ctx.llmOrder && ctx.llmOrder.steps[0].step, 'gather', JSON.stringify(logs))
  })

  it('a held castle need item is not a candidate', () => {
    const { bot, ctx } = torchCastle()
    bot.inventory.items = () => [{ name: 'torch', count: 1 }]
    const c = llmOrders.chooseCandidates(bot, ctx, goal.goalFacts(bot, ctx))
    assert.ok(!c.some((x) => x.step === 'need'), JSON.stringify(c))
  })

  it('JEV fetch rejects: exactly 1 LLM call', async () => {
    const { bot, ctx } = torchCastle()
    bot.health = 4
    const inner = globalThis.fetch
    globalThis.fetch = async (url, init) => url === JEV_ENDPOINT ? { ok: false, status: 500 } : inner(url, init)
    ask(bot, ctx)
    await flush()
    assert.equal(llmCalls, 1)
  })

  it('a JEV pick is not re-picked in the episode; all tried -> LLM once', async () => {
    const { bot, ctx } = torchCastle()
    bot.health = 4
    jevAns = (keys) => ({ choice: keys.find((k) => k.startsWith('need_')) || keys[0], confidence: 0.9 })
    ask(bot, ctx)
    await flush()
    const first = ctx.llmOrder.bringGoal.item
    ctx.llmOrder = null // the pick failed
    ask(bot, ctx)
    await flush()
    assert.notEqual(ctx.llmOrder.bringGoal.item, first)
    assert.ok(!Object.keys(jevCalls[1].questions.action.criteria).includes(`need_${first}`))
    assert.equal(llmCalls, 0)
    // drop the work steps: only the two needs, both tried now
    const saved = llmOrders.workSteps().map((id) => [id, goal.MENU[id].feasible])
    for (const [id] of saved) goal.MENU[id].feasible = () => false
    try {
      ctx.llmOrder = null
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 1)
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 1, 'episode budget spent')
    } finally { for (const [id, f] of saved) goal.MENU[id].feasible = f }
  })

  it('a failed JEV need makes no LLM replan', async () => {
    const { bot, ctx } = torchCastle()
    bot.health = 4
    const ticker = { setBring({ name, want, by, chestFirst }) { if (chestFirst) return 'no chest'; ctx.bring = { kind: 'item', name, want, by } }, clearTaskParks() {} }
    jevAns = () => ({ choice: 'need_torch', confidence: 0.9 })
    llmOrders.ask(bot, ctx, { text: 'choose work: castle-stalled', by: 'self', ticker, explicit: false, choose: { regime: 'castle-stalled', trigger: 'idle' } })
    await flush()
    const o = ctx.llmOrder
    for (let i = 0; i < 6 && ctx.llmOrder === o; i++) {
      llmOrders.tick(bot, ctx, Date.now())
      ctx.bring = null
      ctx.bringEnd = { at: Date.now() + 1, outcome: 'refused' }
      llmOrders.tick(bot, ctx, Date.now())
      await flush()
    }
    assert.equal(llmCalls, 0, JSON.stringify(logs))
    assert.notEqual(ctx.llmOrder, o, 'the JEV need ended')
  })

  it('a transient LLM error does not use up the episode', async () => {
    const { bot, ctx } = finishedHome()
    const inner = globalThis.fetch
    let fail = true
    globalThis.fetch = async (url, init) => {
      if (url !== JEV_ENDPOINT && fail) { fail = false; llmCalls++; return { ok: false, status: 529 } }
      return inner(url, init)
    }
    const saved = llmOrders.workSteps().map((id) => [id, goal.MENU[id].feasible])
    for (const [id] of saved) goal.MENU[id].feasible = () => false
    try {
      ask(bot, ctx)
      await flush()
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 2)
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 2)
    } finally { for (const [id, f] of saved) goal.MENU[id].feasible = f }
  })

  it('an LLM-chosen need that keeps pushing prerequisites stops at 2 LLM calls', async () => {
    const { bot, ctx } = finishedHome()
    const ticker = { setBring({ name, want, by, chestFirst }) { if (chestFirst) return 'no chest'; ctx.bring = { kind: 'item', name, want, by } }, clearTaskParks() {} }
    const saved = llmOrders.workSteps().map((id) => [id, goal.MENU[id].feasible])
    for (const [id] of saved) goal.MENU[id].feasible = () => false
    const chain = ['torch', 'coal', 'stick', 'oak_planks', 'oak_log', 'iron_ore']
    let n = 0
    answer = '{"plan":[{"step":"need","item":"torch","count":4}]}'
    try {
      llmOrders.ask(bot, ctx, { text: 'choose work: no-order', by: 'self', ticker, explicit: false, choose: { regime: 'no-order', trigger: 'idle' } })
      await flush()
      for (let i = 0; i < 8 && ctx.llmOrder; i++) {
        answer = `{"plan":[{"step":"need","item":"${chain[++n]}","count":1}]}`
        llmOrders.tick(bot, ctx, Date.now())
        ctx.bring = null
        ctx.bringEnd = { at: Date.now() + 1, outcome: 'refused' }
        llmOrders.tick(bot, ctx, Date.now())
        await flush()
      }
    } finally { for (const [id, f] of saved) goal.MENU[id].feasible = f }
    assert.equal(llmCalls, 2, JSON.stringify(logs))
    assert.ok(logs.some((l) => l.includes('result=failed:episode llm budget')), JSON.stringify(logs))
  })

  it('episode resets on cancel and on time; a lost need item does not reset it', async () => {
    const { bot, ctx } = finishedHome()
    const items = [{ name: 'bread', count: 2 }]
    bot.inventory.items = () => items
    const saved = llmOrders.workSteps().map((id) => [id, goal.MENU[id].feasible])
    for (const [id] of saved) goal.MENU[id].feasible = () => false
    try {
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 1)
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 1, 'same episode')
      llmOrders.cancel(ctx)
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 2, 'cancel starts a new episode')
      ctx.llmChooseEp.items = ['bread']
      ctx.llmChooseEp.held = 2
      items[0].count = 1 // ate one: not progress
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 2, 'a loss keeps the episode')
      assert.equal(ctx.llmChooseEp.held, 1)
      ctx.llmChooseEp.at -= 31 * 60 * 1000
      ask(bot, ctx)
      await flush()
      assert.equal(llmCalls, 3, 'an old episode expires')
    } finally { for (const [id, f] of saved) goal.MENU[id].feasible = f }
  })

  it('a JEV pick gone infeasible during the await is dropped', async () => {
    const { bot, ctx } = torchCastle()
    ctx.castleWord = null
    const f = goal.MENU.gather.feasible
    bot.health = 4 // a second candidate: JEV is really asked
    jevAns = () => { goal.MENU.gather.feasible = () => false; return { choice: 'gather', confidence: 0.9 } }
    try {
      ask(bot, ctx)
      await flush()
    } finally { goal.MENU.gather.feasible = f }
    assert.ok(logs.some((l) => l.startsWith('choose jev stale pick=gather')), JSON.stringify(logs))
    assert.ok(!(ctx.llmOrder && ctx.llmOrder.steps && ctx.llmOrder.steps[0].step === 'gather'))
  })

  it('no candidates: no JEV call, LLM once', async () => {
    const { bot, ctx } = ctxWith(true)
    const saved = llmOrders.workSteps().map((id) => [id, goal.MENU[id].feasible])
    for (const [id] of saved) goal.MENU[id].feasible = () => false
    try {
      assert.deepEqual(llmOrders.chooseCandidates(bot, ctx, goal.goalFacts(bot, ctx)), [])
      ask(bot, ctx)
      await flush()
    } finally { for (const [id, f] of saved) goal.MENU[id].feasible = f }
    assert.equal(jevCalls.length, 0)
    assert.equal(llmCalls, 1)
    assert.ok(logs.some((l) => l.startsWith('choose tier=llm') && l.includes('candidates=0')), JSON.stringify(logs))
  })
})

describe('chooser plan tolerance (castle-stalled invalid)', () => {
  it('maps mine->castlefetch, keeps the valid head, names the reject reason', () => {
    const works = [...llmOrders.WORK_STEPS]
    const opts = { maxSteps: llmOrders.CHOOSE_MAX_STEPS, allowOrders: false, need: true }
    const reply = '{"plan":[{"step":"mine","count":1},{"step":"chop wood"},{"step":"build_castle"}],"why":"stone","need":"stone supply"}'
    const r = llmOrders.validatePlan(JSON.parse(reply), works, opts)
    assert.deepEqual(r.steps.map((s) => s.step), ['castlefetch', 'gather'])
    assert.match(r.dropped, /no step "build_castle"/)
    const bad = llmOrders.validatePlan({ plan: [{ step: 'build_castle' }] }, works, opts)
    assert.match(bad.error, /no step/)
    // orders stay strict
    assert.ok(llmOrders.validatePlan({ plan: [{ step: 'craft' }, { step: 'mine' }] }, works).error)
  })
})
