'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const llm = require('../src/llm-orders')
const goal = require('../src/goal')
const { stepDone } = require('../src/step')
const { setup, names, owner } = require('./fixtures/fleet-castle')

function dawn(t, explicit = false) {
  const c = setup(t).client(names[0]), { bot, ctx } = c
  c.say('build castle 80')
  ctx.autonomous = true
  delete bot.players[owner]
  const home = new Vec3(160, 64, 160)
  ctx.home = { site: home, built: true, interior: { min: home, max: home.offset(4, 3, 5) } }
  bot.entity.position = home.offset(1.5, 0, 1.5)
  bot.health = 20; bot.food = 20
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => p.x < 80 ? null : read(p)
  bot.inventory.items = () => [c.item, { name: 'diamond_pickaxe', count: 1 }, { name: 'diamond_sword', count: 1 },
    { name: 'bread', count: 12 }, { name: 'oak_planks', count: 32 }]
  ctx.castleWord = { kind: 'stone', left: 32, prepWait: true }
  llm.installPlan(bot, ctx, { text: explicit ? 'explore' : 'choose work: castle-stalled', choose: !explicit,
    explicit, by: explicit ? owner : 'self', ticker: c.ticker }, [{ step: 'explore', count: 1 }])
  bot.time.timeOfDay = 14500
  return { ...c, loadSite() { bot.blockAt = read } }
}

test('dawn retires stale autonomous exploration and returns a stocked fleet builder from its separate home', async t => {
  const { bot, ctx, ticker } = dawn(t)
  assert.equal(goal.goalFacts(bot, ctx).inside, 'yes')
  assert.equal((await ticker.tick()).decision.action, 'stay')
  assert.ok(ctx.llmOrder)
  stepDone(ctx)
  bot.time.timeOfDay = 1000
  assert.equal(goal.goalFacts(bot, ctx).castle, 'stone-batch')
  assert.equal((await ticker.tick()).decision.action, 'gocastle')
  assert.equal(ctx.llmOrder, null)
  assert.ok(!ctx.taskPlanStep)
  assert.ok(!ctx.taskPlanArgs)
  assert.equal(ctx.stepPick.source, 'castle-rule')
  assert.ok(!llm.chooseCandidates(bot, ctx, goal.goalFacts(bot, ctx)).some(s => s.step === 'explore'))
  assert.ok(!bot.chats.some(s => s.startsWith('done: choose work')))
})

test('a player-issued explore plan keeps its first daytime pin', async t => {
  const { bot, ctx, ticker } = dawn(t, true)
  assert.equal((await ticker.tick()).decision.action, 'stay')
  stepDone(ctx)
  bot.time.timeOfDay = 1000
  assert.equal((await ticker.tick()).decision.action, 'explore')
  assert.ok(ctx.llmOrder.explicit)
  assert.equal(ctx.stepPick.source, 'task-plan')
})

test('material shortages and held routes allow the pending autonomous explore at dawn', async t => {
  for (const reason of ['shortage', 'route cooldown']) await t.test(reason, async t => {
    const { bot, ctx, ticker, item } = dawn(t)
    assert.equal((await ticker.tick()).decision.action, 'stay')
    stepDone(ctx)
    if (reason === 'shortage') item.count = 1
    else ctx.stepFail = { gocastle: { status: 'failed:unreachable', workRetryAt: Date.now() + 60000 } }
    bot.time.timeOfDay = 1000
    assert.equal((await ticker.tick()).decision.action, 'explore')
    assert.ok(ctx.llmOrder.choose)
  })
})

test('running self exploration releases upon new stock while an active supply leg keeps its plan', async t => {
  const { bot, ctx, ticker, item } = dawn(t)
  bot.time.timeOfDay = 1000
  item.count = 0
  assert.equal((await ticker.tick()).decision.action, 'explore')
  item.count = 128
  assert.equal((await ticker.tick()).decision.action, 'gocastle')
  assert.equal(ctx.llmOrder, null)
  llm.installPlan(bot, ctx, { choose: true, by: 'self', text: 'choose work: castle-stalled', ticker }, [{ step: 'castlefetch' }])
  const plan = ctx.llmOrder
  assert.equal(llm.yieldChooserExplore(bot, ctx, goal.goalFacts(bot, ctx)), null)
  assert.equal(ctx.llmOrder, plan)
  plan.steps[0] = { step: 'explore' }
  ctx.step = 'castlefetch'
  ctx.stepStatus = 'running'
  ctx.castleFetch = { acquire: { kind: 'stone' } }
  assert.equal(llm.yieldChooserExplore(bot, ctx, goal.goalFacts(bot, ctx)), null)
  assert.equal(ctx.llmOrder, plan)
})

test('an active funded project on site sends the same builder to ordinary castle work', async t => {
  const { bot, ctx, ticker, loadSite } = dawn(t)
  loadSite()
  bot.entity.position = new Vec3(2, 64, 2)
  bot.time.timeOfDay = 1000
  assert.equal((await ticker.tick()).decision.action, 'castle')
  assert.equal(ctx.llmOrder, null)
  assert.equal(ctx.stepPick.source, 'castle-rule')
})

test('recent fleet prep keeps unrelated exploration out of the chooser only while busy', t => {
  const { bot, ctx, item } = dawn(t)
  ctx.llmOrder = null
  item.count = 0
  bot.time.timeOfDay = 1000
  const facts = goal.goalFacts(bot, ctx)
  const offersExplore = () => llm.chooseCandidates(bot, ctx, facts).some(c => c.step === 'explore')
  assert.equal(offersExplore(), false) // restart before the first work log
  ctx.castlePrep = { workLogAt: Date.now() - 5000 }
  assert.equal(offersExplore(), false)
  ctx.castlePrep.workLogAt -= 90000
  assert.equal(offersExplore(), false) // no-target and return can exceed 30s
  ctx.castle.phase = 'body'
  assert.ok(offersExplore())
})

test('a short fleet prep hold does not start the unfinished house exploration fallback', t => {
  const { bot, ctx } = dawn(t)
  ctx.llmOrder = null
  ctx.taskPlanStep = null
  bot.time.timeOfDay = 1000
  const facts = { ...goal.goalFacts(bot, ctx), home: 'site', castle: 'stone-none', known: 'none' }
  ctx.hostileRetryAt = Object.fromEntries(Object.keys(goal.MENU)
    .filter(name => !['explore', 'rest'].includes(name)).map(name => [name, Date.now() + 5000]))
  assert.deepEqual(goal.menuNames(facts, bot, ctx, goal.goalText(facts)), ['rest'])
  ctx.castle.parked = true
  assert.deepEqual(goal.menuNames(facts, bot, ctx, goal.goalText(facts)), ['explore', 'rest'])
})

test('built-home JEV menu after no-target keeps fleet prep ahead of blind exploration', t => {
  const { bot, ctx } = dawn(t)
  ctx.llmOrder = null
  ctx.taskPlanStep = null
  bot.time.timeOfDay = 1000
  const facts = { ...goal.goalFacts(bot, ctx), home: 'built', castle: 'clear', known: 'none' }
  const offered = () => goal.menuNames(facts, bot, ctx, goal.goalText(facts)).includes('explore')
  assert.equal(offered(), false)
  ctx.taskPlanStep = 'explore'
  assert.ok(offered())
  ctx.taskPlanStep = null
  ctx.castle.phase = 'body'
  assert.ok(offered())
})
