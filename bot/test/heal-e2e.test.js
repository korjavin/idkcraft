'use strict'

// idkcraft-mhv0 epic closing (mhv0.5 adds the wide-basin interior top): blockUpdate -> scars ledger, basins.feed -> ledger,
// scars.due -> heal step -> buildCells bottom-up, surface-matching top, bounds.
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const EventEmitter = require('node:events')
const Vec3 = require('vec3')
const heal = require('../src/behaviours/heal')
const scars = require('../src/scars')
const basins = require('../src/basins')
const goal = require('../src/goal')

const k = (x, y, z) => `${x},${y},${z}`
function world() {
  const blocks = new Map()
  const name = (x, y, z) => blocks.get(k(x, y, z)) || (y < 63 ? 'stone' : y === 63 ? 'grass_block' : 'air')
  const mk = (x, y, z) => { const n = name(x, y, z); return { name: n, position: new Vec3(x, y, z), boundingBox: /air|torch/.test(n) ? 'empty' : 'block' } }
  const inv = { dirt: 30, cobblestone: 60 }
  const chats = []
  const bot = Object.assign(new EventEmitter(), {
    username: 'B', entity: { position: new Vec3(0.5, 64, 0.5) }, game: { dimension: 'overworld' }, players: {}, entities: {},
    blockAt: (p) => mk(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    chat: (m) => chats.push(m),
    inventory: { items: () => Object.entries(inv).filter(([, c]) => c > 0).map(([n, count]) => ({ name: n, count })) },
    buildCells: (_n, o, cells) => { for (const c of cells) if (inv[c.block] > 0) { inv[c.block]--; blocks.set(k(o.x + c.dx, o.y + c.dy, o.z + c.dz), c.block) } return Promise.resolve({ placed: cells.length, missing: 0 }) },
  })
  let t = 1e9
  // dig=true: one cell per second (not a burst); false: same ms (blast)
  const set = (x, y, z, n, dig = true) => { const old = mk(x, y, z); blocks.set(k(x, y, z), n); if (dig) t += 1000; scars.onBlockUpdate(bot, ctx, old, mk(x, y, z), t) }
  const ctx = { stepGen: 1 }
  scars.install(bot, ctx)
  return { bot, ctx, blocks, set, mk, chats, inv, name }
}
beforeEach(() => heal._reset())
const age = (ctx) => ctx.scars.forEach((e) => { e.t -= 10 * 60 * 1000 })
const { isFinished, failReason } = require('../src/step')
const run = async (w) => { for (let i = 0; i < 12 && !isFinished(w.ctx.stepStatus); i++) { heal(w.bot, w.ctx); await new Promise((r) => setImmediate(r)) } }

test('heal is on the goal menu after tidy, before explore', () => {
  const o = goal.STEP_ORDER
  assert.ok(o.indexOf('heal') > o.indexOf('tidy') && o.indexOf('heal') < o.indexOf('explore'))
})

test('own dug pit + creeper crater are ledgered, then filled bottom-up, grass top = dirt', async () => {
  const w = world()
  // own pit 2x2 depth 2 at x 2..3, dug top-down next to the body
  for (const y of [63, 62]) for (const x of [2, 3]) for (const z of [0, 1]) w.set(x, y, z, 'air')
  assert.equal(w.ctx.scars.filter((e) => e.cause === 'dig').length, 8)
  // crater far from the body (beyond dig reach) -> blast, 3 layers
  const crater = []
  for (const y of [63, 62, 61]) for (let x = 20; x < 22; x++) for (let z = 20; z < 22; z++) { w.set(x, y, z, 'air', false); crater.push([x, y, z]) }
  assert.equal(w.ctx.scars.filter((e) => e.cause === 'blast').length, 12)
  age(w.ctx); w.bot.entity.position = new Vec3(10.5, 64, 10.5)
  assert.equal(heal.healFeasible({ time: 'night' }, w.bot, w.ctx), false)
  assert.equal(heal.healFeasible({ time: 'day' }, w.bot, w.ctx), true)
  await run(w)
  assert.ok(isFinished(w.ctx.stepStatus) && !failReason(w.ctx.stepStatus))
  assert.equal(w.ctx.scars.length, 0)
  for (const [x, y, z] of [[2, 62, 0], [3, 62, 1], [20, 61, 20], [21, 62, 21]]) assert.equal(w.name(x, y, z), 'cobblestone')
  for (const [x, y, z] of [[2, 63, 0], [3, 63, 1], [20, 63, 20], [21, 63, 21]]) assert.equal(w.name(x, y, z), 'dirt')
})

test('old pit (no ledger) found by basins.feed lands in the ledger as basin and heals', async () => {
  const w = world()
  w.bot.entity.position = new Vec3(0.5, 64, 0.5)
  for (const y of [63, 62, 61]) for (let x = 30; x < 33; x++) for (let z = 30; z < 33; z++) w.blocks.set(k(x, y, z), 'air')
  w.ctx.home = { site: { x: 0, y: 63, z: 0 } }
  for (let i = 0; i < 400 && !(w.ctx.scars || []).length; i++) basins.feed(w.bot, w.ctx, Date.now(), Infinity)
  assert.equal(w.ctx.scars.length, 27)
  assert.ok(w.ctx.scars.every((e) => e.cause === 'basin'))
  age(w.ctx)
  assert.equal(heal.healFeasible({ time: 'day' }, w.bot, w.ctx), true)
  await run(w)
  assert.equal(w.ctx.scars.length, 0)
  assert.equal(w.name(30, 63, 30), 'dirt') // edge column sees the grass rim
  assert.equal(w.name(31, 63, 31), 'dirt', 'interior top cell of a basin must match the surface (rim)')
  assert.equal(w.name(31, 61, 31), 'cobblestone')
})

test('a grass dig next to distant gravel still heals with dirt (rim search is basin-only)', async () => {
  const w = world()
  w.set(2, 63, 0, 'air')
  for (const [x, z] of [[1, -1], [1, 0], [1, 1], [2, -1], [2, 1], [3, -1], [3, 0], [3, 1]]) w.blocks.set(k(x, 63, z), 'air')
  w.blocks.set(k(4, 63, 0), 'gravel')
  w.ctx.scars = w.ctx.scars.filter((e) => e.y === 63 && e.x === 2 && e.z === 0)
  age(w.ctx); w.bot.entity.position = new Vec3(10.5, 64, 10.5)
  await run(w)
  assert.equal(w.name(2, 63, 0), 'dirt')
})

test('v1 body with a due scar is infeasible', () => {
  const w = world()
  for (const y of [63, 62]) w.set(2, y, 0, 'air')
  age(w.ctx); w.bot.entity.position = new Vec3(15.5, 64, 15.5)
  assert.equal(heal.healFeasible({ time: 'day' }, w.bot, w.ctx), true)
  delete w.bot.buildCells
  assert.equal(heal.healFeasible({ time: 'day' }, w.bot, w.ctx), false)
})

test('never touches player blocks', async () => {
  const w = world()
  for (const y of [63, 62]) for (const x of [2, 3]) w.set(x, y, 0, 'air')
  age(w.ctx); w.bot.entity.position = new Vec3(15.5, 64, 15.5)
  w.blocks.set(k(2, 63, 0), 'oak_planks') // a player built into the hole
  await run(w)
  assert.equal(w.name(2, 63, 0), 'oak_planks')
})
