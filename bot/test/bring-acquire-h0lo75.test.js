'use strict'

// h0lo.75: an item order that would refuse hands its root item to the
// generic acquire resolver once, delivers what it lands, and ends with one
// numbers line at the bound. acquire.js itself is stubbed (its own tests
// cover the resolver); this pins the bring seam around it.

const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const bringitem = require('../src/behaviours/bringitem')
const acquireMod = require('../src/behaviours/acquire')
const { refuse } = require('../src/behaviours/bringbase')

function mockBot(items = []) {
  const lines = []
  const bot = {
    lines,
    entity: { position: { x: 0, y: 64, z: 0 } },
    registry: { blocksByName: {}, itemsByName: {} },
    pathfinder: { goal: null, setGoal: () => {}, isMoving: () => false },
    _items: items,
    inventory: { items: () => bot._items },
    chat(line) { lines.push(String(line)) },
  }
  return bot
}

const realAcquire = acquireMod.acquire
bringitem.setAcquireSource(acquireMod)
afterEach(() => { acquireMod.acquire = realAcquire })

describe('bring acquire fallback (h0lo.75)', () => {
  it('a refusal on an item order becomes an acquire run, then delivers', () => {
    const bot = mockBot()
    const o = { kind: 'item', name: 'iron_ingot', names: ['iron_ingot'], want: 2, by: 'P', items: [], have: 0, phase: 'craft' }
    const ctx = { bring: o }
    refuse(bot, ctx, 'some refusal')
    assert.equal(ctx.bring, o)
    assert.equal(o.phase, 'acquire')
    assert.deepEqual(o.acq.item, 'iron_ingot')
    assert.equal(o.acq.n, 2)
    assert.deepEqual(bot.lines, ['getting 2 iron_ingot myself'])
    let calls = 0
    acquireMod.acquire = (b, c, item, n) => { calls++; if (calls < 3) return 'running'; b._items.push({ name: item, count: n }); return 'done' }
    for (let i = 0; i < 5 && o.phase === 'acquire'; i++) bringitem.acquireTick(bot, ctx, o)
    assert.equal(o.phase, 'return')
    assert.equal(o.have, 2)
    assert.ok(!bot.lines.some((l) => /can't|still short/.test(l)), `lines: ${bot.lines}`)
  })

  it('a sub-order refusal re-targets the parent item', () => {
    const bot = mockBot()
    const o = { kind: 'block', name: 'stone', drop: 'cobblestone', want: 8, subFor: 'furnace', subWant: 8, subWord: 'cobblestone',
      parent: { kind: 'item', name: 'furnace', names: ['furnace'], want: 1 } }
    const ctx = { bring: o }
    refuse(bot, ctx, 'x')
    assert.equal(o.phase, 'acquire')
    assert.equal(o.acq.item, 'furnace')
    assert.equal(o.subFor, null)
  })

  it('the bound ends with one numbers line and only once', () => {
    const bot = mockBot([{ name: 'iron_ingot', count: 1 }])
    const o = { kind: 'item', name: 'iron_ingot', names: ['iron_ingot'], want: 3, by: 'P', items: [], have: 0, packBase: {} }
    const ctx = { bring: o }
    assert.equal(bringitem.startAcquire(bot, ctx, o), true)
    acquireMod.acquire = () => 'failed:no-mine-iron_ore'
    bringitem.acquireTick(bot, ctx, o)
    // the 1 in hand is delivered as a partial, never a second acquire run
    assert.equal(o.phase, 'return')
    assert.ok(bot.lines.includes('only 1 iron_ingot, coming'), `lines: ${bot.lines}`)
    assert.equal(bringitem.startAcquire(bot, ctx, o), false)
  })

  it('nothing landed: the bounded line, order ends', () => {
    const bot = mockBot()
    const o = { kind: 'item', name: 'iron_ingot', names: ['iron_ingot'], want: 2, by: 'P', items: [], have: 0 }
    const ctx = { bring: o }
    bringitem.startAcquire(bot, ctx, o)
    o.acq.until = Date.now() - 1
    bringitem.acquireTick(bot, ctx, o)
    assert.equal(ctx.bring, null)
    assert.equal(bot.lines.at(-1), '0/2 iron_ingot, still short: time')
  })

  it('self, wool and block orders keep their own paths', () => {
    const bot = mockBot()
    for (const o of [
      { kind: 'item', name: 'iron_ingot', names: ['iron_ingot'], want: 1, self: true },
      { kind: 'block', name: 'coal_ore', want: 3 },
      { name: 'coal', want: 3 },
    ]) assert.equal(bringitem.startAcquire(bot, { bring: o }, o), false)
  })

  it('a tool family takes its cheapest tier and one copy', () => {
    const bot = mockBot()
    const o = { kind: 'item', name: 'axe', names: ['iron_axe', 'stone_axe', 'wooden_axe'], want: 3 }
    bringitem.startAcquire(bot, { bring: o }, o)
    assert.equal(o.acq.item, 'wooden_axe')
    assert.equal(o.acq.n, 1)
    assert.equal(o.want, 3, 'the order keeps its want')
  })

  it("'bed 3' with 2 beds in the pack keeps want 3 and delivers all held", () => {
    const bot = mockBot([{ name: 'white_bed', count: 2 }])
    const o = { kind: 'item', name: 'bed', names: ['white_bed', 'black_bed'], want: 3, by: 'P', items: [], have: 0, packBase: {}, craftTarget: 'white_bed' }
    const ctx = { bring: o }
    refuse(bot, ctx, 'x')
    assert.equal(o.want, 3)
    acquireMod.acquire = (b, c, item, n) => (b._items.reduce((t, i) => t + (i.name === item ? i.count : 0), 0) >= n ? 'done' : 'failed:no-source')
    bringitem.acquireTick(bot, ctx, o)
    assert.equal(o.phase, 'return')
    assert.equal(o.have, 2, 'both held beds go, not one')
  })
})

describe('acquire guards (h0lo.75)', () => {
  it('bulk mine forbids a laid structure cell and allows plain ground', () => {
    const bot = { blockAt: (p) => ({ name: 'stone', position: p }) }
    assert.equal(acquireMod.guarded(bot, {}, { x: 1, y: 60, z: 1 }), false)
    const castle = require('../src/castle')
    const realP = castle.protects
    castle.protects = () => true // every cell is a laid castle cell
    try {
      assert.equal(acquireMod.guarded(bot, { castle: { site: { x: 0, y: 64, z: 0 } } }, { x: 1, y: 64, z: 1 }), true)
    } finally { castle.protects = realP }
  })

  it('a wool gap inside a bring acquire run ends at once, never idles on its own order', () => {
    const bot = mockBot()
    const ctx = { bring: { phase: 'acquire' }, acquire: {} }
    const r = acquireMod.acquire(bot, ctx, 'white_wool', 3)
    assert.match(String(r), /^failed:/)
  })
})
