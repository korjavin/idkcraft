'use strict'

// 'bring me <item>' (idkcraft-did.1): chat parsing with articles and families,
// the item resolver, and the pack -> chest -> honest-refusal ladder. Items
// resolve as no block here (empty blocks registry), like wool/bed/axe live.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const bring = require('../src/behaviours/bring')
const { handleChat, createTicker } = require('../src/index')

function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) },
  }
  return p
}

const ITEMS = {
  stone_axe: 101, iron_axe: 102, wooden_axe: 114, stone_pickaxe: 103, iron_sword: 104, shears: 105,
  white_wool: 106, gray_wool: 107, white_bed: 108, water_bucket: 109, bucket: 110,
  torch: 111, dirt: 112, cobblestone: 113,
}

function mockBot({ items = [], chest = [], playerPos = null, animals = [], blocks = {} } = {}) {
  const lines = []
  const tossCalls = []
  const calls = { setGoal: 0, goals: [], opens: 0 }
  const blocksByName = {}
  for (const [name, id] of Object.entries(blocks)) blocksByName[name] = { id }
  const itemsByName = {}
  for (const [name, id] of Object.entries(ITEMS)) itemsByName[name] = { id }
  const entities = {}
  for (const a of animals) entities[a.id] = a
  const bot = {
    lines, tossCalls, calls, chest,
    username: 'IdkBot',
    entities,
    health: 20,
    food: 20,
    entity: { position: pos(0, 64, 0), onGround: true },
    registry: { blocksByName, itemsByName },
    players: { P: { username: 'P', entity: playerPos ? { position: playerPos } : null } },
    _moving: false,
    _items: items,
    pathfinder: {
      goal: null,
      setGoal: (goal) => { calls.setGoal++; calls.goals.push(goal); bot.pathfinder.goal = goal },
      isMoving: () => bot._moving,
    },
    inventory: { items: () => bot._items },
    findBlocks: () => [],
    blockAt(p) {
      return (p && Math.floor(p.x) === 5 && Math.floor(p.y) === 64 && Math.floor(p.z) === 1)
        ? { name: 'chest', position: pos(5, 64, 1) }
        : null
    },
    openChest: async () => {
      calls.opens++
      return {
        containerItems: () => chest.map((s) => ({ name: s.name, type: itemsByName[s.name].id, metadata: null, count: s.count })),
        withdraw: async (type, _meta, count) => {
          const name = Object.keys(itemsByName).find((k) => itemsByName[k].id === type)
          let n = count
          for (let k = chest.length - 1; k >= 0 && n > 0; k--) {
            if (chest[k].name !== name) continue
            const take = Math.min(chest[k].count, n)
            chest[k].count -= take
            n -= take
            if (chest[k].count <= 0) chest.splice(k, 1)
          }
          const got = count - n
          if (got > 0) {
            const at = bot._items.find((i) => i.name === name)
            if (at) at.count += got
            else bot._items.push({ name, count: got })
          }
        },
        close: () => {},
      }
    },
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

function chestHome(ctx) {
  ctx.home = { site: { x: 0, y: 64, z: 0 }, built: true, chest: { x: 5, y: 64, z: 1 } }
}

const flush = () => new Promise((r) => { setImmediate(() => setImmediate(r)) })

// Drive an item order: walk the chest leg, then stand at the player.
async function drive(bot, ctx) {
  for (let i = 0; i < 40 && ctx.bring; i++) {
    await bring(bot, ctx, null, {})
    await flush()
    const o = ctx.bring
    if (!o) break
    if (o.phase === 'chestfetch') { bot._moving = false; bot.entity.position = pos(5, 64, 1) }
    if (o.phase === 'return') {
      const pp = bot.players.P.entity.position
      bot.entity.position = pos(pp.x, pp.y, pp.z)
    }
  }
}

function sheep(id, x) {
  return { id, name: 'sheep', type: 'mob', position: pos(x, 64, 0), isValid: true }
}

describe('bring chat parsing (idkcraft-did.1)', () => {
  it('strips articles and joins words with _', () => {
    assert.equal(bring.normalizeBringName('a white bed'), 'white_bed')
    assert.equal(bring.normalizeBringName('An Axe'), 'axe')
    assert.equal(bring.normalizeBringName('the wool'), 'wool')
    assert.equal(bring.normalizeBringName('some beds'), 'beds')
    assert.equal(bring.normalizeBringName('water bucket'), 'water_bucket')
    assert.equal(bring.normalizeBringName('  coal  '), 'coal')
  })

  it('food phrases still route to food after normalisation', () => {
    assert.ok(bring.isFoodRequest(bring.normalizeBringName('something to eat')))
    assert.ok(bring.isFoodRequest(bring.normalizeBringName('some food')))
    assert.ok(bring.isFoodRequest(bring.normalizeBringName('meat')))
    assert.ok(!bring.isFoodRequest(bring.normalizeBringName('a bed')))
  })
})

describe('bring item resolver (idkcraft-did.1)', () => {
  const bot = mockBot({})

  it('exact names resolve to themselves', () => {
    assert.deepEqual(bring.resolveItem(bot, 'white_bed'), { names: ['white_bed'], family: 'white_bed' })
    assert.deepEqual(bring.resolveItem(bot, 'water_bucket'), { names: ['water_bucket'], family: 'water_bucket' })
    assert.deepEqual(bring.resolveItem(bot, 'bucket'), { names: ['bucket'], family: 'bucket' })
  })

  it('families resolve to every *_<name>', () => {
    assert.deepEqual(bring.resolveItem(bot, 'wool'), { names: ['gray_wool', 'white_wool'], family: 'wool' })
    assert.deepEqual(bring.resolveItem(bot, 'axe'), { names: ['iron_axe', 'stone_axe', 'wooden_axe'], family: 'axe' })
    assert.deepEqual(bring.resolveItem(bot, 'bed'), { names: ['white_bed'], family: 'bed' })
  })

  it('plurals resolve like the singular', () => {
    assert.deepEqual(bring.resolveItem(bot, 'beds'), bring.resolveItem(bot, 'bed'))
    assert.deepEqual(bring.resolveItem(bot, 'torches'), { names: ['torch'], family: 'torch' })
  })

  it("'a bed' and 'beds' resolve identically through chat normalisation", () => {
    const a = bring.resolveItem(bot, bring.normalizeBringName('a bed'))
    const b = bring.resolveItem(bot, bring.normalizeBringName('beds'))
    assert.deepEqual(a, b)
    assert.deepEqual(a, { names: ['white_bed'], family: 'bed' })
  })

  it('typos resolve to nothing, never fuzzy', () => {
    assert.equal(bring.resolveItem(bot, 'whool'), null)
    assert.equal(bring.resolveItem(bot, 'unobtanium'), null)
    assert.equal(bring.resolveItem(bot, ''), null)
  })
})

describe('bring pack plan keep-list (idkcraft-did.1)', () => {
  it('two axes give one, a single axe is kept-only', () => {
    const fam = { names: ['iron_axe', 'stone_axe'], family: 'axe' }
    const two = mockBot({ items: [{ name: 'stone_axe', count: 2 }] })
    assert.deepEqual(bring.planItemGive(two, fam, 3), {
      items: [{ name: 'stone_axe', count: 1 }], have: 1, want: 3, keptOnly: false,
    })
    const one = mockBot({ items: [{ name: 'stone_axe', count: 1 }] })
    const p = bring.planItemGive(one, fam, 1)
    assert.equal(p.have, 0)
    assert.equal(p.keptOnly, true)
  })

  it('the last pickaxe/sword/shears are never given', () => {
    for (const tool of ['stone_pickaxe', 'iron_sword', 'shears']) {
      const bot = mockBot({ items: [{ name: tool, count: 1 }] })
      const p = bring.planItemGive(bot, { names: [tool], family: tool }, 1)
      assert.deepEqual([tool, p.have, p.keptOnly], [tool, 0, true])
    }
  })

  it('dirt keeps the 32-block pillar reserve', () => {
    const dirt = { names: ['dirt'], family: 'dirt' }
    const rich = mockBot({ items: [{ name: 'dirt', count: 40 }] })
    assert.equal(bring.planItemGive(rich, dirt, 10).have, 8)
    const poor = mockBot({ items: [{ name: 'dirt', count: 10 }] })
    const p = bring.planItemGive(poor, dirt, 3)
    assert.equal(p.have, 0)
    assert.equal(p.keptOnly, true)
  })

  it('unreadable inventory plans nothing, kept-only false', () => {
    const bot = mockBot({})
    bot.inventory.items = () => { throw new Error('window flicker') }
    assert.deepEqual(bring.planItemGive(bot, { names: ['white_wool'], family: 'wool' }, 3), {
      items: [], have: 0, want: 3, keptOnly: false,
    })
  })

  it('family keep spans materials: wooden+stone gives wooden, keeps stone', () => {
    const bot = mockBot({ items: [{ name: 'wooden_axe', count: 1 }, { name: 'stone_axe', count: 1 }] })
    const p = bring.planItemGive(bot, { names: ['iron_axe', 'stone_axe', 'wooden_axe'], family: 'axe' }, 3)
    assert.deepEqual(p.items, [{ name: 'wooden_axe', count: 1 }])
    assert.equal(p.have, 1)
    assert.equal(p.keptOnly, false)
  })

  it('armour keep ranks tiers: leather+netherite gives leather', () => {
    const bot = mockBot({ items: [{ name: 'leather_helmet', count: 1 }, { name: 'netherite_helmet', count: 1 }] })
    const p = bring.planItemGive(bot, { names: ['leather_helmet', 'netherite_helmet'], family: 'helmet' }, 2)
    assert.deepEqual(p.items, [{ name: 'leather_helmet', count: 1 }])
    assert.equal(p.keptOnly, false)
  })

  it('chest top-ups give: the keep deducts from the opening pack, not live', () => {
    const bot = mockBot({ items: [{ name: 'stone_axe', count: 1 }] }) // withdrawn after the order opened
    const p = bring.planItemGive(bot, { names: ['stone_axe'], family: 'axe' }, 1, {})
    assert.deepEqual(p.items, [{ name: 'stone_axe', count: 1 }])
    const dirtBot = mockBot({ items: [{ name: 'dirt', count: 5 }] })
    const d = bring.planItemGive(dirtBot, { names: ['dirt'], family: 'dirt' }, 5, {})
    assert.equal(d.have, 5)
  })
})

describe('bring me <item> from the pack (idkcraft-did.1)', () => {
  it("'bring me axe' with two axes returns and tosses one", async () => {
    const bot = mockBot({ items: [{ name: 'stone_axe', count: 2 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me axe')
    assert.deepEqual(bot.lines, ['only 1 stone_axe, coming'])
    const o = bot._tickerCtx.bring
    assert.equal(o && o.kind, 'item')
    assert.equal(o && o.phase, 'return')
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring, 'no order created')
    assert.deepEqual(bot.tossCalls, [[ITEMS.stone_axe, null, 1]])
    assert.ok(bot.lines.includes('here is 1 stone_axe'), `lines: ${bot.lines}`)
  })

  it("'bring me axe 1' with two axes is exact, not partial", async () => {
    const bot = mockBot({ items: [{ name: 'stone_axe', count: 2 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me axe 1')
    assert.deepEqual(bot.lines, ['coming with 1 stone_axe'])
    await drive(bot, bot._tickerCtx)
    assert.deepEqual(bot.tossCalls, [[ITEMS.stone_axe, null, 1]])
  })

  it('mixed axes give the worse tier and keep the best', async () => {
    const bot = mockBot({
      items: [{ name: 'wooden_axe', count: 1 }, { name: 'stone_axe', count: 1 }],
      playerPos: pos(30, 64, 0),
    })
    handleChat(bot, tickerFor(bot), 'P', 'bring me axe')
    assert.deepEqual(bot.lines, ['only 1 wooden_axe, coming'])
    await drive(bot, bot._tickerCtx)
    assert.deepEqual(bot.tossCalls, [[ITEMS.wooden_axe, null, 1]])
    assert.ok(bot.lines.includes('here is 1 wooden_axe'), `lines: ${bot.lines}`)
  })

  it("a single axe is kept and refused honestly when there is no chest", () => {
    const bot = mockBot({ items: [{ name: 'stone_axe', count: 1 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me axe')
    assert.deepEqual(bot.lines, ['getting 1 wooden_axe myself']) // h0lo.75: the kept one stays, a second is acquired
    assert.equal(bot._tickerCtx.bring.phase, 'acquire')
  })

  it("single shears are kept too ('bring me shears')", () => {
    const bot = mockBot({ items: [{ name: 'shears', count: 1 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me shears')
    assert.deepEqual(bot.lines, ['getting 1 shears myself'])
    assert.equal(bot._tickerCtx.bring.phase, 'acquire')
  })

  it("'bring me a white bed' gives the exact bed from the pack", async () => {
    const bot = mockBot({ items: [{ name: 'white_bed', count: 1 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me a white bed')
    assert.deepEqual(bot.lines, ['only 1 white_bed, coming'])
    await drive(bot, bot._tickerCtx)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_bed, null, 1]])
    assert.ok(bot.lines.includes('here is 1 white_bed'), `lines: ${bot.lines}`)
  })

  it("'bring me water bucket' is giveable from the pack", async () => {
    const bot = mockBot({ items: [{ name: 'water_bucket', count: 2 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me water bucket')
    assert.deepEqual(bot.lines, ['only 2 water_bucket, coming'])
    await drive(bot, bot._tickerCtx)
    assert.deepEqual(bot.tossCalls, [[ITEMS.water_bucket, null, 2]])
  })

  it("'bring me dirt 10' honours the pillar reserve", async () => {
    const bot = mockBot({ items: [{ name: 'dirt', count: 40 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me dirt 10')
    assert.deepEqual(bot.lines, ['only 8 dirt, coming'])
    await drive(bot, bot._tickerCtx)
    assert.deepEqual(bot.tossCalls, [[ITEMS.dirt, null, 8]])
  })

  it('an unseen player gets the come-closer line with the item count', async () => {
    const bot = mockBot({ items: [{ name: 'stone_axe', count: 2 }], playerPos: null })
    bot.players.P.entity = null
    handleChat(bot, tickerFor(bot), 'P', 'bring me axe 1')
    await bring(bot, bot._tickerCtx, null, {})
    assert.ok(bot.lines.includes("I can't see you — I'm at 0 64 0 with your 1 stone_axe; come closer"), `lines: ${bot.lines}`)
    assert.ok(bot._tickerCtx.bring, 'order held until the player returns')
  })

  it('stop mid-item-return cancels the order', async () => {
    const bot = mockBot({ items: [{ name: 'stone_axe', count: 2 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    handleChat(bot, ticker, 'P', 'bring me axe 1')
    assert.ok(bot._tickerCtx.bring, 'order created')
    ticker.stop()
    assert.ok(!bot._tickerCtx.bring, 'no order created')
  })
})

describe('bring me <item> from the chest (idkcraft-did.1)', () => {
  it("'bring me wool 3' fetches from the chest, then returns", async () => {
    const bot = mockBot({ chest: [{ name: 'white_wool', count: 5 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me wool 3')
    assert.deepEqual(bot.lines, ['checking the home chest for wool'])
    assert.equal(bot._tickerCtx.bring.phase, 'chestfetch')
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring, 'no order created')
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 3]])
    assert.ok(bot.lines.includes('here are 3 white_wool'), `lines: ${bot.lines}`)
    assert.equal(bot.calls.opens, 1, 'one window for the whole family fetch')
  })

  it('a short chest returns a partial haul with an honest only-line', async () => {
    // Bed, not wool: wool falls through to the sheep hunt (did.3 mob rung).
    const bot = mockBot({ chest: [{ name: 'white_bed', count: 2 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me bed 3')
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring, 'no order created')
    assert.ok(bot.lines.includes('only 2 white_bed, coming'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_bed, null, 2]])
  })

  it('an empty chest ends the order with the honest reason', async () => {
    const bot = mockBot({ chest: [{ name: 'torch', count: 9 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me bed 3')
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring, 'no order created')
    assert.ok(bot.lines.some((l) => l.includes('white_bed, still short')), `lines: ${bot.lines}`) // h0lo.75: acquired first, then the bounded line
    assert.equal(bot.tossCalls.length, 0)
  })

  it('h0lo.37: chests out of cobblestone mine stone instead of no recipe, no source', async () => {
    const bot = mockBot({ items: [{ name: 'stone_pickaxe', count: 1 }], chest: [{ name: 'torch', count: 9 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    chestHome(ctx)
    handleChat(bot, ticker, 'P', 'bring me cobblestone 5')
    ctx.bring.self = true // the stall-source self acquire (plan-context applySource)
    for (let i = 0; i < 10 && ctx.bring && ctx.bring.kind === 'item'; i++) {
      await bring(bot, ctx, null, {})
      await flush()
      if (ctx.bring && ctx.bring.phase === 'chestfetch') { bot._moving = false; bot.entity.position = pos(5, 64, 1) }
    }
    assert.ok(ctx.bring, `lines: ${bot.lines}`)
    assert.equal(ctx.bring.kind, 'block')
    assert.equal(ctx.bring.name, 'stone')
    assert.equal(ctx.bring.drop, 'cobblestone')
    assert.equal(ctx.bring.want, 5)
    assert.ok(!bot.lines.some((l) => l.includes('no recipe')), `lines: ${bot.lines}`)
  })

  it('h0lo.37: no home chest still mines; the pack reserve is never part of the give', () => {
    const bot = mockBot({ items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 30 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'bring me cobblestone 5')
    assert.ok(ctx.bring, `lines: ${bot.lines}`)
    assert.equal(ctx.bring.kind, 'block')
    assert.equal(ctx.bring.drop, 'cobblestone')
    assert.equal(ctx.bring.want, 35, 'mines 5 on top of the 30 held')
    assert.equal(ctx.bring.giveWant, 5, 'tosses only the order')
    assert.ok(!bot.lines.some((l) => l.includes('no recipe')), `lines: ${bot.lines}`)
  })

  it('h0lo.38: a partial chest yield mines only the rest and gives the whole order', () => {
    const bot = mockBot({ items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 3 }], playerPos: pos(30, 64, 0) })
    const ctx = { bring: null }
    const o = { kind: 'item', name: 'cobblestone', names: ['cobblestone'], want: 5, by: 'P' }
    ctx.bring = o
    assert.ok(bring.openCobbleMine(bot, ctx, o, [{ name: 'cobblestone', count: 3 }]))
    assert.equal(o.kind, 'block')
    assert.equal(o.want, 5, 'the 3 fetched plus 2 mined')
    assert.equal(o.giveWant, 5)
    assert.equal(o.chestTried, true, 'the drained chests are not walked again')
    const s = { kind: 'item', name: 'cobblestone', names: ['cobblestone', 'stone'], want: 5, by: 'P' }
    bring.openCobbleMine(bot, ctx, s, [{ name: 'stone', count: 3 }])
    assert.equal(s.want, 8, 'fetched stone is no cobble: the whole want is mined')
  })

  it('h0lo.38: a failed top-up mine hands over the partial chest haul', () => {
    const bot = mockBot({ items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 3 }], playerPos: pos(30, 64, 0) })
    const o = { kind: 'item', name: 'cobblestone', names: ['cobblestone'], want: 5, by: 'P' }
    const ctx = { bring: o }
    bring.openCobbleMine(bot, ctx, o, [{ name: 'cobblestone', count: 3 }])
    assert.equal(o.kind, 'block')
    bring.refuse(bot, ctx, "can't find stone")
    assert.equal(ctx.bring, o, 'the order lives on')
    assert.equal(o.phase, 'return')
    assert.equal(o.kind, 'item')
    assert.deepEqual(o.items, [{ name: 'cobblestone', count: 3 }])
    assert.ok(bot.lines.some((l) => l.includes('only 3 cobblestone') && l.includes('2 short')), `lines: ${bot.lines}`)
  })

  it('h0lo.37: no pickaxe crafts a wooden one first, then mines', () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0) }) // the mock has no recipes: the craft itself refuses
    const ctx = { bring: null }
    const o = { kind: 'item', name: 'cobblestone', names: ['cobblestone'], want: 5, by: 'P', self: true }
    assert.ok(bring.openCobbleMine(bot, ctx, o))
    assert.ok(o.cobbleReturn, 'the cobble order waits behind the pickaxe')
    assert.equal(o.toolName, 'wooden_pickaxe')
    // the pickaxe lands: the tool rung resumes the cobble mine
    bot._items.push({ name: 'wooden_pickaxe', count: 1 })
    bring.ensureTool(bot, ctx, o, 'wooden_pickaxe')
    assert.equal(o.kind, 'block')
    assert.equal(o.name, 'stone')
    assert.equal(o.drop, 'cobblestone')
    assert.equal(o.want, 5)
  })

  it('h0lo.37: a silk-touch-only kit mines stone (the drop it gets)', () => {
    const bot = mockBot({ items: [{ name: 'diamond_pickaxe', count: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    handleChat(bot, ticker, 'P', 'bring me cobblestone 5')
    assert.equal(ctx.bring && ctx.bring.drop, 'stone', `lines: ${bot.lines}`)
    assert.equal(ctx.bring.fixedDrop, 'stone', 'the find commit keeps the stone drop')
    bot._items.push({ name: 'stone_pickaxe', count: 1 })
    assert.equal(bring.plainPick(bot).name, 'stone_pickaxe', 'a plain pick is preferred when held')
  })

  it('a chest lost mid-order acquires the item instead (h0lo.75)', async () => {
    const bot = mockBot({ chest: [{ name: 'white_wool', count: 5 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    chestHome(ctx)
    handleChat(bot, ticker, 'P', 'bring me bed 3')
    ctx.home.chest = null // mined before the bot arrived
    await bring(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.bring.phase, 'acquire')
    assert.ok(bot.lines.includes('getting 1 white_bed myself'), `lines: ${bot.lines}`)
  })

  it("exact block names check the chest too ('bring me white wool')", async () => {
    const bot = mockBot({
      blocks: { white_wool: 201 },
      chest: [{ name: 'white_wool', count: 5 }],
      playerPos: pos(30, 64, 0),
    })
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me white wool 3')
    assert.deepEqual(bot.lines, ['checking the home chest for white_wool'])
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring, 'no order created')
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 3]])
    assert.equal(bot.calls.opens, 1, 'one window for the whole fetch')
  })

  it('a single axe from the chest is given, not kept', async () => {
    const bot = mockBot({ chest: [{ name: 'stone_axe', count: 1 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me axe')
    assert.deepEqual(bot.lines, ['checking the home chest for axe'])
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring, 'no order created')
    assert.ok(bot.lines.includes('only 1 stone_axe, coming'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.stone_axe, null, 1]])
  })

  it('chest dirt gives when the pack holds none', async () => {
    const bot = mockBot({ chest: [{ name: 'dirt', count: 40 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me dirt 5')
    assert.deepEqual(bot.lines, ['checking the home chest for dirt'])
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring, 'no order created')
    assert.deepEqual(bot.tossCalls, [[ITEMS.dirt, null, 5]])
    assert.ok(bot.lines.includes('here are 5 dirt'), `lines: ${bot.lines}`)
  })

  it('a fetch completed after a new order leaves the new order alone', async () => {
    // Empty of wool: the unguarded code would refuse and wipe the new order.
    const bot = mockBot({ chest: [{ name: 'torch', count: 9 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    const ctx = bot._tickerCtx
    chestHome(ctx)
    handleChat(bot, ticker, 'P', 'bring me wool 3')
    await bring(bot, ctx, null, {}) // walk leg: goal set
    bot.entity.position = pos(5, 64, 1)
    const p = bring(bot, ctx, null, {}) // arrival: fetch starts (async)
    const newer = { kind: 'block', name: 'coal', phase: 'walk' }
    ctx.bring = newer // a new order lands mid-fetch
    await p
    await flush()
    assert.equal(ctx.bring, newer)
    assert.deepEqual(bot.lines, ['checking the home chest for wool'])
  })
})

describe('bring me <item> refusals (idkcraft-did.1)', () => {
  it("'bring me bed' with no bed anywhere is one honest line", () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me bed')
    assert.deepEqual(bot.lines, ['getting 1 white_bed myself'])
    assert.equal(bot._tickerCtx.bring.phase, 'acquire')
  })

  it("'bring me a bed' and 'bring me beds' refuse identically", () => {
    for (const cmd of ['bring me a bed', 'bring me beds']) {
      const bot = mockBot({ playerPos: pos(30, 64, 0) })
      handleChat(bot, tickerFor(bot), 'P', cmd)
      assert.deepEqual(bot.lines, ['getting 1 white_bed myself'], cmd)
    }
  })

  it("'bring me whool' is unknown, never a block guess", () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me whool')
    assert.deepEqual(bot.lines, ['unknown item: whool'])
    assert.ok(!bot._tickerCtx.bring, 'no order created')
  })

  it('wool with no pack stock opens the sheep hunt (did.3 mob rung)', () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(7, 10)] })
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool')
    assert.deepEqual(bot.lines, ['looking for sheep'])
    assert.equal(bot._tickerCtx.bring.kind, 'wool')
  })

  it('a recipe names the coming craft instead of nothing', () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0) })
    bot.recipesAll = (id) => (id === ITEMS.stone_axe ? [{}] : [])
    handleChat(bot, tickerFor(bot), 'P', 'bring me axe')
    assert.deepEqual(bot.lines, ['getting 1 wooden_axe myself'])
    assert.equal(bot._tickerCtx.bring.phase, 'acquire')
  })

  it('the kept last tool wins over the recipe line', () => {
    const bot = mockBot({ items: [{ name: 'stone_axe', count: 1 }], playerPos: pos(30, 64, 0) })
    bot.recipesAll = (id) => (id === ITEMS.stone_axe ? [{}] : [])
    handleChat(bot, tickerFor(bot), 'P', 'bring me axe')
    assert.deepEqual(bot.lines, ['getting 1 wooden_axe myself']) // h0lo.75: the kept one stays, a second is acquired
    assert.equal(bot._tickerCtx.bring.phase, 'acquire')
  })
})

describe('bring tierArticle (idkcraft-xfs)', () => {
  it('is shared between bring and the pickaxe refusal', () => {
    assert.equal(typeof bring.tierArticle, 'function')
    assert.equal(bring.tierArticle('iron'), 'an')
    assert.equal(bring.tierArticle('stone'), 'a')
  })
})

describe('vf8e.25.7 toss faces the recipient', () => {
  const eyePos = (x, y, z) => Object.assign(pos(x, y, z), { offset: (dx, dy, dz) => pos(x + dx, y + dy, z + dz) })
  it('looks at the recipient eyes before the toss (a toss flies where the bot looks)', async () => {
    const bot = mockBot({ chest: [{ name: 'dirt', count: 40 }], playerPos: eyePos(30, 64, 0) })
    const seq = []
    bot.lookAt = async (p) => { seq.push(['look', p.x, p.y, p.z]) }
    const toss = bot.toss
    bot.toss = async (...a) => { seq.push(['toss']); return toss(...a) }
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me dirt 5')
    await drive(bot, bot._tickerCtx)
    assert.deepEqual(seq.slice(0, 2), [['look', 30, 64 + 1.8 * 0.9, 0], ['toss']])
    assert.ok(bot.lines.includes('here are 5 dirt'), `lines: ${bot.lines}`)
  })
  it('v2: aims each item at the current recipient and cancels before the queued toss', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const ctl = mockBot({ chest: [{ name: 'dirt', count: 40 }], playerPos: eyePos(30, 64, 0) })
      ctl.players.P.entity.id = 42
      const toss = ctl.toss
      ctl.toss = async (id, metadata, count, recipient) => {
        assert.equal(recipient(), 42)
        return toss(id, metadata, count)
      }
      const ctlTicker = tickerFor(ctl)
      chestHome(ctl._tickerCtx)
      handleChat(ctl, ctlTicker, 'P', 'bring me dirt 5')
      await drive(ctl, ctl._tickerCtx)
      assert.deepEqual(ctl.tossCalls, [[ITEMS.dirt, null, 5]], 'v2 control reaches the toss')
      const bot = mockBot({ chest: [{ name: 'dirt', count: 40 }], playerPos: eyePos(30, 64, 0) })
      bot.players.P.entity.id = 42
      bot.toss = async (_id, _metadata, _count, recipient) => {
        bot._tickerCtx.bring = null
        assert.equal(recipient(), null)
      }
      const ticker = tickerFor(bot)
      chestHome(bot._tickerCtx)
      handleChat(bot, ticker, 'P', 'bring me dirt 5')
      await drive(bot, bot._tickerCtx)
      assert.deepEqual(bot.tossCalls, [])
      assert.ok(!bot.lines.includes('attempted to toss 5 dirt'), `lines: ${bot.lines}`)

      const partial = mockBot({ chest: [{ name: 'dirt', count: 40 }], playerPos: eyePos(30, 64, 0) })
      partial.players.P.entity.id = 42
      partial.toss = async (_id, _metadata, _count, recipient) => {
        assert.equal(recipient(), 42)
        partial._items[0].count -= 2 // the first slot RPC applied its snapshot
        partial.players.P.entity = null
        recipient() // the second slot refuses to throw without the recipient
      }
      const partialTicker = tickerFor(partial)
      chestHome(partial._tickerCtx)
      handleChat(partial, partialTicker, 'P', 'bring me dirt 5')
      await drive(partial, partial._tickerCtx)
      assert.equal(partial._tickerCtx.bringEnd.tossed, 2)
      assert.ok(partial.lines.includes('attempted to toss 2 dirt'), `lines: ${partial.lines}`)
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })
})
