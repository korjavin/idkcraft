'use strict'

// idkcraft-mhv0.1: terrain-scar ledger (own sky-open digs, explosion bursts).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Vec3 = require('vec3')
const scars = require('../src/scars')
const memory = require('../src/memory')

function world() {
  const blocks = new Map()
  const k = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  const at = (p) => {
    p = p.floored() // the real bodies need a Vec3
    if (p.y > 200) return null
    const name = blocks.get(k(p)) || (p.y < 64 ? 'stone' : 'air')
    return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const bot = {
    username: 'ScarBot',
    spawnPoint: { x: 0, y: 64, z: 0 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    game: { dimension: 'overworld' },
    players: {},
    blockAt: at,
  }
  bot.players.ScarBot = { username: 'ScarBot', entity: bot.entity }
  const dig = (ctx, x, y, z, now = 0) => {
    const p = new Vec3(x, y, z)
    const old = at(p)
    blocks.set(k(p), 'air')
    scars.onBlockUpdate(bot, ctx, old, at(p), now)
  }
  const set = (ctx, x, y, z, name) => {
    const p = new Vec3(x, y, z)
    const old = at(p)
    blocks.set(k(p), name)
    scars.onBlockUpdate(bot, ctx, old, at(p), 0)
  }
  return { bot, blocks, dig, set }
}

test('an own sky-open dig is recorded; under a roof it is not', () => {
  const w = world()
  const ctx = { step: 'gather' }
  w.dig(ctx, 1, 63, 0)
  w.set(ctx, 2, 66, 0, 'oak_planks') // roof over the next cell
  w.dig(ctx, 2, 63, 0, 1000)
  w.dig(ctx, 20, 63, 0, 2000) // out of reach: not the bot
  assert.deepEqual(ctx.scars.map((e) => [e.x, e.y, e.cause, e.name]), [[1, 63, 'dig', 'stone']])
})

test('flat, tidy, own scaffold and planned cells are not scars', () => {
  const w = world()
  w.dig({ flat: { r: 4 } }, 1, 63, 0)
  const parked = { flat: { r: 4, parked: true } }
  w.dig(parked, 2, 63, 0, 500)
  assert.equal(parked.scars.length, 1) // a parked flat job no longer owns the digs
  w.dig({ step: 'tidy' }, 1, 63, 1, 1000)
  const own = { placedByBot: new Set(['1,63,2']) }
  w.dig(own, 1, 63, 2, 2000)
  assert.equal(own.scars, undefined)
  const house = { home: { site: { x: 0, y: 63, z: 0 }, interior: { min: { x: 0, y: 63, z: 0 }, max: { x: 3, y: 65, z: 3 } } } }
  w.dig(house, 1, 63, 3, 3000)
  assert.ok(!house.scars?.length)
})

test('a player nearer to the cell than the bot is not the bot', () => {
  const w = world()
  w.bot.players.Steve = { username: 'Steve', entity: { position: new Vec3(3.5, 64, 0.5) } }
  const ctx = {}
  w.dig(ctx, 3, 63, 0)
  assert.equal(ctx.scars, undefined)
})

test('a 10-cell burst is one blast, roofed cells included', () => {
  const w = world()
  w.bot.entity.position = new Vec3(40.5, 64, 0.5) // far away: none look like own digs
  w.set({}, 3, 70, 3, 'oak_leaves')
  const ctx = {}
  for (let i = 0; i < 10; i++) w.dig(ctx, i % 4, 63 - Math.floor(i / 4), 3, i * 10)
  assert.equal(ctx.scars.length, 10)
  assert.ok(ctx.scars.every((e) => e.cause === 'blast'))
})

test('the burst converts cells that first looked like own digs', () => {
  const w = world()
  const ctx = {}
  for (let i = 0; i < 6; i++) w.dig(ctx, 1, 63 - i, 0, i * 20)
  assert.equal(ctx.scars.length, 6)
  assert.ok(ctx.scars.every((e) => e.cause === 'blast'))
})

test('a refilled cell is dropped', () => {
  const w = world()
  const ctx = {}
  w.dig(ctx, 1, 63, 0)
  w.set(ctx, 1, 63, 0, 'dirt')
  assert.equal(ctx.scars.length, 0)
  w.dig(ctx, 1, 63, 0, 1000)
  w.set(ctx, 1, 63, 0, 'water') // non-colliding, still occupied
  assert.equal(ctx.scars.length, 0)
})

test('a cell refilled inside the burst window never comes back as blast', () => {
  const w = world()
  w.bot.entity.position = new Vec3(40.5, 64, 0.5)
  const ctx = {}
  w.dig(ctx, 0, 63, 0, 0)
  w.set(ctx, 0, 63, 0, 'dirt')
  for (let i = 1; i <= 5; i++) w.dig(ctx, i, 63, 0, i * 10)
  assert.equal(ctx.scars, undefined)
})

test('due: left behind 30 s, within range, quarry entrance reserved', () => {
  const w = world()
  const ctx = { scars: [{ x: 0, y: 63, z: 0, dim: 'overworld', name: 'stone', cause: 'dig', t: 0 }] }
  assert.equal(scars.due(w.bot, ctx, 60000).length, 0) // still beside it
  w.bot.entity.position = new Vec3(10.5, 64, 0.5)
  assert.equal(scars.due(w.bot, ctx, 1000).length, 0) // too fresh
  assert.equal(scars.due(w.bot, ctx, 60000).length, 1)
  ctx.castle = { site: { x: 100, y: 64, z: 100 }, quarryEntrance: { x: 1, y: 63, z: 0, floor: 60 } }
  assert.equal(scars.due(w.bot, ctx, 60000).length, 0)
  delete ctx.castle
  w.bot.entity.position = new Vec3(100.5, 64, 0.5)
  assert.equal(scars.due(w.bot, ctx, 60000).length, 0)
})

test('the ledger survives a memory save/restore', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scars-'))
  const file = path.join(dir, 'bot.json')
  try {
    const w = world()
    const ctx = {}
    w.dig(ctx, 1, 63, 0, 5)
    assert.equal(memory.save(w.bot, ctx, file, 10), true)
    memory.save(w.bot, { home: null }, file, 20) // an unrestored ctx never wipes the file
    const back = {}
    memory.restore(w.bot, back, file, 30)
    assert.deepEqual(back.scars, [{ x: 1, y: 63, z: 0, dim: 'overworld', name: 'stone', cause: 'dig', t: 5 }])
    back.scars = [] // refilled: the clear itself must persist
    assert.equal(memory.save(w.bot, back, file, 40), true)
    const again = {}
    memory.restore(w.bot, again, file, 50)
    assert.equal(again.scars, undefined)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
