'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { setup, names, owner } = require('./fixtures/fleet-castle')
const fleet = require('../src/fleet-castle')
const quarry = require('../src/castle-quarry')
const body = require('../src/body')

function fixture(t) {
  const { client, blocks } = setup(t)
  const { bot, ctx } = client(names[0])
  delete bot.players[owner]
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.entity.onGround = true
  bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  bot.pathfinder.setMovements = () => {}
  const read = bot.blockAt.bind(bot)
  bot.blockAt = (p) => {
    const b = read(p)
    return { ...b, stateId: b.name === 'air' ? 0 : b.name === 'dirt' ? 1 : 2 }
  }
  const site = { x: 0, y: 64, z: 0 }
  const project = { ...fleet.publish(bot, fleet.begin(bot), { site, rot: 0, blueprintVersion: 2 }), phase: 'prep' }
  Object.assign(ctx, { castle: project, work: true, step: 'stockpile', stepStatus: 'running' })
  const usable = p => p.x === 19 && p.y === 64 && p.z === 0
  const route = () => quarry.capacityBankApproach(bot, ctx, usable)
  const tripFor = (r) => { ctx.capacityBank = { offer: { ...r, project } }; return ctx.capacityBank }
  return { bot, ctx, blocks, usable, route, tripFor }
}

test('only the capacity bank may walk the longer verified approach, with no edits during refresh', t => {
  const { bot, ctx, usable, route, tripFor } = fixture(t)
  assert.equal(quarry.stockApproach(bot, ctx, usable), null)
  const planned = route()
  assert.equal(planned.approach.length - 1, 19)
  const trip = tripFor(planned)
  const walk = () => quarry.walkSupplyApproach(bot, ctx, trip, 1000, usable)
  for (const p of planned.approach.slice(1)) {
    assert.equal(walk(), 'moving')
    const goal = bot.pathfinder.goal
    assert.deepEqual([goal.x, goal.y, goal.z], [p.x, p.y, p.z])
    assert.equal(trip.goal, goal)
    assert.equal(ctx.fleetCastleWalk, undefined)
    body.claimBody(bot, ctx, 'work')
    assert.equal(bot.pathfinder.movements.canDig, false)
    assert.equal(bot.pathfinder.movements.allow1by1towers, false)
    assert.equal(bot.pathfinder.movements.strictNoBreak, true)
    bot.entity.position = new Vec3(p.x + 0.5, p.y, p.z + 0.5)
  }
  bot.entity.onGround = false
  assert.equal(walk(), 'moving')
  bot.entity.onGround = true
  assert.equal(walk(), 'arrived')
  assert.equal(trip.goal, null)
  assert.equal(bot.pathfinder.goal, null)
})

test('a bank approach rechecks occupied body space, changed footing, and an owner order', t => {
  const { bot, ctx, blocks, usable, route, tripFor } = fixture(t)
  const planned = route(), trip = tripFor(planned)
  const walk = () => quarry.walkSupplyApproach(bot, ctx, trip, 1000, usable)
  const p = planned.approach[1]
  bot.players.Peer = { entity: { position: new Vec3(p.x + 0.5, p.y, p.z + 0.5) } }
  assert.equal(walk(), 'blocked')
  assert.equal(bot.pathfinder.goal ?? null, null)
  delete bot.players.Peer
  const key = [p.x, p.y - 1, p.z].join(',')
  blocks.set(key, 'air')
  assert.equal(walk(), 'blocked')
  blocks.delete(key)
  ctx.bring = { by: owner }
  assert.equal(route(), null)
  assert.equal(walk(), 'blocked')
  assert.equal(bot.pathfinder.goal ?? null, null)
})
