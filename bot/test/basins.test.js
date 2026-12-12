'use strict'

// idkcraft-mhv0.3: basin detector on synthetic height fields.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const basins = require('../src/basins')

const BOX = { x0: -15, x1: 15, z0: -15, z1: 15, yTop: 90, yBot: 40 }

// height(x,z) -> top grass y; extra: Map "x,y,z" -> name overrides.
function world(height = () => 64, extra = new Map(), unloaded = () => false) {
  return (x, y, z) => {
    if (unloaded(x, z)) return null
    const o = extra.get(`${x},${y},${z}`)
    if (o) return o
    const g = height(x, z)
    return y > g ? 'air' : y === g ? 'grass_block' : 'dirt'
  }
}
const pit = (r, d) => (x, z) => (Math.abs(x) <= r && Math.abs(z) <= r ? 64 - d : 64)
const find = (read, box = BOX) => basins.basins(read, box)
const why = (read, box = BOX) => basins.analyse(read, box).filter((b) => b.why !== 'shallow').map((b) => b.why)

test('3x3x3 pit in a plain is a scar, filled flush', () => {
  const r = find(world(pit(1, 3)))
  assert.equal(r.length, 1)
  assert.equal(r[0].area, 9)
  assert.equal(r[0].depth, 3)
  assert.equal(r[0].cells.length, 27)
  assert.equal(Math.max(...r[0].cells.map((c) => c.y)), 64)
})

test('crater bowl with a 1-deep fringe is one scar incl. the fringe', () => {
  const h = (x, z) => { const d = Math.hypot(x, z); return d <= 2 ? 61 : d <= 3 ? 62 : d <= 4 ? 63 : 64 }
  const r = find(world(h))
  assert.equal(r.length, 1)
  assert.equal(r[0].depth, 3)
  assert.ok(r[0].cells.some((c) => c.y === 64 && Math.round(Math.hypot(c.x, c.z)) === 4))
})

test('natural relief is never a basin', () => {
  assert.equal(find(world((x, z) => (x > 0 && Math.abs(z) <= 1 ? 61 : 64))).length, 0, 'hillside notch open on one side')
  assert.equal(find(world((x) => (Math.abs(x) <= 1 ? 50 : 64))).length, 0, 'ravine crossing the box')
  assert.equal(find(world(pit(2, 1))).length, 0, '1-deep dip')
  assert.equal(find(world((x, z) => 64 + x)).length, 0, 'plain slope')
})

test('a pond, a deep cave mouth and a too-wide hole are skipped', () => {
  const water = new Map()
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = 62; y <= 64; y++) water.set(`${x},${y},${z}`, 'water')
  assert.equal(find(world(pit(1, 3), water)).length, 0, 'a full pond is flush')
  for (const k of [...water.keys()]) if (!k.includes(',62,')) water.delete(k)
  assert.deepEqual(why(world(pit(1, 3), water)), ['liquid'], 'a part-filled pit')
  assert.deepEqual(why(world(pit(1, 12))), ['deep'])
  assert.deepEqual(why(world(pit(5, 3))), ['wide'])
})

test('built blocks in or near the pit skip it', () => {
  for (const [k, name] of [['0,62,0', 'chest'], ['1,62,1', 'torch'], ['3,65,0', 'oak_planks']]) {
    assert.deepEqual(why(world(pit(1, 3), new Map([[k, name]]))), ['built'], name)
  }
  // walled courtyard lower than outside: cobblestone walls ring a sunken yard
  const walls = new Map()
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) if (Math.max(Math.abs(x), Math.abs(z)) === 3) walls.set(`${x},64,${z}`, 'cobblestone')
  assert.deepEqual(why(world(pit(2, 2), walls)), ['built'])
})

test('a pit on a slope fills only to the lower rim', () => {
  const h = (x, z) => (Math.abs(x) <= 1 && Math.abs(z) <= 1 ? 60 : 64 + (x > 1 ? 2 : 0))
  const r = find(world(h))
  assert.equal(r.length, 1)
  assert.equal(Math.max(...r[0].cells.map((c) => c.y)), 64)
})

test('unloaded column next to a pit skips it', () => {
  assert.deepEqual(why(world(pit(1, 3), new Map(), (x, z) => x === 3 && z === 0)), ['unloaded'])
})

function bot(read) {
  return { game: { dimension: 'overworld' }, blockAt: (p) => { const n = read(p.x, p.y, p.z); return n == null ? null : { name: n } } }
}
// One full scan: the slices of a job, as the tick would run them.
function run(b, ctx, now) {
  basins.feed(b, ctx, now, Infinity)
  for (let i = 0; i < 10 && ctx._basins && ctx._basins.job; i++) basins.feed(b, ctx, now, Infinity)
}

test('loaded centre with an unloaded perimeter terminates and adds nothing', () => {
  const ctx = { home: { site: { x: 0, y: 64, z: 0 } } }
  const orig = console.log
  console.log = () => {}
  try { run(bot(world(pit(1, 3), new Map(), (x, z) => Math.max(Math.abs(x), Math.abs(z)) > 10)), ctx, 0) } finally { console.log = orig }
  assert.equal((ctx.scars || []).length, 0)
})

test('feeder: castle moat cells are skipped (plan)', () => {
  const ctx = { castle: { site: { x: 2, y: 64, z: 2 }, rot: 0 } }
  const logs = []
  const orig = console.log
  console.log = (s) => logs.push(s)
  try { run(bot(world(pit(1, 3))), ctx, 0) } finally { console.log = orig }
  assert.equal((ctx.scars || []).length, 0)
  assert.ok(logs.some((l) => /basin skip why=plan/.test(l)))
})

test('feeder: home pit enters the ledger once, cadence and unloaded respected', () => {
  const ctx = { home: { site: { x: 30, y: 64, z: 30 } } }
  const read = world((x, z) => (Math.abs(x - 40) <= 1 && Math.abs(z - 30) <= 1 ? 61 : 64))
  const orig = console.log
  console.log = () => {}
  try {
    run(bot(read), ctx, 0)
    assert.equal(ctx.scars.length, 27)
    assert.ok(ctx.scars.every((e) => e.cause === 'basin' && e.name === 'grass_block'))
    run(bot(read), ctx, 1000) // inside the 30-min window: no scan
    ctx._basins.last = {}
    run(bot(read), ctx, basins.EVERY_MS + 1) // rescan: no duplicates
    assert.equal(ctx.scars.length, 27)
    const dark = { home: ctx.home } // the same pit beside an unloaded strip
    run(bot((x, y, z) => (x === 42 ? null : read(x, y, z))), dark, 0)
    assert.equal((dark.scars || []).length, 0)
  } finally { console.log = orig }
})

test('feeder time-slices: an expired deadline yields after a few columns', () => {
  const ctx = { home: { site: { x: 0, y: 64, z: 0 } } }
  basins.feed(bot(world()), ctx, 0, -1)
  assert.ok(ctx._basins.job && ctx._basins.job.i > 0 && ctx._basins.job.i < 97 * 97)
})
