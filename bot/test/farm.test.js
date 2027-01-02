'use strict'

// Wheat autonomy (idkcraft-1z1m): hoe, till, water, plant, harvest, feed.
// Unit pins: pure block predicates (tillable tufts, mature wheat age 7,
// dry farmland), the menu feasibility gate (ripe crop pulls the step;
// night never does), and one mock-body run per leg — till turns soil to
// farmland, planting seeds empty farmland, harvest digs only mature
// wheat, the bucket trench waters dry soil, and wheat carried to sheep
// ends the step done with no failed: reason.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const farm = require('../src/behaviours/farm')
const { denyReason } = require('../src/behaviours/util')
const { MENU, STEP_ORDER, STEP_CRITERIA, registered } = require('../src/goal')
const { BEHAVIOURS } = require('../src/behaviours/index')

const IDS = {
  grass_block: 1, dirt: 2, farmland: 3, wheat: 4, water: 5, stone: 6,
  short_grass: 7, sand: 8, chest: 9, air: 0,
  carrots: 9, potatoes: 10, beetroots: 11, pumpkin: 12, melon: 13,
}

function mockBot({ cells = {}, items = [], sheep = null } = {}) {
  const world = new Map(Object.entries(cells))
  const ops = { dig: [], use: [], useItem: [], useEntity: [], equip: [], goals: [], chat: [] }
  const bot = {
    ops,
    world,
    entity: { position: { x: 0, y: 64, z: 0 } },
    time: { timeOfDay: 6000 },
    heldItem: null,
    entities: {},
    registry: { blocksByName: Object.fromEntries(Object.entries(IDS).map(([n, id]) => [n, { id }])) },
    pathfinder: {
      goal: null,
      setGoal: (g) => { ops.goals.push(`${g && g.constructor && g.constructor.name}:${g && g.rangeSq}`); bot.pathfinder.goal = g },
      isMoving: () => false,
    },
    inventory: { items: () => bot.inv },
    inv: items.slice(),
    blockAt: (p) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
      const cell = world.get(`${x},${y},${z}`)
      const name = !cell ? 'air' : (typeof cell === 'string' ? cell : cell.name)
      return {
        name,
        position: { x, y, z },
        getProperties: () => (cell && typeof cell === 'object' && cell.props) ? { ...cell.props } : {},
      }
    },
    findBlocks: ({ matching, maxDistance, count }) => {
      const bp = bot.entity.position
      const out = []
      for (const [key, cell] of world) {
        const name = typeof cell === 'string' ? cell : cell.name
        const id = IDS[name]
        if (!matching.includes(id)) continue
        const [x, y, z] = key.split(',').map(Number)
        if (Math.hypot(x - bp.x, y - bp.y, z - bp.z) > maxDistance) continue
        out.push({ x, y, z })
      }
      out.sort((a, b) =>
        Math.hypot(a.x - bp.x, a.y - bp.y, a.z - bp.z) -
        Math.hypot(b.x - bp.x, b.y - bp.y, b.z - bp.z))
      return out.slice(0, count || 16)
    },
    dig: async (b) => {
      ops.dig.push(b.name)
      const p = b.position
      world.set(`${p.x},${p.y},${p.z}`, 'air')
    },
    activateBlock: async (b) => {
      ops.use.push(`${bot.heldItem ? bot.heldItem.name : 'empty'}>${b.name}`)
      const p = b.position
      const k = `${p.x},${p.y},${p.z}`
      if (bot.heldItem && bot.heldItem.name.endsWith('_hoe') && (b.name === 'grass_block' || b.name === 'dirt')) {
        world.set(k, 'farmland')
      } else if (bot.heldItem && bot.heldItem.name === 'wheat_seeds' && b.name === 'farmland') {
        world.set(`${p.x},${p.y + 1},${p.z}`, { name: 'wheat', props: { age: 0 } })
      } else if (bot.heldItem && bot.heldItem.name === 'water_bucket' && b.name === 'stone') {
        world.set(`${p.x},${p.y + 1},${p.z}`, 'water')
      }
    },
    equip: async (item) => { ops.equip.push(item.name); bot.heldItem = item },
    lookAt: async (p) => { bot.lookPoint = { x: p.x, y: p.y, z: p.z } },
    activateItem: async () => {
      ops.useItem.push(bot.heldItem ? bot.heldItem.name : 'empty')
      // Bucket use places water at the aimed cell (look point), like the
      // client use path on both bodies. noPour spills: the use fires but no
      // water lands (the honest-miss branch).
      if (bot.noPour) return
      if (bot.heldItem && bot.heldItem.name === 'water_bucket' && bot.lookPoint) {
        const k = `${Math.floor(bot.lookPoint.x)},${Math.floor(bot.lookPoint.y)},${Math.floor(bot.lookPoint.z)}`
        world.set(k, 'water')
        bot.inv = bot.inv.filter((i) => i.name !== 'water_bucket')
        bot.inv.push({ name: 'bucket', count: 1 })
      }
    },
    chat: (line) => { ops.chat.push(line) },
  }
  if (sheep) {
    // A centred standing position keeps the nearby feeding fixtures inside
    // the feed-specific GoalNear arrival radius, without faking movement.
    bot.entity.position = { x: 1.5, y: 64, z: 0.5 }
    const flock = Array.isArray(sheep) ? sheep : [sheep]
    flock.forEach((s, i) => {
      bot.entities[7 + i] = { id: 7 + i, name: 'sheep', position: { x: s.x, y: s.y, z: s.z }, isValid: true }
    })
  }
  bot.activateEntity = async (e) => {
    ops.useEntity.push(e && e.id)
    consumeWheat(bot)
  }
  return bot
}

// bridge/look.js activateEntity resolves the interaction RPC without a
// consumed-item verdict. bridge/inventory.js applyInventoryUpdate separately
// updates inventory.items(), so delayed tests mutate the pack independently.
function consumeWheat(bot) {
  const w = bot.inv.find((it) => it && it.name === 'wheat')
  if (w) {
    w.count = (typeof w.count === 'number' ? w.count : 1) - 1
    if (w.count <= 0) bot.inv = bot.inv.filter((it) => it !== w)
  }
}

function wheatCount(bot) {
  return bot.inv.filter((it) => it && it.name === 'wheat').reduce((n, it) => n + it.count, 0)
}

async function farmTicks(bot, ctx, limit = 16) {
  for (let t = 0; t < limit && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
}

function ctxOf() {
  return { step: 'farm', stepStatus: 'running' }
}

const DAY = { time: 'day' }

describe('farm predicates', () => {
  it('tills dirt and grass only, tufts seed, wheat ripes at 7', () => {
    assert.equal(farm.isTillable('dirt'), true)
    assert.equal(farm.isTillable('grass_block'), true)
    assert.equal(farm.isTillable('farmland'), false)
    assert.equal(farm.isTillable('coarse_dirt'), false)
    assert.equal(farm.isSeedTuft('short_grass'), true)
    assert.equal(farm.isSeedTuft('tall_grass'), true)
    assert.equal(farm.isSeedTuft('wheat'), false)
    assert.equal(farm.isMatureWheat({ name: 'wheat', getProperties: () => ({ age: 7 }) }), true)
    assert.equal(farm.isMatureWheat({ name: 'wheat', getProperties: () => ({ age: 3 }) }), false)
    assert.equal(farm.isMatureWheat({ name: 'wheat', getProperties: () => ({}) }), false)
    assert.equal(farm.isMatureWheat({ name: 'wheat' }), false)
    assert.equal(farm.isFarmland({ name: 'farmland' }), true)
    assert.equal(farm.needsWater({ name: 'farmland', getProperties: () => ({ moisture: 0 }) }), true)
    assert.equal(farm.needsWater({ name: 'farmland', getProperties: () => ({ moisture: 4 }) }), false)
    assert.equal(farm.needsWater({ name: 'farmland', getProperties: () => ({}) }), false)
  })

  it('guard: farm step digs tufts + mature wheat only', () => {
    const ripe = { name: 'wheat', position: { x: 1, y: 64, z: 0 }, getProperties: () => ({ age: 7 }) }
    const young = { name: 'wheat', position: { x: 1, y: 64, z: 0 }, getProperties: () => ({ age: 2 }) }
    const tuft = { name: 'short_grass', position: { x: 1, y: 64, z: 0 }, getProperties: () => ({}) }
    const bot = mockBot()
    assert.equal(denyReason(bot, ripe, { step: 'farm' }), null)
    assert.equal(denyReason(bot, tuft, { step: 'farm' }), null)
    assert.equal(denyReason(bot, young, { step: 'farm' }), 'protected')
    assert.equal(denyReason(bot, ripe, { step: 'gather' }), 'protected')
  })

  it('feed discovers loaded sheep within 48 blocks and cools down after feeding', () => {
    const near = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 2, y: 64, z: 0 } })
    assert.ok(farm.feedReady(near, ctxOf()))
    const outsideOldRadius = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 30, y: 64, z: 0 } })
    assert.ok(farm.feedReady(outsideOldRadius, ctxOf()))
    const far = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 50, y: 64, z: 0 } })
    assert.equal(farm.feedReady(far, ctxOf()), null)
    const cooled = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 2, y: 64, z: 0 } })
    const cooledCtx = ctxOf()
    cooledCtx.farmFedAt = Date.now()
    assert.equal(farm.feedReady(cooled, cooledCtx), null)
  })

  it('menu gate: ripe crop pulls, night never does', () => {
    const ripe = mockBot({ cells: { '2,64,0': { name: 'wheat', props: { age: 7 } } } })
    assert.equal(farm.farmFeasible(DAY, ripe, ctxOf()), true)
    assert.equal(farm.farmFeasible({ time: 'night' }, ripe, ctxOf()), false)
    const empty = mockBot()
    assert.equal(farm.farmFeasible(DAY, empty, ctxOf()), false)
    const young = mockBot({ cells: { '2,64,0': { name: 'wheat', props: { age: 1 } } } })
    assert.equal(farm.farmFeasible(DAY, young, ctxOf()), false)
  })

  it('registers in the goal menu between reforest and explore', () => {
    assert.equal(typeof BEHAVIOURS.farm, 'function')
    assert.equal(registered('farm'), true)
    assert.ok(STEP_ORDER.includes('farm'))
    assert.ok(STEP_ORDER.indexOf('farm') > STEP_ORDER.indexOf('reforest'))
    assert.ok(STEP_ORDER.indexOf('farm') < STEP_ORDER.indexOf('explore'))
    assert.equal(typeof MENU.farm.feasible, 'function')
    assert.equal(typeof STEP_CRITERIA.farm, 'string')
    assert.equal(MENU.farm.chat(), 'on my own: tending the wheat field')
  })
})

describe('farm legs', () => {
  it('fetches seed before opening a fully ripe plot', async t => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    const bot = mockBot({ cells: { '1,64,0': { name: 'wheat', props: { age: 7 } }, '1,63,0': 'farmland', '2,64,0': 'chest' } })
    const ctx = ctxOf()
    ctx.chests = [{ x: 2, y: 64, z: 0, at: Date.now(), contents: { wheat_seeds: 16 } }]
    bot.openChest = async () => ({
      containerItems: () => [{ name: 'wheat_seeds', count: 16, type: 11 }],
      withdraw: async (type, meta, count) => bot.inv.push({ name: 'wheat_seeds', count }),
      close: async () => {},
    })
    assert.equal(farm.farmFeasible(DAY, bot, ctx), true)
    await farm(bot, ctx)
    assert.deepEqual(bot.ops.dig, [])
    await new Promise(resolve => setImmediate(resolve))
    await farm(bot, ctx)
    assert.deepEqual(bot.ops.dig, ['wheat'])
  })

  it('plants bare soil using an unrecorded chest without grass nearby', async () => {
    const bot = mockBot({ cells: { '1,64,0': 'farmland', '2,64,0': 'chest' } })
    const ctx = ctxOf()
    bot.openChest = async () => ({
      containerItems: () => [{ name: 'wheat_seeds', count: 16, type: 11 }],
      withdraw: async (type, meta, count) => bot.inv.push({ name: 'wheat_seeds', count }),
      close: async () => {},
    })
    assert.equal(farm.farmFeasible(DAY, bot, ctx), true)
    await farm(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    await farm(bot, ctx)
    assert.ok(bot.ops.use.includes('wheat_seeds>farmland'))
  })

  it('does not chain replant walks beyond eight blocks of the soil', async () => {
    const bot = mockBot()
    bot.openChest = async () => {}
    bot.entity.position.x = 6
    const ctx = ctxOf()
    ctx.farm = { replant: { x: 0, y: 64, z: 0, ticks: 0, seed: 'wheat_seeds' }, seedDigs: 999 }
    ctx.chests = [{ x: 12, y: 64, z: 0, at: Date.now(), contents: { wheat_seeds: 4 } }]
    await farm(bot, ctx)
    assert.notEqual(bot.pathfinder.goal?.x, 12)
  })

  it('walks to stored seeds before breaking grass', async () => {
    const bot = mockBot({ cells: { '1,64,0': 'short_grass' } })
    bot.openChest = async () => {}
    const ctx = ctxOf()
    ctx.chests = [{ x: 7, y: 64, z: 0, at: Date.now(), contents: { wheat_seeds: 4 } }]
    await farm(bot, ctx)
    assert.equal(bot.pathfinder.goal?.x, 7)
    assert.deepEqual(bot.ops.dig, [])
  })

  for (const soil of ['dirt', 'farmland']) {
    it(`keeps autonomous work off cave ${soil} when the shared farm is remote`, async () => {
      const bot = mockBot({
        cells: { '5,53,2': soil, '6,53,2': 'water' },
        items: [{ name: 'wooden_hoe', count: 1 }, { name: 'wheat_seeds', count: 4 }],
      })
      bot.entity.position = { x: 5, y: 54, z: 3 }
      const ctx = ctxOf()
      ctx.farmBuild = { built: true, site: { x: -21, y: 65, z: 87 } }
      assert.equal(farm.farmFeasible(DAY, bot, ctx), false)
      for (let t = 0; t < 12 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
      assert.deepEqual(bot.ops.use, [])
      ctx.farmBuild.site = { x: -16, y: 54, z: 0 }
      assert.equal(farm.farmFeasible(DAY, bot, ctx), true)
    })
  }

  it('skips the exposed subsoil in a shared field hole', async () => {
    const bot = mockBot({
      cells: { '1,64,0': 'dirt', '3,64,0': 'water' },
      items: [{ name: 'wooden_hoe', count: 1 }, { name: 'wheat_seeds', count: 4 }],
    })
    const ctx = ctxOf()
    ctx.farmBuild = { site: { x: -21, y: 66, z: -2 } }
    for (let t = 0; t < 12 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.ok(!bot.ops.use.includes('wooden_hoe>dirt'))
  })

  it('tills soil near water then plants the new farmland', async () => {
    const bot = mockBot({
      cells: { '1,64,0': 'grass_block', '3,64,0': 'water' },
      items: [{ name: 'wooden_hoe', count: 1 }, { name: 'wheat_seeds', count: 4 }],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 12 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.ok(bot.ops.use.some((u) => u === 'wooden_hoe>grass_block'), `till op missing: ${bot.ops.use}`)
    assert.ok(bot.ops.use.some((u) => u === 'wheat_seeds>farmland'), `plant op missing: ${bot.ops.use}`)
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(!String(ctx.stepStatus).startsWith('failed:'))
  })

  for (const lands of [true, false]) it(`autonomous planting waits for crop evidence (lands=${lands})`, async t => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    const bot = mockBot({ cells: { '1,64,0': 'farmland' }, items: [{ name: 'wheat_seeds', count: 16 }] })
    let attempts = 0
    bot.activateBlock = async () => { attempts++ }
    const ctx = { ...ctxOf(), step: 'farmbuild', idleRun: { since: 1 } }
    await farm(bot, ctx)
    const f = ctx.farm
    assert.equal(f.planted | 0, 0)
    await farm(bot, ctx)
    if (lands) bot.world.set('1,65,0', { name: 'wheat', props: { age: 0 } })
    for (let i = 0; i < 5 && ctx.stepStatus === 'running'; i++) await farm(bot, ctx)
    assert.equal(attempts, 1)
    assert.deepEqual(ctx.idleRun, lands ? null : { since: 1 })
    assert.equal(f.planted | 0, lands ? 1 : 0)
    assert.equal(f.struck.has('1,64,0'), !lands)
  })

  it('stops autonomous harvesting if the old mature crop is still visible after planting', async t => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    const ripe = { name: 'wheat', props: { age: 7 } }
    const bot = mockBot({
      cells: { '1,64,0': ripe, '1,63,0': 'farmland', '2,64,0': ripe, '2,63,0': 'farmland' },
      items: [{ name: 'wheat_seeds', count: 4 }],
    })
    bot.activateBlock = async () => bot.world.set('1,64,0', ripe)
    const ctx = ctxOf()
    for (let i = 0; i < 10 && ctx.stepStatus === 'running'; i++) await farm(bot, ctx)
    assert.deepEqual(bot.ops.dig, ['wheat'])
    assert.equal(require('../src/step').failReason(ctx.stepStatus), 'plant not confirmed')
  })

  for (const x of [7, 5]) it(`retires the path to 7 before harvesting at ${x} so late noPath cannot abort replanting`, async () => {
    const bot = mockBot({
      cells: { '7,64,0': { name: 'wheat', props: { age: 7 } }, '7,63,0': 'farmland' },
      items: [{ name: 'wheat_seeds', count: 4 }],
    })
    const ctx = { ...ctxOf(), work: true }
    await farm(bot, ctx)
    assert.equal(bot.pathfinder.goal?.x, 7)
    // A closer crop can ripen while walking to the original target.
    bot.world.set(`${x},64,0`, { name: 'wheat', props: { age: 7 } })
    bot.world.set(`${x},63,0`, 'farmland')
    bot.entity.position.x = 4
    await farm(bot, ctx)
    assert.deepEqual(bot.ops.dig, ['wheat'])
    assert.equal(bot.pathfinder.goal, null)
    ctx.lastPathStatus = 'noPath'
    for (let t = 0; t < 4; t++) {
      assert.equal(require('../src/unreachable').tick(bot, ctx), false)
      await farm(bot, ctx)
    }
    assert.equal(bot.world.get(`${x},64,0`).props?.age, 0)
  })

  it('stops after three failed seed equips without digging a neighbour', async t => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    const ripe = { name: 'wheat', props: { age: 7 } }
    const bot = mockBot({
      cells: { '1,64,0': ripe, '1,63,0': 'farmland', '2,64,0': ripe, '2,63,0': 'farmland' },
      items: [{ name: 'wheat_seeds', count: 1 }],
    })
    const ctx = ctxOf()
    let attempts = 0
    bot.equip = async () => {
      attempts++
      throw new Error('equip did not land')
    }
    for (let i = 0; i < 10 && ctx.stepStatus === 'running'; i++) await farm(bot, ctx)
    assert.equal(attempts, 3)
    assert.deepEqual(bot.ops.dig, ['wheat'])
    assert.match(ctx.stepStatus, /^failed/)
  })

  it('retries a failed hand swap before harvesting the next crop', async t => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    const ripe = { name: 'wheat', props: { age: 7 } }
    const bot = mockBot({
      cells: { '1,64,0': ripe, '1,63,0': 'farmland', '2,64,0': ripe, '2,63,0': 'farmland' },
      items: [{ name: 'wheat_seeds', count: 1 }],
    })
    const ctx = ctxOf()
    const equip = bot.equip
    bot.equip = async () => {
      bot.equip = equip
      throw new Error('equip did not land')
    }
    for (let i = 0; i < 7 && !bot.ops.use.length; i++) await farm(bot, ctx)
    assert.deepEqual(bot.ops.dig, ['wheat'])
    assert.equal(bot.world.get('1,64,0').props.age, 0)
  })

  it('waits for restock before digging a neighbour when the first replant uses the last seed', async t => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    const ripe = { name: 'wheat', props: { age: 7 } }
    const bot = mockBot({
      cells: { '1,64,0': ripe, '1,63,0': 'farmland', '2,64,0': ripe, '2,63,0': 'farmland' },
      items: [{ name: 'wheat_seeds', count: 1 }],
    })
    const ctx = ctxOf()
    for (let i = 0; i < 10 && ctx.stepStatus === 'running'; i++) {
      await farm(bot, ctx)
      if (bot.ops.use.length) bot.inv = []
    }
    assert.equal(bot.world.get('1,64,0').props.age, 0)
    assert.deepEqual(bot.ops.dig, ['wheat'])
    assert.equal(bot.world.get('2,64,0'), ripe)
    bot.inv = [{ name: 'wheat_seeds', count: 1 }]
    await farm(bot, ctxOf())
    assert.deepEqual(bot.ops.dig, ['wheat', 'wheat'])
  })

  it('autonomous harvest restores the first crop before digging its neighbour', async () => {
    const bot = mockBot({
      cells: {
        '1,64,0': { name: 'wheat', props: { age: 7 } },
        '1,63,0': 'farmland',
        '2,64,0': { name: 'wheat', props: { age: 7 } },
        '2,63,0': 'farmland',
      },
      items: [{ name: 'wheat_seeds', count: 4 }, { name: 'carrot', count: 1 }],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 8; t++) {
      await farm(bot, ctx)
      if (bot.ops.dig.length === 2) assert.equal(bot.world.get('1,64,0').props?.age, 0)
    }
    assert.deepEqual(bot.ops.dig, ['wheat', 'wheat'])
    assert.equal(bot.world.get('2,64,0').props?.age, 0)
  })

  it('harvests only mature wheat', async () => {
    const bot = mockBot({
      cells: {
        '1,64,0': { name: 'wheat', props: { age: 7 } },
        '1,63,0': 'farmland',
        '-1,64,0': { name: 'wheat', props: { age: 2 } },
      },
      items: [],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 8 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.deepEqual(bot.ops.dig, ['wheat'])
    assert.equal(ctx.stepStatus, 'done')
  })

  it('harvests ripe carrots, beetroots and pumpkins; leaves young crops', async () => {
    const bot = mockBot({
      cells: {
        '1,64,0': { name: 'carrots', props: { age: 7 } },
        '1,63,0': 'farmland',
        '2,64,0': 'pumpkin',
        '-1,64,0': { name: 'beetroots', props: { age: 3 } },
        '-2,64,0': { name: 'potatoes', props: { age: 4 } },
      },
      items: [],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 12 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.deepEqual([...bot.ops.dig].sort(), ['beetroots', 'carrots', 'pumpkin'])
    assert.equal(farm.seedName({ inventory: { items: () => [{ name: 'carrot', count: 5 }, { name: 'wheat_seeds', count: 2 }] } }), 'wheat_seeds')
  })

  it('trenches water at field level and pours via use', async () => {
    const bot = mockBot({
      cells: {
        '2,64,0': { name: 'farmland', props: { moisture: 0 } },
        '3,64,0': 'dirt',
        '3,63,0': 'stone',
      },
      items: [{ name: 'water_bucket', count: 1 }, { name: 'wooden_hoe', count: 1 }],
    })
    bot.entity.position = { x: 2, y: 64, z: 1 }
    const ctx = ctxOf()
    for (let t = 0; t < 14 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.ok(bot.ops.dig.includes('dirt'), `trench dig missing: ${bot.ops.dig}`)
    assert.ok(bot.ops.useItem.includes('water_bucket'), `pour missing: ${bot.ops.useItem}`)
    assert.equal(bot.world.get('3,64,0'), 'water')
  })

  it('counts watering only when the water reads back', async () => {
    const bot = mockBot({
      cells: {
        '2,64,0': { name: 'farmland', props: { moisture: 0 } },
        '3,64,0': 'dirt',
        '3,63,0': 'stone',
      },
      items: [{ name: 'water_bucket', count: 1 }],
    })
    bot.entity.position = { x: 2, y: 64, z: 1 }
    bot.noPour = true
    const ctx = ctxOf()
    const lines = []
    const orig = console.log
    console.log = (l) => { lines.push(String(l)) }
    try {
      for (let t = 0; t < 14 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    } finally {
      console.log = orig
    }
    assert.equal(bot.world.get('3,64,0'), 'air')
    assert.ok(bot.ops.useItem.includes('water_bucket'), 'use never fired')
    assert.ok(!lines.some((l) => l.startsWith('farm water trench')), `dishonest water line: ${lines}`)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('struck cells survive the pick within TTL, then release', () => {
    const fresh = { step: 'farm', stepStatus: 'running', farmStruck: new Set(['9,9,9']), farmStruckAt: Date.now() }
    assert.ok(farm.farmState(fresh).struck.has('9,9,9'))
    const stale = { step: 'farm', stepStatus: 'running', farmStruck: new Set(['9,9,9']), farmStruckAt: Date.now() - farm.STRUCK_TTL_MS - 1 }
    assert.ok(!farm.farmState(stale).struck.has('9,9,9'))
  })

  it('resets per pick: a second run re-tills capped cells', async () => {
    // All 8 soils inside one-bot reach (the mock body never walks) and
    // inside one water cell's hydration box.
    const cells = { '2,64,2': 'water' }
    for (const [x, z] of [[1, 0], [2, 0], [3, 0], [1, 1], [2, 1], [3, 1], [1, -1], [2, -1]]) {
      cells[`${x},64,${z}`] = 'grass_block'
    }
    const bot = mockBot({
      cells,
      items: [{ name: 'wooden_hoe', count: 1 }, { name: 'wheat_seeds', count: 20 }],
    })
    const tills = () => bot.ops.use.filter((u) => u === 'wooden_hoe>grass_block').length
    const ctx1 = ctxOf()
    for (let t = 0; t < 60 && ctx1.stepStatus === 'running'; t++) await farm(bot, ctx1)
    assert.equal(ctx1.stepStatus, 'done')
    assert.equal(ctx1.farm, null)
    assert.equal(tills(), 4)
    const ctx2 = ctxOf()
    for (let t = 0; t < 60 && ctx2.stepStatus === 'running'; t++) await farm(bot, ctx2)
    assert.equal(tills(), 8)
  })

  it('dedupes the walk goal per unchanged target', async () => {
    const bot = mockBot({ cells: { '5,64,0': 'grass_block', '7,64,0': 'water' } })
    const ctx = ctxOf()
    const w = { x: 5, y: 64, z: 0 }
    assert.equal(farm.walkTo(bot, ctx, {}, 'farm-till', w), true)
    assert.equal(farm.walkTo(bot, ctx, {}, 'farm-till', w), true)
    assert.deepEqual(bot.ops.goals, ['GoalNear:9'])
    assert.equal(farm.walkTo(bot, ctx, {}, 'farm-till', { x: 1, y: 64, z: 0 }), false)
  })

  it('keeps stall patience across nearby re-targets, resets on far moves', () => {
    const bot = mockBot()
    const ctx = ctxOf()
    const f = {}
    assert.equal(farm.walkTo(bot, ctx, f, 'farm-feed', { x: 10, y: 64, z: 0 }), true)
    assert.equal(f.still, 0)
    f.still = 7
    assert.equal(farm.walkTo(bot, ctx, f, 'farm-feed', { x: 11, y: 64, z: 0 }), true)
    assert.equal(f.still, 7)
    assert.equal(farm.walkTo(bot, ctx, f, 'farm-feed', { x: 30, y: 64, z: 0 }), true)
    assert.equal(f.still, 0)
    assert.deepEqual(bot.ops.goals, ['GoalNear:9', 'GoalNear:9', 'GoalNear:9'])
  })

  it('pours from pit-side: walk goal range 1, arrival within 2', () => {
    const bot = mockBot()
    const ctx = ctxOf()
    const f = {}
    assert.equal(farm.walkTo(bot, ctx, f, 'farm-water', { x: 5, y: 64, z: 0 }, 2, 1), true)
    assert.deepEqual(bot.ops.goals, ['GoalNear:1'])
    bot.entity.position = { x: 4, y: 64, z: 0 }
    assert.equal(farm.walkTo(bot, ctx, f, 'farm-water', { x: 5, y: 64, z: 0 }, 2, 1), false)
  })

  it('carries wheat to sheep and ends done with no failure', async () => {
    const bot = mockBot({ items: [{ name: 'wheat', count: 3 }], sheep: { x: 2, y: 64, z: 0 } })
    const ctx = ctxOf()
    for (let t = 0; t < 14 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.ok(bot.ops.equip.includes('wheat'), 'wheat never held out')
    assert.ok(bot.ops.chat.some((l) => /sheep/.test(l)), `sheep line missing: ${bot.ops.chat}`)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('ends done (never failed) with no hoe mats', async () => {
    const bot = mockBot({
      cells: { '1,64,0': 'grass_block', '3,64,0': 'water' },
      items: [{ name: 'wheat_seeds', count: 2 }],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 6 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('breeds a pair: wheat to two near sheep, one wheat each', async () => {
    const bot = mockBot({
      items: [{ name: 'wheat', count: 3 }],
      sheep: [{ x: 2, y: 64, z: 0 }, { x: 2, y: 64, z: 1 }],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 14 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [7, 8])
    assert.equal(farm.feedReady(bot, ctx), null) // wheat left (1) but flock cooling down
    assert.ok(bot.ops.chat.some((l) => /fed wheat to two sheep/.test(l)), `breed line missing: ${bot.ops.chat}`)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('walks into feeding reach instead of using the block-interaction arrival distance', async () => {
    const bot = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 4, y: 64, z: 0 } })
    const ctx = ctxOf()
    await farm(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [], 'the old 4.5-block arrival cannot feed')
    assert.deepEqual(bot.ops.goals, ['GoalNear:1'])
    assert.equal(wheatCount(bot), 1)
    bot.entity.position = { x: 3, y: 64, z: 0 }
    await farmTicks(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [7])
    assert.equal(wheatCount(bot), 0)
    assert.ok(ctx.farmFedAt > 0)
    assert.equal(ctx.stepStatus, 'done')
  })

  it('approaches the second sheep separately and spends exactly two wheat', async () => {
    const bot = mockBot({
      items: [{ name: 'wheat', count: 2 }],
      sheep: [{ x: 2, y: 64, z: 0 }, { x: 12, y: 64, z: 0 }],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 6 && bot.ops.goals.length === 0; t++) await farm(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [7], 'the distant second sheep must not receive a use RPC')
    assert.equal(wheatCount(bot), 1)
    assert.ok(bot.ops.goals.length > 0, 'the second sheep needs its own approach')
    bot.entity.position = { x: 11, y: 64, z: 0 }
    await farmTicks(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [7, 8])
    assert.equal(wheatCount(bot), 0, 'synchronous slot updates must not subtract a second time')
    assert.ok(bot.ops.chat.some((line) => line === 'fed wheat to two sheep'))
    assert.equal(ctx.stepStatus, 'done')
  })

  it('waits for an independent wheat inventory update before reporting feeding', async () => {
    const bot = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 2, y: 64, z: 0 } })
    bot.activateEntity = async (e) => { bot.ops.useEntity.push(e.id) }
    const ctx = ctxOf()
    await farm(bot, ctx)
    await farm(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [7], 'one unresolved consumption attempt at a time')
    assert.equal(ctx.farmFedAt, undefined)
    assert.ok(!bot.ops.chat.some((line) => /fed .*sheep/.test(line)))
    consumeWheat(bot) // server inventory.update arrives after interact.entity resolved
    await farmTicks(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [7])
    assert.ok(ctx.farmFedAt > 0)
    assert.ok(bot.ops.chat.includes('fed the sheep wheat'))
    assert.equal(ctx.stepStatus, 'done')
  })

  it('resolved or rejected interactions without consumption never count luring as feeding', async () => {
    for (const rejects of [false, true]) {
      const bot = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 2, y: 64, z: 0 } })
      bot.activateEntity = async (e) => {
        bot.ops.useEntity.push(e.id)
        if (rejects) throw new Error('entity use refused')
      }
      const ctx = ctxOf()
      await farmTicks(bot, ctx, 24)
      assert.deepEqual(bot.ops.useEntity, [7], 'ineffective sheep is not retried every tick')
      assert.equal(wheatCount(bot), 1)
      assert.equal(ctx.farmFedAt, undefined, 'only actual feeding applies the flock cooldown')
      assert.ok(!bot.ops.chat.some((line) => /fed .*sheep|brought wheat/.test(line)))
      assert.equal(ctx.stepStatus, 'done')
    }
  })

  it('ends an uncertain feed sequence before a second sheep can inherit its late consumption', async () => {
    const bot = mockBot({
      items: [{ name: 'wheat', count: 2 }],
      sheep: [{ x: 2, y: 64, z: 0 }, { x: 2, y: 64, z: 1 }],
    })
    let resolveUse
    bot.activateEntity = (e) => {
      bot.ops.useEntity.push(e.id)
      return new Promise((resolve) => { resolveUse = resolve })
    }
    const ctx = ctxOf()
    await farm(bot, ctx)
    const oldFarm = ctx.farm
    await farmTicks(bot, ctx, 12)
    assert.deepEqual(bot.ops.useEntity, [7], 'a still-pending first use forbids a second sheep use')
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(oldFarm.fedSheep | 0, 0)
    assert.ok(ctx.farmStruck.has('sheep:7'))
    // activateEntity can still await its look/entity RPCs (bridge/transport.js
    // defaults each RPC to 5s), so even a fresh pick must not start sheep B.
    ctx.stepGen = 1
    ctx.stepStatus = 'running'
    await farmTicks(bot, ctx, 12)
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(bot.ops.useEntity, [7], 'uncertainty survives a new farm pick')
    assert.equal(ctx.farmFedAt, undefined)
    ctx.step = 'follow'
    ctx.stepGen = 2
    ctx.stepStatus = 'running'
    const replacement = { owner: 'replacement' }
    ctx.farm = replacement
    consumeWheat(bot) // the original RPC's server effect arrives after its observation timeout
    resolveUse()
    await new Promise(setImmediate)
    assert.equal(ctx.farm, replacement)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.farmFedAt, undefined)
    assert.equal(oldFarm.fedSheep | 0, 0)
    assert.deepEqual(bot.ops.useEntity, [7])
    assert.ok(!bot.ops.chat.some((line) => /fed .*sheep/.test(line)))
  })

  it('a body without entity-use finishes honestly without a feeding claim', async () => {
    const bot = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 2, y: 64, z: 0 } })
    delete bot.activateEntity
    const ctx = ctxOf()
    await farmTicks(bot, ctx, 24)
    assert.equal(wheatCount(bot), 1)
    assert.equal(ctx.farmFedAt, undefined)
    assert.ok(!bot.ops.chat.some((line) => /fed .*sheep|brought wheat/.test(line)))
    assert.equal(ctx.stepStatus, 'done')
  })

  it('a timed-out moving sheep chase is skipped by the next farm pick', async () => {
    const bot = mockBot({ items: [{ name: 'wheat', count: 2 }], sheep: { x: 30, y: 64, z: 0 } })
    const ctx = ctxOf()
    await farm(bot, ctx)
    assert.deepEqual(bot.ops.goals, ['GoalNear:1'])
    // Moving without arriving can evade displacement strikes, but not the
    // whole-step 3min cap. Expire that cap without sleeping the test.
    bot.entity.position = { x: 1, y: 64, z: 0 }
    ctx.farm.t0 = Date.now() - 181000
    await farm(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(ctx.farmStruck.has('sheep:7'))
    assert.equal(ctx.farmFedAt, undefined)
    ctx.stepGen = 1
    ctx.stepStatus = 'running'
    await farm(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(farm.feedReady(bot, ctx), null, 'the same chase cannot immediately pull farm again')
    bot.entities[8] = { id: 8, name: 'sheep', position: { x: 10, y: 64, z: 0 }, isValid: true }
    assert.equal(farm.feedReady(bot, ctx).id, 8, 'a different sheep remains eligible')
    assert.deepEqual(bot.ops.useEntity, [])
  })

  it('late entity-use completion cannot finish or cool down a replacement order', async () => {
    const bot = mockBot({ items: [{ name: 'wheat', count: 1 }], sheep: { x: 2, y: 64, z: 0 } })
    let resolveUse
    bot.activateEntity = (e) => {
      bot.ops.useEntity.push(e.id)
      return new Promise((resolve) => { resolveUse = resolve })
    }
    const ctx = ctxOf()
    await farm(bot, ctx)
    assert.deepEqual(bot.ops.useEntity, [7])
    const replacement = { owner: 'replacement' }
    ctx.step = 'follow'
    ctx.stepGen = 1
    ctx.farm = replacement
    consumeWheat(bot)
    resolveUse()
    await new Promise(setImmediate)
    assert.equal(ctx.farm, replacement)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.farmFedAt, undefined)
    assert.ok(!bot.ops.chat.some((line) => /fed .*sheep/.test(line)))
  })

  it('tills nothing without seeds in the pack', async () => {
    const bot = mockBot({
      cells: { '1,64,0': 'grass_block', '3,64,0': 'water' },
      items: [{ name: 'wooden_hoe', count: 1 }],
    })
    const ctx = ctxOf()
    for (let t = 0; t < 6 && ctx.stepStatus === 'running'; t++) await farm(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(!bot.ops.use.some((u) => u === 'wooden_hoe>grass_block'), `seedless till happened: ${bot.ops.use}`)
    assert.equal(farm.farmFeasible(DAY, bot, ctxOf()), false)
  })

  it('struck farmland stays out of the menu until TTL passes', () => {
    const bot = mockBot({
      cells: { '2,64,0': { name: 'farmland', props: { moisture: 0 } } },
      items: [{ name: 'water_bucket', count: 1 }],
    })
    bot.entity.position = { x: 2, y: 64, z: 2 }
    assert.equal(farm.farmFeasible(DAY, bot, ctxOf()), true)
    const struck = ctxOf()
    struck.farmStruck = new Set(['2,64,0'])
    struck.farmStruckAt = Date.now()
    assert.equal(farm.farmFeasible(DAY, bot, struck), false)
  })
})

describe('explicit farm harvest cycle', () => {
  function order(t, seeds = 12) {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
    const cells = {}
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      cells[`${x},64,${z}`] = { name: 'wheat', props: { age: 7 } }
      cells[`${x},63,${z}`] = 'farmland'
    }
    const bot = mockBot({ cells, items: seeds ? [{ name: 'wheat_seeds', count: seeds }] : [] })
    const ctx = { ...ctxOf(), work: true, llmOrder: { explicit: true, text: 'farm 1', steps: [{ step: 'farm', count: 1 }], i: 0, at: Date.now(), cur: { seen: true, at: Date.now() } } }
    return { bot, ctx }
  }

  it('excludes a night away from pending replant time but still bounds active work', async t => {
    const { bot, ctx } = order(t)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    await farm(bot, ctx)
    assert.ok(ctx.farm.replant)
    const start = ctx.farm.t0
    now += 30000
    await farm(bot, ctx)
    ctx.farm = null
    now += 160000
    await farm(bot, ctx)
    assert.equal(ctx.farm?.t0, start + 160000)
    assert.equal(bot.ops.dig.length, 1)
    now += 151000
    await farm(bot, ctx)
    assert.match(ctx.llmOrder.cur.farmPartial, /replant timed out/)
  })

  it('restores each cell before harvesting again, retaining the eight-crop budget after a light step', async t => {
    const { bot, ctx } = order(t)
    await farm(bot, ctx)
    ctx.farm = null // goal.js resets farm on return after other work
    for (let i = 0; i < 80 && ctx.stepStatus === 'running'; i++) {
      await farm(bot, ctx)
      assert.ok(bot.ops.dig.length <= bot.ops.use.length + 1)
    }
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(bot.ops.dig.length, 8)
    assert.equal([...bot.world.values()].filter(b => b.props?.age === 0).length, 8)
  })

  for (const reason of ['no seeds', 'plant not confirmed']) it(`stops after the first missing crop and reports ${reason}`, async t => {
    const { bot, ctx } = order(t, reason === 'no seeds' ? 0 : 1)
    bot.activateBlock = async () => {}
    await farm(bot, ctx)
    for (let i = 0; i < 12 && ctx.stepStatus === 'running'; i++) await farm(bot, ctx)
    assert.equal(bot.ops.dig.length, 1)
    assert.match(ctx.stepStatus, /^failed:/)
    require('../src/llm-orders').tick(bot, ctx)
    assert.equal(ctx.llmOrder, null)
    assert.match(bot.ops.chat.at(-1), new RegExp(`partial.*1 harvested.*0 replanted.*${reason}`))
  })
})

it('waits for the lower soil to be in reach before harvesting from above', async t => {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const bot = mockBot({
    cells: { '-3,59,6': { name: 'wheat', props: { age: 7 } }, '-3,58,6': 'farmland' },
    items: [{ name: 'wheat_seeds', count: 4 }],
  })
  const ctx = ctxOf()
  bot.entity.position = { x: -5.7, y: 61.7, z: 5.1 }
  await farm(bot, ctx)
  assert.deepEqual(bot.ops.dig, [])
  assert.equal(bot.pathfinder.goal?.y, 59)
  assert.equal(bot.pathfinder.goal.rangeSq, 4)
  bot.entity.position = { x: -4, y: 60, z: 5 }
  bot.entity.isInWater = true
  bot.oxygenLevel = 13
  for (let i = 0; i < 2; i++) await farm(bot, ctx)
  assert.deepEqual(bot.ops.dig, [])
  bot.entity.isInWater = false
  for (let i = 0; i < 5; i++) await farm(bot, ctx)
  assert.deepEqual(bot.ops.dig, ['wheat'])
  assert.equal(bot.world.get('-3,59,6').props?.age, 0)
})

it('leaves remote wheat standing when early dusk would interrupt replanting', async t => {
  const body = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
  const bot = mockBot({
    cells: { '1,64,0': { name: 'wheat', props: { age: 7 } }, '1,63,0': 'farmland' },
    items: [{ name: 'wheat_seeds', count: 4 }]
  })
  const ctx = ctxOf()
  ctx.home = { built: true, site: { x: 250, y: 64, z: 0 } }
  bot.time = { timeOfDay: 10780 }
  await farm(bot, ctx)
  assert.deepEqual(bot.ops.dig, [])
  ctx.home.site.x = 10
  await farm(bot, ctx)
  assert.deepEqual(bot.ops.dig, ['wheat'])
})

it('leaves a ripe carrot when switching from a meal to farm restores the hostile return radius', async t => {
  const body = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
  const { Vec3 } = require('vec3')
  const bot = mockBot({
    cells: { '1,64,0': { name: 'carrots', props: { age: 7 } }, '1,63,0': 'farmland' },
    items: [{ name: 'carrot', count: 4 }]
  })
  const ctx = ctxOf()
  ctx.home = { built: true, site: { x: 90, y: 64, z: 0 } }
  bot.time = { timeOfDay: 4000 }
  bot.health = 20
  bot.entity.position = new Vec3(0, 64, 0)
  bot.entities = [9, 12].map(x => ({ name: 'zombie', position: new Vec3(x, 64, 0) }))
  ctx.step = 'foodRecovery'
  require('../src/goal')._applyChoice(bot, ctx, { ...DAY, health: 20 }, { step: 'farm', source: 'goal-fsm' },
    'foodRecovery', true, 'facts-changed', '')
  await farm(bot, ctx)
  assert.deepEqual(bot.ops.dig, [])
  bot.entities = []
  await farm(bot, ctx)
  assert.deepEqual(bot.ops.dig, ['carrots'])
})
