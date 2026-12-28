'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const castle = require('../src/behaviours/castle')
const blueprint = require('../src/castle')
const { setup: setupFleet, names, owner, key, holdPrep } = require('./fixtures/fleet-castle')

const settle = () => new Promise(resolve => setImmediate(resolve))

function setup(t) {
  const { client, blocks } = setupFleet(t)
  const c = client(names[0])
  const { bot, ctx, item } = c
  const movement = bot.pathfinder.movements = { canDig: true, allow1by1towers: true, allowParkour: true }
  bot.inventory.items = () => [item, { name: 'stone_sword', count: 1 }]
  bot.pathfinder.setGoal = function (g) { this.goal = g }
  const placed = [], digs = []
  const place = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, { canPlace }) => {
    assert.ok(canPlace())
    assert.deepEqual([face.x, face.y, face.z], [0, 1, 0])
    await place(ref, face)
    placed.push(key(ref.position.plus(face)))
  }
  bot.dig = b => { digs.push(key(b.position)); throw new Error('unexpected digging') }
  bot.players[owner].entity.yaw = Math.PI
  c.say('build castle 80')
  const st = ctx.castle
  assert.ok(st.fleetId)
  assert.equal(st.rot, 0)
  assert.equal(st.blueprintVersion, 80003)
  const pos = (dx, dy, dz) => new Vec3(st.site.x + dx, st.site.y + dy, st.site.z + dz)
  // These worlds test held prep: each blocker stays a prep cell in backoff.
  const put = (p, name) => {
    holdPrep(st, p, name !== 'air')
    blocks.set(key(p), name)
  }
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  // Isolate the observed upright rather than requiring a full grade course.
  for (const c of cells) {
    if (c.dy === 0 && c.kind === 'stone') st.blocked[`80003:${c.idx}`] = { until: Infinity, why: 'no safe route' }
  }
  const blocker = pos(27, 0, 5)
  put(blocker, 'grass_block')
  const lower = pos(14, 0, 21), upper = pos(14, 1, 21), next = pos(14, 2, 21)
  const stand = pos(14, 0, 22)
  for (const p of [lower, upper, next]) {
    assert.equal(at.get(key(p)).kind, 'stone')
  }
  const feet = p => { bot.entity.position = p.offset(0.5, 0, 0.5) }
  const tick = async () => {
    const action = (await c.ticker.tick()).decision?.action
    await settle()
    return action
  }
  return { bot, ctx, st, movement, placed, digs, at, blocker, lower, upper, next, stand, pos, put, feet, tick, ticker: c.ticker }
}

function bedDepartureWorld(t, turned = false) {
  const f = setup(t)
  const bed = f.pos(15, 0, 20)
  const landing = turned ? bed.offset(0, 0, -1) : bed.offset(1, 0, 0)
  const registry = require('minecraft-data')('26.1.2')
  const Block = require('prismarine-block')(registry)
  const read = f.bot.blockAt.bind(f.bot)
  f.bot.blockAt = p => {
    const b = read(p)
    const properties = b.name === 'black_bed' ? { part: p.equals(bed) ? 'foot' : 'head', facing: turned ? 'east' : 'south', occupied: false } : {}
    const exact = Block.fromProperties(registry.blocksByName[b.name].id, properties, 0)
    exact.position = b.position
    return exact
  }
  f.put(bed, 'black_bed')
  f.put(turned ? bed.offset(1, 0, 0) : bed.offset(0, 0, 1), 'black_bed')
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const p = bed.offset(dx, 0, dz)
    if (!p.equals(landing)) f.put(p.offset(0, 1, 0), 'bedrock')
  }
  f.put(bed.offset(0, -1, 0), 'grass_block')
  f.put(landing.offset(0, -1, 0), 'grass_block')
  f.bot.inventory.items = () => [{ name: 'diamond_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }, { name: 'bread', count: 16 }]
  f.bot.supportsGuardedDig = true
  f.bot.entity.onGround = true
  f.bot.entity.position = bed.offset(0.5, 0.5625, 0.5)
  return { ...f, bed, landing }
}

for (const orientation of ['forward', 'turned']) {
  test('held fleet prep can leave a ' + orientation + ' bed without a funded work option', async t => {
    const f = bedDepartureWorld(t, orientation === 'turned')
    assert.equal(await f.tick(), 'castle')
    const walk = f.ctx.fleetCastleWalk
    assert.ok(walk?.bedDeparture)
    assert.equal(walk.goal, f.bot.pathfinder.goal)
    assert.deepEqual([walk.goal.x, walk.goal.y, walk.goal.z], [f.landing.x, f.landing.y, f.landing.z])
    assert.equal(f.movement.canDig, false)
    assert.equal(f.movement.allow1by1towers, false)
    assert.equal(f.movement.allowParkour, false)

    f.bot.entity.position = f.landing.offset(0.5, 0.15, 0.5)
    f.bot.entity.onGround = false
    assert.equal(await f.tick(), 'castle')
    assert.equal(f.bot.pathfinder.goal, walk.goal)
    f.feet(f.landing)
    f.bot.entity.onGround = true
    assert.equal(await f.tick(), 'castle')
    assert.equal(f.ctx.fleetCastleWalk, null)
    assert.equal(f.bot.pathfinder.goal, null)
    assert.equal(f.bot.blockAt(f.bed).name, 'black_bed')
    assert.deepEqual(f.digs, [])
    assert.deepEqual(f.placed, [])
  })
}

for (const refuse of ['sleeping', 'non-bed slab', 'occupied landing', 'unsafe drop', 'blocked swept headroom', 'airborne', 'owned goal']) {
  test('fleet prep declines a bed departure with ' + refuse, async t => {
    const f = bedDepartureWorld(t)
    let foreign
    if (refuse === 'sleeping') f.bot.isSleeping = true
    if (refuse === 'non-bed slab') {
      f.put(f.bed, 'stone_slab')
      f.bot.entity.position = f.bed.offset(0.5, 0.5, 0.5)
    }
    if (refuse === 'occupied landing') f.bot.players.peer = { entity: { position: f.landing.offset(0.5, 0, 0.5) } }
    if (refuse === 'unsafe drop') for (let dy = -1; dy >= -3; dy--) f.put(f.landing.offset(0, dy, 0), 'air')
    if (refuse === 'blocked swept headroom') f.put(f.landing.offset(0, 2, 0), 'bedrock')
    if (refuse === 'airborne') f.bot.entity.onGround = false
    if (refuse === 'owned goal') {
      f.bot.entity.onGround = false
      await f.tick()
      f.bot.entity.onGround = true
      foreign = { x: 5, y: 64, z: 5 }
      f.bot.pathfinder.setGoal(foreign)
      f.bot.pathfinder.isMoving = () => true
    }
    await f.tick()
    assert.equal(f.ctx.fleetCastleWalk?.bedDeparture, undefined)
    if (foreign) assert.equal(f.bot.pathfinder.goal, foreign)
    assert.deepEqual(f.digs, [])
    assert.deepEqual(f.placed, [])
  })
}

for (const stop of ['changed floor', 'flat order']) {
  test('a ' + stop + ' preempts the owned bed waypoint', async t => {
    const f = bedDepartureWorld(t)
    await f.tick()
    const walk = f.ctx.fleetCastleWalk
    assert.ok(walk?.bedDeparture)
    if (stop === 'changed floor') f.put(f.landing.offset(0, -1, 0), 'air')
    else {
      f.bot.players[owner].entity.position = f.bot.entity.position.offset(3, 0, 0)
      assert.match(f.ticker.setFlat({ radius: 64, explicit: true, by: owner }), /^scanning/)
    }
    if (stop === 'flat order') assert.equal(await f.tick(), 'flat')
    else await f.tick()
    assert.equal(f.bot.pathfinder.goal, null)
    assert.equal(f.ctx.fleetCastleWalk, null)
    assert.equal(f.bot.blockAt(f.bed).name, 'black_bed')
    assert.deepEqual(f.digs, [])
    assert.deepEqual(f.placed, [])
  })
}

test('a creeper flee takes over the bed departure goal', async t => {
  const f = bedDepartureWorld(t)
  await f.tick()
  const walk = f.ctx.fleetCastleWalk
  assert.ok(walk?.bedDeparture)
  f.bot.entities = { 1: { id: 1, name: 'creeper', type: 'mob', height: 1.7, position: f.bed.offset(-3.5, 0, 0.5) } }
  assert.equal(await f.tick(), 'flee')
  assert.equal(f.ctx.fleetCastleWalk, null)
  assert.ok(f.bot.pathfinder.goal)
  assert.notEqual(f.bot.pathfinder.goal, walk.goal)
  assert.equal(f.bot.blockAt(f.bed).name, 'black_bed')
  assert.deepEqual(f.digs, [])
  assert.deepEqual(f.placed, [])
})

function bedEdgeWorld(t, turned = false) {
  const f = bedDepartureWorld(t, turned)
  const edge = f.landing, away = edge.minus(f.bed)
  const landing = edge.plus(away)
  const across = new Vec3(away.z, 0, away.x)
  f.put(landing.offset(0, -1, 0), 'grass_block')
  for (const sign of [-1, 1]) f.put(edge.plus(across.scaled(sign)).offset(0, 2, 0), 'bedrock')
  f.bot.entity.position = edge.offset(0.5 - away.x * 0.4, 0.5625, 0.5 - away.z * 0.4)
  return { ...f, edge, away, landing }
}

for (const orientation of ['forward', 'turned']) {
  test('fleet prep leaves a ' + orientation + ' bed edge with positive hitbox contact', async t => {
    const f = bedEdgeWorld(t, orientation === 'turned')
    assert.equal(f.bot.blockAt(f.edge).name, 'air')
    assert.equal(await f.tick(), 'castle')
    const walk = f.ctx.fleetCastleWalk
    assert.ok(walk?.bedDeparture && walk.bedSupport.p.equals(f.bed))
    assert.equal(walk.goal, f.bot.pathfinder.goal)
    assert.deepEqual([walk.goal.x, walk.goal.y, walk.goal.z], [f.landing.x, f.landing.y, f.landing.z])
    assert.equal(f.movement.canDig, false)
    assert.equal(f.movement.allow1by1towers, false)
    assert.equal(f.movement.allowParkour, false)

    f.feet(f.landing)
    assert.equal(await f.tick(), 'castle')
    assert.equal(f.ctx.fleetCastleWalk, null)
    assert.equal(f.bot.pathfinder.goal, null)
    assert.equal(f.bot.blockAt(f.bed).name, 'black_bed')
    assert.deepEqual(f.digs, [])
    assert.deepEqual(f.placed, [])
  })
}

for (const obstacle of ['no bed contact', 'occupied landing', 'missing lower floor']) {
  test('fleet prep declines a bed edge with ' + obstacle, async t => {
    const f = bedEdgeWorld(t)
    if (obstacle === 'no bed contact') f.bot.entity.position = f.bot.entity.position.plus(f.away.scaled(0.25))
    if (obstacle === 'occupied landing') f.bot.players.peer = { entity: { position: f.landing.offset(0.5, 0, 0.5) } }
    if (obstacle === 'missing lower floor') f.put(f.edge.offset(0, -1, 0), 'air')
    await f.tick()
    assert.ok(!f.ctx.fleetCastleWalk?.bedSupport)
    assert.deepEqual(f.digs, [])
    assert.deepEqual(f.placed, [])
  })
}

test('a funded castle cannot route from a bed edge until its owned departure arrives', async t => {
  const f = bedEdgeWorld(t)
  f.bot.inventory.items = () => [
    { name: 'diamond_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
    { name: 'bread', count: 16 }, { name: 'cobblestone', count: 120 },
  ]
  const target = [...f.at.values()].find(c => c.kind === 'stone' && c.dy === 1 && c.x >= f.edge.x + 7 && c.z === f.edge.z)
  assert.ok(target)
  for (const cell of f.at.values()) if (cell.kind === 'stone' && cell.idx !== target.idx) {
    f.st.blocked[f.st.blueprintVersion + ':' + cell.idx] = { until: Infinity }
  }
  f.put(new Vec3(target.x, target.y - 1, target.z), 'cobblestone')

  f.bot.targetDigBlock = { position: f.pos(6, 0, 5), name: 'dirt' }
  assert.equal(await f.tick(), 'castle')
  assert.ok(!f.ctx.fleetCastleWalk)
  assert.ok(!f.bot.pathfinder.goal)
  assert.equal(f.ctx.castlePrep.departure, null)
  assert.ok(!f.ctx.castlePrep.stoneWalkArea)

  f.bot.targetDigBlock = null
  assert.equal(await f.tick(), 'castle')
  const walk = f.ctx.fleetCastleWalk
  assert.ok(walk?.bedSupport)
  assert.deepEqual([walk.goal.x, walk.goal.y, walk.goal.z], [f.landing.x, f.landing.y, f.landing.z])
  assert.equal(f.ctx.castlePrep.departure, null)
  f.feet(f.landing)
  assert.equal(await f.tick(), 'castle')
  assert.equal(f.ctx.fleetCastleWalk, null)
  assert.equal(f.bot.pathfinder.goal, null)

  assert.equal(await f.tick(), 'castle')
  assert.equal(f.ctx.fleetCastleWalk?.stone, target.idx)
  assert.equal(f.ctx.fleetCastleWalk.goal, f.bot.pathfinder.goal)
  assert.equal(f.bot.blockAt(f.bed).name, 'black_bed')
  assert.deepEqual(f.digs, [])
  assert.deepEqual(f.placed, [])
})

for (const stop of ['changed contact bed', 'flat order']) {
  test('a ' + stop + ' cancels the exact bed edge waypoint', async t => {
    const f = bedEdgeWorld(t)
    await f.tick()
    const walk = f.ctx.fleetCastleWalk
    assert.ok(walk?.bedSupport)
    if (stop === 'changed contact bed') f.put(f.bed, 'red_bed')
    else {
      f.bot.players[owner].entity.position = f.bot.entity.position.offset(3, 0, 0)
      assert.match(f.ticker.setFlat({ radius: 64, explicit: true, by: owner }), /^scanning/)
    }
    if (stop === 'flat order') assert.equal(await f.tick(), 'flat')
    else await f.tick()
    assert.notEqual(f.bot.pathfinder.goal, walk.goal)
    assert.equal(f.ctx.fleetCastleWalk, null)
    assert.deepEqual(f.digs, [])
    assert.deepEqual(f.placed, [])
  })
}

test('held fleet prep places successive planned stones from lower, settled footing', async t => {
  const f = setup(t)
  f.put(f.lower, 'cobblestone')
  f.feet(f.pos(14, 0, 13))
  assert.equal(castle.menuFact(f.bot, f.ctx), 'clear')
  assert.match(f.st.status, /protected yard/)
  assert.equal(await f.tick(), 'castle')
  assert.equal(f.ctx.fleetCastleWalk.goal.y, f.st.site.y, 'the next course is reachable from the lower course')
  assert.equal(f.movement.canDig, false)
  assert.equal(f.movement.allow1by1towers, false)
  assert.deepEqual(f.placed, [])

  f.feet(f.stand)
  assert.equal(await f.tick(), 'castle')
  assert.deepEqual(f.placed, [key(f.upper)])
  assert.equal(f.bot.blockAt(f.next).name, 'air')
  assert.equal(f.st.phase, 'prep')

  // The next top face is above a pair of eyes at grade. A peer-laid
  // adjacent foundation gives this bot a higher, still settled stance.
  await f.tick()
  assert.deepEqual(f.ctx.castleWord.prepBlocker, { prep: 'protected', placement: 'no-connected-stance', gate: 'no-connected-stance-with-a-clear-support-face' })
  assert.deepEqual(f.placed, [key(f.upper)])
  const step = f.pos(13, 0, 21)
  f.put(step, 'cobblestone')
  f.feet(step.offset(0, 1, 0))
  assert.equal(await f.tick(), 'castle')
  assert.deepEqual(f.placed, [key(f.upper), key(f.next)])
  assert.equal(f.bot.blockAt(f.blocker).name, 'grass_block')
  assert.equal(f.ctx.castle, f.st)
  assert.equal(f.st.phase, 'prep')
  assert.deepEqual(f.digs, [])
  assert.ok(f.st.progress.done >= 2)
  assert.ok(!f.bot.chats.some(m => m.includes('site ready')))

  f.put(f.blocker, 'air')
  f.st.blocked = {}
  for (let i = 0; i < 4 && f.st.phase === 'prep'; i++) await f.tick()
  assert.equal(f.st.phase, 'body')
  assert.equal(f.ctx.castle, f.st)
})

test('fleet prep can inspect placement during a goal-less wall descent', t => {
  const f = setup(t)
  f.put(f.lower, 'cobblestone')
  f.feet(f.pos(14, 0, 13))
  f.bot.pathfinder.setGoal(null)
  f.ctx.fleetCastleWalk = { project: f.st, gen: require('../src/step').stepGen(f.ctx), goal: null, access: true, stone: -1 }
  const result = castle.peek(f.bot, f.st, Date.now(), f.ctx)
  assert.ok(result.waiting)
  assert.equal(result.independent?.cell?.idx, f.at.get(key(f.upper)).idx)
})

async function fundedWallWalk(t) {
  const f = setup(t)
  const cell = f.pos(14, 3, 21)
  // A three-high wall has clear standing space on top, disconnected from grade.
  // A settled two-block column three blocks away has a one-step stone approach.
  const ledge = f.pos(13, 1, 19), step = f.pos(13, 0, 18)
  for (const [x, z, height] of [[14, 21, 3], [13, 19, 2], [13, 18, 1]]) {
    for (let dy = 0; dy < height; dy++) f.put(f.pos(x, dy, z), 'cobblestone')
  }
  for (const c of f.at.values()) if (c.kind === 'stone' && key(c) !== key(cell)) {
    f.st.blocked[`80003:${c.idx}`] = { until: Infinity, why: 'fixture' }
  }
  f.feet(step.offset(0, 0, -3))
  assert.equal(await f.tick(), 'castle')
  const walk = f.ctx.fleetCastleWalk
  assert.ok(walk?.goal)
  assert.deepEqual([walk.goal.x, walk.goal.y, walk.goal.z], [ledge.x, ledge.y + 1, ledge.z])
  return { f, walk, ledge, cell }
}

test('a fence fetch between stone walks does not restart the same approach budget', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, walk } = await fundedWallWalk(t)
  for (const delay of [31000, 155000]) {
    f.bot.pathfinder.setGoal(null)
    f.ctx.stepGen = (f.ctx.stepGen || 0) + 2
    t.mock.timers.tick(delay)
    await f.tick()
    await f.tick()
    if (delay === 31000) assert.equal(key(f.bot.pathfinder.goal || {}), key(walk.goal))
  }
  assert.equal(f.bot.pathfinder.goal, null)
})

test('top masonry avoids the same failed walk after the cell pause, then retries', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { f, walk } = await fundedWallWalk(t)
  assert.ok(!walk.sideStone)
  const moves = f.ctx.stoneApproaches.moves
  moves.push({ ...moves[0] })
  f.bot.pathfinder.setGoal(null)
  await f.tick()
  await f.tick()
  assert.equal(f.bot.pathfinder.goal, null)
  t.mock.timers.tick(61000)
  await f.tick()
  assert.notEqual(key(f.bot.pathfinder.goal || {}), key(walk.goal))
  t.mock.timers.tick(120000)
  await f.tick()
  assert.equal(key(f.bot.pathfinder.goal || {}), key(walk.goal))
})

test('a funded wall cell uses a connected non-adjacent stance and rechecks the support ray after equip', async t => {
  const { f, ledge, cell } = await fundedWallWalk(t)
  assert.equal(f.movement.canDig, false)
  assert.equal(f.movement.allow1by1towers, false)
  const stand = ledge.offset(0, 1, 0)
  f.feet(stand)
  const obstruction = f.pos(14, 3, 20)
  const old = f.bot.equip
  f.bot.equip = async (...args) => { await old(...args); f.put(obstruction, 'stone') }
  await f.tick()
  assert.deepEqual(f.placed, [])
  f.bot.equip = old
  f.put(obstruction, 'air')
  await f.tick()
  assert.deepEqual(f.placed, [key(cell)])
  assert.equal(f.st.phase, 'prep')
  assert.deepEqual(f.digs, [])
})

test('held fleet prep skips missing, wrong, or unresolved supports in other stone columns', async t => {
  const f = setup(t)
  f.put(f.upper, 'cobblestone') // The next course still lacks the chain to settled ground.
  const wrong = f.pos(13, 0, 21)
  f.put(wrong, 'chest')
  const held = f.pos(15, 0, 21)
  f.put(held, 'cobblestone')
  const obstruction = held.offset(0, 1, 0)
  while (f.at.has(key(obstruction))) obstruction.y++
  f.put(obstruction, 'grass_block')
  f.feet(f.stand)
  assert.equal(castle.menuFact(f.bot, f.ctx), 'blocked')
  await f.tick()
  assert.deepEqual(f.placed, [])
  assert.deepEqual(f.digs, [])
  assert.equal(f.bot.blockAt(f.next).name, 'air')
  assert.equal(f.bot.blockAt(wrong.offset(0, 1, 0)).name, 'air')
  assert.equal(f.bot.blockAt(held.offset(0, 1, 0)).name, 'air')
  assert.equal(f.bot.blockAt(wrong).name, 'chest')
  assert.equal(f.bot.blockAt(obstruction).name, 'grass_block')
  assert.equal(f.st.phase, 'prep')
})

test('held fleet prep selects again when a target changes after goal facts', async t => {
  const f = setup(t)
  f.put(f.lower, 'cobblestone')
  f.feet(f.stand)
  for (const cell of f.at.values()) {
    if (cell.kind === 'stone' && key(cell) !== key(f.upper)) {
      f.st.blocked[`${f.st.blueprintVersion}:${cell.idx}`] = { until: Infinity, why: 'fixture' }
    }
  }
  const goal = require('../src/goal')
  const decide = goal.decide
  const switchTarget = t.mock.method(goal, 'decide', async (...args) => {
    const decision = await decide(...args)
    if (decision.action === 'castle') f.put(f.upper, 'chest')
    return decision
  })
  const equip = t.mock.method(f.bot, 'equip')
  assert.equal(await f.tick(), 'castle')
  assert.equal(f.bot.blockAt(f.upper).name, 'chest')
  assert.equal(equip.mock.callCount(), 0)
  assert.deepEqual(f.placed, [])
  assert.deepEqual(f.digs, [])

  switchTarget.mock.restore()
  f.put(f.upper, 'air')
  assert.equal(await f.tick(), 'castle')
  assert.deepEqual(f.placed, [key(f.upper)])
})

test('protected grading below a dry stance does not hold supported masonry in another column', async t => {
  const f = setup(t)
  f.bot.entity.onGround = true
  const ledge = f.pos(14, 0, 23)
  const adjacent = f.pos(14, 0, 24)
  assert.ok(!f.at.has(key(ledge)) && !f.at.has(key(adjacent)))
  f.put(ledge, 'grass_block')
  f.put(adjacent, 'grass_block')
  f.put(f.lower, 'cobblestone')
  f.put(f.upper, 'cobblestone')
  const other = f.pos(15, 2, 21)
  assert.equal(f.at.get(key(other)).kind, 'stone')
  f.put(other.offset(0, -2, 0), 'cobblestone')
  f.put(other.offset(0, -1, 0), 'cobblestone')
  for (const c of f.at.values()) if (c.kind === 'stone' && ![key(f.next), key(other)].includes(key(c))) {
    f.st.blocked[`80003:${c.idx}`] = { until: Infinity, why: 'fixture' }
  }
  const blockAt = f.bot.blockAt.bind(f.bot)
  f.bot.blockAt = p => {
    const b = blockAt(p)
    if (b.boundingBox === 'block' && b.name !== 'farmland') b.shapes = [[0, 0, 0, 1, 1, 1]]
    return b
  }
  f.feet(ledge.offset(0, 1, 0))
  const before = castle.progressByKind(f.bot, f.st).stone.done
  const equip = f.bot.equip
  f.bot.equip = async () => { f.put(ledge, 'farmland') }
  assert.equal(await f.tick(), 'castle')
  assert.deepEqual(f.placed, [], 'equipping must not reuse a vanished full-block stance')
  f.bot.equip = equip
  f.put(ledge, 'grass_block')
  assert.equal(await f.tick(), 'castle')
  assert.equal(await f.tick(), 'castle')
  assert.deepEqual(new Set(f.placed), new Set([key(f.next), key(other)]))
  assert.equal(castle.progressByKind(f.bot, f.st).stone.done, before + 2)
  assert.equal(f.st.phase, 'prep')
  assert.equal(f.bot.blockAt(ledge).name, 'grass_block')
  assert.equal(f.bot.blockAt(adjacent).name, 'grass_block')
  assert.equal(f.bot.blockAt(f.blocker).name, 'grass_block')
  assert.deepEqual(f.digs, [])
})

function sideWorld(t, raised, side = 1) {
  const f = setup(t)
  const { bot, pos, put, at, st } = f
  const cell = pos(raised ? 15 : 14, raised ? 3 : 2, 21)
  const ref = cell.offset(side, 0, 0)
  const stand = pos(cell.x - st.site.x - side, raised ? 1 : 0, raised ? 23 : 22)
  assert.equal(at.get(key(ref)).kind, 'stone')
  assert.equal(at.get(key(cell)).kind, 'stone')
  for (const c of at.values()) {
    if (c.kind === 'stone' && key(c) !== key(cell)) st.blocked[`${st.blueprintVersion}:${c.idx}`] = { until: Infinity }
  }
  for (let dy = 0; dy < cell.y - st.site.y; dy++) put(new Vec3(cell.x, st.site.y + dy, cell.z), 'cobblestone')
  for (let dy = 0; dy <= cell.y - st.site.y; dy++) put(new Vec3(ref.x, st.site.y + dy, ref.z), 'cobblestone')
  if (raised) {
    put(stand.offset(0, -1, 0), 'grass_block')
    put(stand.offset(0, -1, 1), 'grass_block')
  }
  const blockAt = bot.blockAt.bind(bot)
  const { blocksByName } = require('minecraft-data')('26.1.2')
  bot.blockAt = p => {
    const b = blockAt(p)
    if (['leaf_litter', 'fern'].includes(b.name)) b.boundingBox = blocksByName[b.name].boundingBox
    b.shapes = b.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
    b.stateId = blocksByName[b.name]?.defaultState
    return b
  }
  bot.entity.onGround = true
  f.feet(stand)
  bot.equip = async item => { bot.heldItem = item }
  const place = async (support, face, { canPlace }) => {
    assert.equal(key(support.position), key(ref))
    assert.deepEqual([face.x, face.y, face.z], [-side, 0, 0])
    if (!canPlace()) return false
    assert.equal(bot.blockAt(cell).name, 'air')
    bot.placed.push(cell)
    put(cell, bot.heldItem.name)
    bot.heldItem.count--
    return true
  }
  bot.placeBlock = place
  return { ...f, cell, ref, stand, place }
}

test('one ticker records castle prep timings for facts and execution separately', async t => {
  const f = sideWorld(t, false)
  const { client } = require('../src/metrics')
  const metric = client.register.getSingleMetric('idkcraft_bot_work_tick_stage_duration_seconds')
  const counts = async () => Object.fromEntries((await metric.get()).values
    .filter(v => v.metricName.endsWith('_count')).map(v => [v.labels.stage, v.value]))
  const before = await counts()
  assert.equal(await f.tick(), 'castle')
  assert.deepEqual(f.bot.placed, [f.cell])
  const after = await counts()
  for (const prefix of ['facts:castle', 'executor:castle']) {
    for (const scope of ['prep_targets', 'fleet_prep_choice', 'independent_structure', 'side_masonry', 'wall_access']) {
      const label = prefix + ':' + scope
      assert.equal(after[label] - (before[label] || 0), 1, label)
    }
  }
  for (const scope of ['menu_site', 'progress_read']) {
    const label = 'facts:castle:' + scope
    assert.equal(after[label] - (before[label] || 0), 1, label)
  }
  // The confirmed placement requests a progress refresh on the next tick.
  await f.tick()
  const refreshed = (await counts())['facts:castle:progress_read']
  assert.equal(refreshed - after['facts:castle:progress_read'], 1)
  await f.tick()
  assert.equal((await counts())['facts:castle:progress_read'], refreshed)
})

for (const raised of [false, true]) {
  test(`held fleet prep lays supported masonry from a horizontal face on ${raised ? 'a raised terrace' : 'level ground'}`, async t => {
    const f = sideWorld(t, raised)
    assert.equal(await f.tick(), 'castle')
    assert.deepEqual(f.bot.placed, [f.cell])
    assert.equal(f.bot.blockAt(f.cell).name, 'cobblestone')
    assert.equal(f.bot.heldItem.count, 127)
    assert.equal(f.bot.blockAt(f.blocker).name, 'grass_block')
    assert.deepEqual(f.digs, [])
  })
}

for (const [cover, raised, side] of [['leaf_litter', false, 1], ['leaf_litter', true, -1], ['fern', true, 1]]) {
  test(`horizontal masonry from ${cover} on a ${raised ? 'raised' : 'level'} stance facing ${side > 0 ? 'east' : 'west'}`, async t => {
    const f = sideWorld(t, raised, side)
    f.put(f.stand, cover)
    f.bot.entity.onGround = false
    await f.tick()
    assert.deepEqual(f.bot.placed, [], 'the body must land before placement')

    f.bot.entity.onGround = true
    assert.equal(await f.tick(), 'castle')
    assert.deepEqual(f.bot.placed, [f.cell])
    assert.equal(f.bot.blockAt(f.stand).name, cover)
    assert.equal(f.bot.blockAt(f.blocker).name, 'grass_block')
    assert.deepEqual(f.digs, [])
  })
}

test('horizontal masonry rechecks cover and occupancy immediately before clicking', async t => {
  const f = sideWorld(t, true)
  f.put(f.stand, 'leaf_litter')
  const read = f.bot.blockAt
  let waterlogged = false
  f.bot.blockAt = p => {
    const block = read(p)
    if (key(p) === key(f.stand)) block.getProperties = () => ({ waterlogged })
    return block
  }
  const checks = []
  f.bot.placeBlock = async (ref, face, { canPlace }) => {
    checks.push(canPlace())
    waterlogged = true
    checks.push(canPlace())
    waterlogged = false
    f.put(f.stand, 'stone')
    checks.push(canPlace())
    f.put(f.stand, 'leaf_litter')
    f.bot.players.Visitor = { entity: { position: f.stand.offset(0.5, 0, 0.5) } }
    checks.push(canPlace())
    return f.place(ref, face, { canPlace })
  }
  assert.equal(await f.tick(), 'castle')
  assert.deepEqual(checks, [true, false, false, false])
  assert.deepEqual(f.bot.placed, [])
  assert.equal(f.bot.heldItem.count, 128)
  assert.deepEqual(f.digs, [])
})

for (const changed of ['reference', 'target', 'footing', 'owner']) {
  test(`horizontal masonry rechecks ${changed} after preparing the click`, async t => {
    const f = sideWorld(t, false)
    let prepared = false
    f.bot.placeBlock = async (ref, face, options) => {
      await settle()
      prepared = true
      if (changed === 'reference') f.put(f.ref, 'andesite')
      if (changed === 'target') f.put(f.cell, 'dirt')
      if (changed === 'footing') f.put(f.stand.offset(0, -1, 0), 'air')
      if (changed === 'owner') f.ticker.stop()
      assert.equal(await f.place(ref, face, options), false)
    }
    assert.equal(await f.tick(), 'castle')
    await settle()
    assert.ok(prepared)
    assert.deepEqual(f.bot.placed, [])
    assert.equal(f.bot.heldItem.count, 128)
  })
}

for (const missing of ['planned masonry', 'spendable stock']) {
  test(`horizontal masonry holds without ${missing}`, async t => {
    const f = sideWorld(t, false)
    if (missing === 'planned masonry') f.put(f.ref, 'oak_planks')
    else f.bot.inventory.items()[0].count = 24
    await f.tick()
    assert.equal(f.bot.blockAt(f.cell).name, 'air')
    assert.equal(f.ctx.fleetCastleWalk?.sideStone, undefined)
    assert.deepEqual(f.digs, [])
  })
}

for (const superseded of [false, true]) {
  test(`a flat order clears a side-masonry walk and ${superseded ? 'preserves a newer native goal' : 'stops its exact native goal'}`, async t => {
    const f = sideWorld(t, false)
    f.feet(f.pos(8, 0, 23))
    assert.equal(await f.tick(), 'castle')
    const walk = f.ctx.fleetCastleWalk
    assert.ok(walk?.sideStone)
    assert.equal(f.bot.pathfinder.goal, walk.goal)
    assert.equal(f.movement.canDig, false)
    f.bot.pathfinder.isMoving = () => !!f.bot.pathfinder.goal
    const newerGoal = superseded ? { x: 1, y: 64, z: 1 } : null
    if (newerGoal) f.bot.pathfinder.setGoal(newerGoal)
    f.bot.players[owner].entity.position = f.bot.entity.position.offset(3, 0, 0)
    assert.match(f.ticker.setFlat({ radius: 64, explicit: true, by: owner }), /^scanning/)
    assert.equal(await f.tick(), 'flat')
    assert.equal(f.ctx.fleetCastleWalk, null)
    assert.equal(f.bot.pathfinder.goal, newerGoal)
    assert.deepEqual(f.bot.placed, [])
  })
}

test('upper stone rechecks support and live stance before sending a placement', async t => {
  const f = setup(t)
  f.put(f.lower, 'cobblestone')
  f.feet(f.stand)
  const equip = Promise.withResolvers()
  f.bot.equip = () => equip.promise
  await f.tick()
  assert.ok(f.ctx.placeInFlight)
  f.put(f.lower, 'chest')
  equip.resolve()
  await settle()
  assert.deepEqual(f.placed, [], 'race during equip never calls placeBlock')

  f.put(f.lower, 'cobblestone')
  f.bot.heldItem = { name: 'cobblestone' }
  let checked = false
  f.bot.placeBlock = (ref, face, { canPlace }) => {
    assert.equal(key(ref.position), key(f.lower))
    assert.equal(canPlace(), true)
    f.put(f.lower, 'andesite')
    assert.equal(canPlace(), false, 'the clicked reference was replaced')
    f.put(f.lower, 'cobblestone')
    f.put(f.stand.offset(0, 1, 0), 'grass_block')
    assert.equal(canPlace(), false, 'the feet column lost its headroom')
    f.put(f.stand.offset(0, 1, 0), 'air')
    f.bot.players.Visitor = { entity: { position: f.stand.offset(0.5, 0, 0.5) } }
    assert.equal(canPlace(), false, 'another player took the stance')
    checked = true
    throw Object.assign(new Error('superseded'), { code: 'STALE_INTERACTION' })
  }
  await f.tick()
  assert.ok(checked)
  assert.deepEqual(f.placed, [])
  assert.deepEqual(f.digs, [])
  assert.equal(f.st.phase, 'prep')
})

test('held prep replaces only ground-level short grass and builds on the verified stone', async t => {
  const f = setup(t)
  const cell = f.pos(21, 0, 21), upper = cell.offset(0, 1, 0), floor = cell.offset(0, -1, 0)
  const beside = cell.offset(1, 0, 0)
  assert.equal(f.at.get(key(cell)).kind, 'stone')
  assert.equal(f.at.get(key(upper)).kind, 'stone')
  delete f.st.blocked[`80003:${f.at.get(key(cell)).idx}`]
  f.feet(cell.offset(0, 0, 1))
  f.put(floor, 'grass_block')
  f.put(beside, 'short_grass')
  f.put(cell, 'short_grass')

  const registry = require('minecraft-data')('26.1.2')
  const read = f.bot.blockAt.bind(f.bot)
  let unloaded = false, collidingGrass = false
  f.bot.blockAt = p => {
    if (unloaded && key(p) === key(cell)) return null
    const b = read(p)
    b.boundingBox = collidingGrass && key(p) === key(cell) ? 'block' : registry.blocksByName[b.name].boundingBox
    return b
  }
  const equip = Promise.withResolvers()
  f.bot.equip = () => equip.promise
  const clicks = [], lateChecks = []
  f.bot.placeBlock = async (ref, face, { canPlace }) => {
    if (!canPlace()) return
    const dest = ref.position.plus(face)
    if (key(dest) === key(cell)) {
      for (const swap of ['oak_planks', 'chest', 'fern']) {
        f.put(cell, swap)
        lateChecks.push(canPlace())
      }
      f.put(cell, 'short_grass')
      unloaded = true
      lateChecks.push(canPlace())
      unloaded = false
      f.bot.players.Visitor = { entity: { position: cell.offset(0.5, 0, 0.5) } }
      lateChecks.push(canPlace())
      delete f.bot.players.Visitor
      f.bot.entities = { sheep: { name: 'sheep', type: 'mob', position: cell } }
      lateChecks.push(canPlace())
      f.bot.entities = {}
      f.put(floor, 'dirt')
      lateChecks.push(canPlace())
      f.put(floor, 'grass_block')
      assert.ok(canPlace())
    }
    clicks.push([key(ref.position), face.toArray(), key(dest), f.bot.blockAt(dest).name])
    f.put(dest, 'andesite')
  }
  assert.equal(castle.menuFact(f.bot, f.ctx), 'clear')
  await f.tick()
  assert.equal(key(f.ctx.castleFlight.cell), key(cell))
  f.put(cell, 'torch') // an empty collision box alone must never pass the final guard
  equip.resolve()
  await settle()
  assert.deepEqual(clicks, [])

  for (const veto of ['fern', 'tall_grass', 'torch', 'water', 'chest', 'oak_planks']) {
    f.put(cell, veto)
    assert.equal(castle.menuFact(f.bot, f.ctx), 'blocked', veto)
  }
  f.put(cell, 'short_grass')
  collidingGrass = true
  assert.equal(castle.menuFact(f.bot, f.ctx), 'blocked')
  collidingGrass = false
  unloaded = true
  assert.equal(castle.menuFact(f.bot, f.ctx), 'blocked')
  unloaded = false
  f.bot.players.Visitor = { entity: { position: cell.offset(0.5, 0, 0.5) } }
  assert.equal(castle.menuFact(f.bot, f.ctx), 'blocked')
  delete f.bot.players.Visitor
  f.bot.entities = { sheep: { name: 'sheep', type: 'mob', position: cell } }
  assert.equal(castle.menuFact(f.bot, f.ctx), 'blocked')
  f.bot.entities = {}
  await f.tick()
  assert.deepEqual(lateChecks, Array(7).fill(false))
  assert.deepEqual(clicks, [[key(floor), [0, 1, 0], key(cell), 'short_grass']])
  f.put(upper, 'short_grass')
  assert.equal(castle.menuFact(f.bot, f.ctx), 'blocked')
  await f.tick()
  assert.equal(clicks.length, 1)
  f.put(upper, 'air')
  await f.tick()
  assert.deepEqual(clicks[1], [key(cell), [0, 1, 0], key(upper), 'air'])
  for (const p of [cell, upper]) assert.equal(f.bot.blockAt(p).name, 'andesite')
  assert.equal(f.bot.blockAt(beside).name, 'short_grass')
  assert.equal(f.bot.blockAt(f.blocker).name, 'grass_block')
  assert.equal(f.st.phase, 'prep')
  assert.deepEqual(f.digs, [])
})

test('a peer closing the approach invalidates the cached connection before issuing a walk', t => {
  const f = setup(t)
  const stance = require('../src/fleet-stone-stance')
  const s = f.pos(13, 0, 18)
  const mid = s.offset(0, 0, 1)
  const end = mid.offset(0, 0, 1)
  const safe = (bot, p) => p.x === s.x && p.y === s.y && p.z >= s.z && p.z <= end.z && bot.blockAt(p).name === 'air'
  const start = s.offset(0.5, 0, 0.5)
  const area = stance.connected(f.bot, {}, start, safe, f.st.site, { w: 56, d: 49 })
  assert.ok(stance.routeClear(f.bot, area, start, end, safe))
  f.put(mid, 'cobblestone')
  assert.equal(stance.routeClear(f.bot, area, start, end, safe), false)
})

test('a third masonry trip still yields with intervening goals and slow walks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = sideWorld(t, false)
  for (const z of [21, 22, 21, 22, 21]) {
    f.feet(f.pos(7, 0, z))
    f.bot.pathfinder.setGoal(null)
    await f.tick()
    if (z === 22) f.ctx.stoneApproaches.moves.push({ key: 'other', at: Date.now() })
    t.mock.timers.tick(5000)
  }
  assert.equal(f.bot.pathfinder.goal, null)
  const hold = f.st.blocked[`${f.st.blueprintVersion}:${f.at.get(key(f.cell)).idx}`]
  assert.equal(hold.tries, 0)
  assert.ok(hold.until > Date.now())
})

test('repeated alternating masonry goals yield the cell without retiring it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = sideWorld(t, false)
  const goals = []
  for (const z of [21, 22, 21, 22, 21]) {
    f.feet(f.pos(7, 0, z))
    f.bot.pathfinder.setGoal(null)
    await f.tick()
    const goal = f.bot.pathfinder.goal
    if (goal) goals.push(key(goal))
  }
  assert.notEqual(goals[0], goals[1])
  assert.deepEqual(goals, [goals[0], goals[1], goals[0], goals[1]])
  const hold = f.st.blocked[`${f.st.blueprintVersion}:${f.at.get(key(f.cell)).idx}`]
  assert.equal(hold.tries, 0)
  assert.ok(hold.until > Date.now())
  assert.deepEqual(f.bot.placed, [])
  // A different support face still sends Baritone to the same tile.
  f.ctx.hiddenStoneStands.at(-1).support = undefined
  t.mock.timers.tick(61000)
  await f.tick()
  assert.notEqual(key(f.bot.pathfinder.goal || {}), goals[0])
})

test('side masonry does not walk back into the same voxel when its ledge hides the face', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = sideWorld(t, false)
  const landing = f.cell.offset(0, 2, -1)
  for (let dy = 1; dy <= 4; dy++) f.put(landing.offset(0, -dy, 0), 'grass_block')
  const start = landing.offset(0, 0, -1)
  f.put(start.offset(0, -1, 0), 'grass_block')
  f.feet(start)
  await f.tick()
  assert.equal(key(f.ctx.fleetCastleWalk.goal), key(landing))
  f.ctx.lastPathStatus = 'success'
  f.bot.pathfinder.isMoving = () => false
  f.bot.entity.position = landing.offset(0.5, 0, 0.2)
  const stance = require('../src/fleet-stone-stance')
  const face = f.cell.minus(f.ref)
  assert.ok(stance.seesFace(f.bot, landing.offset(0.5, 0, 0.5), f.ref, face))
  assert.ok(!stance.seesFace(f.bot, f.bot.entity.position, f.ref, face))
  // Hide the upper side edge too, then reopen it for the later approach.
  f.put(f.cell.offset(0, 1, 0), 'stone')
  await f.tick()
  assert.notEqual(key(f.ctx.fleetCastleWalk?.goal || {}), key(landing))
  assert.deepEqual(f.bot.placed, [])
  await f.tick()
  assert.notEqual(key(f.ctx.fleetCastleWalk?.goal || {}), key(landing))
  // Another task can take the builder off the ledge between scans.
  t.mock.timers.tick(60000)
  f.feet(start)
  await f.tick()
  assert.notEqual(key(f.ctx.fleetCastleWalk?.goal || {}), key(landing))
  f.put(f.cell.offset(0, 1, 0), 'air')
  t.mock.timers.tick(60000)
  f.feet(landing)
  // At the centre the upper face also becomes visible off-centre.
  f.bot.placeBlock = async (ref, face, options) => {
    if (!options.topCursor) return f.place(ref, face, options)
    assert.equal(key(ref.position), key(f.cell.offset(0, -1, 0)))
    assert.equal(face.y, 1)
    assert.ok(options.canPlace())
    f.put(f.cell, f.bot.heldItem.name)
    f.bot.placed.push(f.cell)
  }
  await f.tick()
  assert.deepEqual(f.bot.placed, [f.cell])
})

for (const offset of [0, 0.17]) test(`two-block terrace exposes a verified top corner at offset ${offset}`, async t => {
  const f = sideWorld(t, false)
  const stand = f.cell.offset(0, 2, -1)
  f.put(stand.offset(0, -1, 0), 'grass_block')
  f.put(stand.offset(0, -2, 0), 'dirt')
  f.feet(stand)
  f.bot.entity.position.z -= offset
  const stance = require('../src/fleet-stone-stance')
  assert.equal(stance.seesTop(f.bot, f.bot.entity.position, f.cell), false)
  let clicked = false
  f.bot.placeBlock = async (ref, face, { canPlace, topCursor }) => {
    assert.equal(key(ref.position), key(f.cell.offset(0, -1, 0)))
    assert.equal(face.y, 1)
    assert.ok(stance.seesTop(f.bot, f.bot.entity.position, f.cell, topCursor))
    assert.ok(canPlace())
    f.put(f.cell.offset(0, 1, 0), 'stone')
    assert.equal(canPlace(), false)
    clicked = true
  }
  await f.tick()
  assert.ok(clicked)
  assert.deepEqual(f.digs, [])
})

test('a moving builder keeps its stone goal while jumping between steps', async t => {
  const { f, walk, ledge } = await fundedWallWalk(t)
  f.feet(ledge.offset(0, 0.2, -2))
  f.bot.entity.onGround = false
  f.bot.pathfinder.isMoving = () => true
  await f.tick()
  assert.equal(f.bot.pathfinder.goal, walk.goal)
  f.feet(ledge.offset(0, 1, 0))
  f.bot.entity.onGround = true
  f.bot.pathfinder.isMoving = () => false
  await f.tick()
  assert.equal(f.bot.pathfinder.goal, null)
})

test('off-centre terrace landing uses the visible upper edge of a masonry side', async t => {
  const f = sideWorld(t, false)
  const stand = f.cell.offset(0, 2, -1)
  f.put(stand.offset(0, -1, 0), 'grass_block')
  f.put(stand.offset(0, -2, 0), 'dirt')
  f.feet(stand)
  f.bot.entity.position.z -= 0.35
  const stance = require('../src/fleet-stone-stance')
  let clicked = false
  f.bot.placeBlock = async (ref, face, { canPlace, sideCursor }) => {
    assert.equal(stance.seesFace(f.bot, f.bot.entity.position, ref.position, face), false)
    assert.ok(stance.seesFace(f.bot, f.bot.entity.position, ref.position, face, sideCursor))
    assert.ok(canPlace())
    f.put(stand.offset(0, -1, 0), 'air')
    assert.equal(canPlace(), false)
    clicked = true
  }
  await f.tick()
  assert.ok(clicked)
  assert.deepEqual(f.digs, [])
})
