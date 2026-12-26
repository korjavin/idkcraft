'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createJob } = require('../src/demolition')
const { jobs, fills } = require('../src/behaviours/tidy-ground')
const patch = require('../src/behaviours/patch')

function pad(depth = 12, floor = 'stone') {
  const pos = new Vec3(0, 64, 0)
  const blocks = new Map()
  const put = (p, name) => blocks.set(String(p), name)
  const bot = {
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: pos.offset(1.5, 1, 0.5) },
    blockAt(position) {
      const { x, y } = position
      const name = blocks.get(String(position)) ?? (y === 64 ? x < 0 ? 'cobblestone' : 'grass_block' : y <= 64 - depth ? floor : 'air')
      if (name === 'unknown') return null
      return { position, name, boundingBox: ['air', 'water', 'lava', 'ladder'].includes(name) ? 'empty' : 'block' }
    },
    inventory: { items: () => [{ name: 'dirt', count: 32 }] },
    pathfinder: {}, chat() {},
    async equip(item) { this.heldItem = item },
    async placeBlock(ref, face, { canPlace }) {
      assert.equal(face.y, 0)
      if (canPlace()) put(ref.position.plus(face), 'dirt')
    },
  }
  put(pos, 'air')
  const area = createJob(bot, pos.offset(0, 1, 0), 12)
  return { bot, pos, put, area, scan: () => jobs(bot, {}, area), tidy: () => fills(bot, {}, { ...area, maxY: 89 }) }
}

test('patch combines the original grade, local rims and a suspended gap without duplicating columns', () => {
  const { pos, put, scan } = pad()
  for (const [x, h] of [[5, 0], [-6, 2]]) {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      for (let y = -1; y <= h; y++) put(pos.offset(x + dx, y, dz), 'stone')
    }
    put(pos.offset(x, h, 0), 'air')
  }
  const plan = scan()
  assert.deepEqual(plan.map(j => j.targets.map(String)), [[pos.offset(5, 0, 0)], [pos.offset(-6, 2, 0)], [pos]].map(row => row.map(String)))
})

test('only explicit patch bridges an irregular suspended pad above deep dry ground or low water', async () => {
  for (const floor of ['stone', 'water']) {
    const { bot, pos, put, area, scan, tidy } = pad(9, floor)
    for (const x of [-1, 0, 1]) for (const z of [-1, 0, 1]) if (x + z < 2) put(pos.offset(x, 0, z), 'air')
    bot.entity.position = pos.offset(2.5, 1, 0.5)
    assert.deepEqual(patch.survey(bot, area), [])
    assert.deepEqual(tidy(), [])
    const [job] = scan()
    assert.equal(job.targets.length, 8)
    const ctx = { patch: job }
    for (const p of job.targets) {
      bot.entity.position = p.offset(1.5, 1, 0.5)
      await patch.tick(bot, ctx)
      assert.equal(bot.blockAt(p).name, 'dirt')
      assert.equal(bot.blockAt(p.offset(0, -1, 0)).name, 'air')
      assert.equal(bot.blockAt(p.offset(0, -9, 0)).name, floor)
    }
    assert.deepEqual(scan(), [])
  }
})

test('patch leaves shallow water, long channels, open shores and occupied gaps alone', () => {
  assert.deepEqual(pad(3, 'water').scan(), [])
  assert.deepEqual(pad(33).scan(), [])
  const { bot, pos, put, scan } = pad(6, 'water')
  const [job] = scan()
  bot.entities = { swimmer: { position: pos.offset(0.5, -7, 0.5) } }
  assert.equal(job.safeGround(bot, {}, job.targets[0]), false)
  assert.deepEqual(scan(), [])
  delete bot.entities
  for (const name of ['lava', 'unknown', 'ladder']) {
    put(pos.offset(0, -2, 0), name)
    assert.deepEqual(scan(), [])
  }
  put(pos.offset(0, -2, 0), 'air')
  for (let z = -4; z <= 4; z++) put(pos.offset(0, 0, z), 'air')
  assert.deepEqual(scan(), [])
  for (let z = 5; z <= 15; z++) put(pos.offset(0, 0, z), 'air')
  assert.deepEqual(scan(), [])
})
