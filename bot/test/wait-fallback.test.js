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

it('STALL_DECIDE=0 keeps today\'s decisions', async () => {
  process.env.STALL_DECIDE = '0'
  const ctx = ctxOf({})
  assert.deepEqual(await run(body(), ctx, 'quarry-return-owed'), [])
  assert.equal(ctx.taskPlanStep, undefined)
})
