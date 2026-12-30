'use strict'

// idkcraft-qphv.1: the farm structure (barn, pen, field) laid by the house
// builder on a farm-kind home — blueprint shape, site, an end-to-end build
// on a flat fake world, the house state left alone, and the menu wiring.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const fp = require('../src/farm-blueprint')
const build = require('../src/behaviours/build')
const farmbuild = require('../src/behaviours/farmbuild')
const { BEHAVIOURS } = require('../src/behaviours')
const { MENU, STEP_ORDER, STEP_CRITERIA } = require('../src/goal')

function world() {
  const cells = new Map()
  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
  return {
    cells,
    set(x, y, z, n) { cells.set(key(x, y, z), n) },
    blockAt(p) {
      const k = key(p.x, p.y, p.z)
      const fy = Math.floor(p.y)
      const name = cells.has(k) ? cells.get(k) : (fy === 63 ? 'grass_block' : fy < 63 ? 'dirt' : 'air')
      return { name, boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block', position: new Vec3(Math.floor(p.x), fy, Math.floor(p.z)) }
    },
  }
}

function mockBot(w) {
  const items = ['oak_planks', 'oak_fence', 'oak_fence_gate', 'oak_door', 'chest', 'wooden_hoe', 'water_bucket'].map((name) => ({ name, count: 64 }))
  let look = null
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    world: { getBlock: () => null },
    inventory: { items: () => items },
    blockAt: (p) => w.blockAt(p),
    held: null,
    chats: [],
    chat: (m) => bot.chats.push(m),
    pathfinder: {
      isMoving: () => false,
      // Teleport next to the goal: the fake has no walking.
      setGoal: (g) => {
        const t = g && (g.pos || (typeof g.x === 'number' ? g : null))
        // a GoalBlock (h0lo.56 field stand) lands on its cell
        const off = g.constructor.name === 'GoalBlock' ? -0.5 : g.rangeSq === 1 ? 0.5 : 1
        if (t) bot.entity.position = new Vec3(t.x + 0.5, (typeof t.y === 'number' ? t.y : 64), (t.z || 0) - off)
      },
    },
    equip: async (it) => { bot.held = it.name },
    dig: async (b) => w.set(b.position.x, b.position.y, b.position.z, 'air'),
    placeBlock: async (ref, face) => w.set(ref.position.x + face.x, ref.position.y + face.y, ref.position.z + face.z, bot.held),
    activateBlock: async (b) => { if (bot.held.endsWith('_hoe') && (b.name === 'dirt' || b.name === 'grass_block')) w.set(b.position.x, b.position.y, b.position.z, 'farmland') },
    lookAt: async (p) => { look = p },
    activateItem: async () => { if (bot.held === 'water_bucket' && look) w.set(look.x, look.y, look.z, 'water') },
  }
  return bot
}

const tick = () => new Promise((r) => setImmediate(r))
const quiet = async (fn) => {
  const logs = []
  const orig = console.log
  console.log = (m) => { logs.push(String(m)) }
  try { await fn() } finally { console.log = orig }
  return logs
}

describe('farm blueprint (qphv.1)', () => {
  it('has a barn with door and chest, a fenced pen with one gate, and a 9x9 field around water', () => {
    const n = (k) => fp.PLAN.filter((c) => c.kind === k).length
    assert.equal(n('door'), 1)
    assert.equal(n('chest'), 1)
    assert.equal(n('gate'), 2) // pen + field
    assert.equal(n('fence'), 62) // two 9x9 rings minus their gates
    assert.equal(n('water'), 1)
    assert.equal(n('farmland'), 48)
    assert.equal(n('planks'), 21 * 2 + 42) // two wall rings + the roof
    const w = fp.PLAN.findIndex((c) => c.kind === 'water')
    assert.ok(w < fp.PLAN.findIndex((c) => c.kind === 'farmland'), 'water before farmland (hydration)')
  })

  it('hydrates every farmland cell and closes the field with a fence ring (prod bot2 183->109/199)', () => {
    const water = fp.PLAN.find((c) => c.kind === 'water')
    for (const c of fp.PLAN.filter((k) => k.kind === 'farmland')) {
      assert.ok(Math.max(Math.abs(c.dx - water.dx), Math.abs(c.dz - water.dz)) <= 4 && c.dy === water.dy, `${c.dx},${c.dz} dry`)
    }
    const ring = new Set(fp.PLAN.filter((c) => c.phase === 'field' && (c.kind === 'fence' || c.kind === 'gate') && c.dy === 0).map((c) => `${c.dx},${c.dz}`))
    for (let x = fp.FIELD.x0; x <= fp.FIELD.x1; x++) {
      for (let z = fp.FIELD.z0; z <= fp.FIELD.z1; z++) {
        const edge = x === fp.FIELD.x0 || x === fp.FIELD.x1 || z === fp.FIELD.z0 || z === fp.FIELD.z1
        assert.equal(ring.has(`${x},${z}`), edge, `${x},${z}`)
      }
    }
  })

  it('keeps a pit with runoff unfinished until it holds a source', () => {
    const w = world()
    const bot = mockBot(w)
    const fb = { kind: 'farm', site: { x: 0, y: 64, z: 0 } }
    const water = fp.PLAN.find((cell) => cell.kind === 'water')
    w.set(water.dx, 64 + water.dy, water.dz, 'water')
    const blockAt = bot.blockAt
    let level = '4'
    bot.blockAt = (p) => ({ ...blockAt(p), getProperties: () => ({ level }) })
    assert.equal(build.cellDone(bot, fb, water), false)
    level = '0'
    assert.equal(build.cellDone(bot, fb, water), true)
  })

  it('reports a reverted derived cell once: dry with no water in reach', () => {
    const w = world()
    const bot = mockBot(w)
    const fb = { kind: 'farm', site: { x: 0, y: 64, z: 0 } }
    const seen = new Set()
    w.set(19, 63, 1, 'farmland')
    assert.deepEqual(build.revertedCells(bot, fb, seen), [])
    w.set(19, 63, 1, 'dirt')
    const r = build.revertedCells(bot, fb, seen)
    assert.deepEqual(r.map((x) => `${x.key} ${x.from}->${x.to} why=${x.why}`), ['19,63,1 farmland->dirt why=dry'])
    assert.deepEqual(build.revertedCells(bot, fb, seen), [])
  })

  it('finds a flat site clear of the castle box', () => {
    const w = world()
    const bot = mockBot(w)
    const s = fp.siteFor(bot, { x: 0, y: 64, z: 0 }, [{ x0: -10, z0: -10, x1: 10, z1: 10 }])
    assert.ok(s)
    assert.equal(s.y, 64)
    assert.ok(s.x + fp.W - 1 < -13 || s.x > 13 || s.z + fp.D - 1 < -13 || s.z > 13)
  })

  it('widens a self-picked search past a stone shelf and keeps an exact owner spot', () => {
    const w = world()
    const blockAt = w.blockAt
    w.blockAt = (p) => {
      const b = blockAt(p)
      return b.position.y === 63 && b.position.x <= 55 ? { ...b, name: 'stone' } : b
    }
    const bot = mockBot(w)
    const around = { x: 0, y: 64, z: 0 }
    const r = fp.pickSite(bot, around)
    assert.ok(r.site, r.reason)
    assert.ok(r.site.x + fp.WATER.dx > 55, 'most field soil is past the stone shelf')

    const exact = fp.pickSite(bot, { ...around, exact: true })
    assert.deepEqual([exact.site.x, exact.site.y, exact.site.z], [-14, 64, -5])
    assert.ok(exact.site.prep.some((cell) => cell.kind === 'soil'), 'the ordered plot can still be prepared')
  })

  it('takes a field on sand with dirt soil cells under it', () => {
    const w = world()
    for (let x = -80; x <= 80; x++) for (let z = -80; z <= 80; z++) w.set(x, 63, z, 'sand')
    const s = fp.siteFor(mockBot(w), { x: 0, y: 64, z: 0 })
    assert.ok(s)
    assert.equal(s.prep.filter((c) => c.kind === 'soil' && c.dy === -1).length, 80) // the water pit is dug, not soiled
  })

  // qphv site prep: no flat strip anywhere — the cheapest graded site wins.
  function bumpy() {
    const w = world()
    for (let x = -80; x <= 80; x++) {
      for (let z = -80; z <= 80; z++) {
        const h = ((x * 7 + z * 13) % 5 + 5) % 5 // 0..4 relief: never 1-flat over 27x9
        for (let y = 64; y < 64 + h - 2; y++) w.set(x, y, z, 'stone')
        if (h < 2) for (let y = 63; y >= 64 + h - 2; y--) w.set(x, y, z, 'air')
        if (h !== 2) w.set(x, 64 + h - 3, z, 'grass_block')
      }
    }
    return w
  }

  it('picks the cheapest bumpy site with cut and fill prep cells before the barn', () => {
    const w = bumpy()
    const r = fp.pickSite(mockBot(w), { x: 0, y: 64, z: 0 }, [{ x0: -10, z0: -10, x1: 10, z1: 10 }])
    assert.ok(r.site, r.reason)
    assert.ok(r.tried > 100)
    const s = r.site
    assert.ok(s.cut > 0 && s.fill > 0 && s.cost === s.cut + s.fill)
    assert.ok(s.x + fp.W - 1 < -13 || s.x > 13 || s.z + fp.D - 1 < -13 || s.z > 13, 'clear of the castle')
    const plan = fp.planFor({ site: s })
    assert.equal(plan.length, s.prep.length + fp.PLAN.length)
    const kinds = new Set(s.prep.map((c) => c.kind))
    assert.ok(kinds.has('clear') && kinds.has('ground') && kinds.has('soil'))
    const lastCut = s.prep.map((c) => c.kind).lastIndexOf('clear')
    assert.ok(s.prep.findIndex((c) => c.kind !== 'clear') > lastCut, 'cuts before fills')
  })

  it('builds the farm on bumpy ground end to end', async () => {
    const w = bumpy()
    const bot = mockBot(w)
    bot.inventory.items().push({ name: 'dirt', count: 64 * 9 })
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, buildSkip: [], castle: null, farmBuild: { ordered: true } }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    try {
      for (let t = 0; t < 8000 && ctx.stepStatus === 'running'; t++) {
        farmbuild(bot, ctx)
        await tick()
      }
    } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'done', logs.slice(-5).join('\n'))
    assert.ok(logs.some((l) => /^farm site=-?\d+,\d+,-?\d+ cost=[1-9]\d* cut=\d+ fill=\d+ tried=\d+$/.test(l)), logs.find((l) => l.startsWith('farm site')))
    const s = ctx.farmBuild.site
    const at = (dx, dy, dz) => w.blockAt({ x: s.x + dx, y: s.y + dy, z: s.z + dz }).name
    for (let dx = fp.FIELD.x0 + 1; dx < fp.FIELD.x1; dx++) {
      for (let dz = fp.FIELD.z0 + 1; dz < fp.FIELD.z1; dz++) {
        if (dx !== fp.WATER.dx || dz !== fp.WATER.dz) assert.equal(at(dx, -1, dz), 'farmland', `${dx},${dz}`)
      }
    }
    assert.equal(at(fp.DOOR.dx, 0, fp.DOOR.dz), 'oak_door')
  })

  it('logs no-site with tried and the reason', () => {
    const w = world()
    const bot = mockBot(w)
    bot.blockAt = () => null // nothing loaded
    bot.pathfinder.setGoal = () => {}
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    try { for (let t = 0; t < 200 && ctx.stepStatus === 'running'; t++) farmbuild(bot, ctx) } finally { console.log = orig }
    assert.ok(/^farm no-site: walking to unloaded -?\d+,-?\d+ /.test(logs[0]), logs[0])
    assert.equal(ctx.stepStatus, 'failed:no-site')
    assert.ok(logs.some((l) => /^farm failed:no-site tried=\d+ best=none reason=unloaded unloaded=\d+ built=0 castle=0 lava=0 deep=0 skipped=3$/.test(l)), logs.join('\n'))
  })

  it('a failed walk tries other unloaded targets each episode, then cools down (prod bot5 stuck loop)', () => {
    const w = world()
    const bot = mockBot(w)
    bot.blockAt = () => null
    bot.pathfinder.setGoal = () => {}
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    const episode = () => {
      ctx.stepStatus = 'running'
      for (let t = 0; t < 200 && ctx.stepStatus === 'running'; t++) farmbuild(bot, ctx)
      return logs.splice(0).filter((l) => l.startsWith('farm no-site: walking'))
    }
    try {
      const a = episode()
      assert.equal(new Set(a).size, 3, a.join('\n'))
      assert.equal(ctx.stepStatus, 'failed:no-site')
      now += 60 * 1000
      assert.equal(episode().length, 0) // cooldown: fails at once, no walk
      now += 5 * 60 * 1000
      assert.equal(episode().length, 3) // after the cooldown it walks again, not once ever
    } finally { console.log = orig; Date.now = realNow }
  })

  it('walks toward the nearest unloaded candidate instead of failing', () => {
    const w = world()
    const bot = mockBot(w)
    const read = bot.blockAt
    bot.blockAt = (p) => (p.x > 20 ? read(p) : null) // only the far east is loaded... and too built to use
    w.blockAt = ((orig) => (p) => (p.y === 63 ? { ...orig(p), name: 'oak_planks' } : orig(p)))(w.blockAt)
    let goal = null
    bot.pathfinder.setGoal = (g) => { goal = g }
    const r = fp.pickSite(bot, bot.entity.position)
    assert.equal(r.site, null)
    assert.ok(r.why.unloaded > 0 && r.why.built > 0, JSON.stringify(r.why))
    assert.ok(r.walk)
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
    const orig = console.log
    console.log = () => {}
    try { farmbuild(bot, ctx) } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'running')
    assert.ok(goal && goal.x === r.walk.x && goal.z === r.walk.z)
  })

  it('an ordered spot (exact) sites the farm on the owner, not the cheapest spot (owner 2026-11-19)', () => {
    const w = world()
    const r = fp.pickSite(mockBot(w), { x: 100, y: 64, z: 40, exact: true })
    assert.ok(r.site, r.reason)
    assert.ok(Math.hypot(r.site.x + fp.W / 2 - 100, r.site.z + fp.D / 2 - 40) < 3, JSON.stringify(r.site))
  })

  it('prefers a far dry site over a near pond (owner: farm built over water)', () => {
    const w = world()
    const pond = (p) => p.x >= -20 && p.x <= 20 && p.z >= -20 && p.z <= 20
    w.blockAt = ((orig) => (p) => (p.y === 63 && pond(p) ? { ...orig(p), name: 'water', boundingBox: 'empty' } : orig(p)))(w.blockAt)
    const r = fp.pickSite(mockBot(w), { x: 0, y: 64, z: 0 })
    assert.ok(r.site, r.reason)
    let wet = 0
    for (let x = r.site.x; x < r.site.x + fp.W; x++) for (let z = r.site.z; z < r.site.z + fp.D; z++) if (pond({ x, z })) wet++
    assert.equal(wet, 0, JSON.stringify(r.site))
  })

  it('a dry site beats a nearer wet one; an owner spot stays exact (Codex fixture)', () => {
    const w = world()
    const inR = (x, z, ox, oz) => x >= ox && x < ox + fp.W && z >= oz && z < oz + fp.D
    for (let x = -60; x <= 60; x++) for (let z = -60; z <= 60; z++) if (!inR(x, z, -13, -4) && !inR(x, z, 17, -4)) w.set(x, 63, z, 'oak_planks')
    w.set(-13 + 3, 63, -4 + 3, 'water')
    for (let z = -4; z < -4 + fp.D; z++) { w.set(17, 64, z, 'dirt'); w.set(17, 65, z, 'dirt') }
    const r = fp.pickSite(mockBot(w), { x: 0, y: 64, z: 0 })
    assert.ok(r.site, r.reason)
    assert.deepEqual([r.site.x, r.site.z], [17, -4])
    const e = fp.pickSite(mockBot(w), { x: -13 + fp.W / 2, y: 64, z: -4 + fp.D / 2, exact: true })
    assert.deepEqual([e.site.x, e.site.z], [-13, -4])
  })

  it('widens the radius when the near ring is all built', () => {
    const w = world()
    const inner = (p) => Math.abs(p.x) < 50 && Math.abs(p.z) < 50
    w.blockAt = ((orig) => (p) => (p.y === 63 && inner(p) ? { ...orig(p), name: 'cobblestone_wall' } : orig(p)))(w.blockAt)
    const r = fp.pickSite(mockBot(w), { x: 0, y: 64, z: 0 })
    assert.ok(r.site, r.reason)
    assert.ok(!inner({ x: r.site.x, z: r.site.z }) || !inner({ x: r.site.x + fp.W - 1, z: r.site.z + fp.D - 1 }))
  })
})

describe('farmbuild step (qphv.1)', () => {
  it('lays the whole farm through the house builder and leaves the house state alone', async () => {
    const w = world()
    const bot = mockBot(w)
    const house = { site: { x: 100, y: 64, z: 100 }, v: 2, built: true }
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: house, buildSkip: [7], castle: null, farmBuild: { ordered: true } }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    try {
      for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) {
        farmbuild(bot, ctx)
        await tick()
      }
    } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'done', logs.slice(-5).join('\n'))
    const fb = ctx.farmBuild
    assert.equal(fb.built, true)
    assert.ok(logs.some((l) => /^farm site=-?\d+,64,-?\d+ cost=0 cut=0 fill=0 tried=\d+$/.test(l)))
    assert.ok(logs.some((l) => /^farm progress built=\d+\/199 phase=barn cell=-?\d+,\d+,-?\d+ kind=\w+ loaded=[01]$/.test(l)))
    const s = fb.site
    const at = (dx, dy, dz) => w.blockAt({ x: s.x + dx, y: s.y + dy, z: s.z + dz }).name
    assert.equal(at(fp.WATER.dx, -1, fp.WATER.dz), 'water')
    assert.equal(at(fp.GATE.dx, 0, fp.GATE.dz), 'oak_fence_gate')
    assert.equal(at(fp.DOOR.dx, 0, fp.DOOR.dz), 'oak_door')
    assert.equal(at(19, -1, 1), 'farmland')
    assert.equal(at(fp.FIELD_GATE.dx, 0, fp.FIELD_GATE.dz), 'oak_fence_gate')
    assert.equal(ctx.home, house)
    assert.deepEqual(ctx.buildSkip, [7])
    assert.ok(bot.chats.some((m) => m.startsWith('farm done at')))
  })

  it('fills a prep cell over a 3-deep hole bottom-up instead of skipping it (prod (air) refusals)', async () => {
    const w = world()
    const bot = mockBot(w)
    bot.inventory.items().push({ name: 'dirt', count: 64 })
    // A 3x3 pit: the cell (y=63) has no floor and no side ground, 3 open blocks below it.
    for (let y = 60; y <= 63; y++) for (let x = 201; x <= 203; x++) for (let z = 201; z <= 203; z++) w.set(x, y, z, 'air')
    const fb = { ordered: true, site: { x: 200, y: 64, z: 200, prep: [{ dx: 2, dy: -1, dz: 2, kind: 'ground', phase: 'prep' }] } }
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, buildSkip: [], castle: null, farmBuild: fb }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    try {
      for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) {
        farmbuild(bot, ctx)
        await tick()
      }
    } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'done', logs.slice(-5).join('\n'))
    assert.ok(!logs.some((l) => l.startsWith('build skip')), logs.filter((l) => l.startsWith('build skip')).join('\n'))
    for (let y = 60; y <= 63; y++) assert.equal(w.blockAt({ x: 202, y, z: 202 }).name, 'dirt', `y=${y}`)
  })

  for (const outcome of ['stocked', 'expired', 'repaired', 'renewed']) {
    it('holds a real hoe trip when the barn unloads, then releases it: ' + outcome, async t => {
      const w = world()
      const bot = mockBot(w)
      const block = { planks: 'oak_planks', door: 'oak_door', chest: 'chest', fence: 'oak_fence', gate: 'oak_fence_gate', water: 'water', farmland: 'farmland' }
      for (const c of fp.PLAN) if (block[c.kind]) w.set(c.dx, 64 + c.dy, c.dz, block[c.kind])
      const field = fp.PLAN.find(c => c.kind === 'farmland')
      w.set(field.dx, 64 + field.dy, field.dz, 'dirt')
      const pack = []
      bot.inventory.items = () => pack
      bot.entity.position = new Vec3(200, 64, 0)
      bot.openChest = async () => assert.fail('still walking')
      bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }
      const farm = { ordered: true, site: { x: 0, y: 64, z: 0, prep: [] } }
      const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: farm, home: { chest: new Vec3(220, 64, 0) } }
      ctx.chests = [{ ...ctx.home.chest, contents: { wooden_hoe: 1 }, at: Date.now() }]
      let now = Date.now()
      t.mock.method(Date, 'now', () => now)
      const logs = await quiet(async () => {
        farmbuild(bot, ctx)
        assert.equal(bot.pathfinder.goal.x, 220)
        if (outcome === 'renewed') {
          now += 121000
          farmbuild(bot, ctx)
        }
        bot.blockAt = () => null
        bot.pathfinder.goal = null
        farmbuild(bot, ctx)
        assert.equal(bot.pathfinder.goal.x, 220)
        if (outcome === 'stocked' || outcome === 'renewed') pack.push({ name: 'stone_hoe', count: 1 })
        if (outcome === 'expired') now += 121000
        if (outcome === 'repaired') {
          w.set(field.dx, 64 + field.dy, field.dz, 'farmland')
          bot.blockAt = p => p.x === field.dx ? w.blockAt(p) : null
        }
        farmbuild(bot, ctx)
        assert.equal(bot.pathfinder.goal.x, fp.PLAN[0].dx)
      })
      assert.ok(logs.some(l => l.includes('farm supply item=wooden_hoe chest=220,64,0')))
      assert.equal(logs.filter(l => l.includes('why=site-unloaded')).length, 1)
    })
  }

  it('withdraws the observed fence batch when the entire farm unloads en route', async t => {
    const w = world()
    const bot = mockBot(w)
    const block = { planks: 'oak_planks', door: 'oak_door', chest: 'chest', fence: 'oak_fence', gate: 'oak_fence_gate', water: 'water', farmland: 'farmland' }
    for (const c of fp.PLAN) if (block[c.kind]) w.set(c.dx, 64 + c.dy, c.dz, block[c.kind])
    for (const c of fp.PLAN.filter(c => c.kind === 'fence').slice(0, 20)) w.set(c.dx, 64 + c.dy, c.dz, 'air')
    bot.inventory.items = () => []
    bot.entity.position = new Vec3(200, 64, 0)
    bot.openChest = async () => {}
    bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }
    const farm = { ordered: true, site: { x: 0, y: 64, z: 0, prep: [] } }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: farm, home: { chest: new Vec3(220, 64, 0) } }
    const take = t.mock.method(require('../src/behaviours/stockpile'), 'withdrawAnyFromChest', async () => ({ got: 20 }))
    farmbuild(bot, ctx)
    assert.equal(bot.pathfinder.goal.x, 220)
    bot.entity.position = new Vec3(219, 64, 0)
    bot.blockAt = () => null
    farmbuild(bot, ctx)
    await tick()
    assert.equal(take.mock.callCount(), 1)
    assert.equal(take.mock.calls[0].arguments[3], 20)
  })

  async function finishIrrigation(standOffset) {
    const { rayFace } = require('../src/behaviours/waterup')
    const w = world()
    const bot = mockBot(w)
    const block = { planks: 'oak_planks', door: 'oak_door', chest: 'chest', fence: 'oak_fence', gate: 'oak_fence_gate', farmland: 'farmland' }
    for (const cell of fp.PLAN) if (block[cell.kind]) w.set(cell.dx, 64 + cell.dy, cell.dz, block[cell.kind])
    const pit = new Vec3(fp.WATER.dx, 63, fp.WATER.dz)
    w.set(pit.x, pit.y, pit.z, 'air')
    const nearStand = pit.offset(-0.5, 1, 0.5)
    bot.entity.position = pit.offset(standOffset, 1, 0.5)
    bot.pathfinder.setGoal = (goal) => {
      if (goal && !goal.isEnd(bot.entity.position.floored())) bot.entity.position = nearStand
    }
    let aim
    const pours = []
    bot.lookAt = async (point) => { aim = point }
    bot.activateItem = async () => {
      const hit = rayFace(bot, bot.entity.position.offset(0, 1.62, 0), aim)
      if (!hit) return
      const dest = new Vec3(hit.pos.x, hit.pos.y, hit.pos.z).offset(...hit.face)
      pours.push({ dest: String(dest), face: hit.face })
      w.set(dest.x, dest.y, dest.z, 'water')
    }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: { ordered: true, site: { x: 0, y: 64, z: 0, prep: [] } } }
    for (let i = 0; i < 4 && ctx.stepStatus === 'running'; i++) {
      farmbuild(bot, ctx)
      await tick()
    }
    return { pours, pit, status: ctx.stepStatus }
  }

  it('walks close enough to pour into the irrigation pit instead of its rim', async () => {
    const { pours, pit, status } = await finishIrrigation(-1.5)
    assert.deepEqual(pours, [{ dest: String(pit), face: [0, 1, 0] }])
    assert.equal(status, 'done')
  })

  it('pours through a side face when the rim hides the floor from a close stand', async () => {
    const { pours, pit, status } = await finishIrrigation(-0.99)
    assert.deepEqual(pours, [{ dest: String(pit), face: [-1, 0, 0] }])
    assert.equal(status, 'done')
  })

  it('h0lo.61: a pour occluded from the first stand is poured from a rim stand, no strike', async () => {
    const { rayFace } = require('../src/behaviours/waterup')
    const w = world()
    const bot = mockBot(w)
    const block = { planks: 'oak_planks', door: 'oak_door', chest: 'chest', fence: 'oak_fence', gate: 'oak_fence_gate', farmland: 'farmland' }
    for (const cell of fp.PLAN) if (block[cell.kind]) w.set(cell.dx, 64 + cell.dy, cell.dz, block[cell.kind])
    const pit = new Vec3(fp.WATER.dx, 63, fp.WATER.dz)
    w.set(pit.x, pit.y, pit.z, 'air')
    bot.entity.position = pit.offset(-0.5, 1, 0.5)
    bot.entity.eyeHeight = 20 // nothing in reach from the first stand
    const goals = []
    bot.pathfinder.setGoal = (goal) => {
      goals.push(goal && goal.constructor.name)
      if (goal && goal.constructor.name === 'GoalBlock') { bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); bot.entity.eyeHeight = 1.62 }
    }
    let aim
    const pours = []
    bot.lookAt = async (point) => { aim = point }
    bot.activateItem = async () => {
      const hit = rayFace(bot, bot.entity.position.offset(0, 1.62, 0), aim)
      if (!hit) return
      const dest = new Vec3(hit.pos.x, hit.pos.y, hit.pos.z).offset(...hit.face)
      pours.push(String(dest))
      w.set(dest.x, dest.y, dest.z, 'water')
    }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: { ordered: true, site: { x: 0, y: 64, z: 0, prep: [] } } }
    const logs = await quiet(async () => { for (let i = 0; i < 10 && ctx.stepStatus === 'running'; i++) { farmbuild(bot, ctx); await tick() } })
    assert.ok(logs.some((l) => l.includes('rim stand 1/8')), logs.join('\n'))
    assert.deepEqual(pours, [String(pit)])
    assert.ok(goals.includes('GoalBlock'))
    assert.ok(!(ctx.farmBuild.state.buildSkip || []).length)
  })

  it('h0lo.63: a planted rim stand is skipped (no trample)', async () => {
    const w = world()
    const bot = mockBot(w)
    const block = { planks: 'oak_planks', door: 'oak_door', chest: 'chest', fence: 'oak_fence', gate: 'oak_fence_gate', farmland: 'farmland' }
    for (const cell of fp.PLAN) if (block[cell.kind]) w.set(cell.dx, 64 + cell.dy, cell.dz, block[cell.kind])
    const pit = new Vec3(fp.WATER.dx, 63, fp.WATER.dz)
    w.set(pit.x, pit.y, pit.z, 'air')
    w.set(pit.x + 1, pit.y + 1, pit.z, 'wheat') // rim stand 1 holds a crop
    bot.entity.position = pit.offset(-0.5, 1, 0.5)
    bot.entity.eyeHeight = 20
    bot.pathfinder.setGoal = () => {}
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: { ordered: true, site: { x: 0, y: 64, z: 0, prep: [] } } }
    const logs = await quiet(async () => { for (let i = 0; i < 3; i++) { farmbuild(bot, ctx); await tick() } })
    assert.ok(logs.some((l) => l.includes('rim stand 2/8')), logs.join('\n'))
    assert.ok(!logs.some((l) => l.includes('rim stand 1/8')))
  })

  it('h0lo.63: a built farm sweeps a stray dirt by the fence once, never a plan cell', async () => {
    const w = world()
    const bot = mockBot(w)
    const block = { planks: 'oak_planks', door: 'oak_door', chest: 'chest', fence: 'oak_fence', gate: 'oak_fence_gate', farmland: 'farmland', water: 'water' }
    for (const cell of fp.PLAN) if (block[cell.kind]) w.set(cell.dx, 64 + cell.dy, cell.dz, block[cell.kind])
    const ring = fp.PLAN.find((c) => c.kind === 'fence')
    w.set(ring.dx, 64, ring.dz - 1, 'dirt') // scaffold beside the fence, outside the box
    const dug = []
    bot.dig = async (b) => { dug.push(String(b.position)); w.set(b.position.x, b.position.y, b.position.z, 'air') }
    bot.entity.position = new Vec3(ring.dx + 0.5, 64, ring.dz - 2.5)
    bot.pathfinder.setGoal = () => {}
    const fb = { site: { x: 0, y: 64, z: 0, prep: [] }, built: true }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: fb }
    await quiet(async () => { for (let i = 0; i < 4; i++) { require('../src/behaviours/farmbuild').fenceSweep(bot, ctx, fb); await tick() } })
    assert.deepEqual(dug, [String(new Vec3(ring.dx, 64, ring.dz - 1))])
    assert.equal(fb.fenceSwept, true)
  })

  it('a restored site re-plans its prep; a self-picked site with no progress for 30 min of work is re-picked', () => {
    const w = world()
    const bot = mockBot(w)
    bot.pathfinder.setGoal = () => {}
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { site: { x: 0, y: 64, z: 0 }, ordered: true } }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    try {
      farmbuild(bot, ctx)
      assert.ok(Array.isArray(ctx.farmBuild.site.prep), 'prep restored')
      assert.ok(logs.some((l) => l.startsWith('farm prep restored')))
      const fb = ctx.farmBuild
      for (let i = 0; i < 400 && ctx.farmBuild === fb; i++) { now += 5000; ctx.placeInFlight = true; farmbuild(bot, ctx) }
      assert.notEqual(ctx.farmBuild, fb)
      assert.equal(ctx.stepStatus, 'failed:site-stalled')
      assert.equal(ctx.farmBuild.ordered, true)
    } finally { console.log = orig; Date.now = realNow }
  })

  it('a stalled site that is >=50% raised is kept as built, not re-picked (prod bot2 198/199)', () => {
    const w = world()
    const bot = mockBot(w)
    bot.pathfinder.setGoal = () => {}
    const fb = { site: { x: 0, y: 64, z: 0, prep: [] }, ordered: true }
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: fb }
    const build = require('../src/behaviours/build')
    const orig = build.houseProgress
    build.houseProgress = (b, h, o) => (o && o.includeClear ? { done: 300, total: 360 } : { done: 198, total: 199 })
    const logs = []
    const log = console.log
    console.log = (m) => { logs.push(String(m)) }
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    try {
      for (let i = 0; i < 400 && !fb.built; i++) { now += 5000; ctx.placeInFlight = true; farmbuild(bot, ctx) }
      assert.equal(ctx.farmBuild, fb)
      assert.equal(fb.built, true)
      assert.notEqual(ctx.stepStatus, 'failed:site-stalled')
      assert.ok(logs.some((l) => l.includes('-> keeping it as built')))
    } finally { console.log = log; Date.now = realNow; build.houseProgress = orig }
  })

  it('anchors next to the home when the castle is far from it (left-behind castle)', () => {
    const bot = mockBot(world())
    const ctx = { home: { site: { x: -63, y: 70, z: 397 } }, castle: { site: { x: 300, y: 80, z: -60 }, rot: 0 } }
    assert.deepEqual(farmbuild.anchorOf(bot, ctx).at, { x: -63, y: 70, z: 397 })
    ctx.castle.site = { x: -40, y: 70, z: 380 }
    assert.notDeepEqual(farmbuild.anchorOf(bot, ctx).at, { x: -63, y: 70, z: 397 })
  })

  it('resets the stall timer on a cut and ignores drops and recoveries to the same count', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 })
    const w = world()
    w.set(2, 67, 2, 'dirt')
    const bot = mockBot(w)
    const site = { x: 0, y: 64, z: 0, prep: [{ dx: 2, dy: 3, dz: 2, kind: 'clear', phase: 'prep' }] }
    const fb = { ordered: true, site, loggedAt: Date.now() }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: fb, placeInFlight: true }
    const run = () => {
      t.mock.timers.tick(1000)
      farmbuild(bot, ctx)
    }

    run()
    run()
    assert.equal(fb.stallRun, 1000)
    const beforeCut = fb.stallDone
    w.set(2, 67, 2, 'air')
    run()
    assert.equal(fb.stallDone, beforeCut + 1)
    assert.equal(fb.stallRun, 0)

    const read = bot.blockAt
    bot.blockAt = (p) => p.x === 2 && p.y === 67 && p.z === 2 ? null : read(p)
    run()
    assert.equal(fb.stallRun, 1000)
    bot.blockAt = read
    run()
    assert.equal(fb.stallRun, 2000)
  })

  it('prepAt: a partly built farm (own barn planks) still restores, unloaded waits (Codex)', () => {
    const w = world()
    w.set(2, 64, 2, 'oak_planks')
    assert.ok(Array.isArray(fp.prepAt(mockBot(w), { x: 0, y: 64, z: 0 })))
    const b = mockBot(w)
    b.blockAt = () => null
    assert.equal(fp.prepAt(b, { x: 0, y: 64, z: 0 }), null)
  })

  it('h0lo.52: no logs and no planks -> farmbuild infeasible, gather feasible; wood in pack restores it', () => {
    const bot = mockBot(world())
    bot.inventory.items = () => [] // empty pack: the next barn cell's item is missing
    const ctx = {
      farmBuild: { kind: 'farm', ordered: true, site: { x: 0, y: 64, z: 0, prep: [] } },
      home: { site: { x: 0, y: 64, z: 0 }, chest: { x: 1, y: 64, z: 1 } },
      chestLast: { home: { at: Date.now(), contents: { oak_planks: 200 } } }, // stocked chest: the stock cap alone would refuse gather
    }
    const dry = { time: 'day', planks: 0, logs: 0, home: 'built', maxPlanks: 0, sticks: 0, table: 1, door: 1 }
    assert.equal(farmbuild.woodShort(dry, bot, ctx), true)
    assert.equal(MENU.farmbuild.feasible(dry, bot, ctx), false)
    assert.equal(MENU.gather.feasible(dry, bot, ctx), true)
    // h0lo.57: a few planks short of the next cells is still short
    bot.inventory.items = () => [{ name: 'oak_planks', count: 2 }]
    const few = { ...dry, planks: 2 }
    assert.equal(farmbuild.woodShort(few, bot, ctx), true)
    bot.inventory.items = () => [{ name: 'oak_log', count: 8 }]
    const wet = { ...dry, logs: 8 }
    assert.equal(farmbuild.woodShort(wet, bot, ctx), false)
    assert.equal(MENU.farmbuild.feasible(wet, bot, ctx), true)
    bot.inventory.items = () => []
    // a held gather failure leaves farmbuild feasible (chest fallback)
    ctx.gather = { final: 'failed:no-trees', atLogs: 0 }
    assert.equal(MENU.gather.feasible(dry, bot, ctx), false)
    assert.equal(MENU.farmbuild.feasible(dry, bot, ctx), true)
  })

  it('requires an explicit daytime farm order for new construction', () => {
    const day = { time: 'day' }
    assert.equal(farmbuild.feasible(day, null, {}), false)
    for (const farmBuild of [undefined, { site: { x: 0, y: 64, z: 0 }, ordered: false }]) {
      const ctx = { castle: { phase: 'complete' }, farmBuild }
      assert.equal(farmbuild.feasible(day, null, ctx), false)
      farmbuild(null, ctx)
      assert.equal(ctx.farmBuild, farmBuild)
      assert.equal(ctx.stepStatus, 'done')
    }
    assert.equal(farmbuild.feasible({ time: 'night' }, null, { farmBuild: { ordered: true } }), false)
    assert.equal(farmbuild.feasible(day, null, { farmBuild: { ordered: true } }), true)
    assert.equal(farmbuild.feasible(day, null, { farmBuild: { ordered: true, built: true } }), false)
  })

  it('registers as a work step', () => {
    assert.equal(typeof BEHAVIOURS.farmbuild, 'function')
    assert.ok(STEP_ORDER.includes('farmbuild'))
    assert.equal(typeof MENU.farmbuild.feasible, 'function')
    assert.equal(typeof STEP_CRITERIA.farmbuild, 'string')
  })
})

describe('farm crop cycle and building blocks (qphv.2)', () => {
  const { acquire, fromChest } = require('../src/behaviours/acquire')
  const { denyReason } = require('../src/behaviours/util')
  it('fills an empty bucket at the nearest still water (acquire resolver)', async () => {
    const w = world()
    w.set(3, 63, 0, 'water')
    const bot = mockBot(w)
    const items = [{ name: 'bucket', count: 1 }]
    bot.inventory.items = () => items
    bot.registry = { blocksByName: { water: { id: 1 } } }
    bot.findBlocks = () => [new Vec3(3, 63, 0)]
    bot.activateItem = async () => { items[0] = { name: 'water_bucket', count: 1 } }
    const ctx = {}
    let r
    await quiet(async () => {
      for (let t = 0; t < 50 && r !== 'done'; t++) { r = acquire(bot, ctx, 'water_bucket', 1); await new Promise((res) => setTimeout(res, 700)) }
    })
    assert.equal(r, 'done')
  })

  it('draws from a known chest before acquire', async () => {
    const w = world()
    w.set(2, 64, 0, 'chest')
    const bot = mockBot(w)
    const items = []
    bot.inventory.items = () => items
    const stock = [{ name: 'oak_fence', count: 40, type: 5 }]
    bot.openChest = async () => ({
      containerItems: () => stock,
      withdraw: async (type, meta, n) => { items.push({ name: 'oak_fence', count: n }); stock[0].count -= n },
      close: async () => {},
    })
    const ctx = { chests: [{ x: 2, y: 64, z: 0 }] }
    let r
    await quiet(async () => { for (let t = 0; t < 10 && r !== 'done'; t++) { r = fromChest(bot, ctx, ['oak_fence'], 31); await tick() } })
    assert.equal(r, 'done')
    assert.equal(items[0].count, 31)
    assert.equal(fromChest(bot, ctx, ['oak_door'], 1), 'none')
  })

  it('any step acquire draws from a shared chest, empty chest falls through (92rs)', async () => {
    const w = world()
    w.set(2, 64, 0, 'chest')
    const bot = mockBot(w)
    const items = []
    bot.inventory.items = () => items
    const stock = [{ name: 'sugar_cane', count: 5, type: 7 }]
    let opens = 0
    bot.openChest = async () => {
      opens++
      return {
        containerItems: () => stock.filter((s) => s.count > 0),
        withdraw: async (type, meta, n) => { items.push({ name: 'sugar_cane', count: n }); stock[0].count -= n },
        close: async () => {},
      }
    }
    const ctx = { chests: [{ x: 2, y: 64, z: 0 }] }
    let r
    await quiet(async () => { for (let t = 0; t < 10 && r !== 'done'; t++) { r = acquire(bot, ctx, 'sugar_cane', 3); await tick() } })
    assert.equal(r, 'done')
    assert.equal(items[0].count, 3)
    // A bigger need takes the remaining two, then falls through without reopening the empty chest.
    r = null
    await quiet(async () => { for (let t = 0; t < 10; t++) { r = acquire(bot, ctx, 'sugar_cane', 10); await tick() } })
    assert.equal(opens, 2)
    assert.equal(items.reduce((sum, i) => sum + i.count, 0), 5)
    assert.notEqual(r, 'done')
  })

  it('the reserved bootstrap slot blocks ordinary chest draws, never construction (92rs)', async (t) => {
    const packroom = require('../src/behaviours/packroom')
    t.mock.method(packroom, 'slotReserved', () => true)
    const mk = () => {
      const w = world()
      w.set(2, 64, 0, 'chest')
      const bot = mockBot(w)
      const items = []
      bot.inventory.items = () => items
      const stock = [{ name: 'cobblestone', count: 10, type: 9 }]
      bot.openChest = async () => ({
        containerItems: () => stock,
        withdraw: async (type, meta, n) => { items.push({ name: 'cobblestone', count: n }); stock[0].count -= n },
        close: async () => {},
      })
      return { bot, items, ctx: { chests: [{ x: 2, y: 64, z: 0 }] } }
    }
    const ord = mk()
    await quiet(async () => { for (let t = 0; t < 5; t++) { acquire(ord.bot, ord.ctx, 'cobblestone', 3); await tick() } })
    assert.equal(ord.items.length, 0, 'ordinary step keeps the reserved slot free')
    const b = mk()
    let r
    await quiet(async () => { for (let t = 0; t < 10 && r !== 'done'; t++) { r = acquire(b.bot, b.ctx, 'cobblestone', 3, [], ['cobblestone'], true); await tick() } })
    assert.equal(r, 'done', 'construction still draws its materials')
  })

  it('guards laid farm cells from other steps, not the empty ones', () => {
    const fb = { site: { x: 0, y: 64, z: 0 } }
    const ctx = { farmBuild: fb }
    const bot = { entity: { position: new Vec3(50, 64, 50) }, blockAt: () => null }
    const blk = (name, x, y, z) => ({ name, position: new Vec3(x, y, z) })
    assert.equal(denyReason(bot, blk('farmland', 19, 63, 1), ctx), 'protected')
    assert.equal(denyReason(bot, blk('oak_fence', 8, 64, 0), ctx), 'protected')
    assert.equal(denyReason(bot, blk('dirt', 19, 63, 1), ctx), null) // trampled: the builder re-tills it
    assert.equal(fp.protects(fb, new Vec3(22, 63, 4), 'water'), true)
    assert.equal(fp.inFieldAt(fb, new Vec3(20, 64, 3)), true)
    assert.equal(fp.inFieldAt(fb, new Vec3(10, 64, 3)), false)
  })

  it('h0lo.55: a cell that will not till is a gap after 2 min at it; one reverting 3 times too', async () => {
    const w = world()
    const bot = mockBot(w)
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
    await quiet(async () => { for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) { farmbuild(bot, ctx); await tick() } })
    const fb = ctx.farmBuild
    assert.equal(fb.built, true)
    const s = fb.site
    const dead = { x: s.x + 19, y: s.y - 1, z: s.z + 1 }
    const till = bot.activateBlock
    bot.activateBlock = async (b) => { if (b.position.x === dead.x && b.position.z === dead.z) return; return till(b) }
    w.set(dead.x, dead.y, dead.z, 'dirt')
    const realNow = Date.now
    let now = realNow()
    Date.now = () => (now += 500) // BRAIN_TICK_MS=500: the builder's own cell budget trips first
    let logs
    try {
      ctx.stepStatus = 'running'
      logs = await quiet(async () => { for (let t = 0; t < 1200; t++) { farmbuild(bot, ctx); ctx.stepStatus = 'running'; await tick() } })
    } finally { Date.now = realNow }
    assert.ok(logs.some((l) => l.startsWith(`farm gap cell=${dead.x},${dead.y},${dead.z} kind=farmland why=dwell`)), logs.slice(-5).join('\n'))
    assert.equal(fb.built, true)
    assert.ok(fb.state.buildSkip.length >= 1)
    // a tillable cell trampled 3 times is a gap on the third revert
    const tr = { x: s.x + 20, y: s.y - 1, z: s.z + 1 }
    let all = []
    for (let n = 0; n < 3; n++) {
      w.set(tr.x, tr.y, tr.z, 'dirt')
      all = all.concat(await quiet(async () => { for (let t = 0; t < 50; t++) { farmbuild(bot, ctx); ctx.stepStatus = 'running'; await tick() } }))
    }
    assert.ok(all.some((l) => l.startsWith(`farm gap cell=${tr.x},${tr.y},${tr.z} kind=farmland why=reverted-3`)), all.slice(-8).join('\n'))
    assert.equal(fb.built, true)
    // a restart (only site/built/gapKeys survive) keeps the gaps: no own-dug requeue
    ctx.farmBuild = { site: fb.site, built: true, gapKeys: [...fb.gapKeys] }
    w.set(tr.x, tr.y, tr.z, 'dirt')
    const after = await quiet(async () => { for (let t = 0; t < 20; t++) { farmbuild(bot, ctx); ctx.stepStatus = 'running'; await tick() } })
    assert.ok(!after.some((l) => l.startsWith('farm own-dug')), after.join('\n'))
    assert.equal(ctx.farmBuild.built, true)
    // h0lo.57: far away the site reads unloaded: never requeued, never feasible for that
    const read = bot.blockAt
    bot.blockAt = () => null
    bot.entity.position = new Vec3(s.x + 300, 64, s.z)
    ctx.farmBuild.cropAt = Date.now()
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), false)
    const far = await quiet(async () => { for (let t = 0; t < 5; t++) { farmbuild(bot, ctx); ctx.stepStatus = 'running'; await tick() } })
    bot.blockAt = read
    assert.ok(!far.some((l) => l.startsWith('farm own-dug') || l.startsWith('farm progress')), far.join('\n'))
    assert.equal(ctx.farmBuild.built, true)
  })

  it('h0lo.61: a given-up water cell gaps the unhydrated farmland once and ends the crop cycle', async () => {
    const w = world()
    const bot = mockBot(w)
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
    await quiet(async () => { for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) { farmbuild(bot, ctx); await tick() } })
    const fb = ctx.farmBuild
    assert.equal(fb.built, true)
    const s = fb.site
    const wi = fp.PLAN.findIndex((c) => c.kind === 'water')
    w.set(s.x + fp.WATER.dx, s.y - 1, s.z + fp.WATER.dz, 'air') // the pit never held water
    fb.state.buildSkip = [...(fb.state.buildSkip || []), wi] // the builder's 3 refusals
    ctx.stepStatus = 'running'
    const logs = await quiet(async () => { for (let t = 0; t < 5; t++) { farmbuild(bot, ctx); ctx.stepStatus = 'running'; await tick() } })
    const farmland = fp.PLAN.filter((c) => c.kind === 'farmland').length
    assert.equal(logs.filter((l) => l.startsWith('farm unhydrated')).length, 1, logs.join('\n'))
    assert.ok(logs.some((l) => l.includes(`farmland gaps=${farmland}`)), logs.join('\n'))
    assert.ok(!logs.some((l) => l.startsWith('farm own-dug')), logs.join('\n'))
    fb.cropAt = 0 // even a due crop cycle is not picked
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), false)
    // the hourly retry hands the water back to the builder; once a source stands the field is owed again
    fb.dryRetryAt = 0
    fb.gapKeys.push(`${s.x + fp.WATER.dx},${s.y - 1},${s.z + fp.WATER.dz}/water`) // the skipped-cells handler gapped it too
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), true)
    const back = await quiet(async () => { for (let t = 0; t < 400 && !back0(); t++) { farmbuild(bot, ctx); ctx.stepStatus = 'running'; await tick() } })
    function back0() { return !(fb.dryKeys || []).length }
    assert.ok(back.some((l) => l.startsWith(`farm hydrated water=`)), back.slice(-8).join('\n'))
    assert.ok(!fb.gapKeys.some((k) => k.endsWith('/farmland')))
  })

  it('h0lo.61: the field guard holds for farmbuild walks too, off once inside the field', () => {
    const ctx = { step: 'farmbuild', farmBuild: { site: { x: 0, y: 64, z: 0 }, built: true } }
    const mov = { exclusionAreasStep: [] }
    const bot = { entity: { position: new Vec3(10, 64, 3) }, pathfinder: { movements: mov }, blockAt: () => null }
    farmbuild.feasible({ time: 'day' }, bot, ctx) // installs the guard
    const g = mov.exclusionAreasStep.find((f) => typeof f.fieldGuard === 'function')
    assert.equal(g.fieldGuard(), true)
    bot.entity.position = new Vec3(20, 64, 3) // inside: it must walk out
    assert.equal(g.fieldGuard(), false)
  })

  it('requeues a trampled cell, then harvests ripe wheat and stores hay', async () => {
    const w = world()
    const bot = mockBot(w)
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
    await quiet(async () => {
      for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) { farmbuild(bot, ctx); await tick() }
    })
    const fb = ctx.farmBuild
    assert.equal(fb.built, true)
    const s = fb.site
    w.set(s.x + 19, s.y - 1, s.z + 1, 'dirt') // trampled
    ctx.stepStatus = 'running'
    let logs = await quiet(async () => { for (let t = 0; t < 200 && ctx.stepStatus === 'running'; t++) { farmbuild(bot, ctx); await tick() } })
    assert.ok(logs.some((l) => l.startsWith(`farm own-dug cell=${s.x + 19},${s.y - 1},${s.z + 1} kind=farmland requeued`)), logs.slice(-5).join('\n'))
    assert.equal(logs.filter((l) => l === `farm cell reverted ${s.x + 19},${s.y - 1},${s.z + 1} farmland->dirt why=trample`).length, 1, logs.join('\n'))
    assert.equal(w.blockAt({ x: s.x + 19, y: s.y - 1, z: s.z + 1 }).name, 'farmland')
    assert.equal(fb.built, true)
    // A ripe crop: the built farm is due; the farm step harvests it.
    const at = { x: s.x + 19, y: s.y, z: s.z + 1 }
    const isAt = (p) => Math.floor(p.x) === at.x && Math.floor(p.y) === at.y && Math.floor(p.z) === at.z
    const base = bot.blockAt
    bot.blockAt = (p) => {
      const b = base(p)
      if (isAt(p) && b.name === 'wheat') b.getProperties = () => ({ age: 7 })
      return b
    }
    w.set(at.x, at.y, at.z, 'wheat')
    bot.registry = { blocksByName: { wheat: { id: 9 } } }
    bot.findBlocks = () => (w.cells.get(`${at.x},${at.y},${at.z}`) === 'wheat' ? [new Vec3(at.x, at.y, at.z)] : [])
    fb.cropAt = Date.now()
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), true)
    ctx.stepStatus = 'running'
    logs = await quiet(async () => { for (let t = 0; t < 60 && !fb.harvested; t++) { farmbuild(bot, ctx); await tick() } })
    assert.equal(fb.harvested, 1, logs.slice(-8).join('\n'))
    assert.ok(logs.some((l) => /^farm crop planted=\d+ mature=\d+ harvested=\d+ hay=\d+$/.test(l)))
    // The third wheat makes bread feasible. Finish the harvested cell
    // before leaving for a chest.
    bot.inventory.items().push({ name: 'wheat_seeds', count: 6 }, { name: 'wheat', count: 3 })
    bot.activateBlock = async b => {
      if (bot.held === 'wheat_seeds') w.set(b.position.x, b.position.y + 1, b.position.z, 'wheat')
    }
    ctx.chests = [{ x: s.x + 5, y: s.y, z: s.z + 4 }]
    bot.openChest = async () => ({ containerItems: () => [], close: async () => {} })
    ctx.farm.replantUntil = Date.now() + 5000
    await quiet(async () => { for (let t = 0; t < 3; t++) { farmbuild(bot, ctx); await tick() } })
    assert.equal(w.blockAt(at).name, 'wheat')
    bot.inventory.items().pop()
    bot.inventory.items().pop()
    // Hay in the pack goes into the barn chest.
    bot.inventory.items().push({ name: 'hay_block', count: 2, type: 77 })
    bot.openChest = async () => ({ containerItems: () => [], deposit: async () => {}, close: async () => {} })
    fb.walkKey = null
    await quiet(async () => { for (let t = 0; t < 20 && !fb.hay; t++) { farmbuild(bot, ctx); await tick() } })
    assert.equal(fb.hay, 2)
    // h0lo.33: an empty field and no seeds is due only while grass is in reach (the seed source).
    const inv = bot.inventory.items()
    for (let i = inv.length - 1; i >= 0; i--) if (/seeds|carrot|potato|hay_block|wheat/.test(inv[i].name)) inv.splice(i, 1)
    for (const c of require('../src/farm-blueprint').PLAN) {
      if (c.kind === 'farmland') { w.set(s.x + c.dx, s.y + c.dy, s.z + c.dz, 'farmland'); w.set(s.x + c.dx, s.y + c.dy + 1, s.z + c.dz, 'air') }
    }
    fb.cropAt = Date.now()
    bot.findBlocks = () => []
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), false)
    const g = { x: s.x - 8, y: s.y, z: s.z }
    w.set(g.x, g.y, g.z, 'short_grass')
    bot.registry = { blocksByName: { short_grass: { id: 31 } } }
    bot.findBlocks = () => (w.cells.get(`${g.x},${g.y},${g.z}`) === 'short_grass' ? [new Vec3(g.x, g.y, g.z)] : [])
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), true)
    // ...and the step walks off the field to the tuft and digs it (review: the field pull must not cancel the walk).
    ctx.stepStatus = 'running'
    ctx.farm = null
    fb.cropAt = 0
    logs = await quiet(async () => { for (let t = 0; t < 300 && w.cells.get(`${g.x},${g.y},${g.z}`) === 'short_grass'; t++) { farmbuild(bot, ctx); await tick() } })
    assert.notEqual(w.cells.get(`${g.x},${g.y},${g.z}`), 'short_grass', logs.slice(-8).join('\n'))
  })
})

// Prod bot5: v2 walked toward an unloaded farm site for hours (moving=true
// path=success, built=0/199): every segment moved the body, and the old
// displacement budget reset each time. Progress is now a new closest
// approach; a walk that never gets closer drops the site and re-picks.
describe('farm site walk that never gets closer (bot5)', () => {
  const run = (step) => {
    const bot = mockBot(world())
    bot.blockAt = () => null // the site never loads
    bot.pathfinder.isMoving = () => true
    bot.pathfinder.setGoal = () => {}
    const site = { x: 200, y: 64, z: 200, prep: [] }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: { ordered: true, site, built: false } }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    try {
      for (let t = 0; t < 200 && ctx.farmBuild.site; t++) {
        bot.entity.position = step(t)
        farmbuild(bot, ctx)
      }
    } finally { console.log = orig }
    return { ctx, logs }
  }

  it('a walk that moves every tick but never gets closer drops the site', () => {
    const { ctx, logs } = run((t) => new Vec3(t % 2 ? 5 : 0, 64, 0))
    assert.equal(ctx.stepStatus, 'failed:cannot-reach-site')
    assert.equal(ctx.farmBuild.site, undefined, 'site dropped')
    assert.deepEqual(ctx.farmBuild.avoid, [{ x0: 200, z0: 200, x1: 200 + fp.W - 1, z1: 200 + fp.D - 1 }])
    assert.ok(logs.some((l) => /^build site-walk gave up target=/.test(l)), logs.join('\n'))
    assert.ok(logs.some((l) => /^build site-walk target=\S+ why=unloaded dist=/.test(l)), 'waiting reason logged')
    assert.ok(logs.some((l) => /^farm progress built=0\/\d+ phase=\w+ cell=\S+ kind=\w+ loaded=0$/.test(l)), logs.join('\n'))
  })

  it('a started site (cells done before) is kept when the walk gives up (prod bot4 125/199)', () => {
    const bot = mockBot(world())
    bot.blockAt = () => null
    bot.pathfinder.isMoving = () => true
    bot.pathfinder.setGoal = () => {}
    const site = { x: 200, y: 64, z: 200, prep: [] }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: { ordered: true, site, built: false, stallDone: 125 } }
    const orig = console.log
    console.log = () => {}
    try {
      for (let t = 0; t < 200 && ctx.stepStatus === 'running'; t++) {
        bot.entity.position = new Vec3(t % 2 ? 5 : 0, 64, 0)
        farmbuild(bot, ctx)
      }
    } finally { console.log = orig }
    assert.equal(ctx.stepStatus, 'failed:cannot-reach-site')
    assert.equal(ctx.farmBuild.site, site, 'site kept')
    assert.equal(ctx.farmBuild.avoid, undefined)
  })

  it('a barely started site is re-picked after two unreachable tries (h0lo.49)', () => {
    const bot = mockBot(world())
    bot.blockAt = () => null
    bot.pathfinder.isMoving = () => true
    bot.pathfinder.setGoal = () => {}
    const site = { x: 200, y: 64, z: 200, prep: [] }
    const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: { ordered: true, site, built: false, stallDone: 10 } }
    const orig = console.log
    console.log = () => {}
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        ctx.stepStatus = 'running'
        for (let t = 0; t < 200 && ctx.stepStatus === 'running'; t++) {
          bot.entity.position = new Vec3(t % 2 ? 5 : 0, 64, 0)
          farmbuild(bot, ctx)
        }
        assert.equal(ctx.stepStatus, 'failed:cannot-reach-site')
        if (attempt === 0) assert.equal(ctx.farmBuild.site, site, 'first try keeps it')
      }
    } finally { console.log = orig }
    assert.equal(ctx.farmBuild.site, undefined, 'second try drops it')
    assert.equal(ctx.farmBuild.avoid.length, 1)
  })

  it('a steady approach keeps walking', () => {
    const { ctx } = run((t) => new Vec3(t, 64, t))
    assert.equal(ctx.stepStatus, 'running')
    assert.ok(ctx.farmBuild.site)
  })
})

describe('derived cells with no base (farmland over air)', () => {
  it('lays dirt into an air farmland cell, then tills it', async () => {
    const w = world()
    const bot = mockBot(w)
    bot.inventory.items().push({ name: 'dirt', count: 64 })
    const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, buildSkip: [], castle: null, farmBuild: { ordered: true } }
    const logs = []
    const orig = console.log
    console.log = (m) => { logs.push(String(m)) }
    let holed = null
    const setGoal = bot.pathfinder.setGoal
    let baseStand
    bot.pathfinder.setGoal = g => {
      if (holed && !baseStand && g?.x === holed.x + 20 && g.z === holed.z - 1 &&
          w.blockAt(new Vec3(holed.x + 20, holed.y - 1, holed.z + 1)).name === 'air') baseStand = g
      setGoal(g)
    }
    try {
      for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) {
        const s = ctx.farmBuild && ctx.farmBuild.site
        if (s && !holed) { holed = s; for (let dx = 19; dx <= 21; dx++) w.set(s.x + dx, s.y - 1, s.z + 1, 'air') } // the field cells' dirt is gone
        farmbuild(bot, ctx)
        await tick()
      }
    } finally { console.log = orig }
    assert.ok(holed)
    assert.equal(baseStand?.constructor.name, 'GoalBlock')
    assert.equal(ctx.stepStatus, 'done', logs.slice(-5).join('\n'))
    assert.ok(!logs.some((l) => l.includes('untillable')), logs.filter((l) => l.includes('skip')).join('\n'))
    for (let dx = 19; dx <= 21; dx++) assert.equal(w.blockAt({ x: holed.x + dx, y: holed.y - 1, z: holed.z + 1 }).name, 'farmland')
  })
})

it('clears a table blocking the farm before looking for the next material', async () => {
  const w = world()
  w.set(1, 64, 1, 'crafting_table') // barn clear cell
  w.set(0, 64, 0, 'crafting_table') // first wall cell
  w.set(-2, 64, 0, 'crafting_table') // usable table outside the construction
  w.set(5, 64, 4, 'chest') // barn storage already built
  const bot = mockBot(w)
  bot.inventory.items = () => []
  const ctx = { farmBuild: { kind: 'farm', ordered: true, site: { x: 0, y: 64, z: 0, prep: [] } } }
  farmbuild(bot, ctx)
  await tick()
  assert.equal(w.blockAt(new Vec3(1, 64, 1)).name, 'air')
  farmbuild(bot, ctx)
  await tick()
  assert.equal(w.blockAt(new Vec3(0, 64, 0)).name, 'air')
  assert.equal(w.blockAt(new Vec3(-2, 64, 0)).name, 'crafting_table')
})

// h0lo.56: no farm stance stands on (or inside the ring of) the tilled field, and each is in reach.
it('h0lo.56: every field cell is worked from a stand outside the fence ring within reach', () => {
  const { fieldStance, PLAN, FIELD } = require('../src/farm-plan')
  const fb = { site: { x: 100, y: 64, z: 200 } }
  for (const c of PLAN.filter((c) => c.kind === 'farmland' || c.kind === 'water')) {
    const p = { x: 100 + c.dx, y: 64 + c.dy, z: 200 + c.dz }
    const st = fieldStance(fb, p, null, c.kind === 'water' ? 5 : 4)
    const dx = st.x - 100, dz = st.z - 200
    assert.ok(dx < FIELD.x0 || dx > FIELD.x1 || dz < FIELD.z0 || dz > FIELD.z1, `stance ${dx},${dz} for ${c.dx},${c.dz} is off the field`)
    assert.equal(st.y, 64)
    if (c.kind === 'farmland') assert.ok(Math.hypot(p.x + 0.5 - st.x - 0.5, p.y - st.y, p.z + 0.5 - st.z - 0.5) <= 4.5, `${c.dx},${c.dz} in reach`)
  }
  assert.equal(fieldStance(fb, { x: 100, y: 64, z: 200 }), null)
  // a blocked nearest side falls to the next in-reach one, never back onto the field
  const near = fieldStance(fb, { x: 125, y: 63, z: 204 })
  const alt = fieldStance(fb, { x: 125, y: 63, z: 204 }, (s) => s.x !== near.x || s.z !== near.z)
  assert.equal(near.x - 100, 27)
  assert.equal(alt, null) // other sides are >4 away: the caller keeps its old goal
  assert.ok(fieldStance(fb, { x: 121, y: 63, z: 203 }, (s) => s.z - 200 !== -1)) // (21,3): z side blocked -> x side at 4
})

// h0lo.58: the field's fence/gate ring is set from the stand one out, never from inside the field.
it('h0lo.58: every field ring cell has a stand just outside the field', () => {
  const { fieldStance, PLAN, FIELD } = require('../src/farm-plan')
  const fb = { site: { x: 100, y: 64, z: 200 } }
  const ring = PLAN.filter((c) => c.phase === 'field' && (c.kind === 'fence' || c.kind === 'gate'))
  assert.equal(ring.length, 32)
  for (const c of ring) {
    const st = fieldStance(fb, { x: 100 + c.dx, y: 64 + c.dy, z: 200 + c.dz })
    const dx = st.x - 100, dz = st.z - 200
    assert.ok(dx < FIELD.x0 || dx > FIELD.x1 || dz < FIELD.z0 || dz > FIELD.z1, `stand ${dx},${dz} off the field`)
    assert.equal(Math.abs(dx - c.dx) + Math.abs(dz - c.dz), 1)
  }
})

// h0lo.58: a crop walk that ends short of range (goal reached, still far) runs the farm step within 60 s.
it('h0lo.58: a built farm whose field walk never arrives still tends the field', async () => {
  const w = world()
  const bot = mockBot(w)
  const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
  await quiet(async () => { for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) { farmbuild(bot, ctx); await tick() } })
  const fb = ctx.farmBuild
  assert.equal(fb.built, true)
  bot.pathfinder.setGoal = () => {} // the walk never moves the body
  const stuckAt = async (x, z) => {
    bot.entity.position = new Vec3(fb.site.x + x, 64, fb.site.z + z)
    fb.cropAt = 0
    fb.walkKey = null
    ctx.farm = null
    ctx.stepStatus = 'running'
    const now = Date.now
    try {
      await quiet(async () => { farmbuild(bot, ctx); await tick() })
      assert.equal(fb.walkKey, 'farm-field')
      assert.ok(!fb.cropAt)
      Date.now = () => now() + 61000
      return await quiet(async () => { farmbuild(bot, ctx); await tick() })
    } finally { Date.now = now }
  }
  // ended a few blocks short (goal reached, outside FIELD_NEAR): the farm step runs
  await stuckAt(22, -8)
  assert.ok(fb.cropAt > 0, 'the farm step ran')
  // stuck far away: the step fails instead of farming wherever the body is
  const logs = await stuckAt(-30, 0)
  assert.equal(ctx.stepStatus, 'failed:cannot-reach-field')
  assert.ok(!fb.cropAt)
  assert.ok(logs.some((l) => /^farm crop walk stuck dist=\d+$/.test(l)), logs.join('\n'))
})

describe('pasture gate alignment (idkcraft-swoj)', () => {
  function fixture(facing) {
    const w = world(), bot = mockBot(w)
    const fb = { kind: 'farm', built: true, pasture: true, ordered: true, site: { x: 80, y: 64, z: 100, prep: [] } }
    const ctx = { step: 'farmbuild', farmBuild: fb, work: true }
    const plan = fp.planFor(fb), gate = plan.find(c => c.kind === 'gate')
    for (const c of plan) w.set(80 + c.dx, 64 + c.dy, 100 + c.dz, c.kind === 'clear' ? 'air' : c.dy < 0 ? 'dirt' : c === gate ? 'oak_fence_gate' : 'oak_fence')
    w.set(84, 65, 99, 'oak_leaves')
    w.set(84, 64, 101, 'oak_log')
    bot.entity.position = new Vec3(87.5, 64, 100.5)
    bot.blockAt = p => ({ ...w.blockAt(p), getProperties: () => ({ facing, open: false }) })
    let digs = 0, places = 0
    const dig = bot.dig, place = bot.placeBlock
    bot.dig = async (b, force, face, safe) => {
      if (b.name === 'grass_block') return dig(b)
      if (!safe()) return
      digs++
      await dig(b)
      bot.inventory.items().push({ name: 'oak_fence_gate', count: 1 })
    }
    bot.placeBlock = async (ref, face) => {
      const me = bot.entity.position
      const p = ref.position.plus(face)
      facing = Math.abs(me.x - p.x - 0.5) < Math.abs(me.z - p.z - 0.5) ? 'south' : 'west'
      places++
      await place(ref, face)
    }
    require('../src/behaviours/util').installDigGuard(bot, ctx)
    return { bot, fb, ctx, gate, w, counts: () => [digs, places] }
  }

  it('keeps solid logs under the pen when prep replaces a footing check', () => {
    const { bot, fb, w } = fixture('south')
    fb.site.prep = [{ dx: 7, dy: -1, dz: 6, kind: 'ground', phase: 'prep' }]
    const [cell] = fp.planFor(fb)
    w.set(87, 63, 106, 'oak_log')
    assert.equal(build.cellDone(bot, fb, cell), true)
    w.set(87, 63, 106, 'air')
    assert.equal(build.cellDone(bot, fb, cell), false)
  })

  it('levels a bare escape step beside the fence without opening the pasture floor', async () => {
    const { bot, fb, ctx, w } = fixture('south')
    const cell = fp.planFor(fb).find(c => c.dx === 1 && c.dz === 2 && c.dy === 0)
    assert.ok(cell)
    w.set(81, 64, 102, 'grass_block')
    w.set(81, 63, 102, 'air')
    assert.equal(build.cellDone(bot, fb, cell), true)
    w.set(81, 63, 102, 'cobblestone')
    w.set(81, 65, 102, 'torch')
    assert.equal(build.cellDone(bot, fb, cell), true)
    w.set(81, 65, 102, 'air')
    w.set(81, 64, 102, 'crafting_table')
    assert.equal(build.cellDone(bot, fb, cell), true)
    w.set(81, 64, 102, 'grass_block')
    assert.equal(build.cellDone(bot, fb, cell), false)
    bot.entities = { 1: { name: 'sheep', position: new Vec3(81.5, 65, 102.5) } }
    assert.equal(build.cellDone(bot, fb, cell), true)
    bot.entities = {}
    bot.entity.position = new Vec3(83.5, 64, 102.5)
    for (let i = 0; i < 10 && !build.cellDone(bot, fb, cell); i++) { farmbuild(bot, ctx); await tick() }
    assert.equal(bot.blockAt(new Vec3(81, 64, 102)).name, 'air')
    assert.equal(bot.blockAt(new Vec3(81, 63, 102)).name, 'cobblestone')
  })

  it('repairs a tunnel under an intact pasture fence', async () => {
    const { bot, fb, ctx, w } = fixture('south')
    const cell = fp.planFor(fb).find(c => c.dx === 8 && c.dz === 2 && c.dy === -1)
    w.set(88, 63, 102, 'oak_log')
    assert.equal(build.cellDone(bot, fb, cell), true)
    w.set(88, 63, 102, 'water')
    assert.equal(build.cellDone(bot, fb, cell), false)
    w.set(88, 63, 102, 'air')
    bot.inventory.items().push({ name: 'dirt', count: 10 })
    assert.equal(build.cellDone(bot, fb, cell), false)
    for (let i = 0; i < 10 && !build.cellDone(bot, fb, cell); i++) { farmbuild(bot, ctx); await tick() }
    assert.equal(build.cellDone(bot, fb, cell), true)
  })

  it('recovers the original sideways gate without a spare and replaces from the clear north stand', async () => {
    const { bot, fb, ctx, gate, counts } = fixture('west')
    const pack = bot.inventory.items()
    pack.splice(pack.findIndex(i => i.name === 'oak_fence_gate'), 1)
    assert.equal(build.cellDone(bot, fb, gate), false)
    const pos = new Vec3(84, 64, 100)
    await assert.rejects(bot.dig(bot.blockAt(pos)), /protected/)
    for (let i = 0; i < 10 && !build.cellDone(bot, fb, gate); i++) { farmbuild(bot, ctx); await tick() }
    assert.deepEqual(counts(), [1, 1])
    assert.equal(ctx.loot.c.x, 84.5)
    assert.equal(bot.entity.position.floored().z, 98)
    assert.equal(build.cellDone(bot, fb, gate), true)
    assert.equal(bot.blockAt(pos).getProperties().facing, 'south')
    await assert.rejects(bot.dig(bot.blockAt(pos), true, undefined, () => true, undefined, { rotatePastureGate: true }), /protected/)
  })

  it('builds a missing gate on axis and leaves north-facing or unreadable gates alone', async () => {
    for (const facing of ['north', undefined]) {
      const { bot, fb, gate } = fixture(facing)
      assert.equal(build.cellDone(bot, fb, gate), true)
    }
    const { bot, fb, ctx, gate, w, counts } = fixture('east')
    assert.equal(build.cellDone(bot, fb, gate), false)
    w.set(84, 64, 100, 'air')
    for (let i = 0; i < 10 && !build.cellDone(bot, fb, gate); i++) { farmbuild(bot, ctx); await tick() }
    assert.deepEqual(counts(), [0, 1])
    assert.equal(build.cellDone(bot, fb, gate), true)
  })
})
