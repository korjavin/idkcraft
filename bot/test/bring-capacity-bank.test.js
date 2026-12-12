'use strict'

// idkcraft-1b1a.2.2: a V2 explicit item bring whose chest withdraw hits a
// full pack banks the incidental surplus into that chest, retries the same
// source once, and delivers the original count to the requester.

const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const bring = require('../src/behaviours/bring')
const { handleChat, createTicker } = require('../src/index')

const ITEMS = { white_bed: 108, dirt: 112 }
const nameOf = (id) => Object.keys(ITEMS).find((k) => ITEMS[k] === id)

function pos(x, y, z) {
  const p = { x, y, z, distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z), clone() { return pos(p.x, p.y, p.z) } }
  return p
}

// slots: distinct pack stacks allowed; a new name past it throws like the bridge.
function mockBot({ items, chest, slots, chestRefuses = false, onDeposit = null }) {
  const lines = []
  const tossCalls = []
  const deposits = []
  const withdraws = []
  const itemsByName = {}
  for (const [name, id] of Object.entries(ITEMS)) itemsByName[name] = { id }
  const add = (list, name, n) => {
    const at = list.find((i) => i.name === name)
    if (at) at.count += n
    else list.push({ name, count: n })
  }
  const bot = {
    lines, tossCalls, deposits, withdraws, chest,
    username: 'IdkBot',
    entities: {},
    health: 20,
    food: 20,
    entity: { position: pos(0, 64, 0), onGround: true },
    registry: { blocksByName: {}, itemsByName },
    players: { P: { username: 'P', entity: { position: pos(30, 64, 0) } } },
    _items: items,
    pathfinder: { goal: null, setGoal: (g) => { bot.pathfinder.goal = g }, isMoving: () => false },
    inventory: { items: () => bot._items.map((i) => ({ ...i, type: ITEMS[i.name] })), emptySlotCount: () => Math.max(0, slots - bot._items.length) },
    findBlocks: () => [],
    blockAt(p) {
      return (p && Math.floor(p.x) === 5 && Math.floor(p.y) === 64 && Math.floor(p.z) === 1) ? { name: 'chest', position: pos(5, 64, 1) } : null
    },
    openChest: async () => ({
      containerItems: () => chest.map((s) => ({ name: s.name, type: ITEMS[s.name], metadata: null, count: s.count })),
      withdraw: async (type, _meta, count) => {
        const name = nameOf(type)
        withdraws.push([name, count])
        if (!bot._items.some((i) => i.name === name) && bot._items.length >= slots) throw new Error('destination full')
        const s = chest.find((c) => c.name === name)
        const take = Math.min(s ? s.count : 0, count)
        if (s) s.count -= take
        if (take > 0) add(bot._items, name, take)
      },
      deposit: async (type, _meta, count) => {
        const name = nameOf(type)
        if (onDeposit) onDeposit(name)
        if (chestRefuses) throw new Error('destination full')
        let left = count
        for (let k = bot._items.length - 1; k >= 0 && left > 0; k--) {
          const s = bot._items[k]
          if (s.name !== name) continue
          const n = Math.min(left, s.count)
          s.count -= n
          left -= n
          if (s.count <= 0) bot._items.splice(k, 1)
        }
        add(chest, name, count - left)
        deposits.push([name, count - left])
      },
      close: () => {},
    }),
    toss: async (id, _meta, n) => { tossCalls.push([nameOf(id), n]) }, // the bring-item.test mock shape
    chat(line) { lines.push(String(line)) },
  }
  return bot
}

const flush = () => new Promise((r) => { setImmediate(() => setImmediate(r)) })

function start(bot) {
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'idle', sprint: false, source: 'stub' }) }, tickMs: 10, idleTickMs: 10 })
  bot._tickerCtx.home = { site: { x: 0, y: 64, z: 0 }, built: true, chest: { x: 5, y: 64, z: 1 } }
  handleChat(bot, ticker, 'P', 'bring me bed 2')
  return ticker
}

async function drive(bot, ctx) {
  for (let i = 0; i < 40 && ctx.bring; i++) {
    await bring(bot, ctx, null, {})
    await flush()
    const o = ctx.bring
    if (!o) break
    if (o.phase === 'chestfetch') bot.entity.position = pos(5, 64, 1)
    if (o.phase === 'return') bot.entity.position = pos(30, 64, 0)
  }
}

describe('bring capacity bank (1b1a.2.2)', () => {
  let body
  before(() => { body = process.env.BOT_BODY; process.env.BOT_BODY = 'baritone' })
  after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })

  it('full pack: banks the surplus in the source chest, retries it, delivers the original count', async () => {
    const bot = mockBot({ items: [{ name: 'dirt', count: 64 }, { name: 'dirt', count: 36 }], chest: [{ name: 'white_bed', count: 5 }], slots: 2 })
    start(bot)
    await drive(bot, bot._tickerCtx)
    assert.equal(bot.deposits.reduce((n, [name, c]) => n + (name === 'dirt' ? c : 0), 0), 68, 'only the surplus past the scaffold keep')
    assert.equal(bot._items.find((i) => i.name === 'dirt').count, 32)
    assert.deepEqual(bot.tossCalls, [['white_bed', 2]], 'one delivery, no incidental disposal')
    assert.ok(bot.lines.includes('attempted to toss 2 white_bed'), `lines: ${bot.lines}`) // V2 delivery wording
    assert.equal(bot.withdraws.filter(([n]) => n === 'white_bed').length, 2, 'the blocked rung retried once')
  })

  it('compatible stack room withdraws without banking', async () => {
    const bot = mockBot({ items: [{ name: 'white_bed', count: 1 }, { name: 'dirt', count: 40 }], chest: [{ name: 'white_bed', count: 5 }], slots: 2 })
    start(bot)
    await drive(bot, bot._tickerCtx)
    assert.deepEqual(bot.deposits, [])
    assert.ok(bot.tossCalls.length > 0 && bot.tossCalls.every(([n]) => n === 'white_bed'), `tosses: ${JSON.stringify(bot.tossCalls)}`)
  })

  it('an impossible bank keeps the old outcome and disposes of nothing', async () => {
    const bot = mockBot({ items: [{ name: 'dirt', count: 40 }], chest: [{ name: 'white_bed', count: 5 }], slots: 1, chestRefuses: true })
    start(bot)
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot.tossCalls.some(([n]) => n === 'dirt'), `tosses: ${JSON.stringify(bot.tossCalls)}`)
    assert.equal(bot._items.find((i) => i.name === 'dirt').count, 40)
    assert.equal(bot.withdraws.filter(([n]) => n === 'white_bed').length, 1, 'no retry without room')
  })

  it('a bank that frees no slot keeps the reserve and does not retry', async () => {
    const bot = mockBot({ items: [{ name: 'dirt', count: 40 }], chest: [{ name: 'white_bed', count: 5 }], slots: 1 })
    start(bot)
    await drive(bot, bot._tickerCtx)
    assert.equal(bot._items.find((i) => i.name === 'dirt').count, 32)
    assert.equal(bot.withdraws.filter(([n]) => n === 'white_bed').length, 1)
    assert.deepEqual(bot.tossCalls, [])
  })

  it('a stop during the deposit retries nothing and delivers nothing', async () => {
    let ticker = null
    const bot = mockBot({ items: [{ name: 'dirt', count: 40 }], chest: [{ name: 'white_bed', count: 5 }], slots: 1, onDeposit: () => ticker.stop() })
    ticker = start(bot)
    await drive(bot, bot._tickerCtx)
    assert.ok(!bot._tickerCtx.bring)
    assert.equal(bot.withdraws.filter(([n]) => n === 'white_bed').length, 1)
    assert.deepEqual(bot.tossCalls, [])
  })

  it('V1 keeps today\'s behaviour: no bank', async () => {
    delete process.env.BOT_BODY
    try {
      const bot = mockBot({ items: [{ name: 'dirt', count: 40 }], chest: [{ name: 'white_bed', count: 5 }], slots: 1 })
      start(bot)
      await drive(bot, bot._tickerCtx)
      assert.deepEqual(bot.deposits, [])
    } finally { process.env.BOT_BODY = 'baritone' }
  })
})
