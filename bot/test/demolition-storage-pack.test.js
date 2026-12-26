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
// leh4: the prod leader's pack (26 stacks, not full) when storage failed three times.
const PROD = [['wooden_hoe', 1], ['sand', 18], ['gravel', 23], ['pale_oak_planks', 64], ['pale_oak_planks', 47], ['coal', 60],
  ['wheat', 17], ['oak_sapling', 7], ['cobblestone', 64], ['cobblestone', 34], ['andesite', 1], ['flint_and_steel', 1],
  ['cherry_sapling', 1], ['shears', 1], ['bow', 1], ['oak_planks', 13], ['torch', 9], ['poisonous_potato', 1],
  ['crossbow', 1], ['bread', 4], ['crafting_table', 1], ['diamond_axe', 1], ['stone_sword', 1], ['pale_oak_log', 10],
  ['arrow', 64], ['wheat_seeds', 37]]
const RECIPES = ['oak', 'pale_oak', 'birch', 'cherry'].flatMap(w => [
  { grid: { [w + '_log']: 1 }, result: { name: w + '_planks', count: 4 } },
  { grid: { [w + '_planks']: 4 }, result: { name: 'crafting_table', count: 1 } },
  { grid: { [w + '_planks']: 8 }, result: { name: 'chest', count: 1 } },
])
// Site: x,z in -10..10 from y 79 up; the floor is stone at y 78.
const JOB = { cx: 0, cz: 0, radius: 10, minX: -10, minZ: -10, maxX: 10, maxZ: 10, minY: 79, dimension: 'overworld' }

async function fixture(t, at, ground = () => true, { pack = PACK, y = 79, blocks: extra = {}, refuseMate = false } = {}) {
  const blocks = {}
  for (let x = -20; x <= 20; x++) for (let z = -20; z <= 20; z++) if (ground(x, z)) blocks[`${x},78,${z}`] = 'stone'
  Object.assign(blocks, extra)
  const inventory = pack.map(([name, count], i) => ({ slot: 9 + i, name, count, hasCustomComponents: false }))
  const transport = new FakeTransport({ pos: { x: at[0], y, z: at[1], onGround: true }, inventory, recipes: RECIPES, blocks, containers: {} })
  const Block = require('prismarine-block')(registry)
  const faces = new Map()
  const call = transport.call.bind(transport)
  transport.call = async (method, params) => { // placed tables and chests open like the server's
    if (method === 'place.once') { // and, like the server, no block goes into the player's own 0.6x1.8 box
      const b = transport.state.pos, x = Math.floor(params.x), y = Math.floor(params.y), z = Math.floor(params.z)
      transport.state.refusePlace = Math.abs(b.x - x - 0.5) < 0.8 && Math.abs(b.z - z - 0.5) < 0.8 && b.y + 1.8 > y && b.y < y + 1
    }
    if (method === 'place.once' && refuseMate && faces.size === 1) {
      transport.state.refusePlace = true
      refuseMate = false
    }
    const reply = await call(method, params)
    const k = method === 'place.once' && transport.key(params.x, params.y, params.z)
    const type = { crafting_table: 'minecraft:crafting', chest: 'minecraft:generic_9x3' }[k && transport.state.blocks[k]]
    if (type) transport.state.containers[k] ??= { type, size: type.endsWith('crafting') ? 10 : 27, title: '', slots: [] }
    // FakeTransport places the default north-facing state. Apply the
    // bridge's actual click yaw and only merge compatible side contacts.
    if (type === 'minecraft:generic_9x3') {
      // Let the fake server publish the inventory decrement and default
      // block update before applying the corrected facing.
      await new Promise(resolve => setImmediate(resolve))
      const { x, y, z, yaw } = params
      const facing = ['south', 'east', 'north', 'west'][(Math.round(yaw / (Math.PI / 2)) + 4) % 4]
      const [dx, dz] = { north: [1, 0], east: [0, 1], south: [-1, 0], west: [0, -1] }[facing]
      const update = (x, z, type) => transport.inject('block.update', { x, y, z,
        stateId: Block.fromProperties('chest', { type, facing, waterlogged: false }, 0).stateId })
      update(x, z, 'single')
      faces.set(k, facing)
      for (const n of [-1, 1]) {
        const mate = transport.key(x + n * dx, y, z + n * dz)
        if (params.sneak || faces.get(mate) !== facing) continue
        update(x, z, n === 1 ? 'left' : 'right')
        update(x + n * dx, z + n * dz, n === 1 ? 'right' : 'left')
        const pair = { ...transport.state.containers[mate], type: 'minecraft:generic_9x6', size: 54 }
        transport.state.containers[k] = transport.state.containers[mate] = pair
      }
    }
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
  const walk = async p => { // the caller's walk: arrive on the target cell
    transport.state.pos = { ...transport.state.pos, x: p.x + 0.5, y: p.y, z: p.z + 0.5 }
    await bot.refresh()
  }
  const run = (name, move = async () => false) =>
    unload(bot, {}, JOB, bot.inventory.items().find(i => i.name === name), { active: () => true, move })
  return { bot, transport, placed, run, walk }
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
  assert.equal(transport.state.containers[first[0]].size, 54)
  assert.equal(transport.state.containers[first[0]], transport.state.containers[first[1]])
  for (const k of first) {
    transport.state.containers[k].slots = Array.from({ length: 54 }, (_, slot) => ({ slot, name: 'granite', count: 64 }))
  }
  const result = await run('cobblestone')
  assert.equal(result.deposited, 64, result.reason)
  assert.ok(!first.includes(`${result.position.x},${result.position.y},${result.position.z}`))
  assert.ok(Math.max(Math.abs(result.position.x), Math.abs(result.position.z)) > 10)
})

test('leh4: the prod pack standing off-centre on the ring never picks a cell its own box blocks', async t => {
  // Feet (11, 79, 0) at z .15: the box reaches into (11, 79, -1), the first spot by distance.
  const { placed, run } = await fixture(t, [11.5, 0.15], undefined, { pack: PROD })
  const result = await run('gravel')
  assert.equal(result.deposited, 23, result.reason)
  assert.equal(placed('chest').length >= 1, true)
  assert.ok(!placed('chest').includes('11,79,-1') && !placed('crafting_table').includes('11,79,-1'))
})

test('leh4: the prod pack 15 blocks up on the structure walks to the ring edge and makes its chest', async t => {
  const blocks = {}
  for (let y = 79; y <= 93; y++) blocks[`5,${y},5`] = 'cobblestone'
  const { placed, run, walk } = await fixture(t, [5.5, 5.5], undefined, { pack: PROD, y: 94, blocks })
  const result = await run('gravel', async p => { await walk(p); return true })
  assert.equal(result.deposited, 23, result.reason)
  assert.equal(result.position.y, 79)
  assert.ok(Math.max(Math.abs(result.position.x), Math.abs(result.position.z)) > 10)
  assert.equal(placed('chest').length >= 1, true)
})

test('leh4: a failed field chest logs one reason line', async t => {
  const { bot } = await fixture(t, [11.5, 0.5], undefined, { pack: PROD })
  const lines = []
  t.mock.method(console, 'log', line => lines.push(String(line)))
  const field = require('../src/behaviours/field-storage')
  assert.equal(await field.provisionFieldChest(bot, {}, new Vec3(19, 79, 0), () => bot.inventory.items(), () => true, {}, () => {}), false)
  assert.deepEqual(lines.filter(l => l.startsWith('field chest fail')), ['field chest fail why=not-in-reach at=(19, 79, 0)'])
})

test('a refused second click over granite retries once with the retained plain chest', async t => {
  const { placed, run, transport } = await fixture(t, [11.5, 0.5], x => x <= 10, {
    pack: [['chest', 2], ['gravel', 11]], refuseMate: true,
    blocks: { '13,78,0': 'granite', '13,78,1': 'granite' }
  })
  const result = await run('gravel')
  assert.equal(result.deposited, 11)
  const [first, second, retry] = transport.state.placeLog
  assert.equal(transport.state.placeLog.length, 3)
  assert.deepEqual(retry, second)
  assert.notEqual(first.z, second.z)
  assert.equal(transport.state.containers[placed('chest')[0]].size, 54)
})
