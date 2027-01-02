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

describe('pen lead fallback (qphv.10)', () => {
  const acquire = require('../src/behaviours/acquire')
  const realAcquire = acquire.acquire
  afterEach(() => { acquire.acquire = realAcquire })
  const fb0 = () => ({ site: SITE, built: true })
  // a lead use attaches (lead -1) or releases (lead back: an instant pickup); a leashed animal is pulled after the body
  const leash = (bot, inv, ok = () => true) => {
    bot.uses = 0
    bot.activateEntity = async (e) => {
      bot.uses++
      if (e.leashed) { e.leashed = false; inv.find((i) => i[0] === 'lead')[1]++; return }
      const s = inv.find((i) => i[0] === 'lead')
      if (ok() && bot.heldItem && bot.heldItem.name === 'lead' && s[1] > 0) { s[1]--; e.leashed = true }
    }
  }
  const pull = (bot, e) => {
    if (!e.leashed) return
    const d = bot.entity.position.minus(e.position)
    const len = Math.hypot(d.x, d.z)
    if (len > 2) e.position = new Vec3(e.position.x + d.x * (1 - 2 / len), 64, e.position.z + d.z * (1 - 2 / len))
  }

  it('a lure-struck cow + a lead: attach, into the pen, released, lead back, gate shut, lead done', async () => {
    const inv = [['wheat', 16], ['lead', 1]]
    const bot = mk({ items: inv })
    leash(bot, inv)
    const ctx = {}
    const fb = fb0()
    const cow = animal(bot, 7, 'cow', 20.5, -10.5)
    fb.pen = { struck: { 7: now + 600000 } }
    assert.equal(pen.ready(bot, fb), true)
    const logs = await run(bot, ctx, fb, 200, () => { pull(bot, cow); if (fb.pen.ep && fb.pen.ep.phase === 'walk') bot.setGate(true) })
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(logs.includes('pen lead attach species=cow'), logs.join('\n'))
    assert.ok(logs.some((l) => /^pen lead done species=cow in=1/.test(l)), logs.join('\n'))
    assert.equal(cow.leashed, false)
    assert.equal(inv[1][1], 1)
    assert.equal(bot.gateOpen(), false)
    assert.deepEqual(bot.chats, ['on my own: led a cow to the pen'])
  })

  it('an animal tied to a fence knot is never led off (Codex)', () => {
    const bot = mk({ items: [['lead', 1]] })
    animal(bot, 3, 'cow', 12.5, -10.5)
    bot.entities[9] = { id: 9, name: 'leash_knot', position: new Vec3(13.5, 64, -9.5) }
    assert.equal(pen.ready(bot, fb0()), false)
  })

  it('no food for the animal at all + a lead: the same route', async () => {
    const inv = [['lead', 1]]
    const bot = mk({ items: inv })
    leash(bot, inv)
    const realChest = acquire.fromChest
    acquire.fromChest = () => 'none'
    const ctx = {}
    const fb = fb0()
    const pig = animal(bot, 3, 'pig', 4.5, -12.5)
    try {
      const logs = await run(bot, ctx, fb, 200, () => pull(bot, pig))
      assert.equal(ctx.stepStatus, 'done')
      assert.ok(logs.some((l) => /^pen lead done species=pig in=1/.test(l)), logs.join('\n'))
      assert.equal(inv[0][1], 1)
    } finally { acquire.fromChest = realChest }
  })

  it('no lead and acquire cannot make one: no attempt, no chat, the crop cycle runs', () => {
    const bot = mk({ items: [] })
    let asked = 0
    acquire.acquire = () => { asked++; return 'running' }
    const realChest = acquire.fromChest
    acquire.fromChest = () => 'none'
    try {
      animal(bot, 3, 'cow', 12.5, -10.5)
      const fb = fb0()
      const logs = quiet(() => assert.equal(pen.tick(bot, {}, fb), false))
      assert.equal(asked, 0) // no string/slime: no acquire hunt holding the body
      assert.equal(fb.pen.ep, undefined)
      assert.deepEqual(bot.chats, [])
      assert.ok(logs.some((l) => l === 'pen lead skip species=cow why=failed:no-materials'), logs.join('\n'))
      now += 30 * 60 * 1000
      assert.equal(pen.tick(bot, {}, fb), false) // backed off for the hour
      // materials in the pack: acquire crafts
      const rich = mk({ items: [['string', 4], ['slime_ball', 1]] })
      animal(rich, 3, 'cow', 12.5, -10.5)
      quiet(() => assert.equal(pen.tick(rich, {}, fb0()), true))
      assert.equal(asked, 1)
    } finally { acquire.fromChest = realChest }
  })

  it('attach never confirms: two tries, animal struck, step done', async () => {
    const inv = [['wheat', 16], ['lead', 1]]
    const bot = mk({ items: inv })
    leash(bot, inv, () => false)
    const ctx = {}
    const fb = fb0()
    animal(bot, 7, 'cow', 12.5, -10.5)
    fb.pen = { struck: { 7: now + 600000 } }
    const logs = await run(bot, ctx, fb, 60)
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(bot.uses, 2)
    assert.ok(logs.includes('pen lead drop species=cow why=unconfirmed'), logs.join('\n'))
    assert.ok(fb.pen.leadStruck[7] > now)
    assert.equal(pen.ready(bot, fb), false)
  })

  it('leash snaps mid-walk: the lead is picked up, animal dropped, gate shut', async () => {
    const inv = [['wheat', 16], ['lead', 1]]
    const bot = mk({ items: inv })
    leash(bot, inv)
    const ctx = {}
    const fb = fb0()
    const cow = animal(bot, 7, 'cow', 12.5, -10.5)
    fb.pen = { struck: { 7: now + 600000 } }
    const logs = await run(bot, ctx, fb, 120, () => {
      const ep = fb.pen.ep
      if (ep && ep.phase === 'walk') { bot.setGate(true); cow.leashed = false; cow.position = new Vec3(12.5, 64, -30.5) }
      if (ctx.loot && inv[1][1] === 0) inv[1][1] = 1 // the loot reflex walks onto the dropped lead
    })
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(logs.includes('pen lead drop species=cow why=snapped'), logs.join('\n'))
    assert.equal(inv[1][1], 1)
    assert.equal(bot.gateOpen(), false)
    assert.deepEqual(bot.chats, [])
  })

  it('episode cap while attached: one release use, exit, gate shut, inside the bounds', async () => {
    const inv = [['wheat', 16], ['lead', 1]]
    const bot = mk({ items: inv })
    leash(bot, inv)
    const set = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = (g) => { if (g && g.z > 0) bot.pathfinder.goal = g; else set(g) } // never reaches the stand
    const ctx = {}
    const fb = fb0()
    const cow = animal(bot, 7, 'cow', 12.5, -10.5)
    fb.pen = { struck: { 7: now + 600000 } }
    const t0 = now
    const logs = await run(bot, ctx, fb, 400, () => { pull(bot, cow); if (fb.pen.ep && fb.pen.ep.phase === 'walk') bot.setGate(true) })
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(now - t0 <= pen.LURE_MAX_MS + 60000, `took ${now - t0}`)
    assert.ok(logs.some((l) => /^pen lead drop species=cow why=(timeout|no-path)$/.test(l)), logs.join('\n'))
    assert.equal(bot.uses, 2) // attach + one release
    assert.equal(cow.leashed, false)
    assert.equal(bot.gateOpen(), false)
  })
})

describe('pen breeding (qphv.9)', () => {
  const fb0 = () => ({ site: SITE, built: true })
  // feeding lowers the stack only while ok(bot) says the server accepts it
  const feeder = (bot, inv, ok = () => true) => {
    bot.fedIds = []
    bot.activateEntity = async (e) => {
      if (!ok(bot)) return
      const s = inv.find((i) => bot.heldItem && i[0] === bot.heldItem.name)
      if (s && s[1] > 0) { s[1]--; bot.fedIds.push(e.id) }
    }
  }
  const countClicks = (bot) => {
    const orig = bot.activateBlock
    bot.clicks = 0
    bot.activateBlock = async (b) => { bot.clicks++; return orig(b) }
  }

  it('two cows + wheat with bread met: fed over the fence, no gate toggles, cooldown holds', async () => {
    const inv = [['wheat', 2], ['bread', 4]]
    const bot = mk({ items: inv })
    feeder(bot, inv)
    countClicks(bot)
    const ctx = {}
    const fb = fb0()
    animal(bot, 1, 'cow', 10.5, 1.5)
    animal(bot, 2, 'cow', 11.5, 1.5)
    assert.equal(pen.ready(bot, fb), true)
    const logs = await run(bot, ctx, fb, 40)
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(bot.fedIds.sort(), [1, 2])
    assert.equal(bot.clicks, 0)
    assert.ok(logs.some((l) => /^pen breed species=cow fed=2 in=2 via=fence$/.test(l)), logs.join('\n'))
    assert.ok(fb.pen.breedAt.cow > now)
    assert.deepEqual(bot.chats, ['on my own: fed the cows'])
    inv[0][1] = 16
    assert.equal(pen.ready(bot, fb), false)
    ctx.stepStatus = null
    assert.equal(quiet(() => assert.equal(pen.tick(bot, ctx, fb), false)).some((l) => l.startsWith('pen breed')), false)
  })

  it('feeds one pig or a pair with different vegetables without repeating either pig', async () => {
    for (const n of [1, 2]) {
      const inv = [['carrot', 1], ['potato', 1]]
      const bot = mk({ items: inv }), fb = fb0()
      feeder(bot, inv)
      for (let i = 0; i < n; i++) animal(bot, i + 1, 'pig', 10.5 + i, 1.5)
      assert.ok(pen.ready(bot, fb))
      await run(bot, {}, fb, 40)
      assert.deepEqual(bot.fedIds.sort(), n === 1 ? [1] : [1, 2])
      assert.ok(fb.pen.breedAt.pig > now)
    }
  })

  it('food table: pigs with carrots and chickens with seeds breed, cows with carrots do not', () => {
    const pigs = mk({ items: [['carrot', 4]] })
    animal(pigs, 1, 'pig', 10.5, 2.5)
    animal(pigs, 2, 'pig', 13.5, 2.5)
    const fb = fb0()
    assert.equal(pen.ready(pigs, fb), true)
    quiet(() => pen.tick(pigs, {}, fb))
    assert.equal(fb.pen.breed.name, 'pig')
    const hens = mk({ items: [['wheat_seeds', 4]] })
    animal(hens, 1, 'chicken', 10.5, 2.5)
    animal(hens, 2, 'chicken', 13.5, 2.5)
    const fb2 = fb0()
    quiet(() => pen.tick(hens, {}, fb2))
    assert.equal(fb2.pen.breed.food, 'wheat_seeds')
    const cows = mk({ items: [['carrot', 4]] })
    animal(cows, 1, 'cow', 10.5, 2.5)
    animal(cows, 2, 'cow', 13.5, 2.5)
    assert.equal(pen.ready(cows, fb0()), false)
    const mixed = mk({ items: [['carrot', 1], ['potato', 5]] }) // Codex: the variant with two wins
    animal(mixed, 1, 'pig', 10.5, 2.5)
    animal(mixed, 2, 'pig', 13.5, 2.5)
    const fb3 = fb0()
    quiet(() => pen.tick(mixed, {}, fb3))
    assert.equal(fb3.pen.breed.food, 'potato')
  })

  it('a late inventory update credits the animal it came from, not the next one (Codex)', async () => {
    const inv = [['wheat', 4], ['bread', 4]]
    const bot = mk({ items: inv })
    bot.fedIds = []
    let first = true
    bot.activateEntity = async (e) => {
      if (first) { first = false; setTimeout(() => { inv[0][1]--; bot.fedIds.push(e.id) }, 0); return }
      inv[0][1]--
      bot.fedIds.push(e.id)
    }
    const ctx = {}
    const fb = fb0()
    animal(bot, 1, 'cow', 10.5, 1.5)
    animal(bot, 2, 'cow', 11.5, 1.5)
    // hold the first update back past the settle window
    const realSet = global.setTimeout
    const held = []
    global.setTimeout = (fn) => { held.push(fn); return 0 }
    let logs
    try {
      logs = await run(bot, ctx, fb, 6)
      held.forEach((fn) => fn())
      logs.push(...await run(bot, ctx, fb, 30))
    } finally { global.setTimeout = realSet }
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(logs.some((l) => /^pen breed species=cow fed=2 /.test(l)), logs.join('\n'))
    assert.deepEqual(fb.pen.breed, null)
  })

  it('unconfirmed over the fence: goes in through the gate, feeds, comes out, gate shut (via=inside)', async () => {
    const inv = [['wheat', 8], ['bread', 4]]
    const bot = mk({ items: inv })
    const fb = fb0()
    feeder(bot, inv, (b) => { const p = b.entity.position; return p.z > 0.9 && p.z < 8 && p.x > 8.9 && p.x < 16 })
    const ctx = {}
    animal(bot, 1, 'cow', 10.5, 1.5)
    animal(bot, 2, 'cow', 11.5, 1.5)
    // the body walking in leaves the gate open (Baritone through a gate)
    let entered = false
    const logs = await run(bot, ctx, fb, 120, () => {
      if (!entered && fb.pen.breed?.via === 'inside') { bot.setGate(true); entered = true }
    })
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(logs.some((l) => /^pen breed species=cow fed=2 in=2 via=inside$/.test(l)), logs.join('\n'))
    assert.equal(bot.gateOpen(), false)
  })

  it('animals never come and the inside walk is stuck: bounded, step done, why=stuck', async () => {
    const inv = [['wheat', 8], ['bread', 4]]
    const bot = mk({ items: inv })
    feeder(bot, inv)
    const set = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = (g) => { if (g && g.z > 0 && g.z < 8 && g.x > 8 && g.x < 16) bot.pathfinder.goal = g; else set(g) }
    const fb = fb0()
    const ctx = {}
    animal(bot, 1, 'cow', 12.5, 4.5)
    animal(bot, 2, 'cow', 12.5, 5.5)
    const t0 = now
    const logs = await run(bot, ctx, fb, 400)
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(now - t0 <= pen.BREED_MAX_MS + 60000, `took ${now - t0}`)
    assert.ok(logs.includes('pen breed skip species=cow why=stuck'), logs.join('\n'))
    assert.equal(bot.fedIds.length, 0)
  })

  it('no breed at PEN_CAP or with one animal of a species', () => {
    const full = mk({ items: [['wheat', 16], ['bread', 4]] })
    for (let i = 0; i < pen.PEN_CAP; i++) animal(full, i, 'cow', 9.5 + (i % 6), 1.5 + Math.floor(i / 6))
    assert.equal(pen.ready(full, fb0()), false)
    const one = mk({ items: [['wheat', 16], ['bread', 4]] })
    animal(one, 1, 'cow', 10.5, 2.5)
    animal(one, 2, 'pig', 12.5, 2.5)
    assert.equal(pen.ready(one, fb0()), false)
  })

  it('bread below BREAD_KEEP with only wheat: no breed (cropTick bread first)', () => {
    const bot = mk({ items: [['wheat', 16], ['bread', 1]] })
    animal(bot, 1, 'cow', 10.5, 2.5)
    animal(bot, 2, 'cow', 12.5, 2.5)
    assert.equal(pen.ready(bot, fb0()), false)
    assert.equal(quiet(() => assert.equal(pen.tick(bot, {}, fb0()), false)).some((l) => l.startsWith('pen breed')), false)
  })
})

it('allows long field trips only while closing distance, with a three-minute cap', () => {
  const bot = mk()
  bot.pathfinder = { setGoal (goal) { this.goal = goal } }
  for (const [key, distances, expected] of [
    ['farm-field', [245, 132, 44, 2], [true, true, true, false]],
    ['farm-field', [245, 132, 131], [true, true, 'stuck']],
    ['farm-field', [245, 200, 150, 100], [true, true, true, 'stuck']],
    ['pasture', [130, 77, 42, 2], [true, true, true, false]],
    ['pasture', [130, 128], [true, 'stuck']],
    ['pen-gate', [107, 8, 2], [true, true, false]],
    ['pen-gate', [9, 8], [true, 'stuck']],
    ['farm-barn', [245, 132], [true, 'stuck']],
  ]) {
    const fb = {}
    assert.deepEqual(distances.map(x => {
      bot.entity.position = new Vec3(x, 64, 0)
      now += 61000
      return pen.walk(bot, fb, key, SITE, 4)
    }), expected)
  }
})

it('resumes a displaced farm walk without renewing its timeout', () => {
  const pf = { setGoal (goal) { this.goal = goal } }
  const bot = { entity: { position: new Vec3(50, 64, 0) }, pathfinder: pf }
  const fb = {}
  const walk = () => pen.walk(bot, fb, 'farm-field', SITE, 4)
  assert.equal(walk(), true)
  const field = pf.goal
  walk()
  assert.equal(pf.goal, field)
  now += 10000
  pf.goal = { escape: true }
  assert.equal(walk(), true)
  assert.deepEqual(pf.goal, field)
  now += 51000
  assert.equal(walk(), 'stuck')
})

for (const key of ['farm-field', 'pasture']) it(`allows one fresh ${key} trip after a long interruption replaced the goal`, () => {
  const bot = mk()
  bot.entity.position = new Vec3(285, 64, 0)
  const pf = bot.pathfinder = { setGoal (goal) { this.goal = goal } }
  const fb = {}
  const walk = () => pen.walk(bot, fb, key, SITE, 4)
  assert.equal(walk(), true)
  const field = pf.goal
  for (const expected of [true, 'stuck']) {
    pf.goal = { home: true }
    now += 295000
    assert.equal(walk(), expected)
    if (expected === true) assert.deepEqual(pf.goal, field)
  }
})

it('a return home can run out the approach clock in less than a minute', () => {
  const bot = mk()
  bot.entity.position = new Vec3(110, 64, 0)
  const pf = bot.pathfinder = { setGoal (goal) { this.goal = goal } }
  const fb = {}
  const walk = () => pen.walk(bot, fb, 'pasture', SITE, 12)
  assert.equal(walk(), true)
  now += 45000
  bot.entity.position = new Vec3(19, 64, 0)
  assert.equal(walk(), true)
  pf.goal = null
  bot.entity.position = new Vec3(110, 64, 0)
  now += 30000
  assert.equal(walk(), true)
  assert.ok(pf.goal)
  now += 61000
  assert.equal(walk(), 'stuck')
})

it('retries a displaced field walk after the minute timer expires before the trip cap', () => {
  const bot = mk()
  bot.entity.position = new Vec3(185, 64, 0)
  const pf = bot.pathfinder = { setGoal (goal) { this.goal = goal } }
  const fb = {}
  const walk = () => pen.walk(bot, fb, 'farm-field', SITE, 4)
  assert.equal(walk(), true)
  const field = pf.goal
  pf.goal = null
  now += 80000
  assert.equal(walk(), true)
  assert.deepEqual(pf.goal, field)
  now += 61000
  assert.equal(walk(), 'stuck')
})

describe('Baritone farm flock', () => {
  const prior = process.env.BOT_BODY
  beforeEach(() => { process.env.BOT_BODY = 'baritone' })
  afterEach(() => {
    if (prior === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prior
  })
  const setup = (inv, size) => {
    const bot = mk({ items: inv })
    bot.food = 20
    const fb = { site: SITE, built: true }
    const ctx = { farmBuild: fb, step: 'farmbuild' }
    for (let id = 1; id <= size; id++) animal(bot, id, 'sheep', 10.5 + id % 2, 1.5)
    return { bot, fb, ctx }
  }
  it('feeds managed adult pairs before a nearby baby, including mixed golden foods or fish', async () => {
    for (const [name, first, second] of [['horse', 'golden_carrot', 'golden_apple'], ['donkey', 'golden_carrot', 'golden_apple'], ['cat', 'cod', 'salmon']]) {
      const inv = [[first, 1], [second, 1]]
      const { bot, fb, ctx } = setup(inv, 0)
      for (let id = 1; id <= 3; id++) {
        const e = animal(bot, id, name, 13.5 - id, 1.5)
        e.tamed = true
        e.baby = id === 1
      }
      const fed = []
      bot.activateEntity = async e => {
        fed.push([e.id, bot.heldItem.name])
        inv.find(([name]) => name === bot.heldItem.name)[1]--
      }
      assert.equal(pen.ready(bot, fb), true)
      await run(bot, ctx, fb, 50)
      assert.deepEqual(fed, [[2, first], [3, second]])
      assert.ok(fb.pen.breedAt[name] > now)
    }
  })

  it('feeds a lone managed animal without exceeding pen capacity', async () => {
    for (const n of [1, pen.PEN_CAP]) {
      const inv = [['rotten_flesh', 2]]
      const { bot, fb, ctx } = setup(inv, 0)
      for (let i = 0; i < n; i++) animal(bot, i + 1, 'wolf', 11.5, 1.5).tamed = true
      bot.activateEntity = async () => { inv[0][1]-- }
      assert.equal(pen.census(bot, fb).in, n)
      assert.equal(pen.ready(bot, fb), n === 1)
      if (n === 1) {
        await run(bot, ctx, fb, 30)
        assert.equal(inv[0][1], 1)
        assert.equal(pen.ready(bot, fb), false)
      }
    }
  })

  it('requires a nearby pasture census and yields generic lures to the attending peer', t => {
    const { bot, fb, ctx } = setup([['wheat', 1]], 0)
    fb.site = { ...SITE, x: 8 }
    fb.pasture = true
    animal(bot, 6, 'sheep', 20.5, -10.5)
    bot.entity.position = new Vec3(60, 64, 0)
    assert.equal(pen.census(bot, fb), null)
    assert.equal(pen.ready(bot, fb), false)
    assert.equal(pen.tick(bot, ctx, fb), false)
    bot.entity.position = GATE.offset(0, 0, -3)
    t.mock.method(require('../src/fleet-castle'), 'roster', () => ['first', 'second'])
    bot.username = 'second'
    bot.players = { first: { entity: { position: GATE } } }
    assert.equal(pen.census(bot, fb).in, 0)
    assert.equal(pen.ready(bot, fb), false)
    assert.equal(pen.tick(bot, ctx, fb), false)
    delete bot.players.first
    assert.equal(pen.ready(bot, fb), true)
  })

  it('reapproaches a lagging sheep without drawing residents through the gate', () => {
    const { bot, fb, ctx } = setup([['wheat', 1]], 1)
    fb.site = { ...SITE, x: 8 }
    fb.pasture = true
    animal(bot, 6, 'sheep', 12.5, -6.5)
    bot.entity.position = GATE.offset(0.5, 0, -1.5)
    fb.pen = { ep: { id: 6, name: 'sheep', food: 'wheat', phase: 'lead', start: now, returns: 0 } }
    pen.tick(bot, ctx, fb)
    now += pen.LURE_WAIT_MS + 1
    pen.tick(bot, ctx, fb)
    assert.equal(fb.pen.ep.phase, 'approach')
    assert.ok(bot.entity.position.z < 0)
    assert.equal(doors.held('12,64,0'), false)
  })

  it('retries a nearby sheep that walked back out once within the original time limit', () => {
    const { bot, fb, ctx } = setup([['wheat', 1]], 0)
    fb.site = { ...SITE, x: 8 }
    fb.pasture = true
    bot.entity.position = GATE.offset(0.5, 0, -2)
    bot.setGate(false)
    animal(bot, 6, 'sheep', 12.5, -3)
    const start = now - 26000
    fb.pen = { done: { id: 6, name: 'sheep', food: 'wheat', phase: 'exit', start, returns: 0, aligned: true } }
    const failed = fb.pen.done
    pen.tick(bot, ctx, fb)
    assert.ok(!fb.pen.ep) // failed approach never reached the pen
    fb.pen.done = { ...failed, settleAt: now - 5000 }
    pen.tick(bot, ctx, fb)
    assert.equal(fb.pen.ep.phase, 'approach')
    assert.equal(fb.pen.ep.start, start)
    assert.ok(!fb.pen.ep.aligned)
    fb.pen.done = { ...fb.pen.ep, phase: 'exit', settleAt: now }
    fb.pen.ep = null
    pen.tick(bot, ctx, fb)
    assert.equal(fb.pen.ep, null)
  })

  it('draws a distant sheep past the gate and puts wheat away before walking out', () => {
    const { bot, fb, ctx } = setup([['wheat', 1]], 0)
    fb.site = { ...SITE, x: 8 }
    fb.pasture = true
    const sheep = animal(bot, 6, 'sheep', 12.5, 1.5)
    bot.entity.position = GATE.offset(0.5, 0, 1.5)
    bot.heldItem = { name: 'wheat' }
    fb.pen = { ep: { id: 6, name: 'sheep', food: 'wheat', phase: 'lead', start: now - 30000, leadAt: now - 25000 } }
    pen.tick(bot, ctx, fb)
    assert.equal(fb.pen.ep.phase, 'lead')
    assert.ok(bot.entity.position.z > 5)
    sheep.position = GATE.offset(0.5, 0, 4.5)
    now += 1000
    pen.tick(bot, ctx, fb)
    assert.equal(bot.heldItem, null)
    now += 1000
    pen.tick(bot, ctx, fb)
    assert.ok(bot.entity.position.z > 5)
    now += 1000
    pen.tick(bot, ctx, fb)
    assert.ok(bot.entity.position.z < 0)
  })

  it('prefers a sheep founder to a closer cow, even with four mixed residents', async () => {
    const { bot, fb, ctx } = setup([['wheat', 1]], 1)
    for (let i = 2; i < 5; i++) animal(bot, i, 'pig', 11.5, 2.5)
    animal(bot, 5, 'cow', 12.5, -2.5)
    const sheep = animal(bot, 6, 'sheep', 20.5, -10.5)
    assert.equal(farmbuild.flockReady(bot, ctx), true)
    await run(bot, ctx, fb, 100, () => follow(bot, sheep, 'wheat'))
    assert.equal(pen.census(bot, fb).by.sheep, 2)
    assert.equal(bot.gateOpen(), false)
  })

  it('skips unknown and empty wheat stores but follows a positive peer sighting', () => {
    const { bot, ctx, fb } = setup([], 2)
    ctx.chests = [{ x: 20, y: 64, z: 0 }, { x: 21, y: 64, z: 0, contents: {} }]
    quiet(() => pen.tick(bot, ctx, fb))
    assert.ok(fb.pen.wheatAt > Date.now())
    fb.pen.wheatAt = 0
    ctx.peerChests = [{ x: 30, y: 64, z: 0, contents: { wheat: 3 }, at: Date.now() }]
    quiet(() => pen.tick(bot, ctx, fb))
    assert.equal(bot.pathfinder.goal.x, 30)
  })

  it('draws wheat for three pairs before feeding each sheep once', async t => {
    const inv = [['wheat', 1]]
    const { bot, ctx, fb } = setup(inv, 6)
    const fed = []
    const calls = []
    t.mock.method(require('../src/behaviours/acquire'), 'fromChest', (_, __, names, n) => {
      calls.push([names, n])
      inv[0][1] = n
      return 'running'
    })
    bot.activateEntity = async e => { fed.push(e.id); inv[0][1]-- }
    assert.equal(require('../src/behaviours/farm').feedReady(bot, ctx), null)
    const logs = await run(bot, ctx, fb, 60)
    assert.deepEqual(calls, [[['wheat'], 6]])
    assert.deepEqual(fed.sort(), [1, 2, 3, 4, 5, 6])
    assert.ok(logs.some(l => l.includes('pen breed species=sheep fed=6 in=6')))
    assert.equal(fb.pen.breedAt.sheep > now, true)
    assert.equal(bot.gateOpen(), false)
  })

  it('only one more pair at nineteen residents, none after the newborn appears', async () => {
    const inv = [['wheat', 32], ['shears', 1]]
    const { bot, fb, ctx } = setup(inv, 19)
    bot.activateEntity = async () => { inv[0][1]-- }
    await run(bot, ctx, fb, 40)
    assert.equal(inv[0][1], 30)
    animal(bot, 20, 'sheep', 10.5, 1.5)
    now += pen.BREED_COOLDOWN_MS + 1000
    fb.pen.shearAt = now + 10000
    assert.equal(farmbuild.flockReady(bot, ctx), false)
    assert.equal(pen.ready(bot, fb), false)
  })

  it('lines up on top of raised grass outside the pen', () => {
    const { bot, fb, ctx } = setup([['wheat', 1]], 0)
    animal(bot, 6, 'sheep', 12.5, -4.5)
    bot.entity.position = GATE.offset(0.5, 0, -3.5)
    fb.pen = { ep: { id: 6, name: 'sheep', food: 'wheat', phase: 'lead', start: now, returns: 0 } }
    const block = bot.blockAt
    bot.blockAt = p => p.equals(new Vec3(12, 64, -2)) ? { name: 'grass_block', boundingBox: 'block' } : block(p)
    pen.tick(bot, ctx, fb)
    assert.deepEqual(bot.entity.position, new Vec3(12.5, 65, -1.5))
  })

  it('waits for the body to clear the gate before closing', () => {
    const { bot, fb, ctx } = setup([['shears', 1]], 1)
    fb.pen = { breed: { phase: 'exit', start: now } }
    bot.entity.position = new Vec3(12.5, 64, -0.2)
    bot.setGate(true)
    bot.pathfinder.setGoal = g => { bot.pathfinder.goal = g }
    pen.tick(bot, ctx, fb)
    pen.tick(bot, ctx, fb)
    assert.equal(bot.gateOpen(), true)
  })

  for (const phase of ['breed', 'ep']) it('shuts after ' + phase + ' without walking into raised grass beyond the gate', () => {
    const { bot, fb, ctx } = setup([['shears', 1]], 1)
    fb.pen = { [phase]: { phase: 'exit', start: now } }
    bot.entity.position = new Vec3(12.5, 64, -0.5)
    bot.setGate(true)
    const block = bot.blockAt
    bot.blockAt = p => p.equals(new Vec3(12, 64, -2)) ? { name: 'grass_block', boundingBox: 'block' } : block(p)
    bot.pathfinder.setGoal = g => { bot.pathfinder.goal = g }
    for (let i = 0; i < 2; i++) {
      pen.tick(bot, ctx, fb)
      now += 1000
    }
    assert.equal(bot.gateOpen(), false)
    assert.equal(bot.pathfinder.goal, null)
  })

  it('shuts the gate from inside before shearing and never holds it during the round', async () => {
    const { bot, fb, ctx } = setup([['shears', 1]], 3)
    fb.pen = { breedAt: { sheep: now + 60000 } }
    pen.tick(bot, ctx, fb)
    assert.equal(fb.pen.breed.shear, true)
    assert.equal(doors.held('12,64,0'), false)
    bot.entity.position = new Vec3(12.5, 64, 1.5)
    bot.setGate(true)
    let uses = 0
    bot.activateEntity = async () => { uses++; assert.equal(bot.gateOpen(), false) }
    for (let i = 0; i < 6 && !uses; i++) {
      now += 1000
      pen.tick(bot, ctx, fb)
      await Promise.resolve()
      assert.ok(bot.entity.position.z > 0)
    }
    assert.equal(bot.gateOpen(), false)
    assert.equal(uses, 1)
  })

  it('uses chest shears, collects delayed wool and counts no-effect attempts only once', async t => {
    const inv = [['white_wool', 1]]
    const { bot, fb, ctx } = setup(inv, 3)
    const seen = []
    fb.pen = { breedAt: { sheep: now + 60000 } }
    t.mock.method(require('../src/behaviours/acquire'), 'fromChest', (_, __, names) => {
      assert.deepEqual(names, ['shears'])
      inv.push(['shears', 1])
      return 'running'
    })
    let drop = false, entered = false
    bot.activateEntity = async e => {
      assert.equal(bot.heldItem.name, 'shears')
      seen.push(e.id)
      if (e.id !== 2) drop = true
    }
    const logs = await run(bot, ctx, fb, 50, () => {
      if (!entered && fb.pen.breed && fb.pen.breed.phase !== 'exit') { bot.setGate(true); entered = true }
      if (drop && bot.entity.position.distanceTo(fb.pen.breed.pending.pos.offset(0.5, 0, 0.5)) < 0.9) { inv[0][1] += 2; drop = false }
    })
    assert.deepEqual(seen.sort(), [1, 2, 3])
    assert.equal(bot.gateOpen(), false)
    assert.equal(farmbuild.flockReady(bot, ctx), false)
    assert.ok(logs.some(l => l.includes('pen shear attempted=3 wool=4')), logs.join('\n'))
  })

  for (const mode of ['after shear', 'on revisit', 'unreachable']) it('collects fence wool ' + mode, async () => {
    const inv = [['white_wool', 0]]
    const { bot, fb, ctx } = setup(inv, 1)
    // The standalone pasture shifts the west fence to the site corner.
    fb.site = { ...SITE, x: 8 }
    fb.pasture = true
    fb.visitAt = now + 600000
    const drops = () => {
      for (const id of [9, 14]) {
        const e = animal(bot, id, 'item', id + 0.5, 0.8)
        e.getDroppedItem = () => ({ name: 'minecraft:white_wool' })
      }
      animal(bot, 30, 'item', 30.5, 1).getDroppedItem = () => ({ name: 'white_wool' })
      animal(bot, 13, 'item', 13.5, 1).getDroppedItem = () => ({ name: 'dirt' })
    }
    if (mode === 'after shear') {
      inv.push(['shears', 1])
      bot.activateEntity = async () => drops()
    } else {
      fb.pen = { shearAt: now + 120000 }
      drops()
      assert.equal(farmbuild.flockReady(bot, ctx), true)
    }
    const visited = new Set()
    const logs = await run(bot, ctx, fb, 50, () => {
      const me = bot.entity.position
      for (const id of [9, 14]) {
        if (!bot.entities[id] || me.x !== id + 0.5 || me.z !== 1.5) continue
        visited.add(id)
        if (mode === 'unreachable') continue
        inv[0][1] += 2
        delete bot.entities[id]
      }
    })
    assert.deepEqual([...visited].sort((a, b) => a - b), [9, 14])
    const expected = mode === 'unreachable' ? 0 : 4
    assert.equal(inv[0][1], expected)
    assert.ok(logs.some(l => l.includes(`pen shear attempted=${mode === 'after shear' ? 1 : 0} wool=${expected}`)), logs.join('\n'))
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(bot.gateOpen(), false)
    assert.equal(farmbuild.flockReady(bot, ctx), false)
  })

  it('backs off missing shears without swinging at the animal', t => {
    const { bot, fb, ctx } = setup([], 1)
    const tries = []
    t.mock.method(require('../src/behaviours/acquire'), 'fromChest', (_, __, [name]) => { tries.push(name); return 'none' })
    bot.attack = () => assert.fail('must never strike a sheep')
    assert.equal(farmbuild.flockReady(bot, ctx), true)
    quiet(() => pen.tick(bot, ctx, fb))
    assert.deepEqual(tries, ['shears', 'iron_ingot'])
    assert.equal(farmbuild.flockReady(bot, ctx), false)
  })
})

it('routes corner visits through the gate in both directions without mining', t => {
  t.mock.property(process, 'env', { ...process.env, BOT_BODY: 'baritone' })
  const bot = mk(), fb = { site: SITE }
  bot.entity.position = new Vec3(17, 64, 6)
  const target = new Vec3(15, 64, 6)
  const walk = p => pen.walk(bot, fb, 'pen-corner', p, 1, 0)
  walk(target)
  assert.equal(bot.pathfinder.goal.penWalk, true)
  assert.deepEqual(bot.entity.position, new Vec3(12.5, 64, 1.5))
  walk(target)
  assert.deepEqual(bot.entity.position, new Vec3(15.5, 64, 6.5))
  walk(new Vec3(18, 64, 6))
  assert.deepEqual(bot.entity.position, new Vec3(12.5, 64, -0.5))
})
