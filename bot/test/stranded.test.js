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
