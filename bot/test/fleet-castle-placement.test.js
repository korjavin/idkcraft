'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const fleet = require('../src/fleet-castle')
const castle = require('../src/behaviours/castle')
const blueprint = require('../src/castle')
const { failReason } = require('../src/step')

const st = { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 3, phase: 'body', fleetProject: 1 }
const cells = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells
const key = c => `${c.x},${c.y},${c.z}`

// src/bridge/index.js BaritoneBot.blockAt returns null on a cache miss.
// prefetch takes block positions, while chunk.get loads a whole XZ column.
function stripeSite(t) {
  t.mock.method(fleet, 'isCurrent', () => true)
  const state = { ...st, site: { ...st.site, x: 12 }, blueprintVersion: blueprint.lighthouseVersion(24), blocked: {} }
  const plan = blueprint.absPlan(state.site, 0, state.blueprintVersion)
  const ctx = { castle: state }
  const loaded = new Set(), requests = [], placed = new Set()
  const item = { name: 'diorite', count: 64 }
  const bot = {
    entity: { position: new Vec3(16.5, state.site.y, 3.5) }, players: {},
    inventory: { items: () => [item] },
    pathfinder: { isMoving: () => false, setGoal(goal) { this.goal = goal } },
    async prefetch(coords) { requests.push(...coords.map(p => Math.floor(p.x / 16))) },
    blockAt(p) {
      if (!loaded.has(Math.floor(p.x / 16))) return null
      const name = placed.has(key(p)) ? item.name : p.y < state.site.y ? 'dirt' : 'air'
      return { position: p, name, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    async equip() {},
    async placeBlock(ref, face) { placed.add(key(ref.position.plus(face))) },
  }
  const pick = () => castle.pick(bot, ctx, state, plan.cells, plan.key, Date.now())
  const peek = () => castle.peek(bot, state, Date.now(), ctx)
  return { bot, ctx, state, plan, loaded, requests, placed, item, pick, peek }
}

test('a missing first or retained stripe yields to a supported stripe in the same layer', async t => {
  const { bot, ctx, state, plan, loaded, requests, placed, pick, peek } = stripeSite(t)
  const [first, second] = plan.cells
  for (const [missing, alternative] of [[second, first], [first, second]]) {
    loaded.clear()
    loaded.add(Math.floor(alternative.x / 16))
    state.fleetCell = ctx.castleNearIdx = missing.idx
    assert.equal(peek().cell.x >> 4, alternative.x >> 4)
    assert.equal(plan.cells[pick().idx].x >> 4, alternative.x >> 4)
  }
  assert.deepEqual(requests, [1, 0])
  t.mock.method(Math, 'random', () => 0)
  castle(bot, ctx)
  const selected = plan.cells[state.fleetCell]
  assert.equal(selected.kind, 'white_stripe')
  assert.equal(selected.y, first.y)
  assert.ok(bot.blockAt(selected))
  bot.entity.position = new Vec3(selected.x + 1.5, selected.y, selected.z + 0.5)
  castle(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(placed.has(key(selected)))
  assert.deepEqual(state.blocked, {})
})

test('a blind fleet scan waits without completion or strikes, then immediately retries after reload', t => {
  const { bot, ctx, state, plan, loaded, requests, pick, peek } = stripeSite(t)
  const r = peek()
  assert.ok(!r.cell && r.waiting)
  castle(bot, ctx)
  assert.deepEqual(requests.sort(), [0, 1])
  assert.equal(state.phase, 'body')
  assert.deepEqual(state.blocked, {})
  assert.equal(failReason(ctx.stepStatus), 'blocked')
  assert.equal(ctx.castleFails, undefined)
  assert.ok(!bot.pathfinder.goal)
  loaded.add(0)
  assert.ok(peek().cell)
  assert.ok(bot.blockAt(plan.cells[pick().idx]))
})

test('the live menu requests a missing interior column even while the castle goal is blocked', async t => {
  const { castleGo } = require('../src/goal')
  const { bot, ctx, requests, loaded } = stripeSite(t)
  const state = ctx.castle = { ...st, site: { ...st.site, x: 8, z: 8 }, blocked: {} }
  const plan = blueprint.absPlan(state.site, 0, state.blueprintVersion)
  // Keep the remaining stone cell between two readable corner columns.
  const target = { ...plan.cells.find(c => c.kind === 'stone' && c.x >> 4 === 1 && c.y === state.site.y), idx: 0 }
  t.mock.method(blueprint, 'absPlan', () => ({ ...plan, key: 'interior', cells: [target] }))
  loaded.add(0)
  loaded.add(2)
  const now = Date.now()
  const canBuild = at => castleGo({ time: 'day', castle: castle.menuFact(bot, ctx, at) }, ctx, bot)
  assert.ok(castle.peek(bot, state, now, ctx).waiting)
  assert.deepEqual(requests, [], 'a standalone peek stays read-only')
  assert.equal(canBuild(now), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(canBuild(now + 1000), false)
  assert.deepEqual(requests, [1])
  assert.equal(canBuild(now + 6000), false)
  assert.deepEqual(requests, [1, 1])
  loaded.add(1)
  assert.equal(canBuild(now + 7000), true)
  castle(bot, ctx)
  assert.equal(ctx.castleGoalIdx, target.idx)
  assert.deepEqual(state.blocked, {})
})

test('a large missing footprint bounds requests across scans and moves on to other columns', async t => {
  const { bot, ctx, state } = stripeSite(t)
  const targets = Array.from({ length: 12 }, (_, idx) => ({
    idx, kind: 'stone', x: idx * 16, y: state.site.y, z: 0,
  }))
  const requests = []
  let release
  const pending = new Promise(resolve => { release = resolve })
  bot.prefetch = async coords => { requests.push(...coords.map(p => p.x)); await pending }
  const scan = now => castle.pick(bot, ctx, state, targets, 'blind-fleet', now)
  const now = Date.now()
  scan(now)
  scan(now + 1000)
  assert.equal(requests.length, 4)
  release()
  await new Promise(resolve => setImmediate(resolve))
  scan(now + 2000)
  assert.equal(new Set(requests).size, 8)
  assert.equal(requests.length, 8)
})

test('an unloaded distant fleet site still gets a travel goal without local prefetch', t => {
  const { bot, ctx, requests, peek } = stripeSite(t)
  bot.entity.position = bot.entity.position.offset(100, 0, 0)
  assert.ok(peek().cell)
  castle(bot, ctx)
  assert.ok(ctx.fleetCastleWalk?.goal)
  assert.deepEqual(requests, [])
})

test('a stripe losing its column before dispatch avoids a strike, loaded unsupported air still strikes', t => {
  const { bot, ctx, state, plan, item, requests } = stripeSite(t)
  const c = plan.cells[0]
  ctx.castleGoalIdx = c.idx
  castle.placeCell(bot, ctx, state, c, item, Date.now())
  assert.deepEqual(requests, [0])
  assert.deepEqual(state.blocked, {})
  assert.equal(ctx.castleFails, undefined)
  bot.blockAt = position => ({ position, name: 'air', boundingBox: 'empty' })
  for (let n = 0; n < 3; n++) {
    ctx.castleGoalIdx = c.idx
    castle.placeCell(bot, ctx, state, c, item, Date.now())
  }
  assert.equal(Object.values(state.blocked)[0]?.why, 'no-ref')
})

test('two placements race the equip await; only the winning stone or plank variant is spent', async t => {
  t.mock.method(fleet, 'isCurrent', () => true) // disk generation checked in the four-listener test
  for (const [kind, a, b] of [['stone', 'cobblestone', 'andesite'], ['planks', 'oak_planks', 'birch_planks']]) {
    const c = cells.find(c => c.kind === kind && !cells.some(o =>
      o.x === c.x && o.y === c.y - 1 && o.z === c.z && blueprint.isPlaceTarget(o.kind)))
    assert.ok(c)
    let target = 'air'
    function body(name, equip) {
      const item = { name, count: 8 }
      const state = { ...st, blocked: {} }
      const ctx = { castle: state, castleGoalIdx: c.idx }
      const bot = {
        entity: { position: new Vec3(c.x + 1.5, c.y, c.z + 0.5) }, players: {},
        pathfinder: { isMoving: () => false, goal: null },
        blockAt(pos) {
          const name = key(pos) === key(c) ? target : pos.y < c.y ? 'dirt' : 'air'
          return { name, position: pos, boundingBox: name === 'air' ? 'empty' : 'block' }
        },
        equip,
        async placeBlock(ref, face) {
          assert.equal(key(ref.position.plus(face)), key(c))
          assert.equal(target, 'air')
          target = name
          item.count--
        },
      }
      return { bot, ctx, state, item, place: () => castle.placeCell(bot, ctx, state, c, item, Date.now()) }
    }
    let finishEquip
    const slow = body(a, () => new Promise(resolve => { finishEquip = resolve }))
    const fast = body(b, async () => {})
    slow.place()
    assert.ok(finishEquip)
    fast.place()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(target, b)
    finishEquip()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(slow.item.count, 8)
    assert.equal(fast.item.count, 7)
    assert.equal(slow.ctx.castleFails, undefined)
    assert.deepEqual(slow.state.blocked, {})
    assert.equal(castle.done(slow.bot, c), true)

    target = 'air'
    slow.place()
    slow.ctx.castle = null // forget while the new equip is pending
    finishEquip()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(target, 'air')
    assert.equal(slow.item.count, 8)
  }
})

test('fleet choices use a single supported layer, skip occupants and allow one spare item to fund any choice', () => {
  const world = new Map()
  const bot = {
    players: {}, inventory: { items: () => [{ name: 'andesite', count: castle.reserveOf('stone') + 1 }] },
    blockAt(pos) {
      const name = world.has(key(pos)) ? world.get(key(pos)) : pos.y < st.site.y ? 'dirt' : 'air'
      return name && { name, position: pos, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
  const choices = () => castle.castleBuilderCells(bot, {}, st, 0).cells
  const first = choices()
  assert.equal(first.length, 12)
  assert.deepEqual(new Set(first.map(c => c.y)), new Set([st.site.y]))
  for (const c of first) assert.equal(c.kind, 'stone')
  world.set(key(first[0]), 'diorite') // already acceptable
  world.set(key(first[1]), 'barrel') // player's block
  world.set(key(first[2]), null) // unloaded
  bot.players.Peer = { entity: { position: first[3] } }
  const next = choices()
  for (const c of first.slice(0, 4)) assert.ok(!next.includes(c))
  assert.equal(next.length, 12, 'blocked candidates leave room for other useful cells')
})

test('private retries cannot complete a fleet castle and a refilled moat loses its observed progress', () => {
  let moat = 'air'
  const bot = { blockAt: p => ({ name: p.y < st.site.y ? moat : 'air' }), chat() {} }
  const stone = cells.find(c => c.kind === 'stone')
  const dig = cells.find(c => c.kind === 'dig')
  const state = { ...st, blocked: { [`3:${stone.idx}`]: { retired: true } } }
  assert.equal(castle.builtOut(bot, state, [stone], new Set([stone.idx])), false)
  // h0lo.45: first retired past the gap window, the last cell is a gap, not a hold.
  const e = state.blocked[`3:${stone.idx}`]
  e.gapAt = Date.now() - 5 * 60 * 1000
  assert.equal(castle.builtOut(bot, state, [stone]), false, 'freshly retired still holds')
  e.gapAt = Date.now() - 11 * 60 * 1000
  assert.equal(castle.builtOut(bot, state, [stone]), true, 'retired 10+ min: complete with a gap')
  e.retired = false // requeueRetired rearms it; the gap clock (and the laid grace) keep running
  assert.equal(castle.builtOut(bot, state, [stone]), true, 'a requeued gap still reads built')
  delete e.gapAt
  e.retired = true
  const ctx = {}
  castle.progress(bot, state, [dig], ctx)
  assert.equal(state.progress.done, 1)
  moat = 'dirt'
  castle.progress(bot, state, [dig], ctx)
  assert.equal(state.progress.done, 0)
})

test('a supported stair waiting for its predecessor does not mask stripe demand', t => {
  const { bot, ctx, state, plan, loaded, item, placed, pick, peek } = stripeSite(t)
  loaded.add(0)
  loaded.add(1)
  item.name = 'oak_stairs'
  const [first, next] = plan.cells.filter(c => c.kind === 'stairs')
  state.blocked[`${state.blueprintVersion}:${first.idx}`] = { until: Date.now() + 60000 }
  // Side support allows a placement, but there is no stance on the previous step.
  placed.add(key({ ...next, x: next.x + 1 }))
  assert.equal(plan.cells[pick().idx].kind, 'white_stripe')
  assert.equal(peek().cell.kind, 'white_stripe')
  assert.equal(castle.menuFact(bot, ctx), 'white_stripe-none')
  placed.add(key(first))
  assert.equal(peek().cell.idx, next.idx)
})

test('completed fleet tower reserves distant upper stripe repairs for the spiral lead', t => {
  const { bot, state, plan, loaded, peek } = stripeSite(t)
  state.phase = 'complete'
  loaded.add(1)
  let member = 2
  t.mock.method(fleet, 'memberIndex', () => member)
  const target = { idx: 0, x: 17, y: 90, z: 3, kind: 'white_stripe' }
  const single = { ...plan, cells: [target], key: 'helper-stripe-repair' }
  t.mock.method(blueprint, 'absPlan', () => single)
  const select = () => castle.pick(bot, { castle: state }, state, single.cells, single.key, Date.now())
  bot.entity.position = new Vec3(16.5, 83, 3.5)
  assert.equal(select().idx, -1)
  assert.equal(peek().waiting, target)
  member = 0
  assert.equal(select().idx, 0)
  assert.equal(peek().cell, target)
  member = 2
  bot.entity.position.y = 89
  assert.equal(select().idx, 0)
  state.phase = 'body'
  bot.entity.position.y = 83
  assert.equal(select().idx, 0)
})

test('Gothic masons continue a local run beyond the first twelve plan entries', () => {
  const state = { ...st, blueprintVersion: 200006 }
  const placed = new Set()
  const bot = {
    entity: { position: new Vec3(71.5, 64, 60.5) },
    players: {}, inventory: { items: () => [{ name: 'stone', count: 64 }] },
    blockAt(p) {
      const name = p.y < 64 || placed.has(key(p)) ? 'stone' : 'air'
      return { position: p, name, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
  const next = () => castle.castleBuilderCells(bot, {}, state, 0).cells[0]
  for (let i = 0; i < 30; i++) {
    const cell = next()
    assert.equal(cell.z, 59)
    assert.ok(Math.abs(cell.x + 0.5 - bot.entity.position.x) <= 2)
    state.fleetCell = cell.idx
    bot.entity.position = new Vec3(cell.x + 0.5, 64, 60.5)
    placed.add(key(cell))
  }
  assert.equal(placed.size, 30)
})

test('a retired gallery base cannot freeze a supported vertical stone seam', () => {
  const state = { ...st, site: new Vec3(143, 64, -13), rot: 1, blueprintVersion: 200006,
    progress: { done: 28249, total: 28254 }, blocked: {} }
  const plan = blueprint.absPlan(state.site, state.rot, state.blueprintVersion)
  const now = Date.now()
  const base = plan.at.get('194,84,22')
  const gap = plan.at.get('194,85,22')
  const entry = state.blocked['200006:' + base.idx] = {
    why: 'cell-budget', retired: true, retiredAt: now - 90000, requeues: 4,
  }
  let anchored = true
  const bot = {
    entity: { position: new Vec3(194.5, 85, 24.5) }, players: {}, entities: {},
    inventory: { items: () => [{ name: 'cobblestone', count: 64 }, { name: 'cobblestone_stairs', count: 64 }] },
    blockAt(p) {
      let name = 'cobblestone'
      if (p.z === 22 && (p.x === 194 || (!anchored && p.y === 85 && Math.abs(p.x - 194) === 1)) && p.y >= 84 && p.y <= 88) name = 'air'
      if (p.z === 21) name = 'dirt'
      if (p.z >= 23) name = p.y === 84 ? 'oak_planks' : 'air'
      if (name === 'air' && p.z !== 22 && plan.at.has(key(p))) name = 'cobblestone'
      return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
  const batch = () => castle.castleBuilderCells(bot, {}, state, 0)?.cells || []
  assert.ok(batch().includes(gap))
  anchored = false
  assert.ok(!batch().includes(gap))
  anchored = true
  entry.why = 'protected'
  assert.equal(castle.requeueRetired(bot, {}, state, now), 0)
  entry.why = 'cell-budget'
  assert.equal(castle.requeueRetired(bot, {}, state, now), 1)
  assert.ok(batch().includes(base))
})
