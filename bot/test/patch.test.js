'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createTicker, handleChat } = require('../src/index')
const { survey } = require('../src/behaviours/patch')
const { createJob } = require('../src/demolition')

function fixture(count = 9) {
  const blocks = new Map(), chats = []
  const set = (x, y, z, name = 'air') => blocks.set(String(new Vec3(x, y, z)), name)
  const bot = {
    username: 'IdkBot2', game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0, 64, 0) },
    players: { Owner: { entity: { position: new Vec3(0, 64, 0) } } },
    chat: line => chats.push(line), registry: { blocksByName: {}, itemsByName: {} },
    pathfinder: { setGoal(goal) { this.goal = goal }, isMoving: () => false },
    inventory: { items: () => count ? [{ name: 'dirt', count }] : [{ name: 'stone', count: 32 }], emptySlotCount: () => 34 },
    blockAt(position) {
      const name = blocks.get(String(position)) ?? (position.y >= 64 ? 'air' : 'stone')
      if (name === 'unknown') return null
      return { position, name, boundingBox: ['stone', 'dirt'].includes(name) ? 'block' : 'empty' }
    },
    async equip(item) { this.heldItem = item },
    async placeBlock(ref, face) {
      assert.equal(this.heldItem.name, 'dirt')
      blocks.set(String(ref.position.plus(face)), 'dirt')
      count--
    },
  }
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  const order = msg => handleChat(bot, ticker, 'Owner', msg)
  return { bot, ticker, order, set, chats }
}

test('patch restores a shallow crater bottom up through chat and ticker', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(1, 63, 0); set(1, 62, 0); set(1, 63, 1)
  order('patch 5')
  assert.ok(bot._tickerCtx.patch)
  for (let i = 0; i < 3; i++) assert.equal((await ticker.tick()).decision.action, 'patch')
  assert.match(chats.at(-1), /done: 3 dirt placed, 0 blocks remaining/)
  assert.equal(bot._tickerCtx.patch, null)
})

test('patch leaves a trench, ravine, water, unknown, boundary and deep connections alone', () => {
  for (const kind of ['trench', 'ravine', 'water', 'unknown', 'edge', 'deep']) {
    const { bot, set } = fixture()
    set(1, 63, 0)
    if (kind === 'trench') { set(2, 63, 0); set(3, 63, 0) }
    if (kind === 'edge') set(1, 63, 1)
    if (kind === 'ravine' || kind === 'deep') {
      set(2, 63, 1); set(2, 62, 1); set(2, 61, 1, kind === 'deep' ? 'air' : 'water')
    }
    if (kind === 'water' || kind === 'unknown') set(2, 63, 0, kind)
    assert.deepEqual(survey(bot, createJob(bot, bot.entity.position, kind === 'edge' ? 1 : 5)), [], kind)
  }
})

test('patch reports dirt shortage and stop revokes pending placement', async () => {
  const { bot, ticker, order, set, chats } = fixture(1)
  set(1, 63, 0); set(1, 62, 0)
  order('patch 5')
  await ticker.tick()
  await ticker.tick()
  assert.match(chats.at(-1), /out of dirt: 1 dirt placed, 1 blocks remaining/)
  bot.inventory.items = () => [{ name: 'dirt', count: 1 }]
  bot.equip = async () => order('stop')
  order('patch 5')
  await ticker.tick()
  assert.equal(bot._tickerCtx.patch, null)
  assert.equal(bot.blockAt(new Vec3(1, 63, 0)).name, 'air')
})

test('patch rechecks the rim after equip and skips new water', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(1, 63, 0)
  order('patch 5')
  bot.equip = async item => { bot.heldItem = item; set(2, 63, 0, 'water') }
  await ticker.tick()
  assert.match(chats.at(-1), /site or hand changed/)
  assert.equal(bot.blockAt(new Vec3(1, 63, 0)).name, 'air')
})

test('patch finishes the last row of a three by three crater', async () => {
  const { ticker, order, set, chats } = fixture()
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) set(x, 63, z)
  order('patch 5')
  for (let i = 0; i < 9; i++) await ticker.tick()
  assert.match(chats.at(-1), /done: 9 dirt placed/)
})

test('Mineflayer patch walks cannot bridge trenches and restore scaffolds on stop or arrival', async () => {
  const { Movements } = require('mineflayer-pathfinder')
  for (const stop of [true, false]) {
    const { bot, ticker, order, set } = fixture()
    bot.registry = require('minecraft-data')('1.21.4')
    const dirt = bot.registry.itemsByName.dirt.id
    bot.inventory.items = () => [{ name: 'dirt', count: 9, type: dirt }]
    const mov = bot.pathfinder.movements = new Movements(bot)
    const original = mov.scafoldingBlocks
    assert.equal(mov.countScaffoldingItems(), 9)
    set(4, 63, 0)
    order('patch 5')
    for (let i = 0; i < 2; i++) {
      await ticker.tick()
      assert.ok(bot.pathfinder.goal)
      assert.equal(mov.countScaffoldingItems(), 0)
      assert.equal(mov.getScaffoldingItem(), null)
    }
    if (stop) order('stop')
    else {
      bot.entity.position = new Vec3(3, 64, 0)
      await ticker.tick()
    }
    assert.equal(mov.scafoldingBlocks, original)
    assert.equal(mov.countScaffoldingItems(), 9)
  }
})
