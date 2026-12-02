'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { setup, names, key } = require('./fixtures/fleet-castle')
const fleet = require('../src/fleet-castle')
const record = require('../src/shaft-egress-record')
const shaft = require('../src/shaft-egress')
const home = require('../src/behaviours/home')
const recover = require('../src/behaviours/recover')

test('threatened fleet shelter keeps its chosen exterior and records only the confirmed cap', async t => {
  const { client, blocks } = setup(t), { bot, ctx, ticker, item } = client(names[0])
  ticker.work()
  ctx.castle = { ...fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  ctx.step = 'shelter'
  Object.assign(bot.game, { minY: -64, height: 384 })
  bot.entity.position = new Vec3(15.5, 64, 22.5)
  bot.entity.onGround = true
  bot.supportsGuardedDig = true
  bot.time.timeOfDay = 15000
  bot.players = {}
  bot.inventory.items = () => [{ name: 'dirt', count: 16 }, item]
  bot.registry = require('minecraft-data')('26.1.2')
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p), type = bot.registry.blocksByName[b.name]
    return { ...b, stateId: type.defaultState, boundingBox: type.boundingBox }
  }
  const nearest = home.offCastleSpot(bot, ctx)
  assert.ok(nearest.dawnExit)
  const fringe = new Vec3(nearest.x + 1, nearest.y, nearest.z)
  blocks.set(key(fringe), 'short_grass')
  const alternate = home.offCastleSpot(bot, ctx)
  assert.ok(alternate.dawnExit)
  assert.notDeepEqual(alternate, nearest)
  const { x, y, z } = alternate
  const floor = new Vec3(x, y - 4, z)
  blocks.set(key(floor), 'water')
  assert.equal(shaft.futureShelterExit(bot, ctx, alternate, recover.DIG_IN_DEPTH), false)
  blocks.delete(key(floor))
  const unknown = t.mock.method(shaft, 'futureShelterExit', () => false)
  assert.deepEqual(home.offCastleSpot(bot, ctx), { x: nearest.x, y: nearest.y, z: nearest.z })
  assert.ok(unknown.mock.callCount() > 0 && unknown.mock.callCount() <= 16)
  unknown.mock.restore()

  const cap = new Vec3(x, y - 1, z), arrived = new Vec3(x + 0.5, y, z + 0.5)
  bot.pathfinder.setGoal = function (g) { this.goal = g; if (g) bot.entity.position = arrived.clone() }
  bot.dig = async b => {
    assert.equal(b.position.x, x)
    assert.equal(b.position.z, z)
    blocks.set(key(b.position), 'air')
    bot.entity.position.y--
  }
  bot.equip = async it => { bot.heldItem = it }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.deepEqual(ref.position.plus(face), cap)
    assert.equal(bot.heldItem.name, 'cobblestone')
    assert.equal(record.read(bot, '.shelter-shaft-cap'), null)
    assert.ok(canPlace())
    bot.players.Neighbor = { entity: { position: cap } }
    assert.equal(canPlace(), false)
    delete bot.players.Neighbor
    ctx.step = 'follow'
    assert.equal(canPlace(), false)
    ctx.step = 'shelter'
    blocks.set(key(cap), 'grass_block')
    assert.equal(canPlace(), false)
    blocks.set(key(cap), 'air')
    assert.ok(canPlace())
    blocks.set(key(cap), bot.heldItem.name)
  }
  for (let i = 0; i < 15 && !ctx.shelter?.dugIn; i++) {
    home.shelter(bot, ctx, null, { hostile: true, hostile_distance: 3, hostile_reachable: true })
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(ctx.shelter?.dugIn, true)
  const receipt = record.read(bot, '.shelter-shaft-cap')
  assert.equal(receipt?.source, 'server-confirmed')
  assert.deepEqual(receipt.cap, { x, y: y - 1, z, name: 'cobblestone', state: bot.registry.blocksByName.cobblestone.defaultState })
  const base = bot.entity.position.floored()
  assert.ok(shaft.plan(bot, ctx, base)?.exit)
  for (const changed of ['grass_block', 'air']) {
    blocks.set(key(cap), changed)
    assert.equal(shaft.plan(bot, ctx, base), null)
  }
})
