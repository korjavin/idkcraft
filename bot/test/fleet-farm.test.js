'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { setup, names, owner } = require('./fixtures/fleet-castle')
const farmbuild = require('../src/behaviours/farmbuild')

function survey(c) {
  c.activate()
  farmbuild.run(c.bot, c.ctx)
  const { x, y, z } = c.ctx.farmBuild.site
  return { x, y, z }
}

test('broadcast listeners share the first owner point and the actual surveyed plot across restarts', async t => {
  const { client } = setup(t)
  const [blind, first, shifted, late] = names.map(client)
  delete blind.bot.players[owner].entity
  blind.ctx.farmBuild = { site: { x: 111, y: 64, z: 111 }, built: true }
  blind.say('build farm')
  assert.equal(blind.ctx.farmBuild.ordered, undefined)
  first.say('build farm')
  await blind.tickSearch()
  shifted.bot.players[owner].entity.position = new Vec3(2, 64, 2)
  shifted.say('build farm')
  delete late.bot.players[owner].entity
  late.say('build farm')
  for (const c of [blind, first, shifted, late]) assert.deepEqual(c.ctx.farmBuild.at, { x: 0, y: 64, z: 0 })
  const resumed = client(names[3])
  resumed.restore()
  assert.equal(resumed.ctx.farmBuild.fleetFarm, true)
  const site = survey(first)
  blind.bot.unloaded = true
  assert.deepEqual(survey(blind), site)
  assert.deepEqual(survey(resumed), site)
  const fb = first.ctx.farmBuild
  fb.gapKeys = ['1,64,3/fence']
  first.say('build farm')
  assert.equal(first.ctx.farmBuild, fb)
  const saved = client(first.bot.username)
  saved.restore()
  assert.deepEqual(saved.ctx.farmBuild.site, site)
  assert.deepEqual(saved.ctx.farmBuild.gapKeys, fb.gapKeys)
})

test('blind members never create fallback plots, stop cancels a late join and old broadcasts expire', async t => {
  const { client } = setup(t)
  const c = client(names[0]), peer = client(names[1])
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  delete c.bot.players[owner].entity
  c.say('build farm')
  c.say('stop')
  peer.say('build farm')
  await c.tickSearch()
  assert.ok(!c.ctx.farmBuild)
  t.mock.timers.tick(11000)
  c.say('build farm')
  t.mock.timers.tick(11000)
  await c.tickSearch()
  assert.ok(!c.ctx.pendingSearch && !c.ctx.farmBuild)
  peer.bot.players[owner].entity.position = new Vec3(20, 64, 20)
  peer.say('build farm')
  assert.equal(peer.ctx.farmBuild.at.x, 20)
})

test('addressed farm orders retain private fallback, dimensions and visitors cannot borrow a broadcast', t => {
  const { client } = setup(t)
  const a = client(names[0]), b = client(names[1])
  a.say('build farm')
  b.bot.game.dimension = 'the_nether'
  delete b.bot.players[owner].entity
  b.say('build farm', 'Visitor')
  assert.ok(!b.ctx.farmBuild && !b.ctx.pendingSearch)
  b.say('build farm')
  assert.ok(!b.ctx.farmBuild)
  b.say(names[1] + ': build farm')
  assert.equal(b.ctx.farmBuild.ordered, true)
  assert.ok(!b.ctx.farmBuild.fleetFarm && !b.ctx.farmBuild.at)
})
