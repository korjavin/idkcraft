'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const blueprint = require('../src/castle')
const stockpile = require('../src/behaviours/stockpile')
const { setup, names, key } = require('./fixtures/fleet-castle')

for (const adopted of [false, true]) {
  test((adopted ? 'parked adoption' : 'completed castle') + ' binds its live storeroom without a deposit and rechecks after restart', async t => {
    const { client, blocks } = setup(t)
    const a = client(names[0])
    a.bot.inventory.items = () => []
    const site = { x: -40, y: 64, z: 7 }
    const rot = adopted ? 3 : 1
    const blueprintVersion = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, adopted ? 50 : 0)
    const cell = blueprint.absPlan(site, rot, blueprintVersion).cells.find(c => c.kind === 'chest')
    const pos = new Vec3(cell.x, cell.y, cell.z)
    blocks.set(key(pos), 'chest')
    a.ctx.chests = [pos]
    a.ticker.setCastle({ site, rot, blueprintVersion, phase: 'complete', adopted, parked: adopted, blocked: {} })
    a.ticker.selectResidence()
    assert.deepEqual(a.ctx.home.chest, pos)
    a.ctx.chestFull = true
    a.ticker.selectResidence()
    assert.equal(a.ctx.chestFull, true, 'unchanged chest keeps its full hold')

    const b = client(names[0])
    b.bot.unloaded = true
    b.restore()
    b.ticker.selectResidence()
    assert.ok(!b.ctx.home.chest)
    b.bot.unloaded = false
    b.ticker.selectResidence()
    assert.deepEqual(b.ctx.home.chest, pos)
    b.bot.entity.position = pos.offset(1, 0, 0)
    let wool = 3
    b.bot.openChest = async block => {
      assert.deepEqual(block.position, pos)
      return {
        containerItems: () => [{ name: 'white_wool', count: wool }],
        withdraw: async (_, __, n) => { wool -= n },
        close() {},
      }
    }
    const result = await stockpile.withdrawAnyFromChest(b.bot, b.ctx, ['white_wool'], 3)
    assert.equal(result.got, 3)
    assert.equal(wool, 0)
    b.bot.unloaded = true
    b.ticker.selectResidence()
    assert.deepEqual(b.ctx.home.chest, pos, 'unknown does not mean mined')
    b.bot.unloaded = false
    blocks.delete(key(pos))
    b.ticker.selectResidence()
    assert.ok(!b.ctx.home.chest)
    assert.deepEqual(b.bot.placed, [])
  })
}
