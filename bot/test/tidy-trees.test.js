'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const trees = require('../src/behaviours/tidy-trees')

const area = { minX: -2, maxX: 2, minY: 68, maxY: 75, minZ: 19, maxZ: 23 }
const log = new Vec3(1, 70, 23)
const leaf = log.offset(-1, 0, 0)
const wild = distance => ({ persistent: false, distance })
function world() {
  const cells = new Map()
  const put = (p, name, props) => cells.set(String(p), name && { name, position: p, getProperties: () => props })
  const bot = {
    entity: { position: new Vec3(10, 65, 20) },
    blockAt: p => cells.has(String(p)) ? cells.get(String(p)) : { name: 'air', position: p },
  }
  put(log, 'oak_log', { axis: 'y' })
  put(leaf, 'oak_leaves', wild(1))
  const ctx = {}
  return { bot, ctx, put, survey: () => trees.survey(bot, ctx, area), safe: p => trees.safe(bot, ctx, p, area) }
}

test('srd9: the one-leaf oak is identifiable but an unsupported bare log is not', () => {
  const { put, survey, safe } = world()
  const bare = new Vec3(0, 72, 21)
  put(bare, 'oak_log', { axis: 'x' })
  assert.deepEqual(survey(), [log])
  assert.equal(safe(log), true)
  assert.equal(safe(bare), false)
  assert.equal(safe(leaf), false)
  put(leaf, 'air')
  assert.equal(safe(log), false)
})

test('the witness is cut last and a changed leaf distance is checked again', () => {
  const { put, survey, safe } = world()
  const bottom = log.offset(0, -1, 0)
  const top = log.offset(0, 1, 0)
  put(bottom, 'oak_log')
  put(top, 'oak_log')
  put(leaf.offset(0, 1, 0), 'oak_leaves', wild(1))
  const order = survey()
  assert.equal(order[0].equals(bottom), true)
  assert.equal(order.length, 3)
  put(top, 'air')
  put(leaf.offset(0, 1, 0), 'oak_leaves', wild(2))
  assert.equal(safe(bottom), true)
  put(bottom, 'air')
  assert.equal(safe(log), true)
  put(log, 'air')
  assert.deepEqual(survey(), [])
  put(leaf, 'oak_leaves', wild(7))
  put(leaf.offset(0, 1, 0), 'oak_leaves', wild(7))
  assert.equal(survey().length, 2)
  assert.equal(safe(leaf), true)
})

for (const [label, change] of [
  ['grounded tree', ({ put }) => put(log.offset(0, -1, 0), 'grass_block')],
  ['grounded trunk past the scan boundary', ({ put }) => {
    for (let dy = -1; dy >= -3; dy--) put(log.offset(0, dy, 0), 'oak_log')
    put(log.offset(0, -4, 0), 'dirt')
  }],
  ['diagonal construction', ({ put }) => put(log.offset(1, 1, 1), 'oak_planks')],
  ['wall sign on the leaf side', ({ put }) => put(leaf.offset(-1, 0, 0), 'oak_wall_sign')],
  ['unsupported horizontal beam', ({ put }) => put(log.offset(1, 0, 0), 'oak_log', { axis: 'x' })],
  ['missing neighbor beyond the boundary', ({ put }) => put(log.offset(0, 0, 1), null)],
  ['unknown leaf state', ({ put }) => put(leaf, 'oak_leaves')],
  ['persistent foliage', ({ put }) => put(leaf, 'oak_leaves', { persistent: 'true', distance: 1 })],
  ['wrong species', ({ put }) => put(leaf, 'birch_leaves', wild(1))],
  ['indirect evidence', ({ put }) => put(leaf, 'oak_leaves', wild(3))],
  ['waterlogged foliage', ({ put }) => put(leaf, 'oak_leaves', { ...wild(1), waterlogged: true })],
  ['bot placement', ({ ctx }) => { ctx.placedByBot = new Set(['1,70,23']) }],
  ['planned castle', ({ ctx }) => { ctx.castle = { site: log, rot: 0, blueprintVersion: 3 } }],
  ['unreadable block', ({ bot }) => { bot.blockAt = () => { throw new Error('unloaded') } }],
]) test('survey and live recheck reject ' + label, () => {
  const w = world()
  assert.deepEqual(w.survey(), [log])
  change(w)
  assert.deepEqual(w.survey(), [])
  assert.equal(w.safe(log), false)
})

test('numeric bridge search deduplicates results and never expands the order', () => {
  const { bot, survey, safe } = world()
  bot.registry = { blocksByName: { oak_log: { id: 1 }, oak_leaves: { id: 2 }, stripped_oak_log: { id: 3 } } }
  bot.findBlocks = ({ matching }) => {
    assert.deepEqual(matching, [1, 2])
    return [leaf, log, log, log.offset(40, 0, 0)]
  }
  assert.deepEqual(survey(), [log])
  assert.equal(safe(log.offset(40, 0, 0)), false)
})

test('a detached crown across the edge permits only the witnessed logs inside', () => {
  const { put, survey, safe } = world()
  const outside = log.offset(0, 0, 1)
  put(outside, 'oak_log')
  assert.deepEqual(survey(), [])
  put(outside.offset(1, 0, 0), 'oak_leaves', wild(1))
  assert.deepEqual(survey(), [log])
  assert.equal(safe(log), true)
  assert.equal(safe(outside), false)
  put(outside.offset(0, -1, 0), 'stone')
  assert.equal(safe(log), false)
  assert.deepEqual(survey(), [])
})

test('a player or the bot standing on the log prevents the cut', () => {
  const { bot, safe } = world()
  const position = log.offset(0.5, 1, 0.5)
  bot.players = { visitor: { entity: { position } } }
  assert.equal(safe(log), false)
  bot.players = {}
  bot.entity.position = position
  assert.equal(safe(log), false)
})

test('a dense connected canopy is bounded and never classified as small leftovers', () => {
  const { bot } = world()
  let reads = 0
  bot.blockAt = position => {
    reads++
    return { position, name: 'oak_leaves', getProperties: () => wild(7) }
  }
  assert.deepEqual(trees.survey(bot, {}, area), [])
  assert.ok(reads < 10000, String(reads))
})

test('mixed crown peels suspended scaffold first, never a crafting station or grounded column', () => {
  const { put, survey, safe } = world()
  const top = log.offset(0, 1, 0)
  put(top, 'cobblestone')
  put(leaf.offset(-1, 1, -1), 'oak_log', { axis: 'z' })
  assert.deepEqual(survey(), [top, log])
  assert.equal(safe(top), true)
  put(top.offset(0, 1, 0), 'crafting_table')
  assert.equal(safe(top), false)
  assert.deepEqual(survey(), [])
  put(top.offset(0, 1, 0), 'air')
  put(log.offset(0, -1, 0), 'dirt')
  put(log.offset(0, -2, 0), 'dirt')
  assert.deepEqual(survey(), [])
})

test('an isolated level platform has no scaffold evidence', () => {
  const { put, bot, ctx } = world()
  const p = new Vec3(-2, 70, 19)
  put(p, 'cobblestone')
  put(p.offset(1, 0, 0), 'cobblestone')
  assert.equal(trees.safe(bot, ctx, p, area), false)
})

test('a tree or a post beside a floating platform never authorizes its removal', () => {
  const { put, survey, safe } = world()
  for (const x of [0, 1]) for (const z of [21, 22]) put(new Vec3(x, 70, z), 'cobblestone')
  assert.deepEqual(survey(), [])
  put(new Vec3(0, 71, 21), 'dirt')
  assert.deepEqual(survey(), [])
  assert.equal(safe(new Vec3(0, 70, 21)), false)
})

test('recorded cobble in an isolated natural crown gets one live-checked target', () => {
  const { put, bot, ctx } = world()
  bot.game = { dimension: 'overworld' }
  const pos = log.offset(1, 0, 0)
  put(pos, 'cobblestone')
  ctx.placedByBot = new Set(['2,70,23'])
  ctx.litter = [{ ...pos, name: 'cobblestone', dim: 'overworld' }]
  const plan = require('../src/behaviours/area-tidy').plan(bot, ctx, new Vec3(0, 68, 21), 3)
  assert.deepEqual(plan.targets.map(t => t.pos), [pos, log])
  assert.equal(plan.safe(bot, ctx, plan.targets[0], plan.area), true)
  ctx.litter = []
  assert.equal(plan.safe(bot, ctx, plan.targets[0], plan.area), false)
})

test('mixed crown cleanup still passes the live check after each cut', () => {
  const { put, survey, safe } = world()
  put(log.offset(0, 1, 0), 'cobblestone')
  for (let x = -2; x < 2; x++) put(new Vec3(x, 70, 22), 'cobblestone')
  const targets = survey()
  assert.equal(targets.length, 6)
  for (const p of targets) {
    assert.equal(safe(p), true, String(p))
    put(p, 'air')
  }
})

test('diagonal remnants after a pillar descent are not a level beam', () => {
  const { put, safe } = world()
  const p = new Vec3(-2, 70, 19)
  put(p, 'cobblestone')
  put(p.offset(1, 0, 1), 'cobblestone')
  assert.equal(safe(p), true)
  put(p.offset(2, 0, 2), 'cobblestone')
  assert.equal(safe(p), false)
  put(p.offset(2, 0, 2), 'air')
  put(p.offset(1, 0, 0), 'cobblestone')
  assert.equal(safe(p), false)
})

test('0wd4: skipping a bare endpoint cannot strand it by cutting its vertical link', () => {
  const { put, safe, survey } = world()
  const middle = log.offset(0, -1, 0)
  const bottom = log.offset(0, -2, 0)
  put(middle, 'oak_log')
  put(bottom, 'oak_log')
  assert.deepEqual(survey(), [bottom, middle, log])
  assert.equal(safe(bottom), true)
  assert.equal(safe(middle), false)
  assert.equal(safe(log), false)
  put(bottom, 'air')
  assert.equal(safe(middle), true)
  put(middle, 'air')
  assert.equal(safe(log), true)
})

test('overlapping natural leaves do not tie detached wood to a neighboring rooted tree', () => {
  const { put, survey, safe } = world()
  const other = leaf.offset(-2, 0, 0)
  put(other, 'birch_log')
  put(other.offset(0, -1, 0), 'grass_block')
  put(other.offset(1, 0, 0), 'birch_leaves', wild(1))
  assert.deepEqual(survey(), [log])
  assert.equal(safe(log), true)
  assert.equal(safe(other), false)
  put(log.offset(1, 0, 0), 'glass')
  assert.deepEqual(survey(), [])
  assert.equal(safe(log), false)
})

test('overlapping canopy fallback leaves decorative and waterlogged leaf edges alone', () => {
  for (const props of [{ persistent: true, distance: 2 }, { ...wild(2), waterlogged: true }]) {
    const { put, survey, safe } = world()
    put(leaf.offset(-1, 0, 0), 'oak_leaves', props)
    assert.deepEqual(survey(), [])
    assert.equal(safe(log), false)
  }
})

test('fleet starts on different crowns without separating a trunk from its witness', t => {
  const prior = process.env.BOT_FLEET
  process.env.BOT_FLEET = 'A,B'
  t.after(() => { if (prior === undefined) delete process.env.BOT_FLEET; else process.env.BOT_FLEET = prior })
  const { bot, put, survey } = world()
  const other = new Vec3(0, 70, 19)
  put(other, 'oak_log')
  put(other.offset(1, 0, 0), 'oak_leaves', wild(1))
  put(log.offset(0, -1, 0), 'oak_log')
  bot.username = 'A'
  const first = survey()
  bot.username = 'B'
  const second = survey()
  assert.equal(first.length, 3)
  assert.notDeepEqual(first[0], second[0])
  for (const list of [first, second]) {
    const i = list.findIndex(p => p.equals(log))
    assert.deepEqual(list[i - 1], log.offset(0, -1, 0))
    assert.ok(list.some(p => p.equals(other)))
  }
})

test('tidy recognizes a lone log separated by air from matching wild leaves and rechecks the shell', () => {
  const { bot, put } = world()
  const bounds = { ...area, minY: 66, dimension: 'overworld' }
  bot.game = { dimension: 'overworld' }
  put(leaf, 'air')
  const far = log.offset(-3, 0, 0)
  put(far, 'oak_leaves', wild(4))
  assert.ok(trees.survey(bot, {}, bounds).some(p => p.equals(log)))
  assert.ok(trees.safe(bot, {}, log, bounds))
  put(log.offset(2, 1, 0), 'oak_planks')
  assert.equal(trees.safe(bot, {}, log, bounds), false)
  put(log.offset(2, 1, 0), 'air')
  put(far, 'oak_leaves', { persistent: true, distance: 4 })
  assert.equal(trees.safe(bot, {}, log, bounds), false)
})

test('tidy clears a detached fork before its leafy ends and keeps level beams and attached builds', () => {
  for (const slope of [0, 1]) {
    const { bot, put, survey, safe } = world()
    put(log, 'air')
    put(leaf, 'air')
    const joint = new Vec3(0, 70, 21)
    const left = joint.offset(-1, 0, 0)
    const right = joint.offset(1, slope, 0)
    put(joint, 'oak_log', { axis: 'x' })
    for (const p of [left, right, right.offset(0, 1, 0)]) {
      put(p, 'oak_log', { axis: 'y' })
      put(p.offset(0, 0, 1), 'oak_leaves', wild(1))
    }
    const order = survey()
    if (!slope) {
      assert.deepEqual(order, [])
      assert.equal(safe(joint), false)
      continue
    }
    assert.equal(order.length, 4)
    assert.ok(order[0].equals(joint))
    assert.equal(safe(left), false)
    const marker = joint.offset(0, -1, 0)
    put(marker, 'oak_planks')
    assert.equal(safe(joint), false)
    put(marker, 'air')
    for (const p of order) {
      assert.ok(safe(p), String(p))
      put(p, 'air')
    }
    assert.equal(bot.blockAt(joint).name, 'air')
  }
})

test('a level cherry joint needs two rising, independently leaf-supported tips', () => {
  const { put, survey, safe } = world()
  put(log, 'air')
  put(leaf, 'air')
  const joint = new Vec3(0, 70, 21)
  put(joint, 'cherry_log', { axis: 'x' })
  for (const x of [-1, 1]) {
    const end = joint.offset(x, 0, 0)
    put(end, 'cherry_log', { axis: 'x' })
    put(end.offset(0, 1, 0), 'cherry_log', { axis: 'y' })
    put(end.offset(0, 1, 1), 'cherry_leaves', wild(1))
    put(end.offset(0, 0, 1), 'cherry_leaves', wild(1))
  }
  assert.equal(survey().length, 5)
  assert.ok(safe(joint))
  put(joint.offset(1, 1, 1), 'air')
  assert.equal(safe(joint), false)
})

test('a large detached crown above a floating deck keeps the deck and clears leaf-backed wood', () => {
  const { put, survey, safe } = world()
  const deck = []
  for (let x = -2; x <= 1; x++) for (let z = 19; z <= 22; z++) {
    const p = new Vec3(x, 70, z)
    put(p, 'cobblestone')
    deck.push(p)
  }
  const high = log.offset(0, 2, 0)
  put(log.offset(0, 1, 0), 'oak_leaves', wild(1))
  put(high, 'oak_log', { axis: 'x' })
  for (const x of [-1, 0, 1]) for (const z of [21, 22, 23]) {
    const p = new Vec3(x, 72, z)
    if (!p.equals(high)) put(p, 'oak_leaves', wild(high.distanceTo(p) === 1 ? 1 : 2))
  }
  const extra = high.offset(0, 1, 0)
  put(extra, 'dirt')
  const targets = survey()
  assert.equal(targets.length, 3)
  assert.ok(targets[0].equals(extra))
  for (const p of targets) {
    assert.ok(safe(p), String(p))
    put(p, 'air')
  }
  for (const p of deck) assert.equal(safe(p), false)
})

test('an overhanging branch can reach a trunk outside the height band without authorizing cuts', () => {
  const { bot, put, safe } = world()
  const tip = new Vec3(0, 75, 20)
  put(tip, 'cherry_log')
  put(tip.offset(1, 1, 0), 'cherry_log')
  put(tip.offset(2, 0, 0), 'cherry_log')
  assert.equal(trees.rooted(bot, tip, new Set()), false)
  put(tip.offset(2, -1, 0), 'grass_block')
  assert.equal(trees.rooted(bot, tip, new Set()), true)
  assert.equal(safe(tip), false)
})

test('two levels of leafy wood cannot authorize removal of a suspended vertical wall', () => {
  const { put, survey, safe } = world()
  for (let x = -2; x <= 2; x++) for (let y = 69; y <= 72; y++) put(new Vec3(x, y, 21), 'cobblestone')
  put(log.offset(0, 1, 0), 'oak_leaves', wild(1))
  put(log.offset(0, 2, 0), 'oak_log', { axis: 'x' })
  for (let x = -2; x <= 2; x++) for (let y = 71; y <= 72; y++) put(new Vec3(x, y, 22), 'oak_leaves', wild(1))
  assert.ok(survey().every(p => p.z !== 21))
  assert.equal(safe(new Vec3(0, 70, 21)), false)
})

test('area tidy clears a suspended bare trunk down to its last vertical log', () => {
  const { put, bot } = world()
  const bounds = { ...area, minY: 66, dimension: 'overworld' }
  bot.game = { dimension: 'overworld' }
  put(leaf, 'air')
  const top = log.offset(0, 1, 0)
  put(top, 'oak_log', { axis: 'y' })
  const plan = () => trees.survey(bot, {}, bounds)
  assert.deepEqual(plan(), [top, log])
  const fitting = log.offset(2, 0, 0)
  put(fitting, 'black_carpet')
  assert.equal(trees.safe(bot, {}, top, bounds), false)
  put(fitting, 'air')
  for (const p of [top, log]) {
    assert.ok(trees.safe(bot, {}, p, bounds))
    put(p, 'air')
  }
  assert.deepEqual(plan(), [])
  put(log, 'oak_log', { axis: 'z' })
  assert.deepEqual(plan(), [])
})

test('floating stone rubble can be cleared without cutting a built platform', () => {
  const { put, bot } = world()
  const p = new Vec3(-2, 71, 19)
  for (const name of ['stone', 'andesite', 'diorite', 'granite']) {
    put(p, name)
    assert.equal(trees.safe(bot, {}, p, area), true)
    put(p.offset(1, 0, 0), name)
    assert.equal(trees.safe(bot, {}, p, area), false)
    put(p.offset(1, 0, 0), 'air')
  }
})

test('a detached stepped cherry loses its bare end before the two leafy turns', () => {
  const { put, survey, safe } = world()
  put(log, 'air')
  put(leaf, 'air')
  const end = new Vec3(0, 68, 23)
  const shape = [[0, 0, 'z'], [0, -1, 'z'], [1, -1, 'y'], [2, -1, 'y'],
    [2, -2, 'z'], [2, -3, 'z'], [3, -3, 'y'], [4, -3, 'y']]
  const logs = shape.map(([y, z, axis], i) => {
    const p = end.offset(0, y, z)
    put(p, 'cherry_log', { axis })
    if (i >= 2) put(p.offset(1, 0, 0), 'cherry_leaves', wild(1))
    return p
  })
  const order = survey()
  assert.equal(order.length, logs.length)
  assert.ok(order[0].equals(end))
  assert.equal(safe(logs[1]), false)
  assert.equal(safe(logs[4]), false)
  put(logs[4].offset(1, 0, 0), 'air')
  assert.equal(safe(end), false)
  put(logs[4].offset(1, 0, 0), 'cherry_leaves', wild(1))
  put(end.offset(-1, 0, 0), 'cherry_planks')
  assert.equal(safe(end), false)
  put(end.offset(-1, 0, 0), 'air')
  for (const p of order) {
    assert.ok(safe(p), String(p))
    put(p, 'air')
  }
})

test('suspended oak in a cherry canopy needs an indirect oak witness and a clear air gap', () => {
  const { put, survey, safe } = world()
  put(log, 'air')
  put(leaf, 'air')
  const base = new Vec3(0, 69, 21), cap = base.offset(0, 4, 0)
  const trunk = Array.from({ length: 5 }, (_, i) => base.offset(0, i, 0))
  for (const p of trunk) {
    put(p, 'oak_log', { axis: 'y' })
    put(p.offset(0, 0, 1), 'cherry_leaves', wild(1))
  }
  put(cap.offset(0, 1, 0), 'cherry_leaves', wild(1))
  const oak = cap.offset(1, 1, 0)
  assert.deepEqual(survey(), [])
  put(oak, 'oak_leaves', wild(2))
  assert.deepEqual(survey(), trunk)
  assert.equal(safe(cap), false)
  put(oak, 'oak_leaves', { persistent: true, distance: 2 })
  assert.equal(safe(base), false)
  put(oak, 'oak_leaves', wild(2))
  for (const p of [base.offset(0, -3, 0), cap.offset(-1, 0, 0)]) {
    put(p, 'oak_planks')
    assert.equal(safe(base), false)
    put(p, 'air')
  }
  for (const p of trunk) {
    assert.ok(safe(p), String(p))
    put(p, 'air')
  }
})

test('detached boundary cherry keeps its outside stems and never uses diagonal oak as support', () => {
  const { put, survey, safe } = world()
  put(log, 'air')
  put(leaf, 'air')
  const joint = new Vec3(-2, 71, 21)
  const outside = joint.offset(-1, 0, 0), inside = joint.offset(1, 0, 0)
  put(joint, 'cherry_log', { axis: 'z' })
  for (const p of [outside, inside]) {
    put(p, 'cherry_log', { axis: 'x' })
    put(p.offset(0, 1, 0), 'cherry_log', { axis: 'y' })
    put(p.offset(0, 1, 1), 'cherry_leaves', wild(1))
  }
  const cap = inside.offset(0, 2, 0)
  put(cap, 'cherry_log', { axis: 'y' })
  put(cap.offset(0, 0, 1), 'cherry_leaves', wild(1))
  const oak = joint.offset(0, -1, -1)
  put(oak, 'oak_log', { axis: 'y' })
  put(oak.offset(0, -1, 0), 'dirt')
  const order = survey()
  assert.deepEqual(order, [joint, inside, inside.offset(0, 1, 0), cap])
  assert.equal(safe(oak), false)
  assert.equal(safe(outside), false)
  assert.equal(safe(inside), false)
  put(outside.offset(0, -1, 0), 'grass_block')
  assert.equal(safe(joint), false)
  put(outside.offset(0, -1, 0), 'air')
  for (const p of order) {
    assert.ok(safe(p), String(p))
    put(p, 'air')
  }
})

test('tidy peels the upright oak remnant beside a live cherry without following the stem past the edge', () => {
  const { put, survey, safe, ctx } = world()
  put(log, 'air')
  put(leaf, 'air')
  const base = new Vec3(2, 71, 21), cap = base.offset(0, 1, 0)
  const stem = base.offset(1, 0, 0), soil = stem.offset(0, -4, 0)
  for (const p of [base, cap]) {
    put(p, 'oak_log', { axis: 'y' })
    for (const n of [-1, 1]) put(p.offset(0, 0, n), 'cherry_leaves', wild(1))
  }
  for (let y = -3; y <= 1; y++) put(stem.offset(0, y, 0), 'cherry_log', { axis: 'y' })
  put(soil, 'grass_block')
  const witness = stem.offset(0, 0, 1)
  put(stem.offset(0, 0, -1), 'oak_leaves', wild(1))
  assert.deepEqual(survey(), [])
  put(witness, 'oak_leaves', wild(1))
  assert.deepEqual(survey(), [cap, base])
  assert.equal(safe(stem), false)
  assert.equal(safe(base), false)
  assert.equal(safe(cap), true)
  put(witness, 'oak_leaves', { persistent: true, distance: 1 })
  assert.equal(safe(cap), false)
  put(witness, 'oak_leaves', wild(1))
  put(soil, 'air')
  assert.equal(safe(cap), false)
  put(soil, 'grass_block')
  for (const name of ['oak_planks', 'oak_log', null]) {
    put(cap.offset(-1, 0, 0), name)
    assert.equal(safe(cap), false)
  }
  put(cap.offset(-1, 0, 0), 'air')
  ctx.placedByBot = new Set([[base.x, base.y, base.z].join(',')])
  assert.equal(safe(cap), false)
  delete ctx.placedByBot
  put(cap, 'air')
  assert.deepEqual(survey(), [base])
  assert.equal(safe(base), true)
  put(base, 'air')
  assert.deepEqual(survey(), [])
})
