'use strict'

// Bead w52: `flat` fills holes and trenches below the surface level.
// Unit tests for the hole detection + level choice + cap planning on
// synthetic grids, plus chat/ticker wiring and behaviour ticks against a
// scripted voxel world. The trench-field end-to-end run lives in
// scenarios-flat.test.js.

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { createTicker, handleChat, BEHAVIOURS } = require('../src/index')
const flat = require('../src/behaviours/flat')
const util = require('../src/behaviours/util')
const {
  probeColumn, spiralColumns, chooseLevel, detectHoles,
  isFillBlock, findFillItem, countFill, cellOccupied, parseRadius, startEpisode, progressChat, buildSweep,
  restockPoint, guardFlatSurface, botCellScore,
  FLAT_DEFAULT_RADIUS, FLAT_MIN_RADIUS, FLAT_MAX_RADIUS,
} = flat

function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) },
    floored() { return pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) },
    offset(ox, oy, oz) { return pos(p.x + ox, p.y + oy, p.z + oz) },
  }
  return p
}

// Fake voxel world: explicit cells plus default terrain (dirt at y<=surface,
// air above). placeBlock/dig mutate it, so a test can watch holes close.
// unloaded(x, z) marks whole columns unreadable (blockAt null).
function makeWorld({ surface = 63, unloaded = null } = {}) {
  const cells = new Map()
  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
  const bbox = (name) => (name === 'air' || name === 'cave_air' || name === 'void_air' ||
    name === 'water' || name === 'lava' || name === 'bubble_column' ? 'empty' : 'block')
  return {
    set(x, y, z, name) { cells.set(key(x, y, z), name) },
    get(x, y, z) { return cells.get(key(x, y, z)) },
    blockAt(p) {
      const fx = Math.floor(p.x)
      const fy = Math.floor(p.y)
      const fz = Math.floor(p.z)
      if (unloaded && unloaded(fx, fz)) return null
      const k = key(fx, fy, fz)
      const name = cells.has(k) ? cells.get(k) : (fy <= surface ? 'dirt' : 'air')
      return { name, boundingBox: bbox(name), position: { x: fx, y: fy, z: fz } }
    },
  }
}

function addItem(items, name, n) {
  const stack = items.find((i) => i.name === name)
  if (stack) stack.count += n
  else items.push({ name, count: n })
}

function consumeItem(items, name) {
  const stack = items.find((i) => i.name === name)
  if (!stack) return
  stack.count--
  if (stack.count <= 0) items.splice(items.indexOf(stack), 1)
}

const DIRT_REGISTRY = {
  blocksByName: { dirt: { id: 1 }, grass_block: { id: 2 }, coarse_dirt: { id: 3 }, stone: { id: 4 } },
}

function mockBot(world, { items = [], feet = pos(0, 64, 0), players = {}, dirtSpots = [], failPlace = false, registry = null, moving = false } = {}) {
  const chats = []
  const calls = { goals: [], places: [], digs: [], equips: [] }
  const bot = {
    username: 'IdkBot',
    chats,
    calls,
    spawnPoint: pos(0, 64, 0),
    entity: { position: feet, onGround: true },
    world: { getBlock: () => null },
    players,
    entities: {},
    health: 20,
    food: 20,
    held: null,
    inventory: { items: () => items },
    registry,
    blockAt: (p) => world.blockAt(p),
    // Dug spots stop matching, like a real findBlocks rescan.
    findBlocks: (opts) => {
      calls.findBlocksOpts = opts
      return dirtSpots.filter((p) => {
        const b = world.blockAt(p)
        return b && (b.name === 'dirt' || b.name === 'grass_block' || b.name === 'coarse_dirt')
      })
    },
    _moving: !!moving,
    pathfinder: {
      goal: null,
      isMoving: () => bot._moving,
      setGoal: (g) => { calls.goals.push(g); bot.pathfinder.goal = g },
      stop: () => {},
      setMovements: () => {},
    },
    equip: async (item, dest) => { calls.equips.push([item.name, dest]); bot.held = item.name },
    dig: async (b) => {
      calls.digs.push(b.name)
      world.set(b.position.x, b.position.y, b.position.z, 'air')
      addItem(items, 'dirt', 1)
    },
    placeBlock: async (ref, face) => {
      calls.places.push([ref, face])
      if (failPlace) throw new Error('refused')
      const rp = ref.position
      world.set(rp.x + face.x, rp.y + face.y, rp.z + face.z, bot.held)
      consumeItem(items, bot.held)
    },
    canDigBlock: () => true,
    setControlState: () => {},
    getControlState: () => false,
    clearControlStates: () => {},
    chat: (m) => { chats.push(String(m)) },
  }
  return bot
}

const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

function capture() {
  const lines = []
  const origLog = console.log
  const origErr = console.error
  console.log = (m) => { lines.push(String(m)) }
  console.error = (m) => { lines.push(String(m)) }
  return { lines, release() { console.log = origLog; console.error = origErr } }
}

function mockBrain(action = 'roam') {
  return { calls: 0, async decide() { this.calls++; return { action, sprint: false, source: 'stub' } } }
}

it('v2 flat holds its anchored episode until the shovel equips, then shaves the same bump', async () => {
  const previous = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  try {
    const world = makeWorld()
    world.set(2, 64, 0, 'dirt')
    const shovel = { name: 'stone_shovel', count: 1 }
    const bot = mockBot(world, { items: [shovel] })
    const f = startEpisode(0, 0, 4, 74, 'P')
    const ctx = { flat: f }
    let release
    bot.equip = (item) => new Promise((resolve) => { release = () => { bot.heldItem = item; resolve() } })
    const dig = bot.dig
    bot.dig = async (b) => { assert.equal(bot.heldItem, shovel); await dig(b) }
    const tick = async () => { flat(bot, ctx); await settle() }
    for (let i = 0; i < 12 && !release; i++) await tick()
    assert.equal(typeof release, 'function')
    const ticks = f.ticks, bump = f.bumps[0], level = f.level
    for (let i = 0; i < 3; i++) await tick()
    assert.equal(bot.calls.digs.length, 0)
    assert.equal(f.ticks, ticks)
    assert.equal(f.bumps[0], bump)
    assert.equal(f.blocks, 0)
    release()
    for (let i = 0; i < 6 && !bot.calls.digs.length; i++) await tick()
    assert.equal(bot.calls.digs.length, 1)
    assert.equal(f.blocks, 1)
    assert.equal(ctx.flat, f)
    assert.deepEqual([f.cx, f.cz, f.r, f.level], [0, 0, 4, level])
  } finally {
    if (previous === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = previous
  }
})

for (const hasShovel of [false, true]) {
  it(`v2 flat shaves dirt by hand ${hasShovel ? 'after equip fails' : 'without acquiring a shovel'}`, async () => {
    const previous = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    const toolPrep = require('../src/behaviours/toolprep')
    try {
      const world = makeWorld()
      world.set(2, 64, 0, 'dirt')
      const bot = mockBot(world, { items: hasShovel ? [{ name: 'stone_shovel', count: 1 }] : [] })
      const f = startEpisode(0, 0, 4, 74, 'P')
      const ctx = { flat: f }
      let acquisitions = 0
      let equips = 0
      toolPrep.setDriver(() => { acquisitions++ })
      bot.equip = async () => { equips++; throw new Error('equip failed') }
      for (let i = 0; i < 12 && !bot.calls.digs.length; i++) {
        flat(bot, ctx)
        await settle()
      }
      assert.deepEqual(bot.calls.digs, ['dirt'])
      assert.equal(f.blocks, 1)
      assert.equal(acquisitions, 0)
      assert.equal(equips, hasShovel ? 1 : 0)
    } finally {
      toolPrep.setDriver(require('../src/behaviours/bring'))
      if (previous === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = previous
    }
  })
}

it('v2 flat skips just the stone bump when tool acquisition is exhausted', async () => {
  const previous = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  const toolPrep = require('../src/behaviours/toolprep')
  const bring = require('../src/behaviours/bring')
  try {
    const world = makeWorld()
    world.set(2, 64, 0, 'stone')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }] })
    const f = startEpisode(0, 0, 4, 74, 'P')
    const ctx = { flat: f }
    let attempts = 0
    toolPrep.setDriver((_bot, child) => { attempts++; child.bring = null })
    for (let i = 0; i < 30 && !f.skip.refused; i++) {
      flat(bot, ctx)
      await settle()
      if (f.toolPrepFailures && f.toolPrepFailures.pickaxe === 1) f.toolPrepBackoff.pickaxe = 0
    }
    assert.equal(attempts, 2)
    assert.equal(f.skip.refused, 1)
    assert.equal(f.bumps.length, 0)
    assert.equal(bot.calls.digs.length, 0)
    assert.equal(ctx.flat, f, 'a missing pick skips the bump instead of aborting the entire episode')
    assert.equal(ctx.flatEnd, undefined)
  } finally {
    toolPrep.setDriver(bring)
    if (previous === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = previous
  }
})

describe('flat plan: spiralColumns', () => {
  it('covers the whole square center-first in non-decreasing rings', () => {
    const cols = spiralColumns(10, 20, 4)
    assert.equal(cols.length, 81)
    assert.deepEqual(cols[0], { x: 10, z: 20 })
    let prev = 0
    const seen = new Set()
    for (const c of cols) {
      const d = Math.max(Math.abs(c.x - 10), Math.abs(c.z - 20))
      assert.ok(d >= prev, `ring order breaks at ${c.x},${c.z}`)
      prev = d
      seen.add(`${c.x},${c.z}`)
    }
    assert.equal(seen.size, 81)
  })
})

describe('v8bq sweep order: orderByBot', () => {
  const { orderByBot } = flat
  it('sorts nearest-to-bot first, deterministic on ties', () => {
    const cells = [{ x: 10, z: 0 }, { x: 1, z: 0 }, { x: 0, z: 2 }, { x: 3, z: 4 }]
    assert.deepEqual(
      orderByBot(cells, { x: 0, y: 64, z: 0 }).map((c) => [c.x, c.z]),
      [[1, 0], [0, 2], [3, 4], [10, 0]],
    )
    // Same input, same output: the walk never flip-flops between ticks.
    assert.deepEqual(
      orderByBot(cells, { x: 0, y: 64, z: 0 }).map((c) => [c.x, c.z]),
      [[1, 0], [0, 2], [3, 4], [10, 0]],
    )
  })

  it('prefers the same row on equal distance (row-sweep locality)', () => {
    const cells = [{ x: 0, z: 2 }, { x: 2, z: 0 }]
    assert.deepEqual(
      orderByBot(cells, { x: 0, y: 64, z: 0 }).map((c) => [c.x, c.z]),
      [[2, 0], [0, 2]],
    )
  })

  it('sinks deferred cells below fresh ones, nearest-first within each group', () => {
    const cells = [
      { x: 9, z: 9 },
      { x: 0, z: 1, def: 1 }, // floating, rotated to the back: tried after fresh
      { x: 5, z: 0 },
      { x: 1, z: 0, occ: 2 }, // camped: same deferral
      { x: 2, z: 0 },
    ]
    assert.deepEqual(
      orderByBot(cells, { x: 0, y: 64, z: 0 }).map((c) => [c.x, c.z]),
      [[2, 0], [5, 0], [9, 9], [1, 0], [0, 1]],
    )
  })

  it('never jumps far while near cells remain', () => {
    // Body knocked to the far corner mid-square: the head must be the
    // nearest remaining cell, not the stale center-first order.
    const cells = [{ x: -8, z: -8 }, { x: 8, z: 8 }, { x: 7, z: 8 }, { x: 8, z: 7 }]
    const out = orderByBot(cells, { x: 8, y: 64, z: 8 })
    assert.deepEqual([out[0].x, out[0].z], [8, 8])
    assert.ok(
      Math.hypot(out[0].x - 8, out[0].z - 8) <= Math.hypot(out[3].x - 8, out[3].z - 8),
      'head is the nearest cell',
    )
  })

  it('leaves tiny queues and missing positions alone', () => {
    assert.deepEqual(orderByBot([], { x: 0, y: 0, z: 0 }), [])
    const one = [{ x: 1, z: 2 }]
    assert.equal(orderByBot(one, { x: 0, y: 0, z: 0 }), one)
    const cells = [{ x: 5, z: 5 }, { x: 1, z: 1 }]
    assert.deepEqual(orderByBot(cells, null).map((c) => [c.x, c.z]), [[5, 5], [1, 1]])
  })
})

describe('v8bq R1 sweep order: orderBumpsByBot', () => {
  const { orderBumpsByBot } = flat
  it('works the middle ring first even when the body drifted far', () => {
    // The hilltop budget only skips far edges honestly when the middle
    // went flat first — bands beat body distance.
    const cells = [{ x: 4, z: 0 }, { x: 0, z: 0 }, { x: 2, z: 2 }]
    assert.deepEqual(
      orderBumpsByBot(cells, { x: 4, y: 64, z: 0 }, 0, 0).map((c) => [c.x, c.z]),
      [[0, 0], [2, 2], [4, 0]],
    )
  })

  it('breaks band ties nearest-to-bot and sinks deferred cells', () => {
    const cells = [
      { x: 0, z: 2 }, // band 2
      { x: 1, z: 0, def: 1 }, // band 1 but deferred
      { x: -1, z: 0 }, // band 1, nearer the body
      { x: 1, z: 1 }, // band 1, farther
    ]
    assert.deepEqual(
      orderBumpsByBot(cells, { x: -4, y: 64, z: 0 }, 0, 0).map((c) => [c.x, c.z]),
      [[-1, 0], [1, 1], [1, 0], [0, 2]],
    )
  })

  it('leaves tiny queues and missing positions alone', () => {
    assert.deepEqual(orderBumpsByBot([], { x: 0, y: 0, z: 0 }, 0, 0), [])
    const one = [{ x: 1, z: 2 }]
    assert.equal(orderBumpsByBot(one, { x: 0, y: 0, z: 0 }, 0, 0), one)
    const cells = [{ x: 5, z: 5 }, { x: 1, z: 1 }]
    assert.deepEqual(orderBumpsByBot(cells, null, 0, 0).map((c) => [c.x, c.z]), [[5, 5], [1, 1]])
  })

  it('idkcraft-zowe: disperses nearby candidate bumps between different bot names', () => {
    // 4 bumps in the same band (1) and distance bucket
    const bumpsA = [{ x: 1, z: 1 }, { x: 1, z: 0 }, { x: 0, z: 1 }, { x: -1, z: 1 }]
    const bumpsB = [{ x: 1, z: 1 }, { x: 1, z: 0 }, { x: 0, z: 1 }, { x: -1, z: 1 }]
    const sortedA = orderBumpsByBot(bumpsA, { x: 0, y: 64, z: 0 }, 0, 0, 'IdkBot')
    const sortedB = orderBumpsByBot(bumpsB, { x: 0, y: 64, z: 0 }, 0, 0, 'IdkBotV2b')
    // Head bumps picked by the two bots should differ so bots naturally disperse
    assert.notDeepEqual([sortedA[0].x, sortedA[0].z], [sortedB[0].x, sortedB[0].z])
  })

  it('idkcraft-zowe: detectBumps disperses candidate head bumps between peer bots', () => {
    const records = [
      { x: 1, z: 1, topY: 64 },
      { x: 1, z: 0, topY: 64 },
      { x: 0, z: 1, topY: 64 },
      { x: -1, z: 1, topY: 64 },
    ]
    const bumpsA = flat.detectBumps(records, 63, 0, 0, 'IdkBot')
    const bumpsB = flat.detectBumps(records, 63, 0, 0, 'IdkBotV2b')
    assert.notDeepEqual([bumpsA[0].x, bumpsA[0].z], [bumpsB[0].x, bumpsB[0].z])
  })
})

describe('multi-bot candidate dispersion: botCellScore (idkcraft-zowe)', () => {
  it('produces deterministic scores and differs across bot names', () => {
    const s1 = botCellScore('IdkBot', 5, 10)
    const s2 = botCellScore('IdkBot', 5, 10)
    const s3 = botCellScore('IdkBotV2b', 5, 10)
    assert.equal(typeof s1, 'number')
    assert.equal(s1, s2, 'deterministic for same bot and coords')
    assert.notEqual(s1, s3, 'differs between peer bots')
  })
})

describe('flat plan: chooseLevel', () => {
  it('picks the most common walkable height, not min or max', () => {
    const tops = Array(50).fill(63).concat(Array(3).fill(61), [64, 64])
    assert.equal(chooseLevel(tops), 63)
  })

  it('breaks ties toward the lower level (less filling)', () => {
    assert.equal(chooseLevel([63, 63, 64, 64]), 63)
  })

  it('returns null without voters', () => {
    assert.equal(chooseLevel([]), null)
    assert.equal(chooseLevel(null), null)
  })
})

describe('flat plan: probeColumn', () => {
  function gridAt(world) {
    return (x, y, z) => world.blockAt({ x, y, z })
  }

  it('reads flat ground as ok + walkable', () => {
    const world = makeWorld({ surface: 63 })
    assert.deepEqual(probeColumn(gridAt(world), 0, 0, 74, 4), { status: 'ok', topY: 63, walkable: true })
  })

  it('reads a 2-deep hole', () => {
    const world = makeWorld({ surface: 63 })
    world.set(0, 63, 0, 'air')
    world.set(0, 62, 0, 'air')
    assert.deepEqual(probeColumn(gridAt(world), 0, 0, 74, 4), { status: 'ok', topY: 61, walkable: true })
  })

  it('dives past water to the solid bottom, recording the surface', () => {
    // 7wt: the level decides post-scan whether below-level water caps.
    const world = makeWorld({ surface: 63 })
    world.set(0, 63, 0, 'air')
    world.set(0, 62, 0, 'water')
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 61, walkable: false, liquidTop: 62 })
  })

  it('reports bottomless water as liquid', () => {
    const world = makeWorld({ surface: 63 })
    world.set(0, 63, 0, 'air')
    for (let y = 50; y <= 62; y++) world.set(0, y, 0, 'water')
    world.set(0, 49, 0, 'dirt') // below yBottom: invisible, stays bottomless
    const r = probeColumn(gridAt(world), 0, 0, 74, 50)
    assert.deepEqual(r, { status: 'liquid', topY: 62 })
  })

  it('reports an unloaded column', () => {
    const world = makeWorld({ surface: 63, unloaded: () => true })
    assert.deepEqual(probeColumn(gridAt(world), 0, 0, 74, 4), { status: 'unloaded' })
  })

  it('climbs a solid ceiling to the true hilltop', () => {
    const world = makeWorld({ surface: 63 })
    for (let y = 64; y <= 78; y++) world.set(0, y, 0, 'dirt')
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 78, walkable: true })
  })

  it('calls solid past the climb cap a bump', () => {
    const world = makeWorld({ surface: 63 })
    for (let y = 64; y <= 120; y++) world.set(0, y, 0, 'dirt')
    assert.deepEqual(probeColumn(gridAt(world), 0, 0, 74, 4), { status: 'bump' })
  })

  it('marks ground without headroom as not walkable', () => {
    const world = makeWorld({ surface: 63 })
    world.set(0, 74, 0, 'dirt')
    world.set(0, 76, 0, 'dirt') // rock 2 above the pocket floor: no headroom
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 74, walkable: false })
  })

  it('reads through a low leaf to the ground surface beneath (foot-level leaf not walkable)', () => {
    const world = makeWorld({ surface: 63 })
    world.set(0, 64, 0, 'oak_leaves')
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 63, walkable: false })
  })

  it('reads through elevated tree canopy to the ground surface beneath (walkable)', () => {
    const world = makeWorld({ surface: 63 })
    world.set(0, 65, 0, 'oak_leaves')
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 63, walkable: true })
  })

  it('dives through elevated leaves to a dirt bump', () => {
    const world = makeWorld({ surface: 63 })
    world.set(0, 64, 0, 'dirt')
    world.set(0, 66, 0, 'oak_leaves')
    world.set(0, 67, 0, 'cherry_leaves')
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 64, walkable: true })
  })

  it('marks a tree trunk column as not walkable', () => {
    const world = makeWorld({ surface: 63 })
    world.set(0, 64, 0, 'oak_log')
    world.set(0, 65, 0, 'oak_log')
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 63, walkable: false })
  })

  it('marks ground with leaf at foot level (d+1) as not walkable', () => {
    const world = makeWorld({ surface: 62 })
    world.set(0, 63, 0, 'oak_leaves')
    const r = probeColumn(gridAt(world), 0, 0, 74, 4)
    assert.deepEqual(r, { status: 'ok', topY: 62, walkable: false })
  })

  it('reports no ground down to the floor as deep', () => {
    const world = makeWorld({ surface: -10 })
    assert.deepEqual(probeColumn(gridAt(world), 0, 0, 74, 4), { status: 'deep' })
  })
})

describe('flat plan: detectHoles', () => {
  it('takes below-level columns and deep ones, nearest first; bumps ignored', () => {
    const records = [
      { x: 5, z: 0, topY: 62 }, // hole, far
      { x: 1, z: 0, topY: 62 }, // hole, near
      { x: 0, z: 0, topY: 63 }, // at level: fine
      { x: 2, z: 0, topY: 64 }, // bump: out of scope v1
      { x: -1, z: 0, deep: true }, // deep: capped via side refs
    ]
    const holes = detectHoles(records, 63, 0, 0)
    assert.deepEqual(holes.map((h) => [h.x, h.z]), [[-1, 0], [1, 0], [5, 0]])
    assert.equal(holes[0].topY, null)
    assert.equal(holes[1].topY, 62)
  })

  it('returns no holes on flat ground', () => {
    assert.deepEqual(detectHoles([{ x: 0, z: 0, topY: 63 }], 63, 0, 0), [])
  })
})

describe('flat fill material', () => {
  it('allows cheap full blocks, never valuables or gravity blocks', () => {
    for (const n of ['dirt', 'grass_block', 'coarse_dirt', 'cobblestone', 'stone', 'andesite']) {
      assert.equal(isFillBlock(n), true, n)
    }
    for (const n of ['diamond_ore', 'iron_ore', 'coal_ore', 'oak_planks', 'oak_log', 'sand', 'gravel', 'torch', 'water', 'air', null, 42]) {
      assert.equal(isFillBlock(n), false, String(n))
    }
  })

  it('prefers dirt over stone/cobble, ignores valuables', () => {
    const bot = { inventory: { items: () => [{ name: 'cobblestone', count: 9 }, { name: 'diamond_ore', count: 3 }, { name: 'dirt', count: 2 }] } }
    assert.equal(findFillItem(bot).name, 'dirt')
    assert.equal(countFill(bot), 11)
  })

  it('finds nothing without fill blocks or inventory', () => {
    assert.equal(findFillItem({ inventory: { items: () => [{ name: 'diamond_ore', count: 1 }] } }), null)
    assert.equal(findFillItem({ inventory: { items: () => { throw new Error('no inv') } } }), null)
    assert.equal(countFill({}), 0)
  })
})

describe('flat safety: cellOccupied', () => {
  it('covers bot and player feet/head cells only', () => {
    const bot = {
      entity: { position: pos(0, 64, 0) },
      players: { P: { entity: { position: pos(5, 63.2, 0) } } },
    }
    assert.equal(cellOccupied(bot, 0, 64, 0), true) // bot feet
    assert.equal(cellOccupied(bot, 0, 65, 0), true) // bot head
    assert.equal(cellOccupied(bot, 0, 63, 0), false) // under the bot: placeable
    assert.equal(cellOccupied(bot, 5, 63, 0), true) // player feet in a hole
    assert.equal(cellOccupied(bot, 5, 64, 0), true) // player head
    assert.equal(cellOccupied(bot, 6, 63, 0), false)
    assert.equal(cellOccupied({}, 0, 64, 0), false)
  })
})

describe('flat parseRadius', () => {
  it('defaults, clamps to 4..64, rejects garbage', () => {
    assert.equal(parseRadius(undefined), FLAT_DEFAULT_RADIUS)
    assert.equal(parseRadius(''), FLAT_DEFAULT_RADIUS)
    assert.equal(parseRadius('16'), 16)
    assert.equal(parseRadius('200'), FLAT_MAX_RADIUS)
    assert.equal(parseRadius('2'), FLAT_MIN_RADIUS)
    assert.equal(parseRadius('abc'), null)
    assert.equal(parseRadius('16x'), null)
    assert.equal(FLAT_DEFAULT_RADIUS, 8)
  })
})

describe('flat chat command', () => {
  function chatBot() {
    return {
      username: 'IdkBot',
      players: { P: { username: 'P' } },
      chats: [],
      chat(m) { this.chats.push(String(m)) },
    }
  }

  it('routes flat + aliases to setFlat with the parsed radius', () => {
    const seen = []
    const ticker = { setFlat: (arg) => { seen.push(arg); return 'ok' } }
    for (const [msg, want] of [['flat', 8], ['make flat', 8], ['flatten', 8], ['flat 16', 16], ['flatten 10', 10], ['flat 200', 64], ['flat 2', 4]]) {
      const bot = chatBot()
      handleChat(bot, ticker, 'P', msg)
      assert.deepEqual(bot.chats, ['ok'], msg)
    }
    assert.deepEqual(seen.map((s) => s.radius), [8, 8, 8, 16, 10, 64, 4])
    assert.deepEqual(seen.map((s) => s.explicit), [false, false, false, true, true, true, true])
    assert.ok(seen.every((s) => s.by === 'P'))
  })

  it('flat <r> [at] <x> <z> routes the explicit anchor (tpd1)', () => {
    const seen = []
    const ticker = { setFlat: (arg) => { seen.push(arg); return 'ok' } }
    for (const msg of ['flat 48 100 -40', 'flat 48 at 100 -40', 'flatten 16 -3 7']) handleChat(chatBot(), ticker, 'P', msg)
    assert.deepEqual(seen.map((o) => [o.radius, o.cx, o.cz, o.explicit]), [[48, 100, -40, true], [48, 100, -40, true], [16, -3, 7, true]])
    handleChat(chatBot(), ticker, 'P', 'flat 16')
    assert.ok(!('cx' in seen[3]), 'speaker form unchanged')
  })

  it('hints usage on garbage instead of starting', () => {
    const ticker = { setFlat: () => { throw new Error('must not start') } }
    for (const msg of ['flat abc', 'flat 16 x', 'flat 16 100', 'flat at 100 -40']) {
      const bot = chatBot()
      handleChat(bot, ticker, 'P', msg)
      assert.deepEqual(bot.chats, ['try: flat 16'], msg)
    }
  })
})

describe('flat ticker wiring', () => {
  let cap
  beforeEach(() => { cap = capture() })
  afterEach(() => { cap.release() })

  function rig({ action = 'roam', world = null, items = [{ name: 'dirt', count: 64 }], players = { P: { username: 'P', entity: { position: pos(0, 64, 0) } } } } = {}) {
    const w = world || makeWorld({})
    const bot = mockBot(w, { items, players })
    const brain = mockBrain(action)
    const ticker = createTicker({ bot, brain, tickMs: 10, idleTickMs: 10 })
    return { bot, brain, ticker, ctx: bot._tickerCtx, done: () => ticker.destroy() }
  }

  it('setFlat centers on the speaker and scans on the next tick', async () => {
    const r = rig({ players: { P: { username: 'P', entity: { position: pos(100, 64, 200) } } } })
    try {
      const line = r.ticker.setFlat({ radius: 4, by: 'P' })
      assert.match(line, /scanning 9x9/)
      assert.equal(r.ctx.flat.cx, 100)
      assert.equal(r.ctx.flat.cz, 200)
      assert.equal(r.ctx.flat.r, 4)
      const t = await r.ticker.tick()
      assert.equal(t.decision.action, 'flat')
    } finally { r.done() }
  })

  describe('swarm (lhg2)', () => {
    const saved = {}
    beforeEach(() => {
      for (const k of ['BOT_SWARM_N', 'BOT_SWARM_I', 'BOT_PEER_USERNAME']) saved[k] = process.env[k]
      process.env.BOT_SWARM_N = '9'
      process.env.BOT_SWARM_I = '3'
      process.env.BOT_PEER_USERNAME = 'IdkBot'
    })
    afterEach(() => {
      for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
    })

    it('setFlat attaches the env strip to the episode', () => {
      const r = rig({ players: { P: { username: 'P', entity: { position: pos(100, 64, 200) } } } })
      try {
        r.ticker.setFlat({ radius: 16, by: 'P' })
        assert.deepEqual(r.ctx.flat.tile, { i: 3, n: 9 })
        assert.equal(r.ctx.flat.cx, 100)
      } finally { r.done() }
    })

    it('setFlat refuses (no episode) when the speaker is out of range', () => {
      const r = rig({})
      try {
        const line = r.ticker.setFlat({ radius: 16, by: 'Ghost' })
        assert.match(line, /can't see you/)
        assert.ok(!r.ctx.flat, 'no episode started')
      } finally { r.done() }
    })

    // tpd1 (i): flat <r> <x> <z> — nine bots, nine different speaker views
    // (some see nobody), one square: same anchor, same level, disjoint strips.
    it('explicit anchor: nine bots agree on the square, level and strips', async () => {
      const world = makeWorld({})
      for (let x = 96; x <= 104; x++) world.set(x, 63, -38, 'air') // a hole in every strip
      const holes = new Map()
      const keys = new Set()
      for (let i = 0; i < 9; i++) {
        process.env.BOT_SWARM_I = String(i)
        const players = i % 2 ? {} : { P: { username: 'P', entity: { position: pos(100 + i * 3, 64, -40 - i) } } }
        const r = rig({ world, players: { ...players, Owner: { username: 'Owner', entity: { position: pos(0, 64, 0) } } } })
        try {
          r.bot.entity.position = pos(i, 64 + i, 0) // different own feet: the surface still reads 63
          const line = r.ticker.setFlat({ radius: 4, by: 'P', explicit: true, cx: 100, cz: -40 })
          assert.equal(line, `scanning 9x9 at 100,-40 (strip ${i + 1}/9)…`)
          const f = r.ctx.flat
          keys.add(`${f.cx},${f.cz},${f.r},${f.yTop}`)
          await r.ticker.tick()
          assert.equal(f.level, 63, `bot ${i} level`)
          for (const h of f.holes) {
            assert.ok(!holes.has(`${h.x},${h.z}`), `${h.x},${h.z} taken twice`)
            holes.set(`${h.x},${h.z}`, i)
          }
        } finally { r.done() }
      }
      assert.deepEqual([...keys], ['100,-40,4,74'])
      assert.equal(holes.size, 9, 'every hole owned by exactly one strip')
    })

    // tpd1 (ii)
    it('a helper that cannot see the speaker accepts the explicit form only', () => {
      const r = rig({})
      try {
        assert.match(r.ticker.setFlat({ radius: 16, by: 'Ghost' }), /can't see you/)
        assert.ok(!r.ctx.flat)
        assert.match(r.ticker.setFlat({ radius: 16, by: 'Ghost', explicit: true, cx: 5, cz: -7 }), /^scanning 33x33 at 5,-7 \(strip 4\/9\)/)
        assert.equal(r.ctx.flat.cx, 5)
        assert.equal(r.ctx.flat.cz, -7)
      } finally { r.done() }
    })

    // vewo.8: a deploy restart resumes the remembered square; strip 0 relays once.
    it('resumeFlat: the main bot restores and relays once, a helper restores silently', () => {
      for (const [i, relays] of [['0', 1], ['3', 0]]) {
        process.env.BOT_SWARM_I = i
        const r = rig({ players: {} })
        try {
          r.ticker.stop() // the spawn handler parks a helper first
          r.ctx.flatSaved = { cx: 24, cz: 23, r: 7, yTop: 75, level: 64, by: 'Owner' }
          assert.match(r.ticker.resumeFlat(), /^scanning 15x15 at 24,23/)
          assert.equal(r.ticker.resumeFlat(), null, 'one restore per spawn')
          const f = r.ctx.flat
          assert.deepEqual([f.cx, f.cz, f.r, f.fixedLevel, f.yTop, f.by, f.parked, r.ctx.paused], [24, 23, 7, 64, 75, 'Owner', false, false])
          assert.deepEqual(r.bot.chats.filter((m) => m.startsWith('swarm flat')), relays ? ['swarm flat 7 24 23 y65 level 64 by Owner'] : [])
        } finally { r.done() }
      }
    })

    it('explicit re-flat resumes the same anchor only; another anchor inside starts over', async () => {
      const world = makeWorld({})
      world.set(-1, 63, -38, 'air') // strip 4/9 of x -4..4
      const r = rig({ world })
      try {
        r.ticker.setFlat({ radius: 4, by: 'P', explicit: true, cx: 0, cz: -40 })
        await r.ticker.tick()
        const f = r.ctx.flat
        r.ticker.stop()
        assert.match(r.ticker.setFlat({ radius: 4, by: 'P', explicit: true, cx: 0, cz: -40 }), /resuming flat/)
        assert.equal(r.ctx.flat, f)
        assert.match(r.ticker.setFlat({ radius: 4, by: 'P', explicit: true, cx: 1, cz: -39 }), /^scanning 9x9 at 1,-39/)
        assert.notEqual(r.ctx.flat, f, 'a divergent older square never resumes on the explicit form')
      } finally { r.done() }
    })

    it('explicit anchor refuses when this bot cannot see the square', () => {
      for (const unloaded of [(x) => x >= 200, (x) => x === 216]) { // anchor column / one corner
        const r = rig({ world: makeWorld({ unloaded }) })
        try {
          assert.match(r.ticker.setFlat({ radius: 16, by: 'P', explicit: true, cx: 200, cz: 0 }), /^too far to see 200,0/)
          assert.ok(!r.ctx.flat, 'no episode started')
        } finally { r.done() }
      }
    })

    it('swarm bots never parse each other\'s chat as orders', () => {
      const r = rig({})
      try {
        for (const [from, msg] of [['IdkSwarm2', 'flat 8/9 (level -61)'], ['IdkSwarm2', 'flat done: filled 9 holes'], ['IdkBot', 'flat 16 0 0']]) handleChat(r.bot, r.ticker, from, msg)
        assert.deepEqual(r.bot.chats, [])
        assert.ok(!r.ctx.flat)
      } finally { r.done() }
    })

    // zchb: bare `flat <r>` — ONE square around where the speaker stood and
    // ONE level = the speaker's feet level, resolved by the main bot at
    // command time and relayed; the speaker moving/leaving changes nothing.
    it('zchb: main resolves the square + feet level, every helper adopts the relay', async () => {
      const world = makeWorld({})
      world.set(100, 64, -40, 'dirt') // the speaker stands on a one-block bump: mode would say 63
      const P = { username: 'P', entity: { position: pos(100.7, 65, -39.3) } }
      const holes = new Map()
      process.env.BOT_SWARM_I = '0'
      const main = rig({ world, players: { P } })
      let relay
      try {
        handleChat(main.bot, main.ticker, 'P', 'flat 4')
        relay = main.bot.chats.find((c) => c.startsWith('swarm flat'))
        assert.equal(relay, 'swarm flat 4 100 -40 y65 level 64 by P')
        assert.ok(main.bot.chats.some((c) => c.startsWith('scanning 9x9')), main.bot.chats.join('\n'))
        P.entity.position = pos(300, 80, 300) // sprints away...
        let t = await main.ticker.tick()
        main.bot.players = {} // ...and disconnects
        t = await main.ticker.tick()
        assert.equal(t.decision.action, 'flat', 'works on with nobody online')
        const f = main.ctx.flat
        assert.deepEqual([f.cx, f.cz, f.r, f.level], [100, -40, 4, 64])
        for (const h of f.holes) holes.set(`${h.x},${h.z}`, 0)
      } finally { main.done() }
      for (let i = 1; i < 9; i++) {
        process.env.BOT_SWARM_I = String(i)
        const r = rig({ world, players: i % 2 ? {} : { P: { username: 'P', entity: { position: pos(i * 50, 70, 0) } } } })
        try {
          r.bot.username = `IdkSwarm${i}`
          r.bot.entity.position = pos(100 + i - 4, 64, -40)
          handleChat(r.bot, r.ticker, 'P', 'flat 4') // the owner's own line: helpers wait for the relay
          assert.ok(!r.ctx.flat, `helper ${i} ignored the owner line`)
          handleChat(r.bot, r.ticker, 'IdkBot', relay)
          assert.deepEqual(r.bot.chats, [], 'relay replies are logged, not chatted')
          await r.ticker.tick()
          const f = r.ctx.flat
          assert.deepEqual([f.cx, f.cz, f.r, f.level], [100, -40, 4, 64], `helper ${i}`)
          for (const h of f.holes) {
            assert.ok(!holes.has(`${h.x},${h.z}`), `${h.x},${h.z} taken twice`)
            holes.set(`${h.x},${h.z}`, i)
          }
        } finally { r.done() }
      }
      assert.equal(holes.size, 80, 'every column below the speaker level owned by exactly one strip')
    })

    it('zchb: a helper beyond sight walks to the relayed square, then levels it', async () => {
      let far = true
      const world = makeWorld({ unloaded: (x) => far && x >= 200 })
      const r = rig({ world, players: {} })
      try {
        r.bot.username = 'IdkSwarm3'
        handleChat(r.bot, r.ticker, 'IdkBot', 'swarm flat 4 200 0 y63 level 62 by P')
        assert.ok(r.ctx.flat)
        const t = await r.ticker.tick()
        assert.equal(t.decision.action, 'flat')
        assert.equal(r.ctx.flat.phase, 'scan')
        const g = r.bot.calls.goals.at(-1)
        assert.equal(g.constructor.name, 'GoalNearXZ')
        assert.deepEqual([g.x, g.z], [200, 0])
        far = false
        r.bot.entity.position = pos(196, 64, 0)
        await r.ticker.tick()
        assert.equal(r.ctx.flat.level, 62, 'the relayed level, not a vote')
        assert.ok(r.ctx.flat.bumps.length > 0, 'shaves down to the relayed level')
      } finally { r.done() }
    })

    it('zchb: travel that never gets nearer gives up and parks (review 01)', () => {
      const bot = mockBot(makeWorld({ unloaded: (x) => x >= 200 }))
      const ctx = { lastGoalKey: '', flat: startEpisode(200, 0, 4, 74, 'P', { i: 3, n: 9 }, 62) }
      for (let i = 0; i <= flat.TRAVEL_STALL_TICKS; i++) flat(bot, ctx, null, null)
      assert.equal(ctx.flat, null)
      assert.equal(ctx.paused, true, 'a helper parks, so the leave re-arms')
      assert.ok(bot.chats.some((c) => c.includes('cannot reach the square')), bot.chats.join('\n'))
    })

    it('x3y6.6: a far fill/shave phase walks to the square first; inside TRAVEL_FAR it does not', () => {
      for (const phase of ['fill', 'shave']) {
        const bot = mockBot(makeWorld())
        bot.entity.position = pos(60, 64, 0)
        const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P', { i: 3, n: 9 }, 62) }
        ctx.flat.phase = phase
        flat(bot, ctx, null, null)
        assert.match(ctx.lastGoalKey, /^flat:travel:/, phase)
        const near = mockBot(makeWorld())
        near.entity.position = pos(4 + flat.TRAVEL_FAR, 64, 0)
        const c2 = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P', { i: 3, n: 9 }, 62) }
        c2.flat.phase = phase
        flat(near, c2, null, null)
        assert.ok(!/^flat:travel:/.test(c2.lastGoalKey), phase)
      }
    })

    it('x3y6.6: a second walk-in gets a fresh give-up budget', () => {
      const bot = mockBot(makeWorld())
      const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P', { i: 3, n: 9 }, 62) }
      ctx.flat.phase = 'fill'
      ctx.flat.holes = Array.from({ length: 5 }, () => ({ x: 1, z: 1 })) // keeps fill alive on arrival
      bot.entity.position = pos(40, 64, 0)
      flat(bot, ctx, null, null)
      bot.entity.position = pos(4 + flat.TRAVEL_FAR - 1, 64, 0) // arrived; the old best was 40
      flat(bot, ctx, null, null)
      bot.entity.position = pos(60, 64, 0) // sent away again, farther than the old best
      for (let i = 0; i < flat.TRAVEL_STALL_TICKS; i++) flat(bot, ctx, null, null)
      assert.ok(ctx.flat, 'still walking ' + bot.chats.join(';'))
    })

    it('zchb: relay line round-trips; garbage and non-main senders are ignored', () => {
      const f = startEpisode(-7, 12, 16, 75, 'Owner_1', null, 64)
      assert.deepEqual(flat.parseRelay(flat.relayLine(f)), { radius: 16, cx: -7, cz: 12, feet: 65, level: 64, by: 'Owner_1' })
      assert.equal(flat.parseRelay(flat.relayLine(startEpisode(0, 0, 8, 74, 'P'))).level, null)
      for (const bad of ['swarm flat 4 0 0 level 63 by P', 'swarm flat 4 0 0 y64 level up by P', 'flat 4']) assert.equal(flat.parseRelay(bad), null, bad)
      const r = rig({})
      try {
        r.bot.username = 'IdkSwarm3'
        handleChat(r.bot, r.ticker, 'IdkSwarm2', 'swarm flat 4 0 0 y64 level 63 by P')
        assert.ok(!r.ctx.flat, 'only the main bot relays')
      } finally { r.done() }
    })

    it('zchb: a running flat holds off the nobody-online leave; parked it does not', async () => {
      let t = 0
      let left = 0
      const bot = mockBot(makeWorld({}), { players: {} })
      bot.username = 'IdkSwarm3'
      const ticker = createTicker({ bot, brain: mockBrain(), tickMs: 10, idleTickMs: 10, leaveAfterMs: 50, onLeave: () => { left++ }, now: () => t })
      try {
        bot._tickerCtx.flat = startEpisode(0, 0, 4, 74, 'P', null, 62) // shave work: stays running
        for (let i = 0; i < 5; i++) { t += 100; await ticker.tick() }
        assert.equal(left, 0)
        ticker.stop()
        for (let i = 0; i < 3; i++) { t += 100; await ticker.tick() }
        assert.equal(left, 1)
      } finally { ticker.destroy() }
    })

    it('vewo.8: a restored flat with nobody online holds off the leave until it ends', async () => {
      let t = 0
      let left = 0
      const bot = mockBot(makeWorld({}), { players: {} })
      const ticker = createTicker({ bot, brain: mockBrain(), tickMs: 10, idleTickMs: 10, leaveAfterMs: 50, onLeave: () => { left++ }, now: () => t })
      try {
        ticker.stop() // helper spawn path
        bot._tickerCtx.flatSaved = { cx: 0, cz: 0, r: 4, yTop: 74, level: 62, by: 'P' } // shave work: stays running
        ticker.resumeFlat()
        for (let i = 0; i < 5; i++) { t += 100; await ticker.tick() }
        assert.equal(left, 0, 'no leave, so main() never rejoins in a loop')
        assert.ok(bot._tickerCtx.flat && !bot._tickerCtx.flat.parked)
      } finally { ticker.destroy() }
    })

    // tpd1 (iii): helpers are flat-only.
    it('helper refuses follow/work orders and changes nothing', () => {
      const r = rig({ players: { P: { username: 'P', entity: { position: pos(3, 64, 0) } } } })
      try {
        assert.equal(r.ticker.work(), 'swarm helper: flat only')
        assert.equal(r.ctx.work, false)
        assert.equal(r.ticker.setFollow('P'), 'swarm helper: flat only')
        assert.equal(r.ticker.getFollowName(), '')
        for (const msg of ['go work', 'free', 'follow me', 'build here', 'build castle', 'castle go']) {
          r.bot.chats.length = 0
          handleChat(r.bot, r.ticker, 'P', msg)
          assert.deepEqual(r.bot.chats, [], msg)
        }
        assert.equal(r.ctx.work, false)
        assert.equal(r.ticker.getFollowName(), '')
        assert.ok(!r.ctx.castle && !r.ctx.home)
        handleChat(r.bot, r.ticker, 'P', 'stop')
        assert.equal(r.ctx.paused, true, 'stop still works')
      } finally { r.done() }
    })

    it('vewo.1: helper stays silent on every non-flat order', () => {
      const r = rig({ players: { P: { username: 'P', entity: { position: pos(3, 64, 0) } } } })
      try {
        for (const msg of ['bring me coal', 'find me iron', 'come home', 'go castle', 'share', 'help', 'status', 'lead anyway', 'autonomous on', 'brain jev']) {
          handleChat(r.bot, r.ticker, 'P', msg)
        }
        assert.deepEqual(r.bot.chats, [])
        assert.ok(!r.ctx.bring && !r.ctx.pendingSearch && !r.ctx.lead && !r.ctx.work)
        const logs = []
        const log = console.log
        console.log = (...a) => logs.push(a.join(' '))
        try { handleChat(r.bot, r.ticker, 'P', 'flat 16 100 -40') } finally { console.log = log }
        assert.ok(logs.some((l) => l.includes('helper waits for the main bot relay')), 'flat family still reaches its branch')
      } finally { r.done() }
    })

    it('vewo.6: a name prefix addresses exactly one bot', () => {
      const run = (name, helper, msg) => {
        process.env.BOT_SWARM_I = helper ? '1' : '0'
        const r = rig({ players: { P: { username: 'P', entity: { position: pos(3, 64, 0) } } } })
        try {
          r.bot.username = name
          handleChat(r.bot, r.ticker, 'P', msg)
          return { chats: r.bot.chats.slice(), paused: r.ctx.paused }
        } finally { r.done() }
      }
      assert.deepEqual(run('IdkBot', false, 'IdkBot2: help').chats, [], 'other bot ignores')
      assert.deepEqual(run('IdkSwarm1', true, 'IdkBot2: help').chats, [], 'helper ignores')
      assert.deepEqual(run('IdkBot2', false, 'IdkBot: help').chats, [], 'prefix must be the full name')
      // gs5s: an unknown name still addresses someone else, so ignore it.
      assert.ok(!run('IdkSwarm1', true, 'ok: stop').paused, 'unknown address ignored')
      assert.ok(!run('IdkBot', false, 'ok: stop').paused)
      assert.ok(run('IdkBot2', false, 'idkbot2: help').chats.length > 0, 'addressed bot answers, case-insensitive')
      assert.ok(run('IdkBot', false, 'IdkBot:help').chats.length > 0, 'space after colon optional')
      assert.ok(run('IdkBot', false, 'help').chats.length > 0, 'unprefixed unchanged')
      assert.equal(run('IdkSwarm1', true, 'idkswarm1: stop').paused, true, 'addressed helper obeys stop')
      assert.deepEqual(run('IdkSwarm1', true, 'IdkSwarm1: help').chats, [], 'addressed helper still flat-only')
    })

    it('helper parks where its flat finished; the main bot does not', async () => {
      for (const [i, parked] of [['3', true], ['0', false]]) {
        process.env.BOT_SWARM_I = i
        const r = rig({ players: { P: { username: 'P', entity: { position: pos(0, 64, 0) } } } })
        try {
          r.ticker.setFlat({ radius: 4, by: 'P', explicit: true, cx: 0, cz: 0 })
          await r.ticker.tick() // flat world: nothing to do, finishes at once...
          assert.deepEqual(r.ctx.flat && r.ctx.flat.steal, { i: +i, n: 9 }, `I=${i} re-scans to steal (x3y6.3)`)
          await r.ticker.tick() // ...and nothing to steal: the tpd1 park
          assert.equal(r.ctx.flat, null, `I=${i} finished`)
          assert.ok(cap.lines.some((l) => l.includes('why=nothing to steal') && l.includes('steal=none')), cap.lines.join('\n'))
          assert.equal(!!r.ctx.paused, parked, `I=${i} parked`)
          if (parked) assert.equal((await r.ticker.tick()).decision.action, 'idle')
        } finally { r.done() }
      }
    })

    // x3y6.3 work stealing, n=3 over r=4: strips x -4..-2 / -1..1 / 2..4.
    function stealWorld(holes1, holes2) {
      const world = makeWorld({})
      const dig = (xs, k) => { let left = k; for (const x of xs) for (let z = -4; z <= 4 && left > 0; z++, left--) world.set(x, 63, z, 'air') }
      dig([-1, 0, 1], holes1)
      dig([2, 3, 4], holes2)
      return world
    }
    function stealDrive(bot, ctx, n = 3) { for (let k = 0; k < n && ctx.flat && ctx.flat.phase === 'scan'; k++) flat(bot, ctx, null, null) }

    it('x3y6.3: an empty strip steals the strip with most left, farthest first', () => {
      const bot = mockBot(stealWorld(4, 20), { feet: pos(-3, 64, 0), items: [{ name: 'dirt', count: 64 }] })
      const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P', { i: 0, n: 3 }, 63) }
      flat(bot, ctx, null, null) // home scan: 0 holes -> done -> steal episode
      assert.deepEqual(ctx.flat.steal, { i: 0, n: 3 })
      assert.equal(ctx.flat.key, '0,0,4', 'same square key: a relay resumes the steal')
      stealDrive(bot, ctx)
      const f = ctx.flat
      assert.deepEqual(f.tile, { i: 2, n: 3 }, 'strip 3 (20 left), never strip 2 (4 < STEAL_MIN)')
      assert.equal(f.holes.length, 20)
      assert.ok(f.holes.every((h) => h.x >= 2), 'victim strip only')
      const cheb = f.holes.map((h) => Math.max(Math.abs(h.x), Math.abs(h.z)))
      for (let k = 1; k < cheb.length; k++) assert.ok(cheb[k - 1] >= cheb[k], `farthest first: ${cheb.join(',')}`)
      assert.ok(cap.lines.includes('flat steal strip=3/3 left=20 from=1'), cap.lines.join('\n'))
      assert.ok(cap.lines.some((l) => l.startsWith('flat finish') && l.includes('steal=scan')), cap.lines.join('\n'))
      assert.deepEqual(bot.chats.filter((c) => c.startsWith('flat done') || c.includes(' steal)')), [], 'no chat during a steal round')
      assert.ok(cap.lines.some((l) => l.startsWith('flattening') && l.includes('(strip 3/3 steal)')), 'steal start is logged')
      // Deterministic: a second thief scanning the same world picks the same strip and order.
      const bot2 = mockBot(stealWorld(4, 20), { feet: pos(-3, 64, 0) })
      const ctx2 = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P', { i: 1, n: 3 }, 63) }
      ctx2.flat.holes = []
      ctx2.flat.phase = 'fill'
      ctx2.flat.level = 63
      ctx2.flat.filled = 1 // home strip done with work: steal
      ctx2.flat.swept = true
      flat(bot2, ctx2, null, null)
      stealDrive(bot2, ctx2)
      assert.deepEqual(ctx2.flat.tile, { i: 2, n: 3 })
      assert.deepEqual(ctx2.flat.holes.map((h) => [h.x, h.z]), f.holes.map((h) => [h.x, h.z]))
    })

    it('x3y6.3: nothing >= STEAL_MIN left parks the helper; the main bot stays free', () => {
      for (const [home, parked] of [[2, true], [0, false]]) {
        const bot = mockBot(stealWorld(flat.STEAL_MIN - 1, 0), { feet: pos(3, 64, 0) })
        const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P', { i: home, n: 3 }, 63) }
        flat(bot, ctx, null, null)
        stealDrive(bot, ctx)
        assert.equal(ctx.flat, null, `home=${home}`)
        assert.equal(!!ctx.paused, parked, `home=${home} parked`)
        assert.ok(cap.lines.some((l) => l.includes('why=nothing to steal')), cap.lines.join('\n'))
        assert.equal(bot.chats.filter((c) => c.startsWith('flat done')).length, 1, 'one done chat, at the real stop')
      }
    })

    it('x3y6.3: a steal that moved nothing parks; one that worked steals again', () => {
      for (const [filled, again] of [[0, false], [3, true]]) {
        const bot = mockBot(makeWorld({}), { feet: pos(3, 64, 0) })
        const f = startEpisode(0, 0, 4, 74, 'P', { i: 2, n: 3 }, 63)
        Object.assign(f, { steal: { i: 1, n: 3 }, phase: 'fill', level: 63, filled, swept: true })
        const ctx = { lastGoalKey: '', flat: f }
        flat(bot, ctx, null, null)
        if (again) {
          assert.deepEqual(ctx.flat.steal, { i: 1, n: 3 })
          assert.equal(ctx.flat.phase, 'scan')
          assert.ok(!ctx.paused)
        } else {
          assert.equal(ctx.flat, null)
          assert.equal(ctx.paused, true)
          assert.ok(cap.lines.includes('flat steal moved nothing: nothing to steal, parking'), cap.lines.join('\n'))
        }
        assert.ok(cap.lines.some((l) => l.startsWith('flat finish') && l.includes('steal=3')), cap.lines.join('\n'))
      }
    })

    it('x3y6.3: a home strip that gave up its holes (abortWhy) parks, no steal', () => {
      const bot = mockBot(stealWorld(0, 20), { feet: pos(-3, 64, 0) })
      const f = startEpisode(0, 0, 4, 74, 'P', { i: 1, n: 3 }, 63)
      Object.assign(f, { phase: 'shave', level: 63, shaved: 2, swept: true, abortWhy: 'no fill blocks' })
      const ctx = { lastGoalKey: '', flat: f }
      flat(bot, ctx, null, null)
      assert.equal(ctx.flat, null)
      assert.equal(ctx.paused, true)
    })

    it('x3y6.3: a relay for the same square resumes the steal, another square starts over', () => {
      for (const [msg, keep] of [['swarm flat 4 0 0 y63 level 63 by P', true], ['swarm flat 4 50 0 y63 level 63 by P', false]]) {
        const r = rig({ world: stealWorld(0, 20), players: {} })
        try {
          r.bot.username = 'IdkSwarm3'
          handleChat(r.bot, r.ticker, 'IdkBot', 'swarm flat 4 0 0 y63 level 63 by P')
          const f = r.ctx.flat
          f.steal = { i: 3, n: 9 }
          f.tile = { i: 7, n: 9 }
          f.phase = 'fill'
          handleChat(r.bot, r.ticker, 'IdkBot', msg)
          if (keep) {
            assert.equal(r.ctx.flat, f, 'same episode resumed')
            assert.deepEqual(r.ctx.flat.steal, { i: 3, n: 9 })
          } else {
            assert.notEqual(r.ctx.flat, f)
            assert.equal(r.ctx.flat.steal, undefined)
            assert.deepEqual(r.ctx.flat.tile, { i: 3, n: 9 }, 'home strip again')
          }
        } finally { r.done() }
      }
    })

    it('main bot (I=0) still follows and works', () => {
      process.env.BOT_SWARM_I = '0'
      const r = rig({ players: { P: { username: 'P', entity: { position: pos(3, 64, 0) } } } })
      try {
        assert.equal(r.ticker.work(), undefined)
        assert.equal(r.ctx.work, true)
        assert.equal(r.ticker.setFollow('P'), undefined)
        assert.equal(r.ticker.getFollowName(), 'P')
      } finally { r.done() }
    })

    it('helper boot: no follow adoption, no work — parked', async () => {
      const { EventEmitter } = require('node:events')
      const { runOnce } = require('../src/index')
      const bot = Object.assign(new EventEmitter(), mockBot(makeWorld({}), { registry: require('minecraft-data')('1.21.1'), players: { Owner: { username: 'Owner', entity: { position: pos(2, 64, 0) } } } }))
      bot.loadPlugin = () => {}
      bot.quit = (reason) => bot.emit('end', reason)
      const done = runOnce({ host: 'x', port: 1, username: 'IdkBot', tickMs: 10, idleTickMs: 10, brain: mockBrain(), leaveAfterMs: 50, followName: '', createBot: () => bot, pingFn: async () => ({ players: { online: 0 } }) })
      bot.emit('spawn')
      const ctx = bot._tickerCtx
      assert.equal(ctx.paused, true)
      assert.equal(ctx.work, false)
      assert.ok(!ctx.followName, 'sole player not adopted')
      bot.players = {} // the owner leaves: the nobody-online quit ends runOnce
      // The ticker's timers are unref'd: hold the loop open (bounded) for the leave.
      const keep = setInterval(() => {}, 20)
      try {
        assert.ok(await Promise.race([done.then(() => true), new Promise((res) => setTimeout(res, 5000, false))]), 'runOnce left cleanly')
      } finally { clearInterval(keep) }
    })

    // tpd1 (iv): a complete visible sample of swarm bots reads empty.
    it('playersOccupied: swarm names never count in a visible sample', () => {
      const { playersOccupied } = require('../src/index')
      const ping = (names) => ({ players: { online: names.length, sample: names.map((name) => ({ name })) } })
      assert.equal(playersOccupied(ping(['IdkSwarm3', 'IdkBot']), 'IdkSwarm3', true), false)
      assert.equal(playersOccupied(ping(['IdkBot', 'IdkSwarm3']), 'IdkBot', true), false)
      assert.equal(playersOccupied(ping(['IdkBot', 'IdkSwarm3', 'Owner']), 'IdkBot', true), true)
      assert.equal(playersOccupied({ players: { online: 9 } }, 'IdkBot', true), true, 'hidden sample unchanged (accepted limit)')
      assert.equal(playersOccupied({ players: { online: 9, sample: [{ name: 'IdkSwarm3' }] } }, 'IdkBot', true), true, 'partial sample: unlisted heads count')
    })
  })

  it('zchb: a flat running alone steps a manual jev brain down; the join restores it (review 02)', async () => {
    const saved = { u: process.env.BRAIN_URL, k: process.env.TYPESAFE_API_KEY }
    process.env.BRAIN_URL = 'http://laya:8000/v1/systemone'
    process.env.TYPESAFE_API_KEY = 'k'
    const P = { username: 'P', entity: { position: pos(1, 63, 0) } } // level 62: shave work keeps it running
    const bot = mockBot(makeWorld({}), { players: { P } })
    const ticker = createTicker({ bot, brain: mockBrain(), tickMs: 10, idleTickMs: 10, brainEngine: 'jev' })
    try {
      handleChat(bot, ticker, 'P', 'brain jev')
      ticker.setFlat({ radius: 4, by: 'P', explicit: true })
      bot.players = {}
      await ticker.tick()
      assert.ok(bot._tickerCtx.flat, 'flat still running')
      assert.equal(ticker.getBrainEngine(), 'off', 'no paid brain with nobody online')
      bot._tickerCtx.flat = null
      bot.players = { P }
      await ticker.tick()
      assert.equal(ticker.getBrainEngine(), 'jev', 'restored on join after the flat')
    } finally {
      ticker.destroy()
      for (const [k, v] of [['BRAIN_URL', saved.u], ['TYPESAFE_API_KEY', saved.k]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    }
  })

  it('zchb: single bot — bare flat levels to the speaker feet level, no relay chat', async () => {
    const world = makeWorld({})
    world.set(3, 64, 0, 'dirt')
    const r = rig({ world, players: { P: { username: 'P', entity: { position: pos(3.5, 65, 0.5) } } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P', explicit: true })
      assert.deepEqual(r.bot.chats, [])
      await r.ticker.tick()
      assert.equal(r.ctx.flat.level, 64)
    } finally { r.done() }
  })

  it('setFlat refuses when the speaker is out of range without explicit coordinates (idkcraft-zowe)', async () => {
    const r = rig({})
    try {
      const res = r.ticker.setFlat({ radius: 4, by: 'Ghost' })
      assert.match(res, /can't see you/)
      assert.ok(!r.ctx.flat)
    } finally { r.done() }
  })

  it('setFlat accepts explicit anchor even when speaker is unseen (idkcraft-zowe)', async () => {
    const r = rig({})
    try {
      const res = r.ticker.setFlat({ radius: 4, by: 'Ghost', explicit: true, cx: 0, cz: 0 })
      assert.match(res, /scanning 9x9 at 0,0/)
      assert.equal(r.ctx.flat.cx, 0)
      assert.equal(r.ctx.flat.cz, 0)
    } finally { r.done() }
  })

  it('setFlat resumes a parked episode from inside the square even when speaker is unseen (idkcraft-zowe)', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const r = rig({ world })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      assert.ok(r.ctx.flat)
      await r.ticker.tick()
      r.ticker.stop()
      assert.equal(r.ctx.flat.parked, true)
      // Speaker Ghost is out of sight, but bot is inside the square at (0, 0)
      const res = r.ticker.setFlat({ radius: 4, by: 'Ghost' })
      assert.match(res, /resuming flat/)
      assert.equal(r.ctx.flat.parked, false)
    } finally { r.done() }
  })

  it('flat owns the body above work; fight still preempts', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const r = rig({ world })
    try {
      r.ticker.work()
      r.ticker.setFlat({ radius: 4, by: 'P' })
      assert.ok(r.ctx.work, 'flat does not cancel work mode')
      const t = await r.ticker.tick()
      assert.equal(t.decision.action, 'flat')

      const rf = rig({ action: 'fight', world: makeWorld({}) })
      try {
        rf.bot.entity.position = pos(0, 64, 0)
        rf.ticker.setFlat({ radius: 4, by: 'P' })
        const f = rf.ctx.flat
        const tf = await rf.ticker.tick()
        assert.equal(tf.decision.action, 'fight')
        assert.equal(f.ticks, 0, 'preempted flat must not advance')
      } finally { rf.done() }
    } finally { r.done() }
  })

  it('stop parks the episode; a second flat resumes it without rescanning', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(2, 63, 0, 'air')
    const r = rig({ world })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      await r.ticker.tick() // scan completes, 2 holes queued
      const f = r.ctx.flat
      assert.equal(f.phase, 'fill')
      assert.equal(f.holes.length, 2)
      r.ticker.stop()
      assert.equal(r.ctx.flat.parked, true, 'stop parks the episode')
      const parked = await r.ticker.tick()
      assert.equal(parked.decision.action, 'idle')
      assert.equal(r.ctx.flat, f, 'stop keeps the episode')
      const line = r.ticker.setFlat({ radius: 4, by: 'P', explicit: true })
      assert.match(line, /resuming flat/)
      assert.equal(r.ctx.flat.parked, false, 'resume unparks')
      assert.equal(r.ctx.flat, f, 'same key resumes the same episode')
      assert.equal(r.ctx.flat.holes.length, 2, 'queue preserved, no rescan')
    } finally { r.done() }
  })

  it('a bare re-flat from inside the running square resumes with progress', async () => {
    // Prod 2026-09-27: the owner retyped flat after stepping aside and the
    // new center wiped the run. Any inside retype now resumes instead.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(2, 63, 0, 'air')
    const r = rig({ world, players: { P: { username: 'P', entity: { position: pos(2, 64, 0) } } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      await r.ticker.tick() // scan completes, 2 holes queued
      const f = r.ctx.flat
      assert.equal(f.holes.length, 2)
      r.bot.players.P.entity.position = pos(3, 64, 1) // stepped aside, still inside
      const line = r.ticker.setFlat({ radius: parseRadius(undefined), by: 'P' })
      assert.match(line, /resuming flat, 2 holes left/)
      assert.equal(r.ctx.flat, f, 'same episode, no rescan')
      assert.equal(r.ctx.flat.holes.length, 2, 'queue preserved')
      assert.equal(r.ctx.flat.filled, 0)
    } finally { r.done() }
  })

  it('a re-flat from outside the running square rescans', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const r = rig({ world, players: { P: { username: 'P', entity: { position: pos(2, 64, 0) } } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      await r.ticker.tick()
      const f = r.ctx.flat
      r.bot.players.P.entity.position = pos(50, 64, 50) // walked to a new area
      const line = r.ticker.setFlat({ radius: parseRadius(undefined), by: 'P' })
      assert.match(line, /scanning/)
      assert.notEqual(r.ctx.flat, f, 'new area, new episode')
      assert.equal(r.ctx.flat.phase, 'scan')
    } finally { r.done() }
  })

  it('an inside re-flat with a different explicit radius rescans', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const r = rig({ world, players: { P: { username: 'P', entity: { position: pos(2, 64, 0) } } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      await r.ticker.tick()
      const f = r.ctx.flat
      const line = r.ticker.setFlat({ radius: 8, by: 'P', explicit: true })
      assert.match(line, /scanning/)
      assert.notEqual(r.ctx.flat, f, 'explicit new size, new episode')
    } finally { r.done() }
  })

  it('a re-flat during the scan says still scanning', async () => {
    const r = rig({ players: { P: { username: 'P', entity: { position: pos(2, 64, 0) } } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      assert.equal(r.ctx.flat.phase, 'scan')
      const line = r.ticker.setFlat({ radius: 4, by: 'P', explicit: true })
      assert.match(line, /still scanning 9x9/)
    } finally { r.done() }
  })

  it('a bare flat hints at flat 48; an explicit radius does not', async () => {
    const r = rig({ players: { P: { username: 'P', entity: { position: pos(2, 64, 0) } } } })
    try {
      const bare = r.ticker.setFlat({ radius: parseRadius(undefined), by: 'P' })
      assert.match(bare, /scanning 17x17 for holes/)
      assert.match(bare, /flat 48 for a big field/)
      r.bot.players.P.entity.position = pos(60, 64, 60)
      const sized = r.ticker.setFlat({ radius: 8, by: 'P', explicit: true })
      assert.ok(!sized.includes('big field'), `no hint when sized: ${sized}`)
    } finally { r.done() }
  })

  it('follow me and go work cancel the episode', async () => {
    const r = rig({ players: { P: { username: 'P', entity: { position: pos(2, 64, 0) } } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      assert.ok(r.ctx.flat)
      handleChat(r.bot, r.ticker, 'P', 'follow me')
      assert.ok(!r.ctx.flat)
      r.ticker.setFlat({ radius: 4, by: 'P' })
      handleChat(r.bot, r.ticker, 'P', 'go work')
      assert.ok(!r.ctx.flat)
    } finally { r.done() }
  })

  it('a parked job is not resurrected by a later errand', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const r = rig({ world })
    const origBring = BEHAVIOURS.bring
    BEHAVIOURS.bring = (bot, ctx) => { ctx.bring = null } // errand ends at once
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      await r.ticker.tick() // scan completes, fill starts
      assert.equal(r.ctx.flat.phase, 'fill')
      r.ticker.stop()
      assert.equal(r.ctx.flat.parked, true)
      assert.equal(r.ticker.setShare({ by: 'P' }), null, 'share order accepted')
      assert.ok(r.ctx.bring)
      const t1 = await r.ticker.tick()
      assert.equal(t1.decision.action, 'bring')
      assert.equal(r.ctx.bring, null, 'errand ended')
      const t2 = await r.ticker.tick()
      assert.notEqual(t2.decision.action, 'flat', 'parked job stays parked')
      assert.equal(r.ctx.flat.parked, true)
      r.ticker.status()
      assert.ok(r.bot.chats.at(-1).startsWith('Parked'), r.bot.chats.at(-1))
      r.ticker.setLead({ name: 'coal', pos: { x: 1, y: 63, z: 0 }, by: 'P', lastProgressAt: Date.now() })
      r.ticker.status()
      assert.ok(r.bot.chats.at(-1).startsWith('Leading'), r.bot.chats.at(-1))
    } finally { BEHAVIOURS.bring = origBring; r.done() }
  })

  it('a parked job resumes from inside its square with a bare flat', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const ent = { position: pos(0, 64, 0) }
    const r = rig({ world, players: { P: { username: 'P', entity: ent } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P', explicit: true })
      await r.ticker.tick()
      const f = r.ctx.flat
      r.ticker.stop()
      ent.position = pos(2, 64, 2) // stepped away, still inside the square
      handleChat(r.bot, r.ticker, 'P', 'flat') // bare: reuses the parked radius
      assert.equal(r.ctx.flat, f, 'same episode resumed')
      assert.equal(r.ctx.flat.r, 4, 'parked radius kept')
      assert.equal(r.ctx.flat.parked, false)
      assert.match(r.bot.chats.at(-1), /resuming flat/)
    } finally { r.done() }
  })

  it('an explicit different radius starts over a parked episode', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const r = rig({ world, players: { P: { username: 'P', entity: { position: pos(0, 64, 0) } } } })
    try {
      r.ticker.setFlat({ radius: 4, by: 'P', explicit: true })
      await r.ticker.tick()
      const f = r.ctx.flat
      r.ticker.stop()
      r.ticker.setFlat({ radius: 8, by: 'P', explicit: true })
      assert.notEqual(r.ctx.flat, f, 'new area, new episode')
      assert.equal(r.ctx.flat.phase, 'scan')
      assert.equal(r.ctx.flat.r, 8)
    } finally { r.done() }
  })

  it('lead and bring preempt the job tick-by-tick and it resumes', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const r = rig({ world })
    const origLead = BEHAVIOURS.lead
    const origBring = BEHAVIOURS.bring
    BEHAVIOURS.lead = () => {}
    BEHAVIOURS.bring = () => {}
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      const t0 = await r.ticker.tick()
      assert.equal(t0.decision.action, 'flat')
      const f = r.ctx.flat
      r.ticker.setLead({ name: 'coal', pos: { x: 1, y: 63, z: 0 }, by: 'P', lastProgressAt: Date.now() })
      const t1 = await r.ticker.tick()
      assert.equal(t1.decision.action, 'lead')
      assert.equal(r.ctx.flat, f, 'lead preempts, flat survives')
      r.ticker.clearLead()
      assert.equal(r.ticker.setShare({ by: 'P' }), null)
      const t2 = await r.ticker.tick()
      assert.equal(t2.decision.action, 'bring')
      assert.equal(r.ctx.flat, f, 'bring preempts, flat survives')
      r.ctx.bring = null // errand ends
      const t3 = await r.ticker.tick()
      assert.equal(t3.decision.action, 'flat', 'job resumes after the errands')
    } finally { BEHAVIOURS.lead = origLead; BEHAVIOURS.bring = origBring; r.done() }
  })

  it('status names the job, including the parked episode', async () => {
    const r = rig({})
    try {
      r.ticker.setFlat({ radius: 4, by: 'P' })
      r.ticker.status()
      assert.ok(r.bot.chats.at(-1).startsWith('Flattening'), r.bot.chats.at(-1))
      r.ticker.stop()
      r.ticker.status()
      assert.ok(r.bot.chats.at(-1).startsWith('Parked'), r.bot.chats.at(-1))
    } finally { r.done() }
  })
})

describe('flat progress chat', () => {
  function progBot() {
    return { chats: [], chat(m) { this.chats.push(String(m)) } }
  }
  function progFlat(over = {}) {
    return Object.assign({
      phase: 'fill', filled: 0, shaved: 0, total: 20, totalBumps: 0, level: 63,
      skip: { water: 0, lava: 0, occupied: 0, unreachable: 0, floating: 0, refused: 0, kept: 0 },
      lastChat: 0, progressChats: 0,
    }, over)
  }

  it('first progress comes within 25 s of silence', () => {
    const bot = progBot()
    progressChat(bot, progFlat({ lastChat: Date.now() - 26000 }))
    assert.deepEqual(bot.chats, ['flat 0/20 (level 63)'])
  })

  it('stays silent 10 s in with no resolutions', () => {
    const bot = progBot()
    progressChat(bot, progFlat({ lastChat: Date.now() - 10000 }))
    assert.deepEqual(bot.chats, [])
  })

  it('first progress fires after 10 resolutions even when fresh', () => {
    const bot = progBot()
    progressChat(bot, progFlat({ lastChat: Date.now() - 10000, filled: 10 }))
    assert.deepEqual(bot.chats, ['flat 10/20 (level 63)'])
  })

  it('later progress keeps the 120 s cadence', () => {
    const bot = progBot()
    progressChat(bot, progFlat({ lastChat: Date.now() - 60000, progressChats: 1, filled: 5 }))
    assert.deepEqual(bot.chats, [])
    progressChat(bot, progFlat({ lastChat: Date.now() - 121000, progressChats: 1, filled: 5 }))
    assert.deepEqual(bot.chats, ['flat 5/20 (level 63)'])
  })

  it('swarm helper (strip >= 1) logs progress instead of chatting; strip 0 chats', () => {
    const bot = progBot()
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    try {
      progressChat(bot, progFlat({ lastChat: Date.now() - 26000, tile: { i: 1, n: 3 } }))
      assert.deepEqual(bot.chats, [])
      assert.equal(logs.length, 1)
      assert.ok(logs[0].includes('flat 0/20 (level 63)'), logs[0])
      progressChat(bot, progFlat({ lastChat: Date.now() - 26000, tile: { i: 0, n: 3 } }))
    } finally { console.log = orig }
    assert.deepEqual(bot.chats, ['flat 0/20 (level 63)'])
  })

  it('second immediate call on the same episode stays silent', () => {
    // Revmux 01 core-1: without the progressChats increment a resolved
    // field would chat every tick; the second call must post nothing.
    const bot = progBot()
    const f = progFlat({ lastChat: Date.now() - 10000, filled: 10 })
    progressChat(bot, f)
    assert.equal(bot.chats.length, 1)
    progressChat(bot, f)
    assert.equal(bot.chats.length, 1, 'no chat spam after the first line')
  })
})

describe('flat behaviour', () => {
  let cap
  beforeEach(() => { cap = capture() })
  afterEach(() => { cap.release() })

  // Drive flat() ticks with a teleported body: the mock pathfinder never
  // moves, so each fill tick starts within reach of the head hole (like an
  // arrived walk), without standing in the cap cell.
  async function drive(bot, ctx, n) {
    for (let i = 0; i < n && ctx.flat; i++) {
      const f = ctx.flat
      if (f.phase === 'fill' && f.holes.length > 0) {
        const h = f.holes[0]
        bot.entity.position = pos(h.x + 2, 64, h.z)
      } else if (f.phase === 'shave' && f.bumps.length > 0) {
        const h = f.bumps[0]
        bot.entity.position = pos(h.x + 2, h.y, h.z)
      }
      flat(bot, ctx, null, null)
      await settle()
    }
  }

  function started(world, botOpts = {}) {
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }], ...botOpts })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    return { bot, ctx }
  }

  it('fills a 1-deep hole, then shaves the bump (v2), reports done', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air') // the hole
    world.set(2, 64, 0, 'dirt') // a bump: shaved since v2 (w52.1)
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 20)
    assert.equal(ctx.flat, null, 'episode ends')
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'dirt')
    assert.equal(world.blockAt({ x: 2, y: 64, z: 0 }).name, 'air', 'bump shaved')
    assert.equal(bot.calls.places.length, 1)
    assert.ok(bot.chats.some((c) => c.includes('flattening 9x9 around P, level 63: 1 holes, 1 bumps')), bot.chats.join('\n'))
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 1 hole, shaved 1 bump'), bot.chats.join('\n'))
  })

  it('idkcraft-ltad: levels ground in proximity to leaves and logs without over-freezing', async () => {
    const world = makeWorld({})
    world.set(2, 64, 0, 'dirt') // bump directly under canopy and adjacent to tree trunk
    world.set(2, 66, 0, 'oak_leaves') // leaf canopy directly above bump
    world.set(2, 67, 0, 'cherry_leaves')
    world.set(1, 65, 0, 'oak_leaves') // leaf canopy adjacent
    world.set(3, 64, 0, 'oak_log') // tree trunk adjacent
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 25)
    assert.equal(ctx.flat, null, 'episode ends')
    assert.equal(world.blockAt({ x: 2, y: 64, z: 0 }).name, 'air', 'dirt bump under canopy shaved')
    assert.equal(world.blockAt({ x: 3, y: 64, z: 0 }).name, 'oak_log', 'log kept, not destroyed')
    assert.equal(world.blockAt({ x: 1, y: 65, z: 0 }).name, 'oak_leaves', 'leaves kept, not destroyed')
    assert.equal(bot.chats.some((c) => c.includes('kept by oak_leaves') || c.includes('kept by cherry_leaves')), false, 'no bumps kept by leaves')
    assert.ok(bot.chats.some((c) => c.includes('shaved 1 bump')), bot.chats.join('\n'))
  })

  it('idkcraft-ltad: skips hole as occupied when a tree block occupies the cap cell', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air') // hole at (1, 63, 0)
    world.set(1, 62, 0, 'dirt')
    const { bot, ctx } = started(world)
    // Drive until scan completes and enters fill phase with hole queued
    while (ctx.flat && ctx.flat.phase === 'scan') await drive(bot, ctx, 1)
    assert.equal(ctx.flat.phase, 'fill')
    assert.equal(ctx.flat.holes.length, 1)
    // Tree leaves appear in the cap cell before fillTick attempts to place
    world.set(1, 63, 0, 'oak_leaves')
    await drive(bot, ctx, 15)
    assert.equal(ctx.flat, null, 'episode ends')
    assert.ok(bot.chats.some((c) => c.includes('filled 0 holes') && c.includes('1 occupied')), bot.chats.join('\n'))
  })

  it('x3y6.2: a fill place and a shave dig each count one block', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(2, 64, 0, 'dirt')
    const { bot, ctx } = started(world)
    const f = ctx.flat
    await drive(bot, ctx, 20)
    assert.equal(bot.calls.places.length, 1)
    assert.equal(bot.calls.digs.length, 1)
    assert.equal(f.blocks, 2)
  })

  it('caps a ditch with below-level water, water stays', async () => {
    // 7wt: liquid strictly below the level is an ordinary hole; the cap
    // lands over the water without draining it.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(1, 62, 0, 'water')
    world.set(1, 61, 0, 'dirt')
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 10)
    assert.equal(ctx.flat, null)
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'dirt', 'capped at level')
    assert.equal(world.blockAt({ x: 1, y: 62, z: 0 }).name, 'water', 'water untouched')
    assert.ok(!bot.chats.some((c) => c.includes('water skipped')), bot.chats.join('\n'))
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 1 hole'), bot.chats.join('\n'))
  })

  it('caps over below-level lava the same way', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(1, 62, 0, 'lava')
    world.set(1, 61, 0, 'dirt')
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 10)
    assert.equal(ctx.flat, null)
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'dirt', 'capped at level')
    assert.equal(world.blockAt({ x: 1, y: 62, z: 0 }).name, 'lava', 'lava covered, not drained')
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 1 hole'), bot.chats.join('\n'))
  })

  it('still skips a water surface at the level', async () => {
    // Boundary pin: liquid AT the level is a pond, never capped.
    const world = makeWorld({})
    world.set(1, 63, 0, 'water')
    world.set(1, 62, 0, 'dirt')
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 10)
    assert.equal(ctx.flat, null)
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'water', 'surface untouched')
    assert.equal(bot.calls.places.length, 0)
    assert.ok(bot.chats.some((c) => c.includes('1 water skipped')), bot.chats.join('\n'))
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 0 holes'), bot.chats.join('\n'))
  })

  it('supports a stepped shaft, then caps it', async () => {
    const world = makeWorld({})
    world.set(0, 63, 0, 'air')
    world.set(0, 62, 0, 'air') // center dug to 61...
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) world.set(x, 63, z, 'air') // ...ring to 62
    const { bot, ctx } = started(world)
    // No teleport: the body starts on the shaft, so the ref-less center
    // is nearest-first (v8bq sweep) and takes the support path. A
    // teleported body would fill the ring first and cap the center off
    // its side refs with no support — same flat square either way.
    for (let i = 0; i < 40 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null)
    assert.equal(world.blockAt({ x: 0, y: 62, z: 0 }).name, 'dirt', 'support below the cap')
    assert.equal(world.blockAt({ x: 0, y: 63, z: 0 }).name, 'dirt', 'cap on the support')
    assert.ok(cap.lines.some((l) => l.includes('supports=1')), cap.lines.join('\n'))
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 5 holes'), bot.chats.join('\n'))
  })

  it('closes a wide 2-deep pit ring by ring through deferral passes', async () => {
    const world = makeWorld({})
    for (let x = -1; x <= 1; x++) {
      for (let z = -1; z <= 1; z++) {
        world.set(x, 63, z, 'air')
        world.set(x, 62, z, 'air')
      }
    }
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 120)
    assert.equal(ctx.flat, null)
    for (let x = -1; x <= 1; x++) {
      for (let z = -1; z <= 1; z++) {
        assert.equal(world.blockAt({ x, y: 63, z }).name, 'dirt', `cap at ${x},${z}`)
      }
    }
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 9 holes'), bot.chats.join('\n'))
  })

  it('skips a hole camped by a player and reports it', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const players = { Q: { username: 'Q', entity: { position: pos(1, 62.5, 0) } } }
    const { bot, ctx } = started(world, { players })
    await drive(bot, ctx, 20)
    assert.equal(ctx.flat, null)
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'air', 'never placed into the player')
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 occupied')), bot.chats.join('\n'))
  })

  it('steps aside when standing in its own cap cell, skips when wedged', async () => {
    const world = makeWorld({})
    world.set(0, 63, 0, 'air')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }], feet: pos(0, 63.5, 0) })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    // No teleport: the body stands in the hole like after a trench park.
    for (let i = 0; i < 20 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null)
    assert.ok(bot.calls.goals.length >= 1, 'a sidestep goal was issued')
    assert.equal(world.blockAt({ x: 0, y: 63, z: 0 }).name, 'air', 'never placed into itself')
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 occupied')), bot.chats.join('\n'))
  })

  it('skips an unreachable hole after walk stalls with no displacement', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }], moving: true })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    // Executor drives, body stands still: no teleport, no progress.
    for (let i = 0; i < 120 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null)
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 unreachable')), bot.chats.join('\n'))
  })

  it('skips a hole the body can never get near', async () => {
    const world = makeWorld({})
    world.set(4, 63, 4, 'air') // 5.7 blocks from spawn: past eye reach
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }] })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    for (let i = 0; i < 30 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null)
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 unreachable')), bot.chats.join('\n'))
  })

  it('idkcraft-71gv: rotates bump queue when stopped bump is outside reach', async () => {
    const world = makeWorld({})
    world.set(3, 64, 3, 'dirt')
    world.set(4, 64, 4, 'dirt')
    const { bot, ctx } = started(world)
    bot.entity.position = pos(-3, 64, -3)

    for (let i = 0; i < 10 && ctx.flat && ctx.flat.phase === 'scan'; i++) {
      flat(bot, ctx, null, null)
      await settle()
    }
    assert.equal(ctx.flat.phase, 'shave')
    const bumpA = ctx.flat.bumps.find((b) => b.x === 3 && b.z === 3)
    const bumpB = ctx.flat.bumps.find((b) => b.x === 4 && b.z === 4)
    assert.ok(bumpA && bumpB)
    ctx.flat.bumps = [bumpA, bumpB]
    ctx.flat.orderDirty = false

    // Tick 1: issues goal for bump A (key != lastGoalKey)
    flat(bot, ctx, null, null)
    await settle()
    assert.equal(ctx.flat.bumps[0], bumpA)

    // Tick 2: mock pathfinder isMoving()=false and distance > REACH_DIG.
    // With rotateBump, bumpA def increments and it rotates to back; bumpB is now head!
    flat(bot, ctx, null, null)
    await settle()
    assert.equal(ctx.flat.bumps[0], bumpB, 'bump queue rotated after out-of-reach stop')
    assert.equal(bumpA.def, 1)
  })

  it('keeps the stall budget when retaking a hole after a stolen tick', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    flat(bot, ctx, null, null); await settle() // scan
    const f = ctx.flat
    // Out of eye reach: the retake re-paths (the in-reach retake chains
    // from the stand instead — pinned below).
    bot.entity.position = pos(20, 64, 0)
    flat(bot, ctx, null, null); await settle() // issue
    const h = f.holes[0]
    h.stalls = 4
    h.lastPos = { x: 9, y: 64, z: 9 }
    ctx.lastGoalKey = 'fight:1' // a fight tick stole the body
    const goalsBefore = bot.calls.goals.length
    flat(bot, ctx, null, null); await settle() // re-issue, keep budget
    assert.equal(bot.calls.goals.length, goalsBefore + 1, 'goal re-issued')
    assert.equal(h.stalls, 4, 'stalls preserved')
    assert.deepEqual(h.lastPos, { x: 9, y: 64, z: 9 }, 'lastPos preserved')
    assert.equal(f.issuedKey, 'flat:1,63,0')
    assert.equal(f.holes.length, 1, 'no same-tick place after a re-issue (body-2)')
  })

  it('v8bq: retaking a hole in reach places from the stand without a new goal', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(4, 63, 0, 'air')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }] })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    bot.entity.position = pos(3, 64, 0) // both caps in eye reach
    flat(bot, ctx, null, null); await settle() // nearest cap first, no goal
    assert.equal(bot.calls.goals.length, 0, 'no path goal for the in-reach head')
    assert.deepEqual(ctx.flat.holes.map((h) => [h.x, h.z]), [[1, 0]], 'nearest hole chained')
    ctx.lastGoalKey = 'fight:1' // a fight tick stole the body
    const goalsBefore = bot.calls.goals.length
    flat(bot, ctx, null, null); await settle() // retake: chain, no re-path
    assert.equal(bot.calls.goals.length, goalsBefore, 'in-reach retake places from the stand')
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'dirt', 'second cap landed')
  })

  it('v8bq: chains an adjacent row from one stand without re-pathing', async () => {
    const world = makeWorld({})
    for (const x of [1, 2, 3]) world.set(x, 63, 0, 'air')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }] })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    bot.entity.position = pos(2, 64, 0) // stand inside the row
    for (let i = 0; i < 10 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null, 'episode ends')
    for (const x of [1, 2, 3]) assert.equal(world.blockAt({ x, y: 63, z: 0 }).name, 'dirt', `hole ${x} capped`)
    assert.equal(bot.calls.goals.length, 0, 'the whole row chained from one stand')
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 3 holes'), bot.chats.join('\n'))
  })

  it('gives up restocking after three stalled dirt walks', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }, { x: 21, y: 63, z: 0 }, { x: 22, y: 63, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    flat(bot, ctx, null, null); await settle() // fill: issue
    bot.entity.position = pos(3, 64, 0)
    flat(bot, ctx, null, null); await settle() // arrived, no item -> dig
    assert.equal(ctx.flat.phase, 'dig')
    bot._moving = true // dirt walks stall from here
    for (let i = 0; i < 120 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null)
    assert.ok(bot.chats.some((c) => c.includes('1 left (no fill blocks)')), bot.chats.join('\n'))
  })

  it('searches restock dirt from outside the square', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 2, y: 63, z: 0 }, { x: 20, y: 63, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    flat(bot, ctx, null, null); await settle() // fill: issue
    bot.entity.position = pos(3, 64, 0)
    flat(bot, ctx, null, null); await settle() // arrived -> dig
    flat(bot, ctx, null, null); await settle() // dig: pack round empty -> near
    flat(bot, ctx, null, null); await settle() // dig: find + issue
    assert.deepEqual([ctx.flat.dig.pos.x, ctx.flat.dig.pos.z], [20, 0], 'inside dirt filtered out')
    const pt = bot.calls.findBlocksOpts && bot.calls.findBlocksOpts.point
    assert.ok(pt && (Math.abs(pt.x) > 4 || Math.abs(pt.z) > 4), `search origin outside the square: ${pt && `${pt.x},${pt.z}`}`)
  })

  it('restock skips a below-feet dirt in a pit instead of deepening it (drq selftrap)', async () => {
    const world = makeWorld({})
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) world.set(x, 64, z, 'dirt')
    const bot = mockBot(world, { items: [], feet: pos(0, 64, 0) })
    const ctx = { lastGoalKey: 'flat-dig:0,63,0', flat: startEpisode(0, 0, 4, 74, 'P') }
    const f = ctx.flat
    f.phase = 'dig'
    f.ticks = 0
    // A stale selection from before the bot slid into the pit: the
    // dig-site check re-verifies at the dig moment (findDirt filtered
    // it, the bot moved since).
    f.dig = { pos: pos(0, 63, 0), phase: 'walk', skip: new Set(), streak: 0, ticks: 0, stalls: 0, lastPos: { x: 0, y: 64, z: 0 } }
    flat(bot, ctx, null, null); await settle()
    assert.deepEqual(bot.calls.digs, [], 'pit floor never dug')
    assert.equal(ctx.flat.dig.pos, null, 'target dropped')
    assert.equal(ctx.flat.dig.skip.size, 1, 'target skipped, restock searches on')
  })

  it('restock digs at least RESTOCK_MIN_EDGE_GAP past the edge', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 10, y: 63, z: 0 }, { x: 20, y: 63, z: 0 }], // gap 6 (near, rejected) vs gap 16
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    flat(bot, ctx, null, null); await settle() // fill: issue
    bot.entity.position = pos(3, 64, 0)
    flat(bot, ctx, null, null); await settle() // arrived -> dig
    flat(bot, ctx, null, null); await settle() // dig: pack round empty -> near
    flat(bot, ctx, null, null); await settle() // dig: find + issue
    assert.deepEqual([ctx.flat.dig.pos.x, ctx.flat.dig.pos.z], [20, 0], 'near-edge dirt filtered out')
    const pt = bot.calls.findBlocksOpts && bot.calls.findBlocksOpts.point
    const gap = Math.max(Math.abs(pt.x), Math.abs(pt.z)) - 4
    assert.ok(gap >= 16, `search origin in the dig zone: ${pt && `${pt.x},${pt.z}`}`)
  })

  it('restock digs surface dirt below the square level', async () => {
    // Live 2026-09-28: a square-relative floor (y >= level) starved restock
    // to zero — the square sat at 65 while the whole dig zone was 57-63.
    // The depth rule is local (surface-exposed), not square-relative.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(20, 63, 0, 'air') // expose the dirt below the square level
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 62, z: 0 }], // 1 below level 63, locally surfaced
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    flat(bot, ctx, null, null); await settle() // fill: issue
    bot.entity.position = pos(3, 64, 0)
    flat(bot, ctx, null, null); await settle() // arrived -> dig
    flat(bot, ctx, null, null); await settle() // dig: pack round empty -> near
    flat(bot, ctx, null, null); await settle() // dig: find + issue
    assert.equal(ctx.flat.phase, 'dig')
    assert.deepEqual([ctx.flat.dig.pos.x, ctx.flat.dig.pos.y, ctx.flat.dig.pos.z], [20, 62, 0], 'local-surface dirt accepted below the square level')
  })

  it('restock digs surface blocks only', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(20, 64, 0, 'stone') // buried: solid above
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }, { x: 22, y: 63, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    flat(bot, ctx, null, null); await settle() // fill: issue
    bot.entity.position = pos(3, 64, 0)
    flat(bot, ctx, null, null); await settle() // arrived -> dig
    flat(bot, ctx, null, null); await settle() // dig: pack round empty -> near
    flat(bot, ctx, null, null); await settle() // dig: find + issue
    assert.deepEqual([ctx.flat.dig.pos.x, ctx.flat.dig.pos.z], [22, 0], 'buried dirt filtered out')
  })

  it('restock prefers a bump over nearer flat dirt', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(30, 64, 0, 'dirt')
    world.set(30, 65, 0, 'dirt') // a bump top above level 63
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }, { x: 30, y: 65, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    flat(bot, ctx, null, null); await settle() // fill: issue
    bot.entity.position = pos(3, 64, 0)
    flat(bot, ctx, null, null); await settle() // arrived -> dig
    flat(bot, ctx, null, null); await settle() // dig: pack round empty -> near
    flat(bot, ctx, null, null); await settle() // dig: find + issue
    assert.deepEqual([ctx.flat.dig.pos.x, ctx.flat.dig.pos.y, ctx.flat.dig.pos.z], [30, 65, 0], 'bump top preferred')
  })

  it('restock skips dirt next to owner builds (interim gate)', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(19, 63, 0, 'oak_planks') // structure marker beside the tainted spot only
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }, { x: 22, y: 63, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan
    flat(bot, ctx, null, null); await settle() // fill: issue
    bot.entity.position = pos(3, 64, 0)
    flat(bot, ctx, null, null); await settle() // arrived -> dig
    flat(bot, ctx, null, null); await settle() // dig: pack round empty -> near
    flat(bot, ctx, null, null); await settle() // dig: find + issue
    assert.deepEqual([ctx.flat.dig.pos.x, ctx.flat.dig.pos.z], [22, 0], 'marker-adjacent dirt filtered out')
  })

  it('restock asks canBreak and skips denied blocks', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }, { x: 22, y: 63, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    const origCanBreak = util.canBreak
    util.canBreak = (b, block) => block.position.x !== 20
    try {
      flat(bot, ctx, null, null); await settle() // scan
      flat(bot, ctx, null, null); await settle() // fill: issue
      bot.entity.position = pos(3, 64, 0)
      flat(bot, ctx, null, null); await settle() // arrived -> dig
      flat(bot, ctx, null, null); await settle() // dig: pack round empty -> near
      flat(bot, ctx, null, null); await settle() // dig: find + issue
      assert.deepEqual([ctx.flat.dig.pos.x, ctx.flat.dig.pos.z], [22, 0], 'guard-denied dirt skipped')
      assert.ok(!cap.lines.some((l) => l.includes('flat protected:')), 'quiet while a candidate remains')
    } finally { if (origCanBreak === undefined) delete util.canBreak; else util.canBreak = origCanBreak }
  })

  it('restock logs one protected line when the guard denies everything', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }, { x: 22, y: 63, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    const origCanBreak = util.canBreak
    util.canBreak = () => false
    try {
      flat(bot, ctx, null, null); await settle() // scan
      flat(bot, ctx, null, null); await settle() // fill: issue
      bot.entity.position = pos(3, 64, 0)
      flat(bot, ctx, null, null); await settle() // arrived -> dig
      // xxmn: the empty near round widens instead of ending, then bring
      // finds no chest and the episode still ends honestly.
      for (let i = 0; i < 30 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
      assert.equal(ctx.flat, null)
      assert.ok(bot.chats.some((c) => c.includes('1 left (no fill blocks)')), bot.chats.join('\n'))
      const prot = cap.lines.filter((l) => l.includes('flat protected:'))
      assert.equal(prot.length, 2, `one honest line per search round (near, wide): ${cap.lines.join('\n')}`)
      for (const p of prot) assert.ok(p.includes('flat protected: dirt at 20 63 0'), p)
    } finally { if (origCanBreak === undefined) delete util.canBreak; else util.canBreak = origCanBreak }
  })

  it('restock fail-closes on truthy and throwing guards', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }, { x: 22, y: 63, z: 0 }],
    })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    const origCanBreak = util.canBreak
    util.canBreak = (b, block) => { if (block.position.x === 20) return 1; throw new Error('boom') }
    try {
      flat(bot, ctx, null, null); await settle() // scan
      flat(bot, ctx, null, null); await settle() // fill: issue
      bot.entity.position = pos(3, 64, 0)
      flat(bot, ctx, null, null); await settle() // arrived -> dig
      // xxmn: the empty near round widens instead of ending; the episode
      // still ends over the later rounds.
      for (let i = 0; i < 30 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
      assert.equal(ctx.flat, null)
      const prot = cap.lines.filter((l) => l.includes('flat protected:'))
      assert.equal(prot.length, 2, `one honest line per search round (near, wide): ${cap.lines.join('\n')}`)
      for (const p of prot) assert.ok(p.includes('flat protected: dirt at 20 63 0'), p)
    } finally { if (origCanBreak === undefined) delete util.canBreak; else util.canBreak = origCanBreak }
  })

  it('skips a hole whose support cell unloaded as floating', async () => {
    // Only the hole column goes dark; (2,62,0) stays loaded dirt under a
    // liquid (2,63,0), so a deleted below-unloaded branch would find a
    // support reference and place — the place count pins the branch, and
    // the liquid neighbour can never cap in from the side.
    let dark = false
    const world = makeWorld({ unloaded: (x, z) => dark && Math.abs(x - 1) <= 1 && Math.abs(z) <= 1 && !(x === 2 && z === 0) })
    world.set(1, 63, 0, 'air')
    world.set(1, 62, 0, 'air')
    world.set(2, 63, 0, 'water')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }] })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    flat(bot, ctx, null, null); await settle() // scan while loaded
    assert.equal(ctx.flat.holes.length, 1)
    dark = true // the chunk drops out from under the job
    for (let i = 0; i < 30 && ctx.flat; i++) {
      bot.entity.position = pos(3, 64, 0)
      flat(bot, ctx, null, null); await settle()
    }
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 0, 'no support into an unloaded cell')
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 floating')), bot.chats.join('\n'))
  })

  it('skips a hole whose support cell is occupied', async () => {
    // Center 2-deep with an unloaded ring (no side refs), player feet in
    // the support cell but clear of the cap.
    const world = makeWorld({ unloaded: (x, z) => Math.abs(x) <= 1 && Math.abs(z) <= 1 && !(x === 0 && z === 0) })
    world.set(0, 63, 0, 'air')
    world.set(0, 62, 0, 'air')
    const players = { Q: { username: 'Q', entity: { position: pos(0, 61.5, 0) } } }
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }], players })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    for (let i = 0; i < 30 && ctx.flat; i++) {
      const f = ctx.flat
      if (f.phase === 'fill' && f.holes.length > 0) bot.entity.position = pos(2, 64, 0)
      flat(bot, ctx, null, null); await settle()
    }
    assert.equal(ctx.flat, null)
    assert.equal(world.blockAt({ x: 0, y: 63, z: 0 }).name, 'air')
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 occupied')), bot.chats.join('\n'))
  })

  it('restockPoint searches from the dig zone past the gap', () => {
    const f = startEpisode(0, 0, 4, 74, 'P')
    const at = (p) => [p.x, p.y, p.z]
    assert.deepEqual(at(restockPoint(f, { x: 1, y: 64, z: 0 })), [20, 64, 0])
    assert.deepEqual(at(restockPoint(f, { x: 0, y: 64, z: -2 })), [0, 64, -20])
    assert.deepEqual(at(restockPoint(f, { x: 0, y: 64, z: 0 })), [0, 64, 20])
    assert.deepEqual(at(restockPoint(f, { x: 6, y: 64, z: 0 })), [20, 64, 0], 'just outside: pushed out to the dig zone')
    assert.deepEqual(at(restockPoint(f, { x: 30, y: 64, z: 0 })), [30, 64, 0], 'already in the dig zone: search from the bot')
  })

  it('surface guard vetoes breaks at/below level inside the square only', () => {
    const world = makeWorld({})
    const bot = mockBot(world, {})
    const mov = { exclusionAreasBreak: [] }
    bot.pathfinder.movements = mov
    const f = startEpisode(0, 0, 4, 74, 'P')
    f.level = 63
    const ctx = { lastGoalKey: 'flat:0,63,0', flat: f }
    guardFlatSurface(bot, ctx)
    assert.equal(mov.exclusionAreasBreak.length, 1)
    const fn = mov.exclusionAreasBreak[0]
    const veto = (x, y, z) => fn({ position: { x, y, z } })
    assert.equal(veto(0, 62, 0), 100, 'below level inside')
    assert.equal(veto(0, 63, 0), 100, 'at level inside')
    assert.equal(veto(0, 64, 0), 0, 'above level: pass through')
    assert.equal(veto(20, 62, 0), 0, 'outside the square')
    ctx.lastGoalKey = 'lead:1,2,3' // an errand owns the body: its search digs
    assert.equal(veto(0, 62, 0), 0, 'non-flat goal: guard off')
    ctx.lastGoalKey = 'flat-dig:9,9,9'
    assert.equal(veto(0, 62, 0), 100, 'restock walk: guard on')
    ctx.lastGoalKey = 'flat:0,63,0'
    f.parked = true
    assert.equal(veto(0, 62, 0), 0, 'parked: no live guard')
    f.parked = false
    ctx.flat = startEpisode(10, 10, 4, 74, 'P')
    assert.equal(veto(0, 62, 0), 0, 'replaced episode: stale guard no-ops')
    ctx.flat = null
    guardFlatSurface(bot, ctx)
    assert.equal(mov.exclusionAreasBreak.length, 0, 'finish detaches')
  })

  it('digs dirt outside the area when out of blocks, then resumes', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world, {
      items: [],
      registry: DIRT_REGISTRY,
      dirtSpots: [{ x: 20, y: 63, z: 0 }],
    })
    await drive(bot, ctx, 40)
    assert.equal(ctx.flat, null)
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'dirt', 'hole filled after restock')
    assert.equal(world.blockAt({ x: 20, y: 63, z: 0 }).name, 'air', 'dirt came from outside')
    for (const [ref] of bot.calls.places) {
      void ref
    }
    assert.ok(bot.calls.digs.length >= 1)
    assert.ok(bot.chats.some((c) => c === 'out of fill blocks, digging dirt'), bot.chats.join('\n'))
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 1 hole'), bot.chats.join('\n'))
  })

  it('x3y6.2: a restock dig counts a block', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world, { items: [], registry: DIRT_REGISTRY, dirtSpots: [{ x: 20, y: 63, z: 0 }] })
    const f = ctx.flat
    await drive(bot, ctx, 40)
    assert.equal(bot.calls.digs.length, 1)
    assert.equal(bot.calls.places.length, 1)
    assert.equal(f.blocks, 2)
  })

  it('reports no fill blocks when no dirt is around', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world, { items: [], registry: DIRT_REGISTRY, dirtSpots: [] })
    await drive(bot, ctx, 20)
    assert.equal(ctx.flat, null)
    assert.ok(bot.chats.some((c) => c.includes('1 left (no fill blocks)')), bot.chats.join('\n'))
  })

  it('skips a hole after three refused placements', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }], failPlace: true })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    await drive(bot, ctx, 20)
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 3)
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 refused')), bot.chats.join('\n'))
  })

  it('an 11-hole field chats exactly one progress line before done', async () => {
    // Revmux 01 core-1 through the tick path: the count trigger fires
    // once past 10 resolved cells, then the 120 s cadence holds.
    const world = makeWorld({})
    for (let x = -4; x <= 4; x++) world.set(x, 63, 0, 'air')
    world.set(-4, 63, 1, 'air')
    world.set(-3, 63, 1, 'air')
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 60)
    assert.equal(ctx.flat, null)
    const prog = bot.chats.filter((c) => /^flat \d+\/\d+ \(level/.test(c))
    assert.equal(prog.length, 1, bot.chats.join('\n'))
  })

  it('logs refused placements with coordinates to the console', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }], failPlace: true })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    await drive(bot, ctx, 20)
    assert.equal(ctx.flat, null)
    assert.ok(cap.lines.some((l) => l.includes('flat refused-place 1,63,0') && l.includes('err=refused')),
      cap.lines.join('\n'))
  })

  it('gives up through the backstop instead of looping forever', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    flat(bot, ctx, null, null) // scan
    await settle()
    assert.equal(ctx.flat.phase, 'fill')
    ctx.flat.ticks = 200
    ctx.flat.lastProgressTick = 0
    flat(bot, ctx, null, null)
    await settle()
    assert.equal(ctx.flat, null)
    assert.ok(bot.chats.some((c) => c.includes('left (stalled)')), bot.chats.join('\n'))
  })

  it('reports an already-flat area and unloaded columns', async () => {
    const world = makeWorld({ unloaded: (x, z) => x >= 3 && z >= 3 })
    const { bot, ctx } = started(world)
    await drive(bot, ctx, 5)
    assert.equal(ctx.flat, null)
    assert.ok(bot.chats.some((c) => c.includes('0 holes, 4 unloaded')), bot.chats.join('\n'))
    assert.ok(bot.chats.some((c) => c === 'flat done: filled 0 holes'), bot.chats.join('\n'))
  })
})

describe('flat verified stands (idkcraft-cm0)', () => {
  let cap
  beforeEach(() => { cap = capture() })
  afterEach(() => { cap.release() })

  async function drive(bot, ctx, n) {
    for (let i = 0; i < n && ctx.flat; i++) {
      const f = ctx.flat
      if (f.phase === 'fill' && f.holes.length > 0) {
        const h = f.holes[0]
        bot.entity.position = pos(h.x + 2, 64, h.z)
      } else if (f.phase === 'shave' && f.bumps.length > 0) {
        const h = f.bumps[0]
        bot.entity.position = pos(h.x + 2, h.y, h.z)
      }
      flat(bot, ctx, null, null)
      await settle()
    }
  }

  function started(world, botOpts = {}) {
    const bot = mockBot(world, { items: [{ name: 'dirt', count: 64 }], ...botOpts })
    const ctx = { lastGoalKey: '', flat: startEpisode(0, 0, 4, 74, 'P') }
    return { bot, ctx }
  }

  it('wall between eyes and face: no attempt, hole defers to unreachable', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.world.raycast = () => ({ position: { x: 2, y: 64, z: 0 } }) // a wall, not the ref
    await drive(bot, ctx, 15)
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 0, 'never attempts through a wall')
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 unreachable')), bot.chats.join('\n'))
  })

  it('far stand places via the visible pit-wall face, not the occluded floor', async () => {
    // Revmux-01 finding 0: below-first returns the pit floor, whose top
    // face a 2-3-block stand cannot see (the click ray clips the near
    // wall). The reference scan must fall through to the visible wall
    // face GoalPlaceBlock stopped for instead of def-looping.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air') // 1-deep hole: dirt floor + dirt walls
    const { bot, ctx } = started(world)
    bot.world.raycast = (origin, dir, range) => { // sampling ray through the mock world
      for (let t = 0.25; t <= range; t += 0.25) {
        const b = world.blockAt({ x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t })
        if (b && b.boundingBox !== 'empty') return { position: { x: b.position.x, y: b.position.y, z: b.position.z } }
      }
      return null
    }
    await drive(bot, ctx, 15) // drive parks 2 out, like a GoalPlaceBlock stand
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 1, 'places via the wall face')
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'dirt')
    assert.ok(bot.chats.some((c) => c.includes('filled 1 hole')), bot.chats.join('\n'))
  })

  it('out of eye reach: no attempt, hole defers to unreachable', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.entity.position = pos(12, 64, 12) // far: eyes ~15 from the face
    for (let i = 0; i < 15 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 0, 'never attempts out of reach')
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 unreachable')), bot.chats.join('\n'))
  })

  it('own column below the cap: steps out once, never attempts, skips occupied', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(1, 62, 0, 'air')
    world.set(1, 61, 0, 'air') // 3-deep: feet at 61 stand below the cap, in air
    const { bot, ctx } = started(world)
    bot.entity.position = pos(1.5, 61, 0.5)
    for (let i = 0; i < 5 && ctx.flat && ctx.flat.phase === 'scan'; i++) { flat(bot, ctx, null, null); await settle() }
    flat(bot, ctx, null, null)
    await settle()
    assert.ok(ctx.lastGoalKey.startsWith('flat-f2:'), `one step out first, got ${ctx.lastGoalKey}`)
    const g = bot.calls.goals[bot.calls.goals.length - 1]
    assert.equal(g.y, 64, 'step-out aims at the surface, not the pit floor (revmux-03)')
    for (let i = 0; i < 14 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 0, 'never caps from inside the pit')
    assert.ok(bot.chats.some((c) => c.includes('skipped 1: 1 occupied')), bot.chats.join('\n'))
  })

  it('mob in the cap cell waits out instead of attempting into it', async () => {
    // Cm0.1: a mob in the cap cell rejects the placement (rig: 0/6 into a
    // sheep) — the hole waits like for a player, then places once free.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.entities = {
      9: { id: 9, name: 'sheep', type: 'mob', position: pos(1.5, 63, 0.5) },
      11: { id: 11, name: 'oak_boat', type: 'other', position: pos(1.5, 63, 0.5) },
    }
    for (let i = 0; i < 3 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(bot.calls.places.length, 0, 'no attempt into the sheep')
    assert.ok(ctx.flat && ctx.flat.holes.length === 1, 'hole waits, not skips')
    delete bot.entities[9] // the sheep wanders off; the boat stays
    for (let i = 0; i < 2 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(bot.calls.places.length, 0, 'no attempt into the boat either')
    assert.ok(ctx.flat && ctx.flat.holes.length === 1, 'hole still waits on the boat')
    delete bot.entities[11] // the boat is broken, the cell is free
    await drive(bot, ctx, 15)
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 1, 'places once free')
    assert.ok(bot.chats.some((c) => c.includes('filled 1 hole')), bot.chats.join('\n'))
  })

  it('wide mob overhanging the cap from a neighbour cell waits out', async () => {
    // Hzw: covers() only tests the floored centre, but a horse (1.4 wide)
    // centred at x=2.2 overhangs cap (1,63,0) and the server refuses the
    // placement (rig: cow/spider overhang 0/6 each) — the hole must wait
    // like for a player, then place once the mob leaves.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.entities = {
      9: { id: 9, name: 'horse', type: 'mob', position: pos(2.2, 63, 0.5), width: 1.4 },
    }
    for (let i = 0; i < 3 && ctx.flat; i++) { flat(bot, ctx, null, null); await settle() }
    assert.equal(bot.calls.places.length, 0, 'no attempt into the overhanging horse')
    assert.ok(ctx.flat && ctx.flat.holes.length === 1, 'hole waits, not skips')
    delete bot.entities[9] // the horse wanders off
    await drive(bot, ctx, 15)
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 1, 'places once free')
    assert.ok(bot.chats.some((c) => c.includes('filled 1 hole')), bot.chats.join('\n'))
  })

  it('wide mob in a neighbour cell without overhang does not block', async () => {
    // Hzw negative control: the same horse fully clear of the cap
    // (|2.9-1.5| >= 0.5+0.7) must not hold the hole up.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.entities = {
      9: { id: 9, name: 'horse', type: 'mob', position: pos(2.9, 63, 0.5), width: 1.4 },
    }
    await drive(bot, ctx, 15)
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 1, 'places next to a clear horse')
    assert.ok(bot.chats.some((c) => c.includes('filled 1 hole')), bot.chats.join('\n'))
  })

  it('stray drop in the cap cell does not block placement', async () => {
    // Cm0.1: drops and projectiles never collide (rig: 5/5 placed) — only
    // mobs wait out.
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.entities = {
      9: { id: 9, name: 'item', type: 'other', position: pos(1.5, 63, 0.5) },
      10: { id: 10, name: 'arrow', type: 'projectile', position: pos(1.5, 63, 0.5) },
      11: { id: 11, name: 'experience_orb', type: 'other', position: pos(1.5, 63, 0.5) },
    }
    await drive(bot, ctx, 15)
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 1, 'places into a cell holding only drops')
    assert.ok(bot.chats.some((c) => c.includes('filled 1 hole')), bot.chats.join('\n'))
  })

  it('throwing raycast still attempts (lenient fallback)', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.world.raycast = () => { throw new Error('no ray in this client') }
    await drive(bot, ctx, 10)
    assert.equal(ctx.flat, null)
    assert.equal(bot.calls.places.length, 1, 'reach gate alone still places')
    assert.equal(world.blockAt({ x: 1, y: 63, z: 0 }).name, 'dirt')
  })

  it('rotates hole queue when stand verification fails with multiple candidate holes', async () => {
    const world = makeWorld({})
    world.set(1, 63, 0, 'air')
    world.set(2, 63, 0, 'air')
    const { bot, ctx } = started(world)
    bot.world.raycast = () => ({ position: { x: 99, y: 64, z: 99 } }) // wall blocks LOS to ref

    for (let i = 0; i < 10 && ctx.flat && ctx.flat.phase === 'scan'; i++) {
      flat(bot, ctx, null, null)
      await settle()
    }
    assert.equal(ctx.flat.phase, 'fill')
    const holeA = ctx.flat.holes[0]
    const holeB = ctx.flat.holes[1]
    assert.ok(holeA && holeB)

    // Tick 1: GoalPlaceBlock issued for holeA
    flat(bot, ctx, null, null)
    await settle()
    assert.equal(ctx.flat.holes[0], holeA)

    // Tick 2: bot standing (moving=false). ref found, but standVerified fails because raycast hit wall.
    // With rotate(f), holeA def increments and rotates to back; holeB is promoted to head!
    flat(bot, ctx, null, null)
    await settle()
    assert.equal(ctx.flat.holes[0], holeB, 'hole queue rotated after failed stand verification')
    assert.equal(holeA.def, 1)
  })
})
