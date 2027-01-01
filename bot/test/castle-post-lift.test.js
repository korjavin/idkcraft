'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const castle = require('../src/behaviours/castle')
const blueprint = require('../src/castle')
const { trackPlaced, installDigGuard } = require('../src/behaviours/util')

function fixture(t) {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  const st = { site: { x: 8, y: 65, z: -12 }, rot: 2, blueprintVersion: 3, phase: 'complete', blocked: {} }
  const ctx = { castle: st, work: true, step: 'castle', stepStatus: 'running', body: { owner: 'work' } }
  const blocks = new Map(), column = {}, actions = []
  const key = p => [p.x, p.y, p.z].join(',')
  const names = { fence: 'oak_fence', stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', door: 'oak_door', torch: 'torch', chest: 'chest' }
  for (const c of blueprint.absPlan(st.site, 2, 3).cells) blocks.set(key(c), names[c.kind] || 'air')
  for (let y = 69; y <= 75; y++) blocks.set(`12,${y},5`, 'oak_planks')
  const kit = { name: 'dirt', count: 16 }
  const bot = {
    game: { dimension: 'overworld' }, health: 20, supportsGuardedDig: true,
    entity: { position: new Vec3(10.5, 65, 5.5), onGround: true },
    inventory: { items: () => [kit] },
    pathfinder: { goal: null, setGoal(g) { this.goal = g }, isMoving: () => false },
    world: {
      getColumnAt: () => column,
      raycast(eye, dir) {
        for (let i = 0; i < 4.4; i += 0.02) {
          const p = eye.plus(dir.scaled(i)).floored()
          if (bot.blockAt(p).name !== 'air') return { position: p }
        }
      },
    },
    blockAt(p) {
      const name = blocks.get(key(p)) || (p.y < 65 ? 'grass_block' : 'air')
      const stateId = ['air', 'dirt', 'oak_planks', 'grass_block'].indexOf(name)
      return { position: new Vec3(p.x, p.y, p.z), name, stateId, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    equip: async it => { bot.heldItem = it },
    setControlState(k, on) {
      if (k !== 'jump') return
      bot.entity.onGround = !on
      bot.entity.position.y = on ? bot.entity.position.y + 1.15 : Math.floor(bot.entity.position.y)
    },
    placeBlock: async (ref, face, { canPlace }) => {
      const p = ref.position.plus(face)
      if (!canPlace()) throw Error('cancelled')
      actions.push('place ' + key(p))
      const before = bot.blockAt(p)
      blocks.set(key(p), 'dirt')
      bot.emit('blockPlaced', before, bot.blockAt(p))
      kit.count--
    },
    dig: async (b, _, face, canDig, guard) => {
      if (!canDig() || (guard && !guard.consume())) throw Error('cancelled')
      actions.push('dig ' + key(b.position))
      blocks.set(key(b.position), 'air')
      if (b.name === 'dirt') bot.entity.position.y--
    },
    chat() {}, clearControlStates() {},
  }
  Object.setPrototypeOf(bot, new (require('node:events').EventEmitter)())
  trackPlaced(bot, ctx)
  installDigGuard(bot, ctx)
  castle.manualTidy(st, true)
  const tick = async () => {
    castle(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { bot, st, ctx, actions, tick, blocks }
}

test('manual tidy climbs the clear outer bank, cuts the actual post and descends one owned block at a time', async t => {
  const { bot, tick, actions } = fixture(t)
  for (let i = 0; i < 20; i++) await tick()
  assert.deepEqual(actions.slice(0, 6), Array.from({ length: 6 }, (_, i) => `place 10,${65 + i},5`))
  assert.deepEqual(actions.slice(6, 13).sort(), Array.from({ length: 7 }, (_, i) => `dig 12,${69 + i},5`))
  assert.deepEqual(actions.slice(13), Array.from({ length: 6 }, (_, i) => `dig 10,${70 - i},5`))
  assert.equal(bot.entity.position.y, 65)
})

test('a potato waits for the jump, then owns the hand until the bite finishes', async t => {
  const { bot, ctx, tick, actions } = fixture(t)
  const { eatReflex } = require('../src/reflexes')
  const kit = bot.inventory.items()[0]
  bot.inventory.items = () => [kit, { name: 'potato', count: 2 }]
  bot.food = 16
  let swallow
  bot.consume = () => new Promise(resolve => { swallow = resolve })
  const place = bot.placeBlock
  let release
  bot.placeBlock = async (...args) => {
    await new Promise(resolve => { release = resolve })
    return place(...args)
  }
  await tick()
  assert.equal(ctx.placeInFlight, true)
  assert.equal(eatReflex(bot, ctx), false)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(eatReflex(bot, ctx), true)
  await tick()
  assert.equal(bot.heldItem.name, 'potato')
  assert.equal(ctx.placeInFlight, false)
  assert.deepEqual(actions, ['place 10,65,5'])
  swallow()
  await new Promise(resolve => setImmediate(resolve))
  bot.placeBlock = place
  await tick()
  assert.deepEqual(actions, ['place 10,65,5', 'place 10,66,5'])
})

for (const why of ['hurt', 'hungry', 'hung']) test('a lift never blocks a meal when ' + why, async t => {
  const { bot, ctx } = fixture(t)
  bot.inventory.items = () => [{ name: 'potato', count: 1 }]
  bot.food = why === 'hungry' ? 5 : 16
  if (why === 'hurt') bot.health = 12
  bot.consume = async () => {}
  ctx.castleFlight = { lift: true, since: Date.now() - (why === 'hung' ? 4000 : 0) }
  assert.equal(require('../src/reflexes').eatReflex(bot, ctx), true)
  await new Promise(resolve => setImmediate(resolve))
})

test('failed post sightline turns around and cleans the six receipts without another climb', async t => {
  const { bot, tick, actions } = fixture(t)
  bot.world.raycast = () => null
  for (let i = 0; i < 14; i++) await tick()
  assert.equal(actions.length, 12)
  assert.ok(actions.every(a => a.includes(' 10,')))
  assert.equal(bot.entity.position.y, 65)
})

for (const why of ['cancel', 'dimension', 'stale owner', 'occupied']) test('no click after equip on ' + why, async t => {
  const { bot, st, tick, actions, ctx } = fixture(t)
  bot.equip = async it => {
    bot.heldItem = it
    if (why === 'cancel') castle.manualTidy(st, false)
    if (why === 'dimension') bot.game.dimension = 'the_nether'
    if (why === 'stale owner') ctx.body.owner = 'fight'
    if (why === 'occupied') bot.players = { visitor: { entity: { position: bot.entity.position.clone() } } }
  }
  await tick()
  assert.ok(bot.heldItem)
  assert.deepEqual(actions, [])
  assert.equal(bot.entity.onGround, true)
})

for (const why of ['moved', 'support changed', 'lost receipt', 'ground removed', 'wrong chunk']) test('refuses descent on ' + why, async t => {
  const { bot, tick, ctx, actions, blocks } = fixture(t)
  await tick()
  assert.equal(actions.length, 1)
  ctx.stepGen = 1
  if (why === 'moved') bot.entity.position.x++
  if (why === 'support changed') blocks.set('10,65,5', 'oak_planks')
  if (why === 'lost receipt') ctx.placedByBot.clear()
  if (why === 'ground removed') blocks.set('10,64,5', 'air')
  if (why === 'wrong chunk') bot.world.getColumnAt = () => ({})
  await tick()
  assert.deepEqual(actions, ['place 10,65,5'])
})

test('interrupted work returning to its landing descends without further climbing', async t => {
  const { tick, actions, ctx } = fixture(t)
  await tick()
  await tick()
  ctx.stepGen = 1
  await tick()
  await tick()
  assert.deepEqual(actions, ['place 10,65,5', 'place 10,66,5', 'dig 10,66,5', 'dig 10,65,5'])
})

test('cancel releases jump immediately and revokes an in-flight placement', async t => {
  const { bot, st, tick, actions } = fixture(t)
  let resume
  bot.placeBlock = async (ref, face, { canPlace }) => {
    await new Promise(resolve => { resume = resolve })
    if (canPlace()) actions.push('late placement')
  }
  await tick()
  assert.equal(bot.entity.onGround, false)
  castle.manualTidy(st, false)
  assert.equal(bot.entity.onGround, true)
  resume()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(actions, [])
  assert.equal(bot.listenerCount('blockPlaced'), 0)
})

test('inventory and landing without a placement receipt never authorize another jump or descent', async t => {
  const { bot, tick, actions } = fixture(t)
  bot.emit = () => {}
  await tick()
  await tick()
  assert.deepEqual(actions, ['place 10,65,5'])
})

test('a later visit reaches the single high plank left by the interrupted sweep', async t => {
  const { bot, tick, actions, blocks } = fixture(t)
  for (let y = 69; y <= 75; y++) if (y !== 73) blocks.delete(`12,${y},5`)
  for (let i = 0; i < 13; i++) await tick()
  assert.ok(actions.includes('dig 12,73,5'))
  assert.equal(actions.length, 9)
  assert.equal(bot.entity.position.y, 65)
})

test('a lone high plank near other construction stays intact', async t => {
  const { tick, actions, blocks } = fixture(t)
  for (let y = 69; y <= 75; y++) if (y !== 73) blocks.delete(`12,${y},5`)
  blocks.set('14,73,5', 'oak_planks')
  for (let i = 0; i < 8; i++) await tick()
  assert.deepEqual(actions, [])
})

for (const scenario of ['clear', 'blind', 'snack', 'reassigned', 'bystander', 'idle', 'soil', 'hole']) test('exterior tower lift clears its own column when ' + scenario, async t => {
  const blind = scenario === 'blind'
  const reassigned = ['reassigned', 'bystander', 'idle', 'soil', 'hole'].includes(scenario)
  const { bot, st, ctx, actions, blocks } = fixture(t)
  blocks.clear()
  st.blueprintVersion = blueprint.lighthouseVersion(92)
  st.site = { x: 8, y: 65, z: -12 }
  const visit = {}, jobs = []
  const list = Array.from({ length: 7 }, (_, i) => ({ x: 10, y: 71 + i, z: 5, sweepName: 'cobblestone' }))
  list.push({ x: 10, y: 74, z: 6, sweepName: 'diorite' }, { x: 10, y: 75, z: 6, sweepName: 'granite' })
  for (const c of list) blocks.set([c.x, c.y, c.z].join(','), c.sweepName)
  const hooks = {
    current: () => true,
    released: () => scenario === 'reassigned' && actions.length >= 3,
    post: (p, name) => bot.blockAt(p).name === name,
    dirt: () => bot.inventory.items()[0].count - 8,
    flight: (kind, run) => jobs.push(run(() => true)),
    progress() {},
  }
  assert.ok(require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit, list, hooks))
  assert.equal(bot.pathfinder.goal.tidyWalk, true)
  if (blind) bot.world.raycast = () => null
  const { x, y, z } = bot.pathfinder.goal
  bot.entity.position = new Vec3(x + 0.5, y, z + 0.5)
  for (let i = 0; i < 30 && visit.lift; i++) {
    if (scenario === 'snack' && [3, 8, 18].includes(i)) {
      ctx.eatInFlight = true
      visit.lift()
      assert.equal(jobs.length, 0, 'wait while eating during ascent, cutting and descent')
      ctx.eatInFlight = false
    }
    if (i === 3 && ['soil', 'hole'].includes(scenario)) {
      blocks.set([x, y - 1, z].join(','), scenario === 'soil' ? 'dirt' : 'air')
      if (scenario === 'hole') {
        visit.lift()
        await Promise.all(jobs)
        assert.equal(actions.length, 3, 'missing landing stops descent')
        return
      }
    }
    if (i === 3 && scenario === 'idle') {
      const { idleRunGuard, IDLE_RUN_MS } = require('../src/step')
      idleRunGuard(bot, ctx, 0)
      assert.equal(idleRunGuard(bot, ctx, IDLE_RUN_MS, visit.retreat), false)
      assert.equal(ctx.stepStatus, 'running')
    }
    if (i === 3 && scenario === 'bystander') {
      assert.equal(visit.aloft(), true)
      bot.entities = { cow: { name: 'cow', position: new Vec3(x + 1.8, y, z + 0.5) } }
    }
    visit.lift()
    await Promise.all(jobs.splice(0))
  }
  if (scenario === 'soil') {
    assert.equal(blocks.get([x, y - 1, z].join(',')), 'dirt', 'ground untouched')
    blocks.delete([x, y - 1, z].join(','))
  }
  assert.equal(visit.lift, null)
  assert.equal(bot.entity.position.y, 65)
  assert.equal(actions.filter(a => a.startsWith('place')).length, reassigned ? 3 : 8)
  assert.equal([...blocks.values()].filter(n => n === 'dirt').length, 0)
  assert.equal([...blocks.values()].filter(n => n === 'cobblestone').length, blind || reassigned ? 7 : 0)
  assert.equal([...blocks.values()].filter(n => n === 'diorite' || n === 'granite').length, blind || reassigned ? 2 : 0)
})

test('one tall exterior pass clears widely separated bands and removes every lift step', async t => {
  const { bot, st, ctx, actions, blocks } = fixture(t)
  blocks.clear()
  st.blueprintVersion = blueprint.lighthouseVersion(92)
  st.site = { x: 8, y: 65, z: -12 }
  bot.inventory.items()[0].count = 64
  const visit = {}, jobs = []
  const list = [72, 81, 92, 103, 116].map(y => ({ x: 10, y, z: 5, sweepName: 'cobblestone' }))
  for (const c of list) blocks.set([c.x, c.y, c.z].join(','), c.sweepName)
  const removed = []
  const hooks = {
    current: () => true,
    post: (p, name) => bot.blockAt(p).name === name,
    dirt: () => bot.inventory.items()[0].count - 8,
    flight: (kind, run) => jobs.push(run(() => true)),
    progress(p) { removed.push(p.y) },
  }
  assert.ok(require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit, list, hooks))
  const { x, y, z } = bot.pathfinder.goal
  bot.entity.position = new Vec3(x + 0.5, y, z + 0.5)
  for (let i = 0; i < 120 && visit.lift; i++) {
    visit.lift()
    await Promise.all(jobs.splice(0))
  }
  assert.deepEqual(removed, [116, 103, 92, 81, 72])
  assert.equal(visit.lift, null)
  assert.equal(bot.entity.position.y, 65)
  assert.equal(actions.filter(a => a.startsWith('place')).length, 47)
  assert.equal([...blocks.values()].filter(n => n === 'dirt').length, 0)
})

test('a remaining pair above water can be cut from a short dry lift with complete descent', async t => {
  const { bot, st, ctx, blocks } = fixture(t)
  blocks.clear()
  st.blueprintVersion = blueprint.lighthouseVersion(92)
  st.site = { x: -36, y: 65, z: -12 }
  const visit = {}, jobs = [], removed = []
  const list = [[-42, 80, -18], [-40, 79, -17]].map(([x, y, z]) => ({ x, y, z, sweepName: 'cobblestone' }))
  for (const c of list) blocks.set([c.x, c.y, c.z].join(','), c.sweepName)
  for (let x = -46; x <= -36; x++) for (let z = -22; z <= -13; z++) blocks.set([x, 64, z].join(','), 'water')
  const hooks = {
    current: () => true,
    post: (p, name) => bot.blockAt(p).name === name,
    dirt: () => bot.inventory.items()[0].count - 4,
    flight: (kind, run) => jobs.push(run(() => true)),
    progress(p) { removed.push(p.y) },
  }
  const start = cells => require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit, cells, hooks)
  assert.equal(start(list), false)
  blocks.set('-42,64,-16', 'grass_block')
  assert.equal(start(list.slice(0, 1)), false)
  bot.inventory.items()[0].count = 24
  const raised = height => list.map(c => ({ ...c, y: c.y + height }))
  for (const c of raised(2)) blocks.set([c.x, c.y, c.z].join(','), c.sweepName)
  assert.equal(start(raised(2)), false, 'a 13-step pair stays out of scope')
  for (const c of raised(2)) blocks.delete([c.x, c.y, c.z].join(','))
  assert.equal(start(list), true)
  bot.entity.position = new Vec3(-41.5, 65, -15.5)
  for (let i = 0; i < 36 && visit.lift; i++) {
    visit.lift()
    await Promise.all(jobs.splice(0))
  }
  assert.deepEqual(removed, [79, 80])
  assert.equal(bot.entity.position.y, 65)
  assert.equal([...blocks.values()].includes('dirt'), false)
})

for (const jam of ['none', 'once', 'persistent', 'cleanup', 'upper', 'facade', 'spire', 'shade', 'slope', 'wide']) test('Gothic lift removes suspended blocks and all supports, scenario=' + jam, async t => {
  const { bot, st, ctx, blocks, actions } = fixture(t)
  blocks.clear()
  Object.assign(st, { site: { x: 0, y: 65, z: 0 }, blueprintVersion: 200006, rot: 1, phase: 'prep', fleetProject: true })
  const visit = {}, jobs = [], removed = []
  const upper = jam === 'upper'
  const spire = jam === 'spire' || jam === 'shade' || jam === 'slope' || jam === 'wide'
  if (jam === 'wide') {
    for (let x = 21; x <= 29; x++) for (let z = 16; z <= 24; z++) {
      blocks.set([x, 65, z].join(','), 'grass_block')
      if (Math.abs(x - 25) < 4 && Math.abs(z - 20) < 4) blocks.set([x, 66, z].join(','), 'stone')
    }
  }
  if (jam === 'slope') {
    for (let x = 22; x <= 28; x++) for (let z = 17; z <= 23; z++) {
      for (let y = 65; y <= 67; y++) blocks.set([x, y, z].join(','), 'grass_block')
    }
  }
  const heights = spire ? [109] : jam === 'facade' ? [85] : upper ? [98, 101, 102] : jam === 'cleanup' ? [84, 85, 86] : [71, 72, 73]
  const list = heights.map(y => ({ x: spire ? 25 : upper ? (y === 98 ? 56 : 55) : 29, y, z: spire ? 20 : upper ? 34 : 26, prep: 'log', sweepName: 'oak_log' }))
  for (const c of list) blocks.set([c.x, c.y, c.z].join(','), c.sweepName)
  const hooks = {
    current: () => true,
    post: (p, name) => bot.blockAt(p).name === name,
    dirt: () => bot.inventory.items()[0].count - 8,
    flight: (kind, run) => jobs.push(run(() => true)),
    progress(p) { removed.push(p.y) },
  }
  const start = () => require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit, list, hooks)
  assert.equal(start(), false, 'ordinary exterior cleanup cannot modify a castle site')
  if (spire || upper || jam === 'cleanup' || jam === 'facade') {
    bot.inventory.items()[0].count = spire ? 48 : upper ? 41 : 25
    hooks.cleanup = true
    assert.equal(start(), false, 'cleanup requires completed construction')
    st.phase = 'complete'
    for (const c of list) {
      delete c.prep
      if (spire || jam === 'facade') c.facade = true
      c.sweepName = 'tuff'
      blocks.set([c.x, c.y, c.z].join(','), c.sweepName)
    }
  } else hooks.prep = true
  assert.ok(start())
  if (jam === 'cleanup') {
    const first = bot.pathfinder.goal
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    bot.pathfinder.setGoal(null)
    now += 31000
    visit.lift()
    assert.equal(visit.lift, null)
    for (const k of Object.keys(visit)) delete visit[k]
    assert.equal(start(), false, 'do not walk back into the same failed approach')
    now += 120001
    assert.ok(start())
    assert.equal(bot.pathfinder.goal.x, first.x)
  }
  if (jam === 'once') {
    const control = bot.setControlState
    bot.setControlState = (k, on) => {
      if (on && bot.entity.position.y === 68) {
        bot.setControlState = control
        return
      }
      control(k, on)
    }
  }
  if (jam === 'persistent') {
    const first = bot.pathfinder.goal
    bot.entity.position = new Vec3(first.x + 0.5, first.y, first.z + 0.5)
    const control = bot.setControlState
    bot.setControlState = (k, on) => {
      if (on && bot.entity.position.y === 68) return
      control(k, on)
    }
    for (let i = 0; i < 24 && visit.lift; i++) {
      visit.lift()
      await Promise.all(jobs.splice(0))
    }
    assert.equal(bot.entity.position.y, 65)
    assert.equal(actions.filter(a => a.startsWith('place ')).length, 3)
    assert.equal([...blocks.values()].includes('dirt'), false)
    bot.setControlState = control
    for (const k of Object.keys(visit)) delete visit[k]
    assert.ok(start())
    assert.ok(bot.pathfinder.goal, 'retry must walk to another safe column')
    assert.notDeepEqual([bot.pathfinder.goal.x, bot.pathfinder.goal.z], [first.x, first.z])
  }
  const goal = bot.pathfinder.goal
  assert.ok(blueprint.inFootprint(st, goal))
  bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  const floor = [goal.x, goal.y - 1, goal.z].join(',')
  for (let i = 0; i < 120 && visit.lift; i++) {
    if (jam === 'shade' && i === 6) blocks.set(floor, 'dirt')
    visit.lift()
    await Promise.all(jobs.splice(0))
  }
  if (jam === 'shade') {
    assert.equal(blocks.get(floor), 'dirt')
    blocks.delete(floor)
  }
  assert.deepEqual(removed.sort((a, b) => a - b), heights)
  assert.equal(bot.entity.position.y, jam === 'slope' ? 68 : jam === 'wide' ? 66 : 65)
  assert.ok(actions.some(a => a.startsWith('place ')))
  assert.equal([...blocks.values()].includes('dirt'), false)
})

test('four-worker prep reserves overhead cuts for the equipped last worker even with the second underground', t => {
  const prior = process.env.BOT_FLEET
  t.after(() => { if (prior === undefined) delete process.env.BOT_FLEET; else process.env.BOT_FLEET = prior })
  const { bot, st, ctx, blocks } = fixture(t)
  blocks.clear()
  Object.assign(st, { site: { x: 0, y: 65, z: 0 }, blueprintVersion: 200006, rot: 1, phase: 'prep', fleetProject: true })
  const cells = [71, 72, 73].map(y => ({ x: 29, y, z: 26, prep: 'log' }))
  for (const c of cells) blocks.set([c.x, c.y, c.z].join(','), 'oak_log')
  process.env.BOT_FLEET = 'a,b,c,d'
  t.mock.method(require('../src/fleet-castle'), 'isCurrent', () => true)
  const start = username => {
    bot.username = username
    return castle.startPrepLift(bot, ctx, st, { cells }, Date.now())
  }
  for (const name of ['a', 'b', 'c']) assert.equal(start(name), false)
  assert.ok(start('d'))
})

test('prep lift opens only a wild dry leaf on the ray to a mandatory log and descends', async t => {
  const { bot, st, ctx, blocks } = fixture(t)
  blocks.clear()
  Object.assign(st, { site: { x: 0, y: 65, z: 0 }, blueprintVersion: 200006, rot: 1, phase: 'prep', fleetProject: true })
  const visit = {}, jobs = [], removed = []
  const list = [{ x: 29, y: 73, z: 26, prep: 'log', sweepName: 'oak_log' }]
  blocks.set('29,73,26', 'oak_log')
  for (let x = 28; x <= 30; x++) for (let z = 25; z <= 27; z++) blocks.set([x, 72, z].join(','), 'oak_leaves')
  const read = bot.blockAt
  const props = { persistent: true, distance: 1, waterlogged: false }
  bot.blockAt = p => { const b = read(p); if (b.name === 'oak_leaves') b.getProperties = () => props; return b }
  const start = () => require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit, list, {
    prep: true, current: () => true, post: (p, name) => bot.blockAt(p).name === name,
    dirt: () => bot.inventory.items()[0].count - 8, flight: (kind, run) => jobs.push(run(() => true)), progress(p) { removed.push(p.y) },
  })
  assert.equal(start(), false)
  Object.assign(props, { persistent: false, waterlogged: true })
  assert.equal(start(), false)
  props.waterlogged = false
  assert.ok(start())
  const goal = bot.pathfinder.goal
  bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  for (let i = 0; i < 24 && visit.lift; i++) {
    visit.lift()
    await Promise.all(jobs.splice(0))
  }
  assert.deepEqual(removed, [72, 73])
  assert.equal(bot.entity.position.y, 65)
  assert.equal([...blocks.values()].includes('dirt'), false)
})

test('prep reaches the underside of a suspended oak from the only adjacent shaft', async t => {
  const { bot, st, ctx, blocks } = fixture(t)
  blocks.clear()
  Object.assign(st, { site: { x: 143, y: 64, z: -13 }, blueprintVersion: 200006, rot: 1, phase: 'prep', fleetProject: true })
  const visit = {}, jobs = [], removed = []
  const list = [{ x: 199, y: 76, z: 27, prep: 'log', sweepName: 'oak_log' }]
  for (let x = 196; x <= 202; x++) for (let z = 24; z <= 30; z++) blocks.set([x, 64, z].join(','), 'stone')
  blocks.set('198,64,27', 'air')
  blocks.set('198,75,27', 'oak_leaves')
  blocks.set('199,76,27', 'oak_log')
  assert.ok(require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit, list, {
    prep: true, current: () => true, post: (p, name) => bot.blockAt(p).name === name,
    dirt: () => bot.inventory.items()[0].count - 8, flight: (kind, run) => jobs.push(run(() => true)), progress(p) { removed.push(p.y) },
  }))
  bot.entity.position = new Vec3(198.5, 64, 27.5)
  for (let i = 0; i < 32 && visit.lift; i++) {
    visit.lift()
    await Promise.all(jobs.splice(0))
  }
  assert.deepEqual(removed, [76])
  assert.equal(bot.entity.position.y, 64)
  assert.equal(blocks.get('198,75,27'), 'oak_leaves')
  assert.equal([...blocks.values()].includes('dirt'), false)
})

for (const offset of [0, 0.2]) test('prep reaches suspended birch from diagonal shaft offset=' + offset, async t => {
  const { bot, st, ctx, blocks } = fixture(t)
  blocks.clear()
  Object.assign(st, { site: { x: 143, y: 64, z: -13 }, blueprintVersion: 200006, rot: 1, phase: 'prep', fleetProject: true })
  const visit = {}, jobs = [], removed = []
  const list = [{ x: 159, y: 71, z: 73, prep: 'log', sweepName: 'birch_log' }]
  for (let x = 156; x <= 162; x++) for (let z = 70; z <= 76; z++) blocks.set([x, 64, z].join(','), 'stone')
  blocks.set('160,64,72', 'air')
  blocks.set('159,70,72', 'birch_leaves')
  blocks.set('160,70,73', 'birch_leaves')
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (b.name === 'birch_leaves') b.getProperties = () => ({ persistent: false, waterlogged: false })
    return b
  }
  bot.entity.position = new Vec3(160.5 + offset, 64, 72.5)
  blocks.set('159,71,73', 'birch_log')
  assert.ok(require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit, list, {
    prep: true, current: () => true, post: (p, name) => bot.blockAt(p).name === name,
    dirt: () => bot.inventory.items()[0].count - 8, flight: (kind, run) => jobs.push(run(() => true)), progress(p) { removed.push(p.y) },
  }))
  await Promise.all(jobs.splice(0))
  for (let i = 0; i < 32 && visit.lift; i++) {
    visit.lift()
    await Promise.all(jobs.splice(0))
  }
  assert.deepEqual(removed, offset ? [70, 71] : [71])
  assert.equal(bot.entity.position.y, 64)
  assert.equal(blocks.get('159,70,72'), 'birch_leaves')
  assert.equal([...blocks.values()].includes('dirt'), false)
})

for (const [x, z, y, fx, fz, fy] of [[168, 23, 106, 165, 23, 91], [198, 43, 104, 196, 41, 96]]) {
  test('Gothic facade lift uses the planned roof at ' + fx + ',' + fz + ' and removes every support', async t => {
    const { bot, st, ctx, blocks } = fixture(t)
    blocks.clear()
    Object.assign(st, { site: { x: 143, y: 64, z: -13 }, blueprintVersion: 200006, rot: 1, fleetProject: 23 })
    const floor = [fx, fy, fz].join(',')
    const target = [x, y, z].join(',')
    const jobs = [], visit = {}
    blocks.set(target, 'cobblestone')
    const start = () => require('../src/behaviours/castle-post-lift').startTower(bot, ctx, st, visit,
      [{ x, y, z, facade: true, sweepName: 'cobblestone' }], {
        cleanup: true, current: () => true,
        post: (p, name) => bot.blockAt(p).name === name,
        dirt: () => bot.inventory.items()[0].count - 8,
        flight: (kind, run) => jobs.push(run(() => true)), progress() {},
      })
    bot.inventory.items()[0].count = 18
    blocks.set(floor, 'chest')
    assert.equal(start(), false)
    blocks.set(floor, 'oak_planks')
    assert.equal(start(), true)
    const goal = bot.pathfinder.goal
    assert.deepEqual([goal.x, goal.y, goal.z], [fx, fy + 1, fz])
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    bot.pathfinder.setGoal(null)
    now += 31000
    visit.lift()
    assert.equal(visit.lift, null)
    now += 120001
    for (const k of Object.keys(visit)) delete visit[k]
    assert.equal(start(), false, 'avoid repeating the failed roof approach from below')
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
    bot.entity.position.x += 2
    assert.equal(start(), true, 'resume when already on the roof')
    bot.entity.position.x -= 2
    for (let i = 0; i < 50 && visit.lift; i++) {
      visit.lift()
      await Promise.all(jobs.splice(0))
    }
    assert.equal(blocks.get(target), 'air')
    assert.equal(blocks.get(floor), 'oak_planks')
    assert.equal(bot.entity.position.y, fy + 1)
    assert.equal([...blocks.values()].includes('dirt'), false)
  })
}
