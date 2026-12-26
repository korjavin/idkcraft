'use strict'
const { describe, it } = require('node:test')
const assert = require('node:assert')
const acq = require('../src/sources')
const tick = require('../src/behaviours/acquire')

const bot = { registry: acq.DEFAULT_REG }

it('uses the same nearby supply for successive ingredient batches before mining', async () => {
  const pos = { x: 1, y: 64, z: 0 }
  const ctx = { chests: [pos], bring: { phase: 'acquire' } }
  let held = 0, stock = 12
  const worker = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    inventory: { items: () => [{ name: 'cobblestone', count: held }] },
    blockAt: () => ({ name: 'chest', position: pos }),
    openChest: async () => ({
      containerItems: () => [{ name: 'cobblestone', count: stock, type: 1 }],
      withdraw: async (_, __, n) => { held += n; stock -= n },
      close() {},
    }),
  }
  for (let i = 0; i < 2; i++) {
    held = 0
    assert.equal(tick.acquire(worker, ctx, 'cobblestone', 3, ['stone_pickaxe']), 'running')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(held, 3)
  }
  assert.equal(stock, 6)
})

describe('acquire sources: recipe tree, block drops, mobs', () => {
  it('recurses a recipe down to raw: stairs -> planks -> logs', () => {
    assert.ok(acq.inputsOf(acq.DEFAULT_REG, 'oak_stairs').includes('oak_planks'))
    assert.deepStrictEqual([...acq.sources(bot, 'oak_stairs').blocks], ['oak_log'])
  })
  it('finds the block that drops an item: cobblestone from stone, sand from sand', () => {
    assert.ok(acq.sources(bot, 'cobblestone').blocks.has('stone'))
    assert.deepStrictEqual([...acq.sources(bot, 'sand').blocks], ['sand'])
  })
  it('a storage loop falls through to the ore: coal from coal_ore, not coal_block', () => {
    const b = acq.sources(bot, 'coal').blocks
    assert.ok(b.has('coal_ore') && !b.has('coal_block'))
  })
  it('a furnace output sources its input: glass pane -> sand', () => {
    assert.deepStrictEqual([...acq.kindSources('pane')], ['sand'])
  })
  it('wool comes from sheep, not a laid wool block', () => {
    const s = acq.sources(bot, 'white_wool')
    assert.deepStrictEqual([...s.mobs], ['sheep'])
    assert.strictEqual(s.blocks.size, 0)
  })
  it('stone has no castle-kind source (its own quarry path)', () => {
    assert.strictEqual(acq.kindSources('stone').size, 0)
  })
})

describe('acquire tick', () => {
  const mk = (items, extra) => ({ registry: acq.DEFAULT_REG, inventory: { items: () => items, emptySlotCount: () => 10 }, recipesAll: () => [], ...extra })
  it('mixed planks under a wood-named parent never pool: 3 oak + 3 birch is short of 4 for oak_fence', () => {
    const items = [{ name: 'oak_planks', count: 3 }, { name: 'birch_planks', count: 3 }]
    const alts = ['oak_planks', 'birch_planks']
    assert.notStrictEqual(tick.acquire(mk(items), {}, 'oak_planks', 4, ['oak_fence'], alts), 'done')
    assert.strictEqual(tick.acquire(mk(items), {}, 'oak_planks', 6, ['chest'], alts), 'done', 'a #planks parent pools')
  })
  it('done when the pack holds the need', () => {
    assert.strictEqual(tick.acquire(mk([{ name: 'sand', count: 5 }]), {}, 'sand', 4), 'done')
  })
  it('mines a raw gap in one batch for the whole remainder', () => {
    const calls = []
    const b = mk([{ name: 'sand', count: 1 }], { mine: (names, n) => { calls.push([names, n]); return new Promise(() => {}) } })
    const ctx = {}
    assert.strictEqual(tick.acquire(b, ctx, 'sand', 40), 'running')
    assert.deepStrictEqual(calls, [[['sand'], 39]])
    assert.deepStrictEqual(ctx.acquire.blocks, ['sand'])
    assert.strictEqual(tick.acquire(b, ctx, 'sand', 40), 'running', 'in flight')
    assert.strictEqual(calls.length, 1)
  })
  it('full pack: tosses junk (not the wanted sand, not tools) then mines; no junk fails pack-full', async () => {
    const items = [{ name: 'gravel', type: 1, count: 64 }, { name: 'sand', type: 2, count: 1 }, { name: 'iron_pickaxe', type: 3, count: 1 }]
    const tossed = []
    let free = 0
    const b = mk(items, { inventory: { items: () => items, emptySlotCount: () => free }, castle: undefined, toss: (type, m, n) => { tossed.push(type); items.splice(items.findIndex((i) => i.type === type), 1); free = 1; return Promise.resolve() }, mine: () => new Promise(() => {}) })
    const ctx = { castle: {} }
    assert.strictEqual(tick.acquire(b, ctx, 'sand', 40), 'running')
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    assert.deepStrictEqual(tossed, [1])
    assert.strictEqual(tick.acquire(b, ctx, 'sand', 40), 'running')
    assert.ok(ctx.acquire.mining)
    free = 0
    ctx.acquire = null
    assert.strictEqual(tick.acquire(b, {}, 'sand', 40), 'failed:pack-full')
  })
  it('no source in reach: runs the explore expedition (running), then walks to a remembered far find', () => {
    const goalsSet = []
    const b = mk([], { mine: () => new Promise(() => {}), entity: { position: { x: 0, y: 64, z: 0 } }, blockAt: () => null, pathfinder: { setGoal: (g) => goalsSet.push(g) } })
    const ctx = { acquire: { mineFail: { item: 'sand', at: Date.now() } }, resources: { items: new Map() }, stepStatus: 'running' }
    assert.strictEqual(tick.acquire(b, ctx, 'sand', 4), 'running')
    assert.ok(ctx.explore, 'the explore tick ran')
    assert.strictEqual(ctx.acquire.expedition, 'sand')
    assert.strictEqual(ctx.stepStatus, 'running', 'explore status stays its own')
    ctx.resources.items.set('k', { x: 300, y: 64, z: 0, name: 'sand' })
    assert.strictEqual(tick.acquire(b, ctx, 'sand', 4), 'running')
    assert.deepStrictEqual(ctx.acquire.hand.t, { x: 300, y: 64, z: 0 })
    assert.strictEqual(goalsSet.length, 1)
  })
  it('fails honestly with no mine on the body', () => {
    assert.strictEqual(tick.acquire(mk([]), {}, 'sand', 4), 'failed:no-mine-sand')
  })
})

describe('acquire review fixes', () => {
  it('the concrete castle item keeps every variant of the same recipe shape: birch_door -> oak_log too, no iron ore', () => {
    const ctx = { castleWord: { kind: 'door' }, castleNeed: { kind: 'door', item: 'birch_door' } }
    const b = acq.needSources(ctx)
    assert.ok(b.has('birch_log') && b.has('oak_log'), 'any wood variant serves a birch door need')
    assert.ok(!b.has('iron_ore'), 'iron_door is another recipe shape')
    ctx.castleNeed.kind = 'fence' // stale need for another kind: the alias again
    assert.ok(acq.needSources(ctx).has('iron_ore'))
  })
  it('need finds have their own cap and never evict other finds', () => {
    const res = require('../src/resources')
    const ctx = {}
    res.noteSpots(ctx, [{ x: 0, y: 10, z: 0, name: 'diamond_ore' }], 1)
    const many = []
    for (let i = 1; i <= 300; i++) many.push({ x: i, y: 60, z: 0, name: 'sand', need: true })
    res.noteSpots(ctx, many, 2)
    assert.ok(ctx.resources.items.has('0,10,0'), 'the ore survives')
    assert.strictEqual(ctx.resources.items.size, 1 + res.NEED_MAX)
    assert.ok(ctx.resources.items.has('300,60,0'), 'newest need find kept')
  })
})

describe('every castle kind resolves to an acquire path (owner: the class, not one material)', () => {
  const castle = require('../src/castle')
  const cf = require('../src/behaviours/castlefetch')
  const kinds = new Set()
  for (const v of [1, 2, 3]) {
    for (const c of castle.blueprintOf(v).PLAN) kinds.add(c.kind)
    for (const c of castle.DECOR[v] || []) kinds.add(c.kind)
  }
  const empty = { registry: acq.DEFAULT_REG, inventory: { items: () => [] } }
  for (const kind of [...kinds].filter(castle.isPlaceTarget)) {
    it(`${kind}: an item the kind lays, with a world source`, () => {
      const item = cf.acquireItem(empty, kind)
      assert.ok(item, `no acquire item for ${kind}`)
      assert.ok(castle.matches(kind, item), `${item} is not ${kind}`)
      const s = acq.sources(empty, item)
      assert.ok(s.blocks.size + s.mobs.size > 0, `${item} has no world source`)
      assert.ok(acq.kindItem(kind), `kindItem derives none for ${kind}`)
    })
  }
})

describe('acquire: variants and smelting', () => {
  const mk = (items, extra) => ({ registry: acq.DEFAULT_REG, inventory: { items: () => items, emptySlotCount: () => 10 }, recipesAll: () => [], ...extra })
  it('family keeps the recipe shape: any log-made planks, never iron for oak', () => {
    assert.ok(acq.family('oak_planks').includes('birch_planks'))
    assert.ok(acq.family('oak_log').includes('dark_oak_log'))
    assert.ok(!acq.family('oak_door').includes('iron_door'))
    assert.deepStrictEqual(acq.family('iron_ingot'), ['iron_ingot'])
  })
  it('a variant on hand counts toward the need', () => {
    assert.strictEqual(tick.acquire(mk([{ name: 'birch_planks', count: 8 }]), {}, 'oak_planks', 8, [], acq.family('oak_planks')), 'done')
  })
  it('a crafted need with no wood mines any log variant', () => {
    const calls = []
    const b = mk([], { mine: (names) => { calls.push(names); return new Promise(() => {}) } })
    assert.strictEqual(tick.acquire(b, {}, 'oak_planks', 8, [], acq.family('oak_planks')), 'running')
    assert.ok(calls[0].includes('oak_log') && calls[0].includes('birch_log') && calls[0].includes('spruce_log'))
  })
  it('never mines built-only blocks: cobblestone from stone, dirt not from farmland', () => {
    for (const [item, want, never] of [['cobblestone', 'stone', 'cobblestone'], ['dirt', 'dirt', 'farmland']]) {
      const calls = []
      const b = mk([], { mine: (names) => { calls.push(names); return new Promise(() => {}) } })
      const log = console.log
      console.log = () => {}
      try { assert.strictEqual(tick.acquire(b, {}, item, 4), 'running') } finally { console.log = log }
      assert.ok(calls[0].includes(want) && !calls[0].includes(never), `${item}: ${calls[0]}`)
    }
  })
  it('a smelted gap mines its raw input, then burns it through furnace.js itself', () => {
    const calls = []
    const b = mk([], { mine: (names) => { calls.push(names); return new Promise(() => {}) } })
    assert.strictEqual(tick.acquire(b, {}, 'glass', 6), 'running')
    assert.deepStrictEqual(calls, [['sand']])
    const orig = tick.deps.driveFurnace
    const jobs = []
    let out = null
    tick.deps.driveFurnace = (_b, c) => { jobs.push(c.furnaceJob); return out }
    try {
      const inv = [{ name: 'sand', count: 6 }, { name: 'furnace', count: 1 }, { name: 'coal', count: 1 }]
      const ctx = {}
      assert.strictEqual(tick.acquire(mk(inv), ctx, 'glass', 6), 'running')
      assert.deepStrictEqual(jobs[0], { input: 'sand', output: 'glass', count: 6 })
      // the sand sits in the furnace now: the started burn keeps the tick, no mine
      const m = []
      assert.strictEqual(tick.acquire(mk([], { mine: (x) => { m.push(x); return new Promise(() => {}) } }), ctx, 'glass', 6), 'running')
      assert.deepStrictEqual(m, [])
      assert.strictEqual(jobs.length, 2)
      out = 'done'
      assert.strictEqual(tick.acquire(mk(inv), ctx, 'glass', 6), 'running')
      assert.strictEqual(tick.acquire(mk([{ name: 'glass', count: 6 }]), ctx, 'glass', 6), 'done')
      out = 'failed:no-home'
      assert.strictEqual(tick.acquire(mk(inv), {}, 'glass', 6), 'failed:smelt-glass-no-home')
    } finally { tick.deps.driveFurnace = orig }
  })
})

describe('no source in reach: expedition everywhere', () => {
  const explore = require('../src/behaviours/explore')
  it('a gather that ended no-trees opens the wood expedition until a log is remembered', () => {
    const ctx = { gather: { farEmpty: true }, resources: { items: new Map() } }
    assert.strictEqual(explore.expedition(ctx), true)
    ctx.resources.items.set('k', { x: 300, y: 64, z: 0, name: 'birch_log' })
    assert.strictEqual(explore.expedition(ctx), false)
    assert.strictEqual(explore.expedition({ gather: {}, resources: { items: new Map() } }), false)
  })
})

describe('acquire: unreachable sources (prod 2026-11-15 bot3 pathless birch loop)', () => {
  const unreachable = require('../src/unreachable')
  const logs = [{ x: 5, y: 64, z: 0 }, { x: 20, y: 64, z: 0 }, { x: 30, y: 64, z: 0 }, { x: 40, y: 64, z: 0 }]
  const mkb = (dug) => {
    const pos = { x: 0, y: 64, z: 0 }
    return {
      registry: acq.DEFAULT_REG,
      inventory: { items: () => [], emptySlotCount: () => 10 },
      recipesAll: () => [],
      mine: () => Promise.reject(new Error('mine-noPath')),
      entity: { position: pos },
      findBlocks: () => logs.map((l) => ({ ...l })),
      blockAt: (v) => ({ name: 'birch_log', position: v }),
      dig: async (b) => { dug.push(b.position.x) },
      pathfinder: { setGoal() {} },
    }
  }
  const settle = () => new Promise((r) => setImmediate(r))
  it('a pathless nearest log is blacklisted and the next one is dug', async () => {
    const dug = []
    const b = mkb(dug)
    const ctx = { resources: { items: new Map() } }
    tick.acquire(b, ctx, 'birch_log', 4, [], ['birch_log'])
    await settle()
    assert.ok(ctx.acquire.mineFail, 'mine-noPath recorded')
    tick.acquire(b, ctx, 'birch_log', 4, [], ['birch_log'])
    assert.strictEqual(ctx.acquire.hand.t.x, 5)
    for (let i = 0; i < 20; i++) tick.acquire(b, ctx, 'birch_log', 4, [], ['birch_log']) // never closer
    assert.ok(unreachable.near(ctx, { x: 5, z: 0 }), 'first log blacklisted')
    assert.strictEqual(ctx.acquire.hand.t.x, 20, 'next candidate')
    b.entity.position.x = 18 // walked in reach
    tick.acquire(b, ctx, 'birch_log', 4, [], ['birch_log'])
    await settle(); await settle()
    assert.deepStrictEqual(dug, [20])
    assert.strictEqual(ctx.acquire.mineFail, null, 'the mine re-arms from here')
  })
  it('an outside mine-stopped is no source failure: the next tick re-arms the mine, not walk-and-dig', async () => {
    const b = mkb([])
    let calls = 0
    b.mine = () => { calls++; return Promise.reject(new Error('mine-stopped')) }
    const ctx = { resources: { items: new Map() } }
    tick.acquire(b, ctx, 'birch_log', 4, [], ['birch_log'])
    await settle()
    assert.ok(!ctx.acquire.mineFail, 'no mineFail on a stop')
    tick.acquire(b, ctx, 'birch_log', 4, [], ['birch_log'])
    assert.strictEqual(calls, 2)
    assert.ok(!ctx.acquire.hand, 'no walk-and-dig')
  })
  it('every nearby source unreachable: the area is left on the expedition, and gather skips it', () => {
    const b = mkb([])
    const ctx = { acquire: { mineFail: { item: 'birch_log', at: Date.now() } }, resources: { items: new Map() }, stepStatus: 'running' }
    for (let i = 0; i < 80 && !ctx.acquire.expedition; i++) tick.acquire(b, ctx, 'birch_log', 4, [], ['birch_log'])
    assert.strictEqual(ctx.acquire.expedition, 'birch_log')
    assert.ok(ctx.explore, 'explore ran')
    for (const l of logs) assert.ok(unreachable.near(ctx, l))
    // gather reads the same list (its banned())
    assert.match(require('fs').readFileSync(require('path').join(__dirname, '../src/behaviours/gather.js'), 'utf8'), /unreachable'\)\.near\(ctx, p\)/)
  })
  it('blacklist entries expire', () => {
    const ctx = {}
    unreachable.mark(ctx, { x: 0, z: 0 }, 3, 0)
    assert.ok(unreachable.near(ctx, { x: 2, z: 0 }, 1))
    assert.ok(!unreachable.near(ctx, { x: 2, z: 0 }, unreachable.TTL_MS + 1))
  })
})

describe('construction material recovery', () => {
  const names = ['oak_log', 'oak_planks', 'stick', 'oak_fence', 'crafting_table', 'cobblestone', 'stone_hoe', 'wooden_hoe']
  const ids = Object.fromEntries(names.map((name, i) => [name, i + 1]))
  const recipe = (out, ingredients, count, requiresTable = false) => ({
    delta: Object.entries(ingredients).map(([name, n]) => ({ id: ids[name], count: -n })),
    result: { id: ids[out], count },
    requiresTable,
  })
  const recipes = {
    oak_planks: recipe('oak_planks', { oak_log: 1 }, 4),
    wooden_hoe: recipe('wooden_hoe', { oak_planks: 2, stick: 2 }, 1, true),
    stone_hoe: recipe('stone_hoe', { cobblestone: 2, stick: 2 }, 1, true),
    oak_fence: recipe('oak_fence', { oak_planks: 4, stick: 2 }, 3, true),
    crafting_table: recipe('crafting_table', { oak_planks: 4 }, 1),
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  function fixture(t, pack) {
    const Vec3 = require('vec3')
    const gear = require('../src/behaviours/gear')
    const blocks = new Map([['100,64,0', 'crafting_table']])
    const crafts = []
    const mines = []
    const bot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      registry: { itemsByName: Object.fromEntries(names.map((name) => [name, { id: ids[name] }])) },
      inventory: { items: () => Object.entries(pack).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) },
      recipesAll(id) { return [recipes[names[id - 1]]].filter(Boolean) },
      recipesFor(id) { return this.recipesAll(id).filter((r) => r.delta.every((d) => pack[names[d.id - 1]] >= -d.count)) },
      blockAt(p) {
        const name = blocks.get(`${p.x},${p.y},${p.z}`) || (p.y < 64 ? 'dirt' : 'air')
        return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }
      },
      pathfinder: { setGoal(goal) { this.goal = goal } },
      async placeBlock(ref, face) {
        const p = ref.position.plus(face)
        blocks.set(`${p.x},${p.y},${p.z}`, 'crafting_table')
        pack.crafting_table--
      },
      async mine(blockNames, n) {
        mines.push({ blockNames, n })
        pack.oak_log = (pack.oak_log || 0) + n
      },
    }
    t.mock.method(gear, 'runOp', (_bot, _ctx, op, onDone) => {
      crafts.push(op)
      for (const d of op.recipe.delta) pack[names[d.id - 1]] += d.count
      pack[op.item] = (pack[op.item] || 0) + op.recipe.result.count
      if (onDone) onDone()
    })
    return { bot, blocks, crafts, mines }
  }

  it('a fresh peer chest supplies an iron hoe past unknown, stale, failed and locally empty chests', async t => {
    const Vec3 = require('vec3')
    const stock = require('../src/behaviours/stockpile')
    const { bot, crafts } = fixture(t, {})
    bot.openChest = async () => {}
    const take = t.mock.method(stock, 'withdrawAnyFromChest', async () => ({ got: 1 }))
    const farm = { kind: 'farm', site: { x: 0, y: 64, z: 0 } }
    const now = Date.now() // Local and peer observations must tie even across a clock tick.
    const ctx = { step: 'farmbuild', home: { chest: new Vec3(6, 64, 0) }, chests: [
      { x: 10, y: 64, z: 0, at: now - stock.CHEST_STALE_MS, contents: { wooden_hoe: 1 } },
      { x: 12, y: 64, z: 0, failAt: now },
      { x: 15, y: 64, z: 0, contents: {}, at: now },
    ], peerChestsAt: now, peerChests: require('../src/memory').chestSpotsOf([
      { x: 12, y: 64, z: 0, at: now, contents: { stone_hoe: 1 } },
      { x: 15, y: 64, z: 0, at: now, contents: { stone_hoe: 1 } },
      { x: 32, y: 64, z: 0, at: now, contents: { iron_hoe: 1 } },
    ]) }
    const fetch = () => tick.acquireCellMaterial(bot, ctx, farm, { kind: 'farmland' })
    assert.equal(fetch(), 'running')
    assert.equal(bot.pathfinder.goal.x, 32)
    bot.entity.position = new Vec3(31, 64, 0)
    fetch()
    await settle()
    assert.ok(take.mock.calls[0].arguments[2].includes('iron_hoe'))
    assert.equal(take.mock.calls[0].arguments[3], 1)
    assert.deepEqual(crafts, [])
  })

  it('farm hoe ingredients skip unknown storage, while ordinary construction keeps its home preference', t => {
    const { bot } = fixture(t, {})
    bot.openChest = async () => {}
    const ctx = { step: 'farmbuild', home: { chest: { x: 30, y: 64, z: 0 } },
      chests: [{ x: 42, y: 64, z: 0, at: Date.now(), contents: { stick: 2 } }] }
    const fetch = () => tick.acquire(bot, ctx, 'stick', 2, ['wooden_hoe'], ['stick'], true)
    assert.equal(fetch(), 'running')
    assert.equal(bot.pathfinder.goal.x, 42)
    ctx.step = 'build'
    assert.equal(fetch(), 'running')
    assert.equal(bot.pathfinder.goal.x, 30)
  })

  for (const outcome of ['tree', 'removed crown']) {
    it('walks toward an unloaded remembered log and checks the live tree before cutting: ' + outcome, async t => {
      const Vec3 = require('vec3')
      const { bot, blocks } = fixture(t, {})
      const pos = new Vec3(90, 64, 0)
      const ctx = { step: 'farmbuild', resources: { items: new Map([[1, { ...pos, name: 'oak_log' }]]) } }
      const read = bot.blockAt
      let loaded = false
      bot.blockAt = p => p.x === 90 && !loaded ? null : read(p)
      const dig = t.mock.fn(async () => {})
      bot.dig = dig
      const fetch = () => tick.acquire(bot, ctx, 'oak_log', 1, ['wooden_hoe', 'oak_planks'], ['oak_log'], true)
      fetch()
      assert.equal(bot.pathfinder.goal.x, 90)
      bot.entity.position = new Vec3(88, 64, 0)
      fetch()
      assert.equal(dig.mock.callCount(), 0)
      loaded = true
      blocks.set('90,64,0', 'oak_log')
      blocks.set('90,65,0', 'oak_log')
      blocks.set('90,66,0', 'oak_leaves')
      fetch()
      if (outcome === 'removed crown') blocks.delete('90,66,0')
      await settle()
      assert.equal(dig.mock.callCount(), outcome === 'tree' ? 1 : 0)
    })
  }

  it('one plank plus one cobble cannot fund either hoe, so the wooden recipe obtains wood', async t => {
    const pack = { oak_planks: 1, cobblestone: 1, stick: 2 }
    const { bot, blocks, mines } = fixture(t, pack)
    const Vec3 = require('vec3')
    bot.openChest = async () => assert.fail('unknown chest')
    // An isolated player log is closer than the tree.
    blocks.set('1,64,0', 'oak_log')
    blocks.set('3,64,0', 'oak_log')
    blocks.set('3,65,0', 'oak_log')
    blocks.set('3,66,0', 'oak_leaves')
    bot.registry.blocksByName = { oak_log: { id: 1 } }
    bot.findBlocks = () => [new Vec3(1, 64, 0), new Vec3(3, 64, 0), new Vec3(3, 65, 0)]
    const dug = []
    bot.dig = async b => { dug.push(b.position.x); blocks.delete(b.position.toArray().join(',')) }
    blocks.set('2,64,0', 'crafting_table')
    const ctx = { step: 'farmbuild', home: { chest: new Vec3(48, 64, 0) }, claimedTable: { x: 2, y: 64, z: 0 } }
    const farm = { kind: 'farm', site: { x: 0, y: 64, z: 0 } }
    // A previous walk also pointed at the isolated log. Revalidate it.
    ctx.acquire = { hand: { t: { x: 1, y: 64, z: 0 } } }
    const loot = require('../src/loot')
    tick.acquireCellMaterial(bot, ctx, farm, { kind: 'farmland' })
    await settle()
    assert.equal(loot.tick(bot, ctx), false) // drop has not appeared
    tick.acquireCellMaterial(bot, ctx, farm, { kind: 'farmland' })
    await settle()
    assert.deepEqual(dug, [3])
    bot.entities = [{ id: 8, name: 'item', item: 'oak_log', position: new Vec3(3.5, 64, 0.5) }]
    assert.equal(loot.tick(bot, ctx), true)
    assert.equal(bot.pathfinder.goal.x, 3)
    bot.entity.position = bot.entities[0].position
    bot.entities = []
    pack.oak_log = 1
    assert.equal(loot.tick(bot, ctx), false)
    for (let i = 0; i < 10 && !pack.wooden_hoe; i++) {
      tick.acquireCellMaterial(bot, ctx, farm, { kind: 'farmland' })
      await settle()
    }
    assert.deepEqual(dug, [3])
    assert.deepEqual(mines, [])
    assert.equal(pack.wooden_hoe, 1)
    assert.equal(pack.cobblestone, 1)
  })

  it('uses cobble and sticks at the field table for a hoe before travelling to home storage', t => {
    const pack = { cobblestone: 78, stick: 2 }
    const { bot, blocks, crafts } = fixture(t, pack)
    bot.openChest = async () => assert.fail('distant chest')
    blocks.set('2,64,0', 'crafting_table')
    const ctx = { step: 'farmbuild', claimedTable: { x: 2, y: 64, z: 0 }, home: { chest: { x: 48, y: 64, z: 0 } } }
    const farm = { kind: 'farm', site: { x: 0, y: 64, z: 0 } }
    assert.equal(tick.acquireCellMaterial(bot, ctx, farm, { kind: 'farmland' }), 'running')
    assert.deepEqual(crafts.map(c => c.item), ['stone_hoe'])
    assert.equal(bot.pathfinder.goal, undefined)
  })

  it('crafts a partial farm fence batch from the pack instead of walking to a cached chest or table', async t => {
    const pack = {}
    const { bot, crafts, mines } = fixture(t, pack)
    bot.openChest = async () => assert.fail('distant chest')
    const ctx = { step: 'farmbuild', home: { chest: { x: 48, y: 64, z: 0 }, table: { x: 100, y: 64, z: 0 } } }
    const farm = { kind: 'farm', site: { x: 20, y: 64, z: 0 } }
    const tickFarm = () => tick.acquireCellMaterial(bot, ctx, farm, { kind: 'fence' })
    assert.equal(tickFarm(), 'running')
    assert.equal(bot.pathfinder.goal.x, 48)
    Object.assign(pack, { oak_planks: 4, stick: 2, crafting_table: 1 })
    for (let i = 0; i < 10 && !pack.oak_fence; i++) {
      assert.equal(tickFarm(), 'running')
      await settle()
    }
    assert.equal(pack.oak_fence, 3)
    assert.equal(crafts.length, 1)
    assert.ok(crafts[0].table.position.x < 5)
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(ctx.craftanyLocal, undefined)
    assert.deepEqual(mines, [])
  })

  it('farm ring uses a nearby chest before home and retains the wide fallback when unfunded', t => {
    const { bot } = fixture(t, {})
    bot.openChest = async () => assert.fail('not yet in reach')
    const home = { chest: { x: 48, y: 64, z: 0 } }
    const ctx = { step: 'farmbuild', home }
    const fetch = () => tick.buildMaterial(bot, ctx, 'oak_fence_gate', 1, ['oak_fence_gate'])
    assert.equal(fetch(), 'running')
    assert.equal(bot.pathfinder.goal.x, 48)
    ctx.chests = [{ x: 6, y: 64, z: 0, contents: { oak_fence_gate: 1 }, at: Date.now() }]
    assert.equal(fetch(), 'running')
    assert.equal(bot.pathfinder.goal.x, 6)
  })

  for (const ingredient of [false, true]) it('anchors pasture ' + (ingredient ? 'ingredient' : 'gate') + ' searches after an empty chest', async t => {
    const { bot } = fixture(t, {})
    const Vec3 = require('vec3')
    const stock = require('../src/behaviours/stockpile')
    bot.openChest = async () => {}
    const take = t.mock.method(stock, 'withdrawAnyFromChest', async () => ({ got: 0 }))
    const site = new Vec3(0, 64, 0)
    const name = ingredient ? 'stick' : 'oak_fence_gate'
    const ctx = { step: 'farmbuild', farmBuild: { pasture: true, site }, chests: [
      { x: 4, y: 64, z: 0, at: Date.now(), contents: {} },
      { x: 66, y: 64, z: 0 },
      { x: 106, y: 64, z: 0 },
      { x: -73, y: 64, z: 0, at: Date.now(), contents: { [name]: 4 } },
    ] }
    const fetch = () => tick.acquire(bot, ctx, name, 1, ingredient ? ['oak_fence_gate'] : [], [name], true)
    assert.equal(fetch(), 'running')
    assert.equal(bot.pathfinder.goal.x, 66)
    bot.entity.position = new Vec3(65, 64, 0)
    assert.equal(fetch(), 'running')
    await settle()
    assert.equal(take.mock.callCount(), 1)
    assert.equal(fetch(), 'running')
    assert.equal(bot.pathfinder.goal.x, -73)
  })

  it('replaces an unreachable table, mines the extra wood, then makes a fence', async (t) => {
    const pack = { oak_planks: 4, stick: 2 }
    const { bot, blocks, crafts, mines } = fixture(t, pack)
    blocks.set('20,64,0', 'crafting_table')
    const ctx = {
      stepStatus: 'running',
      home: { table: { x: 100, y: 64, z: 0 } },
      claimedTable: { x: 20, y: 64, z: 0 },
    }
    for (let i = 0; i < 50 && !pack.oak_fence; i++) {
      assert.equal(tick.buildMaterial(bot, ctx, 'oak_fence', 1, ['oak_fence']), 'running')
      await settle()
    }
    assert.equal(pack.oak_fence, 3)
    assert.deepEqual(crafts.map((op) => op.item), ['crafting_table', 'oak_planks', 'oak_fence'])
    assert.ok(crafts.at(-1).table.position.x < 10)
    assert.deepEqual(mines, [{ blockNames: ['oak_log'], n: 1 }])
    assert.equal(ctx.stepStatus, 'running')
  })

  it('crafts an affordable plank batch without mining the full deficit first', (t) => {
    const pack = { oak_log: 1 }
    const { bot, mines } = fixture(t, pack)
    assert.equal(tick.buildMaterial(bot, {}, 'oak_planks', 64, ['oak_planks']), 'running')
    assert.equal(pack.oak_planks, 4)
    assert.deepEqual(mines, [])
  })

  it('a loaded house sources its next missing item from a newly discovered chest', async (t) => {
    const { BEHAVIOURS: { build } } = require('../src/behaviours')
    const { MENU } = require('../src/goal')
    const Vec3 = require('vec3')
    const pack = {}
    const { bot, blocks, crafts } = fixture(t, pack)
    const chest = new Vec3(-2, 64, 0)
    blocks.set('-2,64,0', 'chest')
    bot.registry.blocksByName = { chest: { id: 100 } }
    bot.findBlocks = ({ matching }) => matching.includes(100) ? [chest] : []
    bot.openChest = async () => ({
      containerItems: () => [{ name: 'crafting_table', type: ids.crafting_table, count: 1 }],
      withdraw: async () => { pack.crafting_table = 1 },
      close: async () => {},
    })
    const ctx = { step: 'build', stepStatus: 'running', home: { site: { x: 0, y: 64, z: 0 } } }
    assert.equal(MENU.build.feasible({ time: 'day', planks: 0, table: 0, door: 0 }, bot, ctx), true)
    build(bot, ctx)
    await settle()
    assert.equal(pack.crafting_table, 1)
    assert.equal(ctx.stepStatus, 'running')
    assert.deepEqual(crafts, [])
  })
})

describe('acquire: mining a poor route falls back and ends bounded', () => {
  const mk = (items, extra) => ({ registry: acq.DEFAULT_REG, inventory: { items: () => items, emptySlotCount: () => 10 }, recipesAll: () => [], ...extra })
  it('smooth_stone is smelted from stone, stone from cobblestone (never a found block)', () => {
    const calls = []
    const b = mk([], { mine: (names) => { calls.push(names); return new Promise(() => {}) } })
    assert.strictEqual(tick.acquire(b, {}, 'smooth_stone', 3), 'running')
    assert.ok(calls[0].includes('stone') && !calls[0].includes('smooth_stone'), 'mines stone for cobblestone')
    const orig = tick.deps.driveFurnace
    const jobs = []
    tick.deps.driveFurnace = (_b, c) => { jobs.push(c.furnaceJob); return null }
    try {
      const inv = [{ name: 'stone', count: 3 }, { name: 'furnace', count: 1 }, { name: 'coal', count: 1 }]
      assert.strictEqual(tick.acquire(mk(inv), {}, 'smooth_stone', 3), 'running')
      assert.deepStrictEqual(jobs[0], { input: 'stone', output: 'smooth_stone', count: 3 })
      const inv2 = [{ name: 'cobblestone', count: 3 }, { name: 'furnace', count: 1 }, { name: 'coal', count: 1 }]
      assert.strictEqual(tick.acquire(mk(inv2), {}, 'smooth_stone', 3), 'running')
      assert.deepStrictEqual(jobs[1], { input: 'cobblestone', output: 'stone', count: 3 })
    } finally { tick.deps.driveFurnace = orig }
  })
  it('an unreachable plant: no re-mine after mine-noPath, the expedition ends failed, then fails fast', async () => {
    const calls = []
    const b = mk([], { mine: (n) => { calls.push(n); return Promise.reject(new Error('mine-noPath')) }, entity: { position: { x: 0, y: 64, z: 0 } }, blockAt: () => null, pathfinder: { setGoal: () => {} } })
    const ctx = { resources: { items: new Map() }, stepStatus: 'running' }
    assert.strictEqual(tick.acquire(b, ctx, 'sugar_cane', 45), 'running')
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    ctx.acquire.mineFail = { item: 'coal', at: Date.now() } // another item's failure overwrites the last one
    assert.strictEqual(tick.acquire(b, ctx, 'sugar_cane', 45), 'running')
    assert.strictEqual(ctx.acquire.expedition, 'sugar_cane')
    assert.strictEqual(calls.length, 1, 'the failed mine is not retried')
    ctx.acquire.noMine.sugar_cane.exp -= 6 * 60 * 1000
    assert.strictEqual(tick.acquire(b, ctx, 'sugar_cane', 45), 'failed:unreachable-sugar_cane')
    assert.strictEqual(tick.acquire(b, ctx, 'sugar_cane', 45), 'failed:unreachable-sugar_cane')
    assert.strictEqual(calls.length, 1)
  })
})

describe('acquire: per-call source filter (idkcraft-l6o2.5)', () => {
  const Vec3 = require('vec3')
  const { acceptSource } = require('../src/behaviours/fun-nature')
  const mkb = (mined) => ({
    registry: acq.DEFAULT_REG,
    inventory: { items: () => [], emptySlotCount: () => 10 },
    recipesAll: () => [],
    mine: (names) => { mined.push(names); return new Promise(() => {}) },
    entity: { position: new Vec3(0, 64, 0) },
    findBlocks: () => [new Vec3(40, 64, 0), new Vec3(50, 64, 0)], // garden 40 away, wild 50 away
    blockAt: (v) => {
      if (v.y < 64) return { name: 'grass_block', position: v }
      if (v.y === 64 && v.z === 0 && (v.x === 40 || v.x === 50)) return { name: 'poppy', position: v }
      if (v.y === 64 && v.z === 0 && v.x === 41) return { name: 'oak_fence', position: v }
      return { name: 'air', position: v }
    },
    pathfinder: { setGoal() {} },
  })
  it('a garden flower 40 blocks away is skipped for the wild one; the unreachable list is untouched', () => {
    const mined = []
    const b = mkb(mined)
    const ctx = { resources: { items: new Map() } }
    tick.acquire(b, ctx, 'poppy', 1, [], ['poppy'], true, true, (p) => acceptSource(b, ctx, p))
    assert.strictEqual(ctx.acquire.hand.t.x, 50)
    assert.deepStrictEqual(mined, [], 'no free-target mine')
    assert.strictEqual(ctx.unreachable, undefined)
  })
  it('without a filter the acquire mines as before', () => {
    const mined = []
    const ctx = { resources: { items: new Map() } }
    tick.acquire(mkb(mined), ctx, 'poppy', 1, [], ['poppy'], true)
    assert.strictEqual(mined.length, 1)
    assert.ok(!ctx.acquire.hand)
  })
})

it('Baritone farm and castle supply skip blind descents but retain verified stock', t => {
  const prior = process.env.BOT_BODY
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  process.env.BOT_BODY = 'baritone'
  const deep = { x: 15, y: 31, z: 63 }
  const bank = { x: 14, y: 65, z: 63 }
  const worker = {
    entity: { position: { x: 20, y: 65, z: 19 } },
    inventory: { items: () => [] },
    pathfinder: { setGoal(g) { this.goal = g } },
  }
  for (const step of ['castlefetch', 'farmbuild']) {
    const draw = chests => tick.fromChest(worker, { step, chests }, ['iron_ingot'], 1)
    assert.equal(draw([deep]), 'none')
    assert.equal(draw([deep, bank]), 'running')
    assert.equal(worker.pathfinder.goal.y, 65)
    assert.equal(draw([{ ...deep, contents: { iron_ingot: 4 }, at: Date.now() }]), 'running')
    assert.equal(worker.pathfinder.goal.y, 31)
  }
})
