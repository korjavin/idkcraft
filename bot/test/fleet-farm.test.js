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

test('owner coordinates bind a single sheep pasture for all listeners across restarts', t => {
  const { client } = setup(t)
  const prev = { x: 74, y: 65, z: 31 }
  const plan = require('../src/farm-blueprint')
  const command = 'build sheep farm at -42 64 90'
  for (const n of names) {
    const c = client(n)
    delete c.bot.players[owner].entity
    c.ctx.farmBuild = { built: true, site: prev }
    c.say(command, 'Visitor')
    assert.ok(!c.ctx.farmBuild.pasture)
    c.say(command)
    const fb = c.ctx.farmBuild
    assert.deepEqual(fb.site, { x: -42, y: 64, z: 90 })
    assert.equal(fb.pasture, true)
    assert.equal(fb.fleetFarm, true)
    c.say(command)
    assert.equal(fb, c.ctx.farmBuild)
    const resumed = client(n)
    resumed.restore()
    assert.equal(resumed.ctx.farmBuild.pasture, true)
    assert.deepEqual(resumed.ctx.farmBuild.previousFarm.site, prev)
    assert.deepEqual(resumed.ctx.farmBuild.site, fb.site)
    assert.ok(plan.protects(fb, new Vec3(79, 65, 35), 'chest'))
    assert.ok(plan.protects(fb, new Vec3(-38, 64, 90), 'spruce_fence_gate'))
    assert.ok(!plan.protects(fb, new Vec3(-37, 64, 94), 'chest'))
    c.bot.unloaded = true
    survey(c)
    assert.equal(c.bot.pathfinder.goal.x, -38)
    assert.equal(c.bot.pathfinder.goal.z, 88)
    assert.equal(farmbuild.woodShort({ time: 'day', logs: 0 }, c.bot, c.ctx), false)
  }
})

test('pasture plan grades only the 9x9 ring and interior, then uses its own pen for sheep', t => {
  const { client, blocks } = setup(t)
  const c = client(names[0])
  const plan = require('../src/farm-blueprint')
  const fp = require('../src/farm-plan')
  c.say('build sheep farm at 0 64 0')
  const fb = c.ctx.farmBuild
  blocks.set('2,64,3', 'grass_block')
  blocks.set('6,63,5', 'air')
  blocks.set('12,64,0', 'stone')
  fb.site.prep = plan.prepAt(c.bot, fb.site, true)
  assert.deepEqual(fb.site.prep.map(k => [k.dx, k.dy, k.dz, k.kind]), [[2, 0, 3, 'clear'], [6, -1, 5, 'ground']])
  const cells = plan.planFor(fb)
  assert.equal(cells.filter(c => c.kind === 'ground').length, 81)
  assert.equal(cells.filter(c => c.phase === 'escapeStep').length, 24)
  assert.equal(cells.length, 138)
  assert.equal(cells.filter(k => k.kind === 'fence').length, 31)
  assert.ok(cells.every(k => k.dx >= 0 && k.dx <= 8 && k.dz >= 0 && k.dz <= 8))
  assert.ok(fp.inPen(fb, new Vec3(3.5, 64, 4.5)))
  assert.ok(!fp.inPen(fb, new Vec3(13.5, 64, 4.5)))
  for (const cell of fp.PASTURE) blocks.set([cell.dx, 64, cell.dz].join(), cell.kind === 'gate' ? 'oak_fence_gate' : 'oak_fence')
  blocks.delete('2,64,3')
  blocks.delete('6,63,5')
  fb.built = true
  fb.visitAt = Date.now() + 60000
  assert.equal(farmbuild.feasible({ time: 'day' }, c.bot, c.ctx), false)
  c.bot.entities = { 1: { id: 1, name: 'sheep', position: new Vec3(3.5, 64, 4.5) } }
  c.item.name = 'shears'
  assert.equal(farmbuild.flockReady(c.bot, c.ctx), true)
  assert.equal(farmbuild.feasible({ time: 'day' }, c.bot, c.ctx), true)
  farmbuild.run(c.bot, c.ctx)
  assert.equal(fb.pen.breed.shear, true)
})

test('one visitor travels to an unloaded completed flock, other members stay available', t => {
  const { client } = setup(t)
  const clients = names.map(client)
  for (const c of clients) {
    c.say('build sheep farm at 134 64 -21')
    c.ctx.farmBuild.built = true
    c.bot.unloaded = true
  }
  const visitors = clients.filter(c => farmbuild.flockReady(c.bot, c.ctx))
  assert.equal(visitors.length, 1)
  const c = visitors[0]
  assert.equal(farmbuild.feasible({ time: 'day' }, c.bot, c.ctx), true)
  farmbuild.run(c.bot, c.ctx)
  assert.equal(c.bot.pathfinder.goal.x, 138)
  assert.equal(c.bot.pathfinder.goal.z, -23)
  assert.equal(c.ctx.farmBuild.built, true)
})
