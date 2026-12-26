'use strict'

// idkcraft-y7lp.3: castlefetch draws castle kinds from ANY remembered chest
// whose snapshot holds the kind (nearest in radius), alongside home/site/castle;
// a short or unreachable chest is dry-marked (CHEST_DRY_MS) so a stale
// snapshot never loops, and fetchStockOf counts the snapshots.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fetch = require('../src/behaviours/castlefetch')
const { fetchStockOf, REMEMBERED_RADIUS, REMEMBERED_DRY_MS } = require('../src/cheststock')

const SITE = { x: 100, y: 64, z: 200 }
const bot = {
  username: 'IdkBot',
  entity: { position: { x: SITE.x, y: 64, z: SITE.z } },
  inventory: { items: () => [] },
  spawnPoint: { x: 0, y: 64, z: 0 },
  registry: { blocksByName: { chest: { id: 54 } }, itemsByName: {} },
  findBlocks: () => [],
}
const castle = () => ({ site: { ...SITE }, rot: 0, blueprintVersion: 1, phase: 'body', blocked: {}, parked: false })
const near = { x: SITE.x + 5, y: 64, z: SITE.z, contents: { dirt: 64 }, at: Date.now() }
const stone = { x: SITE.x + 12, y: 64, z: SITE.z, contents: { cobblestone: 40 }, at: Date.now() }
const keyOf = (c) => `${c.x},${c.y},${c.z}`
const at = (p) => p && [p.at.x, p.at.y, p.at.z]

describe('castlefetch any chest (y7lp.3)', () => {
  it('picks the nearest remembered chest whose snapshot holds stone', () => {
    const p = fetch.pickChest(bot, { castle: castle(), chests: [near, stone] }, {}, 'stone')
    assert.deepEqual(at(p), [stone.x, stone.y, stone.z])
  })

  it('live read short -> dry mark, next pick falls through (quarry)', () => {
    const ctx = { castle: castle(), chests: [near, stone] }
    fetch.markChestDry(ctx, 'stone', keyOf(stone)) // chestTick: left > 0 after the live draw
    assert.equal(fetch.pickChest(bot, ctx, {}, 'stone'), null)
  })

  it('unreachable -> all-kinds dry mark, no re-pick on a fresh leg', () => {
    const ctx = { castle: castle(), chests: [stone] }
    fetch.markTimeoutChest(ctx, 'stone', keyOf(stone))
    assert.equal(fetch.pickChest(bot, ctx, {}, 'stone'), null)
    assert.equal(fetch.pickChest(bot, ctx, {}, 'stone'), null)
  })

  it('a stale snapshot without the kind expires: a restocked chest is picked again (review 01 core-2)', () => {
    const old = { ...near, at: Date.now() - fetch.CHEST_DRY_MS - 1 }
    const p = fetch.pickChest(bot, { castle: castle(), chests: [old] }, {}, 'stone')
    assert.deepEqual(at(p), [old.x, old.y, old.z])
    assert.equal(fetch.pickChest(bot, { castle: castle(), chests: [near] }, {}, 'stone'), null)
  })

  it('a closer stocked chest beats the site chest, which stays available next', () => {
    const site = { x: SITE.x + 20, y: 64, z: SITE.z }
    const ctx = { castle: { ...castle(), siteChest: site }, chests: [stone] }
    const leg = {}
    assert.deepEqual(at(fetch.pickChest(bot, ctx, leg, 'stone')), [stone.x, stone.y, stone.z])
    assert.deepEqual(at(fetch.pickChest(bot, ctx, leg, 'stone')), [site.x, site.y, site.z])
  })

  it('fetchStockOf counts remembered snapshots, not the site chest twice', () => {
    const site = { x: 1, y: 2, z: 3 }
    const ctx = { castle: { siteChest: site }, chestLast: { site: { contents: { cobblestone: 5 } } }, chests: [{ ...site, contents: { cobblestone: 5 } }, stone] }
    assert.equal(fetchStockOf(ctx, ['cobblestone'], bot, 'stone'), 45)
  })

  it('coverage equals what pickChest picks: far or dry -> 0 and no pick (quarry); near fresh -> both', () => {
    const far = { x: SITE.x + 1500, y: 64, z: SITE.z, contents: { cobblestone: 64 }, at: Date.now() }
    const cases = [
      [{ castle: castle(), chests: [far] }, false],
      [{ castle: castle(), chests: [stone], castleChestDry: { [`stone@${keyOf(stone)}`]: Date.now() } }, false],
      [{ castle: castle(), chests: [stone] }, true],
    ]
    for (const [ctx, ok] of cases) {
      assert.equal(fetchStockOf(ctx, ['cobblestone'], bot, 'stone') > 0, ok)
      assert.equal(!!fetch.pickChest(bot, ctx, {}, 'stone'), ok)
    }
    assert.equal(REMEMBERED_RADIUS, require('../src/behaviours/stockpile').NEARBY_CHEST_RADIUS)
    assert.equal(REMEMBERED_DRY_MS, fetch.CHEST_DRY_MS)
    assert.equal(fetchStockOf({ castle: castle(), chests: [stone] }, ['cobblestone']), 0, 'no body: no claim')
  })
})

it('a confirmed distant stripe supply comes before mining but blind long trips wait', () => {
  const unknown = { x: SITE.x + 450, y: 64, z: SITE.z }
  const bank = { ...unknown, x: SITE.x + 460, contents: { cobblestone: 64 }, at: Date.now() }
  const ctx = { chests: [unknown, bank] }
  const leg = { nearOnly: true }
  assert.equal(fetch.pickChest(bot, ctx, leg, 'white_stripe')?.k, keyOf(bank))
  assert.equal(fetch.pickChest(bot, ctx, leg, 'white_stripe'), null)
})

it('a solid cover blocks both lids of a double, but not a barrel or independent neighbor', t => {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  const registry = require('minecraft-data')('26.1.2')
  const Block = require('prismarine-block')('26.1.2')
  const containers = [208, 207, 206, 205].map(x => ({ x, y: 64, z: -37, at: Date.now(), contents: { white_wool: 6 } }))
  const lids = new Map([[207, 'cobblestone'], [206, 'dirt'], [205, 'stone']])
  const worker = { ...bot, entity: { position: { x: 209, y: 64, z: -37 } }, blockAt(p) {
    if (p.y === 65) return Block.fromStateId(registry.blocksByName[lids.get(p.x) || 'air'].defaultState, 0)
    const type = p.x === 208 ? 'right' : p.x === 207 ? 'left' : 'single'
    return { boundingBox: 'block', name: p.x === 205 ? 'barrel' : 'chest', getProperties: () => ({ type, facing: 'north' }) }
  } }
  const pick = () => fetch.pickChest(worker, { chests: containers }, {}, 'white_stripe')?.at.x
  assert.equal(pick(), 205)
  const prep = () => fetch.pickChest(worker, { chests: containers }, { prepSupply: true, stockRoute: true }, 'white_stripe')?.at.x
  assert.equal(prep(), 205)
  lids.delete(206)
  assert.equal(pick(), 206)
  assert.equal(prep(), 206)
  lids.set(207, 'glass')
  assert.equal(pick(), 208)
  lids.set(207, 'oak_slab')
  assert.equal(pick(), 208)
})

it('a refused stripe chest is not reopened for its stone fallback', async t => {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  const openChest = t.mock.fn(async () => { throw Error('cannot open') })
  const worker = { ...bot, blockAt: () => ({ name: 'chest' }), openChest }
  const result = await fetch.drawChest(worker, {}, { kind: 'white_stripe' }, stone, 16)
  assert.equal(result.why, 'chest-unavailable')
  assert.equal(openChest.mock.callCount(), 1)
})
