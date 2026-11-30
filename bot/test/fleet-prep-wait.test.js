'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { createTicker } = require('../src/index')
const castle = require('../src/behaviours/castle')
const goal = require('../src/goal')
const task = require('../src/task')
const { goalOptions } = require('../src/goal-options')
const llm = require('../src/llm-orders')

function fleet(t) {
  t.mock.method(console, 'log', () => {})
  const body = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (body === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
  const items = [{ name: 'cobblestone', count: 64 }, { name: 'oak_planks', count: 64 }]
  const bot = {
    username: 'Builder', entity: { position: new Vec3(6, 64, 6), onGround: true },
    inventory: { items: () => items }, players: {}, entities: {}, time: { timeOfDay: 6000, day: 2 }, health: 20, food: 20,
    chat() {}, clearControlStates() {}, blockAt: p => ({ position: p, name: p.y < 64 ? 'dirt' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' }),
    pathfinder: { goal: null, isMoving() { return !!this.goal }, setGoal(g) { this.goal = g } },
  }
  const ticker = createTicker({ bot, brain: null })
  ticker.work()
  const ctx = bot._tickerCtx
  ctx.castle = { site: { x: 0, y: 64, z: 0 }, phase: 'prep', fleetProject: true, fleetId: 'generation', progress: { done: 50, total: 700 }, rot: 0 }
  let word = 'blocked'
  const read = t.mock.method(castle, 'menuFact', () => {
    ctx.castleWord = word === 'blocked' ? { word } : { kind: 'stone', left: 8, prepWait: true }
    return word
  })
  return { bot, ctx, items, read, setWord: w => { word = w } }
}

test('funded member leaves an exploration walk and waits in the castle executor through an autonomous house pin', async t => {
  const { bot, ctx, setWord } = fleet(t)
  ctx.step = 'explore'; ctx.stepStatus = 'running'; ctx.taskPlanStep = 'build'
  bot.pathfinder.goal = { x: 125, z: 8 }
  bot._tickerCtx.lastGoalKey = 'explore:125,8'
  const pick = await goal.decide(bot, ctx)
  assert.equal(pick.action, 'castle')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(ctx.taskPlanStep, null)
  const key = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'test'
  t.after(() => { if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key })
  const facts = goal.goalFacts(bot, ctx)
  assert.equal(llm.shouldChoose('explore', ctx, facts), true)
  assert.equal(llm.shouldChoose(pick.action, ctx, facts), false)
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  setWord('clear')
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
})

test('known prep wait offers no household unlock and ends a stale watchdog window without parking', t => {
  const { bot, ctx, read } = fleet(t)
  ctx.home = { site: { x: 3, y: 64, z: 3 }, built: false, v: 2 }
  assert.equal(goal.goalFacts(bot, ctx).castle, 'blocked')
  const before = read.mock.callCount()
  const start = Date.now()
  task.taskTick(bot, ctx, start)
  assert.equal(task.applyCommit(bot, ctx, 'castle', 'house-build', 'build', start, { houseStep: 'build' }), true)
  for (let i = 1; i <= 30; i++) task.taskTick(bot, ctx, start + i * 10000)
  assert.equal(ctx.goal.commit, null)
  assert.equal(ctx.task.castle.stallMs, 0)
  assert.ok(!ctx.castle.parked)
  assert.deepEqual(goalOptions(bot, ctx, 'castle').map(o => o.id), ['castle'])
  assert.equal(read.mock.callCount(), before, 'watchdog reuses the measured verdict without more site scans')
})

test('the tick loop stays by protected prep, then places a structure block as soon as the support is built', async t => {
  const { setup, names, owner, key } = require('./fixtures/fleet-castle')
  const { client, blocks } = setup(t)
  const c = client(names[0])
  const { bot, ctx } = c
  bot.health = bot.food = 20
  bot.players[owner].entity.yaw = Math.PI
  c.say('build castle 80')
  const st = ctx.castle
  // The owner has left after supplying the builders. The previous tree
  // search already exhausted the local area.
  c.say('autonomous on')
  delete bot.players[owner]
  ctx.gather = { final: 'failed:no-trees', atLogs: 0 }
  const p = (dx, dy, dz) => new Vec3(st.site.x + dx, st.site.y + dy, st.site.z + dz)
  const { cells } = require('../src/castle').absPlan(st.site, st.rot, st.blueprintVersion)
  for (const cell of cells) {
    if (cell.dy === 0 && cell.kind === 'stone') st.blocked[`${st.blueprintVersion}:${cell.idx}`] = { until: Infinity, why: 'no safe route' }
  }
  blocks.set(key(p(27, 0, 5)), 'grass_block')
  bot.entity.position = p(14, 0, 22).offset(0.5, 0, 0.5)
  bot.inventory.items = () => [c.item, { name: 'diamond_sword', count: 1 }, { name: 'diamond_pickaxe', count: 1 }, { name: 'oak_planks', count: 64 }]
  const tick = async () => {
    const result = await c.ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    return result.decision?.action
  }
  assert.equal(castle.menuFact(bot, ctx), 'blocked')
  assert.equal(await tick(), 'castle')
  assert.equal(bot.pathfinder.goal ?? null, null)
  assert.deepEqual(bot.placed, [])
  blocks.set(key(p(14, 0, 21)), 'cobblestone')
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  for (let i = 0; i < 4 && !bot.placed.length; i++) assert.equal(await tick(), 'castle')
  assert.deepEqual(bot.placed.map(key), [key(p(14, 1, 21))])
})

test('changing scope, supply demand, and safety retain their normal arbitration', async t => {
  const { bot, ctx, items, setWord } = fleet(t)
  const waiting = () => {
    goal.goalFacts(bot, ctx)
    return goal.fleetPrepWaiting(bot, ctx)
  }
  for (const [field, value] of Object.entries({
    paused: true, bring: { item: 'stone' }, lead: {}, gocastle: {}, flat: { radius: 5 },
    llmOrder: { explicit: true }, taskPlanArgs: { by: 'Alex' }, home: { ownerRequestedBuild: true, built: false },
    capacityBank: { step: 'castlefetch' }, buildCellsInFlight: true, placeInFlight: true,
  })) {
    const old = ctx[field]
    ctx[field] = value
    assert.equal(waiting(), false, field)
    ctx[field] = old
  }
  ctx.step = 'castlefetch'; ctx.stepStatus = 'running'; ctx.castleFetch = { kind: 'stone' }
  assert.equal(waiting(), false)
  ctx.castleFetch = null
  assert.ok(waiting())
  bot.entity.position.x = 150
  assert.equal(waiting(), false)
  assert.equal((await goal.decide(bot, ctx)).action, 'gocastle')
  bot.entity.position.x = 6
  bot.time.timeOfDay = 14500
  assert.equal(waiting(), false)
  bot.time.timeOfDay = 6000
  ctx.castle.fleetProject = false
  assert.equal(waiting(), false)
  ctx.castle.fleetProject = true
  ctx.castle.parked = true
  assert.equal(waiting(), false)
  ctx.castle.parked = false
  setWord('stone-none')
  items.splice(0, items.length)
  assert.equal(waiting(), false)
  const facts = goal.goalFacts(bot, ctx)
  assert.ok(goal.MENU.castlefetch.feasible(facts, bot, ctx))
})
