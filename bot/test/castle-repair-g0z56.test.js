'use strict'

// idkcraft-g0z.56: 'castle repair' — damage report by kind on a complete
// castle, un-park + relay; the arbiter keeps the relay ahead of the house
// while cells are missing; the castlefetch wood shortfall is named.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const blueprint = require('../src/castle')
const goal = require('../src/goal')
const castlefetch = require('../src/behaviours/castlefetch')
const { createTicker, handleChat } = require('../src/index')

const SITE = { x: 100, y: 64, z: 200 }
const NAME = { stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', fence: 'oak_fence', door: 'oak_door', torch: 'torch', chest: 'chest' }

function pos(x, y, z) {
  const p = { x, y, z, distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z), clone: () => pos(x, y, z), floored: () => pos(Math.floor(x), Math.floor(y), Math.floor(z)) }
  return p
}

// A complete v2 castle laid in the world, moat dug.
function completeSet() {
  const set = new Map()
  for (const c of blueprint.absPlan(SITE, 0, 2).cells) {
    if (blueprint.isPlaceTarget(c.kind)) set.set(`${c.x},${c.y},${c.z}`, NAME[c.kind])
    else if (c.kind === 'dig') set.set(`${c.x},${c.y},${c.z}`, 'air')
  }
  for (const c of blueprint.decorPlan(SITE, 0, 2).cells) {
    if (c.kind === 'fence' || c.kind === 'gate') set.set(`${c.x},${c.y},${c.z}`, c.kind === 'fence' ? 'oak_fence' : 'oak_fence_gate')
  }
  return set
}

// The acceptance's 20 cells: a fence row (12), the door + 4 wall cells, 3 torches.
function knockOut(set) {
  const cells = blueprint.absPlan(SITE, 0, 2).cells
  const fence = cells.filter((c) => c.kind === 'fence').slice(0, 12)
  const door = cells.filter((c) => c.kind === 'door')
  const stone = cells.filter((c) => c.kind === 'stone' && c.y === SITE.y + 1).slice(0, 4)
  const torch = cells.filter((c) => c.kind === 'torch').slice(0, 3)
  const out = [...fence, ...door, ...stone, ...torch]
  for (const c of out) set.set(`${c.x},${c.y},${c.z}`, 'air')
  return out
}

function makeBot({ items = [], set = completeSet(), timeOfDay = 6000 } = {}) {
  return {
    username: 'IdkBot',
    chats: [],
    chat(m) { this.chats.push(String(m)) },
    entity: { position: pos(SITE.x - 4, 64, SITE.z - 4) },
    inventory: { items: () => items },
    time: { timeOfDay, day: 1 },
    spawnPoint: pos(0, 64, 0),
    players: {},
    blockAt: (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      const name = set.has(k) ? set.get(k) : (Math.floor(p.y) <= 63 ? 'dirt' : 'air')
      return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }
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

describe('castle repair (g0z.56)', () => {
  it("'castle' and 'castle repair' report the 20 knocked-out cells by kind; repair un-parks", () => {
    const set = completeSet()
    assert.equal(knockOut(set).length, 20)
    const bot = makeBot({ set })
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    const ctx = bot._tickerCtx
    ctx.castle = castleState({ parked: true })
    handleChat(bot, ticker, 'Steve', 'castle')
    const line = bot.chats.pop()
    assert.match(line, /^castle at 100 64 200: \d+%, 20 cells missing \(fence 12, stone 4, torch 3, door 1\); fence base 97\/109, upper\+posts 113\/113, gate 1\/1; now: parked — say castle go; blocked 0/)
    assert.ok(line.length <= 256)
    let worked = 0
    const work = ticker.work
    ticker.work = () => { worked++; return work() }
    handleChat(bot, ticker, 'Steve', 'castle repair')
    assert.equal(bot.chats.pop(), 'castle: 20 cells missing (fence 12, stone 4, torch 3, door 1); fence base 97/109, upper+posts 113/113, gate 1/1; repairing — drop logs in the castle chest to speed it up')
    assert.equal(ctx.castle.parked, false)
    assert.equal(worked, 1)
  })

  it("'castle repair' on an intact castle says so and changes nothing", () => {
    const bot = makeBot()
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    const ctx = bot._tickerCtx
    ctx.castle = castleState({ parked: true })
    const before = JSON.stringify(ctx.castle)
    let worked = 0
    ticker.work = () => { worked++ }
    handleChat(bot, ticker, 'Steve', 'castle repair')
    assert.equal(bot.chats.pop(), 'castle at 100 64 200 is intact — nothing to repair')
    assert.equal(JSON.stringify(ctx.castle), before)
    assert.equal(worked, 0)
    // The plain reply keeps the per-kind laid counts on an intact castle.
    handleChat(bot, ticker, 'Steve', 'castle')
    assert.match(bot.chats.pop(), /^castle at 100 64 200: 100% \(fence base /)
  })

  it("'castle repair' with no castle changes nothing", () => {
    const bot = makeBot()
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    handleChat(bot, ticker, 'Steve', 'castle repair')
    assert.equal(bot.chats.pop(), 'no castle yet — say build castle')
  })

  it("'repair' works on an unfinished castle too (owner 2026-11-17: no 'not complete' refusal)", () => {
    const set = completeSet()
    knockOut(set)
    const bot = makeBot({ set })
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    bot._tickerCtx.castle = castleState({ phase: 'body', parked: true })
    handleChat(bot, ticker, 'Steve', 'repair')
    assert.match(bot.chats.pop(), /^castle: .*repairing/)
    assert.equal(bot._tickerCtx.castle.parked, false)
  })

  it('names the wood shortfall when the last fetch found no trees', () => {
    const set = completeSet()
    knockOut(set)
    const bot = makeBot({ set })
    const ticker = createTicker({ bot, brain: null, tickMs: 10, idleTickMs: 10 })
    bot._tickerCtx.castle = castleState({ status: 'no wood within 64 — drop logs in the castle chest' })
    bot._tickerCtx.stepFail = { castlefetch: { status: 'failed:no-trees', at: Date.now() } }
    handleChat(bot, ticker, 'Steve', 'castle repair')
    assert.match(bot.chats.pop(), /; repairing — drop logs in the castle chest to speed it up; no wood within 64 — drop logs in the castle chest$/)
    assert.equal(bot._tickerCtx.stepFail.castlefetch, undefined, 'the fetch hold is lifted: the chest may be full now')
    handleChat(bot, ticker, 'Steve', 'castle')
    assert.match(bot.chats.pop(), /now: no wood within 64 — drop logs in the castle chest; blocked 0/)
  })

  it('castlefetch: a woodless fence leg names the gap and the no-trees shortfall', () => {
    const set = completeSet()
    for (const c of blueprint.absPlan(SITE, 0, 2).cells.filter((x) => x.kind === 'fence').slice(0, 12)) set.set(`${c.x},${c.y},${c.z}`, 'air')
    const bot = makeBot({ set, items: [{ name: 'stone_pickaxe', count: 1 }] })
    bot.registry = { itemsByName: { oak_fence: {}, warped_fence: {}, oak_planks: {}, warped_planks: {} } }
    const ctx = { castle: castleState() }
    const d = castlefetch.deps
    const saved = { craftItem: d.craftItem, gather: d.gather }
    const logs = []
    const log = console.log
    console.log = (m) => { logs.push(String(m)) }
    try {
      d.craftItem = () => ({ done: false, line: "can't make warped_fence: need 4 warped_planks (have 0)" })
      d.gather = (b, c) => { c.stepStatus = 'failed:no-trees' }
      castlefetch(bot, ctx, null, {})
      assert.ok(!logs.some((l) => /drop logs/.test(l)), 'no owner ask before the expedition')
      castlefetch(bot, ctx, null, {}) // the acquire expedition fails (no mine on the fake)
    } finally {
      Object.assign(d, saved)
      console.log = log
    }
    assert.ok(logs.includes("castlefetch fence: craft failed: can't craft fence: no planks or logs"), logs.join('\n'))
    assert.equal(ctx.castle.status, 'no wood within 64 — drop logs in the castle chest')
    assert.ok(logs.includes('castlefetch fence: no wood within 64 — drop logs in the castle chest'))
    // The next wood leg keeps the shortfall on the status (not 'fetching fence').
    ctx.stepStatus = null
    ctx.stepFail = {}
    try {
      d.craftItem = () => ({ done: false, line: 'x' })
      d.gather = () => {}
      console.log = () => {}
      castlefetch(bot, ctx, null, {})
    } finally {
      Object.assign(d, saved)
      console.log = log
    }
    assert.equal(ctx.castle.status, 'no wood within 64 — drop logs in the castle chest')
  })

  it('castlefetch: logs in the castle chest fund a fence leg (2 fences per log)', async () => {
    const set = completeSet()
    for (const c of blueprint.absPlan(SITE, 0, 2).cells.filter((x) => x.kind === 'fence').slice(0, 12)) set.set(`${c.x},${c.y},${c.z}`, 'air')
    const chest = blueprint.absPlan(SITE, 0, 2).cells.find((c) => c.kind === 'chest')
    const bot = makeBot({ set, items: [{ name: 'stone_pickaxe', count: 1 }] })
    bot.entity.position = pos(chest.x + 0.5, chest.y, chest.z + 1.5)
    bot.registry = { itemsByName: { oak_fence: {}, oak_log: {}, birch_log: {} }, blocksByName: { chest: { id: 54 } } }
    bot.findBlocks = () => [pos(chest.x, chest.y, chest.z)]
    const ctx = { castle: castleState() }
    const short = castlefetch.demand(bot, ctx).short
    const stockpile = require('../src/behaviours/stockpile')
    const orig = stockpile.withdrawAnyFromChest
    const calls = []
    stockpile.withdrawAnyFromChest = async (b, c, names, n) => {
      calls.push([names, n])
      return { got: names.includes('oak_log') ? n : 0 }
    }
    try {
      castlefetch(bot, ctx, null, {})
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
    } finally {
      stockpile.withdrawAnyFromChest = orig
    }
    assert.deepEqual(calls, [[['oak_fence'], short], [['birch_log', 'oak_log'], Math.ceil(short / 2)]])
  })

  it('the arbiter keeps the relay ahead of the house while cells are missing', async () => {
    // Walls knocked out, cobble on hand: the castle step lays them.
    const set = completeSet()
    knockOut(set)
    const home = { site: pos(SITE.x - 40, 64, SITE.z), built: false, v: 2 }
    const planks = { name: 'oak_planks', count: 64 }
    const cobble = { name: 'cobblestone', count: 64 }
    const pick = { name: 'stone_pickaxe', count: 1 }
    const sword = { name: 'stone_sword', count: 1 }
    const withStone = makeBot({ set, items: [cobble, planks, pick, sword] })
    const r1 = await goal.decide(withStone, { castle: castleState(), home })
    assert.equal(r1.action, 'castle')
    // Only wood cells left (fence, door), planks on hand: the fetch crafts them.
    const cells = blueprint.absPlan(SITE, 0, 2).cells
    for (const c of cells) if (c.kind === 'stone' || c.kind === 'torch') set.set(`${c.x},${c.y},${c.z}`, NAME[c.kind])
    const woodOnly = makeBot({ set, items: [planks, pick, sword] })
    const ctx = { castle: castleState(), home }
    const f = goal.goalFacts(woodOnly, ctx)
    assert.match(f.castle, /^(fence|door)-none$/)
    assert.ok(castlefetch.demand(woodOnly, ctx).short > 0)
    const r2 = await goal.decide(woodOnly, ctx)
    assert.equal(r2.action, 'castlefetch')
  })
})

describe('castle rig repair seed (g0z.56)', () => {
  it('knocks out the acceptance 22 cells on the current blueprint', () => {
    const { repairCells } = require('../tools/castle-replay')
    const cells = repairCells({ site: SITE, rot: 0, blueprintVersion: blueprint.BLUEPRINT_VERSION })
    const by = {}
    for (const c of cells) by[c.kind] = (by[c.kind] || 0) + 1
    assert.deepEqual(by, { fence: 12, door: 1, stone: 4, torch: 3, stairs: 2 })
  })
})

describe('qxql.27 fence leg vs a log-funded frame recovery (goal seam)', () => {
  it('logs drawn for fences keep the fetch leg; finished fences then go to the castle', async () => {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const set = completeSet()
      const cells = blueprint.absPlan(SITE, 0, 2).cells
      const fences = cells.filter((c) => c.kind === 'fence').slice(0, 12)
      for (const c of fences) set.set(`${c.x},${c.y},${c.z}`, 'air')
      const frame = cells.find((c) => c.kind === 'frame')
      set.set(`${frame.x},${frame.y},${frame.z}`, 'air')
      const items = [{ name: 'oak_log', count: 8 }, { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }, { name: 'cobblestone', count: 64 }]
      const bot = makeBot({ set, items })
      bot.entity.position = pos(frame.x - 1.5, frame.y, frame.z + 0.5)
      const st = castleState({ phase: 'body' })
      st.blocked[`2:${frame.idx}`] = { why: 'build-miss', tries: 3, until: Date.now() - 1, retired: true }
      const home = { site: pos(SITE.x - 40, 64, SITE.z), built: true, v: 2 }
      const ctx = { castle: st, home, work: true, body: { owner: 'work' }, brain: { plan: async () => ({ step: 'defer' }) }, step: 'castlefetch', stepStatus: 'running' }
      const leg = await goal.decide(bot, ctx)
      assert.equal(leg.action, 'castlefetch', `the drawn logs stay with the fence leg (got ${leg.action}, word ${goal.goalFacts(bot, ctx).castle})`)
      // The leg crafted: 12 fences, the logs spent. Done -> the castle lays them.
      items.splice(0, 1, { name: 'oak_fence', count: 12 })
      ctx.stepStatus = 'done'
      assert.match(goal.goalFacts(bot, ctx).castle, /^fence-(batch|some)$/)
      const lay = await goal.decide(bot, ctx)
      assert.equal(lay.action, 'castle')
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })
})

describe('whole fence repair (8r07)', () => {
  const castle = require('../src/behaviours/castle')
  const key = c => [c.x, c.y, c.z].join(',')
  const ring = blueprint.decorPlan(SITE, 0, 2).cells.filter(c => c.kind === 'fence' || c.kind === 'gate')

  for (const [v, base, upper] of [[100003, 222, 232], [blueprint.scaledVersion(3, 100), 198, 208]]) {
    it(`counts the 100% castle v${v} separately from its 97 missing upper posts`, () => {
      const set = new Map()
      const st = castleState({ blueprintVersion: v })
      let gaps = 97
      for (const c of blueprint.decorPlan(SITE, 0, v).cells) {
        if (c.kind === 'fence' && gaps-- <= 0) set.set(key(c), 'oak_fence')
        if (c.kind === 'gate') set.set(key(c), 'oak_fence_gate')
      }
      const bot = makeBot({ set })
      assert.equal(castle.fenceGaps(bot, st), 97)
      assert.equal(castle.fenceStatus(bot, st, { fence: { done: base, total: base } }).line,
        `fence base ${base}/${base}, upper+posts ${upper - 97}/${upper}, gate 1/1`)
    })
  }

  for (const kind of ['fence', 'gate']) {
    it(`starts repair on a single missing ${kind} and asks for its material despite pending clutter`, t => {
      const set = completeSet()
      const c = ring.find(o => o.kind === kind)
      set.set(key(c), 'air')
      const bot = makeBot({ set })
      const ticker = createTicker({ bot, brain: null })
      t.after(() => ticker.destroy())
      const ctx = bot._tickerCtx
      ctx.castle = castleState({ parked: true, blocked: { [`2:${c.idx}`]: { retired: true, why: 'unreachable', until: Date.now() + 30000 } } })
      handleChat(bot, ticker, 'Steve', 'castle')
      const expected = kind === 'fence' ? 'upper+posts 112/113, gate 1/1' : 'upper+posts 113/113, gate 0/1'
      assert.ok(bot.chats.at(-1).includes(expected))
      handleChat(bot, ticker, 'Steve', 'castle repair')
      assert.ok(bot.chats.at(-1).includes(expected + '; repairing'))
      assert.equal(ctx.castle.parked, false)
      assert.deepEqual(ctx.castle.blocked, {})
      set.set(key({ x: SITE.x + 6, y: SITE.y, z: SITE.z + 10 }), 'dirt')
      ctx.castleLitter = null
      assert.ok(castle.litterTargets(bot, ctx, ctx.castle, Date.now()).length)
      assert.deepEqual(castlefetch.demand(bot, ctx), { kind, word: 'none', short: 1 })
    })
  }

  it('prefers a funded gate then nearby supported posts, preserving occupied and protected cells', () => {
    const set = completeSet()
    const items = [{ name: 'oak_fence_gate', count: 1 }]
    const bot = makeBot({ set, items })
    const st = castleState()
    const ctx = { castle: st }
    const [near, far] = ring.filter(o => o.kind === 'fence' && o.dy === 1)
    const gate = ring.find(o => o.kind === 'gate')
    for (const c of [gate, near, far]) set.set(key(c), 'air')
    bot.entity.position = pos(far.x + 0.5, SITE.y, far.z - 1.5)
    const pick = () => castle.maintenanceFence(bot, ctx, st)
    assert.equal(pick(), gate)
    items.push({ name: 'oak_fence', count: 4 })
    assert.equal(pick(), far)
    set.set(key(far), 'chest')
    set.set(key(gate), 'oak_fence_gate')
    assert.equal(pick(), near)
    set.set(key({ ...near, y: near.y - 1 }), 'air')
    assert.equal(pick(), null)
    set.set(key({ ...near, y: near.y - 1 }), 'oak_fence')
    st.blocked[`2:${near.idx}`] = { why: 'protected', retired: true }
    assert.equal(castle.reopenRepairs(bot, ctx, st, false), 0)
    assert.equal(pick(), null)
  })
})
