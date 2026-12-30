'use strict'

// idkcraft-mhv0.2: heal step fills due scar-ledger cells via bot.buildCells.
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { isFinished, failReason } = require('../src/step')
const Vec3 = require('vec3')
const heal = require('../src/behaviours/heal')

const OLD = -10 * 60 * 1000 // ledgered long ago: due

function world({ pack = { dirt: 20, cobblestone: 40 } } = {}) {
  const blocks = new Map()
  const k = (x, y, z) => `${x},${y},${z}`
  const at = (p) => {
    const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
    const name = blocks.get(k(x, y, z)) || (y < 63 ? 'stone' : y === 63 ? 'grass_block' : 'air')
    return { name, position: new Vec3(x, y, z), boundingBox: /air|torch|water/.test(name) ? 'empty' : 'block' }
  }
  const inv = { ...pack }
  const chats = []
  const batches = []
  const bot = {
    username: 'HealBot',
    entity: { position: new Vec3(20.5, 64, 20.5) },
    game: { dimension: 'overworld' },
    players: {},
    entities: {},
    blockAt: at,
    chat: (m) => chats.push(m),
    inventory: { items: () => Object.entries(inv).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) },
    buildCells: (name, o, cells) => {
      batches.push(cells.map((c) => ({ y: o.y + c.dy, block: c.block })))
      for (const c of cells) {
        if (!(inv[c.block] > 0)) continue
        inv[c.block]--
        blocks.set(k(o.x + c.dx, o.y + c.dy, o.z + c.dz), c.block)
      }
      return Promise.resolve({ placed: cells.length, missing: 0 })
    },
  }
  // 3x3x2 pit at x,z 0..2, y 62..63, ledgered.
  const scars = []
  for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) for (const y of [62, 63]) {
    blocks.set(k(x, y, z), 'air')
    scars.push({ x, y, z, dim: 'overworld', name: y === 63 ? 'grass_block' : 'stone', cause: 'dig', t: Date.now() + OLD })
  }
  const ctx = { scars, stepGen: 1 }
  return { bot, ctx, blocks, inv, chats, batches, k }
}

const day = { time: 'day' }
const tick = async (w) => { heal(w.bot, w.ctx); await new Promise((r) => setImmediate(r)) }

beforeEach(() => heal._reset())

test('a ledgered 3x3x2 pit is filled bottom-up, top layer dirt, entries dropped, one chat, step done', async () => {
  const w = world()
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
  for (let i = 0; i < 5 && !isFinished(w.ctx.stepStatus); i++) await tick(w)
  assert.ok(isFinished(w.ctx.stepStatus) && !failReason(w.ctx.stepStatus))
  assert.equal(w.ctx.scars.length, 0)
  for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) {
    assert.equal(w.blocks.get(w.k(x, 62, z)), 'cobblestone')
    assert.equal(w.blocks.get(w.k(x, 63, z)), 'dirt')
  }
  const ys = w.batches[0].map((c) => c.y)
  assert.deepEqual(ys, [...ys].sort((a, b) => a - b))
  assert.deepEqual(w.chats, ['on my own: filling holes near the castle'])
  heal(w.bot, w.ctx) // further heal steps never chat again
  assert.equal(w.chats.length, 1)
})

test('no spare stock -> infeasible', () => {
  const w = world({ pack: { dirt: 8, cobblestone: 10 } }) // under the reserves
  assert.equal(heal.healWhy(day, w.bot, w.ctx), 'heal: no fill blocks')
})

test('v1 body and night are infeasible', () => {
  const w = world()
  assert.equal(heal.healFeasible({ time: 'night' }, w.bot, w.ctx), false)
  delete w.bot.buildCells
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), false)
})

test('castle order active -> infeasible', () => {
  const w = world()
  const explore = require('../src/behaviours/explore')
  const orig = explore.castleActive
  explore.castleActive = () => true
  try {
    assert.equal(heal.healWhy(day, w.bot, w.ctx), 'heal: castle comes first')
  } finally {
    explore.castleActive = orig
  }
})

test('cells turned into a chest, torch or water drop out, never filled', async () => {
  const w = world()
  w.blocks.set(w.k(0, 62, 0), 'torch')
  w.blocks.set(w.k(1, 62, 0), 'water')
  w.blocks.set(w.k(2, 62, 2), 'chest')
  await tick(w)
  const left = new Set(w.ctx.scars.map((e) => `${e.x},${e.y},${e.z}`))
  for (const c of ['0,62,0', '1,62,0', '2,62,2']) assert.equal(left.has(c), false)
  assert.equal(w.blocks.get(w.k(0, 62, 0)), 'torch')
  assert.equal(w.blocks.get(w.k(2, 62, 2)), 'chest')
  // the chest is a structure marker: its neighbours drop out too, unfilled
  assert.equal(w.blocks.get(w.k(1, 63, 1)), 'air')
})

test('top cells wait when no dirt; lower cells still filled', async () => {
  const w = world({ pack: { cobblestone: 40 } })
  for (let i = 0; i < 5 && !isFinished(w.ctx.stepStatus); i++) await tick(w)
  assert.ok(isFinished(w.ctx.stepStatus) && !failReason(w.ctx.stepStatus))
  assert.equal(w.blocks.get(w.k(1, 62, 1)), 'cobblestone')
  assert.equal(w.blocks.get(w.k(1, 63, 1)), 'air')
  assert.equal(w.ctx.scars.length, 9)
  assert.ok(w.ctx.scars.every((e) => e.y === 63))
})

test('a batch never exceeds the remaining budget; a blocked group yields to the next', async () => {
  const w = world()
  w.ctx.heal = { gen: 1, t0: Date.now(), placed: heal.MAX_PLACED - 5, why: null, ended: false }
  await tick(w)
  assert.equal(w.batches[0].length, 5)
  const v = world()
  v.ctx.scars.push({ x: 30, y: 63, z: 30, dim: 'overworld', name: 'grass_block', cause: 'dig', t: Date.now() + OLD })
  v.blocks.set(v.k(30, 63, 30), 'air')
  v.bot.entity.position = new Vec3(1.5, 64, 7.5) // pit nearest
  v.bot.players.P = { username: 'P', entity: { position: new Vec3(1.5, 62, 1.5) } } // stands in the pit
  for (const y of [62, 63]) for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) v.blocks.set(v.k(x, y, z), 'air')
  v.ctx.scars = v.ctx.scars.filter((e) => e.y === 63 || e.x === 30) // pit top layer has no floor now
  await tick(v)
  assert.equal(v.blocks.get(v.k(30, 63, 30)), 'dirt')
})

test('the placement budget ends the step', async () => {
  const w = world()
  w.ctx.heal = { gen: 1, t0: Date.now(), placed: heal.MAX_PLACED, why: null, ended: false }
  await tick(w)
  assert.ok(isFinished(w.ctx.stepStatus) && !failReason(w.ctx.stepStatus))
  assert.equal(w.batches.length, 0)
})

test('escape repairs put cobble back under cover and till the replaced farm soil after restart', async () => {
  const w = world({ pack: { cobblestone: 64, dirt: 32, wooden_hoe: 1 } })
  w.ctx.step = 'heal'
  const scars = require('../src/scars')
  w.ctx.scars = []
  for (const [x, name] of [[4, 'farmland'], [5, 'cobblestone']]) {
    const p = { x, y: 63, z: 0 }
    w.blocks.set(w.k(x, 63, 0), 'air')
    w.blocks.set(w.k(x, 66, 0), 'stone')
    scars.add(w.ctx, p, name, 'overworld', 'escape', Date.now() + OLD)
  }
  w.blocks.set(w.k(5, 63, 0), 'water')
  scars.onBlockUpdate(w.bot, w.ctx, null, w.bot.blockAt(new Vec3(5, 63, 0)))
  w.ctx.scars = scars.entriesOf(w.ctx.scars)
  assert.equal(w.ctx.scars.length, 2)
  await tick(w)
  assert.equal(w.blocks.get(w.k(5, 63, 0)), 'cobblestone')
  assert.equal(w.blocks.get(w.k(4, 63, 0)), 'dirt')
  const p = new Vec3(4, 63, 0)
  scars.onBlockUpdate(w.bot, w.ctx, null, w.bot.blockAt(p))
  assert.equal(w.ctx.scars.length, 1)
  w.inv.dirt = w.inv.cobblestone = 0
  assert.ok(heal.healFeasible(day, w.bot, w.ctx))
  w.bot.entity.position = new Vec3(4.5, 64, 2)
  w.bot.equip = async item => assert.equal(item.name, 'wooden_hoe')
  w.bot.activateBlock = async b => w.blocks.set(w.k(b.position.x, b.position.y, b.position.z), 'farmland')
  await tick(w)
  assert.equal(w.blocks.get(w.k(4, 63, 0)), 'farmland')
  assert.deepEqual(w.ctx.scars, [])
})

test('escape repairs restore a saved tile exactly even with dirt on hand', async () => {
  const w = world({ pack: { dirt: 32, deepslate_tiles: 1 } })
  w.ctx.step = 'heal'
  w.blocks.set(w.k(4, 63, 0), 'air')
  const scars = require('../src/scars')
  scars.add(w.ctx, { x: 4, y: 63, z: 0 }, 'deepslate_tiles', 'overworld', 'escape', Date.now() + OLD)
  w.ctx.scars = scars.entriesOf(w.ctx.scars)
  await tick(w)
  assert.equal(w.blocks.get(w.k(4, 63, 0)), 'deepslate_tiles')
})

test('tower cleanup defers cave trips and keeps the exact escape repair for later', async () => {
  const w = world()
  w.ctx.castle = { site: { x: -36, y: 65, z: -12 }, fleetProject: 20, phase: 'complete', blueprintVersion: 92004, upkeepOwed: true }
  const scar = { x: 18, y: 51, z: 37, name: 'stone', cause: 'escape', t: Date.now() + OLD }
  w.blocks.set('18,51,37', 'air')
  w.ctx.scars = [scar]
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), false)
  await tick(w)
  assert.deepEqual(w.batches, [])
  assert.deepEqual(w.ctx.scars, [scar])
  w.ctx.healHoldUntil = 0
  w.ctx.castle.upkeepOwed = false
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
})

test('tower cleanup allows surface pits but does not resume heal from deep underground', () => {
  const w = world()
  w.ctx.castle = { site: { x: -36, y: 65, z: -12 }, fleetProject: 20, phase: 'complete', blueprintVersion: 92004, upkeepOwed: true }
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
  w.bot.entity.position.y = 48
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), false)
})

test('tower surface repair does not fetch from a deep chest or continue a descent', async () => {
  const w = world({ pack: {} })
  w.ctx.castle = { site: { x: -36, y: 65, z: -12 }, fleetProject: 20, phase: 'complete', blueprintVersion: 92004, upkeepOwed: true }
  const c = { x: 18, y: 31, z: 37, at: Date.now(), contents: { dirt: 20 } }
  w.ctx.chests = [c]
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), false)
  c.y = 64
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
  w.ctx.heal = { gen: 1, placed: 0, t0: Date.now(), src: { kind: 'chest', c, names: ['dirt'] } }
  w.bot.entity.position.y = 51
  await tick(w)
  assert.equal(w.ctx.heal.src, null)
})

test('assigned residence defers autonomous cave repairs after tower handback', async () => {
  const w = world()
  w.ctx.castle = { site: { x: 23, y: 65, z: 6 }, fleetProject: 21, phase: 'complete' }
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
  const scar = { x: 10, y: 31, z: 26, name: 'stone', cause: 'escape', t: Date.now() + OLD }
  w.blocks.set('10,31,26', 'air')
  w.ctx.scars = [scar]
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), false)
  await tick(w)
  assert.deepEqual(w.batches, [])
  assert.deepEqual(w.ctx.scars, [scar])
  w.ctx.healHoldUntil = 0
  w.ctx.llmOrder = { explicit: true, steps: [{ step: 'heal' }], i: 0 }
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
})

test('residence heal approaches a deep pit from a solid rim and preserves the scar without one', async () => {
  for (const safe of [false, true]) {
    const w = world()
    w.ctx.castle = { site: { x: 23, y: 65, z: 6 }, fleetProject: 21, phase: 'complete' }
    w.bot.entity.position = new Vec3(23, 65, 6)
    const scar = { x: 45, y: 62, z: 9, name: 'cobblestone', cause: 'escape', t: Date.now() + OLD }
    w.ctx.scars = [scar]
    for (const y of [62, 63]) w.blocks.set(w.k(45, y, 9), 'air')
    w.blocks.set(w.k(44, 64, 9), 'cobblestone')
    if (!safe) w.blocks.set(w.k(44, 66, 9), 'stone')
    const at = w.bot.blockAt
    w.bot.blockAt = p => ({ ...at(p), shapes: [[0, 0, 0, 1, 1, 1]] })
    w.bot.pathfinder = { setGoal(g) { this.goal = g } }
    await tick(w)
    const g = w.bot.pathfinder.goal
    if (safe) {
      assert.deepEqual([g.x, g.y, g.z], [44, 65, 9])
      w.blocks.set(w.k(44, 66, 9), 'stone')
      w.blocks.set(w.k(46, 64, 9), 'grass_block')
      await tick(w)
      assert.equal(w.bot.pathfinder.goal.x, 46)
    } else assert.ok(!g)
    assert.deepEqual(w.ctx.scars, [scar])
  }
})

test('residence heal keeps high lighthouse repairs for a higher approach or explicit order', async () => {
  const w = world()
  w.ctx.castle = { site: { x: 23, y: 65, z: 6 }, fleetProject: 21, phase: 'complete' }
  const scar = { ...w.ctx.scars[0], x: -29, y: 85, z: -1, name: 'dirt' }
  w.ctx.scars = [scar]
  w.blocks.set('-29,84,-1', 'dirt')
  w.bot.entity.position = new Vec3(-20, 65, -1)
  w.bot.pathfinder = { setGoal(g) { this.goal = g } }
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), false)
  await tick(w)
  assert.ok(!w.bot.pathfinder.goal)
  assert.deepEqual(w.ctx.scars, [scar])
  w.ctx.healHoldUntil = 0
  w.bot.entity.position.y = 84
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
  w.bot.entity.position.y = 65
  w.ctx.llmOrder = { explicit: true, steps: [{ step: 'heal' }], i: 0 }
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), true)
})

function sideHole() {
  const w = world()
  w.ctx.step = 'heal'
  w.ctx.castle = { site: { x: 8, y: 65, z: -12 }, fleetProject: 21, phase: 'complete' }
  const e = { x: 41, y: 64, z: 20, name: 'diorite', cause: 'blast', t: Date.now() + OLD }
  w.ctx.scars = [e]
  w.bot.entity.position = new Vec3(23, 65, 6)
  w.bot.pathfinder = { setGoal(g) { this.goal = g } }
  for (const y of [62, 63, 64]) w.blocks.set(w.k(41, y, 20), 'air')
  for (const [x, z] of [[40, 20], [42, 20], [41, 19], [41, 21]]) w.blocks.set(w.k(x, 64, z), 'grass_block')
  const read = w.bot.blockAt
  w.bot.blockAt = p => {
    const b = read(p)
    if (b.boundingBox === 'block') b.shapes = [[0, 0, 0, 1, 1, 1]]
    return b
  }
  return w
}

test('heal approaches a logged blast scar and restores just the surface against the rim', async () => {
  const w = sideHole()
  await tick(w)
  assert.equal(w.ctx.heal.approach, '41,64,20')
  w.bot.entity.position = new Vec3(40.5, 65, 20.5)
  await tick(w)
  assert.equal(w.blocks.get('41,64,20'), 'dirt')
  assert.equal(w.blocks.get('41,63,20'), 'air')
  assert.equal(w.ctx.scars.length, 0)
})

test('heal checks the side face, dry shaft, occupants and falling blocks again on arrival', async () => {
  for (const reason of ['missing', 'water', 'unloaded', 'sheep', 'gravel', 'carpet']) {
    const w = sideHole()
    await tick(w)
    w.bot.entity.position = new Vec3(40.5, 65, 20.5)
    if (reason === 'water') w.blocks.set('41,62,20', 'water')
    if (reason === 'sheep') w.bot.entities.sheep = { name: 'sheep', position: new Vec3(41.5, 62, 20.5) }
    if (reason === 'carpet') w.blocks.set('41,65,20', 'blue_carpet')
    if (reason === 'unloaded') {
      const read = w.bot.blockAt
      w.bot.blockAt = p => p.equals(new Vec3(41, 62, 20)) ? null : read(p)
    }
    if (reason === 'missing' || reason === 'gravel') {
      w.inv.gravel = 12
      for (const [x, z] of [[40, 20], [42, 20], [41, 19], [41, 21]]) {
        if (reason === 'gravel' && x === 40) continue
        w.blocks.set(w.k(x, 64, z), reason === 'missing' ? 'air' : 'gravel')
      }
    }
    await tick(w)
    assert.deepEqual(w.batches, [], reason)
    assert.equal(w.blocks.get('41,64,20'), 'air', reason)
  }
})

test('a remote lower scar without a safe approach does not block a nearby repair', async () => {
  const w = sideHole()
  await tick(w)
  w.bot.entity.position = new Vec3(40.5, 65, 20.5)
  const far = { x: 48, y: 62, z: 20, name: 'stone', cause: 'blast', t: Date.now() + OLD }
  w.blocks.set('48,62,20', 'air')
  w.ctx.scars.push(far)
  await tick(w)
  assert.equal(w.blocks.get('41,64,20'), 'dirt')
  assert.deepEqual(w.ctx.scars, [far])
})

test('tilling waits when the cell above the soil unloads before or during equip', async () => {
  const w = world({ pack: { wooden_hoe: 1 } })
  w.ctx.step = 'heal'
  const scar = { x: 4, y: 63, z: 0, name: 'farmland', cause: 'escape', t: Date.now() + OLD }
  w.ctx.scars = [scar]
  const read = w.bot.blockAt
  let loaded = false, calls = 0
  w.bot.blockAt = p => !loaded && p.equals(new Vec3(4, 64, 0)) ? null : read(p)
  assert.equal(heal.healFeasible(day, w.bot, w.ctx), false)
  loaded = true
  assert.ok(heal.healFeasible(day, w.bot, w.ctx))
  w.bot.equip = async () => { loaded = false }
  w.bot.activateBlock = async () => { calls++ }
  await tick(w)
  assert.equal(calls, 0)
  assert.deepEqual(w.ctx.scars, [scar])
})

test('heal releases repeated stationary approaches after a chest draw without losing the repair', async () => {
  const w = sideHole()
  await tick(w)
  w.ctx.heal.chests = 1
  for (let i = 0; i < 5; i++) {
    w.bot.pathfinder.goal = null
    await tick(w)
  }
  assert.ok(w.ctx.healHoldUntil > Date.now())
  assert.equal(w.ctx.heal.ended, true)
  assert.equal(w.ctx.scars.length, 1)
  assert.equal(w.blocks.get('41,64,20'), 'air')
})

test('heal keeps a valid approach when two distant repairs trade distance rank', async () => {
  const w = sideHole()
  w.ctx.scars.push({ ...w.ctx.scars[0], x: 5 })
  for (const y of [62, 63, 64]) w.blocks.set(w.k(5, y, 20), 'air')
  w.blocks.set(w.k(6, 64, 20), 'grass_block')
  w.bot.entity.position.x = 24
  await tick(w)
  assert.equal(w.ctx.heal.approach, '41,64,20')
  w.bot.entity.position.x = 23
  await tick(w)
  assert.equal(w.ctx.heal.approach, '41,64,20')
  w.blocks.set(w.k(41, 64, 20), 'stone')
  await tick(w)
  assert.equal(w.ctx.heal.approach, '5,64,20')
})
