'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const data = require('minecraft-data')('26.1.2')
const { setup, names, owner, key, holdPrep } = require('./fixtures/fleet-castle')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')
const rec = require('../src/fleet-access-record')
const util = require('../src/behaviours/util')
const access = require('../src/fleet-wall-access')
const fleet = require('../src/fleet-castle')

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
  holdPrep(st, p(27, 0, 5)) // the held-prep yard blocker (qxql.127.15)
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
  function join(name) {
    const peer = client(name)
    peer.bot.players[owner].entity.yaw = Math.PI
    peer.say('build castle 80')
    attach(peer)
    return peer
  }
  function select(c) { current = c; current.activate() }
  function restart() {
    current.ticker.saveMemory()
    const prior = current, saved = prior.bot.entity.position
    current = client(names[0]); current.restore(); attach(current); current.say('go work')
    current.ctx.castle.blocked = prior.ctx.castle.blocked
    current.bot.entity.position = saved
  }
  return { p, target, tick, restart, edits, blocks, client, join, select, member: () => current, job: () => rec.read(current.bot, current.ctx.castle) }
}

test('an unconfirmed placement elsewhere preserves the reversible wall-access offer', t => {
  const f = wall(t), { bot, ctx } = f.member(), st = ctx.castle, now = Date.now()
  const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const missed = cells.find(c => c.kind === 'stone' && c.dy === 0 && bot.blockAt(c).name === 'air')
  const ref = bot.blockAt(new Vec3(missed.x, missed.y - 1, missed.z))
  const normal = castle.peek(bot, st, now, ctx)
  assert.ok(normal.offer?.funded)
  require('../src/fleet-build-options').observe(ctx, st, missed, undefined, ref, bot.entity.position.floored(), bot.blockAt(missed), false, now, 45000)
  const choice = castle.peek(bot, st, now, ctx)
  assert.equal(choice.independent.gate, normal.independent.gate)
  assert.ok(choice.offer?.funded)
  assert.deepEqual(choice.offer.target, normal.offer.target)
})

test('wall owner builds a visible stair, places structural stone, and cleans it after restart and peer descent', async t => {
  const f = wall(t)
  // Supplied wood with no supported plank cell leaves the stone access offer intact.
  const { bot, ctx } = f.member(), inventory = bot.inventory.items
  bot.inventory.items = () => [...inventory(), { name: 'spruce_planks', count: 32 }]
  assert.equal(castle.peek(bot, ctx.castle, Date.now(), ctx).offer.funded, true)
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

function obsoleteWall(t, foreign = false) {
  const f = wall(t), { bot, ctx } = f.member()
  fleet.retire(bot, fleet.ticketOf(ctx.castle))
  const published = fleet.publish(bot, fleet.begin(bot), { site: ctx.castle.site, rot: 1, blueprintVersion: 50003 })
  const st = ctx.castle = { ...published, phase: 'prep', blocked: {} }
  const bed = f.p(23, 0, 22)
  const target = f.p(29, 2, 15)
  const worker = foreign ? Object.assign(Object.create(bot), { username: names[1] }) : bot
  const built = rec.publish(worker, st, {
    start: f.p(28, 0, 15), along: new Vec3(0, 0, 1), face: new Vec3(-1, 0, 0), target,
    stages: ['air'], kit: [{ material: 'cobblestone', state: data.blocksByName.cobblestone.defaultState }],
  }, null)
  assert.ok(built)
  const job = rec.update(worker, st, built, { mode: 'use', stages: ['owned'] })
  const { start, landing, steps: [step] } = rec.geometry(job)
  assert.equal(blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(key(landing)).kind, 'stone')
  for (const p of [step.ref, landing.offset(0, -1, 0), landing, step.pos]) f.blocks.set(key(p), 'cobblestone')
  f.blocks.set(key(bed), 'black_bed')
  // The bed, yard and old wall stay held prep here, not clearance targets (qxql.127.15).
  holdPrep(st, bed)
  holdPrep(st, f.p(27, 0, 5))
  for (let x = 31; x <= 38; x++) for (let y = 0; y <= 6; y++) holdPrep(st, f.p(x, y, 35))
  bot.entity.position = bed.offset(0.65, 9 / 16, 0.6)
  bot.entity.onGround = true
  const blockAt = bot.blockAt
  bot.blockAt = p => {
    const b = blockAt(p)
    const height = b.name === 'black_bed' ? 9 / 16 : 1
    b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, height, 1]] : []
    return b
  }
  return { ...f, bot, ctx, st, bed, job, start, landing, step, readJob: () => rec.read(bot, st, job.id) }
}

test('ordinary wall work leaves a centered bed before retiring an obsolete use landing', async t => {
  const f = obsoleteWall(t)
  await f.tick()
  assert.equal(f.ctx.fleetCastleWalk?.wallUse?.id, f.job.id)
  assert.equal(f.readJob().mode, 'use')
  assert.deepEqual(f.edits, [])
  assert.equal(f.bot.entity.position.y, f.bed.y)
  await f.tick()
  assert.equal(f.readJob().mode, 'use')
  await f.tick()
  assert.equal(f.readJob().mode, 'clean')
  assert.deepEqual(f.readJob().stages, ['owned'])
  assert.ok(rec.protects(f.bot, f.st, f.step.pos))
  for (let i = 0; i < 10 && !f.edits.some(([a]) => a === 'structure'); i++) await f.tick()
  assert.equal(f.readJob().mode, 'finished')
  assert.deepEqual(f.readJob().stages, ['restored'])
  assert.deepEqual(f.edits.filter(([a]) => a === 'restore'), [['restore', key(f.step.pos)]])
  assert.ok(f.edits.some(([a]) => a === 'structure'))
  assert.equal(f.bot.blockAt(f.landing).name, 'cobblestone')
  assert.equal(f.bot.blockAt(f.bed).name, 'black_bed')
})

test('bed departure releases its goal if the wall-use revision changes during the walk', async t => {
  const f = obsoleteWall(t)
  f.bot.holdPosition = true
  await f.tick()
  assert.ok(f.ctx.fleetCastleWalk?.wallUse)
  assert.ok(rec.update(f.bot, f.st, f.readJob(), { mode: 'use' }))
  await f.tick()
  assert.equal(f.bot.pathfinder.goal, null)
  assert.equal(f.readJob().mode, 'use')
  assert.deepEqual(f.edits, [])
})

test('blocked cleanup preserves the owned riser and can resume through its existing guard', async t => {
  const f = obsoleteWall(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await f.tick()
  await f.tick()
  await f.tick()
  assert.equal(f.readJob().mode, 'clean')
  f.blocks.set(key(f.start), 'dirt')
  for (let i = 0; i < 5; i++) await f.tick()
  assert.deepEqual(f.readJob().stages, ['owned'])
  assert.equal(f.bot.blockAt(f.step.pos).name, f.step.material)
  assert.ok(rec.protects(f.bot, f.st, f.step.pos))
  assert.ok(!f.edits.some(([a]) => a === 'restore'))
  f.blocks.delete(key(f.start))
  now += 31000
  for (let i = 0; i < 10 && f.readJob().mode !== 'finished'; i++) await f.tick()
  assert.equal(f.readJob().mode, 'finished')
  assert.deepEqual(f.edits.filter(([a]) => a === 'restore'), [['restore', key(f.step.pos)]])
})

for (const control of ['open', 'unreadable', 'foreign block', 'changed riser', 'dependent', 'foreign job', 'active walk', 'explicit order', 'urgent']) {
  test(`obsolete use leaves the journal unchanged when the control is ${control}`, async t => {
    const f = obsoleteWall(t, control === 'foreign job')
    f.bot.entity.position = f.start.offset(0.5, 0, 0.5)
    f.bot.holdPosition = true
    if (control === 'open') f.blocks.delete(key(f.landing))
    if (control === 'unreadable') {
      const read = f.bot.blockAt
      f.bot.blockAt = p => key(p) === key(f.landing) ? null : read(p)
    }
    if (control === 'foreign block') f.blocks.set(key(f.landing), 'dirt')
    if (control === 'changed riser') f.blocks.set(key(f.step.pos), 'andesite')
    if (control === 'dependent') f.bot.players.visitor = { entity: { type: 'player', username: 'visitor', position: f.step.pos.offset(0.5, 1, 0.5) } }
    if (control === 'active walk') {
      f.blocks.delete(key(f.landing))
      await f.tick()
      assert.equal(key(f.bot.pathfinder.goal), key(f.landing))
      f.blocks.set(key(f.landing), 'cobblestone')
    }
    if (control === 'explicit order') f.ctx.bring = { by: owner, item: 'bread' }
    if (control === 'urgent') f.bot.health = 4
    await f.tick()
    assert.equal(f.readJob().mode, 'use')
    assert.equal(f.readJob().revision, f.job.revision)
    assert.ok(!f.edits.some(([action]) => action === 'restore'))
    if (control === 'open') assert.equal(key(f.bot.pathfinder.goal), key(f.landing))
  })
}

function continuedWall(t, upper = false) {
  const f = wall(t), { bot, ctx, item } = f.member(), st = ctx.castle
  const access = require('../src/fleet-wall-access')
  const route = require('../src/fleet-wall-route')
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const { p, blocks } = f
  const start = p(20, 4, 22), middle = p(16, 8, 22), landing = p(16, 9, 21)
  const wood = middle.offset(0, -1, 0)
  const ready = upper ? [p(13, 10, 19), p(15, 10, 21), p(17, 10, 21)] : [13, 14, 15, 17, 18].map(x => p(x, 9, 21))
  assert.equal(at.get(key(wood)).kind, 'planks')
  blocks.set(key(wood), 'oak_planks')
  blocks.set(key(start.offset(0, -1, 0)), 'oak_planks')
  blocks.set(key(landing.offset(0, -1, 0)), 'cobblestone')
  // The straight old landing is solid masonry. The next would-be riser
  // is already the planned floor, so stop staging and walk onto it.
  blocks.set(key(p(17, 8, 21)), 'cobblestone')
  for (let i = 0; i < 3; i++) blocks.set(key(p(19 - i, 4 + i, 21)), 'cobblestone')
  for (const q of ready) {
    assert.equal(at.get(key(q)).kind, 'stone')
    blocks.set(key(q.offset(0, -1, 0)), 'cobblestone')
  }
  const read = bot.blockAt.bind(bot)
  bot.blockAt = q => {
    const b = read(q)
    b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
    return b
  }
  bot.entity.position = start.offset(0.5, 0, 0.5)
  const area = { visited: new Map([[key(start), null]]) }
  ctx.castlePrep = { stoneWalkArea: area }
  const policy = { columns: new Set() }, state = { reserved: new Set(), jobs: [], tail: null }
  const safe = (b, q) => b.blockAt(q).name === 'air' && b.blockAt(q.offset(0, 1, 0)).name === 'air' &&
    b.blockAt(q.offset(0, -1, 0)).boundingBox === 'block'
  const hooks = { safe, stand: (_c, q) => safe(bot, q), gate: c => !ready.some(q => q.equals(new Vec3(c.x, c.y, c.z))),
    columns: new Set(), estate: () => false, stone: () => item.count - castle.reserveOf('stone'), dirt: () => 0 }
  const plan = now => access.plan(bot, ctx, st, { gate: 'no connected stance with a clear support face' }, new Set(), policy, hooks, state, now)
  return { bot, st, item, p, blocks, wood, middle, landing, ready, plan, route, hooks, at }
}

test('a permanently supported continuation opens a funded cluster and reserves its exact return', t => {
  const { bot, st, item, blocks, wood, middle, landing, plan, route } = continuedWall(t)
  item.count = castle.reserveOf('stone') + 4
  const offer = plan(Date.now())
  assert.equal(offer.left, 6)
  assert.equal(offer.funded, false)
  item.count += 2
  const funded = plan(Date.now())
  assert.equal(funded.funded, true)
  const proposal = { ...funded.proposal, kit: funded.kit }
  assert.deepEqual(proposal.continuation.floors, [data.blocksByName.oak_planks.defaultState, data.blocksByName.cobblestone.defaultState])
  assert.equal(proposal.stages.length, 3)
  const job = rec.publish(bot, st, proposal, null)
  assert.ok(job)
  const g = rec.geometry(job)
  assert.deepEqual([g.middle, g.landing], [middle, landing])
  assert.deepEqual(rec.read(bot, st).continuation, job.continuation)
  for (const pos of [...g.floors, ...g.clearance]) assert.ok(rec.protects(bot, st, pos), key(pos))
  assert.ok(!rec.protects(bot, st, job.target))
  assert.equal(rec.valid({ ...job, continuation: { ...job.continuation, clearance: [] } }, st), false)
  assert.equal(route.originalAir(bot, job, { name: 'cave_air', stateId: data.blocksByName.cave_air.defaultState }), false)
  blocks.set(key(wood), 'air')
  assert.equal(route.continuationWitness(bot, st, job), null)
})

test('an immediate supported upper course offers the continued route and uses the far support before near occlusion', t => {
  const { bot, st, blocks, landing, ready, plan, route, hooks, at } = continuedWall(t, true)
  const offer = plan(Date.now())
  assert.ok(offer?.funded)
  assert.equal(offer.placement.y, landing.y + 1)
  assert.equal(offer.proposal.target.y, landing.y)
  assert.equal(key(offer.proposal.target), key(offer.placement.offset(0, -1, 0)))
  assert.equal(offer.proposal.placement, undefined)
  assert.deepEqual(rec.geometry(offer.proposal).landing, landing)
  const job = rec.publish(bot, st, { ...offer.proposal, kit: offer.kit }, null)
  const saved = rec.read(bot, st)
  assert.equal(saved.id, job.id)
  assert.equal(key(saved.target), key(job.target))
  assert.deepEqual(saved.continuation, job.continuation)
  assert.equal(saved.placement, undefined)
  assert.equal(rec.valid({ ...job, continuation: undefined }, st), false)
  assert.equal(rec.valid({ ...job, target: new Vec3(job.target.x, landing.y + 2, job.target.z) }, st), false)
  const reserved = rec.reservations(job)
  const feet = landing.offset(0.5, 0, 0.5)
  bot.entity.position = feet
  const local = () => route.landingTargets(bot, st, landing, feet, hooks, reserved).map(key)
  assert.equal(local().length, 3)
  assert.equal(local()[0], key(ready[0]))
  reserved.add(key(ready[0]))
  assert.equal(local().length, 2)
  reserved.delete(key(ready[0]))
  const farFloor = ready[0].offset(0, -1, 0)
  blocks.set(key(farFloor), 'air')
  assert.equal(route.canBuildFromLanding(bot, st, at.get(key(ready[0])), landing, feet, hooks, reserved), false)
  blocks.set(key(farFloor), 'cobblestone')
  blocks.set(key(ready[1]), 'cobblestone')
  assert.ok(!local().includes(key(ready[0])), 'the near stone obscures the farther support')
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
  const prior = f.job()
  assert.ok(rec.reservations(prior).has(key(ambiguous)))
  const peer = f.client(names[1]), st = f.member().ctx.castle
  const p = { start: f.p(14, 1, 36), target: f.p(18, 7, 35), along: prior.along, face: prior.face, kit: prior.kit, stages: prior.stages.map(() => 'air') }
  assert.ok(rec.publish(peer.bot, st, p, prior), 'a disjoint successor leaves the ambiguous block protected')
  assert.ok(rec.protects(peer.bot, st, ambiguous))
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

test('a finished route conflict cell is diggable by castle prep; a live route cell stays guarded (h0lo.28)', async t => {
  const f = wall(t), c = f.member()
  const cell = blueprint.absPlan(c.ctx.castle.site, c.ctx.castle.rot, c.ctx.castle.blueprintVersion).cells.find(x => x.kind === 'stone' && x.dy === 0)
  const pos = new Vec3(cell.x, cell.y, cell.z), k = [pos.x, pos.y, pos.z].join(',')
  assert.ok(blueprint.inFootprint(c.ctx.castle, pos))
  c.bot.dig = async () => 'dug'
  delete c.bot._digGuardInstalled
  util.installDigGuard(c.bot, c.ctx)
  // prod: a finished job's conflict cell (reserved, not active) was refused 'protected' on every prep dig
  t.mock.method(rec, 'snapshot', () => ({ jobs: [], reserved: new Set([k]), active: new Set(), tail: null }))
  c.ctx.step = 'gather'
  await assert.rejects(c.bot.dig({ position: pos, name: 'grass_block' }), /protected/)
  c.ctx.step = 'castle'
  assert.equal(await c.bot.dig({ position: pos, name: 'grass_block' }), 'dug')
  rec.snapshot.mock.mockImplementation(() => ({ jobs: [], reserved: new Set([k]), active: new Set([k]), tail: null }))
  await assert.rejects(c.bot.dig({ position: pos, name: 'grass_block' }), /protected/)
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

function groundCoverApproach(t, groundStart, axis) {
  const f = wall(t, groundStart), { bot, ctx } = f.member()
  bot.entity.onGround = true
  const offer = castle.peek(bot, ctx.castle, Date.now(), ctx).offer
  assert.ok(offer?.funded)
  const { start } = rec.geometry(offer.proposal)
  const to = axis === 'x' ? [-1, 0] : [0, 1]
  const floorY = groundStart ? start.y : start.y - 1
  const cover = new Vec3(start.x + to[0], floorY, start.z + to[1])
  const origin = cover.offset(to[0], 0, to[1])
  f.blocks.set(key(cover), 'leaf_litter')
  // Only the covered exit from the worker's initial cell is open.
  for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
    const side = origin.offset(dx, 0, dz)
    if (side.equals(cover)) continue
    f.blocks.set(key(side), 'fern')
  }
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (['leaf_litter', 'fern'].includes(b.name)) return { ...b, boundingBox: 'empty', shapes: [] }
    return { ...b, shapes: b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  bot.entity.position = origin.offset(0.5, 0, 0.5)
  ctx.castlePrep = null
  return { ...f, bot, ctx, start, cover, origin }
}

test('ordinary wall access crosses ground cover from level and rising approaches, lays masonry, and restores every aid', async t => {
  for (const [label, level, axis] of [['level', true, 'z'], ['rising', false, 'x']]) await t.test(label, async t => {
    const f = groundCoverApproach(t, level, axis)
    const offer = castle.peek(f.bot, f.ctx.castle, Date.now(), f.ctx).offer
    assert.ok(offer?.funded)
    assert.equal(f.job(), null)
    for (let i = 0; i < 80 && f.job()?.mode !== 'finished'; i++) await f.tick()
    assert.equal(f.job()?.mode, 'finished')
    assert.deepEqual(f.edits.filter(([action]) => action === 'structure'), [['structure', key(f.target)]])
    assert.ok(f.job().stages.every(stage => stage === 'restored'))
    assert.equal(f.bot.blockAt(f.cover).name, 'leaf_litter')
    for (const { pos } of rec.geometry(f.job()).steps) assert.equal(f.bot.blockAt(pos).name, 'air')
  })
})

test('wall access rechecks a cached covered approach and preserves strict editing stances', async t => {
  for (const reason of ['wet', 'head obstructed', 'missing floor', 'hazardous floor', 'peer', 'new estate',
    'litter on action stance', 'stock spent', 'stopped']) await t.test(reason, async t => {
    const f = groundCoverApproach(t, false, 'x')
    assert.ok(castle.peek(f.bot, f.ctx.castle, Date.now(), f.ctx).offer?.funded)
    if (reason === 'wet') f.blocks.set(key(f.cover), 'water')
    if (reason === 'head obstructed') f.blocks.set(key(f.cover.offset(0, 1, 0)), 'stone')
    if (reason === 'missing floor') f.blocks.set(key(f.cover.offset(0, -1, 0)), 'air')
    if (reason === 'hazardous floor') f.blocks.set(key(f.cover.offset(0, -1, 0)), 'magma_block')
    if (reason === 'peer') f.bot.players.peer = { username: 'peer', entity: { type: 'player', position: f.cover.offset(0.5, 0, 0.5) } }
    if (reason === 'new estate') f.ctx.knownCastles = [{ site: f.cover, rot: 0, blueprintVersion: 2, phase: 'complete' }]
    if (reason === 'litter on action stance') f.blocks.set(key(f.start), 'leaf_litter')
    if (reason === 'stock spent') f.member().item.count = castle.reserveOf('stone')
    if (reason === 'stopped') f.ctx.paused = true
    await f.tick()
    assert.deepEqual(f.edits, [])
    assert.equal(f.job(), null)
  })
})

function occupiedPeerAid(t, level) {
  const f = wall(t, level), owner = f.member()
  const { bot, ctx } = owner, st = ctx.castle
  const offer = castle.peek(bot, st, Date.now(), ctx).offer
  assert.ok(offer?.funded)
  const job = rec.publish(bot, st, { ...offer.proposal, kit: offer.kit }, null)
  const g = rec.geometry(job), first = g.steps[0]
  const cleaning = rec.update(bot, st, job, { mode: 'clean', stages: ['owned', ...job.stages.slice(1).map(() => 'restored')] })
  f.blocks.set(key(first.pos), first.material)
  const guest = f.join(names[1])
  guest.ctx.castle.blocked = st.blocked
  bot.entity.position = g.landing.offset(0.5, 0, 0.5)
  guest.bot.entity.position = first.pos.offset(0.5, 1, 0.5)
  for (const [a, b] of [[owner, guest], [guest, owner]]) {
    a.bot.entity.onGround = true
    a.bot.players[b.bot.username] = { username: b.bot.username, entity: b.bot.entity }
    const read = a.bot.blockAt
    a.bot.blockAt = p => {
      const block = read(p)
      block.shapes = block.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
      return block
    }
  }
  return { ...f, owner, guest, job: cleaning, geometry: g, first }
}

test('a guest yields a peer cleaning aid without editing, then its owner restores the original block', async t => {
  for (const level of [true, false]) await t.test(level ? 'ground start' : 'raised start', async t => {
    const f = occupiedPeerAid(t, level)
    const { owner, guest, job, first, geometry } = f
    assert.ok(access.depends(owner.bot, owner.ctx.castle, job))
    f.select(guest)
    await f.tick()
    assert.equal(key(guest.bot.entity.position), key(geometry.start))
    assert.ok(guest.ctx.fleetCastleWalk?.peerAid)
    assert.equal(guest.bot.pathfinder.movements.canDig, false)
    assert.deepEqual(f.edits, [])
    for (let i = 0; i < 6 && access.depends(owner.bot, owner.ctx.castle, job); i++) await f.tick()
    assert.equal(access.depends(owner.bot, owner.ctx.castle, job), false)
    assert.deepEqual(f.edits, [])
    const original = rec.read(guest.bot, guest.ctx.castle, job.id)
    assert.deepEqual(original.stages, job.stages)
    f.select(owner)
    for (let i = 0; i < 10 && rec.read(owner.bot, owner.ctx.castle, job.id).mode !== 'finished'; i++) await f.tick()
    const restored = rec.read(owner.bot, owner.ctx.castle, job.id)
    assert.equal(restored.mode, 'finished')
    assert.equal(restored.stages[0], 'restored')
    assert.deepEqual(f.edits, [['restore', key(first.pos)]])
    assert.equal(owner.bot.blockAt(first.pos).name, 'air')
  })
})

test('a guest leaves the aid alone when there is no verified exit or its work is preempted', async t => {
  for (const reason of ['water', 'occupied landing', 'new lease', 'changed job stage', 'own work in flight',
    'late own work', 'late water', 'new project', 'former member']) await t.test(reason, async t => {
    const f = occupiedPeerAid(t, true)
    const { guest, owner, geometry, job, first } = f
    const origin = guest.bot.entity.position.clone()
    f.select(guest)
    if (reason === 'water') f.blocks.set(key(geometry.start), 'water')
    if (reason === 'occupied landing') f.owner.bot.entity.position = geometry.start.offset(0.5, 0, 0.5)
    if (reason === 'own work in flight') guest.ctx.placeInFlight = true
    if (['new lease', 'changed job stage', 'late own work', 'late water', 'new project', 'former member'].includes(reason)) {
      guest.bot.holdPosition = true
      await f.tick()
      assert.ok(guest.ctx.fleetCastleWalk?.peerAid)
      if (reason === 'new lease') guest.ctx.paused = true
      if (reason === 'late own work') guest.ctx.placeInFlight = true
      if (reason === 'late water') f.blocks.set(key(guest.ctx.fleetCastleWalk.peerAid.path.at(-1)), 'water')
      if (reason === 'new project') guest.ctx.castle = { ...guest.ctx.castle, fleetId: 'stale' }
      if (reason === 'former member') process.env.BOT_FLEET = names.slice(1).join(',')
      if (reason === 'changed job stage') {
        f.select(owner)
        const stages = job.stages.slice()
        stages[0] = 'conflict'
        assert.ok(rec.update(owner.bot, owner.ctx.castle, job, { stages }))
        f.select(guest)
      }
    }
    await f.tick()
    assert.equal(guest.ctx.fleetCastleWalk?.peerAid, undefined)
    assert.deepEqual(guest.bot.entity.position, origin)
    assert.deepEqual(f.edits, [])
    assert.equal(guest.bot.blockAt(first.pos).name, first.material)
  })
})

function addOtherWall(f, st) {
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const target = f.p(18, 7, 35)
  delete st.blocked[st.blueprintVersion + ':' + at.get(key(target)).idx]
  for (let x = 15; x <= 21; x++) for (let y = 0; y <= 6; y++) {
    const p = f.p(x, y, 35)
    if (at.get(key(p))?.kind === 'stone') f.blocks.set(key(p), 'cobblestone')
  }
  f.blocks.set(key(f.p(14, 0, 36)), 'dirt')
  return target
}

test('another member builds a disjoint wall while the restarted original cleaner keeps its own journal', async t => {
  const f = wall(t)
  for (let i = 0; i < 80 && !f.job()?.stages.includes('restored'); i++) await f.tick()
  const original = f.job()
  assert.equal(original.mode, 'clean')
  f.restart()
  const first = f.member(), peer = f.join(names[1]), st = peer.ctx.castle
  const proposal = { start: original.start, along: original.along, face: original.face, target: original.target,
    kit: original.kit, stages: original.stages.map(() => 'air') }
  assert.equal(rec.publish(peer.bot, st, proposal, original), null, 'the old route remains reserved')
  peer.ctx.castle.blocked = { ...first.ctx.castle.blocked }
  const target = addOtherWall(f, st)
  peer.bot.entity.position = f.p(14, 1, 36).offset(0.5, 0, 0.5)
  f.select(peer)
  for (let i = 0; i < 25 && rec.snapshot(peer.bot, st).jobs.length < 2; i++) await f.tick()
  const other = f.job()
  assert.equal(other.owner, peer.bot.username)
  assert.equal(rec.overlaps(other, rec.reservations(original)), false)
  const union = rec.snapshot(peer.bot, st).reserved
  for (const job of [original, other]) for (const k of rec.reservations(job)) assert.ok(union.has(k))
  const path = require.resolve('../src/fleet-access-record')
  const cached = require.cache[path]
  delete require.cache[path]
  try {
    const cold = require(path).snapshot(peer.bot, st)
    assert.deepEqual(cold.jobs.map(j => j.id), [original.id, other.id])
    assert.deepEqual(cold.reserved, union)
  } finally { require.cache[path] = cached }
  assert.equal(rec.publish(peer.bot, st, proposal, original), null, 'a stale tail cannot append a competing job')

  // The earlier owner can update its original file after the new tail exists.
  f.select(first)
  for (let i = 0; i < 10 && f.job().revision === original.revision; i++) await f.tick()
  assert.equal(f.job().id, original.id)
  assert.ok(f.job().revision > original.revision)
  assert.equal(rec.read(first.bot, first.ctx.castle, other.id).mode, 'build')
  const firstOwned = rec.geometry(f.job()).steps.find(c => c.stage === 'owned')
  f.select(peer)
  await assert.rejects(peer.bot.dig(peer.bot.blockAt(firstOwned.pos)), /protected/)
  for (let i = 0; i < 80 && peer.bot.blockAt(target).name === 'air'; i++) await f.tick()
  assert.equal(peer.bot.blockAt(target).name, 'cobblestone')
  assert.equal(rec.read(peer.bot, st, original.id).mode, 'clean')
  // Both bodies are elevated. The cleaner walks down its own remaining
  // steps while the other body holds every removal, then the peer can clean.
  first.bot.players[peer.bot.username] = { entity: peer.bot.entity }
  peer.bot.players[first.bot.username] = { entity: first.bot.entity }
  const restored = f.edits.filter(([a]) => a === 'restore').length
  f.select(first)
  for (let i = 0; i < 24 && first.bot.entity.position.y > original.start.y; i++) await f.tick()
  assert.equal(first.bot.entity.position.y, original.start.y)
  assert.equal(f.edits.filter(([a]) => a === 'restore').length, restored)
  f.select(peer)
  for (let i = 0; i < 80 && f.job().mode !== 'finished'; i++) await f.tick()
  assert.equal(f.job().id, other.id)
  assert.ok(f.job().stages.every(s => s === 'restored'))
  assert.equal(peer.bot.blockAt(firstOwned.pos).name, firstOwned.material)
  f.select(first)
  for (let i = 0; i < 80 && rec.snapshot(first.bot, first.ctx.castle).jobs.length; i++) await f.tick()
  assert.deepEqual(rec.snapshot(first.bot, first.ctx.castle).jobs, [])
  for (const job of [original, other]) for (const step of rec.geometry(job).steps) assert.equal(first.bot.blockAt(step.pos).name, 'air')
  assert.equal(first.bot.blockAt(f.target).name, 'cobblestone')
  assert.equal(first.bot.blockAt(target).name, 'cobblestone')
})

test('competing publishers that both pass the same tail check cannot overlap or replace the winner', async t => {
  const f = wall(t), a = f.member()
  for (let i = 0; i < 75 && f.job()?.mode !== 'finished'; i++) await f.tick()
  const previous = f.job(), b = f.client(names[1]), c = f.client(names[2]), st = a.ctx.castle
  const p = { start: previous.start, along: previous.along, face: previous.face, target: previous.target,
    kit: previous.kit, stages: previous.stages.map(() => 'air') }
  const fs = require('node:fs'), link = fs.linkSync
  let competing = false, winner = null
  t.mock.method(fs, 'linkSync', (from, to) => {
    // B has already validated and written its provisional file. C publishes
    // at this same boundary before B can link its immutable successor.
    if (!competing) {
      competing = true
      c.activate()
      winner = rec.publish(c.bot, st, p, previous)
      b.activate()
    }
    return link(from, to)
  })
  b.activate()
  assert.equal(rec.publish(b.bot, st, p, previous), null)
  assert.equal(winner.owner, c.bot.username)
  assert.deepEqual(rec.snapshot(b.bot, st).jobs.map(j => j.id), [winner.id])
})

test('route search skips reserved geometry and returns a different useful landing', t => {
  const f = wall(t), c = f.member(), st = c.ctx.castle
  addOtherWall(f, st)
  c.bot.entity.position = f.p(23, 0, 38).offset(0.5, 0, 0.5)
  const choice = castle.peek(c.bot, st, Date.now(), c.ctx)
  const first = choice.offer.proposal
  const reserved = rec.reservations(first)
  const columns = new Set(choice.cells.map(p => p.x + ',' + p.z))
  const alternative = require('../src/fleet-wall-route').find(c.bot, st, c.ctx.castlePrep.stoneWalkArea, columns, null, choice.hooks, reserved)
  assert.ok(alternative)
  assert.notDeepEqual(alternative.target, first.target)
  assert.equal(rec.overlaps(alternative, reserved), false)
})

function pausedDescent(t) {
  const f = wall(t), { bot, ctx } = f.member(), st = ctx.castle
  const access = require('../src/fleet-wall-access'), route = require('../src/fleet-wall-route')
  const { p, blocks } = f
  const proposal = { start: p(20, 4, 22), along: new Vec3(-1, 0, 0), face: new Vec3(0, 0, 1), target: p(15, 9, 21),
    stages: Array(3).fill('air'), kit: Array(3).fill({ material: 'cobblestone', state: data.blocksByName.cobblestone.defaultState }), continuation: true }
  const g = rec.geometry(proposal)
  blocks.set(key(g.floors[0]), 'oak_planks')
  blocks.set(key(g.floors[1]), 'cobblestone')
  for (const { pos, ref } of g.steps) {
    blocks.set(key(pos), 'cobblestone')
    blocks.set(key(ref), 'cobblestone')
  }
  const read = bot.blockAt.bind(bot)
  bot.blockAt = q => {
    const b = read(q)
    b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
    return b
  }
  proposal.continuation = route.continuationWitness(bot, st, proposal)
  assert.ok(proposal.continuation)
  const published = rec.publish(bot, st, proposal, null)
  const job = rec.update(bot, st, published, { mode: 'clean', stages: Array(3).fill('owned') })
  assert.ok(job)
  ctx.step = 'castle'
  ctx.body = { owner: 'work' }
  bot.entity.onGround = true
  bot.entity.velocity = new Vec3(0, 0, 0)
  const look = [], inputs = []
  let forward = false
  bot.lookAt = async p => { look.push(p) }
  bot.setControlState = (name, value) => {
    if (name !== 'forward' || value === forward) return
    forward = value
    inputs.push([name, value])
  }
  bot.getControlState = () => forward
  bot.clearControlStates = () => bot.setControlState('forward', false)
  const safe = (b, q) => b.blockAt(q).name === 'air' && b.blockAt(q.offset(0, 1, 0)).name === 'air' &&
    b.blockAt(q.offset(0, -1, 0)).boundingBox === 'block'
  const hooks = { safe, estate: () => false }
  return { ...f, bot, ctx, access, g, look, inputs, job, tick: () => access.tick(bot, ctx, st, {}, job, hooks) }
}

function lipPose(from, to, distance = 0.6) {
  return from.offset(0.5 + (to.x - from.x) * distance, 0, 0.5 + (to.z - from.z) * distance)
}

for (const [upper, lower] of [['landing', 'middle'], ['middle', 'top']]) {
  test(`cleanup resumes ${upper} to ${lower} from grounded lip contact`, async t => {
    const f = pausedDescent(t), { bot, ctx, g } = f
    bot.entity.position = lipPose(g[upper], g[lower])
    f.tick()
    await settle()
    assert.deepEqual(f.look, [g[lower].offset(0.5, 2.62, 0.5)])
    assert.ok(!bot.pathfinder.goal, 'the body must not path back to the upper landing')
    assert.deepEqual(f.inputs, [['forward', true]])
    assert.equal(bot.pathfinder.movements.strictNoBreak, true)
    assert.deepEqual(rec.read(bot, ctx.castle), f.job, 'lip contact never authorizes removal')
    f.member().say('stop')
    await f.member().ticker.tick()
    assert.deepEqual(f.inputs, [['forward', true], ['forward', false]])
    assert.deepEqual(f.edits, [])
  })
}

test('a known airborne step waits briefly without reversing and preserves the journal on timeout', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = pausedDescent(t), { bot, ctx, g } = f
  bot.entity.position = g.middle.offset(0.11, 0.45, 0.5)
  bot.entity.onGround = false
  f.tick()
  assert.equal(f.access.cooling(ctx, f.job, Date.now()), false)
  assert.ok(!bot.pathfinder.goal)
  t.mock.timers.tick(1000)
  f.tick()
  assert.equal(f.access.cooling(ctx, f.job, Date.now()), true)
  assert.deepEqual(f.look, [])
  assert.deepEqual(f.edits, [])
  assert.deepEqual(rec.read(bot, ctx.castle), f.job)
})

test('a cleaner displaced to a separate dry upper floor can rejoin without guessing a lip', async t => {
  const f = pausedDescent(t), { bot, ctx, g } = f
  const floor = g.landing.offset(-1, 0, 0)
  f.blocks.set(key(floor), 'cobblestone')
  bot.entity.position = floor.offset(0.5, 1, 0.5)
  f.tick()
  const goal = bot.pathfinder.goal
  assert.equal(key(goal), key(g.landing))
  assert.equal(bot.pathfinder.movements.strictNoBreak, true)
  assert.equal(bot.pathfinder.movements.allow1by1towers, false)
  assert.equal(ctx.fleetCastleWalk.accessReturn, f.job.id)
  bot.entity.onGround = false
  bot.pathfinder.isMoving = () => true
  f.tick()
  assert.equal(bot.pathfinder.goal, goal, 'only a still-running owned return may continue while airborne')

  bot.entity.position = g.landing.offset(0.5, 0.536, 0.5)
  bot.pathfinder.isMoving = () => false
  f.tick()
  assert.equal(bot.pathfinder.goal, goal, 'the finished horizontal goal can wait for its own landing')
  assert.equal(f.access.cooling(ctx, f.job, Date.now()), false)
  assert.deepEqual(f.inputs, [])

  bot.entity.position = g.landing.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  f.tick()
  await settle()
  assert.ok(!bot.pathfinder.goal)
  assert.deepEqual(f.look, [g.middle.offset(0.5, 2.62, 0.5)])
  assert.deepEqual(rec.read(bot, ctx.castle), f.job)
  f.member().say('stop')
  assert.deepEqual(f.edits, [])
})

for (const cause of ['outside hitbox', 'wrong side', 'changed floor', 'living blockage', 'borrowed goal', 'unowned landing fall']) {
  test(`continued cleanup holds on ${cause}`, async t => {
    const f = pausedDescent(t), { bot, ctx, g } = f
    bot.entity.position = lipPose(g.landing, g.middle, cause === 'outside hitbox' ? 0.87 : cause === 'wrong side' ? -0.6 : 0.6)
    const foreign = { x: 5, y: 65, z: 8 }
    if (cause === 'changed floor') f.blocks.set(key(g.floors[0]), 'birch_planks')
    if (cause === 'living blockage') bot.players.visitor = { entity: { type: 'player', username: 'visitor', position: g.middle.offset(0.5, 0, 0.5) } }
    if (cause === 'borrowed goal') {
      bot.pathfinder.goal = foreign
      bot.pathfinder.isMoving = () => true
    }
    if (cause === 'unowned landing fall') {
      bot.entity.position = g.landing.offset(0.5, 0.536, 0.5)
      bot.entity.onGround = false
    }
    f.tick()
    await settle()
    assert.equal(f.access.cooling(ctx, f.job, Date.now()), true)
    assert.equal(bot.pathfinder.goal, cause === 'borrowed goal' ? foreign : undefined)
    assert.deepEqual(f.look, [])
    assert.deepEqual(f.inputs, [])
    assert.deepEqual(rec.read(bot, ctx.castle), f.job)
  })
}

for (const material of ['dirt', 'birch_planks']) test(`only a planned floor retires a blocked Gothic wall jump (${material})`, async t => {
  const f = obsoleteWall(t)
  const { bot, ctx, p, blocks } = f
  fleet.retire(bot, fleet.ticketOf(ctx.castle))
  const published = fleet.publish(bot, fleet.begin(bot), { site: ctx.castle.site, rot: 1, blueprintVersion: 200006 })
  const st = ctx.castle = { ...published, phase: 'prep', blocked: {} }
  const start = p(22, 0, 36)
  const built = rec.publish(bot, st, {
    start, along: new Vec3(0, 0, 1), face: new Vec3(1, 0, 0), target: p(21, 4, 38),
    stages: Array(3).fill('air'), kit: Array(3).fill({ material: 'cobblestone', state: data.blocksByName.cobblestone.defaultState }),
  }, null)
  const job = rec.update(bot, st, built, { mode: 'use', stages: Array(3).fill('owned') })
  const { steps, landing } = rec.geometry(job)
  for (const step of steps) {
    blocks.set(key(step.pos), 'cobblestone')
    blocks.set(key(step.ref), 'cobblestone')
  }
  blocks.set(key(landing.offset(0, -1, 0)), 'diorite')
  bot.entity.position = start.offset(0.5, 0, 0.5)
  const ceiling = p(22, 5, 39)
  blocks.set(key(ceiling), material)
  await f.tick()
  assert.equal(rec.read(bot, st, job.id).mode, material === 'dirt' ? 'use' : 'clean')
  assert.equal(bot.blockAt(ceiling).name, material)
})

test('cleaned stair with its target still air yields before rebuilding for that cell', async t => {
  const f = wall(t), { bot, ctx } = f.member(), st = ctx.castle
  for (let i = 0; i < 40 && f.job()?.mode !== 'use'; i++) await f.tick()
  assert.equal(f.job().mode, 'use')
  assert.ok(rec.update(bot, st, f.job(), { mode: 'clean' }))
  for (let i = 0; i < 60 && f.job().mode !== 'finished'; i++) await f.tick()
  assert.equal(f.job().mode, 'finished')
  assert.equal(bot.blockAt(f.target).name, 'air')
  assert.ok(!castle.peek(bot, st, Date.now(), ctx).offer)
  assert.ok(castle.peek(bot, st, Date.now() + 31000, ctx).offer?.funded)
})

test('grounded cleaner can dig planned moat while a guest needs the stair', async t => {
  const f = occupiedPeerAid(t, true)
  const { bot, ctx } = f.owner
  const st = ctx.castle
  f.select(f.owner)
  bot.entity.position = f.geometry.start.offset(0.5, 0, 0.5)
  assert.ok(access.depends(bot, st, f.job))
  const choice = castle.peek(bot, st, Date.now(), ctx)
  assert.equal(choice.cell?.kind, 'dig', choice.reason)
  await f.tick()
  assert.equal(ctx.castleCell?.idx, choice.cell.idx)
  assert.equal(st.phase, 'prep')
  assert.ok(rec.protects(bot, st, f.first.pos))
})

test('a dismantled straight stair releases its gallery landing while the lower step is still owned', () => {
  const job = {
    v: 1, start: new Vec3(196, 81, 21), along: new Vec3(-1, 0, 0), face: new Vec3(0, 0, -1),
    mode: 'clean', stages: ['owned', 'owned'],
  }
  const { landing, steps } = rec.geometry(job)
  assert.equal(key(landing), '194,84,22')
  assert.ok(rec.reservations(job).has(key(landing)))
  job.stages[1] = 'restored'
  const held = rec.reservations(job)
  assert.ok(!held.has(key(landing)))
  assert.ok(!held.has(key(landing.offset(0, 1, 0))))
  assert.ok(held.has(key(job.start)))
  assert.ok(held.has(key(steps[0].pos)))
  job.stages[1] = 'removing'
  assert.ok(rec.reservations(job).has(key(landing)))
})

test('wall cleanup cooldown leaves independent roof repairs available', t => {
  const f = occupiedPeerAid(t, true)
  const { bot, ctx } = f.owner
  const st = ctx.castle
  f.select(f.owner)
  bot.entity.position = f.geometry.start.offset(0.5, 0, 0.5)
  bot.players[f.guest.bot.username].entity.position = bot.entity.position.offset(10, 0, 0)
  t.mock.method(access, 'cooling', () => true)
  const items = bot.inventory.items()
  bot.inventory.items = () => [...items, { name: 'oak_planks', count: 64 }]
  const choice = castle.peek(bot, st, Date.now(), ctx)
  assert.equal(choice.cell?.kind, 'planks', choice.reason)
  assert.equal(choice.job.id, f.job.id)
  assert.equal(st.phase, 'prep')
  assert.ok(rec.protects(bot, st, f.first.pos))
})

test('grounded cleaner can repair independent planks while a guest needs the stair', t => {
  const f = occupiedPeerAid(t, true)
  const { bot, ctx } = f.owner
  const st = ctx.castle
  f.select(f.owner)
  bot.entity.position = f.geometry.start.offset(0.5, 0, 0.5)
  assert.ok(access.depends(bot, st, f.job))
  const items = bot.inventory.items()
  bot.inventory.items = () => [...items, { name: 'oak_planks', count: 64 }]
  const choice = castle.peek(bot, st, Date.now(), ctx)
  assert.equal(choice.cell?.kind, 'planks', choice.reason)
  assert.equal(choice.job.id, f.job.id)
  assert.equal(st.phase, 'prep')
  assert.ok(rec.protects(bot, st, f.first.pos))
})

test('a distant rooftop spider cannot hold cleanup but nearby mobs and visitors still can', t => {
  const f = occupiedPeerAid(t, true)
  const { bot, ctx } = f.owner
  const st = ctx.castle
  const roof = f.geometry.start.offset(0, 15, 0)
  assert.ok(blueprint.inFootprint(st, roof))
  bot.players = {}
  const mob = { type: 'mob', name: 'spider', position: roof }
  bot.entities = { mob }
  assert.equal(access.depends(bot, st, f.job), false)
  mob.position = f.first.pos.offset(0, 1, 0)
  assert.ok(access.depends(bot, st, f.job))
  mob.position = roof
  mob.name = 'sheep'
  assert.ok(access.depends(bot, st, f.job))
  bot.entities = { visitor: { type: 'player', username: 'spider', position: roof } }
  assert.ok(access.depends(bot, st, f.job))
})

test('a suspended last wall step cannot recall a grounded worker until its start floor returns', t => {
  const f = occupiedPeerAid(t, false)
  const { bot, ctx } = f.owner
  f.select(f.owner)
  const start = f.geometry.start
  const floor = key(start.offset(0, -1, 0))
  bot.entity.position = start.offset(-2.5, -1, 0.5)
  bot.players[f.guest.bot.username].entity.position = bot.entity.position.offset(10, 0, 0)
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  f.blocks.set(floor, 'air')
  const st = ctx.castle
  for (const stage of ['removing', 'placing']) {
    assert.equal(access.suspendedStart(bot, st, { ...f.job, stages: ['owned', stage] }), false)
  }
  assert.equal(castle.peek(bot, st, Date.now(), ctx).cell?.kind, 'dig')
  for (const c of blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells) {
    if (c.kind === 'dig') st.blocked[st.blueprintVersion + ':' + c.idx] = { until: Date.now() + 60000 }
  }
  assert.equal(castle.menuFact(bot, ctx), 'blocked')
  // A worker on the canal bed can clear the next layer without leaving the moat.
  const ledge = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells.find(c => c.kind === 'dig' && c.y === st.site.y - 1)
  const id = st.blueprintVersion + ':' + ledge.idx
  const blocked = st.blocked[id]
  delete st.blocked[id]
  f.blocks.set(key(ledge), 'cobblestone')
  bot.entity.position = new Vec3(ledge.x + 1.5, ledge.y - 1, ledge.z + 0.5)
  assert.equal(castle.peek(bot, st, Date.now(), ctx).cell?.idx, ledge.idx)
  st.blocked[id] = blocked
  bot.entity.position = start.offset(-2.5, -1, 0.5)
  assert.ok(rec.protects(bot, st, f.first.pos))
  f.blocks.set(floor, 'dirt')
  assert.equal(castle.menuFact(bot, ctx), 'clear')
})
