'use strict'

// idkcraft-h0lo.67: `build lighthouse [h]` is a castle project with a
// lighthouse blueprint version; the castle executor builds it to completion.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const bp = require('../src/castle')
const castle = require('../src/behaviours/castle')
const fetch = require('../src/behaviours/castlefetch')
const tidy = require('../src/behaviours/tidy')
const body = require('../src/body')
const litter = require('../src/litter')
const reach = require('../src/reach')
const { movementsToSettings } = require('../src/bridge')
const { createTicker, handleChat } = require('../src/index')
const { activityChat } = require('../src/goal')
const { statusLines } = require('../src/orders')

const SITE = { x: 100, y: 64, z: 200 }
const EMPTY = new Set(['air', 'torch', 'wall_torch'])
const NAME = { stone: 'cobblestone', planks: 'oak_planks', door: 'oak_door', torch: 'torch', stairs: 'oak_stairs', fence: 'oak_fence' }
const fallbackName = (kind) => NAME[bp.LIGHTHOUSE_MATERIALS[kind]?.fallback || kind]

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
      assert.equal(Object.hasOwn(bp.BLUEPRINTS, b.version), false, 'keep the global castle break list independent of loaded lighthouse versions')
      const top = b.PLAN.filter((c) => bp.isPlaceTarget(c.kind)).reduce((m, c) => (c.dy > m.dy ? c : m))
      assert.deepEqual([top.kind, top.dy], ['lamp', h])
      assert.ok(bp.siteTop(b.version) > h)
      assert.equal(b.PLAN.filter((c) => c.kind === 'door').length, 1)
      assert.ok(b.DECOR.every((c) => c.kind === 'pane'))
      assert.ok(b.DECOR.length >= 12, 'lantern-room glass')
    }
    assert.equal(bp.nounOf(bp.lighthouseVersion(48)), 'lighthouse')
    assert.equal(bp.nounOf(3), 'castle')
    assert.equal(bp.isLighthouse(bp.scaledVersion(3, 50)), false)
  })

  it('the shell has dedicated white and red materials in 4-high bands', () => {
    const b = bp.blueprintOf(bp.lighthouseVersion(24))
    const at = (dy) => b.PLAN.find((c) => c.dx === 8 && c.dz === 5 && c.dy === dy)
    assert.equal(at(1).kind, 'white_stripe')
    assert.equal(at(5).kind, 'red_stripe')
    assert.equal(at(9).kind, 'white_stripe')
    for (const kind of Object.keys(bp.LIGHTHOUSE_MATERIALS)) {
      assert.ok(bp.matches(kind, fallbackName(kind)))
      assert.ok(!bp.blueprintOf(3).PLAN.some((c) => c.kind === kind))
    }
    assert.equal(bp.matches('torch', 'lantern'), false)
    assert.equal(bp.matches('stone', 'quartz_block'), false)
    assert.equal(bp.matches('planks', 'red_terracotta'), false)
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
    handleChat(bot, ticker, 'Steve', 'go castle')
    assert.equal(bot.chats[bot.chats.length - 1], 'going to lighthouse')
    handleChat(bot, ticker, 'Steve', 'lighthouse forget')
    assert.equal(bot._tickerCtx.castle, null)
    assert.deepEqual(bot.chats.filter((m) => /\bcastle\b/.test(m)), [], 'a lighthouse order never says castle')
    // the fleet/search/prep lines all go through say()
    assert.equal(bp.say(bp.lighthouseVersion(48), 'joining fleet castle at 1 2 3'), 'joining fleet lighthouse at 1 2 3')
    assert.equal(bp.say(bp.lighthouseVersion(48), 'preparing the castle site: 1 logs'), 'preparing the lighthouse site: 1 logs')
    assert.equal(bp.say(3, 'joining fleet castle at 1 2 3'), 'joining fleet castle at 1 2 3')
  })

  // EventRegistrationTest covers duplicate registration upstream of this adapter.
  it('V2 chat replies once per forwarded lighthouse order, including a deliberate repeat', () => {
    const { BaritoneBot } = require('../src/bridge')
    const bridge = new (require('node:events').EventEmitter)()
    const { bot, ticker } = order('build lighthouse')
    const username = Object.keys(bot.players)[0]
    bridge.on('chat', (from, text) => handleChat(bot, ticker, from, text))
    function send(message) {
      bot.chats.length = 0
      BaritoneBot.prototype._holdChat.call(bridge, { username, message })
      assert.equal(bot.chats.length, 1)
      return bot.chats[0]
    }
    assert.match(send('lighthouse forget'), /forgotten/)
    assert.equal(bot._tickerCtx.castle, null)
    assert.match(send('build lighthouse 42'), /^lighthouse at /)
    const project = bot._tickerCtx.castle
    assert.equal(project.blueprintVersion, bp.lighthouseVersion(42))
    assert.match(send('build lighthouse 42'), /already have a lighthouse/)
    assert.equal(bot._tickerCtx.castle, project)
  })

  it('a height outside 24..96 is refused', () => {
    const { bot } = order('build lighthouse 200')
    assert.ok(!bot._tickerCtx.castle)
    assert.match(bot.chats[0], /lighthouse height is 24\.\.96/)
  })

  it('uses the lighthouse name and readable material labels in activity and status', () => {
    const world = makeWorld()
    const bot = mockBot(world)
    const ctx = { work: true, step: 'castlefetch', castleFetch: { kind: 'red_stripe' },
      castle: { site: SITE, blueprintVersion: bp.lighthouseVersion(24) } }
    activityChat(bot, ctx, 'fetching castle material')
    assert.deepEqual(bot.chats, ['now fetching lighthouse material'])
    const status = statusLines(bot, ctx)
    assert.equal(status[0], 'Fetching lighthouse material')
    assert.ok(status.some((line) => /Short on red stripe/.test(line)), status.join('|'))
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
    for (const c of places.filter((o) => bp.LIGHTHOUSE_MATERIALS[o.kind])) assert.equal(world.get(c.x, c.y, c.z), fallbackName(c.kind))
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(bot.chats.includes(`lighthouse done at ${SITE.x} ${SITE.y} ${SITE.z}`), bot.chats.join('|'))
  })

  it('lays dyed stripes and a beacon lamp when held', async () => {
    const v = bp.lighthouseVersion(24)
    const world = makeWorld(bp.absPlan(SITE, 0, v).at)
    const bot = mockBot(world, ['quartz_block', 'red_terracotta', 'sea_lantern'])
    const ctx = { castle: { site: SITE, rot: 0, blueprintVersion: v }, castleShelf: { site: { x: 0, y: 64, z: 0 } } }
    const cells = bp.absPlan(SITE, 0, v).cells
    for (let i = 0; i < cells.length * 3 + 40 && ctx.stepStatus !== 'done'; i++) {
      castle(bot, ctx)
      await settle()
    }
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.castleHandBack, true, 'a finished lighthouse asks for the hand-back')
    assert.deepEqual(bot.chats.filter((m) => /\bcastle\b/.test(m)), [], 'a lighthouse build never says castle')
    const shell = (kind) => cells.filter((c) => c.kind === kind && c.dy > 0 && c.dy < 8).map((c) => world.get(c.x, c.y, c.z))
    assert.ok(shell('white_stripe').every((n) => n === 'quartz_block'))
    assert.ok(shell('red_stripe').every((n) => n === 'red_terracotta'))
    const lamp = cells.find((c) => c.kind === 'lamp')
    assert.equal(world.get(lamp.x, lamp.y, lamp.z), 'sea_lantern')
  })

  it('fetches a lamp through the material resolver when the recipe is funded', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const v = bp.lighthouseVersion(24)
    const { at, cells } = bp.absPlan(SITE, 0, v)
    const world = makeWorld(at)
    for (const c of cells) {
      if (c.kind !== 'lamp' && bp.isPlaceTarget(c.kind)) world.set(c.x, c.y, c.z, fallbackName(c.kind))
      if (c.kind === 'door') world.set(c.x, c.y - 1, c.z, 'oak_planks')
    }
    const bot = mockBot(world)
    bot.registry = require('minecraft-data')('26.1.2')
    const lamp = bot.registry.itemsByName.glowstone.id
    const dust = bot.registry.itemsByName.glowstone_dust.id
    const pack = [{ name: 'glowstone_dust', count: 4 }]
    bot.inventory.items = () => pack
    bot.recipesAll = (id) => id === lamp ? [{ result: { id: lamp, count: 1 }, delta: [{ id: dust, count: -4 }] }] : []
    bot.craft = async (recipe, count) => {
      assert.equal(recipe.result.id, lamp)
      assert.equal(count, 1)
      pack.splice(0, 1, { name: 'glowstone', count: 1 })
    }
    const ctx = { step: 'castlefetch', stepStatus: 'running', castle: { site: SITE, rot: 0, blueprintVersion: v, phase: 'body' } }
    assert.equal(fetch.demand(bot, ctx).kind, 'lamp')
    for (let i = 0; i < 8 && ctx.stepStatus === 'running'; i++) {
      fetch(bot, ctx)
      await settle()
      t.mock.timers.tick(1000)
      await settle()
    }
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(pack, [{ name: 'glowstone', count: 1 }])
    assert.deepEqual(bot.chats, [])
  })

  it('lets the v2 builder lay fireproof stripes near lava and holds wool', () => {
    const v = bp.lighthouseVersion(24)
    const { at, cells } = bp.absPlan(SITE, 0, v)
    const stripe = cells.find((c) => c.kind === 'white_stripe')
    const world = makeWorld(at)
    for (const c of cells) {
      if (c !== stripe && bp.isPlaceTarget(c.kind)) world.set(c.x, c.y, c.z, fallbackName(c.kind))
    }
    world.set(stripe.x, stripe.y, stripe.z - 1, 'lava')
    const st = { site: SITE, rot: 0, blueprintVersion: v, phase: 'body' }
    const ctx = { castle: st }
    const quartz = castle.castleBuilderCells(mockBot(world, ['quartz_block']), ctx, st)
    assert.equal(quartz?.cells.find((c) => c.idx === stripe.idx)?.block, 'quartz_block')
    const distant = cells.find((c) => c.kind === stripe.kind && c.y === stripe.y && Math.abs(c.x - stripe.x) > 3)
    world.set(distant.x, distant.y, distant.z, 'air')
    const woolBot = mockBot(world)
    woolBot.inventory.items = () => [{ name: 'white_wool', count: 1 }]
    const wool = castle.castleBuilderCells(woolBot, ctx, st)
    assert.ok(!wool?.cells.some((c) => c.idx === stripe.idx))
    assert.equal(wool?.cells.find((c) => c.idx === distant.idx)?.block, 'white_wool')
  })

  it('v2 opens scaffold access to the beacon and tidies the ledger top-down', async (t) => {
    const priorBody = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => {
      if (priorBody === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = priorBody
    })
    const v = bp.lighthouseVersion(24)
    const { at, cells } = bp.absPlan(SITE, 0, v)
    const lamp = cells.find((c) => c.kind === 'lamp')
    const world = makeWorld(at)
    for (const c of cells) {
      if (c !== lamp && bp.isPlaceTarget(c.kind)) world.set(c.x, c.y, c.z, fallbackName(c.kind))
      if (c.kind === 'door') world.set(c.x, c.y - 1, c.z, 'oak_planks')
    }
    const bot = mockBot(world, ['dirt', 'glowstone'])
    const ctx = { step: 'castle', castle: { site: SITE, rot: 0, blueprintVersion: v, phase: 'body' } }
    const x = lamp.x + 4
    const z = lamp.z + 1
    const base = lamp.y - 8
    bot.entity.position = new Vec3(x + 0.5, base, z + 0.5)
    bot.entity.onGround = true
    const settings = () => movementsToSettings(bot.pathfinder.movements, bot.registry)
    bot.pathfinder.setGoal = (g) => { bot.pathfinder.goal = g }
    body.claimBody(bot, ctx, 'work')
    assert.equal(settings().allowInventory, 'false')
    for (let i = 0; i < 10 && !reach.live(ctx); i++) {
      castle(bot, ctx)
      await settle(1)
    }
    assert.deepEqual([ctx.reachBuild?.how, ctx.reachBuild?.y], ['baritone', lamp.y])
    body.claimBody(bot, ctx, 'work')
    assert.equal(settings().allowPlace, 'true')
    assert.equal(settings().allowInventory, 'true')

    // Supply the synced Baritone path's observed block updates, with the
    // body standing on the balcony as it begins its off-plan pillar.
    const set = (p, name, now) => {
      const old = world.blockAt(p)
      world.set(p.x, p.y, p.z, name)
      litter.onBlockUpdate(bot, ctx, old, world.blockAt(p), now)
    }
    for (let y = base; y <= lamp.y - 2; y++) {
      bot.entity.position = new Vec3(x + 0.5, y + 1, z + 0.5)
      set(new Vec3(x, y, z), 'dirt', Date.now())
    }
    const levels = ctx.litter.map((e) => e.y)
    assert.equal(levels.length, 7)
    assert.ok(ctx.litter.every((e) => e.reason === 'lighthouse-access' && bp.inFootprint(ctx.castle, e)))
    for (let i = 0; i < 5 && world.get(lamp.x, lamp.y, lamp.z) === 'air'; i++) {
      castle(bot, ctx)
      await settle()
    }
    assert.equal(world.get(lamp.x, lamp.y, lamp.z), 'glowstone')
    assert.equal(ctx.reachBuild, null)
    assert.equal(ctx.reachSummary.by.baritone.ok, 1)

    ctx.step = 'tidy'
    for (const e of ctx.litter) e.t -= litter.OLD_MS
    const dug = []
    bot.dig = async (b) => {
      const p = b.position
      dug.push(p.y)
      set(p, 'air')
      bot.entity.position = new Vec3(x + 0.5, p.y, z + 0.5)
    }
    for (let i = 0; i < levels.length + 1; i++) {
      tidy(bot, ctx)
      await settle()
    }
    assert.deepEqual(dug, levels.reverse())
    assert.deepEqual(ctx.litter, [])
    assert.equal(world.get(lamp.x, lamp.y, lamp.z), 'glowstone')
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

it('opens visible spiral headroom during a high fleet build and rechecks after equip', async t => {
  const v = bp.lighthouseVersion(92)
  const { at, cells } = bp.absPlan(SITE, 2, v)
  const world = makeWorld(at)
  const bot = mockBot(world)
  const st = { fleetProject: 20, site: SITE, blueprintVersion: v, rot: 2, phase: 'body', blocked: {} }
  const ctx = { step: 'castle', work: true, castle: st }
  const stair = cells.find(c => c.kind === 'stairs' && c.y === 80)
  const { x, y, z } = stair
  const p = new Vec3(x, y + 2, z)
  bot.entity.position = p.offset(2.5, -1, 0.5)
  bot.world.raycast = () => ({ position: p })
  world.set(x, y, z, 'oak_stairs')
  const select = () => castle.spiralObstruction(bot, ctx, st, { y: 116 }, Date.now())
  for (const name of ['chest', 'oak_planks', 'water', 'oak_wall_sign']) {
    world.set(x, y + 2, z, name)
    assert.equal(select(), null)
  }
  world.set(x, y + 2, z, 'diorite')
  const c = select()
  assert.ok(c)
  assert.equal(c.kind, 'air')
  assert.equal(c.y, y + 2)
  assert.equal(castle.spiralObstruction(bot, ctx, st, { y: 82 }, Date.now()), null)
  world.set(x, y + 3, z, 'chest')
  assert.equal(select(), null)
  world.set(x, y + 3, z, 'air')
  bot.world.raycast = () => null
  assert.equal(select(), null)
  bot.world.raycast = () => ({ position: p })
  t.mock.method(require('../src/fleet-castle'), 'isCurrent', () => true)
  let attempts = 0
  bot.dig = async (b, _, face, canDig) => {
    attempts++
    assert.ok(canDig())
    world.set(x, y, z, 'air')
    assert.equal(canDig(), false)
    world.set(x, y, z, 'oak_stairs')
    bot.entity.position = p.offset(0.5, 1, 0.5)
    assert.equal(canDig(), false)
  }
  castle.digCell(bot, ctx, st, c, Date.now())
  await settle()
  assert.equal(attempts, 1)
})

it('accepts installed lighthouse windows during crew handoff without clearing other obstructions', () => {
  const site = { x: 226, y: 67, z: 76 }
  const version = bp.lighthouseVersion(60)
  const bot = { blockAt: () => ({ name: 'glass_pane' }) }
  for (const rot of [0, 1, 2, 3]) {
    const { cells, at } = bp.absPlan(site, rot, version)
    const windows = bp.decorPlan(site, rot, version).cells.filter(c => c.kind === 'pane')
    assert.equal(windows.length, 52)
    for (const p of windows) {
      const c = at.get([p.x, p.y, p.z].join(','))
      assert.equal(c.kind, 'air')
      assert.equal(castle.done(bot, c), true)
      assert.equal(castle.done({ blockAt: () => ({ name: 'dirt' }) }, c), false)
      assert.equal(castle.done({ blockAt: () => null }, c), false)
    }
    assert.equal(cells.filter(c => c.kind === 'air' && castle.done(bot, c)).length, windows.length)
  }
})
