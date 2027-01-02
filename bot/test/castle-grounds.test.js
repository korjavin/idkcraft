'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const registry = require('prismarine-registry')('26.1.2')
const castle = require('../src/behaviours/castle')
const grounds = require('../src/behaviours/castle-grounds')
const gather = require('../src/behaviours/gather')
const goal = require('../src/goal')
const { stepDone } = require('../src/step')

process.env.BOT_BODY = 'baritone'
process.env.BOT_FLEET = 'A,B,C,D'

function setup(username = 'Solo') {
  const blocks = new Map()
  const st = { site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3, phase: 'complete', visitedAt: Date.now() }
  const ctx = { step: 'rest', work: true, castle: st, body: { owner: 'work' }, chests: [], peerChests: [], peerChestsAt: Date.now() }
  stepDone(ctx)
  const bot = {
    username, registry, game: { dimension: 'overworld' }, time: { timeOfDay: 500 }, health: 20, food: 20,
    players: {}, entities: {}, entity: { position: new Vec3(23,65,3), onGround: true },
    inventory: { items: () => [], emptySlotCount: () => 10 },
    pathfinder: { setGoal(g) { this.goal = g }, isMoving: () => false, stop() {} },
    canDigBlock: () => true, findBlocks: () => [], blockAt(p) {
      const name = blocks.get(String(p)) || (p.y === 64 ? 'grass_block' : 'air')
      return { position: p, name, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
  function column(x, z) {
    for (let y = 70; y <= 84; y++) blocks.set(String(new Vec3(x, y, z)), 'dirt')
  }
  return { ctx, bot, blocks, column }
}

test('complete castle sends one worker per shaft, rotating assignments when an owner is busy', () => {
  const who = now => [...'ABCD'].map(name => {
    const { ctx, bot, column } = setup(name)
    column(-15, 9)
    column(9, 31)
    const result = grounds.ready(bot, ctx, now)
    if (!result) return null
    const { tidy } = result
    assert.equal(tidy.targets.length, 15)
    assert.equal(tidy.targets[0].pos.y, 84)
    assert.equal(tidy.targets.at(-1).pos.y, 70)
    assert.equal(grounds.ready(bot, ctx, now + 5000), null)
    return tidy.targets[0].group
  })
  const a = who(0), b = who(120000)
  assert.deepEqual(a.filter(Boolean).sort(), ['-15,9', '9,31'])
  assert.notDeepEqual(a, b)
})

test('castle tidy resets a quiet inspection and hands the whole group to the cleanup ladder before flock upkeep', async t => {
  const { ctx, bot, column } = setup()
  const farm = require('../src/behaviours/farmbuild')
  t.mock.method(farm, 'flockReady', () => true)
  t.mock.method(goal.MENU.farmbuild, 'feasible', () => true)
  assert.equal(grounds.ready(bot, ctx, Date.now()), null)
  column(-15, 9)
  castle.manualTidy(ctx.castle, true)
  assert.equal((await goal.decide(bot, ctx)).action, 'gather')
  assert.equal(ctx.stepPick.why, 'castle-grounds')
  gather(bot, ctx)
  const job = ctx.deforest
  assert.equal(job.logs.length, 15)
  assert.equal(job.survey.length, 0)
  job.tidy.afterCuts(job, 0)
  ctx.deforest = null
  assert.equal(ctx.stepStatus, 'failed:grounds-retry')
  assert.equal(grounds.ready(bot, ctx, Date.now() + 70000), null)
  assert.ok(grounds.ready(bot, ctx, Date.now() + 200000))
})

test('automatic visit finds floating tree beyond ordinary vision despite an occupied closer teammate', async () => {
  const { ctx, bot, blocks } = setup()
  const p = new Vec3(31, 70, 33)
  blocks.set(String(p), 'cherry_log')
  blocks.set(String(p.offset(0, 1, 0)), 'cherry_log')
  blocks.set(String(p.offset(0, 2, 0)), 'cherry_leaves')
  bot.players.A = { entity: { position: p } }
  bot.findBlocks = ({ point, maxDistance }) => point?.distanceTo(p) <= maxDistance ? [p] : []
  assert.equal((await goal.decide(bot, ctx)).action, 'gather')
  assert.equal(ctx.stepPick.why, 'whole-tree')
  assert.ok(ctx.treeQueue[0].floating)
  assert.equal(ctx.treeQueue[0].stump.z, 33)
})

test('owner orders and parked or unfinished projects do not admit grounds jobs', () => {
  const { ctx, bot, column } = setup()
  column(-15, 9)
  for (const key of ['bring', 'flat', 'patch', 'demolish', 'deforest']) {
    assert.equal(grounds.ready(bot, { ...ctx, [key]: {} }, Date.now()), null)
  }
  ctx.castle.parked = true
  assert.equal(grounds.ready(bot, ctx, Date.now()), null)
  ctx.castle.parked = false
  ctx.castle.phase = 'body'
  assert.equal(grounds.ready(bot, ctx, Date.now()), null)
})

test('distant manual and due visits bring a distracted farm worker back before flock upkeep', async t => {
  const farm = require('../src/behaviours/farmbuild')
  t.mock.method(farm, 'flockReady', () => true)
  t.mock.method(goal.MENU.farmbuild, 'feasible', () => true)
  for (const manual of [true, false]) {
    const { ctx, bot } = setup()
    bot.entity.position = new Vec3(84, 63, 99)
    bot.blockAt = () => null
    ctx.castle.visitedAt = 0
    if (manual) castle.manualTidy(ctx.castle, true)
    ctx.farmBuild = { pasture: true, built: true, site: { x: 80, y: 63, z: 100 } }
    ctx.step = 'farmbuild'
    ctx.stepStatus = 'running'
    assert.equal((await goal.decide(bot, ctx)).action, 'gocastle')
    assert.equal(ctx.stepPick.why, 'grounds-visit')
  }
})

test('routine grounds visits let a shepherd reach the flock and shut the gate', async () => {
  for (const work of [{ walkKey: 'pasture' }, { visitAt: Date.now() + 60000, pen: { shut: { tries: 0 } } }, { pen: { ep: { name: 'sheep' } } }, { pen: { breedShut: true } }]) {
    const { ctx, bot } = setup()
    bot.entity.position = new Vec3(84, 63, 99)
    bot.blockAt = () => null
    ctx.castle.visitedAt = 0
    ctx.farmBuild = { pasture: true, built: true, site: { x: 80, y: 63, z: 100 }, ...work }
    ctx.step = 'farmbuild'
    ctx.stepStatus = 'running'
    assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
    castle.manualTidy(ctx.castle, true)
    assert.equal((await goal.decide(bot, ctx)).action, 'gocastle')
  }
})

test('full packs can work on a column, but rotation leaves an active climber alone', () => {
  const { ctx, bot, column } = setup('A')
  column(-15, 9)
  bot.inventory.emptySlotCount = () => 0
  bot.players.B = { entity: { position: new Vec3(-14.5, 80, 10.5) } }
  assert.equal(grounds.ready(bot, ctx, 0), null)
  bot.players.B.entity.position.y = 65
  assert.ok(grounds.ready(bot, ctx, 70000))
})

test('only manual grounds passes whisper the online owner and unchanged retries stay quiet', async t => {
  const prev = process.env.OWNER_USERNAME
  t.after(() => {
    if (prev == null) delete process.env.OWNER_USERNAME
    else process.env.OWNER_USERNAME = prev
  })
  process.env.OWNER_USERNAME = 'Owner'
  for (const manual of [true, false]) {
    const { ctx, bot, column, blocks } = setup()
    const lines = []
    bot.chat = s => lines.push(s)
    bot.players['.owner'] = {}
    column(-15, 9)
    if (manual) castle.manualTidy(ctx.castle, true, false, false)
    await goal.decide(bot, ctx)
    gather(bot, ctx)
    const finish = () => {
      const job = ctx.deforest
      job.tidy.afterCuts(job, blocks.size ? 2 : 0)
      ctx.deforest = null
    }
    finish()
    for (const done of [false, true]) {
      const next = grounds.ready(bot, ctx, Date.now() + 200000, manual)
      grounds.start(bot, ctx, next, require('../src/behaviours/deforest'))
      if (done) blocks.clear()
      finish()
    }
    assert.deepEqual(lines, manual ? [
      '/msg .owner castle grounds at -15,9: clearing 15 blocks',
      '/msg .owner castle grounds at -15,9: pass ended, 15 remaining, 2 supports left',
      '/msg .owner castle grounds at -15,9: pass ended, 0 remaining, 0 supports left',
    ] : [])
  }
})

test('automatic scaffold sweep gets the crew before optional flock work', async t => {
  const { ctx, bot } = setup()
  Object.assign(ctx.castle, { fleetProject: 23, blueprintVersion: 200006 })
  t.mock.method(goal.MENU.gocastle, 'feasible', () => true)
  t.mock.method(castle, 'menuFact', () => {
    ctx.castleWord = { word: 'clear', scaffoldSweep: true }
    return 'clear'
  })
  t.mock.method(require('../src/behaviours/farmbuild'), 'flockReady', () => true)
  t.mock.method(goal.MENU.farmbuild, 'feasible', () => true)
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(ctx.stepPick.why, 'castle-cleanup')
})

test('automatic sweep lets the active sheep visitor finish the trip', async t => {
  const { ctx, bot } = setup()
  Object.assign(ctx.castle, { fleetProject: 23, blueprintVersion: 200006 })
  ctx.farmBuild = { built: true, pasture: true, site: new Vec3(44, 65, 12) }
  ctx.step = 'farmbuild'
  ctx.stepStatus = 'running'
  t.mock.method(castle, 'menuFact', () => {
    ctx.castleWord = { word: 'clear', scaffoldSweep: true }
    return 'clear'
  })
  t.mock.method(require('../src/behaviours/farmbuild'), 'flockReady', () => true)
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
})

for (const [word, action] of [['pane-none', 'castlefetch'], ['pane-batch', 'castle']]) {
  test('Gothic glazier chooses ' + action + ' before optional flock work', async t => {
    const { ctx, bot } = setup()
    Object.assign(ctx.castle, { fleetProject: 23, blueprintVersion: 200006 })
    t.mock.method(castle, 'menuFact', () => {
      ctx.castleWord = { glazing: ctx.castle, kind: 'pane', left: 524 }
      return word
    })
    t.mock.method(goal.MENU[action], 'feasible', () => true)
    t.mock.method(require('../src/behaviours/farmbuild'), 'flockReady', () => true)
    t.mock.method(goal.MENU.farmbuild, 'feasible', () => true)
    assert.equal((await goal.decide(bot, ctx)).action, action)
    assert.equal(ctx.stepPick.why, 'castle-glazing')
  })
}

test('Gothic glazier retries retired entrance panes from the carpeted gallery', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  bot.entity.position = new Vec3(203.5, 64, 33.5)
  const now = Date.now()
  const cells = require('../src/castle').decorPlan(st.site, 1, 200006).cells
  for (const z of [31, 32, 33]) {
    const c = cells.find(p => p.kind === 'pane' && p.x === 202 && p.y === 71 && p.z === z)
    const b = st.blocked['200006:' + c.idx] = { retired: true, retiredAt: now - 660000, tries: 8, why: 'unreachable', until: 0 }
    const open = () => castle.decorOpen(bot, st, now, true).includes(c)
    assert.equal(open(), false)
    const side = z === 33 ? 34 : 30
    blocks.set(String(new Vec3(200, 69, side)), 'oak_planks')
    blocks.set(String(new Vec3(200, 70, side)), 'white_carpet')
    b.why = 'protected'
    assert.equal(open(), false)
    b.why = 'unreachable'
    assert.equal(open(), true)
    assert.equal(b.tries, 0)
    castle.placeCell(bot, ctx, st, { ...c, glazing: 16 }, {}, now)
    const g = ctx.castleGoal
    assert.deepEqual([g.x, g.y, g.z], [200, 70, side])
    blocks.clear()
  }
})

test('retired Gothic west window can use the gallery five blocks along the wall', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  const now = Date.now()
  const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.x === 164 && p.y === 71 && p.z === 48)
  st.blocked['200006:' + c.idx] = { retired: true, retiredAt: now - 660000, tries: 8, why: 'unreachable', until: 0 }
  const open = () => castle.decorOpen(bot, st, now, true).includes(c)
  blocks.set(String(new Vec3(165, 69, 42)), 'birch_planks')
  assert.equal(open(), false)
  blocks.set(String(new Vec3(165, 69, 43)), 'birch_planks')
  assert.equal(open(), true)
  castle.placeCell(bot, ctx, st, { ...c, glazing: 16 }, {}, now)
  const g = ctx.castleGoal
  assert.deepEqual([g.x, g.y, g.z], [165, 70, 43])
})

test('retired Gothic east window uses the carpeted stone gallery beyond the boards', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  const now = Date.now()
  const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.x === 202 && p.y === 83 && p.z === 31)
  st.blocked['200006:' + c.idx] = { retired: true, retiredAt: now - 660000, tries: 8, why: 'unreachable', until: 0 }
  const open = () => castle.decorOpen(bot, st, now, true).includes(c)
  blocks.set(String(new Vec3(201, 79, 26)), 'birch_planks')
  blocks.set(String(new Vec3(201, 79, 31)), 'tuff')
  blocks.set(String(new Vec3(201, 80, 31)), 'white_carpet')
  assert.equal(open(), true)
  castle.placeCell(bot, ctx, st, { ...c, glazing: 16 }, {}, now)
  const g = ctx.castleGoal
  assert.deepEqual([g.x, g.y, g.z], [201, 80, 31])
})

test('retired Gothic tower pane can be glazed from the roof three blocks above', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  const now = Date.now()
  const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 202 && p.y === 104 && p.z === 12)
  st.blocked['200006:' + c.idx] = { retired: true, retiredAt: now - 660000, tries: 8, why: 'unreachable', until: 0 }
  const open = () => castle.decorOpen(bot, st, now, true).includes(c)
  blocks.set(String(new Vec3(198, 106, 12)), 'oak_planks')
  assert.equal(open(), false)
  blocks.set(String(new Vec3(201, 106, 12)), 'oak_planks')
  assert.equal(open(), true)
  castle.placeCell(bot, ctx, st, { ...c, glazing: 16 }, {}, now)
  const g = ctx.castleGoal
  assert.deepEqual([g.x, g.y, g.z], [201, 107, 12])
})

test('Gothic glazier prefers a usable gallery over a nearer suspended pane', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006 })
  bot.entity.position = new Vec3(187.3, 80.1, 9.7)
  const panes = require('../src/castle').decorPlan(st.site, 1, 200006).cells
  for (const p of panes) {
    if (p.kind !== 'pane') continue
    const open = (p.x === 198 && p.y === 80 && p.z === 8) || (p.x === 202 && p.y === 104 && p.z === 12)
    if (!open) blocks.set(String(new Vec3(p.x, p.y, p.z)), 'glass_pane')
  }
  for (const p of [new Vec3(198, 79, 8), new Vec3(202, 103, 12)]) blocks.set(String(p), 'stone')
  const pick = () => castle.glazingChoice(bot, ctx, st, Date.now()).y
  assert.equal(pick(), 80)
  blocks.set(String(new Vec3(200, 106, 12)), 'oak_planks')
  assert.equal(pick(), 104)
  bot.entity.position = new Vec3(196, 79, 8)
  assert.equal(pick(), 80)
})

test('Y83 gallery stop can reach the side face but not the pane centre', async t => {
  t.mock.method(require('../src/fleet-castle'), 'isCurrent', () => true)
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  const cell = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.x === 202 && p.y === 83 && p.z === 48)
  const c = { ...cell, glazing: 16 }
  ctx.step = 'castle'
  ctx.castleGoalIdx = c.idx
  bot.entity.position = new Vec3(201.3, 80, 43.3)
  blocks.set(String(new Vec3(201, 79, 43)), 'birch_planks')
  blocks.set(String(new Vec3(202, 82, 48)), 'andesite')
  const clicks = []
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = async (block, face) => { clicks.push([block.position, face]) }
  const attempt = async () => {
    castle.placeCell(bot, ctx, st, c, { name: 'glass_pane' }, Date.now())
    await new Promise(resolve => setImmediate(resolve))
  }
  await attempt()
  assert.equal(clicks.length, 0)
  const side = new Vec3(202, 83, 47)
  blocks.set(String(side), 'andesite')
  ctx.castleGoalIdx = c.idx
  await attempt()
  assert.deepEqual(clicks, [[side, new Vec3(0, 0, 1)]])
})

test('retired Gothic tower pane uses a clear stair landing when no deck is in reach', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  const now = Date.now()
  const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 164 && p.y === 101 && p.z === 54)
  st.blocked['200006:' + c.idx] = { retired: true, retiredAt: now - 660000, tries: 8, why: 'unreachable', until: 0 }
  const open = () => castle.decorOpen(bot, st, now, true).includes(c)
  blocks.set(String(new Vec3(165, 96, 54)), 'oak_stairs')
  const head = String(new Vec3(165, 98, 54))
  blocks.set(head, 'stone')
  assert.equal(open(), false)
  blocks.delete(head)
  assert.equal(open(), true)
  castle.placeCell(bot, ctx, st, { ...c, glazing: 16 }, {}, now)
  const g = ctx.castleGoal
  assert.deepEqual([g.x, g.y, g.z], [165, 97, 54])
})

test('unreachable Gothic pane alternates to a lower clear gallery within reach', () => {
  for (const [tries, obstructed, expected] of [[0, false, 92], [1, false, 90], [1, true, 92], [2, false, 92]]) {
    const { ctx, bot, blocks } = setup('B')
    const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
    const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 202 && p.y === 92 && p.z === 48)
    st.blocked['200006:' + c.idx] = { tries, why: 'unreachable' }
    bot.entity.position = new Vec3(201.3, 80, 43.3)
    blocks.set(String(new Vec3(201, 91, 43)), 'oak_planks')
    blocks.set(String(new Vec3(200, 89, 43)), 'oak_planks')
    blocks.set(String(new Vec3(199, 88, 43)), 'oak_planks') // beyond reach
    if (obstructed) blocks.set(String(new Vec3(200, 91, 43)), 'stone')
    castle.placeCell(bot, ctx, st, { ...c, glazing: 16 }, {}, Date.now())
    assert.equal(ctx.castleGoal.y, expected)
  }
})

test('third Gothic pane route tries the higher board when nearest and lowest coincide', () => {
  for (const [tries, obstructed, expected] of [[0, false, 92], [1, false, 92], [2, false, 93], [2, true, 92], [3, false, 92], [4, false, 93], [6, false, 93]]) {
    const { ctx, bot, blocks } = setup('B')
    const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
    const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 164 && p.y === 95 && p.z === 48)
    st.blocked['200006:' + c.idx] = { tries, why: 'unreachable' }
    bot.entity.position = new Vec3(167.5, 92, 57.5)
    blocks.set(String(new Vec3(165, 91, 43)), 'birch_planks')
    blocks.set(String(new Vec3(166, 92, 43)), 'oak_planks')
    if (obstructed) blocks.set(String(new Vec3(166, 94, 43)), 'stone')
    castle.placeCell(bot, ctx, st, { ...c, glazing: 14 }, {}, Date.now())
    assert.equal(ctx.castleGoal.y, expected)
  }
})

test('retired Y74 pane reopens only with a reachable supporting face from the gallery', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  const now = Date.now()
  const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 164 && p.y === 74 && p.z === 48)
  st.blocked['200006:' + c.idx] = { retired: true, retiredAt: now - 660000, tries: 8, why: 'unreachable', until: 0 }
  const open = () => castle.decorOpen(bot, st, now, true).includes(c)
  blocks.set(String(new Vec3(165, 74, 43)), 'oak_planks')
  blocks.set(String(new Vec3(164, 73, 48)), 'andesite')
  assert.equal(open(), false)
  blocks.set(String(new Vec3(164, 74, 47)), 'andesite')
  assert.equal(open(), true)
  castle.placeCell(bot, ctx, st, { ...c, glazing: 14 }, {}, now)
  const g = ctx.castleGoal
  assert.deepEqual([g.x, g.y, g.z], [165, 75, 43])
})

test('Y95 retry can change to a face route after both gallery paths fail', () => {
  for (const [tries, expected] of [[0, 92], [3, 91], [6, 91]]) {
    const { ctx, bot, blocks } = setup('B')
    const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
    const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 164 && p.y === 95 && p.z === 48)
    st.blocked['200006:' + c.idx] = { tries, why: 'unreachable' }
    blocks.set(String(new Vec3(165, 91, 43)), 'birch_planks')
    blocks.set(String(new Vec3(166, 92, 43)), 'oak_planks')
    blocks.set(String(new Vec3(164, 90, 43)), 'oak_planks')
    blocks.set(String(new Vec3(164, 95, 47)), 'cobblestone')
    castle.placeCell(bot, ctx, st, { ...c, glazing: 14 }, {}, Date.now())
    assert.equal(ctx.castleGoal.y, expected)
  }
})

test('Y74 glazing can reach a side face from carpeted boards with headroom', () => {
  const { ctx, bot, blocks } = setup('B')
  const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
  const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 202 && p.y === 74 && p.z === 18)
  const now = Date.now()
  st.blocked['200006:' + c.idx] = { retired: true, retiredAt: now - 660000, why: 'unreachable' }
  blocks.set(String(new Vec3(201, 74, 23)), 'cherry_planks')
  blocks.set(String(new Vec3(201, 75, 23)), 'white_carpet')
  blocks.set(String(new Vec3(202, 74, 19)), 'cobblestone')
  const head = String(new Vec3(201, 76, 23))
  blocks.set(head, 'stone')
  assert.equal(castle.decorOpen(bot, st, now, true).includes(c), false)
  blocks.delete(head)
  assert.equal(castle.decorOpen(bot, st, now, true).includes(c), true)
})

test('requeued Y95 face retry can use the higher roof board after the low route failed', () => {
  for (const [tries, requeues, expected] of [[3, 0, 91], [3, 1, 94], [3, 4, 94], [6, 4, 91]]) {
    const { ctx, bot, blocks } = setup('B')
    const st = Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006, blocked: {} })
    const c = require('../src/castle').decorPlan(st.site, 1, 200006).cells.find(p => p.kind === 'pane' && p.x === 202 && p.y === 95 && p.z === 48)
    st.blocked['200006:' + c.idx] = { tries, requeues, why: 'unreachable' }
    for (let i = 0; i < 4; i++) blocks.set(String(new Vec3(202 - i, 90 + i, 43)), 'oak_planks')
    blocks.set(String(new Vec3(202, 95, 47)), 'cobblestone')
    castle.placeCell(bot, ctx, st, { ...c, glazing: 14 }, {}, Date.now())
    assert.equal(ctx.castleGoal.y, expected)
  }
})
