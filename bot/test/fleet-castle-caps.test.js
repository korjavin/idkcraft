'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const Vec3 = require('vec3')
const { setup, names, owner, key } = require('./fixtures/fleet-castle')
const fleet = require('../src/fleet-castle')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')
const permit = require('../src/fleet-cap-permit')

const settle = () => new Promise(resolve => setImmediate(resolve))

function site(t) {
  const { client, blocks, dir } = setup(t)
  const members = names.slice(0, 2).map(client)
  const props = new Map(), unknown = new Set()
  const registry = require('minecraft-data')('26.1.2')
  const dispatches = [], cleared = []
  for (const c of members) {
    c.bot.players[owner].entity.yaw = Math.PI
    c.say('build castle 80')
    c.bot.supportsGuardedDig = true
    c.bot.entity.onGround = true
    const read = c.bot.blockAt.bind(c.bot)
    c.bot.blockAt = p => {
      if (unknown.has(key(p))) return null
      const b = read(p)
      b.stateId = registry.blocksByName[b.name].defaultState - (props.get(key(p))?.snowy ? 1 : 0)
      if (b.name === 'short_grass') b.boundingBox = 'empty'
      if (b.name === 'bedrock') b.diggable = false
      b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
      b.getProperties = () => props.get(key(p)) || (b.name === 'grass_block' ? { snowy: false } : {})
      return b
    }
    const shovel = { name: 'diamond_shovel', count: 1 }
    c.bot.inventory.items = () => [shovel, c.item]
    c.bot.heldItem = shovel
    c.tick = async () => { c.activate(); await c.ticker.tick(); await settle() }
    c.bot.dig = async (b, look, face, valid, guarded) => {
      // Owner 2026-12-10 (qxql.127.20): required yard soil outside the scope is a
      // plain clearance dig; it never spends a cap receipt.
      if (!guarded) {
        assert.notEqual(key(b.position), key(cap), 'the scoped cap only by a guarded dig')
        if (valid && !valid()) return
        cleared.push(key(b.position))
        blocks.set(key(b.position), 'air')
        return
      }
      if (!valid() || !guarded.consume()) return
      dispatches.push([c.bot.username, key(b.position)])
      blocks.set(key(b.position), 'air')
    }
  }
  const st = members[0].ctx.castle
  const p = (dx, dy, dz) => new Vec3(st.site.x + dx, st.site.y + dy, st.site.z + dz)
  const cap = p(5, 0, 5), other = p(5, 0, 7)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  assert.equal(at.get(key(cap.offset(0, -1, 0))).kind, 'dig')
  blocks.set(key(cap), 'grass_block')
  blocks.set(key(other), 'grass_block')
  const base = fleet.filename(members[0].bot, fleet.ticketOf(st))
  const binding = Object.fromEntries(['world', 'dimension', 'fleetProject', 'fleetId', 'site', 'rot', 'blueprintVersion'].map(k => [k, st[k]]))
  const doc = { ...binding, caps: [{ x: cap.x, y: cap.y, z: cap.z, name: 'grass_block', properties: { snowy: false } }] }
  function scope(permitDoc = doc) {
    const bytes = JSON.stringify(permitDoc)
    fs.writeFileSync(base + '.caps-scope.json', JSON.stringify({ ...binding, columns: [[cap.x, cap.z]], permitSha256: createHash('sha256').update(bytes).digest('hex') }))
    return bytes
  }
  function enable() { fs.writeFileSync(base + '.caps-permit.json', scope()) }
  for (const [i, c] of members.entries()) c.bot.entity.position = cap.offset(i ? -0.5 : 1.5, 0, 0.5)
  return { client, members, blocks, props, unknown, cap, other, st, base, scope, enable, doc, dir, dispatches, cleared }
}

test('two fleet members spend one exact soil cap; the excluded cap and moat below survive restart and revocation', async t => {
  const f = site(t)
  const [a, b] = f.members
  await a.tick()
  assert.ok(!f.dispatches.length)
  f.scope()
  await a.tick()
  assert.ok(!f.dispatches.length, 'scope must be safe before grant installation')
  f.enable()
  const pause = Promise.withResolvers()
  a.bot.equip = () => pause.promise
  await a.tick()
  assert.equal(a.ctx.digInFlight, true)
  await b.tick()
  pause.resolve()
  await settle()
  assert.deepEqual(f.dispatches, [[b.bot.username, key(f.cap)]])
  assert.equal(a.bot.blockAt(f.cap).name, 'air')
  // qxql.127.20 owner rule: required yard soil outside the scope is cleared, no receipt.
  assert.ok(f.cleared.includes(key(f.other)))
  const restart = f.client(b.bot.username)
  restart.restore()
  assert.equal(restart.ctx.castle.fleetId, f.st.fleetId)
  const lower = f.cap.offset(0, -1, 0)
  assert.equal(a.bot.blockAt(lower).name, 'dirt')
  f.blocks.set(key(f.cap), 'grass_block') // indistinguishable replacement at the spent location
  const cut = { ...f.cap, prep: 'cut' }
  assert.match(permit.inspect(permit.read(restart.bot, restart.ctx.castle), cut, a.bot.blockAt(f.cap)).reason, /already dispatched/)
  fs.unlinkSync(f.base + '.caps-permit.json')
  assert.match(permit.inspect(permit.read(a.bot, f.st), cut, a.bot.blockAt(f.cap)).reason, /revoked/)
  f.enable()
  assert.match(permit.inspect(permit.read(a.bot, f.st), { ...lower, prep: 'cut' }, a.bot.blockAt(lower)).reason, /outside approved/)
  a.activate()
  const planCell = blueprint.absPlan(f.st.site, f.st.rot, f.st.blueprintVersion).at.get(key(lower))
  castle.digCell(a.bot, a.ctx, a.ctx.castle, planCell, Date.now())
  await settle()
  assert.ok(Object.values(a.ctx.castle.blocked).some(entry => entry.why === 'outside approved soil cap'))
  for (const c of f.members) await c.tick()
  assert.equal(f.dispatches.length, 1)
  assert.ok(f.members.every(c => c.ctx.castle.phase === 'prep'))
})

test('guarded cap validation is repeatable and rejects changed state, occupied terrain, estates, retirement and a switched grant', async t => {
  const f = site(t)
  const [a, b] = f.members
  f.enable()
  const observed = []
  a.bot.dig = async (block, look, face, valid, guarded) => {
    const check = () => observed.push(valid())
    check()
    f.props.set(key(f.cap), { snowy: true }); check(); f.props.delete(key(f.cap))
    f.unknown.add(key(f.cap)); check(); f.unknown.clear()
    a.bot.players.Visitor = { entity: { position: f.cap.offset(0.5, 1, 0.5) } }; check(); delete a.bot.players.Visitor
    a.bot.entities = { pig: { type: 'mob', name: 'pig', position: f.cap } }; check(); a.bot.entities = {}
    f.blocks.set(key(f.cap.offset(0, 1, 0)), 'sand'); check(); f.blocks.delete(key(f.cap.offset(0, 1, 0)))
    a.ctx.home = { site: f.cap }; check(); a.ctx.home = null
    b.activate(); b.ctx.home = { site: f.cap, built: true }; b.ticker.saveMemory(); a.activate(); check()
    fs.unlinkSync(f.dir + '/' + b.bot.username + '.json')
    const original = fs.readFileSync(f.base + '.caps-permit.json')
    fs.writeFileSync(f.base + '.caps-permit.json', JSON.stringify({ ...f.doc, rot: 1 })); check()
    fs.writeFileSync(f.base + '.caps-permit.json', original)
    check()
    fleet.retire(a.bot, fleet.ticketOf(f.st)); check()
    assert.equal(guarded.consume(), false)
  }
  await a.tick()
  assert.deepEqual(observed, [true, false, false, false, false, false, false, false, false, true, false])
  assert.deepEqual(f.dispatches, [])
  assert.equal(a.bot.blockAt(f.cap).name, 'grass_block')
})

test('a revoked grant governs its columns while ordinary cuts elsewhere keep their existing rules', async t => {
  const f = site(t)
  const [a] = f.members
  f.enable()
  const cut = p => ({ x: p.x, y: p.y, z: p.z, prep: 'cut', kind: 'air' })
  a.bot.supportsGuardedDig = false
  await a.tick()
  assert.equal(f.dispatches.length, 0)
  assert.equal(a.bot.blockAt(f.cap).name, 'grass_block')
  a.bot.supportsGuardedDig = true
  const policy = permit.read(a.bot, f.st)
  const receipt = permit.inspect(policy, cut(f.cap), a.bot.blockAt(f.cap)).receipt
  assert.ok(permit.consume(receipt))
  assert.equal(permit.consume(receipt), false)
  fs.unlinkSync(f.base + '.caps-permit.json')
  const revoked = permit.read(a.bot, f.st)
  assert.match(permit.inspect(revoked, cut(f.cap), a.bot.blockAt(f.cap)).reason, /revoked/)
  assert.equal(permit.inspect(revoked, cut(f.other), a.bot.blockAt(f.other)), null)
  fs.writeFileSync(f.base + '.caps-scope.json', '{')
  assert.match(permit.inspect(permit.read(a.bot, f.st), cut(f.other), a.bot.blockAt(f.other)).reason, /unreadable/)
  assert.ok(!f.dispatches.some(([, k]) => k === key(f.other)), 'outside the scope never spends a cap')
})

function separatedCap(t) {
  const f = site(t)
  const [a] = f.members
  f.enable()
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) f.blocks.set(key(f.cap.offset(x, -1, z)), 'water')
  a.bot.entity.position = f.cap.offset(5.5, 0, 0.5)
  return { ...f, a }
}

test('a cap with no dry adjacent stand uses pinned no-edit waypoints and spends only its own receipt', async t => {
  const f = separatedCap(t)
  const { a } = f
  const before = new Map(f.blocks)
  const binding = fs.readFileSync(f.base + '.caps-scope.json')
  const grant = fs.readFileSync(f.base + '.caps-permit.json')
  const unrelated = f.base + '.caps-used-' + key(f.other)
  fs.writeFileSync(unrelated, 'prior receipt')
  let walked = 0
  for (let i = 0; i < 10 && !f.dispatches.length; i++) {
    await a.tick()
    const walk = a.ctx.fleetCastleWalk
    if (!walk?.cap) continue
    assert.ok(walk.cap.path)
    assert.equal(walk.cap.cell.x, f.cap.x)
    assert.equal(walk.cap.cell.z, f.cap.z)
    assert.strictEqual(a.bot.pathfinder.goal, walk.goal)
    assert.deepEqual(f.blocks, before)
    const pos = a.bot.entity.position.floored()
    assert.equal(Math.abs(walk.goal.x - pos.x) + Math.abs(walk.goal.z - pos.z), 1)
    assert.ok(Math.abs(walk.goal.y - pos.y) <= 1)
    a.bot.entity.position = new Vec3(walk.goal.x + 0.5, walk.goal.y, walk.goal.z + 0.5)
    walked++
  }
  assert.ok(walked >= 1)
  assert.deepEqual(f.dispatches, [[a.bot.username, key(f.cap)]])
  before.set(key(f.cap), 'air')
  assert.deepEqual(f.blocks, before)
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'prior receipt')
  assert.deepEqual(fs.readFileSync(f.base + '.caps-scope.json'), binding)
  assert.deepEqual(fs.readFileSync(f.base + '.caps-permit.json'), grant)
  assert.equal(a.ctx.fleetCastleWalk, null)
})

test('a new obstruction or a stop cancels a pinned cap approach before spending authority', async t => {
  for (const preempt of ['obstruction', 'stop']) {
    await t.test(preempt, async t => {
      const { a, ...f } = separatedCap(t)
      await a.tick()
      const walk = a.ctx.fleetCastleWalk
      assert.ok(walk?.cap?.path)
      if (preempt === 'stop') a.say('stop')
      else f.unknown.add(key(new Vec3(walk.goal.x, walk.goal.y + 1, walk.goal.z)))
      await a.tick()
      assert.notEqual(a.bot.pathfinder.goal, walk.goal)
      assert.equal(a.ctx.fleetCastleWalk?.cap, undefined)
      assert.deepEqual(f.dispatches, [])
      assert.equal(a.bot.blockAt(f.cap).name, 'grass_block')
      assert.equal(fs.existsSync(f.base + '.caps-used-' + key(f.cap)), false)
    })
  }
})

test('one verified lower cell past a downhill waypoint can complete the pinned approach', async t => {
  const { a, ...f } = separatedCap(t)
  f.blocks.set(key(f.cap.offset(5, 0, 0)), 'bedrock') // an undiggable stand: required soil would be cleared (qxql.127.20)
  a.bot.entity.position = a.bot.entity.position.offset(0, 1, 0)
  await a.tick()
  const { goal, cap } = a.ctx.fleetCastleWalk
  assert.ok(cap.path)
  assert.equal(goal.y, f.cap.y)
  const lower = cap.path[2]
  assert.equal(lower.x, goal.x - 1)
  assert.equal(lower.y, goal.y)
  assert.equal(lower.z, goal.z)
  a.bot.entity.position = lower.offset(0.5, 0, 0.5)
  await a.tick()
  assert.deepEqual(f.dispatches, [[a.bot.username, key(f.cap)]])
  assert.equal(a.ctx.fleetCastleWalk, null)
})

test('collision-empty short grass can only be the source of a downhill rejoin', async t => {
  const { a, ...f } = separatedCap(t)
  const origin = f.cap.offset(5, 0, 1), grass = f.cap.offset(3, 0, 1)
  f.blocks.set(key(origin), 'bedrock') // undiggable, see above
  f.blocks.set(key(grass), 'short_grass')
  a.bot.entity.position = origin.offset(0.5, 1, 0.5)
  await a.tick()
  const first = a.ctx.fleetCastleWalk
  assert.ok(first.cap.path)
  assert.equal(first.goal.x, grass.x + 1)
  assert.equal(first.goal.y, grass.y)
  assert.equal(first.goal.z, grass.z)
  a.bot.entity.position = grass.offset(0.5, 0, 0.5)
  await a.tick()
  const recovery = a.ctx.fleetCastleWalk
  assert.deepEqual(f.dispatches, [])
  assert.strictEqual(recovery.cap.path, first.cap.path)
  assert.ok(recovery.rejoin.equals(grass))
  assert.notStrictEqual(recovery.goal, first.goal)
  assert.deepEqual(recovery.goal, first.goal)
  assert.equal(a.bot.blockAt(grass).name, 'short_grass')
})

test('h0lo.93: a restored complete castle reports N/N, not unknown', async t => {
  const st = { ...site(t).st, phase: 'complete' }
  const p = blueprint.completeProgress(st)
  assert.ok(p.total > 0 && p.done === p.total)
  assert.equal(blueprint.completeProgress({ ...st, phase: 'prep' }), null)
})

test('h0lo.93: a silent digCell return logs its reason once per window', async t => {
  const f = site(t)
  const a = f.members[0]
  a.activate()
  f.unknown.add(key(f.other))
  const cell = { x: f.other.x, y: f.other.y, z: f.other.z, idx: 1, kind: 'dig', prep: 'cut' }
  const lines = []
  const log = console.log
  console.log = (...m) => { lines.push(m.join(' ')) }
  try {
    castle.digCell(a.bot, a.ctx, a.ctx.castle, cell, Date.now())
    castle.digCell(a.bot, a.ctx, a.ctx.castle, cell, Date.now())
  } finally { console.log = log }
  assert.equal(lines.filter(l => /castle dig skipped .*reason=unreadable/.test(l)).length, 1, lines.join('\n'))
})
