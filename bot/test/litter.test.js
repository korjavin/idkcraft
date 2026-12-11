'use strict'

// h0lo.64: temporary-block ledger + tidy step.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const litter = require('../src/litter')
const tidy = require('../src/behaviours/tidy')

function world() {
  const blocks = new Map()
  const k = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  const at = (p) => {
    const name = blocks.get(k(p)) || (p.y < 64 ? 'grass_block' : 'air')
    return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const goals = []
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    game: { dimension: 'overworld' },
    inventory: { items: () => [{ name: 'dirt', count: 5 }, { name: 'cobblestone', count: 5 }] },
    blockAt: at,
    pathfinder: { setGoal: (g) => goals.push(g), isMoving: () => false, goal: null },
    dig: async (b) => { blocks.set(k(b.position), 'air') },
  }
  return { bot, blocks, at, goals, k }
}

function place(w, ctx, p, name) {
  const old = w.at(p)
  w.blocks.set(w.k(p), name)
  litter.onBlockUpdate(w.bot, ctx, old, w.at(p), 0)
}

test('a pillar under the feet is ledgered; a build step or a far block is not', () => {
  const w = world()
  const ctx = { step: 'gather' }
  place(w, ctx, new Vec3(0, 64, 0), 'dirt')
  w.bot.entity.position = new Vec3(0.5, 65, 0.5)
  place(w, ctx, new Vec3(0, 65, 0), 'dirt')
  place(w, ctx, new Vec3(5, 64, 0), 'dirt') // far: someone else
  place(w, ctx, new Vec3(1, 65, 0), 'oak_planks') // not carried: a player's block
  ctx.step = 'castle'
  place(w, ctx, new Vec3(1, 64, 0), 'cobblestone') // blueprint work
  assert.deepEqual(ctx.litter.map((e) => e.y), [64, 65])
  // A player swapping a ledger block drops it: never ours again.
  w.blocks.set('0,64,0', 'oak_log')
  litter.onBlockUpdate(w.bot, ctx, { name: 'dirt', position: new Vec3(0, 64, 0) }, w.at(new Vec3(0, 64, 0)))
  assert.deepEqual(ctx.litter.map((e) => e.y), [65])
})

test('recovery pillars are ledgered even under a build step', () => {
  const w = world()
  const ctx = { step: 'castle', recovery: { action: 'pillar_up' } }
  place(w, ctx, new Vec3(0, 64, 0), 'cobblestone')
  assert.equal(ctx.litter[0].reason, 'pillar_up')
})

test('due: left behind after 30 s, or 10 min old; within 64', () => {
  const w = world()
  const ctx = { litter: [{ x: 0, y: 64, z: 0, name: 'dirt', dim: 'overworld', reason: 'move', t: 0 }] }
  assert.equal(litter.due(w.bot, ctx, 60000).length, 0) // still beside it
  assert.equal(litter.due(w.bot, ctx, litter.OLD_MS).length, 1)
  w.bot.entity.position = new Vec3(10.5, 64, 0.5)
  assert.equal(litter.due(w.bot, ctx, 60000).length, 1)
  w.bot.entity.position = new Vec3(100.5, 64, 0.5)
  assert.equal(litter.due(w.bot, ctx, litter.OLD_MS).length, 0)
})

test('tidy digs the column top-down, walks off a pillar first, and finishes done', async () => {
  const w = world()
  const ctx = { step: 'tidy', stepGen: 1, litter: [] }
  for (const y of [64, 65, 66]) {
    w.blocks.set(`0,${y},0`, 'dirt')
    ctx.litter.push({ x: 0, y, z: 0, name: 'dirt', dim: 'overworld', reason: 'pillar_up', t: 0 })
  }
  // Standing on the pillar top: never dig the block underfoot, walk down.
  w.bot.entity.position = new Vec3(0.5, 67, 0.5)
  tidy(w.bot, ctx)
  assert.equal(w.blocks.get('0,66,0'), 'dirt')
  assert.equal(w.goals.length, 1)
  w.bot.entity.position = new Vec3(2.5, 64, 0.5)
  const dug = []
  const dig = w.bot.dig
  w.bot.dig = async (b) => { dug.push(b.position.y); return dig(b) }
  for (let i = 0; i < 10 && ctx.stepStatus !== 'done'; i++) {
    tidy(w.bot, ctx)
    await new Promise((r) => setImmediate(r))
    // the world's blockUpdate drops the dug entry
    for (const e of [...ctx.litter]) if (w.blocks.get(`${e.x},${e.y},${e.z}`) === 'air') litter.onBlockUpdate(w.bot, ctx, { name: 'dirt', position: new Vec3(e.x, e.y, e.z) }, w.at(new Vec3(e.x, e.y, e.z)))
  }
  assert.deepEqual(dug, [66, 65, 64])
  assert.equal(ctx.stepStatus, 'done')
  assert.equal(ctx.progressMarks, 3)
})

test('tidy never digs a changed cell', () => {
  const w = world()
  const ctx = { step: 'tidy', stepGen: 1, litter: [{ x: 0, y: 64, z: 0, name: 'dirt', dim: 'overworld', reason: 'move', t: 0 }] }
  w.blocks.set('0,64,0', 'oak_planks')
  w.bot.entity.position = new Vec3(2.5, 64, 0.5)
  w.bot.dig = async () => assert.fail('dug a player block')
  tidy(w.bot, ctx)
  assert.equal(ctx.litter.length, 0)
})

test('memory round-trip keeps the ledger', () => {
  const e = [{ x: 1, y: 2, z: 3, name: 'dirt', dim: 'overworld', reason: 'move', t: 5 }, { bad: true }]
  assert.deepEqual(litter.entriesOf(e), [e[0]])
})
