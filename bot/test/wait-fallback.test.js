'use strict'

// h0lo.4: standing past a wait's bound opens one stall round at once.
const { it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const task = require('../src/task')
const goal = require('../src/goal')
const waits = require('../src/wait')
const stallStatus = require('../src/stall-status')

const settle = () => new Promise((resolve) => setImmediate(resolve))
const env = {}
beforeEach(() => {
  for (const k of ['STALL_DECIDE', 'LLM_ESCALATION', 'BOT_FUN']) env[k] = process.env[k]
  delete process.env.STALL_DECIDE
  delete process.env.BOT_FUN
  process.env.LLM_ESCALATION = '1'
})
afterEach(() => {
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

function body() {
  return {
    username: 'IdkTest',
    entity: { position: new Vec3(0.5, 64, 0.5) },
    time: { timeOfDay: 6000, day: 1 },
    entities: {}, players: { Owner: { username: 'Owner' } }, health: 20, food: 20,
    inventory: { items: () => [], slots: [] },
    pathfinder: { isMoving: () => false, setGoal() {} },
    blockAt: (p) => ({ name: p.y < 64 ? 'dirt' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty' }),
  }
}

// One ordinary tick: the ticker's wait.begin, taskTick's chooser, the goal's declared wait, the meter.
function tick(bot, ctx, now, reason) {
  waits.begin(ctx)
  task.genericTick(bot, ctx, now)
  if (reason) waits.wait(ctx, reason, waits.DEFAULT_MS, now)
  stallStatus.observe(bot, ctx, { action: 'idle', source: reason || 'reflex' }, now, null, true)
}

async function run(bot, ctx, reason, ticks = 9) {
  const lines = []
  const log = console.log
  console.log = (s) => { if (String(s).startsWith('stall decide')) lines.push(String(s)) }
  try {
    const t0 = Date.now()
    for (let i = 0; i <= ticks; i++) {
      tick(bot, ctx, t0 + i * 1000, reason)
      await settle()
    }
  } finally { console.log = log }
  return lines
}

function ctxOf(brain) {
  return { work: true, step: 'castle', stepStatus: 'running', brain }
}

it('a quarry-return-owed idle opens one keyless round within bound + 2 ticks and pins the pick', async () => {
  let paid = 0
  const ctx = ctxOf({ stallPlan: async () => { paid++; return null } })
  const bot = body()
  bot.registry = { blocksByName: { oak_log: { id: 7 } } }
  bot.findBlocks = () => [new Vec3(3, 64, 3)] // a loaded tree: gather is an honest row
  const lines = await run(bot, ctx, 'quarry-return-owed', 7)
  assert.equal(lines.length, 1, lines.join('\n'))
  assert.match(lines[0], /goal=wait:quarry-return-owed .*by=stub choice=\S+ /)
  assert.doesNotMatch(lines[0], /choice=none/)
  assert.equal(typeof ctx.taskPlanStep, 'string')
  assert.equal(ctx.stallPreempt.step, ctx.taskPlanStep)
  assert.equal(ctx.stallPreempt.wait, true, 'goal.js lets the pick through the bounded waits')
  assert.equal(paid, 0, 'a non-empty table never pays')
})

it('an undeclared reflex hold opens a round after 5 s; gather with no known tree is no row', async () => {
  const ctx = ctxOf({})
  const lines = await run(body(), ctx, null, 7)
  assert.equal(lines.length, 1, lines.join('\n'))
  assert.match(lines[0], /goal=wait:undeclared-reflex /)
  assert.doesNotMatch(lines[0], /options=\[[^\]]*gather/)
})

it('an empty table logs choice=none options=[] and pays nothing (the planner needs option ids)', async () => {
  const saved = []
  for (const entry of Object.values(goal.MENU)) { saved.push([entry, entry.feasible]); entry.feasible = () => false }
  let paid = 0
  try {
    const ctx = ctxOf({ stallPlan: async () => { paid++; return null } })
    const lines = await run(body(), ctx, 'fleet-prep-wait', 30)
    assert.match(lines[0], /choice=none .*why=no-option .*options=\[\]/)
    assert.equal(paid, 0)
  } finally { for (const [entry, feasible] of saved) entry.feasible = feasible }
})

it('a walking body or an open window opens no round', async () => {
  const walker = body()
  const ctx = ctxOf({})
  const lines = []
  const log = console.log
  console.log = (s) => { if (String(s).startsWith('stall decide')) lines.push(String(s)) }
  try {
    const t0 = Date.now()
    for (let i = 0; i <= 9; i++) {
      walker.entity.position = new Vec3(0.5 + i, 64, 0.5)
      tick(walker, ctx, t0 + i * 1000, 'fleet-prep-wait')
      await settle()
    }
  } finally { console.log = log }
  assert.deepEqual(lines, [])
  const busy = body()
  busy.currentWindow = {}
  assert.deepEqual(await run(busy, ctxOf({}), 'fleet-prep-wait'), [])
})

it('a wait pick outranks the bounded waits only with no owner order and no progress since the round', () => {
  const bot = body()
  const ctx = { progressMarks: 2, stallPreempt: { step: 'gather', until: Date.now() + 60_000, wait: true, marks: 2 } }
  assert.equal(goal.waitPickLive(bot, ctx), true)
  ctx.farmBuild = { ordered: true, built: false }
  assert.equal(goal.waitPickLive(bot, ctx), false, 'an owner farm order keeps the body')
  delete ctx.farmBuild
  ctx.progressMarks = 3
  assert.equal(goal.waitPickLive(bot, ctx), false, 'progress since the round ends the pick')
  ctx.progressMarks = 2
  ctx.stallPreempt.wait = false
  assert.equal(goal.waitPickLive(bot, ctx), false, 'only wait rounds')
})

it('h0lo.94: a night stay at a complete castle opens no round; a stuck reflex under it and the day upkeep still do', async () => {
  const bot = body()
  const castle = { site: { x: 0, y: 64, z: 0 }, phase: 'complete', upkeepOwed: true }
  const fired = async (step, timeOfDay, extra = {}) => {
    bot.time.timeOfDay = timeOfDay
    const ctx = { work: true, step, stepStatus: 'running', brain: {}, castle: structuredClone(castle), ...extra }
    const lines = []
    const log = console.log
    console.log = (s) => { if (String(s).startsWith('stall decide')) lines.push(String(s)) }
    try {
      const t0 = Date.now()
      for (let i = 0; i <= 3; i++) {
        task.genericTick(bot, ctx, t0 + i * task.goalWatchdogMs())
        await settle()
      }
    } finally { console.log = log }
    return lines.length > 0 || !!ctx.stallGen.firedAt
  }
  const residence = require('../src/residence')
  const home = { built: true, site: { x: 0, y: 64, z: 0 } }
  const realInterior = residence.HUT.interior
  let inside = true
  residence.HUT.interior = () => inside
  try {
    assert.equal(await fired('stay', 18000, { home }), false, 'night stay inside is a reason')
    assert.equal(await fired('shelter', 18000, { home }), false, 'a running shelter is a reason')
    assert.equal(await fired('rest', 18000, { home, recovery: { action: 'wait' } }), true, 'stuck reflex still fires')
    inside = false
    assert.equal(await fired('stay', 18000, { home }), true, 'a stay outside the home is no safe hold')
    assert.equal(await fired('shelter', 18000, { home, stepStatus: 'failed:no-spot' }), true, 'a failed shelter outside opens a round')
  } finally { residence.HUT.interior = realInterior }
  assert.equal(await fired('castle', 6000), true, 'day upkeep still fires')
})

it('STALL_DECIDE=0 keeps today\'s decisions', async () => {
  process.env.STALL_DECIDE = '0'
  const ctx = ctxOf({})
  assert.deepEqual(await run(body(), ctx, 'quarry-return-owed'), [])
  assert.equal(ctx.taskPlanStep, undefined)
})

// h0lo.7: a keyed fleet prep wait's round runs over the probe registry rows.
const { mock } = require('node:test')
const probes = require('../src/option-probes')
function prepRows(verdicts) {
  mock.method(goal, 'fleetPrepResult', () => ({ state: 'blocked', reason: 'wall' }))
  mock.method(probes, 'probeAll', (b, c, f, e, tier) => tier === 'access' ? verdicts : [])
}
function prepCtx(plan) {
  const asks = []
  const ctx = ctxOf({ plan: async (req) => { asks.push(Object.keys(req.criteria)); return plan() }, stallPlan: async () => { asks.push('paid'); return null } })
  ctx.idleWhy = 'fleet-prep-wait'
  return { ctx, asks }
}
const ROWS = [{ id: 'wall-access', feasible: true, why: 'offer' }, { id: 'departure', feasible: true, why: 'support', gain: 2 }]

it('two feasible rows go to JEV; the pick pins the row (no plan step) and its window logs a stall outcome (h0lo.7)', async () => {
  prepRows(ROWS)
  try {
    const { ctx, asks } = prepCtx(() => ({ step: 'departure', confidence: 0.9, source: 'jev' }))
    const lines = await run(body(), ctx, 'fleet-prep-wait', 7)
    assert.equal(lines.length, 1, lines.join('\n'))
    assert.match(lines[0], /by=jev choice=departure .*options=\[wall-access,departure\]/)
    assert.deepEqual(asks, [['wall-access', 'departure']])
    assert.equal(ctx.stallPreempt.row, true)
    assert.equal(ctx.taskPlanStep, undefined, 'the row starts through its executor in decide')
    ctx.stallPreempt.started = 'departure' // what goal.decide stamps when the executor starts it
    const out = []
    const log = console.log
    console.log = (s) => out.push(String(s))
    try { task.genericTick(body(), ctx, ctx.stallPreempt.until + 1) } finally { console.log = log }
    assert.ok(out.some((l) => /^stall outcome goal=castle choice=departure progress=\S+ result=flat$/.test(l)), out.join('\n'))
    assert.equal(ctx.episodes.at(-1).choice, 'departure')
  } finally { mock.restoreAll() }
})

it('a stale answer falls back to the first feasible row; one row starts with no JEV call (h0lo.7)', async () => {
  prepRows(ROWS)
  try {
    const { ctx } = prepCtx(() => ({ step: 'bogus', confidence: 0.9, source: 'jev' }))
    const lines = await run(body(), ctx, 'fleet-prep-wait', 7)
    assert.match(lines[0], /by=fallback choice=wall-access conf=. why=stale:bogus /)
  } finally { mock.restoreAll() }
  prepRows([ROWS[1], { id: 'wall-access', feasible: false, why: 'peer-builder' }])
  try {
    const { ctx, asks } = prepCtx(() => { throw new Error('no call') })
    const lines = await run(body(), ctx, 'fleet-prep-wait', 7)
    assert.match(lines[0], /by=only choice=departure /)
    assert.deepEqual(asks, [])
  } finally { mock.restoreAll() }
})

it('zero feasible rows log each row why with no JEV and no paid call; keyless keeps the old table (h0lo.7)', async () => {
  prepRows([{ id: 'wall-access', feasible: false, why: 'peer-builder' }])
  try {
    const { ctx, asks } = prepCtx(() => ({ step: 'x' }))
    const lines = await run(body(), ctx, 'fleet-prep-wait', 7)
    assert.match(lines[0], /choice=none .*why=no-option wall-access:no:peer-builder options=\[\]/)
    assert.deepEqual(asks, [])
    const keyless = ctxOf({})
    keyless.idleWhy = 'fleet-prep-wait'
    const old = await run(body(), keyless, 'fleet-prep-wait', 7)
    assert.doesNotMatch(old[0] || '', /wall-access|departure/)
  } finally { mock.restoreAll() }
})

it('a runnable fleet prep route keeps recovery on site until castle is unavailable', async (t) => {
  for (const name of ['castle', 'tidy', 'explore']) t.mock.method(goal.MENU[name], 'feasible', () => true)
  const project = () => ({ ...ctxOf({}), castle: { phase: 'prep', fleetProject: true, site: { x: 0, y: 64, z: 0 } } })
  const [active] = await run(body(), project(), null)
  assert.match(active, /options=\[.*\bcastle\b/)
  assert.doesNotMatch(active, /options=\[.*\b(tidy|explore)\b/)
  const failed = project()
  require('../src/step').stepFailed(failed, 'unreachable')
  failed.stepFail = { castle: { status: failed.stepStatus, at: Date.now() } }
  const [cooling] = await run(body(), failed, null)
  assert.match(cooling, /options=\[.*\btidy\b/)
  goal.MENU.castle.feasible.mock.mockImplementation(() => false)
  const [blocked] = await run(body(), project(), null)
  assert.match(blocked, /options=\[.*\btidy\b/)
})

it('castle watchdog cannot send an active fleet grader to dismantle escape pillars', t => {
  const { goalOptions } = require('../src/goal-options')
  for (const name of ['castle', 'tidy', 'explore']) t.mock.method(goal.MENU[name], 'feasible', () => true)
  const ctx = { ...ctxOf({}), castle: { phase: 'prep', fleetProject: true, site: { x: 0, y: 64, z: 0 } } }
  const ids = () => goalOptions(body(), ctx, 'castle').map(o => o.id)
  assert.ok(ids().includes('castle'))
  assert.deepEqual(ids().filter(id => ['tidy', 'explore', 'explore-far'].includes(id)), [])
  goal.MENU.castle.feasible.mock.mockImplementation(() => false)
  assert.ok(ids().includes('tidy'))
})
