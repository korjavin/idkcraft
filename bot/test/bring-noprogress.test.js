'use strict'
// h0lo.60: an owner bring with no progress for 3 min ends; block orders cap chest visits.
const test = require('node:test')
const assert = require('node:assert')
const bring = require('../src/behaviours/bring')

const fakeBot = () => {
  const said = []
  return { said, chat: (m) => said.push(m), pathfinder: { goal: null, setGoal () {} }, inventory: { items: () => [] } }
}

test('a share stuck 3 min refuses with a chat line and clears the order', () => {
  const bot = fakeBot()
  const o = { kind: 'share', name: 'share', by: 'P', phase: 'return', items: [] }
  const ctx = { bring: o }
  assert.strictEqual(bring.noProgressBound(bot, ctx, o, 0), false)
  assert.strictEqual(bring.noProgressBound(bot, ctx, o, 179000), false)
  assert.strictEqual(bring.noProgressBound(bot, ctx, o, 181000), true)
  assert.strictEqual(ctx.bring, null)
  assert.ok(bot.said.some((m) => /no progress on the share/.test(m)), bot.said.join('|'))
})

test('a block bring with goods in hand returns them partial after 3 min', () => {
  const bot = fakeBot()
  const o = { kind: 'block', name: 'iron_ore', drop: 'raw_iron', want: 16, have: 5, by: 'P', phase: 'find' }
  const ctx = { bring: o }
  bring.noProgressBound(bot, ctx, o, 0)
  assert.strictEqual(bring.noProgressBound(bot, ctx, o, 181000), true)
  assert.strictEqual(ctx.bring, o)
  assert.strictEqual(o.phase, 'return')
  assert.strictEqual(o.giveWant, 5)
})

test('progress (have changes) restarts the clock', () => {
  const bot = fakeBot()
  const o = { kind: 'block', name: 'iron_ore', drop: 'raw_iron', want: 16, have: 1, by: 'P', phase: 'find' }
  const ctx = { bring: o }
  bring.noProgressBound(bot, ctx, o, 0)
  o.have = 2
  assert.strictEqual(bring.noProgressBound(bot, ctx, o, 170000), false)
  assert.strictEqual(bring.noProgressBound(bot, ctx, o, 300000), false)
})

test('a block order with 3 chests tried stops chest-hopping and goes to find', () => {
  const bot = fakeBot()
  bot.entity = { position: { x: 0, y: 64, z: 0 } }
  const o = { kind: 'block', name: 'iron_ore', drop: 'raw_iron', want: 16, have: 0, by: 'P', phase: 'chestfetch', chestSeen: ['a', 'b', 'c'] }
  const ctx = { bring: o, home: { chest: { x: 5, y: 64, z: 5 } } }
  bring.chestFetch(bot, ctx, o, bot.entity.position)
  assert.strictEqual(o.phase, 'find')
  assert.strictEqual(o.chestTried, true)
})
