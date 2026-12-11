'use strict'

// idkcraft-h0lo.67: `build lighthouse [h]` is a castle project with a
// lighthouse blueprint version; the castle executor builds it to completion.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const bp = require('../src/castle')
const castle = require('../src/behaviours/castle')
const { createTicker, handleChat } = require('../src/index')

const SITE = { x: 100, y: 64, z: 200 }
const EMPTY = new Set(['air', 'torch', 'wall_torch'])
const NAME = { stone: 'cobblestone', planks: 'oak_planks', door: 'oak_door', torch: 'torch', stairs: 'oak_stairs', fence: 'oak_fence' }

function makeWorld(planAt) {
  const cells = new Map()
  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
  return {
    set(x, y, z, name) { cells.set(key(x, y, z), name) },
    get(x, y, z) { return this.blockAt({ x, y, z }).name },
    blockAt(p) {
      const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z)
      const k = key(fx, fy, fz)
      const name = cells.has(k) ? cells.get(k) : (fy <= 63 ? 'dirt' : 'air')
      const b = { name, boundingBox: EMPTY.has(name) ? 'empty' : 'block', position: { x: fx, y: fy, z: fz } }
      const c = planAt && planAt.get(k)
      // The placer faces each stair as planned (castle-behaviour's mock does the same).
      if (c && c.kind === 'stairs' && c.face && name.endsWith('_stairs')) b.getProperties = () => ({ facing: bp.faceName(c.face), half: 'bottom' })
      return b
    },
  }
}

function mockBot(world, extra = []) {
  const calls = { places: [] }
  const items = [...extra, ...Object.values(NAME)].map((name) => ({ name, count: 64 }))
  const bot = {
    calls,
    chats: [],
    entity: { position: { x: SITE.x - 3, y: 64, z: SITE.z - 3 } },
    world: { getBlock: () => null },
    players: {},
    held: null,
    inventory: { items: () => items },
    blockAt: (p) => world.blockAt(p),
    pathfinder: {
      movements: { exclusionAreasBreak: [], exclusionAreasPlace: [] },
      isMoving: () => false,
      setGoal: (g) => {
        if (g && g.pos) bot.entity.position = { x: g.pos.x + 0.5, y: g.pos.y + 2, z: g.pos.z + 0.5 }
        else if (g && g.constructor.name === 'GoalBlock') bot.entity.position = { x: g.x + 0.5, y: g.y, z: g.z + 0.5 }
        else if (g && typeof g.x === 'number') bot.entity.position = { x: g.x + 2.5, y: g.y, z: g.z + 0.5 }
      },
    },
    equip: async (item) => { bot.held = item.name },
    dig: async (b) => { world.set(b.position.x, b.position.y, b.position.z, 'air') },
    placeBlock: async (ref, face) => {
      const p = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      calls.places.push(p)
      world.set(p.x, p.y, p.z, bot.held)
    },
    chat: (m) => bot.chats.push(String(m)),
  }
  return bot
}

const settle = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

describe('h0lo.67 lighthouse blueprint', () => {
  it('every height 24..96 lays a supported plan with the beacon at h', () => {
    for (let h = bp.LIGHTHOUSE_MIN; h <= bp.LIGHTHOUSE_MAX; h++) {
      const b = bp.blueprintOf(bp.lighthouseVersion(h))
      assert.equal(b.version, bp.lighthouseVersion(h))
      const top = b.PLAN.filter((c) => bp.isPlaceTarget(c.kind)).reduce((m, c) => (c.dy > m.dy ? c : m))
      assert.deepEqual([top.kind, top.dy], ['torch', h])
      assert.ok(bp.siteTop(b.version) > h)
      assert.equal(b.PLAN.filter((c) => c.kind === 'door').length, 1)
      assert.ok(b.DECOR.every((c) => c.kind === 'pane'))
      assert.ok(b.DECOR.length >= 12, 'lantern-room glass')
    }
    assert.equal(bp.nounOf(bp.lighthouseVersion(48)), 'lighthouse')
    assert.equal(bp.nounOf(3), 'castle')
    assert.equal(bp.isLighthouse(bp.scaledVersion(3, 50)), false)
  })

  it('the shell is striped stone/planks in 4-high bands', () => {
    const b = bp.blueprintOf(bp.lighthouseVersion(24))
    const at = (dy) => b.PLAN.find((c) => c.dx === 8 && c.dz === 5 && c.dy === dy)
    assert.equal(at(1).kind, 'stone')
    assert.equal(at(5).kind, 'planks')
    assert.equal(at(9).kind, 'stone')
  })

  it('the balcony has a walk inside its railing and doorways from the lantern room', () => {
    const b = bp.blueprintOf(bp.lighthouseVersion(24))
    const S = 24 - 9
    const kind = (x, y, z) => (b.PLAN.find((c) => c.dx === x && c.dy === y && c.dz === z) || {}).kind
    assert.equal(kind(9, S, 5), 'planks')
    assert.equal(kind(9, S + 1, 5), undefined, 'walk')
    assert.equal(kind(10, S + 1, 5), 'fence')
    assert.equal(kind(8, S + 1, 5), 'air', 'doorway')
    assert.ok(!b.DECOR.some((c) => c.dx === 8 && c.dy === S + 1 && c.dz === 5), 'no glass in the doorway')
  })

  it('a site whose top would pass the build limit is refused', () => {
    const v = bp.lighthouseVersion(96)
    const r = castle.siteEval({}, { x: 0, y: 260, z: 0 }, 0, v, { scan: () => ({ top: 259 }) })
    assert.match(r.bad, /build limit/)
    assert.equal(castle.siteEval({}, { x: 0, y: 64, z: 0 }, 0, v, { scan: () => ({ top: 63 }) }).bad, null)
  })
})

describe('h0lo.67 lighthouse chat', () => {
  function order(msg) {
    const bot = {
      username: 'IdkBot', chats: [], chat(m) { this.chats.push(String(m)) },
      entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      inventory: { items: () => [] },
      time: { timeOfDay: 6000, day: 1 },
      players: { Steve: { username: 'Steve', entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: Math.PI } } },
      blockAt: (p) => { const name = Math.floor(p.y) <= 63 ? 'dirt' : 'air'; return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' } },
      pathfinder: { isMoving: () => false, setGoal() {}, stop() {}, goal: null, movements: null, setMovements() {} },
      clearControlStates() {}, on() {}, once() {},
    }
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    handleChat(bot, ticker, 'Steve', msg)
    return { bot, ticker }
  }

  it('build lighthouse defaults to 48; lighthouse forget drops it', () => {
    const { bot, ticker } = order('build lighthouse')
    const st = bot._tickerCtx.castle
    assert.ok(st, bot.chats.join('|'))
    assert.equal(st.blueprintVersion, bp.lighthouseVersion(48))
    assert.match(bot.chats[0], /^lighthouse at /)
    handleChat(bot, ticker, 'Steve', 'lighthouse')
    assert.match(bot.chats[bot.chats.length - 1], /^lighthouse at .*%/)
    handleChat(bot, ticker, 'Steve', 'lighthouse forget')
    assert.equal(bot._tickerCtx.castle, null)
    assert.deepEqual(bot.chats.filter((m) => /\bcastle\b/.test(m)), [], 'a lighthouse order never says castle')
    // the fleet/search/prep lines all go through say()
    assert.equal(bp.say(bp.lighthouseVersion(48), 'joining fleet castle at 1 2 3'), 'joining fleet lighthouse at 1 2 3')
    assert.equal(bp.say(bp.lighthouseVersion(48), 'preparing the castle site: 1 logs'), 'preparing the lighthouse site: 1 logs')
    assert.equal(bp.say(3, 'joining fleet castle at 1 2 3'), 'joining fleet castle at 1 2 3')
  })

  it('a height outside 24..96 is refused', () => {
    const { bot } = order('build lighthouse 200')
    assert.ok(!bot._tickerCtx.castle)
    assert.match(bot.chats[0], /lighthouse height is 24\.\.96/)
  })
})

describe('h0lo.67 lighthouse build', () => {
  it('builds a 24-high lighthouse to completion', async () => {
    const v = bp.lighthouseVersion(24)
    const world = makeWorld(bp.absPlan(SITE, 0, v).at)
    const bot = mockBot(world)
    const ctx = { castle: { site: SITE, rot: 0, blueprintVersion: v } }
    const places = bp.absPlan(SITE, 0, v).cells.filter((c) => bp.isPlaceTarget(c.kind))
    for (let i = 0; i < places.length * 3 + 40 && ctx.stepStatus !== 'done'; i++) {
      castle(bot, ctx)
      await settle()
    }
    const missing = places.filter((c) => !bp.matches(c.kind, world.get(c.x, c.y, c.z)))
    assert.deepEqual(missing.slice(0, 5), [], `${missing.length} missing`)
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(bot.chats.includes(`lighthouse done at ${SITE.x} ${SITE.y} ${SITE.z}`), bot.chats.join('|'))
  })

  it('h0lo.74: white/red stripes when held', async () => {
    const v = bp.lighthouseVersion(24)
    const world = makeWorld(bp.absPlan(SITE, 0, v).at)
    const bot = mockBot(world, ['diorite', 'mangrove_planks'])
    const handed = []
    const ctx = { castle: { site: SITE, rot: 0, blueprintVersion: v }, castleShelf: { site: { x: 0, y: 64, z: 0 } }, ordersTicker: { setCastle: (s) => handed.push(s) } }
    const cells = bp.absPlan(SITE, 0, v).cells
    for (let i = 0; i < cells.length * 3 + 40 && ctx.stepStatus !== 'done'; i++) {
      castle(bot, ctx)
      await settle()
    }
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(handed, [null], 'a finished lighthouse hands the slot back once')
    assert.deepEqual(bot.chats.filter((m) => /\bcastle\b/.test(m)), [], 'a lighthouse build never says castle')
    const shell = (kind) => cells.filter((c) => c.kind === kind && c.dy > 0 && c.dy < 8).map((c) => world.get(c.x, c.y, c.z))
    assert.ok(shell('stone').every((n) => n === 'diorite'), shell('stone').join(','))
    assert.ok(shell('planks').every((n) => n === 'mangrove_planks'), shell('planks').join(','))
  })
})

describe('h0lo.74 lighthouse next to a castle', () => {
  it('shelves a complete castle untouched and brings it back on lighthouse forget', () => {
    const bot = {
      username: 'IdkBot', chats: [], chat(m) { this.chats.push(String(m)) },
      entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      inventory: { items: () => [] },
      time: { timeOfDay: 6000, day: 1 },
      players: { Steve: { username: 'Steve', entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: Math.PI } } },
      blockAt: (p) => { const name = Math.floor(p.y) <= 63 ? 'dirt' : 'air'; return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' } },
      pathfinder: { isMoving: () => false, setGoal() {}, stop() {}, goal: null, movements: null, setMovements() {} },
      clearControlStates() {}, on() {}, once() {},
    }
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    const home = { site: { x: 500, y: 64, z: 500 }, rot: 0, blueprintVersion: 3, phase: 'complete', blocked: {}, parked: false, residence: true }
    const snap = JSON.stringify(home)
    bot._tickerCtx.castle = home
    handleChat(bot, ticker, 'Steve', 'build lighthouse 24')
    const ctx = bot._tickerCtx
    assert.equal(ctx.castle.blueprintVersion, bp.lighthouseVersion(24), bot.chats.join('|'))
    assert.equal(ctx.castleShelf, home)
    handleChat(bot, ticker, 'Steve', 'build lighthouse 30')
    assert.match(bot.chats[bot.chats.length - 1], /already have a lighthouse/)
    handleChat(bot, ticker, 'Steve', 'lighthouse forget')
    assert.equal(ctx.castle, home)
    assert.equal(ctx.castleShelf, null)
    assert.equal(JSON.stringify(home), snap)
    assert.match(bot.chats[bot.chats.length - 1], /back to my castle/)
    handleChat(bot, ticker, 'Steve', 'lighthouse forget')
    assert.equal(ctx.castle, home, 'a repeated lighthouse forget never drops the castle')
    assert.match(bot.chats[bot.chats.length - 1], /no lighthouse/)
  })
})
