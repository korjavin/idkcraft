'use strict'

// 'bring me wool' (idkcraft-did.3): the mob rung of the bring ladder.
// Wool the pack and chest could not fill comes from sheep: shear when
// shears are held, else kill — over the shared n7k prey phases.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const bring = require('../src/behaviours/bring')
const itemMod = require('../src/behaviours/bringitem')
const wool = require('../src/behaviours/wool')
const { handleChat, createTicker } = require('../src/index')

function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) },
    offset(ox, oy, oz) { return pos(p.x + ox, p.y + oy, p.z + oz) },
  }
  return p
}

const ITEMS = { white_wool: 106, gray_wool: 107, shears: 105 }

// Faithful sheep metadataKeys (19 entries, wool last) for the color /
// sheared tests; the reader must resolve the index, not hardcode it.
const SHEEP_KEYS = [
  'shared_flags', 'air_supply', 'custom_name', 'custom_name_visible', 'silent',
  'no_gravity', 'pose', 'ticks_frozen', 'living_entity_flags', 'health',
  'effect_particles', 'effect_ambience', 'arrow_count', 'stinger_count',
  'sleeping_pos', 'mob_flags', 'baby', 'age_locked', 'wool',
]

function mockBot({ items = [], chest = [], playerPos = null, animals = [], blocks = {}, spots = [], names = {} } = {}) {
  const lines = []
  const tossCalls = []
  const attackCalls = []
  const useOnCalls = []
  const calls = { setGoal: 0, goals: [], opens: 0 }
  const blocksByName = {}
  for (const [name, id] of Object.entries(blocks)) blocksByName[name] = { id }
  const itemsByName = {}
  for (const [name, id] of Object.entries(ITEMS)) itemsByName[name] = { id }
  const entities = {}
  for (const a of animals) entities[a.id] = a
  const bot = {
    lines, tossCalls, attackCalls, useOnCalls, calls, chest,
    username: 'IdkBot',
    entities,
    health: 20,
    food: 20,
    entity: { position: pos(0, 64, 0), onGround: true },
    registry: { blocksByName, itemsByName, entitiesByName: { sheep: { metadataKeys: SHEEP_KEYS } } },
    players: { P: { username: 'P', entity: playerPos ? { position: playerPos } : null } },
    _moving: false,
    _items: items,
    held: null,
    pathfinder: {
      goal: null,
      setGoal: (goal) => { calls.setGoal++; calls.goals.push(goal); bot.pathfinder.goal = goal },
      stop: () => {},
      isMoving: () => bot._moving,
      bestHarvestTool: () => null,
    },
    lookAt() {},
    attack(e) { attackCalls.push(e && e.id) },
    useOn(e) { useOnCalls.push(e && e.id); if (e && e.position) dropLoot(bot, 'white_wool', 2, e.position) }, // the mock server drops wool
    equip: async (item) => { bot.held = item && item.name },
    inventory: { items: () => bot._items },
    findBlocks(opts) {
      const want = new Set(Array.isArray(opts.matching) ? opts.matching : [opts.matching])
      return spots.filter((q) => {
        const n = names[`${q.x},${q.y},${q.z}`]
        const id = n && blocksByName[n] ? blocksByName[n].id : undefined
        return want.has(id)
      })
    },
    blockAt(p) {
      if (p && Math.floor(p.x) === 5 && Math.floor(p.y) === 64 && Math.floor(p.z) === 1) {
        return { name: 'chest', position: pos(5, 64, 1) }
      }
      if (!p || typeof p.x !== 'number') return null
      const n = names[`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`]
      return n ? { name: n, position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) } : null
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

function sheep(id, x, woolByte = null, y = 64, z = 0) {
  const e = { id, name: 'sheep', type: 'mob', position: pos(x, y, z), height: 1.3, isValid: true }
  if (woolByte !== null) {
    e.metadata = []
    e.metadata[SHEEP_KEYS.indexOf('wool')] = woolByte
  }
  return e
}

// Uncollected drops (8gc): kills and shears leave wool on the ground —
// the pack holds it only after the body walks over, inside the server's
// pickup box (revmux 01 core-1): ±1.5 across, no more than 0.5 below the
// feet. Perfect-collection mocks hid the pickup bug.
function dropLoot(bot, name, count, p) {
  if (!bot._drops) bot._drops = []
  bot._drops.push({ name, count, x: p.x, y: p.y, z: p.z })
}
function collectDrops(bot) {
  if (!bot._drops || bot._drops.length === 0) return
  const bp = bot.entity.position
  bot._drops = bot._drops.filter((d) => {
    const down = bp.y - d.y // feet above the drop
    if (Math.hypot(bp.x - d.x, bp.z - d.z) <= 1.5 && down <= 0.5 && down >= -2) {
      const at = bot._items.find((i) => i.name === d.name)
      if (at) at.count += d.count
      else bot._items.push({ name: d.name, count: d.count })
      return false
    }
    return true
  })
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

function anchor(ctx) {
  ctx.home = { site: { x: 0, y: 64, z: 0 } }
}

const flush = () => new Promise((r) => { setImmediate(() => setImmediate(r)) })

// Drive a wool order: chest leg, hunt/pickup/return, explore legs.
async function drive(bot, ctx, onKill, maxTicks = 120) {
  for (let i = 0; i < maxTicks && ctx.bring; i++) {
    collectDrops(bot) // last tick's steps land before this tick's count
    await bring(bot, ctx, null, {})
    await flush()
    const o = ctx.bring
    if (!o) break
    if (o.phase === 'chestfetch') { bot._moving = false; bot.entity.position = pos(5, 64, 1); continue }
    // The scripted kill runs on the kill phase itself: walk flips to kill
    // without setting a goal when the body is already in range.
    if (o.phase === 'kill' && onKill && o.animal) onKill(bot, o)
    const gk = ctx.lastGoalKey || ''
    if (gk.startsWith('explore:') && ctx.explore && ctx.explore.target) {
      const t = ctx.explore.target
      bot.entity.position = pos(t.x, 64, t.z)
      bot._moving = false
    } else if (gk.startsWith('bring-hunt:') && o.pos) {
      bot.entity.position = pos(o.pos.x + 1, o.pos.y, o.pos.z)
      bot._moving = false
    } else if (gk.startsWith('bring-food-pickup:')) {
      bot._moving = false
      bot.entity.position = pos(o.dropPos.x, o.dropPos.y, o.dropPos.z)
    } else if (gk.startsWith('bring-return:')) {
      bot._moving = false
      const pp = bot.players.P.entity.position
      bot.entity.position = pos(pp.x, pp.y, pp.z)
    }
  }
}

function killOnce(bot, o) {
  const ent = bot.entities[o.animal.id]
  if (ent && ent.isValid !== false) {
    ent.isValid = false
    dropLoot(bot, 'white_wool', 1, ent.position)
  }
}

function killOwnColor(bot, o) {
  const ent = bot.entities[o.animal.id]
  if (ent && ent.isValid !== false) {
    ent.isValid = false
    const w = wool.sheepWool(bot, ent)
    dropLoot(bot, `${w.color || 'white'}_wool`, 1, ent.position)
  }
}

describe('wool helpers (idkcraft-did.3)', () => {
  it('parses wool requests, registry and spaced forms', () => {
    assert.deepEqual(wool.parseWoolRequest('wool'), { color: null, name: 'wool', drop: null })
    assert.deepEqual(wool.parseWoolRequest('white_wool'), { color: 'white', name: 'white_wool', drop: 'white_wool' })
    assert.deepEqual(wool.parseWoolRequest('white wool'), { color: 'white', name: 'white_wool', drop: 'white_wool' })
    assert.deepEqual(wool.parseWoolRequest('light blue wool'), { color: 'light_blue', name: 'light_blue_wool', drop: 'light_blue_wool' })
    for (const bad of ['bed', 'sheep', 'wools', 'whool', 'redstone', '', null]) {
      assert.equal(wool.parseWoolRequest(bad), null, String(bad))
    }
  })

  it('detects pure wool families', () => {
    assert.equal(wool.isWoolFamily({ names: ['gray_wool', 'white_wool'] }), true)
    assert.equal(wool.isWoolFamily({ names: ['white_wool'] }), true)
    assert.equal(wool.isWoolFamily({ names: ['white_bed'] }), false)
    assert.equal(wool.isWoolFamily({ names: ['white_wool', 'dirt'] }), false)
    assert.equal(wool.isWoolFamily({ names: [] }), false)
    assert.equal(wool.isWoolFamily(null), false)
  })

  it('reads the sheep wool byte through the registry index', () => {
    const bot = { registry: { entitiesByName: { sheep: { metadataKeys: ['x', 'wool'] } } } }
    assert.deepEqual(wool.sheepWool(bot, { metadata: [9, 0x07] }), { sheared: false, color: 'gray' })
    assert.deepEqual(wool.sheepWool(bot, { metadata: [9, 0x10] }), { sheared: true, color: 'white' })
    assert.deepEqual(wool.sheepWool(bot, { metadata: [9, 0x1e] }), { sheared: true, color: 'red' })
    assert.deepEqual(wool.sheepWool(bot, {}), { sheared: null, color: null })
    assert.deepEqual(wool.sheepWool({}, { metadata: [0x00] }), { sheared: null, color: null })
  })

  it('scans the pack for shears and the best wool color', () => {
    const bot = { inventory: { items: () => [{ name: 'shears', count: 1 }, { name: 'gray_wool', count: 2 }, { name: 'white_wool', count: 3 }] } }
    assert.equal(wool.hasShears(bot), true)
    assert.equal(wool.shearsInPack(bot).name, 'shears')
    assert.deepEqual(wool.topWoolColor(bot), { name: 'white_wool', count: 3 })
    const tie = { inventory: { items: () => [{ name: 'gray_wool', count: 1 }, { name: 'white_wool', count: 1 }] } }
    assert.deepEqual(wool.topWoolColor(tie), { name: 'gray_wool', count: 1 }) // first-max wins
    const bare = { inventory: { items: () => [{ name: 'dirt', count: 3 }] } }
    assert.equal(wool.hasShears(bare), false)
    assert.equal(wool.topWoolColor(bare), null)
  })

  it("toWoolHunt opens a shears phase when iron covers shears but none are held (h1nl)", () => {
    const bot = {
      inventory: { items: () => [{ name: 'iron_ingot', count: 2 }] },
      registry: { itemsByName: { shears: { id: 500 }, iron_ingot: { id: 501 } } },
      recipesAll: (id) => (id === 500
        ? [{ requiresTable: false, result: { count: 1 }, delta: [{ id: 501, count: -2 }] }]
        : []),
    }
    const seed = () => ({ kind: 'item', name: 'wool', names: ['white_wool'], want: 3, drop: null, have: 0 })
    const o = bring.toWoolHunt(bot, seed(), {})
    assert.equal(o.phase, 'shears')
    assert.equal(o.kind, 'wool')
    // Shears in hand: straight to the hunt (killFood shears from here).
    const held = bring.toWoolHunt(
      { ...bot, inventory: { items: () => [{ name: 'shears', count: 1 }] } }, seed(), {})
    assert.equal(held.phase, 'find')
    // One iron short: uncovered, hunt as before (kill stays the fallback).
    const poor = bring.toWoolHunt(
      { ...bot, inventory: { items: () => [{ name: 'iron_ingot', count: 1 }] } }, seed(), {})
    assert.equal(poor.phase, 'find')
    // No ctx (beds, castlefetch): the old find-first shape.
    assert.equal(bring.toWoolHunt(bot, seed()).phase, 'find')
  })

  it('toWoolHunt locks single-color families and seeds bare ones from the pack', () => {
    const bot = { inventory: { items: () => [{ name: 'white_wool', count: 1 }, { name: 'gray_wool', count: 4 }] } }
    const single = bring.toWoolHunt(bot, { kind: 'item', name: 'white_wool', names: ['white_wool'], want: 3, drop: null, have: 0 })
    assert.equal(single.kind, 'wool')
    assert.equal(single.color, 'white')
    assert.equal(single.drop, 'white_wool')
    assert.equal(single.phase, 'find')
    const family = bring.toWoolHunt(bot, { kind: 'item', name: 'wool', names: ['gray_wool', 'white_wool'], want: 6, drop: null, have: 0 })
    assert.equal(family.color, null)
    assert.equal(family.drop, 'gray_wool') // pack argmax, re-derived each pickup
    assert.equal(family.have, 4)
    const empty = { inventory: { items: () => [] } }
    const fresh = bring.toWoolHunt(empty, { kind: 'item', name: 'wool', names: ['gray_wool', 'white_wool'], want: 3, drop: null, have: 0 })
    assert.equal(fresh.drop, null)
    assert.equal(fresh.have, 0)
    const partial = bring.toWoolHunt(bot, { kind: 'item', name: 'wool', names: ['gray_wool', 'white_wool'], want: 6, drop: 'white_wool', have: 5 })
    assert.equal(partial.have, 1) // the white stack only: the toss truth, not the family sum
  })
})

describe("'bring me wool' (idkcraft-did.3)", () => {
  it('no shears: walks, kills, picks up, returns and tosses', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 10), sheep(12, 14)] })
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 2')
    assert.deepEqual(bot.lines, ['looking for sheep'])
    const seen = new Map()
    await drive(bot, bot._tickerCtx, (b, o) => {
      const n = (seen.get(o.animal.id) || 0) + 1
      seen.set(o.animal.id, n)
      if (n >= 3) killOnce(b, o)
    })
    assert.ok(bot.lines.some((l) => /^going for wool: sheep \d+ blocks away \(no shears, hunting\)$/.test(l)), `lines: ${bot.lines}`)
    assert.ok(bot.attackCalls.length >= 2, 'swung at sheep')
    assert.ok(bot.lines.some((l) => l === 'here are 2 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 2]])
  })

  it('shears in pack: shears instead of killing, the sheep lives', async () => {
    const bot = mockBot({ items: [{ name: 'shears', count: 1 }], playerPos: pos(30, 64, 0), animals: [sheep(11, 10)] })
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    await drive(bot, bot._tickerCtx, null)
    assert.ok(bot.lines.some((l) => /^going for wool: sheep \d+ blocks away \(shears\)$/.test(l)), `lines: ${bot.lines}`)
    assert.deepEqual(bot.useOnCalls, [11])
    assert.equal(bot.attackCalls.length, 0)
    assert.equal(bot.entities[11].isValid, true)
    assert.equal(bot.held, 'shears')
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
  })

  async function startShearedPickup(t, ask, pack = []) {
    const previousBody = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => {
      if (previousBody === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = previousBody
    })
    const bot = mockBot({ items: [{ name: 'shears', count: 1 }, ...pack], playerPos: pos(30, 64, 0), animals: [sheep(11, 10, 0)] })
    bot.entity.position = pos(8.3, 64, 0)
    handleChat(bot, tickerFor(bot), 'P', ask)
    const ctx = bot._tickerCtx
    const order = ctx.bring
    for (let i = 0; i < 6 && order.phase !== 'pickup'; i++) {
      await bring(bot, ctx)
      await flush()
    }
    assert.equal(order.phase, 'pickup')
    assert.deepEqual(bot.useOnCalls, [11])
    assert.equal(bot.entities[11].isValid, true)
    await bring(bot, ctx) // still short: issue the walk to the old sheep cell
    assert.equal(bot.pathfinder.goal.constructor.name, 'GoalBlock')
    return { bot, ctx, order }
  }

  it('v2 delivers wool already collected off the old sheep cell', async (t) => {
    const { bot, ctx, order } = await startShearedPickup(t, 'bring me wool 1')
    bot._drops[0].x = bot.entity.position.x // the drop arrived beside the body
    bot._drops[0].count = 1
    collectDrops(bot)
    for (let i = 0; i < 12; i++) await bring(bot, ctx)
    assert.equal(ctx.bring, order)
    assert.equal(order.phase, 'return')
    assert.equal(order.drop, 'white_wool')
    assert.match(ctx.lastGoalKey, /^bring-return:/)
    const received = []
    bot.toss = async (id, _meta, count) => {
      const item = bot._items.find((it) => ITEMS[it.name] === id)
      item.count -= count
      received.push({ name: item.name, count })
    }
    bot.entity.position = bot.players.P.entity.position
    await bring(bot, ctx)
    await flush()
    assert.equal(ctx.bring, null)
    assert.deepEqual(received, [{ name: 'white_wool', count: 1 }])
    assert.ok(bot.lines.includes('attempted to toss 1 white_wool'))
  })

  for (const [label, ask, pack, collected] of [
    ['no gain', 'bring me wool 1', [], null],
    ['partial stock', 'bring me wool 3', [{ name: 'white_wool', count: 1 }], { name: 'white_wool', count: 1 }],
    ['wrong colour', 'bring me white wool 1', [{ name: 'gray_wool', count: 1 }], { name: 'gray_wool', count: 1 }],
  ]) {
    it(`keeps walking toward wool drops with ${label}`, async (t) => {
      const { bot, ctx, order } = await startShearedPickup(t, ask, pack)
      const pickupGoal = bot.pathfinder.goal
      if (collected) bot._items.push(collected)
      for (let i = 0; i < 3; i++) await bring(bot, ctx)
      assert.equal(ctx.bring, order)
      assert.equal(order.phase, 'pickup')
      assert.equal(bot.pathfinder.goal, pickupGoal)
      assert.equal(bot._drops.length, 1)
      if (!collected) {
        for (let i = 0; i < 10 && ctx.bring; i++) await bring(bot, ctx)
        assert.equal(ctx.bring, null)
        assert.ok(bot.lines.includes('pickup blocked: 0/1 wool'))
      }
    })
  }

  it('a sheared sheep is skipped for the next one', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 5, 0x10), sheep(12, 10, 0x00)] })
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    await bring(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.bring.animal.id, 12)
    assert.equal(ctx.bring.phase, 'walk')
  })

  it("bring me white wool hunts white sheep, gray ones stand", async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 5, 0x07), sheep(12, 10, 0x00)] })
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me white wool 1')
    assert.deepEqual(bot.lines, ['looking for white sheep'])
    let swings = 0
    await drive(bot, bot._tickerCtx, (b, o) => { if (++swings >= 2) killOnce(b, o) })
    assert.ok(bot.attackCalls.length >= 1, 'swung at the white sheep')
    assert.ok(bot.attackCalls.every((id) => id === 12), `swings: ${bot.attackCalls}`)
    assert.equal(bot.entities[11].isValid, true)
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 1]])
  })

  it('wool blocks nearby do not divert the hunt to digging', async () => {
    const names = { '10,64,0': 'white_wool' }
    const bot = mockBot({
      playerPos: pos(30, 64, 0), animals: [sheep(12, 20)],
      blocks: { white_wool: 31 }, spots: [pos(10, 64, 0)], names,
    })
    handleChat(bot, tickerFor(bot), 'P', 'bring me white_wool')
    assert.deepEqual(bot.lines, ['looking for white sheep'])
    assert.equal(bot._tickerCtx.bring.kind, 'wool')
  })

  it('wool in the pack gives without hunting', async () => {
    const bot = mockBot({ items: [{ name: 'white_wool', count: 2 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 2')
    assert.deepEqual(bot.lines, ['coming with 2 white_wool'])
    await drive(bot, bot._tickerCtx, null)
    assert.equal(bot.attackCalls.length, 0)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 2]])
  })

  it('a gray first sheep does not lock out white ones later', async () => {
    const bot = mockBot({
      playerPos: pos(30, 64, 0),
      animals: [sheep(11, 8, 0x07), sheep(12, 10, 0x00), sheep(13, 12, 0x00)],
    })
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 2')
    await drive(bot, bot._tickerCtx, killOwnColor)
    assert.ok(bot.entities[12].isValid === false || bot.entities[13].isValid === false, 'a white sheep was hunted')
    assert.ok(bot.lines.some((l) => l === 'here are 2 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 2]])
  })

  it('a short pack hunts the rest instead of giving partial', async () => {
    const bot = mockBot({
      items: [{ name: 'white_wool', count: 1 }],
      playerPos: pos(30, 64, 0),
      animals: [sheep(11, 10), sheep(12, 14)],
    })
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 3')
    assert.deepEqual(bot.lines, ['looking for sheep'])
    await drive(bot, bot._tickerCtx, killOnce)
    assert.ok(bot.lines.some((l) => l === 'here are 3 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 3]])
  })

  it('an empty home chest falls through to the hunt', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 10), sheep(12, 14), sheep(13, 16)] })
    bot._moving = true
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me wool 3')
    assert.deepEqual(bot.lines, ['checking the home chest for wool'])
    await drive(bot, bot._tickerCtx, killOnce)
    assert.ok(bot.lines.some((l) => /^going for wool: sheep \d+ blocks away/.test(l)), `lines: ${bot.lines}`)
    assert.ok(bot.lines.some((l) => l === 'here are 3 white_wool'), `lines: ${bot.lines}`)
  })

  it('a short chest hunts the rest in the fetched color', async () => {
    const bot = mockBot({
      playerPos: pos(30, 64, 0), animals: [sheep(11, 10, 0x00), sheep(12, 14, 0x00)],
      chest: [{ name: 'white_wool', count: 1 }],
    })
    bot._moving = true
    const ticker = tickerFor(bot)
    chestHome(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me wool 3')
    await drive(bot, bot._tickerCtx, killOnce)
    assert.ok(bot.lines.some((l) => l === 'here are 3 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 3]])
    assert.equal(bot.calls.opens, 1, 'one chest window: no mat draws on the wool path (body-6)')
  })

  it('no sheep with an anchor walks the legs, then refuses honestly', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    anchor(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me wool')
    await drive(bot, bot._tickerCtx, null, 600)
    assert.equal(bot._tickerCtx.bring, null)
    assert.ok(bot.lines.some((l) => l === 'no sheep nearby, searching…'), `lines: ${bot.lines}`)
    assert.ok(bot.lines.some((l) => l === 'searched 32 areas, no sheep'), `lines: ${bot.lines}`)
    assert.equal(bot.attackCalls.length, 0)
  })

  it('no sheep without an anchor refuses at once', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    await bring(bot, bot._tickerCtx, null, {})
    await flush()
    assert.ok(bot.lines.some((l) => l === 'no sheep within 64 blocks'), `lines: ${bot.lines}`)
    assert.equal(bot._tickerCtx.bring, null)
  })

  it('spent legs with partial stock hand it over instead of refusing', async () => {
    const bot = mockBot({ items: [{ name: 'white_wool', count: 1 }], playerPos: pos(30, 64, 0) })
    const ticker = tickerFor(bot)
    anchor(bot._tickerCtx)
    handleChat(bot, ticker, 'P', 'bring me wool 3')
    assert.deepEqual(bot.lines, ['looking for sheep'])
    await drive(bot, bot._tickerCtx, null, 600)
    assert.ok(bot.lines.some((l) => l === 'searched 32 areas, only got 1 white_wool'), `lines: ${bot.lines}`)
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 1]])
  })

  it('anchorless with partial stock hands it over at once', async () => {
    const bot = mockBot({ items: [{ name: 'white_wool', count: 1 }], playerPos: pos(30, 64, 0) })
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 3')
    await drive(bot, bot._tickerCtx, null)
    assert.ok(bot.lines.some((l) => l === 'only got 1 white_wool'), `lines: ${bot.lines}`)
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 1]])
  })

  it('a kill at swing range walks onto the drops before counting (8gc)', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 10)] })
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    let killed = false
    let pickupSeen = 0
    for (let i = 0; i < 60 && ctx.bring; i++) {
      collectDrops(bot)
      await bring(bot, ctx, null, {})
      await flush()
      const o = ctx.bring
      if (!o) break
      const gk = ctx.lastGoalKey || ''
      if (o.phase === 'kill' && !killed) {
        bot.entity.position = pos(8.3, 64, 0) // swung at range, 1.7 out
        killOnce(bot, o)
        killed = true
      } else if (gk.startsWith('bring-hunt:') && o.pos) {
        bot.entity.position = pos(8.3, 64, 0)
        bot._moving = false
      } else if (gk.startsWith('bring-food-pickup:') && o.dropPos) {
        // Hold still for the count tick (the rig frame: the old gate
        // counted here, 1.7 out, without the wool), then step in.
        pickupSeen++
        if (pickupSeen > 2) {
          const bp = bot.entity.position
          const dp = o.dropPos
          const dx = dp.x - bp.x
          const dz = dp.z - bp.z
          const len = Math.hypot(dx, dz) || 1
          const step = Math.min(1, len)
          bot.entity.position = pos(bp.x + (dx / len) * step, dp.y, bp.z + (dz / len) * step)
          bot._moving = len > step
        }
      } else if (gk.startsWith('bring-return:')) {
        bot._moving = false
        const pp = bot.players.P.entity.position
        bot.entity.position = pos(pp.x, pp.y, pp.z)
      }
    }
    assert.ok(killed, 'the sheep died at range')
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 1]])
    assert.equal((bot._drops || []).length, 0, 'no wool left on the ground')
    const pickupGoal = bot.calls.goals.find((g) => g && g.constructor && g.constructor.name === 'GoalBlock')
    assert.ok(pickupGoal, 'pickup walks a GoalBlock onto the drops (revmux 01 core-2)')
    assert.deepEqual([pickupGoal.x, pickupGoal.y, pickupGoal.z], [10, 64, 0])
  })

  it('a kill one down across holds the count until the body steps down (8gc core-1)', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 10)] })
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    let killed = false
    let pickupSeen = 0
    for (let i = 0; i < 60 && ctx.bring; i++) {
      collectDrops(bot)
      await bring(bot, ctx, null, {})
      await flush()
      const o = ctx.bring
      if (!o) break
      const gk = ctx.lastGoalKey || ''
      if (o.phase === 'kill' && !killed) {
        bot.entity.position = pos(9, 65, 0) // on the rim: 1 out, 1 up
        killOnce(bot, o)
        killed = true
      } else if (gk.startsWith('bring-hunt:') && o.pos) {
        bot.entity.position = pos(9, 65, 0)
        bot._moving = false
      } else if (gk.startsWith('bring-food-pickup:') && o.dropPos) {
        pickupSeen++
        if (pickupSeen <= 3) {
          // A sphere gate would count here (d=1.41): the cell gate holds.
          assert.equal(o.phase, 'pickup', 'no count from the rim')
          assert.equal(bot._items.filter((it) => it.name === 'white_wool').length, 0, 'nothing collected from the rim')
        } else {
          bot.entity.position = pos(o.dropPos.x, o.dropPos.y, o.dropPos.z)
          bot._moving = false
        }
      } else if (gk.startsWith('bring-return:')) {
        bot._moving = false
        const pp = bot.players.P.entity.position
        bot.entity.position = pos(pp.x, pp.y, pp.z)
      }
    }
    assert.ok(killed, 'the sheep died in the ditch')
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.equal((bot._drops || []).length, 0, 'no wool left in the ditch')
  })

  it('a stalled chase re-finds the next sheep instead of refusing (8gc)', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 10), sheep(12, 14)] })
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    let killSeen = 0
    for (let i = 0; i < 80 && ctx.bring; i++) {
      collectDrops(bot)
      await bring(bot, ctx, null, {})
      await flush()
      const o = ctx.bring
      if (!o) break
      if (o.phase === 'kill' && o.animal && ++killSeen >= 3) killOnce(bot, o)
      const gk = ctx.lastGoalKey || ''
      if (gk.startsWith('bring-hunt:') && o.pos) {
        // Penned sheep 11: the body never closes. Sheep 12 walks free.
        if (!o.animal || o.animal.id !== 11) {
          bot.entity.position = pos(o.pos.x + 1, o.pos.y, o.pos.z)
          bot._moving = false
        }
      } else if (gk.startsWith('bring-food-pickup:')) {
        bot._moving = false
        bot.entity.position = pos(o.dropPos.x, o.dropPos.y, o.dropPos.z)
      } else if (gk.startsWith('bring-return:')) {
        bot._moving = false
        const pp = bot.players.P.entity.position
        bot.entity.position = pos(pp.x, pp.y, pp.z)
      }
    }
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.equal(bot.entities[11].isValid, true, 'the penned sheep stands')
    assert.equal(bot.entities[12].isValid, false, 'the free sheep died')
    assert.ok(bot.attackCalls.length > 0 && bot.attackCalls.every((id) => id === 12), `swings: ${bot.attackCalls}`)
    assert.equal(bot.lines.filter((l) => l.startsWith('going for wool')).length, 1, 'one announcement, silent re-chase')
  })
})

describe("shears rung (idkcraft-h1nl)", () => {
  it('shearsTick crafts, then resumes the hunt; a lost race hunts anyway', () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0) })
    const ctx = {}
    const real = itemMod.deps.craftItem
    try {
      itemMod.deps.craftItem = () => 'running'
      const o = { kind: 'wool', phase: 'shears' }
      itemMod.shearsTick(bot, ctx, o)
      assert.equal(o.phase, 'shears')
      assert.ok(bot.lines.some((l) => l === 'making shears first'), `lines: ${bot.lines}`)
      itemMod.deps.craftItem = () => ({ done: true, target: 'shears' })
      itemMod.shearsTick(bot, ctx, o)
      assert.equal(o.phase, 'find')
      assert.equal(o.announced, false) // the hunt re-announces with shears status
      // Lost race (the iron wandered off mid-craft): hunt anyway — kill
      // stays the fallback, never a refusal here.
      const o2 = { kind: 'wool', phase: 'shears', shearsSaid: true }
      itemMod.deps.craftItem = () => ({ done: false, line: "can't make shears: need 2 iron_ingot (have 0)" })
      itemMod.shearsTick(bot, ctx, o2)
      assert.equal(o2.phase, 'find')
      assert.deepEqual(bot.lines, ['making shears first'], 'no refusal line on the lost race')
    } finally {
      itemMod.deps.craftItem = real
    }
  })

  it('a shears phase routes through gatherWool without touching the hunt', async () => {
    const bot = mockBot({ playerPos: pos(30, 64, 0), animals: [sheep(11, 10)] })
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    ctx.bring.phase = 'shears' // as toWoolHunt leaves it when iron covers shears
    const real = itemMod.deps.craftItem
    try {
      itemMod.deps.craftItem = () => ({ done: true, target: 'shears' })
      await bring(bot, ctx, null, {})
      await flush()
      assert.equal(ctx.bring.phase, 'find')
      assert.equal(bot.attackCalls.length, 0, 'no swing during the craft phase')
    } finally {
      itemMod.deps.craftItem = real
    }
  })

  it("chat 'bring me wool' opens the shears phase with iron and no home chest (h1nl)", () => {
    const bot = mockBot({
      playerPos: pos(30, 64, 0),
      items: [{ name: 'iron_ingot', count: 2 }],
      animals: [sheep(11, 10)],
    })
    // Covered shears recipe (2 iron, no table), like the toWoolHunt unit pin.
    bot.recipesAll = (id) => (id === ITEMS.shears
      ? [{ requiresTable: false, result: { count: 1 }, delta: [{ id: 501, count: -2 }] }]
      : [])
    bot.registry.itemsByName.iron_ingot = { id: 501 }
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    // Fresh ticker ctx has no home chest, so the chest rung is skipped and
    // the wool order lands on the mob rung directly.
    assert.equal(ctx.bring.phase, 'shears')
    assert.ok(bot.lines.some((l) => /sheep/.test(l)), `lines: ${bot.lines}`)
  })
})

describe('wool -> shears -> iron chain (h1nl follow-up)', () => {
  function chainBot(items) {
    const bot = mockBot({ playerPos: pos(30, 64, 0), items, animals: [sheep(11, 10)] })
    // Shears recipe known (2 iron, no table) but uncovered: the pack holds
    // raw iron, not ingots.
    bot.recipesAll = (id) => (id === ITEMS.shears
      ? [{ requiresTable: false, result: { count: 1 }, delta: [{ id: 501, count: -2 }] }]
      : [])
    bot.registry.itemsByName.iron_ingot = { id: 501 }
    bot.registry.itemsByName.raw_iron = { id: 502 }
    return bot
  }

  it("opens the iron smelt gap instead of hunting when raw iron covers it", () => {
    const bot = chainBot([{ name: 'raw_iron', count: 2 }])
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    const o = ctx.bring
    assert.equal(o.phase, 'smelt')
    assert.equal(o.smelt && o.smelt.output, 'iron_ingot')
    assert.ok(bot.lines.some((l) => /smelting 2 raw_iron for your shears/.test(l)), `lines: ${bot.lines}`)
  })

  it("resumes to the shears phase once the iron lands, then hunts to shear", () => {
    const bot = chainBot([{ name: 'raw_iron', count: 2 }])
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    const o = ctx.bring
    assert.equal(o.phase, 'smelt')
    // The furnace lands the ingots: the chain resumes to the hunt, whose
    // plan is now covered — shears, not kill.
    bot._items.push({ name: 'iron_ingot', count: 2 })
    itemMod.enterCraftOrRefuse(bot, ctx, o)
    assert.equal(o.phase, 'shears')
  })

  it("hunts (kill fallback) when iron is truly unobtainable", () => {
    const bot = chainBot([])
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    assert.equal(ctx.bring.phase, 'find')
  })
})

describe('wider wool hunt (idkcraft-aoql.1)', () => {
  it('the wool ring runs wider than the food ring', () => {
    assert.ok(wool.WOOL_FIND_RADIUS > 48, 'wider than the shared 48')
    const bot = {
      entities: { 11: sheep(11, 60) }, // past the food ring, inside the wool ring
      entity: { position: pos(0, 64, 0) },
      registry: { entitiesByName: { sheep: { metadataKeys: SHEEP_KEYS } } },
    }
    assert.equal(bring.findAnimal(bot, null), null, 'the default ring misses it')
    const got = bring.findAnimal(bot, null, { prey: ['sheep'], skipSheared: true, radius: wool.WOOL_FIND_RADIUS })
    assert.equal(got && got.id, 11, 'the wool ring sees it')
  })

  it('wool hunts walk more legs than other kinds', () => {
    assert.ok(wool.WOOL_SEARCH_LEGS > bring.SEARCH_BUDGET.legs, 'wider than the shared budget')
    assert.equal(bring.searchLegsFor('wool'), wool.WOOL_SEARCH_LEGS)
    assert.equal(bring.searchLegsFor('block'), bring.SEARCH_BUDGET.legs)
    assert.equal(bring.searchLegsFor('food'), bring.SEARCH_BUDGET.legs)
    assert.equal(bring.searchLegsFor(), bring.SEARCH_BUDGET.legs)
  })

  it('a coloured chain re-derives the wool drop after the smelt (aoql.1 core-1)', async () => {
    const bot = mockBot({
      playerPos: pos(30, 64, 0),
      items: [{ name: 'raw_iron', count: 2 }],
      animals: [sheep(11, 10, 0x00)], // explicit white: the colour filter is strict
    })
    bot.recipesAll = (id) => (id === ITEMS.shears
      ? [{ requiresTable: false, result: { count: 1 }, delta: [{ id: 501, count: -2 }] }]
      : [])
    bot.registry.itemsByName.iron_ingot = { id: 501 }
    bot.registry.itemsByName.raw_iron = { id: 502 }
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me white wool 1')
    const ctx = bot._tickerCtx
    assert.equal(ctx.bring.phase, 'smelt')
    const realFurnace = itemMod.deps.driveFurnace
    const realCraft = itemMod.deps.craftItem
    try {
      itemMod.deps.driveFurnace = () => {
        bot._items.push({ name: 'iron_ingot', count: 2 })
        return 'done'
      }
      itemMod.deps.craftItem = () => {
        bot._items.push({ name: 'shears', count: 1 })
        return { done: true, target: 'shears' }
      }
      await bring(bot, ctx, null, {})
      await flush()
      assert.equal(ctx.bring.phase, 'shears', 'smelt completes into the shears phase')
      assert.equal(ctx.bring.drop, 'white_wool', 'the gap output no longer masks the wool drop')
      await drive(bot, ctx, null)
    } finally {
      itemMod.deps.driveFurnace = realFurnace
      itemMod.deps.craftItem = realCraft
    }
    assert.deepEqual(bot.useOnCalls, [11], 'shorn, not killed')
    assert.equal(bot.attackCalls.length, 0)
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 1]])
  })

  it('the iron chain runs end to end: smelt, shears, shear — no kill', async () => {
    const bot = mockBot({
      playerPos: pos(30, 64, 0),
      items: [{ name: 'raw_iron', count: 2 }],
      animals: [sheep(11, 10)],
    })
    bot.recipesAll = (id) => (id === ITEMS.shears
      ? [{ requiresTable: false, result: { count: 1 }, delta: [{ id: 501, count: -2 }] }]
      : [])
    bot.registry.itemsByName.iron_ingot = { id: 501 }
    bot.registry.itemsByName.raw_iron = { id: 502 }
    bot._moving = true
    handleChat(bot, tickerFor(bot), 'P', 'bring me wool 1')
    const ctx = bot._tickerCtx
    assert.equal(ctx.bring.phase, 'smelt', 'raw iron opens the iron gap, not the kill hunt')
    const realFurnace = itemMod.deps.driveFurnace
    const realCraft = itemMod.deps.craftItem
    try {
      // The furnace lands the ingots (faithful: the smelt output hits the pack).
      itemMod.deps.driveFurnace = () => {
        bot._items.push({ name: 'iron_ingot', count: 2 })
        return 'done'
      }
      // The shears craft lands the tool (faithful: a made tool hits the pack).
      itemMod.deps.craftItem = () => {
        bot._items.push({ name: 'shears', count: 1 })
        return { done: true, target: 'shears' }
      }
      await drive(bot, ctx, null)
    } finally {
      itemMod.deps.driveFurnace = realFurnace
      itemMod.deps.craftItem = realCraft
    }
    assert.ok(bot.lines.some((l) => /going for wool: sheep \d+ blocks away \(shears\)/.test(l)), `lines: ${bot.lines}`)
    assert.deepEqual(bot.useOnCalls, [11], 'shorn, not killed')
    assert.equal(bot.attackCalls.length, 0, 'no swing on the shear rung')
    assert.equal(bot.entities[11].isValid, true, 'the sheep lives for the next shearing')
    assert.ok(bot.lines.some((l) => l === 'here is 1 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 1]])
  })

  it('an empty find swings through a newly known chest before walking legs', async () => {
    const bot = mockBot({
      playerPos: pos(30, 64, 0),
      chest: [{ name: 'white_wool', count: 2 }],
    })
    handleChat(bot, tickerFor(bot), 'P', 'bring me white wool 2')
    const ctx = bot._tickerCtx
    // No home chest at order time: the hunt opens find-first, chest untried.
    assert.equal(ctx.bring.phase, 'find')
    assert.equal(ctx.bring.chestTried || false, false)
    chestHome(ctx) // the home chest is adopted before the first hunt tick, already stocked
    await bring(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.bring.phase, 'chestfetch', 'empty find diverts to the untried chest')
    await drive(bot, ctx, null)
    assert.ok(bot.lines.some((l) => l === 'checking the home chest for white_wool'), `lines: ${bot.lines}`)
    assert.ok(bot.lines.some((l) => l === 'here are 2 white_wool'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.tossCalls, [[ITEMS.white_wool, null, 2]])
    assert.equal(bot.attackCalls.length, 0, 'no hunt needed: the chest covered it')
  })
})

describe('Baritone keeps sheep alive across shared wool orders and food tasks', () => {
  function fixture(t, items = [], chest = []) {
    const old = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (old === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
    const bot = mockBot({ items, chest, animals: [sheep(11, 5)] })
    bot.entity.position = pos(4, 64, 0)
    bot.equip = async i => { bot.heldItem = i }
    const used = []
    bot.activateEntity = async e => { used.push(e.id) }
    const ctx = { chests: [], peerChests: [], peerChestsAt: Date.now() }
    const o = ctx.bring = bring.toWoolHunt(bot, { kind: 'item', name: 'wool', names: ['white_wool'], want: 2 })
    const tick = async () => { await bring(bot, ctx); await flush() }
    return { bot, ctx, o, tick, used }
  }

  for (const self of [null, 'beds', 'castlefetch']) it('refuses missing shears on ' + (self || 'owner') + ' wool orders', async t => {
    const { bot, ctx, tick, o } = fixture(t)
    o.self = self
    await tick()
    assert.equal(ctx.bring, null)
    assert.match(ctx.bringEnd.reason, /shears/)
    assert.deepEqual(bot.attackCalls, [])
  })

  it('uses shared stock and activateEntity, with unknown bridge colour metadata', async t => {
    const { bot, ctx, o, tick, used } = fixture(t, [], [{ name: 'shears', count: 1 }])
    ctx.peerChests.push({ x: 5, y: 64, z: 1, at: Date.now(), contents: { shears: 1 } })
    for (let n = 0; n < 8 && o.phase !== 'pickup'; n++) await tick()
    assert.equal(bot.calls.opens, 1)
    assert.deepEqual(used, [11])
    assert.equal(o.phase, 'pickup')
    assert.deepEqual(bot.attackCalls, [])
    assert.deepEqual(bot.useOnCalls, [])
  })

  it('shears lost during equip or before the next approach never trigger a swing', async t => {
    const { bot, ctx, tick, o, used } = fixture(t, [{ name: 'shears', count: 1 }])
    o.phase = 'kill'
    o.animal = { id: 11, name: 'sheep' }
    bot.equip = async () => { bot._items.length = 0 }
    await tick()
    assert.equal(ctx.bring, null)
    assert.match(ctx.bringEnd.reason, /shears/)
    assert.deepEqual(used, [])
    assert.deepEqual(bot.attackCalls, [])
    ctx.bring = o
    await tick()
    assert.equal(ctx.bring, null)
    assert.deepEqual(bot.attackCalls, [])
  })

  for (const from of ['pack', 'chest']) it('crafts shears from two iron ingots in the ' + from, async t => {
    const iron = [{ name: 'iron_ingot', count: 2 }]
    const { bot, o, tick, used, ctx } = fixture(t, from === 'pack' ? iron : [], from === 'chest' ? iron : [])
    if (from === 'chest') {
      bot.registry.itemsByName.iron_ingot = { id: 108 }
      ctx.chests.push({ x: 5, y: 64, z: 1, contents: { iron_ingot: 2 } })
    }
    const registry = require('prismarine-registry')('26.1.2')
    bot.registry = registry
    bot.inventory.count = id => bot._items.filter(i => registry.itemsByName[i.name].id === id).reduce((n, i) => n + i.count, 0)
    require('../src/bridge/craft').installCraft(bot)
    const craft = t.mock.method(itemMod.deps, 'craftItem', () => {
      bot._items = [{ name: 'shears', count: 1 }]
      return { done: true }
    })
    for (let n = 0; n < 8 && o.phase !== 'pickup'; n++) await tick()
    assert.equal(bot.calls.opens, from === 'chest' ? 1 : 0)
    assert.equal(craft.mock.callCount(), 1)
    assert.deepEqual(used, [11])
    assert.deepEqual(bot.attackCalls, [])
  })

  it('retries an interrupted shear, then collects without striking the sheep', async t => {
    const { bot, tick, o } = fixture(t, [{ name: 'shears', count: 1 }])
    let tries = 0
    const use = t.mock.fn(async () => { if (++tries === 1) throw new Error('out of reach') })
    bot.activateEntity = use
    for (let n = 0; n < 8 && o.phase !== 'pickup'; n++) await tick()
    assert.equal(o.phase, 'pickup')
    assert.equal(use.mock.callCount(), 2)
    assert.deepEqual(bot.attackCalls, [])
  })

  it('chooses surface wool over a flooded shaft, even after a partial descent', t => {
    const { bot } = fixture(t)
    bot.entities = { 11: sheep(11, 1, 0, 46), 12: sheep(12, 22, 0, 64) }
    bot.blockAt = p => ({ name: p.y === 46 ? 'water' : 'air' })
    const pick = () => bring.findAnimal(bot, null, { prey: ['sheep'], skipSheared: true })?.id
    assert.equal(pick(), 12)
    bot.entity.position = pos(0, 50, 0)
    assert.equal(pick(), 12)
    bot.entity.position = pos(0, 47, 0)
    assert.equal(pick(), 11)
  })

  it('excludes sheep from food, replanning a stale sheep target without attacking', async t => {
    const { bot, o, tick } = fixture(t)
    bot.entities[12] = { ...sheep(12, 8), name: 'cow' }
    assert.equal(bring.findAnimal(bot, null).name, 'cow')
    assert.equal(bring.findAnimal(bot, 'mutton'), null)
    assert.equal(bring.findAnimal(bot, null, { prey: ['sheep', 'cow'] }).name, 'cow')
    o.phase = 'kill'
    o.kind = 'food'
    o.animal = { id: 11, name: 'sheep' }
    await tick()
    assert.equal(o.phase, 'find')
    const replanTarget = t.mock.fn()
    require('../src/behaviours/forage').huntTick(bot, {}, { phase: 'kill', target: { id: 11, name: 'cow' } }, bot.entity.position, true, { replanTarget })
    assert.equal(replanTarget.mock.callCount(), 1)
    assert.deepEqual(bot.attackCalls, [])
  })
})
