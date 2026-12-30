'use strict'

// h0lo.64: temporary-block ledger + tidy step.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const litter = require('../src/litter')
const tidy = require('../src/behaviours/tidy')

function world() {
  const blocks = new Map()
  const k = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  const at = (p) => {
    const name = blocks.get(k(p)) || (p.y < 64 ? 'grass_block' : 'air')
    return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const goals = []
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    game: { dimension: 'overworld' },
    inventory: { items: () => [{ name: 'dirt', count: 5 }, { name: 'cobblestone', count: 5 }] },
    blockAt: at,
    pathfinder: { setGoal: (g) => goals.push(g), isMoving: () => false, goal: null },
    dig: async (b) => { blocks.set(k(b.position), 'air') },
  }
  return { bot, blocks, at, goals, k }
}

function place(w, ctx, p, name) {
  const old = w.at(p)
  w.blocks.set(w.k(p), name)
  litter.onBlockUpdate(w.bot, ctx, old, w.at(p), 0)
}

test('a pillar under the feet is ledgered; a build step or a far block is not', () => {
  const w = world()
  const ctx = { step: 'gather' }
  place(w, ctx, new Vec3(0, 64, 0), 'dirt')
  w.bot.entity.position = new Vec3(0.5, 65, 0.5)
  place(w, ctx, new Vec3(0, 65, 0), 'dirt')
  place(w, ctx, new Vec3(5, 64, 0), 'dirt') // far: someone else
  place(w, ctx, new Vec3(1, 65, 0), 'oak_planks') // not carried: a player's block
  ctx.step = 'castle'
  place(w, ctx, new Vec3(1, 64, 0), 'cobblestone') // blueprint work
  assert.deepEqual(ctx.litter.map((e) => e.y), [64, 65])
  // A player swapping a ledger block drops it: never ours again.
  w.blocks.set('0,64,0', 'oak_log')
  litter.onBlockUpdate(w.bot, ctx, { name: 'dirt', position: new Vec3(0, 64, 0) }, w.at(new Vec3(0, 64, 0)))
  assert.deepEqual(ctx.litter.map((e) => e.y), [65])
})

test('recovery pillars are ledgered even under a build step', () => {
  const w = world()
  const ctx = { step: 'castle', recovery: { action: 'pillar_up' } }
  place(w, ctx, new Vec3(0, 64, 0), 'cobblestone')
  assert.equal(ctx.litter[0].reason, 'pillar_up')
})

test('due: left behind after 30 s, or 10 min old; within 64', () => {
  const w = world()
  const ctx = { litter: [{ x: 0, y: 64, z: 0, name: 'dirt', dim: 'overworld', reason: 'move', t: 0 }] }
  assert.equal(litter.due(w.bot, ctx, 60000).length, 0) // still beside it
  assert.equal(litter.due(w.bot, ctx, litter.OLD_MS).length, 1)
  w.bot.entity.position = new Vec3(10.5, 64, 0.5)
  assert.equal(litter.due(w.bot, ctx, 60000).length, 1)
  w.bot.entity.position = new Vec3(100.5, 64, 0.5)
  assert.equal(litter.due(w.bot, ctx, litter.OLD_MS).length, 0)
})

// Fake body for tidy: goals teleport (a climb goal towers a helper column
// beside the pillar through the ledger tracker), digs fall the body 1 block
// at a time, and every world change goes through litter.onBlockUpdate.
async function runTidy(w, ctx, max) {
  const setBlock = (x, y, z, name) => {
    const p = new Vec3(x, y, z)
    const old = w.at(p)
    w.blocks.set(w.k(p), name)
    litter.onBlockUpdate(w.bot, ctx, old, w.at(p))
  }
  w.bot.pathfinder.setGoal = (g) => {
    w.goals.push(g)
    if (!g || g.x === undefined) return
    const p = w.bot.entity.position
    if (g.y > p.y + 1) { // climb: tower a helper beside the column, then step over
      const hx = g.x + 1
      const hz = g.z
      for (let y = Math.floor(p.y); y < g.y; y++) {
        w.bot.entity.position = new Vec3(hx + 0.5, y + 1, hz + 0.5)
        setBlock(hx, y, hz, 'dirt')
      }
    }
    w.bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
  }
  const dug = []
  w.bot.dig = async (b) => {
    dug.push(`${b.position.x},${b.position.y}`)
    setBlock(b.position.x, b.position.y, b.position.z, 'air')
    const p = w.bot.entity.position
    while (w.at(p.offset(0, -1, 0)).boundingBox === 'empty') {
      const before = p.y
      w.bot.entity.position = p.offset(0, -1, 0)
      assert.ok(before - w.bot.entity.position.y <= 1)
      break // one block per dig at most (tidy never digs with air below)
    }
  }
  for (let i = 0; i < max && ctx.stepStatus !== 'done'; i++) {
    tidy(w.bot, ctx)
    await new Promise((r) => setImmediate(r))
  }
  return dug
}

test('tidy removes a 10-high pillar: climbs (helper ledgered), digs down from the top, clears the helper', async () => {
  const w = world()
  const ctx = { step: 'tidy', stepGen: 1, litter: [] }
  for (let y = 64; y < 74; y++) {
    w.blocks.set(`0,${y},0`, 'dirt')
    ctx.litter.push({ x: 0, y, z: 0, name: 'dirt', dim: 'overworld', reason: 'gather', t: 0 })
  }
  w.bot.entity.position = new Vec3(3.5, 64, 0.5)
  await runTidy(w, ctx, 200)
  assert.equal(ctx.stepStatus, 'done')
  for (let y = 64; y < 80; y++) {
    assert.equal(w.blocks.get(`0,${y},0`) || 'air', 'air', `pillar y=${y}`)
    assert.equal(w.blocks.get(`1,${y},0`) || 'air', 'air', `helper y=${y}`)
  }
  assert.equal(ctx.litter.length, 0)
  assert.ok(ctx.loot, 'pickup walk queued over the drops')
})

test('tidy digs a short column top-down from beside it and finishes done', async () => {
  const w = world()
  const ctx = { step: 'tidy', stepGen: 1, litter: [] }
  for (const y of [64, 65, 66]) {
    w.blocks.set(`0,${y},0`, 'dirt')
    ctx.litter.push({ x: 0, y, z: 0, name: 'dirt', dim: 'overworld', reason: 'pillar_up', t: 0 })
  }
  w.bot.entity.position = new Vec3(2.5, 64, 0.5)
  const dug = []
  const dig = w.bot.dig
  w.bot.dig = async (b) => { dug.push(b.position.y); return dig(b) }
  for (let i = 0; i < 10 && ctx.stepStatus !== 'done'; i++) {
    tidy(w.bot, ctx)
    await new Promise((r) => setImmediate(r))
    // the world's blockUpdate drops the dug entry
    for (const e of [...ctx.litter]) if (w.blocks.get(`${e.x},${e.y},${e.z}`) === 'air') litter.onBlockUpdate(w.bot, ctx, { name: 'dirt', position: new Vec3(e.x, e.y, e.z) }, w.at(new Vec3(e.x, e.y, e.z)))
  }
  assert.deepEqual(dug, [66, 65, 64])
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(ctx.progressMarks, 3)
})

test('tidy never digs a changed cell', () => {
  const w = world()
  const ctx = { step: 'tidy', stepGen: 1, litter: [{ x: 0, y: 64, z: 0, name: 'dirt', dim: 'overworld', reason: 'move', t: 0 }] }
  w.blocks.set('0,64,0', 'oak_planks')
  w.bot.entity.position = new Vec3(2.5, 64, 0.5)
  w.bot.dig = async () => assert.fail('dug a player block')
  tidy(w.bot, ctx)
  assert.equal(ctx.litter.length, 0)
})

// V2 bridge/chunks.js returns prismarine blocks with local collision shapes,
// or null for unloaded cells. The player footprint matches unpin.js bodyBox.
function ledge(t, x, z) {
  const old = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (old === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
  const w = world()
  w.bot.entity.position = new Vec3(x, 70, z)
  w.bot.entity.onGround = true
  const e = { x: -1, y: 69, z: -1, name: 'stone', dim: 'overworld', reason: 'lighthouse-access', t: 0 }
  w.blocks.set(w.k(e), e.name)
  const ctx = { step: 'tidy', stepGen: 1, litter: [e] }
  return { ...w, ctx, e }
}

test('V2 tidy skips sole edge footing and digs another due column immediately', (t) => {
  const { bot, ctx, e, blocks, k } = ledge(t, 0.1, -0.5)
  const other = { ...e, x: 2 }
  ctx.litter.push(other)
  blocks.set(k(other), other.name)
  tidy(bot, ctx)
  assert.equal(blocks.get(k(e)), 'stone')
  assert.equal(blocks.get(k(other)), 'air')
})

test('V2 tidy yields on a diagonal with unknown or lower footing, then resumes after moving', (t) => {
  const { bot, ctx, e, blocks, k, at } = ledge(t, 0.1, 0.1)
  bot.entity.position.y += 1e-8
  ctx.tidy = { gen: ctx.stepGen, target: e }
  bot.blockAt = (p) => {
    if (k(p) === '0,69,0') return null
    if (k(p) === '0,69,-1') return { ...at(p), name: 'stone_slab', boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.5, 1]] }
    return at(p)
  }
  tidy(bot, ctx)
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(blocks.get(k(e)), 'stone')
  const day = { time: 'day' }
  assert.equal(tidy.tidyFeasible(day, bot, ctx), false)
  bot.entity.position = new Vec3(-1.5, 70, -0.5)
  blocks.set('-2,69,-1', 'stone')
  assert.equal(tidy.tidyFeasible(day, bot, ctx), true)
  ctx.stepGen++
  tidy(bot, ctx)
  assert.equal(blocks.get(k(e)), 'air')
})

test('V2 tidy rechecks side and centre footing after bridge equip without a strike', async (t) => {
  const { bot, ctx, e, blocks, k } = ledge(t, 0.1, -0.25)
  blocks.set('0,69,0', 'stone')
  // bridge/interact.js equips a main-pack tool before checking canDig
  // and sending dig.start. Exercise that real handoff with a moving body.
  const calls = []
  bot.transport = { call: async (method) => { calls.push(method) } }
  bot.pathfinder.bestHarvestTool = () => ({ slot: 10 })
  require('../src/bridge/interact').installInteract(bot)
  for (const x of [0.1, -0.5]) {
    bot.entity.position = new Vec3(0.1, 70, -0.25)
    bot.equip = async () => { bot.entity.position = new Vec3(x, 70 - 1e-8, -0.4) }
    tidy(bot, ctx)
    assert.equal(ctx.tidy.digging, true)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls.includes('dig.start'), false)
    assert.equal(ctx.tidy.digging, false)
    assert.equal(e.fails, undefined)
    assert.equal(blocks.get(k(e)), 'stone')
  }
})

test('V2 tidy accepts independent corner support', (t) => {
  const { bot, ctx, e, blocks, k } = ledge(t, 0.1, 0.1)
  blocks.set('0,69,-1', 'stone')
  tidy(bot, ctx)
  assert.equal(blocks.get(k(e)), 'air')
  assert.equal(blocks.get('0,69,-1'), 'stone')
})

test('V2 tidy accepts guarded top descent', (t) => {
  const { bot, ctx, e, blocks, k } = ledge(t, -0.5, -0.5)
  blocks.set('-1,68,-1', 'stone')
  tidy(bot, ctx)
  assert.equal(blocks.get(k(e)), 'air')
  assert.equal(blocks.get('-1,68,-1'), 'stone')
})

test('V2 tidy still protects planned terrain with independent footing', (t) => {
  const { bot, ctx, e, blocks, k } = ledge(t, 0.1, -0.5)
  blocks.set('0,69,-1', 'stone')
  ctx.home = { site: e, interior: { min: e, max: e } }
  tidy(bot, ctx)
  assert.equal(blocks.get(k(e)), 'stone')
  assert.equal(ctx.litter.length, 0)
})

test('memory round-trip keeps the ledger', () => {
  const e = [{ x: 1, y: 2, z: 3, name: 'dirt', dim: 'overworld', reason: 'move', t: 5 }, { bad: true }]
  assert.deepEqual(litter.entriesOf(e), [e[0]])
})

test('hostile return delays scaffold retry without losing the block', () => {
  const goal = require('../src/goal')
  const w = world()
  const ctx = { step: 'gather' }
  place(w, ctx, new Vec3(0, 64, 0), 'dirt')
  w.bot.entity.position = new Vec3(10, 64, 0)
  const available = () => goal.MENU.tidy.feasible({ time: 'day' }, w.bot, ctx)
  assert.equal(available(), true)
  ctx.step = 'tidy'
  goal._applyChoice(w.bot, ctx, {}, { step: 'gohome', source: 'survival' }, 'tidy', false, 'hostiles', '')
  assert.equal(available(), false)
  ctx.tidyRetryAt -= 80_000
  assert.equal(available(), false)
  ctx.tidyRetryAt -= 100_001
  assert.equal(available(), true)
})

test('V2 cleanup retires a stale support inside a flat floor and still removes the one above', async (t) => {
  const { bot, ctx, e, blocks, k } = ledge(t, 0.5, -0.5)
  e.reason = 'tidy'
  const upper = { ...e, x: -2, y: 70 }
  ctx.litter.push(upper)
  blocks.set(k(upper), upper.name)
  require('../src/flat-surfaces').remember(bot, ctx, { cx: 3, cz: -5, r: 6, level: 69 })
  tidy(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  tidy(bot, ctx)
  tidy(bot, ctx)
  assert.equal(blocks.get(k(e)), 'stone')
  assert.ok(!ctx.litter.includes(e))
  assert.equal(blocks.get(k(upper)), 'air')
})

test('ordinary tidy leaves elevated fleet lighthouse walks to the sweep, including cached targets', t => {
  const { bot, ctx, e, goals, blocks, k } = ledge(t, 6.5, 0.5)
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), false)
  e.reason = 'move'
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), true)
  ctx.castle = { site: { x: -9, y: 64, z: -12 }, rot: 2, phase: 'complete', fleetProject: 20,
    blueprintVersion: require('../src/castle').lighthouseVersion(92) }
  ctx.tidy = { gen: ctx.stepGen, target: e }
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), false)
  tidy(bot, ctx)
  assert.equal(goals.filter(Boolean).length, 0)
  assert.equal(ctx.litter[0], e)
  bot.entity.position = new Vec3(1.5, 70, 0.5)
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), true)
  tidy(bot, ctx)
  assert.equal(blocks.get(k(e)), 'air')
})

test('tower cleanup defers distant underground recover columns without losing the receipt', t => {
  const { bot, ctx, e, goals } = ledge(t, 6.5, 0.5)
  Object.assign(e, { x: 11, y: 40, z: 26, reason: 'recover' })
  ctx.castle = { site: { x: -36, y: 65, z: -12 }, phase: 'complete', fleetProject: 20,
    upkeepOwed: true, blueprintVersion: require('../src/castle').lighthouseVersion(92) }
  ctx.tidy = { gen: ctx.stepGen, target: e }
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), false)
  tidy(bot, ctx)
  assert.equal(goals.filter(Boolean).length, 0)
  assert.equal(ctx.litter[0], e)
  ctx.llmOrder = { explicit: true, i: 0, steps: [{ step: 'tidy' }] }
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), true)
  delete ctx.llmOrder
  ctx.castle.upkeepOwed = false
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), true)
})

test('after handback autonomous tidy keeps deep castle receipts for local pickup', t => {
  const { bot, ctx, e, goals, blocks, k } = ledge(t, 11.5, 11.5)
  ctx.castle = { site: { x: 8, y: 65, z: -12 }, phase: 'complete', fleetProject: 21 }
  Object.assign(e, { x: 25, y: 52, z: 17, reason: 'recover' })
  blocks.set(k(e), e.name)
  bot.entity.position.y = 56
  ctx.tidy = { gen: ctx.stepGen, target: e }
  const feasible = () => tidy.tidyFeasible({ time: 'day' }, bot, ctx)
  assert.equal(feasible(), false)
  tidy(bot, ctx)
  assert.equal(goals.filter(Boolean).length, 0)
  assert.equal(ctx.litter[0], e)
  ctx.llmOrder = { explicit: true, i: 0, steps: [{ step: 'tidy' }] }
  assert.equal(feasible(), true)
  delete ctx.llmOrder
  bot.entity.position = new Vec3(24.5, 52, 17.5)
  assert.equal(feasible(), true)
})

test('V2 persistent noPath lets tidy count one failed walk per attempt', t => {
  const { bot, ctx, e, goals } = ledge(t, 6.5, 0.5)
  const unreachable = require('../src/unreachable')
  e.reason = 'move'
  ctx.work = true
  ctx.lastPathStatus = 'noPath'
  bot.pathfinder.isMoving = () => true
  for (let attempt = 1; attempt <= 3; attempt++) {
    tidy(bot, ctx)
    bot.pathfinder.goal = goals.at(-1)
    assert.ok(bot.pathfinder.goal)
    for (let i = 0; i < 20; i++) {
      assert.equal(unreachable.tick(bot, ctx), false)
      tidy(bot, ctx)
    }
    assert.equal(e.fails, attempt)
  }
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), false)
})

test('underground residence worker keeps elevated tidy receipts until resurfacing', t => {
  const { bot, ctx, e, goals, blocks, k } = ledge(t, 2.3, -17.7)
  ctx.castle = { site: { x: 8, y: 65, z: -12 }, phase: 'complete', fleetProject: 21 }
  Object.assign(e, { x: -34, y: 94, z: -18, reason: 'move', fails: 2 })
  blocks.set(k(e), e.name)
  bot.entity.position.y = 48
  ctx.tidy = { gen: ctx.stepGen, target: e, ticks: 19 }
  const feasible = () => tidy.tidyFeasible({ time: 'day' }, bot, ctx)
  assert.equal(feasible(), false)
  tidy(bot, ctx)
  assert.equal(goals.filter(Boolean).length, 0)
  assert.equal(e.fails, 2)
  assert.equal(ctx.litter[0], e)
  ctx.llmOrder = { explicit: true, i: 0, steps: [{ step: 'tidy' }] }
  assert.equal(feasible(), true)
  delete ctx.llmOrder
  bot.entity.position.y = 65
  assert.equal(feasible(), true)
})

test('after handback high autonomous tidy walks cannot scaffold back onto the column', t => {
  const { bot, ctx, e, goals, blocks, k } = ledge(t, 6.5, 0.5)
  ctx.castle = { site: { x: 8, y: 65, z: -12 }, phase: 'complete', fleetProject: 21 }
  e.reason = 'tidy'
  e.y = 119
  blocks.set(k(e), e.name)
  bot.entity.position.y = 117
  tidy(bot, ctx)
  assert.equal(goals.at(-1)?.tidyWalk, true)
  assert.ok(ctx.litter.includes(e))
})

test('autonomous tidy does not descend a chunk below home for an outlying escape block', t => {
  const { bot, ctx, e, blocks, k } = ledge(t, 23.5, 5.5)
  ctx.castle = { site: { x: 8, y: 65, z: -12 }, phase: 'complete', fleetProject: 21 }
  bot.entity.position.y = 65
  Object.assign(e, { x: -1, y: 45, z: 42, reason: 'gohome' })
  blocks.set(k(e), e.name)
  const feasible = () => tidy.tidyFeasible({ time: 'day' }, bot, ctx)
  assert.equal(feasible(), false)
  assert.equal(ctx.litter[0], e)
  bot.entity.position = new Vec3(0.5, 45, 42.5)
  assert.equal(feasible(), true)
})

test('failed high residence tidy waits for a higher approach without retiring the column', t => {
  const { bot, ctx, e, blocks, k } = ledge(t, 2.5, 62.5)
  ctx.castle = { site: { x: 8, y: 65, z: -12 }, phase: 'complete', fleetProject: 21 }
  Object.assign(e, { x: 3, y: 95, z: 64, reason: 'tidy' })
  blocks.set(k(e), e.name)
  const nearby = { ...e, x: 1, y: 100, z: 68 }
  const far = { ...nearby, x: 12 }
  blocks.set(k(nearby), nearby.name)
  blocks.set(k(far), far.name)
  ctx.litter.push(nearby)
  bot.entity.position.y = 65
  const feasible = () => tidy.tidyFeasible({ time: 'day' }, bot, ctx)
  assert.equal(feasible(), true)
  tidy(bot, ctx)
  for (let i = 0; i < 20; i++) tidy(bot, ctx)
  assert.equal(e.fails, undefined)
  assert.equal(feasible(), false)
  assert.equal(ctx.litter[0], e)
  ctx.litter.push(far)
  assert.equal(feasible(), true)
  ctx.litter.pop()
  ctx.llmOrder = { explicit: true, i: 0, steps: [{ step: 'tidy' }] }
  assert.equal(feasible(), true)
  delete ctx.llmOrder
  bot.entity.position.y = 93
  assert.equal(feasible(), true)
})

test('explicit high tidy still counts a failed side approach', t => {
  const { bot, ctx, e, blocks, k } = ledge(t, 2.5, 62.5)
  ctx.castle = { site: { x: 8, y: 65, z: -12 }, phase: 'complete', fleetProject: 21 }
  ctx.llmOrder = { explicit: true, i: 0, steps: [{ step: 'tidy' }] }
  Object.assign(e, { x: 3, y: 95, z: 64, reason: 'tidy' })
  blocks.set(k(e), e.name)
  blocks.set(k({ x: 4, y: 94, z: 64 }), 'stone')
  bot.entity.position.y = 65
  tidy(bot, ctx)
  assert.equal(ctx.tidy.walkGoal.tidyWalk, true)
  for (let i = 0; i < 20; i++) tidy(bot, ctx)
  assert.equal(e.fails, 1)
})

test('fleet prep does not undo a surface return for deep litter (etg4)', t => {
  const { bot, ctx, e, goals, blocks, k } = ledge(t, 151.5, 58.5)
  ctx.castle = { site: { x: 143, y: 64, z: -13 }, phase: 'prep', fleetProject: 200003 }
  Object.assign(e, { x: 97, y: 60, z: 71, reason: 'recover' })
  blocks.set(k(e), e.name)
  bot.entity.position = new Vec3(145.5, 64, 74.5)
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), false)
  Object.assign(e, { x: 160, y: 28, z: 59, reason: 'recover' })
  blocks.set(k(e), e.name)
  bot.entity.position.y = 64
  const feasible = () => tidy.tidyFeasible({ time: 'day' }, bot, ctx)
  assert.equal(feasible(), false)
  ctx.tidy = { gen: ctx.stepGen, target: e }
  tidy(bot, ctx)
  assert.equal(goals.filter(Boolean).length, 0)
  assert.equal(ctx.litter[0], e)
  ctx.llmOrder = { explicit: true, i: 0, steps: [{ step: 'tidy' }] }
  assert.equal(feasible(), true)
  delete ctx.llmOrder
  bot.entity.position = new Vec3(159.5, 28, 59.5)
  assert.equal(feasible(), true)
})

test('fleet prep defers remote scaffold walks but keeps reachable cleanup (ib3n)', t => {
  const { bot, ctx, e, blocks, k } = ledge(t, 205.5, 32.5)
  ctx.castle = { site: { x: 143, y: 64, z: -13 }, phase: 'prep', fleetProject: 200003 }
  Object.assign(e, { x: 238, y: 92, z: 78, reason: 'recover' })
  blocks.set(k(e), e.name)
  bot.entity.position = new Vec3(205.5, 64, 32.5)
  const available = () => tidy.tidyFeasible({ time: 'day' }, bot, ctx)
  assert.equal(available(), false)
  ctx.castle.parked = true
  assert.equal(available(), true)
  ctx.castle.parked = false
  bot.entity.position = new Vec3(237.5, 92, 78.5)
  assert.equal(available(), true)
})

test('fleet tidy preserves the two shallow grade fills under the Gothic courtyard', () => {
  const ctx = { castle: { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: 23, phase: 'prep' } }
  const protectedAt = (x, y) => litter.planned(ctx, new Vec3(x, y, 27), 'cobblestone', 'pillar_up')
  assert.equal(protectedAt(204, 63), true)
  assert.equal(protectedAt(204, 62), true)
  assert.equal(protectedAt(204, 60), false)
  assert.equal(protectedAt(140, 63), false)
  assert.equal(litter.planned(ctx, new Vec3(204, 63, 27), 'cobblestone'), false)
})

test('etg4: body backoff does not send builders down a shaft or up an old tower', t => {
  const { bot, ctx, e, blocks, k } = ledge(t, 151.5, 58.5)
  ctx.castle = { site: { x: 143, y: 64, z: -13 }, phase: 'body', fleetProject: 23, blueprintVersion: 200006 }
  const feasible = () => tidy.tidyFeasible({ time: 'day' }, bot, ctx)
  for (const y of [28, 119]) {
    Object.assign(e, { x: 160, y, z: 59, reason: 'pillar_up' })
    blocks.set(k(e), e.name)
    bot.entity.position = new Vec3(145.5, 64, 74.5)
    assert.equal(feasible(), false)
    assert.equal(ctx.litter[0], e)
    ctx.llmOrder = { explicit: true, i: 0, steps: [{ step: 'tidy' }] }
    assert.equal(feasible(), true)
    delete ctx.llmOrder
    bot.entity.position = new Vec3(159.5, y, 59.5)
    assert.equal(feasible(), true)
  }
})

test('etg4: masonry backoff cannot chain short descents away from the build', t => {
  const { bot, ctx, e, blocks, k } = ledge(t, 151.5, 58.5)
  ctx.castle = { site: { x: 143, y: 64, z: -13 }, phase: 'body', fleetProject: 23, blueprintVersion: 200006 }
  bot.entity.position = new Vec3(93.5, 59, 71.5)
  Object.assign(e, { x: 62, y: 65, z: 55, reason: 'pillar_up' })
  blocks.set(k(e), e.name)
  assert.equal(tidy.tidyFeasible({ time: 'day' }, bot, ctx), false)
  assert.equal(ctx.litter[0], e)
})

test('zj3s: temporary blocks sealing the Gothic moat become permanent lining', () => {
  const ctx = { castle: { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: 23, phase: 'body' } }
  const protectedAt = (x, y, z) => litter.planned(ctx, new Vec3(x, y, z), 'cobblestone', 'pillar_up')
  assert.equal(protectedAt(210, 57, 24), true)
  assert.equal(protectedAt(208, 60, 19), true)
  assert.equal(protectedAt(210, 56, 24), false)
  assert.equal(protectedAt(207, 60, 19), false)
})

test('fleet cleanup interrupts ambient scaffold trips without losing the target', () => {
  const goal = require('../src/goal')
  const w = world()
  const ctx = { step: 'gather', castle: { fleetProject: 23 } }
  place(w, ctx, new Vec3(0, 64, 0), 'dirt')
  w.bot.entity.position = new Vec3(10, 64, 0)
  const available = () => goal.MENU.tidy.feasible({ time: 'day' }, w.bot, ctx)
  assert.equal(available(), true)
  ctx.step = 'tidy'
  goal._applyChoice(w.bot, ctx, {}, { step: 'castle', source: 'castle-rule' }, 'tidy', false, 'facts-changed', '')
  assert.equal(ctx.step, 'castle')
  assert.equal(available(), false)
  ctx.tidyRetryAt -= 180_001
  assert.equal(available(), true)
})
