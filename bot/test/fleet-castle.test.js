'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Vec3 = require('vec3')
const castle = require('../src/behaviours/castle')
const blueprint = require('../src/castle')
const fleet = require('../src/fleet-castle')
const { BaritoneBot } = require('../src/bridge')
const { FakeTransport } = require('../src/bridge/transport')
const { trackPlaced, installPlaceTiming } = require('../src/behaviours/util')

const { setup, names, owner, key, holdPrep } = require('./fixtures/fleet-castle')
const order = 'build castle 10'
const version = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 10)

test('four broadcast listeners converge across different visibility, build separately and rejoin after publisher leaves', async t => {
  const { client, blocks, dir } = setup(t)
  const [slow, blind, first, late] = names.map(client)
  slow.bot.unloaded = true
  delete blind.bot.players[owner].entity
  slow.say(order)
  blind.say(order)
  assert.ok(slow.ctx.pendingSearch.cursor, 'unloaded preferred site forced the fallback search')
  assert.equal(blind.ctx.castle, undefined)
  await slow.tickSearch()
  first.say(order)
  const anchor = first.ctx.castle
  assert.ok(anchor?.fleetId)
  assert.equal(anchor.rot, 1)
  assert.equal(anchor.blueprintVersion, version)
  slow.bot.unloaded = false
  late.say(order)
  await blind.tickSearch()
  await slow.tickSearch()
  for (const c of [slow, blind, late]) {
    assert.equal(c.ctx.castle.fleetId, anchor.fleetId)
    assert.deepEqual(c.ctx.castle.site, anchor.site)
    assert.equal(c.ctx.castle.rot, anchor.rot)
    assert.equal(c.ctx.castle.blueprintVersion, version)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, c.bot.username + '.json'))).castle, undefined)
  }
  assert.equal(fs.readdirSync(dir).filter(n => n.startsWith('.fleet-castle-')).length, 1)
  // The first publisher exits here. Two peers choose before either places.
  const rng = t.mock.method(Math, 'random', () => 0)
  await slow.tickCastle()
  rng.mock.mockImplementation(() => 0.99)
  await late.tickCastle()
  assert.notEqual(slow.ctx.castleGoalIdx, late.ctx.castleGoalIdx)
  for (const c of [slow, late]) {
    for (let n = 0; n < 4 && !c.bot.placed.length; n++) await c.tickCastle()
    assert.equal(c.bot.placed.length, 1, c.ctx.castle.status)
  }
  assert.notEqual(key(slow.bot.placed[0]), key(late.bot.placed[0]))
  const rejoined = client(first.bot.username)
  assert.equal(rejoined.restore().castle, 1)
  const st = rejoined.ctx.castle
  const cells = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells
  castle.progress(rejoined.bot, st, cells, rejoined.ctx)
  const observed = cells.filter(c => (blueprint.isPlaceTarget(c.kind) || c.kind === 'dig') && castle.done(rejoined.bot, c))
  assert.equal(st.progress.done, observed.length)
  await rejoined.tickCastle()
  const next = cells[rejoined.ctx.castleGoalIdx]
  assert.ok(next && !blocks.has(key(next)), 'rejoin targets a world-observed gap')
})

test('full-size fleet levels a hillside between grid points without crossing the surrounding build', async t => {
  const { client } = setup(t)
  const c = client(names[0])
  const v = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 100)
  const { w, d } = blueprint.siteDimensions(3, v)
  const site = { x: 2 - w / 2, y: 64, z: -d / 2 }
  // The only clear footprint is two blocks east. Half needs four cuts or fills.
  c.bot.blockDefinitionAt = c.bot.blockAt = ({ x, y, z }) => {
    const outside = x < site.x || x >= site.x + w || z < site.z || z >= site.z + d
    const name = outside && y === 69 ? 'brick' : y < (x < 2 ? 64 : 68) ? 'dirt' : 'air'
    return { name, boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  assert.equal(castle.siteEval(c.bot, site, 3, v, { strict: true }).why, 'uneven')
  // Only the central clearing matters. Skip distant sites in both passes
  // so the test doesn't depend on how many fit into a 60 ms slice on CI.
  const start = castle.startSiteSearch
  t.mock.method(castle, 'startSiteSearch', (...args) => {
    const cur = start(...args)
    cur.cands = cur.cands.filter(([x, z]) => Math.hypot(x, z) <= 4)
    return cur
  })
  c.say('build castle 100')
  for (let n = 0; n < 100 && !c.ctx.castle; n++) await c.tickSearch()
  assert.equal(c.ctx.castle?.blueprintVersion, v)
  assert.equal(c.ctx.castle.site.x, site.x)
  assert.equal(c.ctx.castle.site.z, site.z)
  assert.equal(c.ctx.castle.phase, 'prep')
})

test('a parked fleet scans at work cadence and joins despite a persistent hostile snapshot', async t => {
  const { client } = setup(t)
  const c = client(names[0])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => c.ticker.destroy())
  c.ctx.paused = true
  c.bot.unloaded = true
  c.say('build castle')
  c.bot.unloaded = false
  c.ticker.start()
  for (let n = 0; n < 30 && !c.ctx.castle; n++) {
    c.ctx.lastHostileSnap = { count: 1 }
    t.mock.timers.tick(1000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(c.ctx.castle?.fleetId)
  assert.ok(c.ctx.work && !c.ctx.paused)
  c.ctx.lastHostileSnap = null
  for (let n = 0; n < 8 && !c.bot.placed.length; n++) await c.tickCastle()
  assert.ok(c.bot.placed.length)
})

for (const kind of ['none', 'unknown']) {
  test(`qxql.120: every searched site probing ${kind} still publishes a fallback`, async t => {
    const { client } = setup(t)
    const c = client(names[0])
    c.bot.unloaded = true
    c.say(order)
    assert.ok(c.ctx.pendingSearch.cursor, 'preferred site refused, search started')
    c.bot.unloaded = false
    const probe = t.mock.method(require('../src/fleet-starter'), 'starterProbe', () => ({ kind, reads: 1, missing: [] }))
    for (let n = 0; n < 40 && !c.ctx.castle; n++) await c.tickSearch()
    assert.ok(probe.mock.callCount() > 0)
    assert.ok(c.ctx.castle?.fleetId, 'a fallback site was published')
  })
}

test('forget, move and repeated +80% orders keep a later viewer scanning until four builders can place', async t => {
  const { client, blocks, dir } = setup(t)
  const members = names.map(client)
  const viewer = members[2]
  const moved = new Vec3(200, 64, 200)
  const start = Date.now()
  const clock = t.mock.method(Date, 'now', () => start)
  const v = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 80)
  const command = 'build castle 80'
  members.forEach(c => c.say(order))
  const old = fleet.ticketOf(viewer.ctx.castle)
  members.forEach(c => c.say('castle forget'))
  for (const c of members) {
    c.bot.entity.position = moved.offset(2, 0, 2)
    delete c.bot.players[owner].entity
    c.say('build castle 201')
    assert.match(c.bot.chats.at(-1), /0\.\.200/)
    assert.ok(!c.ctx.pendingSearch)
    c.say(command)
  }
  viewer.bot.players[owner].entity = { position: moved, yaw: Math.PI / 2 }
  const preferred = require('../src/chat').castleSite(moved, Math.PI / 2, v)
  const protectedBlock = key({ ...preferred.site, y: 64 })
  blocks.set(protectedBlock, 'barrel')
  await viewer.tickSearch()
  const cursor = viewer.ctx.pendingSearch.cursor
  assert.deepEqual(cursor.from, { x: 200, y: 64, z: 200 })
  for (const elapsed of [47000, 60000]) {
    clock.mock.mockImplementation(() => start + elapsed)
    await viewer.tickSearch()
    assert.ok(cursor.cache.size > 0)
    members.forEach(c => c.say(command))
    assert.equal(viewer.ctx.pendingSearch.cursor, cursor)
  }
  assert.equal(viewer.bot.chats.filter(line => line.includes('columns scanned')).length, 1)
  // The order remains at its accepted origin after the owner logs out.
  clock.mock.mockImplementation(() => start + 82000)
  delete viewer.bot.players[owner].entity
  viewer.ticker.clearLead({ username: owner })
  for (let n = 0; n < 160 && !viewer.ctx.castle; n++) await viewer.tickSearch()
  const anchor = viewer.ctx.castle
  assert.equal(anchor?.fleetProject, old.generation + 1)
  assert.deepEqual(anchor.site, { x: 170, y: 64, z: 174 })
  assert.equal(fleet.read(viewer.bot, old).closed, true)
  assert.equal(blocks.get(protectedBlock), 'barrel')
  assert.equal(fs.readdirSync(dir).filter(n => /-2$/.test(n)).length, 1)
  for (const c of members) {
    await c.tickSearch()
    assert.equal(c.ctx.castle.fleetId, anchor.fleetId)
    assert.deepEqual(c.ctx.castle.site, anchor.site)
    assert.equal(c.ctx.castle.blueprintVersion, v)
    assert.equal(c.ctx.castle.phase, 'prep')
    for (let n = 0; n < 8 && !c.bot.placed.length; n++) await c.tickCastle()
    assert.ok(c.bot.placed.length, c.ctx.castle.status)
  }
})

test('an explicit move replaces a search and a local rejection still allows a slower publisher', async t => {
  const { client, blocks, dir } = setup(t)
  const [early, later] = names.slice(0, 2).map(client)
  const start = Date.now() - 90000
  const clock = t.mock.method(Date, 'now', () => start)
  early.bot.unloaded = true
  early.say(order)
  const first = early.ctx.pendingSearch.cursor
  early.bot.players[owner].entity.position.x += 20
  early.say(order)
  assert.notEqual(early.ctx.pendingSearch.cursor, first)
  assert.equal(early.ctx.pendingSearch.origin.x, 20)
  for (let n = 0; n < 200 && early.ctx.pendingSearch.cursor; n++) await early.tickSearch()
  assert.match(early.ctx.pendingSearch.refusal, /spots/)
  assert.equal(early.ctx.pendingSearch.cursor, null)
  const pulse = fs.readdirSync(dir).find(n => n.endsWith('.searching'))
  fs.utimesSync(path.join(dir, pulse), new Date(start), new Date(start))
  // This member received the order blind. It may publish after the first
  // member has no possible site in its own view.
  const speaker = later.bot.players[owner].entity
  delete later.bot.players[owner].entity
  later.say(order)
  later.bot.players[owner].entity = { ...speaker, position: new Vec3(20, 64, 0) }
  const preferred = require('../src/chat').castleSite(new Vec3(20, 64, 0), speaker.yaw, version)
  blocks.set(key(preferred.site), 'barrel')
  clock.mock.mockImplementation(() => start + 90000)
  await later.tickSearch()
  assert.ok(later.ctx.pendingSearch.cursor)
  await early.tickSearch()
  assert.ok(early.ctx.pendingSearch, 'the active peer outlasts the local grace')
  for (let n = 0; n < 100 && !later.ctx.castle; n++) await later.tickSearch()
  await early.tickSearch()
  assert.equal(early.ctx.castle.fleetId, later.ctx.castle.fleetId)
})

for (const command of ['castle stop', 'castle forget']) {
  test(`a member that missed ${command} drops its old ticket even during combat`, async t => {
    const { client } = setup(t)
    const [sender, scan, blind] = names.slice(0, 3).map(client)
    delete blind.bot.players[owner].entity
    for (const c of [sender, scan, blind]) {
      c.bot.unloaded = true
      c.say(order)
    }
    const pulse = t.mock.method(fleet, 'noteSearch')
    sender.say(command)
    for (const c of [scan, blind]) {
      c.ctx.lastHostileSnap = { count: 1 }
      const before = c.bot.chats.length
      await c.tickSearch()
      assert.equal(c.ctx.pendingSearch, null)
      assert.equal(c.bot.chats.length, before)
    }
    assert.equal(pulse.mock.callCount(), 0)
  })
}

test('a missing contested publication releases the order, and an explicit retry succeeds', t => {
  const { client } = setup(t)
  const c = client(names[0])
  const link = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('contested'), { code: 'EEXIST' }) })
  c.say(order)
  assert.match(c.bot.chats.at(-1), /storage.*unavailable/)
  assert.ok(!c.ctx.castle && !c.ctx.pendingSearch)
  link.mock.restore()
  c.say(order)
  assert.equal(c.ctx.castle.phase, 'prep')
})

for (const blind of [false, true]) {
  test(`terminal ${blind ? 'blind' : 'no-fit'} search reports once and a fresh order starts again`, async t => {
    const { client } = setup(t)
    const members = names.map(client)
    const start = Date.now()
    const clock = t.mock.method(Date, 'now', () => start)
    for (const c of members) {
      if (blind) delete c.bot.players[owner].entity
      else c.ctx.home = { site: new Vec3(0, 64, 0), interior: { min: new Vec3(-256, 64, -256), max: new Vec3(256, 68, 256) } }
      c.say(order)
      await c.tickSearch()
    }
    clock.mock.mockImplementation(() => start + 120000)
    for (const c of members) {
      const ticket = c.ctx.pendingSearch.ticket
      await c.tickSearch()
      await c.tickSearch()
      assert.equal(c.ctx.pendingSearch, null)
      assert.equal(fleet.read(c.bot, ticket), null)
      const reports = c.bot.chats.filter(line => line.includes('repeat the order'))
      assert.equal(reports.length, 1)
      assert.match(reports[0], blind ? /couldn't see you/ : /house.*\d+ of \d+ spots/)
    }
    const again = members[0]
    again.ctx.home = null
    again.bot.players[owner].entity = { position: new Vec3(150, 64, 150) }
    again.say(order)
    assert.equal(again.ctx.castle?.phase, 'prep')
  })
}

test('a finished unloaded scan revisits actual newly readable chunks even when the owner has left', async t => {
  const { client } = setup(t)
  const c = client(names[0])
  c.bot.unloaded = true
  c.say(order)
  delete c.bot.players[owner].entity
  for (let n = 0; n < 400 && c.ctx.pendingSearch.cursor; n++) await c.tickSearch()
  assert.match(c.ctx.pendingSearch.refusal, /not loaded/)
  assert.ok(!c.ctx.castle)
  await c.tickSearch()
  assert.equal(c.ctx.pendingSearch.cursor, null)
  c.bot.unloaded = false
  for (let n = 0; n < 60 && !c.ctx.castle; n++) await c.tickSearch()
  assert.equal(c.ctx.castle?.blueprintVersion, version)
})

test('compare-and-publish rereads the winner, and a delayed proposal cannot reopen a forgotten generation', t => {
  const { client } = setup(t)
  const c = client(names[0])
  const ticket = fleet.begin(c.bot)
  const one = { site: { x: 9, y: 64, z: 8 }, rot: 1, blueprintVersion: version }
  const two = { ...one, site: { x: 90, y: 64, z: 80 }, rot: 3 }
  const original = fs.linkSync
  let winner
  const race = t.mock.method(fs, 'linkSync', (tmp, file) => {
    race.mock.restore()
    assert.equal(fleet.read(c.bot, ticket), null, 'paused publisher exposes no provisional site')
    winner = fleet.publish(c.bot, ticket, two)
    original(tmp, file)
  })
  assert.deepEqual(fleet.publish(c.bot, ticket, one), winner)
  assert.deepEqual(winner.site, two.site)
  c.say(order)
  c.say('castle forget')
  assert.deepEqual(fleet.publish(c.bot, ticket, one), { closed: true })
  c.say(order)
  assert.notEqual(c.ctx.castle.fleetId, winner.fleetId)
  fleet.retire(c.bot, ticket)
  assert.ok(fleet.isCurrent(c.bot, c.ctx.castle))
})

test('a delayed forget from a detached listener cannot retire the next fleet castle', async t => {
  const { client } = setup(t)
  const [fast, slow] = names.slice(0, 2).map(client)
  fast.say(order)
  slow.say(order)
  fast.say('castle forget')
  await slow.tickSearch()
  assert.ok(!slow.ctx.castle)
  fast.say(order)
  slow.say('castle forget')
  fast.activate()
  assert.ok(fleet.isCurrent(fast.bot, fast.ctx.castle))
})

test('h0lo.65: forget that left the project open, then build castle N at a new place starts a new fleet castle', async t => {
  const { client } = setup(t)
  const members = names.map(client)
  members.forEach(c => c.say(order))
  const old = fleet.ticketOf(members[0].ctx.castle)
  // Prod: the residence castle was forgotten locally but its generation stayed open.
  members.forEach(c => { c.ticker.setCastle(null); c.say('castle forget') })
  assert.ok(fleet.read(members[0].bot, old)?.fleetId, 'old project still open')
  const moved = new Vec3(200, 64, 200)
  const log = t.mock.method(console, 'log', () => {})
  for (const c of members) {
    c.bot.entity.position = moved.offset(2, 0, 2)
    c.bot.players[owner].entity = { position: moved, yaw: Math.PI / 2 }
    c.say('build castle 80')
  }
  for (const c of members) for (let n = 0; n < 160 && !c.ctx.castle; n++) await c.tickSearch()
  const anchor = members[0].ctx.castle
  assert.ok(anchor?.fleetProject > old.generation)
  assert.equal(fleet.read(members[0].bot, old).closed, true)
  for (const c of members) {
    assert.equal(c.ctx.castle.fleetId, anchor.fleetId)
    assert.equal(c.ctx.castle.blueprintVersion, blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 80))
  }
  assert.ok(Math.hypot(anchor.site.x - moved.x, anchor.site.z - moved.z) < 80)
  const lines = log.mock.calls.map(c => String(c.arguments[0]))
  assert.ok(lines.some(l => l.startsWith('castle order cmd="build castle 80"')))
})

for (const change of ['peer places', 'project retired']) {
  test(`V2 sends no place.once after ${change} while the selected slot is pending`, async t => {
    const { client } = setup(t)
    client(names[0]).activate()
    const registry = require('minecraft-data')('26.1.2')
    const transport = new FakeTransport({
      pos: { x: 4.5, y: 64, z: 5.5, onGround: true },
      blocks: { '5,64,5': 'dirt' }, inventory: [{ slot: 36, name: 'cobblestone', count: 32 }],
    })
    const bot = new BaritoneBot(transport, { Vec3, registry, username: names[0] })
    await bot.start({ pollMs: 0 })
    t.after(() => bot.stop())
    const origin = { x: 0, y: 0, z: 0 }
    const planCell = blueprint.absPlan(origin, 0, version).cells.find(c => c.y === 0 && c.kind === 'stone')
    const site = { x: 5 - planCell.x, y: 65, z: 5 - planCell.z }
    const ticket = fleet.begin(bot)
    const anchor = fleet.publish(bot, ticket, { site, rot: 0, blueprintVersion: version })
    const c = blueprint.absPlan(site, 0, version).cells[planCell.idx]
    const st = { ...anchor, phase: 'body', blocked: {} }
    const ctx = { castle: st, castleGoalIdx: c.idx }
    trackPlaced(bot, ctx)
    installPlaceTiming(bot)
    bot.equip = async () => {} // already holding the intended stack
    const pending = Promise.withResolvers()
    bot._selectPending = pending.promise
    const listeners = bot.listenerCount('blockUpdate')
    castle.placeCell(bot, ctx, st, c, bot.heldItem, Date.now())
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(bot.listenerCount('blockUpdate'), listeners + 1, 'place reached bridge selection await')
    if (change === 'peer places') {
      transport.inject('block.update', { x: c.x, y: c.y, z: c.z, stateId: registry.blocksByName.andesite.defaultState })
    } else fleet.retire(bot, ticket)
    pending.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(transport.state.placeLog || [], [])
    assert.equal(bot.heldItem.count, 32)
    assert.equal(ctx.placedTotal || 0, 0)
    assert.equal(ctx.castleFails, undefined)
    assert.equal(ctx.castleFlight, null)
  })
}

test('addressing, private saves, owner gate, cancellation and stale or wrong-dimension members', async t => {
  const { client, dir } = setup(t)
  const [personal, stopped, active, absent] = names.map(client)
  stopped.say(order, 'Other')
  assert.ok(!stopped.ctx.castle && !stopped.ctx.pendingSearch)
  personal.say(names[0] + ': build castle')
  const solo = personal.ctx.castle
  assert.ok(solo && !solo.fleetProject)
  const saved = fs.readFileSync(path.join(dir, names[0] + '.json'), 'utf8')
  personal.say(order)
  assert.equal(personal.ctx.castle, solo)
  assert.equal(fs.readFileSync(path.join(dir, names[0] + '.json'), 'utf8'), saved)
  stopped.say(names[0] + ': build castle')
  assert.ok(!stopped.ctx.pendingSearch)
  stopped.bot.unloaded = true
  stopped.say(order)
  const slowTicket = stopped.ctx.pendingSearch.ticket
  stopped.say('castle stop')
  assert.deepEqual(fleet.publish(stopped.bot, slowTicket, { site: solo.site, rot: 0, blueprintVersion: version }), { closed: true })
  active.bot.players[owner].entity.position.x = 200
  active.say(order)
  await stopped.tickSearch()
  assert.ok(!stopped.ctx.castle && !stopped.ctx.pendingSearch)
  absent.say(order)
  absent.say('castle stop')
  const parked = client(absent.bot.username)
  parked.restore()
  assert.equal(parked.ctx.castle.parked, true)
  parked.bot.game.dimension = 'the_nether'
  assert.equal(fleet.isCurrent(parked.bot, parked.ctx.castle), false)
  const wrong = client(absent.bot.username)
  wrong.bot.game.dimension = 'the_nether'
  assert.equal(wrong.restore().castle, 0)
  wrong.bot.game.dimension = 'overworld'
  await wrong.tickSearch()
  assert.equal(wrong.ctx.castle.fleetId, parked.ctx.castle.fleetId)
  const normalRead = fs.readFileSync
  const outage = t.mock.method(fs, 'readFileSync', (filename, ...opts) => {
    if (String(filename).includes('.fleet-castle-')) throw Object.assign(new Error('unavailable'), { code: 'EIO' })
    return normalRead(filename, ...opts)
  })
  await wrong.tickSearch()
  assert.equal(wrong.ctx.castle, undefined)
  outage.mock.restore()
  await wrong.tickSearch()
  assert.equal(wrong.ctx.castle.parked, true)
  active.say('castle forget')
  assert.equal(client(absent.bot.username).restore().castle, 0)
  assert.equal(client(names[0]).restore().castle, 1)
  const legacy = client('Legacy')
  legacy.say(order)
  assert.ok(!legacy.ctx.castle && !legacy.ctx.pendingSearch)
})

test('a verified shared castle takes the four listeners to the castle and retains their earlier farms', async t => {
  const { client, blocks } = setup(t)
  const members = names.map(client)
  const site = { x: 145, y: 64, z: 110 }
  const progress = require('../src/behaviours/build').houseProgress
  const farmPlan = require('../src/farm-blueprint')
  for (const c of members.slice(0, 2)) {
    c.say('build farm')
    Object.assign(c.ctx.farmBuild, { site: { ...site }, kind: 'farm', built: false })
  }
  const farm = members[0].ctx.farmBuild
  const plank = farmPlan.planFor(farm).find(cell => cell.kind === 'planks')
  const empty = progress(members[0].bot, farm)
  blocks.set(key({ x: site.x + plank.dx, y: site.y + plank.dy, z: site.z + plank.dz }), 'oak_planks')
  const before = progress(members[0].bot, farm)
  assert.equal(before.done, empty.done + 1)
  for (const c of members) c.say(order)
  const anchor = members[0].ctx.castle
  for (const c of members) {
    assert.equal(c.ctx.castle.fleetId, anchor.fleetId)
    c.activate()
    assert.equal((await c.ticker.tick()).decision?.action, 'castle')
    assert.deepEqual(c.ctx.castle.site, anchor.site)
  }
  const [traveler, supplier] = members
  traveler.activate()
  traveler.bot.entity.position = new Vec3(site.x, site.y, site.z)
  // Re-evaluate after the ordinary bounded work commitment has elapsed.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(100000)
  assert.equal((await traveler.ticker.tick()).decision?.action, 'gocastle')
  const entrance = castle.entrance(anchor)
  const dest = traveler.bot.pathfinder.goal
  assert.equal(dest.x, entrance.x)
  assert.equal(dest.z, entrance.z)
  supplier.activate()
  supplier.bot.inventory.items = () => [{ name: 'stone_pickaxe', count: 1 }]
  assert.equal((await supplier.ticker.tick()).decision?.action, 'castlefetch')
  traveler.activate()
  traveler.bot.time.timeOfDay = 16000
  assert.equal((await traveler.ticker.tick()).decision?.action, 'shelter')
  traveler.bot.time.day++
  traveler.bot.time.timeOfDay = 100
  assert.equal((await traveler.ticker.tick()).decision?.action, 'gocastle')
  assert.equal(members[0].ctx.farmBuild, farm)
  const rejoined = client(names[0])
  assert.equal(rejoined.restore().castle, 1)
  assert.equal(rejoined.ctx.castle.fleetId, anchor.fleetId)
  assert.deepEqual(rejoined.ctx.farmBuild.site, site)
  assert.deepEqual(progress(rejoined.bot, { ...rejoined.ctx.farmBuild, kind: 'farm' }), before)
  rejoined.ticker.work()
  assert.equal((await rejoined.ticker.tick()).decision?.action, 'castle')
})

test('a later explicit farm survives duplicate broadcasts and a restart before it chooses a plot', async t => {
  const { client } = setup(t)
  const c = client(names[0])
  c.say('build farm')
  c.bot.unloaded = true
  c.say(order)
  assert.ok(c.ctx.pendingSearch)
  assert.equal(c.ctx.farmBuild.deferredForCastle, undefined)
  c.say('build farm')
  c.bot.unloaded = false
  await c.tickSearch()
  assert.ok(!c.ctx.castle && !c.ctx.pendingSearch)

  c.say(order)
  const project = c.ctx.castle.fleetId
  c.say('build farm', 'Visitor')
  assert.equal(c.ctx.farmBuild.deferredForCastle, project)
  c.say('build farm')
  c.say(order)
  assert.equal(c.ctx.farmBuild.deferredForCastle, undefined)
  const resumed = client(names[0])
  const rItems = resumed.bot.inventory.items()
  resumed.bot.inventory.items = () => [...rItems, { name: 'oak_planks', count: 12 }] // h0lo.52
  assert.equal(resumed.restore().castle, 1)
  assert.equal(resumed.ctx.castle.fleetId, project)
  assert.deepEqual(resumed.ctx.farmBuild.at, { x: 0, y: 64, z: 0 })
  assert.equal(resumed.ctx.farmBuild.site, undefined)
  resumed.ticker.work()
  assert.equal((await resumed.ticker.tick()).decision?.action, 'farmbuild')
})

test('the castle waits for the farm builder final and ignores its stale verdict', async t => {
  const { client } = setup(t)
  const c = client(names[0])
  c.say('build farm')
  const farm = c.ctx.farmBuild
  Object.assign(farm, { site: { x: 120, y: 64, z: 120, prep: [] }, kind: 'farm' })
  const flight = Promise.withResolvers()
  const batches = t.mock.method(c.bot, 'buildCells', () => flight.promise)
  const stops = c.bot.stopBuild = t.mock.fn(async () => ({ stopped: true }))
  const items = c.bot.inventory.items()
  c.bot.inventory.items = () => [...items, { name: 'oak_planks', count: 12 }]
  const view = require('../src/behaviours/farmbuild').viewOf(c.ctx, farm)
  assert.equal(require('../src/behaviours/build').builderBatch(c.bot, view), true)
  assert.equal(batches.mock.callCount(), 1)
  c.say(order)
  assert.equal(stops.mock.callCount(), 1)
  assert.equal((await c.ticker.tick()).decision?.source, 'farm-builder-stop')
  assert.equal(c.ctx.castleGoalIdx, -1)
  assert.equal(c.bot.placed.length, 0)
  flight.reject(new Error('build-stall'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(farm.state.buildCellsInFlight, false)
  assert.equal(farm.state.buildBatchStrikes, undefined)
  assert.equal(c.ctx.stepStatus, 'running')
  assert.equal((await c.ticker.tick()).decision?.action, 'castle')
  assert.ok(c.ctx.castleGoalIdx >= 0)
  assert.equal(stops.mock.callCount(), 1)
})

test('stop, park and forget retain the farm, and an addressed private castle leaves its priority alone', async t => {
  const { client } = setup(t)
  const c = client(names[0])
  const items = c.bot.inventory.items()
  c.bot.inventory.items = () => [...items, { name: 'oak_planks', count: 64 }] // h0lo.52/57: a farmbuild short of the next cells' planks yields to gather
  c.say('build farm')
  c.ctx.farmBuild.site = { x: 180, y: 64, z: 75 }
  c.say(order)
  const id = c.ctx.castle.fleetId
  c.say('stop')
  assert.equal((await c.ticker.tick()).decision?.action, 'idle')
  c.say('castle stop')
  c.say('go work')
  assert.equal((await c.ticker.tick()).decision?.action, 'farmbuild')
  c.say('castle go')
  assert.equal((await c.ticker.tick()).decision?.action, 'castle')
  assert.equal(c.ctx.castle.fleetId, id)
  c.say('castle forget')
  assert.equal((await c.ticker.tick()).decision?.action, 'farmbuild')
  c.say(c.bot.username + ': ' + order)
  assert.ok(c.ctx.castle && !c.ctx.castle.fleetId)
  assert.equal((await c.ticker.tick()).decision?.action, 'farmbuild')
})

function prepWorld(t) {
  const { client, blocks } = setup(t)
  const c = client(names[0])
  const speaker = c.bot.players[owner].entity
  const v = blueprint.BLUEPRINT_VERSION
  const { site, rot } = require('../src/chat').castleSite(speaker.position, speaker.yaw, v)
  const pos = (x, z, y = 0) => {
    const p = blueprint.rotatePlan([{ dx: x, dy: y, dz: z, kind: 'air' }], rot, v)[0]
    return new Vec3(site.x + p.dx, site.y + p.dy, site.z + p.dz)
  }
  const put = (p, name) => blocks.set(key(p), name)
  const trail = []
  const shovel = { name: 'stone_shovel', count: 1 }
  c.bot.heldItem = shovel
  c.bot.inventory.items = () => [c.item, shovel]
  c.bot.dig = async (b, forceLook, face, canDig) => {
    assert.equal(canDig ? canDig() : true, true, 'cell still safe at the interaction boundary')
    trail.push(key(b.position))
    put(b.position, 'air')
  }
  const tick = async () => {
    c.activate()
    const action = (await c.ticker.tick()).decision?.action
    await new Promise(resolve => setImmediate(resolve))
    return action
  }
  return { c, pos, put, trail, tick, site, rot }
}

test('fleet prep leaves a protected yard contour and unsupported log, clears a safe wall cell and places the body', async t => {
  const { c, pos, put, trail, tick, site } = prepWorld(t)
  const yard = pos(1, 1), log = pos(1, 2), dig = pos(11, 7)
  put(yard, 'grass_block')
  put(log, 'oak_log')
  put(dig, 'grass_block')
  c.say('build castle')
  assert.deepEqual(c.ctx.castle.site, site)
  c.bot.entity.position = dig.offset(1.5, 0, 0.5)
  for (let i = 0; i < 20 && !c.bot.placed.length; i++) await tick()
  assert.deepEqual(trail, [key(dig)])
  assert.equal(c.bot.blockAt(yard).name, 'grass_block')
  assert.equal(c.bot.blockAt(log).name, 'oak_log')
  assert.equal(c.ctx.castle.phase, 'body')
  assert.ok(c.bot.placed.length > 0, c.ctx.castle.status)
})

for (const material of ['oak_log', 'dirt']) test(`four fleet workers spread across independent prep heads and keep a viable approach (${material})`, async t => {
  const { client, blocks } = setup(t)
  const members = names.map(client)
  const reporter = members[0].bot.players[owner].entity
  const v = blueprint.BLUEPRINT_VERSION
  const { site, rot } = require('../src/chat').castleSite(reporter.position, reporter.yaw, v)
  const pos = (x, z) => {
    const p = blueprint.rotatePlan([{ dx: x, dy: 0, dz: z, kind: 'air' }], rot, v)[0]
    return new Vec3(site.x + p.dx, site.y, site.z + p.dz)
  }
  const roots = [11, 15, 19, 23].map(x => pos(x, 7))
  for (const root of roots) {
    blocks.set(key(root), material)
    if (material === 'oak_log') blocks.set(key(root.offset(0, 1, 0)), material)
    blocks.set(key(root.offset(0, 2, 0)), 'oak_leaves')
  }
  const from = pos(17, 15).offset(0.5, 0, 0.5)
  for (const member of members) {
    member.bot.entity.position = from.clone()
    member.say('build castle')
    member.activate()
    assert.equal((await member.ticker.tick()).decision?.action, 'castle')
  }
  const goalOf = member => member.bot.pathfinder.goal
  assert.deepEqual(new Set(members.map(member => key(goalOf(member)))), new Set(roots.map(key)),
    'every member approaches a different column head, with upper logs waiting')
  assert.ok(members.every(member => member.ctx.castle.phase === 'prep'))

  const last = members.at(-1), approach = goalOf(last)
  const activeIdx = last.ctx.castleCell.idx
  const closer = roots.find(root => key(root) !== key(approach))
  last.bot.entity.position = closer.offset(0.5, 0, 3.5)
  last.activate()
  await last.ticker.tick()
  assert.equal(goalOf(last), approach, 'a different nearest head must not replace the live approach')
  assert.equal(last.ctx.castleCell.idx, activeIdx)

  // A flee goal can end while the previous approach is still pinned.
  last.bot.entity.position = from.clone()
  last.ctx.fleetCreeper = { x: approach.x, z: approach.z, radius: 3, until: Date.now() + 30000 }
  await last.ticker.tick()
  assert.notEqual(last.ctx.castleCell.idx, activeIdx, 'choose another column after fleeing')
  last.ctx.fleetCreeper.until = 0
  last.ctx.castleCell = null
  last.bot.entity.position = from.clone()
  await last.ticker.tick()
  assert.equal(last.ctx.castleCell.idx, activeIdx, 'expired danger restores normal ranking')

  last.ctx.castle.blocked[`${v}:${activeIdx}`] = { tries: 1, until: Date.now() + 30000 }
  last.bot.entity.position = from.clone()
  await last.ticker.tick()
  assert.notEqual(last.ctx.castleCell.idx, activeIdx, 'a target in backoff releases the approach')
  assert.ok(roots.some(root => key(root) === key(goalOf(last))), 'the first block still gates its entire column')

  // An expired noPath must not send the fourth worker back to the same
  // column while three untried heads remain.
  last.ctx.castle.blocked[`${v}:${activeIdx}`] = { why: 'unreachable', tries: 1, until: 0 }
  last.ctx.castleCell = null
  last.bot.entity.position = from.clone()
  await last.ticker.tick()
  assert.notEqual(last.ctx.castleCell.idx, activeIdx, 'prefer fresh work before repeating noPath')

  const retry = last.ctx.castle.blocked[`${v}:${activeIdx}`]
  retry.retired = true
  last.ctx.castleCell = null
  last.bot.entity.position = new Vec3(approach.x + 1.5, approach.y, approach.z + 0.5)
  assert.equal(castle.peek(last.bot, last.ctx.castle, Date.now(), last.ctx).cell?.idx, activeIdx,
    'take a retired cut now in reach before walking to fresh distant heads')
  last.bot.entity.position = from.clone()

  // Only this member is ticking now. A peer may have completed the other
  // columns, or the roster may retain idle members after they stop work.
  for (const root of roots) {
    if (root === closer) continue
    blocks.set(key(root), 'air')
    blocks.set(key(root.offset(0, 1, 0)), 'air')
  }
  last.bot.entity.position = from.clone()
  await last.ticker.tick()
  assert.equal(key(goalOf(last)), key(closer), 'the last viable head is usable from any roster slot')
  const stuck = last.ctx.castleCell
  const stuckKey = `${v}:${stuck.idx}`
  last.ctx.castle.blocked[stuckKey] = { retired: true, why: 'unreachable', tries: 16, until: 0 }
  last.bot.entity.position = from.clone()
  assert.notEqual(castle.peek(last.bot, last.ctx.castle, Date.now(), last.ctx).cell?.idx, stuck.idx,
    'an expired timer cannot keep sending every worker to a retired, distant target')
  // B2 stood two blocks west and six below the oak at 172,70,13.
  last.bot.entity.position = closer.offset(-1.6, -6, 0.3)
  assert.notEqual(castle.peek(last.bot, last.ctx.castle, Date.now(), last.ctx).cell?.idx, stuck.idx,
    'placement approach range does not put a retired cut within digging reach')
  await last.ticker.tick()
  assert.equal(last.ctx.castle.phase, "prep", "a retired required column is still pending")
  last.bot.entity.position = closer.offset(1.5, 0, 0.5)
  assert.equal(castle.peek(last.bot, last.ctx.castle, Date.now(), last.ctx).cell?.idx, stuck.idx,
    'a worker actually within reach can finish the target')
  delete last.ctx.castle.blocked[stuckKey]
  if (material === 'dirt') return // Only stacked trunks need the axe checks below.
  const axe = { name: 'stone_axe', count: 1 }
  last.bot.entity.position = closer.offset(1.5, 0, 0.5)
  last.bot.heldItem = axe
  last.bot.inventory.items = () => [last.item, axe]
  last.bot.dig = async (block, _forceLook, _face, canDig) => {
    assert.equal(key(block.position), key(closer))
    assert.equal(canDig(), true)
    blocks.set(key(block.position), 'air')
  }
  await last.ticker.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(last.bot.blockAt(closer).name, 'air')
  assert.equal(last.bot.blockAt(closer.offset(0, 1, 0)).name, 'oak_log')
})

test('fleet prep clears a required building log and foreign chest (contents kept), holds an occupied cell and resumes', async t => {
  const { c, pos, put, trail, tick } = prepWorld(t)
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const log = pos(7, 7), safe = pos(11, 7), chest = pos(11, 8)
  put(log, 'oak_log')
  put(safe, 'grass_block')
  c.say('build castle')
  c.bot.entity.position = safe.offset(1.5, 0, 0.5)
  put(chest, 'chest') // another player edits the accepted site
  // qxql.127.15 owner rule: no protected blocks, no endless wait. The chest
  // is emptied into the pack before it is dug; stow() puts both back nearby.
  const loot = { name: 'diamond', type: 9001, metadata: 0, count: 3 }
  let inside = [loot]
  c.bot.openContainer = async b => {
    assert.equal(key(b.position), key(chest))
    return { containerItems: () => inside, withdraw: async () => { inside = [] }, close () {} }
  }
  const st = c.ctx.castle
  let logCarried = false
  for (let i = 0; i < 10 && !trail.includes(key(chest)); i++) {
    await tick()
    if (c.ctx.castleCarry?.name !== 'oak_log') continue
    logCarried = true // the building log is carried for restoring; skip its stow here
    c.ctx.castleCarry = null
    c.ctx.castlePickup = null
    t.mock.timers.tick(100000)
  }
  assert.ok(logCarried)
  assert.deepEqual(new Set(trail), new Set([key(log), key(safe), key(chest)]), st.status)
  assert.deepEqual(c.ctx.castleCarry.items.map(it => it.name), ['diamond', 'chest'], 'contents carried, never destroyed')
  c.ctx.castleCarry = null
  c.ctx.castlePickup = null
  assert.ok(!c.bot.chats.some(m => m.includes('site ready')))
  c.bot.entity.position = safe.offset(1.5, 0, 0.5)
  put(chest, 'grass_block')
  c.bot.players.Visitor = { entity: { position: chest.offset(0.5, 1, 0.5) } }
  t.mock.timers.tick(100000)
  await tick()
  assert.ok(st.status.includes('(occupied)'), st.status)
  assert.equal(trail.length, 3)
  assert.equal(st.phase, 'prep')
  delete c.bot.players.Visitor
  c.bot.entity.position = chest.offset(1.5, 0, 0.5)
  t.mock.timers.tick(100000)
  for (let i = 0; i < 20 && st.phase === 'prep'; i++) await tick()
  assert.deepEqual(trail.slice(3), [key(chest)])
  assert.equal(st.phase, 'body')
  assert.ok(c.bot.placed.length > 0)
})

test('fleet prep reserves the torch item dropped by a wall torch', async t => {
  const { c, pos, put, trail, tick } = prepWorld(t)
  const wall = pos(11, 7)
  put(wall, 'grass_block')
  c.say('build castle')
  put(wall, 'wall_torch')
  c.bot.entity.position = wall.offset(1.5, 0, 0.5)
  for (let i = 0; i < 10 && !trail.includes(key(wall)); i++) await tick()
  assert.equal(c.ctx.castleCarry?.name, 'torch')
  assert.equal(c.ctx.castleCarry.items[0].name, 'torch')
})

test('fleet prep clears a foreign bed from a required cell and restores it outside the castle', async t => {
  const { c, pos, put, trail, tick, site } = prepWorld(t)
  const bed = pos(11, 7)
  put(bed, 'grass_block')
  c.say('build castle')
  put(bed, 'red_bed') // another player edits the accepted site
  c.bot.entity.position = bed.offset(1.5, 0, 0.5)
  for (let i = 0; i < 10 && !trail.includes(key(bed)); i++) await tick()
  assert.deepEqual(trail, [key(bed)], c.ctx.castle.status)
  assert.equal(c.ctx.castleCarry?.name, 'red_bed')
  c.ctx.castlePickup = null
  const bedItem = { name: 'red_bed', type: 9002, count: 1 }
  c.bot.inventory.items = () => [c.item, bedItem]
  let held = null
  c.bot.equip = async it => { held = it }
  c.bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face)
    c.bot.placed.push(p)
    put(p, held.name)
  }
  const before = c.bot.placed.length
  for (let i = 0; i < 20 && c.ctx.castleCarry; i++) {
    const at = c.ctx.castleCarry.at
    if (at) c.bot.entity.position = new Vec3(at.x + 1.5, at.y, at.z + 0.5)
    await tick()
  }
  assert.equal(c.ctx.castleCarry, null)
  const spot = c.bot.placed.slice(before).find(p => c.bot.blockAt(p).name === 'red_bed')
  assert.ok(spot, 'the bed stands again nearby')
  assert.ok(!blueprint.inFootprint({ site, rot: c.ctx.castle.rot, blueprintVersion: c.ctx.castle.blueprintVersion }, spot))
  // qxql.127.20: a bed needs its second column free whichever way it faces.
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) assert.equal(c.bot.blockAt(spot.offset(dx, 0, dz)).name, 'air')
})

test('qxql.127.20: a bed stow spot needs its second column free', async t => {
  const { c, put } = prepWorld(t)
  c.say('build castle')
  const { stowSpot } = require('../src/behaviours/castle')
  const one = stowSpot(c.bot, c.ctx.castle, null, 'chest')
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1]]) put(new Vec3(one.x + dx, one.y, one.z + dz), 'stone')
  assert.deepEqual(stowSpot(c.bot, c.ctx.castle, null, 'chest'), one)
  const bed = stowSpot(c.bot, c.ctx.castle, null, 'red_bed')
  assert.notDeepEqual(bed, one)
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) assert.equal(c.bot.blockAt(new Vec3(bed.x + dx, bed.y, bed.z + dz)).name, 'air')
})

test('qxql.127.20: a full pack does not dig a required foreign bed (the drop would lie on the ground)', async t => {
  const { c, pos, put, trail, tick } = prepWorld(t)
  const bed = pos(11, 7)
  put(bed, 'grass_block')
  c.say('build castle')
  put(bed, 'red_bed')
  c.bot.entity.position = bed.offset(1.5, 0, 0.5)
  c.bot.inventory.emptySlotCount = () => 0
  const items = c.bot.inventory.items
  c.bot.inventory.items = () => [...items(), { name: 'red_bed', count: 1, stackSize: 1 }] // beds do not stack
  for (let i = 0; i < 5; i++) await tick()
  assert.deepEqual(trail, [])
  assert.equal(c.ctx.castleCarry ?? null, null)
})

test('qxql.127.20: a required cell whose terrain keeps coming back becomes a gap, prep never waits on it', async t => {
  const { c, pos, put, trail, tick } = prepWorld(t)
  const cell = pos(11, 7)
  put(cell, 'grass_block')
  c.say('build castle')
  c.bot.entity.position = cell.offset(1.5, 0, 0.5)
  c.bot.dig = async () => {} // keep the cell for the first read
  await tick()
  const idx = c.ctx.castlePrep.list.find(x => key(x) === key(cell)).idx
  c.ctx.castlePrepRecur.n[idx] = 2 // dug twice, came back twice
  c.ctx.castlePrep = null
  c.bot.dig = async b => { trail.push(key(b.position)) }
  for (let i = 0; i < 20 && c.ctx.castle.phase === 'prep'; i++) await tick()
  assert.deepEqual(trail, [])
  assert.notEqual(c.ctx.castle.phase, 'prep', c.ctx.castle.status)
})

test('unfunded fleet prep waits for fill and a newly flooded required cell stays blocked', async t => {
  const { c, pos, put, trail, tick } = prepWorld(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const wall = pos(11, 7)
  const footing = wall.offset(0, -1, 0)
  put(footing, 'air')
  c.say('build castle')
  c.bot.entity.position = wall.offset(1.5, 0, 0.5)
  c.bot.inventory.items = () => [{ name: 'stone_pickaxe', count: 1 }]
  assert.equal(await tick(), 'castlefetch')
  assert.equal(c.ctx.castle.phase, 'prep')
  assert.equal(c.bot.placed.length, 0)
  c.bot.inventory.items = () => [c.item]
  put(wall, 'water')
  t.mock.timers.tick(100000)
  await tick()
  assert.equal(c.ctx.castle.phase, 'prep')
  assert.ok(c.ctx.castle.status.includes('water') && c.ctx.castle.status.includes('(liquid)'), c.ctx.castle.status)
  put(wall, 'air')
  t.mock.timers.tick(100000)
  for (let i = 0; i < 20 && c.ctx.castle.phase === 'prep'; i++) await tick()
  assert.equal(c.bot.blockAt(footing).name, 'cobblestone')
  assert.deepEqual(trail, [])
  assert.equal(c.ctx.castle.phase, 'body')
})

test('a fleet dig rechecks tree evidence at dispatch even when the log name is unchanged', async t => {
  const { c, pos, put, tick } = prepWorld(t)
  const log = pos(11, 7), crown = log.offset(0, 2, 0)
  put(log, 'oak_log')
  put(log.offset(0, 1, 0), 'oak_log')
  put(crown, 'oak_leaves')
  c.say('build castle')
  c.bot.entity.position = log.offset(1.5, 0, 0.5)
  const axe = { name: 'stone_axe', count: 1 }
  c.bot.heldItem = axe
  c.bot.inventory.items = () => [c.item, axe]
  let checked = false
  c.bot.dig = async (b, forceLook, face, canDig) => {
    assert.equal(key(b.position), key(log))
    assert.equal(canDig(), true)
    put(crown, 'air')
    assert.equal(canDig(), false)
    checked = true
    throw Object.assign(new Error('superseded'), { code: 'STALE_INTERACTION' })
  }
  for (let i = 0; i < 5 && !checked; i++) await tick()
  assert.ok(checked)
  assert.equal(c.bot.blockAt(log).name, 'oak_log')
  // qxql.127.15: a required building log no longer holds prep; it is cleared.
  let cleared = false
  c.bot.dig = async (b, forceLook, face, canDig) => {
    assert.equal(key(b.position), key(log))
    assert.equal(canDig(), true)
    put(log, 'air')
    cleared = true
  }
  for (let i = 0; i < 5 && !cleared; i++) await tick()
  assert.ok(cleared, c.ctx.castle.status)
})

test('a below-feet trap does not mask protection on a required prep log', async t => {
  const { c, pos, put, tick, trail } = prepWorld(t)
  const log = pos(7, 7)
  put(log, 'oak_log')
  c.say('build castle')
  c.bot.entity.position = log.offset(0.5, 1, 0.5)
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1]]) put(log.offset(dx, 1, dz), 'oak_planks')
  const block = c.bot.blockAt(log)
  const { denyReason, protectedReason } = require('../src/behaviours/util')
  assert.equal(denyReason(c.bot, block, c.ctx), 'below-feet')
  assert.equal(protectedReason(c.bot, block, c.ctx), 'protected')
  await tick()
  // qxql.127.15: the protected log is a clearance target, never dug from above.
  assert.deepEqual(trail, [])
  assert.equal(c.ctx.castlePrep.list.find(x => key(x) === key(log))?.clearance, true)
  assert.equal(c.ctx.castle.phase, 'prep')
})

// Scale and entrance orientation from the held project; translate the world
// to the test origin. The bridge deck below the raised yard still needs prep.
function heldGroundCourse(t, yaw = Math.PI, workers = 1) {
  const { client, blocks } = setup(t)
  const members = names.slice(0, workers).map(client)
  const [c] = members
  for (const member of members) {
    member.bot.players[owner].entity.yaw = yaw
    member.say('build castle 80')
  }
  const st = c.ctx.castle
  const pos = (dx, dy, dz) => {
    const p = blueprint.rotatePlan([{ dx, dy, dz, kind: 'air' }], st.rot, st.blueprintVersion)[0]
    return new Vec3(st.site.x + p.dx, st.site.y + p.dy, st.site.z + p.dz)
  }
  // These worlds test held prep: each blocker stays a prep cell in backoff.
  const put = (p, name) => {
    for (const m of members) holdPrep(m.ctx.castle, p, name !== 'air')
    blocks.set(key(p), name)
  }
  const log = pos(27, -1, 1), yard = pos(27, 0, 5), ground = pos(13, -1, 13)
  put(log, 'oak_log')
  put(yard, 'grass_block')
  put(ground, 'grass_block')
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const stones = cells.filter(c => c.kind === 'stone' && c.y === st.site.y)
  for (const c of stones.slice(-7)) put(c, 'chest')
  const dependent = stones.at(-8)
  const raised = new Vec3(dependent.x, dependent.y + 1, dependent.z)
  while (at.has(key(raised))) raised.y++
  put(raised, 'grass_block') // a protected above-grade cut in an otherwise open stone column
  const tick = async () => {
    const action = (await c.ticker.tick()).decision?.action
    await new Promise(resolve => setImmediate(resolve))
    return action
  }
  return { c, st, ground, log, yard, pos, put, tick, stones, dependent, members }
}

const lineFormation = [[13, 7], [13, 8], [13, 9], [13, 10]]
const placementFormations = {
  line: lineFormation,
  'reversed line': [...lineFormation].reverse(),
  compact: [[13, 9], [14, 9], [13, 10], [14, 10]],
}
for (const [shape, positions] of Object.entries(placementFormations)) for (const yaw of [Math.PI, Math.PI / 2]) {
  test(`supplied fleet workers spread independent masonry placements in ${shape} at yaw ${yaw}`, async t => {
    const { st, yard, pos, members } = heldGroundCourse(t, yaw, names.length)
    const { promise: deliver, resolve: deliverAll } = Promise.withResolvers()
    t.after(deliverAll)
    const pending = new Map()
    for (const [i, member] of members.entries()) {
      const { bot } = member
      const [x, z] = positions[i]
      bot.entity.position = pos(x, 0, z).offset(0.5, 0, 0.5)
      bot.entity.onGround = true
      for (const other of members) {
        if (other !== member) bot.players[other.bot.username] = { username: other.bot.username, entity: other.bot.entity }
      }
      const blockAt = bot.blockAt.bind(bot)
      bot.blockAt = p => {
        const block = blockAt(p)
        return { ...block, shapes: block.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
      }
      const place = bot.placeBlock.bind(bot)
      bot.placeBlock = async (ref, face, { canPlace }) => {
        pending.set(member, key(ref.position.plus(face)))
        await deliver
        if (canPlace()) await place(ref, face)
      }
    }
    const tickMember = async member => {
      member.activate()
      assert.equal((await member.ticker.tick()).decision?.action, 'castle')
      await new Promise(resolve => setImmediate(resolve))
    }
    const plan = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
    for (const member of members) await tickMember(member)
    const targetKey = member => {
      const walk = member.ctx.fleetCastleWalk
      return walk ? key(plan.cells[walk.stone]) : pending.get(member)
    }
    const picks = members.map(targetKey)
    assert.ok(picks.every(Boolean))
    assert.equal(new Set(picks).size, members.length, 'all admitted placement targets differ before any block is laid')
    const stands = members.map(member => key(member.ctx.fleetCastleWalk?.goal || member.bot.entity.position))
    assert.equal(new Set(stands).size, members.length, 'workers do not queue for the same stance')
    for (const member of members) {
      const walk = member.ctx.fleetCastleWalk
      if (!walk) continue
      const goal = walk.goal
      await tickMember(member)
      assert.equal(member.ctx.fleetCastleWalk?.goal, goal, 'a valid same-generation approach stays pinned')
      member.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
    }
    for (const [i, member] of members.entries()) {
      if (!pending.has(member)) await tickMember(member)
      assert.equal(pending.get(member), picks[i])
    }
    // Let each delayed adapter commit against one shared physical world.
    deliverAll()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(new Set(members.flatMap(member => member.bot.placed.map(key))), new Set(picks))
    assert.equal(members.reduce((n, member) => n + member.bot.placed.length, 0), members.length)
    assert.equal(members[0].bot.blockAt(yard).name, 'grass_block')
    assert.ok(members.every(member => member.ctx.castle.phase === 'prep'))
  })
}

test('one active fleet worker falls back to the lone viable cell and revalidates it before placing', async t => {
  const { pos, put, stones, members, yard } = heldGroundCourse(t, Math.PI, names.length)
  const { bot, ctx, ticker, activate } = members.at(-1)
  const st = ctx.castle
  const origin = pos(13, 0, 7).offset(0.5, 0, 0.5)
  bot.entity.position = origin.clone()
  bot.entity.onGround = true
  const blockAt = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const block = blockAt(p)
    return { ...block, shapes: block.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  activate()
  const target = castle.peek(bot, st, Date.now(), ctx).independent.cell
  assert.ok(stones.some(c => c.idx === target.idx))
  for (const other of stones) if (other.idx !== target.idx) put(other, 'chest')
  const peer = members[0].bot.username
  // This visible roster slot is still parked, including when it occupies a
  // selected stance. The last slot can work outside its preferred cells.
  bot.players[peer] = { username: peer, entity: { position: origin.offset(-4, 0, 0) } }
  const tick = async () => {
    assert.equal((await ticker.tick()).decision?.action, 'castle')
    await new Promise(resolve => setImmediate(resolve))
  }
  await tick()
  const first = ctx.fleetCastleWalk
  assert.equal(first?.stone, target.idx)
  const block = new Vec3(first.goal.x + 0.5, first.goal.y, first.goal.z + 0.5)
  bot.players[peer] = { username: peer, entity: { position: block } }
  await tick()
  assert.notEqual(bot.pathfinder.goal, first.goal, 'a visible peer invalidates the occupied approach')
  assert.deepEqual(bot.placed, [])
  bot.players[peer].entity.position = origin.offset(-4, 0, 0)
  for (let i = 0; i < 6 && !ctx.fleetCastleWalk; i++) await tick()
  const goal = ctx.fleetCastleWalk?.goal
  assert.ok(goal)
  bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  const place = bot.placeBlock.bind(bot)
  let checked = false
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.equal(key(ref.position.plus(face)), key(target))
    assert.ok(canPlace())
    put(target, 'chest')
    assert.equal(canPlace(), false, 'a peer or player can fill the cell during adapter delay')
    checked = true
  }
  await tick()
  assert.ok(checked)
  assert.deepEqual(bot.placed, [])
  assert.equal(bot.blockAt(target).name, 'chest')
  put(target, 'air')
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace())
    await place(ref, face)
  }
  for (let i = 0; i < 4 && !bot.placed.length; i++) await tick()
  assert.deepEqual(bot.placed.map(key), [key(target)])
  assert.equal(bot.blockAt(yard).name, 'grass_block')

  put(target, 'air')
  let preempted = false
  bot.placeBlock = async (_ref, _face, { canPlace }) => {
    assert.ok(canPlace())
    ticker.stop()
    assert.equal(canPlace(), false, 'stop releases the placement before adapter commit')
    preempted = true
  }
  for (let i = 0; i < 4 && !preempted; i++) await tick()
  assert.ok(preempted)
  assert.equal(bot.blockAt(target).name, 'air')
  assert.equal(bot.placed.length, 1)
})

function optionalYardFill(t, depth = 5) {
  const world = heldGroundCourse(t)
  const { c, st, put, pos } = world
  const pit = pos(52, -depth, 44)
  for (let dy = 0; dy < depth; dy++) put(pit.offset(0, dy, 0), 'air')
  put(pit.offset(0, -1, 0), 'stone')
  c.bot.entity.position = pos(13, 0, 12).offset(0.5, 0, 0.5)
  const face = [[0, 0, 0, 1, 1, 1]]
  const read = c.bot.blockAt.bind(c.bot)
  c.bot.blockAt = p => { const b = read(p); return { ...b, shapes: b.boundingBox === 'block' ? face : [] } }
  const prep = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  const fill = prep.find(cell => key(cell) === key(pit))
  assert.ok(fill?.optionalYard && fill.prep === 'fill')
  return { ...world, pit, fill }
}

test('funded permanent work runs ahead of an optional yard fill in the work ticker', async t => {
  const { c, st, pit, tick } = optionalYardFill(t)
  assert.equal(castle.menuFact(c.bot, c.ctx), 'clear')
  assert.equal(c.ctx.castleWord.kind, 'stone')
  for (let i = 0; i < 5 && !c.bot.placed.length; i++) await tick()
  assert.equal(c.bot.placed.length, 1, st.status)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  assert.equal(at.get(key(c.bot.placed[0]))?.kind, 'stone')
  assert.equal(c.bot.blockAt(pit).name, 'air')
  assert.equal(st.phase, 'prep')
})

for (const prep of ['cut', 'log']) test(`an active yard ${prep} keeps its bounded approach when wall work becomes funded`, t => {
  const { c, st, put, pos } = optionalYardFill(t)
  const top = pos(51, prep === 'log' ? 10 : 1, 44)
  if (prep === 'log') {
    put(top, 'oak_log')
    put(top.offset(0, 1, 0), 'oak_leaves')
  } else {
    put(top, 'cobblestone')
    c.ctx.placedByBot = new Set([key(top)])
  }
  holdPrep(st, top, false)
  const target = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  assert.ok(target?.optionalYard && target.prep === prep)
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.ok(pick().independent.funded)
  c.ctx.castleCell = { idx: target.idx, ticks: 2 }
  assert.equal(pick().cell?.idx, target.idx)
  c.ctx.castleCell.ticks = 20
  assert.ok(pick().independent.funded)
})

test('an active yard fill gets a bounded approach before newly funded masonry pulls the worker away', t => {
  const { c, st, fill } = optionalYardFill(t, 1)
  c.bot.inventory.items = () => [c.item, { name: 'dirt', count: 40 }]
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.ok(pick().independent.funded)
  c.ctx.castleCell = { idx: fill.idx, ticks: 2 }
  assert.equal(pick().cell?.idx, fill.idx)
  c.ctx.castleCell.ticks = 20
  assert.ok(pick().independent.funded)
})

test('four deep pits do not send a grading worker back to a suspended oak before a shallow fill', t => {
  const { c, st, put, pos, fill } = optionalYardFill(t, 1)
  const top = pos(51, 7, 44)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  holdPrep(st, top, false)
  for (const x of [40, 43, 46, 49]) {
    for (let y = -5; y < 0; y++) put(pos(x, y, 44), 'air')
    put(pos(x, -6, 44), 'stone')
  }
  castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  c.item.count = 24
  c.bot.inventory.items = () => [c.item, { name: 'dirt', count: 40 }]
  c.ctx.stepFail = { castlefetch: { kinds: { stone: Date.now() } } }
  c.ctx.castlePrep.optionalFillCursor = 1
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx).cell.idx
  assert.equal(pick(), fill.idx)
})

test('a suspended yard log yields to verified grading during stone cooldown and stays pending', t => {
  const { c, st, put, pos, fill } = optionalYardFill(t, 1)
  const top = pos(51, 7, 44)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  holdPrep(st, top, false)
  const log = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  c.item.count = 24
  c.bot.inventory.items = () => [c.item, { name: 'dirt', count: 40 }]
  c.ctx.stepFail = { castlefetch: { kinds: { stone: Date.now() } } }
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx).cell.idx
  assert.equal(pick(), fill.idx)
  c.bot.entity.position = top.offset(1.5, -2, 0.5)
  assert.equal(pick(), log.idx)
})

test('a fresh worker avoids a distant suspended yard oak even before backoff', t => {
  const { c, st, put, pos } = optionalYardFill(t)
  const top = pos(51, 10, 44)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  const log = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  assert.ok(log?.optionalYard)
  holdPrep(st, top, false)
  c.item.count = 0
  c.ctx.stepFail = { castlefetch: { kinds: { stone: Date.now() } } }
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.notEqual(pick().cell?.idx, log.idx)
  assert.ok(pick().cells.some(cell => cell.idx === log.idx))
  c.bot.entity.position = top.offset(1.5, -2, 0.5)
  assert.equal(pick().cell?.idx, log.idx)
})

test('a twice missed high required oak waits for an elevated worker after backoff', t => {
  const { c, st, put, pos } = heldGroundCourse(t)
  const top = pos(13, 10, 13)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  const log = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  assert.ok(log && !log.optionalYard)
  holdPrep(st, top, false)
  c.item.count = 0
  c.ctx.stepFail = { castlefetch: { kinds: { stone: Date.now() } } }
  st.blocked[`${st.blueprintVersion}:${log.idx}`] = { why: 'unreachable', tries: 2, until: 0 }
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.notEqual(pick().cell?.idx, log.idx)
  assert.ok(pick().cells.some(cell => cell.idx === log.idx))
  c.bot.entity.position = pos(30, 6, 12).offset(0.5, 0, 0.5)
  assert.notEqual(pick().cell?.idx, log.idx, 'standing on a distant wall does not raise the ground under the log')
  c.bot.entity.position = top.offset(1.5, -2, 0.5)
  assert.equal(pick().cell?.idx, log.idx)
})

test('a twice missed high yard oak waits for an elevated worker after backoff', t => {
  const { c, st, put, pos } = optionalYardFill(t)
  const top = pos(51, 10, 44)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  const log = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  assert.ok(log?.optionalYard)
  holdPrep(st, top, false)
  c.item.count = 0
  c.ctx.stepFail = { castlefetch: { kinds: { stone: Date.now() } } }
  st.blocked[`${st.blueprintVersion}:${log.idx}`] = { why: 'unreachable', tries: 2, until: 0 }
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.notEqual(pick().cell?.idx, log.idx)
  assert.ok(pick().cells.some(cell => cell.idx === log.idx))
  c.bot.entity.position = top.offset(1.5, -2, 0.5)
  assert.equal(pick().cell?.idx, log.idx)
})

test('a distant wall at canopy height does not reopen a failed high yard log', t => {
  const { c, st, put, pos } = optionalYardFill(t)
  const top = pos(51, 10, 44)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  holdPrep(st, top, false)
  const log = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  assert.ok(log?.optionalYard)
  const hold = st.blocked[`${st.blueprintVersion}:${log.idx}`] = { why: 'unreachable', tries: 2, until: 0 }
  const pick = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  c.ctx.castleCell = { idx: log.idx, ticks: 2 }
  c.bot.entity.position = pos(13, 5, 12).offset(0.5, 0, 0.5)
  assert.notEqual(pick().cell?.idx, log.idx)
  assert.equal(hold.retired, undefined)
  c.bot.entity.position = top.offset(1.5, -5, 0.5)
  assert.equal(pick().cell?.idx, log.idx)
})

test('restock masonry before the first distant yard log above grade reach', t => {
  const { c, st, put, pos } = optionalYardFill(t)
  const top = pos(51, 7, 44)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  const log = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  assert.ok(log?.optionalYard)
  c.item.count = 0
  holdPrep(st, top, false)
  const choice = castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.equal(choice.cell?.idx, undefined)
  assert.equal(choice.independent.cell.kind, 'stone')
  c.bot.entity.position = top.offset(1.5, -2, 0.5)
  assert.equal(castle.peek(c.bot, st, Date.now(), c.ctx).cell?.idx, log.idx)
})

test('restock masonry before repeating an unreachable optional canopy approach', async t => {
  const { c, st, put, pos, tick } = optionalYardFill(t)
  const top = pos(51, 4, 44)
  put(top, 'oak_log')
  put(top.offset(0, 1, 0), 'oak_leaves')
  const log = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true).find(cell => key(cell) === key(top))
  assert.ok(log?.optionalYard)
  c.item.count = 0
  const peek = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  holdPrep(st, top, false)
  assert.equal(peek().cell?.idx, log.idx)
  st.blocked[`${st.blueprintVersion}:${log.idx}`] = { why: 'unreachable', tries: 3, until: 0 }
  assert.equal(peek().cell, null)
  assert.equal(peek().independent.cell.kind, 'stone')
  assert.equal(castle.menuFact(c.bot, c.ctx), 'stone-none')
  assert.equal(await tick(), 'castlefetch')
  assert.equal(c.bot.blockAt(top).name, 'oak_log')
})

test('a required foundation fill still leads funded permanent work and optional grading', async t => {
  const { c, st, put, pos, tick } = optionalYardFill(t)
  const required = pos(13, -1, 13)
  put(required, 'air')
  castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  const choice = castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.equal(key(choice.cell), key(required))
  assert.equal(choice.cell.optionalYard, false)
  for (let i = 0; i < 5 && !c.bot.placed.length; i++) await tick()
  assert.equal(key(c.bot.placed[0]), key(required))
})

test('a retired deep foundation fill yields to masonry until a worker can reach down', t => {
  const { c, st, put, pos } = optionalYardFill(t)
  const pit = pos(13, -7, 13)
  for (let dy = 0; dy < 7; dy++) put(pit.offset(0, dy, 0), 'air')
  const prep = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  const fill = prep.find(cell => key(cell) === key(pit))
  assert.equal(fill.prep, 'fill')
  assert.equal(fill.optionalYard, false)
  const peek = () => castle.peek(c.bot, st, Date.now(), c.ctx).cell
  assert.equal(peek().idx, fill.idx)
  st.blocked[`${st.blueprintVersion}:${fill.idx}`] = { retired: true, why: 'unreachable', tries: 16, until: 0 }
  assert.equal(peek(), null)
  assert.equal(castle.peek(c.bot, st, Date.now(), c.ctx).independent.cell.kind, 'stone')
  assert.equal(st.phase, 'prep')
  c.bot.entity.position = pit.offset(0.5, 1, 0.5)
  assert.equal(peek().idx, fill.idx)
})

test('an available optional fill remains useful on reserves but its expired retirement never reclaims work', async t => {
  const { c, st, fill, pit, tick } = optionalYardFill(t, 1)
  c.item.count = 0
  assert.equal(castle.peek(c.bot, st, Date.now(), c.ctx).cell.idx, fill.idx)
  assert.equal(castle.menuFact(c.bot, c.ctx), 'stone-none', 'a reachable fill still allows the ordinary material request')
  c.item.count = 24
  c.bot.inventory.items = () => [c.item, { name: 'dirt', count: 40 }]
  assert.equal(castle.menuFact(c.bot, c.ctx), 'clear')
  assert.deepEqual(c.ctx.castleWord, { word: 'clear' }, 'the unfunded permanent work yields to a usable fill')
  assert.equal(castle.peek(c.bot, st, Date.now(), c.ctx).cell.idx, fill.idx)
  st.blocked[`${st.blueprintVersion}:${fill.idx}`] = { retired: true, tries: 8, ever: 8, why: 'unreachable', until: Date.now() - 1 }
  assert.equal(castle.menuFact(c.bot, c.ctx), 'stone-none')
  assert.equal(await tick(), 'castlefetch')
  assert.equal(c.bot.placed.length, 0)
  assert.equal(c.bot.blockAt(pit).name, 'air')
  assert.equal(st.blocked[`${st.blueprintVersion}:${fill.idx}`].ever, 8)
})

test('ordinary fleet work skips a deep optional fill without a dry reachable eye before using an alternate', async t => {
  const { c, st, pit, fill, put, pos, tick } = optionalYardFill(t)
  c.item.count = 24
  c.bot.inventory.items = () => [c.item, { name: 'dirt', count: 40 }]
  c.bot.entity.position = pit.offset(0.5, 5, 1.5)
  c.bot.entity.onGround = true
  const goals = []
  const setGoal = c.bot.pathfinder.setGoal.bind(c.bot.pathfinder)
  c.bot.pathfinder.setGoal = goal => { if (goal) goals.push(goal); setGoal(goal) }
  await tick()
  assert.ok(goals.every(g => !g.pos || key(g.pos) !== key(pit)))
  assert.notEqual(castle.peek(c.bot, st, Date.now(), c.ctx).cell?.idx, fill.idx)
  assert.equal(c.bot.blockAt(pit).name, 'air')

  // A second yard column offers a real top click from the loaded surface.
  const shallow = pos(52, -1, 42)
  put(shallow, 'air')
  c.ctx.step = 'castle'
  c.ctx.stepStatus = 'running'
  c.bot.entity.position = shallow.offset(0.5, 1, 1.5)
  castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  assert.equal(key(castle.peek(c.bot, st, Date.now(), c.ctx).cell), key(shallow))
  for (let i = 0; i < 5 && !c.bot.placed.length; i++) await tick()
  assert.deepEqual(c.bot.placed.map(key), [key(shallow)])
  assert.equal(c.bot.blockAt(pit).name, 'air')
})

test('a persisted active access job still runs before optional grading and funded structure', async t => {
  const { c, st, put, pos, tick } = optionalYardFill(t)
  const record = require('../src/fleet-access-record')
  c.bot.supportsGuardedDig = true
  const start = pos(38, 4, 26), along = new Vec3(-1, 0, 0), face = new Vec3(0, 0, -1)
  const job = record.publish(c.bot, st, {
    start, along, face, target: pos(34, 8, 27), stages: Array(3).fill('air'),
    kit: Array(3).fill({ material: 'dirt', state: 10 }),
  }, null)
  assert.ok(job)
  put(start.plus(along), 'chest') // a changed first step makes the access owner enter cleanup
  await tick()
  assert.equal(record.read(c.bot, st, job.id).mode, 'clean')
  assert.equal(c.bot.placed.length, 0)
  assert.equal(c.bot.blockAt(start.plus(along)).name, 'chest')
})

test('a high optional oak alone cannot hold the crew in prep after two failed approaches', async t => {
  const { client, blocks } = setup(t), c = client(names[0])
  c.bot.players[owner].entity.yaw = Math.PI
  c.say('build castle 80')
  const st = c.ctx.castle, top = new Vec3(st.site.x + 51, st.site.y + 10, st.site.z + 44)
  blocks.set(key(top), 'oak_log')
  blocks.set(key(top.offset(0, 1, 0)), 'oak_leaves')
  c.bot.entity.position = top.offset(0.5, -10, 0.5)
  const prep = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  assert.equal(prep.length, 1)
  assert.ok(prep[0].optionalYard)
  st.blocked[`${st.blueprintVersion}:${prep[0].idx}`] = { why: 'unreachable', tries: 2, until: 0 }
  await c.tickCastle()
  assert.equal(st.phase, 'body')
  assert.equal(c.bot.blockAt(top).name, 'oak_log')
})

test('sole retired optional grading leaves the fleet free to enter the body phase', async t => {
  const { client, blocks } = setup(t), c = client(names[0])
  c.bot.players[owner].entity.yaw = Math.PI
  c.say('build castle 80')
  const st = c.ctx.castle, pit = new Vec3(st.site.x + 52, st.site.y - 1, st.site.z + 44)
  blocks.set(key(pit), 'air')
  c.bot.entity.position = pit.offset(1.5, 1, 0.5)
  const prep = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  assert.equal(prep.length, 1)
  assert.ok(prep[0].optionalYard)
  st.blocked[`${st.blueprintVersion}:${prep[0].idx}`] = { retired: true, until: 0 }
  await c.tickCastle()
  assert.equal(st.phase, 'body')
  assert.equal(c.bot.blockAt(pit).name, 'air')
})

test('more unverified optional fills than the local checking budget do not hold prep', async t => {
  const { client, blocks } = setup(t), c = client(names[0])
  c.bot.players[owner].entity.yaw = Math.PI
  c.say('build castle 80')
  const st = c.ctx.castle
  const pits = [[40, 38], [43, 38], [46, 38], [40, 44], [43, 44], [46, 44], [49, 44], [52, 44]]
    .map(([dx, dz]) => new Vec3(st.site.x + dx, st.site.y - 5, st.site.z + dz))
  for (const pit of pits) for (let dy = 0; dy < 5; dy++) blocks.set(key(pit.offset(0, dy, 0)), 'air')
  c.bot.entity.position = pits[0].offset(0.5, 5, 1.5)
  c.bot.entity.onGround = true
  const full = [[0, 0, 0, 1, 1, 1]], read = c.bot.blockAt.bind(c.bot)
  c.bot.blockAt = p => { const b = read(p); return { ...b, shapes: b.boundingBox === 'block' ? full : [] } }
  const prep = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  assert.ok(prep.length > 4 && prep.every(p => p.optionalYard && p.prep === 'fill'))
  for (const cell of blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells) {
    if (['stone', 'planks', 'fence'].includes(cell.kind)) st.blocked[`${st.blueprintVersion}:${cell.idx}`] = { retired: true, until: 0 }
  }
  const choice = castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.equal(choice.waiting, null)
  assert.equal(choice.cell, null)
  await c.tickCastle()
  assert.equal(st.phase, 'body')
  assert.ok(pits.every(p => c.bot.blockAt(p).name === 'air'))
})

test('a stocked grade-post recipe keeps its short table trip through a changing surface forecast', async t => {
  const { c, st, pos, put, tick, pit, fill } = optionalYardFill(t)
  const { bot, ctx } = c
  bot.registry = require('minecraft-data')('26.1.2')
  require('../src/bridge/craft').installCraft(bot, () => {})
  const blockAt = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = blockAt(p)
    b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
    return b
  }
  const target = pos(17, 0, 0), stand = target.offset(0.5, 0, 2.5)
  const wood = { name: 'oak_planks', count: 365 }, fence = { name: 'oak_fence', count: 3 }
  const pack = [wood, { name: 'crafting_table', count: 1 }, { name: 'stick', count: 1 }, { name: 'dirt', count: 44 }]
  c.item.count = 23
  pack.push(c.item, { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 })
  bot.inventory.items = () => pack
  bot.equip = async item => { bot.heldItem = item }
  bot.entity.position = stand
  bot.entity.onGround = true
  const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  for (const cell of cells) if (['planks', 'fence'].includes(cell.kind) && key(cell) !== key(target)) {
    st.blocked[`${st.blueprintVersion}:${cell.idx}`] = { retired: true }
  }
  assert.equal(castle.menuFact(bot, ctx), 'fence-none', 'one in-pack recipe beats the optional yard fill')
  let calls = 0
  const fetch = require('../src/behaviours/castlefetch')
  t.mock.method(fetch.deps, 'craftItem', (body, facts, names, count) => {
    const plan = require('../src/behaviours/craftany').planCraft(body, facts, names, count)
    assert.ok(plan.ok && plan.target === 'oak_fence')
    if (++calls === 1) { facts.craftany = { plan }; return 'running' }
    wood.count -= 6 // enough boards for the first two sticks and one recipe
    pack.push(fence)
    facts.craftany = null
    return { done: true }
  })
  assert.equal(await tick(), 'castlefetch')
  assert.equal(calls, 1)
  const underway = ctx.castleFetch
  bot.entity.position = pos(13, 0, 12).offset(0.5, 0, 0.5)
  bot.entity.onGround = false // in transit to the table, no current fence approach
  c.item.count = 64
  assert.equal(castle.menuFact(bot, ctx), 'clear', 'ready permanent stone preempts the unfinished craft')
  c.item.count = 23
  assert.equal(castle.menuFact(bot, ctx), 'fence-none')
  assert.ok(ctx.castleWord.continuingCraft)
  const craft = underway.prepCraft
  const deadline = craft.until
  craft.until = Date.now() - 1
  assert.notEqual(castle.menuFact(bot, ctx), 'fence-none', 'an expired table walk releases the current forecast')
  craft.until = deadline
  ctx.stepGen++
  assert.notEqual(castle.menuFact(bot, ctx), 'fence-none', 'a preempted fetch cannot revive a craft')
  ctx.stepGen--
  put(target, fence.name)
  assert.notEqual(castle.menuFact(bot, ctx), 'fence-none', 'a peer completed the original post')
  put(target, 'air')
  wood.count = 6
  assert.notEqual(castle.menuFact(bot, ctx), 'fence-none', 'the recipe cannot spend the reserved wood')
  wood.count = 365
  st.blocked[`${st.blueprintVersion}:${fill.idx}`] = { retired: true }
  const access = require('../src/fleet-wall-access')
  const stairs = { funded: true, left: 4 }
  const proposed = t.mock.method(access, 'plan', () => stairs)
  assert.equal(castle.menuFact(bot, ctx), 'fence-none', 'a new temporary staircase can wait for the in-flight post recipe')
  assert.ok(proposed.mock.callCount() > 0)
  assert.equal(fetch.demand(bot, ctx).short, 1)
  assert.equal(await tick(), 'castlefetch')
  assert.equal(ctx.castleFetch, underway)
  assert.equal(calls, 2)
  proposed.mock.restore()
  bot.entity.position = stand
  bot.entity.onGround = true
  bot.placeBlock = async (ref, face, opts) => {
    assert.ok(opts.canPlace())
    assert.equal(key(ref.position.plus(face)), key(target))
    put(target, fence.name)
    fence.count--
  }
  for (let i = 0; i < 5 && bot.blockAt(target).name === 'air'; i++) await tick()
  assert.equal(bot.blockAt(target).name, 'oak_fence')
  assert.equal(bot.blockAt(pit).name, 'air')
})

test('held grade fence sources one usable post and requires a live interior exit at the click', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c
  bot.registry = require('minecraft-data')('26.1.2')
  require('../src/bridge/craft').installCraft(bot, () => {})
  const target = pos(17, 0, 0), support = target.offset(0, -1, 0), stand = target.offset(0, 0, 2)
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const apron = blueprint.blueprintOf(st.blueprintVersion).ENTRANCE
  const exit = pos(apron.dx, apron.dy, apron.dz)
  assert.equal(at.get(key(target)).kind, 'fence')
  const blockAt = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = blockAt(p)
    b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
    return b
  }
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  const wood = { name: 'oak_planks', count: 64 }, fence = { name: 'oak_fence', count: 3 }
  const pack = [c.item, wood, fence]
  bot.inventory.items = () => pack
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  assert.equal(ctx.castleWord.kind, 'stone', 'funded structural work still leads')
  for (const cell of cells) if (['stone', 'planks', 'fence'].includes(cell.kind) && key(cell) !== key(target)) {
    st.blocked[`${st.blueprintVersion}:${cell.idx}`] = { tries: 1, until: Date.now() + 600000 }
  }
  pack.splice(0, 3, wood)
  wood.count = 8
  assert.notEqual(castle.menuFact(bot, ctx), 'fence-none', 'reserve and workbench are funded before asking')
  wood.count = 64
  assert.equal(castle.menuFact(bot, ctx), 'fence-none')
  const fetch = require('../src/behaviours/castlefetch')
  assert.equal(fetch.demand(bot, ctx).short, 1)
  t.mock.method(fetch.deps, 'craftItem', (body, facts, names, count) => {
    const plan = require('../src/behaviours/craftany').planCraft(body, facts, names, count)
    assert.equal(plan.target, 'oak_fence')
    assert.ok(plan.ok && plan.requiresTable && plan.tableRecipe)
    assert.equal(plan.times * plan.recipe.result.count, 3)
    wood.count -= 10 // table, four sticks and first three posts
    pack.push(fence)
    return { done: true }
  })
  assert.equal(await tick(), 'castlefetch')
  assert.ok(pack.includes(fence))
  bot.equip = async item => { bot.heldItem = item }
  const caps = require('../src/fleet-cap-permit'), access = require('../src/fleet-access-record')
  let scope = null
  let reserved = new Set()
  t.mock.method(caps, 'read', () => scope)
  t.mock.method(access, 'snapshot', () => ({ jobs: [], reserved }))
  let placed = false
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.equal(key(ref.position), key(support))
    assert.deepEqual(face, new Vec3(0, 1, 0))
    assert.ok(canPlace())
    for (const p of [target, stand, support, exit]) {
      reserved.add(key(p))
      assert.equal(canPlace(), false, 'new reservation at ' + key(p))
      reserved.clear()
    }
    scope = { columns: new Set([target.x + ',' + target.z]) }
    assert.equal(canPlace(), false)
    scope = null
    ctx.farmBuild = { site: target }
    assert.equal(canPlace(), false)
    delete ctx.farmBuild
    bot.players.Neighbor = { entity: { position: target.offset(0.5, 1, 0.5) } }
    assert.equal(canPlace(), false)
    delete bot.players.Neighbor
    put(target, 'birch_fence')
    assert.equal(canPlace(), false, 'peer supplied a matching variant')
    put(target, 'air')
    put(support, 'water')
    assert.equal(canPlace(), false)
    put(support, 'dirt')
    bot.players.Neighbor = { entity: { position: exit.offset(0.5, 0, 0.5) } }
    assert.equal(canPlace(), false, 'a peer entered the witnessed exit')
    delete bot.players.Neighbor
    put(exit, 'cobblestone')
    assert.equal(canPlace(), false, 'a stale walk witness cannot certify egress')
    put(exit, 'air')
    bot.entity.position = target.offset(0.5, 0, -0.5)
    assert.equal(canPlace(), false, 'outer pocket cannot be fenced off')
    bot.entity.position = stand.offset(0.5, 0, 0.5)
    bot.heldItem = wood
    assert.equal(canPlace(), false, 'equipment changed after the first check')
    bot.heldItem = fence
    assert.ok(canPlace())
    put(target, fence.name)
    placed = true
  }
  for (let i = 0; i < 6 && !placed; i++) await tick()
  assert.ok(placed, st.status)
  assert.equal(st.phase, 'prep')
})

test('a fence candidate whose click left the world unchanged tries a different safe stance', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c
  const target = pos(17, 0, 0)
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const post = at.get(key(target))
  for (const cell of cells) {
    if (cell.idx !== post.idx) st.blocked[`${st.blueprintVersion}:${cell.idx}`] = { until: Infinity }
  }
  const blockAt = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = blockAt(p)
    if (b.boundingBox === 'block') b.shapes = [[0, 0, 0, 1, 1, 1]]
    return b
  }
  bot.entity.position = target.offset(0.5, 0, 2.5)
  bot.entity.onGround = true
  bot.inventory.items = () => [{ name: 'oak_fence', count: 3 }]
  bot.equip = async item => { bot.heldItem = item }
  const tried = []
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace())
    assert.equal(key(ref.position.plus(face)), key(target))
    tried.push(key(bot.entity.position))
    if (tried.length === 1) throw Object.assign(new Error('world unchanged'), { code: 'PLACE_UNCONFIRMED' })
    put(target, 'oak_fence')
  }
  for (let i = 0; i < 6 && tried.length === 0; i++) await tick()
  assert.equal(tried.length, 1)
  assert.equal(bot.blockAt(target).name, 'air')
  assert.equal(ctx.fleetBuildOptions.targets.get(post.idx).tried.length, 1)
  for (let i = 0; i < 6 && tried.length === 1; i++) {
    await tick()
    const g = ctx.fleetCastleWalk?.goal
    if (g) bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
  }
  assert.equal(new Set(tried).size, 2)
  assert.equal(bot.blockAt(target).name, 'oak_fence')
  assert.equal(st.phase, 'prep')
})

test('held fleet prep fetches stone, walks without breaking or scaffolding, and grows on supported ground', async t => {
  const { c, st, ground, log, yard, pos, tick, dependent } = heldGroundCourse(t)
  const fetch = require('../src/behaviours/castlefetch')
  const bot = c.bot, ctx = c.ctx
  const move = bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  bot.inventory.items = () => [{ name: 'stone_pickaxe', count: 1 }]
  bot.entity.position = pos(13, 0, 0)
  assert.equal(castle.menuFact(bot, ctx), 'stone-none')
  assert.equal(ctx.castleWord.left, 168)
  assert.equal(fetch.demand(bot, ctx).kind, 'stone')
  assert.equal(await tick(), 'castlefetch')
  assert.equal(st.progress.done, 0)
  assert.ok(st.status.includes(`grass_block at ${yard.x} ${yard.y} ${yard.z} (protected yard)`), st.status)
  assert.ok(ctx.castlePrep.list.every(c => key(c) !== key(log)))
  assert.equal(st.phase, 'prep')
  bot.inventory.items = () => [c.item]
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  for (let i = 0; i < 4 && !ctx.fleetCastleWalk; i++) await tick()
  assert.equal(ctx.step, 'castle')
  const walk = ctx.fleetCastleWalk
  assert.equal(walk.stone, 0, st.status)
  assert.equal(move.canDig, false)
  assert.equal(move.allow1by1towers, false)
  assert.equal(bot.placed.length, 0)
  bot.entity.position = new Vec3(walk.goal.x + 0.5, walk.goal.y, walk.goal.z + 0.5)
  const place = bot.placeBlock.bind(bot)
  bot.placeBlock = (ref, face, opts) => {
    assert.equal(key(ref.position), key(ground))
    assert.equal(ref.name, 'grass_block')
    assert.deepEqual([face.x, face.y, face.z], [0, 1, 0])
    assert.ok(opts.canPlace())
    return place(ref, face)
  }
  assert.equal(await tick(), 'castle')
  assert.equal(bot.placed.length, 1, st.status)
  assert.equal(bot.blockAt(log).name, 'oak_log')
  assert.equal(bot.blockAt(yard).name, 'grass_block')
  assert.equal(bot.blockAt(dependent).name, 'air')
  castle.menuFact(bot, ctx)
  assert.equal(st.progress.done, 1)
  assert.equal(st.phase, 'prep')
  assert.ok(!bot.chats.some(m => m.includes('site ready')))
})

test('held ground-course placement rechecks the world and intent at the packet boundary', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const bot = c.bot, ctx = c.ctx
  // Keep the intended grass-supported cell uniquely nearest across fleet tie-breaks.
  bot.entity.position = pos(13, 0, 12).offset(0.25, 0, 0.5)
  const cell = pos(13, 0, 13), floor = cell.offset(0, -1, 0)
  const item = { name: 'andesite', count: 128 }
  const equip = Promise.withResolvers()
  bot.equip = () => equip.promise
  let checked = false
  bot.placeBlock = (ref, face, { canPlace }) => {
    assert.equal(key(ref.position), key(floor))
    assert.equal(canPlace(), true)
    for (const [block, name, initial] of [
      [cell, 'andesite', 'air'], [cell, 'water', 'air'], [cell, 'chest', 'air'],
      [floor, 'air', 'grass_block'], [floor, 'stone', 'grass_block'],
      [cell.offset(0, 1, 0), 'grass_block', 'air'],
    ]) {
      put(block, name)
      assert.equal(canPlace(), false, name)
      put(block, initial)
    }
    bot.players.Neighbour = { entity: { position: cell } }
    assert.equal(canPlace(), false)
    delete bot.players.Neighbour
    bot.entities = { sheep: { type: 'mob', name: 'sheep', position: cell } }
    assert.equal(canPlace(), false)
    bot.entities = {}
    bot.inventory.items = () => []
    assert.equal(canPlace(), false)
    bot.inventory.items = () => [item]
    st.phase = 'body'
    assert.equal(canPlace(), false)
    st.phase = 'prep'
    assert.equal(canPlace(), true)
    c.say('stop')
    assert.equal(canPlace(), false)
    checked = true
    throw Object.assign(new Error('interaction superseded'), { code: 'STALE_INTERACTION' })
  }
  assert.equal(await tick(), 'castle')
  assert.equal(ctx.placeInFlight, true)
  assert.equal(key(ctx.castleFlight.cell), key(cell))
  put(cell, 'stone')
  equip.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.placeInFlight, false)
  assert.equal(checked, false, 'a peer completed the cell during equip')
  put(cell, 'air')
  await tick()
  assert.ok(checked)
  assert.equal(bot.placed.length, 0)
  assert.equal(st.phase, 'prep')
})

test('a funded fleet builder repairs a missing grade stone under the surviving wall', async t => {
  const { c, st, pos, put, tick, stones } = heldGroundCourse(t)
  const { bot } = c
  const hole = pos(21, 0, 32), floor = hole.offset(0, -1, 0)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const wall = ['cobblestone', 'cobblestone', 'diorite', 'cobblestone', 'cobblestone', 'cobbled_deepslate', 'cobblestone']
  for (const other of stones) if (key(other) !== key(hole)) put(other, 'andesite')
  put(floor, 'cobblestone')
  for (const [i, name] of wall.entries()) {
    const p = hole.offset(0, i + 1, 0)
    assert.equal(at.get(key(p)).kind, 'stone')
    put(p, name)
  }
  bot.entity.position = hole.offset(-0.5, 0, -2.5)
  const place = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.deepEqual(ref.position, floor)
    assert.deepEqual(face, new Vec3(0, 1, 0))
    assert.ok(canPlace())
    const above = hole.offset(0, wall.length + 1, 0)
    while (at.has(key(above))) above.y++
    assert.ok(above.y <= st.site.y + blueprint.siteTop(st.blueprintVersion))
    for (const name of ['stone', 'water', 'oak_log']) {
      put(above, name)
      assert.equal(canPlace(), false, name)
    }
    put(above, 'air')
    put(floor, 'air')
    assert.equal(canPlace(), false)
    put(floor, 'cobblestone')
    bot.players.Neighbor = { entity: { position: hole } }
    assert.equal(canPlace(), false)
    delete bot.players.Neighbor
    assert.ok(canPlace())
    return place(ref, face)
  }
  for (let i = 0; i < 4 && !bot.placed.length; i++) await tick()
  assert.deepEqual(bot.placed.map(key), [key(hole)], st.status)
  assert.deepEqual(wall.map((_, i) => bot.blockAt(hole.offset(0, i + 1, 0)).name), wall)
  assert.equal(st.phase, 'prep')
})

test('a successful stone arrival clicks the visible part of the top face from the actual eye', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const target = pos(21, 7, 29), landing = pos(19, 8, 27), start = pos(20, 7, 27)
  for (const cell of cells) {
    if (cell.idx !== at.get(key(target)).idx) st.blocked[st.blueprintVersion + ':' + cell.idx] = { retired: true }
  }
  for (const feet of [target, landing, start]) {
    for (let y = st.site.y; y < feet.y; y++) put(new Vec3(feet.x, y, feet.z), 'andesite')
  }
  put(target.offset(0, 0, -1), 'cobblestone')
  const blockAt = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = blockAt(p)
    b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
    return b
  }
  bot.entity.position = start.offset(0.65, 0, 0.25)
  bot.entity.onGround = true
  const stance = require('../src/fleet-stone-stance')
  const transport = new FakeTransport({
    pos: { ...bot.entity.position, onGround: true }, blocks: { [key(target.offset(0, -1, 0))]: 'andesite' },
    inventory: [{ slot: 36, name: 'andesite', count: 64 }],
  })
  const native = new BaritoneBot(transport, { Vec3, registry: require('minecraft-data')('26.1.2'), username: names[0] })
  await native.start({ pollMs: 0 })
  t.after(() => native.stop())
  native.on('blockUpdate', (_old, b) => { if (b) put(b.position, b.name) })
  bot.inventory.items = () => [native.heldItem]
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = native.placeBlock
  await tick()
  const walk = ctx.fleetCastleWalk
  assert.deepEqual([walk.goal.x, walk.goal.y, walk.goal.z], [landing.x, landing.y, landing.z])
  const actual = landing.offset(0.696, 0, 0.569)
  bot.entity.position = actual
  assert.equal(stance.seesTop(bot, landing.offset(0.5, 0, 0.5), target), true)
  assert.equal(stance.seesTop(bot, actual, target), false)
  ctx.lastPathStatus = 'noPath'
  bot.pathfinder.isMoving = () => true
  await tick()
  assert.equal((transport.state.placeLog || []).length, 0)
  bot.pathfinder.isMoving = () => false
  ctx.lastPathStatus = 'success'
  ctx.fleetPrepBound = { project: st, since: Date.now() - 60000, lastAt: Date.now() }
  const delayed = Promise.withResolvers()
  native._selectPending = delayed.promise
  await tick()
  assert.equal(ctx.castleFlight?.cell.idx, at.get(key(target)).idx)
  put(target.offset(-1, 0, 0), 'cobblestone')
  delayed.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((transport.state.placeLog || []).length, 0, 'ray obstructed after selecting the slot')
  assert.ok(ctx.fleetPrepBound)
  put(target.offset(-1, 0, 0), 'air')
  await tick() // reestablish a current owned approach
  ctx.lastPathStatus = 'success'
  await tick()
  assert.equal(bot.blockAt(target).name, 'andesite')
  assert.ok(!ctx.fleetPrepBound, 'confirmed masonry ends the idle wait')
  assert.deepEqual(transport.state.placeLog.map(p => [key(p), p.face, p.cursor]),
    [[key(target), 'up', { x: 0.25, y: 1, z: 0.75 }]])
})

test('a reached upright deck repair clicks the visible top corner with the selected plank', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c
  const target = pos(27, 3, 33), stand = target.offset(2, 0, 2), floor = target.offset(0, -1, 0)
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  assert.equal(at.get(key(target)).kind, 'planks')
  assert.equal(at.get(key(floor)).kind, 'stone')
  for (const cell of cells) {
    if (key(cell) !== key(target)) st.blocked[st.blueprintVersion + ':' + cell.idx] = { retired: true }
  }
  for (const feet of [target, stand]) {
    for (let y = st.site.y; y < feet.y; y++) put(new Vec3(feet.x, y, feet.z), 'andesite')
  }
  put(target.offset(0, 0, 1), 'oak_planks')
  const read = bot.blockAt.bind(bot)
  let partialSupport = false
  bot.blockAt = p => {
    const b = read(p)
    const height = partialSupport && key(p) === key(floor) ? 0.5 : 1
    return { ...b, shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, height, 1]] : [] }
  }
  const wood = { name: 'oak_planks', count: 40 }
  bot.inventory.items = () => [wood]
  bot.equip = async item => { bot.heldItem = item }
  bot.entity.position = stand.offset(0.401, 0, 0.491)
  bot.entity.onGround = true
  const stance = require('../src/fleet-stone-stance')
  assert.equal(stance.seesTop(bot, stand.offset(0.5, 0, 0.5), target), true)
  assert.equal(stance.seesTop(bot, bot.entity.position, target), false)
  let placed = false
  bot.placeBlock = async (ref, face, { canPlace, topCursor }) => {
    assert.deepEqual(ref.position, floor)
    assert.deepEqual(face, new Vec3(0, 1, 0))
    assert.deepEqual(topCursor, { x: 0.75, y: 1, z: 0.25 })
    assert.ok(stance.seesTop(bot, bot.entity.position, target, topCursor))
    assert.ok(canPlace())
    bot.heldItem = c.item
    assert.equal(canPlace(), false, 'wrong held material')
    bot.heldItem = wood
    partialSupport = true
    assert.equal(canPlace(), false, 'support shape changed')
    partialSupport = false
    bot.players.Neighbor = { entity: { position: target } }
    assert.equal(canPlace(), false, 'target occupied')
    delete bot.players.Neighbor
    assert.ok(canPlace())
    put(target, wood.name)
    placed = true
  }
  await tick()
  assert.equal(key(ctx.fleetCastleWalk?.goal), key(stand))
  ctx.lastPathStatus = 'success'
  bot.pathfinder.isMoving = () => false
  await tick()
  assert.ok(placed, 'send one guarded click from the existing reached stance')
  assert.equal(bot.blockAt(target).name, 'oak_planks')
})

for (const kind of ['stone', 'planks']) {
  test(`an unconfirmed ${kind} placement chooses a distinct verified witness`, async t => {
    const { c, st, pos, put, tick } = heldGroundCourse(t)
    const { bot, ctx } = c
    const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
    const root = pos(34, 3, 34), board = root.offset(-1, 0, 0)
    const target = kind === 'planks' ? board.offset(-1, 0, 0) : pos(14, 1, 21)
    const stand = kind === 'planks' ? target.offset(0, -3, 0) : target.offset(0, -1, 1)
    if (kind === 'planks') {
      for (let dy = -3; dy <= 0; dy++) put(root.offset(0, dy, 0), 'andesite')
      put(board, 'oak_planks')
    } else put(target.offset(0, -1, 0), 'cobblestone')
    for (const cell of cells) {
      if (cell.idx !== at.get(key(target)).idx) st.blocked[st.blueprintVersion + ':' + cell.idx] = { retired: true }
    }
    const item = { name: kind === 'stone' ? 'andesite' : 'oak_planks', count: 64 }
    bot.inventory.items = () => [item]
    bot.equip = async held => { bot.heldItem = held }
    bot.entity.onGround = true
    bot.entity.position = stand.offset(0.5, 0, 0.5)
    const tried = []
    const priorStrike = { idx: at.get(key(target)).idx, n: 1 }
    ctx.castleFails = priorStrike
    bot.placeBlock = async (ref, face, { canPlace }) => {
      assert.ok(canPlace())
      assert.equal(key(ref.position.plus(face)), key(target))
      tried.push(key(bot.entity.position.floored()))
      if (tried.length === 2) put(target, item.name)
    }
    const dispatch = bot.placeBlock
    bot.placeBlock = async () => { throw Object.assign(Error('slot superseded'), { code: 'STALE_INTERACTION' }) }
    await tick()
    assert.ok(!ctx.fleetBuildOptions, 'a stale precondition sent no placement')
    assert.equal(ctx.castleFails, priorStrike)
    bot.placeBlock = dispatch
    await tick()
    assert.deepEqual(tried, [key(stand)])
    assert.equal(ctx.castleFails, priorStrike)
    assert.equal(bot.blockAt(target).name, 'air')
    await tick()
    assert.equal(tried.length, 1, 'a successful callback with no world effect must not repeat the same click')
    const walk = ctx.fleetCastleWalk
    assert.ok(walk?.goal, 'the alternate has a verified supported landing')
    const alternate = new Vec3(walk.goal.x, walk.goal.y, walk.goal.z)
    assert.notEqual(key(alternate), key(stand))
    bot.entity.position = alternate.offset(0.5, 0, 0.5)
    await tick()
    assert.deepEqual(tried, [key(stand), key(alternate)])
    assert.equal(bot.blockAt(target).name, item.name)
    assert.equal(st.phase, 'prep')
  })
}

for (const refused of [false, true]) {
  test(`a late native ${refused ? 'refusal' : 'success'} leaves the new work generation untouched`, async t => {
    const { c, st, pos, put, tick } = heldGroundCourse(t), { bot, ctx } = c
    const target = pos(14, 1, 21), floor = target.offset(0, -1, 0)
    const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
    for (const cell of cells) if (cell.idx !== at.get(key(target)).idx) st.blocked[st.blueprintVersion + ':' + cell.idx] = { retired: true }
    put(floor, 'andesite')
    bot.entity.position = target.offset(0.5, -1, 1.5)
    const transport = new FakeTransport({
      pos: { ...bot.entity.position, onGround: true }, blocks: { [key(floor)]: 'andesite' },
      inventory: [{ slot: 36, name: 'andesite', count: 64 }], refusePlace: refused,
    })
    const native = new BaritoneBot(transport, { Vec3, registry: require('minecraft-data')('26.1.2'), username: names[0] })
    await native.start({ pollMs: 0 })
    t.after(() => native.stop())
    native.on('blockUpdate', (_old, b) => { if (b) put(b.position, b.name) })
    bot.inventory.items = () => [native.heldItem]
    bot.equip = async item => { bot.heldItem = item }
    const resume = Promise.withResolvers(), call = transport.call.bind(transport)
    transport.call = async (method, args) => {
      const result = await call(method, args)
      if (method === 'place.once') await resume.promise
      return result
    }
    let settle
    bot.placeBlock = (...args) => { settle = native.placeBlock(...args); return settle }
    await tick()
    assert.equal(transport.state.placeLog?.length, 1)
    require('../src/step').nextStepGen(ctx)
    ctx.step = 'foodRecovery'
    const marker = { idx: -1, n: 1 }
    ctx.castleFails = marker
    ctx.castleMenuProgressAt = 123
    resume.resolve()
    await settle.catch(() => {})
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(!ctx.fleetBuildOptions)
    assert.equal(ctx.castleFails, marker)
    assert.equal(ctx.castleMenuProgressAt, 123)
  })
}

test('an unchanged eligible grass target retains its strikes and still admits an alternate', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t), { bot, ctx } = c
  const target = pos(13, 0, 13), { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const idx = at.get(key(target)).idx
  for (const cell of cells) if (cell.idx !== idx) st.blocked[st.blueprintVersion + ':' + cell.idx] = { retired: true }
  put(target, 'short_grass')
  const blockAt = bot.blockAt.bind(bot)
  bot.blockAt = p => { const b = blockAt(p); return b.name === 'short_grass' ? { ...b, boundingBox: 'empty', stateId: 7 } : b }
  bot.entity.position = target.offset(0.5, 0, -0.5)
  bot.entity.onGround = true
  const prior = { idx, n: 2 }
  ctx.castleFails = prior
  bot.placeBlock = async (_ref, _face, { canPlace }) => {
    assert.ok(canPlace())
    throw Object.assign(Error('no block placed'), { code: 'PLACE_UNCONFIRMED' })
  }
  await tick()
  assert.equal(st.blocked[st.blueprintVersion + ':' + idx], undefined)
  assert.equal(prior.n, 2)
  await tick()
  assert.ok(ctx.fleetCastleWalk?.goal)
})

test('two unconfirmed choices hold only that target until its world state or retry changes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c, target = pos(14, 1, 21), stand = target.offset(0, -1, 1)
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const idx = at.get(key(target)).idx
  for (const cell of cells) if (cell.idx !== idx) st.blocked[st.blueprintVersion + ':' + cell.idx] = { retired: true }
  put(target.offset(0, -1, 0), 'cobblestone')
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  let sent = 0
  bot.placeBlock = async (_ref, _face, { canPlace }) => {
    assert.ok(canPlace())
    sent++
    throw Object.assign(Error('Server refused: still air'), { code: 'PLACE_UNCONFIRMED' })
  }
  await tick()
  await tick()
  const g = ctx.fleetCastleWalk.goal
  bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
  await tick()
  for (let i = 0; i < 3; i++) await tick()
  assert.equal(sent, 2)
  assert.match(st.status, /stone at .* still air after 2 placement attempt/)
  assert.equal(st.blocked[st.blueprintVersion + ':' + idx], undefined)
  // A changed but still valid support invalidates the old witnesses immediately.
  put(target.offset(0, -1, 0), 'granite')
  await tick()
  assert.equal(sent, 3)
  // Re-run the normal guards on changed terrain, even during backoff.
  put(target, 'chest')
  await tick()
  assert.equal(sent, 3)
  put(target, 'air')
  await tick()
  assert.equal(sent, 4)
  t.mock.timers.tick(60000)
  await tick()
  assert.equal(sent, 5, 'an unchanged witness may retry once its bounded hold expires')
  // A matching peer placement also fulfils the target while the retry is held.
  put(target, 'diorite')
  await tick()
  assert.equal(sent, 5)
  assert.equal(castle.done(bot, at.get(key(target))), true)
})

test('a held ground-course approach backs off and yields a borrowed goal intact', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { c, pos, tick } = heldGroundCourse(t)
  const bot = c.bot, ctx = c.ctx
  bot.entity.position = pos(13, 0, 0)
  await tick()
  const first = ctx.fleetCastleWalk
  assert.ok(first)
  t.mock.timers.tick(60000)
  await tick()
  assert.equal(ctx.fleetCastleWalk, null)
  assert.ok(Object.values(ctx.castle.blocked).some(b => b.why === 'no safe route'))
  await tick()
  assert.notEqual(ctx.fleetCastleWalk.stone, first.stone)
  const borrower = { x: 25, y: 64, z: 25 }
  bot.pathfinder.setGoal(borrower)
  bot.pathfinder.isMoving = () => true
  await tick()
  assert.equal(ctx.fleetCastleWalk, null)
  assert.equal(bot.pathfinder.goal, borrower)
})


test('a protected oak at entrance height holds prep while an occupied last ground stone waits and recovers', async t => {
  const { c, st, log, put, tick, stones } = heldGroundCourse(t)
  const bot = c.bot, ctx = c.ctx
  const oak = log.offset(0, 1, 0)
  put(log, 'dirt')
  put(oak, 'oak_log')
  const cell = stones[0]
  for (const s of stones.slice(1)) put(s, 'cobblestone')
  for (const s of blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells) {
    if (s.kind === 'stone' && s.dy > 0 && (s.x !== cell.x || s.z !== cell.z)) put(s, 'cobblestone')
  }
  const stand = new Vec3(cell.x + 0.5, cell.y, cell.z - 0.5)
  bot.entity.position = stand
  bot.players.Neighbour = { entity: { position: new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5) } }
  assert.equal(castle.menuFact(bot, ctx), 'blocked')
  assert.ok(st.status.includes(`oak_log at ${oak.x} ${oak.y} ${oak.z} (protected)`), st.status)
  assert.ok(st.status.includes('target unreadable or occupied'), st.status)
  await tick()
  assert.equal(st.phase, 'prep')
  assert.equal(bot.placed.length, 0)
  assert.equal(bot.blockAt(oak).name, 'oak_log')
  delete bot.players.Neighbour
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  for (let i = 0; i < 4 && !bot.placed.length; i++) await tick()
  assert.deepEqual(bot.placed.map(key), [key(cell)])
  assert.equal(bot.blockAt(oak).name, 'oak_log')
  assert.equal(st.phase, 'prep')
  assert.equal(ctx.castle, st)
})

test('held fleet prep lays a supplied plank on its planned stone column with a live top-face check', async t => {
  const { c, st, pos, put, tick, yard } = heldGroundCourse(t)
  const { bot, ctx } = c
  const cell = pos(25, 3, 25), stand = cell.offset(-1, 0, 0)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  assert.equal(at.get(key(cell)).kind, 'planks')
  for (const p of [cell, stand]) for (let dy = 1; dy <= 3; dy++) {
    assert.equal(at.get(key(p.offset(0, -dy, 0))).kind, 'stone')
    put(p.offset(0, -dy, 0), 'andesite')
  }
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  const wood = { name: 'spruce_planks', count: 8 }
  bot.inventory.items = () => [wood]
  bot.equip = async item => { bot.heldItem = item }
  const cap = require('../src/fleet-cap-permit'), access = require('../src/fleet-access-record')
  let scope = null
  let reserved = new Set()
  t.mock.method(cap, 'read', () => scope)
  t.mock.method(access, 'snapshot', () => ({ jobs: [], reserved, tail: null }))
  put(cell.offset(0, -2, 0), 'air')
  assert.equal(castle.menuFact(bot, ctx), 'blocked')
  put(cell.offset(0, -2, 0), 'andesite')
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  assert.equal(ctx.castleWord.kind, 'planks')
  let placements = 0
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.deepEqual(ref.position, cell.offset(0, -1, 0))
    assert.deepEqual(face, new Vec3(0, 1, 0))
    assert.equal(canPlace(), true)
    for (const name of ['birch_planks', 'water', 'short_grass', 'chest']) {
      put(cell, name)
      assert.equal(canPlace(), false, name)
    }
    put(cell, 'air')
    put(ref.position, 'cobblestone')
    assert.equal(canPlace(), false, 'changed support after equip')
    put(ref.position, 'andesite')
    bot.players.Neighbor = { entity: { position: cell } }
    assert.equal(canPlace(), false)
    delete bot.players.Neighbor
    bot.heldItem = c.item
    assert.equal(canPlace(), false, 'another item was selected before the click')
    bot.heldItem = wood
    for (const p of [cell, stand]) {
      reserved = new Set([key(p)])
      assert.equal(canPlace(), false, 'new staircase reservation')
      reserved.clear()
      scope = { columns: new Set([p.x + ',' + p.z]) }
      assert.equal(canPlace(), false, 'new soil cap scope')
      scope = null
    }
    ctx.farmBuild = { site: cell }
    assert.equal(canPlace(), false, 'estate appeared')
    delete ctx.farmBuild
    assert.equal(canPlace(), true)
    put(cell, bot.heldItem.name)
    wood.count--
    placements++
  }
  const equip = bot.equip, delayed = Promise.withResolvers()
  bot.equip = async item => { await delayed.promise; await equip(item) }
  assert.equal(await tick(), 'castle')
  assert.equal(ctx.placeInFlight, true)
  put(cell, 'birch_planks')
  delayed.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(placements, 0)
  assert.ok(castle.done(bot, at.get(key(cell))), 'a peer supplied a different acceptable wood')
  put(cell, 'air')
  bot.equip = equip
  for (let i = 0; i < 4 && !placements; i++) await tick()
  assert.equal(placements, 1, st.status)
  assert.equal(bot.blockAt(cell).name, 'spruce_planks')
  assert.ok(castle.done(bot, at.get(key(cell))))
  assert.equal(bot.blockAt(yard).name, 'grass_block')
  assert.equal(st.phase, 'prep')
  wood.count = 2
  assert.equal(castle.menuFact(bot, ctx), 'blocked')
})

test('ordinary top-face plank work can use a rooted permanent deck stance', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t), { bot, ctx } = c
  const target = pos(30, 3, 25), stand = pos(30, 4, 24), root = pos(34, 3, 27)
  const boards = [30, 31, 32, 33, 34].map(x => pos(x, 3, 24)).concat(pos(34, 3, 25), pos(34, 3, 26))
  const { at, cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  assert.equal(at.get(key(target)).kind, 'planks')
  for (const board of boards) {
    assert.equal(at.get(key(board)).kind, 'planks')
    put(board, 'oak_planks')
  }
  for (const [p, lowest] of [[target, 1], [root, 0]]) for (let dy = lowest; dy <= 3; dy++) {
    const stone = p.offset(0, -dy, 0)
    assert.equal(at.get(key(stone)).kind, 'stone')
    put(stone, 'granite')
  }
  for (const planned of cells) if (planned.kind === 'planks' && key(planned) !== key(target)) {
    st.blocked[`${st.blueprintVersion}:${planned.idx}`] = { retired: true }
  }
  const data = require('minecraft-data')('26.1.2'), read = bot.blockAt.bind(bot)
  let unloaded = null
  bot.blockAt = p => {
    if (unloaded && key(p) === key(unloaded)) return null
    const b = read(p)
    return b && { ...b, stateId: data.blocksByName[b.name]?.defaultState, shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  const wood = { name: 'spruce_planks', count: 16 }
  bot.inventory.items = () => [wood]
  bot.equip = async item => { bot.heldItem = item }
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  const cap = require('../src/fleet-cap-permit'), access = require('../src/fleet-access-record')
  let scope = null
  const reserved = new Set()
  t.mock.method(cap, 'read', () => scope)
  t.mock.method(access, 'snapshot', () => ({ jobs: [], reserved, tail: null }))
  put(root.offset(0, -2, 0), 'air')
  assert.equal(castle.menuFact(bot, ctx), 'blocked', 'an unrooted component cannot supply a stance')
  put(root.offset(0, -2, 0), 'granite')
  put(target.offset(0, -2, 0), 'air')
  assert.equal(castle.menuFact(bot, ctx), 'blocked', 'the target still needs its own settled stone column')
  put(target.offset(0, -2, 0), 'granite')
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  assert.equal(ctx.castleWord.kind, 'planks')
  let dispatches = 0
  bot.placeBlock = async (ref, face, { canPlace }) => {
    dispatches++
    assert.deepEqual(ref.position, target.offset(0, -1, 0))
    assert.deepEqual(face, new Vec3(0, 1, 0))
    assert.equal(canPlace(), true)
    const link = boards[3]
    for (const name of ['air', 'granite', 'birch_planks']) {
      put(link, name)
      assert.equal(canPlace(), false, `changed board ${name}`)
    }
    put(link, 'oak_planks')
    unloaded = link
    assert.equal(canPlace(), false, 'unloaded board')
    unloaded = null
    reserved.add(key(link.offset(0, 2, 0)))
    assert.equal(canPlace(), false, 'reserved route headspace')
    reserved.clear()
    scope = { columns: new Set([`${root.x},${root.z}`]) }
    assert.equal(canPlace(), false, 'new cap scope on the root')
    scope = null
    ctx.farmBuild = { site: link }
    assert.equal(canPlace(), false, 'new estate on a board')
    delete ctx.farmBuild
    bot.players.Neighbor = { entity: { position: stand.offset(0.5, 0, 0.5) } }
    assert.equal(canPlace(), false, 'occupied footing')
    delete bot.players.Neighbor
    ctx.paused = true
    assert.equal(canPlace(), false, 'paused owner')
    ctx.paused = false
    bot.entity.onGround = false
    assert.equal(canPlace(), false, 'airborne close to footing')
    bot.entity.onGround = true
    put(target, 'birch_planks')
    assert.equal(canPlace(), false, 'a peer has already completed the target')
    put(target, 'air')
    assert.equal(canPlace(), true)
    put(target, wood.name)
    bot.placed.push(target)
  }
  const equip = bot.equip, delayed = Promise.withResolvers()
  bot.equip = async item => { await delayed.promise; await equip(item) }
  assert.equal(await tick(), 'castle')
  assert.equal(ctx.placeInFlight, true)
  put(boards[3], 'birch_planks')
  delayed.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.placed.length, 0, 'a changed chain during equip cannot dispatch')
  put(boards[3], 'oak_planks')
  bot.equip = equip

  const stale = stand.offset(-1, -1, 0)
  put(stale.offset(0, -1, 0), 'dirt')
  bot.entity.position = stale.offset(0.5, 0, 0.5)
  const stance = require('../src/fleet-stone-stance'), seesTop = stance.seesTop
  t.mock.method(stance, 'seesTop', (b, p, cell, cursor) => key(p) === key(stale) && key(cell) === key(target)
    ? !!cursor : seesTop(b, p, cell, cursor))
  const old = new (require('mineflayer-pathfinder').goals.GoalBlock)(stale.x, stale.y, stale.z)
  bot.pathfinder.goal = ctx.castleGoal = old
  ctx.lastPathStatus = 'success'
  ctx.fleetCastleWalk = { goal: old, stone: at.get(key(target)).idx, gen: require('../src/step').stepGen(ctx),
    project: st, until: Date.now() + 15000 }
  const next = castle.peek(bot, st, Date.now(), ctx).independent
  assert.ok(next.rootedFooting)
  assert.ok(!next.stand.equals(stale))
  assert.equal(await tick(), 'castle')
  assert.equal(dispatches, 0, 'a visible old goal corner cannot borrow a different rooted footing')
  assert.equal(key(bot.pathfinder.goal), key(next.stand))

  bot.pathfinder.goal = ctx.castleGoal = null
  ctx.fleetCastleWalk = null
  scope = { columns: new Set([`${stale.x},${stale.z}`]) }
  assert.equal(await tick(), 'castle')
  assert.equal(key(bot.pathfinder.goal), key(next.stand), 'no-edit transit still permits a protected departure column')
  scope = null
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  for (let i = 0; i < 4 && !bot.placed.length; i++) await tick()
  assert.deepEqual(bot.placed.map(key), [key(target)])
})

test('ordinary top-face work places on a full planned board stack rooted in masonry', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t), { bot, ctx } = c
  const target = pos(32, 5, 25), stand = pos(34, 6, 27)
  const top = target.offset(0, -1, 0), lower = target.offset(0, -2, 0), root = target.offset(0, -4, 0)
  const { at, cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  for (const board of [target, top, lower]) assert.equal(at.get(key(board)).kind, 'planks')
  put(top, 'oak_planks')
  put(lower, 'birch_planks')
  for (const [p, levels] of [[target, 3], [stand, 6]]) for (let dy = 0; dy < levels; dy++) {
    const stone = new Vec3(p.x, st.site.y + dy, p.z)
    assert.equal(at.get(key(stone)).kind, 'stone')
    put(stone, 'granite')
  }
  for (const planned of cells) if (planned.kind === 'planks' && key(planned) !== key(target)) {
    st.blocked[`${st.blueprintVersion}:${planned.idx}`] = { retired: true }
  }
  const data = require('minecraft-data')('26.1.2'), read = bot.blockAt.bind(bot)
  let unloaded = null, partial = null
  bot.blockAt = p => {
    if (unloaded && key(p) === key(unloaded)) return null
    const b = read(p)
    return b && { ...b, stateId: data.blocksByName[b.name]?.defaultState,
      shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, partial && key(p) === key(partial) ? 0.5 : 1, 1]] : [] }
  }
  const wood = { name: 'spruce_planks', count: 16 }
  bot.inventory.items = () => [wood]
  bot.equip = async item => { bot.heldItem = item }
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  const cap = require('../src/fleet-cap-permit'), access = require('../src/fleet-access-record')
  let scope = null
  const reserved = new Set()
  t.mock.method(cap, 'read', () => scope)
  t.mock.method(access, 'snapshot', () => ({ jobs: [], reserved, tail: null }))

  for (const name of ['air', 'barrel', 'granite']) {
    put(lower, name)
    assert.equal(castle.menuFact(bot, ctx), 'blocked', `invalid planned board ${name}`)
  }
  put(lower, 'birch_planks')
  put(root, 'air')
  assert.equal(castle.menuFact(bot, ctx), 'blocked', 'a hanging stone course cannot anchor boards')
  put(root, 'granite')
  partial = top
  assert.equal(castle.menuFact(bot, ctx), 'blocked', 'the click face must be full height')
  partial = null
  unloaded = root
  assert.equal(castle.menuFact(bot, ctx), 'blocked', 'every ancestor must be loaded')
  unloaded = null
  reserved.add(key(root))
  assert.equal(castle.menuFact(bot, ctx), 'blocked', 'a peer may reserve an ancestor')
  reserved.clear()
  assert.equal(castle.menuFact(bot, ctx), 'clear')

  let dispatches = 0
  bot.placeBlock = async (ref, face, { canPlace }) => {
    dispatches++
    assert.deepEqual(ref.position, top)
    assert.deepEqual(face, new Vec3(0, 1, 0))
    assert.equal(canPlace(), true)
    put(root, 'cobblestone')
    assert.equal(canPlace(), false, 'a different matching stone still invalidates the witness')
    put(root, 'granite')
    unloaded = lower
    assert.equal(canPlace(), false)
    unloaded = null
    reserved.add(key(lower))
    assert.equal(canPlace(), false)
    reserved.clear()
    scope = { columns: new Set([`${target.x},${target.z}`]) }
    assert.equal(canPlace(), false)
    scope = null
    ctx.farmBuild = { site: root }
    assert.equal(canPlace(), false)
    delete ctx.farmBuild
    bot.entity.onGround = false
    assert.equal(canPlace(), false)
    bot.entity.onGround = true
    put(target, 'birch_planks')
    assert.equal(canPlace(), false)
    put(target, 'air')
    assert.equal(canPlace(), true)
    put(target, wood.name)
    bot.placed.push(target)
  }
  const equip = bot.equip, delayed = Promise.withResolvers()
  bot.equip = async item => { await delayed.promise; await equip(item) }
  assert.equal(await tick(), 'castle')
  assert.equal(ctx.placeInFlight, true)
  put(lower, 'oak_planks')
  delayed.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dispatches, 0, 'a changed ancestor during equip cannot dispatch')
  put(lower, 'birch_planks')
  bot.equip = equip
  for (let i = 0; i < 4 && !bot.placed.length; i++) await tick()
  assert.deepEqual(bot.placed.map(key), [key(target)])

  const unsupported = pos(34, 4, 24), unsupportedCell = at.get(key(unsupported))
  assert.equal(unsupportedCell.kind, 'planks')
  assert.equal(at.get(key(unsupported.offset(0, -1, 0))).kind, 'planks')
  assert.equal(at.get(key(unsupported.offset(0, -2, 0))), undefined)
  put(unsupported.offset(0, -1, 0), 'birch_planks')
  for (let dy = 2; dy <= 4; dy++) put(unsupported.offset(0, -dy, 0), 'granite')
  delete st.blocked[`${st.blueprintVersion}:${unsupportedCell.idx}`]
  await tick()
  assert.equal(dispatches, 1, 'a solid but unplanned masonry column cannot anchor the stack')
})

test('held prep places funded frames upright on settled masonry and retains them on a fresh scan', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t), { bot, ctx } = c
  const targets = [pos(22, 3, 13), pos(33, 3, 13)]
  const stands = [pos(21, 4, 15), pos(34, 4, 15)]
  const { at, cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  for (const p of targets) assert.equal(at.get(key(p)).kind, 'frame')
  for (const [p, height] of [...targets.map(p => [p, 3]), ...stands.map(p => [p, 4])]) for (let dy = 0; dy < height; dy++) {
    const stone = new Vec3(p.x, st.site.y + dy, p.z)
    assert.equal(at.get(key(stone)).kind, 'stone')
    put(stone, 'granite')
  }
  for (const p of cells) if (p.kind === 'frame' && !targets.some(target => target.equals(p))) {
    st.blocked[`${st.blueprintVersion}:${p.idx}`] = { retired: true }
  }
  const data = require('minecraft-data')('26.1.2'), read = bot.blockAt.bind(bot)
  let unloaded = null
  bot.blockAt = p => {
    if (unloaded && key(p) === key(unloaded)) return null
    const b = read(p)
    return b && { ...b, stateId: data.blocksByName[b.name]?.defaultState, shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  const log = { name: 'oak_log', count: 4 }
  bot.inventory.items = () => []
  bot.equip = async item => { bot.heldItem = item }
  bot.entity.position = stands[1].offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  assert.equal(castle.peek(bot, st, Date.now(), ctx).independent?.cell?.kind === 'frame', false, 'no unfunded frame request')
  bot.inventory.items = () => [log]
  const choice = castle.peek(bot, st, Date.now(), ctx).independent
  assert.equal(choice.cell?.kind, 'frame')
  assert.ok(choice.left >= targets.length)
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  bot.unloaded = true
  bot.inventory.items = () => []
  assert.equal(require('../src/behaviours/castlefetch').demand(bot, ctx), null, 'a stale funded frame never becomes a logging request')
  bot.unloaded = false
  bot.inventory.items = () => [log]
  const first = new Vec3(choice.cell.x, choice.cell.y, choice.cell.z), root = first.offset(0, -2, 0)
  const reserved = new Set()
  t.mock.method(require('../src/fleet-access-record'), 'snapshot', () => ({ jobs: [], reserved, tail: null }))
  let dispatches = 0
  bot.placeBlock = async (ref, face, { canPlace }) => {
    dispatches++
    const target = ref.position.plus(face), ancestor = target.offset(0, -2, 0)
    assert.deepEqual(face, new Vec3(0, 1, 0))
    assert.ok(targets.some(p => p.equals(target)))
    assert.equal(canPlace(), true)
    for (const name of ['birch_log', 'oak_planks']) {
      bot.heldItem = { name }
      assert.equal(canPlace(), false, `swapped equipped item ${name}`)
    }
    bot.heldItem = log
    unloaded = ancestor
    assert.equal(canPlace(), false, 'unloaded masonry')
    unloaded = null
    reserved.add(key(ancestor))
    assert.equal(canPlace(), false, 'new peer reservation')
    reserved.clear()
    put(target, 'birch_log')
    assert.equal(canPlace(), false, 'peer completes the same plan cell')
    put(target, 'air')
    const lava = target.offset(0, 0, -2)
    put(lava, 'lava')
    assert.equal(canPlace(), false, 'fire exposure changed')
    put(lava, 'air')
    ctx.paused = true
    assert.equal(canPlace(), false, 'owner stop')
    ctx.paused = false
    ctx.body.owner = 'fight'
    assert.equal(canPlace(), false, 'urgent body preemption')
    ctx.body.owner = 'work'
    assert.equal(canPlace(), true)
    put(target, log.name)
    bot.placed.push(target)
    log.count--
  }
  const equip = bot.equip, delayed = Promise.withResolvers()
  bot.equip = async item => { await delayed.promise; await equip(item) }
  assert.equal(await tick(), 'castle')
  assert.equal(ctx.placeInFlight, true)
  put(root, 'cobblestone')
  delayed.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dispatches, 0, 'changed matching ancestry during equip cannot dispatch')
  put(root, 'granite')
  bot.equip = equip
  await tick()
  assert.deepEqual(bot.placed.map(key), [key(targets[1])])
  bot.entity.position = stands[0].offset(0.5, 0, 0.5)
  await tick()
  assert.deepEqual(bot.placed.map(key).sort(), targets.map(key).sort())
  const tree = pos(31, 1, 12)
  assert.equal(at.has(key(tree)), false)
  put(tree, log.name)
  const newScan = castle.prepTargets(bot, ctx, st, Date.now(), true)
  assert.ok(newScan.some(p => p.prep === 'log' && key(p) === key(tree)), 'an unrelated natural log still appears in prep')
  assert.ok(!newScan.some(p => targets.some(q => q.equals(p))), 'confirmed frames are never offered for clearing')
  assert.equal(st.phase, 'prep')
})

test('nearby workers approach separate gallery planks and keep their chosen route', async t => {
  const { st, pos, put, members } = heldGroundCourse(t, Math.PI, names.length)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const boards = new Set()
  for (const z of [18, 19, 20, 21]) {
    const root = pos(21, 3, z)
    for (let dy = -3; dy <= 0; dy++) put(root.offset(0, dy, 0), 'andesite')
    const board = at.get(key(root.offset(1, 0, 0)))
    assert.equal(board.kind, 'planks')
    boards.add(board.idx)
  }
  for (const [i, { bot }] of members.entries()) {
    bot.inventory.items = () => [{ name: 'spruce_planks', count: 18 }]
    bot.entity.position = pos(32 + i, 0, 20).offset(0.5, 0, 0.5)
    bot.entity.onGround = true
    for (const peer of members) {
      if (bot !== peer.bot) bot.players[peer.bot.username] = { entity: peer.bot.entity }
    }
  }
  const stands = new Set(), targets = new Set()
  for (const member of members) {
    member.activate()
    await member.ticker.tick()
    const walk = member.ctx.fleetCastleWalk
    assert.ok(boards.has(walk?.stone))
    targets.add(walk.stone)
    stands.add(key(walk.goal))
    await member.ticker.tick()
    assert.equal(member.ctx.fleetCastleWalk?.goal, walk.goal)
  }
  assert.equal(targets.size, members.length)
  assert.equal(stands.size, members.length)
})

test('held prep approaches and decks several open cells against permanent stone side faces', async t => {
  const { c, st, pos, put, tick, yard } = heldGroundCourse(t)
  const { bot, ctx } = c
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const roots = [14, 15, 16].map(z => pos(21, 3, z))
  const targets = new Set(roots.map(p => key(p.offset(1, 0, 0))))
  const wood = { name: 'spruce_planks', count: 18 }
  bot.inventory.items = () => [wood]
  bot.equip = async item => { bot.heldItem = item }
  for (const root of roots) {
    for (let dy = -3; dy <= 0; dy++) {
      const p = root.offset(0, dy, 0)
      assert.equal(at.get(key(p)).kind, 'stone')
      put(p, 'andesite')
    }
    assert.equal(at.get(key(root.offset(1, 0, 0))).kind, 'planks')
    assert.equal(bot.blockAt(root.offset(1, -1, 0)).name, 'air')
  }
  const cap = require('../src/fleet-cap-permit'), access = require('../src/fleet-access-record')
  let scope = null
  const reserved = new Set()
  t.mock.method(cap, 'read', () => scope)
  t.mock.method(access, 'snapshot', () => ({ jobs: [], reserved, tail: null }))
  // While the access journal owns the departure stand, its owner keeps
  // the descent. A legal remote route appears from open ground.
  bot.entity.position = pos(32, 0, 20).offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  const start = bot.entity.position.floored()
  reserved.add(key(start.offset(0, -1, 0)))
  assert.equal(castle.menuFact(bot, ctx), 'stone-none')
  reserved.clear()
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  assert.equal(ctx.castleWord.kind, 'planks')
  const equip = bot.equip, delayed = Promise.withResolvers()
  bot.equip = async item => { await delayed.promise; await equip(item) }
  const actions = []
  let packets = 0
  bot.placeBlock = async (ref, face, { canPlace }) => {
    packets++
    const target = ref.position.plus(face), feet = bot.entity.position.floored()
    assert.ok(targets.has(key(target)))
    assert.deepEqual(face, new Vec3(1, 0, 0))
    assert.ok(canPlace())
    const root = ref.position.offset(0, -2, 0)
    put(root, 'air')
    assert.equal(canPlace(), false, 'stone no longer rooted')
    put(root, 'andesite')
    put(ref.position, 'spruce_planks')
    assert.equal(canPlace(), false, 'temporary or plank side cannot carry the deck')
    put(ref.position, 'andesite')
    put(target, 'birch_planks')
    assert.equal(canPlace(), false, 'peer placed an acceptable deck')
    put(target, 'air')
    for (const p of [target, ref.position, feet, feet.offset(0, -1, 0)]) {
      reserved.add(key(p))
      assert.equal(canPlace(), false)
      reserved.clear()
    }
    scope = { columns: new Set([ref.position.x + ',' + ref.position.z]) }
    assert.equal(canPlace(), false)
    scope = null
    const here = bot.entity.position
    bot.entity.position = ref.position.offset(-1.5, -2, 0.5)
    assert.equal(canPlace(), false, 'wrong side of the selected face')
    bot.entity.position = here
    const nearby = target.offset(2, 0, 0)
    const previous = bot.blockAt(nearby).name
    put(nearby, 'lava')
    assert.equal(canPlace(), false, 'flammable deck beside lava')
    put(nearby, previous)
    bot.entity.onGround = false
    assert.equal(canPlace(), false)
    bot.entity.onGround = true
    assert.ok(canPlace())
    actions.push(key(target))
    put(target, wood.name)
    wood.count--
  }
  const walkToGoal = () => {
    const walk = ctx.fleetCastleWalk
    if (walk?.stone != null) {
      assert.equal(bot.pathfinder.goal, walk.goal)
      bot.entity.position = new Vec3(walk.goal.x + 0.5, walk.goal.y, walk.goal.z + 0.5)
    }
  }
  for (let i = 0; i < 4 && !ctx.placeInFlight; i++) {
    await tick()
    walkToGoal()
  }
  assert.equal(ctx.placeInFlight, true)
  reserved.add(key(bot.entity.position.floored().offset(0, -1, 0)))
  delayed.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.placeInFlight, false)
  assert.equal(packets, 0, 'a new access reservation during equip vetoed the click')
  reserved.clear()
  bot.equip = equip
  for (let i = 0; i < 12 && actions.length < 3; i++) {
    await tick()
    walkToGoal()
  }
  assert.deepEqual(new Set(actions), targets)
  assert.equal(bot.blockAt(yard).name, 'grass_block')
  assert.equal(st.phase, 'prep')
})

test('planned side planks extend the rooted component and recheck every permanent support', async t => {
  const { c, st, pos, put, tick, yard } = heldGroundCourse(t)
  const { bot, ctx } = c
  const root = pos(34, 3, 34), board = root.offset(-1, 0, 0), target = board.offset(-1, 0, 0)
  const stand = pos(32, 0, 34)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  for (let dy = -3; dy <= 0; dy++) {
    const p = root.offset(0, dy, 0)
    assert.equal(at.get(key(p)).kind, 'stone')
    put(p, 'andesite')
  }
  for (const p of [board, target, target.offset(-1, 0, 0)]) assert.equal(at.get(key(p)).kind, 'planks')
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  const transport = new FakeTransport({
    pos: { ...bot.entity.position, onGround: true }, blocks: { [key(root)]: 'andesite' },
    inventory: [{ slot: 36, name: 'spruce_planks', count: 16 }],
  })
  const native = new BaritoneBot(transport, { Vec3, registry: require('minecraft-data')('26.1.2'), username: names[0] })
  await native.start({ pollMs: 0 })
  t.after(() => native.stop())
  native.on('blockUpdate', (_old, b) => { if (b) put(b.position, b.name) })
  bot.inventory.items = () => [native.heldItem]
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = native.placeBlock
  assert.equal(await tick(), 'castle')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.blockAt(board).name, 'spruce_planks')
  assert.deepEqual(transport.state.placeLog.map(p => [key(p), p.face]), [[key(board), 'west']])
  const cap = require('../src/fleet-cap-permit'), access = require('../src/fleet-access-record')
  let scope = null
  const reserved = new Set()
  t.mock.method(cap, 'read', () => scope)
  t.mock.method(access, 'snapshot', () => ({ jobs: [], reserved, tail: null }))
  // The actual V2 adapter is suspended after equip and after the executor's
  // preflight. Every late change must win before transport.place.once.
  const equip = bot.equip
  for (const [part, original] of [[root, 'andesite'], [board, 'spruce_planks']]) {
    const pause = Promise.withResolvers()
    bot.equip = async item => { await pause.promise; await equip(item) }
    await tick()
    assert.equal(key(ctx.castleFlight.cell), key(target))
    put(part, 'air')
    pause.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(ctx.placeInFlight, false)
    assert.equal(transport.state.placeLog.length, 1)
    put(part, original)
  }
  bot.equip = equip
  const baseline = native.listenerCount('blockUpdate')
  for (const mutate of [
    () => { put(root, 'air') }, () => { put(root, 'granite') },
    () => { put(root.offset(0, -2, 0), 'air') }, () => { put(board, 'oak_log') },
    () => { put(board, 'birch_planks') }, () => { put(board.offset(0, -2, 0), 'grass_block') },
    () => { reserved.add(key(root)) }, () => { scope = { columns: new Set([root.x + ',' + root.z]) } },
  ]) {
    const pause = Promise.withResolvers()
    native._selectPending = pause.promise
    assert.equal(await tick(), 'castle')
    assert.equal(ctx.placeInFlight, true)
    assert.equal(key(ctx.castleFlight.cell), key(target))
    assert.equal(native.listenerCount('blockUpdate'), baseline + 1)
    mutate()
    pause.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(ctx.placeInFlight, false)
    assert.equal(transport.state.placeLog.length, 1)
    put(root, 'andesite'); put(root.offset(0, -2, 0), 'andesite')
    put(board, 'spruce_planks'); put(board.offset(0, -2, 0), 'air')
    reserved.clear(); scope = null
  }
  await tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.blockAt(target).name, 'spruce_planks')
  assert.deepEqual(transport.state.placeLog.map(p => [key(p), p.face]), [[key(board), 'west'], [key(target), 'west']])
  // Finish the remaining one-board option. The next cell needs both boards.
  put(board.offset(0, 0, -1), 'birch_planks')
  assert.equal(bot.blockAt(target.offset(-1, 0, 0)).name, 'air')
  const next = target.offset(-1, 0, 0)
  bot.entity.position = next.offset(0.5, -3, 0.5)
  const proposed = castle.peek(bot, st, Date.now(), ctx).independent
  assert.deepEqual([proposed.cell, proposed.side.support, proposed.side.path.parent.board, proposed.side.root].map(key),
    [next, target, board, root].map(key))
  const columns = new Set()
  for (const [part, changed, original] of [
    [root, 'granite', 'andesite'], [board, 'dark_oak_planks', 'spruce_planks'], [target, 'oak_planks', 'spruce_planks'],
    [board.offset(0, -2, 0), 'grass_block', 'air'], [root.offset(0, -2, 0), 'air', 'andesite'],
  ]) {
    const pause = Promise.withResolvers()
    native._selectPending = pause.promise
    await tick()
    assert.equal(key(ctx.castleFlight.cell), key(next))
    put(part, changed)
    pause.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(transport.state.placeLog.length, 2)
    put(part, original)
  }
  for (const hold of [() => reserved.add(key(board)), () => columns.add(board.x + ',' + board.z)]) {
    scope = { columns }
    const pause = Promise.withResolvers()
    native._selectPending = pause.promise
    await tick()
    assert.equal(key(ctx.castleFlight.cell), key(next))
    hold()
    pause.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(transport.state.placeLog.length, 2)
    reserved.clear(); columns.clear()
  }
  await tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.blockAt(next).name, 'spruce_planks')
  assert.deepEqual(transport.state.placeLog.map(p => [key(p), p.face]), [board, target, next].map(p => [key(p), 'west']))

  const fourth = next.offset(-1, 0, 0)
  assert.equal(at.get(key(fourth)).kind, 'planks')
  for (const planned of at.values()) {
    if (planned.kind === 'planks' && key(planned) !== key(fourth)) st.blocked[st.blueprintVersion + ':' + planned.idx] = { retired: true }
  }
  bot.entity.position = fourth.offset(0.5, -3, 0.5)
  assert.equal(castle.peek(bot, st, Date.now(), ctx).independent.cell?.idx, at.get(key(fourth)).idx)
  for (const change of [
    () => put(board, 'birch_planks'), () => reserved.add(key(target)),
    () => columns.add(board.x + ',' + board.z), () => put(target.offset(0, -2, 0), 'grass_block'),
  ]) {
    const pause = Promise.withResolvers()
    native._selectPending = pause.promise
    await tick()
    assert.equal(key(ctx.castleFlight.cell), key(fourth))
    change()
    pause.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(transport.state.placeLog.length, 3)
    put(board, 'spruce_planks'); put(target.offset(0, -2, 0), 'air')
    reserved.clear(); columns.clear()
  }
  await tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.blockAt(fourth).name, 'spruce_planks')
  assert.equal(transport.state.placeLog.length, 4)
  assert.equal(st.phase, 'prep')
  assert.equal(bot.blockAt(yard).name, 'grass_block')
})

test('a grounded fleet builder leaves only its own empty short grass before clicking a deck face', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c
  const origin = pos(22, 1, 36), floor = origin.offset(0, -1, 0), head = origin.offset(0, 1, 0)
  const root = pos(21, 3, 34), target = root.offset(1, 0, 0)
  for (let dy = -3; dy <= 0; dy++) put(root.offset(0, dy, 0), 'andesite')
  put(origin, 'short_grass')
  put(floor, 'grass_block')
  bot.entity.position = origin.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  const blocks = new Map(), full = [[0, 0, 0, 1, 1, 1]], raw = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = raw(p), k = key(p)
    if (blocks.has(k)) { const patch = blocks.get(k); return patch && { ...b, ...patch } }
    return b.name === 'short_grass' ? { ...b, boundingBox: 'empty', shapes: [] } : { ...b, shapes: b.name === 'air' ? [] : full }
  }
  const wood = { name: 'spruce_planks', count: 16 }
  bot.inventory.items = () => [wood]
  bot.equip = async item => { bot.heldItem = item }
  const move = bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  const reserved = new Set()
  t.mock.method(require('../src/fleet-access-record'), 'snapshot', () => ({ jobs: [], reserved, tail: null }))
  const funded = () => {
    t.mock.timers.tick(31000) // ask the ordinary chooser to rescan each changed terrain
    return castle.peek(bot, st, Date.now(), ctx).independent?.funded === true
  }
  for (const [p, patch] of [
    [origin, { boundingBox: 'block', shapes: full }], [origin, { boundingBox: 'empty', shapes: full }],
    [origin, { name: 'fern', boundingBox: 'empty', shapes: [] }], [origin, null], [floor, null],
    [floor, { name: 'magma_block', boundingBox: 'block', shapes: full }],
    [floor, { boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.5, 1]] }], [head, null],
    [head, { name: 'stone', boundingBox: 'block', shapes: full }],
  ]) {
    blocks.set(key(p), patch)
    assert.equal(funded(), false)
    blocks.clear()
  }
  bot.entity.onGround = false
  assert.equal(funded(), false)
  bot.entity.onGround = true
  bot.players.Neighbor = { entity: { position: bot.entity.position } }
  assert.equal(funded(), false)
  delete bot.players.Neighbor
  bot.entities = { flying: { type: 'mob', name: 'bee', position: head.offset(0.5, 0, 0.5) } }
  assert.equal(funded(), false)
  bot.entities = {}
  reserved.add(key(floor))
  assert.equal(funded(), false)
  reserved.clear()
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (const dy of [-1, 0, 1]) blocks.set(key(origin.offset(dx, dy, dz)), { name: 'chest', boundingBox: 'block', shapes: full })
  }
  assert.equal(funded(), false, 'no verified dry exit')
  blocks.clear()
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    blocks.set(key(origin.offset(dx, -1, dz)), { name: 'dirt', boundingBox: 'block', shapes: full })
    blocks.set(key(origin.offset(dx, 0, dz)), { name: 'short_grass', boundingBox: 'empty', shapes: [] })
  }
  assert.equal(funded(), false, 'other grass cannot be a transit cell or stance')
  blocks.clear()
  assert.equal(funded(), true)
  let placed = false
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace())
    assert.deepEqual(ref.position.plus(face), target)
    assert.equal(bot.blockAt(bot.entity.position.floored()).name, 'air')
    put(target, wood.name)
    placed = true
  }
  assert.equal(await tick(), 'castle')
  const walk = ctx.fleetCastleWalk
  assert.ok(walk?.goal, st.status)
  assert.equal(placed, false)
  assert.equal(move.strictNoBreak, true)
  assert.equal(move.canDig, false)
  assert.equal(move.allow1by1towers, false)
  assert.equal(bot.blockAt(walk.goal).name, 'air')
  bot.entity.position = new Vec3(walk.goal.x + 0.5, walk.goal.y, walk.goal.z + 0.5)
  assert.equal(await tick(), 'castle')
  assert.equal(placed, true)
  assert.equal(st.phase, 'prep')
  assert.equal(bot.blockAt(origin).name, 'short_grass')
})

for (const litterAtFeet of [true, false]) {
  test(`held preparation can build across leaf litter ${litterAtFeet ? 'at the origin' : 'surrounding a dry origin'}`, async t => {
    const { c, st, pos, put, tick, yard } = heldGroundCourse(t)
    const { bot, ctx } = c
    const origin = pos(13, 0, 7)
    const ring = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => origin.offset(x, 0, z))
    const litter = litterAtFeet ? [origin] : ring
    for (const p of litter) put(p, 'leaf_litter')
    bot.entity.position = origin.offset(0.5, 0, 0.5)
    bot.entity.onGround = true
    const original = bot.blockAt.bind(bot)
    const cube = [[0, 0, 0, 1, 1, 1]]
    const invalid = new Map()
    bot.blockAt = p => {
      if (invalid.has(key(p))) return invalid.get(key(p))
      const block = original(p)
      const empty = ['air', 'leaf_litter'].includes(block.name)
      return { ...block, boundingBox: empty ? 'empty' : 'block', shapes: empty ? [] : cube }
    }
    const movements = bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
    const reserved = new Set()
    t.mock.method(require('../src/fleet-access-record'), 'snapshot', () => ({ jobs: [], reserved }))
    const candidates = () => castle.peek(bot, st, Date.now(), ctx).independent
    assert.equal(candidates()?.funded, true)
    bot.entity.position.y += 0.1
    bot.entity.onGround = false
    await tick()
    assert.ok(!ctx.fleetCastleWalk, 'an airborne body must not begin a litter-dependent route')
    assert.equal(bot.placed.length, 0)
    bot.entity.onGround = true
    await tick()
    assert.ok(!ctx.fleetCastleWalk, 'a fractional start does not witness contact with the full floor')
    bot.entity.position = origin.offset(0.5, 0, 0.5)
    assert.equal(await tick(), 'castle')
    const walk = ctx.fleetCastleWalk
    assert.ok(walk?.goal, st.status)
    assert.equal(movements.strictNoBreak, true)
    assert.equal(movements.allow1by1towers, false)
    assert.equal(bot.blockAt(walk.goal).name, 'air')

    bot.entity.position.y += 0.1
    bot.entity.onGround = false
    bot.pathfinder.isMoving = () => true
    await tick()
    assert.equal(bot.pathfinder.goal, walk.goal, 'an active native jump keeps its existing goal')
    bot.pathfinder.isMoving = () => false
    bot.entity.position = origin.offset(0.5, 0, 0.5)
    bot.entity.onGround = true

    // At the next ordinary tick, deny the whole only passage using the
    // live reservation ledger (one geometry) or changed collision (other).
    if (litterAtFeet) {
      const floor = origin.offset(0, -1, 0)
      invalid.set(key(floor), { name: 'magma_block', boundingBox: 'block', shapes: cube })
    } else for (const p of ring) reserved.add(key(p))
    await tick()
    assert.notEqual(bot.pathfinder.goal, walk.goal)
    assert.equal(bot.placed.length, 0)
    invalid.clear()
    reserved.clear()
    ctx.castlePrep = null // a fresh terrain pass after the obstacle changes

    if (litterAtFeet) {
      const floor = origin.offset(0, -1, 0)
      for (const unsafeFloor of [
        { name: 'water', boundingBox: 'block', shapes: cube },
        { name: 'grass_block', boundingBox: 'block', shapes: cube, getProperties: () => ({ waterlogged: true }) },
      ]) {
        assert.equal(candidates()?.funded, true)
        invalid.set(key(floor), unsafeFloor)
        assert.notEqual(candidates()?.funded, true, 'cached routes must still cross a dry floor')
        invalid.clear()
      }
      assert.equal(candidates()?.funded, true)
      bot.entities = { bee: { type: 'mob', name: 'bee', position: origin.offset(0.5, 1, 0.5) } }
      assert.notEqual(candidates()?.funded, true, 'a living obstruction invalidates the cached corridor')
      bot.entities = {}
    }

    c.item.count = litterAtFeet ? 0 : 12 // twelve blocks still belong to the shared reserve
    assert.equal(candidates()?.funded, false)
    assert.equal(await tick(), 'castlefetch', 'the reachable stone demand reaches the ordinary acquisition arbiter')
    c.item.count = 64
    for (let i = 0; i < 5 && !ctx.fleetCastleWalk; i++) await tick()
    const goal = ctx.fleetCastleWalk?.goal
    assert.ok(goal, st.status)
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
    const place = bot.placeBlock.bind(bot)
    bot.placeBlock = async (ref, face, { canPlace }) => {
      assert.equal(canPlace(), true)
      assert.equal(bot.blockAt(bot.entity.position.floored()).name, 'air')
      await place(ref, face)
    }
    for (let i = 0; i < 5 && !bot.placed.length; i++) await tick()
    assert.equal(bot.placed.length, 1)
    assert.equal(blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(key(bot.placed[0])).kind, 'stone')
    assert.ok(litter.every(p => bot.blockAt(p).name === 'leaf_litter'))
    assert.equal(bot.blockAt(yard).name, 'grass_block')
  })
}

function supportedDeparture(t, edge = false, laid = false) {
  const { c, st, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c
  const origin = pos(22, 1, 36), neighbor = origin.offset(1, 0, 0)
  if (laid) for (const cell of blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells) {
    if (cell.kind === 'stone') put(cell, 'andesite')
  }
  put(origin, edge ? 'air' : 'stone_slab')
  put(origin.offset(0, -1, 0), edge ? 'air' : 'andesite')
  put(neighbor.offset(0, -1, 0), 'andesite')
  const raw = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = raw(p)
    return { ...b, shapes: b.name === 'air' ? [] : [[0, 0, 0, 1, b.name === 'stone_slab' ? 0.5 : 1, 1]] }
  }
  const stock = { name: 'cobblestone', count: 56 }
  bot.inventory.items = () => [stock]
  bot.entity.position = edge ? origin.offset(0.98, 0, 0.44) : origin.offset(0.5, 0.5, 0.5)
  bot.entity.onGround = true
  const move = bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  return { c, bot, ctx, st, tick, origin, neighbor, move, stock, put, choice: () => castle.peek(bot, st, Date.now(), ctx) }
}

for (const edge of [false, true]) test('verified departure from ' + (edge ? 'neighbor floor contact' : 'a partial surface') + ' keeps placement on strict stances', async t => {
  const { bot, ctx, st, tick, origin, neighbor, move, choice } = supportedDeparture(t, edge)
  assert.equal(choice().independent.funded, true)
  assert.ok(!ctx.castlePrep.stoneWalkArea.visited.has(key(origin)))
  assert.equal(await tick(), 'castle')
  const walk = ctx.fleetCastleWalk
  assert.ok(walk?.departure, st.status)
  assert.equal(key(walk.goal), key(neighbor))
  assert.equal(move.strictNoBreak, true)
  assert.equal(move.canDig, false)
  assert.equal(move.allow1by1towers, false)
  assert.deepEqual(bot.placed, [])
  if (!edge) {
    bot.entity.position = neighbor.offset(0.12, 0.24, 0.5)
    bot.entity.onGround = false
    assert.equal(await tick(), 'castle')
    assert.equal(ctx.fleetCastleWalk, walk, 'the native step may finish an in-flight drop')
    assert.deepEqual(bot.placed, [])
  }
  bot.entity.position = neighbor.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  assert.equal(await tick(), 'castle')
  assert.ok(!ctx.fleetCastleWalk?.departure)
  assert.equal(bot.blockAt(origin).name, edge ? 'air' : 'stone_slab')
})

test('verified departure exposes the ordinary shortage on grounded arrival', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { bot, ctx, tick, neighbor, stock, choice } = supportedDeparture(t)
  stock.count = 20
  assert.equal(choice().independent.funded, false)
  assert.equal(await tick(), 'castle')
  assert.equal(key(ctx.fleetCastleWalk.goal), key(neighbor))
  bot.entity.position = neighbor.offset(0.5, 0, 0.5)
  assert.equal(castle.menuFact(bot, ctx), 'stone-none')
  assert.ok(require('../src/behaviours/castlefetch').demand(bot, ctx).short > 0)
  let action
  for (let i = 0; i < 6 && action !== 'castlefetch'; i++) {
    t.mock.timers.tick(1000)
    action = await tick()
  }
  assert.equal(action, 'castlefetch', require('../src/goal').castleFetchWhy({ castle: castle.menuFact(bot, ctx), time: 'day' }, bot, ctx))
  assert.deepEqual(bot.placed, [])
})

test('no departure without a reachable useful option', async t => {
  const { ctx, bot, choice, tick } = supportedDeparture(t, false, true)
  assert.ok(!choice().departure)
  await tick()
  assert.ok(!ctx.fleetCastleWalk?.departure)
  assert.deepEqual(bot.placed, [])
})

test('h0lo.6: a registry departure request walks the cached exit through walkFromSupport; no request keeps the default', async t => {
  const { ctx, bot, st, neighbor, stock } = supportedDeparture(t)
  const row = require('../src/option-probes').rows('access').find(r => r.id === 'departure')
  stock.count = 0
  ctx.stepFail = { castlefetch: { kinds: { stone: Date.now() } } }
  const choice = castle.peek(bot, st, Date.now(), ctx)
  assert.ok(choice.waiting && !choice.departure, 'held fetch: the default order does not depart')
  assert.ok(ctx.castlePrep.departure, 'the exit is cached')
  ctx.body.owner = 'work' // the arbiter's grant on a castle tick
  castle(bot, ctx) // the executor itself: the goal layer would pick castlefetch here
  assert.ok(!ctx.fleetCastleWalk?.departure, 'no request, no decision change')
  assert.equal(row.start(bot, ctx).action, 'castle')
  castle(bot, ctx)
  assert.equal(ctx.castlePrepRequest, null, 'one-shot')
  assert.ok(ctx.fleetCastleWalk?.departure, st.status)
  assert.equal(key(ctx.fleetCastleWalk.goal), key(neighbor))
  assert.equal(bot.pathfinder.movements.canDig, false, 'the same guarded no-edit walk')
  const walk = ctx.fleetCastleWalk
  ctx.step = 'castle' // the step this executor runs under
  castle(bot, ctx) // still on the origin block: the requested walk is not cancelled
  assert.equal(ctx.fleetCastleWalk, walk)
  assert.deepEqual(bot.placed, [])
})

// qxql.127.11: an origin that is not a valid flood root for any reason is
// repaired by one no-edit step, without a funded demand.
function invalidRoot(t, shape, workers = 1) {
  const { c, st, pos, put, tick, members } = heldGroundCourse(t, Math.PI, workers)
  const origin = pos(22, 1, 36)
  put(origin, 'air')
  put(origin.offset(0, -1, 0), shape === 'slab' ? 'stone_slab_top' : 'andesite')
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) put(origin.offset(dx, -1, dz), 'andesite')
  for (const { bot } of members) {
    const raw = bot.blockAt.bind(bot)
    bot.blockAt = p => {
      const b = raw(p)
      return { ...b, shapes: b.name === 'air' ? [] : [b.name === 'stone_slab_top' ? [0, 0.5, 0, 1, 1, 1] : [0, 0, 0, 1, 1, 1]] }
    }
    bot.inventory.items = () => [{ name: 'cobblestone', count: 4 }]
    bot.entity.position = origin.offset(0.5, 0, 0.5)
    bot.entity.onGround = true
    bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  }
  return { c, st, origin, put, tick, members }
}

test('a shared voxel is repaired by a no-edit step to different cells, then roots a component', async t => {
  const { origin, members, put } = invalidRoot(t, 'full', 2)
  put(origin.offset(1, 0, 0), 'stone') // one blocked exit must not merge the two choices
  const [a, b] = members
  a.bot.players[b.bot.username] = { username: b.bot.username, entity: { position: b.bot.entity.position } }
  b.bot.players[a.bot.username] = { username: a.bot.username, entity: { position: a.bot.entity.position } }
  const goals = []
  for (const m of members) {
    const st = m.ctx.castle
    const choice = castle.peek(m.bot, st, Date.now(), m.ctx)
    assert.ok(choice.departure?.repair, 'repair without a funded demand: ' + JSON.stringify(choice.reason))
    assert.equal(choice.departure.distanceTo(origin), 1)
    goals.push(key(choice.departure))
    await m.ticker.tick()
    assert.equal(key(m.ctx.fleetCastleWalk?.goal), goals.at(-1))
    assert.equal(m.bot.pathfinder.movements.canDig, false)
    assert.deepEqual(m.bot.placed, [])
  }
  assert.notEqual(goals[0], goals[1], 'co-occupants pick different exits')
  for (const m of members) {
    const [x, y, z] = goals.shift().split(',').map(Number)
    m.bot.entity.position = new Vec3(x + 0.5, y, z + 0.5)
    m.bot.players = Object.fromEntries(Object.entries(m.bot.players).filter(([n]) => !members.some(o => o.bot.username === n)))
    castle.peek(m.bot, m.ctx.castle, Date.now(), m.ctx)
    assert.ok(m.ctx.castlePrep.stoneWalkArea.visited.size > 1, 'the new pose roots a non-empty component')
  }
})

test('a top-slab support (non-full, not a hand-written shape) is repaired too', async t => {
  const { c, origin, tick } = invalidRoot(t, 'slab')
  const choice = castle.peek(c.bot, c.ctx.castle, Date.now(), c.ctx)
  assert.ok(choice.departure?.repair)
  assert.equal(choice.departure.distanceTo(origin), 1)
  await tick()
  assert.equal(key(c.ctx.fleetCastleWalk?.goal), key(choice.departure))
  assert.deepEqual(c.bot.placed, [])
})

test('root repair negative controls: valid root, no dry exit, occupied or reserved exits', t => {
  const { c, origin, put } = invalidRoot(t, 'slab')
  const peek = () => castle.peek(c.bot, c.ctx.castle, Date.now(), c.ctx).departure
  put(origin.offset(0, -1, 0), 'andesite')
  assert.ok(!peek(), 'a valid root needs no repair')
  put(origin.offset(0, -1, 0), 'stone_slab_top')
  const exits = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => origin.offset(dx, 0, dz))
  for (const p of exits) put(p, 'stone')
  assert.ok(!peek(), 'no exit without an edit')
  for (const p of exits) put(p, 'air')
  exits.forEach((p, i) => { c.bot.players['Other' + i] = { username: 'Other' + i, entity: { position: p.offset(0.5, 0, 0.5) } } })
  assert.ok(!peek(), 'every exit occupied')
})

// qxql.127.16: the repair is a no-edit walk; each veto below must keep it from starting.
const rootRepairControls = {
  'owner order': ({ c }) => c.say('follow me'),
  fight: ({ bot, origin }) => { bot.entities = { 7: { id: 7, name: 'zombie', type: 'hostile', isValid: true, position: origin.offset(3.5, 0, 0.5) } } },
  'live dig': ({ bot }) => { bot.targetDigBlock = {} },
  'dig in flight': ({ ctx }) => { ctx.digInFlight = true },
  'live place': ({ ctx }) => { ctx.placeInFlight = true },
  'open window': ({ bot }) => { bot.currentWindow = {} },
  'reserved target': ({ t, origin }) => {
    const reserved = new Set([[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => key(origin.offset(dx, 0, dz))))
    t.mock.method(require('../src/fleet-access-record'), 'snapshot', () => ({ jobs: [], reserved, tail: null }))
  },
  'parked peer': ({ ctx }) => { ctx.castle.parked = true },
}
for (const [name, veto] of Object.entries(rootRepairControls)) test('root repair control: ' + name + ' fires no repair step', async t => {
  const { c, origin, tick } = invalidRoot(t, 'slab')
  const { bot, ctx } = c
  assert.ok(castle.peek(bot, ctx.castle, Date.now(), ctx).departure?.repair, 'baseline: the repair is on offer')
  ctx.castlePrep.departure = null
  ctx.castlePrep.at = 0
  veto({ t, c, bot, ctx, origin })
  await tick()
  assert.ok(!ctx.fleetCastleWalk?.departure, 'no repair walk')
  assert.notEqual(bot.pathfinder.goal?.constructor.name, 'GoalBlock', 'no repair goal')
  assert.deepEqual(bot.placed, [])
})

test('sleep, airborne origins, changed floor, and stop veto departure', async t => {
  const { c, ctx, bot, tick, neighbor, choice, put } = supportedDeparture(t)
  bot.isSleeping = true
  assert.ok(!choice().departure)
  bot.isSleeping = false
  bot.entity.onGround = false
  assert.ok(!choice().departure)
  bot.entity.onGround = true
  assert.ok(choice().departure)
  await tick()
  assert.ok(ctx.fleetCastleWalk?.departure)
  bot.entity.position = neighbor.offset(0.1, 0.2, 0.5)
  bot.entity.onGround = false
  put(neighbor.offset(0, -1, 0), 'water')
  await tick()
  assert.ok(!ctx.fleetCastleWalk?.departure)
  c.say('stop')
  await tick()
  assert.equal(bot.pathfinder.goal, null)
  assert.deepEqual(bot.placed, [])
})

test('a late peer or another body owner can interrupt a verified departure', async t => {
  for (const reason of ['peer', 'stop', 'borrowed']) await t.test(reason, async t => {
    const { c, bot, ctx, tick, neighbor } = supportedDeparture(t)
    await tick()
    const active = ctx.fleetCastleWalk
    assert.ok(active?.departure)
    const borrowed = { x: 8, y: 80, z: 8 }
    if (reason === 'peer') {
      bot.entity.position = neighbor.offset(0.1, 0.2, 0.5)
      bot.entity.onGround = false
      bot.players.Other = { entity: { position: neighbor.offset(0.5, 0, 0.5) } }
    }
    if (reason === 'stop') c.say('stop')
    if (reason === 'borrowed') bot.pathfinder.setGoal(borrowed)
    await tick()
    if (reason === 'stop') {
      assert.equal(ctx.work, false)
      assert.equal(await tick(), 'idle')
    } else assert.ok(!ctx.fleetCastleWalk?.departure)
    assert.equal(bot.pathfinder.goal, reason === 'borrowed' ? borrowed : null)
    assert.deepEqual(bot.placed, [])
  })
})

test('a partial contact over an unreadable gap does not seed a route', t => {
  const { ctx, origin, choice, put } = supportedDeparture(t)
  put(origin.offset(0, -1, 0), 'air')
  assert.ok(!choice().departure)
  assert.ok(!ctx.castlePrep.stoneWalkArea?.entry)
})

test('grass-covered edge needs continuous full-footing contact and a clear, permitted sweep to a strict landing', () => {
  const { edgeDeparture, fullBlock } = require('../src/fleet-stone-stance')
  const origin = new Vec3(0, 64, 0), west = origin.offset(-1, 0, 0), north = origin.offset(0, 0, -1)
  const corner = west.offset(0, 0, -1), start = origin.offset(0.219, 0, 0.499)
  const air = { name: 'air', boundingBox: 'empty', shapes: [], stateId: 0 }
  const grass = { ...air, name: 'short_grass', stateId: 7 }
  const floor = { name: 'grass_block', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], stateId: 9 }
  const cells = new Map([[key(west), grass], [key(west.offset(0, -1, 0)), floor], [key(north.offset(0, -1, 0)), floor]])
  const bot = { blockAt: p => cells.has(key(p)) ? cells.get(key(p)) : air }
  const safe = (b, p) => b.blockAt(p)?.name === 'air' && fullBlock(b.blockAt(p.offset(0, -1, 0)))
  const choose = (pos = start, clear = () => true) => edgeDeparture(bot, pos, safe, clear)
  assert.equal(key(choose()), key(north))
  assert.deepEqual(choose().edgeSupport, { p: west, floor: 9, grass: 7 })
  assert.equal(choose(origin.offset(0.29, 0, 0.499)), null, 'the two floor contacts would be separated by a gap')
  assert.equal(choose(start, p => !p.equals(corner)), null, 'occupied or reserved swept corner')
  for (const [pos, block] of [
    [west, { ...grass, shapes: [[0, 0, 0, 1, 0.25, 1]] }],
    [west.offset(0, -1, 0), air], [north.offset(0, -1, 0), null],
    [north, grass], [corner.offset(0, 1, 0), floor]
  ]) {
    const k = key(pos), old = cells.get(k)
    cells.set(k, block)
    assert.equal(choose(), null)
    if (old) cells.set(k, old)
    else cells.delete(k)
  }
})

function coveredDeparture(t, laid = false) {
  const f = supportedDeparture(t, false, laid)
  const { bot, origin, put } = f
  put(origin, 'short_grass')
  put(origin.offset(0, -1, 0), 'grass_block')
  bot.entity.position = origin.offset(0.5, 0, 0.5)
  const raw = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = raw(p)
    return b.name === 'short_grass' ? { ...b, stateId: 7, boundingBox: 'empty', shapes: [] }
      : { ...b, stateId: b.name === 'grass_block' ? 9 : b.name === 'dirt' ? 10 : 0 }
  }
  return f
}

test('grounded grass departure requires useful work and keeps the original full floor pinned', async t => {
  const { bot, ctx, tick, choice, origin, put } = coveredDeparture(t)
  const to = choice().departure
  assert.ok(to, 'a neighboring strict landing connects to funded work')
  assert.equal(bot.blockAt(to).name, 'air')
  assert.equal(key(to.edgeSupport.p), key(origin))
  assert.equal(to.edgeSupport.floor, 9)
  bot.isSleeping = true
  assert.ok(!choice().departure)
  bot.isSleeping = false
  bot.entity.onGround = false
  assert.ok(!choice().departure)
  bot.entity.onGround = true
  await tick()
  assert.ok(ctx.fleetCastleWalk?.departure)
  put(origin.offset(0, -1, 0), 'dirt')
  await tick()
  assert.ok(!ctx.fleetCastleWalk?.departure)
  assert.deepEqual(bot.placed, [])
  assert.equal(bot.blockAt(origin).name, 'short_grass')
})

test('covered origin without useful work keeps the bot in place', async t => {
  const { bot, ctx, choice, tick } = coveredDeparture(t, true)
  assert.ok(!choice().departure)
  await tick()
  assert.ok(!ctx.fleetCastleWalk?.departure)
  assert.deepEqual(bot.placed, [])
})

function gateFixture(c, v = version) {
  const speaker = c.bot.players[owner].entity
  const { site, rot } = require('../src/chat').castleSite(speaker.position, speaker.yaw, v)
  const { cells } = blueprint.absPlan(site, rot, v)
  const materials = { stone: 'cobblestone', stairs: 'oak_stairs', frame: 'oak_log', planks: 'oak_planks', fence: 'oak_fence', torch: 'torch', chest: 'chest', door: 'oak_door' }
  const blocks = new Map()
  for (const cell of cells) {
    if (!materials[cell.kind]) continue
    blocks.set(key(cell), { name: materials[cell.kind], getProperties: () => ({ facing: blueprint.faceName(cell.face), half: 'bottom' }) })
  }
  blocks.delete(key(cells.find(o => o.kind === 'planks')))
  c.bot.blockAt = p => blocks.get(key(p)) || { name: 'air' }
  c.bot.findBlocks = ({ point, matching, maxDistance, count }) => cells
    .filter(p => matching(c.bot.blockAt(p)) && point.distanceTo(p) <= maxDistance)
    .slice(0, count)
  return { site, rot, blocks }
}

test('broadcast adoption shares a verified parked castle, survives restart and needs explicit repair', async t => {
  const { client } = setup(t)
  const [a, b, late] = names.map(client)
  for (const c of [a, b]) {
    gateFixture(c)
    c.say('castle adopt 10')
    assert.match(c.bot.chats.at(-1), /structural mismatches 1/)
    const st = c.ctx.castle
    assert.ok(st.parked && st.fleetId)
    assert.equal(c.ctx.home.kind, 'castle')
    assert.equal(c.ctx.home.memberIndex, names.indexOf(c.bot.username))
    assert.equal(st.phase, 'complete')
    c.say('castle adopt 10')
    assert.equal(c.ctx.castle, st)
  }
  assert.equal(a.ctx.castle.fleetId, b.ctx.castle.fleetId)
  late.say(order)
  assert.equal(late.ctx.castle, undefined)
  const resumed = client(a.bot.username)
  gateFixture(resumed)
  assert.equal(resumed.restore().castle, 1)
  assert.equal(resumed.ctx.castle.parked, true)
  assert.equal(resumed.ctx.castle.adopted, true)
  assert.equal(resumed.ctx.home.kind, 'castle')
  resumed.ctx.home.bedA = require('../src/residence').CASTLE.beds(resumed.ctx.home)[1].foot
  resumed.ctx.home.sleptA = true
  assert.equal(resumed.ticker.selectResidence(), false)
  assert.equal(resumed.ctx.home.bedA, undefined)
  assert.equal(resumed.ctx.home.sleptA, undefined)
  await resumed.tickCastle()
  assert.deepEqual(resumed.bot.placed, [])
  resumed.say('castle')
  assert.match(resumed.bot.chats.at(-1), /castle/)
  resumed.say('castle repair')
  assert.match(resumed.bot.chats.at(-1), /planks 1.*repairing/)
  assert.equal(resumed.ctx.castle.parked, false)
  resumed.say('castle forget')
  assert.ok(!resumed.ctx.castle)
  assert.equal(fleet.isCurrent(b.bot, b.ctx.castle), false)
})

test('adoption respects owner and address, visibility, scale and search guards', t => {
  const { client, dir } = setup(t)
  const a = client(names[0])
  a.say('castle adopt')
  assert.match(a.bot.chats.at(-1), /castle check: unloaded.*closer/)
  gateFixture(a, blueprint.BLUEPRINT_VERSION)
  a.say('castle adopt', 'Visitor')
  a.say(names[1] + ': castle adopt')
  a.say('castle adopt 201')
  a.say('castle adopt -1')
  const speaker = a.bot.players[owner].entity
  delete a.bot.players[owner].entity
  a.say('castle adopt')
  a.bot.players[owner].entity = speaker
  a.ctx.pendingSearch = { kind: 'castle' }
  a.say('castle adopt')
  assert.ok(a.ctx.pendingSearch)
  delete a.ctx.pendingSearch
  assert.ok(!a.ctx.castle)
  assert.deepEqual(fs.readdirSync(dir), [])
  a.say(names[0] + ': castle adopt')
  assert.ok(a.ctx.castle?.parked && !a.ctx.castle.fleetId)
  assert.equal(fleet.read(a.bot, fleet.begin(a.bot)), null)
})

test('castle adopt 100 checks real blocks despite overlapping home records', t => {
  const { client } = setup(t)
  const a = client(names[0])
  const v = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 100)
  const speaker = a.bot.players[owner].entity
  const { site } = require('../src/chat').castleSite(speaker.position, speaker.yaw, v)
  const home = { site }
  a.ctx.home = home
  t.mock.method(require('../src/memory'), 'personalSites', () => ({ homes: [home] }))
  a.say('castle adopt 100')
  assert.match(a.bot.chats.at(-1), /castle check: unloaded/)
  assert.ok(!a.ctx.castle)
  gateFixture(a, v)
  a.say('castle adopt 100')
  assert.ok(a.ctx.castle?.parked && a.ctx.castle.fleetId)
  assert.equal(a.ctx.home.kind, 'castle')
  assert.equal(a.ctx.hutHome, home)
  assert.deepEqual(a.bot.placed, [])
})

test('a different winning proposal or a retired ticket prevents adoption', t => {
  const { client } = setup(t)
  const a = client(names[0])
  gateFixture(a)
  const publish = fleet.publish
  t.mock.method(fleet, 'publish', (bot, ticket, proposal) => {
    const winner = publish(bot, ticket, { ...proposal, rot: 3 })
    return winner
  })
  a.say('castle adopt 10')
  assert.ok(!a.ctx.castle)
  fleet.retire(a.bot, fleet.begin(a.bot))
  fleet.publish.mock.mockImplementation((bot, ticket, proposal) => {
    const winner = publish(bot, ticket, proposal)
    fleet.retire(bot, ticket)
    return winner
  })
  a.say('castle adopt 10')
  assert.ok(!a.ctx.castle)
})

test('Baritone listeners outside the roster ignore broadcast adoption but accept private orders', t => {
  const { client, dir } = setup(t)
  const listener = client('Observer')
  gateFixture(listener)
  listener.say('castle adopt 10')
  assert.ok(!listener.ctx.castle)
  assert.deepEqual(listener.bot.chats, [])
  assert.deepEqual(fs.readdirSync(dir), [])
  listener.say('Observer: castle adopt 10')
  assert.ok(listener.ctx.castle?.parked && !listener.ctx.castle.fleetId)
})

test('solo adoption becomes home while parked and survives restart', t => {
  const { client } = setup(t)
  process.env.BOT_FLEET = ''
  const residence = require('../src/residence')
  const a = client(names[0])
  gateFixture(a, blueprint.BLUEPRINT_VERSION)
  a.say('castle adopt')
  const resumed = client(names[0])
  assert.equal(resumed.restore().castle, 1)
  const st = resumed.ctx.castle
  assert.ok(st.parked && st.adopted)
  assert.equal(a.ctx.home.kind, 'castle')
  assert.equal(resumed.ticker.selectResidence(), false)
  assert.equal(resumed.ctx.home.kind, 'castle')
  assert.equal(residence.nightHome(resumed.ctx, st.site), resumed.ctx.home)
  assert.equal(residence.nightHome({ peerCastle: st }, st.site).kind, 'castle')
  resumed.say('castle go')
  assert.equal(st.parked, false)
  resumed.say('castle stop')
  assert.equal(resumed.ticker.selectResidence(), false)
  assert.equal(resumed.ctx.home.kind, 'castle')
})

test('nearby adoption auto-detects a shared castle with no yaw or a wrong growth hint', t => {
  const { client } = setup(t)
  const [a, b, sameShape] = names.map(client)
  const v = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 100)
  for (const c of [a, b, sameShape]) {
    const { site, rot } = gateFixture(c, v)
    const speaker = c.bot.players[owner].entity
    speaker.position = new Vec3(-18, 68, 4)
    if (c === a) delete speaker.yaw
    else speaker.yaw = Math.PI
    c.say(c === a ? 'castle adapt 10' : c === sameShape ? 'castle adopt 99' : 'castle adopt')
    assert.match(c.bot.chats.at(-1), /adopted castle .*growth 100%/)
    assert.equal(c.ctx.castle.blueprintVersion, v)
    assert.equal(c.ctx.castle.rot, rot)
    assert.deepEqual(c.ctx.castle.site, site)
    assert.ok(c.ctx.castle.parked)
    assert.deepEqual(c.bot.placed, [])
  }
  assert.equal(a.ctx.castle.fleetId, b.ctx.castle.fleetId)
  assert.equal(a.ctx.castle.fleetId, sameShape.ctx.castle.fleetId)
})

test('nearby adoption reports best structural evidence without publishing a damaged site', t => {
  const { client, dir } = setup(t)
  const c = client(names[0])
  const { blocks } = gateFixture(c)
  for (const [k, block] of blocks) if (block.name === 'oak_planks') blocks.delete(k)
  c.say('castle adopt')
  assert.match(c.bot.chats.at(-1), /Best match at .*growth .*\d+\/\d+ structural blocks/)
  assert.ok(!c.ctx.castle)
  assert.deepEqual(fs.readdirSync(dir), [])
  blocks.clear()
  c.say('castle adapt')
  assert.match(c.bot.chats.at(-1), /door or storage chest/)
})

test('one shared lighthouse shelves both fleet and personal castles through restart and forget', t => {
  const { client } = setup(t)
  const a = client(names[0]), b = client(names[1])
  a.say(order)
  const castleId = a.ctx.castle.fleetId
  a.ctx.castle.phase = 'complete'
  a.ticker.saveMemory()
  b.ticker.setCastle({ site: { x: -110, y: 64, z: 2 }, rot: 0, blueprintVersion: 3, phase: 'complete' })
  for (const c of [a, b]) {
    c.bot.players[owner].entity.position = new Vec3(100, 64, 100)
    c.say('build lighthouse 92')
    assert.ok(c.ctx.castle.fleetTower)
    assert.equal(c.ctx.castleShelf.phase, 'complete')
    assert.equal(c.ctx.castle.blueprintVersion, blueprint.lighthouseVersion(92))
  }
  assert.equal(a.ctx.castle.fleetId, b.ctx.castle.fleetId)
  assert.notEqual(a.ctx.castle.fleetId, castleId)
  const r = client(names[0])
  r.restore()
  assert.equal(r.ctx.castle.fleetId, a.ctx.castle.fleetId)
  assert.equal(r.ctx.castleShelf.fleetId, castleId)
  const s = client(names[1])
  s.restore()
  assert.equal(s.ctx.castle.fleetId, a.ctx.castle.fleetId)
  assert.equal(s.ctx.castleShelf.site.x, -110)
  r.say('lighthouse forget')
  assert.equal(r.ctx.castle.fleetId, castleId)
  assert.ok(fleet.isCurrent(r.bot, r.ctx.castle))
  s.say('lighthouse forget')
  assert.equal(s.ctx.castle.site.x, -110)
})

test('repeat broadcast recruits a helper to the existing solo lighthouse without restarting prep', t => {
  const { client } = setup(t)
  const a = client(names[0]), b = client(names[1])
  const site = { x: 25, y: 65, z: 12 }
  a.activate()
  a.ticker.setCastle({ site, rot: 3, blueprintVersion: blueprint.lighthouseVersion(92), phase: 'body' })
  b.activate()
  b.bot.game.dimension = 'the_nether'
  assert.equal(require('../src/memory').soloLighthouse(b.bot, blueprint.lighthouseVersion(92)), null)
  b.bot.game.dimension = 'overworld'
  b.say('build lighthouse 92')
  a.say('build lighthouse 92')
  assert.equal(b.ctx.castle.phase, 'body')
  assert.deepEqual(b.ctx.castle.site, site)
  assert.ok(a.ctx.castle.fleetTower)
  assert.equal(a.ctx.castle.fleetId, b.ctx.castle.fleetId)
  const restart = client(names[0])
  restart.restore()
  assert.equal(restart.ctx.castle.fleetId, b.ctx.castle.fleetId)
})

test('forgetting the tower cannot retire a different fleet castle on a later order', t => {
  const { client } = setup(t)
  const a = client(names[0]), b = client(names[1])
  a.say(order)
  const id = a.ctx.castle.fleetId
  b.bot.players[owner].entity.position = new Vec3(100, 64, 100)
  b.say('build lighthouse 92')
  assert.ok(b.ctx.castle.fleetTower)
  b.say('lighthouse forget')
  b.say(order)
  assert.equal(b.ctx.castle.fleetId, id)
})

test('completed fleet lighthouse needs a restart inspection until explicitly clean', t => {
  const { client } = setup(t)
  const a = client(names[0])
  a.say('build lighthouse 92')
  a.ctx.castle.phase = 'complete'
  for (const owed of [undefined, false, true]) {
    a.ctx.castle.upkeepOwed = owed
    a.ticker.saveMemory()
    const r = client(names[0])
    r.restore()
    assert.equal(r.ctx.castle.upkeepOwed, owed !== false)
  }
})

test('adopt alongside legacy tower keeps the sweep through restart and shares a separate castle', async t => {
  const { client } = setup(t)
  const a = client(names[0]), b = client(names[1])
  const tower = fleet.publish(a.bot, fleet.begin(a.bot), {
    site: { x: 100, y: 64, z: 100 }, rot: 0, blueprintVersion: blueprint.lighthouseVersion(92),
  })
  for (const c of [a, b]) {
    c.activate()
    c.ticker.setCastle({ ...tower, phase: 'body' })
    gateFixture(c)
    c.say('castle adopt 10')
    assert.match(c.bot.chats.at(-1), /another project/)
    c.ctx.castle.phase = 'complete'
    c.ctx.castle.upkeepOwed = true
    c.say('castle adopt 10')
    assert.match(c.bot.chats.at(-1), /adopted castle .*lighthouse cleanup/)
    assert.equal(c.ctx.castle.fleetId, tower.fleetId)
    assert.equal(c.ctx.home.kind, 'castle')
    assert.equal(c.ctx.castleShelf.residence, true)
    assert.equal(c.ctx.castleShelf.parked, true)
    c.say('castle tidy')
    assert.equal(c.ctx.castleShelf.pendingMaintenance, 'tidy')
    c.say('castle stop')
    assert.equal(c.ctx.castleShelf.pendingMaintenance, undefined)
    c.say('castle repair')
    assert.match(c.bot.chats.at(-1), /repair queued after lighthouse cleanup/)
    assert.equal(c.ctx.castle.fleetId, tower.fleetId)
    c.say('castle forget')
    assert.ok(fleet.isCurrent(c.bot, tower))
    c.say('lighthouse stop')
    assert.ok(c.ctx.castle.parked)
    c.say('lighthouse go')
    assert.equal(c.ctx.castle.parked, false)
  }
  assert.equal(a.ctx.castleShelf.fleetId, b.ctx.castleShelf.fleetId)
  assert.ok(fleet.isCurrent(a.bot, tower))
  const r = client(names[0])
  r.restore()
  assert.equal(r.ctx.castle.upkeepOwed, true)
  assert.equal(r.ctx.castleShelf.fleetId, b.ctx.castleShelf.fleetId)
  assert.equal(r.ctx.castleShelf.pendingMaintenance, 'repair')
  r.ticker.setCastle(null)
  r.ctx.tidyLegMs = 123456
  await require('../src/chat').advancePendingSearch(r.bot, r.ticker, r.ctx)
  assert.equal(r.ctx.tidyLegMs, 0)
  assert.equal(r.ctx.castle.pendingMaintenance, undefined)
  assert.equal(r.ctx.castle.parked, false)
  assert.ok(require('../src/behaviours/castle').manualActive(r.ctx.castle, Date.now()))
  assert.ok(r.ctx.castle.adopted && fleet.isCurrent(r.bot, r.ctx.castle))
})

test('tower lead takes the exterior only after the assigned worker switched active projects', t => {
  const { client } = setup(t)
  const lead = client(names[0]), worker = client(names[2])
  const memory = require('../src/memory')
  const v = blueprint.lighthouseVersion(92)
  lead.activate()
  const tower = fleet.publish(lead.bot, fleet.begin(lead.bot, v), {
    site: { x: 100, y: 64, z: 100 }, rot: 0, blueprintVersion: v,
  })
  const residence = fleet.publish(lead.bot, fleet.begin(lead.bot), {
    site: { x: 5, y: 64, z: 5 }, rot: 0, blueprintVersion: 3,
  })
  lead.ticker.setCastle({ ...tower, phase: 'complete' })
  function refresh() {
    lead.activate()
    return memory.towerRelief(lead.bot)
  }
  assert.equal(refresh(), false)
  worker.activate()
  worker.ticker.setCastle({ ...tower, phase: 'complete' })
  worker.ticker.shelveCastle({ ...residence, phase: 'complete', adopted: true })
  assert.equal(refresh(), false)
  worker.activate()
  worker.ticker.setCastle(null)
  assert.equal(refresh(), true)
  worker.activate()
  worker.ticker.setCastle({ ...tower, phase: 'complete' })
  assert.equal(refresh(), false)
})

test('explicit lighthouse tidy after handback verifies the surviving tower and preserves the adopted castle', t => {
  const { client } = setup(t)
  const c = client(names[0])
  c.activate()
  const v = blueprint.lighthouseVersion(92)
  const tower = fleet.publish(c.bot, fleet.begin(c.bot), {
    site: { x: 100, y: 64, z: 100 }, rot: 0, blueprintVersion: v,
  })
  const home = fleet.publish(c.bot, fleet.begin(c.bot), {
    site: { x: 5, y: 64, z: 5 }, rot: 0, blueprintVersion: version, adopted: true,
  })
  c.ticker.setCastle({ ...home, phase: 'complete', parked: true })
  c.say('lighthouse tidy')
  assert.equal(c.ctx.castle.fleetId, home.fleetId)
  const blocks = new Map()
  const materials = { white_stripe: 'white_wool', red_stripe: 'red_wool', lamp: 'glowstone', stone: 'cobblestone', stairs: 'oak_stairs', planks: 'oak_planks', fence: 'oak_fence', torch: 'torch', door: 'oak_door' }
  for (const cell of blueprint.absPlan(tower.site, tower.rot, v).cells) {
    if (materials[cell.kind]) blocks.set(key(cell), { name: materials[cell.kind], getProperties: () => ({ facing: blueprint.faceName(cell.face), half: 'bottom' }) })
  }
  c.bot.blockAt = p => blocks.get(key(p)) || { name: 'air' }
  c.say('lighthouse')
  assert.equal(c.ctx.castle.fleetId, home.fleetId)
  c.say('lighthouse tidy')
  assert.equal(c.ctx.castle.fleetId, tower.fleetId)
  assert.equal(c.ctx.castle.upkeepOwed, true)
  assert.equal(c.ctx.castleShelf.fleetId, home.fleetId)
  assert.equal(c.ctx.castleShelf.parked, true)
  fleet.retire(c.bot, fleet.ticketOf(tower))
  c.say('lighthouse tidy')
  assert.equal(c.ctx.castle.fleetId, home.fleetId)
  assert.equal(c.ctx.castle.parked, true)
  c.say('lighthouse tidy')
  assert.equal(c.ctx.castle.fleetId, home.fleetId)
})

test('fleet prep yields a fill with alternating trap exits and retries it safely', async t => {
  const { c, pos, put, tick } = prepWorld(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const wall = pos(11, 7)
  const footing = wall.offset(0, -1, 0)
  put(footing, 'air')
  c.say('build castle')
  c.bot.entity.position = wall.offset(1.5, 0, 0.5)
  let exits = 0
  const trap = t.mock.method(require('../src/enclosed'), 'trapsSelf', (bot, cell) => cell.prep === 'fill' ? wall.offset(++exits % 2 ? 1 : -1, 0, 0) : null)
  for (let i = 0; i < 8; i++) {
    await tick()
    t.mock.timers.tick(1000)
  }
  assert.equal(exits, 2)
  assert.equal(c.bot.blockAt(footing).name, 'air')
  assert.equal(c.ctx.castle.phase, 'prep')
  trap.mock.restore()
  t.mock.timers.tick(16000)
  for (let i = 0; i < 10 && c.ctx.castle.phase === 'prep'; i++) await tick()
  assert.equal(c.bot.blockAt(footing).name, 'cobblestone')
})

test('fleet prep approaches distant fill at a supported height above caves', async t => {
  const { c, pos, put, tick } = prepWorld(t)
  const wall = pos(11, 7)
  put(wall.offset(0, -1, 0), 'air')
  c.say('build castle')
  c.bot.entity.position = wall.offset(9.5, 0, 0.5)
  await tick()
  const goal = c.ctx.castleGoal
  const { goalToBaritone } = require('../src/bridge')
  const from = wall.offset(9.5, -3, 0.5)
  const cmd = goalToBaritone(goal, from, (x, y, z) => c.bot.blockAt(new Vec3(x, y, z)))
  assert.equal(cmd, `#goto ${wall.x + 2} ${wall.y} ${wall.z}`)
  assert.equal(goalToBaritone(goal, from, () => null), `#near ${wall.x} ${wall.y - 1} ${wall.z} 3`)
})

test('held prep lays reachable stone before crossing the deck for a preferred slot', async t => {
  const { c, st, stones, put, pos, tick } = heldGroundCourse(t, Math.PI, names.length)
  c.activate()
  const { bot } = c
  bot.entity.onGround = true
  const origin = pos(13, 0, 11)
  bot.entity.position = origin.offset(0.5, 0, 0.5)
  bot.players[names[1]] = { entity: { position: bot.entity.position.offset(9, 0, 0) } }
  const { index, size } = fleet.placementSlot(bot)
  const preferred = p => (p.x - st.site.x + p.z - st.site.z) % size === index
  const distance = p => Math.hypot(p.x - origin.x, p.z - origin.z)
  const near = stones.find(p => !preferred(p) && distance(p) >= 1 && distance(p) <= 3)
  const far = stones.find(p => preferred(p) && distance(p) > 9 && distance(p) < 14)
  assert.ok(near && far)
  for (const p of stones) if (p !== near && p !== far) put(p, 'chest')
  await tick()
  assert.deepEqual(bot.placed.map(key), [key(near)])
})

test('broadcast remodel keeps one site and changes the plan for live and offline members only on request', t => {
  const { client } = setup(t)
  const [a, b, offline] = names.slice(0, 3).map(client)
  a.activate()
  const ticket = fleet.begin(a.bot)
  const site = { x: 5, y: 64, z: 2 }
  const anchor = fleet.publish(a.bot, ticket, { site, rot: 1, blueprintVersion: 200003 })
  for (const peer of [a, b, offline]) {
    peer.activate()
    peer.ticker.setCastle({ ...anchor, phase: 'prep', blocked: {} })
  }
  a.say('castle remodel', 'Stranger')
  assert.equal(fleet.read(a.bot, ticket).blueprintVersion, 200003)
  a.say('castle remodel')
  b.activate()
  require('../src/memory').syncFleetCastle(b.bot, b.ctx)
  const after = client(names[2])
  after.restore()
  for (const peer of [a, b, after]) {
    assert.equal(peer.ctx.castle?.blueprintVersion, 200005)
    assert.equal(peer.ctx.castle.remodelFrom, 200003)
    assert.deepEqual(peer.ctx.castle.site, site)
    assert.equal(peer.ctx.castle.rot, 1)
    assert.equal(peer.ctx.castle.fleetId, anchor.fleetId)
    assert.equal(peer.ctx.castle.phase, 'prep')
  }
  a.say('castle remodel')
  assert.equal(a.ctx.castle.blueprintVersion, 200005)
  fleet.retire(a.bot, ticket)
  assert.equal(fleet.status(a.bot, a.ctx.castle), 'ended')
})

test('remodel reclaims obsolete blocks, grades both path lanes and preserves completed walls and high storage', t => {
  const { client, blocks } = setup(t)
  const { bot } = client(names[0])
  const site = { x: 1, y: 64, z: 2 }
  const st = { fleetProject: 1, site, rot: 1, blueprintVersion: 200005, remodelFrom: 200003, phase: 'prep' }
  const { at } = blueprint.absPlan(site, 1, 200005)
  const old = blueprint.absPlan(site, 1, 200003).cells
  const slab = old.find(p => p.kind === 'planks' && p.dy === 3 && !at.has(key(p)))
  const wall = old.find(p => p.kind === 'stone' && at.get(key(p))?.kind === 'stone')
  const post = old.find(p => p.kind === 'fence')
  const { x0, z0 } = blueprint.fenceBounds(st)
  const path = (dx, dy, dz) => ({ x: x0 + dx, y: 64 + dy, z: z0 + dz })
  const log = path(1, 1, 10), hole = path(2, -1, 11), grass = path(1, 0, 12), chest = path(0, 7, 13)
  for (const [pos, name] of [[slab, 'oak_planks'], [post, 'oak_fence'], [wall, 'cobblestone'], [log, 'oak_log'],
    [hole, 'air'], [grass, 'short_grass'], [chest, 'chest']]) blocks.set(key(pos), name)
  const work = castle.prepTargets(bot, {}, st, Date.now())
  const required = p => work.find(c => !c.optionalYard && key(c) === key(p))
  assert.equal(required(slab)?.reclaim, 'oak_planks')
  assert.equal(required(post)?.reclaim, 'oak_fence')
  assert.equal(required(log)?.prep, 'log')
  assert.equal(required(hole)?.prep, 'fill')
  assert.equal(required(grass)?.obstruction, 'short_grass')
  assert.ok(!work.some(c => [key(wall), key(chest)].includes(key(c))))
})

test('castle gothic makes one persistent choice for the existing 200 fleet, including an offline peer', t => {
  const { client } = setup(t)
  const a = client(names[0]), b = client(names[1])
  a.activate()
  const ticket = fleet.begin(a.bot)
  const anchor = fleet.publish(a.bot, ticket, { site: { x: 1, y: 64, z: 2 }, rot: 1, blueprintVersion: 200003 })
  for (const peer of [a, b]) {
    peer.activate()
    peer.ticker.setCastle({ ...anchor, phase: 'prep', blocked: {} })
  }
  a.say('castle gothic')
  a.say('castle remodel')
  const after = client(names[1])
  after.restore()
  for (const peer of [a, after]) {
    assert.equal(peer.ctx.castle.blueprintVersion, 200006)
    assert.equal(peer.ctx.castle.remodelFrom, 200003)
    assert.equal(peer.ctx.castle.fleetId, anchor.fleetId)
    assert.equal(peer.ctx.castle.phase, 'prep')
  }
})

test('a remodel digs the reachable old ceiling before walking to a high trunk on the moat path', async t => {
  const { client, blocks } = setup(t)
  const c = client(names[0])
  const site = { x: 1, y: 64, z: 2 }
  const anchor = fleet.publish(c.bot, fleet.begin(c.bot), { site, rot: 1, blueprintVersion: 200003 })
  c.ticker.setCastle({ ...anchor, phase: 'prep', blocked: {} })
  c.say('castle gothic')
  const { at } = blueprint.absPlan(site, 1, 200006)
  const slab = blueprint.absPlan(site, 1, 200003).cells.find(p => p.kind === 'planks' && p.dy === 3 && !at.has(key(p)))
  const log = { x: site.x + 73, y: site.y + 12, z: site.z + 16 }
  blocks.set(key(slab), 'oak_planks')
  blocks.set(key(log), 'oak_log')
  c.ctx.step = 'castle'
  c.bot.entity.position = new Vec3(slab.x + 1.5, site.y, slab.z + 0.5)
  const axe = { name: 'stone_axe', count: 1 }
  c.bot.heldItem = axe
  c.bot.inventory.items = () => [c.item, axe]
  c.bot.dig = async (b, _force, _face, canDig) => {
    if (canDig && !canDig()) return
    blocks.set(key(b.position), 'air')
  }
  c.bot.inventory.emptySlotCount = () => 0
  await c.tickCastle()
  assert.equal(blocks.get(key(slab)), 'oak_planks')
  c.bot.inventory.emptySlotCount = () => 10
  for (let i = 0; i < 4 && blocks.get(key(slab)) !== 'air'; i++) await c.tickCastle()
  assert.equal(blocks.get(key(slab)), 'air')
  assert.equal(blocks.get(key(log)), 'oak_log')
  assert.ok(!c.ctx.castleCarry)
})

test('pit fill prefers the exposed north support over the hidden east face underfoot', () => {
  const build = require('../src/behaviours/build')
  const stance = require('../src/fleet-stone-stance')
  const p = new Vec3(205, 63, 72)
  const feet = new Vec3(206.5, 64, 72.5)
  const east = p.offset(1, 0, 0), north = p.offset(0, 0, -1)
  const bot = { blockAt(position) {
    return position.equals(east) || position.equals(north)
      ? { position, name: 'cobblestone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
      : { position, name: 'air', boundingBox: 'empty' }
  } }
  assert.deepEqual(build.findRef(bot, p).ref.position, east)
  const preferred = build.findRef(bot, p, {
    prefer: (block, face) => stance.fullBlock(block) && stance.seesFace(bot, feet, block.position, face),
  })
  assert.deepEqual(preferred.ref.position, north)
  assert.deepEqual(preferred.ref.position.plus(preferred.face), p)
  assert.deepEqual(build.findRef(bot, p, { prefer: () => false }).ref.position, east)
})

test('a pinned foundation fill on placement cooldown yields to masonry without failing the castle step', async t => {
  const { c, st, put, pos, tick } = optionalYardFill(t)
  const pit = pos(13, -1, 13)
  put(pit, 'air')
  const prep = castle.prepTargets(c.bot, c.ctx, st, Date.now(), true)
  const fill = prep.find(cell => key(cell) === key(pit))
  const peek = () => castle.peek(c.bot, st, Date.now(), c.ctx)
  assert.equal(peek().cell.idx, fill.idx)
  c.ctx.castleCell = { idx: fill.idx, ticks: 2 }
  const retry = require('../src/bridge/placement-retry')
  for (let n = 0; n < 3; n++) retry.failed(c.bot, pit)
  assert.equal(peek().cell, null)
  assert.equal(peek().independent.cell.kind, 'stone')
  assert.equal(castle.menuFact(c.bot, c.ctx), 'clear')
  for (let i = 0; i < 5 && !c.bot.placed.length; i++) assert.equal(await tick(), 'castle')
  assert.equal(c.bot.placed.length, 1)
  assert.equal(st.phase, 'prep')
  assert.equal(c.bot.blockAt(pit).name, 'air')
  retry.forget(c.bot, pit)
  assert.equal(peek().cell.idx, fill.idx)
})

test('a horse overlapping the pit yields a pinned fill to masonry until it leaves', async t => {
  const { c, st, put, pos, tick } = optionalYardFill(t)
  const pit = pos(13, -1, 13)
  put(pit, 'air')
  const now = Date.now()
  const fill = castle.prepTargets(c.bot, c.ctx, st, now, true).find(cell => key(cell) === key(pit))
  const peek = time => castle.peek(c.bot, st, time, c.ctx)
  assert.equal(peek(now).cell.idx, fill.idx)
  c.ctx.castleCell = { idx: fill.idx, ticks: 2 }
  // Body centre one column over and one block down. The horse overlaps
  // all four grade cells of a two-by-two hole, even on the opposite corner.
  const horse = { type: 'mob', name: 'skeleton_horse', width: 1.396, position: pit.offset(-0.302, -1, -0.159) }
  c.bot.entities = { 12: horse }
  assert.equal(peek(now).cell, null)
  assert.equal(peek(now).independent.cell.kind, 'stone')
  for (let i = 0; i < 5 && !c.bot.placed.length; i++) assert.equal(await tick(), 'castle')
  assert.equal(c.bot.placed.length, 1)
  assert.equal(c.bot.blockAt(pit).name, 'air')
  assert.equal(st.phase, 'prep')
  assert.equal(st.blocked[st.blueprintVersion + ':' + fill.idx], undefined)
  horse.position = pit.offset(7, 1, 4)
  c.bot.entities[13] = { type: 'other', name: 'item', position: pit }
  assert.equal(peek(now + 16000).cell.idx, fill.idx)
})

test('castle crew opens a two-wide step for a trapped horse, waits and restores it after escape', async t => {
  const { c, put, pos, site, tick, trail } = prepWorld(t)
  const { bot, ctx } = c
  const pit = pos(13, 12, -2)
  const horse = { type: 'mob', name: 'skeleton_horse', width: 1.396, position: pit.offset(0.698, 0, 0.84) }
  const steps = [pit.offset(-1, 1, 0), pit.offset(-1, 1, 1)]
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p)
    return { ...b, shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  c.say('build castle')
  assert.deepEqual(ctx.castle.site, site)
  bot.entity.position = pit.offset(-1.5, 2, 0.5)
  bot.entity.onGround = true
  for (const step of steps) {
    put(step, 'cobblestone')
    put(step.offset(0, -1, 0), 'cobblestone')
  }
  for (const x of [0, 1]) for (const z of [0, 1]) {
    put(pit.offset(x, 1, z), 'air')
    put(pit.offset(x, 0, z), 'air')
    put(pit.offset(x, -1, z), 'dirt')
  }
  for (const i of [0, 1]) {
    put(pit.offset(2, 0, i), 'air')
    put(pit.offset(i, 0, -1), 'air')
    put(pit.offset(i, 0, 2), 'air')
  }
  bot.entities = { 12: horse }
  const pick = { name: 'stone_pickaxe', count: 1 }
  bot.inventory.items = () => [c.item, pick]
  bot.heldItem = pick
  bot.equip = async item => { bot.heldItem = item }
  const peek = () => castle.peek(bot, ctx.castle, Date.now(), ctx)
  put(steps[0], 'chest')
  assert.equal(peek().cell?.animalExit, undefined, 'no path through storage')
  put(steps[0], 'cobblestone')
  for (let i = 0; i < 8 && trail.length < 2; i++) await tick()
  assert.deepEqual(new Set(trail), new Set(steps.map(key)))
  castle.prepTargets(bot, ctx, ctx.castle, Date.now(), true)
  for (let i = 0; i < 3; i++) await tick()
  assert.ok(steps.every(p => bot.blockAt(p).name === 'air'))
  assert.equal(ctx.castle.phase, 'prep')
  horse.position = pit.offset(-4, 2, 0)
  bot.entity.position = pit.offset(-2.5, 2, 0.5)
  assert.equal(peek().cell?.prep, 'fill')
  for (let i = 0; i < 25 && !steps.every(p => bot.blockAt(p).name === 'cobblestone'); i++) await tick()
  assert.ok(steps.every(p => bot.blockAt(p).name === 'cobblestone'))
})

test('a worker at the edge of a frame row lays reachable logs before walking to its own feet', async t => {
  const { client, blocks } = setup(t)
  const c = client(names[0]), { bot, ctx } = c
  c.activate()
  const anchor = fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 64, z: 0 }, rot: 1, blueprintVersion: 200006 })
  c.ticker.setCastle({ ...anchor, phase: 'prep', blocked: {} })
  ctx.work = true
  const stand = new Vec3(21, 66, 43)
  for (let dz = 0; dz < 5; dz++) for (const dy of [-1, -2]) blocks.set(key(stand.offset(0, dy, dz)), 'cobblestone')
  const cut = new Vec3(7, 70, 51)
  blocks.set(key(cut), 'dirt')
  holdPrep(ctx.castle, cut)
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p)
    return { ...b, stateId: b.name === 'air' ? 0 : 1, shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  bot.inventory.items = () => [{ name: 'birch_log', count: 32 }]
  bot.entity.position = stand.offset(0.5, 0, 0.14)
  bot.entity.onGround = true
  bot.players[names[2]] = { entity: { position: stand.offset(-1, -2, 5) } }
  await c.ticker.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.placed.length, 1)
  assert.ok([1, 2, 3].some(dz => stand.offset(0, 0, dz).equals(bot.placed[0])))
  await c.ticker.tick()
  await new Promise(resolve => setImmediate(resolve))
  const goal = ctx.fleetCastleWalk?.goal
  assert.ok(goal && !stand.equals(goal), 'the next trip must actually change the view')
  bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.14)
  await c.ticker.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.placed.length, 2)
})

test('a gallery worker changes viewpoint when the block centre sees the face but its real eye cannot', async t => {
  const { c, pos, put, tick } = heldGroundCourse(t)
  const { bot, ctx } = c
  const root = pos(21, 3, 18)
  for (let dy = -3; dy <= 0; dy++) put(root.offset(0, dy, 0), 'andesite')
  bot.inventory.items = () => [{ name: 'spruce_planks', count: 18 }]
  bot.entity.position = pos(25, 0, 19).offset(0.94, 0, 0.7)
  bot.entity.onGround = true
  const start = bot.entity.position.floored()
  const stance = require('../src/fleet-stone-stance')
  const face = new Vec3(1, 0, 0)
  assert.ok(stance.seesFace(bot, start.offset(0.5, 0, 0.5), root, face))
  assert.ok(!stance.seesFace(bot, bot.entity.position, root, face))
  await tick()
  const goal = ctx.fleetCastleWalk?.goal
  assert.ok(goal && !start.equals(goal))
  bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  await tick()
  assert.deepEqual(bot.placed.map(key), [key(root.plus(face))])
})

test('fleet prep leaves a lift intact while a teammate stands several blocks above the cut', async t => {
  const { c, pos, put, trail, tick } = prepWorld(t)
  const dig = pos(11, 7)
  put(dig, 'dirt')
  c.say('build castle')
  c.bot.entity.position = dig.offset(1.5, 0, 0.5)
  c.bot.players.worker = { entity: { position: dig.offset(0.5, 7, 0.5) } }
  for (let i = 0; i < 4; i++) await tick()
  assert.ok(!trail.includes(key(dig)))
  assert.equal(c.bot.blockAt(dig).name, 'dirt')
})

test('Gothic prep leaves bedroom beds in place but clears an unrelated bed', t => {
  const { client, blocks } = setup(t)
  const { bot } = client(names[0])
  const st = { fleetProject: 23, site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, phase: 'prep' }
  const beds = ['172,70,25', '171,70,25', '172,70,39', '171,70,39']
  for (const pos of [...beds, '173,70,25']) blocks.set(pos, 'white_bed')
  const work = castle.prepTargets(bot, {}, st, Date.now())
  assert.ok(work.some(c => key(c) === '173,70,25'))
  assert.deepEqual(work.map(key).filter(k => beds.includes(k)), [])
})

test('Gothic prep preserves furnished floor carpets but clears blocked stairs', t => {
  const { client, blocks } = setup(t)
  const { bot } = client(names[0])
  const st = { fleetProject: 23, site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, phase: 'prep' }
  blocks.set('167,64,42', 'white_carpet')
  blocks.set('194,64,21', 'red_carpet')
  const work = castle.prepTargets(bot, {}, st, Date.now())
  assert.equal(work.find(c => key(c) === '194,64,21')?.obstruction, 'red_carpet')
  assert.ok(!work.some(c => key(c) === '167,64,42'))
})

test('Gothic prep keeps floor lighting but clears a torch in a planned stair', t => {
  const { client, blocks } = setup(t)
  const { bot } = client(names[0])
  const st = { fleetProject: 23, site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, phase: 'prep' }
  const lights = ['166,64,23', '186,64,16']
  const wallLights = ['165,75,16', '165,82,9']
  const stair = '194,64,21'
  for (const k of [...lights, stair]) blocks.set(k, 'torch')
  for (const k of wallLights) blocks.set(k, 'wall_torch')
  const work = castle.prepTargets(bot, {}, st, Date.now())
  assert.equal(work.find(c => key(c) === stair)?.obstruction, 'torch')
  assert.deepEqual(work.map(key).filter(k => lights.includes(k) || wallLights.includes(k)), [])
})

test('Gothic stone gap routes onto the continuous gallery instead of the trapped exterior ledge', () => {
  const st = { fleetProject: true, blueprintVersion: 200006, site: new Vec3(143, 64, -13) }
  const c = { idx: 123, kind: 'stone', x: 194, y: 84, z: 22 }
  const floor = new Map([['194,83,21', 'stone'], ['195,83,21', 'cobblestone']])
  for (const x of [193, 194, 195]) floor.set([x, 84, 23].join(), 'oak_planks')
  const bot = {
    world: { getBlock: () => null }, entity: { position: new Vec3(214, 64, 35) }, entities: {}, players: {},
    blockAt(p) { return { name: floor.get(p.toArray().join()) || 'air', boundingBox: floor.has(p.toArray().join()) ? 'block' : 'empty' } },
    pathfinder: { setGoal(g) { this.goal = g } },
  }
  function route() {
    castle.placeCell(bot, {}, st, c, null, Date.now())
    return bot.pathfinder.goal
  }
  const g = route()
  assert.deepEqual([g.x, g.y, g.z], [194, 85, 23])
  // Aiming at the lip stranded B4 inside the gap. Use the deeper deck
  // and keep using this floor for the four stones up to the ceiling.
  floor.set('194,84,24', 'birch_planks')
  for (const y of [84, 85, 86, 87, 88]) {
    c.y = y
    const next = route()
    assert.deepEqual([next.x, next.y, next.z], [194, 85, 24])
  }
  // B5 repeatedly walked back into the same creeper guard after fleeing.
  c.y = 84
  st.phase = 'body'
  st.blocked = {}
  bot.entity.position = new Vec3(199.2, 85, 25.5)
  bot.pathfinder.goal = null
  const ctx = { fleetCreeper: { x: 193, z: 22, radius: 10, until: 31000 } }
  castle.placeCell(bot, ctx, st, c, null, 1000)
  assert.equal(bot.pathfinder.goal, null)
  const [hold] = Object.values(st.blocked)
  assert.equal(hold.tries, 0)
  assert.equal(hold.until, 31000)
  castle.placeCell(bot, ctx, st, c, null, 31000)
  assert.equal(bot.pathfinder.goal.x, 194)
  bot.entity.position = new Vec3(214, 64, 35)
  c.y = 88
  floor.set('194,87,23', 'stone')
  assert.equal(route().constructor.name, 'GoalPlaceBlock')
  floor.delete('194,87,23')
  c.y = 84
  floor.set('194,86,23', 'stone')
  assert.equal(route().constructor.name, 'GoalPlaceBlock')
  floor.delete('194,86,23')
  floor.delete('193,84,23')
  assert.equal(route().constructor.name, 'GoalPlaceBlock')
})

test('Gothic door approach stays two blocks outside the sill on every rotation', () => {
  for (const rot of [1, 0, 2, 3]) {
    const st = { fleetProject: true, blueprintVersion: 200006, site: new Vec3(143, 64, -13), rot }
    const c = blueprint.absPlan(st.site, rot, st.blueprintVersion).cells.find(b => b.kind === 'door')
    const bot = {
      entity: { position: new Vec3(214, 64, 35) },
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
      pathfinder: { setGoal(g) { this.goal = g } },
    }
    castle.placeCell(bot, {}, st, c, null, Date.now())
    const g = bot.pathfinder.goal
    const [dx, dz] = [[0, -2], [2, 0], [0, 2], [-2, 0]][rot]
    assert.deepEqual([g.x, g.y, g.z], [c.x + dx, c.y, c.z + dz])
  }
})

test('a grounded worker can place wall stone from an independently rooted deck', async t => {
  const { c, st, pos, put, tick } = heldGroundCourse(t), { bot, ctx } = c
  const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const board = pos(34, 3, 26), target = pos(34, 3, 27), root = pos(35, 3, 27)
  put(pos(35, 3, 26), 'oak_planks')
  for (const cell of cells) if (key(cell) !== key(target)) st.blocked[st.blueprintVersion + ':' + cell.idx] = { retired: true }
  for (let i = 0; i <= 3; i++) {
    put(root.offset(0, -i, 0), 'granite')
    if (i) put(target.offset(0, -i, 0), 'granite')
  }
  put(board, 'oak_planks')
  const data = require('minecraft-data')('26.1.2'), read = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = read(p)
    return b && { ...b, stateId: data.blocksByName[b.name]?.defaultState, shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  bot.inventory.items = () => [{ name: 'cobblestone', count: 64 }]
  bot.equip = async item => { bot.heldItem = item }
  bot.entity.position = board.offset(0.5, 1, 0.5)
  bot.entity.onGround = true
  assert.ok(castle.peek(bot, st, Date.now(), ctx).independent.rootedFooting)
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.equal(canPlace(), true)
    put(root, 'air')
    assert.equal(canPlace(), false)
    put(root, 'granite')
    bot.placed.push(ref.position.plus(face))
  }
  for (let i = 0; i < 4 && !bot.placed.length; i++) await tick()
  assert.deepEqual(bot.placed.map(key), [key(target)])
})

test('Gothic prep prefers a fresh same-deck obstruction to repeated routes through the ceiling', t => {
  const { client, blocks } = setup(t)
  const { bot, ctx } = client(names[0])
  const st = { fleetProject: 23, site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, phase: 'prep', blocked: {} }
  bot.entity.position = new Vec3(168.5, 86, -1.5)
  blocks.set('168,108,-1', 'diorite')
  blocks.set('202,86,48', 'andesite')
  const now = Date.now()
  const pick = () => castle.peek(bot, st, now, ctx).cell
  const high = pick()
  assert.equal(key(high), '168,108,-1')
  st.blocked['200006:' + high.idx] = { why: 'unreachable', tries: 3, until: 0 }
  assert.equal(key(pick()), '202,86,48')
  blocks.set('202,86,48', 'air')
  assert.equal(key(pick()), '168,108,-1')
})

test('Gothic wall worker in the bottom gap can rise level with the gallery', async t => {
  t.mock.method(fleet, 'isCurrent', () => true)
  const st = { fleetProject: true, blueprintVersion: 200006, site: new Vec3(143, 64, -13), rot: 1 }
  const c = blueprint.absPlan(st.site, 1, 200006).cells.find(b => b.x === 194 && b.y === 84 && b.z === 22)
  const floor = new Map([['194,83,22', 'tuff'], ['194,84,21', 'dirt'], ['193,84,22', 'stone'], ['195,84,22', 'stone']])
  for (const x of [193, 194, 195]) floor.set([x, 84, 23].join(), 'oak_planks')
  const pos = new Vec3(194.5, 84, 22.5)
  const placed = []
  const bot = {
    entity: { position: pos, height: 1.8, width: 0.6 }, entities: {}, players: {},
    blockAt(p) {
      const name = floor.get([p.x, p.y, p.z].join()) || 'air'
      return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    pathfinder: { setGoal() {}, isMoving: () => false },
    async equip() {},
    setControlState(k, v) { if (k === 'jump' && v) pos.y = 85.1 },
    async placeBlock(ref, face, opts) {
      if (opts.canPlace()) placed.push(ref.position.plus(face).toArray())
    },
  }
  async function attempt() {
    castle.placeCell(bot, { castle: st, castleGoalIdx: c.idx }, st, c, { name: 'cobblestone' }, Date.now())
    await new Promise(resolve => setImmediate(resolve))
  }
  floor.set('194,86,22', 'stone')
  await attempt()
  assert.equal(pos.y, 84)
  floor.delete('194,86,22')
  await attempt()
  assert.deepEqual(placed, [[194, 84, 22]])

  // B5 returned from the gallery with a fresh goal and got noPath in reach.
  placed.length = 0
  pos.set(196.5, 85, 23.5)
  floor.set('196,84,23', 'birch_planks')
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }
  castle.placeCell(bot, { castle: st }, st, c, { name: 'cobblestone' }, Date.now())
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(placed, [[194, 84, 22]])
  assert.equal(bot.pathfinder.goal, null)

  const top = blueprint.absPlan(st.site, 1, 200006).cells.find(b => b.x === 194 && b.y === 88 && b.z === 22)
  floor.set('194,87,22', 'stone')
  pos.set(194.5, 85, 24.5)
  floor.set('194,84,24', 'birch_planks')
  castle.placeCell(bot, { castle: st }, st, top, { name: 'cobblestone' }, Date.now())
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(placed.at(-1), [194, 88, 22])
  assert.equal(bot.pathfinder.goal, null)
})

test('Gothic crew keeps newly furnished cuts and recovers stacked stow rugs from the top', async t => {
  t.mock.method(fleet, 'isCurrent', () => true)
  const { client, blocks, dir } = setup(t)
  const { bot, ctx } = client(names[0])
  const file = path.join(dir, 'remodel')
  t.mock.method(fleet, 'workFile', () => file)
  const cells = [new Vec3(141, 64, 40), new Vec3(141, 65, 40), new Vec3(141, 64, 41)]
  fs.writeFileSync(file + '.rugs.json', JSON.stringify({ fleetId: 'hall', until: Date.now() + 60000, cells }))
  const st = { fleetProject: 23, fleetId: 'hall', site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, remodelFrom: 200003, phase: 'prep', blocked: {} }
  Object.assign(ctx, { castle: st, step: 'castle', work: true, body: { owner: 'work' } })
  bot.entity.position = new Vec3(143, 64, 40)
  bot.inventory.emptySlotCount = () => 6
  bot.dig = async (b, _, face, guard) => { if (guard()) blocks.delete(key(b.position)) }
  blocks.set('167,64,42', 'dirt')
  blocks.set('141,63,40', 'grass_block')
  blocks.set('141,64,40', 'white_carpet')
  blocks.set('141,65,40', 'white_carpet')
  blocks.set('141,63,41', 'oak_planks')
  blocks.set('141,64,41', 'white_carpet')
  const scan = () => castle.prepTargets(bot, ctx, st, Date.now())
  const work = scan()
  assert.ok(work.some(c => key(c) === '167,64,42'))
  blocks.set('167,64,42', 'red_carpet')
  assert.ok(!scan().some(c => key(c) === '167,64,42'))
  assert.deepEqual(work.filter(c => c.reclaim === 'white_carpet').map(key), ['141,65,40'])
  const rug = castle.peek(bot, st, Date.now(), ctx).cell
  assert.equal(key(rug), '141,65,40')
  castle.digCell(bot, ctx, st, rug, Date.now())
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!blocks.has('141,65,40'))
  assert.ok(!ctx.castleCarry)
  assert.equal(key(ctx.castlePickup), '141,65,40')
})

test('late Gothic prep salvages old gate rails instead of stowing them outside', t => {
  const { client, blocks } = setup(t)
  const { bot } = client(names[0])
  const st = { fleetProject: 1, site: { x: 1, y: 64, z: 2 }, rot: 1, blueprintVersion: 200006, phase: 'prep' }
  const gate = blueprint.gatesFor(st)[0]
  blocks.set(key(gate), 'birch_fence')
  const work = castle.prepTargets(bot, {}, st, Date.now())
  assert.equal(work.find(c => key(c) === key(gate))?.reclaim, 'birch_fence')
})
