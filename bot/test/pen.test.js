'use strict'

// idkcraft-qphv.3: lure animals into the built farm's pen with held food,
// shut the gate, count them. Flat fake world, teleporting pathfinder.

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const pen = require('../src/behaviours/pen')
const farmbuild = require('../src/behaviours/farmbuild')
const doors = require('../src/doors')

const SITE = { x: 0, y: 64, z: 0 }
const GATE = new Vec3(12, 64, 0)

let now = 1e9
const realNow = Date.now
beforeEach(() => { now = 1e9; Date.now = () => now })
afterEach(() => { Date.now = realNow; doors.releaseGate(`${GATE.x},${GATE.y},${GATE.z}`) })

function mk({ items = [['wheat', 16]], unloaded = null, gap = null } = {}) {
  let gateOpen = false
  const bot = {
    entity: { position: new Vec3(12.5, 64, -3.5) },
    entities: {},
    heldItem: null,
    chats: [],
    chat: (m) => bot.chats.push(m),
    inventory: { items: () => items.map(([name, count]) => ({ name, count })) },
    blockAt(p) {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
      if (unloaded && unloaded(x, y, z)) return null
      if (x === GATE.x && y === GATE.y && z === GATE.z) {
        return { name: 'oak_fence_gate', position: new Vec3(x, y, z), getProperties: () => ({ open: gateOpen }) }
      }
      const ring = y === 64 && x >= 8 && x <= 16 && z >= 0 && z <= 8 && (x === 8 || x === 16 || z === 0 || z === 8)
      if (ring && !(gap && gap(x, z))) return { name: 'oak_fence', position: new Vec3(x, y, z), boundingBox: 'block' }
      return { name: y < 64 ? 'grass_block' : 'air', position: new Vec3(x, y, z), boundingBox: y < 64 ? 'block' : 'empty' }
    },
    pathfinder: {
      goal: null,
      isMoving: () => false,
      setGoal(g) {
        bot.pathfinder.goal = g
        if (g) bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
      },
    },
    equip: async (it) => { bot.heldItem = { name: it.name } },
    unequip: async () => { bot.heldItem = null },
    activateBlock: async (b) => { if (b.name.endsWith('_fence_gate')) gateOpen = !gateOpen },
    setGate(v) { gateOpen = v },
    gateOpen: () => gateOpen,
  }
  return bot
}

const animal = (bot, id, name, x, z) => {
  const e = { id, name, position: new Vec3(x, 64, z), isValid: true }
  bot.entities[id] = e
  return e
}
// a tempted animal steps toward a body holding its food (and keeps going through the gate)
const follow = (bot, e, food, step = 3) => {
  if (!(bot.heldItem && bot.heldItem.name === food)) return
  const d = bot.entity.position.minus(e.position)
  const len = Math.hypot(d.x, d.z)
  if (len < 1.5) return
  const k = Math.min(1, step / len)
  e.position = new Vec3(e.position.x + d.x * k, 64, e.position.z + d.z * k)
}

const quiet = (fn) => {
  const logs = []
  const orig = console.log
  console.log = (m) => logs.push(String(m))
  try { fn(logs) } finally { console.log = orig }
  return logs
}
const flush = () => new Promise((r) => setImmediate(r))

async function run(bot, ctx, fb, n, each) {
  const logs = []
  for (let i = 0; i < n && ctx.stepStatus !== 'done'; i++) {
    logs.push(...quiet(() => pen.tick(bot, ctx, fb)))
    await flush()
    if (each) each()
    now += 1000
  }
  return logs
}

describe('pen census (qphv.3)', () => {
  it('counts table animals in the interior, ignores ring and outside, null when a corner is unread', () => {
    const bot = mk()
    const fb = { site: SITE, built: true }
    animal(bot, 1, 'cow', 10.5, 3.5)
    animal(bot, 2, 'pig', 14.2, 7.9)
    animal(bot, 3, 'cow', 8.5, 3.5) // on the ring
    animal(bot, 4, 'sheep', 20.5, 3.5) // outside
    animal(bot, 5, 'zombie', 11.5, 4.5) // not in the table
    assert.deepEqual(pen.census(bot, fb), { in: 2, by: { cow: 1, pig: 1 } })
    const cut = mk({ unloaded: (x, y, z) => x === 16 && z === 8 })
    assert.equal(pen.census(cut, fb), null)
  })
})

describe('pen lure (qphv.3)', () => {
  it('brings a following cow in, shuts the gate, logs, step done', async () => {
    const bot = mk()
    const ctx = {}
    const fb = { site: SITE, built: true }
    const cow = animal(bot, 7, 'cow', 20.5, -10.5)
    const logs = await run(bot, ctx, fb, 120, () => follow(bot, cow, 'wheat'))
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(bot.gateOpen(), false)
    assert.deepEqual(pen.census(bot, fb), { in: 1, by: { cow: 1 } })
    assert.ok(logs.some((l) => l.startsWith('pen lure start species=cow')), logs.join('\n'))
    assert.ok(logs.some((l) => /^pen lure done species=cow in=1/.test(l)), logs.join('\n'))
    assert.ok(bot.chats.every((c) => !/can't|cannot|sorry|refuse/i.test(c)))
  })

  it('picks by food table: pig with carrots, chicken with seeds, never a cow with only carrots', () => {
    const fb = { site: SITE, built: true }
    const carrots = mk({ items: [['carrot', 5]] })
    animal(carrots, 1, 'cow', 12.5, -4.5)
    assert.equal(pen.ready(carrots, fb), false)
    animal(carrots, 2, 'pig', 12.5, -20.5)
    quiet(() => pen.tick(carrots, {}, fb))
    assert.equal(fb.pen.ep.name, 'pig')
    const seeds = mk({ items: [['wheat_seeds', 5]] })
    const fb2 = { site: SITE, built: true }
    animal(seeds, 3, 'chicken', 5.5, -8.5)
    quiet(() => pen.tick(seeds, {}, fb2))
    assert.equal(fb2.pen.ep.name, 'chicken')
    assert.equal(fb2.pen.ep.food, 'wheat_seeds')
  })

  it('drops an animal that never follows within LURE_MAX_MS, shuts the gate, does not re-pick it', async () => {
    const bot = mk()
    const ctx = {}
    const fb = { site: SITE, built: true }
    animal(bot, 9, 'cow', 30.5, -20.5)
    const t0 = now
    bot.setGate(false)
    // the body walks through the gate: Baritone leaves it open
    const logs = await run(bot, ctx, fb, 400, () => { if (fb.pen.ep && fb.pen.ep.phase === 'lead') bot.setGate(true) })
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(now - t0 <= pen.LURE_MAX_MS + 60000, `took ${now - t0}`)
    assert.ok(logs.some((l) => /^pen lure drop species=cow why=(slow|timeout)/.test(l)), logs.join('\n'))
    assert.equal(bot.gateOpen(), false)
    assert.equal(pen.ready(bot, fb), false) // struck for 10 min
    now += 11 * 60 * 1000
    assert.equal(pen.ready(bot, fb), true)
  })

  it('a target that vanishes mid-episode exits, shuts the gate, step done', async () => {
    const bot = mk()
    const ctx = {}
    const fb = { site: SITE, built: true }
    const cow = animal(bot, 4, 'cow', 12.5, -12.5)
    quiet(() => pen.tick(bot, ctx, fb))
    bot.setGate(true)
    cow.isValid = false
    const logs = await run(bot, ctx, fb, 30)
    assert.ok(logs.some((l) => l === 'pen lure drop species=cow why=lost'), logs.join('\n'))
    assert.equal(bot.gateOpen(), false)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('a tick with the gate open and no episode shuts it first', async () => {
    const bot = mk({ items: [] })
    const ctx = {}
    const fb = { site: SITE, built: true }
    bot.setGate(true)
    assert.equal(pen.ready(bot, fb), true)
    const logs = quiet(() => assert.equal(pen.tick(bot, ctx, fb), true)) // walks into reach
    logs.push(...quiet(() => assert.equal(pen.tick(bot, ctx, fb), true))) // clicks
    await flush()
    assert.equal(bot.gateOpen(), false)
    now += 3000
    logs.push(...quiet(() => pen.tick(bot, ctx, fb)))
    assert.ok(logs.includes('pen gate shut'))
    assert.equal(fb.pen.shut, null)
  })

  it('never shuts the gate on a body standing in the doorway (Codex)', async () => {
    const bot = mk({ items: [] })
    const fb = { site: SITE, built: true }
    bot.entity.position = new Vec3(12.5, 64, 0.5)
    bot.pathfinder.setGoal = (g) => { bot.pathfinder.goal = g } // goal set, body not moved yet
    bot.setGate(true)
    quiet(() => pen.tick(bot, {}, fb))
    await flush()
    assert.equal(bot.gateOpen(), true)
    assert.equal(bot.pathfinder.goal.z, -2)
  })

  it('a pen ring with a hole lures nothing; a gate that will not shut backs off (Codex)', () => {
    const holed = mk({ gap: (x, z) => x === 16 && z === 4 })
    animal(holed, 1, 'cow', 12.5, -10.5)
    assert.equal(pen.ready(holed, { site: SITE, built: true }), false)
    const stuck = mk({ items: [] })
    stuck.activateBlock = async () => {}
    stuck.entity.position = new Vec3(12.5, 64, -2.5)
    stuck.setGate(true)
    const fb = { site: SITE, built: true }
    quiet(() => { for (let i = 0; i < 12; i++) { pen.tick(stuck, {}, fb); now += 2500 } })
    assert.ok(fb.pen.shutRetryAt > now)
    assert.equal(pen.ready(stuck, fb), false)
    assert.equal(pen.tick(stuck, {}, fb), false)
  })
})

describe('pen gate hold in doors.js (qphv.3)', () => {
  it('the closer leaves a held gate open and shuts it after expiry', async () => {
    const bot = mk()
    bot.entity.position = new Vec3(12.5, 64, -2.5)
    bot.setGate(true)
    const ctx = { doorOpened: new Map([['12,64,0', { x: 12, y: 64, z: 0, seen: true }]]) }
    doors.holdGate('12,64,0', 10000)
    doors.doorReflex(bot, ctx)
    await flush()
    assert.equal(bot.gateOpen(), true)
    now += 11000
    doors.doorReflex(bot, ctx)
    await flush()
    assert.equal(bot.gateOpen(), false)
  })
})

describe('farmbuild.feasible with the pen (qphv.3)', () => {
  const day = { time: 'day' }
  const built = () => ({ site: SITE, built: true, cropAt: now, kind: 'farm' })
  it('true with a lurable animal and its food (also dry), false otherwise, pure', () => {
    const bot = mk()
    animal(bot, 1, 'cow', 12.5, -10.5)
    const ctx = { farmBuild: built() }
    const before = JSON.stringify(ctx)
    assert.equal(farmbuild.feasible(day, bot, ctx), true)
    assert.equal(farmbuild.feasible(day, bot, ctx), true)
    assert.equal(JSON.stringify(ctx), before)
    const dryCtx = { farmBuild: { ...built(), dryKeys: ['x'], dryRetryAt: now + 1e6 } }
    assert.equal(farmbuild.feasible(day, bot, dryCtx), true)
    const nofood = mk({ items: [] })
    animal(nofood, 1, 'cow', 12.5, -10.5)
    assert.equal(pen.ready(nofood, built()), false)
    assert.equal(pen.ready(mk(), built()), false) // no animal
    const full = mk()
    for (let i = 0; i < 4; i++) animal(full, i, 'cow', 10.5 + i, 4.5)
    animal(full, 9, 'cow', 12.5, -10.5)
    assert.equal(pen.ready(full, built()), false)
  })
})
