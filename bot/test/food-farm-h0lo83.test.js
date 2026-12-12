'use strict'

// idkcraft-h0lo.83 (prod bot5: 334 farmbuild->foodRecovery pairs <5 s): a hungry
// body with no meal on its built farm. The farm step harvests the ripe cells into
// bread itself, so a ripening cell must not preempt it; off the farm step the same
// crop is still a food source.
const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')

const bring = require('../src/behaviours/bring')
const forage = require('../src/behaviours/forage')
bring.pickChest = () => null
forage.foodTarget = () => null
const fr = require('../src/behaviours/food-recovery')

process.env.BOT_BODY = 'baritone'
const facts = { time: 'day', health: 20 }

function mkBot(blocks) {
  return {
    health: 20, food: 10, entity: { position: new Vec3(0.5, 64, -2.5) }, inventory: { items: () => [] }, entities: {},
    registry: { blocksByName: { wheat: { id: 1 } } },
    findBlocks: () => blocks.map((b) => b.position),
    blockAt: (p) => blocks.find((b) => b.position.x === p.x && b.position.y === p.y && b.position.z === p.z) || null,
  }
}
const wheat = (x) => ({ name: 'wheat', position: { x, y: 64, z: 1 }, getProperties: () => ({ age: 7 }) })

it('the farm step on a built farm keeps its ripe crops: no foodRecovery preempt, no ping-pong', () => {
  const blocks = [wheat(1)]
  const bot = mkBot(blocks)
  const ctx = { work: true, step: 'farmbuild', stepStatus: 'running', farmBuild: { built: true } }
  for (let i = 0; i < 5; i++) {
    blocks.push(wheat(2 + i)) // the field ripens cell after cell
    assert.equal(fr.available(bot, ctx, facts), false, `tick ${i}: farmbuild keeps the step`)
  }
  bot.food = 4
  assert.equal(fr.available(bot, ctx, facts), true, 'an emergency does not wait on the farm step')
  bot.food = 10
  ctx.step = 'castle'
  assert.equal(fr.available(bot, ctx, facts), true, 'off the farm step the ripe crop is a food source')
  ctx.step = 'farmbuild'; ctx.farmBuild.built = false
  assert.equal(fr.available(bot, ctx, facts), true, 'an unbuilt farm has no crop cycle: the crop is a source')
  ctx.farmBuild.built = true; ctx.stepStatus = 'done'
  assert.equal(fr.available(bot, ctx, facts), true, 'a finished farm step harvests nothing: the crop is a source')
  ctx.stepStatus = 'running'; ctx.farmBuild.dryKeys = ['0,63,0']
  assert.equal(fr.available(bot, ctx, facts), true, 'a dry field has no crop cycle: the crop is a source')
})

it('decide across ticks: a hungry body on its running farm stays on farmbuild (no chestSearch/foodRecovery)', async () => {
  const { BaritoneBot } = require('../src/bridge')
  const { FakeTransport } = require('../src/bridge/transport')
  const goal = require('../src/goal')
  const transport = new FakeTransport({ health: 20, food: 10, inventory: [{ slot: 11, name: 'dirt', count: 32 }], entities: [] })
  const registry = { blocksByName: { air: { id: 0 }, chest: { id: 54 }, wheat: { id: 1 } }, entitiesByName: {} }
  const bot = new BaritoneBot(transport, { Vec3, registry, username: 'IdkBody' })
  await bot.start({ pollMs: 0 })
  // the field work itself is farmbuild's own suite; here it is feasible (ripe crops in sight)
  const fbm = require('../src/behaviours/farmbuild')
  const { feasible, woodShort } = fbm
  fbm.feasible = () => true; fbm.woodShort = () => false
  try {
    bot.time = { timeOfDay: 1000, isDay: true }
    const p = bot.entity.position
    const blocks = [{ name: 'wheat', position: new Vec3(Math.floor(p.x) + 2, Math.floor(p.y), Math.floor(p.z)), getProperties: () => ({ age: 7 }) }]
    bot.findBlocks = ({ matching }) => matching.includes(1) ? blocks.map((b) => b.position) : []
    const blockAt = bot.blockAt.bind(bot)
    bot.blockAt = (q) => blocks.find((b) => b.position.x === Math.floor(q.x) && b.position.y === Math.floor(q.y) && b.position.z === Math.floor(q.z)) || blockAt(q)
    const ctx = { home: { built: true, site: { x: 0, y: 64, z: 0 } }, sitebed: { deadDay: 0 }, step: 'farmbuild', stepStatus: 'running', farmBuild: { built: true } }
    for (let i = 0; i < 4; i++) {
      const a = (await goal.decide(bot, ctx)).action
      assert.ok(a !== 'chestSearch' && a !== 'foodRecovery', `tick ${i}: ${a}`)
      ctx.step = a; ctx.stepStatus = 'running'
    }
  } finally { fbm.feasible = feasible; fbm.woodShort = woodShort; await bot.stop() }
})
