'use strict'
// h0lo.9: tier-3 bounded rows (scout, stock-ahead) are offered only when every
// project row went flat this episode, stay capped at the site, and rank first then.
const test = require('node:test')
const assert = require('node:assert')
const { goalOptions } = require('../src/goal-options')
const { goalUnlock, SCOUT_RADIUS } = require('../src/goal-unlock')
const { fallbackRank } = require('../src/task')

function state() {
  const now = Date.now()
  const ctx = {
    castle: { site: { x: 0, y: 64, z: 0 }, phase: 'walls' },
    castleWord: { kind: 'planks', left: 40 },
    resources: { items: new Map() },
    stepFail: { castlefetch: { at: now, status: 'failed:castlefetch-no-planks', text: 'x', kinds: { planks: { at: now } } } },
    goal: { id: 'g', generation: 1 },
    task: { castle: { wd: { history: [] } } },
  }
  const bot = { inventory: { items: () => [], emptySlotCount: () => 30 }, entity: { position: { x: 10, y: 64, z: 10 } }, time: { timeOfDay: 2000 } }
  return { bot, ctx }
}
const ids = (bot, ctx, skips = []) => goalOptions(bot, ctx, 'castle', skips).map((o) => o.id)

test('a live project row keeps tier 3 off the table', () => {
  const { bot, ctx } = state()
  const skips = []
  const got = ids(bot, ctx, skips)
  assert.ok(got.includes('acquire-oak_planks'), `${got}`)
  assert.ok(!got.includes('scout') && !got.includes('stock-ahead'), `${got}`)
  assert.ok(skips.some((s) => s.id === 'tier3' && /project row feasible/.test(s.why)))
})

test('every project row flat: scout is offered, capped, and ranks first', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { rounds: 3, history: [{ choice: 'acquire-oak_bark', outcome: 'flat' }, { choice: 'castlefetch', outcome: 'flat' }, { choice: 'gather', outcome: 'flat' }] }
  const opts = goalOptions(bot, ctx, 'castle', [])
  const scout = opts.find((o) => o.id === 'scout')
  assert.ok(scout, `${opts.map((o) => o.id)}`)
  assert.deepStrictEqual(scout.unlock, { scout: SCOUT_RADIUS })
  assert.ok(!opts.some((o) => /^house-|explore-far/.test(o.id)), 'no house or far explore at the fleet castle')
  assert.strictEqual(fallbackRank('castle', opts, ctx.task.castle.wd.history, 'rest', new Set(['castlefetch'])).id, 'scout')
})

test('flat rows from an earlier episode do not open tier 3', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { rounds: 0, history: [{ choice: 'acquire-oak_bark', outcome: 'flat' }, { choice: 'castlefetch', outcome: 'flat' }, { choice: 'gather', outcome: 'flat' }] }
  assert.ok(!ids(bot, ctx).includes('scout'))
})

test('after dusk no trip is offered', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { rounds: 3, history: [{ choice: 'acquire-oak_bark', outcome: 'flat' }, { choice: 'castlefetch', outcome: 'flat' }, { choice: 'gather', outcome: 'flat' }] }
  bot.time.timeOfDay = 13000
  assert.ok(!ids(bot, ctx).includes('scout'))
})

test('the scout unlock is a cap that never exceeds the trip bound', () => {
  const now = Date.now()
  const ctx = { goal: { id: 'g', generation: 1, commit: { goalId: 'g', generation: 1, until: now + 1000, unlock: { scout: 500 } } } }
  assert.strictEqual(goalUnlock(ctx, 'scout', now), SCOUT_RADIUS)
  assert.strictEqual(goalUnlock(ctx, 'radius', now), null, 'scout lends no far radius')
})

// h0lo.18 stock-ahead: honest feasibility (a known log within the cap of the site).
const resources = require('../src/resources')
const gather = require('../src/behaviours/gather')
// A remembered log also opens the far wood rows: they went flat too.
const flatIds = ['acquire-oak_bark', 'castlefetch', 'gather', 'forage', 'gather-far', 'forage-far', 'castlefetch-far']
const flatAll = { rounds: flatIds.length, history: flatIds.map((choice) => ({ choice, outcome: 'flat' })) }

test('stock-ahead is offered only for a known log within the cap, and ranks first', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { ...flatAll }
  resources.noteSpots(ctx, [{ x: 100, y: 64, z: 0, name: 'oak_log' }], Date.now())
  const skips = []
  assert.ok(!ids(bot, ctx, skips).includes('stock-ahead'), 'a log past the cap is no source')
  assert.ok(skips.some((s) => s.id === 'stock-ahead' && /no known reachable log/.test(s.why)), JSON.stringify(skips))
  resources.noteSpots(ctx, [{ x: 20, y: 64, z: 10, name: 'oak_log' }], Date.now())
  const opts = goalOptions(bot, ctx, 'castle', [])
  const row = opts.find((o) => o.id === 'stock-ahead')
  assert.ok(row, `${opts.map((o) => o.id)}`)
  assert.deepStrictEqual(row.unlock, { scout: SCOUT_RADIUS, stock: true })
  assert.strictEqual(row.step, 'gather')
  assert.ok(fallbackRank('castle', opts, ctx.task.castle.wd.history, 'rest', new Set(['castlefetch'])).tier3)
})

test('a stone phase with no blueprint wood left never offers stock-ahead', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { ...flatAll }
  ctx.castleWord = { kind: 'stone', left: 40 }
  ctx.castleWoodAhead = { st: ctx.castle, at: Date.now(), n: 0, logs: 0 }
  resources.noteSpots(ctx, [{ x: 20, y: 64, z: 10, name: 'oak_log' }], Date.now())
  const skips = []
  assert.ok(!ids(bot, ctx, skips).includes('stock-ahead'))
  assert.ok(skips.some((s) => s.id === 'stock-ahead' && /needs no wood/.test(s.why)), JSON.stringify(skips))
})

test('a stone phase with blueprint wood still open stocks ahead until held wood covers it', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { ...flatAll }
  ctx.castleWord = { kind: 'stone', left: 40 }
  ctx.castleWoodAhead = { st: ctx.castle, at: Date.now(), n: 34, logs: 1 }
  resources.noteSpots(ctx, [{ x: 20, y: 64, z: 10, name: 'oak_log' }], Date.now())
  assert.ok(ids(bot, ctx).includes('stock-ahead'))
  bot.inventory.items = () => [{ name: 'oak_planks', count: 40 }]
  assert.ok(require('../src/goal-options').woodAheadOpen(bot, ctx), 'planks never cover a frame cell')
  bot.inventory.items = () => [{ name: 'oak_log', count: 9 }] // 36 planks' worth >= 34, 9 logs >= 1
  const skips = []
  assert.ok(!ids(bot, ctx, skips).includes('stock-ahead'))
  assert.ok(skips.some((s) => s.id === 'stock-ahead' && /needs no wood/.test(s.why)), JSON.stringify(skips))
})

test('a stock-ahead haul is credited by its own wood gain: progress, not flat', () => {
  const { applyCommit, commitFinished } = require('../src/task')
  const run = (gain) => {
    const { bot, ctx } = state()
    ctx.task.castle.wd = { ...flatAll, history: [...flatAll.history] }
    const pack = []
    bot.inventory.items = () => pack
    ctx.goal.kind = 'castle'
    applyCommit(bot, ctx, 'castle', 'stock-ahead', 'gather', Date.now(), { scout: SCOUT_RADIUS, stock: true })
    if (gain) pack.push({ name: 'oak_log', count: 14 })
    const lines = []
    const orig = console.log
    console.log = (s) => lines.push(String(s))
    try { commitFinished(bot, ctx, 'done') } finally { console.log = orig }
    return { ctx, line: lines.find((l) => l.startsWith('stall outcome')) || '' }
  }
  const won = run(true)
  assert.match(won.line, /choice=stock-ahead progress=wood0→56 result=progress/)
  assert.strictEqual(won.ctx.task.castle.wd.rounds, 0, 'progress resets the episode')
  assert.match(run(false).line, /result=flat/)
})

test('a project row turning feasible mid-trip preempts tier 3 at the next round', () => {
  const { bot, ctx } = state()
  resources.noteSpots(ctx, [{ x: 20, y: 64, z: 10, name: 'oak_log' }], Date.now())
  ctx.task.castle.wd = { rounds: flatAll.rounds + 1, history: [...flatAll.history, { choice: 'stock-ahead', outcome: 'running' }] }
  assert.ok(ids(bot, ctx).includes('stock-ahead'))
  // The trip's wood is progress: the episode resets and the project row is live again.
  ctx.task.castle.wd = { rounds: 0, history: ctx.task.castle.wd.history }
  const opts = goalOptions(bot, ctx, 'castle', [])
  assert.ok(!opts.some((o) => o.tier3), `${opts.map((o) => o.id)}`)
  assert.ok(!fallbackRank('castle', opts, ctx.task.castle.wd.history, 'rest', new Set()).tier3)
})

test('a flat stock-ahead is not offered again this episode', () => {
  const { bot, ctx } = state()
  resources.noteSpots(ctx, [{ x: 20, y: 64, z: 10, name: 'oak_log' }], Date.now())
  ctx.task.castle.wd = { rounds: flatAll.rounds + 1, history: [...flatAll.history, { choice: 'stock-ahead', outcome: 'flat' }] }
  const got = ids(bot, ctx)
  assert.ok(!got.includes('stock-ahead') && got.includes('scout'), `${got}`)
})

test('under the stock-ahead window gather never targets a tree past the cap of the site', () => {
  const p = (x, y, z) => ({ x, y, z, distanceTo: (q) => Math.hypot(x - q.x, y - q.y, z - q.z), floored() { return p(Math.floor(x), Math.floor(y), Math.floor(z)) }, offset(a, b, c) { return p(x + a, y + b, z + c) } })
  const mk = () => {
    const bot = { entity: { position: p(0, 64, 0) }, registry: { blocksByName: { oak_log: { id: 17 } } }, pathfinder: { goal: null, setGoal(g) { this.goal = g }, isMoving: () => false }, inventory: { items: () => [] }, findBlocks: () => [], blockAt: () => null, chat() {} }
    const now = Date.now()
    const ctx = { lastGoalKey: '', stepStatus: 'running', castle: { site: { x: -40, y: 64, z: 0 }, phase: 'walls' }, goal: { id: 'g', generation: 1 } }
    // bot 40 from the site: the nearer log (20 off the bot) is 60 from the site.
    resources.noteSpots(ctx, [{ x: 20, y: 64, z: 0, name: 'oak_log' }, { x: -60, y: 64, z: 0, name: 'oak_log' }], now)
    return { bot, ctx, now }
  }
  const free = mk()
  gather(free.bot, free.ctx, null, {})
  assert.match(free.ctx.lastGoalKey, /^gather:20,64,0$/, 'no window: nearest log')
  const w = mk()
  w.ctx.goal.commit = { goalId: 'g', generation: 1, step: 'gather', until: w.now + 60000, unlock: { scout: SCOUT_RADIUS, stock: true } }
  gather(w.bot, w.ctx, null, {})
  assert.match(w.ctx.lastGoalKey, /^gather:-60,64,0$/, 'window: the log inside the cap of the site')
  // A target cached by an earlier uncapped attempt is dropped when the window starts.
  free.ctx.goal.commit = { goalId: 'g', generation: 1, step: 'gather', until: free.now + 60000, unlock: { scout: SCOUT_RADIUS, stock: true } }
  gather(free.bot, free.ctx, null, {})
  assert.ok(!free.ctx.gather.pos || Math.hypot(free.ctx.gather.pos.x + 40, free.ctx.gather.pos.z) <= SCOUT_RADIUS, JSON.stringify(free.ctx.gather.pos))
  // The window ends: the leg yields to the menu instead of chopping on uncapped.
  w.ctx.goal.commit.until = w.now - 1
  gather(w.bot, w.ctx, null, {})
  assert.strictEqual(w.ctx.stepStatus, 'done')
  assert.strictEqual(w.ctx.gather.pos, null)
})

test('flat scout hands the same fleet prep project back before another ring trip', () => {
  const { applyCommit, commitFinished } = require('../src/task')
  for (const same of [true, false]) {
    const { bot, ctx } = state()
    Object.assign(ctx.castle, { fleetProject: true, phase: 'prep' })
    ctx.goal.kind = 'castle'
    const bound = { project: same ? ctx.castle : {}, releaseUntil: Date.now() + 240_000 }
    ctx.fleetPrepBound = bound
    applyCommit(bot, ctx, 'castle', 'scout', 'explore', Date.now(), { scout: SCOUT_RADIUS })
    commitFinished(bot, ctx, 'done')
    assert.strictEqual(ctx.fleetPrepBound, same ? null : bound)
  }
})
