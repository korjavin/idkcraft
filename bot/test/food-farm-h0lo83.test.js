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
  ctx.step = 'castle'
  assert.equal(fr.available(bot, ctx, facts), true, 'off the farm step the ripe crop is a food source')
  ctx.step = 'farmbuild'; ctx.farmBuild.built = false
  assert.equal(fr.available(bot, ctx, facts), true, 'an unbuilt farm has no crop cycle: the crop is a source')
})
