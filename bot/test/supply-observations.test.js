'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const memory = require('../src/memory')
const stockpile = require('../src/behaviours/stockpile')
const supply = require('../src/supply-chests')
const a = { x: 194, y: 64, z: -35 }
const b = { ...a, x: 195 }
const stone = { cobblestone: 311 }
const bot = { entity: { position: new Vec3(200, 64, -35) } }
const nearby = (ctx, seen = [], body = bot) => stockpile.nearbyChestsAll(body, ctx, seen, 64, true)
const wants = name => name === 'cobblestone'

test('latest valid read wins including empty, stale positives stay hints only', () => {
  const now = Date.now()
  const ctx = { chests: [{ ...a, at: now - 100, contents: {} }], peerChestsAt: now,
    peerChests: [{ ...a, at: now, contents: stone }] }
  assert.deepEqual(nearby(ctx)[0].contents, stone)
  assert.equal(supply.sharedHope(ctx, a, wants), 2)
  ctx.chests[0].contents = stone
  ctx.peerChests[0].contents = {}
  assert.deepEqual(nearby(ctx)[0].contents, {})
  assert.equal(supply.sharedHope(ctx, a, wants), 0)
  ctx.peerChests[0].at = now + 60000
  assert.deepEqual(nearby(ctx)[0].contents, stone)
  ctx.chests = [a]
  ctx.peerChests = [{ ...a, at: now - supply.CHEST_STALE_MS - 1, contents: stone }]
  assert.deepEqual(nearby(ctx)[0].contents, stone)
  assert.equal(supply.sharedHope(ctx, a, wants), 1)
})

test('demolition double chest has one exact count across workers, approaches and restarts', async () => {
  const writer = { ...bot, blockAt: p => ({ name: 'chest', position: p,
    getProperties: () => ({ facing: 'north', type: p.x === a.x ? 'left' : 'right' }) }),
  openChest: async () => ({ inventoryStart: 54, close() {},
    containerItems: () => [64, 64, 64, 64, 55].map(count => ({ name: 'cobblestone', count })) }) }
  const old = Date.now() - 500
  const legacy = { chests: [{ ...b, at: old - 1, contents: {} }], peerChestsAt: Date.now(),
    peerChests: [{ ...a, at: old, contents: stone }] }
  const live = nearby(legacy, [], writer)
  assert.equal(live.length, 1)
  assert.equal(supply.sharedHope(legacy, live[0], wants), 2)
  assert.deepEqual(nearby(legacy, [supply.chestKeyOf(a)], writer), [])
  const writerCtx = { chests: [{ ...b, at: old, contents: {} }] }
  await stockpile.withChest(writer, writerCtx, async () => {}, a)
  const ctx = { chests: [{ ...b, at: old, contents: {} }], peerChestsAt: Date.now(),
    peerChests: memory.chestSpotsOf(writerCtx.chests) }
  assert.equal(ctx.peerChests.filter(c => c.contents).length, 1)
  assert.deepEqual(nearby(ctx).map(c => c.contents), [stone])
  assert.equal(nearby(ctx)[0].x, b.x)
  assert.equal(nearby(ctx, [], { entity: { position: a } })[0].x, a.x)
  assert.equal(supply.sharedHope(ctx, b, wants), 2)
  for (const pos of [a, b]) {
    assert.deepEqual(nearby(ctx, [supply.chestKeyOf(pos)]), [])
    assert.deepEqual(nearby({ ...ctx, home: { chest: pos } }), [])
  }
  ctx.chests[0].failAt = old + 10
  assert.equal(nearby(ctx)[0].contents, undefined)
  assert.equal(supply.sharedHope(ctx, a, wants), 0)
  ctx.chests.unshift({ ...a, at: old + 20, contents: {} })
  assert.equal(supply.sharedHope(ctx, b, wants), 2)
})

test('adjacent singles remain separate and untrusted pair coordinates are discarded', () => {
  const ctx = { chests: memory.chestSpotsOf([{ ...a, contents: stone, at: Date.now(), mate: { ...b, y: 65 } }, b]) }
  assert.equal(nearby(ctx).length, 2)
})
