'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const bring = require('../src/behaviours/bring')
const { sharePlan } = require('../src/behaviours/bring')
const { handleChat, createTicker } = require('../src/index')
const Vec3 = require('vec3')

function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) },
  }
  return p
}

const ITEM_IDS = {
  stone_pickaxe: 101, iron_sword: 102, diamond_helmet: 103,
  dirt: 104, cobblestone: 105, raw_iron: 106, coal: 107, bread: 108,
  bow: 109, shield: 110, arrow: 111,
}

function mockBot({ items = [], playerPos = null } = {}) {
  const lines = []
  const tossCalls = []
  const itemsByName = {}
  for (const [name, id] of Object.entries(ITEM_IDS)) itemsByName[name] = { id }
  const bot = {
    lines, tossCalls,
    username: 'IdkBot',
    entities: {},
    health: 20,
    food: 20,
    entity: { position: pos(0, 64, 0), onGround: true },
    registry: { blocksByName: {}, itemsByName },
    players: { P: { username: 'P', entity: playerPos ? { position: playerPos } : null } },
    _moving: false,
    _items: items,
    pathfinder: {
      goal: null,
      setGoal: (goal) => { bot.pathfinder.goal = goal },
      isMoving: () => bot._moving,
    },
    inventory: { items: () => bot._items },
    toss: async (id, meta, n) => { tossCalls.push([id, meta, n]) },
    chat(line) { lines.push(String(line)) },
  }
  return bot
}

function tickerFor(bot) {
  return createTicker({
    bot,
    brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) },
    tickMs: 10,
    idleTickMs: 10,
  })
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

describe('share plan', () => {
  it('keeps tools, weapons, armour and a 32-block dirt/cobble reserve', () => {
    const items = [
      { name: 'stone_pickaxe', count: 1 },
      { name: 'iron_sword', count: 1 },
      { name: 'diamond_helmet', count: 1 },
      { name: 'bow', count: 1 },
      { name: 'shield', count: 1 },
      { name: 'arrow', count: 16 },
      { name: 'dirt', count: 40 },
      { name: 'cobblestone', count: 10 },
      { name: 'raw_iron', count: 12 },
      { name: 'coal', count: 30 },
      { name: 'bread', count: 8 },
    ]
    assert.deepEqual(sharePlan(items), [
      { name: 'dirt', count: 8 },
      { name: 'cobblestone', count: 10 },
      { name: 'raw_iron', count: 12 },
      { name: 'coal', count: 30 },
      { name: 'bread', count: 8 },
    ])
  })

  it('totals split stacks under one name, first-seen order', () => {
    const items = [
      { name: 'coal', count: 64 },
      { name: 'dirt', count: 64 },
      { name: 'coal', count: 30 },
      { name: 'dirt', count: 10 },
    ]
    assert.deepEqual(sharePlan(items), [
      { name: 'coal', count: 94 },
      { name: 'dirt', count: 42 },
    ])
  })

  it('fills the 32 reserve with cobble when dirt is short', () => {
    const items = [
      { name: 'dirt', count: 10 },
      { name: 'cobblestone', count: 50 },
      { name: 'coal', count: 5 },
    ]
    assert.deepEqual(sharePlan(items), [
      { name: 'cobblestone', count: 28 },
      { name: 'coal', count: 5 },
    ])
  })
})

describe('share order', () => {
  it('tosses everything but the keep-list next to the player', async () => {
    const bot = mockBot({
      items: [
        { name: 'stone_pickaxe', count: 1 },
        { name: 'iron_sword', count: 1 },
        { name: 'diamond_helmet', count: 1 },
        { name: 'dirt', count: 40 },
        { name: 'cobblestone', count: 10 },
        { name: 'raw_iron', count: 12 },
        { name: 'coal', count: 30 },
        { name: 'bread', count: 8 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    const ticker = tickerFor(bot)
    handleChat(bot, ticker, 'P', 'share')
    assert.ok(bot._tickerCtx.bring, 'share order created')
    assert.equal(bot._tickerCtx.bring.kind, 'share')
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush()
    }
    assert.equal(bot._tickerCtx.bring, null, 'order done')
    const tossed = bot.tossCalls.map(([id, , n]) => [Object.keys(ITEM_IDS).find((k) => ITEM_IDS[k] === id), n])
    assert.deepEqual(tossed, [
      ['dirt', 8], ['cobblestone', 10], ['raw_iron', 12], ['coal', 30], ['bread', 8],
    ])
    assert.ok(bot.lines.includes('shared: 8 dirt, 10 cobblestone, 12 raw_iron, 30 coal, 8 bread'), `lines: ${bot.lines}`)
  })

  it('empty inventory answers nothing to share', () => {
    const bot = mockBot({ items: [{ name: 'stone_pickaxe', count: 1 }], playerPos: pos(1, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'share')
    assert.deepEqual(bot.lines, ['nothing to share'])
    assert.ok(!bot._tickerCtx.bring, 'no order created')
  })

  it('rechecks the reserve at toss time (scaffolding spent on the walk)', async () => {
    const bot = mockBot({
      items: [
        { name: 'dirt', count: 40 },
        { name: 'coal', count: 5 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    const ticker = tickerFor(bot)
    handleChat(bot, ticker, 'P', 'share')
    assert.ok(bot._tickerCtx.bring, 'share order created')
    // The approach walk pillars 10 dirt before arrival.
    bot._items = [
      { name: 'dirt', count: 30 },
      { name: 'coal', count: 5 },
    ]
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush()
    }
    assert.equal(bot._tickerCtx.bring, null, 'order done')
    const tossed = bot.tossCalls.map(([id, , n]) => [Object.keys(ITEM_IDS).find((k) => ITEM_IDS[k] === id), n])
    assert.deepEqual(tossed, [['coal', 5]], 'the 30 dirt stay under the reserve')
    assert.deepEqual(bot.lines, ['shared: 5 coal'], `lines: ${bot.lines}`)
  })

  it('unseen player tosses nothing', async () => {
    const bot = mockBot({
      items: [{ name: 'coal', count: 5 }],
      playerPos: null,
    })
    const ticker = tickerFor(bot)
    handleChat(bot, ticker, 'P', 'share')
    assert.ok(bot._tickerCtx.bring, 'order waits')
    for (let i = 0; i < 5; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush()
    }
    assert.deepEqual(bot.tossCalls, [], 'nothing tossed while unseen')
    assert.ok(bot.lines.some((l) => l.includes("I can't see you")), `lines: ${bot.lines}`)
    assert.ok(bot._tickerCtx.bring, 'order still waits')
  })
})

describe('share toss edges (idkcraft-pun)', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve))

  it('inventory emptied before arrival refuses nothing to share', async () => {
    const bot = mockBot({
      items: [
        { name: 'dirt', count: 40 },
        { name: 'coal', count: 5 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    handleChat(bot, tickerFor(bot), 'P', 'share')
    assert.ok(bot._tickerCtx.bring, 'share order created')
    bot._items = []
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush()
    }
    assert.ok(bot.lines.some((l) => l === 'nothing to share'), `lines: ${bot.lines}`)
    assert.equal(bot._tickerCtx.bring, null)
  })

  it('toss failing on every item refuses with the first kind', async () => {
    const bot = mockBot({
      items: [
        { name: 'dirt', count: 40 },
        { name: 'coal', count: 5 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    handleChat(bot, tickerFor(bot), 'P', 'share')
    assert.ok(bot._tickerCtx.bring, 'share order created')
    delete bot.toss
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush()
    }
    assert.ok(bot.lines.some((l) => l === 'could not toss dirt'), `lines: ${bot.lines}`)
    assert.equal(bot._tickerCtx.bring, null)
    assert.deepEqual(bot.tossCalls, [])
  })
})

describe('share toss branches (idkcraft-pun)', () => {
  const flush2 = () => new Promise((resolve) => setImmediate(resolve))

  it('throwing registry entry is skipped, rest shares', async () => {
    const bot = mockBot({
      items: [
        { name: 'dirt', count: 40 },
        { name: 'coal', count: 5 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    handleChat(bot, tickerFor(bot), 'P', 'share')
    Object.defineProperty(bot.registry.itemsByName, 'dirt', { get() { throw new Error('registry flicker') } })
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush2()
    }
    assert.ok(bot.lines.some((l) => l === 'shared: 5 coal'), `lines: ${bot.lines}`)
    assert.equal(bot._tickerCtx.bring, null)
  })

  it('kind eaten mid-share-loop is skipped', async () => {
    const bot = mockBot({
      items: [
        { name: 'dirt', count: 40 },
        { name: 'coal', count: 5 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    handleChat(bot, tickerFor(bot), 'P', 'share')
    const origToss = bot.toss.bind(bot)
    bot.toss = async (id, meta, n) => {
      const r = await origToss(id, meta, n)
      bot._items = bot._items.filter((i) => i.name !== 'coal') // eaten mid-loop
      return r
    }
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush2()
    }
    assert.ok(bot.lines.some((l) => l === 'shared: 8 dirt'), `lines: ${bot.lines}`)
    assert.equal(bot._tickerCtx.bring, null)
  })

  it("one item's toss throwing shares the rest", async () => {
    const bot = mockBot({
      items: [
        { name: 'dirt', count: 40 },
        { name: 'coal', count: 5 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    handleChat(bot, tickerFor(bot), 'P', 'share')
    const origToss = bot.toss.bind(bot)
    bot.toss = async (id, meta, n) => {
      if (id === ITEM_IDS.coal) throw new Error('window busy')
      return origToss(id, meta, n)
    }
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush2()
    }
    assert.ok(bot.lines.some((l) => l === 'shared: 8 dirt'), `lines: ${bot.lines}`)
    assert.equal(bot._tickerCtx.bring, null)
  })

  it('unreadable inventory at toss time refuses nothing to share', async () => {
    const bot = mockBot({
      items: [
        { name: 'dirt', count: 40 },
        { name: 'coal', count: 5 },
      ],
      playerPos: pos(1, 64, 0),
    })
    bot.entity.position = pos(0, 64, 0)
    handleChat(bot, tickerFor(bot), 'P', 'share')
    bot.inventory.items = () => { throw new Error('window flicker') }
    for (let i = 0; i < 10 && bot._tickerCtx.bring; i++) {
      bring(bot, bot._tickerCtx, null, {})
      await flush2()
    }
    assert.ok(bot.lines.some((l) => l === 'nothing to share'), `lines: ${bot.lines}`)
    assert.equal(bot._tickerCtx.bring, null)
  })
})

describe('V2 share retreat', () => {
  function fixture(t, { blocked = false, overlapping = false, decision = 'idle' } = {}) {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => {
      if (body === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = body
    })
    const bot = mockBot({
      items: [{ name: 'dirt', count: 40 }, { name: 'coal', count: 5 }],
      playerPos: new Vec3(overlapping ? 0.5 : 1.5, 64, 0.5),
    })
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    bot.players.P.entity.id = 42
    bot.pathfinder.movements = { canDig: true, allowParkour: true, exclusionAreasBreak: [] }
    const air = { name: 'air', stateId: 0, shapes: [], boundingBox: 'empty' }
    const floor = { name: 'grass_block', stateId: 1, shapes: [[0, 0, 0, 1, 1, 1]], boundingBox: 'block' }
    bot.blockAt = (p) => p.y === 63 && (!blocked || p.x === 0 && p.z === 0) ? floor : air
    let action = decision
    const ticker = createTicker({
      bot, autonomous: true, tickMs: 10, idleTickMs: 10,
      brain: { decide: async () => ({ action, sprint: false, source: 'stub' }) },
    })
    let ms = 100000
    const now = Date.now
    Date.now = () => ms
    t.after(() => { Date.now = now })
    const tick = async (after = 0) => {
      ms += after
      await ticker.tick()
      await flush()
    }
    const ctx = bot._tickerCtx
    const commands = []
    bot.toss = async (id, meta, n, recipient) => {
      if (recipient() === null) return
      commands.push(id)
      const item = bot._items.find(it => ITEM_IDS[it.name] === id)
      item.count -= n
    }
    return { bot, ticker, ctx, tick, commands, fight: () => {
      bot.entities[43] = { id: 43, name: 'zombie', type: 'mob', height: 1.95, position: new Vec3(4, 64, 0.5) }
      action = 'fight'
    } }
  }

  it('starts a guarded retreat even after a later throw fails and waits clear for pickup', async (t) => {
    const { bot, ticker, ctx, tick, commands } = fixture(t, { overlapping: true })
    const toss = bot.toss
    bot.toss = async (id, meta, n, recipient) => {
      if (id === ITEM_IDS.coal) {
        assert.equal(recipient(), 42)
        throw new Error('RPC disconnected after slot dispatch')
      }
      await toss(id, meta, n, recipient)
    }
    assert.equal(ticker.setShare({ by: 'P' }), null)
    await tick()
    assert.deepEqual(commands, [ITEM_IDS.dirt])
    assert.equal(ctx.bring.phase, 'share-retreat')
    assert.equal(ctx.bring.shareRetreat.evidence.tossed, 8)
    assert.match(ticker.setShare({ by: 'P' }), /already handing over/)
    for (let i = 0; i < 2; i++) {
      const goal = bot.pathfinder.goal
      assert.equal(goal, ctx.bring.shareRetreat.goal)
      assert.equal(bot.pathfinder.movements.canDig, false)
      assert.equal(bot.pathfinder.movements.allowParkour, false)
      assert.equal(bot.pathfinder.movements.allow1by1towers, false)
      bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
      await tick(500)
    }
    assert.equal(bot.entity.position.distanceTo(bot.players.P.entity.position), 2)
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(ctx.bring.phase, 'share-retreat')
    await tick(3001)
    assert.equal(ctx.bring, null)
    assert.equal(ctx.bringEnd.tossed, 8)
    assert.equal(ctx.bringEnd.retreat, 'clear')
    assert.deepEqual(commands, [ITEM_IDS.dirt])
  })

  it('does not throw when there is no verified retreat', async (t) => {
    const { bot, ticker, ctx, tick, commands } = fixture(t, { blocked: true })
    ticker.setShare({ by: 'P' })
    await tick()
    assert.deepEqual(commands, [])
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(ctx.bringEnd.outcome, 'refused')
  })

  it('rejects repeats while the toss is queued and cannot take over a replaced order', async (t) => {
    const { bot, ticker, ctx, tick, commands } = fixture(t)
    let release
    const wait = new Promise((resolve) => { release = resolve })
    const toss = bot.toss
    bot.toss = async (...args) => { await wait; await toss(...args) }
    ticker.setShare({ by: 'P' })
    await tick()
    assert.equal(ctx.bring.tossInFlight, true)
    assert.match(ticker.setShare({ by: 'P' }), /already handing over/)
    const stale = ctx.bring
    ticker.setFollow('P')
    release()
    await flush()
    assert.notEqual(ctx.bring, stale)
    assert.deepEqual(commands, [])
    assert.equal(bot.pathfinder.goal, null)
  })

  it('leaves direct V2 item delivery on the ordinary toss path', async (t) => {
    const { bot, ctx, tick, commands } = fixture(t, { blocked: true })
    ctx.bring = { kind: 'item', items: [{ name: 'coal', count: 2 }], by: 'P', phase: 'return' }
    await tick()
    assert.deepEqual(commands, [ITEM_IDS.coal])
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(ctx.bring, null)
    assert.equal(ctx.bringEnd.tossed, 2)
  })

  it('lets combat take over before any further share movement', async (t) => {
    const { bot, ticker, ctx, tick, commands, fight } = fixture(t)
    ticker.setShare({ by: 'P' })
    await tick()
    const retreatGoal = bot.pathfinder.goal
    assert.ok(retreatGoal)
    fight()
    await tick(500)
    assert.notEqual(bot.pathfinder.goal, retreatGoal)
    assert.equal(ctx.bring.shareSuspended, true)
    assert.deepEqual(commands, [ITEM_IDS.dirt, ITEM_IDS.coal])
  })

  it('keeps duplicates blocked if a foreign movement goal preempts the retreat', async (t) => {
    const { bot, ticker, ctx, tick } = fixture(t)
    ticker.setShare({ by: 'P' })
    await tick()
    const foreign = { x: 1, y: 64, z: 2 }
    bot.pathfinder.setGoal(foreign)
    await tick(500)
    assert.equal(bot.pathfinder.goal, foreign)
    assert.match(ticker.setShare({ by: 'P' }), /already handing over/)
    await tick(3501)
    assert.equal(bot.pathfinder.goal, foreign)
    assert.equal(ctx.bringEnd.retreat, 'blocked')
  })
})
