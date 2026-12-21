'use strict'

// idkcraft-qphv.4: a built farm keeps itself — open gates shut, ring gaps
// retried hourly, a full barn chest tried again, one upkeep/census line.
// Same flat fake world as farmbuild.test.js; gates carry an open flag.

const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const fp = require('../src/farm-blueprint')
const farmbuild = require('../src/behaviours/farmbuild')
const doors = require('../src/doors')

function world() {
  const cells = new Map()
  const open = new Set()
  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
  return {
    cells,
    open,
    set(x, y, z, n) { cells.set(key(x, y, z), n) },
    blockAt(p) {
      const k = key(p.x, p.y, p.z)
      const fy = Math.floor(p.y)
      const name = cells.has(k) ? cells.get(k) : (fy === 63 ? 'grass_block' : fy < 63 ? 'dirt' : 'air')
      const b = { name, boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block', position: new Vec3(Math.floor(p.x), fy, Math.floor(p.z)) }
      if (name.endsWith('_fence_gate')) b.getProperties = () => ({ open: open.has(k) })
      return b
    },
  }
}

function mockBot(w) {
  const items = ['oak_planks', 'oak_fence', 'oak_fence_gate', 'oak_door', 'chest', 'wooden_hoe', 'water_bucket'].map((name) => ({ name, count: 64 }))
  let look = null
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    entities: {},
    world: { getBlock: () => null },
    inventory: { items: () => items },
    blockAt: (p) => w.blockAt(p),
    held: null,
    chats: [],
    chat: (m) => bot.chats.push(m),
    teleport: true,
    pathfinder: {
      isMoving: () => false,
      setGoal: (g) => {
        if (!bot.teleport || !g) return
        const t = g.pos || (typeof g.x === 'number' ? g : null)
        // GoalBlock / GoalNear range 0 (the gate stand) land on the cell
        const off = g.constructor.name === 'GoalBlock' || g.rangeSq === 0 ? -0.5 : g.rangeSq === 1 ? 0.5 : 1
        if (t) bot.entity.position = new Vec3(t.x + 0.5, (typeof t.y === 'number' ? t.y : 64), (t.z || 0) - off)
      },
    },
    shuts: 0,
    gateClicks: true,
    equip: async (it) => { bot.held = it.name },
    dig: async (b) => w.set(b.position.x, b.position.y, b.position.z, 'air'),
    placeBlock: async (ref, face) => w.set(ref.position.x + face.x, ref.position.y + face.y, ref.position.z + face.z, bot.held),
    activateBlock: async (b) => {
      const k = `${b.position.x},${b.position.y},${b.position.z}`
      if (b.name.endsWith('_fence_gate')) { bot.shuts++; if (bot.gateClicks) { if (w.open.has(k)) w.open.delete(k); else w.open.add(k) } return }
      if (bot.held && bot.held.endsWith('_hoe') && (b.name === 'dirt' || b.name === 'grass_block')) w.set(b.position.x, b.position.y, b.position.z, 'farmland')
    },
    lookAt: async (p) => { look = p },
    activateItem: async () => { if (bot.held === 'water_bucket' && look) w.set(look.x, look.y, look.z, 'water') },
  }
  return bot
}

const flush = () => new Promise((r) => setImmediate(r))
const quiet = async (fn) => {
  const logs = []
  const orig = console.log
  console.log = (m) => { logs.push(String(m)) }
  try { await fn() } finally { console.log = orig }
  return logs
}

const realNow = Date.now
afterEach(() => { Date.now = realNow })

// A built farm, then a fake clock (1 s per tick).
async function built() {
  const w = world()
  const bot = mockBot(w)
  const ctx = { step: 'farmbuild', stepStatus: 'running', home: null, castle: null, farmBuild: { ordered: true } }
  await quiet(async () => { for (let t = 0; t < 4000 && ctx.stepStatus === 'running'; t++) { farmbuild(bot, ctx); await flush() } })
  const fb = ctx.farmBuild
  assert.equal(fb.built, true)
  const clock = { now: realNow() }
  Date.now = () => clock.now
  const s = fb.site
  const at = (g) => ({ x: s.x + g.dx, y: s.y, z: s.z + g.dz })
  const ticks = async (n, until) => quiet(async () => {
    for (let t = 0; t < n && !(until && until()); t++) { ctx.stepStatus = 'running'; farmbuild(bot, ctx); await flush(); clock.now += 1000 }
  })
  return { w, bot, ctx, fb, s, clock, ticks, field: at(fp.FIELD_GATE), pen: at(fp.GATE) }
}
const k = (p) => `${p.x},${p.y},${p.z}`
const away = (bot, s) => { bot.entity.position = new Vec3(s.x - 20.5, 64, s.z - 20.5) }

describe('farm upkeep gate pass (qphv.4)', () => {
  it('walks to an open field gate and shuts it; feasible because of it, not after', async () => {
    const { w, bot, ctx, fb, s, ticks, field } = await built()
    fb.cropAt = Date.now()
    away(bot, s)
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), false)
    w.open.add(k(field))
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), true)
    const logs = await ticks(30, () => !w.open.has(k(field)) && !fb.fieldGate.shut)
    assert.ok(!w.open.has(k(field)), logs.join('\n'))
    assert.ok(logs.includes('field gate shut'), logs.join('\n'))
    fb.cropAt = Date.now()
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), false)
  })

  it('the pen gate too (pen.js routine)', async () => {
    const { w, bot, ctx, fb, s, ticks, pen } = await built()
    fb.cropAt = Date.now()
    away(bot, s)
    w.open.add(k(pen))
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), true)
    await ticks(30, () => !w.open.has(k(pen)))
    assert.ok(!w.open.has(k(pen)))
  })

  it('a held gate is not toggled', async () => {
    const { w, bot, s, ticks, field } = await built()
    away(bot, s)
    w.open.add(k(field))
    doors.holdGate(k(field), 60000)
    try {
      await ticks(10)
      assert.equal(bot.shuts, 0)
      assert.ok(w.open.has(k(field)))
    } finally { doors.releaseGate(k(field)) }
  })

  it('a body standing in the gate is walked out before any click', async () => {
    const { w, bot, ctx, fb, field } = await built()
    w.open.add(k(field))
    bot.entity.position = new Vec3(field.x + 0.5, field.y, field.z + 0.5)
    let clickedInside = false
    const click = bot.activateBlock
    bot.activateBlock = async (b) => {
      const p = bot.entity.position
      if (Math.floor(p.x) === field.x && Math.floor(p.z) === field.z) clickedInside = true
      return click(b)
    }
    await quiet(async () => { for (let t = 0; t < 5; t++) { ctx.stepStatus = 'running'; farmbuild(bot, ctx); await flush(); Date.now = ((n) => () => n)(Date.now() + 1000) } })
    assert.equal(clickedInside, false)
    assert.ok(fb.fieldGate)
  })

  it('a shut click that never takes: 3 tries, shut failed, crop cycle runs, step not failed', async () => {
    const { w, bot, ctx, fb, s, ticks, field } = await built()
    away(bot, s)
    bot.gateClicks = false
    w.open.add(k(field))
    fb.cropAt = 0
    const logs = await ticks(40, () => fb.cropAt > 0)
    assert.ok(logs.some((l) => l === 'field gate shut failed tries=3'), logs.join('\n'))
    assert.equal(bot.shuts, 3)
    assert.ok(fb.cropAt > 0, 'crop cycle ran')
    assert.ok(!String(ctx.stepStatus).startsWith('failed'), ctx.stepStatus)
  })

  it('an unreachable gate is skipped until the next pass; crop cycle runs', async () => {
    const { w, bot, fb, s, ticks, field } = await built()
    away(bot, s)
    bot.teleport = false
    w.open.add(k(field))
    fb.cropAt = 0
    const logs = await ticks(80, () => !!(fb.fieldGate && fb.fieldGate.shutRetryAt))
    assert.ok(logs.some((l) => l === 'field gate shut failed tries=0 why=no-path'), logs.slice(-5).join('\n'))
    assert.equal(bot.shuts, 0)
    assert.ok(fb.fieldGate.shutRetryAt > Date.now())
  })
})

describe('farm upkeep ring retry and barn chest (qphv.4)', () => {
  it('a broken pen fence is requeued and re-laid from the pack (regression)', async () => {
    const { w, ticks, fb, s } = await built()
    const c = fp.PLAN.find((x) => x.kind === 'fence' && x.phase === 'pen')
    w.set(s.x + c.dx, s.y + c.dy, s.z + c.dz, 'air')
    const logs = await ticks(200, () => w.cells.get(`${s.x + c.dx},${s.y + c.dy},${s.z + c.dz}`) === 'oak_fence' && fb.built)
    assert.ok(logs.some((l) => l.startsWith('farm own-dug') && l.includes('kind=fence')), logs.slice(-5).join('\n'))
    assert.equal(w.cells.get(`${s.x + c.dx},${s.y + c.dy},${s.z + c.dz}`), 'oak_fence')
  })

  it('a fence gap waits RING_RETRY_MS, then is retried and laid; no second retry inside the hour', async () => {
    const { w, bot, ctx, fb, s, clock, ticks } = await built()
    const i =fp.PLAN.findIndex((x) => x.kind === 'fence' && x.phase === 'pen')
    const c = fp.PLAN[i]
    const cell = `${s.x + c.dx},${s.y + c.dy},${s.z + c.dz}`
    w.set(s.x + c.dx, s.y + c.dy, s.z + c.dz, 'air')
    fb.gapKeys = [...(fb.gapKeys || []), `${cell}/fence`]
    fb.cropAt = Date.now()
    let logs = await ticks(5)
    assert.ok(!logs.some((l) => l.startsWith('farm own-dug')), logs.join('\n'))
    assert.ok(fb.gapKeys.includes(`${cell}/fence`))
    fb.cropAt = Date.now()
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), false)
    clock.now = fb.ringRetryAt
    fb.cropAt = Date.now()
    assert.equal(farmbuild.feasible({ time: 'day' }, bot, ctx), true) // a due ring retry schedules the step on its own
    logs = await ticks(200, () => w.cells.get(cell) === 'oak_fence' && fb.built)
    assert.ok(logs.some((l) => l.startsWith('farm upkeep ring retry cells=1')), logs.slice(-5).join('\n'))
    assert.equal(w.cells.get(cell), 'oak_fence')
    assert.ok(!fb.gapKeys.includes(`${cell}/fence`))
    // gaps again: kept until the next hour
    w.set(s.x + c.dx, s.y + c.dy, s.z + c.dz, 'air')
    fb.gapKeys.push(`${cell}/fence`)
    logs = await ticks(10)
    assert.ok(!logs.some((l) => l.startsWith('farm upkeep ring retry')), logs.join('\n'))
    assert.equal(fb.built, true)
    assert.ok(ctx.farmBuild.gapKeys.includes(`${cell}/fence`))
  })

  it('storeFull clears on the hourly timer', async () => {
    const { fb, clock, ticks } = await built()
    await ticks(1)
    fb.storeFull = true
    await ticks(2)
    assert.equal(fb.storeFull, true)
    clock.now = fb.ringRetryAt
    await ticks(1)
    assert.equal(fb.storeFull, false)
  })
})

describe('farm upkeep line and owner view (qphv.4)', () => {
  const cow = (bot, id, x, z, s) => { bot.entities[id] = { id, name: 'cow', position: new Vec3(s.x + x, 64, s.z + z), isValid: true } }
  it('known census per species; unloaded pen is ?; a drop behind a shut gate logs lost once', async () => {
    const { bot, fb, s, clock, ticks } = await built()
    fb.cropAt = Date.now()
    cow(bot, 1, 10.5, 3.5, s); cow(bot, 2, 11.5, 4.5, s); cow(bot, 3, 12.5, 5.5, s)
    const pick = (logs) => logs.filter((l) => l.startsWith('farm upkeep'))
    let logs = pick(await ticks(1))
    assert.ok(logs.some((l) => /^farm upkeep animals=3 cow=3 gatePen=shut gateField=shut gaps=\d+ hay=0$/.test(l)), logs.join('\n'))
    delete bot.entities[2]; delete bot.entities[3]
    clock.now += 10 * 60 * 1000
    logs = pick(await ticks(1))
    assert.equal(logs.filter((l) => /^farm upkeep animals lost was=3 now=1 gaps=\d+$/.test(l)).length, 1, logs.join('\n'))
    clock.now += 10 * 60 * 1000
    logs = pick(await ticks(1))
    assert.ok(!logs.some((l) => l.includes('lost')), logs.join('\n'))
    assert.ok(farmbuild.upkeepStatus(bot, fb).startsWith(', animals 1, open gates 0, gaps '))
    const read = bot.blockAt
    bot.blockAt = () => null
    clock.now += 10 * 60 * 1000
    logs = pick(await ticks(1))
    bot.blockAt = read
    assert.ok(logs.some((l) => /^farm upkeep animals=\? gatePen=\? gateField=\? /.test(l)), logs.join('\n'))
  })

  it('owner view without a census omits the count', () => {
    const fb = { site: { x: 0, y: 64, z: 0 }, built: true }
    const bot = { blockAt: () => null }
    assert.equal(farmbuild.upkeepStatus(bot, fb), ', open gates ?, gaps 0') // unread gates are not "shut"
  })
})
