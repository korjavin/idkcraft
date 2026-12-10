'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const Vec3 = require('vec3')
const data = require('minecraft-data')('26.1.2')
const { setup, names, owner, key } = require('./fixtures/fleet-castle')
const blueprint = require('../src/castle')
const fleet = require('../src/fleet-castle')
const record = require('../src/fleet-access-record')
const access = require('../src/fleet-wall-access')
const route = require('../src/fleet-wall-route')
const wallPath = require('../src/fleet-wall-path')
const { fullBlock, dryLeafLitter } = require('../src/fleet-stone-stance')

const settle = () => new Promise(resolve => setImmediate(resolve))

function fixture(t) {
  const { client, blocks } = setup(t)
  const members = names.slice(0, 2).map(name => {
    const c = client(name)
    c.bot.players[owner].entity.yaw = Math.PI
    c.say('build castle 80')
    c.bot.players[owner].entity.position = new Vec3(0, 64, -6)
    c.bot.entity.onGround = true
    c.bot.supportsGuardedDig = true
    c.bot.registry = data
    c.bot.pathfinder.setGoal = function (g) { this.goal = g }
    const read = c.bot.blockAt.bind(c.bot)
    c.bot.blockAt = p => {
      const b = read(p)
      b.stateId = data.blocksByName[b.name].defaultState
      b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
      return b
    }
    c.ctx.step = 'castle'
    c.ctx.body = { owner: 'work' }
    return c
  })
  const first = members[0], second = members[1], st = first.ctx.castle
  assert.equal(st.rot, 0)
  const xyz = (x, y, z) => new Vec3(st.site.x + x, st.site.y + y, st.site.z + z)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const normalBlock = b => b?.name === 'air'
  const safe = (bot, p) => normalBlock(bot.blockAt(p)) && normalBlock(bot.blockAt(p.offset(0, 1, 0))) && bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block'
  function make(walk, aids, targets) {
    const path = walk.map(o => xyz(...o)), paid = targets.map(o => xyz(...o))
    const proposal = { v: 2, start: path[0], path, target: paid[0], placement: paid[0],
      aids: aids.map(([at, x, z]) => ({ at, face: new Vec3(x, 0, z) })), stages: aids.map(() => 'air'),
      kit: aids.map(() => ({ material: 'cobblestone', state: data.blocksByName.cobblestone.defaultState })) }
    const g = record.geometry(proposal)
    for (const [i, p] of g.floors.entries()) {
      if (g.steps.some(s => s.at === i)) continue
      const kind = at.get(key(p))?.kind
      assert.ok(kind === 'stone' || kind === 'planks', key(p))
      blocks.set(key(p), kind === 'stone' ? 'cobblestone' : 'oak_planks')
    }
    for (const { ref } of g.steps) blocks.set(key(ref), 'cobblestone')
    for (const p of paid) {
      assert.equal(at.get(key(p))?.kind, 'stone')
      blocks.set(key(p.offset(0, -1, 0)), 'cobblestone')
    }
    return { proposal, g, paid }
  }
  const left = make([[22, 4, 26], [21, 5, 26], [20, 6, 26], [20, 7, 27], [20, 8, 28], [19, 9, 28], [19, 9, 27]],
    [[1, 0, -1], [2, 0, -1], [4, -1, 0], [5, 0, 1]], [[15, 9, 27], [21, 10, 30], [21, 10, 28], [21, 10, 27], [18, 10, 27]])
  const right = make([[23, 4, 32], [22, 5, 32], [22, 6, 33], [22, 7, 34], [21, 8, 34], [20, 9, 34], [20, 10, 35]],
    [[1, 1, 0], [2, 1, 0], [3, 1, 0], [5, 0, -1]], [[21, 10, 32], [21, 10, 33], [21, 10, 35], [16, 11, 35], [18, 11, 35]])
  for (const side of [left, right]) {
    side.proposal.witness = wallPath.witness(first.bot, st, side.proposal)
    assert.ok(side.proposal.witness)
    assert.ok(wallPath.valid(side.proposal, st))
  }
  function hooks(side, stone = 0, dirt = 0) {
    const allowed = new Set(side.paid.map(key))
    return { columns: new Set(), safe, stand: (_c, p) => safe(first.bot, p), gate: c => !allowed.has(key(c)),
      estate: () => false, stone: () => stone, dirt: () => dirt }
  }
  function publish(c, side, previous) {
    c.activate()
    const { placement, ...proposal } = side.proposal
    return record.publish(c.bot, c.ctx.castle, proposal, previous)
  }
  return { first, second, st, blocks, left, right, hooks, publish }
}

test('turned geometry reserves both permanent and temporary cells and fails closed on unknown records', t => {
  const f = fixture(t), { first, st, left, right } = f
  const original = f.publish(first, left, null)
  assert.ok(original)
  assert.equal(record.valid(original, st), true)
  assert.equal(record.valid({ ...original, v: 3 }, st), false)
  assert.equal(record.valid({ ...original, path: original.path.toReversed() }, st), false)
  assert.equal(record.valid({ ...original, aids: [{ at: 1, face: new Vec3(0, 1, 0) }, ...original.aids.slice(1)] }, st), false)
  assert.equal(record.valid({ ...original, witness: { ...original.witness, refs: [] } }, st), false)
  assert.equal(Object.hasOwn(record.read(first.bot, st), 'placement'), false)
  const reserved = record.snapshot(first.bot, st).reserved
  for (const p of [...left.g.clearance, ...left.g.floors, ...left.g.steps.map(s => s.ref)]) assert.ok(reserved.has(key(p)), key(p))
  assert.equal(record.overlaps(left.proposal, reserved), true)
  assert.equal(record.overlaps(right.proposal, reserved), false)
  assert.equal(f.publish(f.second, right, original), null, 'the active builder still owns publication')
  first.activate()
  const filename = fleet.filename(first.bot, fleet.ticketOf(st)) + '.wall-access'
  fs.writeFileSync(filename, JSON.stringify({ ...original, v: 3 }))
  assert.equal(record.snapshot(first.bot, st).error, true)
  assert.equal(record.protects(first.bot, st, right.g.start), true)
})

test('discovery sees blueprint targets through the native Vec3-only block reader', t => {
  const f = fixture(t), { first, st, left } = f, { bot } = first
  bot.entity.position = left.g.start.offset(0.5, 0, 0.5)
  const read = bot.blockAt
  bot.blockAt = p => typeof p?.floored === 'function' ? read(p) : null
  const area = { visited: new Map([[key(left.g.start), null]]) }, hooks = f.hooks(left, 32)
  const proposal = route.findPath(bot, st, area, hooks.columns, { columns: new Set() }, hooks)
  assert.equal(proposal?.v, 2)
  assert.ok(proposal.target)
  assert.deepEqual(record.geometry(proposal).landing, left.g.landing)
  assert.equal(proposal.stages.length, 4)
})

test('a connected natural root is witnessed, reserved and rechecked during cleanup', async t => {
  const f = fixture(t), { first, st, left, blocks } = f, { bot, ctx } = first
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const starts = [0, -1].flatMap(dy => [left.g.start.offset(1, dy, 0), left.g.start.offset(0, dy, 1),
    left.g.start.offset(0, dy, -1), left.g.start.offset(-1, dy, 0)])
  const start = starts.find(p => {
    const floor = p.offset(0, -1, 0)
    return !at.has(key(floor)) && !decor.has(key(floor)) && bot.blockAt(p).name === 'air' &&
      bot.blockAt(p.offset(0, 1, 0)).name === 'air' &&
      (p.y === left.g.start.y || bot.blockAt(p.offset(0, 2, 0)).name === 'air')
  })
  assert.ok(start)
  const floor = start.offset(0, -1, 0)
  bot.entity.position = start.offset(0.5, 0, 0.5)
  const area = { visited: new Map([[key(start), null]]) }, hooks = f.hooks(left, 32)
  const policy = { columns: new Set() }
  const find = reserved => route.findPath(bot, st, area, hooks.columns, policy, hooks, reserved)
  blocks.set(key(floor), 'oak_planks')
  assert.equal(find(), null, 'unplanned player-plausible blocks cannot certify the first floor')
  blocks.set(key(floor), 'grass_block')
  assert.equal(find(new Set([key(floor)])), null, 'a reservation still owns its floor')
  policy.columns.add(`${floor.x},${floor.z}`)
  assert.equal(find(), null, 'an approved cap column cannot be a stair root')
  policy.columns.clear()
  const proposal = find()
  assert.ok(proposal)
  assert.deepEqual(proposal.start, start)
  assert.equal(proposal.witness.floors[0], data.blocksByName.grass_block.defaultState)
  assert.ok(route.pathTargets(bot, st, proposal, hooks, new Set()).length >= 3)
  first.activate()
  const { placement, ...path } = proposal
  assert.ok(placement)
  const job = record.publish(bot, st, { ...path, kit: left.proposal.kit }, null)
  assert.ok(job)
  assert.ok(record.snapshot(bot, st).reserved.has(key(floor)))
  const g = record.geometry(job)
  assert.ok(g.steps.every(s => !s.pos.equals(floor) && !s.ref.equals(floor)))
  const [firstAid] = g.steps
  blocks.set(key(firstAid.pos), 'cobblestone')
  const cleaning = record.update(bot, st, job, { mode: 'clean', stages: job.stages.map((s, i) => i ? s : 'owned') })
  const digs = []
  bot.entity.position = firstAid.stand.offset(0.5, 0, 0.5)
  bot.dig = async (b, _look, _face, valid, guard) => {
    assert.ok(valid())
    assert.ok(guard.consume())
    digs.push(key(b.position))
    blocks.set(key(b.position), 'air')
  }
  blocks.set(key(floor), 'dirt')
  assert.equal(wallPath.exact(bot, st, cleaning, g, 0), false, 'a different safe floor is still a changed witness')
  blocks.set(key(floor), 'grass_block')
  access.tick(bot, ctx, st, {}, record.read(bot, st, job.id), hooks)
  await settle()
  assert.deepEqual(digs, [key(firstAid.pos)])
  assert.equal(record.read(bot, st, job.id).stages[0], 'restored')
  assert.equal(bot.blockAt(floor).name, 'grass_block')
})

test('a turned wall keeps its verified masonry sequence across a covered approach', t => {
  const f = fixture(t), { first, st, left } = f, { bot } = first
  const start = left.g.start
  const cover = start.offset(1, 0, 0)
  const origin = cover.offset(0, 0, -1)
  for (const p of [origin, cover]) f.blocks.set(key(p.offset(0, -1, 0)), 'grass_block')
  f.blocks.set(key(cover), 'leaf_litter')
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    return b.name === 'leaf_litter' ? { ...b, boundingBox: 'empty', shapes: [] } : b
  }
  bot.entity.position = origin.offset(0.5, 0, 0.5)
  const area = { visited: new Map([[key(origin), null], [key(cover), origin], [key(start), cover]]) }
  const hooks = f.hooks(left, 32)
  const policy = { columns: new Set() }
  assert.equal(route.findPath(bot, st, area, hooks.columns, policy, hooks), null)
  hooks.transit = (b, p) => hooks.safe(b, p) || (dryLeafLitter(b.blockAt(p)) &&
    b.blockAt(p.offset(0, 1, 0)).name === 'air' && fullBlock(b.blockAt(p.offset(0, -1, 0))))
  const proposal = route.findPath(bot, st, area, hooks.columns, policy, hooks)
  assert.ok(proposal)
  assert.deepEqual(record.geometry(proposal).landing, left.g.landing)
  assert.equal(route.pathTargets(bot, st, proposal, hooks, new Set()).length, 5)
  assert.equal(route.findPath(bot, st, area, hooks.columns, policy, hooks, new Set([key(cover.offset(0, 1, 0))])), null)
})

test('an active builder still permits a disjoint unfunded forecast, with fresh cluster verification', t => {
  const f = fixture(t), { first, second, left, right } = f
  const original = f.publish(first, left, null)
  second.activate()
  second.bot.entity.position = right.g.start.offset(0.5, 0, 0.5)
  const st = second.ctx.castle, now = Date.now(), hooks = f.hooks(right, 0, 4), state = record.snapshot(second.bot, st)
  second.ctx.castlePrep = { stoneWalkArea: { visited: new Map([[key(right.g.start), null]]) },
    wallSearch: { proposal: right.proposal, tail: original.id, mayStart: false, until: now + 15000 } }
  const policy = { columns: new Set() }, independent = { gate: 'no connected stance with a clear support face' }
  const offer = () => access.plan(second.bot, second.ctx, st, independent, hooks.columns, policy, hooks, state, now)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const farther = at.get(key(right.paid[3])), landing = right.g.landing, feet = landing.offset(0.5, 0, 0.5)
  assert.equal(route.canBuildFromLanding(second.bot, st, farther, landing, feet, hooks, state.reserved), false)
  assert.equal(route.canBuildFromLanding(second.bot, st, farther, landing, feet, hooks, state.reserved, true), true)
  const expected = route.pathTargets(second.bot, st, right.proposal, hooks, state.reserved)
  assert.equal(expected.length, 5)
  assert.equal(key(expected[0]), key(farther), 'the near same-course click must not hide the paid far upper face')
  const click = expected[0]
  right.proposal.placement = new Vec3(click.x, click.y, click.z)
  right.proposal.target = new Vec3(click.x, landing.y, click.z)
  assert.equal(offer()?.funded, false)
  assert.equal(offer()?.left, expected.length, 'only confirmed successive clicks, with all aids covered by the dirt surplus')
  assert.equal(record.snapshot(second.bot, st).jobs.length, 1)
  hooks.stone = () => 96
  assert.equal(offer(), null, 'a funded candidate cannot start while the other actor builds')
  hooks.stone = () => 0
  for (const c of expected.filter(c => key(c) !== key(click))) f.blocks.set(key(c), 'cobblestone')
  assert.equal(offer(), null, 'the original first click cannot advertise an exhausted cluster')
})

test('a cleaner restores the exact reachable owned prefix and preserves a conflicted step and later owner', async t => {
  const f = fixture(t), { first, st, left } = f, { bot, ctx } = first
  const original = f.publish(first, left, null), steps = left.g.steps
  const job = record.update(bot, st, original, { mode: 'clean', stages: ['owned', 'owned', 'owned', 'owned'] })
  for (const [i, s] of steps.entries()) f.blocks.set(key(s.pos), i === 2 ? 'oak_planks' : 'cobblestone')
  const edits = []
  bot.dig = async (b, _look, _face, valid, guard) => {
    assert.equal(valid(), true)
    assert.equal(guard.consume(), true)
    edits.push(key(b.position))
    f.blocks.set(key(b.position), 'air')
  }
  const hooks = f.hooks(left)
  // The fresh prep scan may list the route's owned blocks as soil cut columns.
  for (const { pos } of steps) hooks.columns.add(`${pos.x},${pos.z}`)
  bot.entity.position = steps[1].stand.offset(0.5, 0, 0.5)
  access.tick(bot, ctx, st, {}, job, hooks)
  assert.deepEqual(edits, [])
  assert.deepEqual(record.read(bot, st).stages, ['owned', 'owned', 'conflict', 'owned'])
  access.tick(bot, ctx, st, {}, record.read(bot, st), hooks)
  await settle()
  assert.deepEqual(edits, [key(steps[1].pos)])
  assert.deepEqual(record.read(bot, st).stages, ['owned', 'restored', 'conflict', 'owned'])
  assert.equal(bot.blockAt(steps[2].pos).name, 'oak_planks')
  assert.equal(bot.blockAt(steps[3].pos).name, 'cobblestone')
})

test('a fresh prep scan of a confirmed aid does not block the next guarded placement', async t => {
  const f = fixture(t), { first, st, left } = f, { bot, ctx } = first
  const original = f.publish(first, left, null), [prior, next] = left.g.steps
  const job = record.update(bot, st, original, { stages: ['owned', 'air', 'air', 'air'] })
  f.blocks.set(key(prior.pos), 'cobblestone')
  const hooks = f.hooks(left, 32)
  hooks.columns.add(`${prior.pos.x},${prior.pos.z}`)
  bot.entity.position = next.stand.offset(0.5, 0, 0.5)
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.equal(key(ref.position), key(next.ref))
    assert.ok(face.equals(next.face))
    assert.equal(canPlace(), true)
    f.blocks.set(key(next.pos), 'cobblestone')
  }
  access.tick(bot, ctx, st, {}, job, hooks)
  await settle()
  assert.deepEqual(record.read(bot, st).stages, ['owned', 'owned', 'air', 'air'])
})

test('a cleaner returns directly to its exact dig stance after coasting onto a supported lip', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture(t), { first, st, left } = f, { bot, ctx } = first
  const original = f.publish(first, left, null), steps = left.g.steps
  const job = record.update(bot, st, original, { mode: 'clean', stages: ['owned', 'owned', 'owned', 'restored'] })
  for (const { pos } of steps.slice(0, 3)) f.blocks.set(key(pos), 'cobblestone')
  const { stand } = steps[2], from = left.g.feet[steps[2].at], hooks = f.hooks(left)
  bot.entity.position = from.offset(0.5, 0, 0.3)
  bot.entity.velocity = new Vec3(0, 0, 0)
  bot.lookAt = async () => {}
  bot.setControlState = (_name, pressed) => {
    if (pressed) bot.entity.position = stand.offset(0.4101, 0, -0.042)
  }
  let digs = 0
  bot.dig = async (b, _look, _face, valid, guard) => {
    assert.equal(valid(), true)
    assert.equal(guard.consume(), true)
    digs++
    f.blocks.set(key(b.position), 'air')
  }
  access.tick(bot, ctx, st, {}, job, hooks)
  for (let i = 0; ctx.fleetCastleWalk?.release && i < 40; i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(!ctx.fleetCastleWalk?.release)
  assert.equal(access.cooling(ctx, job, Date.now()), false)
  access.tick(bot, ctx, st, {}, job, hooks)
  const firstGoal = bot.pathfinder.goal
  assert.equal(key(firstGoal), key(stand))
  assert.equal(digs, 0, 'remaining on the lip cannot authorize removal')
  ctx.lastPathStatus = 'success'
  t.mock.timers.tick(1000)
  access.tick(bot, ctx, st, {}, job, hooks)
  t.mock.timers.tick(400)
  access.tick(bot, ctx, st, {}, job, hooks)
  assert.notEqual(bot.pathfinder.goal, firstGoal, 'a successful native overhang gets one bounded reissue')
  assert.equal(key(bot.pathfinder.goal), key(stand))
  assert.equal(digs, 0)
  bot.entity.position = stand.offset(0.5, 0, 0.5)
  access.tick(bot, ctx, st, {}, job, hooks)
  await settle()
  assert.equal(digs, 1)
  assert.deepEqual(record.read(bot, st).stages, ['owned', 'owned', 'restored', 'restored'])
})

function sideContact(t) {
  const f = fixture(t), { first, st, left } = f, { bot, ctx } = first
  const original = f.publish(first, left, null), steps = left.g.steps
  const job = record.update(bot, st, original, { mode: 'clean', stages: ['owned', 'owned', 'owned', 'restored'] })
  for (const { pos } of steps.slice(0, 3)) f.blocks.set(key(pos), 'cobblestone')
  const support = left.g.feet[steps[2].at], digStand = steps[2].stand, hooks = f.hooks(left)
  bot.entity.position = support.offset(-0.227728, 0, 0.530626)
  const digs = [], taps = []
  bot.dig = async b => { digs.push(key(b.position)) }
  bot.lookAt = async p => { taps.push(p) }
  bot.setControlState = () => {}
  return { ...f, bot, ctx, job, support, digStand, hooks, digs, taps, tick: () => access.tick(bot, ctx, st, {}, job, hooks) }
}

test('a resumed turned cleaner recenters on its unique intermediate side support before continuing down', async t => {
  const f = sideContact(t), { bot, ctx, job, support, digStand } = f
  assert.equal(bot.blockAt(bot.entity.position.floored().offset(0, -1, 0)).name, 'air')
  f.tick()
  assert.equal(access.cooling(ctx, job, Date.now()), false)
  assert.equal(key(bot.pathfinder.goal), key(support))
  assert.equal(ctx.fleetCastleWalk.pathAccess, job.id)
  assert.deepEqual(f.digs, [])
  assert.deepEqual(f.taps, [])
  assert.deepEqual(record.read(bot, ctx.castle), job)
  bot.entity.position = support.offset(0.5, 0, 0.5)
  f.tick()
  await settle()
  assert.deepEqual(f.taps, [digStand.offset(0.5, 2.62, 0.5)])
  assert.deepEqual(f.digs, [])
  ctx.work = false
})

test('an outgoing downhill lip still descends directly from the intermediate support', async t => {
  const f = sideContact(t), { bot, ctx, support, digStand } = f
  const outgoing = digStand.minus(support)
  bot.entity.position = support.offset(0.5 + outgoing.x * 0.6, 0, 0.5 + outgoing.z * 0.6)
  f.tick()
  await settle()
  assert.ok(!bot.pathfinder.goal)
  assert.deepEqual(f.taps, [digStand.offset(0.5, 2.62, 0.5)])
  assert.deepEqual(f.digs, [])
  ctx.work = false
})

for (const why of ['airborne', 'ambiguous', 'unloaded', 'changed floor', 'living blockage', 'foreign goal', 'stopped']) {
  test(`an intermediate side rejoin refuses ${why}`, async t => {
    const f = sideContact(t), { bot, ctx, support } = f, floor = support.offset(0, -1, 0)
    let foreign
    if (why === 'airborne') bot.entity.onGround = false
    if (why === 'ambiguous') {
      const stance = require('../src/fleet-stone-stance'), rejoin = stance.rejoinLanding
      t.mock.method(stance, 'rejoinLanding', (actor, here, target, safe) =>
        target.equals(f.left.g.feet[1]) || rejoin(actor, here, target, safe))
    }
    if (why === 'unloaded') {
      const read = bot.blockAt
      bot.blockAt = p => key(p) === key(floor) ? null : read(p)
    }
    if (why === 'changed floor') f.blocks.set(key(floor), 'stone')
    if (why === 'living blockage') bot.players.visitor = { entity: { type: 'player', username: 'visitor', position: support.offset(0.5, 0, 0.5) } }
    if (why === 'foreign goal') {
      foreign = { x: 1, y: 65, z: 1 }
      bot.pathfinder.goal = foreign
      bot.pathfinder.isMoving = () => true
    }
    if (why === 'stopped') ctx.work = false
    f.tick()
    await settle()
    assert.equal(bot.pathfinder.goal, foreign)
    assert.deepEqual(f.taps, [])
    assert.deepEqual(f.digs, [])
  })
}
