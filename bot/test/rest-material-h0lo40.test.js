'use strict'
// h0lo.40: by day, a castle blocked on stone with castlefetch held after a failure
// never leaves rest alone on the menu for longer than MATERIAL_RETRY_MS.
const { it } = require('node:test')
const assert = require('node:assert/strict')
const goal = require('../src/goal')
const castlefetch = require('../src/behaviours/castlefetch')

function world(ago) {
  const facts = { time: 'day', home: 'built', castle: 'blocked', player: 'none', logs: 'enough', planks: 'enough', food: 'ok', health: 'ok', hostile: 'none', inventory: 'ok', pickaxe: 1 }
  const bot = { entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [{ name: 'oak_log', count: 64, type: 1 }, { name: 'oak_planks', count: 64, type: 2 }, { name: 'diamond_pickaxe', count: 1, type: 3 }] } }
  const at = Date.now() - ago
  const ctx = {
    castle: { site: { x: 0, y: 64, z: 0 }, phase: 'body' },
    castleWord: { kind: 'stone' },
    home: { site: { x: 0, y: 64, z: 0 }, built: true },
    stepFail: { castlefetch: { status: 'failed:quarry-no-entrance', text: 'x', kinds: { stone: at }, at } },
  }
  return { facts, bot, ctx }
}

function v2(t) {
  const prev = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prev === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prev })
}

it('day, castle missing stone, castlefetch held: the arbiter picks castlefetch (mine-anywhere), not rest', (t) => {
  v2(t)
  t.mock.method(castlefetch, 'demand', () => ({ kind: 'stone', short: 64 }))
  const { facts, bot, ctx } = world(60000)
  assert.equal(goal.stepWhy('castlefetch', facts, bot, ctx, 'x'), 'castlefetch holds after failure')
  const names = goal.menuNames(facts, bot, ctx, 'x')
  assert.deepEqual(names, ['castlefetch', 'rest'])
  assert.equal(goal.goalFsm(facts, names), 'castlefetch')
  assert.equal(castlefetch.holdFor(bot, ctx, 'stone'), false, 'the leg runs the stone fetch, not the held route')
})

it('v1 keeps the held menu', (t) => {
  t.mock.method(castlefetch, 'demand', () => ({ kind: 'stone', short: 64 }))
  const prev = process.env.BOT_BODY
  delete process.env.BOT_BODY
  t.after(() => { if (prev !== undefined) process.env.BOT_BODY = prev })
  const { facts, bot, ctx } = world(60000)
  assert.deepEqual(goal.menuNames(facts, bot, ctx, 'x'), ['rest'])
})

it('right after the failure (< 30 s) and on a parked castle the menu stays rest', (t) => {
  v2(t)
  t.mock.method(castlefetch, 'demand', () => ({ kind: 'stone', short: 64 }))
  const fresh = world(10000)
  assert.deepEqual(goal.menuNames(fresh.facts, fresh.bot, fresh.ctx, 'x'), ['rest'])
  const parked = world(60000)
  parked.ctx.castle.parked = true
  assert.deepEqual(goal.menuNames(parked.facts, parked.bot, parked.ctx, 'x'), ['rest'])
})

it('a rest while the castle waits on material ends after 30 s so the arbiter re-reads the menu', (t) => {
  v2(t)
  const rest = require('../src/behaviours/rest')
  const bot = { entity: { position: { x: 0, y: 64, z: 0 } }, pathfinder: { goal: null, setGoal() {}, isMoving: () => false }, spawnPoint: { x: 0, y: 64, z: 0 } }
  const ctx = { step: 'rest', stepStatus: 'running', castleWord: { kind: 'stone' }, castle: { parked: true }, home: { site: { x: 0, y: 64, z: 0 } } }
  ctx.castle.parked = false
  ctx.castle.phase = 'complete' // no anchor: rest walks home
  rest(bot, ctx, null, {})
  assert.equal(ctx.stepStatus, 'running')
  ctx.restMaterialAt -= 31000
  rest(bot, ctx, null, {})
  assert.equal(ctx.stepStatus, 'done')
})
