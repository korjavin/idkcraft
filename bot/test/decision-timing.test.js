'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')

it('reports the five slowest individual decision calls and pauses collection for a minute', t => {
  const { startTickTiming, startDecisionCall, startDecisionWait, measureDecision } = require('../src/metrics')
  const bot = {}
  let clock = performance.now() + 120000
  t.mock.method(performance, 'now', () => clock)
  const lines = []
  t.mock.method(console, 'log', line => { if (line.startsWith('slow decision ')) lines.push(line) })

  const fast = startTickTiming(null, bot)
  fast.enter('decision')
  measureDecision(bot, 'findBlocks', () => { clock += 499 })
  fast.finish()
  assert.deepEqual(lines, [])

  const slow = startTickTiming(null, bot)
  slow.enter('decision')
  for (const [label, ms] of [['goal.candidates', 90], ['findBlocks', 20], ['findBlocks', 130]]) {
    measureDecision(bot, label, () => { clock += ms })
  }
  slow.enter('facts:castle')
  assert.equal(startDecisionCall(bot, 'findBlocks'), null)
  clock += 190
  slow.enter('decision')
  assert.throws(() => measureDecision(bot, 'feasible.castle', () => {
    clock += 70
    throw new Error('test failure')
  }), /test failure/)
  for (const [label, ms] of [['goalOptions', 100], ['goal.criteria', 60], ['findBlocks', 80]]) {
    measureDecision(bot, label, () => { clock += ms })
  }
  const endWait = startDecisionWait(bot, 'brain.decide')
  clock += 140
  assert.equal(startDecisionCall(bot, 'findBlocks'), null)
  endWait()
  const endProbe = startDecisionCall(bot, 'optionProbe')
  assert.equal(typeof endProbe, 'function')
  clock += 55
  endProbe()
  slow.finish()
  assert.equal(startDecisionCall(bot, 'findBlocks'), null)
  assert.deepEqual(lines, [
    'slow decision wallMs=745 callsMs=[brain.decide=140 findBlocks=130 goalOptions=100 goal.candidates=90 findBlocks=80]'
  ])

  const throttled = startTickTiming(null, bot)
  throttled.enter('decision')
  assert.equal(startDecisionCall(bot, 'findBlocks'), null)
  clock += 600
  throttled.finish()
  assert.equal(lines.length, 1)

  clock += 60000
  const unmeasured = startTickTiming(null, bot)
  unmeasured.enter('decision')
  clock += 510
  unmeasured.finish()
  assert.equal(lines[1], 'slow decision wallMs=510 callsMs=[]')

  clock += 60000
  const aborted = startTickTiming(null, bot)
  aborted.enter('decision')
  assert.equal(typeof startDecisionCall(bot, 'findBlocks'), 'function')
  aborted.releaseDecision()
  assert.equal(startDecisionCall(bot, 'findBlocks'), null)
})
