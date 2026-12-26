'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { fills, bumps, safeBump } = require('../src/behaviours/tidy-ground')
const patch = require('../src/behaviours/patch')

function fixture(grade = () => 63) {
  const area = { minX: -6, maxX: 6, minZ: -6, maxZ: 6, minY: 64, maxY: 88, dimension: 'overworld' }
  const blocks = new Map()
  const set = (p, name) => blocks.set(String(p), name)
  const bot = {
    game: { dimension: 'overworld' }, entity: { position: new Vec3(0, 64, 5) },
    inventory: { items: () => [{ name: 'dirt', count: 10 }] }, players: {}, entities: {},
    pathfinder: { goal: null }, chat() {},
    blockAt(position) {
      const { x, y, z } = position
      const name = blocks.get(String(position)) ?? (y <= grade(x, z) ? 'stone' : 'air')
      if (name === 'unknown') return null
      return { position, name, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    async equip(item) { this.heldItem = item },
    async placeBlock(ref, face, { canPlace }) { if (canPlace()) set(ref.position.plus(face), 'dirt') },
  }
  const hole = (x, z, depth) => {
    const p = new Vec3(x, grade(x, z), z)
    for (let i = 0; i < depth; i++) set(p.offset(0, -i, 0), 'air')
    return p
  }
  return { bot, area, hole, set }
}

test('tidy adapts to two local rims and covers only the top of a deep opening', () => {
  const { bot, area, hole } = fixture(x => x < 0 ? 61 : 65)
  const low = hole(-3, 0, 2)
  const high = [hole(2, 0, 12), hole(3, 0, 12), hole(2, 1, 12), hole(3, 1, 12)]
  const jobs = fills(bot, {}, area)
  assert.deepEqual(jobs.map(j => j.area.minY), [66, 62])
  assert.deepEqual(jobs[0].approved, new Set(high.map(String)))
  assert.ok(jobs[0].targets.every(p => jobs[0].covers.has(p)))
  assert.deepEqual(jobs[1].targets, [low.offset(0, -1, 0), low])
})

test('tidy jobs run through patch with bottom-up shallow repairs and single-layer deep caps', async () => {
  const { bot, area, hole } = fixture()
  const shallow = hole(-2, 4, 2)
  const deep = hole(2, 4, 10)
  const [job] = fills(bot, {}, area)
  const ctx = { patch: job }
  for (let i = 0; i < 3; i++) {
    assert.ok(job.safeGround(bot, ctx, job.targets[i]))
    await patch.tick(bot, ctx)
    if (i === 0) ctx.placedByBot = new Set(['-2,62,4'])
  }
  assert.equal(ctx.patch, null)
  assert.equal(job.placed, 3)
  assert.equal(bot.blockAt(shallow.offset(0, -1, 0)).name, 'dirt')
  assert.equal(bot.blockAt(deep.offset(0, -1, 0)).name, 'air')
})

test('tidy rejects blocked, wet, occupied or undercut pits throughout the group', () => {
  for (const hazard of ['water', 'unknown', 'oak_log', 'wheat', 'oak_planks', 'chest', 'creature', 'tunnel', 'rim']) {
    const { bot, area, hole, set } = fixture()
    hole(0, 0, 6)
    const p = hole(1, 0, 6)
    const [job] = fills(bot, {}, area)
    if (hazard === 'creature') bot.entities.mob = { position: p.offset(0.5, -4, 0.5) }
    else if (hazard === 'tunnel') set(p.offset(1, -3, 0), 'air')
    else if (hazard === 'rim') set(p.offset(1, 0, 0), 'cobblestone')
    else set(p.offset(0, 2, 0), hazard)
    assert.equal(job.safeGround(bot, {}, job.targets[0]), false, hazard)
    assert.deepEqual(fills(bot, {}, area), [], hazard)
  }
})

test('tidy excludes shallow side openings, edge pits, excessive depths and reserved footprints', () => {
  const { bot, area, hole, set } = fixture()
  hole(6, 0, 1)
  hole(-4, 0, 33)
  const p = hole(0, 0, 2)
  set(p.offset(1, -1, 0), 'air')
  assert.deepEqual(fills(bot, {}, area), [])
  set(p.offset(1, -1, 0), 'stone')
  assert.deepEqual(fills(bot, { farmBuild: { site: p } }, area), [])
  assert.deepEqual(fills(bot, { castle: { site: p, blueprintVersion: 3 } }, area), [])
  bot.game.dimension = 'the_nether'
  assert.deepEqual(fills(bot, {}, area), [])
})

test('only isolated one-high natural dirt and grass bumps are safe, with a fresh check', () => {
  const { bot, area, set } = fixture()
  const p = new Vec3(0, 64, 0)
  for (const name of ['dirt', 'grass_block']) {
    set(p, name)
    assert.deepEqual(bumps(bot, {}, area), [p])
  }
  assert.equal(safeBump(bot, { placedByBot: new Set(['0,64,0']) }, p, area), false)
  bot.players.Owner = { entity: { position: p.offset(0.5, 1, 0.5) } }
  assert.equal(safeBump(bot, {}, p, area), false)
  delete bot.players.Owner
  for (const name of ['dirt', 'farmland', 'oak_log', 'water', 'chest', 'unknown']) {
    set(p.offset(1, 0, 1), name)
    assert.equal(safeBump(bot, {}, p, area), false, name)
  }
  set(p.offset(1, 0, 1), 'air')
  set(p.offset(0, 1, 0), 'oak_sapling')
  assert.equal(safeBump(bot, {}, p, area), false)
})

test('grass and flowers on the rim stay while tidy covers an otherwise safe hole', async () => {
  const { bot, area, hole, set } = fixture()
  const p = hole(0, 0, 7)
  bot.entity.position = new Vec3(0, 64, 2)
  const flower = p.offset(-1, 1, 0)
  set(flower, 'oxeye_daisy')
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) {
    if ((x || z) && (x !== -1 || z)) set(p.offset(x, 1, z), 'short_grass')
  }
  const [job] = fills(bot, {}, area)
  assert.ok(job)
  const ctx = { patch: job }
  await patch.tick(bot, ctx)
  assert.equal(bot.blockAt(p).name, 'dirt')
  assert.equal(bot.blockAt(flower).name, 'oxeye_daisy')
  assert.equal(bot.blockAt(p.offset(1, 1, 0)).name, 'short_grass')
  set(p, 'air')
  set(flower, 'wheat')
  assert.deepEqual(fills(bot, {}, area), [])
})

test('tidy can close a shallow grass and rubble divot under high wild leaves', () => {
  const { bot, area, hole, set } = fixture()
  const p = hole(0, 0, 1)
  set(p.offset(1, 0, 0), 'cobblestone')
  set(p.offset(-1, 0, 0), 'grass_block')
  set(p.offset(0, 0, 1), 'grass_block')
  set(p.offset(0, 6, 0), 'oak_leaves')
  const read = bot.blockAt
  let persistent = false
  bot.blockAt = q => ({ ...read(q), getProperties: () => ({ persistent, distance: 4 }) })
  assert.deepEqual(fills(bot, {}, area)[0]?.targets, [p])
  persistent = true
  assert.deepEqual(fills(bot, {}, area), [])
  persistent = false
  set(p.offset(0, 1, 0), 'oak_leaves')
  assert.deepEqual(fills(bot, {}, area), [])
})

test('grass diagonals cannot turn a paved opening into a divot', () => {
  const { bot, area, hole, set } = fixture()
  const p = hole(0, 0, 1)
  for (const dx of [-1, 1]) {
    set(p.offset(dx, 0, 0), 'cobblestone')
    set(p.offset(0, 0, dx), 'cobblestone')
    set(p.offset(dx, 0, dx), 'grass_block')
  }
  assert.deepEqual(fills(bot, {}, area), [])
})

test('tidy shaves a small dirt mound but leaves larger hills and occupied or protected grade alone', () => {
  const { bot, area, set } = fixture()
  const p = new Vec3(0, 64, 0)
  for (const dx of [-1, 0, 1]) set(p.offset(dx, 0, 0), 'dirt')
  set(p.offset(0, -1, 1), 'cobblestone')
  assert.equal(bumps(bot, {}, area).length, 3)
  const ctx = {}
  require('../src/flat-surfaces').remember(bot, ctx, { cx: 0, cz: 0, r: 3, level: 64 })
  assert.deepEqual(bumps(bot, ctx, area), [])
  set(p.offset(-1, 1, 0), 'torch')
  assert.deepEqual(bumps(bot, {}, area), [])
  set(p.offset(-1, 1, 0), 'air')
  for (const dx of [-3, -2, 2, 3]) set(p.offset(dx, 0, 0), 'grass_block')
  assert.deepEqual(bumps(bot, {}, area), [])
})

test('tidy repairs a pair beside a cobble corner and continues after one failed placement', async () => {
  const { bot, area, set, hole } = fixture()
  bot.entity.position = new Vec3(0.5, 64, 5.5)
  const a = hole(0, 4, 1), b = hole(1, 4, 1)
  set(b.offset(1, 0, 1), 'cobblestone')
  const [job] = fills(bot, {}, area)
  assert.deepEqual(job.targets, [a, b])
  const ctx = { patch: job }
  let outcome
  job.tidy = (_, reason) => { outcome = reason }
  const place = bot.placeBlock
  bot.placeBlock = async () => { throw Error('missed face') }
  await patch.tick(bot, ctx)
  bot.placeBlock = place
  await patch.tick(bot, ctx)
  assert.equal(outcome, 'site or hand changed')
  assert.equal(job.placed, 1)
  assert.equal(bot.blockAt(a).name, 'air')
  assert.equal(bot.blockAt(b).name, 'dirt')
})

test('tidy handles a wider enclosed crater and rejects a new occupant at placement', async () => {
  const { bot, area, hole } = fixture()
  for (let x = -4; x <= 4; x++) for (let z = -2; z <= 2; z++) hole(x, z, 5)
  assert.equal(patch.survey(bot, area).length, 45)
  const [job] = fills(bot, {}, area)
  assert.equal(job.covers.size, 45)
  assert.equal(job.targets.length, 45)
  bot.entities.sheep = { position: new Vec3(0, 61, 0) }
  assert.equal(job.safeGround(bot, {}, job.targets[0]), false)
  delete bot.entities.sheep
  const ctx = { patch: job }
  for (const p of job.targets) {
    const stance = [p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]
      .find(q => bot.blockAt(q).boundingBox === 'block')
    bot.entity.position = stance.offset(0.5, 1, 0.5)
    await patch.tick(bot, ctx)
  }
  assert.equal(job.placed, 45)
  assert.equal(bot.blockAt(new Vec3(0, 62, 0)).name, 'air')
})

test('both repair commands cover wide, deep dry pits at grade and recognize interrupted covers', () => {
  for (const width of [7, 10, 12]) {
    const { bot, area, hole, set } = fixture()
    Object.assign(area, { minX: -2, minZ: -2, maxX: 14, maxZ: 14 })
    bot.entity.position = new Vec3(-1, 64, 0)
    for (let x = 0; x < width; x++) for (let z = 0; z < width; z++) hole(x, z, 32)
    const count = width * width
    const cover = new Map()
    const targets = patch.survey(bot, area, null, cover)
    assert.equal(targets.length, count)
    assert.equal(cover.size, count)
    assert.ok(targets.every(p => p.y === 63))
    for (const p of targets) if (p.x !== 1 && p.x !== width - 2) set(p, 'dirt')
    const [job] = fills(bot, {}, area)
    assert.equal(job.targets.length, 2 * width)
    assert.equal(job.covers.size, 2 * width)
    assert.ok(job.safeGround(bot, {}, job.targets[0]))
    set(new Vec3(0, 50, 0), 'water')
    assert.equal(job.safeGround(bot, {}, job.targets[0]), false)
    assert.deepEqual(fills(bot, {}, area), [])
  }
})

test('carpet above a mound or opening stays in place', () => {
  const { bot, area, hole, set } = fixture()
  const bump = new Vec3(-3, 64, 0)
  set(bump, 'dirt')
  set(bump.offset(0, 1, 0), 'white_carpet')
  const pit = hole(1, 0, 4)
  set(pit.offset(0, 1, 0), 'red_carpet')
  assert.deepEqual(bumps(bot, {}, area), [])
  assert.deepEqual(fills(bot, {}, area), [])
  assert.deepEqual(patch.survey(bot, area), [])
})

function raisedGrade() {
  const f = fixture(() => 59)
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) {
    f.set(new Vec3(x, 63, z), x < 0 ? 'cobblestone' : 'grass_block')
  }
  f.bot.entity.position = new Vec3(0.5, 64, 2.5)
  return f
}

test('tidy bridges a broken flat surface from both banks and resumes after interruption', async () => {
  const { bot, area, set } = raisedGrade()
  const p = new Vec3(0, 63, 0)
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) set(p.offset(x, 0, z), 'air')
  assert.deepEqual(patch.survey(bot, area), [])
  const [job] = fills(bot, {}, area)
  assert.equal(job.targets.length, 9)
  assert.deepEqual(job.targets.at(-1), p)
  bot.entity.position = job.targets[0].offset(-0.5, 1, 0.5)
  await patch.tick(bot, { patch: job })
  const [resumed] = fills(bot, {}, area)
  assert.equal(resumed.targets.length, 8)
  const ctx = { patch: resumed }
  for (const q of resumed.targets) {
    bot.entity.position = q.offset(1.5, 1, 0.5)
    await patch.tick(bot, ctx)
    assert.equal(bot.blockAt(q).name, 'dirt')
    assert.equal(bot.blockAt(q.offset(0, -1, 0)).name, 'air')
  }
  assert.deepEqual(fills(bot, {}, area), [])
})

test('tidy only bridges mixed suspended ground and rechecks the gap during placement', async () => {
  const { bot, area, set } = raisedGrade()
  const p = new Vec3(0, 63, 0)
  set(p, 'air')
  assert.deepEqual(fills(bot, { farmBuild: { site: p } }, area), [])
  const [job] = fills(bot, {}, area)
  for (const name of ['water', 'unknown', 'ladder', 'chest', 'oak_planks']) {
    set(p.offset(0, -1, 0), name)
    assert.deepEqual(fills(bot, {}, area), [], name)
  }
  set(p.offset(0, -1, 0), 'air')
  set(p.offset(1, 1, 0), 'torch')
  assert.deepEqual(fills(bot, {}, area), [])
  set(p.offset(1, 1, 0), 'air')
  const place = bot.placeBlock
  bot.placeBlock = (...args) => {
    bot.entities.sheep = { position: p.offset(0.5, -2, 0.5) }
    return place(...args)
  }
  await patch.tick(bot, { patch: job })
  assert.equal(job.placed, 0)
  delete bot.entities.sheep
  for (let x = -3; x < 0; x++) for (let z = -3; z <= 3; z++) set(p.offset(x, 0, z), 'grass_block')
  assert.deepEqual(fills(bot, {}, area), [])
})
