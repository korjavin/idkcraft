'use strict'

// idkcraft-h0lo.32: dry chests, no prey: food recovery breaks wild leaves
// (apples) and picks mushrooms, walks onto the drops, then crafts a bowl and mushroom stew.
const { it, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')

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
const loot = require('../src/loot')
bring.pickChest = () => null
forage.foodTarget = () => null
const fr = require('../src/behaviours/food-recovery')

process.env.BOT_BODY = 'baritone'
const facts = { time: 'day', health: 20 }
let blocks
let nextId
// The dig leaves an item entity on the ground; nothing enters the pack until
// the body stands on it (vanilla pickup ~1 block), as in the game.
function mkBot() {
  const bot = {
    health: 20, food: 10, entity: { position: new Vec3(0.5, 64, -2.5) }, inventory: { items: () => inv }, entities: {},
    registry: { blocksByName: Object.fromEntries(['oak_leaves', 'brown_mushroom', 'red_mushroom'].map((n, i) => [n, { id: i + 1 }])) },
    findBlocks: () => blocks.map((b) => b.position),
    blockAt: (p) => blocks.find((b) => b.position.x === p.x && b.position.y === p.y && b.position.z === p.z) || null,
    dig: async (b) => {
      blocks = blocks.filter((x) => x !== b)
      if (b.name.endsWith('mushroom')) { const id = nextId++; bot.entities[id] = { id, name: 'item', drop: b.name, position: new Vec3(b.position.x + 0.5, 64, b.position.z + 0.5) } }
    },
    pathfinder: {
      setGoal: (g) => {
        if (!g) return
        // a GoalNear walk stops in dig reach, out of pickup range; only a walk onto the cell picks up
        const near = g.constructor.name !== 'GoalBlock'
        bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5 - (near ? 3 : 0))
        for (const e of Object.values(bot.entities)) {
          if (e.position.distanceTo(bot.entity.position) <= 1.2) { inv.push({ name: e.drop, count: 1 }); delete bot.entities[e.id] }
        }
      },
    },
  }
  return bot
}
const blk = (name, x, persistent = false) => ({ name, position: { x, y: 64, z: 1 }, getProperties: () => ({ persistent }) })
const tick = () => new Promise((r) => setImmediate(r))
beforeEach(() => { inv = []; crafts.length = 0; blocks = []; nextId = 100 })

it('wild leaves are an apple source; player leaves are not', async () => {
  blocks = [blk('oak_leaves', 1, true)]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), false)
  blocks.push(blk('oak_leaves', 2))
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest' // no prey: hunt falls through to harvest
  bot.entity.position = new Vec3(2.5, 64, -1.5) // within dig reach
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(ctx.foodRecovery.harvest.dug, { oak_leaves: 1 })
  assert.ok(ctx.loot, 'the dig hands its drop to the loot walk')
  assert.deepEqual(blocks.map((b) => b.position.x), [1], 'persistent leaf kept')
})

it('mushrooms are picked up by walking onto the drop, then bowl -> stew', async () => {
  blocks = [blk('brown_mushroom', 1), blk('red_mushroom', 4)]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  // bridge/chunks.js exposes the solid floor under the mushroom drops.
  const blockAt = bot.blockAt
  bot.blockAt = p => p.y === 63 ? { name: 'dirt', boundingBox: 'block' } : blockAt(p)
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest'
  // the index loop: loot first, else the step
  for (let i = 0; i < 20 && ctx.stepStatus !== 'done'; i++) {
    if (!loot.tick(bot, ctx, false)) fr.run(bot, ctx)
    await tick()
  }
  assert.deepEqual(crafts, ['bowl', 'mushroom_stew'])
  assert.equal(ctx.stepStatus, 'done')
  assert.deepEqual(ctx.foodRecovery.harvest.dug, { brown_mushroom: 1, red_mushroom: 1 }, 'cap per mushroom kind')
})

it('h0lo.59: an unreachable leaf is blacklisted; leaves above ground reach are no source', () => {
  blocks = [blk('oak_leaves', 4), { ...blk('oak_leaves', 3), position: { x: 3, y: 70, z: 1 } }]
  const bot = mkBot(); const ctx = { work: true, step: 'foodRecovery' }
  bot.pathfinder.setGoal = () => {} // never arrives
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  ctx.foodRecovery.phase = 'harvest'
  for (let i = 0; i < 45 && ctx.foodRecovery.valid; i++) fr.run(bot, ctx)
  assert.ok(ctx.foodUnreachable['4,64,1'] > Date.now(), 'walk timeout marks the cell')
  ctx.foodRecoveryRetryAt = 0
  assert.equal(fr.available(bot, ctx, facts), false, 'the high leaf (y+6) and the marked leaf are no source')
})

it('h0lo.59: a ripe crop goes before chests; another ripe cell does not lift the cooldown', () => {
  const crop = (x) => ({ name: 'wheat', position: { x, y: 64, z: 1 }, getProperties: () => ({ age: 7 }) })
  blocks = [crop(2)]
  const bot = mkBot(); bot.registry.blocksByName.wheat = { id: 9 }
  const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'harvest')
  ctx.foodRecoveryRetryAt = Date.now() + 60000; ctx.foodRecoverySig = ['crop']
  blocks = [crop(3)]
  assert.equal(fr.available(bot, ctx, facts), false)
})

it('h0lo.59: a crop dug by food recovery is replanted on its farmland', async () => {
  const soil = { name: 'farmland', position: { x: 2, y: 63, z: 1 } }
  blocks = [{ name: 'wheat', position: { x: 2, y: 64, z: 1 }, getProperties: () => ({ age: 7 }) }, soil]
  const bot = mkBot(); bot.registry.blocksByName.wheat = { id: 9 }
  bot.findBlocks = () => blocks.filter((b) => b.name === 'wheat').map((b) => b.position)
  const planted = []
  bot.equip = async () => {}
  bot.activateBlock = async (b) => { planted.push(b) }
  const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx)
  bot.entity.position = new Vec3(2.5, 64, -1.5)
  fr.run(bot, ctx)
  await tick()
  inv.push({ name: 'wheat_seeds', count: 1 }) // the loot walk picked the drop up
  fr.run(bot, ctx)
  await tick()
  assert.deepEqual(planted, [soil])
})

it('h0lo.90: full health with food to spare does not start a hungry run', () => {
  blocks = [blk('oak_leaves', 2)]
  const bot = mkBot(); bot.food = 16
  assert.equal(fr.available(bot, { work: true }, facts), false)
  bot.food = 13
  assert.equal(fr.available(bot, { work: true }, facts), true)
})

it('h0lo.90: crop and plant alternating do not lift the cooldown after both struck', () => {
  const crop = { name: 'wheat', position: { x: 2, y: 64, z: 1 }, getProperties: () => ({ age: 7 }) }
  blocks = [crop]
  const bot = mkBot(); bot.registry.blocksByName.wheat = { id: 9 }
  const ctx = { work: true, step: 'foodRecovery' }
  assert.equal(fr.available(bot, ctx, facts), true)
  fr.run(bot, ctx); fr.invalidate(ctx) // struck with sig [crop]
  blocks = [blk('oak_leaves', 3)]
  assert.equal(fr.available(bot, ctx, facts), true, 'a new kind lifts once')
  fr.run(bot, ctx); fr.invalidate(ctx) // struck with plant
  blocks = [crop]
  assert.equal(fr.available(bot, ctx, facts), false, 'crop again is no new source')
  blocks = [blk('oak_leaves', 3)]
  assert.equal(fr.available(bot, ctx, facts), false, 'plant again is no new source')
})

it('farm.nearestBlock is exported',() => assert.equal(typeof farm.nearestBlock, 'function'))
