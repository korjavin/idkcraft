'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { planTree, findFloating } = require('../src/behaviours/tree-plan')

function scene() {
  const cells = new Map()
  function put(x, y, z, name = 'oak_log', props = {}) {
    const position = new Vec3(x, y, z)
    cells.set(String(position), { name, position, getProperties: () => props })
    return position
  }
  const bot = {
    entity: { position: new Vec3(0, 65, 0) },
    registry: { blocksByName: { oak_log: { id: 33 }, stripped_oak_log: { id: 99 } } },
    blockAt: p => cells.get(String(p)) || { name: p.y === 64 ? 'grass_block' : 'air', position: p },
    findBlocks({ matching, point, maxDistance, count }) {
      assert.deepEqual(matching, [33])
      assert.ok(count <= 256)
      return [...cells.values()].filter(b => b.name === 'oak_log' && b.position.distanceTo(point) <= maxDistance).map(b => b.position)
    },
  }
  return { put, bot }
}

test('planning from a fork covers the whole trunk but never crosses shared foliage', () => {
  const { put, bot } = scene()
  const logs = [put(1, 65, 1), put(1, 66, 1), put(1, 67, 1), put(2, 68, 2), put(3, 69, 2)]
  put(3, 70, 2, 'oak_leaves')
  put(4, 69, 2, 'oak_leaves')
  for (let y = 65; y <= 69; y++) put(5, y, 2)
  put(5, 70, 2, 'oak_leaves')
  for (const p of logs) {
    const tree = planTree(bot, p)
    assert.deepEqual(tree.logs, [...logs].reverse())
    assert.deepEqual(tree.stump, logs[0])
    assert.equal(tree.name, 'oak_log')
    assert.equal(tree.floating, false)
  }
  assert.equal(findFloating(bot), null)
})

test('detached crown over a short branch and a fence still finds the original planting cell', () => {
  const { put, bot } = scene()
  put(6, 74, 0)
  put(6, 73, 0, 'oak_leaves')
  put(6, 65, 0, 'oak_fence')
  put(7, 74, 0)
  put(7, 75, 0)
  put(7, 76, 0, 'oak_leaves', { persistent: false, distance: 1 })
  const sapling = put(7, 65, 0, 'oak_sapling')
  const tree = findFloating(bot)
  assert.equal(tree.floating, true)
  assert.equal(tree.logs.length, 3)
  assert.deepEqual(tree.stump, sapling)
  assert.equal(findFloating(bot, 5), null)
})

test('high floating crowns and lone leaf-capped logs are eligible even when one is on cooldown', () => {
  const { put, bot } = scene()
  const high = put(4, 90, 0)
  put(4, 91, 0, 'oak_leaves')
  const low = put(2, 68, 0)
  put(2, 69, 0, 'oak_leaves')
  assert.deepEqual(findFloating(bot).logs, [high])
  assert.deepEqual(findFloating(bot, 20, plan => plan.logs[0].equals(high)).logs, [low])
  assert.equal(findFloating(bot, 20, () => true), null)
})

test('a planted stump can identify the bare shaft left above it', () => {
  const { put, bot } = scene()
  put(2, 66, 0)
  put(2, 67, 0)
  assert.equal(findFloating(bot), null)
  const sapling = put(2, 65, 0, 'birch_sapling')
  assert.deepEqual(findFloating(bot).stump, sapling)
})

test('protect ambiguous connected roots, persistent crowns, stripped timber and building contacts', () => {
  const { put, bot } = scene()
  const p = put(0, 65, 0)
  put(0, 66, 0)
  put(0, 67, 0, 'oak_leaves', { persistent: 'true' })
  assert.equal(planTree(bot, p), null)
  put(0, 67, 0, 'oak_leaves')
  for (const name of ['oak_planks', 'glass', 'oak_fence', 'oak_wall_sign']) {
    put(1, 66, 0, name)
    assert.equal(planTree(bot, p), null)
  }
  put(1, 66, 0)
  put(2, 65, 0)
  assert.equal(planTree(bot, p), null)
  assert.equal(planTree(bot, put(4, 66, 0, 'stripped_oak_log')), null)
  put(5, 69, 0, 'oak_leaves')
  assert.equal(planTree(bot, put(5, 68, 0, 'oak_log', { axis: 'x' })), null)
})

test('a 2x2 spruce base remains one tree', () => {
  const { put, bot } = scene()
  for (const x of [1, 2]) for (const z of [1, 2]) {
    put(x, 65, z, 'spruce_log')
    put(x, 66, z, 'spruce_log')
    put(x, 67, z, 'spruce_leaves')
  }
  assert.equal(planTree(bot, new Vec3(1, 65, 1)).logs.length, 8)
})

test('rocky ground uses a clear grass patch within four blocks, never pavement or a roof', () => {
  const { put, bot } = scene()
  const p = put(1, 71, 0)
  put(1, 72, 0, 'oak_leaves')
  put(1, 64, 0, 'stone')
  put(0, 68, 0, 'oak_planks')
  put(1, 65, 1, 'oak_fence')
  const { stump } = planTree(bot, p)
  assert.ok(stump && stump.y === 65 && stump.distanceTo(p.offset(0, -6, 0)) <= 4)
  assert.ok(stump.distanceTo(new Vec3(1, 65, 1)) >= 2)
  assert.ok(stump.x !== 0 || stump.z !== 0)
  put(1, 64, 0, 'cobblestone')
  assert.equal(planTree(bot, p).stump, null)
})

test('prioritize a replantable canopy over pavement, and recognize an existing sapling under a fork', () => {
  const { put, bot } = scene()
  const pavement = put(0, 70, 0)
  put(0, 71, 0, 'oak_leaves')
  put(0, 64, 0, 'cobblestone')
  assert.deepEqual(findFloating(bot).logs, [pavement])
  put(5, 68, 0)
  put(5, 69, 0)
  put(6, 70, 0)
  put(6, 71, 0, 'oak_leaves')
  const existing = put(6, 65, 0, 'oak_sapling')
  assert.deepEqual(findFloating(bot).stump, existing)
})

test('after a restart only a lone suspended branch with multiple direct wild leaves is recoverable', () => {
  const { put, bot } = scene()
  const branch = put(-13, 73, 7, 'oak_log', { axis: 'x' })
  put(-11, 72, 9, 'oak_log', { axis: 'z' })
  assert.equal(findFloating(bot), null)
  const props = { persistent: 'false', distance: '1', waterlogged: 'false' }
  put(-13, 74, 7, 'oak_leaves', props)
  assert.equal(findFloating(bot), null)
  for (const invalid of [{}, { ...props, persistent: true }, { ...props, distance: 2 }, { ...props, waterlogged: true }]) {
    put(-12, 73, 7, 'oak_leaves', invalid)
    assert.equal(findFloating(bot), null)
  }
  put(-12, 73, 7, 'birch_leaves', props)
  assert.equal(findFloating(bot), null)
  put(-12, 73, 7, 'oak_leaves', props)
  assert.deepEqual(findFloating(bot).logs, [branch])
  for (const name of ['oak_log', 'birch_log', 'oak_planks', 'stone']) {
    put(-14, 73, 7, name)
    assert.equal(planTree(bot, branch), null)
  }
  put(-14, 73, 7, 'oak_leaves', props)
  put(-13, 73, 6, 'oak_leaves', props)
  put(-13, 73, 8, 'oak_leaves', props)
  assert.deepEqual(planTree(bot, branch).logs, [branch])
  put(-13, 72, 7, 'grass_block')
  assert.equal(planTree(bot, branch), null)
})
