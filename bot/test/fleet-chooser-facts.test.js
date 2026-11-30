'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const castle = require('../src/behaviours/castle')
const goal = require('../src/goal')
const llm = require('../src/llm-orders')
const { setup, names } = require('./fixtures/fleet-castle')

test('the work ticker reads incomplete fleet terrain again only for a plausible autonomous pick', async t => {
  for (const [label, pick, expectedScans, ask] of [
    ['ordinary shelter', 'shelter', 1, false],
    ['disabled', 'rest', 1, false],
    ['cooldown', 'rest', 1, false],
    ['active plan', 'rest', 1, false],
    ['night after selection', 'rest', 1, false],
    ['day after selection', 'rest', 2, true],
  ]) await t.test(label, async t => {
    const { client } = setup(t), c = client(names[0])
    c.say('build castle 80')
    const { bot, ctx } = c, st = ctx.castle
    const env = { LLM_CHOOSE: label === 'disabled' ? '0' : '1', ANTHROPIC_API_KEY: 'test' }
    for (const [key, val] of Object.entries(env)) {
      const before = process.env[key]
      process.env[key] = val
      t.after(() => { if (before == null) delete process.env[key]; else process.env[key] = before })
    }
    const cx = (st.site.x + 24) >> 4, cz = (st.site.z + 24) >> 4, read = bot.blockAt.bind(bot)
    let missing = 0
    bot.blockAt = p => {
      if ((p.x >> 4) === cx && (p.z >> 4) === cz) { missing++; return null }
      return read(p)
    }
    assert.ok(castle.siteLoaded(bot, st), 'the corners are readable but an interior chunk is absent')
    const menu = castle.menuFact, scans = []
    t.mock.method(castle, 'menuFact', (...args) => {
      const before = missing, word = menu(...args)
      scans.push(missing - before)
      return word
    })
    const decide = goal.decide, calls = []
    t.mock.method(goal, 'decide', async (...args) => {
      const result = await decide(...args)
      if (label === 'cooldown') ctx.llmChooseAt = Date.now()
      if (label === 'active plan') ctx.llmOrder = { steps: [{ step: 'light' }], i: 0 }
      if (label === 'night after selection') bot.time.timeOfDay = 14500
      if (label === 'day after selection') bot.time.timeOfDay = 6000
      return label === 'ordinary shelter' ? result : { ...result, action: pick }
    })
    if (label === 'day after selection' || label === 'ordinary shelter') bot.time.timeOfDay = 14500
    t.mock.method(llm, 'ask', (_bot, _ctx, request) => calls.push(request.choose))
    assert.equal((await c.ticker.tick()).decision.action, pick)
    assert.equal(scans.length, expectedScans)
    assert.ok(scans.every(n => n >= 256), 'each fact read really visits the missing interior chunk')
    assert.deepEqual(calls, ask ? [{ regime: 'castle-stalled', trigger: pick }] : [])
  })
})
