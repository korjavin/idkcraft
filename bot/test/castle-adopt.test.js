'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const blueprint = require('../src/castle')
const { matchCastle, locateCastle } = require('../src/castle-adopt')

function fixture(rot = 0, pct = 0, version) {
  const site = { x: 0, y: 64, z: 0 }
  const blueprintVersion = version || blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, pct)
  const st = { site, rot, blueprintVersion }
  const { cells } = blueprint.absPlan(site, rot, blueprintVersion)
  const names = { stone: 'cobblestone', stairs: 'oak_stairs', frame: 'oak_log', planks: 'oak_planks' }
  const key = c => `${c.x},${c.y},${c.z}`
  const blocks = new Map()
  for (const c of cells) {
    if (!names[c.kind]) continue
    blocks.set(key(c), { name: names[c.kind], getProperties: () => ({ facing: blueprint.faceName(c.face), half: 'bottom' }) })
  }
  const bot = { blockAt: pos => blocks.get(key(pos)) || { name: 'air' } }
  return { bot, st, cells, blocks, key }
}

test('rotated and scaled structures match without furnishings or yard', () => {
  for (const pct of [0, 25, 50, 100]) for (let rot = 0; rot < 4; rot++) {
    const { bot, st, blocks } = fixture(rot, pct)
    assert.deepEqual(matchCastle(bot, st), { ok: true, reason: 'ok', matched: blocks.size, total: blocks.size })
  }
})

test('accept at most five percent missing, counting incorrect stairs as damage', () => {
  const { bot, st, blocks, cells, key } = fixture()
  const holes = Math.floor(blocks.size / 20)
  const stairs = cells.find(c => c.kind === 'stairs')
  blocks.get(key(stairs)).getProperties = () => ({ facing: blueprint.faceName(stairs.face), half: 'top' })
  const planks = cells.filter(c => c.kind === 'planks')
  for (const c of planks.slice(0, holes - 1)) blocks.delete(key(c))
  const result = matchCastle(bot, st)
  assert.ok(result.ok)
  assert.equal(result.total - result.matched, holes)
  blocks.delete(key(planks[holes - 1]))
  assert.equal(matchCastle(bot, st).reason, 'mismatch')
})

test('tolerate one damaged landmark but reject multiple missing columns', () => {
  for (const [x, z] of [[14, 7], [23, 19]]) {
    const { bot, st, blocks, cells, key } = fixture()
    for (const c of cells) if (c.x === x && c.z === z) blocks.delete(key(c))
    assert.ok(matchCastle(bot, st).ok)
    for (const c of cells) if (c.x === 7 && c.z === 7) blocks.delete(key(c))
    assert.equal(matchCastle(bot, st).reason, 'landmarks')
  }
})

test('reject empty ground, generic wall, shifted or incompatible plan', () => {
  const { bot, st } = fixture()
  assert.equal(matchCastle({ blockAt: () => ({ name: 'air' }) }, st).ok, false)
  assert.equal(matchCastle({ blockAt: p => ({ name: p.z === 7 ? 'stone' : 'air' }) }, st).ok, false)
  for (const change of [{ rot: 1 }, { site: { ...st.site, x: 1 } },
    { blueprintVersion: blueprint.scaledVersion(st.blueprintVersion, 50) }]) {
    assert.equal(matchCastle(bot, { ...st, ...change }).ok, false)
  }
  assert.equal(matchCastle(bot, { ...st, blueprintVersion: 1 }).reason, 'unsupported')
})

test('unknown interior chunk invalidates a match despite loaded corners', () => {
  const { bot, st } = fixture(0, 100)
  const world = { blockAt: p => (p.x >> 4) === 1 && (p.z >> 4) === 1 ? null : bot.blockAt(p) }
  assert.equal(matchCastle(world, st).reason, 'unloaded')
})

function nearby(rot, pct, missing) {
  const { bot, st, cells, blocks, key } = fixture(rot, pct)
  const anchors = cells.filter(c => ['door', 'chest'].includes(c.kind) && c.kind !== missing)
  for (const c of anchors) blocks.set(key(c), { name: c.kind === 'door' ? 'oak_door' : 'chest' })
  bot.findBlocks = ({ matching, point, maxDistance }) => anchors.filter(c =>
    matching(bot.blockAt(c)) && Math.hypot(c.x - point.x, c.y - point.y, c.z - point.z) <= maxDistance)
  return { bot, st, blocks, key, cells }
}

test('locate from inside or outside without precise heading or a correct size hint', () => {
  for (const pct of [0, 25, 50, 75, 100]) for (let rot = 0; rot < 4; rot++) {
    const { bot, st } = nearby(rot, pct)
    const result = locateCastle(bot, { x: 16.9, y: 68, z: 15 }, pct === 0 ? 50 : 0)
    assert.ok(result.ok)
    assert.equal(result.rot, rot)
    assert.deepEqual(result.site, st.site)
    assert.equal(result.pct, pct)
    assert.equal(result.matched, result.total)
  }
})

test('find a triple-size castle from its door with or without a growth hint', () => {
  const { bot, st, cells } = nearby(1, 200)
  const door = cells.find(c => c.kind === 'door')
  for (const hint of [undefined, 200]) {
    const found = locateCastle(bot, door, hint)
    assert.ok(found.ok)
    assert.equal(found.blueprintVersion, st.blueprintVersion)
    assert.deepEqual(found.site, st.site)
  }
})

test('door or chest alone suffices, unrelated anchor and unknown interior never verify', () => {
  for (const missing of ['door', 'chest']) {
    const { bot, st, blocks, cells, key } = nearby(2, 100, missing)
    const point = { x: 28, y: 70, z: 30 }
    const result = locateCastle(bot, point)
    assert.deepEqual(result.site, st.site)
    assert.equal(result.pct, 100)
    blocks.set(key(cells.find(c => c.kind === 'planks')), {})
    assert.equal(locateCastle(bot, point).reason, 'unloaded')
    for (const c of cells) if (c.kind === 'stone') blocks.delete(key(c))
    assert.equal(locateCastle(bot, point).ok, false)
  }
})

test('prefer nearer of two castles even if the far door comes first, ignore upper door halves', () => {
  const { bot, st, cells, blocks, key } = nearby(0, 0)
  const door = cells.find(c => c.kind === 'door')
  const upper = { ...door, y: door.y + 1 }
  blocks.set(key(upper), { name: 'oak_door' })
  const east = p => ({ x: p.x + 32, y: p.y, z: p.z })
  for (const c of [...cells, upper]) if (blocks.has(key(c))) blocks.set(key(east(c)), blocks.get(key(c)))
  bot.registry = { blocksByName: { oak_door: { name: 'oak_door', id: 17 } } }
  bot.findBlocks = ({ matching }) => {
    assert.deepEqual(matching, [17])
    return [upper, door, east(upper), east(door)]
  }
  assert.deepEqual(locateCastle(bot, east(door)).site, east(st.site))
  assert.deepEqual(locateCastle(bot, door).site, st.site)
})

test('a nearer castle with a missing chest wins over a better furnished neighbour', () => {
  const { bot, st, cells, blocks, key } = nearby(0, 0)
  const east = p => ({ x: p.x + 32, y: p.y, z: p.z })
  for (const c of cells) if (blocks.has(key(c))) blocks.set(key(east(c)), blocks.get(key(c)))
  const door = cells.find(c => c.kind === 'door')
  const chest = cells.find(c => c.kind === 'chest')
  blocks.delete(key(chest))
  bot.findBlocks = () => [door, east(door), east(chest)]
  assert.deepEqual(locateCastle(bot, door).site, st.site)
  blocks.delete(key(cells.find(c => c.kind === 'planks')))
  assert.deepEqual(locateCastle(bot, door).site, st.site)
})

test('private adoption verifies the nearby completed peer when all search anchors are gone', t => {
  const { setup, names, owner } = require('./fixtures/fleet-castle')
  const fleet = require('../src/fleet-castle')
  const { client } = setup(t)
  const a = client(names[0])
  const { bot, st, cells, blocks, key } = fixture(2)
  const { site, rot } = st
  for (const cell of cells.filter(c => c.kind === 'planks').slice(0, 46)) blocks.delete(key(cell))
  a.bot.blockAt = bot.blockAt
  a.bot.findBlocks = () => []
  const peer = { site, rot, blueprintVersion: blueprint.BLUEPRINT_VERSION, phase: 'complete' }
  const adopt = () => a.say(names[0] + ': castle adopt')
  adopt()
  assert.ok(!a.ctx.castle)
  const memory = require('../src/memory')
  const legacy = client('Legacy')
  assert.ok(memory.save(legacy.bot, { castle: peer }, process.env.BOT_MEMORY_FILE))
  a.activate()
  memory.refreshKnownCastles(a.bot, a.ctx, Date.now(), { ...process.env, BOT_CASTLE_PEER: 'Legacy' })
  assert.deepEqual(a.ctx.peerCastle?.site, site)
  a.say('castle adopt')
  assert.ok(!a.ctx.castle, 'broadcast does not publish a private peer')
  const speaker = a.bot.players[owner].entity
  const near = speaker.position
  speaker.position = near.offset(200, 0, 0)
  adopt()
  assert.ok(!a.ctx.castle, 'distant record')
  speaker.position = near
  const read = a.bot.blockAt
  for (const block of [null, { name: 'air' }]) {
    a.bot.blockAt = () => block
    adopt()
    assert.ok(!a.ctx.castle, 'unloaded or missing structure')
  }
  a.bot.blockAt = read
  adopt()
  assert.deepEqual(a.ctx.castle?.site, site)
  assert.equal(a.ctx.castle.rot, rot)
  assert.ok(a.ctx.castle.parked && !a.ctx.castle.fleetId)
  assert.equal(a.ctx.peerCastle.parked, false)
  assert.equal(fleet.read(a.bot, fleet.begin(a.bot)), null)
})

test('projecting portal preserves the four tower landmarks of a Gothic keep', () => {
  const { bot, st } = fixture(1, 200, 200006)
  assert.ok(matchCastle(bot, st).ok)
  assert.ok(!matchCastle(bot, { ...st, blueprintVersion: 200005 }).ok)
})
