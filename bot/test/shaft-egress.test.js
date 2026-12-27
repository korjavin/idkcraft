'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { setup, names, key } = require('./fixtures/fleet-castle')
const { createTicker } = require('../src/index')
const { stubBrain } = require('../src/brain')
const fleet = require('../src/fleet-castle')
const enclosed = require('../src/enclosed')
const record = require('../src/shaft-egress-record')
const shaft = require('../src/shaft-egress')
const incident = require('../src/shaft-incident-repair')
const ledge = require('../src/shaft-ledge-route')

const id = { stone: 1, air: 0, grass_block: 9, dirt: 10, cobblestone: 14, oak_planks: 15, birch_planks: 17 }
const cap = new Vec3(10, 63, 0)
const file = '.shelter-shaft-egress'

function fixture(t, startY = 50) {
  t.mock.method(console, 'log', () => {})
  const { client, blocks } = setup(t)
  const { bot, ctx, ticker } = client(names[0])
  ticker.work()
  bot.supportsGuardedDig = true
  bot.game.minY = -64
  bot.game.height = 384
  bot.players = {}
  bot.entities = {}
  bot.entity.position = new Vec3(10.5, startY, 0.5)
  bot.entity.onGround = true
  bot.food = bot.health = 20
  bot.registry = { blocksByName: Object.fromEntries(Object.entries(id).map(([name, defaultState]) => [name, { defaultState }])),
    itemsByName: { dirt: {}, cobblestone: {}, stone: {} } }
  for (let y = startY; y <= 62; y++) blocks.set(key(new Vec3(10, y, 0)), 'air')
  blocks.set(key(cap), 'cobblestone')
  if (startY === 50) for (const [x, z] of [[8, -1], [9, -1], [9, 0]]) {
    for (const y of [50, 51]) blocks.set(key(new Vec3(x, y, z)), 'air')
  }
  const initial = new Map(blocks)
  const inventory = { dirt: 32, stone_pickaxe: 1 }
  const pending = []
  bot.inventory.items = () => Object.entries(inventory).map(([name, count]) => ({ name, count })).filter(i => i.count > 0)
  bot.inventory.emptySlotCount = () => 10
  bot.blockAt = p => {
    const name = blocks.get(key(p)) ?? (p.y < 64 ? 'stone' : 'air')
    return { position: p.floored(), stateId: id[name], name, boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  bot.equip = async (item) => { bot.heldItem = item }
  bot.pathfinder.bestHarvestTool = () => bot.inventory.items().find(i => i.name === 'stone_pickaxe')
  bot.pathfinder.setGoal = function (g) {
    this.goal = g
    if (g) bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
  }
  bot.setControlState = (control, value) => {
    if (control !== 'jump' || !value) return
    bot.entity.onGround = false
    bot.entity.position.y += 1.15
  }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace(), 'exact guarded placement denied')
    const newPos = ref.position.plus(face)
    assert.equal(bot.blockAt(newPos).name, 'air')
    const placed = bot.heldItem.name
    assert.ok(inventory[placed] > 0)
    inventory[placed]--
    blocks.set(key(newPos), placed)
    pending.push(['place', newPos.y, placed])
    if (placed === 'dirt' || placed.endsWith('_planks')) {
      bot.entity.onGround = true
      bot.entity.position.y = newPos.y + 1
    }
  }
  bot.dig = async (b, _look, _face, safe, permit) => {
    assert.ok(safe() && permit.consume(), 'exact guarded dig denied')
    assert.equal(b.stateId, permit.expectedStateId)
    assert.equal(bot.blockAt(b.position).stateId, b.stateId)
    assert.equal(bot.entity.onGround, true)
    assert.ok(!b.position.equals(bot.entity.position.floored().offset(0, -1, 0)))
    pending.push(['dig', b.position.y, b.name])
    if (b.name === 'cobblestone') inventory.cobblestone = 1
    blocks.set(key(b.position), 'air')
  }
  const anchor = fleet.publish(bot, fleet.begin(bot), { site: { x: 25, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 })
  ctx.castle = { ...anchor, phase: 'prep', blocked: {} }
  ctx.step = 'gocastle'
  ctx.stepStatus = 'failed:castle-surface-route'
  const verify = () => {
    for (const [k, name] of initial) assert.equal(blocks.get(k), name, k)
    assert.equal(blocks.size, initial.size)
    assert.equal(record.read(bot, file), null)
  }
  return { bot, ctx, ticker, blocks, inventory, pending, verify, authorize: () => assert.equal(record.receipt(bot, bot.blockAt(cap), ctx.castle.fleetId), true) }
}

async function advance(bot, ctx, now) {
  const result = enclosed.tick(bot, ctx, now, undefined, true)
  await new Promise(resolve => setImmediate(resolve))
  return result
}

function ledgeFixture(t) {
  const f = fixture(t)
  const { bot, ctx, blocks, inventory } = f
  const put = (x, y, z, name) => blocks.set(key(new Vec3(x, y, z)), name)
  for (const [x, z] of [[0, 0], [1, 0], [2, 0], [2, 1]]) {
    put(x, 58, z, 'air')
    put(x, 59, z, 'air')
  }
  for (let y = 60; y <= 63; y++) put(2, y, 1, 'air')
  put(2, 64, 1, 'dirt')
  put(2, 65, 1, 'grass_block')
  put(3, 61, 1, 'grass_block')
  for (const y of [62, 63]) put(3, y, 1, 'air')
  put(4, 62, 1, 'grass_block')
  put(4, 63, 1, 'air')
  for (const [x, z] of [[3, 0], [3, 2], [4, 2], [5, 1]]) put(x, 64, z, 'stone')
  for (const [x, z] of [[4, 2], [5, 1]]) put(x, 65, z, 'stone')
  for (const [x, z] of [[4, 0], [5, 0], [5, -1], [5, -2]]) put(x, 64, z, 'grass_block')
  bot.entity.position = new Vec3(0.5, 58, 0.5)
  ctx.step = 'castle'
  ctx.stepStatus = 'running'
  ctx.adoptDone = true
  ctx.autonomous = true
  inventory.dirt = 18
  return { ...f, original: new Map(blocks) }
}

async function tickUntil(ticker, done) {
  for (let i = 0; i < 48 && !done(); i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(done(), 'ordinary ticker did not reach expected ledge update')
}

test('prep ledge still protects another castle in the same footprint', async t => {
  const { bot, ctx, ticker, pending } = ledgeFixture(t)
  fleet.retire(bot, fleet.ticketOf(ctx.castle))
  const anchor = fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 })
  ctx.castle = { ...anchor, phase: 'prep', blocked: {} }
  ctx.knownCastles = [{ ...anchor, fleetId: 'other' }]
  for (let i = 0; i < 3; i++) await ticker.tick()
  assert.equal(record.read(bot, ledge.FILE), null)
  assert.deepEqual(pending, [])
})

test('prep escapes below its own footprint and restores all original air', async t => {
  const { bot, ctx, ticker, blocks, original, pending } = ledgeFixture(t)
  fleet.retire(bot, fleet.ticketOf(ctx.castle))
  const anchor = fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 2 })
  ctx.castle = { ...anchor, phase: 'prep', blocked: {} }
  await tickUntil(ticker, () => pending.length === 8 && !record.read(bot, ledge.FILE))
  assert.deepEqual(blocks, original)
})

test('prep can reach connected daylight below the unbuilt floor and reclaim both lifts', async t => {
  const { bot, ctx, ticker, blocks, original, pending } = ledgeFixture(t)
  fleet.retire(bot, fleet.ticketOf(ctx.castle))
  const anchor = fleet.publish(bot, fleet.begin(bot), { site: { x: 0, y: 69, z: 0 }, rot: 0, blueprintVersion: 2 })
  ctx.castle = { ...anchor, phase: 'prep', blocked: {} }
  await tickUntil(ticker, () => pending.length === 8 && !record.read(bot, ledge.FILE))
  assert.deepEqual(blocks, original)
})

test('ordinary near-site castle work takes the 3+1 cut-free route and cleans it after lost placement reply', async t => {
  const { bot, ctx, ticker, blocks, original, pending } = ledgeFixture(t)
  const place = bot.placeBlock
  bot.placeBlock = async (ref, ...args) => {
    await place(ref, ...args)
    if (ref.position.equals(new Vec3(2, 58, 1))) return new Promise(() => {})
  }
  await tickUntil(ticker, () => record.read(bot, ledge.FILE)?.pending?.op === 'place' && bot.entity.position.y === 60)
  const captured = record.read(bot, ledge.FILE)
  assert.deepEqual(captured.legs.map(leg => leg.rise), [3, 1])
  assert.equal(record.read(bot, file), null)
  assert.deepEqual(pending, [['place', 58, 'dirt'], ['place', 59, 'dirt']])

  bot.placeBlock = place
  const restartedTicker = createTicker({ bot, brain: stubBrain })
  restartedTicker.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, step: 'castle', adoptDone: true, autonomous: true })
  bot.time.timeOfDay = 14500
  assert.equal((await restartedTicker.tick()).decision.action, 'shaft-hold')
  assert.deepEqual(record.read(bot, ledge.FILE), captured)
  bot.time.timeOfDay = 6000
  await tickUntil(restartedTicker, () => !record.read(bot, ledge.FILE))
  assert.deepEqual(pending, [['place', 58, 'dirt'], ['place', 59, 'dirt'], ['dig', 58, 'dirt'], ['place', 60, 'dirt'],
    ['dig', 59, 'dirt'], ['dig', 60, 'dirt'], ['place', 63, 'dirt'], ['dig', 63, 'dirt']])
  assert.deepEqual(blocks, original)
})

test('ledge support dispatch respects a peer, changed footing or an explicit stop', async t => {
  for (const reason of ['peer', 'footing', 'stop']) await t.test(reason, async t => {
    const { bot, ctx, ticker, blocks, pending } = ledgeFixture(t)
    const equip = bot.equip
    let release
    bot.equip = item => new Promise(resolve => { release = () => resolve(equip(item)) })
    await tickUntil(ticker, () => !!release)
    const captured = record.read(bot, ledge.FILE)
    assert.equal(captured.pending, null)
    if (reason === 'peer') bot.players.Peer = { username: 'Peer', entity: { position: new Vec3(2.5, 58, 1.5) } }
    if (reason === 'footing') blocks.set(key(new Vec3(2, 57, 1)), 'dirt')
    if (reason === 'stop') { ticker.stop(); await ticker.tick(); assert.equal(ctx.paused, true) }
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(record.read(bot, ledge.FILE), captured)
    assert.deepEqual(pending, [])
  })
})

test('a pending clear can recheck an owned dirt aid that becomes grass during restart', async t => {
  const { bot, ctx, ticker, blocks, original, pending } = ledgeFixture(t)
  const last = new Vec3(4, 63, 1)
  const dig = bot.dig
  bot.dig = async (block, look, face, safe, permit) => {
    if (!block.position.equals(last)) return dig(block, look, face, safe, permit)
    assert.ok(safe() && permit.consume(), 'the final owned dirt clear must arm')
    return new Promise(() => {})
  }
  await tickUntil(ticker, () => {
    const job = record.read(bot, ledge.FILE)
    return job?.pending?.op === 'clear' && ledge.operations(job.legs)[job.next].p.equals(last)
  })
  assert.equal(record.read(bot, ledge.FILE).pending.state, id.dirt)
  blocks.set(key(last), 'grass_block')
  bot.dig = dig
  const restartedTicker = createTicker({ bot, brain: stubBrain })
  restartedTicker.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, step: 'castle', adoptDone: true, autonomous: true })
  await tickUntil(restartedTicker, () => !record.read(bot, ledge.FILE))
  assert.deepEqual(pending.at(-1), ['dig', 63, 'grass_block'])
  assert.deepEqual(blocks, original)
})

function incidentFixture(t, aged = false) {
  const f = fixture(t)
  const { bot, ctx, blocks, inventory, authorize } = f
  const cover = new Vec3(10, 64, 1)
  const grass = new Vec3(10, 63, 1)
  blocks.set(key(new Vec3(11, 63, 0)), 'grass_block')
  blocks.set(key(grass), 'grass_block')
  blocks.set(key(cover), 'air')
  authorize()
  const proposal = shaft.plan(bot, ctx, bot.entity.position.floored())
  assert.ok(proposal)
  assert.deepEqual(proposal.landing, { x: 11, y: 64, z: 0, floor: 9 })
  assert.ok(record.write(bot, file, { ...proposal, supports: [60] }))
  const historical = record.read(bot, file)
  const states = aged ? [9, 9, 10, 10, 10, 10] : [10, 10, 10, 9, 10, 10]
  const damage = [cover, cap, cap.offset(0, -2, 0), cap.offset(0, -3, 0), cap.offset(0, -1, 0), grass]
    .map((spot, i) => [spot, states[i] === id.dirt ? 'dirt' : 'grass_block'])
  const receipt = { v: 1, owner: historical.owner, world: historical.world, project: historical.project,
    journal: incident.signature(historical), side: 1, current: states,
    pocketFloors: historical.pocket.map(p => bot.blockAt(new Vec3(p.x, p.y - 1, p.z)).stateId) }
  const original = new Map(blocks)
  for (const [spot, name] of damage) blocks.set(key(spot), name)
  ctx.adoptDone = true
  ctx.autonomous = true
  inventory.cobblestone = 1
  bot.entity.position = new Vec3(10.5, 65, 1.5)
  return { ...f, historical, receipt, original, damage, grass }
}

async function repairAfterRestart(t, aged) {
  const { bot, ctx, ticker, blocks, historical, receipt, original, pending, damage, grass } = incidentFixture(t, aged)
  assert.ok(record.write(bot, incident.RECEIPT, receipt))
  const dig = bot.dig
  bot.dig = async (...args) => {
    await dig(...args)
    if (args[0].position.equals(cap)) return new Promise(() => {})
  }
  let current = ticker
  for (let i = 0; i < 10 && record.read(bot, incident.PROGRESS)?.pending == null; i++) {
    await current.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(record.read(bot, incident.PROGRESS), { v: 1, journal: receipt.journal, side: 1, next: 1, pending: receipt.current[1] })
  assert.equal(bot.blockAt(cap).name, 'air')
  assert.deepEqual(record.read(bot, file), historical)

  bot.dig = dig
  current = createTicker({ bot, brain: stubBrain })
  current.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, adoptDone: true, autonomous: true })
  blocks.set(key(cap.offset(0, -1, 0)), 'grass_block')
  for (let i = 0; i < 18 && record.read(bot, incident.PROGRESS)?.next !== 6; i++) {
    await current.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(record.read(bot, incident.PROGRESS).next, 6,
    JSON.stringify({ position: bot.entity.position, goal: bot._tickerCtx.lastGoalKey, pending }))
  assert.deepEqual(record.read(bot, file), historical, 'wait for actual grass before clearing original record')
  assert.equal(shaft.reserved(bot, bot._tickerCtx), false, 'observation alone releases the exterior body')
  blocks.set(key(grass), 'grass_block')
  current = createTicker({ bot, brain: stubBrain })
  current.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, adoptDone: true, autonomous: true })
  await current.tick()
  assert.equal(record.read(bot, file), null)
  assert.deepEqual(pending, [...damage.slice(0, 4).map(([spot, name]) => ['dig', spot.y, name]),
    ['dig', 62, 'grass_block'], ['place', 63, 'cobblestone']])
  for (const [k, name] of original) assert.equal(blocks.get(k), name, k)
  assert.deepEqual(bot.entity.position.floored(), new Vec3(12, 64, 0))
}

test('ordinary ticker re-observes a lost repair reply and restores exact surveyed terrain after restart', async t => {
  for (const aged of [false, true]) {
    await t.test(aged ? 'freshly surveyed grass on the temporary cover and cap' : 'original temporary dirt cover and cap',
      t => repairAfterRestart(t, aged))
  }
})

const recoveryFile = '.shelter-shaft-recoveries'
const recoveries = bot => record.read(bot, recoveryFile)?.jobs || []

function distinctShaftFixture(t) {
  const f = incidentFixture(t, true)
  const { bot, ctx, blocks, inventory, receipt } = f
  const base = new Vec3(-6, 61, 0)
  const roof = base.offset(0, 2, 0)
  blocks.set(key(base.offset(0, -1, 0)), 'grass_block')
  blocks.set(key(base), 'air')
  blocks.set(key(base.offset(0, 1, 0)), 'air')
  blocks.set(key(roof), 'cobblestone')
  Object.assign(ctx, { step: 'shelter', stepStatus: 'running', inShelter: true, shelter: { dugIn: true } })
  bot.entity.position = base.offset(0.5, 0, 0.5)
  inventory.cobblestone = 1
  assert.ok(record.write(bot, incident.RECEIPT, receipt))
  assert.ok(record.receipt(bot, bot.blockAt(roof), ctx.castle.fleetId))
  const bytes = suffix => fs.readFileSync(process.env.BOT_MEMORY_FILE + suffix)
  return { ...f, base, roof, bytes }
}

test('ordinary dawn recovers its distinct authenticated shaft across restart and preserves the historical records', async t => {
  const { bot, ctx, ticker, blocks, pending, base, roof, bytes } = distinctShaftFixture(t)
  const history = [file, incident.RECEIPT, '.shelter-shaft-cap'].map(suffix => [suffix, bytes(suffix)])
  const terrain = new Map(blocks)
  await ticker.tick()
  await new Promise(resolve => setImmediate(resolve))
  const [local] = recoveries(bot)
  assert.ok(local?.opened)
  assert.equal(local.cap.x, roof.x)
  assert.deepEqual(pending, [['dig', roof.y, 'cobblestone']])
  assert.equal(bot.entity.position.floored().equals(base), true)

  const restarted = createTicker({ bot, brain: stubBrain })
  restarted.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, autonomous: true, adoptDone: true, inShelter: true,
    step: 'stockpile', stepStatus: 'running', shelter: { dugIn: true } })
  bot.time.timeOfDay = 14500
  assert.equal((await restarted.tick()).decision.action, 'shaft-hold')
  assert.deepEqual(recoveries(bot), [local])
  assert.equal(pending.length, 1)
  bot.time.timeOfDay = 1000
  for (let i = 0; i < 30 && recoveries(bot).length; i++) {
    await restarted.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(recoveries(bot), [])
  assert.deepEqual(bot.entity.position.floored(), new Vec3(local.exit.x, local.exit.y, local.exit.z))
  assert.deepEqual(blocks, terrain)
  for (const [suffix, original] of history) assert.deepEqual(bytes(suffix), original)
})

function dirtCapFixture(t) {
  const f = distinctShaftFixture(t)
  f.blocks.set(key(f.roof), 'dirt')
  f.inventory.dirt = 42
  assert.ok(record.receipt(f.bot, f.bot.blockAt(f.roof), f.ctx.castle.fleetId))
  return f
}

test('ordinary dawn and cold work restore an authenticated dirt cap and keep detached shaft records', async t => {
  for (const start of ['shelter', 'castle']) await t.test(start, async t => {
    const { bot, ctx, ticker, blocks, base, roof, bytes, pending } = dirtCapFixture(t)
    if (start === 'castle') Object.assign(ctx, { step: start, inShelter: false, shelter: null })
    const terrain = new Map(blocks)
    const history = [file, incident.RECEIPT, '.shelter-shaft-cap'].map(suffix => [suffix, bytes(suffix)])
    assert.ok(shaft.priority(bot, ctx))
    await tickUntil(ticker, () => recoveries(bot)[0]?.opened)
    const [opened] = recoveries(bot)
    assert.equal(opened.floor, id.grass_block)
    assert.equal(opened.cap.state, id.dirt)
    assert.equal(opened.proof, 'natural')
    assert.equal(opened.landing.y, roof.y + 1)
    assert.equal(opened.capRef, undefined)
    assert.deepEqual(pending, [['dig', roof.y, 'dirt']])

    const restarted = createTicker({ bot, brain: stubBrain })
    restarted.work()
    Object.assign(bot._tickerCtx, { castle: ctx.castle, autonomous: true, adoptDone: true, step: 'castle', stepStatus: 'running' })
    await tickUntil(restarted, () => !recoveries(bot).length)
    assert.deepEqual(bot.entity.position.floored(), new Vec3(opened.exit.x, opened.exit.y, opened.exit.z))
    assert.deepEqual(pending, [['dig', roof.y, 'dirt'], ['place', base.y, 'dirt'], ['place', base.y + 1, 'dirt'],
      ['dig', base.y, 'dirt'], ['place', roof.y, 'dirt'], ['dig', base.y + 1, 'dirt'],
      ['dig', roof.y, 'dirt'], ['place', roof.y, 'dirt']])
    assert.deepEqual(blocks, terrain)
    for (const [suffix, original] of history) assert.deepEqual(bytes(suffix), original)
  })
})

test('dirt cap admission retains authenticated grass footing, normal exit, stock and order guards', async t => {
  for (const reason of ['owner', 'world', 'project', 'source', 'missing receipt', 'roof changed', 'cap grew grass', 'floor changed',
    'missing stock', 'higher landing', 'occupied', 'occupied exits', 'conflicting repair', 'stop', 'low health']) await t.test(reason, async t => {
    const { bot, ctx, ticker, blocks, inventory, pending, base, roof, bytes } = dirtCapFixture(t)
    Object.assign(ctx, { step: 'castle', inShelter: false, shelter: null })
    const receipt = record.read(bot, '.shelter-shaft-cap')
    if (reason === 'missing receipt') assert.ok(record.write(bot, '.shelter-shaft-cap', null))
    if (['owner', 'world', 'project', 'source'].includes(reason)) {
      assert.ok(record.write(bot, '.shelter-shaft-cap', { ...receipt, [reason]: 'surveyed-current' }))
    }
    if (reason === 'roof changed') blocks.set(key(roof), 'stone')
    if (reason === 'cap grew grass') blocks.set(key(roof), 'grass_block')
    if (reason === 'floor changed') blocks.set(key(base.offset(0, -1, 0)), 'dirt')
    if (reason === 'missing stock') inventory.dirt = 3
    if (reason === 'higher landing') {
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
        blocks.set(key(roof.offset(x, 1, z)), 'stone')
      }
    }
    if (reason === 'occupied') bot.players.peer = { username: 'peer', entity: { position: base.offset(0.5, 0, 0.5) } }
    if (reason === 'occupied exits') {
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const username = `peer:${x}:${z}`
        bot.players[username] = { username, entity: { position: roof.offset(x + 0.5, 1, z + 0.5) } }
      }
    }
    if (reason === 'conflicting repair') {
      const current = shaft.plan(bot, ctx, base)
      assert.ok(shaft.valid(current))
      assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ ...current, project: 'another-project' }] }))
    }
    if (reason === 'stop') ctx.paused = true
    if (reason === 'low health') {
      Object.assign(bot, { health: 3, food: 2, consume: async () => { bot.food = 6 } })
      inventory.bread = 1
    }
    const original = bytes(file)
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(pending, [])
    assert.deepEqual(bytes(file), original)
  })
})

test('a saved but unopened dirt cap rechecks its exact footing and receipt after restart', async t => {
  for (const reason of ['receipt changed', 'footing changed']) await t.test(reason, async t => {
    const { bot, ctx, pending, base, roof, blocks, bytes } = dirtCapFixture(t)
    const saved = shaft.plan(bot, ctx, base)
    assert.ok(shaft.valid(saved))
    assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [saved] }))
    const original = bytes(recoveryFile)
    if (reason === 'receipt changed') {
      const receipt = record.read(bot, '.shelter-shaft-cap')
      assert.ok(record.write(bot, '.shelter-shaft-cap', { ...receipt, source: 'surveyed-current' }))
    } else blocks.set(key(base.offset(0, -1, 0)), 'dirt')
    const restarted = createTicker({ bot, brain: stubBrain })
    restarted.work()
    Object.assign(bot._tickerCtx, { castle: ctx.castle, autonomous: true, adoptDone: true, step: 'castle', stepStatus: 'running' })
    await restarted.tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(pending, [])
    assert.equal(bot.blockAt(roof).stateId, id.dirt)
    assert.deepEqual(bytes(recoveryFile), original)
  })
})

function stockedShaft(t) {
  const f = distinctShaftFixture(t)
  f.inventory.dirt = 0
  for (const name of ['oak_planks', 'birch_planks']) {
    Object.assign(f.bot.registry.blocksByName[name], { minStateId: id[name], maxStateId: id[name], boundingBox: 'block' })
    f.bot.registry.itemsByName[name] = {}
  }
  return f
}

test('ordinary dawn re-observes an exact stocked plank lift after a lost reply and then restores the shaft', async t => {
  const { bot, ctx, ticker, blocks, inventory, pending, base, roof, bytes } = stockedShaft(t)
  inventory.oak_planks = 3
  const original = new Map(blocks)
  const history = bytes(file)
  const place = bot.placeBlock
  bot.placeBlock = async (ref, ...args) => {
    await place(ref, ...args)
    if (ref.position.equals(base.offset(0, -1, 0))) return new Promise(() => {})
  }
  await tickUntil(ticker, () => recoveries(bot)[0]?.pending?.op === 'stage' && bot.entity.position.y === base.y + 1)
  const [armed] = recoveries(bot)
  assert.equal(armed.v, 2)
  assert.deepEqual(armed.support, { name: 'oak_planks', state: id.oak_planks })
  assert.equal(armed.pending.placed, id.oak_planks)
  assert.equal(shaft.valid({ ...armed, pending: { ...armed.pending, placed: id.birch_planks } }), false)
  bot.placeBlock = place

  const restart = createTicker({ bot, brain: stubBrain })
  restart.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, autonomous: true, adoptDone: true, inShelter: true,
    step: 'stockpile', stepStatus: 'running', shelter: { dugIn: true } })
  bot.time.timeOfDay = 14500
  assert.equal((await restart.tick()).decision.action, 'shaft-hold')
  assert.deepEqual(recoveries(bot), [armed])
  assert.deepEqual(pending, [['dig', roof.y, 'cobblestone'], ['place', base.y, 'oak_planks']])
  bot.time.timeOfDay = 1000
  await tickUntil(restart, () => !recoveries(bot).length)
  assert.deepEqual(pending, [['dig', roof.y, 'cobblestone'], ['place', base.y, 'oak_planks'],
    ['place', base.y + 1, 'oak_planks'], ['dig', base.y, 'oak_planks'], ['place', roof.y, 'oak_planks'],
    ['dig', base.y + 1, 'oak_planks'], ['dig', roof.y, 'oak_planks'], ['place', roof.y, 'cobblestone']])
  assert.deepEqual(blocks, original)
  assert.deepEqual(bytes(file), history)
})

test('stocked support admission requires one exact material and keeps the separate cap replacement', async t => {
  for (const reason of ['mixed stacks', 'ambiguous state', 'no cap spare', 'stock changed at dig boundary']) await t.test(reason, async t => {
    const { bot, ticker, inventory, pending, roof } = stockedShaft(t)
    inventory.oak_planks = 3
    if (reason === 'mixed stacks') { inventory.oak_planks = 2; inventory.birch_planks = 1 }
    if (reason === 'ambiguous state') bot.registry.blocksByName.oak_planks.maxStateId++
    if (reason === 'no cap spare') inventory.cobblestone = 0
    if (reason === 'stock changed at dig boundary') {
      bot.dig = async (_b, _look, _face, safe, permit) => {
        assert.ok(safe())
        inventory.oak_planks = 2
        assert.equal(permit.consume(), false)
      }
    }
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(pending, [])
    assert.equal(bot.blockAt(roof).name, 'cobblestone')
    if (reason === 'stock changed at dig boundary') assert.equal(recoveries(bot)[0].pending, undefined)
    else assert.deepEqual(recoveries(bot), [])
  })
})

test('a later shaft preserves opaque or overlapping records and rejects a stale cap receipt', async t => {
  for (const reason of ['invalid primary', 'invalid registry', 'physical overlap', 'registry full', 'unconfirmed cap']) await t.test(reason, async t => {
    const { bot, ctx, ticker, pending, base, bytes } = distinctShaftFixture(t)
    if (reason === 'invalid primary') assert.ok(record.write(bot, file, { v: 1 }))
    if (reason === 'invalid registry') assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ v: 1 }] }))
    if (reason === 'physical overlap') {
      const current = shaft.plan(bot, ctx, base)
      assert.equal(shaft.valid(current), true)
      assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ ...current, project: 'another-project' }] }))
    }
    if (reason === 'registry full') {
      const current = shaft.plan(bot, ctx, base)
      const jobs = Array.from({ length: 8 }, (_, i) => {
        const shift = p => ({ ...p, x: p.x - (i + 1) * 20 })
        return { ...current, base: shift(current.base), cap: shift(current.cap), landing: shift(current.landing),
          exit: shift(current.exit), ring: current.ring.map(shift), pocket: current.pocket.map(shift) }
      })
      assert.ok(record.write(bot, recoveryFile, { v: 1, jobs }))
    }
    const currentCap = record.read(bot, '.shelter-shaft-cap')
    if (reason === 'unconfirmed cap') assert.ok(record.write(bot, '.shelter-shaft-cap', { ...currentCap, source: 'surveyed-current' }))
    if (reason !== 'unconfirmed cap') assert.ok(shaft.plan(bot, ctx, base))
    const primary = bytes(file)
    const local = record.read(bot, recoveryFile)
    for (let i = 0; i < 3; i++) await ticker.tick()
    assert.deepEqual(pending, [])
    assert.deepEqual(bytes(file), primary)
    assert.deepEqual(record.read(bot, recoveryFile), local)
    if (reason === 'registry full') assert.ok(console.log.mock.calls.some(c => c.arguments[0].includes('registry is full')))
  })
})

test('the ordinary shaft registry preserves a distinct paused location and resumes both material classes across restart', async t => {
  const { bot, ctx, ticker, blocks, base, roof, bytes } = distinctShaftFixture(t)
  const historic = bytes(file)
  const natural = base.offset(-27, 0, 0)
  const naturalCap = natural.offset(0, 2, 0)
  blocks.set(key(natural), 'air')
  blocks.set(key(natural.offset(0, 1, 0)), 'air')
  blocks.set(key(naturalCap), 'dirt')
  const initial = new Map(blocks)
  const settle = async current => {
    await current.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  const restartAt = at => {
    const next = createTicker({ bot, brain: stubBrain })
    next.work()
    Object.assign(bot._tickerCtx, { castle: ctx.castle, autonomous: true, adoptDone: true, inShelter: true,
      step: 'shelter', stepStatus: 'running', shelter: { dugIn: true } })
    bot.entity.position = at.offset(0.5, 0, 0.5)
    return next
  }
  bot.entity.position = natural.offset(0.5, 0, 0.5)
  await settle(ticker)
  const [paused] = recoveries(bot)
  assert.equal(paused?.cap.name, 'dirt')
  assert.equal(paused.proof, 'natural')
  assert.equal(paused.opened, true)
  let next = restartAt(base)
  await settle(next)
  assert.deepEqual(recoveries(bot).map(j => j.cap.name), ['dirt', 'cobblestone'])
  assert.equal(recoveries(bot)[1].cap.x, roof.x)
  for (let i = 0; i < 30 && recoveries(bot).length > 1; i++) await settle(next)
  assert.deepEqual(recoveries(bot), [paused])
  assert.equal(bot.blockAt(roof).name, 'cobblestone')
  next = restartAt(natural)
  for (let i = 0; i < 30 && recoveries(bot).length; i++) await settle(next)
  assert.deepEqual(recoveries(bot), [])
  assert.deepEqual(blocks, initial)
  assert.deepEqual(bytes(file), historic)
})

test('a worker outside an ambiguous final shaft clear can resume ordinary work across restart', async t => {
  const { bot, ctx, blocks, inventory, pending } = fixture(t, 61)
  inventory.cobblestone = 128
  inventory.oak_planks = 128
  blocks.set(key(cap), 'dirt')
  const job = shaft.plan(bot, ctx, bot.entity.position.floored())
  assert.ok(job)
  Object.assign(job, { opened: true, supports: [cap.y], pending: { op: 'clear', y: cap.y } })
  blocks.set(key(cap), 'grass_block')
  assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [job] }))
  const journal = process.env.BOT_MEMORY_FILE + recoveryFile
  const before = fs.readFileSync(journal)
  const terrain = new Map(blocks)
  const exit = new Vec3(job.exit.x, job.exit.y, job.exit.z)
  bot.entity.position = exit.offset(0.42, 0, 0.50)

  // An ordinary funded approach already owns a strict no-edit waypoint.
  const goal = exit.offset(11, 0, 0)
  ctx.step = 'castle'
  ctx.fleetCastleWalk = { goal, project: ctx.castle, gen: ctx.stepGen | 0, stone: 3, until: Date.now() + 10000 }
  ctx.castleGoal = bot.pathfinder.goal = goal
  const moving = bot.pathfinder.isMoving
  bot.pathfinder.isMoving = () => true
  assert.equal(shaft.reserved(bot, ctx), false)
  assert.equal(shaft.tick(bot, ctx, Date.now(), false), null)
  assert.equal(bot.pathfinder.goal, goal)
  bot.pathfinder.isMoving = moving
  ctx.castleGoal = bot.pathfinder.goal = null

  for (let move = 0; move <= 5; move++) {
    // Rehydrate the same receipt both on the exit and midway through departure.
    const ticker = createTicker({ bot, brain: stubBrain })
    ticker.work()
    const current = bot._tickerCtx
    Object.assign(current, { castle: ctx.castle, step: 'castle', stepStatus: 'running', autonomous: true, adoptDone: true })
    const from = bot.entity.position.floored()
    if (move < 5) {
      assert.equal((await ticker.tick()).decision.action, 'enclosed')
      assert.equal(current.lastGoalKey, 'shaft-exterior-walk')
      assert.equal(bot.entity.position.floored().manhattanDistanceTo(from), 1)
    } else {
      assert.ok(!shaft.priority(bot, current))
      assert.equal(shaft.reserved(bot, current), false)
      assert.equal(shaft.tick(bot, current, Date.now(), false), null)
      assert.equal((await ticker.tick()).decision.action, 'castle')
    }
    assert.deepEqual(fs.readFileSync(journal), before)
    assert.deepEqual(blocks, terrain)
    assert.deepEqual(pending, [])
  }
})

function lowerExterior(t, descent = false) {
  const f = fixture(t, 61)
  const { bot, ctx, blocks, inventory } = f
  ctx.adoptDone = ctx.autonomous = true
  inventory.cobblestone = inventory.oak_planks = 128
  blocks.set(key(cap), 'dirt')
  const j = shaft.plan(bot, ctx, bot.entity.position.floored())
  assert.ok(j)
  const farther = p => ({ ...p, x: p.x - 20 })
  const historic = { ...j, base: farther(j.base), cap: farther(j.cap), landing: farther(j.landing),
    exit: farther(j.exit), ring: j.ring.map(farther), pocket: j.pocket.map(farther) }
  assert.ok(record.write(bot, file, historic))
  assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ ...j, opened: true, supports: [cap.y] }] }))
  const incidentProof = { observed: 'retain these exact bytes' }
  assert.ok(record.write(bot, incident.RECEIPT, incidentProof))
  const bytes = () => [file, recoveryFile, incident.RECEIPT].map(suffix => fs.readFileSync(process.env.BOT_MEMORY_FILE + suffix))
  blocks.set(key(cap), 'grass_block')
  blocks.set(key(j.ring[0]), 'grass_block')
  const z = descent ? -4 : -3
  const from = new Vec3(cap.x - 1, descent ? 63 : 62, z)
  const turn = new Vec3(cap.x, 62, z)
  const up = new Vec3(cap.x + 1, 63, z)
  for (const p of [from, turn, up]) {
    blocks.set(key(p.offset(0, -1, 0)), 'grass_block')
    for (let y = p.y; y <= 65; y++) blocks.set(key(new Vec3(p.x, y, p.z)), 'air')
  }
  if (descent) for (const [dx, dz] of [[-1, 0], [0, -1], [0, 1]]) {
    blocks.set(key(new Vec3(from.x + dx, 65, from.z + dz)), 'stone')
  }
  bot.entity.position = from.offset(0.5, 0, 0.5)
  return { ...f, j, from, turn, up, bytes }
}

test('a blocked opened queue releases lower outdoor footing by a turn and bounded dry grade changes', async t => {
  for (const descent of [false, true]) await t.test(descent ? 'down then climb' : 'turn then climb', async sub => {
    const { bot, ctx, ticker, blocks, pending, j, from, turn, up, bytes } = lowerExterior(sub, descent)
    const before = bytes()
    const terrain = new Map(blocks)
    const place = bot.pathfinder.setGoal
    // Keep an asynchronous first step live across the native airborne tick.
    bot.pathfinder.setGoal = function (goal) { this.goal = goal }
    assert.ok(shaft.priority(bot, ctx))
    assert.equal((await ticker.tick()).decision.action, 'enclosed')
    assert.deepEqual(bot.pathfinder.goal, ctx.temporaryEgressGoal)
    assert.deepEqual([bot.pathfinder.goal.x, bot.pathfinder.goal.y, bot.pathfinder.goal.z], turn.toArray())
    bot.entity.onGround = false
    bot.entity.position = from.offset(0.8, 0.4, 0.5)
    assert.equal((await ticker.tick()).decision.action, 'enclosed')
    assert.equal(bot.pathfinder.goal, ctx.temporaryEgressGoal)
    bot.pathfinder.setGoal = place
    bot.entity.onGround = true
    bot.entity.position = turn.offset(0.5, 0, 0.5)
    assert.equal((await ticker.tick()).decision.action, 'enclosed')
    assert.deepEqual(bot.entity.position.floored(), up)

    const current = createTicker({ bot, brain: stubBrain })
    current.work()
    const cold = bot._tickerCtx
    Object.assign(cold, { castle: ctx.castle, step: 'castle', stepStatus: 'running', autonomous: true, adoptDone: true })
    const outside = () => Math.abs(Math.floor(bot.entity.position.x) - j.base.x) +
      Math.abs(Math.floor(bot.entity.position.z) - j.base.z) > 6 && !shaft.reserved(bot, cold)
    await tickUntil(current, outside)
    assert.equal((await current.tick()).decision.action, 'castle')
    assert.deepEqual(bytes(), before)
    assert.deepEqual(blocks, terrain)
    assert.deepEqual(pending, [])
  })
})

test('a blocked opened queue keeps a lower exterior worker held on unsafe or unverified evidence', async t => {
  for (const reason of ['inside', 'wet', 'roofed', 'unknown footing', 'unknown support', 'peer', 'changed edge', 'stop']) await t.test(reason, sub => {
    const { bot, ctx, blocks, from, turn, bytes, pending } = lowerExterior(sub)
    const before = bytes()
    if (reason === 'inside') bot.entity.position = new Vec3(cap.x + 0.5, 61, cap.z + 0.5)
    if (reason === 'wet') bot.entity.isInWater = true
    if (reason === 'roofed') blocks.set(key(from.offset(0, 3, 0)), 'stone')
    if (reason === 'unknown footing') blocks.set(key(from.offset(0, -1, 0)), 'unknown')
    if (reason === 'unknown support') blocks.set(key(cap), 'unknown')
    if (reason === 'peer') bot.players.visitor = { entity: { position: from.offset(0.5, 0, 0.5) } }
    if (reason === 'changed edge' || reason === 'stop') {
      bot.pathfinder.setGoal = function (goal) { this.goal = goal }
      assert.equal(shaft.tick(bot, ctx, Date.now(), false), true)
      assert.equal(ctx.lastGoalKey, 'shaft-exterior-walk')
      if (reason === 'stop') ctx.paused = true
      else blocks.set(key(turn.offset(0, -1, 0)), 'unknown')
    }
    assert.equal(shaft.tick(bot, ctx, Date.now(), false), reason === 'stop' ? null : true)
    assert.equal(bot.pathfinder.goal || null, null)
    assert.deepEqual(bytes(), before)
    assert.deepEqual(pending, [])
  })
})

function untouchedExterior(t) {
  const f = fixture(t, 61)
  const { bot, ctx, blocks, inventory, authorize } = f
  authorize()
  const job = shaft.plan(bot, ctx, bot.entity.position.floored())
  assert.ok(job)
  assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [job] }))
  const from = new Vec3(cap.x - 6, job.landing.y, cap.z), to = from.offset(-1, 1, 0)
  blocks.set(key(to.offset(0, -1, 0)), 'grass_block')
  bot.entity.position = from.offset(0.5, 0, 0.5)
  inventory.cobblestone = inventory.oak_planks = 128
  Object.assign(ctx, { step: 'digin', stepStatus: 'running', autonomous: true, adoptDone: true })
  const bytes = () => [recoveryFile, '.shelter-shaft-cap'].map(s => fs.readFileSync(process.env.BOT_MEMORY_FILE + s))
  return { ...f, job, from, to, bytes }
}

test('ordinary daylight work crosses verified exterior ground in either direction without retaking an unopened shaft', async t => {
  const { bot, ctx, ticker, blocks, from, to, bytes, pending } = untouchedExterior(t)
  const before = bytes(), terrain = new Map(blocks)
  let current = ticker, state = ctx
  for (const p of [from, to, from, to, from]) {
    bot.entity.position = p.offset(0.5, 0, 0.5)
    if (p === to && current === ticker) {
      current = createTicker({ bot, brain: stubBrain })
      current.work()
      state = bot._tickerCtx
      Object.assign(state, { castle: ctx.castle, step: 'castle', stepStatus: 'running', autonomous: true, adoptDone: true })
    }
    assert.equal(shaft.reserved(bot, state), false)
    assert.equal((await current.tick()).decision.action, 'castle')
    assert.notEqual(state.lastGoalKey, 'shaft-exterior-walk')
  }
  assert.deepEqual(bytes(), before)
  assert.deepEqual(blocks, terrain)
  assert.deepEqual(pending, [])
})

test('unopened journal passage requires exterior footing, sealed cap and no in-progress effect', async t => {
  for (const reason of ['inside', 'covered', 'unknown cap', 'changed cap', 'occupied', 'pending', 'opened', 'owned support', 'late unsafe footing', 'stop']) await t.test(reason, sub => {
    const { bot, ctx, blocks, job, from, bytes } = untouchedExterior(sub)
    if (reason === 'inside') bot.entity.position = new Vec3(job.base.x + 0.5, job.base.y, job.base.z + 0.5)
    if (reason === 'covered') blocks.set(key(from.offset(0, 3, 0)), 'stone')
    if (reason === 'unknown cap') blocks.set(key(cap), 'unknown')
    if (reason === 'changed cap') blocks.set(key(cap), 'stone')
    if (reason === 'occupied') bot.players.visitor = { entity: { position: from.offset(0.5, 0, 0.5) } }
    if (reason === 'pending') {
      blocks.set(key(cap), 'stone')
      assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ ...job, pending: { op: 'open', y: cap.y } }] }))
    }
    if (reason === 'opened') {
      blocks.set(key(cap), 'air')
      assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ ...job, opened: true }] }))
    }
    if (reason === 'owned support') {
      blocks.set(key(cap), 'dirt')
      assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ ...job, opened: true, supports: [cap.y] }] }))
    }
    const before = bytes()
    if (reason === 'inside') {
      // The exact pocket retains its own ordinary recovery priority.
      assert.ok(shaft.priority(bot, ctx))
      return
    }
    if (reason === 'late unsafe footing' || reason === 'stop') {
      assert.equal(shaft.reserved(bot, ctx), false)
      if (reason === 'stop') ctx.paused = true
      else blocks.set(key(from.offset(0, -1, 0)), 'unknown')
    }
    if (reason !== 'stop') assert.equal(shaft.reserved(bot, ctx), true)
    assert.equal(shaft.tick(bot, ctx, Date.now(), false), reason === 'stop' ? null : true)
    assert.equal(bot.pathfinder.goal || null, null)
    assert.equal(ctx.temporaryEgressGoal || null, null)
    assert.deepEqual(bytes(), before)
  })
})

test('a live castle walk can cross a verified one-block lip while airborne, with fresh footing and ownership', async t => {
  for (const change of ['none', 'foreign goal', 'new step', 'expired', 'changed floor', 'visitor']) await t.test(change, sub => {
    const { bot, ctx, blocks, from, to, pending } = untouchedExterior(sub)
    const goal = { x: to.x, y: to.y, z: to.z }
    Object.assign(ctx, { step: 'castle', castleGoal: goal, body: { owner: 'work' },
      fleetCastleWalk: { project: ctx.castle, goal, gen: ctx.stepGen | 0, until: Date.now() + 10000 } })
    bot.pathfinder.goal = goal
    assert.equal(shaft.reserved(bot, ctx), false)
    bot.entity.position = from.offset(0.5, 1.15, 0.5)
    bot.entity.onGround = false
    if (change === 'foreign goal') bot.pathfinder.goal = { ...goal }
    if (change === 'new step') ctx.stepGen = (ctx.stepGen | 0) + 1
    if (change === 'expired') ctx.fleetCastleWalk.until = Date.now() - 1
    if (change === 'changed floor') blocks.set(key(from.offset(0, -1, 0)), 'unknown')
    if (change === 'visitor') bot.players.visitor = { entity: { position: from.offset(0.5, 0, 0.5) } }
    assert.equal(shaft.reserved(bot, ctx), change !== 'none')
    if (change === 'none') {
      assert.equal(shaft.tick(bot, ctx, Date.now(), false), null)
      assert.equal(bot.pathfinder.goal, goal)
    }
    assert.deepEqual(pending, [])
  })
})

test('ordinary exterior selection recognizes actual side contact after a native goal overshoots', async t => {
  for (const contact of ['verified', 'outside hitbox', 'occupied clearance', 'unknown clearance']) await t.test(contact, sub => {
    const { bot, ctx, blocks, from } = untouchedExterior(sub)
    const centre = from.offset(1, 0, 0)
    blocks.set(key(centre.offset(0, -1, 0)), 'air')
    bot.entity.position = from.offset(contact === 'outside hitbox' ? 1.31 : 1.19, 0, 0.5)
    bot.players[bot.username] = { username: bot.username, entity: bot.entity }
    if (contact === 'occupied clearance') bot.players.visitor = { entity: { position: centre.offset(0.1, 0, 0.5) } }
    if (contact === 'unknown clearance') blocks.set(key(centre.offset(0, 1, 0)), 'unknown')
    assert.equal(shaft.reserved(bot, ctx), contact !== 'verified')
    if (contact === 'verified') assert.equal(shaft.tick(bot, ctx, Date.now(), false), null)
  })
})

test('an uncertain clear keeps priority inside or without a currently verified exterior route', async t => {
  for (const reason of ['inside', 'airborne', 'changed exit floor', 'wet exit', 'unknown cap', 'blocked outward route',
    'occupied exit', 'air confirmed', 'recorded support present', 'explicit pending state present', 'shallow recovery']) await t.test(reason, t => {
    const { bot, ctx, blocks } = fixture(t, 61)
    blocks.set(key(cap), 'dirt')
    const j = shaft.plan(bot, ctx, bot.entity.position.floored())
    Object.assign(j, { opened: true, supports: [cap.y], pending: { op: 'clear', y: cap.y } })
    if (reason === 'explicit pending state present') j.pending.state = id.grass_block
    if (reason === 'shallow recovery') j.shallow = true
    assert.ok(record.write(bot, file, j))
    blocks.set(key(cap), 'grass_block')
    const exit = new Vec3(j.exit.x, j.exit.y, j.exit.z)
    bot.entity.position = exit.offset(0.42, 0, 0.5)
    if (reason === 'inside') bot.entity.position = new Vec3(j.base.x + 0.5, j.base.y, j.base.z + 0.5)
    if (reason === 'airborne') bot.entity.onGround = false
    if (reason === 'changed exit floor') blocks.set(key(exit.offset(0, -1, 0)), 'grass_block')
    if (reason === 'wet exit') blocks.set(key(exit), 'water')
    if (reason === 'unknown cap') blocks.set(key(cap), 'unknown')
    if (reason === 'blocked outward route') {
      for (const [dx, dz] of [[0, 1], [1, 0], [0, -1], [-1, 0]]) {
        const p = exit.offset(dx, 0, dz)
        if (p.x === j.landing.x && p.z === j.landing.z) continue
        blocks.set(key(p), 'stone')
        blocks.set(key(p.offset(0, 1, 0)), 'stone')
      }
    }
    if (reason === 'occupied exit') bot.players.visitor = { entity: { position: exit.offset(0.5, 0, 0.5) } }
    if (reason === 'air confirmed') blocks.set(key(cap), 'air')
    if (reason === 'recorded support present') blocks.set(key(cap), 'dirt')
    assert.ok(shaft.priority(bot, ctx), reason)
    assert.equal(shaft.reserved(bot, ctx), true)
    assert.equal(shaft.tick(bot, ctx, Date.now(), false), true)
    assert.notEqual(ctx.lastGoalKey, 'shaft-exterior-walk')
  })
})

test('a grounded restart at a shared exit selects the shaft with an exterior action', async t => {
  for (const phase of ['unopened', 'pending interior support', 'awaiting cap material', 'changed exterior witness', 'ambiguous exterior clear']) await t.test(phase, async t => {
    const { bot, ctx, blocks, inventory, pending } = fixture(t, 62)
    const put = (x, y, name) => blocks.set(key(new Vec3(x, y, 0)), name)
    for (const x of [1, 2, 3]) put(x, 64, 'dirt')
    for (const x of [0, 4]) {
      put(x, 62, 'air')
      put(x, 63, 'air')
      put(x, 64, x === 0 ? 'dirt' : 'cobblestone')
    }
    const older = shaft.plan(bot, ctx, new Vec3(0, 62, 0))
    assert.ok(record.receipt(bot, bot.blockAt(new Vec3(4, 64, 0)), ctx.castle.fleetId))
    const recent = shaft.plan(bot, ctx, new Vec3(4, 62, 0))
    assert.ok(shaft.valid(older) && shaft.valid(recent))
    assert.deepEqual(older.exit, recent.exit)
    assert.deepEqual(recent.exit, { x: 2, y: 65, z: 0, floor: id.dirt })
    if (phase !== 'unopened') {
      older.opened = true
      put(0, 64, 'air')
    }
    if (phase === 'pending interior support') {
      older.pending = { op: 'stage', y: 62, floor: id.stone, before: id.air, placed: id.dirt }
    }
    if (phase === 'awaiting cap material') inventory.dirt = 0
    if (phase === 'changed exterior witness') blocks.set(key(older.ring[0]), 'grass_block')
    if (phase === 'ambiguous exterior clear') {
      older.supports = [older.cap.y]
      older.pending = { op: 'clear', y: older.cap.y }
      put(0, 64, 'grass_block')
      for (let z = 1; z <= 5; z++) blocks.set(key(new Vec3(2, 64, z)), 'grass_block')
    }
    inventory.cobblestone = 1
    put(4, 64, 'air')
    assert.ok(shaft.valid(older))
    assert.ok(record.write(bot, file, older))
    assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [{ ...recent, opened: true }] }))
    const before = fs.readFileSync(process.env.BOT_MEMORY_FILE + file)
    const ticker = createTicker({ bot, brain: stubBrain })
    ticker.work()
    Object.assign(bot._tickerCtx, { castle: ctx.castle, autonomous: true, adoptDone: true, step: 'castle', stepStatus: 'running' })
    bot.entity.position = new Vec3(2.5, 65, 0.5)
    const result = await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(result.decision.action, 'enclosed')
    assert.equal(bot.blockAt(new Vec3(4, 64, 0)).name, 'cobblestone')
    assert.deepEqual(pending, [['place', 64, 'cobblestone']])
    assert.deepEqual(recoveries(bot), [])
    assert.deepEqual(fs.readFileSync(process.env.BOT_MEMORY_FILE + file), before)
  })
})

test('surveyed repair waits without dispatch on foreign receipt, changed terrain, occupancy or missing spare', async t => {
  for (const reason of ['foreign receipt', 'extra changed witness', 'aged before dispatch', 'peer', 'cap stock']) await t.test(reason, async t => {
    const { bot, ticker, blocks, historical, receipt, pending, inventory } = incidentFixture(t)
    if (reason === 'foreign receipt') receipt.journal = '0'.repeat(64)
    if (reason === 'extra changed witness') blocks.set(key(historical.ring[0]), 'dirt')
    if (reason === 'aged before dispatch') blocks.set(key(cap.offset(0, -1, 0)), 'grass_block')
    if (reason === 'peer') bot.players.Peer = { username: 'Peer', entity: { position: new Vec3(10.5, 50, 0.5) } }
    if (reason === 'cap stock') inventory.cobblestone = 0
    assert.ok(record.write(bot, incident.RECEIPT, receipt))
    for (let i = 0; i < 3; i++) await ticker.tick()
    assert.deepEqual(pending, [])
    assert.deepEqual(record.read(bot, file), historical)
    assert.equal(record.read(bot, incident.PROGRESS), null)
  })
})

test('ordinary enclosure returns through the surveyed shaft, reloads the durable job and restores its exact terrain', async t => {
  const { bot, ctx, pending, inventory, verify, authorize } = fixture(t)
  assert.equal(shaft.plan(bot, ctx, bot.entity.position.floored()), null)
  authorize()
  const start = Date.now()
  let context = ctx
  for (let i = 0; i < 70; i++) {
    await advance(bot, context, start + i * 250)
    if (context === ctx && bot.entity.position.y === 56 && record.read(bot, file)?.supports.length === 1) {
      enclosed.suspendTemporaryEgress(bot, ctx)
      context = { ...ctx }
    }
    if (pending.length && !record.read(bot, file)) break
  }
  assert.notEqual(context, ctx)
  assert.deepEqual(bot.entity.position.floored(), new Vec3(12, 64, 0))
  assert.equal(pending.filter(a => a[0] === 'dig' && a[2] === 'cobblestone').length, 1)
  assert.equal(pending.filter(a => a[0] === 'place' && a[2] === 'dirt').length, 14)
  assert.equal(inventory.cobblestone, 0)
  verify()
})

function highLedgeFixture(t) {
  const f = fixture(t, cap.y - 2)
  // Every direct neighbor at cap+1 is solid. Only east has two dry
  // exterior stances one level higher, with a different cap-level face.
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0]]) {
    f.blocks.set(key(cap.offset(dx, 1, dz)), 'grass_block')
  }
  f.blocks.set(key(cap.offset(1, 0, 0)), 'dirt')
  f.inventory.cobblestone = 1
  return f
}

function higherTurnFixture(t, side = 1, keepStraight = false) {
  const f = highLedgeFixture(t)
  const landing = cap.offset(1, 2, 0), exit = landing.offset(0, 0, side)
  for (const [dx, dz] of [[-1, 0], [0, -1], [0, 1]]) f.blocks.set(key(cap.offset(dx, 2, dz)), 'stone')
  if (!keepStraight) f.blocks.delete(key(cap.offset(2, 1, 0)))
  f.blocks.set(key(exit.offset(0, -1, 0)), 'grass_block')
  Object.assign(f.ctx, { step: 'castle', stepStatus: 'running', autonomous: true, adoptDone: true })
  return { ...f, landing, exit }
}

function rimFixture(t, turning) {
  const f = fixture(t, cap.y - 2)
  const { bot, ctx, blocks, inventory, authorize } = f
  const base = bot.entity.position.floored()
  const rim = cap.offset(-1, 1, 0)
  blocks.set(key(base.offset(0, -1, 0)), 'grass_block')
  blocks.set(key(rim), 'short_grass')
  if (turning) {
    for (const [dx, dz] of [[1, 0], [0, 1], [0, -2]]) blocks.set(key(cap.offset(dx, 1, dz)), 'stone')
    for (const [dx, dz] of [[0, -1], [-1, -1]]) blocks.set(key(cap.offset(dx, 0, dz)), 'grass_block')
  }
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    return b.name === 'short_grass' ? { ...b, stateId: 2248, boundingBox: 'empty', shapes: [], getProperties: () => ({}) } : b
  }
  Object.assign(ctx, { step: 'castle', stepStatus: 'running', adoptDone: true, autonomous: true })
  inventory.cobblestone = 1
  authorize()
  return { ...f, base, rim }
}

test('a dry untouched perimeter plant permits both straight and turning shaft exits with exact cleanup', async t => {
  for (const turning of [false, true]) await t.test(turning ? 'open turn' : 'straight stays preferred', async t => {
    const { bot, ctx, ticker, blocks, base, rim, pending } = rimFixture(t, turning)
    const job = shaft.plan(bot, ctx, base)
    assert.ok(job && shaft.valid(job))
    assert.equal(job.ring.find(p => key(p) === key(rim)).state, 2248)
    assert.deepEqual(job.exit, turning ? { x: 9, y: 64, z: -1, floor: id.grass_block } : { x: 12, y: 64, z: 0, floor: id.stone })
    blocks.set(key(cap), 'grass_block')
    assert.equal(shaft.futureShelterExit(bot, ctx, cap.offset(0, 1, 0), 3), true)
    blocks.set(key(cap), 'cobblestone')
    assert.equal(shaft.valid({ ...job, exit: { x: cap.x, y: job.landing.y, z: cap.z, floor: id.stone } }), false)
    assert.equal(shaft.valid({ ...job, exit: { ...job.exit, y: job.exit.y - 1 } }), false)
    const original = new Map(blocks)
    for (let i = 0; i < 30; i++) {
      await ticker.tick()
      await new Promise(resolve => setImmediate(resolve))
      if (pending.length && !record.read(bot, file)) break
    }
    assert.equal(record.read(bot, file), null)
    assert.deepEqual(bot.entity.position.floored(), new Vec3(job.exit.x, job.exit.y, job.exit.z))
    assert.deepEqual(blocks, original)
    assert.deepEqual(pending.at(-1), ['place', cap.y, 'cobblestone'])
  })
})

test('a shaft leaves an unverified plant, changed perimeter or foreign receipt untouched', async t => {
  for (const reason of ['fluid in plant', 'changed perimeter', 'foreign receipt']) await t.test(reason, async t => {
    const { bot, ctx, ticker, blocks, pending, base, rim } = rimFixture(t, true)
    if (reason === 'fluid in plant') {
      const read = bot.blockAt
      bot.blockAt = p => key(p) === key(rim) ? { ...read(p), getProperties: () => ({ waterlogged: true }) } : read(p)
    }
    if (reason === 'foreign receipt') {
      const receipt = record.read(bot, '.shelter-shaft-cap')
      assert.ok(record.write(bot, '.shelter-shaft-cap', { ...receipt, owner: 'other' }))
    }
    if (reason !== 'changed perimeter') assert.equal(shaft.plan(bot, ctx, base), null)
    let refused = false
    bot.dig = async (_b, _look, _face, safe, permit) => {
      assert.equal(reason, 'changed perimeter')
      assert.ok(safe())
      blocks.set(key(rim), 'air')
      assert.equal(permit.consume(), false)
      refused = true
    }
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(refused, reason === 'changed perimeter')
    assert.equal(bot.blockAt(cap).name, 'cobblestone')
    assert.deepEqual(pending, [])
    assert.equal(record.read(bot, file)?.opened, reason === 'changed perimeter' ? false : undefined)
  })
})

function capRimFixture(t, dx, dz) {
  const f = rimFixture(t, false)
  f.blocks.delete(key(f.rim))
  const plant = cap.offset(-dx, 0, -dz)
  const landing = cap.offset(dx, 1, dz)
  f.blocks.set(key(plant), 'short_grass')
  const soil = plant.offset(0, -1, 0)
  f.blocks.set(key(soil), 'grass_block')
  const read = f.bot.blockAt
  f.bot.blockAt = p => key(p) === key(soil)
    ? { ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] }
    : read(p)
  // A stone base exercises the independent receipt check. Only this landing
  // has sky and a floor; the opposite plant must never serve either role.
  f.blocks.set(key(f.base.offset(0, -1, 0)), 'stone')
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (x !== dx || z !== dz) f.blocks.set(key(cap.offset(x, 2, z)), 'stone')
  }
  return { ...f, plant, landing }
}

test('confirmed shaft retains an untouched cap-level plant across orientations', async t => {
  for (const [dx, dz] of [[-1, 0], [0, 1]]) await t.test(`exit ${dx},${dz}`, async t => {
    const { bot, ctx, base, plant, landing, blocks, pending, ticker } = capRimFixture(t, dx, dz)
    const job = shaft.plan(bot, ctx, base)
    assert.ok(job && shaft.valid(job))
    assert.deepEqual(job.landing, { ...landing, floor: id.stone })
    assert.equal(job.ring.find(p => key(p) === key(plant)).state, 2248)
    assert.equal(shaft.futureShelterExit(bot, ctx, cap.offset(0, 1, 0), 3), false)
    const initial = new Map(blocks)
    await tickUntil(ticker, () => pending.length && !record.read(bot, file))
    assert.deepEqual(blocks, initial)
    assert.equal(key(bot.entity.position.floored()), key(job.exit))
    assert.deepEqual(pending.at(-1), ['place', cap.y, 'cobblestone'])
  })
})

test('cap-level plant admission preserves exact geometry and receipt at dispatch', async t => {
  for (const reason of ['fluid', 'shape', 'unknown', 'no landing', 'no soil', 'receipt replaced', 'plant changed', 'soil changed', 'occupied exit']) {
    await t.test(reason, async t => {
      const { bot, ctx, base, plant, landing, blocks, pending, ticker } = capRimFixture(t, -1, 0)
      const read = bot.blockAt
      if (['fluid', 'shape', 'unknown'].includes(reason)) {
        bot.blockAt = p => {
          if (key(p) !== key(plant)) return read(p)
          if (reason === 'unknown') return null
          return reason === 'shape' ? { ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] }
            : { ...read(p), getProperties: () => ({ waterlogged: 'true' }) }
        }
      }
      if (reason === 'no landing') blocks.set(key(landing.offset(0, -1, 0)), 'short_grass')
      if (reason === 'no soil') blocks.set(key(plant.offset(0, -1, 0)), 'air')
      if (['fluid', 'shape', 'unknown', 'no landing', 'no soil'].includes(reason)) {
        assert.equal(shaft.plan(bot, ctx, base), null)
        return
      }
      let refused = false
      bot.dig = async (_b, _look, _face, safe, permit) => {
        assert.ok(safe())
        if (reason === 'receipt replaced') {
          const receipt = record.read(bot, '.shelter-shaft-cap')
          assert.ok(record.write(bot, '.shelter-shaft-cap', { ...receipt, owner: 'other' }))
        } else if (reason === 'plant changed') blocks.set(key(plant), 'air')
        else if (reason === 'soil changed') blocks.set(key(plant.offset(0, -1, 0)), 'dirt')
        else bot.players.visitor = { entity: { position: landing.offset(-0.5, 0, 0.5) } }
        assert.equal(permit.consume(), false)
        refused = true
      }
      await ticker.tick()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(refused, true)
      assert.equal(record.read(bot, file)?.opened, false)
      assert.equal(bot.blockAt(cap).name, 'cobblestone')
      assert.deepEqual(pending, [])
    })
  }
})

test('a plant attached to the cap cannot be an untouched ring witness', async t => {
  for (const [name, dx, dz, face] of [['vine', -1, 0, 'west'], ['glow_lichen', 0, 1, 'south']]) {
    await t.test(name, t => {
      const { bot, ctx, base, plant } = capRimFixture(t, dx, dz)
      const read = bot.blockAt
      bot.blockAt = p => key(p) === key(plant)
        ? { ...read(p), name, getProperties: () => ({ [face]: true, waterlogged: false }) }
        : read(p)
      assert.equal(shaft.plan(bot, ctx, base), null)
    })
  }
})

test('cold quarry return yields only on the current actionable shaft footing until exact reseal', async t => {
  const { bot, ctx, ticker, blocks, plant, pending, inventory } = capRimFixture(t, -1, 0)
  await tickUntil(ticker, () => record.read(bot, file)?.supports.length === 2)
  const started = record.read(bot, file)
  const entry = cap.offset(-3, 1, 0)
  ctx.castle.quarryEntrance = { ...entry, world: started.world }
  const fresh = createTicker({ bot, brain: stubBrain })
  fresh.work()
  const cold = bot._tickerCtx
  Object.assign(cold, { castle: ctx.castle, step: 'castle', stepStatus: 'running', autonomous: true, adoptDone: true })
  const raw = bot.entity.position
  assert.equal(shaft.restoringAtFooting(bot, cold), true)
  bot.entity.position = entry.offset(0.5, 0, 0.5)
  assert.equal(shaft.restoringAtFooting(bot, cold), false)
  bot.entity.position = raw
  blocks.set(key(plant), 'air')
  assert.equal(shaft.restoringAtFooting(bot, cold), false)
  blocks.set(key(plant), 'short_grass')
  cold.retreat = true
  assert.equal(shaft.restoringAtFooting(bot, cold), false)
  cold.retreat = false
  let resumes = 0
  const resume = () => {
    const active = record.read(bot, file)
    assert.ok(!active, `quarry displaced supports ${active?.supports} at ${bot.entity.position}`)
    resumes++
    return true
  }
  const dirt = inventory.dirt
  inventory.dirt = 0
  assert.equal(shaft.restoringAtFooting(bot, cold), true, 'clearing a lower aid needs no new dirt')
  assert.ok(enclosed.tick(bot, cold, Date.now(), resume, true))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(record.read(bot, file).supports, [cap.y - 1])
  assert.equal(shaft.restoringAtFooting(bot, cold), false, 'next lift needs actual stock')
  inventory.dirt = dirt
  const clearance = cap.offset(0, 2, 0)
  blocks.set(key(clearance), 'stone')
  assert.equal(shaft.restoringAtFooting(bot, cold), false, 'next lift needs jump headroom')
  blocks.delete(key(clearance))
  for (let i = 0; i < 30 && record.read(bot, file); i++) {
    assert.ok(enclosed.tick(bot, cold, Date.now(), resume, true))
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(resumes, 0)
  assert.equal(record.read(bot, file), null)
  assert.equal(key(bot.entity.position.floored()), key(started.exit))
  assert.deepEqual(pending.at(-1), ['place', cap.y, 'cobblestone'])
  assert.deepEqual(cold.castle.quarryEntrance, { ...entry, world: started.world })
  assert.ok(enclosed.tick(bot, cold, Date.now(), resume, true))
  assert.equal(resumes, 1)
})

test('ordinary dawn exits a confirmed shallow shaft without disturbing its original grass floor', async t => {
  const { bot, ctx, ticker, blocks, inventory, pending, authorize } = fixture(t, cap.y - 2)
  const base = bot.entity.position.floored()
  const floor = base.offset(0, -1, 0)
  blocks.set(key(floor), 'grass_block')
  const original = new Map(blocks)
  ctx.step = 'castle'
  ctx.stepStatus = 'running'
  ctx.adoptDone = ctx.autonomous = true
  inventory.cobblestone = 1
  authorize()

  const job = shaft.plan(bot, ctx, base)
  assert.ok(job)
  assert.equal(shaft.valid(job), true)
  assert.equal(job.floor, id.grass_block)
  assert.deepEqual(job.pocket, [base])
  for (let i = 0; i < 30; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    if (pending.length && !record.read(bot, file)) break
  }
  assert.deepEqual(bot.entity.position.floored(), new Vec3(job.exit.x, job.exit.y, job.exit.z))
  assert.deepEqual(blocks, original)
  assert.equal(record.read(bot, file), null)
  assert.deepEqual(pending.at(-1), ['place', cap.y, 'cobblestone'])
})

function coveredFixture(t, points) {
  const f = fixture(t, cap.y - 2)
  const { bot, ctx, inventory, blocks } = f
  const kinds = { leaf_litter: 21, birch_leaves: 22, water: 23 }
  const blockAt = bot.blockAt
  bot.blockAt = p => {
    const b = blockAt(p)
    if (b.name === 'leaf_litter') return { ...b, stateId: kinds.leaf_litter, boundingBox: 'empty', shapes: [] }
    return { ...b, stateId: b.stateId ?? kinds[b.name], shapes: b.name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }
  }
  const top = cap.offset(0, 1, 0)
  const route = points.map(([dx, dz]) => top.offset(dx, 0, dz))
  const opening = [top, ...route]
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) {
    if (!opening.some(p => p.equals(top.offset(x, 0, z)))) blocks.set(key(top.offset(x, 0, z)), 'stone')
  }
  for (const p of opening.slice(0, -1)) blocks.set(key(p.offset(0, 2, 0)), 'birch_leaves')
  blocks.set(key(route[1]), 'leaf_litter')
  ctx.step = 'castle'
  ctx.stepStatus = 'running'
  ctx.adoptDone = ctx.autonomous = true
  inventory.cobblestone = 1
  return { ...f, route }
}

test('ordinary dawn climbs and restores its covered cap from two connected outdoor routes', async t => {
  for (const [label, points] of [
    ['straight then around canopy', [[1, 0], [2, 0], [2, 1], [3, 1]]],
    ['turn beside sheltered opening', [[0, -1], [-1, -1], [-2, -1], [-2, -2]]],
  ]) await t.test(label, async t => {
    const { bot, ctx, ticker, blocks, route, pending, authorize } = coveredFixture(t, points)
    const base = bot.entity.position.floored()
    const original = new Map(blocks)
    assert.equal(shaft.plan(bot, ctx, base), null)
    authorize()
    const job = shaft.plan(bot, ctx, base)
    assert.ok(shaft.valid(job))
    assert.deepEqual(job.coveredRoute.map(key), route.map(key))
    assert.equal(shaft.valid({ ...job, coveredRoute: [...job.coveredRoute.slice(0, 2), job.coveredRoute.at(-1)] }), false)
    await tickUntil(ticker, () => pending.length && !record.read(bot, file))
    assert.deepEqual(bot.entity.position.floored(), route[1])
    assert.equal(bot.entity.onGround, true)
    assert.deepEqual(blocks, original)
    assert.deepEqual(pending, [
      ['dig', cap.y, 'cobblestone'],
      ['place', base.y, 'dirt'],
      ['place', base.y + 1, 'dirt'],
      ['dig', base.y, 'dirt'],
      ['place', cap.y, 'dirt'],
      ['dig', base.y + 1, 'dirt'],
      ['dig', cap.y, 'dirt'],
      ['place', cap.y, 'cobblestone'],
    ])
    assert.equal(enclosed.tick(bot, ctx, Date.now(), undefined, true), false)
  })
})

test('covered cap cannot open with a missing or changed authority, obstacle, hazard or confined route', async t => {
  const points = [[1, 0], [2, 0], [2, 1], [3, 1]]
  for (const reason of ['owner', 'cap', 'estate', 'wet', 'headroom', 'footing', 'sealed', 'occupied']) await t.test(reason, t => {
    const { bot, ctx, blocks, route, authorize } = coveredFixture(t, points)
    const receiptFile = '.shelter-shaft-cap'
    authorize()
    const base = bot.entity.position.floored()
    assert.ok(shaft.plan(bot, ctx, base)?.coveredRoute)
    if (reason === 'owner') assert.ok(record.write(bot, receiptFile, { ...record.read(bot, receiptFile), owner: 'another-bot' }))
    if (reason === 'cap') blocks.set(key(cap), 'stone')
    if (reason === 'estate') ctx.knownCastles = [{ ...ctx.castle, site: { x: cap.x, y: 64, z: cap.z } }]
    if (reason === 'wet') blocks.set(key(route[2]), 'water')
    if (reason === 'headroom') blocks.set(key(cap.offset(0, 2, 0)), 'birch_leaves')
    if (reason === 'footing') blocks.set(key(route[2].offset(0, -1, 0)), 'air')
    if (reason === 'sealed') blocks.set(key(route.at(-1).offset(0, 2, 0)), 'birch_leaves')
    if (reason === 'occupied') bot.players.peer = { entity: { position: route[2].offset(0.5, 0, 0.5) } }
    assert.equal(shaft.plan(bot, ctx, base), null)
  })
  await t.test('outlet closes just before dispatch', async t => {
    const { bot, ctx, blocks, route, authorize } = coveredFixture(t, points)
    authorize()
    let checked = false
    bot.dig = async (_b, _look, _face, safe, permit) => {
      assert.ok(safe())
      blocks.set(key(route.at(-1).offset(0, 2, 0)), 'birch_leaves')
      assert.equal(permit.consume(), false)
      checked = true
    }
    await advance(bot, ctx, Date.now())
    assert.equal(checked, true)
    assert.equal(blocks.get(key(cap)), 'cobblestone')
    assert.equal(record.read(bot, file).opened, false)
  })
})

test('a shaft centers above its unchanged footing before opening a cap at a hitbox edge', async t => {
  const { bot, ctx, pending, inventory, authorize } = fixture(t, cap.y - 2)
  bot.entity.position = new Vec3(cap.x + 0.3, cap.y - 2, cap.z + 0.37)
  inventory.cobblestone = 1
  authorize()
  const controls = []
  bot.lookAt = async p => assert.deepEqual(p, new Vec3(cap.x + 0.5, cap.y - 0.4, cap.z + 0.5))
  bot.setControlState = (name, value) => {
    controls.push([name, value])
    if (name === 'forward' && value) bot.entity.position.x = cap.x + 0.46
  }
  const dig = bot.dig
  bot.dig = async (...args) => {
    assert.equal(bot.entity.position.x, cap.x + 0.46)
    assert.deepEqual(controls, [['sneak', true], ['forward', true], ['forward', false], ['sneak', false]])
    return dig(...args)
  }
  await advance(bot, ctx, Date.now())
  assert.equal(record.read(bot, file).opened, false)
  assert.deepEqual(pending, [])
  for (let i = 0; i < 30 && !pending.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(pending, [['dig', cap.y, 'cobblestone']])
})

test('a shaft preserves its cap and releases the centering controls if movement fails, footing changes, or work stops', async t => {
  for (const reason of ['no movement', 'footing changed', 'stop']) await t.test(reason, async t => {
    const { bot, ctx, blocks, pending, inventory, authorize } = fixture(t, cap.y - 2)
    bot.entity.position = new Vec3(cap.x + 0.3, cap.y - 2, cap.z + 0.37)
    inventory.cobblestone = 1
    authorize()
    bot.lookAt = async () => {}
    const controls = { forward: false, sneak: false }
    bot.setControlState = (name, value) => { controls[name] = value }
    await advance(bot, ctx, Date.now())
    assert.equal(controls.forward, true)
    if (reason === 'footing changed') blocks.set(key(cap.offset(0, -3, 0)), 'dirt')
    if (reason === 'stop') {
      ctx.paused = true
      enclosed.suspendTemporaryEgress(bot, ctx)
    }
    const checks = reason === 'footing changed' ? 16 : 60
    for (let i = 0; i < checks && controls.forward; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(controls, { forward: false, sneak: false })
    assert.equal(record.read(bot, file).opened, false)
    assert.equal(bot.blockAt(cap).name, 'cobblestone')
    assert.deepEqual(pending, [])
  })
})

test('a grass-floor exception cannot act on an unconfirmed cap or a changed foundation', async t => {
  const { bot, ctx, blocks, inventory, pending, authorize } = fixture(t, cap.y - 2)
  const base = bot.entity.position.floored()
  const floor = base.offset(0, -1, 0)
  const receiptFile = '.shelter-shaft-cap'
  blocks.set(key(floor), 'grass_block')
  assert.equal(shaft.plan(bot, ctx, base), null)
  authorize()
  const receipt = record.read(bot, receiptFile)
  for (const invalid of [{ owner: 'another' }, { project: 'old' }, { world: 'another-world' }, { source: 'surveyed-current' }]) {
    assert.ok(record.write(bot, receiptFile, { ...receipt, ...invalid }))
    assert.equal(shaft.plan(bot, ctx, base), null)
  }
  assert.ok(record.write(bot, receiptFile, receipt))
  const at = bot.blockAt
  bot.blockAt = p => key(p) === key(floor) ? null : at(p)
  assert.equal(shaft.plan(bot, ctx, base), null)
  bot.blockAt = at
  blocks.set(key(base.offset(0, 0, 1)), 'air')
  assert.equal(shaft.plan(bot, ctx, base), null, 'the exception is a single enclosed pocket')
  blocks.delete(key(base.offset(0, 0, 1)))
  inventory.cobblestone = 1
  let rechecked = false
  bot.dig = async (_b, _look, _face, safe, permit) => {
    assert.ok(safe())
    blocks.set(key(floor), 'dirt')
    assert.equal(permit.consume(), false)
    blocks.set(key(floor), 'grass_block')
    assert.ok(record.write(bot, receiptFile, { ...receipt, source: 'surveyed-current' }))
    assert.equal(permit.consume(), false)
    rechecked = true
  }
  await advance(bot, ctx, Date.now())
  assert.equal(rechecked, true)
  assert.equal(record.read(bot, file).opened, false)
  assert.deepEqual(pending, [])
})

test('a confirmed shallow cap exits one rise, then reloads and reseals against its exact cap-level face', async t => {
  const { bot, ctx, blocks, pending, authorize } = highLedgeFixture(t)
  ctx.step = 'castle'
  ctx.stepStatus = 'running'
  const base = bot.entity.position.floored()
  assert.equal(shaft.plan(bot, ctx, base), null)
  assert.equal(shaft.priority(bot, ctx), false)
  authorize()
  assert.equal(shaft.priority(bot, ctx), true, 'the authenticated cap survives loss of the night step')
  const j = shaft.plan(bot, ctx, base)
  assert.deepEqual(j.capRef, { x: 11, y: 63, z: 0, state: id.dirt })
  assert.deepEqual(j.landing, { x: 11, y: 65, z: 0, floor: id.grass_block })
  assert.equal(shaft.valid(j), true)
  assert.equal(shaft.valid({ ...j, capRef: { ...j.capRef, y: j.landing.y - 1 } }), false)
  assert.equal(shaft.valid({ ...j, exit: { ...j.landing, z: j.landing.z + 2 } }), false)
  const initial = new Map(blocks)
  let context = ctx
  for (let i = 0; i < 40; i++) {
    await advance(bot, context, Date.now() + i * 250)
    if (context === ctx && bot.entity.position.floored().equals(new Vec3(12, 65, 0))) {
      assert.deepEqual(record.read(bot, file).supports, [cap.y])
      enclosed.suspendTemporaryEgress(bot, ctx)
      context = { ...ctx }
    }
    if (pending.length && !record.read(bot, file)) break
  }
  assert.notEqual(context, ctx)
  assert.deepEqual(blocks, initial)
  assert.equal(record.read(bot, file), null)
  assert.deepEqual(pending.at(-1), ['place', cap.y, 'cobblestone'])
})

test('ordinary cold work crosses either verified high turn and restores the original cap after restart', async t => {
  for (const side of [-1, 1]) await t.test(side === 1 ? 'clockwise' : 'counterclockwise', async t => {
    const { bot, ctx, ticker, blocks, pending, inventory, landing, exit, authorize } = higherTurnFixture(t, side)
    const initial = new Map(blocks)
    const base = bot.entity.position.floored()
    assert.equal(shaft.plan(bot, ctx, base), null)
    authorize()
    const j = shaft.plan(bot, ctx, base)
    assert.ok(shaft.valid(j))
    assert.deepEqual(j.capRef, { x: 11, y: 63, z: 0, state: id.dirt })
    assert.deepEqual(j.landing, { x: landing.x, y: landing.y, z: landing.z, floor: id.grass_block })
    assert.deepEqual(j.exit, { x: exit.x, y: exit.y, z: exit.z, floor: id.grass_block })
    for (const changed of [
      { exit: { ...j.exit, x: j.exit.x + 1 } },
      { exit: { ...j.exit, y: j.exit.y - 1 } },
      { exit: { ...j.exit, z: j.landing.z } },
      { capRef: { ...j.capRef, state: id.grass_block } },
      { capRef: undefined },
    ]) assert.equal(shaft.valid({ ...j, ...changed }), false)
    await tickUntil(ticker, () => record.read(bot, file)?.supports.includes(cap.y))
    const saved = record.read(bot, file)
    assert.ok(saved.opened && shaft.valid(saved))
    assert.deepEqual(saved.supports, [cap.y - 1, cap.y])
    assert.deepEqual(bot.entity.position.floored(), cap.offset(0, 1, 0))
    const restart = createTicker({ bot, brain: stubBrain })
    restart.work()
    Object.assign(bot._tickerCtx, { castle: ctx.castle, step: 'castle', stepStatus: 'running', adoptDone: true, autonomous: true })
    await tickUntil(restart, () => !record.read(bot, file))
    assert.deepEqual(bot.entity.position.floored(), exit)
    assert.deepEqual(blocks, initial)
    assert.deepEqual(pending, [
      ['dig', 63, 'cobblestone'], ['place', 61, 'dirt'], ['place', 62, 'dirt'], ['dig', 61, 'dirt'],
      ['place', 63, 'dirt'], ['dig', 62, 'dirt'], ['dig', 63, 'dirt'], ['place', 63, 'cobblestone'],
    ])
    assert.equal(inventory.cobblestone, 0)
  })
})

test('straight higher exit stays preferred and a fresh turn requires clear unclaimed exit space', async t => {
  for (const reason of ['straight', 'visitor', 'blocked head', 'protected exit', 'missing reference', 'no escape']) await t.test(reason, t => {
    const { bot, ctx, blocks, pending, exit, authorize } = higherTurnFixture(t, 1, reason === 'straight')
    authorize()
    if (reason === 'visitor') bot.players.Visitor = { entity: { position: exit.offset(0.5, 0, 0.5) } }
    if (reason === 'blocked head') blocks.set(key(exit.offset(0, 1, 0)), 'stone')
    if (reason === 'protected exit') ctx.farmBuild = { site: exit.offset(1, 0, 1) }
    if (reason === 'missing reference') blocks.set(key(cap.offset(1, 0, 0)), 'air')
    if (reason === 'no escape') blocks.delete(key(exit.offset(0, -1, 0)))
    const j = shaft.plan(bot, ctx, bot.entity.position.floored())
    if (reason === 'straight') assert.deepEqual(j.exit, { x: cap.x + 2, y: cap.y + 2, z: cap.z, floor: id.grass_block })
    else assert.equal(j, null)
    assert.deepEqual(pending, [])
  })
})

test('a higher turn rechecks the jump, landing and exit before opening the cap', async t => {
  for (const reason of ['shaft jump sweep', 'covered landing', 'new reference', 'new visitor', 'new estate']) await t.test(reason, async t => {
    const { bot, ctx, blocks, pending, landing, exit, authorize } = higherTurnFixture(t)
    authorize()
    let checked = false
    bot.dig = async (_b, _look, _face, safe, permit) => {
      assert.ok(safe())
      if (reason === 'shaft jump sweep') blocks.set(key(cap.offset(0, 3, 0)), 'stone')
      if (reason === 'covered landing') blocks.set(key(landing.offset(0, 4, 0)), 'stone')
      if (reason === 'new reference') blocks.set(key(cap.offset(1, 0, 0)), 'stone')
      if (reason === 'new visitor') bot.players.Visitor = { entity: { position: exit.offset(0.5, 0, 0.5) } }
      if (reason === 'new estate') ctx.farmBuild = { site: exit.offset(1, 0, 1) }
      assert.equal(safe(), false)
      assert.equal(permit.consume(), false)
      checked = true
    }
    await advance(bot, ctx, Date.now())
    assert.equal(checked, true)
    assert.equal(record.read(bot, file).opened, false)
    assert.equal(bot.blockAt(cap).name, 'cobblestone')
    assert.deepEqual(pending, [])
  })
})

test('an occupied higher exit, protected landing or unconfirmed cap cannot authorize the climb', async t => {
  const { bot, ctx, blocks, pending, authorize } = highLedgeFixture(t)
  const base = bot.entity.position.floored()
  authorize()
  const r = record.read(bot, '.shelter-shaft-cap')
  record.write(bot, '.shelter-shaft-cap', { ...r, source: 'surveyed-current' })
  assert.equal(shaft.plan(bot, ctx, base), null)
  record.write(bot, '.shelter-shaft-cap', r)
  bot.players.Visitor = { entity: { position: new Vec3(12.5, 65, 0.5) } }
  assert.equal(shaft.plan(bot, ctx, base), null)
  delete bot.players.Visitor
  ctx.farmBuild = { site: { x: 13, y: 65, z: 0 } }
  assert.equal(shaft.plan(bot, ctx, base), null)
  ctx.farmBuild = null
  blocks.set(key(cap.offset(1, 0, 0)), 'air')
  assert.equal(shaft.plan(bot, ctx, base), null, 'the high grass floor cannot serve as a cap-level face')
  assert.deepEqual(pending, [])
})

test('a replaced receipt while opening a higher exit vetoes the final native dig', async t => {
  const { bot, ctx, authorize, blocks } = highLedgeFixture(t)
  authorize()
  const before = new Map(blocks)
  let rechecked = false
  bot.dig = async (_b, _look, _face, safe, permit) => {
    assert.ok(safe())
    const r = record.read(bot, '.shelter-shaft-cap')
    record.write(bot, '.shelter-shaft-cap', { ...r, cap: { ...r.cap, x: r.cap.x + 1 } })
    assert.equal(safe(), false)
    assert.equal(permit.consume(), false)
    rechecked = true
  }
  await advance(bot, ctx, Date.now())
  assert.ok(rechecked)
  assert.equal(record.read(bot, file).opened, false)
  assert.deepEqual(blocks, before)
})

test('missing provenance and insufficient support stock never change the enclosed world', async t => {
  const { bot, ctx, pending, inventory, authorize } = fixture(t)
  const start = Date.now()
  assert.equal(await advance(bot, ctx, start), false)
  assert.deepEqual(pending, [])
  authorize()
  inventory.dirt = 2
  assert.equal(await advance(bot, ctx, start + 31000), false)
  assert.equal(record.read(bot, file), null)
  assert.deepEqual(pending, [])
})

test('a surveyed receipt cannot authorize a different project, owner, world or block state', t => {
  const { bot, ctx, authorize } = fixture(t)
  authorize()
  const path = '.shelter-shaft-cap'
  const original = record.read(bot, path)
  for (const change of [{ owner: 'another' }, { project: 'old' }, { world: 'another-world' }, { cap: { ...original.cap, state: 10 } }]) {
    assert.ok(record.write(bot, path, { ...original, ...change }))
    assert.equal(shaft.plan(bot, ctx, bot.entity.position.floored()), null)
  }
  assert.ok(record.write(bot, path, { ...original, source: 'surveyed-current' }))
  assert.ok(shaft.plan(bot, ctx, bot.entity.position.floored()))
})

test('paused and occupied shaft operations keep their journal and never dispatch a delayed placement', async t => {
  const { bot, ctx, pending, authorize } = fixture(t)
  authorize()
  const start = Date.now()
  const equip = bot.equip
  let release
  bot.equip = i => new Promise(resolve => { release = () => resolve(equip(i)) })
  assert.equal(await advance(bot, ctx, start), true)
  assert.ok(release)
  ctx.paused = true
  enclosed.suspendTemporaryEgress(bot, ctx)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pending, [])
  assert.deepEqual(record.read(bot, file).supports, [])
  ctx.paused = false
  bot.equip = equip
  bot.players.Peer = { username: 'Peer', entity: { position: new Vec3(9.5, 50, 0.5) } }
  assert.equal(await advance(bot, ctx, start + 1000), true)
  assert.deepEqual(pending, [])
  delete bot.players.Peer
  assert.equal(await advance(bot, ctx, start + 32000), true)
  assert.deepEqual(pending, [['place', 50, 'dirt']])
})

test('a process can reload a missed placement reply only from the actual grounded supported body', async t => {
  const { bot, ctx, pending, authorize, verify } = fixture(t)
  authorize()
  const original = bot.placeBlock
  bot.placeBlock = async (...args) => { await original(...args); return new Promise(() => {}) }
  const start = Date.now()
  await advance(bot, ctx, start)
  const intent = record.read(bot, file).pending
  assert.deepEqual(intent, { op: 'stage', y: 50, floor: 1, before: 0, placed: 10 })
  assert.equal(bot.entity.position.y, 51)
  assert.deepEqual(pending, [['place', 50, 'dirt']])
  bot.placeBlock = original

  const groundedPose = bot.entity.position
  bot.entity.position = new Vec3(9.5, 50, 0.5)
  await advance(bot, { ...ctx }, start + 1000)
  assert.deepEqual(record.read(bot, file).pending, intent)
  assert.deepEqual(pending, [['place', 50, 'dirt']])

  bot.entity.position = groundedPose
  const resumed = { ...ctx }
  await advance(bot, resumed, start + 2000)
  assert.deepEqual(record.read(bot, file).supports, [50])
  assert.equal(record.read(bot, file).pending, null)
  for (let i = 1; i < 70 && record.read(bot, file); i++) await advance(bot, resumed, start + 2500 + i * 250)
  verify()
})

test('an interrupted cap break resumes its exact pickup wait before any further rise', async t => {
  const { bot, ctx, inventory, pending, authorize } = fixture(t, 61)
  authorize()
  const original = bot.dig
  bot.dig = async (...args) => { await original(...args); return new Promise(() => {}) }
  const start = Date.now()
  await advance(bot, ctx, start)
  assert.deepEqual(record.read(bot, file).pending, { op: 'open', y: 63 })
  delete inventory.cobblestone
  const resumed = { ...ctx }
  await advance(bot, resumed, start + 1000)
  assert.equal(record.read(bot, file).opened, true)
  await advance(bot, resumed, start + 2000)
  await advance(bot, resumed, start + 16000)
  assert.deepEqual(pending, [['dig', 63, 'cobblestone']])
  assert.equal(bot.entity.position.y, 61)
  inventory.cobblestone = 1
  await advance(bot, resumed, start + 47000)
  assert.deepEqual(pending.at(-1), ['place', 61, 'dirt'])
})

test('a resumed climb accepts grass on its original dirt foundation and leaves it untouched', async t => {
  const { bot, ctx, inventory, blocks, pending, authorize } = fixture(t, 61)
  const base = bot.entity.position.floored(), foundation = base.offset(0, -1, 0)
  blocks.set(key(foundation), 'dirt')
  authorize()
  inventory.cobblestone = 1
  const start = Date.now()
  await advance(bot, ctx, start)
  assert.equal(record.read(bot, file).opened, true)
  assert.equal(record.read(bot, file).floor, id.dirt)
  const resumed = { ...ctx }
  for (const [i, name] of ['air', 'short_grass', 'stone'].entries()) {
    blocks.set(key(foundation), name)
    await advance(bot, resumed, start + (i + 1) * 31000)
    assert.deepEqual(pending, [['dig', cap.y, 'cobblestone']])
  }
  blocks.set(key(foundation), 'grass_block')
  const place = bot.placeBlock
  let witnessed = false
  bot.placeBlock = async (ref, face, opts) => {
    if (ref.position.equals(foundation)) {
      assert.equal(ref.stateId, id.grass_block)
      blocks.set(key(foundation), 'stone')
      assert.equal(opts.canPlace(), false, 'footing changed during the jump')
      blocks.set(key(foundation), 'grass_block')
      witnessed = true
    }
    return place(ref, face, opts)
  }
  for (let i = 0; i < 50 && record.read(bot, file); i++) await advance(bot, resumed, start + 125000 + i * 250)
  assert.ok(witnessed)
  assert.equal(record.read(bot, file), null)
  assert.deepEqual(bot.entity.position.floored(), new Vec3(12, 64, 0))
  assert.equal(bot.blockAt(foundation).name, 'grass_block')
  assert.equal(bot.blockAt(cap).name, 'cobblestone')
  assert.equal(bot.blockAt(base).name, 'air')
  assert.equal(bot.blockAt(base.offset(0, 1, 0)).name, 'air')
  assert.ok(pending.every(([, y]) => y !== foundation.y))
})

test('a missed first stage can re-observe its dirt foundation after grass spreads, never a changed aid', async t => {
  const { bot, ctx, blocks, pending, authorize } = fixture(t, 61)
  const base = bot.entity.position.floored(), foundation = base.offset(0, -1, 0)
  blocks.set(key(foundation), 'dirt')
  authorize()
  const start = Date.now()
  await advance(bot, ctx, start)
  const place = bot.placeBlock
  bot.placeBlock = async (...args) => { await place(...args); return new Promise(() => {}) }
  await advance(bot, ctx, start + 1000)
  const intent = record.read(bot, file).pending
  assert.deepEqual(intent, { op: 'stage', y: base.y, floor: id.dirt, before: id.air, placed: id.dirt })
  bot.placeBlock = place
  blocks.set(key(foundation), 'grass_block')
  blocks.set(key(base), 'grass_block')
  const resumed = { ...ctx }
  await advance(bot, resumed, start + 2000)
  assert.deepEqual(record.read(bot, file).pending, intent)
  blocks.set(key(base), 'dirt')
  await advance(bot, resumed, start + 34000)
  assert.deepEqual(record.read(bot, file).supports, [base.y])
  assert.equal(record.read(bot, file).pending, null)
  assert.deepEqual(pending, [['dig', cap.y, 'cobblestone'], ['place', base.y, 'dirt']])
})

test('dawn recovers from a known three-deep night shelter before handing over the body', async t => {
  const { bot, ctx, pending, authorize } = fixture(t, 61)
  authorize()
  ctx.step = 'shelter'
  ctx.stepStatus = 'running'
  ctx.shelter = { dugIn: true }
  ctx.inShelter = true
  ctx.body = { owner: 'shelter' }
  bot.time.timeOfDay = 14500
  assert.equal(await advance(bot, ctx, Date.now()), false)
  assert.deepEqual(pending, [])
  bot.time.timeOfDay = 6000
  assert.equal(await advance(bot, ctx, Date.now()), true)
  assert.deepEqual(pending, [['dig', 63, 'cobblestone']])
})

test('ordinary ticker cancels the prepared shaft jump during urgent combat', async t => {
  const { bot, ctx, ticker, inventory, pending, authorize } = fixture(t)
  authorize()
  ctx.autonomous = true
  ctx.adoptDone = true
  ctx.gosite = { surface: { project: ctx.castle, at: bot.entity.position.floored() } }
  const equip = bot.equip
  let release
  bot.equip = i => new Promise(resolve => { release = () => resolve(equip(i)) })
  assert.equal((await ticker.tick()).decision.action, 'enclosed')
  assert.ok(release)
  inventory.diamond_sword = 1
  bot.heldItem = { name: 'diamond_sword', count: 1 }
  bot.attack = () => {}
  bot.lookAt = async () => {}
  bot.entities[9] = { id: 9, name: 'zombie', type: 'mob', position: new Vec3(10.6, 50, 0.5), onGround: true, isValid: true }
  assert.equal((await ticker.tick()).decision.action, 'fight')
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pending, [])
  assert.deepEqual(record.read(bot, file).supports, [])
})

test('ordinary ticker reserves a durable local shaft across night and restart, then resumes at dawn', async t => {
  const { bot, ctx, blocks, pending, inventory, authorize } = fixture(t)
  authorize()
  const job = shaft.plan(bot, ctx, bot.entity.position.floored())
  blocks.set(key(new Vec3(10, 60, 0)), 'dirt')
  assert.ok(record.write(bot, file, { ...job, supports: [60] }))
  const waiting = record.read(bot, file)
  const original = new Map(blocks)
  const ticker = createTicker({ bot, brain: { ...stubBrain, decide: () => assert.fail('shaft is local work') } })
  ticker.work()
  const restarted = bot._tickerCtx
  assert.notEqual(restarted, ctx)
  restarted.castle = { ...ctx.castle }
  restarted.adoptDone = true
  restarted.autonomous = true
  restarted.step = 'stockpile'
  restarted.stepStatus = 'running'
  bot.entity.position = new Vec3(10.5, 61, 0.5)
  bot.time.timeOfDay = 14500
  inventory.cobblestone = 1
  for (const x of [16, 17, 18]) {
    bot.pathfinder.goal = { x, y: 64, z: 0 }
    restarted.lastGoalKey = `stockpile-site-place:${x},64,0`
    restarted.lastPathStatus = 'noPath'
    assert.equal((await ticker.tick()).decision.action, 'shaft-hold')
    assert.equal(bot.pathfinder.goal, null)
  }
  restarted.bring = { self: true, by: 'self' }
  assert.equal((await ticker.tick()).decision.action, 'shaft-hold')
  assert.deepEqual(bot.entity.position, new Vec3(10.5, 61, 0.5))
  assert.deepEqual(pending, [])
  assert.deepEqual(blocks, original)
  assert.deepEqual(record.read(bot, file), waiting)
  bot.time.timeOfDay = 1000
  assert.equal((await ticker.tick()).decision.action, 'enclosed')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pending, [['dig', 63, 'cobblestone']])
  assert.equal(record.read(bot, file).opened, true)
})

test('a fresh or foreign shaft journal cannot reserve unrelated night work', async t => {
  for (const kind of ['receipt only', 'foreign owner', 'foreign world', 'foreign project', 'distant', 'already outside a changed route']) await t.test(kind, async t => {
    const { bot, ctx, ticker, authorize, blocks, pending } = fixture(t)
    authorize()
    const job = shaft.plan(bot, ctx, bot.entity.position.floored())
    let journal = null
    if (kind.startsWith('foreign ')) {
      const field = kind.split(' ')[1]
      journal = { ...job, [field]: 'other' }
    } else if (kind === 'distant') {
      journal = job
      bot.entity.position = new Vec3(19.5, 64, 0.5)
    } else if (kind === 'already outside a changed route') {
      journal = job
      blocks.set(key(new Vec3(9, 64, 0)), 'dirt')
      bot.entity.position = new Vec3(9.5, 65, 0.5)
    }
    if (journal) assert.ok(record.write(bot, file, journal))
    const recorded = record.read(bot, file)
    bot.time.timeOfDay = 14500
    ctx.adoptDone = true
    ctx.autonomous = true
    assert.notEqual((await ticker.tick()).decision.action, 'shaft-hold')
    assert.deepEqual(record.read(bot, file), recorded)
    assert.deepEqual(pending, [])
  })
})

test('night reservation yields to real food, breathing, combat and an explicit stop', async t => {
  for (const reason of ['meal', 'food recovery', 'breath', 'fight', 'stop']) await t.test(reason, async t => {
    const { bot, ctx, ticker, inventory, pending, authorize } = fixture(t)
    authorize()
    assert.ok(record.write(bot, file, shaft.plan(bot, ctx, bot.entity.position.floored())))
    const job = record.read(bot, file)
    bot.time.timeOfDay = 14500
    ctx.adoptDone = true
    ctx.autonomous = true
    assert.equal((await ticker.tick()).decision.action, 'shaft-hold')
    let wanted = reason
    if (reason === 'meal') {
      bot.food = 2
      inventory.bread = 1
      bot.consume = async () => { bot.food = 6 }
      wanted = 'shaft-hold'
    } else if (reason === 'food recovery') {
      bot.health = 5
      bot.food = 0
      inventory.wheat = 3
      const craft = require('../src/behaviours/craftany')
      t.mock.method(craft, 'planCraft', () => ({ ok: true }))
      wanted = 'foodRecovery'
    } else if (reason === 'breath') {
      bot.entity.isInWater = true
      bot.oxygenLevel = 4
    } else if (reason === 'fight') {
      inventory.diamond_sword = 1
      bot.heldItem = { name: 'diamond_sword', count: 1 }
      bot.lookAt = async () => {}
      bot.attack = () => {}
      bot.entities[9] = { id: 9, name: 'zombie', type: 'mob', position: new Vec3(10.6, 50, 0.5), onGround: true, isValid: true }
    } else {
      ticker.stop()
      wanted = 'idle'
    }
    assert.equal((await ticker.tick()).decision.action, wanted)
    if (reason === 'meal') assert.equal(bot.food, 6)
    assert.deepEqual(record.read(bot, file), job)
    assert.deepEqual(pending, [])
  })
})

test('a saved dawn shaft resumes after emergency food and earlier reversible repair', async t => {
  const { bot, ctx, ticker, inventory, pending, authorize } = fixture(t, 61)
  authorize()
  assert.ok(record.write(bot, file, shaft.plan(bot, ctx, bot.entity.position.floored())))
  const job = record.read(bot, file)
  ctx.adoptDone = true
  ctx.autonomous = true
  ctx.step = 'foodRecovery'
  ctx.stepStatus = 'done'
  ctx.shelter = { dugIn: true }
  ctx.inShelter = true
  inventory.cobblestone = 1
  const older = require('../src/temporary-egress')
  const repair = t.mock.method(older, 'maintain', () => true)
  assert.equal((await ticker.tick()).decision.action, 'enclosed')
  assert.equal(repair.mock.callCount(), 1)
  assert.deepEqual(pending, [])
  assert.deepEqual(record.read(bot, file), job)
  repair.mock.restore()
  assert.equal((await ticker.tick()).decision.action, 'enclosed')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pending, [['dig', 63, 'cobblestone']])
  assert.equal(record.read(bot, file).opened, true)
})

test('one exact replacement finishes the cap route without a pick or a pickup slot', async t => {
  const { bot, ctx, inventory, pending, authorize, verify } = fixture(t, 61)
  authorize()
  delete inventory.stone_pickaxe
  inventory.cobblestone = 1
  bot.inventory.emptySlotCount = () => 0
  const start = Date.now()
  await advance(bot, ctx, start)
  assert.deepEqual(pending, [['dig', 63, 'cobblestone']])
  assert.equal(record.read(bot, file).opened, true)
  for (let i = 1; i < 30 && record.read(bot, file); i++) await advance(bot, ctx, start + i * 250)
  verify()
  assert.equal(inventory.cobblestone, 0)
})

test('stock loss cancels a prepared or active stocked cap opening', async t => {
  for (const phase of ['dispatch', 'in flight']) await t.test(phase, async sub => {
    const { bot, ctx, inventory, pending, authorize } = fixture(sub, 61)
    authorize()
    delete inventory.stone_pickaxe
    inventory.cobblestone = 1
    const events = new EventEmitter()
    bot.on = events.on.bind(events)
    bot.removeListener = events.removeListener.bind(events)
    let seen = false
    let rejectDig
    bot.dig = async (_block, _look, _face, safe, permit) => {
      assert.equal(safe(), true)
      seen = true
      if (phase === 'dispatch') {
        delete inventory.cobblestone
        assert.equal(safe(), false)
        assert.equal(permit.consume(), false)
        return
      }
      assert.equal(permit.consume(), true)
      return new Promise((_resolve, reject) => { rejectDig = reject })
    }
    bot.stopDigging = () => rejectDig(Error('cancelled'))
    await advance(bot, ctx, Date.now())
    assert.ok(seen)
    if (phase === 'in flight') {
      assert.ok(rejectDig)
      delete inventory.cobblestone
      events.emit('physicsTick')
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(events.listenerCount('physicsTick'), 0)
    assert.deepEqual(pending, [])
    assert.equal(bot.blockAt(cap).name, 'cobblestone')
    assert.equal(record.read(bot, file).opened, false)
  })
})

test('drop mode rechecks owner stop and pickup room after pick equip', async t => {
  for (const reason of ['owner stop', 'pickup slot taken']) await t.test(reason, async sub => {
    const { bot, ctx, pending, authorize } = fixture(sub, 61)
    authorize()
    const equip = bot.equip
    let release
    bot.equip = i => new Promise(resolve => { release = () => resolve(equip(i)) })
    await advance(bot, ctx, Date.now())
    assert.ok(release)
    if (reason === 'owner stop') {
      ctx.paused = true
      enclosed.suspendTemporaryEgress(bot, ctx)
    } else bot.inventory.emptySlotCount = () => 0
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(pending, [])
    assert.equal(record.read(bot, file).pending, undefined)
    assert.equal(bot.blockAt(cap).name, 'cobblestone')
  })
})

function newerPocket(t) {
  const f = incidentFixture(t)
  const { bot, ctx, blocks, inventory, receipt } = f
  const base = new Vec3(8, 62, -1), roof = base.offset(0, 2, 0), ledge = roof.offset(-1, 0, 0)
  blocks.set(key(base), 'air')
  blocks.set(key(base.offset(0, -1, 0)), 'grass_block')
  blocks.set(key(base.offset(0, 1, 0)), 'air')
  blocks.set(key(roof.offset(1, 0, 0)), 'grass_block')
  blocks.set(key(roof), 'dirt')
  assert.ok(record.receipt(bot, bot.blockAt(roof), ctx.castle.fleetId))
  blocks.set(key(roof), 'grass_block')
  bot.entity.position = base.offset(0.5, 0, 0.5)
  inventory.stone_pickaxe = 0
  inventory.dirt = 2
  // Both independent jobs are present. Only the authenticated local cover
  // can be reached from inside this pocket.
  assert.ok(record.write(bot, incident.RECEIPT, receipt))
  const place = bot.placeBlock
  bot.placeBlock = async (ref, face, opts) => {
    const feet = bot.entity.position.clone()
    await place(ref, face, opts)
    if (ref.position.plus(face).equals(roof)) bot.entity.position = feet
  }
  return { ...f, base, roof, ledge }
}

test('normal ticker frees the newer occupied dirt shelter and retains the older repair through restart', async t => {
  const { bot, ctx, ticker, blocks, historical, pending, base, roof, ledge } = newerPocket(t)
  const newer = require('../src/shallow-shaft')
  let current = ticker
  const tick = async () => { await current.tick(); await new Promise(resolve => setImmediate(resolve)) }
  for (let i = 0; i < 10 && !bot.entity.position.floored().equals(ledge); i++) await tick()
  const j = record.read(bot, newer.FILE)
  assert.ok(newer.valid(j))
  assert.deepEqual(j.supports, [base.y])
  assert.equal(bot.blockAt(roof).name, 'air')
  assert.equal(bot.blockAt(base).name, 'dirt')
  assert.deepEqual(record.read(bot, file), historical)
  assert.equal(record.read(bot, incident.PROGRESS), null)

  current = createTicker({ bot, brain: stubBrain })
  current.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, adoptDone: true, autonomous: true })
  // A subsequent authorized mode can publish its own distinct receipt. The
  // confirmed transaction still owns its two repair cells after restart.
  const capFile = '.shelter-shaft-cap'
  const replacement = { ...record.read(bot, capFile), cap: { x: 30, y: 80, z: 30, name: 'dirt', state: id.dirt } }
  record.write(bot, capFile, replacement)
  blocks.set(key(base), 'grass_block')
  blocks.set(key(base.offset(0, -1, 0)), 'dirt') // shading by the confirmed lift
  for (let i = 0; i < 8 && !record.read(bot, newer.FILE)?.observing; i++) await tick()
  assert.ok(record.read(bot, newer.FILE)?.observing)
  assert.equal(bot.blockAt(base).name, 'air')
  assert.equal(bot.blockAt(roof).name, 'dirt')
  assert.deepEqual(pending, [['dig', roof.y, 'grass_block'], ['place', base.y, 'dirt'],
    ['dig', base.y, 'grass_block'], ['place', roof.y, 'dirt']])
  assert.deepEqual(record.read(bot, file), historical)
  assert.deepEqual(record.read(bot, capFile), replacement)
  blocks.set(key(roof), 'grass_block')
  shaft.reserved(bot, bot._tickerCtx)
  assert.ok(record.read(bot, newer.FILE)?.observing)
  blocks.set(key(base.offset(0, -1, 0)), 'grass_block')
  shaft.reserved(bot, bot._tickerCtx)
  assert.equal(record.read(bot, newer.FILE), null)
  assert.deepEqual(record.read(bot, file), historical)
})

test('shallow cover opening keeps the restore stock, current receipt, and outside stance guarded at dispatch', async t => {
  const { bot, ctx, historical, pending, inventory, roof, ledge } = newerPocket(t)
  let attempted = 0
  const dig = bot.dig
  bot.dig = async (b, look, face, safe, permit) => {
    attempted++
    assert.ok(safe())
    inventory.dirt = 1
    assert.equal(permit.consume(), false)
    inventory.dirt = 2
    bot.players.peer = { username: 'Peer', entity: { position: ledge.offset(0.5, 0, 0.5) } }
    assert.equal(permit.consume(), false)
    delete bot.players.peer
    const capFile = '.shelter-shaft-cap'
    record.write(bot, capFile, { ...record.read(bot, capFile), source: 'surveyed-current' })
    assert.equal(permit.consume(), false)
  }
  await advance(bot, ctx, Date.now())
  assert.equal(attempted, 1)
  assert.equal(bot.blockAt(roof).name, 'grass_block')
  assert.deepEqual(pending, [])
  assert.deepEqual(record.read(bot, file), historical)
  bot.dig = dig
})

test('the shallow native step owns the interpolated ledge crossing over an older queued exterior repair', async t => {
  const { bot, ctx, ticker, historical, ledge } = newerPocket(t)
  const issue = bot.pathfinder.setGoal
  bot.pathfinder.setGoal = function (g) {
    issue.call(this, g)
    if (g && [g.x, g.y, g.z].join() === [ledge.x, ledge.y, ledge.z].join()) {
      bot.entity.position = ledge.offset(0.9, -0.6, 0.5)
      bot.entity.onGround = false
    }
  }
  for (let i = 0; i < 10 && bot.entity.onGround; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  const leg = bot.pathfinder.goal
  assert.ok(leg && !bot.entity.onGround)
  assert.equal(shaft.reserved(bot, ctx), true)
  assert.equal(shaft.priority(bot, ctx), true)
  await ticker.tick()
  assert.equal(bot.pathfinder.goal, leg)
  assert.equal(record.read(bot, incident.PROGRESS), null)
  assert.deepEqual(record.read(bot, file), historical)
})

test('an aged unconfirmed lift after an interrupted placement remains recorded without a cleanup dig', async t => {
  const { bot, ctx, ticker, blocks, historical, base } = newerPocket(t)
  const fileName = require('../src/shallow-shaft').FILE
  const place = bot.placeBlock
  bot.placeBlock = async (...args) => {
    await place(...args)
    return new Promise(() => {}) // server placed, process lost the acknowledgement
  }
  for (let i = 0; i < 8 && record.read(bot, fileName)?.pending?.op !== 'stage'; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  const armed = record.read(bot, fileName)
  assert.equal(armed.pending.op, 'stage')
  blocks.set(key(base), 'grass_block')
  const resumed = createTicker({ bot, brain: stubBrain })
  resumed.work()
  Object.assign(bot._tickerCtx, { castle: ctx.castle, adoptDone: true, autonomous: true })
  bot.dig = () => assert.fail('an aged lift without its exact placement witness was dug')
  await resumed.tick()
  assert.deepEqual(record.read(bot, fileName), armed)
  assert.deepEqual(record.read(bot, file), historical)
})

function agedRing(t, reason) {
  const f = fixture(t, cap.y - 2)
  const { bot, ctx, blocks, inventory, authorize } = f
  const base = bot.entity.position.floored(), side = base.offset(0, 1, 1)
  inventory.cobblestone = 1
  blocks.set(key(side), 'dirt')
  authorize()
  const raw = bot.blockAt.bind(bot)
  bot.blockAt = p => {
    const b = raw(p)
    const aged = key(p) === key(side) && b.name === 'grass_block'
    if (aged && reason === 'unknown') return null
    return { ...b, stateId: aged && reason === 'snowy' ? 8 : b.stateId,
      shapes: b.name === 'air' ? [] : [[0, 0, 0, 1, aged && reason === 'partial' ? 0.5 : 1, 1]],
      getProperties: () => ({ snowy: aged && reason === 'snowy', waterlogged: aged && reason === 'wet' }) }
  }
  ctx.step = 'castle'
  ctx.stepStatus = 'running'
  ctx.adoptDone = ctx.autonomous = true
  const j = shaft.plan(bot, ctx, base)
  assert.ok(j && j.ring.some(p => key(p) === key(side) && p.state === id.dirt))
  const job = { ...j, pending: { op: 'open', y: cap.y } }
  assert.ok(record.write(bot, file, job))
  blocks.set(key(side), 'grass_block')
  if (reason === 'backing lost') blocks.set(key(side.offset(0, -1, 0)), 'air')
  if (reason === 'cap changed') blocks.set(key(cap), 'dirt')
  if (reason === 'landing changed') blocks.set(key(new Vec3(job.landing.x, job.landing.y - 1, job.landing.z)), 'grass_block')
  if (reason === 'occupied') bot.players.visitor = { entity: { position: base.offset(0.5, 0, 0.5) } }
  return { ...f, base, side, job }
}

test('ordinary pending-open recovery leaves an aged observational side untouched through restoration', async t => {
  const { bot, ticker, blocks, pending, job, side } = agedRing(t)
  for (let i = 0; i < 32; i++) {
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    if (pending.length && !record.read(bot, file)) break
  }
  assert.deepEqual(bot.entity.position.floored(), new Vec3(job.exit.x, job.exit.y, job.exit.z))
  assert.equal(record.read(bot, file), null)
  assert.equal(blocks.get(key(side)), 'grass_block')
  assert.equal(blocks.get(key(cap)), 'cobblestone')
  assert.equal(pending.filter(([op,,name]) => op === 'dig' && name === 'grass_block').length, 0)
})

for (const reason of ['unknown', 'wet', 'partial', 'snowy', 'backing lost', 'cap changed', 'landing changed', 'occupied']) {
  test('aged ring retains pending shaft recovery when ' + reason, async t => {
    const { bot, ctx, base, job, pending } = agedRing(t, reason)
    await advance(bot, ctx, Date.now())
    await advance(bot, ctx, Date.now() + 30000)
    assert.deepEqual(pending, [])
    assert.deepEqual(record.read(bot, file).pending, job.pending)
    assert.deepEqual(bot.entity.position.floored(), base)
  })
}

test('opened ordinary shaft still cleans its exact top support when only a side aged', async t => {
  const { bot, ctx, blocks, side, job, pending } = agedRing(t)
  const { exit } = job
  bot.entity.position = new Vec3(exit.x + 0.5, exit.y, exit.z + 0.5)
  blocks.set(key(cap), 'dirt')
  assert.ok(record.write(bot, file, { ...job, opened: true, pending: null, supports: [cap.y] }))
  for (let i = 0; i < 10 && record.read(bot, file); i++) await advance(bot, ctx, Date.now() + i * 30000)
  assert.equal(record.read(bot, file), null)
  assert.equal(blocks.get(key(side)), 'grass_block')
  assert.deepEqual(pending, [['dig', cap.y, 'dirt'], ['place', cap.y, 'cobblestone']])
})

test('late ring change at the pending-open packet boundary prevents the guarded dig', async t => {
  const { bot, ctx, blocks, side, pending } = agedRing(t)
  let checked = false
  bot.dig = async (_b, _look, _face, safe, permit) => {
    blocks.set(key(side), 'air')
    assert.equal(safe(), false)
    assert.equal(permit.consume(), false)
    checked = true
    throw new Error('stale terrain')
  }
  for (let i = 0; i < 4; i++) await advance(bot, ctx, Date.now() + i * 30000)
  assert.equal(checked, true)
  assert.deepEqual(pending, [])
  assert.equal(blocks.get(key(cap)), 'cobblestone')
  assert.ok(record.read(bot, file))
})

test('qxql.127.18 + h0lo.31: an unopened shaft whose footing is unreachable releases the body to castle work within 20 s', async t => {
  const { bot, ctx, ticker, blocks, from, bytes } = untouchedExterior(t)
  blocks.set(key(from.offset(0, 3, 0)), 'stone') // covered exit: the journal holds on the same reason
  const before = bytes()
  const t0 = Date.now()
  assert.equal(shaft.reserved(bot, ctx), true)
  let released = null
  for (let dt = 0; dt <= 180000; dt += 1000) {
    ctx.wait = null // the ticker's waits.begin(): every owned cooldown tick re-declares
    if (shaft.tick(bot, ctx, t0 + dt, false) === null) { released = dt; break }
    assert.equal(ctx.wait?.reason, 'shaft-hold', `undeclared at ${dt}`)
  }
  assert.ok(released !== null && released >= 15000 && released <= 20000, `released at ${released}`)
  assert.equal(shaft.reserved(bot, ctx), false)
  assert.equal(shaft.priority(bot, ctx), false)
  Object.assign(ctx, { step: 'castle', stepStatus: 'running' })
  assert.equal((await ticker.tick()).decision.action, 'castle')
  assert.deepEqual(bytes(), before) // journal kept for a later restore
})

test('qxql.127.18: an opened cap held for two minutes releases, keeps its journal, and resumes after the park', async t => {
  const { bot, ctx, blocks, from, bytes } = lowerExterior(t)
  blocks.set(key(from.offset(0, 3, 0)), 'stone') // roofed: the opened queue holds on one reason
  const before = bytes()
  const t0 = Date.now()
  let released = null
  for (let dt = 0; dt <= 180000; dt += 31000) {
    if (shaft.tick(bot, ctx, t0 + dt, false) === null) { released = dt; break }
  }
  assert.ok(released !== null && released >= 120000, `released at ${released}`)
  assert.deepEqual(bytes(), before) // the open cap stays recorded: restore deferred, not dropped
  assert.equal(shaft.tick(bot, ctx, t0 + released + 31000, false), null)
  assert.equal(shaft.tick(bot, ctx, t0 + released + shaft.PARK_MS + 1000, false), true) // restore resumes
})

test('qxql.127.19: a parked shaft job does not block a new shelter signal; the parked restore still resumes', async t => {
  const { bot, ctx, blocks, from, inventory, job } = untouchedExterior(t)
  assert.ok(record.write(bot, file, job)) // the stalled job is the primary journal
  assert.ok(record.write(bot, recoveryFile, { v: 1, jobs: [] }))
  blocks.set(key(from.offset(0, 3, 0)), 'stone') // covered exit: holds, then parks
  const t0 = Date.now() - 400000 // park window ends before the real clock priority() reads
  let released = null
  for (let dt = 0; dt <= 180000; dt += 5000) {
    if (shaft.tick(bot, ctx, t0 + dt, false) === null) { released = dt; break }
  }
  assert.ok(released !== null)
  // nightfall: natural ground overhead below the castle site, so a new exit is wanted
  blocks.set(key(from.offset(0, -1, 0)), 'air')
  blocks.set(key(from.offset(0, -2, 0)), 'stone')
  blocks.set(key(from.offset(0, 1, 0)), 'dirt')
  bot.entity.position = from.offset(0.5, -1, 0.5)
  inventory.dirt = 18
  Object.assign(ctx, { step: 'castle', stepStatus: 'running' })
  assert.equal(shaft.priority(bot, ctx), true)
  blocks.set(key(from.offset(0, 3, 0)), 'air')
  assert.equal(shaft.tick(bot, ctx, t0 + released + shaft.PARK_MS + 1000, false), true) // parked restore resumes
})

test('flooded field exit crosses dry farmland and restores the borrowed cap after restart', async t => {
  const { bot, ctx, blocks, inventory, pending } = fixture(t, 57)
  ctx.castle.phase = 'complete'
  ctx.step = 'foodRecovery'
  ctx.stepStatus = 'running'
  ctx.lastPathStatus = 'noPath'
  bot.entity.position = new Vec3(9.5, 56.9375, 0.5)
  inventory.cobblestone = 3
  for (let y = 57; y <= 62; y++) blocks.set(key(new Vec3(9, y, 0)), 'air')
  blocks.set('9,56,0', 'farmland')
  blocks.set('9,59,0', 'farmland')
  blocks.set('9,60,0', 'wheat')
  blocks.set('8,56,0', 'water')
  blocks.set('10,70,0', 'oak_leaves')
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    return { ...b, stateId: b.stateId ?? 100 }
  }
  const original = new Map(blocks)
  const start = Date.now()
  let current = ctx
  let restarted = false
  for (let i = 0; i < 80; i++) {
    await advance(bot, current, start + i * 250)
    const j = record.read(bot, file)
    if (j?.opened && !restarted) {
      restarted = true
      const next = createTicker({ bot, brain: stubBrain })
      next.work()
      current = bot._tickerCtx
      current.castle = ctx.castle
    }
    if (restarted && !j) break
  }
  assert.ok(restarted, JSON.stringify({ pending, pos: bot.entity.position, job: record.read(bot, file) }))
  assert.equal(record.read(bot, file), null)
  assert.equal(bot.entity.position.y, 64)
  assert.deepEqual(blocks, original)
})
