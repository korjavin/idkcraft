'use strict'

// idkcraft-g0z.4: castle materials — the castlefetch arbiter step and its
// sources (castle chest -> craft -> dig stone / chop logs).

const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const blueprint = require('../src/castle')
const castleMod = require('../src/behaviours/castle')
const fetch = require('../src/behaviours/castlefetch')
const goal = require('../src/goal')
require('../src/index') // BEHAVIOURS registration (goal.registered)

const SITE = { x: 100, y: 64, z: 200 }
const BLOCK_IDS = { stone: 1, chest: 2 }

function pos(x, y, z) {
  const p = { x, y, z, distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z), clone: () => pos(x, y, z), floored: () => pos(Math.floor(x), Math.floor(y), Math.floor(z)) }
  return p
}

function add(items, name, n) {
  const it = items.find((i) => i.name === name)
  if (it) it.count += n
  else items.push({ name, count: n })
}

function count(items, name) {
  return items.filter((i) => i.name === name).reduce((a, i) => a + i.count, 0)
}

// set: "x,y,z" -> block name; below y 64 reads dirt. chest: stacks in the
// one chest (any chest block opens it).
// under(y): the default column (g0z.15 quarry worlds).
function makeBot({ items = [], set = new Map(), at = pos(SITE.x - 4, 64, SITE.z - 4), chest = [], timeOfDay = 6000, under = (y) => (y <= 63 ? 'dirt' : 'air') } = {}) {
  const calls = { goals: [], withdraw: [], dig: [], opens: [] }
  const nameAt = (p) => {
    const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
    return set.has(k) ? set.get(k) : under(Math.floor(p.y))
  }
  const bot = {
    username: 'IdkBot',
    calls,
    chats: [],
    chat(m) { this.chats.push(String(m)) },
    entity: { position: at },
    inventory: { items: () => items },
    time: { timeOfDay, day: 1 },
    spawnPoint: pos(0, 64, 0),
    players: {},
    registry: {
      blocksByName: { stone: { id: BLOCK_IDS.stone }, chest: { id: BLOCK_IDS.chest } },
      itemsByName: { oak_planks: {}, birch_planks: {}, oak_log: {}, oak_fence: {}, birch_fence: {}, nether_brick_fence: {}, oak_door: {}, iron_door: {}, torch: {}, cobblestone: {}, stick: {} },
    },
    blockAt: (p) => {
      const name = nameAt(p)
      return { name, position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    findBlocks: ({ matching }) => {
      const want = Object.keys(BLOCK_IDS).find((n) => BLOCK_IDS[n] === matching)
      const out = []
      for (const [k, n] of set) {
        if (n !== want) continue
        const [x, y, z] = k.split(',').map(Number)
        out.push(pos(x, y, z))
      }
      return out
    },
    openChest: async (block) => {
      calls.opens.push(block.position)
      return {
        containerItems: () => chest.map((s) => ({ ...s, type: s.name, metadata: null })),
        withdraw: async (type, meta, n) => {
          calls.withdraw.push([type, n])
          const s = chest.find((c) => c.name === type)
          s.count -= n
          add(items, type, n)
        },
        close() {},
      }
    },
    equip: async () => {},
    dig: async (b) => {
      calls.dig.push(b.position)
      set.set(`${b.position.x},${b.position.y},${b.position.z}`, 'air')
      add(items, b.name === 'stone' ? 'cobblestone' : b.name, 1)
    },
    pathfinder: { isMoving: () => false, setGoal(g) { calls.goals.push(g) }, stop() {}, goal: null, movements: null, setMovements() {} },
    clearControlStates() {},
    on() {},
    once() {},
  }
  return bot
}

function castleState(extra) {
  return { site: { ...SITE }, rot: 0, blueprintVersion: 1, phase: 'body', blocked: {}, parked: false, ...extra }
}

const TOOLS = () => [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }, { name: 'dirt', count: 32 }] // scaffold kit: equip is content
const settle = () => new Promise((r) => setImmediate(r))

describe('castlefetch arbiter step (g0z.4)', () => {
  it('sits right before the castle step', () => {
    const o = goal.STEP_ORDER
    assert.equal(o.indexOf('castlefetch') + 1, o.indexOf('castle'))
    assert.ok(goal.STEP_CRITERIA.castlefetch)
  })

  it('stone-none by day with a pickaxe -> castlefetch; never at night', async () => {
    const items = TOOLS()
    const ctx = { castle: castleState() }
    assert.equal(goal.goalFacts(makeBot({ items }), ctx).castle, 'stone-none')
    assert.equal((await goal.decide(makeBot({ items }), ctx)).action, 'castlefetch')
    const night = await goal.decide(makeBot({ items, timeOfDay: 18000 }), { castle: castleState() })
    assert.notEqual(night.action, 'castlefetch')
  })

  it('a running fetch keeps going to its stack target past the castle batch line', async () => {
    const items = [...TOOLS(), { name: 'cobblestone', count: 24 + 20 }] // 20 usable: a castle batch
    const bot = makeBot({ items })
    const fresh = { castle: castleState() }
    assert.equal(goal.goalFacts(bot, fresh).castle, 'stone-batch')
    assert.equal((await goal.decide(bot, fresh)).action, 'castle', 'fresh pick lays the batch on hand')
    const running = { castle: castleState(), step: 'castlefetch', stepStatus: 'running', goalText: 'stale' }
    assert.equal((await goal.decide(bot, running)).action, 'castlefetch', 'the fetch finishes its 64')
    items[3].count = 24 + 64
    running.stepStatus = 'done' // the behaviour's own done at the target
    assert.equal((await goal.decide(bot, running)).action, 'castle', 'target met: back to laying')
  })

  it('no pickaxe: stone fetch yields so equip rearms first', async () => {
    const items = [{ name: 'cobblestone', count: 16 }, { name: 'stick', count: 4 }, { name: 'crafting_table', count: 1 }, { name: 'stone_sword', count: 1 }]
    const ctx = { castle: castleState() }
    const r = await goal.decide(makeBot({ items }), ctx)
    assert.equal(r.action, 'equip')
    assert.match(goal.stepWhy('castlefetch', goal.goalFacts(makeBot({ items }), ctx), null, ctx, ''), /no pickaxe/)
  })
})

describe('complete castle fetch needs a castle chest target (h0lo.85)', () => {
  const realFact = castleMod.menuFact
  afterEach(() => { castleMod.menuFact = realFact })
  it('complete castle with no chest in sight: castlefetch is not offered; a site chest re-opens it', async () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'pane', left: 16, repair: true }; return 'pane-none' }
    const ctx = { castle: castleState({ phase: 'complete' }) }
    const bot = makeBot({ items: TOOLS() })
    assert.match(goal.stepWhy('castlefetch', goal.goalFacts(bot, ctx), bot, ctx, ''), /no fetch target/)
    assert.notEqual((await goal.decide(bot, ctx)).action, 'castlefetch')
    const withChest = makeBot({ items: TOOLS(), set: new Map([[`${SITE.x + 2},${SITE.y},${SITE.z + 2}`, 'chest']]) })
    const ctx2 = { castle: castleState({ phase: 'complete' }) }
    assert.doesNotMatch(String(goal.stepWhy('castlefetch', goal.goalFacts(withChest, ctx2), withChest, ctx2, '')), /no fetch target/)
    const ctx3 = { castle: castleState({ phase: 'complete' }), home: { chest: pos(0, 64, 0) } }
    assert.doesNotMatch(String(goal.stepWhy('castlefetch', goal.goalFacts(bot, ctx3), bot, ctx3, '')), /no fetch target/, 'a home chest is a target')
  })
  it('h0lo.87: a targetless kind is marked dry so the word moves on; pack sand is a pane target', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'pane', left: 16, repair: true }; return 'pane-none' }
    const ctx = { castle: castleState({ phase: 'complete' }) }
    const bot = makeBot({ items: TOOLS() })
    goal.stepWhy('castlefetch', goal.goalFacts(bot, ctx), bot, ctx, '')
    assert.ok(castleMod.dryKinds(ctx).has('pane'), 'targetless pane marked dry')
    const sandy = makeBot({ items: [...TOOLS(), { name: 'sand', count: 18 }] })
    const ctx2 = { castle: castleState({ phase: 'complete' }), castleWord: { kind: 'pane', left: 16, repair: true } }
    assert.equal(fetch.repairTarget(sandy, ctx2, 'pane'), true, '18 sand smelts the 6 glass')
    assert.equal(fetch.repairTarget(makeBot({ items: [...TOOLS(), { name: 'sand', count: 3 }] }), ctx2, 'pane'), false, 'too little sand')
  })
})

describe('castlefetch stairs without a pickaxe (g0z.47 revmux 02)', () => {
  const realFact = castleMod.menuFact
  afterEach(() => { castleMod.menuFact = realFact })
  it('a pickless surface bot on stairs-none with 10 cobble picks equip, not castlefetch', async () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'stairs', left: 60 }; return 'stairs-none' }
    const items = [{ name: 'cobblestone', count: 10 }, { name: 'stick', count: 4 }, { name: 'crafting_table', count: 1 }, { name: 'stone_sword', count: 1 }]
    const ctx = { castle: castleState() }
    const r = await goal.decide(makeBot({ items }), ctx)
    assert.notEqual(r.action, 'castlefetch')
    assert.match(goal.stepWhy('castlefetch', goal.goalFacts(makeBot({ items }), ctx), makeBot({ items }), ctx, ''), /no pickaxe/)
    // with the pick back it digs the cobble itself
    const withPick = [...items, { name: 'stone_pickaxe', count: 1 }]
    assert.equal((await goal.decide(makeBot({ items: withPick }), { castle: castleState() })).action, 'castlefetch')
  })
})

describe('castlefetch sources (g0z.4)', () => {
  const realCraft = fetch.deps.craftItem
  const realGather = fetch.deps.gather
  const realFact = castleMod.menuFact
  afterEach(() => {
    fetch.deps.craftItem = realCraft
    fetch.deps.gather = realGather
    castleMod.menuFact = realFact
  })

  for (const kind of ['torch', 'pane']) it(`banks after a full-pack ${kind} draw instead of touring more chests`, async t => {
    const old = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (old === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
    const stockpile = require('../src/behaviours/stockpile')
    const draw = t.mock.method(stockpile, 'withdrawAnyFromChest', async () => ({ got: 0, why: 'pack-full' }))
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind, left: 1 }; return `${kind}-none` }
    const set = new Map([[`${SITE.x},${SITE.y},${SITE.z}`, 'chest']])
    const bot = makeBot({ items: TOOLS(), set, at: pos(SITE.x + 1.5, 64, SITE.z - 0.5) })
    bot.registry.itemsByName.glass_pane = {}
    const ctx = { castle: castleState(), work: true, step: 'castlefetch', stepStatus: 'running' }
    fetch(bot, ctx)
    await settle()
    fetch(bot, ctx)
    assert.equal(draw.mock.callCount(), 1)
    assert.ok(stockpile.acquireCapacity(ctx, kind)?.chest)
  })

  it('missing stone: withdraws cobble from the castle chest (explicit position, home chest untouched)', async () => {
    const set = new Map([[`${SITE.x},${SITE.y},${SITE.z}`, 'chest']])
    const items = TOOLS()
    const chest = [{ name: 'cobblestone', count: 128 }]
    const bot = makeBot({ items, set, chest, at: pos(SITE.x + 1.5, 64, SITE.z - 0.5) })
    const homeChest = pos(0, 64, 0)
    const ctx = { castle: castleState(), home: { site: pos(-10, 64, -10), chest: homeChest } }
    fetch(bot, ctx)
    await settle(); await settle()
    assert.equal(bot.calls.opens.length, 1)
    assert.equal(bot.calls.opens[0].x, SITE.x)
    assert.equal(ctx.home.chest, homeChest)
    assert.equal(count(items, 'cobblestone'), 64 + 24, 'stack target plus the walk-buffer reserve in one withdraw')
    assert.equal(bot.calls.dig.length, 0)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'done', 'target met ends the leg')
  })

  it('reserved slot: the castle-chest draw is skipped, the dig yields pack-full (g0z.26 R2)', () => {
    // 35/36, built + chestless + alone: drawing would fill the bootstrap
    // slot, so the source is skipped (the stock stays) and the dig fails
    // fast instead of dropping cobble on a full pack.
    const set = new Map([[`${SITE.x},${SITE.y},${SITE.z}`, 'chest']])
    const items = [...TOOLS()]
    for (let i = 0; i < 32; i++) items.push({ name: 'dirt', count: 64 })
    assert.equal(items.length, 35)
    const chest = [{ name: 'cobblestone', count: 128 }]
    const bot = makeBot({ items, set, chest, at: pos(SITE.x + 1.5, 64, SITE.z - 0.5) })
    const ctx = { castle: castleState(), home: { site: pos(-10, 64, -10), built: true } }
    fetch(bot, ctx)
    assert.equal(bot.calls.opens.length, 0, 'the castle chest is never opened')
    assert.equal(chest[0].count, 128, 'the stock stays in the chest')
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
  })

  it('empty castle chest -> digs stone off the site, never on it', async () => {
    const set = new Map([
      [`${SITE.x},${SITE.y},${SITE.z}`, 'chest'],
      [`${SITE.x + 3},${SITE.y - 1},${SITE.z + 3}`, 'stone'], // castle ground: never
      [`${SITE.x - 5},${SITE.y},${SITE.z - 5}`, 'stone'],
    ])
    const items = TOOLS()
    const bot = makeBot({ items, set, chest: [], at: pos(SITE.x - 4, 64, SITE.z - 4) })
    const ctx = { castle: castleState() }
    // Chest leg: walk to it first.
    bot.entity.position = pos(SITE.x + 1.5, 64, SITE.z - 0.5)
    fetch(bot, ctx)
    await settle(); await settle()
    assert.equal(bot.calls.opens.length, 1, 'the empty chest is opened once')
    bot.entity.position = pos(SITE.x - 4, 64, SITE.z - 4)
    fetch(bot, ctx) // picks the target (in pickup reach) and digs
    await settle(); await settle()
    assert.deepEqual(bot.calls.dig.map((p) => [p.x, p.y, p.z]), [[SITE.x - 5, SITE.y, SITE.z - 5]])
    assert.equal(count(items, 'cobblestone'), 1)
    fetch(bot, ctx) // the only off-site stone is gone: the quarry takes over (g0z.15)
    assert.equal(ctx.stepStatus, undefined)
    assert.ok(ctx.castleFetch.target.quarry)
    assert.equal(fetch.onSite(ctx.castle, ctx.castleFetch.target, 2), false, 'the trench is off the site')
  })

  it('no stone reachable -> failed + hold: the arbiter moves on, then retries after the bound', async () => {
    const items = TOOLS()
    const bot = makeBot({ items, under: (y) => (y <= 63 ? 'water' : 'air') }) // a lake: no quarry side either
    const ctx = { castle: castleState() }
    // Castle-around (owner 2026-11-13): every other kind dry, so a held
    // stone leaves no kind to fetch.
    ctx.castleFetchDry = new Set(Object.keys(blueprint.billOfMaterials(blueprint.blueprintOf(1).PLAN)).filter((k) => k !== 'stone'))
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stone')
    const asks = () => bot.chats.filter((m) => /no stone/.test(m))
    assert.equal(asks().length, 1, 'one line to the owner')
    assert.match(asks()[0], /no stone near the castle at 100 200.*cobblestone into a chest/)
    // The held kind goes to acquire (owner: any short kind); once that
    // failed too (acquireTick stamps acquireHeld) the hold idles.
    ctx.acquireHeld = { stone: Date.now() }
    assert.notEqual((await goal.decide(bot, ctx)).action, 'castlefetch', 'held: no churn')
    ctx.stepStatus = 'done'
    assert.notEqual((await goal.decide(bot, ctx)).action, 'castlefetch', 'still held')
    ctx.stepFail.castlefetch.at -= goal.CASTLEFETCH_RETRY_MS + 1
    ctx.stepStatus = 'running' // whatever took over is still running, text unchanged
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch', 'bounded: an owner restock gets looked at')
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stone')
    assert.equal(asks().length, 1, 'the retry never repeats the line')
  })

  it('quarry origin in a dip adapts the trench down (vmzq.20)', () => {
    const o = fetch.quarrySide(castleState(), 0)
    const set = new Map()
    for (let y = 61; y <= 63; y++) { // dip: ground at 60, both width columns
      set.set(`${o.x},${y},${o.z}`, 'air')
      set.set(`${o.x + o.lx},${y},${o.z + o.lz}`, 'air')
    }
    const bot = makeBot({ items: TOOLS(), set })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    const t = ctx.castleFetch.target
    assert.ok(t && t.quarry, 'the quarry takes the dipped side')
    assert.deepEqual([t.x, t.y, t.z], [o.x, 60, o.z], 'first cell is the dip floor')
    assert.equal(ctx.castleFetch.quarry.level[0], 61, 'staircase base follows the ground')
    assert.deepEqual(ctx.castleFetch.quarry.dead, [])
  })

  it('quarry origin past QUARRY_ADAPT dies with a why; the next side takes over (vmzq.20)', () => {
    const o = fetch.quarrySide(castleState(), 0)
    const o1 = fetch.quarrySide(castleState(), 1)
    const set = new Map()
    for (let y = SITE.y - fetch.QUARRY_ADAPT; y <= 63; y++) set.set(`${o.x},${y},${o.z}`, 'air')
    const bot = makeBot({ items: TOOLS(), set })
    const ctx = { castle: castleState() }
    const lines = []
    const orig = console.log
    console.log = (m) => { lines.push(String(m)) }
    try { fetch(bot, ctx) } finally { console.log = orig }
    assert.ok(ctx.castleFetch.quarry.dead.includes(0), 'side 0 dead')
    assert.equal(ctx.castleFetch.quarry.level[0], null)
    assert.ok(lines.some((m) => new RegExp(`quarry side 0 unusable \\(hole at ${o.x} `).test(m)), `diagnostic line, got: ${lines.join(' | ')}`)
    const t = ctx.castleFetch.target
    assert.ok(t && t.quarry, 'side 1 takes over')
    assert.deepEqual([t.x, t.y, t.z], [o1.x, 63, o1.z])
  })

  it('water in the working band kills the side; overburden water still kills mid-trench (vmzq.20)', () => {
    const o = fetch.quarrySide(castleState(), 0)
    const o1 = fetch.quarrySide(castleState(), 1)
    for (const [wy, note] of [[64, 'pond at head height'], [66, 'waterfall overburden']]) {
      const set = new Map([[`${o.x},${wy},${o.z}`, 'water']])
      const bot = makeBot({ items: TOOLS(), set })
      const ctx = { castle: castleState() }
      const lines = []
      const orig = console.log
      console.log = (m) => { lines.push(String(m)) }
      try { fetch(bot, ctx) } finally { console.log = orig }
      assert.ok(ctx.castleFetch.quarry.dead.includes(0), `${note}: side 0 dead`)
      const t = ctx.castleFetch.target
      assert.ok(t && t.quarry, `${note}: side 1 takes over`)
      assert.deepEqual([t.x, t.y, t.z], [o1.x, 63, o1.z])
      assert.ok(lines.some((m) => m.includes('quarry side 0 unusable')), `${note}: logged`)
    }
  })

  it('the frame latch holds across legs: a latched side never re-probes (vmzq.20)', () => {
    const o = fetch.quarrySide(castleState(), 0)
    const bot = makeBot({ items: TOOLS() })
    const st = castleState({ quarryBase: [64, null, null, null] })
    const ctx = { castle: st }
    const lines = []
    const orig = console.log
    console.log = (m) => { lines.push(String(m)) }
    try {
      fetch(bot, ctx) // leg 1: latched, silent
      assert.equal(ctx.castleFetch.quarry.level[0], 64)
      ctx.castleFetch = null
      fetch(bot, ctx) // leg 2: same frame, still silent
      assert.equal(ctx.castleFetch.quarry.level[0], 64)
    } finally { console.log = orig }
    assert.ok(!lines.some((m) => m.includes('quarry side 0 live')), 'latched reuse logs nothing')
    assert.deepEqual([ctx.castleFetch.target.x, ctx.castleFetch.target.z], [o.x, o.z], 'still side 0')
  })

  it('a funded wood pick upgrades mid-leg before the next dig (vmzq.20)', () => {
    const items = [{ name: 'wooden_pickaxe', count: 1 }, { name: 'cobblestone', count: 3 }, { name: 'oak_planks', count: 4 }]
    const bot = makeBot({ items })
    const ctx = { castle: castleState() }
    const real = fetch.deps.craftItem
    const calls = []
    fetch.deps.craftItem = (b, c, names, count) => {
      calls.push([names, count])
      if (calls.length === 1) return 'running'
      items.push({ name: 'stone_pickaxe', count: 1 }) // the craft lands
      const i = items.findIndex((o) => o.name === 'wooden_pickaxe')
      if (i >= 0) items.splice(i, 1)
      return { done: true }
    }
    try {
      fetch(bot, ctx) // tick 1: crafting owns the tick, no target yet
      assert.equal(ctx.castleFetch.target, undefined)
      assert.equal(ctx.stepStatus, undefined)
      fetch(bot, ctx) // tick 2: the craft lands, still owns the tick
      assert.equal(ctx.castleFetch.target, undefined)
      fetch(bot, ctx) // tick 3: stone in hand, digging resumes
      assert.ok(ctx.castleFetch.target, 'digging resumes after the upgrade')
      assert.deepEqual(calls[0], [['stone_pickaxe'], 1])
      assert.equal(calls.length, 2, 'one attempt')
    } finally { fetch.deps.craftItem = real }
  })

  it('an async landing still logs started+done, never dangling (vmzq.20)', () => {
    const items = [{ name: 'wooden_pickaxe', count: 1 }, { name: 'cobblestone', count: 3 }, { name: 'oak_planks', count: 4 }]
    const bot = makeBot({ items })
    const ctx = { castle: castleState() }
    const real = fetch.deps.craftItem
    fetch.deps.craftItem = () => 'running' // the craft lands between ticks, never terminal in-call
    const lines = []
    const orig = console.log
    console.log = (m) => { lines.push(String(m)) }
    try {
      fetch(bot, ctx) // tick 1: due, armed, crafting owns the tick
      assert.equal(ctx.castleFetch.target, undefined)
      items.push({ name: 'stone_pickaxe', count: 1 }) // between-tick landing
      const i = items.findIndex((o) => o.name === 'wooden_pickaxe')
      if (i >= 0) items.splice(i, 1)
      fetch(bot, ctx) // tick 2: due flips false, the landing is seen
      fetch(bot, ctx) // tick 3: logged once, digging resumes
    } finally { fetch.deps.craftItem = real; console.log = orig }
    assert.ok(ctx.castleFetch.target, 'digging resumes after the upgrade')
    assert.equal(lines.filter((m) => m.includes('pick upgrade started')).length, 1, `lines: ${JSON.stringify(lines)}`)
    assert.equal(lines.filter((m) => m.includes('pick upgrade done')).length, 1, `lines: ${JSON.stringify(lines)}`)
  })

  it('a short pack skips the upgrade and digs without delay (vmzq.20)', () => {
    const items = [{ name: 'wooden_pickaxe', count: 1 }, { name: 'cobblestone', count: 2 }]
    const bot = makeBot({ items })
    const ctx = { castle: castleState() }
    const real = fetch.deps.craftItem
    let calls = 0
    fetch.deps.craftItem = () => { calls++; return { done: false } }
    try {
      fetch(bot, ctx)
      assert.equal(calls, 0, 'cobble < 3: not due, never attempted')
      assert.ok(ctx.castleFetch.target, 'digging without delay')
    } finally { fetch.deps.craftItem = real }
  })

  it('a failed upgrade latches for the leg and the leg digs on wood (vmzq.20)', () => {
    const items = [{ name: 'wooden_pickaxe', count: 1 }, { name: 'cobblestone', count: 3 }, { name: 'oak_planks', count: 4 }]
    const bot = makeBot({ items })
    const ctx = { castle: castleState() }
    const real = fetch.deps.craftItem
    let calls = 0
    fetch.deps.craftItem = () => { calls++; return { done: false } }
    try {
      fetch(bot, ctx)
      fetch(bot, ctx)
      assert.equal(calls, 1, 'one attempt per leg')
      assert.equal(ctx.castleFetch.pickUpLogged, true)
      assert.ok(ctx.castleFetch.target, 'digging on wood anyway')
    } finally { fetch.deps.craftItem = real }
  })

  it('a pre-latch dug trench shifts one level on first probe, then holds (vmzq.20)', () => {
    const o = fetch.quarrySide(castleState(), 0)
    // Column 0 dug down to 62 with no latch (dug before the latch existed).
    const set = new Map([[`${o.x},63,${o.z}`, 'air'], [`${o.x + o.lx},63,${o.z + o.lz}`, 'air']])
    const bot = makeBot({ items: TOOLS(), set })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.deepEqual(ctx.castle.quarryBase[0], 63, 'first probe latches the dug floor')
    assert.equal(ctx.castleFetch.quarry.level[0], 63)
    const t = ctx.castleFetch.target
    assert.deepEqual([t.x, t.y, t.z], [o.x, 62, o.z], 'one level of stance-floor digging, bounded')
    ctx.castleFetch = null // leg 2: the latch holds, no further shift
    fetch(bot, ctx)
    assert.equal(ctx.castleFetch.quarry.level[0], 63)
    assert.deepEqual(ctx.castle.quarryBase[0], 63)
  })

  it('a moving facts text never releases the fetch hold before the bound (g0z.12 rig churn)', async () => {
    const items = TOOLS()
    const bot = makeBot({ items, under: (y) => (y <= 63 ? 'water' : 'air') })
    const ctx = { castle: castleState() }
    // Castle-around (owner 2026-11-13): every other kind dry, so a held
    // stone leaves no kind to fetch.
    ctx.castleFetchDry = new Set(Object.keys(blueprint.billOfMaterials(blueprint.blueprintOf(1).PLAN)).filter((k) => k !== 'stone'))
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
    fetch(bot, ctx)
    ctx.acquireHeld = { stone: Date.now() } // acquire failed too
    await goal.decide(bot, ctx)
    ctx.stepFail.castlefetch.text = 'known=none flipped' // text-keyed hold no longer matches
    ctx.stepStatus = 'done'
    assert.notEqual((await goal.decide(bot, ctx)).action, 'castlefetch')
    assert.equal(goal.MENU.castlefetch.feasible(goal.goalFacts(bot, ctx), bot, ctx), false)
  })

  it('missing fence: crafts it from planks + sticks', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'fence', left: 6 }; return 'fence-none' }
    const asked = []
    fetch.deps.craftItem = (bot, ctx, names, n) => { asked.push([names, n]); return 'running' }
    const bot = makeBot({ items: [{ name: 'oak_planks', count: 8 }, { name: 'stick', count: 4 }] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.equal(asked.length, 1)
    assert.deepEqual(asked[0][0], ['birch_fence', 'oak_fence'], 'birch first, no nether brick')
    assert.equal(asked[0][1], 3)
    assert.notEqual(ctx.stepStatus, 'failed:castlefetch-no-fence')
  })

  it('woodless fence leg: the expedition walks far, chops past NEED_LOGS and the leg clock, then ends done', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'fence', left: 6 }; return 'fence-batch' }
    fetch.deps.craftItem = () => ({ done: false, line: "can't make oak_fence: need 4 oak_planks (have 3)" })
    fetch.deps.gather = (b, c) => { c.stepStatus = 'failed:no-trees' }
    const acqMod = require('../src/behaviours/acquire')
    const real = acqMod.acquire
    const items = [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 4 }]
    const bot = makeBot({ items })
    const start = bot.entity.position
    let ticks = 0
    acqMod.acquire = (b, c) => {
      c.acquire = c.acquire || {}
      if (++ticks > 8) return 'done'
      c.acquire.expedition = 'birch_log' // explore rays outward, chopping on the way
      b.entity.position = pos(start.x + 10 * ticks, 64, start.z)
      add(items, 'birch_log', 3)
      return 'running'
    }
    try {
      const ctx = { castle: castleState() }
      fetch(bot, ctx) // gather: no trees near -> expedition
      for (let i = 0; i < 8; i++) {
        fetch(bot, ctx)
        if (ctx.castleFetch) ctx.castleFetch.t0 -= fetch.LEG_MAX_MS // the batch-yield clock runs out
        assert.ok(!/^failed/.test(ctx.stepStatus || ''), `tick ${i}: ${ctx.stepStatus}`)
      }
      assert.ok(bot.entity.position.x - start.x > 64, 'walked out past 64')
      assert.ok(count(items, 'birch_log') >= 14, 'past NEED_LOGS, still the expedition')
      assert.ok(ctx.castleFetch.spend.walk > 0, 'leg-over walk counter sees the expedition')
      fetch(bot, ctx) // acquire done -> acquireDone
      fetch(bot, ctx)
      assert.equal(ctx.stepStatus, 'done')
    } finally { acqMod.acquire = real }
  })

  it('missing planks with nothing to craft: chops logs through gather', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'planks', left: 20 }; return 'planks-none' }
    fetch.deps.craftItem = () => ({ done: false, line: 'need 1 log' })
    let chopped = 0
    fetch.deps.gather = (bot, ctx) => { chopped++; ctx.stepStatus = 'running' }
    const bot = makeBot({ items: [] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    fetch(bot, ctx)
    assert.equal(chopped, 2)
  })

  it('torch without coal above the reserve fails instead of spinning', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'torch', left: 5 }; return 'torch-none' }
    let crafted = 0
    fetch.deps.craftItem = () => { crafted++; return 'running' }
    const bot = makeBot({ items: [{ name: 'coal', count: 4 }, { name: 'stick', count: 4 }] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.equal(crafted, 0, 'coal at the smelting floor is never torched')
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-torch')
  })

  it('pick breaks mid-batch: leg ends, equip rearms with the reserved cobble + sticks, then the fetch resumes', async () => {
    const set = new Map([[`${SITE.x - 5},${SITE.y},${SITE.z - 5}`, 'stone'], [`${SITE.x - 6},${SITE.y},${SITE.z - 5}`, 'stone']])
    const items = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }, { name: 'cobblestone', count: 16 }, { name: 'stick', count: 4 }, { name: 'crafting_table', count: 1 }]
    const bot = makeBot({ items, set })
    const ctx = { castle: castleState() }
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
    items.splice(0, 1) // the pickaxe breaks
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    assert.equal((await goal.decide(bot, ctx)).action, 'equip', 'rearm first')
    assert.ok(count(items, 'cobblestone') >= 3 && count(items, 'stick') >= 2, 'tool inputs retained')
    items.unshift({ name: 'stone_pickaxe', count: 1 }) // equip landed it
    ctx.stepStatus = 'done'
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch', 'back to the stone')
  })

  it('the castle lays birch planks first when it has them', () => {
    const bot = makeBot({ items: [{ name: 'oak_planks', count: 20 }, { name: 'birch_planks', count: 20 }] })
    assert.equal(castleMod.findItem(bot, 'planks').name, 'birch_planks')
    assert.equal(castleMod.findItem(makeBot({ items: [{ name: 'oak_planks', count: 20 }] }), 'planks').name, 'oak_planks')
  })
})

describe('castlefetch give-ups and guards (g0z.4 revmux 01)', () => {
  const realCraft = fetch.deps.craftItem
  const realGather = fetch.deps.gather
  const realFact = castleMod.menuFact
  afterEach(() => {
    fetch.deps.craftItem = realCraft
    fetch.deps.gather = realGather
    castleMod.menuFact = realFact
  })

  it('a running fetch keeps the castle step off the model menu too', () => {
    const items = [...TOOLS(), { name: 'cobblestone', count: 24 + 20 }]
    const bot = makeBot({ items })
    const running = { castle: castleState(), step: 'castlefetch', stepStatus: 'running' }
    const facts = goal.goalFacts(bot, running)
    assert.equal(facts.castle, 'stone-batch')
    assert.equal(goal.MENU.castle.feasible(facts, bot, running), false)
    assert.equal(goal.MENU.castlefetch.feasible(facts, bot, running), true)
    assert.equal(goal.MENU.castle.feasible(facts, bot, { castle: castleState() }), true, 'no fetch running: the castle lays')
  })

  it('a craft failure with a full log load fails (holds) instead of chopping into an instant done', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'door', left: 1 }; return 'door-none' }
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    let chopped = 0
    fetch.deps.gather = () => { chopped++ }
    const bot = makeBot({ items: [{ name: 'oak_log', count: 14 }] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, undefined, 'idkcraft-8njf: the first table failure re-crafts')
    fetch(bot, ctx)
    assert.equal(chopped, 0)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-craft-door')
  })

  it('a table craft failure retries once with a fresh table before the leg fails (idkcraft-8njf)', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'stairs', left: 16 }; return 'stairs-none' }
    const lines = ["can't reach the crafting table", 'need a crafting table']
    let calls = 0
    fetch.deps.craftItem = () => ({ done: false, line: lines[calls++] })
    const bot = makeBot({ items: [...TOOLS(), { name: 'cobblestone', count: 200 }, { name: 'oak_planks', count: 16 }] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.equal(calls, 1)
    assert.equal(ctx.stepStatus, undefined, 'the leg stays on for a fresh craft run')
    fetch(bot, ctx)
    assert.equal(calls, 2, 'one retry per leg')
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stairs')
  })

  it('v2: a stairs craft still out after the retry mines a stone batch instead of failing (idkcraft-8njf)', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'stairs', left: 16 }; return 'stairs-none' }
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    const bot = makeBot({ items: [...TOOLS(), { name: 'cobblestone', count: 200 }, { name: 'oak_planks', count: 16 }] })
    const mined = []
    bot.mine = (names, count) => { mined.push(count); return new Promise(() => {}) }
    bot.entity.position = pos(500, 64, 500) // outside the site guard: the mine arms at once
    const ctx = { castle: castleState() }
    for (let i = 0; i < 40 && mined.length === 0 && !ctx.stepStatus; i++) fetch(bot, ctx)
    assert.equal(ctx.stepStatus, undefined, 'no failed:castlefetch-no-stairs hold')
    assert.ok(ctx.castleFetch && ctx.castleFetch.craftOut, 'the leg runs on as a dig leg')
    assert.deepEqual(mined, [16], 'one stone batch for the stairs shortfall')
    // The next leg (the batch landed 'done'): no second batch until a stairs craft lands.
    ctx.castleFetch = null
    ctx.castleFetchInFlight = false
    ctx.castleFetchMine = false
    for (let i = 0; i < 5 && !ctx.stepStatus; i++) fetch(bot, ctx)
    assert.deepEqual(mined, [16], 'one batch per craft success')
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stairs', 'a table refused for good reaches the hold')
  })

  it('a landed stairs craft re-arms the v2 mine fallback (idkcraft-8njf)', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'stairs', left: 16 }; return 'stairs-none' }
    fetch.deps.craftItem = () => ({ done: true })
    const bot = makeBot({ items: [...TOOLS(), { name: 'cobblestone', count: 200 }, { name: 'oak_planks', count: 16 }] })
    const ctx = { castle: castleState(), castleStairsMines: 1 }
    fetch(bot, ctx)
    assert.equal(ctx.castleStairsMines, 0)
  })

  it('v1: a stairs craft still out after the retry fails as before (idkcraft-8njf)', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'stairs', left: 16 }; return 'stairs-none' }
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    const bot = makeBot({ items: [...TOOLS(), { name: 'cobblestone', count: 200 }, { name: 'oak_planks', count: 16 }] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stairs')
  })

  it('a non-table craft failure never retries (idkcraft-8njf)', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'door', left: 1 }; return 'door-none' }
    fetch.deps.craftItem = () => ({ done: false, line: 'need 6 planks' })
    const bot = makeBot({ items: [{ name: 'oak_log', count: 14 }] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-craft-door')
  })

  // Stairs table fund (idkcraft-vf8e.8): the stairs recipe needs a
  // table, so a stairs leg draws ONE table's worth from the chest (a
  // table, else the missing planks up to 4, else 1 log) — or chops the
  // log — instead of failing into the hold while wood sits in reach.
  const stairsWord = (bot, ctx) => { ctx.castleWord = { kind: 'stairs', left: 16 }; return 'stairs-none' }
  const stairsPack = () => [...TOOLS(), { name: 'cobblestone', count: 200 }]
  const stairsBot = ({ items, chest }) => {
    const set = new Map([[`${SITE.x},${SITE.y},${SITE.z}`, 'chest']])
    const bot = makeBot({ items, set, chest, at: pos(SITE.x + 1.5, 64, SITE.z - 0.5) })
    bot.registry.itemsByName.cobblestone_stairs = {}
    bot.registry.itemsByName.crafting_table = {}
    return bot
  }

  it('stairs: a chest table funds the craft — withdraws exactly 1, craftItem runs next tick (vf8e.8)', async () => {
    castleMod.menuFact = stairsWord
    const asked = []
    fetch.deps.craftItem = (b, c, names, n) => { asked.push([names, n]); return 'running' }
    const items = stairsPack()
    const chest = [{ name: 'crafting_table', count: 5 }]
    const bot = stairsBot({ items, chest })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    for (let i = 0; i < 10; i++) await settle()
    assert.equal(count(items, 'crafting_table'), 1, 'draws the table, not the stairs need')
    assert.equal(chest[0].count, 4)
    assert.deepEqual(asked, [], 'chestTick owns the tick')
    fetch(bot, ctx)
    assert.deepEqual(asked, [[['cobblestone_stairs'], 4]], 'craft runs next tick')
  })

  it('stairs: no cobble but planks on hand -> crafts wood stairs from the pack (prod 2026-11-14)', () => {
    castleMod.menuFact = stairsWord
    const asked = []
    fetch.deps.craftItem = (b, c, names, n) => { asked.push([names, n]); return 'running' }
    const bot = stairsBot({ items: [...TOOLS(), { name: 'oak_planks', count: 40 }, { name: 'crafting_table', count: 1 }], chest: [] })
    bot.registry.itemsByName.oak_planks = {}
    fetch(bot, { castle: castleState() })
    assert.deepEqual(asked, [[['oak_stairs'], 4]])
  })

  it('stairs: chest logs fund the table — withdraws 1 log (vf8e.8)', async () => {
    castleMod.menuFact = stairsWord
    fetch.deps.craftItem = () => { throw new Error('craft must not run on the chest tick') }
    const items = stairsPack()
    const chest = [{ name: 'oak_log', count: 3 }]
    const bot = stairsBot({ items, chest })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    for (let i = 0; i < 10; i++) await settle()
    assert.equal(count(items, 'oak_log'), 1)
    assert.equal(chest[0].count, 2)
  })

  it('stairs: a pack table means no chest draw (vf8e.8)', async () => {
    castleMod.menuFact = stairsWord
    const items = [...stairsPack(), { name: 'crafting_table', count: 1 }]
    const chest = [{ name: 'crafting_table', count: 1 }, { name: 'oak_log', count: 5 }]
    const bot = stairsBot({ items, chest })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    for (let i = 0; i < 10; i++) await settle()
    assert.deepEqual(bot.calls.withdraw, [], 'the table fund stays in the chest')
    assert.equal(count(items, 'crafting_table'), 1)
    assert.equal(chest[0].count, 1)
    assert.equal(chest[1].count, 5)
  })

  it('stairs: no chest and no wood — the table failure gathers a log instead of holding (vf8e.8)', () => {
    castleMod.menuFact = stairsWord
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    let chopped = 0
    fetch.deps.gather = () => { chopped++ }
    const bot = makeBot({ items: stairsPack() })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    fetch(bot, ctx)
    assert.equal(chopped, 1)
    assert.equal(ctx.stepStatus, undefined)
  })

  it('stairs: wood landed mid-leg re-crafts next tick instead of holding (vf8e.8 verifier P2)', () => {
    castleMod.menuFact = stairsWord
    let calls = 0
    fetch.deps.craftItem = () => { calls++; return { done: false, line: 'need a crafting table' } }
    const items = stairsPack()
    fetch.deps.gather = () => {
      const it = items.find((i) => i.name === 'oak_log')
      if (it) it.count++
      else items.push({ name: 'oak_log', count: 1 })
    }
    const bot = makeBot({ items })
    const ctx = { castle: castleState() }
    fetch(bot, ctx) // craft fails once: the table retry
    fetch(bot, ctx) // craft fails twice: craftOut; gather chops the first log
    fetch(bot, ctx) // funded now: the out flags clear instead of holding
    fetch(bot, ctx) // craft retries with the wood on hand
    assert.equal(calls, 3, 'the retry runs instead of failed:castlefetch-no-stairs')
    assert.equal(ctx.stepStatus, undefined)
  })

  it('stairs: gather ending no-trees names NO_WOOD and fails into the hold (vf8e.8)', () => {
    castleMod.menuFact = stairsWord
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    fetch.deps.gather = (b, c) => { c.stepStatus = 'failed:no-trees' }
    const bot = makeBot({ items: stairsPack() })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    fetch(bot, ctx)
    assert.notEqual(ctx.castle.status, 'no wood within 64 — drop logs in the castle chest', 'no owner ask before the expedition')
    fetch(bot, ctx) // the acquire expedition fails (no mine on the fake)
    assert.equal(ctx.castle.status, 'no wood within 64 — drop logs in the castle chest')
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stairs')
  })

  it('stairs: a full log load that cannot table fails into the hold, never a craft string (vf8e.8)', () => {
    castleMod.menuFact = stairsWord
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    let chopped = 0
    fetch.deps.gather = () => { chopped++ }
    const bot = makeBot({ items: [...stairsPack(), { name: 'oak_log', count: 14 }] })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    fetch(bot, ctx)
    assert.equal(chopped, 0)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stairs')
  })

  it('stairs: a reachable standing table means no chest draw (vf8e.8 revmux 01 core-4)', async () => {
    castleMod.menuFact = stairsWord
    const craftany = require('../src/behaviours/craftany')
    const origStanding = craftany.standingTable
    craftany.standingTable = () => ({ block: {}, pos: {} })
    try {
      const items = stairsPack()
      const chest = [{ name: 'crafting_table', count: 1 }, { name: 'oak_log', count: 5 }]
      const bot = stairsBot({ items, chest })
      const ctx = { castle: castleState() }
      fetch(bot, ctx)
      for (let i = 0; i < 10; i++) await settle()
      assert.deepEqual(bot.calls.withdraw, [], 'the reachable table covers the fund')
      assert.equal(chest[0].count, 1)
      assert.equal(chest[1].count, 5)
    } finally {
      craftany.standingTable = origStanding
    }
  })

  it('v2: an unfunded table chops its log at once, no stone batch first (idkcraft-stairs)', async () => {
    castleMod.menuFact = stairsWord
    const wasBody = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    try {
      const mined = []
      // 3 planks (any mix) fund no table.
      const bot = makeBot({ items: [...stairsPack(), { name: 'oak_planks', count: 2 }, { name: 'spruce_planks', count: 1 }] })
      bot.equip = async (item) => { bot.heldItem = item }
      bot.mine = (names, count) => { mined.push(count); return new Promise(() => {}) }
      bot.entity.position = pos(500, 64, 500)
      let chopped = 0
      fetch.deps.gather = () => { chopped++ }
      const ctx = { castle: castleState() }
      for (let i = 0; i < 4 && chopped === 0; i++) { fetch(bot, ctx); await settle() }
      assert.deepEqual(mined, [], 'stone never funds a table')
      assert.equal(chopped, 1, 'the unfunded v2 leg chops instead of holding')
      assert.equal(ctx.stepStatus, undefined)
    } finally {
      process.env.BOT_BODY = wasBody
    }
  })

  it('a dropped craft line surfaces as a classified log line (idkcraft-pdjx)', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'door', left: 1 }; return 'door-none' }
    fetch.deps.craftItem = () => ({ done: false, line: 'need a crafting table' })
    const bot = makeBot({ items: [{ name: 'oak_log', count: 14 }] })
    const ctx = { castle: castleState() }
    const lines = []
    const origLog = console.log
    console.log = (m) => { lines.push(String(m)) }
    try {
      fetch(bot, ctx)
      fetch(bot, ctx) // idkcraft-8njf: the table retry first
    } finally {
      console.log = origLog
    }
    assert.equal(ctx.stepStatus, 'failed:castlefetch-craft-door')
    assert.ok(lines.some((l) => l === 'castlefetch door: craft failed: need a crafting table'), JSON.stringify(lines))
  })

  it('a craft failure without a line stays quiet (idkcraft-pdjx)', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'door', left: 1 }; return 'door-none' }
    fetch.deps.craftItem = () => ({ done: false })
    const bot = makeBot({ items: [{ name: 'oak_log', count: 14 }] })
    const ctx = { castle: castleState() }
    const lines = []
    const origLog = console.log
    console.log = (m) => { lines.push(String(m)) }
    try {
      fetch(bot, ctx)
    } finally {
      console.log = origLog
    }
    assert.equal(ctx.stepStatus, 'failed:castlefetch-craft-door')
    assert.ok(!lines.some((l) => l.includes('craft failed')), JSON.stringify(lines))
  })

  // Buried / deep stone is never an exposed-stone target: the trench (g0z.15)
  // is the only way down.
  const quarrying = (ctx) => ctx.stepStatus === undefined && ctx.castleFetch.target && ctx.castleFetch.target.quarry === true

  it('buried stone is never a target (no shaft digging)', () => {
    const set = new Map([[`${SITE.x - 8},${SITE.y - 2},${SITE.z - 8}`, 'stone']]) // dirt all around
    const bot = makeBot({ items: TOOLS(), set })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.ok(quarrying(ctx))
  })

  it('an exposed cave wall far below the feet is never a target (revmux 02)', () => {
    const set = new Map([[`${SITE.x - 8},${SITE.y - 10},${SITE.z - 8}`, 'stone'], [`${SITE.x - 7},${SITE.y - 10},${SITE.z - 8}`, 'cave_air']])
    const bot = makeBot({ items: TOOLS(), set })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.ok(quarrying(ctx))
  })

  it('the stone window is anchored on the site, not the feet: a bot down in its pit never picks deeper (revmux 03)', () => {
    const deep = `${SITE.x - 8},${SITE.y - 4},${SITE.z - 8}`
    const set = new Map([[deep, 'stone'], [`${SITE.x - 8},${SITE.y - 3},${SITE.z - 8}`, 'air']])
    const bot = makeBot({ items: TOOLS(), set, at: pos(SITE.x - 6.5, SITE.y - 3, SITE.z - 7.5) }) // standing 3 down
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    assert.ok(quarrying(ctx))
  })

  it('the dig re-checks the stance rules at dig time: a submerged target is skipped, not dug', async () => {
    const tx = SITE.x - 5
    const tz = SITE.z - 5
    const set = new Map([[`${tx},${SITE.y},${tz}`, 'stone'], [`${tx},${SITE.y + 1},${tz}`, 'water']])
    const bot = makeBot({ items: TOOLS(), set })
    const ctx = { castle: castleState(), castleFetch: { kind: 'stone', chestDone: true, skips: 0, noGain: 0, skip: new Set(), target: { x: tx, y: SITE.y, z: tz, k: `${tx},${SITE.y},${tz}`, waits: 0 } } }
    fetch(bot, ctx)
    await settle()
    assert.equal(bot.calls.dig.length, 0)
    assert.ok(ctx.castleFetch.skip.has(`${tx},${SITE.y},${tz}`))
  })

  it('a stone the walk never closes in on is skipped; three skips fail unreachable', () => {
    const set = new Map()
    for (let i = 0; i < 3; i++) set.set(`${SITE.x - 10 - i * 2},${SITE.y},${SITE.z - 10}`, 'stone')
    const bot = makeBot({ items: TOOLS(), set }) // never moves
    const ctx = { castle: castleState() }
    for (let i = 0; i < 200 && ctx.stepStatus == null; i++) fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-unreachable')
    assert.equal(bot.calls.dig.length, 0)
  })

  it('digs that never grow the cobble count fail dig-stall', async () => {
    const tx = SITE.x - 5
    const tz = SITE.z - 5
    const set = new Map([[`${tx},${SITE.y},${tz}`, 'stone']])
    const bot = makeBot({ items: TOOLS(), set })
    bot.dig = async (b) => { bot.calls.dig.push(b.position) } // ghost dig: block stays, no drop
    const ctx = { castle: castleState() }
    for (let i = 0; i < 20 && ctx.stepStatus == null; i++) { fetch(bot, ctx); await settle(); await settle() }
    assert.equal(ctx.stepStatus, 'failed:castlefetch-dig-stall')
    assert.equal(bot.calls.dig.length, 8) // NOGAIN_STRIKES (neuc.51)
  })

  it('neuc.51: a stone dug below the feet walks into its hole for the drop, then digs on', async () => {
    const tx = SITE.x - 5
    const tz = SITE.z - 5
    const set = new Map([[`${tx},${SITE.y - 1},${tz}`, 'stone']])
    const bot = makeBot({ items: TOOLS(), set }) // feet at SITE.y, one column over
    bot.dig = async (b) => { bot.calls.dig.push(b.position); set.set(`${b.position.x},${b.position.y},${b.position.z}`, 'air') } // drop rests in the hole
    const ctx = { castle: castleState() }
    fetch(bot, ctx); await settle(); await settle()
    assert.equal(bot.calls.dig.length, 1)
    fetch(bot, ctx)
    const g = bot.calls.goals[bot.calls.goals.length - 1]
    assert.deepEqual([g.x, g.y, g.z, g.rangeSq], [tx, SITE.y - 1, tz, 0], 'walks into the hole')
    bot.entity.position = pos(tx + 0.5, SITE.y - 1, tz + 0.5)
    fetch(bot, ctx)
    assert.equal(ctx.castleFetch ? ctx.castleFetch.pickup : null, null, 'in the hole: the step is over')
  })

  it('neuc.51: a hole the walk never reaches gives up after PICKUP_WAITS and digs on', async () => {
    const tx = SITE.x - 5
    const tz = SITE.z - 5
    const set = new Map([[`${tx},${SITE.y - 1},${tz}`, 'stone'], [`${tx - 1},${SITE.y},${tz}`, 'stone']])
    const bot = makeBot({ items: TOOLS(), set }) // never moves
    bot.dig = async (b) => { bot.calls.dig.push(b.position); set.set(`${b.position.x},${b.position.y},${b.position.z}`, 'air') }
    const ctx = { castle: castleState() }
    fetch(bot, ctx); await settle(); await settle()
    assert.ok(ctx.castleFetch.pickup)
    for (let i = 0; i < 12 && ctx.castleFetch && ctx.castleFetch.pickup; i++) { fetch(bot, ctx); await settle() }
    assert.equal(ctx.castleFetch.pickup, null, 'the hole walk gave up')
    fetch(bot, ctx)
    assert.ok(ctx.castleFetch.target, 'the leg picks its next stone')
  })

  it('neuc.51: a below-feet drop already in the pack skips the hole walk', async () => {
    const tx = SITE.x - 5
    const tz = SITE.z - 5
    const set = new Map([[`${tx},${SITE.y - 1},${tz}`, 'stone'], [`${tx - 1},${SITE.y},${tz}`, 'stone']])
    const bot = makeBot({ items: TOOLS(), set }) // the default dig puts the cobble in the pack
    const ctx = { castle: castleState() }
    fetch(bot, ctx); await settle(); await settle()
    fetch(bot, ctx)
    assert.ok(!bot.calls.goals.some((g) => g.y === SITE.y - 1 && g.rangeSq === 0), 'no hole walk')
    assert.equal(ctx.castleFetch.pickup, null)
  })

  it('neuc.51: trench cobble crafted away mid-leg (stairs) is no dig-stall', async () => {
    const items = TOOLS()
    const bot = makeBot({ items, under: (y) => (y <= 63 ? 'stone' : 'air') })
    const realDig = bot.dig
    bot.dig = async (b) => { await realDig(b); const c = items.find((i) => i.name === 'cobblestone'); if (c && c.count >= 6) c.count -= 6 } // the stairs craft at every 6
    const ctx = { castle: castleState() }
    for (let i = 0; i < 300 && ctx.stepStatus == null; i++) {
      fetch(bot, ctx)
      const t = ctx.castleFetch && ctx.castleFetch.target
      if (t) bot.entity.position = t.stance ? pos(t.stance.x + 0.5, t.stance.y, t.stance.z + 0.5) : pos(t.x + 0.5, t.y + 1, t.z + 0.5)
      await settle(); await settle()
    }
    assert.notEqual(ctx.stepStatus, 'failed:castlefetch-dig-stall')
    assert.ok(bot.calls.dig.length > 40, `dug ${bot.calls.dig.length}`)
  })

  it('a chest the walk never reaches falls through to the next source', () => {
    const set = new Map([[`${SITE.x + 10},${SITE.y},${SITE.z + 10}`, 'chest'], [`${SITE.x - 5},${SITE.y},${SITE.z - 5}`, 'stone']])
    const bot = makeBot({ items: TOOLS(), set, chest: [{ name: 'cobblestone', count: 64 }] })
    const ctx = { castle: castleState() }
    for (let i = 0; i < 40 && !(ctx.castleFetch && ctx.castleFetch.chestDone); i++) fetch(bot, ctx)
    assert.ok(ctx.castleFetch.chestDone)
    assert.equal(bot.calls.opens.length, 0)
  })
})

describe('castle v2 materials: frame logs and the chest (g0z.12)', () => {
  const realCraft = fetch.deps.craftItem
  const realGather = fetch.deps.gather
  const realFact = castleMod.menuFact
  afterEach(() => {
    fetch.deps.craftItem = realCraft
    fetch.deps.gather = realGather
    castleMod.menuFact = realFact
  })
  const LAID = { stone: 'cobblestone', planks: 'oak_planks', torch: 'torch', frame: 'oak_log', chest: 'chest' }
  // A v2 world laid up to (not including) the first cell of `kind`.
  function upTo(kind) {
    const set = new Map()
    for (const c of blueprint.absPlan(SITE, 0, 2).cells) {
      if (c.kind === kind) break
      if (LAID[c.kind]) set.set(`${c.x},${c.y},${c.z}`, LAID[c.kind])
    }
    return set
  }

  it('the frame batch is one gather load (gather stops at NEED_LOGS)', () => {
    assert.equal(castleMod.batchOf('frame'), goal.NEED_LOGS)
    assert.equal(fetch.FETCH.frame, goal.NEED_LOGS)
    assert.equal(castleMod.batchOf('stone'), castleMod.BATCH)
  })

  it('frame-none -> castlefetch chops logs; a full load reads frame-batch and the castle lays it (never crafted to planks)', async () => {
    const set = upTo('frame')
    const items = TOOLS()
    const ctx = { castle: castleState({ blueprintVersion: 2 }) }
    assert.equal(goal.goalFacts(makeBot({ items, set }), ctx).castle, 'frame-none')
    assert.equal((await goal.decide(makeBot({ items, set }), ctx)).action, 'castlefetch')
    let chopped = 0
    fetch.deps.gather = (bot, c) => { chopped++; c.stepStatus = 'running' }
    fetch.deps.craftItem = () => { throw new Error('frame is never crafted') }
    fetch(makeBot({ items, set }), ctx)
    assert.equal(chopped, 1)
    items.push({ name: 'oak_log', count: goal.NEED_LOGS }) // gather's 'done' load
    const bot = makeBot({ items, set })
    const full = { castle: castleState({ blueprintVersion: 2 }) }
    const facts = goal.goalFacts(bot, full)
    assert.equal(facts.castle, 'frame-batch')
    assert.equal(goal.MENU.craft.feasible(facts, bot, full), false, 'the craft step leaves frame logs alone')
    assert.equal((await goal.decide(bot, full)).action, 'castle')
    assert.equal(castleMod.findItem(bot, 'frame').name, 'oak_log')
  })

  it('frame from the castle chest: logs withdraw one per beam', async () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'frame', left: 70 }; return 'frame-none' }
    const set = new Map([[`${SITE.x},${SITE.y},${SITE.z}`, 'chest']])
    const items = []
    const bot = makeBot({ items, set, chest: [{ name: 'oak_log', count: 64 }], at: pos(SITE.x + 1.5, 64, SITE.z - 0.5) })
    const ctx = { castle: castleState({ blueprintVersion: 2 }) }
    fetch(bot, ctx)
    await settle(); await settle()
    assert.equal(count(items, 'oak_log'), goal.NEED_LOGS)
  })

  it('chest-none: crafts one chest; with nothing to craft from it chops logs', () => {
    castleMod.menuFact = (bot, ctx) => { ctx.castleWord = { kind: 'chest', left: 1 }; return 'chest-none' }
    const asked = []
    fetch.deps.craftItem = (bot, ctx, names, n) => { asked.push([names, n]); return 'running' }
    const ctx = { castle: castleState({ blueprintVersion: 2 }) }
    fetch(makeBot({ items: [{ name: 'oak_planks', count: 8 }] }), ctx)
    assert.deepEqual(asked, [[['chest'], 1]])
    fetch.deps.craftItem = () => ({ done: false, line: 'need 8 planks' })
    let chopped = 0
    fetch.deps.gather = (bot, c) => { chopped++; c.stepStatus = 'running' }
    const bare = { castle: castleState({ blueprintVersion: 2 }) }
    fetch(makeBot({ items: [] }), bare)
    assert.equal(chopped, 1)
    fetch.deps.gather = () => { chopped++ }
    const full = { castle: castleState({ blueprintVersion: 2 }) }
    fetch(makeBot({ items: [{ name: 'oak_log', count: goal.NEED_LOGS }] }), full)
    assert.equal(full.stepStatus, 'failed:castlefetch-craft-chest', 'a full load that cannot craft holds, not chops')
  })

  it('chest on hand reads chest-batch (a 1-cell remainder)', () => {
    const set = upTo('chest')
    const bot = makeBot({ items: [{ name: 'chest', count: 1 }], set })
    assert.equal(goal.goalFacts(bot, { castle: castleState({ blueprintVersion: 2 }) }).castle, 'chest-batch')
  })
})

describe('castlefetch at the site: walk, quarry, prep word, infill run (g0z.15)', () => {
  it('a far body walks to the site and digs the exposed stone there (prod: instant no-stone)', async () => {
    const site = { x: 100, y: 80, z: 200 }
    const sx = site.x - 5
    const sz = site.z - 5
    const set = new Map([[`${sx},80,${sz}`, 'stone']])
    const bot = makeBot({ items: TOOLS(), set, at: pos(site.x - 40, 64, site.z) })
    const ctx = { castle: castleState({ site }) }
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, undefined, 'no instant failure')
    assert.equal(bot.calls.dig.length, 0)
    const g = bot.calls.goals[bot.calls.goals.length - 1]
    assert.ok(g && Math.hypot(g.x - (site.x + 5), g.z - (site.z + 5)) < 1, 'walks to the site')
    bot.entity.position = pos(sx + 1.5, 80, sz + 0.5)
    fetch(bot, ctx) // arrival: the castle chest is looked up first
    fetch(bot, ctx)
    await settle(); await settle()
    assert.deepEqual(bot.calls.dig.map((p) => [p.x, p.y, p.z]), [[sx, 80, sz]])
  })

  it('stone under 3 dirt: a trench beside the site, staircase down, one chat line, batch met', async () => {
    const items = TOOLS()
    const bot = makeBot({ items, under: (y) => (y <= 60 ? 'stone' : y <= 63 ? 'dirt' : 'air') })
    const ctx = { castle: castleState() }
    for (let i = 0; i < 2000 && ctx.stepStatus == null; i++) {
      fetch(bot, ctx)
      const t = ctx.castleFetch && ctx.castleFetch.target
      if (t) bot.entity.position = t.stance ? pos(t.stance.x + 0.5, t.stance.y, t.stance.z + 0.5) : pos(t.x + 0.5, t.y + 1, t.z + 0.5) // the walk lands next to it
      await settle(); await settle()
    }
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(count(items, 'cobblestone') >= 64 + 16)
    assert.equal(bot.chats.length, 1)
    const digs = bot.calls.dig
    assert.ok(digs.every((p) => !fetch.onSite(ctx.castle, p, 2)), 'never the castle or its margin')
    assert.ok(digs.every((p) => p.y >= SITE.y - 6), 'never deeper than the trench floor')
    assert.deepEqual([digs[0].x, digs[0].y, digs[0].z], [SITE.x - 4, SITE.y - 1, SITE.z + 2], 'side 0, column 0, the sod first')
    // A staircase: each column's floor is at most one below the previous.
    const floor = new Map()
    for (const p of digs) floor.set(p.x, Math.min(floor.has(p.x) ? floor.get(p.x) : Infinity, p.y))
    const xs = [...floor.keys()].sort((a, b) => b - a)
    for (let i = 1; i < xs.length; i++) assert.ok(floor.get(xs[i - 1]) - floor.get(xs[i]) <= 1)
  })

  it('revmux 01: a trench stance block is never an exposed-stone target; a dead side lives one leg only', () => {
    const under = (y) => (y <= 62 ? 'stone' : y <= 63 ? 'dirt' : 'air') // one sod over stone
    const set = new Map([[`${SITE.x - 4},63,${SITE.z + 2}`, 'air'], [`${SITE.x - 4},63,${SITE.z + 3}`, 'air'], [`${SITE.x - 4},62,${SITE.z + 2}`, 'stone']]) // column 0 dug, its stance floor exposed (findBlocks sees set only)
    const bot = makeBot({ items: TOOLS(), set, under })
    // The leg that dug column 0 latched the frame first (vmzq.20 quarryBase):
    // a resumed trench reuses it instead of re-probing the dug floor.
    const ctx = { castle: castleState({ quarryBase: [64, null, null, null] }) }
    fetch(bot, ctx)
    const t = ctx.castleFetch.target
    assert.ok(t.quarry, 'the exposed column-0 floor stone is the trench, not a pick')
    assert.deepEqual([t.x, t.y, t.z], [SITE.x - 5, 63, SITE.z + 2], 'column 1 next')
    // Side 0 under water this leg: the next leg looks again.
    set.set(`${SITE.x - 5},64,${SITE.z + 2}`, 'water')
    ctx.castleFetch.target = null
    fetch(bot, ctx)
    assert.ok(ctx.castleFetch.target.x > SITE.x, 'side 0 dead this leg')
    set.delete(`${SITE.x - 5},64,${SITE.z + 2}`)
    ctx.castleFetch = null
    fetch(bot, ctx)
    assert.equal(ctx.castleFetch.target.x, SITE.x - 5, 'a new leg retries side 0')
  })

  it('trench dirt is dug bare-handed, stone with the pickaxe (rig: the pick wore out on sod)', async () => {
    const items = TOOLS()
    const bot = makeBot({ items, under: (y) => (y <= 62 ? 'stone' : y <= 63 ? 'dirt' : 'air') })
    const held = []
    bot.equip = async (it) => { bot.heldItem = it; held.push('equip') }
    bot.unequip = async () => { bot.heldItem = null; held.push('unequip') }
    const realDig = bot.dig
    const dug = []
    bot.dig = async (b) => { dug.push([b.name, bot.heldItem ? bot.heldItem.name : 'hand']); await realDig(b) }
    const ctx = { castle: castleState() }
    for (let i = 0; i < 12; i++) {
      fetch(bot, ctx)
      const t = ctx.castleFetch && ctx.castleFetch.target
      if (t) bot.entity.position = t.stance ? pos(t.stance.x + 0.5, t.stance.y, t.stance.z + 0.5) : pos(t.x + 0.5, t.y + 1, t.z + 0.5)
      await settle(); await settle()
    }
    assert.ok(dug.some(([n]) => n === 'stone') && dug.some(([n]) => n === 'dirt'))
    for (const [n, h] of dug) assert.equal(h, n === 'stone' ? 'stone_pickaxe' : 'hand', `${n} with ${h}`)
  })

  it('revmux 01: a path block in the trench is stepped around, the side lives', () => {
    const set = new Map([[`${SITE.x - 4},63,${SITE.z + 2}`, 'dirt_path']])
    const bot = makeBot({ items: TOOLS(), set })
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    const t = ctx.castleFetch.target
    assert.deepEqual([t.x, t.y, t.z], [SITE.x - 4, 63, SITE.z + 3])
  })

  it('revmux 01 (vmzq.25): a stepped-around path is never a stance; it stays, the leg digs on', async () => {
    const path = `${SITE.x - 4},63,${SITE.z + 2}`
    const set = new Map([[path, 'dirt_path']])
    const bot = makeBot({ items: TOOLS(), set, under: (y) => (y <= 60 ? 'stone' : y <= 63 ? 'dirt' : 'air') })
    const ctx = { castle: castleState() }
    const stances = []
    for (let i = 0; i < 60 && ctx.stepStatus == null; i++) {
      fetch(bot, ctx)
      const t = ctx.castleFetch && ctx.castleFetch.target
      if (t && t.stance) stances.push(`${t.stance.x},${t.stance.y},${t.stance.z}`)
      if (t) bot.entity.position = t.stance ? pos(t.stance.x + 0.5, t.stance.y, t.stance.z + 0.5) : pos(t.x + 0.5, t.y + 1, t.z + 0.5)
      await settle(); await settle()
    }
    assert.ok(!stances.includes(path), 'the path cell is never walked into')
    assert.equal(set.get(path), 'dirt_path', 'the path stands')
    assert.ok(bot.calls.dig.some((p) => p.x === SITE.x - 5 && p.z === SITE.z + 2), 'column 1 lane 0 is dug')
    assert.equal(ctx.stepStatus, undefined, 'no unreachable fail')
  })

  it('revmux 02 (vmzq.25): a path in a stance head slot is never walked under; it stays', async () => {
    const path = `${SITE.x - 4},64,${SITE.z + 3}` // column 0 lane 1, floor(0) + 1
    const set = new Map([[path, 'dirt_path']])
    const bot = makeBot({ items: TOOLS(), set, under: (y) => (y <= 60 ? 'stone' : y <= 63 ? 'dirt' : 'air') })
    const ctx = { castle: castleState() }
    const heads = []
    for (let i = 0; i < 60 && ctx.stepStatus == null; i++) {
      fetch(bot, ctx)
      const t = ctx.castleFetch && ctx.castleFetch.target
      if (t && t.stance) heads.push(`${t.stance.x},${t.stance.y + 1},${t.stance.z}`)
      if (t) bot.entity.position = t.stance ? pos(t.stance.x + 0.5, t.stance.y, t.stance.z + 0.5) : pos(t.x + 0.5, t.y + 1, t.z + 0.5)
      await settle(); await settle()
    }
    assert.ok(!heads.includes(path), 'no stance has the path as its head cell')
    assert.equal(set.get(path), 'dirt_path', 'the path stands')
  })

  it('revmux 01: trench stone that never reaches the pack fails dig-stall', async () => {
    const items = TOOLS()
    const bot = makeBot({ items, under: (y) => (y <= 63 ? 'stone' : 'air') })
    const realDig = bot.dig
    bot.dig = async (b) => { await realDig(b); const c = items.find((i) => i.name === 'cobblestone'); if (c) c.count = 0 } // drops lost
    const ctx = { castle: castleState() }
    for (let i = 0; i < 500 && ctx.stepStatus == null; i++) {
      fetch(bot, ctx)
      const t = ctx.castleFetch && ctx.castleFetch.target
      if (t) bot.entity.position = t.stance ? pos(t.stance.x + 0.5, t.stance.y, t.stance.z + 0.5) : pos(t.x + 0.5, t.y + 1, t.z + 0.5)
      await settle(); await settle()
    }
    assert.equal(ctx.stepStatus, 'failed:castlefetch-dig-stall')
    assert.ok(bot.calls.dig.length <= 30)
  })

  it('a far leg looks for the castle chest again once at the site (revmux 01/02)', async () => {
    const set = new Map()
    const chest = [{ name: 'cobblestone', count: 10 }] // short of the target: the leg goes on
    const items = TOOLS()
    const bot = makeBot({ items, set, chest, at: pos(SITE.x - 60, 64, SITE.z) })
    bot.findBlocks = ({ matching }) => (matching === BLOCK_IDS.chest && Math.abs(bot.entity.position.x - SITE.x) < 20 ? [pos(SITE.x, SITE.y, SITE.z)] : [])
    const ctx = { castle: castleState() }
    fetch(bot, ctx)
    fetch(bot, ctx)
    assert.ok(ctx.castleFetch.chestDone, 'no chest seen from afar')
    set.set(`${SITE.x},${SITE.y},${SITE.z}`, 'chest')
    bot.entity.position = pos(SITE.x + 1.5, 64, SITE.z - 0.5)
    fetch(bot, ctx) // arrival: re-arm the chest source
    fetch(bot, ctx)
    await settle(); await settle()
    assert.equal(bot.calls.opens.length, 1)
    assert.equal(count(items, 'cobblestone'), 10)
    // Out past DIG_RADIUS and back in the same leg: no second chest trip.
    bot.entity.position = pos(SITE.x - 60, 64, SITE.z)
    fetch(bot, ctx); fetch(bot, ctx)
    bot.entity.position = pos(SITE.x + 1.5, 64, SITE.z - 0.5)
    fetch(bot, ctx); fetch(bot, ctx)
    await settle(); await settle()
    assert.equal(bot.calls.opens.length, 1, 'the chest re-look is once per leg')
  })

  it('a quarrying leg past DIG_RADIUS keeps digging, never walks back to the site (revmux 02)', async () => {
    const bot = makeBot({ items: TOOLS(), at: pos(SITE.x - 4, 64, SITE.z + 2) })
    const ctx = { castle: castleState({ blueprintVersion: 2 }) }
    fetch(bot, ctx)
    assert.ok(ctx.castleFetch.target.quarry)
    await settle(); await settle()
    const far = { x: SITE.x - 40, y: 58, z: SITE.z + 2 }
    ctx.castleFetch.target = null
    bot.entity.position = pos(far.x + 0.5, far.y, far.z + 0.5)
    const goalsBefore = bot.calls.goals.length
    fetch(bot, ctx)
    assert.ok(ctx.castleFetch.target && ctx.castleFetch.target.quarry, 'picks the next trench cell')
    assert.ok(bot.calls.goals.slice(goalsBefore).every((g) => !(g.x === SITE.x + 15 && g.z === SITE.z + 13)), 'no walk back to the site centre')
  })

  it('the trench never digs the house apron: that side is skipped', () => {
    const items = TOOLS()
    const bot = makeBot({ items, under: (y) => (y <= 60 ? 'stone' : y <= 63 ? 'dirt' : 'air') })
    // A house right where side 0 starts.
    const ctx = { castle: castleState(), home: { site: pos(SITE.x - 8, 64, SITE.z), interior: { min: pos(SITE.x - 10, 64, SITE.z), max: pos(SITE.x - 7, 67, SITE.z + 4) } } }
    fetch(bot, ctx)
    const t = ctx.castleFetch.target
    assert.ok(t && t.quarry)
    assert.ok(t.x > SITE.x, `side 0 skipped, got ${t.x} ${t.z}`)
  })

  it('prep with nothing to prep reads the body word: stone-none, castlefetch on the menu', async () => {
    const items = TOOLS()
    const bot = makeBot({ items })
    const ctx = { castle: castleState({ phase: 'prep' }) }
    assert.equal(castleMod.menuFact(bot, ctx), 'stone-none')
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
  })

  it('planks fetch stops at the next Fachwerk beam: held frame logs are not crafted away', () => {
    const { cells } = blueprint.absPlan(SITE, 0, 2)
    const i = cells.findIndex((c, j) => c.kind === 'planks' && j > 0 && cells[j - 1].kind === 'frame' && cells[j + 4].kind === 'frame')
    assert.ok(i > 0)
    const set = new Map()
    const LAID = { stone: 'cobblestone', planks: 'oak_planks', torch: 'torch', frame: 'oak_log' }
    for (const c of cells.slice(0, i)) if (LAID[c.kind]) set.set(`${c.x},${c.y},${c.z}`, LAID[c.kind])
    const bot = makeBot({ items: [{ name: 'oak_log', count: 10 }], set })
    // Committed to the planks cell (neuc.57 sticky pick): unpinned, the held
    // logs would make the nearest frame beam the next cell instead.
    const ctx = { castle: castleState({ blueprintVersion: 2 }), castleNearIdx: cells[i].idx }
    // Castle-around: held logs would lay the open frame beams first; retire them.
    for (const c of cells.slice(i)) if (c.kind === 'frame') ctx.castle.blocked[`2:${c.idx}`] = { tries: 9, until: 0, retired: true }
    const d = fetch.demand(bot, ctx)
    assert.equal(d.kind, 'planks')
    assert.equal(ctx.castleWord.left, 4)
    assert.equal(d.short, 4 + castleMod.reserveOf('planks'), 'one infill run, not a 32 stack')
  })
})

describe('castlefetch while the castle is blocked (g0z.23)', () => {
  const LAID = { stone: 'cobblestone', planks: 'oak_planks', torch: 'torch', door: 'oak_door' }
  // Everything laid but one gated stone cell: the word is blocked, the kind
  // and remainder stay visible for the fetch.
  function blockedWorld() {
    const { cells } = blueprint.absPlan(SITE, 0, 1)
    const stuck = cells.find((c) => c.kind === 'stone' && c.dy === 1)
    const set = new Map()
    for (const c of cells) {
      if (c === stuck) continue
      if (LAID[c.kind]) set.set(`${c.x},${c.y},${c.z}`, LAID[c.kind])
      else set.set(`${c.x},${c.y},${c.z}`, 'air')
    }
    const ctx = { castle: castleState({ blocked: { [`1:${stuck.idx}`]: { tries: 1, until: Date.now() + 3600000, why: 'dig-refused' } } }) }
    return { cells, stuck, set, ctx }
  }

  it('a gated stone cell reads blocked with its kind, and the fetch quarries it', () => {
    const { set, ctx } = blockedWorld()
    const bot = makeBot({ items: TOOLS(), set })
    assert.equal(goal.goalFacts(bot, ctx).castle, 'blocked')
    assert.deepEqual(ctx.castleWord, { word: 'blocked', kind: 'stone', left: 1 })
    const d = fetch.demand(bot, ctx)
    assert.equal(d.kind, 'stone')
    assert.equal(d.word, 'blocked')
    assert.ok(d.short > 0, `short: ${d.short}`)
  })

  it('a full batch parks the fetch (the behaviour ends done, the gate closes)', () => {
    const { set, ctx } = blockedWorld()
    const items = [...TOOLS(), { name: 'cobblestone', count: 1 + castleMod.reserveOf('stone') }]
    const bot = makeBot({ items, set })
    assert.equal(goal.goalFacts(bot, ctx).castle, 'blocked')
    assert.equal(fetch.demand(bot, ctx).short, 0)
    assert.equal(goal.MENU.castlefetch.feasible(goal.goalFacts(bot, ctx), bot, ctx), false)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('stone fetch while blocked needs a pickaxe and daylight', () => {
    assert.ok(goal.STEP_CRITERIA.castlefetch.includes('blocked'), 'the model menu names the blocked fetch')
    const { set, ctx } = blockedWorld()
    const day = makeBot({ items: TOOLS(), set })
    assert.equal(goal.MENU.castlefetch.feasible(goal.goalFacts(day, ctx), day, ctx), true)
    const bare = makeBot({ items: [{ name: 'stone_sword', count: 1 }, { name: 'dirt', count: 32 }], set })
    const bareCtx = { castle: castleState({ blocked: ctx.castle.blocked }) }
    const bareFacts = goal.goalFacts(bare, bareCtx)
    assert.equal(bareFacts.castle, 'blocked')
    assert.equal(goal.MENU.castlefetch.feasible(bareFacts, bare, bareCtx), false)
    assert.equal(goal.stepWhy('castlefetch', bareFacts, bare, bareCtx, ''), 'castlefetch: no pickaxe')
    const night = makeBot({ items: TOOLS(), set, timeOfDay: 18000 })
    const nightCtx = { castle: castleState({ blocked: ctx.castle.blocked }) }
    assert.equal(goal.MENU.castlefetch.feasible(goal.goalFacts(night, nightCtx), night, nightCtx), false)
  })

  it('follow-up: blocked planks demand counts the infill run, not the whole remainder', () => {
    // v2: a blocked planks cell P, an unlaid beam F past it and one undone
    // planks cell Q past the beam (higher) — all three blocked, since
    // skipping would otherwise work F and Q: left is the run (1), not all
    // undone planks (2). Laid beams never stop a run (material branch),
    // so F stays unlaid.
    const { cells } = blueprint.absPlan(SITE, 0, 2)
    const order = cells.map((c) => c.idx).sort((a, b) => castleMod.rank(cells[a]) - castleMod.rank(cells[b]) || a - b)
    let pick = null
    for (const idx of order) {
      const P = cells[idx]
      if (P.kind !== 'planks') continue
      const oi = order.indexOf(idx)
      let beam = -1
      for (let i = oi + 1; i < order.length; i++) {
        if (cells[order[i]].kind === 'frame') { beam = i; break }
      }
      if (beam < 0) continue
      const F = cells[order[beam]]
      if (F.dy <= P.dy) continue
      const Q = order.slice(beam + 1).map((j) => cells[j]).find((c) => c.kind === 'planks' && c.dy > P.dy)
      if (Q) { pick = { P, F, Q }; break }
    }
    assert.ok(pick, 'a planks run with a higher beam and higher post-beam planks')
    const { P, F, Q } = pick
    const LAID2 = { stone: 'cobblestone', planks: 'oak_planks', torch: 'torch', door: 'oak_door', frame: 'oak_log', fence: 'oak_fence', chest: 'chest' }
    const set = new Map()
    for (const c of cells) {
      if (c === P || c === F || c === Q) continue
      set.set(`${c.x},${c.y},${c.z}`, LAID2[c.kind] || 'air')
    }
    const blocked = { [`2:${P.idx}`]: { tries: 1, until: Date.now() + 3600000, why: 'dig-refused' } }
    blocked[`2:${F.idx}`] = { tries: 1, until: Date.now() + 3600000, why: 'dig-refused' }
    blocked[`2:${Q.idx}`] = { tries: 1, until: Date.now() + 3600000, why: 'dig-refused' }
    const ctx = { castle: castleState({ blueprintVersion: 2, blocked }) }
    const bot = makeBot({ items: TOOLS(), set })
    assert.equal(goal.goalFacts(bot, ctx).castle, 'blocked')
    assert.deepEqual(ctx.castleWord, { word: 'blocked', kind: 'planks', left: 1 })
    const d = fetch.demand(bot, ctx)
    assert.equal(d.kind, 'planks')
    assert.equal(d.short, 1 + castleMod.reserveOf('planks'))
  })

  it('round 2 core-1: the flip chats through decide, which drops castle for the fetch', async () => {
    // Prod shape: castle() never runs on the blocked tick — decide() sees
    // the flipped word first and re-picks. The line must come from the flip.
    const { stuck, set, ctx } = blockedWorld()
    const bot = makeBot({ items: TOOLS(), set })
    ctx.step = 'castle'
    ctx.stepStatus = 'running'
    ctx.goalText = 'stale'
    // Owner 2026-11-14: hole reports go to the log, never chat.
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    let r
    try { r = await goal.decide(bot, ctx) } finally { console.log = orig }
    assert.equal(r.action, 'castlefetch')
    assert.ok(!bot.chats.some((m) => m.startsWith('castle: ')), `chats: ${JSON.stringify(bot.chats)}`)
    const holeLines = () => logs.filter((m) => m.startsWith('castle: 1 hole'))
    assert.equal(holeLines().length, 1, `logs: ${JSON.stringify(logs)}`)
    assert.match(holeLines()[0], new RegExp(`^castle: 1 hole at ${stuck.x} ${stuck.y} ${stuck.z} \\(stone: dig-refused\\), retry in \\d+s$`))
    assert.match(ctx.castle.status, new RegExp(`^holes: ${stuck.x} ${stuck.y} ${stuck.z} \\(stone: dig-refused\\)$`))
    console.log = (m) => logs.push(String(m))
    try { await goal.decide(bot, ctx) } finally { console.log = orig }
    assert.equal(holeLines().length, 1, 'the standing block stays silent')
  })

  it('every digTick lands in exactly one spend bucket (vmzq.20 nudge2)', () => {
    const bot = makeBot({ items: TOOLS() })
    const ctx = { castle: castleState() }
    const orig = console.log
    console.log = () => {}
    try {
      fetch(bot, ctx) // tick 1: quarry target picked, walk or dig
      fetch(bot, ctx) // tick 2: same leg, one more bucketed tick
    } finally { console.log = orig }
    assert.ok(ctx.castleFetch, 'the leg survives two ticks')
    const s = ctx.castleFetch.spend
    assert.deepEqual([s.dig, s.walk, s.other].map((n) => typeof n), ['number', 'number', 'number'])
    assert.equal(s.dig + s.walk + s.other, 2, `buckets: ${JSON.stringify(s)}`)
  })

  it('a cell surviving 3 digs is skipped loud (vmzq.20)', async () => {
    const bot = makeBot({ items: TOOLS(), at: pos(96, 64, 203) }) // beside side-0 column 0
    bot.dig = async () => {} // refused: the block never breaks
    const ctx = { castle: castleState() }
    const lines = []
    const orig = console.log
    console.log = (m) => { lines.push(String(m)) }
    try {
      for (let i = 0; i < 4; i++) { fetch(bot, ctx); await settle() }
    } finally { console.log = orig }
    const f = ctx.castleFetch
    assert.ok(f && f.target == null, 'the refused cell is dropped')
    assert.ok([...f.skip].length >= 1, '... and skipped')
    assert.ok(lines.some((m) => m.includes('cell refused 3x')), `lines: ${JSON.stringify(lines)}`)
    assert.equal(f.starts, 3, 'three issues before the skip')
  })

  it('a real dig counts one start and one dug (vmzq.20)', async () => {
    const bot = makeBot({ items: TOOLS(), at: pos(96, 64, 203) }) // beside side-0 column 0
    const ctx = { castle: castleState() }
    const orig = console.log
    console.log = () => {}
    let k = null
    try {
      fetch(bot, ctx) // tick 1: issue on a side-0 column-0 cell
      k = ctx.castleFetch.target && ctx.castleFetch.target.k
      await settle() // the mock dig breaks it
    } finally { console.log = orig }
    const f = ctx.castleFetch
    assert.equal(f.starts, 1, 'one issue')
    assert.equal(f.dug, 1, 'one resolve')
    assert.ok(k && k.startsWith('96,63,20'), `side-0 column-0 target, got ${k}`)
    const [x, y, z] = k.split(',').map(Number)
    assert.equal(bot.blockAt({ x, y, z }).name, 'air', 'the cell broke')
  })

  it('a trench cell off its stance walks in instead of digging far (vmzq.20/25)', () => {
    const bot = makeBot({ items: TOOLS(), at: pos(101, 64, 203) }) // off column 0's stance (vmzq.25)
    const ctx = { castle: castleState() }
    const orig = console.log
    console.log = () => {}
    try { fetch(bot, ctx) } finally { console.log = orig }
    const f = ctx.castleFetch
    assert.ok(f && f.target && f.target.quarry, 'target held')
    assert.equal(bot.calls.goals.length, 1, 'one walk issued')
    assert.equal(f.starts, undefined, 'no dig from pickup-out-of-reach')
    assert.equal(f.spend.walk, 1)
    assert.equal(ctx.stepStatus, undefined)
  })

  it('trench walks never climb out: one dig per cell, none airborne (vmzq.25 rig: 161 digs for 115 cells)', async () => {
    // Walker model from the rig: the pathfinder goes to the nearest
    // standable cell inside the goal, and a climb of 2+ is a dirt pillar
    // in the bot's own column (rig: 278,59..61 refilled, then re-dug).
    // It lands airborne for one tick (rig: 5x digTime on the first dig).
    // A hill over columns 6-7 of side 0 (rig side 3: the hill top and its
    // leaves sit out of reach of the deep stance).
    const set = new Map()
    for (const x of [90, 89]) for (const z of [202, 203]) for (let y = 64; y <= 67; y++) set.set(`${x},${y},${z}`, 'dirt')
    const items = TOOLS()
    const bot = makeBot({ items, set, under: (y) => (y <= 60 ? 'stone' : y <= 63 ? 'dirt' : 'air') })
    const open = (x, y, z) => bot.blockAt({ x, y, z }).name === 'air'
    let air = 0
    const realDig = bot.dig
    bot.dig = async (b) => { if (bot.entity.onGround === false) air++; await realDig(b) }
    let last = null
    const walk = () => {
      const g = bot.calls.goals[bot.calls.goals.length - 1]
      if (!g || g === last) return
      last = g
      const f = bot.entity.position.floored()
      const r = Math.ceil(Math.sqrt(g.rangeSq))
      let best = null
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
        if (dx * dx + dy * dy + dz * dz > g.rangeSq) continue
        const c = { x: g.x + dx, y: g.y + dy, z: g.z + dz }
        if (!open(c.x, c.y, c.z) || !open(c.x, c.y + 1, c.z) || open(c.x, c.y - 1, c.z)) continue
        const cost = Math.abs(c.x - f.x) + Math.abs(c.z - f.z) + Math.abs(c.y - f.y)
        if (!best || cost < best.cost) best = { ...c, cost }
      }
      if (!best) return
      for (let y = f.y; y < best.y - 1; y++) { set.set(`${f.x},${y},${f.z}`, 'dirt'); add(items, 'dirt', -1) } // the pillar
      bot.entity.position = pos(best.x + 0.5, best.y, best.z + 0.5)
      bot.entity.onGround = false
    }
    const ctx = { castle: castleState() }
    const orig = console.log
    console.log = () => {}
    try {
      for (let i = 0; i < 3000 && ctx.stepStatus == null; i++) {
        fetch(bot, ctx)
        bot.entity.onGround = true
        walk()
        await settle(); await settle()
      }
    } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'done')
    const digs = bot.calls.dig.map((p) => `${p.x},${p.y},${p.z}`)
    // Bead gate <= 1.3; the stance walk never refills a cell (pre-fix 1.23
    // in this model, 1.40 on the rig).
    const perBlock = digs.length / new Set(digs).size
    assert.equal(perBlock, 1, `issues per block ${perBlock.toFixed(2)} (${digs.length} digs)`)
    assert.equal(air, 0, 'no dig issued airborne')
  })

  it('in-flight continuation ticks bucket by op label (vmzq.20 nudge2)', () => {
    const bot = makeBot({ items: TOOLS() })
    const ctx = { castle: castleState(), castleFetch: { kind: 'stone', spend: { dig: 1, walk: 0, other: 0 } }, castleFetchInFlight: true, castleFetchFlight: 'dig' }
    fetch(bot, ctx)
    assert.deepEqual(ctx.castleFetch.spend, { dig: 2, walk: 0, other: 0 }, 'a spanning dig reads as duration')
    assert.equal(ctx.stepStatus, undefined)
    ctx.castleFetchFlight = 'chest'
    fetch(bot, ctx)
    assert.equal(ctx.castleFetch.spend.other, 1, 'a chest op is admin, not dig')
  })

  it('the leg-over line reports the split and the block delta (vmzq.20 nudge2)', () => {
    const bot = makeBot({ items: [] }) // no pick: the leg ends on its first tick
    const ctx = { castle: castleState() }
    const lines = []
    const orig = console.log
    console.log = (m) => { lines.push(String(m)) }
    try { fetch(bot, ctx) } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'done')
    const line = lines.find((m) => m.includes('leg over'))
    assert.ok(line, `lines: ${JSON.stringify(lines)}`)
    assert.match(line, /leg over \(done\) ticks dig=0 walk=0 other=1 starts=0 dug=0 blocks=\+0/)
  })
})

// idkcraft-vmzq.26: rig cycle 12 leg 5 — 9 min trench-floor <-> wall-top,
// +0 banked. Past the staircase each new column's top sat 6 over the
// floor; walking to the cell itself meant a walk out and back along the
// rim or a tower inside the dug trench — the pathfinder towered, and the
// next pick mined the tower back. The walker below is the pathfinder
// without scaffolding: it moves the body only to a stance reachable on
// foot (BFS over standable cells, step up 1, drop 3) inside the goal the
// step issued. vmzq.25's floor stance must keep every walk short.
describe('castlefetch quarry stance: no climb-out per column (vmzq.26)', () => {
  it('a full-depth trench digs from walkable stances; every walk stays short', async () => {
    const under = (y) => (y <= 61 ? 'stone' : y <= 63 ? 'dirt' : 'air')
    const items = TOOLS()
    const set = new Map()
    const bot = makeBot({ items, set, under, at: pos(SITE.x - 3 + 0.5, 64, SITE.z + 2.5) })
    const ctx = { castle: castleState() }
    const name = (x, y, z) => bot.blockAt(pos(x, y, z)).name
    const open = (x, y, z) => name(x, y, z) === 'air'
    const stand = (x, y, z) => open(x, y, z) && open(x, y + 1, z) && !open(x, y - 1, z)
    // Shortest on-foot path from the feet block to any stance inside g.
    function walk(g) {
      const p = bot.entity.position
      const start = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)]
      const key = (c) => c.join(',')
      const seen = new Set([key(start)])
      let front = [start]
      for (let steps = 0; steps <= 200 && front.length; steps++) {
        for (const [x, y, z] of front) {
          const dx = x - g.x; const dy = y - g.y; const dz = z - g.z
          if (dx * dx + dy * dy + dz * dz <= g.rangeSq) return { at: [x, y, z], steps }
        }
        const next = []
        for (const [x, y, z] of front) {
          for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = x + ax; const nz = z + az
            if (nx < SITE.x - 60 || nx > SITE.x + 40 || nz < SITE.z - 10 || nz > SITE.z + 40) continue
            for (let ny = y + 1; ny >= y - 3; ny--) {
              if (ny > y && !open(x, y + 2, z)) continue
              let clear = true
              for (let yy = ny; yy <= Math.max(y, ny) + 1; yy++) if (!open(nx, yy, nz)) clear = false
              if (!clear || !stand(nx, ny, nz)) continue
              const c = [nx, ny, nz]
              if (!seen.has(key(c))) { seen.add(key(c)); next.push(c) }
              break
            }
          }
        }
        front = next
      }
      return null
    }
    const orig = console.log
    console.log = () => {}
    let towers = 0
    let maxWalk = 0
    try {
      for (let i = 0; i < 6000 && ctx.stepStatus == null; i++) {
        const n = bot.calls.goals.length
        fetch(bot, ctx)
        if (bot.calls.goals.length > n) {
          const g = bot.calls.goals[bot.calls.goals.length - 1]
          const w = walk(g)
          if (!w) { towers++; const t = ctx.castleFetch.target; bot.entity.position = pos(t.x + 0.5, t.y + 1, t.z + 0.5); continue }
          maxWalk = Math.max(maxWalk, w.steps)
          bot.entity.position = pos(w.at[0] + 0.5, w.at[1], w.at[2] + 0.5)
        }
        await settle(); await settle()
      }
    } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'done', 'the batch is met')
    assert.ok(count(items, 'cobblestone') >= 64 + 16)
    const deepest = Math.min(...bot.calls.dig.map((p) => p.y))
    assert.equal(deepest, SITE.y - 6, 'the trench reached full depth')
    const far = Math.max(...bot.calls.dig.map((p) => SITE.x - 4 - p.x))
    assert.ok(far >= 10, `well past the staircase (column ${far})`)
    assert.equal(towers, 0, 'no stance that needs scaffolding')
    assert.ok(maxWalk <= 12, `walks stay inside the trench, longest ${maxWalk} steps`)
  })
})

describe('neuc.59: the stone target grows with the pick budget', () => {
  // The v2 gate in castlefetch is process.env.BOT_BODY (the neuc.58
  // precedent in vmzq20.test.js); restored after each case.
  async function v2(fn) {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try { return await fn() } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  }
  const pick = (used) => ({ name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: used })
  const stoneShort = (items) => {
    const bot = makeBot({ items })
    const ctx = { castle: castleState() }
    const d = fetch.demand(bot, ctx)
    return { d, left: ctx.castleWord.left }
  }
  it('one worn pick caps the leg at 31; a full budget hauls the forecast', async () => {
    await v2(async () => {
      const one = stoneShort([pick(100)])
      assert.equal(one.d.kind, 'stone')
      assert.equal(one.d.short, 31)
      const four = stoneShort([pick(0), pick(0), pick(0), pick(0)])
      assert.equal(four.d.kind, 'stone')
      assert.ok(four.d.short > one.d.short, `budget haul ${four.d.short} must beat one worn pick ${one.d.short}`)
      assert.equal(four.d.short, four.left + castleMod.reserveOf('stone'), 'four fresh picks haul the whole forecast')
    })
  })
})

describe('neuc.59: a v2 stone leg tops up the pick budget before digging', () => {
  async function v2(fn) {
    const prev = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try { return await fn() } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  }
  it('the leg asks equip first; no dig while topping up', async () => {
    await v2(async () => {
      const equipMod = require('../src/behaviours/equip')
      const real = equipMod.craftSparePick
      const seen = []
      equipMod.craftSparePick = () => { seen.push(true); return true }
      try {
        const bot = makeBot({ items: TOOLS() })
        const ctx = { castle: castleState() }
        fetch(bot, ctx)
        assert.equal(seen.length, 1, 'the stone leg asks the helper first')
        assert.equal(bot.calls.dig.length, 0, 'no dig while topping up')
      } finally { equipMod.craftSparePick = real }
    })
  })
})
