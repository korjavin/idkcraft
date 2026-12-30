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

test('optional scaffold cannot displace clear prep by pin or fallback', async t => {
  const { bot, ctx, items, setWord } = fleet(t)
  items.splice(0, 1, { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 })
  setWord('clear')
  const feasible = () => goal.MENU.equip.feasible(goal.goalFacts(bot, ctx), bot, ctx)
  assert.equal(feasible(), false)
  ctx.taskPlanStep = 'equip'
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(ctx.taskPlanStep, null)
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  ctx.llmOrder = { explicit: true }
  assert.equal(feasible(), true)
  ctx.llmOrder = null
  ctx.castle.fleetProject = false
  assert.equal(feasible(), true)
})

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
  const fleetProject = ctx.castle.fleetProject
  ctx.castle.fleetProject = null // the solo watchdog window predates the shared order
  assert.equal(task.applyCommit(bot, ctx, 'castle', 'house-build', 'build', start, { houseStep: 'build' }), true)
  ctx.castle.fleetProject = fleetProject
  for (let i = 1; i <= 30; i++) task.taskTick(bot, ctx, start + i * 10000)
  assert.equal(ctx.goal.commit, null)
  assert.equal(ctx.task.castle.stallMs, 0)
  assert.ok(!ctx.castle.parked)
  assert.deepEqual(goalOptions(bot, ctx, 'castle').map(o => o.id), ['castle'])
  assert.equal(read.mock.callCount(), before, 'watchdog reuses the measured verdict without more site scans')
})

test('capacity, prep, menu and watchdog share the same bounded work verdict', async t => {
  const { bot, ctx, items, read } = fleet(t)
  const fetch = require('../src/behaviours/castlefetch')
  const stockpile = require('../src/behaviours/stockpile')
  items[0].count = 12
  ctx.body = { owner: 'work' }
  read.mock.mockImplementation(() => {
    ctx.castleWord = { word: 'blocked', prepSupply: true }
    return 'blocked'
  })
  stockpile.holdAcquireCapacity(ctx, 'stone', 'dirt')
  t.mock.method(fetch, 'prepStoneNeed', () => 1)
  t.mock.method(stockpile, 'acquireCanResume', () => false)
  const bank = t.mock.method(stockpile, 'capacityBankRoute', () => null)
  let verdict = { state: 'searching', reason: 'source-protected' }
  const scout = t.mock.method(fetch, 'prepSupply', (_bot, _ctx, report) => {
    report(verdict)
    return null
  })

  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(bank.mock.callCount(), 1)
  assert.equal(scout.mock.callCount(), 1)
  assert.deepEqual(goal.fleetPrepResult(bot, ctx), verdict)
  assert.match(goalOptions(bot, ctx, 'castle')[0].criterion, /continue the bounded local work search.*source-protected/)
  task.taskTick(bot, ctx)
  task.taskTick(bot, ctx)
  assert.equal(scout.mock.callCount(), 1)

  verdict = { state: 'exhausted', reason: 'no-source' }
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(scout.mock.callCount(), 2)
  assert.deepEqual(goal.fleetPrepResult(bot, ctx), verdict)
  assert.match(goalOptions(bot, ctx, 'castle')[0].criterion, /recheck local prep.*no-source/)
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  const reports = console.log.mock.calls.map(call => call.arguments[0]).filter(line => line?.startsWith('fleet castle waiting at site state='))
  assert.deepEqual(reports, [
    'fleet castle waiting at site state=searching reason=source-protected placement=no-verified-work decision=local-recheck',
    'fleet castle waiting at site state=exhausted reason=no-source placement=no-verified-work decision=local-recheck',
  ])
  bot.entity.position.x++
  assert.equal(goal.fleetPrepResult(bot, ctx).reason, 'prep-recheck-pending')
})

test('each prep wait writes one measured ledger line, then only a heartbeat (qxql.127.14)', async t => {
  const { bot, ctx, read } = fleet(t)
  let prep
  read.mock.mockImplementation(() => {
    ctx.castleWord = { word: 'blocked', prepBlocker: { prep: 'protected', placement: 'no-connected-stance', gate: 'no-connected-stance-with-a-clear-support-face' } }
    ctx.castlePrep = prep
    return 'blocked'
  })
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const visited = new Map([['6,64,6', null], ['7,64,6', null]])
  const pose = () => ({ project: ctx.castle, dimension: bot.game?.dimension, feet: '6,64,6' })
  const ledger = () => console.log.mock.calls.map(c => c.arguments[0]).filter(l => l?.startsWith('fleet prep ledger '))
  const wait = async () => assert.equal((await goal.decide(bot, ctx)).action, 'castle')

  prep = { stoneWalkArea: { origin: '6,64,6', visited }, wallDenial: 'no-route', readPose: pose() }
  const reads = t.mock.method(bot, 'blockAt')
  await wait()
  const emitting = reads.mock.callCount()
  await wait()
  assert.equal(reads.mock.callCount(), emitting * 2, 'the ledger line adds no block reads to the work tick')
  assert.equal(ledger().length, 1, 'no spam on an unchanged tick')
  assert.match(ledger()[0], /^fleet prep ledger bot=Builder state=\S+ reason=\S+ prep=protected gate=no-connected-stance-with-a-clear-support-face wall=no-route root=valid alts=supply-bank:no:\S+,supply-quarry:no:\S+,pick-craft:no:\S+,full-pack-bank:no:\S+,wall-access:no:no-route,departure:no:none,clear-blocker:no:unread,relocate-stance:no:unread component=2 stone=64\/\d+ planks=64 pack=2\/36$/)
  now += 61_000
  await wait()
  assert.equal(ledger().length, 2, 'heartbeat after a minute')

  prep = { stoneWalkArea: { origin: '6,64,6', visited: new Map() }, wallDenial: 'no-route' }
  await wait(); await wait()
  assert.equal(ledger().length, 3)
  assert.match(ledger()[2], / root=invalid:unwalkable-feet .* component=0 /)

  prep = { stoneWalkArea: { origin: '6,64,6', visited }, wallDenial: 'peer-builder', readPose: pose() }
  await wait(); await wait()
  assert.equal(ledger().length, 4)
  assert.match(ledger()[3], / wall=peer-builder root=valid .*wall-access:no:peer-builder/)
  assert.ok(ledger().every(l => !/-?\d+,-?\d+,-?\d+/.test(l)), 'no coordinates')
})

test('the prep wait is bounded at 60 s, then the ordinary menu runs; travel gaps keep the clock (h0lo.25)', async t => {
  const { bot, ctx, setWord } = fleet(t)
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const bounded = () => console.log.mock.calls.filter(c => /^fleet prep wait bounded /.test(c.arguments[0])).length
  for (let i = 0; i < 40; i++, now += 1000) await goal.decide(bot, ctx)
  assert.equal(ctx.idleWhy, 'fleet-prep-wait')
  ctx.step = 'gocastle'; ctx.stepStatus = 'done'; now += 12_000 // a travel reset under the stitch
  for (let i = 0; i < 25 && !bounded(); i++, now += 1000) await goal.decide(bot, ctx)
  assert.equal(bounded(), 1)
  await goal.decide(bot, ctx)
  assert.notEqual(ctx.idleWhy, 'fleet-prep-wait')
  assert.notEqual(ctx.stepPick?.source, 'fleet-prep-wait', 'the expired wait re-arbitrates')
  setWord('clear') // castle is now feasible by its word: only the release exclusion keeps it off the menu
  assert.equal(goal.MENU.castle.feasible(goal.goalFacts(bot, ctx), bot, ctx), false)
  for (let i = 0; i < 120; i++, now += 1000) {
    await goal.decide(bot, ctx)
    assert.notEqual(ctx.idleWhy, 'fleet-prep-wait', 'no re-entry of the wait during the release')
    assert.notEqual(ctx.stepPick?.step, 'castle', 'the held prep is not re-picked during the release')
  }
})

test('option probes are pure and list a stocked chest and a craftable pick together (h0lo.5)', t => {
  const { bot, ctx } = fleet(t)
  const probes = require('../src/option-probes')
  const pick = require('../src/behaviours/quarry-pick')
  ctx.step = 'castlefetch'; ctx.stepStatus = 'running'; ctx.stepPick = { step: 'castlefetch', source: 'fleet-prep-supply' }
  ctx.castleFetch = { prepSupply: { offer: { project: ctx.castle, chest: true }, need: 8 } }
  t.mock.method(pick, 'plan', () => ({ item: 'stick' }))
  const env = { text: 'x', capacityOrder: false, result: () => ({ state: 'deferred', reason: 'no-guarded-pickaxe' }) }
  const facts = goal.goalFacts(bot, ctx)
  const snap = () => JSON.stringify([ctx.step, ctx.stepPick, ctx.stepStatus, bot.pathfinder.goal])
  const before = snap()
  const a = probes.probeAll(bot, ctx, facts, env, 'prep'), b = probes.probeAll(bot, ctx, facts, env, 'prep')
  assert.deepEqual(a, b, 'same verdict twice')
  assert.equal(snap(), before, 'probes write nothing')
  const ok = Object.fromEntries(a.map(v => [v.id, v.feasible]))
  assert.equal(ok['supply-bank'], true, probes.ledger(a))
  assert.equal(ok['pick-craft'], true)
  assert.match(probes.ledger(a), /^supply-bank:yes,supply-quarry:no:no-guarded-pickaxe,pick-craft:yes,full-pack-bank:no:not-exhausted$/)
  assert.ok(!probes.ledger(a).includes('not-checked'))
  // The executor's own decline this tick wins over the recipe check (no repeated source scan).
  assert.match(probes.ledger(probes.probeAll(bot, ctx, facts, { ...env, pickDeclined: true }, 'prep')), /pick-craft:no:no-recipe-or-source/)
})

test('access rows read the cached castle facts beside an admitted quarry, and read unknown once the body moves (h0lo.6)', async t => {
  const { bot, ctx, read } = fleet(t)
  const probes = require('../src/option-probes')
  const prep = { stoneWalkArea: { origin: '6,64,6', visited: new Map([['6,64,6', null]]) }, wallDenial: 'offer', readPose: { project: ctx.castle, dimension: bot.game?.dimension, feet: '6,64,6' },
    departure: { repair: true }, blockers: { clearable: 0, retired: 1 } }
  read.mock.mockImplementation(() => { ctx.castleWord = { word: 'blocked' }; ctx.castlePrep = prep; return 'blocked' })
  const reads = t.mock.method(bot, 'blockAt')
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  ctx.step = 'castlefetch'; ctx.stepStatus = 'running'; ctx.stepGen = (ctx.stepGen | 0) + 1 // an admission bumps the generation
  ctx.castleFetch = { prepSupply: { offer: { project: ctx.castle, chest: false }, need: 8 } }
  const facts = goal.goalFacts(bot, ctx), env = { result: () => ({ state: 'searching', reason: 'admitted' }) }
  const before = reads.mock.callCount()
  const pass = [...probes.probeAll(bot, ctx, facts, env, 'prep'), ...probes.probeAll(bot, ctx, facts, env, 'access')]
  assert.equal(reads.mock.callCount(), before, 'no block reads')
  assert.match(probes.ledger(pass), /supply-quarry:yes.*wall-access:yes,departure:yes,clear-blocker:no:retired,relocate-stance:no:unread$/)
  bot.entity.position.x++
  assert.equal(probes.ledger(probes.probeAll(bot, ctx, facts, env, 'access')), 'wall-access:no:unknown,departure:no:unknown,clear-blocker:no:unknown,relocate-stance:no:unknown')
  assert.equal(ctx.castlePrepRequest, undefined, 'probing requests nothing')
})

test('a late solo house answer cannot redirect funded shared work on the normal ticker', async t => {
  t.mock.method(console, 'log', () => {})
  const { setup, names, owner } = require('./fixtures/fleet-castle')
  const { bot, ctx, ticker, say, item } = setup(t).client(names[0])
  say('build castle 80')
  say('autonomous on')
  const player = bot.players[owner]
  delete bot.players[owner]
  bot.health = bot.food = 20
  bot.inventory.items = () => [item, ...['crafting_table', 'oak_door', 'diamond_pickaxe', 'diamond_sword', 'oak_planks'].map(name => ({ name, count: 64 }))]
  t.mock.method(castle, 'menuFact', () => 'clear')
  const { BEHAVIOURS } = require('../src/behaviours')
  t.mock.method(BEHAVIOURS, 'castle', () => {}) // no progress while the watchdog fires
  t.mock.method(BEHAVIOURS, 'build', () => {}) // keep the house step running across the handover
  ctx.home = { site: { x: 220, y: 64, z: 0 }, built: false, v: 2 }
  // An old solo round is waiting for its planner when the actor joins the shared site.
  const st = ctx.castle, fleetProject = st.fleetProject
  st.fleetProject = null
  let answer
  ctx.brain = { plan: () => new Promise(resolve => { answer = resolve }) }
  const step = async () => {
    const { decision } = await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    return decision?.action
  }
  assert.equal(await step(), 'castle')
  ctx.task.castle.stallMs = 90000
  assert.equal(await step(), 'castle')
  assert.ok(ctx.task.castle.wd.firedOpts.includes('house-build'))
  assert.equal(typeof answer, 'function')
  st.fleetProject = fleetProject
  answer({ step: 'house-build', confidence: 1, source: 'single' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await step(), 'castle')
  assert.equal(ctx.goal.commit ?? null, null)
  const options = goalOptions(bot, ctx, 'castle').map(o => o.id)
  assert.ok(options.includes('castle'))
  assert.ok(!options.includes('house-build') && !options.includes('house-beds'))
  assert.equal(task.applyCommit(bot, ctx, 'castle', 'house-build', 'build', Date.now(), { houseStep: 'build' }), false)

  // A window that already started before the join yields on its first normal tick.
  st.fleetProject = null
  assert.equal(task.applyCommit(bot, ctx, 'castle', 'house-build', 'build', Date.now(), { houseStep: 'build' }), true)
  assert.equal(goal.MENU.build.feasible(goal.goalFacts(bot, ctx), bot, ctx), true)
  ctx.stepPick.workUntil = 0 // the previous work dwell ends; the solo house window takes the body
  assert.equal(await step(), 'build')
  assert.equal(ctx.stepPick.source, 'task-plan')
  st.fleetProject = fleetProject
  ctx.buildCellsInFlight = true
  assert.equal(await step(), 'build') // the accepted physical batch still owns the body
  ctx.buildCellsInFlight = false
  assert.equal(await step(), 'castle')
  assert.equal(ctx.goal.commit, null)
  bot.players[owner] = player
  say('build here')
  assert.equal(ctx.home.ownerRequestedBuild, true)
  // qxql.92: the explicit house order itself takes the body; the watchdog now tracks the house.
  assert.equal(task.taskKind(ctx), 'house')
  ctx.stepPick.workUntil = 0
  assert.equal(await step(), 'build')
  assert.equal(ctx.castle, st, 'the shared binding stays')
})

test('exhausted shared work reports its hold and retries without switching projects', t => {
  const { bot, ctx } = fleet(t)
  ctx.home = { site: { x: 220, y: 64, z: 0 }, built: false, v: 2 }
  task.taskTick(bot, ctx)
  const state = ctx.task.castle
  state.wd = { rounds: task.goalMaxRounds() - 1, planb: 'relocate' }
  const now = Date.now()
  assert.equal(task.applyCommit(bot, ctx, 'castle', 'castle', 'castle', now), true)
  task.commitFinished(bot, ctx, 'failed:no-safe-route')
  assert.equal(ctx.goal.commit, null)
  assert.ok(!ctx.castle.parked)
  assert.ok(!ctx.castle.planb)
  assert.ok(state.wd.backoffUntil > now)
  assert.ok(console.log.mock.calls.some(call => call.arguments[0]?.startsWith('goal hold kind=castle')))
})

test('the tick loop stays by protected prep, then places a structure block as soon as the support is built', async t => {
  const { setup, names, owner, key, holdPrep } = require('./fixtures/fleet-castle')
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
  holdPrep(st, p(27, 0, 5)) // the held-prep yard blocker (qxql.127.15)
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


test('blocked prep takes a proved project supply leg and returns it to ordinary castle priority', async t => {
  const { bot, ctx, setWord } = fleet(t)
  const fetch = require('../src/behaviours/castlefetch')
  const supply = { offer: { project: ctx.castle }, start: 22, need: 64 }
  let available = true
  const scout = t.mock.method(fetch, 'prepSupply', () => available ? supply : null)
  setWord('clear')
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(scout.mock.callCount(), 0)
  setWord('blocked')
  assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
  assert.equal(ctx.castleFetch.prepSupply, supply)
  assert.equal(ctx.stepPick.source, 'fleet-prep-supply')
  assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
  assert.equal(scout.mock.callCount(), 1)
  setWord('clear')
  ctx.castlePrep = { unknown: 0 }
  bot.entity.position = new Vec3(200, 64, 200)
  assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
  assert.ok(!supply.returnForBuild, 'a distant cached word cannot recall the quarry')
  bot.entity.position = new Vec3(6, 64, 6)
  assert.equal((await goal.decide(bot, ctx)).action, 'castlefetch')
  assert.equal(supply.returnForBuild, true, 'the quarry finishes its verified return first')
  ctx.castleFetch = null
  ctx.stepStatus = 'done'
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  setWord('blocked')
  available = false
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(ctx.idleWhy, 'fleet-prep-wait')
})

test('a picked probe row starts through its executor after a fresh probe; a stale one does not (h0lo.7)', async t => {
  const { bot, ctx, read } = fleet(t)
  const prep = { wallDenial: 'offer', departure: { repair: false }, readPose: { project: ctx.castle, dimension: bot.game?.dimension, feet: '6,64,6' } }
  read.mock.mockImplementation(() => { ctx.castleWord = { word: 'blocked' }; ctx.castlePrep = prep; return 'blocked' })
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  ctx.progressMarks = 0
  ctx.stallPreempt = { step: 'departure', until: Date.now() + 60000, wait: true, marks: 0, row: true }
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(ctx.castlePrepRequest?.id, 'departure')
  delete ctx.castlePrepRequest
  assert.equal(ctx.stallPreempt.started, 'departure')
  await goal.decide(bot, ctx)
  assert.equal(ctx.castlePrepRequest, undefined, 'started once per pick')
  prep.departure = null
  ctx.stallPreempt = { step: 'departure', until: Date.now() + 60000, wait: true, marks: 0, row: true }
  await goal.decide(bot, ctx)
  assert.equal(ctx.castlePrepRequest?.id, 'wall-access', 'a stale pick falls back to the first feasible row')
  assert.equal(ctx.stallPreempt.started, 'wall-access')
})

test('a blocked drop can bank a full pack while other prep is still clear', async t => {
  const { bot, ctx, setWord } = fleet(t)
  setWord('clear')
  bot.inventory.emptySlotCount = () => 0
  ctx.castle.blocked = {}
  ctx.body.owner = 'work'
  const route = t.mock.method(require('../src/behaviours/stockpile'), 'capacityBankRoute', () => ({ site: true }))
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  castle.blockCell(ctx, ctx.castle, { idx: 1, x: 1, y: 64, z: 1, kind: 'air' }, 'no-slot-iron_bars', Date.now())
  ctx.digInFlight = true
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
  assert.equal(route.mock.callCount(), 0)
  ctx.digInFlight = false
  assert.equal((await goal.decide(bot, ctx)).action, 'stockpile')
  assert.equal(ctx.capacityBank.hold.project, ctx.castle)
})

test('idle funded builder retries prep after 30 seconds of release', async t => {
  const { bot, ctx, setWord } = fleet(t)
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  setWord('clear')
  ctx.fleetPrepBound = { project: ctx.castle, releaseUntil: now + 300_000 }
  ctx.step = 'rest'
  await goal.decide(bot, ctx)
  assert.ok(ctx.fleetPrepBound.releaseUntil)
  now += 30_000
  ctx.step = 'rest'
  require('../src/step').stepDone(ctx)
  await goal.decide(bot, ctx)
  assert.equal(ctx.step, 'castle')
})

test('idle builder resumes newly clear work without a stone offer before the scout round', async t => {
  const { bot, ctx, read } = fleet(t)
  read.mock.mockImplementation(() => {
    ctx.castleWord = { word: 'clear' }
    return 'clear'
  })
  ctx.fleetPrepBound = { project: ctx.castle, releaseUntil: Date.now() + 240_000 }
  ctx.step = 'rest'
  require('../src/step').stepDone(ctx)
  await goal.decide(bot, ctx)
  assert.equal(ctx.step, 'castle')
})

test('running daytime rest yields when clear prep is released after shelter', async t => {
  const { bot, ctx, setWord } = fleet(t)
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  ctx.fleetPrepBound = { project: ctx.castle, releaseUntil: now + 300_000 }
  setWord('clear')
  ctx.step = 'rest'
  ctx.goalText = goal.goalText(goal.goalFacts(bot, ctx), ctx.home)
  ctx.stepPick = { step: 'rest', source: 'only-option' }
  now += 31_000
  assert.equal((await goal.decide(bot, ctx)).action, 'castle')
})

test('only a supplied resting visitor uses a blocked prep release for the pasture', async t => {
  const { bot, ctx, items } = fleet(t)
  ctx.farmBuild = { deferredForCastle: ctx.castle.fleetId, built: true, pasture: true, site: { x: 80, y: 63, z: 100 } }
  ctx.fleetPrepBound = { project: ctx.castle, releaseUntil: Date.now() + 60000 }
  ctx.step = 'rest'
  assert.notEqual((await goal.decide(bot, ctx)).action, 'farmbuild')
  items.push({ name: 'wheat', count: 23 })
  ctx.farmBuild.fleetFarm = true
  const roster = t.mock.method(require('../src/fleet-castle'), 'roster', () => ['Other'])
  ctx.step = 'rest'
  assert.notEqual((await goal.decide(bot, ctx)).action, 'farmbuild')
  roster.mock.mockImplementation(() => [bot.username])
  ctx.step = 'rest'
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
  const farm = require('../src/behaviours/farmbuild')
  farm.run(bot, ctx)
  assert.equal(ctx.farmBuild.walkKey, 'pasture')
  ctx.fleetPrepBlocked = ctx.castle
  ctx.fleetPrepBound.releaseUntil = 0
  assert.equal((await goal.decide(bot, ctx)).action, 'farmbuild')
  ctx.farmBuild.deferredForCastle = ctx.castle.fleetId = 'new-project'
  assert.equal(require('../src/farm-order').farmDeferred(ctx), true)
})
