'use strict'

// Prod bot3 76c57f1b (2026-11-17): 1 cell missing, torch-batch x87,
// castle<->gocastle, torches placed 0, floor holes flat at 2096. The batch
// word is capped by the cells' need (reserve included), a step that cannot
// lay fills the floor, and dark cells stay inside the gocastle leash.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')
const castlefetch = require('../src/behaviours/castlefetch')
const stockpile = require('../src/behaviours/stockpile')
const goal = require('../src/goal')

const SITE = { x: 100, y: 64, z: 200 }
const V = 2
const LAID = { stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', fence: 'oak_fence', door: 'oak_door', torch: 'torch', chest: 'chest' }
const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
const plan = blueprint.absPlan(SITE, 0, V)

function painted(missing) {
  const cells = new Map()
  for (const c of plan.cells) cells.set(key(c.x, c.y, c.z), blueprint.isPlaceTarget(c.kind) ? LAID[c.kind] : 'air')
  if (missing) cells.set(key(missing.x, missing.y, missing.z), 'air')
  return cells
}
function hole(cells) {
  for (let dx = 0; dx < 31; dx++) for (let dz = 0; dz < 27; dz++) {
    const k = key(SITE.x + dx, SITE.y - 1, SITE.z + dz)
    if (!plan.at.has(k)) { cells.set(k, 'air'); return }
  }
}
function worldBot(cells, items) {
  return {
    entity: { position: { x: SITE.x + 15.5, y: SITE.y, z: SITE.z + 13.5 } },
    inventory: { items: () => items },
    players: {},
    pathfinder: { goal: null, setGoal(g) { this.goal = g }, isMoving: () => false, stop() {} },
    setControlState() {},
    clearControlStates() {},
    chat() {},
    blockAt(p) {
      const k = key(p.x, p.y, p.z)
      const name = cells.has(k) ? cells.get(k) : (p.y < SITE.y ? 'dirt' : 'air')
      return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' || name === 'torch' ? 'empty' : 'block', light: 15 }
    },
  }
}
const own = () => ({ site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'body', blocked: {} })
const quiet = (fn) => { const o = console.log; console.log = () => {}; try { return fn() } finally { console.log = o } }

describe('castle batch capped by need', () => {
  it('1 torch cell missing with 4 torches: the word is a batch and the step lays it', () => {
    const torch = plan.cells.find((c) => c.kind === 'torch')
    const bot = worldBot(painted(torch), [{ name: 'torch', count: 4 }])
    const ctx = { castle: own() }
    assert.equal(quiet(() => castle.menuFact(bot, ctx, Date.now())), 'torch-batch')
    assert.equal(ctx.castleWord.left, 1)
    quiet(() => castle(bot, ctx))
    assert.equal(ctx.castle.status, 'building')
  })
  it('a reserve never blocks the last cells: 1 plank for 1 planks cell lays', () => {
    const pl = plan.cells.find((c) => c.kind === 'planks')
    const bot = worldBot(painted(pl), [{ name: 'oak_planks', count: 1 }])
    const ctx = { castle: own() }
    assert.equal(quiet(() => castle.menuFact(bot, ctx, Date.now())), 'planks-batch')
    assert.ok(castle.usable(bot, 'planks', ctx) < 1, 'below the reserve without need')
  })
  it('a batch wait runs the floor fill instead of failing', () => {
    const planks = plan.cells.find((c) => c.kind === 'planks')
    const cells = painted(planks)
    hole(cells)
    const bot = worldBot(cells, [{ name: 'dirt', count: 64 }])
    const ctx = { castle: own() }
    assert.equal(quiet(() => castle.menuFact(bot, ctx, Date.now())), 'planks-none', 'none keeps the fetch')
    quiet(() => castle(bot, ctx))
    assert.equal(ctx.castle.status, 'filling a floor hole')
    assert.notEqual(ctx.stepStatus, 'failed:no-planks')
  })
  it('keeps large fleet helpers on masonry even with cached lighting targets', t => {
    const member = t.mock.method(require('../src/fleet-castle'), 'memberIndex', () => 0)
    const ctx = {}
    const bot = { blockAt: p => ({ name: p.y === SITE.y - 1 ? 'stone' : 'air', boundingBox: p.y === SITE.y - 1 ? 'block' : 'empty', light: 0 }) }
    const st = { site: SITE, rot: 1, blueprintVersion: 200006, fleetProject: true, phase: 'body', blocked: {} }
    const targets = () => quiet(() => castle.darkTargets(bot, ctx, st, Date.now()))
    assert.ok(targets().length)
    member.mock.mockImplementation(() => 2)
    assert.deepEqual(targets(), [])
    st.phase = 'complete'
    assert.ok(targets().length)
    st.progress = { done: 28171, total: 28254 }
    assert.equal(targets().length, 0)
    member.mock.mockImplementation(() => 0)
    assert.ok(targets().length)
    member.mock.mockImplementation(() => 2)
    st.progress.done = st.progress.total
    assert.ok(targets().length)
  })
  it('dark cells past the gocastle leash are not targets', () => {
    const bot = { blockAt: (p) => ({ name: p.y === 63 ? 'stone' : 'air', boundingBox: p.y === 63 ? 'block' : 'empty', light: 0 }) }
    const st = { site: { x: 0, y: 64, z: 0 }, rot: 0, blocked: {} }
    const ctx = { danger: { spots: [{ x: 15 + 80, y: 64, z: 13, at: Date.now(), r: 16 }] } }
    const list = quiet(() => castle.darkTargets(bot, ctx, st, Date.now()))
    assert.ok(list.length > 0)
    assert.ok(list.every((c) => Math.hypot(c.x - 15, c.z - 13) <= 60), 'every target inside the leash')
  })
})

describe('hot castle lighting on a full pack', () => {
  function lighting(t) {
    const oldBody = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (oldBody == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = oldBody })
    const items = [{ name: 'charcoal', count: 1 }, { name: 'stick', count: 1 },
      { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
      ...Array.from({ length: 32 }, () => ({ name: 'bone', count: 64 }))]
    const bot = worldBot(painted(plan.cells.find(c => c.kind === 'stone')), items)
    bot.inventory.emptySlotCount = () => 36 - items.length
    bot.health = bot.food = 20
    bot.time = { timeOfDay: 6000 }
    const blockAt = bot.blockAt
    let light = 0
    bot.blockAt = p => ({ ...blockAt(p), light })
    const ctx = { castle: own(), castleDangerAt: Date.now(), work: true, step: 'equip', stepStatus: 'failed:equip-blocks' }
    stockpile.holdAcquireCapacity(ctx, 'stone')
    return { bot, ctx, items, relight() { light = 15; ctx.castleDark = null } }
  }

  it('dispatches the selected torch work while stone still waits for inventory', async t => {
    const { bot, ctx, items } = lighting(t)
    const stoneWait = stockpile.acquireCapacity(ctx, 'stone')
    const crafts = []
    t.mock.method(castlefetch.deps, 'craftItem', (_bot, _ctx, names) => {
      crafts.push(names[0])
      assert.equal(names[0], 'torch')
      for (const name of ['charcoal', 'stick']) {
        const index = items.findIndex(i => i.name === name)
        assert.ok(index >= 0)
        items.splice(index, 1)
      }
      items.push({ name: 'torch', count: 4 })
      return { done: true }
    })
    assert.equal(goal.goalFacts(bot, ctx).castle, 'torch-none')
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
    assert.equal(ctx.stepStatus, 'running')
    castlefetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.deepEqual(crafts, ['torch'])
    assert.equal(items.find(i => i.name === 'torch').count, 4)
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), stoneWait)
    assert.equal(castle.menuFact(bot, ctx), 'torch-batch')
  })

  it('reports an actual missing torch source without consuming a stone inventory wait', async t => {
    const { bot, ctx, items } = lighting(t)
    items[0] = { name: 'bone', count: 64 }
    const stoneWait = stockpile.acquireCapacity(ctx, 'stone')
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
    castlefetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-torch')
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), stoneWait)
  })

  it('lets an in-flight quarry finish when the site becomes dark and dangerous', async t => {
    const { bot, ctx, items } = lighting(t)
    delete ctx.castleDangerAt
    items.pop()
    ctx.step = 'castlefetch'
    ctx.stepStatus = 'running'
    const entry = new Vec3(SITE.x - 50, SITE.y, SITE.z - 50)
    const face = entry.offset(3, 0, 0)
    bot.entity.position = entry.offset(0.5, 0, 0.5)
    bot.entity.onGround = true
    bot.game = { dimension: 'overworld', minY: 0, height: SITE.y + 8 }
    bot.spawnPoint = entry
    bot.supportsGuardedDig = true
    bot.heldItem = items.find(i => i.name === 'stone_pickaxe')
    bot.findBlocks = () => []
    bot.mine = t.mock.fn()
    t.mock.method(require('../src/memory'), 'save', () => true)
    const atSite = bot.blockAt
    let rock = true
    bot.blockAt = p => {
      if (p.x > face.x + 5) return atSite(p)
      const lane = p.y >= entry.y && p.z === entry.z && p.x >= entry.x && p.x <= face.x
      const name = rock && face.equals(p) ? 'andesite' : lane ? 'air' : 'bedrock'
      return { position: p, name, stateId: { andesite: 2, air: 0, bedrock: 1 }[name], boundingBox: name === 'air' ? 'empty' : 'block' }
    }
    const cut = Promise.withResolvers()
    bot.dig = t.mock.fn(async (block, _look, _face, check, guard) => {
      assert.ok(block.position.equals(face) && check())
      assert.equal(guard.expectedStateId, block.stateId)
      assert.ok(guard.consume())
      await cut.promise
      rock = false
      items.push({ name: 'andesite', count: 1 })
    })
    async function tick() {
      castlefetch(bot, ctx)
      await new Promise(resolve => setImmediate(resolve))
      const g = bot.pathfinder.goal
      if (g) bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
    }
    for (let i = 0; i < 15 && !bot.dig.mock.callCount(); i++) await tick()
    assert.equal(bot.dig.mock.callCount(), 1)
    assert.equal(ctx.castleFetch.kind, 'stone')
    assert.ok(ctx.castleFetch.quarryTrip.busy)
    ctx.castleDangerAt = Date.now()
    assert.equal(castle.menuFact(bot, ctx), 'stone-none')
    assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
    await tick()
    assert.equal(bot.dig.mock.callCount(), 1)
    cut.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(ctx.stepStatus, 'running')
    assert.ok(!bot.entity.position.floored().equals(entry), 'the cut does not finish the away leg')
    for (let i = 0; i < 20 && ctx.stepStatus === 'running'; i++) {
      assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
      await tick()
    }
    assert.equal(items.find(i => i.name === 'andesite').count, 1)
    assert.deepEqual(bot.entity.position.floored(), entry)
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
    assert.equal(bot.mine.mock.callCount(), 0)
  })

  it('yields optional lighting to masonry during a full-pack torch hold', t => {
    const { bot, ctx, items } = lighting(t)
    items[4] = { name: 'cobblestone', count: 64 }
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
    stockpile.holdAcquireCapacity(ctx, 'torch', null, true)
    assert.equal(castle.menuFact(bot, ctx), 'stone-batch')
    items[5] = { name: 'torch', count: 16 }
    assert.equal(castle.menuFact(bot, ctx), 'torch-batch')
    items.pop()
    items[5] = { name: 'bone', count: 64 }
    items.splice(20)
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
  })

  it('prep never words torch: castle() lays no dark cell before the body (h0lo.30)', t => {
    const { bot, ctx } = lighting(t)
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
    ctx.castle = { ...own(), phase: 'prep' }
    ctx.castleDark = null
    const w = quiet(() => castle.menuFact(bot, ctx))
    assert.ok(!/^torch-/.test(w), w)
  })

  it('rechecks the torch target, ask budget and project while the torch leg is active', t => {
    const { bot, ctx, relight } = lighting(t)
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
    ctx.step = 'castlefetch'
    ctx.stepStatus = 'running'
    ctx.castleFetch = { kind: 'torch' }
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
    ctx.castleDarkAsk.rest = Date.now() + 60000
    assert.equal(castle.menuFact(bot, ctx), 'stone-none')
    ctx.step = 'equip'
    ctx.castleDarkAsk = null
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
    ctx.step = 'castlefetch'
    ctx.castle = own()
    assert.equal(castle.menuFact(bot, ctx), 'stone-none')
    ctx.step = 'equip'
    assert.equal(castle.menuFact(bot, ctx), 'torch-none')
    ctx.step = 'castlefetch'
    ctx.castle.parked = true
    assert.equal(castle.menuFact(bot, ctx), 'parked')
    ctx.castle.parked = false
    relight()
    assert.equal(castle.menuFact(bot, ctx), 'stone-none')
  })
})

it('requests roof lights ahead of cleanup and skips unsupported lights after a blast', t => {
  t.mock.method(require('../src/fleet-castle'), 'isCurrent', () => true)
  const st = { site: SITE, blueprintVersion: 200006, rot: 1, phase: 'complete', fleetProject: true, blocked: {} }
  const { cells, roofLights } = blueprint.absPlan(SITE, 1, 200006)
  const world = new Map(cells.map(c => [key(c.x, c.y, c.z), LAID[c.kind] || 'air']))
  const items = []
  const bot = worldBot(world, items)
  const ctx = { castle: st }
  const target = roofLights.at(-1)
  world.set(key(target.x, target.y, target.z), 'air')
  bot.entity.position = new Vec3(target.x + 2, target.y, target.z)
  const word = () => quiet(() => castle.menuFact(bot, ctx, Date.now()))
  assert.equal(word(), 'torch-none')
  assert.equal(ctx.castleWord.lightingProject, st)
  ctx.step = 'castlefetch'
  ctx.stepStatus = 'running'
  assert.equal(word(), 'torch-none')
  ctx.castleFetch = { kind: 'torch' }
  assert.equal(word(), 'torch-none')
  items.push({ name: 'torch', count: 8 })
  assert.equal(word(), 'torch-batch')
  world.set(key(target.x, target.y - 1, target.z), 'air')
  assert.ok(!word().startsWith('torch-'))
})

it('a Gothic helper with materials repairs the blast before chasing an unrelated danger torch', t => {
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'memberIndex', () => 2)
  t.mock.method(fleet, 'isCurrent', () => true)
  const st = { site: SITE, blueprintVersion: 200006, rot: 1, phase: 'complete', fleetProject: true, blocked: {} }
  const plan = blueprint.absPlan(SITE, 1, 200006)
  const names = { ...LAID, stairs: 'cobblestone_stairs', gate: 'oak_fence_gate' }
  const world = new Map(plan.cells.map(c => [key(c.x, c.y, c.z), names[c.kind] || 'air']))
  const torch = plan.cells.find(c => c.kind === 'torch' && c.dy === 21)
  const board = plan.cells.find(c => c.kind === 'planks' && c.dy === 25)
  for (const c of [torch, board]) world.set(key(c.x, c.y, c.z), 'air')
  const bot = worldBot(world, [{ name: 'torch', count: 10 }, { name: 'oak_planks', count: 32 }])
  const block = bot.blockAt
  bot.blockAt = p => ({ ...block(p), getProperties: () => ({ half: "bottom", facing: blueprint.faceName(plan.at.get(key(p.x, p.y, p.z))?.face) }) })
  const ctx = { castle: st, castleDangerAt: Date.now() }
  assert.equal(quiet(() => castle.menuFact(bot, ctx)), 'planks-batch')
  const selected = castle.pick(bot, ctx, st, plan.cells, plan.key, Date.now())
  assert.equal(selected.idx, board.idx)
})
