'use strict'

// h0lo.1: the standing clock in stall-status.observe, for every decision source.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { observe } = require('../src/stall-status')

function rig(t, extra = {}) {
  const logs = []
  t.mock.method(console, 'log', s => logs.push(String(s)))
  const bot = { username: 'B1', entity: { position: { x: 0, y: 64, z: 0 } }, players: { Owner: {} }, game: {}, ...extra }
  const ctx = { step: 'castle' }
  let now = 1_000_000
  const tick = (decision, n = 1) => { for (let i = 0; i < n; i++) { observe(bot, ctx, decision, now, null, true); now += 1000 } }
  const idle = () => logs.filter(s => s.startsWith('idle '))
  return { bot, ctx, tick, idle }
}

const reflex = { source: 'reflex', action: 'enclosed' }

test('idle: a still body under a reflex decision logs one line on episode end', t => {
  const r = rig(t)
  r.tick(reflex, 5)
  r.bot.entity.position = { x: 5, y: 64, z: 0 }
  r.tick(reflex)
  const lines = r.idle()
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^idle bot=B1 reason=[a-z-]+ secs=(\d+) source=reflex action=enclosed step=castle allowed=0$/)
  assert.ok(+/secs=(\d+)/.exec(lines[0])[1] >= 4)
})

test('idle: walking, an open window or an in-flight dig log nothing', t => {
  const r = rig(t)
  for (let i = 0; i < 5; i++) { r.bot.entity.position = { x: i, y: 64, z: 0 }; r.tick(reflex) }
  r.bot.currentWindow = {}
  r.tick(reflex, 5)
  r.bot.currentWindow = null
  r.ctx.digInFlight = true
  r.tick(reflex, 5)
  assert.deepEqual(r.idle(), [])
})

test('idle: a prep wait reports the ledger reason class; heartbeat at 60 s', t => {
  const r = rig(t)
  const logs = []
  t.mock.method(console, 'log', s => logs.push(String(s)))
  const bot = r.bot
  const ctx = { step: 'castle', stepPick: { source: 'fleet-prep-wait' } }
  for (let i = 0; i <= 60; i++) observe(bot, ctx, { source: 'goal-fsm', action: 'castle' }, 2_000_000 + i * 1000, { reason: 'stone-reserve-met' }, true)
  assert.match(logs.find(s => s.startsWith('idle ')), /reason=stone-reserve-met secs=60 /)
})

test('idle: a reason flip while standing keeps every second', t => {
  const r = rig(t)
  r.tick(reflex, 3)
  r.ctx.wait = { reason: 'other' }
  r.tick(reflex, 3)
  r.bot.entity.position = { x: 5, y: 64, z: 0 }
  r.tick(reflex)
  const total = r.idle().reduce((n, s) => n + +/secs=(\d+)/.exec(s)[1], 0)
  assert.equal(total, 5)
})

test('idle: sleeping is allowed', t => {
  const r = rig(t, { isSleeping: true })
  r.tick({ source: 'goal-fsm', action: 'rest' }, 5)
  r.bot.isSleeping = false
  r.bot.entity.position = { x: 9, y: 64, z: 0 }
  r.tick({ source: 'goal-fsm', action: 'rest' })
  assert.match(r.idle()[0], /allowed=1$/)
})

test('idle: an owner stay order holding on arrival is allowed', t => {
  for (const key of ['comehome', 'gocastle']) {
    const r = rig(t)
    r.ctx[key] = { phase: 'hold' }
    r.tick({ source: 'goal-fsm', action: key }, 5)
    r.bot.entity.position = { x: 9, y: 64, z: 0 }
    r.tick({ source: 'goal-fsm', action: key })
    assert.match(r.idle()[0], /allowed=1$/)
  }
  const r = rig(t)
  r.ctx.comehome = { phase: 'walk' }
  r.tick({ source: 'goal-fsm', action: 'comehome' }, 5)
  r.bot.entity.position = { x: 9, y: 64, z: 0 }
  r.tick({ source: 'goal-fsm', action: 'comehome' })
  assert.match(r.idle()[0], /allowed=0$/)
})
