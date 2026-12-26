'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const tidy = require('../src/behaviours/area-tidy')

function world() {
  const cells = new Map(), ctx = {}
  function put(x, y, z, name = 'cobblestone', props = {}) {
    const position = new Vec3(x, y, z)
    cells.set(String(position), { position, name, boundingBox: 'block', getProperties: () => props })
    return position
  }
  const bot = {
    game: { dimension: 'overworld' }, entity: { position: new Vec3(23, 65, 6) },
    blockAt: p => cells.get(String(p)) || { name: p.y === 64 ? 'grass_block' : 'air', position: p },
  }
  const scan = () => tidy.columns(bot, ctx, bot.entity.position, 44)
  return { bot, ctx, cells, put, scan }
}

test('connected shafts above the crown are peeled together and survive an interruption', () => {
  const { bot, ctx, cells, put, scan } = world()
  for (let y = 72; y <= 98; y++) put(-13, y, 9)
  for (let y = 98; y <= 118; y++) put(-15, y, 9, 'dirt')
  put(-14, 98, 9, 'dirt')
  put(-13, 74, 8, 'oak_leaves', { persistent: false })
  let reads = 0
  bot.blockDefinitionAt = p => { reads++; return bot.blockAt(p) }
  const { area, targets, safe } = scan()
  assert.equal(area.maxY, 129)
  assert.ok(reads < 110000)
  assert.equal(targets.length, 49)
  assert.equal(new Set(targets.map(t => t.group)).size, 1)
  assert.deepEqual(targets[0].foot, new Vec3(-15, 98, 9))
  assert.equal(targets[0].base, undefined)
  assert.equal(safe(bot, ctx, targets[1], area), false)
  const member = put(-15, 118, 10, 'dirt')
  assert.equal(safe(bot, ctx, targets[0], area), false)
  ctx.deforest = { supports: new Map([['-15,118,10', { pos: member, name: 'dirt' }]]) }
  for (const t of targets.slice(0, -3)) {
    assert.equal(safe(bot, ctx, t, area), true)
    cells.delete(String(t.pos))
  }
  assert.deepEqual(scan().targets.map(t => t.pos.y), [74, 73, 72])
})

test('tidy N includes high debris and narrow steps, keeping the arm and its shaft together', () => {
  const { bot, ctx, put } = world()
  for (let y = 73; y <= 82; y++) put(9, y, 31)
  for (let z = 27; z <= 30; z++) put(9, 82, z, z === 30 ? 'cobblestone' : 'granite')
  const high = put(8, 118, 31, 'dirt')
  const center = new Vec3(9, 65, 31)
  const plan = tidy.plan(bot, ctx, center, 5)
  assert.equal(plan.area.maxY, 129)
  assert.deepEqual(plan.targets.slice(0, 5).map(t => t.pos.z), [27, 28, 29, 30, 31])
  assert.equal(plan.targets.length, 15)
  assert.deepEqual(plan.targets.at(-1).pos, high)
  assert.deepEqual(tidy.columns(bot, ctx, high.offset(0, -53, 0), 0).targets[0].pos, high)
})

test('a level natural pad admits a grounded shaft without including the floor', () => {
  const { bot, ctx, put, scan, cells } = world()
  for (let y = 65; y < 97; y++) put(4, y, 4)
  const { area, targets, safe } = scan()
  assert.equal(targets.length, 32)
  for (const t of targets) {
    assert.equal(safe(bot, ctx, t, area), true)
    cells.delete(String(t.pos))
  }
  assert.equal(bot.blockAt(new Vec3(4, 64, 4)).name, 'grass_block')
})

test('leave roofs, signs, fitted posts, platforms, players, protected cells and partial views alone', () => {
  const { bot, ctx, cells, put, scan } = world()
  for (let y = 72; y <= 98; y++) put(-13, y, 9)
  for (const name of ['oak_planks', 'oak_wall_sign', 'oak_fence', 'oak_leaves']) {
    put(-12, 87, 9, name, { persistent: true })
    assert.equal(scan().targets.length, 0)
  }
  cells.clear()
  for (let x = 1; x <= 9; x++) put(x, 92, 32)
  assert.equal(scan().targets.length, 9)
  assert.equal(tidy.columns(bot, ctx, new Vec3(1, 65, 32), 5).targets.length, 0)
  bot.players = { visitor: { entity: { position: new Vec3(3, 93, 32) } } }
  assert.equal(scan().targets.length, 0)
  bot.players = {}
  ctx.flatSurfaces = [{ dimension: 'overworld', cx: 1, cz: 32, level: 92, r: 2 }]
  assert.equal(scan().targets.length, 0)
  ctx.flatSurfaces = []
  for (let x = 1; x <= 9; x++) put(x, 92, 33)
  assert.equal(scan().targets.length, 0)
})

test('a player high over the shaft blocks both new and already queued grounds cuts', () => {
  const { bot, ctx, put, scan } = world()
  for (let y = 65; y <= 72; y++) put(18, y, 23)
  const { targets, area, safe } = scan()
  assert.equal(targets.length, 8)
  const available = () => safe(bot, ctx, targets[0], area)
  assert.equal(available(), true)
  bot.players = { peer: { entity: { position: new Vec3(19.1, 79, 23.5) } } }
  assert.equal(available(), false)
  assert.equal(scan().targets.length, 0)
  bot.players.peer.entity.position.x++
  assert.equal(available(), true)
})

test('disconnected mixed scaffold scraps are checked and peeled from the top', () => {
  const { bot, ctx, put, cells, scan } = world()
  const piles = [
    [[-14, 72, 38, 'dirt'], [-14, 73, 38], [-14, 74, 38], [-14, 75, 38], [-14, 75, 39], [-14, 75, 40],
      [-13, 75, 40], [-13, 75, 41], [-13, 75, 39], [-13, 75, 38], [-14, 76, 39], [-14, 77, 39]],
    [[10, 72, 19, 'oak_planks'], [11, 72, 19, 'oak_planks'], [11, 72, 20, 'oak_planks'], [11, 72, 21],
      [12, 72, 21, 'oak_planks'], [12, 72, 20, 'oak_planks'], [12, 71, 20, 'oak_planks'], [12, 71, 21, 'oak_planks']],
    [[7, 72, 19, 'oak_planks'], [7, 72, 20], [7, 71, 20]],
  ]
  for (const pile of piles) for (const entry of pile) put(...entry)
  const { area, targets, safe } = scan()
  const groups = Object.values(Object.groupBy(targets, t => t.group))
  assert.deepEqual(groups.map(g => g.length), [12, 8, 3])
  for (const group of groups) for (const t of group) {
    assert.equal(safe(bot, ctx, t, area), true)
    cells.delete(String(t.pos))
  }
  assert.equal(cells.size, 0)
})

test('mixed scrap recognition excludes fitted work, logs, platforms and plain wooden shapes', () => {
  const { bot, ctx, put } = world()
  const scan = () => tidy.columns(bot, ctx, new Vec3(7, 65, 20), 4).targets
  put(7, 72, 19, 'oak_planks')
  put(7, 72, 20)
  put(7, 71, 20)
  assert.equal(scan().length, 3)
  for (const name of ['oak_log', 'oak_fence', 'torch', 'glass', 'chest', 'oak_wall_sign']) {
    put(6, 72, 20, name)
    assert.equal(scan().length, 0)
  }
  put(6, 72, 20, 'oak_planks')
  put(6, 72, 19, 'oak_planks')
  assert.equal(scan().length, 0)
  put(7, 72, 20, 'oak_planks')
  put(7, 71, 20, 'oak_planks')
  put(6, 72, 19, 'air')
  assert.equal(scan().length, 0)
})

test('tidy collects a low severed cherry branch and suspended dirt steps but leaves a level beam', () => {
  const { bot, ctx, cells, put } = world()
  const branch = ['x', 'x', 'y'].map((axis, i) => put(25 + i, 67, 3, 'cherry_log', { axis }))
  const beam = [25, 26, 27].map(x => put(x, 67, 5, 'cherry_log', { axis: 'x' }))
  const steps = [put(28, 67, 9, 'cherry_log', { axis: 'y' }), put(29, 67, 9, 'dirt'),
    put(30, 67, 9, 'dirt'), put(30, 68, 9, 'dirt'), put(30, 69, 9, 'dirt')]
  const grass = put(24, 70, 7, 'grass_block')
  const plan = tidy.plan(bot, ctx, bot.entity.position, 10)
  const wanted = [...branch, ...steps, grass].map(String).sort()
  assert.deepEqual(plan.targets.map(t => String(t.pos)).sort(), wanted)
  const first = plan.targets.find(t => t.pos.equals(branch[0]))
  const attachment = put(28, 67, 3, 'oak_planks')
  assert.equal(plan.safe(bot, ctx, first), false)
  cells.delete(String(attachment))
  for (const t of plan.targets) {
    assert.equal(plan.safe(bot, ctx, t), true)
    cells.delete(String(t.pos))
  }
  assert.ok(beam.every(p => cells.has(String(p))))
})
