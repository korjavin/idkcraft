'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const trees = require('../src/behaviours/tidy-trees')

const area = { minX: -2, maxX: 2, minY: 68, maxY: 75, minZ: 19, maxZ: 23 }
const log = new Vec3(1, 70, 23)
const leaf = log.offset(-1, 0, 0)
const wild = distance => ({ persistent: false, distance })
function world() {
  const cells = new Map()
  const put = (p, name, props) => cells.set(String(p), name && { name, position: p, getProperties: () => props })
  const bot = {
    entity: { position: new Vec3(10, 65, 20) },
    blockAt: p => cells.has(String(p)) ? cells.get(String(p)) : { name: 'air', position: p },
  }
  put(log, 'oak_log', { axis: 'y' })
  put(leaf, 'oak_leaves', wild(1))
  const ctx = {}
  return { bot, ctx, put, survey: () => trees.survey(bot, ctx, area), safe: p => trees.safe(bot, ctx, p, area) }
}

test('srd9: the one-leaf oak is identifiable but an unsupported bare log is not', () => {
  const { put, survey, safe } = world()
  const bare = new Vec3(0, 72, 21)
  put(bare, 'oak_log', { axis: 'x' })
  assert.deepEqual(survey(), [log])
  assert.equal(safe(log), true)
  assert.equal(safe(bare), false)
  assert.equal(safe(leaf), false)
  put(leaf, 'air')
  assert.equal(safe(log), false)
})

test('the witness is cut last and a changed leaf distance is checked again', () => {
  const { put, survey, safe } = world()
  const bottom = log.offset(0, -1, 0)
  const top = log.offset(0, 1, 0)
  put(bottom, 'oak_log')
  put(top, 'oak_log')
  put(leaf.offset(0, 1, 0), 'oak_leaves', wild(1))
  const order = survey()
  assert.equal(order[0].equals(bottom), true)
  assert.equal(order.length, 3)
  put(top, 'air')
  put(leaf.offset(0, 1, 0), 'oak_leaves', wild(2))
  assert.equal(safe(bottom), true)
  put(bottom, 'air')
  assert.equal(safe(log), true)
  put(log, 'air')
  assert.deepEqual(survey(), [])
  put(leaf, 'oak_leaves', wild(7))
  put(leaf.offset(0, 1, 0), 'oak_leaves', wild(7))
  assert.equal(survey().length, 2)
  assert.equal(safe(leaf), true)
})

for (const [label, change] of [
  ['grounded tree', ({ put }) => put(log.offset(0, -1, 0), 'grass_block')],
  ['grounded trunk past the scan boundary', ({ put }) => {
    for (let dy = -1; dy >= -3; dy--) put(log.offset(0, dy, 0), 'oak_log')
    put(log.offset(0, -4, 0), 'dirt')
  }],
  ['diagonal construction', ({ put }) => put(log.offset(1, 1, 1), 'oak_planks')],
  ['wall sign on the leaf side', ({ put }) => put(leaf.offset(-1, 0, 0), 'oak_wall_sign')],
  ['unsupported horizontal beam', ({ put }) => put(log.offset(1, 0, 0), 'oak_log', { axis: 'x' })],
  ['missing neighbor beyond the boundary', ({ put }) => put(log.offset(0, 0, 1), null)],
  ['unknown leaf state', ({ put }) => put(leaf, 'oak_leaves')],
  ['persistent foliage', ({ put }) => put(leaf, 'oak_leaves', { persistent: 'true', distance: 1 })],
  ['wrong species', ({ put }) => put(leaf, 'birch_leaves', wild(1))],
  ['indirect evidence', ({ put }) => put(leaf, 'oak_leaves', wild(3))],
  ['waterlogged foliage', ({ put }) => put(leaf, 'oak_leaves', { ...wild(1), waterlogged: true })],
  ['bot placement', ({ ctx }) => { ctx.placedByBot = new Set(['1,70,23']) }],
  ['planned castle', ({ ctx }) => { ctx.castle = { site: log, rot: 0, blueprintVersion: 3 } }],
  ['unreadable block', ({ bot }) => { bot.blockAt = () => { throw new Error('unloaded') } }],
]) test('survey and live recheck reject ' + label, () => {
  const w = world()
  assert.deepEqual(w.survey(), [log])
  change(w)
  assert.deepEqual(w.survey(), [])
  assert.equal(w.safe(log), false)
})

test('numeric bridge search deduplicates results and never expands the order', () => {
  const { bot, survey, safe } = world()
  bot.registry = { blocksByName: { oak_log: { id: 1 }, oak_leaves: { id: 2 }, stripped_oak_log: { id: 3 } } }
  bot.findBlocks = ({ matching }) => {
    assert.deepEqual(matching, [1, 2])
    return [leaf, log, log, log.offset(40, 0, 0)]
  }
  assert.deepEqual(survey(), [log])
  assert.equal(safe(log.offset(40, 0, 0)), false)
})

test('a player or the bot standing on the log prevents the cut', () => {
  const { bot, safe } = world()
  const position = log.offset(0.5, 1, 0.5)
  bot.players = { visitor: { entity: { position } } }
  assert.equal(safe(log), false)
  bot.players = {}
  bot.entity.position = position
  assert.equal(safe(log), false)
})

test('a dense connected canopy is bounded and never classified as small leftovers', () => {
  const { bot } = world()
  let reads = 0
  bot.blockAt = position => {
    reads++
    return { position, name: 'oak_leaves', getProperties: () => wild(7) }
  }
  assert.deepEqual(trees.survey(bot, {}, area), [])
  assert.ok(reads < 10000, String(reads))
})
