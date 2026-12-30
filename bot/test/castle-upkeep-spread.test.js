'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const castle = require('../src/behaviours/castle')

function fleet(t) {
  const prior = { ...process.env }
  const settings = { BOT_BODY: 'baritone', BOT_FLEET: 'B2,B3,B4,B5', BOT_STANDALONE: '0' }
  Object.assign(process.env, settings)
  t.after(() => {
    for (const key of Object.keys(settings)) {
      if (prior[key] === undefined) delete process.env[key]
      else process.env[key] = prior[key]
    }
  })
  return { phase: 'complete', fleetProject: 'yard', blueprintVersion: 3, blocked: {} }
}

const bot = (username, x = 0) => ({ username, entity: { position: new Vec3(x, 64, 0) } })
const cell = (idx, x, y = 64) => ({ idx, x, y, z: 0 })

for (const pick of [castle.nextLitter, castle.nextFill]) {
  test(pick.name + ' spreads nearby walks while retaining reach, latch and fallback', t => {
    const st = fleet(t)
    const a = cell(11, 10), b = cell(12, 11), far = cell(13, 30)
    const list = [a, b, far]
    assert.equal(pick(st, list, 100, bot('B2'), {}), a)
    assert.equal(pick(st, list.slice().reverse(), 100, bot('B5'), {}), b)
    assert.equal(pick(st, list, 100, bot('B2', 19), {}), a)
    assert.equal(pick(st, [a, far], 100, bot('B5'), {}), a)
    assert.equal(pick(st, list, 100, bot('B5'), { castleUpkeep: a }), a)
    const latch = { castleGoalIdx: a.idx, castleUpkeep: a }
    assert.equal(pick(st, list, 100, bot('B5'), latch), a)
    assert.equal(pick(st, list, 100, bot('B5', 30), latch), far)
    assert.equal(pick(st, [a], 100, bot('B5'), {}), a)
    assert.equal(pick(st, list, 100, bot('Other'), {}), a)
    assert.equal(pick({ ...st, phase: 'build' }, list, 100, bot('B5'), {}), a)
    assert.equal(pick({ ...st, fleetProject: null }, list, 100, bot('B5'), {}), a)
    st.blocked['3:12'] = { until: 200 }
    assert.equal(pick(st, list, 100, bot('B5'), {}), a)
    process.env.BOT_STANDALONE = '1'
    assert.equal(pick(st, list, 300, bot('B5'), {}), a)
  })
}

test('fill spreads by column and never skips a deeper bottom to find a near tie', t => {
  const st = fleet(t)
  const a = cell(11, 10), b = cell(12, 11, 63), top = cell(13, 11)
  assert.equal(castle.nextFill(st, [top, a, b], 100, bot('B5'), {}), b)
  const deep = cell(14, 11, 56)
  assert.equal(castle.nextFill(st, [top, a, b, deep], 100, bot('B5'), {}), a)
})

test('sweep routes around a reserved wall stair until its release', t => {
  const st = { ...fleet(t), fleetId: '23', blueprintVersion: 200006 }
  const stair = { ...cell(1, 195, 81), z: 21 }
  const other = cell(2, 200)
  const reserved = new Set(['195,81,21'])
  t.mock.method(require('../src/fleet-access-record'), 'snapshot', () => ({ reserved }))
  const pick = list => castle.nextLitter(st, list, 100, bot('B5'), {})
  assert.equal(pick([stair]), null)
  assert.equal(pick([stair, other]), other)
  reserved.clear()
  assert.equal(pick([stair]), stair)
})
