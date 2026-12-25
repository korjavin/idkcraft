const test = require('node:test')
const assert = require('node:assert/strict')
const stock = require('../src/behaviours/stockpile')
const castle = require('../src/behaviours/castle')

test('completed fleet lighthouse keeps the blocked stripe fetch target across stockpile', () => {
  const kind = 'white_stripe'
  const ctx = { castle: { phase: 'complete', fleetProject: 20, blueprintVersion: 92004 },
    castleWord: { word: 'blocked', kind, left: 2 } }
  const items = [{ name: 'diorite', count: castle.reserveOf(kind) - 8 }, { name: 'diorite', count: 10 }]
  const bot = { inventory: { items: () => items } }
  assert.equal(stock.surplusCount(bot, ctx), 0)
  items.push({ name: 'calcite', count: 5 })
  assert.equal(stock.surplusCount(bot, ctx), 5)
  ctx.castleWord = { word: 'clear' }
  assert.equal(stock.surplusCount(bot, ctx), castle.reserveOf(kind) + 7)
})

test('stripe banking cap follows both fetch load sizes', () => {
  const { FETCH, LOAD } = require('../src/behaviours/castlefetch')
  for (const [kind, name] of [['white_stripe', 'diorite'], ['red_stripe', 'red_wool']]) {
    const ctx = { castle: { phase: 'complete', fleetProject: 20, blueprintVersion: 92004 },
      castleWord: { kind, left: 80 } }
    const bot = { inventory: { items: () => [{ name, count: 64 }] } }
    const kept = 64 - stock.surplusCount(bot, ctx) - castle.reserveOf(kind)
    assert.equal(kept, FETCH[kind])
    assert.equal(kept, LOAD[kind])
  }
})
