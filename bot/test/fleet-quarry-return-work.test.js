'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { setup, names, owner } = require('./fixtures/fleet-castle')
const fleet = require('../src/fleet-castle')
const castle = require('../src/behaviours/castle')
const stockpile = require('../src/behaviours/stockpile')
const { BEHAVIOURS } = require('../src/behaviours')
const loot = require('../src/loot')
const orders = require('../src/llm-orders')
const stall = require('../src/stall-status')
const { terrain } = require('../src/temporary-egress')
const { stepDone, stepFailed } = require('../src/step')

function afterBank(t, receipt = true) {
  t.mock.method(console, 'log', () => {})
  const { client, blocks } = setup(t)
  const { bot, ctx, ticker, say } = client(names[0])
  say('autonomous on')
  delete bot.players[owner]
  ticker.work()
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.entity.onGround = true
  bot.game.minY = -64
  bot.game.height = 384
  bot.health = bot.food = 20
  bot.entities = {}
  bot.inventory.items = () => ['stone_pickaxe', 'stone_sword', 'cobblestone'].map(name => ({ name, count: name === 'cobblestone' ? 48 : 1 }))
  bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  bot.pathfinder.setMovements = () => {}
  bot.pathfinder.stop = function () { this.setGoal(null) }
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p)
    return { ...b, stateId: b.name === 'air' ? 0 : 1 }
  }
  const sealed = ['1,64,0', '-1,64,0', '0,64,1', '0,64,-1']
  for (const cell of sealed) {
    blocks.set(cell, 'bedrock')
    blocks.set(cell.replace(',64,', ',65,'), 'bedrock')
  }
  const site = { x: 0, y: 64, z: 0 }
  const st = { ...fleet.publish(bot, fleet.begin(bot), { site, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  const entrance = { x: 4, y: 64, z: 0, floor: 1, world: terrain.identity(bot) }
  if (receipt) st.quarryEntrance = entrance
  Object.assign(ctx, { castle: st, adoptDone: true, step: 'stockpile' })
  stepDone(ctx)
  t.mock.method(castle, 'menuFact', () => 'clear')
  t.mock.method(BEHAVIOURS, 'castle', () => stepFailed(ctx, 'no-target'))
  const log = new Vec3(6, 66, 0)
  blocks.set('6,66,0', 'oak_log')
  bot.findBlocks = () => [log]
  return { bot, ctx, ticker, say, st, entrance, blocks, openRoute() {
    blocks.delete('1,64,0')
    blocks.delete('1,65,0')
  } }
}

test('ordinary work keeps an owed quarry return ahead of gather after banking', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, ticker, st, entrance, openRoute } = afterBank(t)
  const runBank = t.mock.method(BEHAVIOURS, 'stockpile', () => stepDone(ctx))
  // Dispatch a bank the existing guarded capacity chooser has already admitted.
  ctx.stepStatus = 'running'
  stockpile.startCapacityBank(bot, ctx, 'castlefetch', { kind: 'stone' }, { site: true })
  assert.equal((await ticker.tick()).decision.action, 'stockpile')
  assert.equal(runBank.mock.callCount(), 1)

  const result = await ticker.tick()
  assert.equal(result.decision.source, 'quarry-return-owed')
  assert.equal(result.decision.action, 'idle')
  assert.equal(ctx.step, 'castle')
  assert.equal(bot.pathfinder.goal ?? null, null)
  assert.equal(st.quarryEntrance, entrance)
  assert.equal(stall.status(bot, ctx, Date.now()), 'My quarry exit is blocked.')

  stepFailed(ctx, 'no-target')
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  assert.equal(bot.pathfinder.goal ?? null, null)
  openRoute()
  ctx.stallPreempt = { step: 'gather', until: Date.now() + 60_000 }
  t.mock.timers.tick(31_000)
  // The return search can own several ticks before it issues a waypoint.
  for (let tick = 0; tick < 32 && !bot.pathfinder.goal; tick++) {
    assert.equal((await ticker.tick()).decision.action, 'enclosed')
  }
  assert.equal(ctx.lastGoalKey, 'castle-quarry-walk')
  assert.ok(bot.pathfinder.goal)
  assert.equal(bot.pathfinder.goal.x, 1)
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.equal(st.quarryEntrance, entrance)
})

test('an owed return nothing resumes is retired and work goes on (qxql.127.17)', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { ctx, ticker, st } = afterBank(t)
  ctx.step = 'castle'
  stepFailed(ctx, 'no-target')
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  let source
  for (let i = 0; i < 25; i++) {
    t.mock.timers.tick(2_000)
    source = (await ticker.tick()).decision.source
  }
  assert.equal(st.quarryEntrance, undefined)
  assert.notEqual(source, 'quarry-return-owed')
})

test('ordinary work can still choose gather after an empty castle step without a receipt', async t => {
  const { ctx, ticker } = afterBank(t, false)
  assert.equal((await ticker.tick()).decision.action, 'castle')
  assert.equal(ctx.stepStatus, 'failed:no-target')
  assert.equal((await ticker.tick()).decision.action, 'gather')
})

test('post-fight loot cannot displace a blocked return to a still-valid entrance', async t => {
  const { bot, ctx, ticker, st, entrance, blocks } = afterBank(t)
  ctx.step = 'castle'
  stepFailed(ctx, 'no-target')
  const drop = { id: 21, name: 'item', position: new Vec3(4.5, 65, 3.5) }
  bot.entities[drop.id] = drop
  loot.noteSwing(bot, { id: 20, position: drop.position })
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  assert.equal(bot.pathfinder.goal ?? null, null)
  assert.equal(st.quarryEntrance, entrance)

  blocks.set('4,63,0', 'water')
  assert.equal((await ticker.tick()).decision.action, 'loot')
  assert.equal(ctx.lastGoalKey, 'loot:4,65,3')
  assert.equal(st.quarryEntrance, entrance)
})

test('a late autonomous plan cannot take over an owed return', async t => {
  const { bot, ctx, ticker, st, entrance } = afterBank(t, false)
  const request = { text: 'choose work: a needed log', by: 'self', choose: true }
  const plan = [{ step: 'gather', count: 1 }]
  assert.equal(orders.installPlan(bot, ctx, request, plan), true)
  st.quarryEntrance = entrance
  assert.equal(orders.installPlan(bot, ctx, request, plan), false)
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  assert.equal(ctx.llmOrder, null)
  assert.equal(bot.pathfinder.goal ?? null, null)
})

test('urgent defense and an explicit stop can preempt an owed return', async t => {
  const { bot, ctx, ticker, say, st, entrance } = afterBank(t)
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  bot.heldItem = bot.inventory.items().find(item => item.name === 'stone_sword')
  bot.attack = () => {}
  bot.lookAt = async () => {}
  bot.entities[9] = { id: 9, name: 'zombie', type: 'mob', position: new Vec3(0.7, 64, 0.5), onGround: true, isValid: true }
  assert.equal((await ticker.tick()).decision.action, 'fight')
  assert.equal(st.quarryEntrance, entrance)
  delete bot.entities[9]
  say('stop')
  assert.equal((await ticker.tick()).decision.action, 'idle')
  assert.equal(ctx.paused, true)
  assert.equal(st.quarryEntrance, entrance)
})

test('stationary return searches cannot renew the quarry hold indefinitely (v61d)', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { ctx, ticker, st } = afterBank(t)
  ctx.step = 'castle'
  stepFailed(ctx, 'no-target')
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  // An enclosed route scan can own the intervening ticks without moving.
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(8000)
    await ticker.tick()
  }
  assert.equal(st.quarryEntrance, undefined)
})

test('moving during a resumed quarry return renews its hold', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const { bot, ctx, ticker, st, entrance, blocks } = afterBank(t)
  ctx.step = 'castle'
  stepFailed(ctx, 'no-target')
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  for (const [key, name] of [...blocks]) {
    const [x, y, z] = key.split(',').map(Number)
    if (name === 'bedrock') blocks.set(`${x - 5},${y},${z}`, name)
  }
  bot.entity.position.x -= 5
  t.mock.timers.tick(48000)
  assert.equal((await ticker.tick()).decision.source, 'quarry-return-owed')
  assert.equal(st.quarryEntrance, entrance)
})
