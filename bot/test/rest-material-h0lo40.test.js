'use strict'
// h0lo.40: a daytime castle blocked on material never leaves rest alone on the menu.
const { it } = require('node:test')
const assert = require('node:assert/strict')
const goal = require('../src/goal')

function world() {
  const facts = { time: 'day', home: 'built', castle: 'blocked', player: 'none', logs: 'enough', planks: 'enough', food: 'ok', health: 'ok', hostile: 'none', inventory: 'ok' }
  const bot = { entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [{ name: 'oak_log', count: 64, type: 1 }, { name: 'oak_planks', count: 64, type: 2 }] } }
  const ctx = { castle: { site: { x: 0, y: 64, z: 0 }, phase: 'body' }, castleWord: { kind: 'stone' }, home: { site: { x: 0, y: 64, z: 0 }, built: true } }
  return { facts, bot, ctx }
}

it('day, castle missing stone, castlefetch not on the menu: a material leg outranks rest', () => {
  const { facts, bot, ctx } = world()
  const names = goal.menuNames(facts, bot, ctx, 'x')
  assert.ok(!names.includes('castlefetch'))
  assert.equal(names[0], 'explore')
  assert.notEqual(goal.goalFsm(facts, names), 'rest')
})

it('a parked castle keeps the plain rest menu', () => {
  const { facts, bot, ctx } = world()
  ctx.castle.parked = true
  assert.deepEqual(goal.menuNames(facts, bot, ctx, 'x'), ['rest'])
})
