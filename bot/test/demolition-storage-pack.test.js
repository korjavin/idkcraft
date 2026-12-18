'use strict'
// idkcraft-fyak: prod 2026-12-18, a full V2 pack with 100+ planks and a
// carried crafting table ended need-chest-or-wood. The real Baritone-body
// adapter over FakeTransport, the exact pack, a stone floor around the site.
const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { BaritoneBot } = require('../src/bridge/index')
const { FakeTransport } = require('../src/bridge/transport')
const { unload } = require('../src/demolition-storage')
const registry = require('minecraft-data')('26.1.2')

const PACK = [['pale_oak_planks', 64], ['pale_oak_planks', 39], ['pale_oak_log', 9], ['bread', 5], ['coal', 60],
  ['oak_log', 7], ['oak_sapling', 7], ['sand', 15], ['cherry_planks', 15], ['birch_planks', 43],
  ['flint_and_steel', 1], ['oak_planks', 37], ['cobblestone', 64], ['cobblestone', 47], ['granite', 3],
  ['oak_stairs', 1], ['shears', 1], ['bow', 1], ['rotten_flesh', 64], ['torch', 9], ['oak_fence', 2],
  ['arrow', 64], ['arrow', 1], ['string', 11], ['crossbow', 1], ['spider_eye', 5], ['pale_oak_stairs', 6],
  ['crafting_table', 1], ['stone_sword', 1], ['stick', 2], ['wheat_seeds', 3], ['wheat', 1], ['wooden_hoe', 1],
  ['diamond_axe', 1], ['dirt', 64], ['dirt', 64]] // 36/36: the strip's pack is full
const RECIPES = ['oak', 'pale_oak', 'birch', 'cherry'].flatMap(w => [
  { grid: { [w + '_log']: 1 }, result: { name: w + '_planks', count: 4 } },
  { grid: { [w + '_planks']: 4 }, result: { name: 'crafting_table', count: 1 } },
  { grid: { [w + '_planks']: 8 }, result: { name: 'chest', count: 1 } },
])
// Site: x,z in -10..10 from y 79 up; the floor is stone at y 78.
const JOB = { cx: 0, cz: 0, radius: 10, minX: -10, minZ: -10, maxX: 10, maxZ: 10, minY: 79, dimension: 'overworld' }

async function fixture(t, at, ground = () => true) {
  const blocks = {}
  for (let x = -20; x <= 20; x++) for (let z = -20; z <= 20; z++) if (ground(x, z)) blocks[`${x},78,${z}`] = 'stone'
  const inventory = PACK.map(([name, count], i) => ({ slot: 9 + i, name, count, hasCustomComponents: false }))
  const transport = new FakeTransport({ pos: { x: at[0], y: 79, z: at[1], onGround: true }, inventory, recipes: RECIPES, blocks, containers: {} })
  const call = transport.call.bind(transport)
  transport.call = async (method, params) => { // placed tables and chests open like the server's
    const reply = await call(method, params)
    const k = method === 'place.once' && transport.key(params.x, params.y, params.z)
    const type = { crafting_table: 'minecraft:crafting', chest: 'minecraft:generic_9x3' }[k && transport.state.blocks[k]]
    if (type) transport.state.containers[k] ??= { type, size: type.endsWith('crafting') ? 10 : 27, title: '', slots: [] }
    return reply
  }
  const bot = new BaritoneBot(transport, { Vec3, registry, username: 'IdkBody' })
  t.after(() => bot.stop())
  await bot.start({ pollMs: 0 })
  for (let i = 0; i < 50 && (bot._chunks.queue.length || bot._chunks.inflight || !bot.blockAt(new Vec3(-20, 78, -20))); i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
    await bot.refresh()
  }
  const placed = name => Object.entries(transport.state.blocks).filter(([, n]) => n === name).map(([k]) => k)
  const run = name => unload(bot, {}, JOB, bot.inventory.items().find(i => i.name === name), { active: () => true, move: async () => false })
  return { bot, transport, placed, run }
}

test('fyak: the prod pack with one ring cell in reach still makes its chest (the table goes elsewhere)', async t => {
  const { placed, run } = await fixture(t, [9.5, 0.5], (x, z) => x <= 10 || (x === 11 && z === 0))
  const result = await run('rotten_flesh')
  assert.equal(result.deposited, 64, result.reason)
  assert.deepEqual(placed('chest'), ['11,79,0'])
  assert.equal(placed('crafting_table').length, 1)
})

test('fyak: open ground gives a double chest; once it is full the next stack gets a new chest', async t => {
  const { placed, run, transport } = await fixture(t, [11.5, 0.5])
  assert.equal((await run('rotten_flesh')).deposited, 64)
  const first = placed('chest')
  assert.equal(first.length, 2)
  for (const k of first) {
    transport.state.containers[k].slots = Array.from({ length: 27 }, (_, slot) => ({ slot, name: 'granite', count: 64 }))
  }
  const result = await run('cobblestone')
  assert.equal(result.deposited, 64, result.reason)
  assert.ok(!first.includes(`${result.position.x},${result.position.y},${result.position.z}`))
  assert.ok(Math.max(Math.abs(result.position.x), Math.abs(result.position.z)) > 10)
})
