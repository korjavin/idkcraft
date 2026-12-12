'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const hurt = require('../src/hurt')

// bridge/index.js BaritoneBot._refreshOnce mutates position in place,
// _noteLife emits death before physicsTick. isMoving reflects _pathing.
function setup(t, body = 'baritone') {
  const prev = process.env.BOT_BODY
  process.env.BOT_BODY = body
  t.after(() => {
    if (prev === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prev
  })
  t.mock.timers.enable({ apis: ['Date'], now: 10000 })
  const lines = []
  t.mock.method(console, 'log', line => lines.push(line))
  const ctx = { work: true, step: 'castle', castle: { fleetProject: 'private' } }
  const bot = new EventEmitter()
  bot.entity = { position: { y: 121 }, onGround: true }
  bot.pathfinder = { goal: { target: 'private' }, isMoving: () => true }
  hurt.install(bot, ctx)
  const tick = () => bot.emit('physicsTick')
  function die(cause = 'fall') {
    bot.isAlive = false
    ctx.deathMsg = { at: Date.now(), cause }
    assert.equal(hurt.deathCause(bot, ctx), cause)
  }
  return { bot, ctx, tick, die, lines }
}

test('one relative trace includes changed goals and the death poll, even before its tick', t => {
  const { bot, tick, die, lines } = setup(t)
  tick()
  t.mock.timers.tick(100)
  bot.entity.position.y -= 2
  bot.entity.onGround = false
  bot.pathfinder.goal = { target: 'other' }
  tick()
  assert.deepEqual(lines, [])
  t.mock.timers.tick(100)
  bot.entity.position.y -= 4
  bot.entity.onGround = true
  bot.pathfinder.goal = null
  bot.pathfinder.isMoving = () => false
  die()
  tick()
  die()
  assert.deepEqual(lines, ['fleet fall trace ageMs/dy/ground/path/goal=200/6.0/1/1/1,100/4.0/0/1/2,0/0.0/1/0/0'])
})

test('samples expire, unknown fields stay unknown and bursts are bounded', t => {
  const { bot, tick, die, lines } = setup(t)
  tick()
  t.mock.timers.tick(5001)
  bot.entity = {}
  bot.pathfinder = {}
  tick()
  die()
  assert.deepEqual(lines, ['fleet fall trace ageMs/dy/ground/path/goal=0/?/?/?/?,0/?/?/?/?'])
  bot.isAlive = true
  bot.emit('respawn')
  for (let i = 0; i < 100; i++) tick()
  die()
  assert.equal(lines[1].split(',').length, 51)
})

test('non-falls, respawn and leaving fleet work discard the history', t => {
  const { bot, ctx, tick, die, lines } = setup(t)
  tick()
  die('lava')
  die()
  bot.isAlive = true
  tick()
  bot.emit('respawn')
  die()
  bot.isAlive = true
  tick()
  ctx.step = 'gocastle'
  tick()
  ctx.step = 'castle'
  die()
  assert.deepEqual(lines, [])
})

test('other bodies never record the trace', t => {
  const { tick, die, lines } = setup(t, 'mineflayer')
  tick()
  die()
  assert.deepEqual(lines, [])
})
