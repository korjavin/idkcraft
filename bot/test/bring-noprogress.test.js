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

test('a 5-min delivery walk that keeps closing in is not cut; a stuck one is cut at 3 min', () => {
  const walk = (closing) => {
    const bot = fakeBot()
    bot.entity = { position: { x: 0, y: 64, z: 0 } }
    bot.players = { P: { username: 'P', entity: { position: { x: 400, y: 64, z: 0 } } } }
    const o = { kind: 'block', name: 'coal_ore', drop: 'coal', want: 3, have: 3, by: 'P', phase: 'return' }
    const ctx = { bring: o }
    for (let t = 0; t <= 300000; t += 1000) {
      if (closing) bot.entity.position.x = t / 1000
      else bot.entity.position.x = (t / 1000) % 2 // circling in place
      if (bring.noProgressBound(bot, ctx, o, t)) return t
    }
    return null
  }
  assert.strictEqual(walk(true), null)
  const cut = walk(false)
  assert.ok(cut !== null && cut >= 180000 && cut <= 182000, String(cut))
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

test('a confirmed peer supply still beats mining past the blind search cap', () => {
  const bot = fakeBot()
  bot.entity = { position: { x: 0, y: 64, z: 0 } }
  const o = { kind: 'block', name: 'iron_ore', drop: 'raw_iron', want: 16, have: 0, by: 'P', phase: 'chestfetch', chestSeen: ['a', 'b', 'c'] }
  const ctx = { bring: o, chests: [{ x: 5, y: 64, z: 0 }],
    peerChestsAt: Date.now(), peerChests: [{ x: 12, y: 64, z: 0, contents: { raw_iron: 17 }, at: Date.now() }] }
  bring.chestFetch(bot, ctx, o, bot.entity.position)
  assert.strictEqual(ctx.lastGoalKey, 'bring-chest:12,64,0')
})

test('a confirmed stalled return of two out of ten stays partial', async t => {
  for (const [k, v] of Object.entries({ BOT_BODY: 'baritone', BOT_DELIVERY_RECEIPTS: '1' })) {
    const old = process.env[k]
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old })
    process.env[k] = v
  }
  const bot = fakeBot()
  const position = { x: 0, y: 64, z: 0 }
  bot.entity = { position }
  bot.players = { P: { entity: { id: 42, position } } }
  bot.registry = { itemsByName: { raw_iron: { id: 1 } } }
  bot.inventory.items = () => [{ name: 'raw_iron', count: 2 }]
  bot.toss = async (id, meta, n) => ({ receipt: Promise.resolve(n) })
  const o = { kind: 'block', name: 'iron_ore', drop: 'raw_iron', want: 10, have: 2, by: 'P', phase: 'find' }
  const ctx = { bring: o }
  bring.noProgressBound(bot, ctx, o, 0)
  assert.strictEqual(bring.noProgressBound(bot, ctx, o, 181000), true)
  await bring(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(ctx.bringEnd.received, 2)
  assert.strictEqual(ctx.bringEnd.requested, 10)
  assert.strictEqual(ctx.bringEnd.outcome, 'unverified')
  assert.ok(bot.said.some(m => m.includes('2/10')))
})
