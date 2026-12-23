'use strict'

// Unit tests for the equip step (idkcraft-atl.6): pickaxe -> sword -> ~32
// scaffold blocks, reusing the craft.js recipe machinery.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const equip = require('../src/behaviours/equip')

function mockBot({ items = [], ids = {}, recipes = {}, craftImpl = null, blockAtImpl = null, findBlocksImpl = null, digImpl = null, placeBlockImpl = null } = {}) {
  const lines = []
  const errs = []
  const itemsByName = {}
  for (const [name, id] of Object.entries(ids)) itemsByName[name] = { id }
  const calls = { craft: [], setGoal: 0, goals: [], dig: [], placeBlock: [], equipped: [] }
  const bot = {
    lines,
    errs,
    calls,
    _items: items,
    entity: { position: { x: 0, y: 64, z: 0 } },
    registry: { itemsByName },
    inventory: { items: () => bot._items },
    _syncWindow: async () => {}, // modern mineflayer: the verify resync is instant here
    recipesFor: (id) => {
      const name = Object.keys(ids).find((n) => ids[n] === id)
      if (!(name in recipes)) throw new Error(`unexpected recipesFor(${name})`)
      const r = recipes[name]
      return r ? [r] : []
    },
    craft: craftImpl || (async (recipe, count, table) => { calls.craft.push({ recipe, count, table }) }),
    blockAt: blockAtImpl || (() => null),
    findBlocks: findBlocksImpl || (() => []),
    dig: digImpl || (async (block) => { calls.dig.push(block) }),
    equip: async (item, dest) => {
      if (!item) throw new Error('Invalid item object in equip') // live mineflayer rejects non-objects
      calls.equipped.push({ item: item.name, dest })
    },
    placeBlock: placeBlockImpl || (async (ref, face) => { calls.placeBlock.push({ ref, face }) }),
    pathfinder: {
      setGoal: (goal) => { calls.setGoal++; calls.goals.push(goal) },
      isMoving: () => false,
    },
    chat: (line) => { lines.push(String(line)) },
  }
  const origError = console.error
  console.error = (m) => { errs.push(String(m)) }
  bot.restoreError = () => { console.error = origError }
  return bot
}

const IDS = {
  oak_log: 17, oak_planks: 18, stick: 280, crafting_table: 58,
  wooden_pickaxe: 270, stone_pickaxe: 274, wooden_sword: 268, stone_sword: 272,
}
const recipeFor = (name, count = 1) => ({ result: { name, count } })
const TABLE = { name: 'crafting_table' }

function freshCtx(home) {
  return { lastGoalKey: '', stepStatus: 'running', home: home || null }
}

async function flush() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve))
}

// xg9: paced crafts take real time (60 ms/op); poll for N craft calls.
async function untilCrafts(bot, n, timeoutMs = 8000) {
  const t0 = Date.now()
  while (bot.calls.craft.length < n) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`craft calls stuck at ${bot.calls.craft.length}, want ${n}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await flush()
}

// Craft lands the item, like a live window update before the next tick.
function landingCraft(bot) {
  return async (recipe, count, table) => {
    bot.calls.craft.push({ recipe, count, table })
    bot._items.push({ name: recipe.result.name, count: recipe.result.count || 1 })
  }
}

// g0z.25: the verify slow path settles 500 ms after the craft call, so a
// strike lands later than the call — poll the ledger, not the calls.
async function untilStrikes(ctx, item, n, timeoutMs = 8000) {
  const t0 = Date.now()
  for (;;) {
    const got = (ctx.equip && ctx.equip.made && ctx.equip.made[item]) || 0
    // A stall spends the ledger (resetRunCounters): the failure is the proof.
    if (got >= n || (typeof ctx.stepStatus === 'string' && ctx.stepStatus.startsWith('failed:equip-'))) {
      await flush()
      return
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`strikes stuck at ${got}, want ${n}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function untilLines(bot, n, timeoutMs = 5000) {
  const t0 = Date.now()
  while (bot.lines.length < n) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`chat stuck at ${bot.lines.length} lines, want ${n}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await flush()
}

describe('equip step', () => {
  it('pickaxe first: planks + sticks + placed table crafts wooden_pickaxe', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('wooden_pickaxe'))
    assert.equal(bot.calls.craft[0].count, 1)
    assert.deepEqual(bot.calls.craft[0].table, TABLE)
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('cobble picks stone, the sword lands in hand via equipGear', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 2 }, { name: 'stick', count: 1 }],
      ids: IDS,
      recipes: { stone_sword: recipeFor('stone_sword') },
      blockAtImpl: () => TABLE,
    })
    bot.craft = landingCraft(bot)
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('stone_sword'))
    assert.deepEqual(bot.calls.equipped, [{ item: 'stone_sword', dest: 'hand' }])
    assert.deepEqual(bot.lines, ['equipped stone_sword'])
    bot.restoreError()
  })

  it('chains across ticks: pickaxe lands, the next tick crafts the sword', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 6 }, { name: 'stick', count: 3 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe'), wooden_sword: recipeFor('wooden_sword') },
      blockAtImpl: () => TABLE,
    })
    bot.craft = landingCraft(bot)
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('wooden_pickaxe'))
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 2)
    assert.equal(bot.calls.craft.length, 2)
    assert.deepEqual(bot.calls.craft[1].recipe, recipeFor('wooden_sword'))
    bot.restoreError()
  })

  it('sticks first when short: planks but no sticks crafts sticks, no table', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('stick', 4))
    assert.equal(bot.calls.craft[0].table, null)
    bot.restoreError()
  })

  it('logs become planks first', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_log', count: 2 }],
      ids: IDS,
      recipes: { oak_planks: recipeFor('oak_planks', 4) },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('oak_planks', 4))
    assert.equal(bot.calls.craft[0].table, null)
    bot.restoreError()
  })

  it('no materials fails loudly, crafts nothing', async () => {
    const bot = mockBot({ items: [], ids: IDS, recipes: {} })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.equal(bot.errs.length, 1)
    bot.restoreError()
  })

  it('no table anywhere fails no-table-item', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: {},
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-table-item'))
    bot.restoreError()
  })

  it('inventory table is placed beside the body, then the tool is crafted', async () => {
    // Beside, never under: the feet cell collides with the bot and live
    // servers reject the placement (no-table loop).
    let placed = null
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.placeBlock.length, 1)
    assert.deepEqual(placed, { x: 1, y: 64, z: 0 })
    assert.deepEqual(bot.calls.equipped, [{ item: 'crafting_table', dest: 'hand' }])
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('wooden_pickaxe'))
    assert.equal(bot.calls.craft[0].table.name, 'crafting_table')
    bot.restoreError()
  })

  // Flora spots (idkcraft-u07s revmux 01 core-1): the rig failed with the
  // table in the pack because every grassy neighbour read as occupied.
  it('u07s: short_grass in every neighbour still places the carried table', async () => {
    let placed = null
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'short_grass' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx() // home=none: the castle-rig repro
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.placeBlock.length, 1, `errs: ${bot.errs}`)
    assert.deepEqual(placed, { x: 1, y: 64, z: 0 })
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('wooden_pickaxe'))
    bot.restoreError()
  })

  it('u07s: cave_air neighbours read as free', async () => {
    let placed = null
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'cave_air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.placeBlock.length, 1, `errs: ${bot.errs}`)
    assert.equal(bot.calls.craft.length, 1)
    bot.restoreError()
  })

  // Non-replaceable flora (idkcraft-u07s revmux 02 core-1): vanilla
  // placement REFUSES flowers and torches (BlockPlaceContext.canPlace is
  // false), so those neighbours read as occupied and plain air wins.
  it('u07s: poppy and torch neighbours are skipped, air wins', async () => {
    let placed = null
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        if (p.y !== 64) return { name: 'air' }
        if (p.x === 1 && p.z === 0) return { name: 'poppy' }
        if (p.x === -1 && p.z === 0) return { name: 'torch' }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.placeBlock.length, 1, `errs: ${bot.errs}`)
    assert.deepEqual(placed, { x: 0, y: 64, z: 1 }, 'air at +z wins over poppy at +x and torch at -x')
    assert.equal(bot.calls.craft.length, 1)
    bot.restoreError()
  })

  it('far home table: walks into reach, crafts nothing yet, one goal', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: {},
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 100, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'running')
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.setGoal, 1) // deduped while walking
    bot.restoreError()
  })

  it('blocks: dirt in reach digs; a full kit is done', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 5 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 64, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.deepEqual(bot.calls.dig[0], { x: 1, y: 64, z: 0, name: 'dirt' })
    assert.equal(ctx.stepStatus, 'running')
    bot._items = [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 32 }]
    equip(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'done')
    bot.restoreError()
  })

  it('no dirt near fails loudly instead of digging forever', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    bot.restoreError()
  })

  it('never digs the ground under its own feet', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 0, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    bot.restoreError()
  })

  it('never digs scaffold out of the castle ground (g0z.4)', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 1, name: 'dirt' }],
    })
    const ctx = { ...freshCtx(), castle: { site: { x: -2, y: 64, z: -2 }, rot: 0, blocked: {} } }
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    bot.restoreError()
  })

  it('never digs the porch: apron ground is skipped in the scan (idkcraft-0mlh)', async () => {
    const home = { v: 2, site: { x: 97, y: 71, z: -357 }, interior: { min: { x: 98, y: 71, z: -356 }, max: { x: 102, y: 72, z: -353 } } }
    const porch = [{ x: 98, y: 69, z: -360 }]
    for (let x = 95; x <= 104; x++) for (const z of [-359, -358]) porch.push({ x, y: 70, z }) // > count 16
    const far = { x: 100, y: 70, z: -366 }
    // Mirrors mineflayer: a useExtraInfo function filters full blocks, then
    // the nearest `count` survive — porch cells must not starve the pool.
    const scan = (cells) => (o) => cells.map((v) => ({ ...v, name: 'grass_block' }))
      .filter((v) => !o.useExtraInfo || o.useExtraInfo({ name: v.name, position: v })).slice(0, o.count)
    const kit = [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }]
    let bot = mockBot({ items: kit, ids: IDS, recipes: {}, findBlocksImpl: scan([...porch, far]) })
    bot.entity.position = { x: 100.5, y: 71, z: -357.5 } // at the door
    let ctx = freshCtx(home)
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'running')
    assert.match(ctx.lastGoalKey, /^equip-dig:100,70,-366$/, 'walks past the porch to open ground')
    bot.restoreError()
    bot = mockBot({ items: kit, ids: IDS, recipes: {}, findBlocksImpl: scan(porch) })
    bot.entity.position = { x: 100.5, y: 71, z: -357.5 }
    ctx = freshCtx(home)
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks', 'only porch ground: no-dirt, never the pit')
    bot.restoreError()
    // Standing in an old porch pit (feet y=69): the walls beside it stay put.
    bot = mockBot({ items: kit, ids: IDS, recipes: {}, findBlocksImpl: scan([{ x: 102, y: 69, z: -358 }, { x: 101, y: 70, z: -359 }]) })
    bot.entity.position = { x: 101.5, y: 69, z: -357.5 }
    ctx = freshCtx(home)
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks', 'equip in the pit never widens it')
    bot.restoreError()
  })

  it('never recycles its own scaffold in the footprint (idkcraft-6x7.12)', async () => {
    const home = { v: 2, site: { x: 97, y: 71, z: -357 }, interior: { min: { x: 98, y: 71, z: -356 }, max: { x: 102, y: 72, z: -353 } } }
    // An approach pillar inside the box above the floor (own since dahd, so
    // the dig guard allows it) plus natural dirt far outside the footprint.
    const pillar = { x: 100, y: 72, z: -355 }
    const far = { x: 100, y: 70, z: -366 }
    // Mirrors mineflayer: a useExtraInfo function filters full blocks, then
    // the nearest `count` survive.
    const scan = (cells) => (o) => cells.map((v) => ({ ...v, name: 'dirt' }))
      .filter((v) => !o.useExtraInfo || o.useExtraInfo({ name: v.name, position: v })).slice(0, o.count)
    const kit = [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }]
    const own = () => ({ lastGoalKey: '', stepStatus: 'running', home, placedByBot: new Set(['100,72,-355']) })
    let bot = mockBot({ items: kit, ids: IDS, recipes: {}, findBlocksImpl: scan([pillar, far]) })
    bot.entity.position = { x: 100.5, y: 71, z: -357.5 } // at the door, the pillar is nearer
    let ctx = own()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.match(ctx.lastGoalKey, /^equip-dig:100,70,-366$/, 'walks past its own pillar to open ground')
    bot.restoreError()
    // Only own pillars around: no-dirt, never the recycle.
    bot = mockBot({ items: kit, ids: IDS, recipes: {}, findBlocksImpl: scan([pillar]) })
    bot.entity.position = { x: 100.5, y: 71, z: -357.5 }
    ctx = own()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks', 'only own pillars: no-dirt, never the recycle')
    bot.restoreError()
    // Outside the footprint our pillars stay pre-dahd refills: skipping them
    // lengthened mid-build refill walks into dig-unreachable starvation on
    // the rig (runs 7/9: scaffold 0, then build wedges) — they are the
    // short doorway exits, not churn. (The laid-name check inside
    // isOwnPlaced is pinned by the dahd swap cases in protect.test.js, not
    // here: outside the footprint any own cell digs regardless of the name.)
    const road = { x: 110, y: 70, z: -366 }
    const ownRoad = () => ({ lastGoalKey: '', stepStatus: 'running', home, placedByBot: new Set(['110,70,-366']) })
    bot = mockBot({ items: kit, ids: IDS, recipes: {}, findBlocksImpl: scan([road]) })
    bot.entity.position = { x: 105.5, y: 71, z: -365.5 }
    ctx = ownRoad()
    equip(bot, ctx, null, {})
    await flush()
    assert.match(ctx.lastGoalKey, /^equip-(dig|pickup):110,70,-366$/, 'own roadside pillar: pre-dahd refill')
    bot.restoreError()
  })

  it('stone holds the pickaxe first: no hand-mining, no lost drops', async () => {
    const pick = { name: 'stone_pickaxe', count: 1 }
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, pick],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 64, z: 0, name: 'stone' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.deepEqual(bot.calls.equipped, [{ item: 'stone_pickaxe', dest: 'hand' }])
    assert.equal(bot.calls.dig.length, 1)
    bot.restoreError()
  })

  it('ghost crafts stall out: three strikes fail instead of looping', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    for (let i = 0; i < 3; i++) {
      equip(bot, ctx, null, {})
      await untilCrafts(bot, i + 1)
      await untilStrikes(ctx, 'wooden_pickaxe', i + 1)
    }
    assert.equal(bot.calls.craft.length, 3)
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('craft-stall')))
    bot.restoreError()
  })

  it('wrong block after placement fails table-place instead of a window timeout', async () => {
    // Live 26.1 lesson: a planks block reads truthy, and activating it
    // waits out the 20 s window timeout instead of failing.
    let placed = false
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return placed ? { name: 'oak_planks' } : { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = true // the server put planks (wrong held item) where the table goes
      },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.placeBlock.length, 1)
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('table-place')))
    bot.restoreError()
  })

  it('ghost home table falls through to the inventory branch', async () => {
    let placed = null
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx({ table: { x: 50, y: 64, z: 50 } }) // mined away: reads air
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.placeBlock.length, 1)
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('wooden_pickaxe'))
    bot.restoreError()
  })

  it('ghost home table with no spare fails no-table-item instead of stalling', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: {},
      blockAtImpl: () => ({ name: 'air' }),
    })
    const ctx = freshCtx({ table: { x: 50, y: 64, z: 50 } })
    ctx.claimedTable = { x: 50, y: 64, z: 50 } // stale: retract so craft rebuilds
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('no-table-item')))
    assert.equal(ctx.claimedTable, undefined)
    bot.restoreError()
  })

  it('walking to a table that never arrives fails table-unreachable', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: {},
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 100, y: 64, z: 0 } })
    for (let i = 0; i < 21; i++) {
      equip(bot, ctx, null, {})
      await flush()
      if (ctx.stepStatus !== 'running') break
    }
    assert.equal(bot.calls.setGoal, 1) // one goal, then patience, then fail
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('table-unreachable')))
    bot.restoreError()
  })

  it('placed table is claimed menu-visibly, never as the home table', async () => {
    // Revmux round-1: writing ctx.home.table shadowed the blueprint cell
    // (build claims only while unset) and the house never finished.
    let placed = null
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx({ site: { x: 0, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1)
    assert.equal(ctx.home.table, undefined) // the blueprint cell stays build's
    assert.deepEqual({ x: ctx.claimedTable.x, y: ctx.claimedTable.y, z: ctx.claimedTable.z }, placed) // menu-visible claim, homeless or not
    assert.equal(typeof ctx.claimedTable.floored, 'function', 'Vec3 claim (h9z): readers blockAt() it')
    bot.restoreError()
  })

  it('digs only in pickup reach: steps in first so drops land at the feet', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 3, y: 64, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {}) // 3 blocks away: walk, do not dig
    await flush()
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.dig.length, 0)
    bot.entity.position = { x: 2, y: 64, z: 0 } // arrived: dig now
    ctx.lastGoalKey = ''
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    bot.restoreError()
  })

  it('an approach that never arrives fails dig-unreachable', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 3, y: 64, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    for (let i = 0; i < 31; i++) {
      equip(bot, ctx, null, {})
      await flush()
      if (ctx.stepStatus !== 'running') break
    }
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs.some((e) => e.includes('dig-unreachable')))
    bot.restoreError()
  })

  it('chains leftover logs: sticks satisfied, rock short, logs remain', async () => {
    // Revmux round-1: 2 logs stalled after one planks op while logs were
    // still on hand. The consuming mock proves the chain runs to the tool.
    const bot = mockBot({
      items: [{ name: 'oak_log', count: 1 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { oak_planks: recipeFor('oak_planks', 4), wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    bot.craft = async (recipe, count, table) => {
      bot.calls.craft.push({ recipe, count, table })
      if (recipe.result.name.endsWith('_planks')) {
        const log = bot._items.find((i) => i.name === 'oak_log')
        if (log) log.count -= 1
        bot._items.push({ name: 'oak_planks', count: 4 })
      } else {
        bot._items.push({ name: recipe.result.name, count: 1 })
      }
    }
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('oak_planks', 4))
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 2)
    assert.equal(bot.calls.craft.length, 2)
    assert.deepEqual(bot.calls.craft[1].recipe, recipeFor('wooden_pickaxe'))
    assert.equal(ctx.stepStatus, 'running') // chained, never failed
    bot.restoreError()
  })

  it('finished runs spend their counters: the next pick starts fresh', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [],
    })
    const ctx = freshCtx()
    ctx.equip = { digs: 64, walkWaits: 20, approachWaits: 30, made: { wooden_pickaxe: 2 } }
    equip(bot, ctx, null, {}) // no dirt: fails, and the stale budget clears
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.deepEqual(ctx.equip, {})
    bot.restoreError()
  })

  it('registers in BEHAVIOURS under equip', () => {
    const { BEHAVIOURS } = require('../src/index')
    assert.equal(BEHAVIOURS.equip, equip)
  })
})

describe('equip failure edges (idkcraft-pun)', () => {
  it('planks without a stick recipe fail no-stick-recipe', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: null },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.ok(bot.errs[0].includes('no-stick-recipe'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('logs without a planks recipe fail no-planks-recipe', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_log', count: 2 }],
      ids: IDS,
      recipes: { oak_planks: null },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.ok(bot.errs[0].includes('no-planks-recipe'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('sticks plus logs without a planks recipe fail converting the rock', async () => {
    const bot = mockBot({
      items: [{ name: 'stick', count: 2 }, { name: 'oak_log', count: 2 }],
      ids: IDS,
      recipes: { oak_planks: null },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.ok(bot.errs[0].includes('no-planks-recipe'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('sticks alone fail no-materials', async () => {
    const bot = mockBot({ items: [{ name: 'stick', count: 2 }], ids: IDS, recipes: {} })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.ok(bot.errs[0].includes('no-materials'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('table lands but the tool recipe is gone: no-recipe fails loudly', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: null },
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-recipe'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('missing bot.craft fails instead of throwing', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
    })
    delete bot.craft
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-stick')
    assert.ok(bot.errs[0].includes('bot.craft missing'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('throwing craft fails with the window error', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
      craftImpl: async () => { throw new Error('window busy') },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-stick')
    assert.ok(bot.errs[0].includes('window busy'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('hanging craft fails craft-timeout on the deadline', async () => {
    const { mock } = require('node:test')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const bot = mockBot({
        items: [{ name: 'oak_planks', count: 4 }],
        ids: IDS,
        recipes: { stick: recipeFor('stick', 4) },
        craftImpl: () => new Promise(() => {}), // hung window
      })
      const ctx = freshCtx()
      equip(bot, ctx, null, {})
      mock.timers.tick(30001)
      await flush()
      assert.equal(ctx.stepStatus, 'failed:equip-stick')
      assert.ok(bot.errs[0].includes('craft-timeout'), `errs: ${bot.errs}`)
      bot.restoreError()
    } finally {
      mock.timers.reset()
    }
  })

  it('landed craft clears strikes, frozen guard held', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
    })
    bot.craft = landingCraft(bot)
    const ctx = freshCtx()
    ctx.equip = { made: Object.freeze({ stick: 2 }) }
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.ok(bot.lines.some((l) => l === 'equipped stick'), `lines: ${bot.lines}`)
    assert.deepEqual(bot.errs, [])
    bot.restoreError()
  })

  it('flaky inventory degrades the table hunt to no-table-item', async () => {
    // items() dies mid-tick: tableFor reads [] and fails loudly instead of
    // crashing the tick. 6 = hasPickaxe + 4 toolOp reads, so the 6th call is
    // tableFor's itemsOf; the calls assert below keeps this honest if a read
    // is added or removed upstream.
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
    })
    let calls = 0
    bot.inventory.items = () => {
      calls++
      if (calls >= 6) throw new Error('window flicker')
      return bot._items
    }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.ok(calls >= 6, `items() throw reached tableFor, calls=${calls}`)
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-table-item'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('nameless find hit is named through blockAt', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 5 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 64, z: 0 }],
      blockAtImpl: (p) => ({ name: 'dirt', position: p }),
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('far dirt walks into reach first', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 5 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 20, y: 64, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.lastGoalKey, 'equip-dig:20,64,0')
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('dig error fails the blocks loudly', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 5 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 64, z: 0, name: 'dirt' }],
      digImpl: async () => { throw new Error('ghost block') },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('ghost block'), `errs: ${bot.errs}`)
    bot.restoreError()
  })
})

describe('equip helper residuals (idkcraft-17a)', () => {
  // NOTE: no itemsOf-throw test beyond the flaky one below: a persistently
  // throwing items() empties every tally first (no-materials), so only the
  // flaky-mid-tick shape reaches itemsOf with garbage.
  it('flaky non-array inventory degrades the held search, the dig proceeds', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'stone' }],
      blockAtImpl: (q) => ({ name: q && q.y >= 64 ? 'air' : 'stone' }), // open ground: stone below, air at feet
    })
    let calls = 0
    bot.inventory.items = () => {
      calls++
      // x15: the upgrade pre-read (rank) runs before kind, so the garbage
      // starts one call later — kind + scaffold + digTargets still ok, and
      // the held search still sees the garbage.
      if (calls >= 6) return {}
      return bot._items
    }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.ok(calls >= 6, `held search hit the garbage, calls=${calls}`)
    assert.equal(bot.calls.dig.length, 1, 'no held pickaxe found, still digs')
    assert.deepEqual(bot.calls.equipped, [], 'garbled inventory holds nothing')
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('a message-less craft error still logs the failure', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
      craftImpl: async () => { throw ({ code: 'EWINDOW' }) },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-stick')
    assert.ok(bot.errs.join(' ').includes('[object Object]'), `raw err logged: ${bot.errs}`)
    bot.restoreError()
  })

  it('a failing error log never throws out of the step', () => {
    const bot = mockBot({ items: [{ name: 'stick', count: 2 }], ids: IDS, recipes: {} })
    console.error = () => { throw new Error('log sink gone') }
    const ctx = freshCtx()
    try {
      assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    } finally {
      bot.restoreError()
    }
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
  })

  it('a claim identical to our station scans once, not twice', async () => {
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
    })
    const station = { x: 5, y: 64, z: 0 }
    let stationReads = 0
    let placed = null
    bot.blockAt = (p) => {
      // Coord match, not identity (h9z): tableFor normalises claims to Vec3.
      if (p.x === station.x && p.y === station.y && p.z === station.z) {
        stationReads++
        return null // ghosted: falls through to the inventory branch
      }
      if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
        return { name: 'crafting_table', position: { ...placed } }
      }
      if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
      return { name: 'air' }
    }
    bot.placeBlock = async (ref, face) => {
      bot.calls.placeBlock.push({ ref, face })
      placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
    }
    const ctx = freshCtx()
    ctx.equip = { tablePos: station }
    ctx.claimedTable = station // same ref: dedup, one scan
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(stationReads, 1, 'ghost scanned once')
    assert.equal(bot.calls.craft.length, 1, 'inventory branch places and crafts')
    bot.restoreError()
  })

  it('a throwing station lookup falls through to the inventory branch', async () => {
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
    })
    const station = { x: 5, y: 64, z: 0 }
    let placed = null
    bot.blockAt = (p) => {
      if (p.x === station.x && p.y === station.y && p.z === station.z) throw new Error('chunk gone') // coord match (h9z): reads are Vec3-normalised
      if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
        return { name: 'crafting_table', position: { ...placed } }
      }
      if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
      return { name: 'air' }
    }
    bot.placeBlock = async (ref, face) => {
      bot.calls.placeBlock.push({ ref, face })
      placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
    }
    const ctx = freshCtx()
    ctx.claimedTable = station
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(bot.calls.craft.length, 1, 'placed from inventory and crafted')
    bot.restoreError()
  })

  it('reaching the table clears a piled walk wait', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    ctx.equip = { walkWaits: 5 }
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1)
    assert.equal(ctx.equip.walkWaits, 0, 'arrival resets the stall budget')
    bot.restoreError()
  })

  it('a table in hand without placeBlock fails no-table-item', async () => {
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      // Solid ground: without the placeBlock guard the scan would find a
      // cell and die calling the missing driver (revmux round-1).
      blockAtImpl: (p) => (p.y === 63
        ? { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        : { name: 'air' }),
    })
    delete bot.placeBlock
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.join(' ').includes('no-table-item'), `errs: ${bot.errs}`)
    bot.restoreError()
  })
})

describe('equip table-branch residuals (idkcraft-17a)', () => {
  it('no solid ground anywhere fails no-table-ref', async () => {
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => null, // void below, air cells: nowhere to stand a table
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.join(' ').includes('no-table-ref'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.placeBlock.length, 0)
    bot.restoreError()
  })

  it('a throwing hold still places the table', async () => {
    let placed = null
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    bot.equip = async () => { throw new Error('hand stuck') }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.placeBlock.length, 1)
    assert.equal(bot.calls.craft.length, 1, 'placement decides, not the hold')
    bot.restoreError()
  })

  it('an unreadable placed cell fails table-place', async () => {
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
    })
    let reads = 0
    bot.blockAt = (p) => {
      reads++
      if (reads >= 3) throw new Error('reread gone') // below, cell, then the verify read
      if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
      return { name: 'air' }
    }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.ok(reads >= 3, `verify read attempted, reads=${reads}`)
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.join(' ').includes('table-place'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('an unclaimable station still crafts the tool', async () => {
    let placed = null
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx()
    Object.defineProperty(ctx, 'claimedTable', { value: undefined }) // read-only: the claim write throws
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1, 'claim failure does not fail the tool')
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('one plank plus logs converts the logs, not sticks', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 1 }, { name: 'oak_log', count: 2 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4), oak_planks: recipeFor('oak_planks', 4) },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('oak_planks', 4))
    bot.restoreError()
  })

  it('sticks without rock or logs fail no-materials', async () => {
    const bot = mockBot({
      items: [{ name: 'stick', count: 2 }],
      ids: IDS,
      recipes: {},
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.ok(bot.errs.join(' ').includes('no-materials'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.craft.length, 0)
    bot.restoreError()
  })

  it('an in-flight op blocks a second one', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
    })
    const ctx = freshCtx()
    ctx.equipInFlight = true
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('does nothing without a body', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
    })
    bot.entity = null
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'running', 'silent, not failed')
    bot.restoreError()
  })
})

describe('equip dig residuals (idkcraft-17a)', () => {
  it('a landed craft deletes its strike counter', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
    })
    bot.craft = landingCraft(bot)
    const ctx = freshCtx()
    ctx.equip = { made: { stick: 2 } }
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.equip.made.stick, undefined, 'strikes cleared on landing')
    bot.restoreError()
  })

  it('the first dig starts the counter at one', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(ctx.equip.digs, 1)
    bot.restoreError()
  })

  it('sixty-four fruitless digs fail dig-stall', () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    ctx.equip = { digs: 64 }
    equip(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs.join(' ').includes('dig-stall'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.dig.length, 0)
    bot.restoreError()
  })

  it('soft dirt wins over nearer stone', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [
        { x: 1, y: 63, z: 0, name: 'stone' },
        { x: 1, y: 63, z: 1, name: 'dirt' },
      ],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.deepEqual([bot.calls.dig[0].x, bot.calls.dig[0].name], [1, 'dirt'])
    assert.deepEqual(bot.calls.equipped, [], 'no pickaxe held for dirt')
    bot.restoreError()
  })

  it('does not re-issue the dig walk on the same key', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 10, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    ctx.lastGoalKey = 'equip-dig:10,63,0'
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.setGoal, 0, 'already walking there')
    assert.equal(bot.calls.dig.length, 0)
    bot.restoreError()
  })

  it('reaching the dirt clears a piled approach wait', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    ctx.equip = { approachWaits: 3 }
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(ctx.equip.approachWaits, 0, 'arrival resets the stall budget')
    bot.restoreError()
  })

  it('a dig already flying blocks a second one', async () => {
    let release
    const gate = new Promise((r) => { release = r })
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
      digImpl: () => gate,
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {}) // first dig starts, hangs on the gate
    await flush()
    equip(bot, ctx, null, {}) // second tick while flying: nothing new
    await flush()
    assert.equal(ctx.equip.digs, 1, 'one attempt counted')
    release()
    await flush()
    bot.restoreError()
  })

  it('no dig driver waits silently instead of failing', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    delete bot.dig
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.equip.digs, 0, 'no attempt counted')
    bot.restoreError()
  })

  it('hard rock without a hold still digs', async () => {
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'stone' }],
    })
    delete bot.equip
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('the find filter runs through the mock like the driver', async () => {
    // The matching callback is a real func: a faithful findBlocks calls it.
    // A nameless hit is rejected up front even though blockAt could name it.
    const bot = mockBot({
      items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }],
      ids: IDS,
      recipes: {},
      findBlocksImpl: (opts) => [{ x: 1, y: 63, z: 0 }].filter((b) => opts.matching(b)),
      blockAtImpl: () => ({ name: 'dirt' }),
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs.join(' ').includes('no-dirt'), `nameless hit filtered: ${bot.errs}`)
    assert.equal(bot.calls.dig.length, 0)
    bot.restoreError()
  })

  it('a hanging placement fails table-timeout on the deadline', async () => {
    const { mock } = require('node:test')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const bot = mockBot({
        items: [
          { name: 'oak_planks', count: 3 },
          { name: 'stick', count: 2 },
          { name: 'crafting_table', count: 1 },
        ],
        ids: IDS,
        recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
        blockAtImpl: (p) => {
          if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
          return { name: 'air' }
        },
        placeBlockImpl: () => new Promise(() => {}), // hung placement
      })
      const ctx = freshCtx()
      equip(bot, ctx, null, {})
      mock.timers.tick(15001)
      await flush()
      assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
      assert.ok(bot.errs[0].includes('table-timeout'), `errs: ${bot.errs}`)
      bot.restoreError()
    } finally {
      mock.timers.reset()
    }
  })
})

describe('equip guard-arm residuals (idkcraft-17a batch Q)', () => {
  const KIT = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]
  const PLACE_ITEMS = [
    { name: 'crafting_table', count: 1 },
    { name: 'oak_planks', count: 3 },
    { name: 'stick', count: 2 },
  ]

  it('Q01 ground without a position is skipped, no-table-ref', async () => {
    const bot = mockBot({
      items: PLACE_ITEMS,
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => (p.y === 63 ? { name: 'dirt' } : { name: 'air' }),
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-table-ref'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.placeBlock.length, 0)
    bot.restoreError()
  })

  it('Q02 ground without a name is skipped, no-table-ref', async () => {
    const bot = mockBot({
      items: PLACE_ITEMS,
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => (p.y === 63 ? { position: { x: p.x, y: p.y, z: p.z } } : { name: 'air' }),
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-table-ref'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.placeBlock.length, 0)
    bot.restoreError()
  })

  it('Q03 air ground is skipped, no-table-ref', async () => {
    const bot = mockBot({
      items: PLACE_ITEMS,
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => (p.y === 63
        ? { name: 'air', position: { x: p.x, y: p.y, z: p.z } }
        : { name: 'air' }),
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-table-ref'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.placeBlock.length, 0)
    bot.restoreError()
  })

  it('Q04 occupied cells are skipped, no-table-ref', async () => {
    const bot = mockBot({
      items: PLACE_ITEMS,
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => ({ name: 'stone', position: { x: p.x, y: p.y, z: p.z } }),
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-table-ref'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.placeBlock.length, 0)
    bot.restoreError()
  })

  it('Q05 a cell without a name reads free, placement attempted', async () => {
    const bot = mockBot({
      items: PLACE_ITEMS,
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => (p.y === 63
        ? { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        : {}),
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    // Free cell, placed, but the reread finds no table: table-place, not no-table.
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('table-place'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.placeBlock.length, 1)
    bot.restoreError()
  })

  it('Q06 null scan hits are skipped, no-dirt', async () => {
    const bot = mockBot({ items: KIT, ids: IDS, recipes: {}, findBlocksImpl: () => [null] })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('Q07 a hit without x is skipped even when named, no-dirt', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.dig.length, 0)
    bot.restoreError()
  })

  it('Q08 a throwing blockAt degrades the hit to no-dirt', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0 }],
      blockAtImpl: () => { throw new Error('chunk not loaded') },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.dig.length, 0)
    bot.restoreError()
  })

  it('Q09 a named non-target hit is skipped, no-dirt', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'sand' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
    assert.equal(bot.calls.dig.length, 0)
    bot.restoreError()
  })

  it('Q11 a missing pathfinder waits silently instead of throwing', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 10, y: 63, z: 0, name: 'dirt' }],
    })
    bot.pathfinder = null
    const ctx = freshCtx()
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.equip.approachWaits, 1)
    assert.equal(bot.calls.setGoal, 0)
    bot.restoreError()
  })

  it('Q12 a missing pathfinder waits silently on the table walk', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    bot.pathfinder = null
    const ctx = freshCtx({ table: { x: 20, y: 64, z: 0 } })
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.equip.walkWaits, 1)
    assert.equal(bot.calls.setGoal, 0)
    bot.restoreError()
  })

  it('Q14 a throwing scan degrades to no-dirt', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => { throw new Error('scan failed') },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('Q15 a null scan degrades to no-dirt', async () => {
    const bot = mockBot({ items: KIT, ids: IDS, recipes: {}, findBlocksImpl: () => null })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('Q16 a rejected placement fails with the raw error', async () => {
    const bot = mockBot({
      items: PLACE_ITEMS,
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => (p.y === 63
        ? { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        : { name: 'air' }),
      placeBlockImpl: async () => { throw new Error('placement rejected') },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('placement rejected'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('Q17 two planks fall short of the rock, no-materials (rock-short line)', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 2 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: {},
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.match(bot.errs[0], /error=no-materials$/, `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('Q18 a craft resolving after the deadline settles exactly once', async () => {
    const { mock } = require('node:test')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      let release = null
      const bot = mockBot({
        items: [{ name: 'oak_planks', count: 4 }],
        ids: IDS,
        recipes: { stick: recipeFor('stick', 4) },
        craftImpl: () => new Promise((_, reject) => { release = reject }),
      })
      const ctx = freshCtx()
      equip(bot, ctx, null, {})
      mock.timers.tick(30001)
      await flush()
      assert.equal(ctx.stepStatus, 'failed:equip-stick')
      assert.equal(bot.errs.length, 1)
      release(new Error('late window error'))
      await flush()
      await flush()
      assert.equal(bot.errs.length, 1, `second settlement must be a no-op: ${bot.errs}`)
      assert.equal(ctx.stepStatus, 'failed:equip-stick')
      bot.restoreError()
    } finally {
      mock.timers.reset()
    }
  })

  it('Q-sort1 two dirts dig the nearer one', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [
        { x: 10, y: 63, z: 0, name: 'dirt' },
        { x: 1, y: 63, z: 0, name: 'dirt' },
      ],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(bot.calls.dig[0].x, 1, `dug: ${JSON.stringify(bot.calls.dig)}`)
    bot.restoreError()
  })


})

describe('equip reset/fail residuals (idkcraft-17a batch R)', () => {
  const KIT = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]

  it('R-frozen a frozen counter block still fails the step instead of throwing', async () => {
    const bot = mockBot({ items: [], ids: IDS, recipes: {} })
    const ctx = freshCtx()
    ctx.equip = Object.freeze({ digs: 1 })
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-pickaxe')
    assert.ok(bot.errs[0].includes('no-materials'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('R-nullitem a null inventory slot does not break the table hunt', async () => {
    let placed = null
    const bot = mockBot({
      items: [null, { name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx()
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(bot.calls.craft.length, 1, `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('R-twice a landed dig clears the flight flag, the next tick digs again', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 2, 'second tick must dig, not stall in-flight')
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('R-holdthrow a throwing hold fails the blocks loudly', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'stone' }],
    })
    bot.equip = async () => { throw new Error('hand stuck') }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('hand stuck'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('R-nullerr a null craft error still logs the failure', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
      craftImpl: async () => { throw null },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-stick')
    assert.equal(bot.errs.length, 1)
    assert.ok(bot.errs[0].includes('error=null'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('R-ststring a non-object counter block is replaced, the dig proceeds', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    ctx.equip = 'stale'
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(typeof ctx.equip, 'object')
    bot.restoreError()
  })

  it('R-chatthrow a throwing chat does not fail a landed craft', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 4 }],
      ids: IDS,
      recipes: { stick: recipeFor('stick', 4) },
    })
    bot.craft = landingCraft(bot)
    bot.chat = () => { throw new Error('chat dead') }
    const ctx = freshCtx()
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running', `errs: ${bot.errs}`)
    assert.equal(bot.errs.length, 0)
    bot.restoreError()
  })
})

describe('equip place/dig guard residuals (idkcraft-17a batch S)', () => {
  const KIT = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]

  it('S-noblockat ghost station plus no lookup fails no-table-item, never throws', async () => {
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
    })
    delete bot.blockAt
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs[0].includes('no-table-item'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('S-noblockat-dig a nameless hit without lookup degrades to no-dirt', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0 }],
    })
    delete bot.blockAt
    const ctx = freshCtx()
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('S-claimfrozen an unclaimable station still crafts when counters froze', async () => {
    let placed = null
    const bot = mockBot({
      items: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: (p) => {
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) {
          return { name: 'crafting_table', position: { ...placed } }
        }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    const ctx = freshCtx()
    ctx.equip = Object.freeze({})
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(bot.calls.craft.length, 1, `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('S-retract a ghost claim is retracted so craft rebuilds', async () => {
    // h9z: the ghost must be VERIFIED (air block) — a null read is an
    // unloaded chunk, unknown, and the claim is kept (see the kept-claim
    // test in table-ghost.test.js).
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => ({ name: 'air' }),
    })
    const ctx = freshCtx()
    ctx.claimedTable = { x: 9, y: 63, z: 9 }
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.equal(ctx.claimedTable, undefined, 'lying claim must be retracted')
    bot.restoreError()
  })

  it('S-pfshape a pathfinder without setGoal waits silently on the table walk', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    bot.pathfinder = {}
    const ctx = freshCtx({ table: { x: 20, y: 64, z: 0 } })
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.equip.walkWaits, 1)
    bot.restoreError()
  })

  it('S-pfshape-dig a pathfinder without setGoal waits silently on the approach', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 10, y: 63, z: 0, name: 'dirt' }],
    })
    bot.pathfinder = {}
    const ctx = freshCtx()
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.equip.approachWaits, 1)
    bot.restoreError()
  })

  it('S-noholdfn stone without a hold driver still digs', async () => {
    const bot = mockBot({
      items: KIT,
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'stone' }],
    })
    delete bot.equip
    const ctx = freshCtx()
    assert.doesNotThrow(() => equip(bot, ctx, null, {}))
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })
})

describe('equip own table when the home table is far (idkcraft-ajoe)', () => {
  // Prod: home table 113 blocks off at the castle, table-unreachable for
  // 1.5 h with no pickaxe; the pack could fund a table of its own.
  function farRig(items, homeTable = { x: 120, y: 64, z: 0 }) {
    let placed = null
    const bot = mockBot({
      items,
      ids: IDS,
      recipes: {
        oak_planks: recipeFor('oak_planks', 4),
        crafting_table: recipeFor('crafting_table'),
        wooden_pickaxe: recipeFor('wooden_pickaxe'),
      },
      blockAtImpl: (p) => {
        if (p.x === homeTable.x && p.y === homeTable.y && p.z === homeTable.z) return TABLE
        if (placed && p.x === placed.x && p.y === placed.y && p.z === placed.z) return { name: 'crafting_table', position: { ...placed } }
        if (p.y === 63) return { name: 'dirt', position: { x: p.x, y: p.y, z: p.z } }
        return { name: 'air' }
      },
      placeBlockImpl: async (ref, face) => {
        bot.calls.placeBlock.push({ ref, face })
        placed = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z }
      },
    })
    bot.craft = landingCraft(bot)
    return bot
  }
  const PACK = () => [{ name: 'oak_log', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }]

  it('home table 120 blocks off, one log in the pack: crafts and places its own table, then the pickaxe', async () => {
    const bot = farRig(PACK())
    const ctx = freshCtx({ table: { x: 120, y: 64, z: 0 } })
    for (let n = 1; n <= 3; n++) {
      equip(bot, ctx, null, {})
      await untilCrafts(bot, n)
    }
    assert.deepEqual(bot.calls.craft.map((c) => c.recipe.result.name), ['oak_planks', 'crafting_table', 'wooden_pickaxe'])
    assert.equal(bot.calls.craft[1].table, null) // the table itself is a 2x2 craft
    assert.equal(bot.calls.placeBlock.length, 1)
    assert.equal(bot.calls.craft[2].table.name, 'crafting_table')
    assert.equal(bot.calls.setGoal, 0) // never walked to the far table
    assert.equal(ctx.stepStatus, 'running')
    assert.ok(!bot.errs.some((e) => e.includes('table-unreachable')))
    assert.equal(ctx.equipTableDay, 0)
    bot.restoreError()
  })

  it('an unloaded far home table (null read) still gets its own table, not no-table', async () => {
    const bot = farRig(PACK(), { x: 999, y: 0, z: 999 }) // home cell never reads as a table
    const base = bot.blockAt
    bot.blockAt = (p) => (p.x === 120 && p.y === 64 && p.z === 0 ? null : base(p))
    const ctx = freshCtx({ table: { x: 120, y: 64, z: 0 } })
    for (let n = 1; n <= 3; n++) {
      equip(bot, ctx, null, {})
      await untilCrafts(bot, n)
    }
    assert.deepEqual(bot.calls.craft.map((c) => c.recipe.result.name), ['oak_planks', 'crafting_table', 'wooden_pickaxe'])
    assert.equal(bot.calls.placeBlock.length, 1)
    assert.ok(!bot.errs.some((e) => e.includes('no-table')))
    bot.restoreError()
  })

  it('one own table per day: today\'s spent, the far table is walked to as before', async () => {
    const bot = farRig(PACK())
    const ctx = freshCtx({ table: { x: 120, y: 64, z: 0 } })
    ctx.equipTableDay = 0
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(bot.calls.setGoal, 1)
    bot.restoreError()
  })

  it('a near table that failed table-unreachable today counts as far on the next pick', async () => {
    const bot = farRig(PACK(), { x: 10, y: 64, z: 0 })
    const ctx = freshCtx({ table: { x: 10, y: 64, z: 0 } })
    ctx.equipTableUnreachable = { day: 0, x: 10, y: 64, z: 0 }
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    assert.equal(bot.calls.craft[0].recipe.result.name, 'oak_planks')
    assert.equal(bot.calls.setGoal, 0)
    bot.restoreError()
  })

  it('too little wood for table + tool keeps the old walk', async () => {
    const bot = farRig([{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }])
    const ctx = freshCtx({ table: { x: 120, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(bot.calls.setGoal, 1)
    bot.restoreError()
  })

  it('a failed walk marks the table unreachable for the day', async () => {
    const bot = farRig([{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }], { x: 10, y: 64, z: 0 })
    const ctx = freshCtx({ table: { x: 10, y: 64, z: 0 } })
    for (let i = 0; i < 21 && ctx.stepStatus === 'running'; i++) { equip(bot, ctx, null, {}); await flush() }
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.deepEqual(ctx.equipTableUnreachable, { day: 0, x: 10, y: 64, z: 0 })
    bot.restoreError()
  })
})

describe('equip wet-dig guard (idkcraft-dj3)', () => {
  const KIT = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]

  // Prod 2026-09-28 22:04: build here at the coast picked lakebed dirt and
  // dug silently for ~3 min (digging in water is ~5x slower and the drop
  // floats off, so the kit never fills).
  it('submerged dirt is skipped, dry dirt is dug', async () => {
    const bot = mockBot({
      items: [...KIT],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [
        { x: 1, y: 63, z: 0, name: 'dirt' }, // nearer, but water above
        { x: 0, y: 63, z: 1, name: 'dirt' }, // dry
      ],
      blockAtImpl: (p) => {
        if (p.x === 1 && p.y === 64 && p.z === 0) return { name: 'water', position: p }
        if (p.y >= 64) return { name: 'air', position: p }
        return { name: 'dirt', position: p }
      },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.deepEqual([bot.calls.dig[0].x, bot.calls.dig[0].z], [0, 1], 'the dry dirt, not the nearer wet one')
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('only wet dirt near fails no-dirt without digging', async () => {
    const bot = mockBot({
      items: [...KIT],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
      blockAtImpl: (p) => {
        if (p.x === 1 && p.y === 64 && p.z === 0) return { name: 'water', position: p }
        if (p.y >= 64) return { name: 'air', position: p }
        return { name: 'dirt', position: p }
      },
    })
    const lines = []
    const orig = console.log
    console.log = (l) => lines.push(String(l))
    try {
      const ctx = freshCtx()
      equip(bot, ctx, null, {})
      await flush()
      assert.equal(bot.calls.dig.length, 0)
      assert.equal(ctx.stepStatus, 'failed:equip-blocks')
      assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
      assert.ok(lines.some((l) => l.includes('skipped 1 wet dig target')), `lines: ${lines}`)
    } finally { console.log = orig }
    bot.restoreError()
  })

  it('unreadable neighbours read dry: null world still digs', async () => {
    const bot = mockBot({
      items: [...KIT],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
      blockAtImpl: () => null, // unloaded chunk: unknown, never wet
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('five gainless digs fail dig-stall', async () => {
    const bot = mockBot({
      items: [...KIT], // no dirt: mock digs land nothing, the kit never grows
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx()
    for (let i = 0; i < 6; i++) {
      equip(bot, ctx, null, {})
      await flush()
      await flush()
      if (ctx.stepStatus !== 'running') break
    }
    assert.equal(bot.calls.dig.length, 5, 'five attempts, then the limit trips')
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs.join(' ').includes('dig-stall'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('a growing kit never trips the no-gain limit', async () => {
    const bot = mockBot({
      items: [...KIT],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
      digImpl: async (block) => {
        bot.calls.dig.push(block)
        bot._items.push({ name: 'dirt', count: 1 }) // every dig lands
      },
    })
    const ctx = freshCtx()
    for (let i = 0; i < 7; i++) {
      equip(bot, ctx, null, {})
      await flush()
      await flush()
    }
    assert.equal(bot.calls.dig.length, 7)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.equip.noGain, 0, 'gains reset the strikes')
    bot.restoreError()
  })

  it('a hung dig fails dig-stall on the deadline, settles exactly once', async () => {
    const { mock } = require('node:test')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      let release = null
      const bot = mockBot({
        items: [...KIT],
        ids: IDS,
        recipes: {},
        findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
        digImpl: () => new Promise((r) => { release = r }), // hung driver
      })
      const ctx = freshCtx()
      equip(bot, ctx, null, {})
      mock.timers.tick(10001)
      await flush()
      await flush()
      assert.equal(ctx.stepStatus, 'failed:equip-blocks')
      assert.ok(bot.errs.join(' ').includes('dig-stall'), `errs: ${bot.errs}`)
      assert.equal(ctx.equipDigInFlight, false, 'the flag releases for the next pick')
      release() // the driver lands late: no second settlement
      await flush()
      await flush()
      assert.equal(bot.errs.length, 1, `second settlement must be a no-op: ${bot.errs}`)
      bot.restoreError()
    } finally {
      mock.timers.reset()
    }
  })

  it('a submerged body skips every candidate and fails fast', async () => {
    // Rig lesson: a sunk body dug buried lakebed stone the target ring
    // reads as dry — only the body check skips it (no 10 s timeout dig).
    // The candidate sits where the ring reads dry (revmux round-1: at
    // (1,63,0) the ring already sees the body's feet water, so the test
    // would pass without the sunk filter); here deleting `sunk ||`
    // digs instead of failing.
    const bot = mockBot({
      items: [...KIT],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 1, name: 'dirt' }],
      blockAtImpl: (p) => {
        if (p.x === 0 && (p.y === 64 || p.y === 65) && p.z === 0) return { name: 'water', position: p }
        if (p.y >= 64) return { name: 'air', position: p }
        return { name: 'dirt', position: p }
      },
    })
    const lines = []
    const orig = console.log
    console.log = (l) => lines.push(String(l))
    try {
      const ctx = freshCtx()
      equip(bot, ctx, null, {})
      await flush()
      assert.equal(bot.calls.dig.length, 0)
      assert.equal(ctx.stepStatus, 'failed:equip-blocks')
      assert.ok(bot.errs[0].includes('no-dirt'), `errs: ${bot.errs}`)
      assert.ok(lines.some((l) => l.includes('body underwater, skipped 1 dig target')), `lines: ${lines}`)
    } finally { console.log = orig }
    bot.restoreError()
  })

  it('wading feet still dig a dry bank', async () => {
    const bot = mockBot({
      items: [...KIT],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 1, name: 'dirt' }],
      blockAtImpl: (p) => {
        if (p.x === 0 && p.y === 64 && p.z === 0) return { name: 'water', position: p } // feet wet, head dry
        if (p.y >= 64) return { name: 'air', position: p }
        return { name: 'dirt', position: p }
      },
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    assert.deepEqual([bot.calls.dig[0].x, bot.calls.dig[0].z], [1, 1])
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('a late timeout after a step switch drops the fail, spends the counters', async () => {
    // Revmux dj3 round-1: equipDigInFlight is not in decide's preemption
    // guard, so a facts-changed re-decide can switch steps mid-dig — the
    // late fail must not poison the new step's hold.
    const { mock } = require('node:test')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const bot = mockBot({
        items: [...KIT],
        ids: IDS,
        recipes: {},
        findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
        digImpl: () => new Promise(() => {}), // hung driver
      })
      const ctx = freshCtx()
      equip(bot, ctx, null, {}) // dig starts under equip
      ctx.step = 'build' // facts-changed re-decide switches mid-dig
      ctx.stepStatus = 'running'
      mock.timers.tick(10001)
      await flush()
      await flush()
      assert.equal(ctx.stepStatus, 'running', 'the new step is not marked failed')
      assert.deepEqual(bot.errs, [], 'no late failure logged')
      assert.equal(ctx.equipDigInFlight, false, 'the flag still releases')
      assert.equal(ctx.equip.digs, undefined, 'the run budget is spent anyway')
      bot.restoreError()
    } finally {
      mock.timers.reset()
    }
  })

  it('oqul.7: a late timeout after a same-name re-pick drops too (gen, not name)', async () => {
    // stop/order/death then equip again: ctx.step reads 'equip' both times,
    // so the dj3 name guard alone let the old dig fail the new run.
    const { mock } = require('node:test')
    const stepMod = require('../src/step')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const bot = mockBot({
        items: [...KIT],
        ids: IDS,
        recipes: {},
        findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
        digImpl: () => new Promise(() => {}), // hung driver
      })
      const ctx = { ...freshCtx(), step: 'equip' }
      equip(bot, ctx, null, {}) // dig starts under equip
      stepMod.nextStepGen(ctx) // stop, then decide re-picks equip
      ctx.stepStatus = 'running'
      const log = console.log
      console.log = () => {}
      try {
        mock.timers.tick(10001)
        await flush()
        await flush()
      } finally { console.log = log }
      assert.equal(ctx.stepStatus, 'running', 'the new equip run is not failed')
      assert.deepEqual(bot.errs, [], 'no late failure logged')
      assert.equal(ctx.equipDigInFlight, false, 'the flag still releases')
      bot.restoreError()
    } finally {
      mock.timers.reset()
    }
  })

  it('oqul.7 normal: a timeout of the current equip run still fails it', async () => {
    const { mock } = require('node:test')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const bot = mockBot({
        items: [...KIT],
        ids: IDS,
        recipes: {},
        findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
        digImpl: () => new Promise(() => {}), // hung driver
      })
      const ctx = { ...freshCtx(), step: 'equip' }
      equip(bot, ctx, null, {})
      mock.timers.tick(10001)
      await flush()
      await flush()
      assert.equal(ctx.stepStatus, 'failed:equip-blocks')
      bot.restoreError()
    } finally {
      mock.timers.reset()
    }
  })

  it('each dig logs its target', async () => {
    const bot = mockBot({
      items: [...KIT],
      ids: IDS,
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const lines = []
    const orig = console.log
    console.log = (l) => lines.push(String(l))
    try {
      const ctx = freshCtx()
      equip(bot, ctx, null, {})
      await flush()
      await flush()
      assert.equal(bot.calls.dig.length, 1)
      assert.ok(lines.some((l) => l === 'equip digging dirt at 1 63 0 scaffold=0'), `lines: ${lines}`)
    } finally { console.log = orig }
    bot.restoreError()
  })
})

describe('equip full pack (idkcraft-rwuu)', () => {
  const JIDS = { ...IDS, leaf_litter: 1001, gravel: 1002, cobblestone: 1003, stick: 1004 }
  const PICK_INGREDIENTS = [
    { id: JIDS.cobblestone }, { id: JIDS.cobblestone }, { id: JIDS.cobblestone },
    { id: JIDS.stick }, { id: JIDS.stick },
  ]
  const pickRecipe = () => ({ result: { name: 'stone_pickaxe', count: 1 }, inShape: [], ingredients: PICK_INGREDIENTS })
  // Mineflayer-faithful craft: ingredients are consumed, and with no room
  // the product is tossed (click -999) while the op still resolves —
  // without ensureRoom the strike below is a phantom.
  function fullAwareCraft(bot) {
    return async (recipe, count, table) => {
      bot.calls.craft.push({ recipe, count, table })
      for (const ing of recipe.ingredients || []) {
        const name = Object.keys(JIDS).find((k) => JIDS[k] === ing.id)
        const stack = bot._items.find((i) => i.name === name && i.count > 0)
        if (stack) stack.count -= 1
      }
      bot._items = bot._items.filter((i) => i.count > 0)
      const name = recipe.result.name
      const stackable = bot._items.find((i) => i.name === name && i.count < 64)
      if (stackable) stackable.count += recipe.result.count || 1
      else if (bot._items.length < 36) bot._items.push({ name, count: recipe.result.count || 1 })
    }
  }
  function withToss(bot) {
    bot.calls.toss = []
    bot.toss = async (id, meta, n) => {
      bot.calls.toss.push({ id, n })
      const name = Object.keys(JIDS).find((k) => JIDS[k] === id)
      let left = n
      for (const it of bot._items) {
        if (left <= 0) break
        if (it.name !== name) continue
        const take = Math.min(it.count, left)
        it.count -= take
        left -= take
      }
      bot._items = bot._items.filter((it) => it.count > 0)
    }
    return bot
  }
  function fullPack() {
    const items = []
    for (let i = 0; i < 20; i++) items.push({ name: 'leaf_litter', count: 64 })
    for (let i = 0; i < 13; i++) items.push({ name: 'gravel', count: 64 })
    items.push({ name: 'cobblestone', count: 41 }, { name: 'stick', count: 5 }, { name: 'dirt', count: 64 })
    assert.equal(items.length, 36)
    return items
  }

  it('36/36 with junk and no chest: fails inventory-full, tosses nothing (g0z.26)', async () => {
    // Owner 2026-10-06: the bot never throws anything away — without a chest
    // in reach the op fails honestly instead of tossing the junk (the old
    // rwuu fallback). The hold parks the step; stockpile (or deliver to the
    // owner) drains the pack.
    const bot = withToss(mockBot({
      items: fullPack(),
      ids: JIDS,
      recipes: { stone_pickaxe: pickRecipe() },
      blockAtImpl: () => TABLE,
    }))
    bot.craft = fullAwareCraft(bot)
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    const t0 = Date.now()
    while (ctx.stepStatus === 'running' && Date.now() - t0 < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(ctx.stepStatus, 'failed:equip-stone_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('inventory-full')), `errs: ${bot.errs}`)
    assert.ok(!bot.errs.some((e) => e.includes('craft-stall')), `errs: ${bot.errs}`)
    assert.deepEqual(bot.calls.toss, [])
    assert.equal(bot.calls.craft.length, 0)
    assert.ok(!bot.lines.some((l) => l.startsWith('equipped')), `lines: ${bot.lines}`)
    assert.equal(bot._items.length, 36, 'the junk stays packed')
    bot.restoreError()
  })

  it('36/36 without junk: fails inventory-full, crafts nothing, never chats equipped', async () => {
    const items = []
    for (let i = 0; i < 32; i++) items.push({ name: 'dirt', count: 64 })
    items.push({ name: 'cobblestone', count: 41 }, { name: 'stick', count: 5 }, { name: 'dirt', count: 64 }, { name: 'dirt', count: 64 })
    assert.equal(items.length, 36)
    const bot = withToss(mockBot({
      items,
      ids: JIDS,
      recipes: { stone_pickaxe: pickRecipe() },
      blockAtImpl: () => TABLE,
    }))
    bot.craft = fullAwareCraft(bot)
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    const t0 = Date.now()
    while (ctx.stepStatus === 'running' && Date.now() - t0 < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(ctx.stepStatus, 'failed:equip-stone_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('inventory-full')), `errs: ${bot.errs}`)
    assert.ok(!bot.errs.some((e) => e.includes('craft-stall')), `errs: ${bot.errs}`)
    assert.ok(!bot.lines.some((l) => l.startsWith('equipped')), `lines: ${bot.lines}`)
    assert.equal(bot.calls.craft.length, 0)
    bot.restoreError()
  })

  it('36/36 exact materials, no junk: the freed slots fit the craft, nothing tossed', async () => {
    const items = []
    for (let i = 0; i < 34; i++) items.push({ name: 'dirt', count: 64 })
    items.push({ name: 'cobblestone', count: 3 }, { name: 'stick', count: 2 })
    assert.equal(items.length, 36)
    const bot = withToss(mockBot({
      items,
      ids: JIDS,
      recipes: { stone_pickaxe: pickRecipe() },
      blockAtImpl: () => TABLE,
    }))
    bot.craft = fullAwareCraft(bot)
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    assert.ok(bot._items.some((i) => i.name === 'stone_pickaxe'), 'stone pickaxe landed')
    assert.deepEqual(bot.calls.toss, [])
    assert.ok(!bot.errs.some((e) => e.includes('craft-stall')), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('reserved slot: scaffold digs yield pack-full without day-latching (g0z.26 R2)', async () => {
    // 35/36, scaffold empty, built + chestless + alone: digTick fails before
    // the first dig, and the failure never arms the ipn.11 day latch.
    const items = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]
    for (let i = 0; i < 33; i++) items.push({ name: 'iron_ore', count: 64 })
    assert.equal(items.length, 35)
    const bot = mockBot({
      items,
      ids: { ...JIDS, iron_ore: 15 },
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx({ site: { x: 0, y: 64, z: 0 }, built: true })
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-pack-full')
    assert.deepEqual(bot.calls.dig, [])
    assert.ok(bot.errs.some((e) => e.includes('pack-full')), `errs: ${bot.errs}`)
    assert.equal(ctx.equipLatch, undefined, 'pack-full never latches')
    ctx.stepStatus = 'running' // same-day repeat: still no latch
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-pack-full')
    assert.equal(ctx.equipLatch, undefined)
    bot.restoreError()
  })

  it('reserved slot: an adopted chest reopens scaffold digs (g0z.26 R2)', async () => {
    const items = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]
    for (let i = 0; i < 33; i++) items.push({ name: 'iron_ore', count: 64 })
    const bot = mockBot({
      items,
      ids: { ...JIDS, iron_ore: 15 },
      recipes: {},
      findBlocksImpl: () => [{ x: 1, y: 63, z: 0, name: 'dirt' }],
    })
    const ctx = freshCtx({ site: { x: 0, y: 64, z: 0 }, built: true, chest: { x: 5, y: 64, z: 1 } })
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 1)
    bot.restoreError()
  })

  it('phantom crafts never chat equipped: silent strikes, stall on the third', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    for (let i = 0; i < 3; i++) {
      equip(bot, ctx, null, {})
      await untilCrafts(bot, i + 1)
      await untilStrikes(ctx, 'wooden_pickaxe', i + 1)
    }
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('craft-stall')))
    assert.ok(!bot.lines.some((l) => l.startsWith('equipped')), `lines: ${bot.lines}`)
    bot.restoreError()
  })
})

describe('equip verify-after-resync (idkcraft-g0z.25)', () => {
  it('product visible only after the resync lands: one craft, equipped, no stall', async () => {
    // The assayed Paper shape: bot.craft resolves while the product packets
    // are still in flight, so the immediate model lacks the pickaxe and only
    // the resync window shows it. The judge must read post-resync truth —
    // no strike, no second craft.
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    let revealed = false
    bot._syncWindow = async () => {
      if (!revealed) {
        revealed = true
        bot._items.push({ name: 'wooden_pickaxe', count: 1 })
      }
    }
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    await untilLines(bot, 1)
    assert.equal(bot.calls.craft.length, 1, 'no second craft')
    assert.deepEqual(bot.lines, ['equipped wooden_pickaxe'])
    assert.ok(!ctx.equip.made || !ctx.equip.made.wooden_pickaxe, 'no strike recorded')
    assert.ok(!bot.errs.some((e) => e.includes('craft-stall')), `errs: ${bot.errs}`)
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('product visible only on the second resync: slow path lands, no strike', async () => {
    // The 2x2-flicker/lag shape: the fast-path resync still misses, the
    // settle+resync shows the product. Deleting the escalation must fail
    // this (revmux 01 core-2).
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    let syncs = 0
    bot._syncWindow = async () => {
      syncs++
      if (syncs === 2) bot._items.push({ name: 'wooden_pickaxe', count: 1 })
    }
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    await untilLines(bot, 1)
    assert.equal(bot.calls.craft.length, 1, 'no second craft')
    assert.deepEqual(bot.lines, ['equipped wooden_pickaxe'])
    assert.ok(!ctx.equip.made || !ctx.equip.made.wooden_pickaxe, 'no strike recorded')
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('a true miss still stalls on the third strike and logs the slots', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => TABLE,
    })
    const ctx = freshCtx({ table: { x: 1, y: 64, z: 0 } })
    for (let i = 0; i < 3; i++) {
      equip(bot, ctx, null, {})
      await untilCrafts(bot, i + 1)
      await untilStrikes(ctx, 'wooden_pickaxe', i + 1)
    }
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.some((e) => e.includes('craft-stall')), `errs: ${bot.errs}`)
    assert.ok(
      bot.errs.some((e) => e.includes('craft-stall item=wooden_pickaxe slots: [oak_planksx3 stickx2]')),
      `slots line missing, errs: ${bot.errs}`,
    )
    bot.restoreError()
  })
})

// NOTE (idkcraft-17a mutant review): the following source mutants survive the
// suite and are equivalent, not coverage gaps — verified by probing, not by
// inspection alone:
// - dig naming `if (blk)` for `if (blk && typeof ...)`: a nameless block
//   reads as undefined, and the `!name` filter below skips it either way.
// - craftOne's inner safeCraft try/catch: dropping it rejects run(), and the
//   race catch fails identically — deliberate defense in depth.
// - craftOne's chat/equipGear try/catches: post-finish throws already die on
//   the settled guard via the race catch; the tries are belt and suspenders.
//   R-chatthrow pins the behaviour (a dead chat never fails a landed craft).
// - tableFor's `!bp` arm: equip checks bp first, so tableFor never sees null.
// - home-without-table (`if (ctx.home)`): pushing undefined reads through
//   the guarded blockAt the same as skipping.
// - `st.digs == null` vs `=== undefined`: null inits to 0 either way
//   (`null >= 64` is false, `null++` lands on 1).
// - `if (!op)`: toolOp never returns null (stale comment aside).
// - (round-1: the `if (held)` guard is NOT equivalent — live mineflayer
//   throws on equip(undefined). The mock hold driver mirrors that, and the
//   flaky-held test kills the dropped-guard mutant.)
// - `else if (st.made)` vs bare `else`: the guarded delete no-ops on
//   undefined either way.
// - timeout `t &&`: setTimeout always returns an object.
// - place-run `typeof bot.equip` guard, table-scan `bot.blockAt &&` guard,
//   dig-naming `bot.blockAt` guard, L136 `!bot.blockAt`: each is absorbed by
//   the try/catch around its use (S-noblockat* pin the behaviour).
// - tableFor's st-init and resetRunCounters' guards: equip normalises
//   ctx.equip first, so the false arms are unreachable via the step.

describe('equip no-table spot transience (idkcraft-u07s)', () => {
  it('no-table-ref twice does not day-latch (spot verdict, retried at new ground)', async () => {
    // Rig cycle: two woods no-tables held equip all day — no pickaxe, the
    // castle chain never started. The spot failure fails the step but never
    // arms the ipn.11 day latch (the failHolds spot hold paces retries).
    const bot = mockBot({
      items: [
        { name: 'oak_planks', count: 3 },
        { name: 'stick', count: 2 },
        { name: 'crafting_table', count: 1 },
      ],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => null, // void below, air cells: nowhere to stand a table
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.join(' ').includes('no-table-ref'), `errs: ${bot.errs}`)
    assert.equal(ctx.equipLatch, undefined, 'first spot failure latches')
    ctx.stepStatus = 'running' // same-day repeat at the same spot: still no latch
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.equal(ctx.equipLatch, undefined, 'second spot failure latches')
    assert.equal(equip.equipLatched(ctx, bot), false)
    bot.restoreError()
  })

  it('no-table-item twice still latches (no table anywhere)', async () => {
    const bot = mockBot({
      items: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS,
      recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') },
      blockAtImpl: () => null,
    })
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.ok(bot.errs.join(' ').includes('no-table-item'), `errs: ${bot.errs}`)
    assert.equal(equip.equipLatched(ctx, bot), false, 'first failure latches')
    ctx.stepStatus = 'running'
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(ctx.stepStatus, 'failed:equip-wooden_pickaxe')
    assert.equal(equip.equipLatched(ctx, bot), true, 'same reason twice must latch')
    bot.restoreError()
  })
})

describe('tableFor sight (neuc.50)', () => {
  const Vec3 = require('vec3')
  it('a table in reach but out of sight walks to a seeing cell instead of resolving', async () => {
    const goals = []
    let rimInSight = true
    const bot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      inventory: { items: () => [] },
      blockAt: (p) => ({ name: 'crafting_table', position: p }),
      world: { raycast: () => rimInSight ? { position: new Vec3(1, 64, 0) } : null },
      pathfinder: { setGoal: (g) => goals.push(g), isMoving: () => false },
    }
    const ctx = { home: { table: { x: 2, y: 63, z: 0 } } }
    assert.equal(await equip.tableFor(bot, ctx), null, 'walking, not crafting blind')
    assert.equal(goals.length, 1)
    assert.equal(goals[0].constructor.name, 'GoalSeeTable')
    rimInSight = false
    const t = await equip.tableFor(bot, ctx)
    assert.equal(t.pos, ctx.home.table, 'seen: the table resolves')
  })
})

describe('equip v2 mine branch (idkcraft-neuc.53)', () => {
  const KIT = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }]

  it('fleet prep still crafts the missing tool before yielding with zero scaffold', async t => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => body === undefined ? delete process.env.BOT_BODY : process.env.BOT_BODY = body)
    const bot = mockBot({
      items: [KIT[1], { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      ids: IDS, recipes: { wooden_pickaxe: recipeFor('wooden_pickaxe') }, blockAtImpl: () => TABLE,
    })
    t.after(bot.restoreError)
    bot.craft = landingCraft(bot)
    bot.mine = t.mock.fn(async () => {}) // bridge/mine.js returns a promise
    const ctx = { ...freshCtx({ table: { x: 1, y: 64, z: 0 } }), work: true, castle: { fleetProject: true, phase: 'prep' } }
    equip(bot, ctx)
    await untilCrafts(bot, 1)
    assert.ok(bot._items.some(i => i.name === 'wooden_pickaxe'))
    equip(bot, ctx)
    assert.equal(bot.mine.mock.callCount(), 0)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('walks to stored scaffold stone before starting a mine', () => {
    const bot = mockBot({ items: KIT, ids: IDS, recipes: {} })
    bot.openChest = async () => {}
    bot.mine = () => assert.fail('should try the chest first')
    const ctx = freshCtx()
    ctx.chests = [{ x: 7, y: 64, z: 0, at: Date.now(), contents: { granite: 32 } }]
    equip(bot, ctx, null, {})
    assert.equal(bot.calls.goals.at(-1)?.x, 7)
    bot.restoreError()
  })

  it('one bot.mine call for the shortfall, no bot.dig', async () => {
    const bot = mockBot({ items: [...KIT, { name: 'dirt', count: 10 }], ids: IDS, recipes: {} })
    const mines = []
    bot.mine = async (names, count, opts) => { mines.push({ names, count, opts }) }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    assert.equal(mines.length, 1, 'exactly one mine call')
    assert.deepEqual(mines[0].names, ['dirt', 'grass_block', 'stone'])
    assert.equal(mines[0].count, 22, 'SCAFFOLD_FULL(32) - scaffold(10)')
    assert.equal(mines[0].opts.radius, 12)
    assert.equal(typeof mines[0].opts.forbid, 'function')
    assert.equal(bot.calls.dig.length, 0, 'no single digs on the mine path')
    await flush()
    assert.equal(ctx.equipDigInFlight, false, 'the in-flight flag clears on resolve')
    assert.equal(ctx.stepStatus, 'running')
    bot.restoreError()
  })

  it('a rejected mine fails blocks so the hold and latch keep working', async () => {
    const bot = mockBot({ items: [...KIT, { name: 'dirt', count: 10 }], ids: IDS, recipes: {} })
    bot.mine = async () => { throw new Error('mine-stall') }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(bot.calls.dig.length, 0)
    assert.equal(ctx.equipDigInFlight, false)
    assert.equal(ctx.stepStatus, 'failed:equip-blocks')
    assert.ok(bot.errs.join(' ').includes('mine-stall'), `errs: ${bot.errs}`)
    bot.restoreError()
  })

  it('a mine-stopped settles quietly: no fail onto a borrowing fight', async () => {
    const bot = mockBot({ items: [...KIT, { name: 'dirt', count: 10 }], ids: IDS, recipes: {} })
    bot.mine = async () => { throw new Error('mine-stopped') }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    await flush()
    assert.equal(ctx.equipDigInFlight, false)
    assert.equal(ctx.stepStatus, 'running', 'no equip-blocks written over the fight')
    assert.equal(bot.errs.length, 0)
    bot.restoreError()
  })

  it('a body inside the home box walks out before any mine', async () => {
    const home = { site: { x: 0, y: 64, z: 0 }, interior: { min: { x: -2, y: 63, z: -2 }, max: { x: 2, y: 66, z: 2 } } }
    const bot = mockBot({ items: [...KIT, { name: 'dirt', count: 10 }], ids: IDS, recipes: {} })
    const mines = []
    bot.mine = async (names, count, opts) => { mines.push({ names, count, opts }) }
    const ctx = freshCtx(home) // body (0,64,0) is inside the box
    equip(bot, ctx, null, {})
    assert.equal(mines.length, 0, 'no mine from the porch')
    assert.equal(bot.calls.goals.length, 1, 'one walk-out goal')
    assert.ok(String(ctx.lastGoalKey).startsWith('equip-guard:'), `walk-out key, not idle: ${ctx.lastGoalKey}`)
    bot.entity.position = { x: 500, y: 64, z: 500 } // out: the mine starts
    equip(bot, ctx, null, {})
    assert.equal(mines.length, 1)
    assert.equal(ctx.lastGoalKey, 'mine:equip', 'a goal key while the mine owns the body')
    bot.restoreError()
  })

  it('insideGuardBox/guardExitBox pick the shortest way out', async () => {
    const guard = { x0: -5, y0: 58, z0: -5, x1: 5, y1: 67, z1: 5 }
    assert.equal(equip.insideGuardBox(guard, { x: 0, y: 64, z: 0 }), true)
    assert.equal(equip.insideGuardBox(guard, { x: 500, y: 64, z: 500 }), false)
    assert.deepEqual(equip.guardExitBox(guard, { x: 0, y: 64, z: 4 }), { x: 0, y: 64, z: 6 })
  })

  it('the mine carries the home guard box, none without a home', async () => {
    const home = { site: { x: 0, y: 64, z: 0 }, interior: { min: { x: -2, y: 63, z: -2 }, max: { x: 2, y: 66, z: 2 } } }
    assert.deepEqual(equip.equipGuardBox(home), {
      x0: -5, y0: 58, z0: -5, x1: 5, y1: 67, z1: 5,
    })
    assert.equal(equip.equipGuardBox(null), null)
    const bot = mockBot({ items: [...KIT, { name: 'dirt', count: 10 }], ids: IDS, recipes: {} })
    const mines = []
    bot.mine = async (names, count, opts) => { mines.push({ names, count, opts }) }
    bot.entity.position = { x: 500, y: 64, z: 500 } // outside the box: the mine starts
    const ctx = freshCtx(home)
    equip(bot, ctx, null, {})
    assert.equal(mines.length, 1)
    assert.deepEqual(mines[0].opts.guard, equip.equipGuardBox(home))
    bot.restoreError()
  })

  it('a full kit never mines', async () => {
    const bot = mockBot({ items: [...KIT, { name: 'dirt', count: 32 }], ids: IDS, recipes: {} })
    let mined = 0
    bot.mine = async () => { mined++ }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(mined, 0)
    assert.equal(ctx.stepStatus, 'done')
    bot.restoreError()
  })

  it('water underfoot never trips the leash', async () => {
    const bot = mockBot({
      items: [...KIT, { name: 'dirt', count: 10 }],
      ids: IDS,
      recipes: {},
      blockAtImpl: (p) => (p.y === 63 ? { name: 'water', position: p } : null),
    })
    const mines = []
    bot.mine = async (names, count, opts) => { mines.push({ names, count, opts }) }
    const ctx = freshCtx()
    equip(bot, ctx, null, {})
    assert.equal(mines.length, 1)
    assert.equal(mines[0].opts.forbid({ x: 0, y: 64, z: 0 }), false, 'swimming past water is not forbidden')
    bot.restoreError()
  })

  it('the castle site still forbids the body', async () => {
    const bot = mockBot({ items: [...KIT, { name: 'dirt', count: 10 }], ids: IDS, recipes: {} })
    const mines = []
    bot.mine = async (names, count, opts) => { mines.push({ names, count, opts }) }
    const ctx = freshCtx()
    ctx.castle = { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 1 }
    equip(bot, ctx, null, {})
    assert.equal(mines.length, 1)
    assert.equal(mines[0].opts.forbid({ x: 0, y: 64, z: 0 }), true, 'standing on the site is forbidden')
    assert.equal(mines[0].opts.forbid({ x: 500, y: 64, z: 500 }), false, 'far ground is not')
    bot.restoreError()
  })
})

describe('equip pick budget (idkcraft-neuc.59)', () => {
  // v2 fake: bot.mine marks the Baritone body (no BOT_BODY env juggling, so
  // v1 tests in this file keep running with the env untouched).
  function v2bot(opts) {
    const bot = mockBot(opts)
    bot.mine = async () => {}
    return bot
  }
  const castleCtx = (home, extra) => ({ ...freshCtx(home), castle: { site: { x: 0, y: 64, z: 0 } }, ...extra })
  const worn = (used) => ({ name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: used })
  const kit = (pick) => [pick, { name: 'stone_sword', count: 1 }, { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 }]
  const v2opts = (items) => ({ items, ids: IDS, recipes: { stone_pickaxe: recipeFor('stone_pickaxe') }, blockAtImpl: () => TABLE })

  it('pickUsesLeft sums held picks, fieldless reads as a fresh pick', () => {
    assert.equal(equip.pickUsesLeft({ inventory: { items: () => [worn(100), { name: 'stone_pickaxe', count: 1 }] } }), 31 + 131)
    assert.equal(equip.PICK_BUDGET, 524)
    assert.equal(equip.pickBudgetNeed({}), 524)
    assert.equal(equip.pickBudgetNeed({ castleWord: { kind: 'stone', left: 100 } }), 100)
  })

  it('v2 castle: a worn pick tops up across ticks and stops at the budget', async () => {
    const bot = v2bot(v2opts(kit(worn(100)))) // 31 uses on hand
    bot.craft = landingCraft(bot)
    const ctx = castleCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('stone_pickaxe'))
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 2)
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 3)
    // 31 + 3 fresh picks = 424 uses, over want (524 - 131): the next tick
    // lays the kit down instead of crafting a fourth.
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 3)
    assert.ok(bot.calls.craft.every((c) => c.recipe.result.name === 'stone_pickaxe'))
    assert.equal(ctx.stepStatus, 'done')
    bot.restoreError()
  })

  it('v2 castle: one fresh pick above a small stone remainder crafts nothing', async () => {
    const bot = v2bot(v2opts(kit({ name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: 0 })))
    bot.craft = landingCraft(bot)
    const ctx = castleCtx({ table: { x: 1, y: 64, z: 0 } }, { castleWord: { kind: 'stone', left: 100 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0)
    assert.equal(ctx.stepStatus, 'done')
    bot.restoreError()
  })

  it('v1: a worn pick with a funded chain still stops at one pick', async () => {
    const bot = mockBot(v2opts(kit(worn(100)))) // no bot.mine: the v1 body
    bot.craft = landingCraft(bot)
    const ctx = castleCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 0, 'the budget never fires on v1')
    assert.equal(ctx.stepStatus, 'done')
    bot.restoreError()
  })
})

describe('equip pick budget round 2 (idkcraft-neuc.59 review)', () => {
  function v2bot(opts) {
    const bot = mockBot(opts)
    bot.mine = async () => {}
    return bot
  }
  const castleCtx = (home, extra) => ({ ...freshCtx(home), castle: { site: { x: 0, y: 64, z: 0 } }, ...extra })
  const worn = (used) => ({ name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: used })
  const v2opts = (items) => ({
    items,
    ids: IDS,
    recipes: { stone_pickaxe: recipeFor('stone_pickaxe'), stone_sword: recipeFor('stone_sword') },
    blockAtImpl: () => TABLE,
  })

  it('v2 castle: pickless tops up from the first landing to the budget', async () => {
    const bot = v2bot(v2opts([
      { name: 'stone_sword', count: 1 },
      { name: 'cobblestone', count: 30 }, { name: 'stick', count: 8 }, { name: 'dirt', count: 32 },
    ]))
    bot.craft = landingCraft(bot)
    const ctx = castleCtx({ table: { x: 1, y: 64, z: 0 } })
    for (let i = 0; i < 3; i++) {
      equip(bot, ctx, null, {})
      await untilCrafts(bot, i + 1)
    }
    // 3 fresh picks = 393 uses, at want (524 - 131): the next tick lays the
    // kit down instead of crafting a fourth.
    equip(bot, ctx, null, {})
    await flush()
    assert.equal(bot.calls.craft.length, 3)
    assert.ok(bot.calls.craft.every((c) => c.recipe.result.name === 'stone_pickaxe'))
    assert.equal(ctx.stepStatus, 'done')
    bot.restoreError()
  })

  it('v2 castle: a missing sword outranks spare picks', async () => {
    const bot = v2bot(v2opts([
      worn(100), { name: 'cobblestone', count: 30 }, { name: 'stick', count: 4 }, { name: 'dirt', count: 32 },
    ]))
    bot.craft = landingCraft(bot)
    const ctx = castleCtx({ table: { x: 1, y: 64, z: 0 } })
    equip(bot, ctx, null, {})
    await untilCrafts(bot, 1)
    assert.deepEqual(bot.calls.craft[0].recipe, recipeFor('stone_sword'))
    bot.restoreError()
  })

  it('craftSparePick tops up one pick per call and reads false at the budget', async () => {
    const bot = v2bot(v2opts([
      worn(100), { name: 'stone_sword', count: 1 },
      { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 },
    ]))
    bot.craft = landingCraft(bot)
    const ctx = castleCtx({ table: { x: 1, y: 64, z: 0 } })
    for (let i = 0; i < 3; i++) {
      assert.equal(equip.craftSparePick(bot, ctx), true)
      await untilCrafts(bot, i + 1)
    }
    await flush()
    assert.equal(equip.craftSparePick(bot, ctx), false, '424 uses is over want')
    assert.equal(bot.calls.craft.length, 3)
    bot.restoreError()
  })

  it('craftSparePick reads false on v1 and with no funded chain', async () => {
    const v1 = mockBot(v2opts([
      worn(100), { name: 'stone_sword', count: 1 },
      { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 },
    ]))
    assert.equal(equip.craftSparePick(v1, castleCtx({ table: { x: 1, y: 64, z: 0 } })), false)
    v1.restoreError()
    const poor = v2bot(v2opts([worn(100), { name: 'stone_sword', count: 1 }, { name: 'dirt', count: 32 }]))
    assert.equal(equip.craftSparePick(poor, castleCtx({ table: { x: 1, y: 64, z: 0 } })), false, 'no cobble above the reserve: dig as before')
    poor.restoreError()
  })
})

describe('equip pick budget round 3 (idkcraft-neuc.59 review 02)', () => {
  function v2bot(opts) {
    const bot = mockBot(opts)
    bot.mine = async () => {}
    return bot
  }
  const castleCtx = (home, extra) => ({ ...freshCtx(home), castle: { site: { x: 0, y: 64, z: 0 } }, ...extra })
  const worn = (used) => ({ name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: used })
  const v2opts = (items) => ({
    items,
    ids: IDS,
    recipes: { stone_pickaxe: recipeFor('stone_pickaxe'), stone_sword: recipeFor('stone_sword') },
    blockAtImpl: () => TABLE,
  })

  it('craftSparePick gives up after three dry attempts and the leg digs', async () => {
    const bot = v2bot(v2opts([
      worn(100), { name: 'stone_sword', count: 1 },
      { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 },
    ]))
    bot.craft = async (recipe) => { bot.calls.craft.push({ recipe }) } // ghost: never lands
    const ctx = castleCtx({ table: { x: 1, y: 64, z: 0 } })
    ctx.step = 'castlefetch' // prod shape: async fails settle stale-dropped, never poisoning
    ctx.stepStatus = 'running'
    ctx.castleFetch = { kind: 'stone' }
    for (let i = 0; i < 3; i++) {
      assert.equal(equip.craftSparePick(bot, ctx), true, `attempt ${i + 1} crafts`)
      await untilCrafts(bot, i + 1)
      await new Promise((r) => setTimeout(r, 700)) // ghost verify + settle
    }
    assert.equal(equip.craftSparePick(bot, ctx), false, 'three dry attempts latch the leg')
    assert.equal(bot.calls.craft.length, 3, 'no fourth craft: the leg digs as before')
    assert.equal(ctx.stepStatus, 'running', 'stale-dropped, never failed')
    bot.restoreError()
  })
})

describe('equip pick budget round 4 (idkcraft-neuc.59 review 03)', () => {
  function v2bot(opts) {
    const bot = mockBot(opts)
    bot.mine = async () => {}
    return bot
  }
  const castleCtx = (home, extra) => ({ ...freshCtx(home), castle: { site: { x: 0, y: 64, z: 0 } }, ...extra })
  const worn = (used) => ({ name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: used })

  it('endless table walks give up and the leg digs', async () => {
    // Standing but unreachable table: tableFor walks every tick, settles
    // nothing, and latches the day-unreachable mark at 20 walks — since
    // zk7e the fallback honors the mark and ends there instead of walking
    // to the 40-tick slow cap. Either way the leg digs.
    const bot = v2bot({
      items: [worn(100), { name: 'stone_sword', count: 1 },
        { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 }],
      ids: IDS,
      recipes: { stone_pickaxe: recipeFor('stone_pickaxe'), stone_sword: recipeFor('stone_sword') },
      blockAtImpl: (p) => (Math.floor(p.x) === 10 ? { name: 'crafting_table' } : null),
    })
    bot.craft = landingCraft(bot)
    const ctx = castleCtx({ table: { x: 10, y: 64, z: 0 } })
    ctx.step = 'castlefetch' // prod shape: table fails settle stale-dropped, never poisoning
    ctx.stepStatus = 'running'
    ctx.castleFetch = { kind: 'stone' }
    let ticks = 0
    for (let i = 0; i < 45; i++) {
      ticks++
      if (!equip.craftSparePick(bot, ctx)) break
      await flush()
    }
    assert.ok(ticks < 40, `the mark ends the walk early, took ${ticks} ticks`)
    assert.ok(ctx.equipTableUnreachable, 'tableFor latched the day mark')
    assert.equal(bot.calls.craft.length, 0, 'no craft ever issued: the leg digs as before')
    assert.equal(ctx.stepStatus, 'running', 'stale-dropped, never failed')
    bot.restoreError()
  })
})

describe('equip pick budget day-unreachable mark (idkcraft-zk7e)', () => {
  const tablespot = require('../src/behaviours/tablespot')
  function v2bot(opts) {
    const bot = mockBot(opts)
    bot.mine = async () => {}
    return bot
  }
  const castleCtx = (home, extra) => ({ ...freshCtx(home), castle: { site: { x: 0, y: 64, z: 0 } }, ...extra })
  const worn = (used) => ({ name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: used })

  it('a same-day unreachable mark skips the budget; a carried table still proceeds', () => {
    const bot = v2bot({
      items: [worn(100), { name: 'stone_sword', count: 1 },
        { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 }],
      blockAtImpl: () => TABLE, // the home claim stands, so tableReady passes
    })
    const ctx = castleCtx({ table: { x: 10, y: 64, z: 0 } })
    assert.equal(equip.pickBudgetDue(bot, ctx), true)
    ctx.equipTableUnreachable = { day: tablespot.dayOf(bot), x: 10, y: 64, z: 0 }
    assert.equal(equip.pickBudgetDue(bot, ctx), false, 'marked today: dig, never re-walk')
    assert.equal(equip.craftSparePick(bot, ctx), false)
    bot._items.push({ name: 'crafting_table', count: 1 }) // placed beside the body, never walked
    assert.equal(equip.pickBudgetDue(bot, ctx), true)
    bot.restoreError()
  })

  it('a marked station still skipped when a second claim is unreadable', () => {
    const bot = v2bot({
      items: [worn(100), { name: 'stone_sword', count: 1 },
        { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 }],
      blockAtImpl: (p) => (Math.floor(p.x) === 10 ? TABLE : null), // second claim unloaded
    })
    const ctx = castleCtx({ table: { x: 10, y: 64, z: 0 } })
    ctx.claimedTable = { x: 500, y: 64, z: 500 }
    assert.equal(equip.pickBudgetDue(bot, ctx), true)
    ctx.equipTableUnreachable = { day: tablespot.dayOf(bot), x: 10, y: 64, z: 0 }
    assert.equal(equip.pickBudgetDue(bot, ctx), false, 'unreadable second claim must not mask the marked walk')
    bot.restoreError()
  })

  it('a usable nearby claim proceeds despite the mark', () => {
    const bot = v2bot({
      items: [worn(100), { name: 'stone_sword', count: 1 },
        { name: 'cobblestone', count: 30 }, { name: 'stick', count: 6 }, { name: 'dirt', count: 32 }],
      blockAtImpl: (p) => ([1, 10].includes(Math.floor(p.x)) ? TABLE : null),
    })
    const ctx = castleCtx({ table: { x: 10, y: 64, z: 0 } }, { equip: { tablePos: { x: 1, y: 64, z: 0 } } })
    ctx.equipTableUnreachable = { day: tablespot.dayOf(bot), x: 10, y: 64, z: 0 }
    assert.equal(equip.pickBudgetDue(bot, ctx), true, 'ajoe recovery: the fresh roadside table wins')
    bot.restoreError()
  })
})
