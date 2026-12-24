'use strict'

// idkcraft-g0z.62: the owner bot walks back to its complete castle once the
// last visit is CASTLE_TIDY_MS old ('tidy' word), the real words win on a
// loaded site, and the visit stamp persists.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const blueprint = require('../src/castle')
const castleMod = require('../src/behaviours/castle')
const goal = require('../src/goal')
const memory = require('../src/memory')
const { createTicker, handleChat } = require('../src/index')

const SITE = { x: 100, y: 64, z: 200 }
const NAME = { stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', fence: 'oak_fence', door: 'oak_door', torch: 'torch', chest: 'chest' }
const H = 3600000

function pos(x, y, z) {
  const p = { x, y, z, distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z), clone: () => pos(x, y, z), floored: () => pos(Math.floor(x), Math.floor(y), Math.floor(z)) }
  return p
}
function completeSet() {
  const set = new Map()
  for (const c of blueprint.absPlan(SITE, 0, 2).cells) {
    if (blueprint.isPlaceTarget(c.kind)) set.set(`${c.x},${c.y},${c.z}`, NAME[c.kind])
    else if (c.kind === 'dig') set.set(`${c.x},${c.y},${c.z}`, 'air')
  }
  return set
}
// loaded=false: every blockAt is null (chunks unloaded).
// Mirrors only what castle.js menuFact/castleGo and chat.js read, per the
// installed contracts: mineflayer 4.39 docs/api.md — bot.entity.position (Vec3),
// inventory.items() -> Item[], time.timeOfDay/day, chat(message);
// blockAt(point) -> Block | null when the chunk is not loaded (prismarine-block:
// name, integer position, boundingBox 'block'|'empty'). mineflayer-pathfinder
// readme: setGoal(goal), isMoving(), stop(), setMovements(movements); the
// tests never move the bot, so isMoving is always false.
function makeBot({ set = completeSet(), loaded = true, at = pos(SITE.x - 4, 64, SITE.z - 4), items = [] } = {}) {
  return {
    username: 'IdkBot',
    chats: [],
    chat(m) { this.chats.push(String(m)) },
    entity: { position: at },
    inventory: { items: () => items },
    time: { timeOfDay: 6000, day: 1 },
    spawnPoint: pos(0, 64, 0),
    players: {},
    blockAt: (p) => {
      if (!loaded) return null
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      const name = set.has(k) ? set.get(k) : (Math.floor(p.y) <= 63 ? 'dirt' : 'air')
      return { name, position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    pathfinder: { isMoving: () => false, setGoal() {}, stop() {}, goal: null, movements: null, setMovements() {} },
    clearControlStates() {},
    on() {},
    once() {},
  }
}
function castleState(extra) {
  return { site: { ...SITE }, rot: 0, blueprintVersion: 2, phase: 'complete', blocked: {}, parked: false, ...extra }
}
const FAR = () => pos(SITE.x - 230, 64, SITE.z)

describe('castle tidy (g0z.62)', () => {
  it("menuFact: unloaded + visit 2 h old -> 'tidy'; 10 min old -> 'done'; never visited -> 'tidy'", () => {
    const now = Date.now()
    const bot = makeBot({ loaded: false, at: FAR() })
    assert.equal(castleMod.menuFact(bot, { castle: castleState({ visitedAt: now - 2 * H }) }, now), 'tidy')
    assert.equal(castleMod.menuFact(bot, { castle: castleState({ visitedAt: now - 600000 }) }, now), 'done')
    assert.equal(castleMod.menuFact(bot, { castle: castleState() }, now), 'tidy')
    // Parked or unfinished castles never tidy.
    assert.equal(castleMod.menuFact(bot, { castle: castleState({ parked: true }) }, now), 'parked')
    assert.equal(castleMod.tidyDue(castleState({ phase: 'body' }), now), false)
  })

  it('CASTLE_TIDY_MS=0 turns the trip off', () => {
    const saved = process.env.CASTLE_TIDY_MS
    process.env.CASTLE_TIDY_MS = '0'
    try {
      assert.equal(castleMod.menuFact(makeBot({ loaded: false, at: FAR() }), { castle: castleState() }), 'done')
    } finally {
      if (saved === undefined) delete process.env.CASTLE_TIDY_MS
      else process.env.CASTLE_TIDY_MS = saved
    }
  })

  it("loaded site: the real words win ('clear'/'holes' kinds), and the visit stamp refreshes near the castle", () => {
    const now = Date.now()
    const set = completeSet()
    const fence = blueprint.absPlan(SITE, 0, 2).cells.filter((c) => c.kind === 'fence').slice(0, 3)
    for (const c of fence) set.set(`${c.x},${c.y},${c.z}`, 'air')
    const st = castleState({ visitedAt: now - 2 * H })
    const w = castleMod.menuFact(makeBot({ set }), { castle: st }, now)
    assert.match(w, /^fence-/)
    assert.equal(st.visitedAt, now)
    // Intact walls: the real (decor) word, never 'tidy', and the stamp is
    // fresh, so the far word reads 'done' once the bot leaves.
    const st2 = castleState({ visitedAt: now - 2 * H })
    assert.notEqual(castleMod.menuFact(makeBot(), { castle: st2 }, now), 'tidy')
    assert.equal(st2.visitedAt, now)
    assert.equal(castleMod.menuFact(makeBot({ loaded: false, at: FAR() }), { castle: st2 }, now + 60000), 'done')
    // Loaded but past the visit radius: no stamp (the walk is not over).
    const st3 = castleState({ visitedAt: now - 2 * H })
    castleMod.menuFact(makeBot({ at: pos(SITE.x - 90, 64, SITE.z) }), { castle: st3 }, now)
    assert.equal(st3.visitedAt, now - 2 * H)
  })

  it("castleGo('tidy') day true, night false; castlefetch never reads it as a kind", () => {
    const ctx = { castle: castleState() }
    assert.equal(goal.MENU.castle.feasible({ castle: 'tidy', time: 'day', health: 20 }, makeBot(), ctx), true)
    assert.equal(goal.MENU.castle.feasible({ castle: 'tidy', time: 'night', health: 20 }, makeBot(), ctx), false)
    assert.equal(goal.MENU.castlefetch.feasible({ castle: 'tidy', time: 'day', health: 20, pickaxe: 1 }, makeBot(), ctx), false)
  })

  it('a due tidy displaces the bot from its complete castle by day only', () => {
    const now = Date.now()
    const bot = makeBot({ loaded: false, at: FAR() })
    assert.equal(goal.displacedFromCastle(bot, { castle: castleState({ visitedAt: now - 2 * H }) }), true)
    assert.equal(goal.displacedFromCastle(bot, { castle: castleState({ visitedAt: now - 600000 }) }), false)
    const ctx = { castle: castleState() }
    assert.equal(goal.MENU.gocastle.feasible({ castle: 'tidy', time: 'day', health: 20 }, bot, ctx), true)
    assert.equal(goal.MENU.gocastle.feasible({ castle: 'tidy', time: 'dusk', health: 20 }, bot, ctx), false)
  })

  it('fqkn: an owed repair is not displacement — gocastle (and the siteFar force) never pre-empts the home fetch', () => {
    const now = Date.now()
    const bot = makeBot({ loaded: false, at: FAR() })
    // h0lo.85: the home fetch has a target (the home chest)
    const ctx = { castle: castleState({ visitedAt: now - 2 * H }), castleWord: { kind: 'torch', left: 3, repair: true }, home: { chest: pos(SITE.x - 90, 64, SITE.z) } }
    const facts = { castle: 'torch-none', time: 'day', health: 20, pickaxe: 1 }
    assert.equal(goal.MENU.castlefetch.feasible(facts, bot, ctx), true)
    assert.equal(goal.MENU.gocastle.feasible(facts, bot, ctx), false)
    ctx.castleWord = null // the fetch failed: the latch drops, the tidy walk follows
    assert.equal(goal.MENU.gocastle.feasible({ ...facts, castle: 'tidy' }, bot, ctx), true)
  })

  it('fqkn: a repair fetch that failed at the castle gets its home try — the 5-min hold releases once the bot moved off', () => {
    const fetch = require('../src/behaviours/castlefetch')
    const now = Date.now()
    const failPos = { x: SITE.x + 10, y: 64, z: SITE.z + 10 }
    const mk = () => ({
      castle: castleState({ visitedAt: now }),
      castleWord: { kind: 'torch', left: 3, repair: true },
      stepFail: { castlefetch: { status: 'failed:castlefetch-no-torch', at: now, pos: failPos } },
      acquireHeld: { torch: now }, // acquire rested: only the home rung can lift the hold
    })
    const home = makeBot({ loaded: false, at: FAR() })
    const d = fetch.demand(home, mk())
    assert.ok(d && d.kind === 'torch' && d.short > 0, JSON.stringify(d))
    const there = makeBot({ loaded: false, at: pos(failPos.x + 5, 64, failPos.z) })
    assert.equal(fetch.demand(there, mk()), null, 'still at the fail spot: the hold stands')
    const yard = makeBot({ loaded: false, at: pos(failPos.x + 40, 64, failPos.z) })
    assert.equal(fetch.demand(yard, mk()), null, 'revmux 01: 40 off the fail spot but still on site — no home rung there, the hold stands')
    const homed = () => Object.assign(mk(), { home: { site: { x: SITE.x - 230, y: 64, z: SITE.z } } })
    const road = makeBot({ loaded: false, at: pos(SITE.x - 70, 64, SITE.z) })
    assert.equal(fetch.demand(road, homed()), null, 'revmux 02: off site but 160 from home — not on the road, the hold stands')
    const hd = fetch.demand(home, homed())
    assert.ok(hd && hd.kind === 'torch', 'at home the hold releases: ' + JSON.stringify(hd))
    const plain = mk()
    plain.castleWord = { kind: 'torch', left: 3 } // an active castle's fetch keeps the bounded hold
    plain.castle.phase = 'building'
    assert.equal(fetch.demand(home, plain), null)
  })

  it('revmux 01: a failed trip leg counts as the visit — no re-walk to an unreachable castle', async () => {
    const bot = makeBot({ loaded: false, at: FAR(), items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }] })
    const ctx = { castle: castleState(), step: 'gocastle', stepStatus: 'running' }
    assert.equal(goal.goalFacts(bot, ctx).castle, 'tidy')
    ctx.stepStatus = 'failed:cannot-reach-castle'
    const r = await goal.decide(bot, ctx)
    assert.ok(typeof ctx.castle.visitedAt === 'number' && ctx.castle.visitedAt > 0)
    assert.ok(!['gocastle', 'castle'].includes(r.action), r.action)
    assert.equal(goal.goalFacts(bot, ctx).castle, 'done')
    assert.equal(goal.displacedFromCastle(bot, ctx), false)
  })

  it('revmux 02: a leg that keeps moving but never arrives ends after 10 min of leg time; night gaps do not count', () => {
    const bot = makeBot({ loaded: false, at: FAR() })
    const ctx = { castle: castleState(), step: 'gocastle', stepStatus: 'running' }
    const t0 = Date.now()
    let t = t0
    for (; t < t0 + 9 * 60000; t += 1000) assert.equal(castleMod.menuFact(bot, ctx, t), 'tidy')
    // A night with the leg off: the clock holds.
    ctx.step = 'shelter'
    for (const end = t + 10 * 60000; t < end; t += 1000) castleMod.menuFact(bot, ctx, t)
    ctx.step = 'gocastle'
    assert.equal(castleMod.menuFact(bot, ctx, t), 'tidy')
    for (const end = t + 2 * 60000; t < end; t += 1000) castleMod.menuFact(bot, ctx, t)
    assert.equal(castleMod.menuFact(bot, ctx, t), 'done')
    assert.ok(ctx.castle.visitedAt > t0 + 19 * 60000)
    // revmux 03: a stop/go cycle hands the next trip a fresh clock.
    ctx.tidyLegMs = 5 * 60000
    ctx.castle.parked = true
    assert.equal(castleMod.menuFact(bot, ctx, t), 'parked')
    assert.equal(ctx.tidyLegMs, 0)
  })

  it('an owed repair latches: off site the kind stays the word (fetch at home, walk back); one failed off-site fetch or trip leg drops it', () => {
    const now = Date.now()
    const set = completeSet()
    const torches = blueprint.absPlan(SITE, 0, 2).cells.filter((c) => c.kind === 'torch').slice(0, 3)
    for (const c of torches) set.set(`${c.x},${c.y},${c.z}`, 'air')
    const st = castleState({ visitedAt: now - 2 * H })
    const ctx = { castle: st }
    assert.match(castleMod.menuFact(makeBot({ set }), ctx, now), /^torch-/)
    assert.equal(ctx.castleWord.repair, true)
    const far = makeBot({ loaded: false, at: FAR() })
    assert.equal(castleMod.menuFact(far, ctx, now + 1000), 'torch-none') // not 'done': the fetch runs at home
    const held = makeBot({ loaded: false, at: FAR(), items: [{ name: 'torch', count: 8 }] })
    assert.doesNotMatch(castleMod.menuFact(held, ctx, now + 2000), /none|done|tidy/) // stock in hand: walk it back
    // An off-site fetch that fails drops the latch: 'done' (visit is fresh).
    ctx.step = 'castlefetch'
    ctx.stepStatus = 'failed:castlefetch-no-torch'
    assert.equal(castleMod.menuFact(far, ctx, now + 3000), 'done')
    // A failed walk back with the latch also drops it and stamps the visit.
    castleMod.menuFact(makeBot({ set }), ctx, now + 4000)
    assert.equal(ctx.castleWord.repair, true)
    ctx.step = 'gocastle'
    ctx.stepStatus = 'failed:cannot-reach-castle'
    assert.equal(castleMod.menuFact(far, ctx, now + 5000), 'done')
    assert.equal(ctx.castleWord, null)
    assert.equal(st.visitedAt, now + 5000)
  })

  it('at the 1 h default, one off-site fetch try per tidy window — even with the castle still loaded from afar', () => {
    const saved = process.env.CASTLE_TIDY_MS
    delete process.env.CASTLE_TIDY_MS
    try {
      const t0 = Date.now()
      const set = completeSet()
      const torches = blueprint.absPlan(SITE, 0, 2).cells.filter((c) => c.kind === 'torch').slice(0, 3)
      for (const c of torches) set.set(`${c.x},${c.y},${c.z}`, 'air')
      const st = castleState({ visitedAt: t0 - 2 * H })
      const ctx = { castle: st }
      castleMod.menuFact(makeBot({ set }), ctx, t0) // the visit: stamps, latches torch
      assert.equal(st.visitedAt, t0)
      const loadedFar = makeBot({ set, at: pos(SITE.x - 90, 64, SITE.z) }) // loaded, past the visit radius
      assert.equal(castleMod.menuFact(loadedFar, ctx, t0 + 1000), 'torch-none')
      ctx.step = 'castlefetch'
      ctx.stepStatus = 'failed:castlefetch-no-torch'
      let tries = 0
      for (let t = t0 + 2000; t < t0 + H; t += 5000) {
        const w = castleMod.menuFact(loadedFar, ctx, t)
        if (w !== 'done') tries++
        ctx.stepStatus = w === 'torch-none' ? 'failed:castlefetch-no-torch' : 'running'
      }
      assert.equal(tries, 0, 'no second fetch word inside the window')
      assert.equal(castleMod.menuFact(loadedFar, ctx, t0 + H + 1000), 'tidy') // the next window walks back
      castleMod.menuFact(makeBot({ set }), ctx, t0 + H + 2000) // that visit re-opens the try
      assert.match(castleMod.menuFact(loadedFar, ctx, t0 + H + 3000), /^torch-/)
    } finally {
      if (saved !== undefined) process.env.CASTLE_TIDY_MS = saved
    }
  })

  it('visitedAt persists through memory save/restore (future stamps clamp to now)', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g0z62-')), 'IdkBot.json')
    const bot = { username: 'IdkBot', spawnPoint: { x: 0, y: 64, z: 0 } }
    const roundTrip = (visitedAt) => {
      assert.equal(memory.save(bot, { castle: castleState({ visitedAt }) }, f), true)
      const ctx = {}
      memory.restore(bot, ctx, f)
      return ctx.castle.visitedAt
    }
    const now = Date.now()
    assert.equal(roundTrip(now - 5000), now - 5000)
    assert.ok(roundTrip(now + 10 * H) <= Date.now())
    assert.equal(roundTrip('x'), undefined)
  })

  it("chat: 'castle' shows the cadence; 'castle tidy' forces the trip", () => {
    const bot = makeBot()
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    const ctx = bot._tickerCtx
    ctx.castle = castleState({ visitedAt: Date.now() - 10 * 60000, parked: true })
    handleChat(bot, ticker, 'Steve', 'castle')
    assert.match(bot.chats.pop(), /; last visit 10 min ago; next tidy in 50 min$/)
    let worked = 0
    ticker.work = () => { worked++ }
    handleChat(bot, ticker, 'Steve', 'castle tidy')
    assert.equal(bot.chats.pop(), 'castle: going to tidy it')
    assert.equal(ctx.castle.parked, false)
    assert.equal(ctx.castle.visitedAt, 0)
    assert.equal(worked, 1)
    assert.equal(castleMod.tidyDue(ctx.castle), true)
    ctx.castle.phase = 'body'
    handleChat(bot, ticker, 'Steve', 'castle tidy')
    assert.equal(bot.chats.pop(), 'the castle is not finished yet — say castle go to resume')
    // codex 04: the cadence off -> no trip can start, so no false promise.
    ctx.castle.phase = 'complete'
    ctx.castle.visitedAt = 123
    const saved = process.env.CASTLE_TIDY_MS
    process.env.CASTLE_TIDY_MS = '0'
    try {
      handleChat(bot, ticker, 'Steve', 'castle tidy')
      assert.match(bot.chats.pop(), /^castle tidy is off/)
      assert.equal(ctx.castle.visitedAt, 123)
    } finally {
      if (saved === undefined) delete process.env.CASTLE_TIDY_MS
      else process.env.CASTLE_TIDY_MS = saved
    }
  })
})

for (const [command, time] of [['castle tidy', 12000], ['castle repair', 18000]]) {
  it(command + ' waits safely through the night and keeps its priority for the morning only', t => {
    const set = completeSet()
    const torch = blueprint.absPlan(SITE, 0, 2).cells.find(c => c.kind === 'torch')
    set.set([torch.x, torch.y, torch.z].join(','), 'air')
    set.set('106,64,210', 'dirt')
    const bot = makeBot({ set, items: [{ name: 'torch', count: 16 }] })
    bot.time.timeOfDay = time
    const ticker = createTicker({ bot, brain: null })
    t.after(() => ticker.destroy())
    const ctx = bot._tickerCtx
    ctx.castle = castleState()
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    handleChat(bot, ticker, 'Steve', command)
    if (command === 'castle tidy') assert.match(bot.chats.at(-1), /waiting for daylight/)
    assert.equal(goal.MENU.castle.feasible({ castle: 'clear', time: time === 12000 ? 'dusk' : 'night', health: 20 }, bot, ctx), false)
    castleMod.menuFact(bot, ctx) // a night read cannot consume the repair's supply attempt
    bot.time.timeOfDay = 2000
    now += 11 * 60000
    assert.equal(castleMod.menuFact(bot, ctx), command === 'castle tidy' ? 'clear' : 'fence-none')
    now += 10 * 60000
    assert.equal(castleMod.menuFact(bot, ctx), 'torch-batch')
  })
}

describe('shared lighthouse cleanup', () => {
  require('node:test').beforeEach(t => { t.mock.method(require('../src/fleet-castle'), 'isCurrent', () => true) })
  const tower = () => castleState({ fleetProject: 20, blueprintVersion: blueprint.lighthouseVersion(92), upkeepOwed: true, visitedAt: Date.now() })
  it('preempts exploration for a return trip even after a recent visit', async () => {
    const ctx = { castle: tower(), taskPlanStep: 'explore', home: { site: SITE, built: false } }
    const bot = makeBot({ loaded: false, at: FAR() })
    assert.equal((await goal.decide(bot, ctx)).action, 'gocastle')
  })
  it('keeps the trip due after a failed return and a short cooldown', () => {
    const now = Date.now()
    const ctx = { castle: tower(), step: 'gocastle', stepStatus: 'failed:unreachable' }
    const bot = makeBot({ loaded: false, at: FAR() })
    assert.equal(castleMod.menuFact(bot, ctx, now), 'done')
    assert.equal(ctx.castle.upkeepOwed, true)
    assert.equal(castleMod.menuFact(bot, { ...ctx, step: 'rest', stepStatus: null }, now + 61000), 'tidy')
  })
  it('heads to above-ground supports before a nearer walk into water', () => {
    const shore = { x: 93, y: 62, z: 193, idx: 2200010 }
    const scaffold = { x: 105, y: 76, z: 205, idx: 2200011 }
    assert.equal(castleMod.nextLitter(tower(), [shore, scaffold], Date.now(), makeBot({ at: pos(87, 64, 187) }), {}), scaffold)
  })
  it('blocks autonomous house work during cleanup and with an assigned castle, yet honors owner orders', () => {
    const { taskKind } = require('../src/task')
    const { castleFirst } = require('../src/vetoes')
    const ctx = { castle: tower(), home: { site: SITE, built: false } }
    function check(blocked) {
      assert.equal(taskKind(ctx), blocked ? null : 'house')
      assert.equal(castleFirst(ctx, 'build'), blocked)
    }
    check(true)
    ctx.castle.upkeepOwed = false
    check(false)
    ctx.castleShelf = castleState()
    check(true)
    ctx.castle.phase = 'body'
    assert.equal(taskKind(ctx), 'castle')
    ctx.castle = ctx.castleShelf
    delete ctx.castleShelf
    check(true)
    ctx.home.ownerRequestedBuild = true
    check(false)
  })
})

it('recovers touching lighthouse access blocks from matching saved placements only', () => {
  const st = castleState({ fleetProject: 20, blueprintVersion: blueprint.lighthouseVersion(92) })
  const { w, d } = blueprint.siteDimensions(0, st.blueprintVersion)
  const x = SITE.x + 7, y = SITE.y + 3, z = SITE.z + d + 1
  const set = new Map()
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) set.set(`${x + dx},${y},${z + dz}`, 'diorite')
  const bot = makeBot({ set })
  bot.game = { dimension: 'overworld' }
  const entry = { x, y, z, dim: 'overworld', name: 'diorite', reason: 'lighthouse-access' }
  const hit = (override, extra) => castleMod.isLitter(bot, { castle: st, litter: [{ ...entry, ...override }], ...extra }, st, x, y, z, w, d)
  assert.equal(hit({ reason: 'move' }), false)
  assert.equal(hit({ name: 'dirt' }), false)
  assert.equal(hit({ dim: 'the_nether' }), false)
  assert.equal(hit({ x: x + 1 }), false)
  assert.equal(hit({}, { flatSurfaces: [{ level: y, cx: x, cz: z, r: 5, dimension: 'overworld' }] }), false)
  assert.equal(hit({}), true)
  const ctx = { castle: st, litter: [entry] }
  const now = Date.now()
  const pending = () => castleMod.litterTargets(bot, ctx, st, now).find(o => o.x === x && o.y === y && o.z === z)
  assert.equal(pending()?.sweepName, 'diorite')
  set.set(`${x},${y},${z}`, 'chest')
  assert.equal(pending(), undefined)
})

it('a shared lighthouse sweep leaves isolated seabed stone below grade alone', () => {
  const st = castleState({ fleetProject: 20, blueprintVersion: blueprint.lighthouseVersion(92) })
  const { w, d } = blueprint.siteDimensions(0, st.blueprintVersion)
  const bot = makeBot({ set: new Map([['95,62,203', 'cobblestone']]) })
  assert.equal(castleMod.isLitter(bot, {}, st, 95, 62, 203, w, d), false)
})
