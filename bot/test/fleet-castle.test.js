'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const Vec3 = require('vec3')
const { createTicker, handleChat, advancePendingSearch } = require('../src/index')
const castle = require('../src/behaviours/castle')
const blueprint = require('../src/castle')
const fleet = require('../src/fleet-castle')
const { BaritoneBot } = require('../src/bridge')
const { FakeTransport } = require('../src/bridge/transport')
const { trackPlaced, installPlaceTiming } = require('../src/behaviours/util')

const names = ['BuilderA', 'BuilderB', 'BuilderC', 'BuilderD']
const owner = 'Alex'
const order = 'build castle 10'
const version = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 10)
const key = p => [p.x, p.y, p.z].map(Math.floor).join(',')

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-castle-'))
  const env = { BOT_BODY: 'baritone', BOT_FLEET: names.join(','), OWNER_USERNAME: owner, BOT_USERNAME: '', BOT_MEMORY_FILE: '' }
  const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const blocks = new Map()
  function client(name) {
    const item = { name: 'cobblestone', count: 128 }
    const bot = {
      username: name, game: { dimension: 'overworld' }, spawnPoint: new Vec3(0, 64, 0),
      entity: { position: new Vec3(2, 64, 2) }, time: { timeOfDay: 6000, day: 1 },
      players: { [owner]: { username: owner, entity: { position: new Vec3(0, 64, 0), yaw: Math.PI / 2 } } },
      chat(line) { this.chats.push(line) }, chats: [], placed: [], inventory: { items: () => [item] },
      on() {}, once() {}, clearControlStates() {}, world: { getBlock: () => null },
      pathfinder: { isMoving: () => false, stop() {}, setGoal(g) {
        this.goal = g
        if (g?.pos) bot.entity.position = new Vec3(g.pos.x + 1.5, g.pos.y, g.pos.z + 0.5)
      } },
      blockAt(p) {
        if (this.unloaded) return null
        const name = blocks.get(key(p)) || (p.y < 64 ? 'dirt' : 'air')
        return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
      },
      equip: async () => {},
      async placeBlock(ref, face) {
        const p = ref.position.plus(face)
        assert.equal(this.blockAt(p).name, 'air')
        this.placed.push(p)
        blocks.set(key(p), item.name)
        item.count--
      },
      buildCells() { assert.fail('shared project dispatched an exact-name schematic') },
      dig() { assert.fail('unexpected dig on the clean site') },
    }
    function activate() {
      process.env.BOT_USERNAME = name
      process.env.BOT_MEMORY_FILE = path.join(dir, name + '.json')
    }
    activate()
    const ticker = createTicker({ bot, brain: null })
    const ctx = bot._tickerCtx
    return {
      bot, ctx, ticker, activate, item,
      say(msg, from = owner) { activate(); handleChat(bot, ticker, from, msg) },
      async tickSearch() { activate(); await advancePendingSearch(bot, ticker, ctx) },
      async tickCastle() { activate(); castle(bot, ctx); await new Promise(resolve => setImmediate(resolve)) },
      restore() { activate(); return ticker.loadMemory() },
    }
  }
  return { blocks, dir, client }
}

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
