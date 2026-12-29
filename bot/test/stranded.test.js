'use strict'
const test = require('node:test')
const assert = require('node:assert')
const stranded = require('../src/stranded')

// A 1x1 pillar of dirt from y=60..69, ground at y<60 everywhere, bot at y=70.
function world(extra = {}) {
  return (x, y, z) => {
    const k = `${x},${y},${z}`
    if (k in extra) return extra[k]
    if (x === 0 && z === 0 && y >= 60 && y < 70) return 'dirt'
    return y < 60 ? 'stone' : 'air'
  }
}
function mkBot(w, pos) {
  const calls = { dig: 0, forward: null }
  const bot = {
    entity: { position: { ...pos } },
    blockAt: (v) => { const n = w(v.x, v.y, v.z); return { name: n, position: v, boundingBox: n === 'air' || n === 'water' ? 'empty' : 'block' } },
    dig: async () => { calls.dig++ },
    lookAt: async () => {},
    setControlState: (n, v) => { if (n === 'forward') calls.forward = v },
  }
  return { bot, calls }
}

test('h0lo.53: still 5 min on a pillar digs down, logs mode, backs off pillar_up', () => {
  const { bot } = mkBot(world(), { x: 0.5, y: 70, z: 0.5 })
  const ctx = { recovery: { action: 'pillar_up' }, placedByBot: new Set(['0,69,0']), retreat: { action: 'pillar' } }
  assert.strictEqual(stranded.tick(bot, ctx, 0), false)
  assert.strictEqual(stranded.tick(bot, ctx, stranded.STILL_MS - 1), false)
  assert.strictEqual(stranded.tick(bot, ctx, stranded.STILL_MS + 1), true)
  assert.strictEqual(ctx.stranded.mode, 'dig')
  assert.strictEqual(ctx.recovery, null)
  // Landed on the ground: done, backoff stamped.
  bot.entity.position.y = 60
  assert.strictEqual(stranded.tick(bot, ctx, stranded.STILL_MS + 2000), false)
  assert.strictEqual(ctx.stranded, null)
  assert.strictEqual(ctx.retreat, null)
  assert.ok(ctx.strandedBackoffUntil > stranded.STILL_MS)
})

test('h0lo.53: standing still on flat ground never triggers', () => {
  const { bot } = mkBot(world(), { x: 5.5, y: 60, z: 5.5 })
  const ctx = {}
  stranded.tick(bot, ctx, 0)
  assert.strictEqual(stranded.tick(bot, ctx, stranded.STILL_MS * 3), false)
})

test('h0lo.53: undiggable column falls back to drop toward water, then fall', async () => {
  const extra = { '0,69,0': 'bedrock', '1,62,0': 'water' }
  const { bot, calls } = mkBot(world(extra), { x: 0.5, y: 70, z: 0.5 })
  // not our own scaffold (a player's column): never dug, straight to drop
  const ctx = {}
  stranded.tick(bot, ctx, 0)
  assert.strictEqual(stranded.tick(bot, ctx, stranded.STILL_MS + 1), true)
  assert.strictEqual(ctx.stranded.mode, 'drop')
  await new Promise((r) => setImmediate(r)) // forward only after the turn
  assert.strictEqual(calls.forward, true)
  assert.strictEqual(calls.dig, 0)
  assert.strictEqual(stranded.bestSide(bot, bot.entity.position).water, true)
  stranded.tick(bot, ctx, stranded.STILL_MS + 2 + stranded.MODE_MS)
  assert.strictEqual(ctx.stranded.mode, 'fall')
})

test('h0lo.53: pillar_up and retreat pillar stay off during the backoff', () => {
  const { RECOVER_MENU } = require('../src/behaviours/recover')
  const facts = { goalDy: 3, scaffold: 10 }
  assert.strictEqual(RECOVER_MENU.pillar_up.feasible(facts, {}), true)
  assert.strictEqual(RECOVER_MENU.pillar_up.feasible(facts, { strandedBackoffUntil: Date.now() + 60000 }), false)
})

test('h0lo.54: a recover episode alive 5 min on flat ground is released and fails the step', () => {
  const { bot } = mkBot(world(), { x: 5.5, y: 60, z: 5.5 })
  const ctx = { step: 'farmbuild', stepStatus: 'running', recovery: { action: 'pillar_up', source: 'shelter' } }
  stranded.tick(bot, ctx, 0)
  bot.entity.position.x = 9.5 // moving does not reset it: the record's age counts
  stranded.tick(bot, ctx, stranded.STILL_MS - 1)
  assert.ok(ctx.recovery)
  assert.strictEqual(stranded.tick(bot, ctx, stranded.STILL_MS + 1), false)
  assert.strictEqual(ctx.recovery, null)
  assert.strictEqual(ctx.stepStatus, 'failed:recover-no-progress')
})

test('h0lo.54: leaving shelter drops the shelter pillar episode', () => {
  const goal = require('../src/goal')
  const ctx = { step: 'shelter', recovery: { action: 'pillar_up', source: 'shelter' } }
  goal._applyChoice({}, ctx, {}, { step: 'farmbuild', source: 'order-rule' }, 'shelter', false, 'facts-changed', '')
  assert.strictEqual(ctx.recovery, null)
})

// h0lo.82: a 5x5 tower top (a player's stone, never dug) at y=80, ground y<60.
function tower(extra = {}) {
  return (x, y, z) => {
    const k = `${x},${y},${z}`
    if (k in extra) return extra[k]
    if (Math.abs(x) <= 2 && Math.abs(z) <= 2 && y >= 60 && y < 80) return 'stone'
    return y < 60 ? 'stone' : 'air'
  }
}

test('h0lo.82: forced descent on a wide roof walks to the edge and ends when the drop lands', async () => {
  const { bot, calls } = mkBot(tower(), { x: 0.5, y: 80, z: 0.5 })
  const ctx = {}
  assert.strictEqual(stranded.elevated(bot, bot.entity.position), false) // the 5-min column check never fires here
  assert.strictEqual(stranded.force(bot, ctx, 60, 0), true)
  assert.strictEqual(stranded.tick(bot, ctx, 1), true)
  assert.strictEqual(ctx.stranded.mode, 'fall') // not own: never dug; the only edge is a long drop
  assert.strictEqual(calls.dig, 0)
  const side = stranded.bestSide(bot, bot.entity.position, 8)
  assert.strictEqual(Math.abs(side.sx) + Math.abs(side.sz), 3)
  await new Promise((r) => setImmediate(r))
  assert.strictEqual(calls.forward, true)
  // Walking across the roof does not end it.
  bot.entity.position.x = 2.5
  assert.strictEqual(stranded.tick(bot, ctx, 2), true)
  bot.entity.position = { x: 3.5, y: 70, z: 0.5 } // in the air
  assert.strictEqual(stranded.tick(bot, ctx, 3), true)
  bot.entity.position = { x: 3.5, y: 60, z: 0.5 } // landed
  assert.strictEqual(stranded.tick(bot, ctx, 4), false)
  assert.strictEqual(ctx.stranded, null)
  assert.strictEqual(ctx.strandedForceFailUntil, undefined)
})

test('h0lo.82: forced descent digs own blocks under the feet down to the target level', async () => {
  const placed = new Set()
  for (let y = 60; y < 80; y++) placed.add(`0,${y},0`)
  const { bot, calls } = mkBot(tower(), { x: 0.5, y: 80, z: 0.5 })
  const ctx = { placedByBot: placed }
  stranded.force(bot, ctx, 60, 0)
  assert.strictEqual(stranded.tick(bot, ctx, 1), true)
  assert.strictEqual(ctx.stranded.mode, 'dig')
  await new Promise((r) => setImmediate(r))
  assert.strictEqual(calls.dig, 1)
  bot.entity.position.y = 70 // halfway down the own shaft: keeps digging
  assert.strictEqual(stranded.tick(bot, ctx, stranded.MODE_MS * 0.5), true)
  assert.strictEqual(ctx.stranded.mode, 'dig')
  bot.entity.position.y = 61
  assert.strictEqual(stranded.tick(bot, ctx, stranded.MODE_MS * 0.6), false)
  assert.strictEqual(ctx.stranded, null)
})

// bridge/index.js supplies a 0.6-wide entity, onGround and world.getBlock
// (null when unloaded). bridge/look.js turns asynchronously before input.js
// holds forward until explicitly released.
function ledge() {
  const { bot, calls } = mkBot(world({ '0,69,0': 'air', '-1,69,0': 'stone', '1,68,0': 'stone' }), { x: 0.1, y: 70, z: 0.5 })
  bot.entity.onGround = true
  const read = bot.blockAt
  bot.blockAt = v => {
    const b = read(v)
    if (b.boundingBox === 'block') b.shapes = [[0, 0, 0, 1, 1, 1]]
    return b
  }
  bot.lookAt = async target => { calls.target = target }
  const ctx = {}
  stranded.force(bot, ctx, 60, 0)
  return { bot, calls, ctx }
}

test('h0lo.131: grounded over air steps down promptly and releases the body on landing', async () => {
  const { bot, calls, ctx } = ledge()
  stranded.tick(bot, ctx, 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(calls.forward, null)
  stranded.tick(bot, ctx, 2000)
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(calls.forward, true)
  assert.strictEqual(calls.target.x, 1.5)
  assert.strictEqual(calls.dig, 0)
  bot.entity.position = { x: 1.3, y: 69, z: 0.5 }
  assert.strictEqual(stranded.tick(bot, ctx, 3000), false)
  assert.strictEqual(calls.forward, false)
  assert.strictEqual(ctx.stranded, null)
})

test('h0lo.131: a slow turn remains valid only while grounded', async () => {
  for (const grounded of [true, false]) {
    const { bot, calls, ctx } = ledge()
    const turn = Promise.withResolvers()
    bot.lookAt = () => turn.promise
    stranded.tick(bot, ctx, 1000)
    stranded.tick(bot, ctx, 2000)
    stranded.tick(bot, ctx, 3000)
    bot.entity.onGround = grounded
    turn.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(calls.forward, grounded ? true : null)
  }
})

test('h0lo.131: a deep centre cannot be crossed to reach a safe side', async () => {
  const { bot, calls, ctx } = ledge()
  const read = bot.blockAt
  bot.blockAt = v => v.x === 0 && v.y < 69 ? { name: 'air', boundingBox: 'empty' } : read(v)
  stranded.tick(bot, ctx, 1000)
  stranded.tick(bot, ctx, 2000)
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(calls.forward, null)
})

test('h0lo.131: no early step during a dig, in flight, off support or over unverified terrain', async () => {
  for (const reason of ['pending', 'airborne', 'unsupported', 'center', 'head', 'deep', 'hazard']) {
    const { bot, calls, ctx } = ledge()
    if (reason === 'pending') ctx.stranded.digging = true
    if (reason === 'airborne') bot.entity.onGround = false
    if (reason === 'unsupported') bot.entity.position.x = 0.5
    const read = bot.blockAt
    bot.blockAt = v => {
      if (reason === 'center' && v.x === 0 && v.y === 69) return null
      if (reason === 'head' && v.x === 1 && v.y === 71) return null
      if (v.x === 1 && v.y === 68) {
        if (reason === 'deep') return { name: 'air', boundingBox: 'empty' }
        if (reason === 'hazard') return { ...read(v), name: 'magma_block' }
      }
      return read(v)
    }
    stranded.tick(bot, ctx, 1000)
    stranded.tick(bot, ctx, 2000)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(calls.forward, null, reason)
    assert.strictEqual(calls.dig, 0, reason)
    assert.strictEqual(ctx.stranded.modeAt, 0, reason)
  }
})

test('h0lo.82: a forced descent that gave up is not re-forced during the backoff', () => {
  const { bot } = mkBot(tower({ '1,80,0': 'stone', '-1,80,0': 'stone', '0,80,1': 'stone', '0,80,-1': 'stone' }), { x: 0.5, y: 80, z: 0.5 })
  const ctx = {}
  stranded.force(bot, ctx, 60, 0)
  stranded.tick(bot, ctx, 1)
  assert.strictEqual(ctx.stranded.mode, 'fall') // walled in at feet level
  stranded.tick(bot, ctx, 2 + stranded.MODE_MS)
  assert.strictEqual(ctx.stranded, null)
  assert.strictEqual(stranded.force(bot, ctx, 60, 3 + stranded.MODE_MS), false)
})

test('h0lo.82: a forced step-off that lands in deep water is done', () => {
  const { bot } = mkBot(tower({ '3,59,0': 'water', '3,58,0': 'water' }), { x: 0.5, y: 80, z: 0.5 })
  const ctx = {}
  stranded.force(bot, ctx, 50, 0)
  stranded.tick(bot, ctx, 1)
  bot.entity.position = { x: 3.5, y: 70, z: 0.5 }
  assert.strictEqual(stranded.tick(bot, ctx, 2), true)
  bot.entity.position = { x: 3.5, y: 59.2, z: 0.5 } // afloat, nothing solid under the feet
  assert.strictEqual(stranded.tick(bot, ctx, 3), false)
  assert.strictEqual(ctx.strandedForceFailUntil, undefined)
})

test('jm90: prep noPath on an isolated post steps down to loaded grade without digging', async () => {
  const { bot, calls } = mkBot(world(), { x: 0.4, y: 64, z: 0.5 })
  bot.entity.onGround = true
  bot.health = 20
  const read = bot.blockAt
  let loaded = false
  bot.blockAt = v => loaded || v.y !== 59 ? { ...read(v), shapes: [[0, 0, 0, 1, 1, 1]] } : null
  const ctx = { step: 'castle', castle: { fleetProject: true, phase: 'prep', blueprintVersion: 200006, site: { y: 60 } }, lastPathStatus: 'noPath' }
  stranded.tick(bot, ctx, 0)
  ctx.lastGoalKey = 'prep:10000'
  assert.equal(stranded.tick(bot, ctx, 10000), false)
  ctx.lastGoalKey = 'prep:20000'
  assert.equal(stranded.tick(bot, ctx, 20000), false)
  ctx.lastGoalKey = 'prep:31000'
  assert.equal(stranded.tick(bot, ctx, 31000), false)
  loaded = true
  bot.health = 5
  ctx.lastGoalKey = 'prep:32000'
  assert.equal(stranded.tick(bot, ctx, 32000), false)
  bot.health = 20
  ctx.lastGoalKey = 'prep:33000'
  assert.equal(stranded.tick(bot, ctx, 33000), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.forward, true)
  assert.equal(calls.dig, 0)
  ctx.lastGoalKey = 'prep:34000'
  assert.equal(stranded.tick(bot, ctx, 34000), false)
})

test('jm90: prep yields survive cleared goal keys on the isolated diorite post', async () => {
  const { bot, calls } = mkBot(world(), { x: 0.4, y: 64, z: 0.5 })
  bot.entity.onGround = true
  bot.health = 20
  const read = bot.blockAt
  bot.blockAt = v => v.x === 1 && v.y === 65
    ? { name: 'oak_planks', boundingBox: 'block' }
    : { ...read(v), shapes: [[0, 0, 0, 1, 1, 1]] }
  const ctx = { step: 'castle', castle: { fleetProject: true, phase: 'prep', blueprintVersion: 200006, site: { y: 60 } }, lastGoalKey: '' }
  stranded.tick(bot, ctx, 0)
  ctx.stranded.prepYields = 2
  assert.equal(stranded.tick(bot, ctx, 31000), false)
  ctx.stranded.prepYields++
  assert.equal(stranded.tick(bot, ctx, 32000), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.forward, true)
  assert.equal(calls.dig, 0)
})

test('6tni: leave a suspended gallery ledge only with full health and a clear runway', async () => {
  const { bot, calls } = mkBot((x, y, z) => {
    if (y === 63 || (x === 165 && z === 53 && y === 70) || x === 164 ||
        (x === 165 && z !== 53 && y === 69)) return 'cobblestone'
    return 'air'
  }, { x: 165.5, y: 71, z: 53.5 })
  const read = bot.blockAt
  let loaded = false
  bot.blockAt = v => !loaded && v.x === 167 && v.y === 66 ? null : { ...read(v), shapes: [[0, 0, 0, 1, 1, 1]] }
  bot.entity.onGround = true
  bot.health = 20
  const ctx = { step: 'castle', castle: { fleetProject: true, phase: 'prep', blueprintVersion: 200006, site: { y: 64 } } }
  stranded.tick(bot, ctx, 0)
  ctx.stranded.prepYields = 3
  assert.equal(stranded.tick(bot, ctx, 31000), false)
  loaded = true
  bot.health = 16
  assert.equal(stranded.tick(bot, ctx, 32000), false)
  bot.health = 20
  assert.equal(stranded.tick(bot, ctx, stranded.STILL_MS + 1000), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.forward, true)
  assert.equal(calls.dig, 0)
})

test('6tni: Y74 suspended prep ledge permits a bounded east drop after repeated failures', async () => {
  let hazard = true
  let fire = true
  const { bot, calls } = mkBot((x, y, z) => {
    if (fire && x === 168 && y === 69) return 'fire'
    if (y === 63 || z !== 56 || x < 165 || (x === 165 && y === 73) ||
        (x === 168 && y === 70)) return 'andesite'
    return hazard && x === 167 && y === 64 ? 'lava' : 'air'
  }, { x: 165.5, y: 74, z: 56.5 })
  const read = bot.blockAt
  bot.blockAt = v => ({ ...read(v), shapes: read(v).name === 'fire' ? [] : [[0, 0, 0, 1, 1, 1]] })
  bot.entity.onGround = true
  bot.health = 20
  const ctx = { step: 'castle', castle: { fleetProject: true, phase: 'prep', blueprintVersion: 200006, site: { y: 64 } } }
  stranded.tick(bot, ctx, 0)
  ctx.stranded.prepYields = 3
  assert.equal(stranded.tick(bot, ctx, 31000), false)
  hazard = false
  assert.equal(stranded.tick(bot, ctx, 31500), false)
  fire = false
  bot.health = 19
  assert.equal(stranded.tick(bot, ctx, 32000), false)
  bot.health = 20
  assert.equal(stranded.tick(bot, ctx, 33000), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.forward, true)
  assert.equal(calls.dig, 0)
})

test('forced fleet return backs off before walking off a roof with a 25-block drop', async () => {
  const { bot, calls } = mkBot((x, y, z) => y < 64 || (y === 88 && Math.abs(x) <= 2 && Math.abs(z) <= 2) ? 'stone' : 'air',
    { x: 0.5, y: 89, z: 0.5 })
  const ctx = { step: 'gohome', castle: { fleetProject: 23 } }
  assert.ok(stranded.force(bot, ctx, 65, 0))
  stranded.tick(bot, ctx, 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(calls.forward, false)
  assert.strictEqual(ctx.stranded, null)
  assert.strictEqual(stranded.force(bot, ctx, 65, 2), false)
})

test('etp0: suspended Y78 ledge needs a safe intermediate runway above grade', async () => {
  let gap = true
  const { bot, calls } = mkBot((x, y, z) => {
    if (y === 63 || (x === 203 && y === 77 && z === 25)) return 'dirt'
    if (x !== 203) return 'air'
    if (z === 23 && y === 71) return 'granite'
    if ((z === 24 || (!gap && z === 22)) && y === 70) return 'andesite'
    return 'air'
  }, { x: 203.35, y: 78, z: 25.4 })
  bot.lookAt = async target => { calls.target = target }
  const read = bot.blockAt
  bot.blockAt = v => ({ ...read(v), shapes: [[0, 0, 0, 1, 1, 1]] })
  bot.entity.onGround = true
  bot.health = 20
  const ctx = { step: 'castle', castle: { fleetProject: true, phase: 'prep', blueprintVersion: 200006, site: { y: 64 } } }
  stranded.tick(bot, ctx, 0)
  ctx.stranded.prepYields = 3
  assert.equal(stranded.tick(bot, ctx, 31000), false)
  gap = false
  bot.health = 19
  assert.equal(stranded.tick(bot, ctx, 32000), false)
  bot.health = 20
  assert.equal(stranded.tick(bot, ctx, 33000), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.target.x, bot.entity.position.x)
  assert.equal(calls.target.z, bot.entity.position.z - 1)
  assert.equal(calls.forward, true)
  assert.equal(calls.dig, 0)
})
