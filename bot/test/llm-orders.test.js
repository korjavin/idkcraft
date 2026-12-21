'use strict'

// LLM orders (idkcraft-vf8e.6): BOT_LLM_ORDERS=1 sends an unparsed player
// line (or an unknown bring name, or `plan <order>`) to ONE Messages-API call;
// the JSON plan runs over whitelisted steps — chat orders re-fed through
// handleChat, MENU work steps pinned via ctx.taskPlanStep. Flag off: chat is
// unchanged and no fetch happens. Fake fetch only (Messages API shape).

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { handleChat, createTicker } = require('../src/index')
const llmOrders = require('../src/llm-orders')
const bringbase = require('../src/behaviours/bringbase')
const { resetLlmBudget, LLM_MODEL } = require('../src/brain')
const { nextStepGen, stepDone, stepFailed } = require('../src/step')

function pos(x, y, z) {
  const p = { x, y, z, distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z), clone() { return pos(p.x, p.y, p.z) } }
  return p
}

// Fake of the mineflayer Bot surface (github.com/PrismarineJS/mineflayer docs/api.md)
// that llm-orders/chat touch: bot.username, bot.entities, bot.health, bot.food,
// bot.entity.position/onGround, bot.registry.blocksByName/itemsByName (minecraft-data),
// bot.players[name].entity, bot.inventory.items(), bot.toss(), bot.chat(); plus
// bot.pathfinder.goal/setGoal()/isMoving() from mineflayer-pathfinder. No events are
// emitted — chat is driven by calling handleChat directly, like the 'chat' event handler.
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
beforeEach(() => {
  saved = { on: process.env.BOT_LLM_ORDERS, key: process.env.ANTHROPIC_API_KEY }
  process.env.BOT_LLM_ORDERS = '1'
  process.env.ANTHROPIC_API_KEY = 'test-key'
  resetLlmBudget()
  calls = []
  answer = '{"plan":[]}'
  origFetch = globalThis.fetch
  // Fake of the Anthropic Messages API (docs.anthropic.com/en/api/messages):
  // brain.llmCall POSTs https://api.anthropic.com/v1/messages with headers
  // x-api-key, anthropic-version: 2023-06-01 and content-type: application/json,
  // JSON body {model, max_tokens, system, messages}. The reply mirrors the real
  // 200 response: {id, type:'message', role:'assistant', model,
  // content:[{type:'text', text}], stop_reason, usage:{input_tokens, output_tokens}}.
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return {
      ok: true,
      json: async () => ({ id: 'msg_x', type: 'message', role: 'assistant', model: LLM_MODEL, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 40 } }),
    }
  }
  origLog = console.log
  console.log = () => {}
})
afterEach(() => {
  globalThis.fetch = origFetch
  console.log = origLog
  resetLlmBudget()
  for (const [k, v] of [['BOT_LLM_ORDERS', saved.on], ['ANTHROPIC_API_KEY', saved.key]]) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('llm orders: flag off', () => {
  it('unparsed and unknown-bring lines behave as before, no model call', async () => {
    delete process.env.BOT_LLM_ORDERS
    const bot = mockBot()
    const ticker = tickerFor(bot)
    handleChat(bot, ticker, 'P', 'get me a bucket of water')
    handleChat(bot, ticker, 'P', 'plan light up the house')
    handleChat(bot, ticker, 'P', 'bring me 8 torches')
    await flush()
    assert.deepEqual(bot.lines, ['unknown item: 8_torches'])
    assert.equal(calls.length, 0)
    assert.ok(!bot._tickerCtx.llmOrder && !bot._tickerCtx.llmAsk)
  })
  it('no API key = off', () => {
    delete process.env.ANTHROPIC_API_KEY
    assert.equal(llmOrders.enabled(), false)
  })
})

describe('llm orders: plan validation', () => {
  const works = ['light', 'gear']
  it('whitelist: an unknown step refuses the whole plan', () => {
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'light' }, { step: 'nuke' }] }, works).error, /no step "nuke"/)
  })
  it('items are registry ids, counts 1..64', () => {
    assert.deepEqual(llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'Water Bucket', count: 2, done: 'two  buckets' }] }, works).steps,
      [{ step: 'bring', item: 'water_bucket', count: 2, done: 'two buckets' }])
    assert.ok(llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'a;b' }] }, works).error)
    assert.ok(llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'torch', count: 500 }] }, works).error)
    // codex: bring clamps to WANT_MAX (16) — 32 refuses, never delivers 16 and says done
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'torch', count: 32 }] }, works).error, /bring count 32/)
    assert.equal(llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'torch', count: 16 }] }, works).steps[0].count, 16)
    // h0lo.41: a need/acquire asking the full missing total clamps to the cap instead of invalidating
    assert.equal(llmOrders.validatePlan({ plan: [{ step: 'need', item: 'stone', count: 469 }] }, works, { need: true }).steps[0].count, 16)
    assert.equal(llmOrders.validatePlan({ plan: [{ step: 'acquire', item: 'stone', count: 469 }] }, works, { bring: true }).steps[0].count, 16)
    assert.equal(llmOrders.validatePlan({ plan: [{ step: 'flat', count: 32 }] }, works).steps[0].count, 32)
    assert.ok(llmOrders.validatePlan({ plan: [{ step: 'bring' }] }, works).error)
  })
  it('empty plan and junk', () => {
    assert.equal(llmOrders.validatePlan({ plan: [] }, works).empty, true)
    assert.ok(llmOrders.validatePlan(null, works).error)
    assert.ok(llmOrders.validatePlan({ plan: Array(7).fill({ step: 'light' }) }, works).error)
  })
  it('the prompt lists order steps and registered work steps only', () => {
    const list = llmOrders.stepList()
    assert.match(list, /^bring\(item, count\): /m)
    assert.match(list, /^light: places torches/m)
    assert.doesNotMatch(list, /^(stay|gohome|shelter|rest|deliver):/m)
  })
})

describe('llm orders: flag on', () => {
  it('uses the same V2 bring quantity in the model prompt and deterministic fallback', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      for (const [command, item, count] of [
        ['bring me a bucket', 'bucket', 1],
        ['bring me an iron ingot', 'iron_ingot', 1],
        ['bring me a bucket 2', 'bucket', 2],
        ['bring me bucket', 'bucket', 3],
      ]) {
        const bot = mockBot([{ name: item, count: 8 }])
        bot.registry.itemsByName[item] = { id: 9 }
        const callIndex = calls.length
        handleChat(bot, tickerFor(bot), 'P', command)
        await flush() // the empty model plan falls back to the normal bring order
        assert.match(calls[callIndex].messages[0].content, new RegExp(`Requested item: ${item}; remaining count: ${count}\\.`), command)
        assert.equal(bot._tickerCtx.bring.name, item, command)
        assert.equal(bot._tickerCtx.bring.want, count, command)
      }
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('keeps the V1 bring default for an article', () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'mineflayer'
    try {
      const bot = mockBot([{ name: 'torch', count: 8 }])
      handleChat(bot, tickerFor(bot), 'P', 'bring me a torch')
      assert.equal(bot._tickerCtx.bring.want, 3)
      assert.equal(calls.length, 0)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 routes a known bring order through the model and reports an unverified toss attempt', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const items = [{ name: 'torch', count: 2 }]
      const bot = mockBot(items)
      bot.toss = async () => { items[0].count = 0 }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      ctx.work = true
      answer = '{"plan":[{"step":"bring","item":"torch","count":2}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 2')
      await flush()
      assert.equal(calls.length, 1)
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.bring.name, 'torch')
      require('../src/behaviours/bringitem').shareToss(bot, ctx, ctx.bring)
      await flush()
      assert.equal(ctx.bringEnd.tossed, 2)
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null)
      assert.equal(ctx.work, true, 'the pre-order work mode resumes after bring')
      assert.ok(bot.lines.includes('attempted to toss torch near P; pickup not verified'))
      assert.ok(!bot.lines.some((line) => line.startsWith('done:')))
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 reconsiders a refused action with feedback and preserves the original order', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const items = [{ name: 'coal', count: 1 }]
      const bot = mockBot(items)
      bot.toss = async () => { items[0].count = 0 }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me coal 1')
      await flush()
      llmOrders.tick(bot, ctx)
      assert.ok(ctx.bring)
      bringbase.refuse(bot, ctx, 'no reachable route')
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.equal(calls.length, 2)
      assert.match(calls[1].messages[0].content, /no reachable route/)
      llmOrders.tick(bot, ctx)
      require('../src/behaviours/bringitem').shareToss(bot, ctx, ctx.bring)
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null)
      assert.ok(bot.lines.includes('attempted to toss coal near P; pickup not verified'))
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 retains the root goal while a prerequisite is on the stack, and rejects a cycle', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot()
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"need","item":"stick","count":2}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 2')
      await flush()
      answer = '{"plan":[{"step":"need","item":"torch","count":2}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.deepEqual(ctx.llmOrder.bringGoal.stack, [{ item: 'torch', count: 2 }, { item: 'stick', count: 2 }])
      assert.match(calls[1].messages[0].content, /torch 2 > stick 2/)
      answer = '{"plan":[]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.equal(ctx.llmOrder, null)
      assert.match(calls[2].messages[0].content, /cannot add torch: cycle \(already on the goal stack\)/)
      assert.ok(!bot.lines.some((line) => line.startsWith('done:')))
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 acquires a prerequisite from a chest, resumes its parent, and tosses the requested item', async () => {
    const prev = process.env.BOT_BODY
    const stockpile = require('../src/behaviours/stockpile')
    const originalWithdraw = stockpile.withdrawAnyFromChest
    process.env.BOT_BODY = 'baritone'
    try {
      const items = []
      const chest = { stick: 2, torch: 2 }
      const bot = mockBot(items)
      bot.toss = async (id, _meta, n) => { const name = Object.keys(bot.registry.itemsByName).find((key) => bot.registry.itemsByName[key].id === id); items.find((i) => i.name === name).count -= n }
      // Same withdraw contract as stockpile: move stock from a chest into
      // the actual bot inventory and return the amount transferred.
      stockpile.withdrawAnyFromChest = async (_bot, _ctx, names, need) => {
        const name = names.find((n) => chest[n] > 0)
        if (!name) return { got: 0 }
        const got = Math.min(chest[name], need)
        chest[name] -= got
        const item = items.find((i) => i.name === name)
        if (item) item.count += got
        else items.push({ name, count: got })
        return { got }
      }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      ctx.home = { chest: { x: 0, y: 64, z: 0 } }
      answer = '{"plan":[{"step":"need","item":"stick","count":2}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 2')
      await flush()
      answer = '{"plan":[{"step":"acquire","item":"stick","count":2}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.bring.self, true)
      await require('../src/behaviours/bringitem').fetchItem(bot, ctx, ctx.bring)
      assert.equal(ctx.bring.phase, 'return')
      await require('../src/behaviours/bring')(bot, ctx, null, {})
      assert.equal(items.find((i) => i.name === 'stick').count, 2)
      answer = '{"plan":[{"step":"bring","item":"torch","count":2}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.equal(ctx.llmOrder.bringGoal.stack.length, 1)
      assert.match(calls[2].messages[0].content, /acquired 2 stick; resuming parent/)
      llmOrders.tick(bot, ctx)
      await require('../src/behaviours/bringitem').fetchItem(bot, ctx, ctx.bring)
      require('../src/behaviours/bringitem').shareToss(bot, ctx, ctx.bring)
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null)
      assert.equal(items.find((i) => i.name === 'torch').count, 0)
      assert.equal(items.find((i) => i.name === 'stick').count, 2)
    } finally {
      stockpile.withdrawAnyFromChest = originalWithdraw
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 can abandon an unavailable prerequisite and reconsider the parent goal', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot([{ name: 'torch', count: 1 }])
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"need","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 1')
      await flush()
      answer = '{"plan":[{"step":"abandon"}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.equal(ctx.llmOrder.bringGoal.stack.length, 2)
      answer = '{"plan":[{"step":"bring","item":"torch","count":1}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.equal(ctx.llmOrder.bringGoal.stack.length, 1)
      assert.match(calls[2].messages[0].content, /abandoned prerequisite coal/)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 discards a replan response after stop', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot([{ name: 'coal', count: 1 }])
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me coal 1')
      await flush()
      llmOrders.tick(bot, ctx)
      bringbase.refuse(bot, ctx, 'not reachable')
      let resolveFetch
      globalThis.fetch = () => new Promise((resolve) => { resolveFetch = resolve })
      llmOrders.tick(bot, ctx)
      handleChat(bot, ticker, 'P', 'stop')
      resolveFetch({ ok: true, json: async () => ({ content: [{ type: 'text', text: '{"plan":[{"step":"bring","item":"coal","count":1}]}' }], usage: {} }) })
      await flush()
      assert.equal(ctx.llmOrder, null)
      assert.equal(ctx.bring, null)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  for (const received of [0, 1, 2, null]) {
    it('V2 receipt ends once without a duplicate toss, received=' + received, async t => {
      for (const [k, v] of Object.entries({ BOT_BODY: 'baritone', BOT_DELIVERY_RECEIPTS: '1' })) {
        const old = process.env[k]
        t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old })
        process.env[k] = v
      }
      const bot = mockBot([{ name: 'torch', count: 2 }])
      bot.players.P.entity.id = 42
      let throws = 0
      bot.toss = async () => { throws++; return { receipt: Promise.resolve(received) } }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"torch","count":2}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 2')
      await flush()
      llmOrders.tick(bot, ctx)
      require('../src/behaviours/bringitem').shareToss(bot, ctx, ctx.bring)
      await flush()
      llmOrders.tick(bot, ctx)
      await flush()
      assert.equal(ctx.bringEnd.received, received ?? 0)
      assert.equal(ctx.bringEnd.outcome, received === 2 ? 'done' : 'unverified')
      assert.equal(ctx.llmOrder, null)
      assert.equal(calls.length, 1)
      assert.equal(throws, 1)
    })
  }

  it('v2 does not claim success when toss reports success without an inventory decrease', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot([{ name: 'torch', count: 1 }])
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"torch","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 1')
      await flush()
      llmOrders.tick(bot, ctx)
      require('../src/behaviours/bringitem').shareToss(bot, ctx, ctx.bring)
      await flush()
      answer = '{"plan":[]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.match(calls[1].messages[0].content, /inventory decreased by 0/)
      assert.ok(!bot.lines.some((line) => line.includes('pickup not verified')))
      assert.equal(ctx.llmOrder, null)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 rejects a model plan that changes the requested item and falls back to the ordinary order', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot([{ name: 'torch', count: 1 }])
      const ticker = tickerFor(bot)
      bot._tickerCtx.work = true
      bot._tickerCtx.flat = { parked: false }
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 1')
      await flush()
      assert.equal(bot._tickerCtx.llmOrder, null)
      assert.equal(bot._tickerCtx.bring.name, 'torch')
      assert.equal(bot._tickerCtx.work, true)
      assert.equal(bot._tickerCtx.flat.parked, false)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 stops replanning when the shared LLM budget is exhausted', async () => {
    const prevBody = process.env.BOT_BODY
    const prevBudget = process.env.LLM_TOKENS_PER_HOUR
    process.env.BOT_BODY = 'baritone'
    process.env.LLM_TOKENS_PER_HOUR = '1'
    try {
      const bot = mockBot([{ name: 'coal', count: 1 }])
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me coal 1')
      await flush()
      llmOrders.tick(bot, ctx)
      bringbase.refuse(bot, ctx, 'not reachable')
      llmOrders.tick(bot, ctx)
      await flush()
      assert.equal(calls.length, 1, 'no second network call after the budget is spent')
      assert.equal(ctx.llmOrder, null)
      assert.ok(!bot.lines.some((line) => line.includes('pickup not verified')))
    } finally {
      if (prevBody === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prevBody
      if (prevBudget === undefined) delete process.env.LLM_TOKENS_PER_HOUR
      else process.env.LLM_TOKENS_PER_HOUR = prevBudget
    }
  })

  it('v2 stops a repeated nested prerequisite cycle after a root bring attempt', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot([{ name: 'torch', count: 1 }])
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"torch","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 1')
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.bring?.name, 'torch')
      bringbase.refuse(bot, ctx, 'not reachable')
      answer = '{"plan":[{"step":"need","item":"stick","count":1}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      for (let i = 0; i < 4; i++) { llmOrders.tick(bot, ctx); await flush() }
      assert.equal(ctx.llmOrder, null)
      assert.ok(!ctx.bring)
      assert.equal(calls.length, 5)
      assert.ok(bot.lines.includes('bring me torch 1: tossed 0/1 torch'), String(bot.lines)) // h0lo.71: counts, not the reason
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 stops after the same bring fails three times without progress', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot([{ name: 'coal', count: 1 }])
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me coal 1')
      await flush()
      for (let i = 0; i < 3; i++) {
        llmOrders.tick(bot, ctx)
        bringbase.refuse(bot, ctx, 'not reachable')
        llmOrders.tick(bot, ctx)
        await flush()
      }
      assert.equal(ctx.llmOrder, null)
      assert.equal(calls.length, 3)
      assert.ok(bot.lines.includes('bring me coal 1: tossed 0/1 coal'), String(bot.lines))
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 stops at the model-round cap even when each attempt has a different inventory', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const items = [{ name: 'torch', count: 1 }, { name: 'stick', count: 1 }]
      const bot = mockBot(items)
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"need","item":"torch","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 1')
      await flush()
      for (let i = 0; i < 12; i++) { items[1].count++; llmOrders.tick(bot, ctx); await flush() }
      assert.equal(ctx.llmOrder, null)
      assert.equal(calls.length, 12)
      assert.ok(bot.lines.includes('bring me torch 1: tossed 0/1 torch'), String(bot.lines))
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 retries a failed bring with a different work skill before delivering', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const items = [{ name: 'coal', count: 1 }]
      const bot = mockBot(items)
      bot.toss = async () => { items[0].count = 0 }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me coal 1')
      await flush()
      llmOrders.tick(bot, ctx)
      bringbase.refuse(bot, ctx, 'not reachable')
      answer = '{"plan":[{"step":"gather"}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.taskPlanStep, 'gather')
      ctx.taskPlanStep = null
      ctx.step = 'gather'
      ctx.stepStatus = 'running'
      ctx.stepGen = (ctx.stepGen | 0) + 1
      llmOrders.tick(bot, ctx)
      stepDone(ctx)
      llmOrders.tick(bot, ctx)
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      assert.match(calls[2].messages[0].content, /steps ended without a confirmed toss/)
      llmOrders.tick(bot, ctx)
      require('../src/behaviours/bringitem').shareToss(bot, ctx, ctx.bring)
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null)
      assert.equal(items[0].count, 0)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 counts an actual inventory decrease through the single-drop return phase', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const items = [{ name: 'coal', count: 1 }]
      const bot = mockBot(items)
      bot.toss = async () => { items[0].count = 0 }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me coal 1')
      await flush()
      llmOrders.tick(bot, ctx)
      // Seed the return phase produced by the block/mining ladder; use the
      // real bring dispatcher and toss, rather than fabricating bringEnd.
      Object.assign(ctx.bring, { kind: 'block', drop: 'coal', have: 1, want: 1, phase: 'return' })
      await require('../src/behaviours/bring')(bot, ctx, null, {})
      await flush()
      assert.equal(ctx.bringEnd.tossed, 1)
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null)
      assert.equal(items[0].count, 0)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 waits for daylight before starting a self-acquisition', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot()
      bot.time = { timeOfDay: 18000 }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      ctx.home = { chest: { x: 0, y: 64, z: 0 } }
      answer = '{"plan":[{"step":"need","item":"stick","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 1')
      await flush()
      answer = '{"plan":[{"step":"acquire","item":"stick","count":1}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      const now = Date.now()
      llmOrders.tick(bot, ctx, now)
      assert.ok(!ctx.bring)
      assert.equal(calls.length, 2)
      llmOrders.tick(bot, ctx, now + llmOrders.STEP_MS + 1)
      await flush()
      assert.equal(calls.length, 3, 'timeout replans once')
      llmOrders.tick(bot, ctx, now + llmOrders.STEP_MS + 2)
      assert.equal(calls.length, 3, 'the new night wait starts fresh')
      bot.time.timeOfDay = 1000
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.bring.self, true)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('v2 marks a deferred prerequisite search as self-owned and cancels it on timeout', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot()
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"need","item":"coal","count":1}]}'
      handleChat(bot, ticker, 'P', 'bring me torch 1')
      await flush()
      answer = '{"plan":[{"step":"acquire","item":"coal","count":1}]}'
      llmOrders.tick(bot, ctx)
      await flush()
      // Model the far-search result of setBring; no bring exists until the
      // async search cursor completes.
      ticker.setBring = ({ name, want, by }) => { ctx.pendingSearch = { name, want, by, kind: 'bring' }; return 'searching' }
      const now = Date.now()
      llmOrders.tick(bot, ctx, now)
      assert.equal(ctx.pendingSearch.self, true)
      answer = '{"plan":[]}'
      llmOrders.tick(bot, ctx, now + llmOrders.STEP_MS + 1)
      await flush()
      assert.equal(ctx.pendingSearch, null)
      assert.equal(ctx.llmOrder, null)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('a completed far search carries self ownership into the acquired block order', async () => {
    const { advancePendingSearch } = require('../src/chat')
    const bot = mockBot()
    bot.registry.blocksByName.coal_ore = { id: 12 }
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    ctx.pendingSearch = {
      cursor: { blockName: 'coal_ore', ids: [12], queue: [], at: 0, hits: new Map(), stageMs: {}, stageScans: {}, edge: 160, origin: pos(0, 64, 0) },
      kind: 'bring', name: 'coal_ore', want: 1, by: 'P', self: true,
    }
    await advancePendingSearch(bot, ticker, ctx)
    assert.equal(ctx.bring && ctx.bring.self, true)
    assert.equal(ctx.bring && ctx.bring.name, 'coal_ore')
  })

  it('found dry and underwater block targets retain self ownership', () => {
    const { startBlockOrder } = require('../src/chat')
    for (const wet of [false, true]) {
      const bot = mockBot()
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      const target = pos(5, 64, 0)
      bot.blockAt = (p) => ({ name: wet && p.y === 65 ? 'water' : 'oak_log', position: p })
      startBlockOrder(bot, ctx, { name: 'oak_log', want: 1, by: 'P', self: true }, { name: 'oak_log', position: target, distance: 5, exposed: true })
      assert.equal(ctx.bring.self, true)
      assert.equal(ctx.bring.phase, wet ? 'find' : 'walk')
      assert.ok(ticker)
    }
  })

  it('an unparsed line plans, the order step is re-fed as chat, done when the order ends', async () => {
    const bot = mockBot([{ name: 'torch', count: 8 }])
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = 'ok {"plan":[{"step":"bring","item":"torch","count":8,"done":"8 torches handed over"}]}'
    handleChat(bot, ticker, 'P', 'give me eight torches please')
    await flush()
    assert.equal(calls.length, 1)
    assert.match(calls[0].messages[0].content, /give me eight torches please/)
    assert.ok(bot.lines.includes('plan: bring torch 8'), String(bot.lines))
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.bring && ctx.bring.kind, 'item', 'bring order opened through the chat path')
    assert.match(llmOrders.statusLine(ctx), /^plan 1\/1: bring torch 8 \(done when 8 torches handed over\)/)
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.llmOrder, 'waits while the order runs')
    bringbase.done(bot, ctx)
    llmOrders.tick(bot, ctx)
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.ok(bot.lines.includes('done: give me eight torches please'), String(bot.lines))
  })

  it('a work step with count N runs N times, then the plan advances (idkcraft-5v4f)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light","count":3}]}'
    handleChat(bot, ticker, 'P', 'light it three times')
    await flush()
    llmOrders.tick(bot, ctx) // plan installs and starts light, count 3
    assert.equal(ctx.taskPlanStep, 'light')
    assert.equal(ctx.taskPlanArgs.count, 3)
    for (let run = 3; run >= 1; run--) {
      // The goal side runs the pinned step to done (the repeat re-pins
      // and re-tracks itself, so no re-arm tick is needed).
      ctx.taskPlanStep = null
      ctx.step = 'light'
      ctx.stepStatus = 'running'
      ctx.stepGen = (ctx.stepGen | 0) + 1
      llmOrders.tick(bot, ctx) // seen
      stepDone(ctx)
      llmOrders.tick(bot, ctx) // done -> repeat (re-pinned+tracked) or advance
      if (run > 1) {
        assert.ok(ctx.llmOrder, `run ${4 - run}: plan continues`)
        assert.equal(ctx.llmOrder.steps[0].count, run - 1)
        assert.equal(ctx.taskPlanArgs.count, run - 1, 're-pin carries the remainder')
        assert.ok(ctx.llmOrder.cur, 'repeat tracked with the re-pin, not next tick (codex P1)')
      }
    }
    llmOrders.tick(bot, ctx) // steps exhausted -> end done
    assert.equal(ctx.llmOrder, null, 'plan done after 3 runs')
    assert.ok(bot.lines.includes('done: light it three times'), String(bot.lines))
  })

  it('a failed work step retries while count is left, then stops honestly (owner 2026-11-12)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light","count":3}]}'
    handleChat(bot, ticker, 'P', 'light it three times')
    await flush()
    llmOrders.tick(bot, ctx)
    const fail = () => {
      ctx.taskPlanStep = null
      ctx.step = 'light'
      ctx.stepStatus = 'running'
      ctx.stepGen = (ctx.stepGen | 0) + 1
      llmOrders.tick(bot, ctx)
      stepFailed(ctx, 'need-torch')
      llmOrders.tick(bot, ctx)
      if (ctx.llmOrder && ctx.llmOrder.aside) llmOrders.tick(bot, ctx, ctx.llmOrder.aside.until + 1)
    }
    fail()
    assert.ok(ctx.llmOrder, 'one failure retries')
    fail()
    assert.ok(ctx.llmOrder, 'second failure retries')
    fail()
    assert.equal(ctx.llmOrder, null, 'count spent: honest stop')
    assert.ok(bot.lines.includes('light it three times: 0/1 steps done'), String(bot.lines))
    assert.ok(!bot.lines.some((l) => l.startsWith('done:')), 'never claims done')
  })

  it('a repeated step that runs out of work ends with an honest partial count', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light","count":3}]}'
    handleChat(bot, ticker, 'P', 'light it three times')
    await flush()
    llmOrders.tick(bot, ctx)
    const run = (failure) => {
      ctx.taskPlanStep = null
      ctx.step = 'light'
      ctx.stepStatus = 'running'
      ctx.stepGen = (ctx.stepGen | 0) + 1
      llmOrders.tick(bot, ctx)
      if (failure) stepFailed(ctx, failure)
      else stepDone(ctx)
      llmOrders.tick(bot, ctx)
      if (ctx.llmOrder && ctx.llmOrder.aside) llmOrders.tick(bot, ctx, ctx.llmOrder.aside.until + 1)
    }
    run()
    assert.ok(ctx.llmOrder, 'repeats after one run')
    run('not possible now')
    assert.ok(ctx.llmOrder, 'a failure with count left retries')
    run('not possible now')
    assert.equal(ctx.llmOrder, null, 'count spent')
    assert.ok(bot.lines.includes('light it three times: 0/1 steps done, light 1/3'), String(bot.lines))
    assert.ok(!bot.lines.some((l) => l.startsWith('done:')), 'never claims done')
  })

  it('a refused order step is skipped and the plan goes on; a cancelled one stops it; neither counts done (h0lo.71)', async () => {
    for (const [endIt, why] of [[(bot, ctx) => bringbase.refuse(bot, ctx, 'could not find torch'), 'refused'], [(bot, ctx) => { ctx.bring = null }, 'cancelled']]) {
      const bot = mockBot([{ name: 'torch', count: 8 }])
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"bring","item":"torch","count":8},{"step":"light"}]}'
      handleChat(bot, ticker, 'P', 'torches then light the house')
      await flush()
      llmOrders.tick(bot, ctx)
      assert.ok(ctx.bring)
      endIt(bot, ctx)
      llmOrders.tick(bot, ctx)
      if (why === 'refused') {
        assert.ok(ctx.llmOrder, 'refused: the next step runs')
        assert.equal(ctx.taskPlanStep, 'light')
        assert.equal(ctx.llmOrder.doneN, 0, 'the refused bring never counts done')
        continue
      }
      assert.equal(ctx.llmOrder, null, why)
      assert.ok(bot.lines.includes('torches then light the house: 0/2 steps done'), String(bot.lines))
      assert.notEqual(ctx.taskPlanStep, 'light')
    }
  })

  it('a night step owns the body: the pin is held and withdrawn, re-pinned after', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light"}]}'
    handleChat(bot, ticker, 'P', 'light up the house')
    await flush()
    const goal = require('../src/goal')
    const origFacts = goal.goalFacts
    goal.goalFacts = (b, c) => ({ ...origFacts(b, c), time: 'night' })
    try {
      ctx.inShelter = true
      llmOrders.tick(bot, ctx)
      assert.ok(!ctx.taskPlanStep, 'no pin while sheltering at night')
      assert.equal(ctx.llmOrder.cur, null)
      llmOrders.tick(bot, ctx, Date.now() + llmOrders.STEP_MS + 1000)
      assert.ok(bot.lines.includes('light up the house: 0/1 steps done'), 'the unpinned wait is bounded too')
    } finally {
      goal.goalFacts = origFacts
    }
    ctx.inShelter = false
    answer = '{"plan":[{"step":"light"}]}'
    handleChat(bot, ticker, 'P', 'light up the house')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'light')
    ctx.taskPlanStep = null
    ctx.step = 'light'
    ctx.stepStatus = 'running'
    ctx.stepGen = (ctx.stepGen | 0) + 1
    llmOrders.tick(bot, ctx)
    ctx.step = 'gohome' // dusk: the night step took the body
    ctx.stepGen++
    llmOrders.tick(bot, ctx)
    for (let i = 0; i < 5; i++) llmOrders.tick(bot, ctx, Date.now() + llmOrders.STEP_MS + 1000)
    assert.ok(ctx.llmOrder, 'held: no miss, no timeout')
    assert.equal(ctx.taskPlanStep, null, 'no pin over the night step')
    stepDone(ctx)
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'light', 're-pinned once the night step ended')
  })

  it('a find step is done only when its lead arrives; a lead that gives up stops the plan', async () => {
    const leadMod = require('../src/behaviours/lead')
    for (const arrive of [true, false]) {
      const bot = mockBot()
      const ticker = tickerFor(bot)
      const c = bot._tickerCtx
      answer = '{"plan":[{"step":"find","item":"iron_ore"}]}'
      handleChat(bot, ticker, 'P', 'where is iron')
      await flush()
      // The fed find line leads (stands in for findNearest on the mock world).
      c.llmOrder.feed = () => {
        c.lead = arrive
          ? { name: 'iron_ore', pos: { x: 0, y: 64, z: 0 }, by: 'P' }
          : { name: 'iron_ore', pos: { x: 40, y: 64, z: 0 }, by: 'P', waiting: true, waitTicks: leadMod.WAIT_BUDGET_TICKS }
      }
      llmOrders.tick(bot, c)
      assert.ok(c.llmOrder && c.llmOrder.cur, String(bot.lines))
      leadMod(bot, c, null, {})
      assert.equal(c.lead, null)
      llmOrders.tick(bot, c)
      llmOrders.tick(bot, c)
      assert.equal(c.llmOrder, null)
      assert.ok(bot.lines.includes(arrive ? 'done: where is iron' : 'where is iron: 0/1 steps done'), String(bot.lines))
    }
  })

  it('the arbiter re-deciding away re-pins while the step is feasible; a ran step that left the menu is done', async () => {
    const goal = require('../src/goal')
    const orig = goal.MENU.light.feasible
    let feasible = true
    goal.MENU.light.feasible = () => feasible
    try {
      const bot = mockBot()
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = '{"plan":[{"step":"light"}]}'
      handleChat(bot, ticker, 'P', 'light up the house')
      await flush()
      llmOrders.tick(bot, ctx)
      const flicker = () => {
        ctx.taskPlanStep = null
        ctx.step = 'light'
        ctx.stepStatus = 'running'
        ctx.stepGen = (ctx.stepGen | 0) + 1
        llmOrders.tick(bot, ctx)
        ctx.step = 'gather' // a text move: decide() picked another MENU step
        ctx.stepGen++
        llmOrders.tick(bot, ctx)
      }
      for (let i = 0; i < 6; i++) flicker()
      assert.ok(ctx.llmOrder, 'a flicker never kills a live step')
      assert.equal(ctx.taskPlanStep, 'light')
      feasible = false // rig LIGHT-HOUSE: torches placed, unlit none, light left the menu
      flicker()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null)
      assert.ok(bot.lines.includes('done: light up the house'), String(bot.lines))
    } finally {
      goal.MENU.light.feasible = orig
    }
  })

  it('a timed-out order step drops its bring; a replaced plan drops the old one', async () => {
    const bot = mockBot([{ name: 'torch', count: 8 }])
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"bring","item":"torch","count":8}]}'
    handleChat(bot, ticker, 'P', 'torches please')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.bring)
    llmOrders.tick(bot, ctx, Date.now() + llmOrders.STEP_MS + 1000)
    assert.equal(ctx.llmOrder, null)
    assert.equal(ctx.bring, null, 'timeout released the bring')
    handleChat(bot, ticker, 'P', 'torches again')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.bring)
    answer = '{"plan":[{"step":"light"}]}'
    handleChat(bot, ticker, 'P', 'actually light the house')
    await flush()
    assert.equal(ctx.bring, null, 'replacement released the old bring')
    assert.equal(ctx.llmOrder.steps[0].step, 'light')
  })

  it('a daytime come-home hold does not block a work step (codex P2)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    const goal = require('../src/goal')
    const origFacts = goal.goalFacts
    goal.goalFacts = (b, c) => ({ ...origFacts(b, c), time: 'day' })
    try {
      answer = '{"plan":[{"step":"light"}]}'
      handleChat(bot, ticker, 'P', 'light up the house')
      await flush()
      ctx.inShelter = true // arriveMeet's daytime hold
      ctx.work = false
      ctx.step = 'stay' // stale: no goal arbiter outside work mode
      ctx.stepStatus = 'running'
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.taskPlanStep, 'light')
    } finally {
      goal.goalFacts = origFacts
    }
  })

  it('a refused fed order is not accepted on an unrelated running bring (codex P2)', async () => {
    const bot = mockBot([{ name: 'torch', count: 8 }])
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'bring me torch 8') // the owner's own bring
    const own = ctx.bring
    assert.ok(own)
    answer = '{"plan":[{"step":"bring","item":"zzz_thing","count":1}]}'
    handleChat(bot, ticker, 'P', 'plan get me the thing')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.ok(bot.lines.some((l) => l.endsWith(': 0/1 steps done')), String(bot.lines))
    assert.equal(ctx.bring, own, 'the unrelated bring keeps running')
  })

  it('cancel withdraws an unconsumed work pin (codex P2)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light"}]}'
    handleChat(bot, ticker, 'P', 'light up the house')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'light')
    handleChat(bot, ticker, 'P', 'find me iron')
    assert.equal(ctx.llmOrder, null)
    assert.ok(!ctx.taskPlanStep)
  })

  it('another owner order cancels the plan; status and chatter do not', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    answer = '{"plan":[{"step":"light"}]}'
    handleChat(bot, ticker, 'P', 'light up the house')
    await flush()
    handleChat(bot, ticker, 'P', 'status')
    assert.ok(bot._tickerCtx.llmOrder)
    handleChat(bot, ticker, 'P', 'come home')
    assert.equal(bot._tickerCtx.llmOrder, null)
  })

  it('a peer bot line never reaches the model', async () => {
    const prev = process.env.BOT2_USERNAME
    process.env.BOT2_USERNAME = 'IdkBot2'
    try {
      const bot = mockBot()
      bot.players.IdkBot2 = { username: 'IdkBot2', entity: { position: pos(2, 64, 0) } }
      handleChat(bot, tickerFor(bot), 'IdkBot2', 'nothing within 48, widening the search')
      await flush()
      assert.equal(calls.length, 0)
    } finally {
      if (prev === undefined) delete process.env.BOT2_USERNAME
      else process.env.BOT2_USERNAME = prev
    }
  })

  it('a failed plan on chatter stays silent', async () => {
    const bot = mockBot()
    answer = 'not json'
    handleChat(bot, tickerFor(bot), 'P', 'what a day')
    await flush()
    assert.equal(calls.length, 1)
    assert.deepEqual(bot.lines, [])
  })

  it('a work step is pinned through taskPlanStep and advances on done', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light","done":"house lit"}]}'
    handleChat(bot, ticker, 'P', 'light up the house')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.work, true, 'work mode on for the pinned step')
    assert.equal(ctx.taskPlanStep, 'light')
    ctx.taskPlanStep = null // decide() consumed it and picked the step
    ctx.step = 'light'
    ctx.stepStatus = 'running'
    ctx.stepGen = (ctx.stepGen | 0) + 1
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.llmOrder)
    stepDone(ctx)
    llmOrders.tick(bot, ctx)
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.ok(bot.lines.includes('done: light up the house'))
  })

  it('a pin the arbiter never takes ends the plan honestly', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light"}]}'
    handleChat(bot, ticker, 'P', 'light up the house')
    await flush()
    for (let i = 0; i < 12; i++) { // h0lo.71: one retry and one re-check before the end
      llmOrders.tick(bot, ctx)
      ctx.taskPlanStep = null // consumed, step infeasible: the menu picked something else
    }
    assert.equal(ctx.llmOrder, null)
    // m06g: the miss chats the step's own why, not the generic line.
    assert.ok(bot.lines.includes('light up the house: 0/1 steps done'), String(bot.lines)) // h0lo.71: counts, not the why
  })

  it('a reforest miss names the real cause, never the generic line (idkcraft-m06g)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    // rd6q: bare `reforest` is an explicit order now (its empty world
    // refuses synchronously), so the executive miss rides `do reforest`.
    handleChat(bot, ticker, 'P', 'do reforest')
    await flush()
    for (let i = 0; i < 12; i++) {
      llmOrders.tick(bot, ctx)
      ctx.taskPlanStep = null // the arbiter never picks it: no leaves near
    }
    assert.equal(ctx.llmOrder, null)
    assert.ok(bot.lines.includes('do reforest: 0/1 steps done'), String(bot.lines))
    assert.ok(!bot.lines.some((l) => l.includes('not possible now')), String(bot.lines))
  })

  it('chatter answered with an empty plan stays silent', async () => {
    const bot = mockBot()
    handleChat(bot, tickerFor(bot), 'P', 'lol nice')
    await flush()
    assert.equal(calls.length, 1)
    assert.deepEqual(bot.lines, [])
    assert.ok(!bot._tickerCtx.llmOrder)
  })

  it('a step outside the whitelist refuses with a try: line', async () => {
    const bot = mockBot()
    answer = '{"plan":[{"step":"op_me"}]}'
    handleChat(bot, tickerFor(bot), 'P', 'plan make me op')
    await flush()
    assert.deepEqual(bot.lines, ['I can\'t plan that (no step "op_me") — try: help'])
  })

  it('an unknown bring name asks the model; no plan chats the FSM refusal', async () => {
    const bot = mockBot()
    handleChat(bot, tickerFor(bot), 'P', 'bring me 8 torches')
    assert.deepEqual(bot.lines, [], 'refusal held while the model answers')
    await flush()
    assert.equal(calls.length, 1)
    assert.deepEqual(bot.lines, ['unknown item: 8_torches'])
  })

  it('the plan\'s own refused line is not sent back to the model', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    answer = '{"plan":[{"step":"bring","item":"zzz_thing","count":1}]}'
    handleChat(bot, ticker, 'P', 'bring me the thing')
    await flush()
    llmOrders.tick(bot, bot._tickerCtx)
    await flush()
    assert.equal(calls.length, 1)
    assert.ok(bot.lines.includes('unknown item: zzz_thing'), String(bot.lines))
    assert.ok(bot.lines.some((l) => l.endsWith(': 0/1 steps done')), String(bot.lines))
    assert.equal(bot._tickerCtx.llmOrder, null)
  })

  it('stop cancels the plan', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    answer = '{"plan":[{"step":"light"}]}'
    handleChat(bot, ticker, 'P', 'light up the house')
    await flush()
    assert.ok(bot._tickerCtx.llmOrder)
    handleChat(bot, ticker, 'P', 'stop')
    assert.equal(bot._tickerCtx.llmOrder, null)
  })

  it('plan <order> forces the model on a line the FSM parses', async () => {
    const bot = mockBot()
    answer = '{"plan":[{"step":"bring","item":"iron_ore","count":10}]}'
    handleChat(bot, tickerFor(bot), 'P', 'plan bring me iron_ore 10')
    await flush()
    assert.match(calls[0].messages[0].content, /"bring me iron_ore 10"/)
    assert.ok(bot.lines.includes('plan: bring iron_ore 10'))
  })

  it('a non-roster speaker never reaches the model', async () => {
    const bot = mockBot()
    handleChat(bot, tickerFor(bot), 'Stranger', 'get me a bucket of water')
    await flush()
    assert.equal(calls.length, 0)
  })
})

// Deterministic `do <step> [count]` (vf8e.17): one-step plan through the
// same executive, no Messages call. Runs after every block above: the
// before() loads the fixture skills into this process's tables, which the
// earlier flag-off/prompt tests must never see (skills.test.js order rule).
describe('llm orders: deterministic do <step> (vf8e.17)', () => {
  const path = require('node:path')
  const skills = require('../src/skills')
  const goal = require('../src/goal')
  const { llmCalls } = require('../src/metrics')
  const FIXTURES = path.join(__dirname, 'fixtures', 'skills')
  let fixturesLoaded = false
  beforeEach(() => {
    if (!fixturesLoaded) {
      fixturesLoaded = true
      process.env.BOT_SKILLS = '1'
      skills.load({ BOT_SKILLS: '1', SKILLS_DIR: FIXTURES }, { force: true, promotedDir: path.join(FIXTURES, 'none') })
    }
  })

  it('do light chats plan: light, runs the step, done: do light — no model call', async () => {
    const bot = mockBot([{ name: 'torch', count: 8 }])
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    const before = await llmCalls.get()
    handleChat(bot, ticker, 'P', 'do light')
    await flush()
    assert.equal(calls.length, 0, 'no Messages call')
    assert.ok(bot.lines.includes('plan: light'), String(bot.lines))
    assert.ok(ctx.llmOrder, 'one-step plan installed')
    assert.deepEqual(ctx.llmOrder.steps, [{ step: 'light' }])
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.work, true, 'work mode on for the pinned step')
    assert.equal(ctx.taskPlanStep, 'light')
    assert.deepEqual(ctx.taskPlanArgs, { step: 'light', count: undefined, by: 'P' })
    ctx.taskPlanStep = null // decide() consumed it and picked the step
    ctx.step = 'light'
    ctx.stepStatus = 'running'
    ctx.stepGen = (ctx.stepGen | 0) + 1
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.llmOrder)
    stepDone(ctx)
    llmOrders.tick(bot, ctx)
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.ok(bot.lines.includes('done: do light'), String(bot.lines))
    assert.deepEqual(await llmCalls.get(), before, 'metrics llmCalls unchanged')
  })

  it('do reforest runs deterministically, plans validate it, the chooser lists it (95mn)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'do reforest')
    await flush()
    assert.equal(calls.length, 0, 'no Messages call')
    assert.ok(bot.lines.includes('plan: reforest'), String(bot.lines))
    assert.ok(ctx.llmOrder, 'one-step plan installed')
    assert.deepEqual(ctx.llmOrder.steps, [{ step: 'reforest' }])
    assert.ok(llmOrders.workSteps().includes('reforest'), 'callable set')
    assert.deepEqual(llmOrders.validatePlan({ plan: [{ step: 'reforest' }] }, llmOrders.workSteps()).steps, [{ step: 'reforest', done: '' }])
    assert.deepEqual(llmOrders.validatePlan({ plan: [{ step: 'reforest' }] }, llmOrders.workSteps(), { allowOrders: false }).steps, [{ step: 'reforest', done: '' }])
    assert.match(llmOrders.stepList(), /^reforest: /m)
    assert.match(llmOrders.chooseStepList(), /^reforest: /m)
  })

  it('"follwo me" (prod typo) follows without an LLM call', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    answer = '{"plan":[{"step":"share"}]}' // what the model answered in prod
    handleChat(bot, ticker, 'P', 'follwo me')
    await flush()
    assert.ok(bot.lines.includes('Following P'), String(bot.lines))
    assert.equal(calls.length, 0)
  })

  it('do while following takes the same path as an LLM plan (work mode on, pinned)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'follow me')
    assert.ok(bot.lines.includes('Following P'))
    handleChat(bot, ticker, 'P', 'do light')
    await flush()
    assert.ok(bot.lines.includes('plan: light'), String(bot.lines))
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.work, true)
    assert.equal(ctx.taskPlanStep, 'light')
  })

  it('do with an inherited member name refuses instead of throwing (verifier SECURITY)', async () => {
    // chatbot ids match [a-z0-9_]+, so constructor/__proto__/toString hit
    // inherited Object members on a plain lookup — and `.args` of that
    // threw uncaught in the chat handler, killing the bot.
    // Chat lowercases the line first, so `do toString` refuses as `tostring`.
    for (const [said, want] of [['constructor', 'constructor'], ['__proto__', '__proto__'], ['toString', 'tostring']]) {
      const bot = mockBot()
      assert.doesNotThrow(() => handleChat(bot, tickerFor(bot), 'P', `do ${said}`), `do ${said} must not throw`)
      assert.deepEqual(bot.lines, [`no step "${want}" — try: help`], `do ${said}`)
      assert.ok(!bot._tickerCtx.llmOrder, `do ${said} installs nothing`)
    }
    assert.equal(calls.length, 0)
    // The model path refuses the same way, without throwing (validatePlan
    // lowercases the id itself).
    for (const id of ['constructor', '__proto__', 'tostring']) {
      assert.match(llmOrders.validatePlan({ plan: [{ step: id }] }, llmOrders.workSteps()).error, new RegExp(`no step "${id}"`))
    }
    answer = '{"plan":[{"step":"__proto__"}]}'
    const bot = mockBot()
    handleChat(bot, tickerFor(bot), 'P', 'plan be evil')
    await flush()
    assert.deepEqual(bot.lines, ['I can\'t plan that (no step "__proto__") — try: help'])
  })

  it('do preempts a pending ask: the stale answer never clobbers it', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"bring","item":"torch","count":8}]}'
    handleChat(bot, ticker, 'P', 'get me eight torches please') // ask in flight
    assert.ok(ctx.llmAsk, 'ask pending')
    handleChat(bot, ticker, 'P', 'do light') // a valid do ends it
    assert.equal(ctx.llmAsk, null, 'pending ask cleared')
    await flush()
    assert.ok(bot.lines.includes('plan: light'), String(bot.lines))
    assert.equal(ctx.llmOrder.text, 'do light', 'the stale answer did not replace it')
    assert.equal(calls.length, 1, 'only the first ask called the model')
  })

  it('textForce vouches an owned task-plan step through a text move; safety still cuts through', () => {
    const owned = (extra = {}) => ({
      goalText: 'time=day known=none',
      heldText: null,
      stepPick: { step: 'stroll_fixture', source: 'task-plan', fsm: 'gather', why: 'task-plan', at: 1 },
      taskPlanArgs: { step: 'stroll_fixture', count: 3, by: 'P' },
      ...extra,
    })
    const bot = mockBot()
    // Owned through the mirror (pin consumed): no re-decide on a flicker.
    assert.equal(goal.textForce('stroll_fixture', { pinned: 'stroll_fixture' }, bot, owned(), null, 'time=day known=near'), false)
    // Owned through the live pin: same.
    assert.equal(goal.textForce('stroll_fixture', { pinned: 'stroll_fixture' }, bot,
      owned({ taskPlanStep: 'stroll_fixture', taskPlanArgs: null }), null, 'time=day known=near'), false)
    // A word flip still releases the owned step (night safety owns the dark).
    assert.equal(goal.textForce('stroll_fixture', { pinned: 'stroll_fixture', time: 'night' }, bot,
      owned(), null, 'time=night known=near'), true)
    // No pick on record: the old rule.
    assert.equal(goal.textForce('stroll_fixture', { pinned: 'none' }, bot, { goalText: 'time=day' }, null, 'time=day known=near'), true)
  })

  it('do replaces a running order step and drops its executor', async () => {
    const bot = mockBot([{ name: 'torch', count: 8 }])
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"bring","item":"torch","count":8}]}'
    handleChat(bot, ticker, 'P', 'torches please')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.bring, 'the order step runs')
    handleChat(bot, ticker, 'P', 'do light')
    assert.equal(ctx.bring, null, 'the old bring executor is released, not orphaned')
    assert.equal(ctx.llmOrder.text, 'do light')
    assert.ok(bot.lines.includes('plan: light'), String(bot.lines))
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'light')
  })

  it("a counted step repeats, then advancing drops its args before the next step", async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"light","count":2},{"step":"gather","count":2}]}'
    handleChat(bot, ticker, 'P', 'light then gather')
    await flush()
    llmOrders.tick(bot, ctx) // starts light
    assert.deepEqual(ctx.taskPlanArgs, { step: 'light', count: 2, by: 'P' })
    for (let run = 2; run >= 1; run--) {
      ctx.taskPlanStep = null // decide() consumed it and picked the step
      ctx.step = 'light'
      ctx.stepStatus = 'running'
      ctx.stepGen = (ctx.stepGen | 0) + 1
      llmOrders.tick(bot, ctx) // seen
      stepDone(ctx)
      llmOrders.tick(bot, ctx) // done -> repeat once, then advance
    }
    assert.equal(ctx.taskPlanArgs, null, "the previous step's args never reach the next step")
    llmOrders.tick(bot, ctx) // starts gather with its own args
    assert.deepEqual(ctx.taskPlanArgs, { step: 'gather', count: 2, by: 'P' })
  })

  it('non-grammar do lines stay chatter: they reach the model and never cancel a plan', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'do light')
    await flush()
    assert.ok(ctx.llmOrder, 'do plan installed')
    handleChat(bot, ticker, 'P', 'do you have coal')
    await flush()
    assert.equal(ctx.llmOrder.text, 'do light', 'chatter never cancels the plan')
    assert.equal(calls.length, 1, 'chatter reached the model')
    assert.deepEqual(bot.lines.filter((l) => l.startsWith('plan: ')), ['plan: light'])
  })

  it('an owned multi-tick skill stays feasible after the pin is consumed', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'do stroll_fixture 3')
    await flush()
    llmOrders.tick(bot, ctx) // pins the skill with its args
    assert.equal(ctx.taskPlanStep, 'stroll_fixture')
    // decide() consumed the pin and picked the step; the episode runs on:
    ctx.taskPlanStep = null
    ctx.step = 'stroll_fixture'
    ctx.stepStatus = 'running'
    ctx.stepGen = (ctx.stepGen | 0) + 1
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.llmOrder, 'still owned')
    const facts = goal.goalFacts(bot, ctx)
    assert.equal(facts.pinned, 'stroll_fixture', 'owned, not consumed')
    assert.ok(goal.MENU.stroll_fixture.feasible(facts), 'stays feasible past the first decide')
    // the arbiter flickers away mid-episode: the owned step re-pins,
    // the plan is not reported done on unfinished work:
    ctx.step = 'gather'
    ctx.stepGen++
    llmOrders.tick(bot, ctx)
    llmOrders.tick(bot, ctx)
    assert.ok(ctx.llmOrder, 're-pinned, not done')
    assert.equal(ctx.taskPlanStep, 'stroll_fixture')
  })

  it('do refuses unknown and non-work steps with the whitelist line, silently for strangers and peers', async () => {
    for (const [line, want] of [
      ['do nosuch', 'no step "nosuch" — try: help'],
      ['do shelter', 'no step "shelter" — try: help'],
      ['do bring', 'try: bring me coal'],
      ['do find', 'try: find me iron'],
      ['do', 'try: do light'],
      ['do light 99', 'try: do light'],
    ]) {
      const bot = mockBot()
      handleChat(bot, tickerFor(bot), 'P', line)
      await flush()
      assert.deepEqual(bot.lines, [want], line)
      assert.ok(!bot._tickerCtx.llmOrder && !bot._tickerCtx.llmAsk, line)
    }
    assert.equal(calls.length, 0)
    const stranger = mockBot()
    handleChat(stranger, tickerFor(stranger), 'Stranger', 'do light')
    await flush()
    assert.deepEqual(stranger.lines, [])
    assert.ok(!stranger._tickerCtx.llmOrder)
    const prev = process.env.BOT2_USERNAME
    process.env.BOT2_USERNAME = 'IdkBot2'
    try {
      const peer = mockBot()
      peer.players.IdkBot2 = { username: 'IdkBot2', entity: { position: { x: 2, y: 64, z: 0 } } }
      handleChat(peer, tickerFor(peer), 'IdkBot2', 'do light')
      await flush()
      assert.deepEqual(peer.lines, [], 'a peer bot line never orders')
      assert.ok(!peer._tickerCtx.llmOrder)
    } finally {
      if (prev === undefined) delete process.env.BOT2_USERNAME
      else process.env.BOT2_USERNAME = prev
    }
    assert.equal(calls.length, 0)
  })

  it('do stroll_fixture 3 pins the skill with count and by; facts carry the pin', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'do stroll_fixture 3')
    await flush()
    assert.equal(calls.length, 0, 'no Messages call')
    assert.ok(bot.lines.includes('plan: stroll_fixture 3'), String(bot.lines))
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'stroll_fixture')
    assert.deepEqual(ctx.taskPlanArgs, { step: 'stroll_fixture', count: 3, by: 'P' })
    const facts = goal.goalFacts(bot, ctx)
    assert.equal(facts.pinned, 'stroll_fixture')
    assert.equal(facts.pinCount, 3)
  })

  it('a work step keeps a 1..64 count from a stubbed model answer; the prompt names skill steps', () => {
    const works = llmOrders.workSteps()
    assert.ok(works.includes('stroll_fixture'), 'loaded skill joins workSteps()')
    assert.deepEqual(llmOrders.validatePlan({ plan: [{ step: 'stroll_fixture', count: 3 }] }, works).steps,
      [{ step: 'stroll_fixture', count: 3, done: '' }])
    assert.equal(llmOrders.validatePlan({ plan: [{ step: 'light', count: 5 }] }, works).steps[0].count, 5)
    assert.ok(llmOrders.validatePlan({ plan: [{ step: 'light', count: 99 }] }, works).error)
    const list = llmOrders.stepList()
    assert.match(list, /^stroll_fixture: fixture step: ordered only/m)
  })

  it('the ask prompt tells the model count means repeats (idkcraft-2pqz)', async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    answer = '{"plan":[]}'
    // rd6q: bare `reforest 10` is an explicit order now (no model call),
    // so the prompt assertion rides an explicit `plan` force instead.
    handleChat(bot, ticker, 'P', 'plan reforest 10')
    await flush()
    assert.match(calls[0].system, /count means repeats/)
  })

  it('BOT_SKILLS off: workSteps/stepList ignore loaded skills', () => {
    const saved = process.env.BOT_SKILLS
    delete process.env.BOT_SKILLS
    try {
      assert.ok(!llmOrders.workSteps().includes('stroll_fixture'))
      assert.doesNotMatch(llmOrders.stepList(), /^stroll_fixture:/m)
    } finally {
      process.env.BOT_SKILLS = saved
    }
  })
})

// Empty-kit build-here (idkcraft-qf05): prod 2026-10-24 planned
// single-step `build` with an empty pack after a confident flat and failed
// 3x `plan stopped at build: not possible now`, then gohome walked the bot
// 20-80 blocks off the flat anchor. installPlan now expands the plan
// gather-first and sites the home at the anchor (like direct `build here`).
describe('llm orders: qf05 empty-kit build-here', () => {
  // Flat dirt world at y<=63, air above: siteFor validates anywhere here.
  function flatBot(items = []) {
    const bot = mockBot(items)
    bot.entity = { position: pos(145, 62, 100), onGround: true }
    bot.players = { P: { username: 'P', entity: { position: pos(146, 62, 100) } } }
    bot.blockAt = (v) => (v && v.y <= 63
      ? { name: 'dirt', boundingBox: 'block' }
      : { name: 'air', boundingBox: 'empty' })
    return bot
  }
  function fakeTicker() {
    return { sited: null, setHome(h, o) { this.sited = { h, o } }, work() {} }
  }
  const freshFlat = () => ({ outcome: 'done', at: Date.now() - 2 * 60 * 1000, cx: 145, cz: 100, r: 12, level: 62, left: 0 })

  it('single-step build with an empty pack expands gather>craft>equip>build', () => {
    const bot = flatBot()
    const ctx = { flatEnd: freshFlat(), flat: null, home: null }
    const ticker = fakeTicker()
    const said = []
    llmOrders.installPlan(bot, ctx, { text: 'bot2 build here', by: 'P', ticker, feed: null },
      [{ step: 'build', done: 'house up' }], (l) => said.push(l))
    assert.deepEqual(ctx.llmOrder.steps.map((s) => s.step), ['gather', 'craft', 'equip', 'build'])
    assert.deepEqual(ctx.llmOrder.steps[3], { step: 'build', done: 'house up' })
    assert.ok(said.join(' ').includes('plan: gather, then craft, then equip, then build'), String(said))
  })

  it('a full pack keeps single-step build; a kit-aware plan is untouched', () => {
    const works = ['gather', 'craft', 'equip', 'build']
    const full = flatBot([{ name: 'oak_planks', count: 20 }])
    assert.deepEqual(
      llmOrders.expandBuildPlan(full, [{ step: 'build', done: '' }], works),
      [{ step: 'build', done: '' }])
    const empty = flatBot()
    assert.deepEqual(
      llmOrders.expandBuildPlan(empty, [{ step: 'light', done: '' }], works),
      [{ step: 'light', done: '' }], 'non-build plans are untouched')
    assert.deepEqual(
      llmOrders.expandBuildPlan(empty,
        [{ step: 'flat', count: 8, done: '' }, { step: 'craft', done: '' }, { step: 'equip', done: '' }, { step: 'build', done: '' }], works).map((s) => s.step),
      ['flat', 'craft', 'equip', 'build'], 'the good shape is untouched')
    assert.deepEqual(
      llmOrders.expandBuildPlan(empty, [{ step: 'flat', count: 8, done: '' }, { step: 'build', done: '' }], works).map((s) => s.step),
      ['flat', 'gather', 'craft', 'equip', 'build'], 'flat>build gains the kit chain')
    assert.deepEqual(
      llmOrders.expandBuildPlan(null, [{ step: 'build', done: '' }], works),
      [{ step: 'build', done: '' }], 'an unreadable pack never rewrites')
  })

  it('only the kit steps the pack lacks are inserted (r1: no dead equip pin)', () => {
    const works = ['gather', 'craft', 'equip', 'build']
    const kitted = flatBot([{ name: 'iron_pickaxe', count: 1 }, { name: 'iron_sword', count: 1 }, { name: 'cobblestone', count: 32 }])
    assert.deepEqual(
      llmOrders.expandBuildPlan(kitted, [{ step: 'build', done: '' }], works).map((s) => s.step),
      ['gather', 'craft', 'build'], 'gear complete: no equip')
    const logged = flatBot([{ name: 'iron_pickaxe', count: 1 }, { name: 'iron_sword', count: 1 },
      ...Array.from({ length: 14 }, () => ({ name: 'oak_log', count: 1 }))])
    assert.deepEqual(
      llmOrders.expandBuildPlan(logged, [{ step: 'build', done: '' }], works).map((s) => s.step),
      ['craft', 'build'], 'logs on hand and geared: craft alone')
    const swordless = flatBot([{ name: 'iron_pickaxe', count: 1 },
      ...Array.from({ length: 14 }, () => ({ name: 'oak_log', count: 1 }))])
    assert.deepEqual(
      llmOrders.expandBuildPlan(swordless, [{ step: 'build', done: '' }], works).map((s) => s.step),
      ['craft', 'equip', 'build'], 'half gear: equip stays')
  })

  it("a bring-only plan on negation text never moves the home (r1)", async () => {
    const bot = flatBot([{ name: 'torch', count: 8 }])
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    const oldHome = { site: { x: 60, y: 62, z: 40 }, built: true }
    ctx.home = oldHome
    ctx.flatEnd = freshFlat() // fresh anchor must not site without a build step
    ctx.flat = null
    answer = '{"plan":[{"step":"bring","item":"torch","count":1,"done":"torch handed over"}]}'
    handleChat(bot, ticker, 'P', "don't build here; bring me a torch")
    await flush()
    assert.ok(ctx.llmOrder, 'the bring plan installed')
    assert.deepEqual(ctx.llmOrder.steps.map((s) => s.step), ['bring'])
    assert.equal(ctx.home, oldHome, 'the real home is kept')
  })

  it('build-here sites the home at the fresh flat anchor; stale anchor falls back to the speaker', () => {
    const bot = flatBot()
    const ctx = { flatEnd: freshFlat(), flat: null, home: null }
    const ticker = fakeTicker()
    llmOrders.installPlan(bot, ctx, { text: 'bot2 build here', by: 'P', ticker, feed: null },
      [{ step: 'build', done: '' }], () => {})
    assert.ok(ticker.sited && ticker.sited.o && ticker.sited.o.fresh, 're-sited fresh')
    assert.ok(Math.hypot(ticker.sited.h.site.x - 145, ticker.sited.h.site.z - 100) <= 16,
      `at the anchor, got ${ticker.sited.h.site.x},${ticker.sited.h.site.z}`)

    const ctx2 = { flatEnd: { ...freshFlat(), at: Date.now() - 60 * 60 * 1000 }, flat: null, home: null }
    const ticker2 = fakeTicker()
    llmOrders.installPlan(bot, ctx2, { text: 'bot2 build here', by: 'P', ticker: ticker2, feed: null },
      [{ step: 'build', done: '' }], () => {})
    assert.ok(ticker2.sited, 'stale anchor still sites at the speaker')
    assert.ok(Math.hypot(ticker2.sited.h.site.x - 146, ticker2.sited.h.site.z - 100) <= 16,
      `near the speaker, got ${ticker2.sited.h.site.x},${ticker2.sited.h.site.z}`)
  })

  it('no siting without build-here text, or with a far speaker', () => {
    const bot = flatBot()
    const ticker = fakeTicker()
    llmOrders.installPlan(bot, {}, { text: 'light up the house', by: 'P', ticker, feed: null },
      [{ step: 'light', done: '' }], () => {})
    assert.equal(ticker.sited, null, 'other orders keep the old home')
    const far = flatBot()
    far.players.P.entity.position = pos(900, 62, 900)
    const ticker2 = fakeTicker()
    llmOrders.installPlan(far, { flatEnd: freshFlat(), flat: null },
      { text: 'bot2 build here', by: 'P', ticker: ticker2, feed: null },
      [{ step: 'build', done: '' }], () => {})
    assert.equal(ticker2.sited, null, 'a far speaker never yanks the site')
  })

  it('end to end: bot2 build here plans gather-first at the anchor and the prompt says so', async () => {
    const bot = flatBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    ctx.flatEnd = freshFlat()
    ctx.flat = null
    answer = '{"plan":[{"step":"build","done":"house up"}]}'
    handleChat(bot, ticker, 'P', 'bot2 build here')
    await flush()
    assert.equal(calls.length, 1)
    assert.match(calls[0].system, /gather, craft and equip before build/, 'the model is told to plan kit-first')
    assert.ok(bot.lines.includes('plan: gather, then craft, then equip, then build'), String(bot.lines))
    assert.deepEqual(ctx.llmOrder.steps.map((s) => s.step), ['gather', 'craft', 'equip', 'build'])
    assert.ok(ctx.home && ctx.home.site, 'the home is sited')
    assert.ok(Math.hypot(ctx.home.site.x - 145, ctx.home.site.z - 100) <= 16,
      `at the anchor, got ${ctx.home.site.x},${ctx.home.site.z}`)
    assert.equal(ctx.home.built, false, 'a fresh unbuilt site pins the bot: gohome needs built')
  })
})

// vf8e.25.5: the exact replies the real model gave in the vf8e.25.4
// simulated smoke (/private/tmp/sim-model.json), replayed deterministically.
describe('llm orders: real-model bring reply shapes (vf8e.25.5)', () => {
  const queue = (bot, replies) => {
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body))
      const text = replies.length ? replies.shift() : '{"plan":[]}'
      return { ok: true, json: async () => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 40 } }) }
    }
  }
  const v2 = async (fn) => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try { await fn() } finally { if (prev === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prev }
  }
  const bring = { bring: true }

  const needBucket = '{"plan":[{"step":"need","item":"bucket","count":1}]}'

  it('v2 remembers exhausted work plans and stops on the third identical attempt', async () => v2(async () => {
    const bot = mockBot()
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    const explore = { step: 'explore', count: 3 }
    const plans = [[{ step: 'explore', count: 2 }], [{ step: 'forage' }, explore], [explore], [explore], [explore]]
    queue(bot, plans.map(plan => JSON.stringify({ plan })))
    handleChat(bot, ticker, 'P', 'bring me coal 1')
    await flush()
    for (const [i, plan] of plans.entries()) {
      for (const { step, count = 1 } of plan) {
        llmOrders.tick(bot, ctx)
        for (let n = 0; n < count; n++) {
          assert.equal(ctx.taskPlanStep, step)
          ctx.step = step
          nextStepGen(ctx)
          stepDone(ctx)
          llmOrders.tick(bot, ctx)
        }
      }
      assert.equal(calls.length, i + 1)
      llmOrders.tick(bot, ctx)
      llmOrders.tick(bot, ctx) // pending reply cannot trigger another call
      await flush()
    }
    assert.match(calls[3].messages[0].content, /Observed prior actions: explore 2: steps ended.*forage, then explore 3: steps ended.*explore 3: steps ended/)
    assert.equal(calls.length, plans.length)
    assert.equal(ctx.llmOrder, null)
    assert.ok(bot.lines.includes('bring me coal 1: tossed 0/1 coal'), String(bot.lines))
  }))

  it('v2 replans a stalled buried walk onto another vein and stop clears the exclusion', async () => v2(async () => {
    const runBring = require('../src/behaviours/bring')
    const bot = mockBot([{ name: 'stone_pickaxe', count: 1 }])
    bot.registry = require('minecraft-data')('26.1.2')
    // Mineflayer docs/api.md findBlocks returns Vec3 positions, blockAt returns a Block.
    const spots = [pos(5, 64, 0), pos(12, 64, 0)]
    bot.findBlocks = ({ matching }) => matching.includes(bot.registry.blocksByName.iron_ore.id) ? spots : []
    bot.blockAt = (p) => spots.some((q) => !q.distanceTo(p)) ? { name: 'iron_ore', position: p } : null
    bot.canDigBlock = () => false
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"bring","item":"iron","count":3}]}'
    const start = async () => {
      handleChat(bot, ticker, 'P', 'bring me iron 3')
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.bring.pos.x, spots[0].x)
    }
    await start()
    for (let i = 0; i < 12 && ctx.bring; i++) await runBring(bot, ctx)
    assert.match(ctx.bringEnd.reason, /buried, no path in/)
    llmOrders.tick(bot, ctx)
    await flush()
    llmOrders.tick(bot, ctx)
    await runBring(bot, ctx)
    await runBring(bot, ctx)
    assert.equal(ctx.bring.pos.x, spots[1].x)
    assert.equal(bot.pathfinder.goal.x, spots[1].x)
    handleChat(bot, ticker, 'P', 'stop')
    assert.equal(ctx.bring, null)
    assert.equal(ctx.llmOrder, null)
    await start()
  }))

  for (const outcome of ['craft', 'refused', 'stopped']) {
    it(`gives a repeated nested self-need one normal root attempt (${outcome})`, async () => v2(async () => {
      const bot = mockBot([{ name: 'coal', count: 2 }, { name: 'oak_log', count: 2 }])
      bot.registry = require('minecraft-data')('26.1.2')
      const { Recipe } = require('prismarine-recipe')(bot.registry)
      bot.recipesAll = (id, metadata) => Recipe.find(id, metadata)
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      const need = (item, count) => JSON.stringify({ plan: [{ step: 'need', item, count }] })
      // Paper trace: gather finds no trees, then coal 4 is pushed and the model
      // keeps asking for its own prerequisite despite having enough to craft.
      queue(bot, ['{"plan":[{"step":"gather"}]}', need('coal', 4), need('coal', 4),
        need('coal', 2), need('coal', 2), need('coal', 2),
        need('torch', 4), need('torch', 4), need('torch', 4)])
      handleChat(bot, ticker, 'P', 'bring me torch 4')
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.taskPlanStep, 'gather')
      ctx.step = 'gather'
      nextStepGen(ctx)
      stepFailed(ctx, 'no-trees')
      llmOrders.tick(bot, ctx)
      await flush()
      for (let i = 0; i < 5; i++) { llmOrders.tick(bot, ctx); await flush() }

      assert.equal(calls.length, 6)
      assert.match(calls[1].messages[0].content, /gather: failed:no-trees/)
      assert.deepEqual(ctx.llmOrder?.bringGoal.stack, [{ item: 'torch', count: 4 }])
      assert.deepEqual(ctx.llmOrder.steps, [{ step: 'bring', item: 'torch', count: 4 }])
      assert.ok(!ctx.bring, 'normal dispatch runs on the next tick')
      if (outcome === 'stopped') {
        handleChat(bot, ticker, 'P', 'stop')
        llmOrders.tick(bot, ctx)
        assert.equal(ctx.llmOrder, null)
        assert.ok(!ctx.bring)
        assert.equal(calls.length, 6)
        return
      }

      llmOrders.tick(bot, ctx)
      assert.equal(ctx.bring?.name, 'torch')
      assert.equal(ctx.bring.want, 4)
      assert.equal(ctx.bring.by, 'P')
      assert.equal(ctx.bring.phase, 'craft')
      if (outcome === 'craft') return

      bringbase.refuse(bot, ctx, 'recipient is unreachable')
      llmOrders.tick(bot, ctx)
      await flush()
      assert.match(calls[6].messages[0].content, /bring torch 4: failed:refused \(recipient is unreachable\)/)
      for (let i = 0; i < 3; i++) { llmOrders.tick(bot, ctx); await flush() }
      assert.equal(ctx.llmOrder, null)
      assert.equal(ctx.bring, null)
      assert.equal(calls.length, 9)
      assert.ok(bot.lines.some((line) => line.endsWith(': tossed 0/4 torch')), String(bot.lines))
      assert.ok(!bot.lines.some((line) => line.includes('pickup not verified')))
    }))
  }

  it('gives a repeated root self-need one normal bring attempt and feeds back its refusal', async () => v2(async () => {
    const bot = mockBot([{ name: 'bucket', count: 3 }])
    bot.registry.itemsByName.bucket = { id: 9 }
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = needBucket
    handleChat(bot, ticker, 'P', 'bring me bucket 2')
    await flush()
    for (let i = 0; i < 3; i++) { llmOrders.tick(bot, ctx); await flush() }
    assert.equal(calls.length, 3)
    assert.match(calls[2].messages[0].content, /cannot add bucket: it is already the current goal/)
    assert.ok(!ctx.bring, 'fallback waits for normal dispatch')
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.bring?.name, 'bucket')
    assert.equal(ctx.bring.want, 2)
    assert.equal(ctx.bring.by, 'P')
    bringbase.refuse(bot, ctx, 'recipient is unreachable')
    llmOrders.tick(bot, ctx)
    await flush()
    assert.equal(calls.length, 4)
    assert.match(calls[3].messages[0].content, /bring bucket 2: failed:refused \(recipient is unreachable\)/)
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.equal(ctx.bring, null)
    assert.equal(calls.length, 4)
  }))

  it('does not grant a fallback after a prior root bring attempt', async () => v2(async () => {
    const bot = mockBot([{ name: 'bucket', count: 1 }])
    bot.registry.itemsByName.bucket = { id: 9 }
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    answer = '{"plan":[{"step":"bring","item":"bucket","count":1}]}'
    handleChat(bot, ticker, 'P', 'bring me bucket 1')
    await flush()
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.bring?.name, 'bucket')
    bringbase.refuse(bot, ctx, 'recipient is unreachable')
    answer = needBucket
    llmOrders.tick(bot, ctx)
    await flush()
    for (let i = 0; i < 3; i++) { llmOrders.tick(bot, ctx); await flush() }
    assert.equal(ctx.llmOrder, null)
    assert.equal(ctx.bring, null)
    assert.equal(calls.length, 4)
  }))

  it('drops a queued root fallback on stop or a replacement order', async () => v2(async () => {
    for (const command of ['stop', 'bring me coal 1']) {
      const bot = mockBot([{ name: 'bucket', count: 1 }, { name: 'coal', count: 1 }])
      bot.registry.itemsByName.bucket = { id: 9 }
      const ticker = tickerFor(bot)
      const ctx = bot._tickerCtx
      answer = needBucket
      handleChat(bot, ticker, 'P', 'bring me a bucket')
      await flush()
      for (let i = 0; i < 3; i++) { llmOrders.tick(bot, ctx); await flush() }
      assert.deepEqual(ctx.llmOrder?.steps, [{ step: 'bring', item: 'bucket', count: 1 }])
      answer = '{"plan":[]}'
      handleChat(bot, ticker, 'P', command)
      await flush()
      llmOrders.tick(bot, ctx)
      assert.equal(ctx.llmOrder, null, command)
      assert.equal(ctx.bring?.name, command === 'stop' ? undefined : 'coal', command)
    }
  }))

  it('a step written as need(item,count) that agrees with its fields is the bare need step', () => {
    const r = llmOrders.validatePlan({ plan: [{ step: 'need(stick,2)', item: 'stick', count: 2 }] }, [], bring)
    assert.deepEqual(r.steps, [{ step: 'need', item: 'stick', count: 2, done: '' }])
    assert.deepEqual(llmOrders.validatePlan({ plan: [{ step: 'need(minecraft:stick, 2)' }] }, [], bring).steps, [{ step: 'need', item: 'stick', count: 2, done: '' }])
  })
  it('conflicting signature arguments are rejected, never guessed', () => {
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'need(iron_ingot,3)', item: 'bucket', count: 3 }] }, [], bring).error, /conflicting arguments/)
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'need(stick,2)', item: 'stick', count: 4 }] }, [], bring).error, /conflicting arguments/)
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'need(stick,2)' }] }, []).error, /no step/, 'outside a bring goal the form stays unknown')
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'craft(stick)' }] }, ['craft'], bring).error, /no step/)
  })
  it('only the minecraft: namespace is stripped', () => {
    assert.equal(llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'minecraft:diamond', count: 1 }] }, []).steps[0].item, 'diamond')
    assert.match(llmOrders.validatePlan({ plan: [{ step: 'bring', item: 'mod:diamond' }] }, []).error, /needs an item/)
  })
  it('the bring prompt names bare step ids and separate item/count fields', async () => v2(async () => {
    const bot = mockBot([{ name: 'coal', count: 1 }])
    queue(bot, ['{"plan":[]}'])
    handleChat(bot, tickerFor(bot), 'P', 'bring me coal 1')
    await flush()
    assert.match(calls[0].system, /bare action id/)
    assert.doesNotMatch(calls[0].system, /need\(item,count\)/)
  }))
  it('BUCKET reply: a conflicting first plan gets ONE retry with the validation error, then runs', async () => v2(async () => {
    const bot = mockBot()
    bot.registry.itemsByName.bucket = { id: 9 }
    bot.registry.itemsByName.iron_ingot = { id: 10 }
    queue(bot, ['{"plan":[{"step":"need(iron_ingot,3)","item":"bucket","count":3,"done":"Goal stack pushes iron_ingot x3"}]}', '{"plan":[{"step":"need","item":"iron_ingot","count":3}]}'])
    const ctx = bot._tickerCtx || null
    handleChat(bot, tickerFor(bot), 'P', 'bring me bucket 1')
    await flush()
    assert.equal(calls.length, 2)
    assert.match(calls[1].messages[0].content, /invalid plan: conflicting arguments in need/)
    assert.deepEqual(bot._tickerCtx.llmOrder.steps.map((s) => `${s.step}:${s.item}:${s.count}`), ['need:iron_ingot:3'])
    void ctx
  }))
  it('DIAMOND reply: root acquire of minecraft:diamond x3 retries once, a second bad plan falls back bounded', async () => v2(async () => {
    const bot = mockBot()
    bot.registry.itemsByName.diamond = { id: 11 }
    const bad = '{"plan":[{"step":"acquire","item":"minecraft:diamond","count":3,"done":"3 diamonds are in the bot inventory"}]}'
    queue(bot, [bad, bad, bad])
    handleChat(bot, tickerFor(bot), 'P', 'bring me diamond 1')
    await flush()
    // A later call, if any, is the FSM fallback's own recipe ask, not a bring retry.
    assert.equal(calls.filter((c) => /bare action id/.test(c.system)).length, 2, 'exactly one retry')
    assert.match(calls[1].messages[0].content, /invalid plan: acquire target mismatch/)
    assert.equal(bot._tickerCtx.llmOrder, null)
    assert.equal(bot._tickerCtx.llmAsk, null)
  }))
  it('a stop while the retry is in flight drops its answer', async () => v2(async () => {
    const bot = mockBot([{ name: 'coal', count: 1 }])
    const ticker = tickerFor(bot)
    let release
    let n = 0
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body))
      n++
      if (n === 2) await new Promise((r) => { release = r })
      const text = n === 1 ? '{"plan":[{"step":"acquire","item":"coal","count":1}]}' : '{"plan":[{"step":"bring","item":"coal","count":1}]}'
      return { ok: true, json: async () => ({ content: [{ type: 'text', text }], usage: {} }) }
    }
    handleChat(bot, ticker, 'P', 'bring me coal 1')
    await flush()
    assert.equal(calls.length, 2)
    handleChat(bot, ticker, 'P', 'stop')
    release()
    await flush()
    assert.equal(bot._tickerCtx.llmOrder, null)
    assert.ok(!bot._tickerCtx.bring)
  }))
  it('a replan answer that fails validation gets one retry inside the round cap, then ends', async () => v2(async () => {
    const bot = mockBot([{ name: 'coal', count: 1 }])
    const ctx = bot._tickerCtx || null
    queue(bot, ['{"plan":[{"step":"bring","item":"coal","count":1}]}', '{"plan":[{"step":"acquire","item":"coal","count":1}]}', '{"plan":[{"step":"acquire","item":"coal","count":1}]}'])
    const ticker = tickerFor(bot)
    handleChat(bot, ticker, 'P', 'bring me coal 1')
    await flush()
    const c = bot._tickerCtx
    llmOrders.tick(bot, c)
    bringbase.refuse(bot, c, 'no route')
    llmOrders.tick(bot, c)
    await flush()
    await flush()
    assert.equal(calls.length, 3, 'first plan + replan + one validation retry')
    assert.match(calls[2].messages[0].content, /invalid plan: acquire target mismatch/)
    assert.equal(c.llmOrder, null)
    void ctx
  }))
})

describe('llm orders: replan diagnostics (vf8e.25.5 review)', () => {
  it('an invalid replan logs its sanitized reason and the goal stack; a mismatch gets the stack-rule hint', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    const seen = []
    console.log = (line) => { seen.push(String(line)) }
    try {
      const bot = mockBot()
      const replies = ['{"plan":[{"step":"need","item":"stick","count":1}]}', '{"plan":[{"step":"bring","item":"torch","count":4}]}', '{"plan":[{"step":"bring","item":"torch","count":4}]}']
      globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ content: [{ type: 'text', text: replies.shift() || '{"plan":[]}' }], usage: { input_tokens: 5, output_tokens: 2 } }) } }
      const ticker = tickerFor(bot)
      handleChat(bot, ticker, 'P', 'bring me torch 4')
      await flush()
      const ctx = bot._tickerCtx
      llmOrders.tick(bot, ctx) // need stick -> replan with stick on the stack
      await flush()
      await flush()
      const line = seen.find((l) => /llm order replan .*outcome=invalid/.test(l))
      assert.match(line, /tokens=5\/2 err="bring target mismatch" stack=torch:4>stick:1/)
      assert.match(calls[2].messages[0].content, /invalid plan: bring target mismatch; bring: root item\+remaining, only when no prerequisite is on the stack/)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })
})

// vf8e.25.6: real haiku answered `need <current goal>` six times on the old
// "cycle or depth limit" line (sim report, vf8e.25.4); replayed here.
describe('llm orders: current-goal context (vf8e.25.6)', () => {
  it('the prompt names the current goal; re-needing it gets a feedback line that says so', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot()
      bot.registry.itemsByName.bucket = { id: 9 }
      const replies = ['{"plan":[{"step":"need","item":"bucket","count":1,"done":"1 bucket held"}]}', '{"plan":[{"step":"need","item":"iron_ingot","count":3}]}', '{"plan":[{"step":"need","item":"iron_ingot","count":3}]}', '{"plan":[]}']
      globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ content: [{ type: 'text', text: replies.shift() || '{"plan":[]}' }], usage: {} }) } }
      handleChat(bot, tickerFor(bot), 'P', 'bring me bucket 1')
      await flush()
      const ctx = bot._tickerCtx
      assert.match(calls[0].messages[0].content, /Current goal: bucket 1 \(root: bring it, or need one missing input of it; never need bucket itself\)/)
      llmOrders.tick(bot, ctx)
      await flush()
      assert.match(calls[1].messages[0].content, /cannot add bucket: it is already the current goal; need one missing input of it, or bring it/)
      llmOrders.tick(bot, ctx)
      await flush()
      assert.deepEqual(ctx.llmOrder.bringGoal.stack, [{ item: 'bucket', count: 1 }, { item: 'iron_ingot', count: 3 }])
      llmOrders.tick(bot, ctx)
      await flush()
      assert.match(calls[2].messages[0].content, /Current goal: iron_ingot 3 \(prerequisite: acquire it/)
      llmOrders.tick(bot, ctx) // the third reply re-needs the current prerequisite
      await flush()
      assert.match(calls[3].messages[0].content, /cannot add iron_ingot: it is already the current goal; need one missing input of it, or acquire it/)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })
  it('a fifth goal past the depth limit is refused by name and the stack stays at 4', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot()
      for (const [n, id] of [['bucket', 9], ['iron_ingot', 10], ['raw_iron', 11], ['stone_pickaxe', 12], ['cobblestone', 13]]) bot.registry.itemsByName[n] = { id }
      const replies = ['iron_ingot', 'raw_iron', 'stone_pickaxe', 'cobblestone'].map((i) => `{"plan":[{"step":"need","item":"${i}","count":1}]}`)
      globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ content: [{ type: 'text', text: replies.shift() || '{"plan":[]}' }], usage: {} }) } }
      handleChat(bot, tickerFor(bot), 'P', 'bring me bucket 1')
      await flush()
      const ctx = bot._tickerCtx
      let deepest = 0
      for (let i = 0; i < 4 && ctx.llmOrder; i++) { deepest = Math.max(deepest, ctx.llmOrder.bringGoal.stack.length); llmOrders.tick(bot, ctx); await flush() }
      assert.strictEqual(deepest, 4)
      assert.ok(calls.some((c) => /cannot add cobblestone: depth limit 4/.test(c.messages[0].content)))
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })
})

// h0lo.71 (owner 2026-12-11: "I don't want to hear why they can't do
// something"): a satisfied step counts done, an infeasible one is skipped and
// re-checked, chooser plans never chat, owner lines report counts.
describe('llm orders: satisfied/infeasible steps never stop the plan (h0lo.71)', () => {
  const goal = require('../src/goal')
  let kept
  beforeEach(() => { kept = { why: goal.stepWhy, light: goal.MENU.light.feasible, gather: goal.MENU.gather.feasible } })
  afterEach(() => { goal.stepWhy = kept.why; goal.MENU.light.feasible = kept.light; goal.MENU.gather.feasible = kept.gather })
  const owner = (bot, ctx, steps, text) => llmOrders.installPlan(bot, ctx, { text, by: 'P', ticker: null, feed: null, explicit: true }, steps, () => {})
  const chooser = (bot, ctx, steps) => llmOrders.installPlan(bot, ctx, { text: 'choose work: no-order', by: 'self', ticker: null, feed: null, explicit: false, choose: true }, steps, (l) => bot.chat(l))
  const runDone = (bot, ctx, step) => {
    ctx.taskPlanStep = null
    ctx.step = step
    ctx.stepStatus = 'running'
    ctx.stepGen = (ctx.stepGen | 0) + 1
    llmOrders.tick(bot, ctx)
    stepDone(ctx)
    llmOrders.tick(bot, ctx)
  }

  it('[beds, light] with both beds placed: beds counts done, light runs, no plan-stopped chat', () => {
    const bot = mockBot()
    const ctx = { work: true }
    goal.stepWhy = (step) => step === 'beds' ? 'beds: both beds are in' : `${step}: not feasible`
    owner(bot, ctx, [{ step: 'beds' }, { step: 'light' }], 'beds and light')
    for (let i = 0; i < 4 && ctx.llmOrder.i === 0; i++) {
      llmOrders.tick(bot, ctx)
      ctx.taskPlanStep = null // the arbiter has nothing to do for beds
    }
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'light')
    assert.equal(ctx.llmOrder.doneN, 1, 'satisfied beds counted done')
    runDone(bot, ctx, 'light')
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.ok(!bot.lines.some((l) => l.startsWith('plan stopped')), String(bot.lines))
    assert.ok(bot.lines.includes('done: beds and light'), String(bot.lines))
  })

  it('an already-lit yard is done, not a failure', () => {
    const bot = mockBot()
    const ctx = { work: true }
    goal.stepWhy = (step) => `${step}: yard lit` // goal.stepWhy's wording for a lit yard
    owner(bot, ctx, [{ step: 'light' }], 'do light')
    for (let i = 0; i < 5 && ctx.llmOrder; i++) {
      llmOrders.tick(bot, ctx)
      ctx.taskPlanStep = null
    }
    assert.equal(ctx.llmOrder, null)
    assert.deepEqual(bot.lines, ['done: do light'])
  })

  it('chooser [light infeasible, gather feasible]: gather runs, light re-checked after, zero chat', () => {
    const bot = mockBot()
    const ctx = { work: true }
    let lightAsked = 0
    goal.MENU.light.feasible = () => { lightAsked++; return false }
    goal.MENU.gather.feasible = () => true
    chooser(bot, ctx, [{ step: 'light' }, { step: 'gather' }])
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'gather', 'the infeasible light is skipped the same tick')
    const before = lightAsked
    runDone(bot, ctx, 'gather')
    llmOrders.tick(bot, ctx) // steps exhausted -> the skipped light gets its re-check
    assert.ok(lightAsked > before, 'light re-checked after gather')
    assert.equal(ctx.llmOrder, null)
    assert.deepEqual(bot.lines, [])
  })

  it('a second hostile return releases autonomous stockpile to productive work (h0lo.134)', (t) => {
    const body = process.env.BOT_BODY
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    process.env.BOT_BODY = 'baritone'
    const facts = goal.goalFacts
    t.mock.method(goal, 'goalFacts', (b, c) => ({ ...facts(b, c), home: 'built', chest: 'yes', surplus: 'yes' }))
    goal.MENU.light.feasible = () => true
    const bot = mockBot()
    // Mineflayer Bot.time.timeOfDay (docs/api.md), as read by site.timeWord.
    bot.time = { timeOfDay: 1000 }
    const ctx = { work: true, llmChooseEp: { tried: [] } }
    const interrupt = (why, seen = true) => {
      assert.equal(ctx.taskPlanStep, 'stockpile')
      if (seen) {
        ctx.taskPlanStep = null
        ctx.step = 'stockpile'
        ctx.stepStatus = 'running'
        nextStepGen(ctx)
        llmOrders.tick(bot, ctx)
        assert.ok(ctx.llmOrder.cur.seen)
      }
      ctx.step = 'gohome'
      ctx.stepStatus = 'running'
      ctx.stepPick = { step: ctx.step, source: 'survival', why }
      nextStepGen(ctx)
      for (let i = 0; i < 4; i++) {
        llmOrders.tick(bot, ctx)
        assert.equal(ctx.taskPlanStep, null)
        assert.equal(ctx.taskPlanArgs, null)
        assert.equal(ctx.llmOrder.i, 0)
      }
      stepDone(ctx)
      llmOrders.tick(bot, ctx)
    }
    chooser(bot, ctx, [{ step: 'stockpile' }, { step: 'light' }])
    llmOrders.tick(bot, ctx)
    interrupt('hostiles', false)
    interrupt('early-dusk')
    interrupt('hostiles')
    interrupt('hostiles')
    assert.equal(ctx.taskPlanStep, 'light')
    assert.equal(ctx.taskPlanArgs.step, 'light')
    assert.equal(ctx.llmOrder.doneN, 0)
    assert.equal(ctx.llmOrder.failN, 1)
    runDone(bot, ctx, 'light')
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null, 'no end-of-plan stockpile recheck')
    assert.ok(ctx.llmChooseEp.tried.includes('stockpile'))
    assert.deepEqual(bot.lines, [])

    chooser(bot, ctx, [{ step: 'stockpile' }])
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.taskPlanStep, 'stockpile', 'a later plan can try again')
    llmOrders.cancel(ctx)
    owner(bot, ctx, [{ step: 'stockpile' }], 'bank surplus')
    llmOrders.tick(bot, ctx)
    interrupt('hostiles')
    interrupt('hostiles')
    assert.equal(ctx.taskPlanStep, 'stockpile', 'owner order resumes')
  })

  it('a chooser plan ending in failure: zero chat, body back the same tick, candidates tried', () => {
    const bot = mockBot()
    const ctx = { work: true, llmChooseEp: { tried: [] } }
    goal.MENU.light.feasible = () => false
    goal.MENU.gather.feasible = () => false
    chooser(bot, ctx, [{ step: 'light' }, { step: 'gather' }])
    llmOrders.tick(bot, ctx)
    assert.equal(ctx.llmOrder, null, 'ended in one tick')
    assert.ok(!ctx.taskPlanStep, 'no pin: the arbiter owns the body')
    assert.deepEqual(bot.lines, [])
    assert.deepEqual(ctx.llmChooseEp.tried, ['light', 'gather'])
  })
})
