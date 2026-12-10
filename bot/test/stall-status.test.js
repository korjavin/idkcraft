'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setup, names, owner } = require('./fixtures/fleet-castle')
const { BEHAVIOURS } = require('../src/behaviours')
const castle = require('../src/behaviours/castle')
const fetch = require('../src/behaviours/castlefetch')
const goal = require('../src/goal')
const { statusLines } = require('../src/orders')
const { stepFailed } = require('../src/step')
const stockpile = require('../src/behaviours/stockpile')

// These pin the chat lines of long standing waits; the h0lo.4 wait round
// (covered by wait-fallback.test.js) would move the body off the wait.
process.env.STALL_DECIDE = '0'

const scouting ="I'm checking for a usable quarry route."
const noQuarry = "I haven't found a usable quarry route."
const full = "My pack is full and I can't unload it right now."
const protectedGround = "The next prep work is blocked by protected ground."
const daylight = "I'm waiting for daylight."
const path = "I can't find a way to my current target."
const surface = "I can't find a safe way back to the surface."
const noStone = "I didn't find usable stone in the quarry."

function trackedFleet(t, count = 1) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  t.mock.method(console, 'log', () => {})
  const { client } = setup(t)
  const members = names.slice(0, count).map(client)
  for (const member of members) {
    const { bot, item } = member
    member.say('build castle 80')
    member.say('autonomous on')
    item.count = 12
    bot.health = bot.food = 20
    bot.inventory.items = () => [item, ...['crafting_table', 'oak_door', 'stone_pickaxe', 'stone_sword', 'oak_planks'].map(name => ({ name, count: 64 }))]
    bot.players[owner].entity.position = bot.entity.position.offset(2, 0, 0)
    bot.chats.length = 0
    t.after(() => member.ticker.destroy())
  }
  const menu = t.mock.method(castle, 'menuFact', (_bot, ctx) => {
    ctx.castleWord = { word: 'blocked', prepSupply: true }
    return 'blocked'
  })
  t.mock.method(BEHAVIOURS, 'castle', () => {})
  const run = async ms => {
    now += ms
    const out = []
    for (const member of members) {
      member.activate()
      out.push((await member.ticker.tick()).decision?.action)
    }
    return out
  }
  const readStatus = member => {
    const n = member.bot.chats.length
    member.say('status')
    return member.bot.chats.splice(n)
  }
  return { members, menu, run, readStatus }
}

test('ordinary fleet waits say what the verified quarry scout is doing, without resampling on status', async t => {
  const { members: [member], menu, run, readStatus } = trackedFleet(t)
  let result = { state: 'searching', reason: 'scanning-entrance-approach' }
  const scout = t.mock.method(fetch, 'prepSupply', (_bot, _ctx, report) => { report(result); return null })
  assert.deepEqual(await run(0), ['castle'])
  assert.ok(!member.bot.chats.includes(scouting), 'the ordinary short wait does not chat')
  const before = [menu.mock.callCount(), scout.mock.callCount()]
  assert.ok(statusLines(member.bot, member.ctx).includes(scouting))
  assert.deepEqual([menu.mock.callCount(), scout.mock.callCount()], before)
  assert.ok(readStatus(member).includes(scouting))
  assert.equal(scout.mock.callCount(), before[1], 'the server log keeps its existing diagnostics without re-running quarry search')

  for (let i = 0; i < 3; i++) await run(9_000)
  assert.ok(!member.bot.chats.includes(scouting))
  await run(3_000)
  assert.equal(member.bot.chats.filter(l => l === scouting).length, 1)

  result = { state: 'exhausted', reason: 'no-source' }
  await run(1_000)
  assert.ok(readStatus(member).includes(noQuarry))
  assert.ok(!member.bot.chats.includes(noQuarry), 'the automatic cooldown does not hide a changed status reply')
  for (let i = 0; i < 31; i++) await run(10_000)
  assert.equal(member.bot.chats.filter(l => l === noQuarry).length, 1)
  for (let i = 0; i < 31; i++) await run(10_000)
  assert.equal(member.bot.chats.filter(l => l === noQuarry).length, 1, 'no repeat for the same continuous stall')
  member.say('flat 2')
  assert.ok(member.ctx.flat)
  assert.ok(!readStatus(member).includes(noQuarry), 'a new order drops the old explanation immediately')
  member.say('stop')
  await run(1_000)
  const parked = readStatus(member).join('\n')
  assert.match(parked, /Parked/)
  assert.ok(!parked.includes(noQuarry))
})

test('the normal capacity wait tells status why stone work is held', async t => {
  const { members: [member], run, readStatus } = trackedFleet(t)
  stockpile.holdAcquireCapacity(member.ctx, 'stone', 'dirt')
  t.mock.method(fetch, 'prepStoneNeed', () => 1)
  t.mock.method(stockpile, 'acquireCanResume', () => false)
  const bank = t.mock.method(stockpile, 'capacityBankRoute', () => null)
  t.mock.method(fetch, 'prepSupply', (_bot, _ctx, report) => { report({ state: 'deferred', reason: 'work-body-busy' }); return null })
  assert.deepEqual(await run(0), ['castle'])
  assert.equal(bank.mock.callCount(), 1)
  assert.ok(readStatus(member).includes(full))
  for (let i = 0; i < 3; i++) await run(10_000)
  assert.ok(member.bot.chats.includes(full))
  member.ctx.castleAcquirePack = null
  await run(1_000)
  assert.ok(!readStatus(member).includes(full))
  assert.equal(member.bot.chats.filter(line => line === full).length, 1)
})

test('the real covered-return cooldown retains its route explanation through idle dispatch', async t => {
  const { members: [member], run, readStatus } = trackedFleet(t)
  const { bot, ctx } = member
  ctx.step = 'gocastle'
  ctx.stepPick = { step: 'gocastle', source: 'fleet-covered-return' }
  ctx.gosite = { surface: { project: ctx.castle, at: bot.entity.position.floored(), retryAt: Date.now() + 60_000 } }
  stepFailed(ctx, 'castle-surface-route')
  assert.deepEqual(await run(0), ['idle'])
  assert.ok(console.log.mock.calls.some(call => call.arguments[0]?.includes('why=castle-surface-route')))
  assert.ok(readStatus(member).includes(surface))
  for (let i = 0; i < 3; i++) assert.deepEqual(await run(10_000), ['idle'])
  assert.equal(bot.chats.filter(line => line === surface).length, 1)

  ctx.stepPick = { step: 'gocastle', source: 'castle-rule' }
  assert.ok(!readStatus(member).includes(surface), 'the old cooldown does not follow a new step owner')
})

test('status distinguishes a quarry that yielded no usable stone from an unavailable route', async t => {
  const { members: [member], run, readStatus } = trackedFleet(t)
  const { ctx } = member
  ctx.step = 'castlefetch'
  t.mock.method(goal, 'decide', async () => ({ action: 'castlefetch', sprint: false, source: 'goal-fsm' }))
  t.mock.method(BEHAVIOURS, 'castlefetch', () => stepFailed(ctx, 'quarry-no-supply'))
  assert.deepEqual(await run(0), ['castlefetch'])
  const report = readStatus(member)
  assert.ok(report.includes(noStone))
  assert.ok(!report.includes(noQuarry))
  member.say('flat 2')
  assert.ok(member.ctx.flat)
  assert.ok(!readStatus(member).includes(noStone), 'the old quarry result does not follow a new order')
})

test('fleet messages stagger and require a nearby owner rather than only a peer or tab-list entry', async t => {
  const { members, run, readStatus } = trackedFleet(t, 3)
  const [first, second, quiet] = members
  const audience = quiet.bot.players[owner].entity
  delete quiet.bot.players[owner].entity
  quiet.bot.players[names[0]] = { username: names[0], entity: { position: quiet.bot.entity.position } }
  for (const member of members) member.ctx.castle.status = 'prep blocked: grass_block at -200 67 901 (protected yard); structure: no connected stance'
  t.mock.method(fetch, 'prepSupply', (_bot, _ctx, report) => { report({ state: 'deferred', reason: 'work-body-busy' }); return null })
  await run(0)
  for (let i = 0; i < 3; i++) await run(10_000)
  assert.ok(first.bot.chats.includes(protectedGround))
  assert.ok(!second.bot.chats.includes(protectedGround))
  await run(3_000)
  assert.ok(second.bot.chats.includes(protectedGround))
  await run(3_000)
  assert.ok(!quiet.bot.chats.includes(protectedGround))
  assert.doesNotMatch(first.bot.chats.join('\n'), /-200|901/)
  quiet.bot.players[owner].entity = { ...audience, position: audience.position.offset(30, 0, 0) }
  await run(1_000)
  assert.ok(!quiet.bot.chats.includes(protectedGround), 'a visible but distant owner does not receive automatic chat')
  quiet.bot.players[owner].entity = audience
  await run(1_000)
  assert.ok(!quiet.bot.chats.includes(protectedGround), 'arriving after the delay still staggers the reply')
  await run(6_000)
  assert.ok(quiet.bot.chats.includes(protectedGround))
  assert.ok(readStatus(quiet).includes(protectedGround))
})

test('a live path obstruction expires on progress and an intentional night wait stays quiet', async t => {
  const { members: [member], run, readStatus } = trackedFleet(t)
  const { bot, ctx } = member
  let action = 'gather'
  t.mock.method(goal, 'decide', async () => ({ action, sprint: false, source: 'goal-fsm' }))
  t.mock.method(BEHAVIOURS, 'gather', () => {})
  t.mock.method(BEHAVIOURS, 'shelter', () => {})
  ctx.step = 'gather'
  ctx.stepStatus = 'running'
  await run(0)
  bot.pathfinder.goal = { x: 8, y: 64, z: 8 }
  member.ticker.setPathStatus('noPath')
  await run(1_000)
  assert.ok(readStatus(member).includes(path))
  bot.entity.position.x += 1
  bot.pathfinder.goal = null
  member.ticker.setPathStatus('none')
  await run(10_000)
  assert.ok(!readStatus(member).includes(path))
  for (let i = 1; i <= 5; i++) {
    ctx.progressMarks = i
    await run(10_000)
  }
  assert.ok(!bot.chats.includes("I haven't made headway on my current job."), 'work progress can happen without moving')

  action = 'shelter'
  ctx.step = 'shelter'
  bot.time.timeOfDay = 15_000
  for (let i = 0; i < 5; i++) await run(10_000)
  assert.ok(!bot.chats.includes(daylight))
  assert.ok(readStatus(member).includes(daylight))
  bot.time.timeOfDay = 6_000
  assert.ok(!readStatus(member).includes(daylight))
})
