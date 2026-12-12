'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const goal = require('../src/goal')

process.env.BOT_BODY = 'baritone'
const bot = { inventory: { items: () => [] } }
const facts = {
  time: 'day', player: 'none', health: 20, home: 'built', beds: 'both', castle: 'done',
  logs: 0, planks: 4, maxPlanks: 4, table: 1, chest: 'no', surplus: 'no', haul: 'none',
}
const chest = { x: 1, y: 1, z: 1, at: Date.now(), contents: { birch_log: 9, oak_planks: 16 } }

test('after banking in a shared chest the next pick explores instead of withdrawing the deposit', async () => {
  const ctx = { home: { built: true }, chests: [chest] }
  const menu = ['gather', 'stockpile', 'explore', 'rest'].filter(name => goal.MENU[name].feasible(facts, bot, ctx))
  assert.deepEqual(menu, ['explore', 'rest'])
  const brain = { workChoice: () => assert.fail('only one productive choice') }
  const extra = { workBoundary: '1:stockpile:done' }
  assert.equal((await goal.chooseStep(brain, facts, menu, ctx.home, extra, ctx)).step, 'explore')
})

test('shared stock expires, counts each chest once and leaves concrete wood needs eligible', () => {
  const canGather = goal.MENU.gather.feasible
  const ctx = { home: { built: true }, peerChests: [chest] }
  assert.equal(canGather(facts, bot, ctx), false)
  assert.equal(canGather({ ...facts, beds: 'one' }, bot, ctx), true)
  assert.equal(canGather(facts, bot, { ...ctx, peerChests: [{ ...chest, at: Date.now() - 31 * 60000 }] }), true)
  const less = { ...chest, contents: { oak_planks: 51 } }
  ctx.home.chest = less
  ctx.chestLast = { home: less }
  ctx.chests = [less]
  assert.equal(canGather(facts, bot, ctx), true)
})
