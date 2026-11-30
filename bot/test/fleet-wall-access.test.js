'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const data = require('minecraft-data')('26.1.2')
const { setup, names, owner, key } = require('./fixtures/fleet-castle')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')
const rec = require('../src/fleet-access-record')
const util = require('../src/behaviours/util')

const settle = () => new Promise(resolve => setImmediate(resolve))

function wall(t, groundStart = false) {
  const { client, blocks } = setup(t)
  let current = client(names[0])
  current.bot.players[owner].entity.yaw = Math.PI
  current.say('build castle 80')
  const st = current.ctx.castle
  const p = (dx, dy, dz) => new Vec3(st.site.x + dx, st.site.y + dy, st.site.z + dz)
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const target = p(35, 7, 35)
  const allowed = at.get(key(target))
  assert.equal(allowed.kind, 'stone')
  for (const c of cells) if (c.kind === 'stone' && c.idx !== allowed.idx) st.blocked[`${st.blueprintVersion}:${c.idx}`] = { why: 'fixture', until: Date.now() + 600000 }
  // An upright wall seven blocks above walking grade. The single outside
  // floor block leads to a five-step air-only run along its finished face.
  for (let x = groundStart ? 31 : 32; x <= 38; x++) for (let y = 0; y <= 6; y++) {
    const pos = p(x, y, 35)
    if (at.get(key(pos))?.kind !== 'stone') continue
    blocks.set(key(pos), 'cobblestone')
  }
  if (!groundStart) blocks.set(key(p(31, 0, 36)), 'dirt')
  blocks.set(key(p(27, 0, 5)), 'grass_block')
  const edits = []
  function attach(c) {
    const { bot } = c
    bot.inventory.items = () => [c.item, { name: 'diamond_sword', count: 1 }, { name: 'diamond_pickaxe', count: 1 }, { name: 'bread', count: 32 }]
    bot.supportsGuardedDig = true
    bot.registry = data
    bot.entity.type = 'player'
    bot.entity.username = bot.username
    bot.entity.position = (groundStart ? p(30, 0, 36) : p(31, 1, 36)).offset(0.5, 0, 0.5)
    bot.players[owner].entity.position = p(0, 0, -6)
    bot.players[owner].entity.username = owner
    bot.players[owner].entity.type = 'player'
    const read = bot.blockAt.bind(bot)
    bot.blockAt = pos => { const b = read(pos); b.stateId = data.blocksByName[b.name].defaultState; return b }
    bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
    bot.pathfinder.setGoal = function (goal) { this.goal = goal }
    bot.equip = async item => { bot.heldItem = item }
    bot.placeBlock = async (ref, face, { canPlace }) => {
      assert.equal(canPlace(), true)
      const pos = ref.position.plus(face)
      assert.equal(bot.blockAt(pos).name, 'air')
      edits.push([face.y === 0 ? 'step' : 'structure', key(pos)])
      blocks.set(key(pos), bot.heldItem.name)
      bot.heldItem.count--
    }
    bot.dig = async (b, look, face, valid, guard) => {
      assert.equal(guard.expectedStateId, b.stateId)
      assert.equal(valid(), true)
      assert.equal(guard.consume(), true)
      edits.push(['restore', key(b.position)])
      blocks.set(key(b.position), 'air')
    }
    // The fixture replaces the transport installed by createTicker.
    delete bot._digGuardInstalled
    util.installDigGuard(bot, c.ctx)
  }
  attach(current)
  async function tick() {
    current.activate()
    const { bot, ctx } = current
    await current.ticker.tick()
    await settle()
    const w = ctx.fleetCastleWalk
    if (!bot.holdPosition && w?.goal === bot.pathfinder.goal && w?.goal) {
      assert.equal(bot.pathfinder.movements.canDig, false)
      assert.equal(bot.pathfinder.movements.strictNoBreak, true)
      bot.entity.position = new Vec3(w.goal.x + 0.5, w.goal.y, w.goal.z + 0.5)
    }
  }
  function restart() {
    current.ticker.saveMemory()
    const prior = current, saved = prior.bot.entity.position
    current = client(names[0]); current.restore(); attach(current); current.say('go work')
    current.ctx.castle.blocked = prior.ctx.castle.blocked
    current.bot.entity.position = saved
  }
  return { p, target, tick, restart, edits, blocks, client, member: () => current, job: () => rec.read(current.bot, current.ctx.castle) }
}

test('wall owner builds a visible stair, places structural stone, and cleans it after restart and peer descent', async t => {
  const f = wall(t)
  for (let i = 0; i < 80 && !f.edits.some(([a]) => a === 'structure'); i++) await f.tick()
  const temporary = f.edits.filter(([a]) => a === 'step').map(v => v[1])
  assert.ok(temporary.length > 0 && temporary.length <= rec.MAX_STEPS, JSON.stringify(f.edits))
  assert.deepEqual(f.edits.filter(([a]) => a === 'structure'), [['structure', key(f.target)]])
  const stair = rec.geometry(f.job())
  f.restart()
  const c = f.member()
  c.bot.players.visitor = { entity: { type: 'player', username: 'visitor', position: stair.landing.offset(0.5, 0, 0.5) } }
  for (let i = 0; i < 8; i++) await f.tick()
  assert.equal(f.edits.filter(([a]) => a === 'restore').length, 0)
  const low = stair.steps[0].pos
  await assert.rejects(c.bot.dig(c.bot.blockAt(low)), /protected/)
  delete c.bot.players.visitor
  // The actual V2 adapter also sets mobType on drops.
  c.bot.entities = { drop: { type: 'other', name: 'item', mobType: 'Item', position: stair.landing } }
  for (let i = 0; i < 60 && f.job().mode !== 'finished'; i++) await f.tick()
  assert.equal(f.job().mode, 'finished')
  assert.deepEqual(f.edits.filter(([a]) => a === 'restore').map(v => v[1]), temporary.reverse())
  assert.equal(c.bot.blockAt(f.target).name, 'cobblestone')
  for (const step of stair.steps) assert.equal(c.bot.blockAt(step.pos).name, 'air')
  assert.equal(c.bot.blockAt(f.p(27, 0, 5)).name, 'grass_block')
})

test('stairs reserve structural stock and require a grounded actor through dispatch', async t => {
  const f = wall(t), c = f.member()
  c.item.count = castle.reserveOf('stone') + 5
  assert.equal(castle.menuFact(c.bot, c.ctx), 'stone-none')
  assert.equal(require('../src/behaviours/castlefetch').demand(c.bot, c.ctx).short, 1)
  assert.equal(f.job(), null)
  c.item.count++
  c.bot.entity.onGround = false
  for (let i = 0; i < 4; i++) await f.tick()
  assert.ok(f.job().stages.every(s => s === 'air'))
  c.bot.entity.onGround = true
  const equip = c.bot.equip
  let interrupted = false
  c.bot.equip = async (item, slot) => {
    await equip(item, slot)
    c.say('stop')
    interrupted = true
  }
  for (let i = 0; i < 4 && !interrupted; i++) await f.tick()
  assert.equal(interrupted, true)
  assert.deepEqual(f.edits, [])
  assert.ok(f.job().stages.every(s => s === 'air'))
})

test('an uncertain side placement survives restart without being claimed or dug', async t => {
  const f = wall(t), c = f.member()
  for (let i = 0; i < 20 && !f.edits.length; i++) await f.tick()
  assert.equal(f.edits.length, 1)
  const ambiguous = rec.geometry(f.job()).steps[1].pos
  c.bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.equal(canPlace(), true)
    assert.equal(key(ref.position.plus(face)), key(ambiguous))
    f.blocks.set(key(ambiguous), 'cobblestone')
    throw new Error('transport disconnected before confirmation')
  }
  for (let i = 0; i < 12 && !f.job().stages.includes('placing'); i++) await f.tick()
  assert.ok(f.job().stages.includes('placing'))
  f.restart()
  for (let i = 0; i < 40 && f.job().mode !== 'finished'; i++) await f.tick()
  assert.deepEqual(f.job().stages.slice(0, 2), ['restored', 'conflict'])
  assert.deepEqual(f.edits.map(e => e[0]), ['step', 'restore'])
  assert.equal(f.blocks.get(key(ambiguous)), 'cobblestone')
  assert.ok(rec.reservations(f.job()).has(key(ambiguous)))
})

test('a finished route permits exactly one successor, including a different member', async t => {
  const f = wall(t), c = f.member()
  for (let i = 0; i < 75 && f.job()?.mode !== 'finished'; i++) await f.tick()
  const prior = f.job()
  assert.equal(prior.mode, 'finished')
  const peer = f.client(names[1])
  const proposed = { start: prior.start, along: prior.along, face: prior.face, target: prior.target,
    kit: prior.kit, stages: prior.stages.map(() => 'air') }
  const next = rec.publish(peer.bot, c.ctx.castle, proposed, prior)
  assert.equal(next?.owner, names[1])
  c.activate()
  assert.equal(rec.publish(c.bot, c.ctx.castle, proposed, prior), null)
  assert.equal(f.job().id, next.id)
})

test('mixed quarry variants fund one stair without spending shelter dirt', async t => {
  const f = wall(t), c = f.member()
  c.item.count = 2
  const items = c.bot.inventory.items()
  const dirt = { name: 'dirt', count: castle.SHELTER_RESERVE }
  const basalt = { name: 'smooth_basalt', count: 2 }
  items.push(dirt, basalt, { name: 'tuff', count: 2 }, { name: 'deepslate', count: 24 })
  c.bot.inventory.items = () => items.filter(it => it.count > 0)
  await f.tick()
  const job = f.job()
  assert.ok(job && job.kit.length === 5)
  assert.deepEqual(job.kit.map(s => s.material), ['cobblestone', 'cobblestone', 'smooth_basalt', 'smooth_basalt', 'tuff'])
  for (let i = 0; i < 80 && f.job().mode !== 'finished'; i++) await f.tick()
  assert.deepEqual(f.job().stages, Array(5).fill('restored'))
  assert.equal(dirt.count, castle.SHELTER_RESERVE)
})

test('deepslate kit records its actual horizontal side-click axis', async t => {
  const f = wall(t), c = f.member()
  c.item.name = 'deepslate'
  c.bot.entity.onGround = false
  await f.tick()
  const job = f.job()
  const Block = require(require.resolve('prismarine-block', { paths: [require.resolve('mineflayer')] }))(data)
  assert.ok(job.kit.every(k => k.material === 'deepslate' && Block.fromStateId(k.state).getProperties().axis === (job.face.x ? 'x' : 'z')))
})

test('an unreachable next step releases the goal, keeps the confirmed step, and retries later', async t => {
  const f = wall(t), c = f.member()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  c.bot.holdPosition = true
  for (let i = 0; i < 10 && !c.ctx.fleetCastleWalk; i++) await f.tick()
  const job = f.job()
  assert.equal(job.stages[0], 'owned')
  assert.ok(c.ctx.fleetCastleWalk?.access)
  c.ctx.lastPathStatus = 'noPath'
  now += 2000
  await f.tick()
  assert.equal(c.ctx.fleetCastleWalk, null)
  assert.equal(castle.menuFact(c.bot, c.ctx, now), 'blocked')
  assert.deepEqual(f.job().stages, job.stages)
  const low = rec.geometry(job).steps[0].pos
  await assert.rejects(c.bot.dig(c.bot.blockAt(low)), /protected/)
  now += 31000
  assert.equal(castle.menuFact(c.bot, c.ctx, now), 'clear')
  c.bot.holdPosition = false
  for (let i = 0; i < 80 && f.job().mode !== 'finished'; i++) await f.tick()
  assert.equal(f.job().mode, 'finished')
  assert.equal(c.bot.blockAt(f.target).name, 'cobblestone')
})

test('a successful descent grounded across the edge reissues the exact stance once before the retry hold', async t => {
  const f = wall(t), c = f.member()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (let i = 0; i < 80 && f.job()?.mode !== 'clean'; i++) await f.tick()
  assert.equal(f.job()?.mode, 'clean')
  const { steps } = rec.geometry(f.job())
  const past = steps.at(-3).pos.offset(0, 1, 0)
  c.bot.holdPosition = true
  await f.tick()
  const original = c.ctx.fleetCastleWalk.goal
  assert.equal(key(original), key(steps.at(-2).pos.offset(0, 1, 0)))

  const stand = new Vec3(original.x, original.y, original.z).offset(0.5, 0, 0.5)
  const spill = new Vec3(past.x - original.x, 0, past.z - original.z)
  const edge = stand.plus(spill.scaled(0.7))
  c.bot.entity.position = edge
  c.ctx.lastPathStatus = 'success'
  c.bot.entity.onGround = false
  now += 1000
  await f.tick()
  assert.equal(c.ctx.fleetCastleWalk.goal, original)
  c.bot.entity.onGround = true
  const headroom = edge.floored().offset(0, 1, 0)
  f.blocks.set(key(headroom), 'white_wool')
  now += 1000
  await f.tick()
  now += 1000
  await f.tick()
  assert.equal(c.ctx.fleetCastleWalk.goal, original)
  f.blocks.delete(key(headroom))

  c.bot.entity.position = stand.plus(spill.scaled(0.9))
  now += 1000
  await f.tick()
  now += 1000
  await f.tick()
  assert.equal(c.ctx.fleetCastleWalk.goal, original, 'an unsupported neighbour outside hitbox contact cannot rejoin')

  c.bot.entity.position = edge
  assert.equal(c.bot.blockAt(c.bot.entity.position.floored().offset(0, -1, 0)).name, 'air')
  now += 1000
  await f.tick()
  assert.equal(c.ctx.fleetCastleWalk.goal, original)
  now += 1000
  await f.tick()
  const retry = c.ctx.fleetCastleWalk.goal
  assert.notEqual(retry, original, 'reissue the verified one-step return before the ordinary deadline')
  assert.equal(key(retry), key(original))
  assert.equal(c.bot.pathfinder.movements.strictNoBreak, true)
  assert.equal(c.bot.pathfinder.movements.allow1by1towers, false)
  assert.ok(f.job().stages.every(s => s === 'owned'), 'a nearby landing cannot authorize guarded removal')
  now += 1000
  await f.tick()
  now += 1000
  await f.tick()
  assert.equal(c.ctx.fleetCastleWalk.goal, retry, 'only one early retry per descent approach')

  c.bot.entity.position = new Vec3(retry.x + 0.5, retry.y, retry.z + 0.5)
  await f.tick()
  assert.equal(f.job().stages.at(-1), 'restored')
  assert.equal(f.edits.filter(([action]) => action === 'restore').length, 1)
})

test('a ground-level approach uses six empty risers to reach the wall and restores every step', async t => {
  const f = wall(t, true)
  for (let i = 0; i < 80 && f.job()?.mode !== 'finished'; i++) await f.tick()
  assert.equal(f.job()?.mode, 'finished')
  assert.deepEqual(f.job().stages, Array(6).fill('restored'))
  assert.deepEqual(f.edits.filter(([a]) => a === 'structure'), [['structure', key(f.target)]])
  for (const step of rec.geometry(f.job()).steps) assert.equal(f.member().bot.blockAt(step.pos).name, 'air')
})
