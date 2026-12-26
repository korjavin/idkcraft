'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { Movements } = require('mineflayer-pathfinder')
const { BaritoneBot } = require('../src/bridge')
const { FakeTransport } = require('../src/bridge/transport')
const { createTicker, handleChat } = require('../src/index')

async function fixture(t, blocks, containers = {}) {
  const env = { BOT_BODY: 'baritone', BOT_PEER_USERNAME: 'Retired', BOT_SWARM_I: '-1', BOT_SWARM_N: '4', OWNER_USERNAME: 'Owner' }
  for (const [k, v] of Object.entries(env)) {
    const old = process.env[k]
    t.after(() => { if (old == null) delete process.env[k]; else process.env[k] = old })
    process.env[k] = v
  }
  const owner = { id: 7, name: 'Owner', uuid: '11111111-1111-1111-1111-111111111111', type: 'player', kind: 'player', pos: { x: 8, y: 64, z: 8 } }
  const transport = new FakeTransport({
    pos: { x: 10, y: 64, z: 8, onGround: true }, entities: [owner], roster: [owner],
    blocks, containers, inventory: [{ slot: 36, name: 'dirt', count: 5 }],
  })
  const bot = new BaritoneBot(transport, { Vec3, registry: require('minecraft-data')('26.1.2'), username: 'Body' })
  t.after(() => bot.stop())
  await bot.start({ pollMs: 0 })
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  ticker.setMovements(new Movements(bot))
  const order = msg => handleChat(bot, ticker, 'Owner', 'Body: ' + msg)
  return { bot, ticker, order, ctx: bot._tickerCtx, state: transport.state }
}

test('bot2 evacuates a loaded chest, digs inside the square and banks its pickup without helpers', async t => {
  const chest = slots => ({ type: 'minecraft:generic_9x3', size: 27, title: 'Chest', slots })
  const { bot, ticker, ctx, order, state } = await fixture(t,
    { '11,64,8': 'chest', '11,63,8': 'stone', '13,64,8': 'chest' },
    { '11,64,8': chest([{ slot: 0, name: 'diamond', count: 3 }]), '13,64,8': chest([]) })
  order('demolish 4')
  assert.ok(ctx.demolish && !ctx.demolish.team)
  for (let i = 0; i < 10 && !state.digLog?.length && ctx.demolish; i++) await ticker.tick()
  assert.deepEqual(state.digLog?.map(({ x, y, z }) => [x, y, z]), [[11, 64, 8]], state.chatLog.join('; '))
  assert.equal(state.containers['13,64,8'].slots[0].name, 'diamond')
  state.entities.push({ id: 8, type: 'item', item: 'chest', pos: { x: 11.5, y: 64, z: 8.5 } })
  await bot.refresh()
  await ticker.tick()
  assert.equal(ctx.demolish.goal.x, 11)
  assert.equal(ctx.demolish.goal.z, 8)
  state.entities.pop()
  state.inventory.push({ slot: 10, name: 'chest', count: 1 })
  await bot.refresh()
  ctx.demolish.settle = 0
  for (let i = 0; i < 8 && ctx.demolish; i++) await ticker.tick()
  assert.match(state.chatLog.join(' '), /demolition done: 1 removed, 4 deposited/)
})

test('bot2 walks without edits and stop revokes its goal', async t => {
  const { bot, ticker, ctx, order } = await fixture(t, { '4,64,8': 'dirt' })
  order('demolish 4')
  for (let i = 0; i < 3; i++) await ticker.tick()
  assert.ok(ctx.demolish.goal)
  assert.equal(bot._settings.allowBreak, 'false')
  assert.equal(bot._settings.allowBreakAnyway, 'air')
  assert.equal(bot._settings.allowPlace, 'false')
  order('stop')
  assert.ok(!ctx.demolish && !bot.pathfinder.goal)
})

test('bot2 patch places dirt in an enclosed hole', async t => {
  const blocks = { '9,62,8': 'stone' }
  for (let x = 6; x <= 10; x++) for (let z = 6; z <= 10; z++) {
    if (x !== 9 || z !== 8) blocks[[x, 63, z]] = 'stone'
  }
  const { bot, ticker, order, state } = await fixture(t, blocks)
  order('patch 2')
  await ticker.tick()
  assert.equal(bot.blockAt(new Vec3(9, 63, 8)).name, 'dirt', state.chatLog.join('; '))
})

test('bot2 evacuates multiple chest stacks in one source visit and verifies empty before digging', async t => {
  const chest = slots => ({ type: 'minecraft:generic_9x3', size: 27, title: 'Chest', slots })
  const { bot, ticker, ctx, order, state } = await fixture(t,
    { '11,64,8': 'chest', '11,63,8': 'stone', '13,64,8': 'chest' },
    { '11,64,8': chest([{ slot: 0, name: 'diamond', count: 3 }, { slot: 9, name: 'iron_ingot', count: 32 },
      { slot: 21, name: 'dirt', count: 7 }]), '13,64,8': chest([]) })
  const open = bot.openChest.bind(bot), visits = []
  bot.openChest = async block => {
    visits.push(block.position.x)
    return open(block)
  }
  order('demolish 4')
  for (let i = 0; i < 10 && !state.digLog?.length && ctx.demolish; i++) await ticker.tick()
  assert.deepEqual(visits, [11, 13, 13, 13, 11])
  assert.equal(ctx.demolish.deposited, 42)
  assert.equal(state.digLog.length, 1)
  assert.deepEqual(state.containers['13,64,8'].slots.map(i => [i.name, i.count]),
    [['diamond', 3], ['iron_ingot', 32], ['dirt', 7]])
  assert.equal(bot.inventory.items().find(i => i.name === 'dirt').count, 5)
})
