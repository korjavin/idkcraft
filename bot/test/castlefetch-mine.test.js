// idkcraft-neuc.53: castlefetch stone leg on v2 — one bot.mine call for
// the batch shortfall and no bot.dig; a mine-stall keeps the
// failed:castlefetch-dig-stall reason. Run: `cd bot && npm test`.
'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const castlefetch = require('../src/behaviours/castlefetch')
require('../src/behaviours/bring') // wire the private acquisition driver

function mockBot({ items = [], mineImpl = null, digImpl = null, pos = null } = {}) {
  const calls = { mine: [], dig: [] }
  const bot = {
    calls,
    _items: items,
    entity: { position: pos || { ...OUTSIDE }, onGround: true },
    inventory: { items: () => bot._items },
    blockAt: () => null,
    findBlocks: () => [],
    pathfinder: {},
    chat: () => {},
  }
  if (mineImpl) bot.mine = mineImpl(bot, calls)
  bot.dig = digImpl || (async (block) => { calls.dig.push(block) })
  return bot
}

function stoneCtx() {
  return {
    stepStatus: 'running',
    lastGoalKey: '',
    castleFetchInFlight: false,
    castle: { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 1 },
    castleFetch: { kind: 'stone', chestWaits: 0, skips: 0, noGain: 0, t0: Date.now(), blocks0: 0 },
  }
}

// Outside every guard box used here (the site box spans roughly 0..30):
// starting outside means the mine starts at once, no walk-out.
const OUTSIDE = { x: 500, y: 64, z: 500 }

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('castlefetch v2 mine branch (idkcraft-neuc.53)', () => {
  it('v2 holds the same fetch leg and progress until its carried pick equips before mine', async () => {
    const previous = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const pick = { name: 'stone_pickaxe', count: 1 }
      const bot = mockBot({ items: [pick], mineImpl: (b, calls) => async () => { assert.equal(b.heldItem, pick); calls.mine.push({}) } })
      const ctx = stoneCtx(), f = ctx.castleFetch
      f.dug = 12
      let release
      bot.equip = (item) => new Promise((resolve) => { release = () => { bot.heldItem = item; resolve() } })
      const d = { kind: 'stone', word: 'batch', short: 8 }
      castlefetch.digTick(bot, ctx, f, d)
      await flush()
      assert.equal(typeof release, 'function')
      for (let i = 0; i < 3; i++) castlefetch(bot, ctx)
      assert.equal(bot.calls.mine.length, 0)
      assert.equal(ctx.castleFetch, f)
      assert.equal(f.dug, 12)
      assert.equal(ctx.stepStatus, 'running')
      release()
      await flush()
      castlefetch(bot, ctx) // the hold completes without advancing the parent
      castlefetch.digTick(bot, ctx, f, d)
      await flush()
      assert.equal(bot.calls.mine.length, 1)
      assert.equal(ctx.stepStatus, 'done')
    } finally {
      if (previous === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = previous
    }
  })
  it('one bot.mine call for the shortfall, no bot.dig, done on resolve', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: (b, calls) => async (names, count, opts) => { calls.mine.push({ names, count, opts }) },
    })
    const ctx = stoneCtx()
    const d = { kind: 'stone', word: 'batch', short: 8 }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, d)
    assert.equal(bot.calls.mine.length, 1, 'exactly one mine call')
    assert.deepEqual(bot.calls.mine[0].names, require('../src/behaviours/castlefetch').MINE_ROCK)
    assert.equal(bot.calls.mine[0].count, 8)
    assert.equal(bot.calls.mine[0].opts.radius, 32, 'the pickStone search radius')
    assert.equal(typeof bot.calls.mine[0].opts.forbid, 'function')
    assert.equal(bot.calls.dig.length, 0, 'no single digs on the mine path')
    await flush()
    assert.equal(ctx.castleFetchInFlight, false)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('a native mine without a demand settles and only tracks the stone fetch leg', async () => {
    for (const kind of ['stone', 'pane', 'stairs', undefined]) {
      const bot = mockBot({
        items: [{ name: 'stone_pickaxe', count: 1 }],
        mineImpl: (_bot, calls) => async (_names, _count, opts) => { calls.mine.push(opts) },
      })
      const ctx = stoneCtx()
      ctx.castleFetch.kind = kind
      castlefetch.digTick(bot, ctx, ctx.castleFetch)
      const opts = bot.calls.mine[0]
      assert.equal(typeof opts.onArm === 'function', kind === 'stone' || kind === undefined)
      await flush()
      assert.equal(ctx.castleFetchInFlight, false)
      assert.equal(ctx.stepStatus, 'done')
    }
  })

  it('a mine-stall keeps the dig-stall reason string', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { throw new Error('mine-stall') },
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-dig-stall')
  })

  it('a mine-noPath ends the leg no-stone', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { throw new Error('mine-noPath') },
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 }) // no rock in reach either
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stone')
  })

  it('a mine-futile ends the leg no-stone', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { throw new Error('mine-futile') },
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 }) // no rock in reach either
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stone')
  })

  it('a partial mine end re-arms at the new stance instead of failing', async () => {
    let arms = 0
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 5 }],
      mineImpl: (b, calls) => async () => {
        calls.mine.push({})
        if (++arms === 1) {
          const e = new Error('mine-futile')
          e.mineHave = 9 // broke 4 over the arm-time 5, then the spot died
          throw e
        }
      },
    })
    const ctx = stoneCtx()
    const d = { kind: 'stone', word: 'batch', short: 8 }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, d)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running', 'no finish on a depleted spot')
    assert.equal(ctx.castleFetchInFlight, false, 'in-flight cleared for the re-arm')
    assert.equal(ctx.castleFetch.mineReloc, 1)
    castlefetch.digTick(bot, ctx, ctx.castleFetch, d)
    await flush()
    await flush()
    assert.equal(bot.calls.mine.length, 2, 're-armed at the new stance')
    assert.equal(ctx.stepStatus, 'done')
  })

  it('a zero-gain stall on a spent stance re-arms instead of failing', async () => {
    const bot = mockBot({
      pos: { x: 120.5, y: 64, z: 120.5 },
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 5 }],
      mineImpl: (b, calls) => async () => { calls.mine.push({}); throw new Error('mine-stall') },
    })
    bot.blockAt = () => ({ name: 'stone', position: { x: 121, y: 64, z: 120 } })
    const ctx = stoneCtx()
    ctx.castleFetch.qTarget = { k: 'q7', x: 121, y: 64, z: 120, stance: { x: 120, y: 64, z: 120 } }
    const leg = ctx.castleFetch
    castlefetch.digTick(bot, ctx, leg, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running', 'no fail on a spent stance')
    assert.equal(leg.mineReloc, 1)
    assert.equal(leg.qTarget, null, 'the spent stance retires')
    assert.ok((leg.skip || new Set()).has('q7'))
  })

  it('a far quarry stance walks before any mine', async () => {
    const goals = []
    let mined = 0
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { mined++; },
    })
    bot.pathfinder.setGoal = (g) => goals.push(g)
    const ctx = stoneCtx()
    ctx.castleFetch.qTarget = { k: 'q', x: 10, y: 64, z: 10, stance: { x: 20, y: 64, z: 20 } }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    assert.equal(mined, 0, 'no verb while walking to the stance')
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(goals.length, 1, 'one stance walk goal')
  })

  it('an arrived quarry stance arms the mine', async () => {
    let mined = 0
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { mined++; },
    })
    const ctx = stoneCtx()
    ctx.castleFetch.qTarget = { k: 'q', x: 500, y: 64, z: 500, stance: { x: 500, y: 64, z: 500 } }
    bot.blockAt = () => ({ name: 'stone', position: { x: 500, y: 64, z: 500 } })
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    assert.equal(mined, 1, 'verbs fires from the vetted stance')
  })

  it('an arrived stance on a cold stance cache waits before arming', async () => {
    let mined = 0
    const bot = mockBot({
      pos: { x: 520.5, y: 64, z: 520.5 },
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { mined++; },
    })
    bot.world = { getChunk: () => null } // fringe: nothing loaded
    bot.blockAt = () => ({ name: 'stone', position: { x: 521, y: 64, z: 520 } })
    const ctx = stoneCtx()
    ctx.castleFetch.qWait0 = Date.now() - 60000 // leg-level budget long spent
    ctx.castleFetch.qTarget = { k: 'q', x: 521, y: 64, z: 520, stance: { x: 520, y: 64, z: 520 } }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    assert.equal(mined, 0, 'no blind arm onto a cold stance cache')
    assert.equal(ctx.stepStatus, 'running')
  })

  it('the stance wait arms once the stance cache warms or the bound lapses', async () => {
    let mined = 0
    const bot = mockBot({
      pos: { x: 520.5, y: 64, z: 520.5 },
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { mined++; },
    })
    bot.world = { getChunk: () => null }
    bot.blockAt = () => ({ name: 'stone', position: { x: 521, y: 64, z: 520 } })
    const ctx = stoneCtx()
    ctx.castleFetch.qWait0 = Date.now() - 60000
    ctx.castleFetch.qTarget = { k: 'q', x: 521, y: 64, z: 520, stance: { x: 520, y: 64, z: 520 } }
    ctx.castleFetch.qStanceFor = '520,64,520'
    ctx.castleFetch.qStance0 = Date.now() - 60000 // waited out: arm anyway
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    assert.equal(mined, 1, 'a cache that never warms still arms, bounded')
  })

  it('the quarry pick waits for a warm cache', async () => {
    let mined = 0
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { mined++; },
    })
    bot.world = { getChunk: () => null }
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    assert.equal(mined, 0, 'no pick and no verb on cold ground')
    assert.equal(ctx.stepStatus, 'running')
  })

  it('the quarry pick proceeds after the wait budget', async () => {
    let mined = 0
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { mined++; },
    })
    bot.world = { getChunk: () => null }
    const ctx = stoneCtx()
    ctx.castleFetch.qWait0 = Date.now() - 60000
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    assert.equal(mined, 1, 'cold quarry still arms in place after the wait')
  })

  it('a guard trip retires the stance and fails unreachable, never re-arming', async () => {
    const bot = mockBot({
      pos: { x: 120.5, y: 64, z: 120.5 }, // on the stance, clear of the site: arms at once
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 5 }],
      mineImpl: (b, calls) => async () => {
        calls.mine.push({})
        const e = new Error('mine-guard')
        e.mineHave = 9 // broke ground, but the stance invited a site break
        throw e
      },
    })
    bot.blockAt = () => ({ name: 'stone', position: { x: 121, y: 64, z: 120 } })
    const ctx = stoneCtx()
    ctx.castleFetch.qTarget = { k: 'q9', x: 121, y: 64, z: 120, stance: { x: 120, y: 64, z: 120 } }
    const leg = ctx.castleFetch // finish drops the leg: hold it for the retired-stance asserts
    castlefetch.digTick(bot, ctx, leg, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    assert.equal(bot.calls.mine.length, 1, 'no relocation re-arm after a guard trip')
    assert.equal(leg.qTarget, null, 'the stance is retired')
    assert.ok((leg.skip || new Set()).has('q9'), 'the stance key is skipped')
    assert.equal(leg.mineReloc | 0, 0, 'relocation never counts a guard trip')
    assert.equal(ctx.stepStatus, 'failed:castlefetch-unreachable')
  })

  it('relocation stops after three re-arms and fails with the last error', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 5 }],
      mineImpl: (b, calls) => async () => {
        calls.mine.push({})
        const e = new Error('mine-futile')
        e.mineHave = 9
        throw e
      },
    })
    const ctx = stoneCtx()
    const d = { kind: 'stone', word: 'batch', short: 8 }
    for (let i = 0; i < 5; i++) {
      castlefetch.digTick(bot, ctx, ctx.castleFetch, d)
      await flush()
      await flush()
      if (ctx.stepStatus !== 'running') break
    }
    assert.equal(bot.calls.mine.length, 4, 'initial arm plus three relocations')
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stone')
  })

  it('a mine-stopped settles quietly: no finish onto a borrowing fight', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: () => async () => { throw new Error('mine-stopped') },
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running', 'no unreachable written over the fight')
    assert.equal(ctx.castleFetchInFlight, false)
    assert.equal(ctx.castleFetchMine, false)
    assert.notEqual(ctx.castleFetch, null, 'the leg survives for the next tick to re-issue')
  })

  it('a 320-stone leg mines one MINE_BATCH, then hands back to the castle', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: (b, calls) => async (names, count, opts) => { calls.mine.push({ names, count, opts }) },
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'none', short: 320 })
    assert.equal(bot.calls.mine.length, 1)
    assert.equal(bot.calls.mine[0].count, castlefetch.MINE_BATCH, 'one batch, not the whole 320 load')
    assert.equal(castlefetch.MINE_BATCH, 64)
    await flush()
  })

  it('a short below MINE_BATCH mines just the short', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: (b, calls) => async (names, count, opts) => { calls.mine.push({ names, count, opts }) },
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'none', short: 40 })
    assert.equal(bot.calls.mine.length, 1)
    assert.equal(bot.calls.mine[0].count, 40)
    await flush()
  })

  it('a body inside the guard box walks out before any mine', async () => {
    const goals = []
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: (b, calls) => async (names, count, opts) => { calls.mine.push({ names, count, opts }) },
    })
    bot.entity.position = { x: 10, y: 64, z: 10 }
    bot.pathfinder.setGoal = (g) => goals.push(g)
    const ctx = stoneCtx()
    ctx.castle.site = { x: 8, y: 64, z: 8 }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    assert.equal(bot.calls.mine.length, 0, 'no mine from inside the box')
    assert.equal(goals.length, 1, 'one walk-out goal')
    assert.equal(ctx.stepStatus, 'running')
    bot.entity.position = { x: 500, y: 64, z: 500 } // out: the mine starts
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    assert.equal(bot.calls.mine.length, 1)
    await flush()
  })

  it('insideGuard/guardExit pick the shortest way out', async () => {
    const guard = { x0: 0, y0: 60, z0: 0, x1: 10, y1: 80, z1: 10 }
    assert.equal(castlefetch.insideGuard(guard, { x: 5, y: 64, z: 5 }), true)
    assert.equal(castlefetch.insideGuard(guard, { x: 50, y: 64, z: 5 }), false)
    assert.deepEqual(castlefetch.guardExit(guard, { x: 2, y: 64, z: 5 }), { x: -1, y: 64, z: 5 })
    assert.deepEqual(castlefetch.guardExit(guard, { x: 5, y: 64, z: 9 }), { x: 5, y: 64, z: 11 })
  })

  it('the mine carries the site guard box', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: (b, calls) => async (names, count, opts) => { calls.mine.push({ names, count, opts }) },
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    const guard = bot.calls.mine[0].opts.guard
    assert.deepEqual(guard, castlefetch.siteGuardBox(ctx.castle))
    assert.equal(guard.x0, -1)
    assert.equal(guard.y0, 61)
    assert.equal(guard.z0, -1)
    assert.equal(guard.y1, 80)
    assert.ok(guard.x1 > guard.x0 && guard.z1 > guard.z0, 'a real footprint, not a point')
    assert.equal(ctx.lastGoalKey, 'mine:castlefetch', 'a goal key while the mine owns the body')
    await flush()
  })

  it('a late settle never finishes a step that is gone', async () => {
    let release
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      mineImpl: (b, calls) => () => new Promise((resolve) => { calls.mine.push({}); release = resolve }),
    })
    const ctx = stoneCtx()
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    assert.equal(bot.calls.mine.length, 1)
    ctx.step = 'shelter' // the arbiter moved on while the mine was live
    ctx.stepGen = (ctx.stepGen | 0) + 1
    release({ have: 8 })
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running', 'no stale done written onto the shelter step')
    assert.equal(ctx.castleFetchInFlight, false, 'the flag still clears')
  })

  it('a pack that fills mid-mine cancels the mine and banks', async () => {
    const castleMod = require('../src/behaviours/castle')
    const origMenuFact = castleMod.menuFact
    castleMod.menuFact = () => 'stone-batch'
    try {
      const items = []
      for (let i = 0; i < 33; i++) items.push({ name: 'leaf_litter', count: 64 })
      items.push({ name: 'stone_pickaxe', count: 1 })
      let rejectMine
      const calls = { mine: [], cancelled: [] }
      const bot = {
        calls,
        _items: items,
        entity: { position: { ...OUTSIDE }, onGround: true },
        inventory: { items: () => bot._items },
        blockAt: () => null,
        findBlocks: () => [],
        pathfinder: {},
        chat: () => {},
        dig: async () => { throw new Error('must not dig on the mine path') },
        mine: async () => new Promise((_, reject) => { calls.mine.push({}); rejectMine = reject }),
        cancelMine: (err) => { calls.cancelled.push(err && err.message); rejectMine(err) },
      }
      const ctx = stoneCtx()
      ctx.castleFetch.chestDone = true
      castlefetch(bot, ctx, null, {})
      assert.equal(calls.mine.length, 1, 'the mine starts with room')
      for (let i = 0; i < 3; i++) bot._items.push({ name: 'gravel', count: 64 }) // pack fills mid-mine
      castlefetch(bot, ctx, null, {})
      await flush()
      await flush()
      assert.deepEqual(calls.cancelled, ['mine-stopped'])
      assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    } finally { castleMod.menuFact = origMenuFact }
  })

  it('does not toss quarry clutter when a bank can accept it', async t => {
    const previous = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (previous === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = previous })
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, ...Array.from({ length: 35 }, () => ({ name: 'gravel', count: 64 }))],
    })
    bot.inventory.emptySlotCount = () => 36 - bot._items.length
    let discarded = 0
    bot.toss = async () => { discarded++ }
    const ctx = { ...stoneCtx(), work: true, step: 'castlefetch',
      home: { built: true, site: { ...OUTSIDE }, chest: { ...OUTSIDE } } }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, { kind: 'stone', word: 'batch', short: 8 })
    await flush()
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    assert.equal(discarded, 0)
  })

  it('ignores a canceled full-pack mine settling after its replacement starts', async t => {
    const previous = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (previous === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = previous })
    const pick = { name: 'stone_pickaxe', count: 1 }
    const items = [pick, ...Array.from({ length: 34 }, () => ({ name: 'bone', count: 64 }))]
    const settle = []
    const bot = mockBot({ items, mineImpl: () => () => new Promise(resolve => settle.push(resolve)) })
    bot.heldItem = pick
    bot.cancelMine = t.mock.fn()
    bot.inventory.emptySlotCount = () => 36 - items.length
    const ctx = { ...stoneCtx(), work: true, step: 'castlefetch', castleWord: { kind: 'stone', left: 100 } }
    const demand = { kind: 'stone', word: 'none', short: 60 }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, demand)
    assert.equal(settle.length, 1)
    items.push({ name: 'gravel', count: 64 })
    castlefetch(bot, ctx)
    assert.equal(bot.cancelMine.mock.callCount(), 1)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    items.pop()
    ctx.stepGen = (ctx.stepGen || 0) + 1
    const next = ctx.castleFetch = stoneCtx().castleFetch
    ctx.stepStatus = 'running'
    castlefetch.digTick(bot, ctx, next, demand)
    assert.equal(settle.length, 2)
    settle[0]()
    await flush()
    assert.equal(ctx.castleFetchInFlight, true)
    assert.equal(ctx.castleFetch, next)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.cancelMine.mock.callCount(), 1)
    settle[1]()
    await flush()
    assert.equal(ctx.stepStatus, 'done')
  })
})

describe('castlefetch v2 dead quarry walks away from the site before mining', () => {
  it('at the guard edge it walks DEAD_AWAY out first, then arms there', () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }],
      pos: { x: -2.5, y: 64, z: 5.5 }, // one past the -x guard edge
      mineImpl: (b, calls) => async (names, count, opts) => { calls.mine.push({ opts }) },
    })
    const goals = []
    bot.pathfinder = { setGoal: (g) => { goals.push(g); bot.pathfinder.goal = g } }
    const ctx = stoneCtx()
    const d = { kind: 'stone', word: 'batch', short: 8 }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, d)
    assert.equal(bot.calls.mine.length, 0, 'no in-place arm at the edge (prod: mine-leash in 1 s)')
    assert.deepEqual(ctx.castleFetch.deadAway, { x: -13, y: 64, z: 5 })
    assert.ok(goals.length >= 1)
    bot.entity.position = { x: -12.5, y: 64, z: 5.5 }
    castlefetch.digTick(bot, ctx, ctx.castleFetch, d)
    assert.equal(bot.calls.mine.length, 1, 'arms once away')
  })
})
