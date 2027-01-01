'use strict'
// owner 2026-11-13 haul: a v2 chest visit also fills stone and planks to the keep; v1 does not.
const { it } = require('node:test')
const assert = require('node:assert/strict')
const stockpile = require('../src/behaviours/stockpile')
const castlefetch = require('../src/behaviours/castlefetch')

it('v2 draw tops stone and planks up to the keep; v1 does not', async () => {
  const bot = { inventory: { items: () => [] }, registry: { itemsByName: {} } }
  const calls = []
  const orig = stockpile.withdrawAnyFromChest
  const body = process.env.BOT_BODY
  stockpile.withdrawAnyFromChest = async (b, c, names, want) => {
    calls.push([names.join(','), want])
    return { got: 0, name: names[0], counts: { cobblestone: 500, oak_planks: 100 } }
  }
  try {
    const ctx = { castle: { status: 'fetching stairs' } }
    process.env.BOT_BODY = 'baritone'
    await castlefetch.drawChest(bot, ctx, { kind: 'torch', short: 16 }, { x: 0, y: 64, z: 0 }, 16)
    await castlefetch.drawChest(bot, ctx, { kind: 'stone', short: 16 }, { x: 0, y: 64, z: 0 }, 16)
    assert.ok(calls.some((c) => c[0] === 'cobblestone' && c[1] === castlefetch.LOAD.stone + require('../src/behaviours/castle').reserveOf('stone')), JSON.stringify(calls))
    assert.ok(calls.some((c) => c[0] === 'oak_planks' && c[1] === 64), JSON.stringify(calls))
    assert.equal(castlefetch.LOAD.stone + require('../src/behaviours/castle').reserveOf('stone'), stockpile.STONE_KEEP, 'the haul never exceeds the bank-back keep')
    calls.length = 0
    bot.registry.itemsByName.glass_pane = {}
    await castlefetch.drawChest(bot, ctx, { kind: 'pane', short: 16 }, { x: 0, y: 64, z: 0 }, 16)
    assert.ok(calls.some(([names]) => names.includes('glass_pane')))
    assert.ok(!calls.some(([names, want]) => names === 'oak_planks' || (names === 'cobblestone' && want > 2)), JSON.stringify(calls))
    calls.length = 0
    delete process.env.BOT_BODY
    await castlefetch.drawChest(bot, ctx, { kind: 'stone', short: 16 }, { x: 0, y: 64, z: 0 }, 16)
    assert.ok(!calls.some((c) => c[0] === 'oak_planks'), JSON.stringify(calls))
  } finally {
    stockpile.withdrawAnyFromChest = orig
    if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body
  }
})

for (const mode of ['lining', 'ordinary', 'cancel', 'outside', 'prep', 'no increase']) {
  it('banked soil for the dry canal — ' + mode, async t => {
    const old = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (old === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
    const st = { site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3, phase: 'complete' }
    const ctx = { castle: st, work: true, step: 'castlefetch', castleFetch: { kind: 'stone' },
      castleWord: { kind: 'stone', repair: true, lining: 159 } }
    const castle = require('../src/behaviours/castle')
    castle.manualTidy(st, true)
    if (mode === 'ordinary') delete ctx.castleWord.lining
    if (mode === 'prep') ctx.castleFetch.prepSupply = {}
    let dirt = 8, requests = 0
    const bot = { inventory: { items: () => [{ name: 'dirt', count: dirt }] }, registry: { itemsByName: {} } }
    t.mock.method(stockpile, 'withdrawAnyFromChest', async (_b, _ctx, names, n) => {
      if (mode === 'cancel') castle.manualTidy(st, false)
      if (!names.includes('dirt')) return { got: 0, counts: { dirt: 348 } }
      requests++
      assert.equal(n, 64)
      if (mode !== 'no increase') dirt += n
      return { got: n, counts: { dirt: 348 - n } }
    })
    const at = { x: mode === 'outside' ? 68 : 16, y: 65, z: -2 }
    const r = await castlefetch.drawChest(bot, ctx, { kind: 'stone', short: 63 }, at, 166)
    assert.equal(r.left, 166)
    assert.equal(requests, ['lining', 'no increase'].includes(mode) ? 1 : 0)
    assert.equal(r.dirt || 0, mode === 'lining' ? 64 : 0)
  })
}

it('a shared soil sighting survives empty stone searches until a local read contradicts it', t => {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const Vec3 = require('vec3')
  const st = { site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3, phase: 'complete' }
  const f = { kind: 'stone' }
  const ctx = { castle: st, work: true, step: 'castlefetch', castleFetch: f,
    castleStoneBarren: { n: 2, at: Date.now() }, castleWord: { kind: 'stone', repair: true, lining: 159 } }
  require('../src/behaviours/castle').manualTidy(st, true)
  const bot = { entity: { position: new Vec3(17, 65, -2) }, blockAt: () => ({ name: 'chest' }),
    inventory: { items: () => [] }, registry: { itemsByName: {} } }
  t.mock.method(stockpile, 'nearbyChestsAll', () => [{ x: 16, y: 65, z: -2, at: Date.now(), contents: { dirt: 348 } }])
  assert.equal(castlefetch.pickChest(bot, ctx, f, 'stone')?.k, '16,65,-2')
  ctx.castleChestState = { '16,65,-2': { ts: Date.now(), counts: {} } }
  assert.equal(castlefetch.pickChest(bot, ctx, { kind: 'stone' }, 'stone'), null)
})
