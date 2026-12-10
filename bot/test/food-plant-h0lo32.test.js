'use strict'

// idkcraft-h0lo.32: dry chests, no prey: food recovery breaks wild leaves
// (apples) and picks mushrooms, then crafts a bowl and mushroom stew.
const { it, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

const craftPath = require.resolve('../src/behaviours/craftany')
const crafts = []
let inv
const fakeCraft = (bot, ctx, name) => { crafts.push(name); inv.push({ name, count: 1 }); return { done: true } }
fakeCraft.planCraft = (bot, ctx, names) => ({ ok: names[0] === 'bowl' || inv.some((i) => i.name === 'bowl') })
fakeCraft.standingTable = () => ({ pos: { x: 1, y: 64, z: 0 } })
require(craftPath)
require.cache[craftPath].exports = fakeCraft
const bring = require('../src/behaviours/bring')
const forage = require('../src/behaviours/forage')
const farm = require('../src/behaviours/farm')
bring.pickChest = () => null
forage.foodTarget = () => null
const fr = require('../src/behaviours/food-recovery')

process.env.BOT_BODY = 'baritone'
const facts = { time: 'day', health: 20 }
let blocks
function mkBot() {
  return {
    health: 20, food: 10, entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => inv },
    registry: { blocksByName: Object.fromEntries(['oak_leaves', 'brown_mushroom', 'red_mushroom'].map((n, i) => [n, { id: i + 1 }])) },
    findBlocks: () => blocks.map((b) => b.position),
    blockAt: (p) => blocks.find((b) => b.position.x === p.x && b.position.y === p.y && b.position.z === p.z) || null,
    dig: async (b) => { blocks = blocks.filter((x) => x !== b); if (b.name.endsWith('mushroom')) inv.push({ name: b.name, count: 1 }) },
  }
}
const blk = (name, x, persistent = false) => ({ name, position: { x, y: 64, z: 1 }, getProperties: () => ({ persistent }) })
const tick = () => new Promise((r) => setImmediate(r))
beforeEach(() => { inv = []; crafts.length = 0; blocks = [] })

it('wild leaves are an apple source; player leaves are not', async () => {
  blocks = [blk('oak_leaves', 1, true)]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), false)
  blocks.push(blk('oak_leaves', 2))
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest' // no prey: hunt falls through to harvest
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(ctx.foodRecovery.harvest.dug, { apple: 1 })
  assert.deepEqual(blocks.map((b) => b.position.x), [1], 'persistent leaf kept')
})

it('mushrooms -> bowl -> stew', async () => {
  blocks = [blk('brown_mushroom', 1), blk('red_mushroom', 2)]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest'
  fr.run(bot, ctx); await tick()
  fr.run(bot, ctx); await tick()
  fr.run(bot, ctx) // both mushrooms in the pack: craft leg
  assert.equal(ctx.foodRecovery.phase, 'bread')
  fr.run(bot, ctx) // bowl
  fr.run(bot, ctx) // stew
  assert.deepEqual(crafts, ['bowl', 'mushroom_stew'])
  assert.equal(ctx.stepStatus, 'done')
})

it('farm.nearestBlock is exported', () => assert.equal(typeof farm.nearestBlock, 'function'))
