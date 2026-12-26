'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createTicker, handleChat } = require('../src/index')
const { survey } = require('../src/behaviours/patch')
const { createJob } = require('../src/demolition')

function fixture(count = 9) {
  const blocks = new Map(), chats = []
  const set = (x, y, z, name = 'air') => blocks.set(String(new Vec3(x, y, z)), name)
  const bot = {
    username: 'IdkBot2', game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0, 64, 0) },
    players: { Owner: { entity: { position: new Vec3(0, 64, 0) } } },
    chat: line => chats.push(line), registry: { blocksByName: {}, itemsByName: {} },
    pathfinder: { setGoal(goal) { this.goal = goal }, isMoving: () => false },
    inventory: { items: () => count ? [{ name: 'dirt', count }] : [{ name: 'stone', count: 32 }], emptySlotCount: () => 34 },
    blockAt(position) {
      const name = blocks.get(String(position)) ?? (position.y >= 64 ? 'air' : 'stone')
      if (name === 'unknown') return null
      return { position, name, boundingBox: ['stone', 'dirt'].includes(name) ? 'block' : 'empty' }
    },
    async equip(item) { this.heldItem = item },
    async placeBlock(ref, face) {
      assert.equal(this.heldItem.name, 'dirt')
      blocks.set(String(ref.position.plus(face)), 'dirt')
      count--
    },
  }
  const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
  const order = msg => handleChat(bot, ticker, 'Owner', msg)
  return { bot, ticker, order, set, chats }
}

test('patch gets missing dirt from the closest store and resumes the same crater', async () => {
  const { bot, ticker, order, set, chats } = fixture(0)
  set(1, 63, 0)
  set(2, 64, 0, 'chest')
  const ctx = bot._tickerCtx
  ctx.chests = [{ x: 22, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }]
  const pack = []
  bot.inventory.items = () => pack
  bot.openChest = async block => {
    assert.equal(block.position.x, 2)
    return {
      containerItems: () => [{ name: 'dirt', count: 32, type: 1 }],
      withdraw: async (_, __, n) => pack.push({ name: 'dirt', count: n }),
      close() {},
    }
  }
  order('patch 5')
  await ticker.tick()
  assert.deepEqual(pack, [{ name: 'dirt', count: 1 }])
  await ticker.tick()
  assert.match(chats.at(-1), /done: 1 dirt placed/)
})

test('patch restores a shallow crater bottom up through chat and ticker', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(1, 63, 0); set(1, 62, 0); set(1, 63, 1)
  order('patch 5')
  assert.ok(bot._tickerCtx.patch)
  for (let i = 0; i < 3; i++) assert.equal((await ticker.tick()).decision.action, 'patch')
  assert.match(chats.at(-1), /done: 3 dirt placed, 0 blocks remaining/)
  assert.equal(bot._tickerCtx.patch, null)
})

test('patch leaves a trench, ravine, water, unknown, boundary and deep connections alone', () => {
  for (const kind of ['trench', 'ravine', 'water', 'unknown', 'edge', 'deep']) {
    const { bot, set } = fixture()
    set(1, 63, 0)
    if (kind === 'trench') { set(2, 63, 0); set(3, 63, 0) }
    if (kind === 'edge') set(1, 63, 1)
    if (kind === 'ravine' || kind === 'deep') {
      set(2, 63, 1); set(2, 62, 1); set(2, 61, 1, kind === 'deep' ? 'air' : 'water')
    }
    if (kind === 'water' || kind === 'unknown') set(2, 63, 0, kind)
    assert.deepEqual(survey(bot, createJob(bot, bot.entity.position, kind === 'edge' ? 1 : 5)), [], kind)
  }
})

test('patch reports dirt shortage and stop revokes pending placement', async () => {
  const { bot, ticker, order, set, chats } = fixture(1)
  set(1, 63, 0); set(1, 62, 0)
  order('patch 5')
  await ticker.tick()
  await ticker.tick()
  assert.match(chats.at(-1), /out of dirt: 1 dirt placed, 1 blocks remaining/)
  bot.inventory.items = () => [{ name: 'dirt', count: 1 }]
  bot.equip = async () => order('stop')
  order('patch 5')
  await ticker.tick()
  assert.equal(bot._tickerCtx.patch, null)
  assert.equal(bot.blockAt(new Vec3(1, 63, 0)).name, 'air')
})

test('patch rechecks the rim after equip and skips new water', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(1, 63, 0)
  order('patch 5')
  bot.equip = async item => { bot.heldItem = item; set(2, 63, 0, 'water') }
  await ticker.tick()
  assert.match(chats.at(-1), /site or hand changed/)
  assert.equal(bot.blockAt(new Vec3(1, 63, 0)).name, 'air')
})

test('patch finishes the last row of a three by three crater', async () => {
  const { ticker, order, set, chats } = fixture()
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) set(x, 63, z)
  order('patch 5')
  for (let i = 0; i < 9; i++) await ticker.tick()
  assert.match(chats.at(-1), /done: 9 dirt placed/)
})

test('Mineflayer patch walks cannot bridge trenches and restore scaffolds on stop or arrival', async () => {
  const { Movements } = require('mineflayer-pathfinder')
  for (const stop of [true, false]) {
    const { bot, ticker, order, set } = fixture()
    bot.registry = require('minecraft-data')('1.21.4')
    const dirt = bot.registry.itemsByName.dirt.id
    bot.inventory.items = () => [{ name: 'dirt', count: 9, type: dirt }]
    const mov = bot.pathfinder.movements = new Movements(bot)
    const original = mov.scafoldingBlocks
    assert.equal(mov.countScaffoldingItems(), 9)
    set(4, 63, 0)
    order('patch 5')
    for (let i = 0; i < 2; i++) {
      await ticker.tick()
      assert.ok(bot.pathfinder.goal)
      assert.equal(mov.countScaffoldingItems(), 0)
      assert.equal(mov.getScaffoldingItem(), null)
    }
    if (stop) order('stop')
    else {
      bot.entity.position = new Vec3(3, 64, 0)
      await ticker.tick()
    }
    assert.equal(mov.scafoldingBlocks, original)
    assert.equal(mov.countScaffoldingItems(), 9)
  }
})

test('patch completes an enclosed 6x6 crater two deep, bottom first', async () => {
  const { bot, ticker, order, set, chats } = fixture(72)
  for (let x = -3; x < 3; x++) for (let z = -3; z < 3; z++) {
    set(x, 63, z); set(x, 62, z)
  }
  order('patch 5')
  assert.equal(bot._tickerCtx.patch.targets.length, 72)
  for (let i = 0; i < 72; i++) {
    const p = bot._tickerCtx.patch.targets[i]
    assert.equal(p.y, 62 + i % 2)
    bot.entity.position = p.offset(0, 64 - p.y, 0)
    await ticker.tick()
  }
  assert.match(chats.at(-1), /done: 72 dirt placed, 0 blocks remaining/)
})

test('patch rejects long channels, oversized holes and sparse winding cuts', () => {
  for (const [width, height] of [[6, 2], [13, 7], [6, 6]]) {
    const { bot, set, order, chats } = fixture()
    for (let x = 0; x < width; x++) for (let z = 0; z < height; z++) {
      if (width !== height || Math.abs(x - z) <= 1) set(x, 63, z)
    }
    order('patch 14')
    assert.match(chats.at(-1), /no safe holes.*12x12/)
    assert.ok(!bot._tickerCtx.patch)
  }
})

test('fleet starts on distinct columns without splitting two-deep fills', () => {
  const { bot, set } = fixture()
  for (let x = 0; x < 2; x++) for (let z = 0; z < 2; z++) {
    set(x, 63, z); set(x, 62, z)
  }
  const area = createJob(bot, bot.entity.position, 5)
  const prev = process.env.BOT_FLEET
  try {
    process.env.BOT_FLEET = 'A,B,C,D'
    const starts = new Set()
    for (const name of ['A', 'B', 'C', 'D']) {
      bot.username = name
      const targets = survey(bot, area)
      starts.add(String(targets[0]))
      assert.equal(targets.length, 8)
      for (let i = 0; i < targets.length; i += 2) assert.ok(targets[i].offset(0, 1, 0).equals(targets[i + 1]))
    }
    assert.equal(starts.size, 4)
  } finally {
    if (prev === undefined) delete process.env.BOT_FLEET
    else process.env.BOT_FLEET = prev
  }
})

test('peer fills before and during equip earn no placement credit and other repairs continue', async () => {
  const { bot, ticker, order, set, chats } = fixture(1)
  set(-2, 63, 0); set(0, 63, 0); set(2, 63, 0)
  order('patch 5')
  set(-2, 63, 0, 'dirt')
  bot.equip = async item => { bot.heldItem = item; set(0, 63, 0, 'dirt') }
  for (let i = 0; i < 3; i++) await ticker.tick()
  assert.match(chats.at(-1), /done: 1 dirt placed, 0 blocks remaining, 2 already filled/)
})

test('two bots finish opposite halves and skip all peer dirt in one tick', async () => {
  const a = fixture(2), b = fixture(2)
  b.bot.username = 'IdkBot3'
  b.bot.blockAt = a.bot.blockAt
  b.bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face)
    a.set(p.x, p.y, p.z, 'dirt')
  }
  for (let x = 0; x < 2; x++) for (let z = 0; z < 2; z++) a.set(x, 63, z)
  const prev = process.env.BOT_FLEET
  try {
    process.env.BOT_FLEET = 'IdkBot2,IdkBot3'
    a.order('patch 5'); b.order('patch 5')
    for (let i = 0; i < 3; i++) await Promise.all([a.ticker.tick(), b.ticker.tick()])
    for (const f of [a, b]) assert.match(f.chats.at(-1), /done: 2 dirt placed, 0 blocks remaining, 2 already filled/)
  } finally {
    if (prev === undefined) delete process.env.BOT_FLEET
    else process.env.BOT_FLEET = prev
  }
})

test('dimension change during equip cannot count a peer fill or place', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(1, 63, 0)
  order('patch 5')
  bot.equip = async item => { bot.heldItem = item; bot.game.dimension = 'other'; set(1, 63, 0, 'dirt') }
  await ticker.tick()
  assert.match(chats.at(-1), /0 dirt placed, 1 blocks remaining/)
})

function pit(width = 1, depth = 5) {
  const f = fixture(36)
  for (let x = 0; x < width; x++) for (let z = 0; z < width; z++) {
    for (let y = 63; y > 63 - depth; y--) f.set(x, y, z)
  }
  return f
}

test('rotated fleet cover works from the rim inward on horizontal faces only', async () => {
  const { bot, ticker, order, chats } = pit(6, 16)
  const place = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, options) => {
    assert.equal(face.y, 0)
    assert.equal(ref.position.y, 63)
    assert.equal(ref.boundingBox, 'block')
    assert.ok(options.canPlace())
    await place(ref, face)
  }
  const prev = process.env.BOT_FLEET
  try {
    process.env.BOT_FLEET = 'A,B,IdkBot2,D'
    order('patch 8')
  } finally {
    if (prev === undefined) delete process.env.BOT_FLEET
    else process.env.BOT_FLEET = prev
  }
  assert.match(chats.at(-1), /covering deep pits/)
  for (let i = 0; i < 36; i++) {
    const p = bot._tickerCtx.patch.targets[i]
    const stance = [p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]
      .find(q => bot.blockAt(q).boundingBox === 'block')
    assert.ok(stance)
    bot.entity.position = stance.offset(0.5, 1, 0.5)
    await ticker.tick()
    assert.equal(bot.blockAt(p).name, 'dirt')
    assert.equal(bot.blockAt(p.offset(0, -1, 0)).name, 'air')
  }
  assert.match(chats.at(-1), /done: 36 dirt placed/)
})

test('deep covers require a dry known floor, sealed walls, safe supports and no occupants', () => {
  for (const kind of ['wet', 'unknown', 'passage', 'player', 'self', 'deep', 'interactive']) {
    const { bot, order, set } = pit(1, kind === 'deep' ? 33 : 5)
    if (kind === 'wet') set(0, 59, 0, 'water')
    if (kind === 'unknown') set(0, 58, 0, 'unknown')
    if (kind === 'passage') set(1, 60, 0)
    if (kind === 'player') bot.players.Guest = { entity: { position: new Vec3(0, 59, 0) } }
    if (kind === 'self') bot.entity.position = new Vec3(0, 59, 0)
    if (kind === 'interactive') {
      const read = bot.blockAt
      bot.blockAt = p => { const b = read(p); if (b.name === 'stone') b.name = 'chest'; return b }
    }
    order('patch 8')
    assert.ok(!bot._tickerCtx.patch, kind)
  }
})

test('peer-covered cells stay in deep safety checks and stop cancels before placement', async () => {
  for (const stop of [false, true]) {
    const { bot, order, ticker, set } = pit(2)
    order('patch 5')
    set(0, 63, 0, 'dirt')
    bot.equip = async item => {
      bot.heldItem = item
      if (stop) order('stop')
      else set(0, 60, 0, 'water')
    }
    bot.placeBlock = async () => { throw new Error('unexpected placement') }
    await ticker.tick()
    if (stop) assert.equal(bot._tickerCtx.patch, null)
    else assert.equal(bot._tickerCtx.patch.next, 2)
  }
})

test('deep safety rejects undercuts below a neighboring floor and visible creatures', () => {
  for (const type of ['undercut', 'animal', 'mob', 'passive', 'hostile']) {
    const { bot, set, order } = pit(2, 8)
    if (type === 'undercut') set(1, 60, 0, 'stone')
    else bot.entities = { 1: { type, position: new Vec3(1, 56, 1) } }
    order('patch 5')
    assert.ok(!bot._tickerCtx.patch, type)
  }
})

test('resume includes only dirt-covered columns in deep pit safety checks', async () => {
  for (const kind of ['dirt', 'stone', 'water']) {
    const { bot, order, set, ticker, chats } = pit(3, 5)
    for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) {
      if (x !== 1 || z !== 1) set(x, 63, z, kind === 'stone' ? 'stone' : 'dirt')
    }
    if (kind === 'water') set(0, 60, 0, 'water')
    order('patch 5')
    if (kind !== 'dirt') assert.ok(!bot._tickerCtx.patch, kind)
    else {
      assert.equal(bot._tickerCtx.patch.targets.length, 1)
      await ticker.tick()
      assert.match(chats.at(-1), /done: 1 dirt placed/)
    }
  }
})

test('tidy clears loose material and dry brush, then caps a pit without felling live trees', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  const dug = []
  bot.canDigBlock = () => true
  bot.dig = async b => {
    dug.push(b.name)
    set(b.position.x, b.position.y, b.position.z)
  }
  set(-2, 64, 0, 'dead_bush')
  set(1, 66, 0, 'dirt')
  set(4, 64, 3, 'oak_log')
  set(0, 64, 3, 'poppy')
  set(1, 66, 4, 'cobblestone')
  set(1, 66, 5, 'glass')
  for (let y = 55; y <= 63; y++) set(2, y, -1)
  order('tidy')
  for (let i = 0; i < 10 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.deepEqual(dug, ['dirt', 'dead_bush'])
  assert.match(chats.at(-1), /tidy done.*removed 2, placed 1 dirt/)
  assert.equal(bot.blockAt(new Vec3(2, 63, -1)).name, 'dirt')
  assert.equal(bot.blockAt(new Vec3(2, 62, -1)).name, 'air')
})

test('tidy rechecks floating debris, respects stop and refuses remote and oversized requests', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(2, 66, 0, 'cobblestone')
  order('tidy 17')
  assert.match(chats.at(-1), /1–16/)
  order('tidy 5')
  assert.equal(bot._tickerCtx.deforest.tidy.targets.length, 1)
  set(2, 67, 0, 'torch')
  bot.canDigBlock = () => true
  let dug = false
  bot.dig = async () => { dug = true }
  await ticker.tick()
  await ticker.tick()
  assert.equal(dug, false)
  assert.match(chats.at(-1), /tidy partial/)
  set(2, 67, 0)
  order('tidy 5')
  order('stop')
  assert.equal(bot._tickerCtx.deforest, null)
  delete bot.players.Owner.entity
  order('tidy')
  assert.match(chats.at(-1), /stand near me at 0,0 and say tidy 8/)
})

test('tidy peels tracked pillars top down and removes only fully isolated loose cobble', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  const dug = []
  bot.canDigBlock = () => true
  bot.dig = async ({ position: p }) => { dug.push(String(p)); set(p.x, p.y, p.z) }
  bot._tickerCtx.litter = [64, 65].map(y => {
    set(2, y, 0, 'cobblestone')
    return { x: 2, y, z: 0, dim: 'overworld', name: 'cobblestone', t: 1 }
  })
  set(-2, 66, 0, 'cobbled_deepslate')
  set(-2, 64, 3, 'cobblestone')
  order('tidy 5')
  for (let i = 0; i < 10 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.deepEqual(dug, ['(-2, 66, 0)', '(2, 65, 0)', '(2, 64, 0)'])
  assert.match(chats.at(-1), /tidy done/)
})

test('tidy peels recorded dirt beside wild leaves and excludes buried and landscaped supports', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), getProperties: () => ({ persistent: p.x < 0, distance: 2 }) })
  bot._tickerCtx.litter = [[2, 65], [2, 66], [-2, 65], [4, 63]].map(([x, y]) => {
    set(x, y, 0, 'dirt')
    return { x, y, z: 0, name: 'dirt', dim: 'overworld' }
  })
  for (const x of [2, -2]) set(x, 65, 1, 'oak_leaves')
  set(4, 64, 0, 'tuff_bricks')
  const dug = []
  bot.canDigBlock = () => true
  bot.dig = async ({ position: p }) => { dug.push(String(p)); set(p.x, p.y, p.z) }
  order('tidy 5')
  assert.match(chats.at(-1), /checking 2 debris/)
  for (let i = 0; i < 8 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.deepEqual(dug, ['(2, 66, 0)', '(2, 65, 0)'])
  assert.match(chats.at(-1), /2 protected/)
})

test('tidy walks without editing to an open column beside a blocked climb', async t => {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  const { bot, ticker, order, set } = fixture()
  bot.on = () => {}
  bot.entity.onGround = true
  bot.supportsNativePlacement = true
  bot.canDigBlock = () => false
  set(2, 70, 0, 'cobblestone')
  set(0, 68, 0, 'oak_leaves')
  order('tidy 5')
  for (let i = 0; i < 5 && !bot.pathfinder.goal; i++) await ticker.tick()
  const g = bot.pathfinder.goal
  assert.ok(g?.tidyWalk)
  assert.equal(g.y, 64)
  assert.ok(g.x !== 0 || g.z !== 0)
  assert.ok(Math.hypot(g.x - 2, g.z) <= 2)
  assert.ok(!bot._tickerCtx.deforest.pillarGoal)
})

test('tidy targets a surface stance beside a pit instead of the column under the log', async t => {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  const { bot, ticker, order, set } = fixture()
  bot.on = () => {}
  bot.entity.onGround = true
  bot.supportsNativePlacement = true
  bot.canDigBlock = () => false
  set(5, 71, 0, 'cobblestone')
  for (let x = 4; x <= 6; x++) for (let z = -1; z <= 1; z++) {
    for (let y = 59; y <= 63; y++) set(x, y, z)
  }
  order('tidy 8')
  await ticker.tick()
  const g = bot.pathfinder.goal
  assert.ok(g?.tidyWalk)
  assert.deepEqual([g.x, g.y, g.z], [3, 64, 0])
  bot.entity.position = new Vec3(5, 59, 0)
  await ticker.tick()
  assert.equal(bot.pathfinder.goal, g)
  bot.entity.position = new Vec3(3.5, 64, 0.5)
  for (let i = 0; i < 5 && !bot._tickerCtx.deforest.pillarGoal; i++) await ticker.tick()
  assert.equal(bot._tickerCtx.deforest.pillarGoal?.x, 3)
})

test('tidy reports unverified hanging wood even when no cuts are authorized', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(2, 70, 0, 'oak_log')
  order('tidy')
  await ticker.tick()
  assert.match(chats.at(-1), /tidy partial.*1 hanging log/)
  assert.equal(bot.blockAt(new Vec3(2, 70, 0)).name, 'oak_log')
})

test('tidy clears new debris from the final scan without another order', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(2, 66, 0, 'cobblestone')
  bot.canDigBlock = () => true
  bot.dig = async ({ position: p }) => {
    set(p.x, p.y, p.z)
    if (p.x === 2) set(3, 67, 1, 'dirt')
  }
  order('tidy')
  for (let i = 0; i < 10 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.equal(bot.blockAt(new Vec3(3, 67, 1)).name, 'air')
  assert.match(chats.at(-1), /tidy done.*removed 2/)
})

test('tidy does not loop on a peer replacing a previously cleared cell', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(2, 66, 0, 'dirt')
  bot.canDigBlock = () => true
  bot.dig = async ({ position: p }) => {
    set(p.x, p.y, p.z)
    set(p.x === 2 ? 3 : 2, 66, 0, 'dirt')
  }
  order('tidy')
  for (let i = 0; i < 12 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.match(chats.at(-1), /tidy partial.*removed 2.*1 uncleared/)
})

test('tidy removes a forgotten free-standing scaffold from the top and keeps the grade', async () => {
  const { bot, ticker, order, set } = fixture()
  for (const x of [-3, 2]) for (let y = 64; y <= 67; y++) set(x, y, 0, 'dirt')
  set(-3, 65, 1, 'oak_wall_sign')
  for (let y = 64; y <= 67; y++) set(0, y, 3, 'cobblestone')
  const dug = []
  bot.canDigBlock = () => true
  bot.dig = async ({ position: p }) => { dug.push(p.y); set(p.x, p.y, p.z) }
  order('tidy 5')
  for (let i = 0; i < 12 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.deepEqual(dug, [67, 66, 65, 64])
  assert.equal(bot.blockAt(new Vec3(-3, 67, 0)).name, 'dirt')
  assert.equal(bot.blockAt(new Vec3(2, 63, 0)).name, 'stone')
})

test('tidy rechecks a forgotten pillar before peeling the next block', () => {
  const { bot, set } = fixture()
  for (let y = 64; y <= 67; y++) set(2, y, 0, 'dirt')
  const plan = require('../src/behaviours/area-tidy').plan(bot, {}, bot.entity.position, 5)
  assert.equal(plan.targets.length, 4)
  const next = plan.targets[1]
  assert.equal(plan.safe(bot, {}, next, plan.area), false)
  set(2, 67, 0)
  assert.equal(plan.safe(bot, {}, next, plan.area), true)
  set(2, 64, 1, 'chest')
  assert.equal(plan.safe(bot, {}, next, plan.area), false)
})

test('tidy seeks confirmed dirt beyond local range without chasing unknown distant chests', async () => {
  const { bot, ticker, order, set } = fixture(0)
  set(2, 63, 0)
  bot.openChest = async () => { throw Error('too far') }
  bot._tickerCtx.peerChests = [{ x: 70, y: 64, z: 0 }, { x: 85, y: 64, z: 0, contents: { dirt: 20 }, at: Date.now() }]
  order('tidy')
  await ticker.tick()
  await ticker.tick()
  assert.equal(bot._tickerCtx.patch.supply.k, '85,64,0')
})

test('patch continues after a bad placement and reports what remains', async () => {
  for (const failed of ['rejected', 'unverified']) {
    const { bot, order, ticker, chats, set } = fixture()
    set(-2, 63, 0)
    set(2, 63, 0)
    const place = bot.placeBlock.bind(bot)
    bot.placeBlock = async (ref, face) => {
      if (ref.position.x > 0) return place(ref, face)
      if (failed === 'rejected') throw new Error('missed face')
    }
    order('patch 5')
    await ticker.tick()
    await ticker.tick()
    assert.equal(bot.blockAt(new Vec3(2, 63, 0)).name, 'dirt')
    assert.match(chats.at(-1), /placement (failed|unverified): 1 dirt placed, 1 blocks remaining/)
  }
})

test('patch skips an unreachable walk and finishes an independent repair', async () => {
  const { bot, order, ticker, chats, set } = fixture()
  set(-5, 63, 0)
  set(2, 63, 0)
  order('patch 7')
  await ticker.tick()
  assert.ok(bot.pathfinder.goal)
  bot._tickerCtx.patch.deadline = 1
  await ticker.tick()
  await ticker.tick()
  assert.equal(bot.blockAt(new Vec3(2, 63, 0)).name, 'dirt')
  assert.match(chats.at(-1), /out of reach: 1 dirt placed, 1 blocks remaining/)
})

test('tidy clears bare suspended wood and stone in one order while leaving a carpeted floor', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  const read = bot.blockAt
  bot.blockAt = pos => {
    const b = read(pos)
    if (b.name === 'oak_log') b.getProperties = () => ({ axis: 'y' })
    return b
  }
  set(2, 67, 0, 'oak_log')
  set(-2, 66, 0, 'diorite')
  set(-2, 64, 2, 'dirt')
  set(-2, 65, 2, 'white_carpet')
  bot.canDigBlock = () => true
  bot.dig = async ({ position: p }) => set(p.x, p.y, p.z)
  order('tidy')
  for (let i = 0; i < 10 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.equal(bot.blockAt(new Vec3(2, 67, 0)).name, 'air')
  assert.equal(bot.blockAt(new Vec3(-2, 66, 0)).name, 'air')
  assert.equal(bot.blockAt(new Vec3(-2, 65, 2)).name, 'white_carpet')
  assert.match(chats.at(-1), /tidy done.*removed 2/)
})

test('tidy at accepts nearby whole coordinates, preserving owner height and visibility checks', () => {
  const { bot, order, chats } = fixture()
  for (const msg of ['tidy 10 at 65 0', 'tidy 10 at 1.5 0', 'tidy 10 at 48 48', 'tidy 10 at 2']) {
    order(msg)
    assert.ok(!bot._tickerCtx.deforest)
  }
  order('tidy 10 at 58 -12')
  const a = bot._tickerCtx.deforest.bounds
  assert.deepEqual([a.minX, a.minY, a.minZ], [48, 64, -22])
  order('stop')
  delete bot.players.Owner
  order('tidy 10 at 58 -12')
  assert.match(chats.at(-1), /stand near me/)
})

test('broadcast tidy splits cuts and fills, recovers an absent slot and reports one total', async t => {
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'crew-'))
  const prev = process.env
  process.env = { ...prev, BOT_BODY: 'baritone', BOT_FLEET: 'IdkBot2,IdkBot3,IdkBot4', BOT_MEMORY_FILE: path.join(dir, 'memory.json') }
  t.after(() => { process.env = prev; fs.rmSync(dir, { recursive: true, force: true }) })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const a = fixture(), b = fixture()
  b.bot.username = 'IdkBot3'
  for (const client of [a, b]) {
    const { bot } = client
    bot.players.IdkBot2 = bot.players.IdkBot3 = bot.players.IdkBot4 = {}
    bot.blockAt = a.bot.blockAt
    bot.placeBlock = a.bot.placeBlock.bind(bot)
    bot.canDigBlock = () => true
    bot.dig = async ({ position: p }) => a.set(p.x, p.y, p.z)
  }
  for (const z of [-1, 0, 1]) {
    a.set(1, 64, z, 'dead_bush')
    a.set(-2, 63, 2 * z)
  }
  a.order('IdkBot2: tidy 5')
  assert.equal(a.bot._tickerCtx.deforest.logs.length, 3)
  a.order('tidy 5')
  b.order('tidy 5')
  const queue = c => c.bot._tickerCtx.deforest.logs.map(t => t.pos.z)
  assert.deepEqual(queue(a), [1])
  assert.deepEqual(queue(b), [-1])
  for (let i = 0; i < 16; i++) {
    now += 1000
    for (const c of [a, b]) if (!c.bot._tickerCtx.paused) await c.ticker.tick()
    if (i === 1) {
      for (const c of [a, b]) assert.equal(c.bot._tickerCtx.patch?.targets.length, 1)
    }
  }
  const lines = [...a.chats, ...b.chats].filter(s => /^tidy (done|partial)/.test(s))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /tidy done.*removed 3, placed 3 dirt/)
  a.order('tidy 5')
  await a.ticker.tick()
  assert.ok(a.bot._tickerCtx.deforest.tidy.wait)
  a.order('stop')
  now += 6000
  await a.ticker.tick()
  assert.equal(a.bot._tickerCtx.deforest, null)
  assert.ok(!a.bot._tickerCtx.patch)
})

test('tidy resurveys newly exposed dirt work and bounds repeated changes', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  const place = bot.placeBlock
  set(2, 63, 1)
  let n = 0
  bot.placeBlock = async (...args) => {
    await place.call(bot, ...args)
    n++
    set(2, 63, n % 2 ? -1 : 1)
  }
  order('tidy 5')
  for (let i = 0; i < 16 && !bot._tickerCtx.paused; i++) await ticker.tick()
  assert.equal(n, 4)
  assert.match(chats.at(-1), /tidy partial.*placed 4 dirt.*1 dirt remaining/)
})

test('tidy crew keeps a long approach alive, drops stale work and tolerates lost shared storage', t => {
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'crew-'))
  const prev = process.env
  process.env = { ...prev, BOT_BODY: 'baritone', BOT_FLEET: 'A,B', BOT_MEMORY_FILE: path.join(dir, 'memory.json') }
  t.after(() => { process.env = prev; fs.rmSync(dir, { recursive: true, force: true }) })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const open = username => require('../src/tidy-crew').crew({ username, game: { dimension: 'overworld' }, players: { A: {}, B: {} } }, 'Owner', new Vec3(1, 64, 2), 5)
  const a = open('A'), b = open('B')
  a.finish({ placed: 2 })
  for (let i = 0; i < 6; i++) {
    now += 3000
    assert.ok(b.heartbeat())
  }
  assert.equal(a.poll(), false)
  b.finish({ placed: 1 })
  assert.equal(b.poll().length, 2)
  now += 20000
  assert.equal(b.heartbeat(), false)
  const c = open('A')
  fs.rmSync(dir, { recursive: true })
  now += 5000
  assert.ok(c.heartbeat())
  c.finish({ placed: 4 })
  assert.equal(c.poll()[0].placed, 4)
})

test('patch at keeps the visible owner height, checks range and refuses unloaded corners', () => {
  const { bot, order, set, chats } = fixture()
  for (const msg of ['patch 8 at 1.5 0', 'patch 8 at 46 46', 'patch 8 at 5']) {
    order(msg)
    assert.ok(!bot._tickerCtx.patch)
  }
  set(53, 64, -16, 'unknown')
  order('patch 8 at 45 -8')
  assert.match(chats.at(-1), /area not loaded/)
  set(53, 64, -16)
  set(45, 63, -8)
  order('patch 8 at 45 -8')
  const { area } = bot._tickerCtx.patch
  assert.deepEqual([area.cx, area.minY, area.cz], [45, 64, -8])
  order('stop')
  delete bot.players.Owner
  order('patch 8 at 45 -8')
  assert.match(chats.at(-1), /can't see you/)
})

test('broadcast patch assigns complete columns and one worker finishes missing slots', async t => {
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'patch-crew-'))
  const prev = process.env
  process.env = { ...prev, BOT_BODY: 'baritone', BOT_FLEET: 'IdkBot2,IdkBot3,IdkBot4', BOT_MEMORY_FILE: path.join(dir, 'memory.json') }
  t.after(() => { process.env = prev; fs.rmSync(dir, { recursive: true, force: true }) })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const a = fixture(), b = fixture()
  b.bot.username = 'IdkBot3'
  for (const { bot } of [a, b]) {
    bot.players.IdkBot2 = bot.players.IdkBot3 = bot.players.IdkBot4 = {}
    bot.blockAt = a.bot.blockAt
    bot.placeBlock = a.bot.placeBlock.bind(bot)
  }
  for (const z of [-2, 0, 2]) {
    a.set(-1, 63, z)
    a.set(-1, 62, z)
  }
  a.order('IdkBot2: patch 5')
  assert.equal(a.bot._tickerCtx.patch.targets.length, 6)
  a.order('patch 5')
  b.order('patch 5')
  const columns = c => c.bot._tickerCtx.patch.targets.map(p => p.z)
  assert.deepEqual(columns(a), [2, 2])
  assert.deepEqual(columns(b), [0, 0])
  for (let i = 0; i < 12; i++) {
    now += 1000
    for (const c of [a, b]) if (!c.bot._tickerCtx.paused) await c.ticker.tick()
  }
  const lines = [...a.chats, ...b.chats].filter(s => /dirt placed/.test(s))
  assert.deepEqual(lines, ['patch done: 6 dirt placed, 0 blocks remaining'])
  a.set(-1, 63, -2)
  a.order('patch 5')
  assert.ok(a.bot._tickerCtx.patch.wait)
  a.order('stop')
  now += 10000
  await a.ticker.tick()
  assert.equal(a.bot._tickerCtx.patch, null)
  assert.equal(a.bot.blockAt(new Vec3(-1, 63, -2)).name, 'air')
})

test('patch stocks consecutive jobs on one chest trip, then rescans freshly exposed holes', async t => {
  const { bot, ticker, order, set, chats } = fixture(0)
  const patch = require('../src/behaviours/tidy-ground')
  const jobs = patch.jobs
  t.mock.method(patch, 'jobs', (...args) => jobs(...args).flatMap(job => job.targets.map(p => ({ ...job, targets: [p] }))))
  set(1, 63, 0)
  set(-1, 63, 0)
  set(2, 64, 0, 'chest')
  const trips = [], pack = []
  bot._tickerCtx.chests = [{ x: 2, y: 64, z: 0 }]
  bot.inventory.items = () => pack.filter(i => i.count > 0)
  bot.openChest = async () => ({
    containerItems: () => [{ name: 'dirt', count: 32, type: 1 }],
    withdraw: async (_, __, n) => { pack.push({ name: 'dirt', count: n }); trips.push(n) },
    close() {},
  })
  const place = bot.placeBlock.bind(bot)
  bot.placeBlock = async (...args) => {
    await place(...args)
    if (!--bot.heldItem.count && trips.length === 1) set(0, 63, 2)
  }
  order('patch 5')
  for (let i = 0; i < 6 && bot._tickerCtx.patch; i++) await ticker.tick()
  assert.deepEqual(trips, [2, 1])
  assert.match(chats.at(-1), /done: 3 dirt placed, 0 blocks remaining/)
})

test('patch finishes with the owner offline and no autonomous mode', async () => {
  const { bot, ticker, order, set, chats } = fixture()
  set(1, 63, 0)
  order('patch 5')
  delete bot.players.Owner
  bot._tickerCtx.autonomous = false
  bot._tickerCtx.unseenTicks = 10
  assert.equal((await ticker.tick()).decision.action, 'patch')
  assert.equal(bot._tickerCtx.unseenTicks, 0)
  assert.match(chats.at(-1), /done: 1 dirt placed, 0 blocks remaining/)
})

test('tidy collects dirt for all assigned repair jobs in one visit', async t => {
  const { bot, ticker, order, set } = fixture(0)
  const tidy = require('../src/behaviours/area-tidy')
  const ctx = bot._tickerCtx
  ctx.chests = [{ x: 2, y: 64, z: 0 }]
  set(2, 64, 0, 'chest')
  const pack = []
  bot.inventory.items = () => pack
  bot.openChest = async () => ({
    containerItems: () => [{ name: 'dirt', count: 32, type: 1 }],
    withdraw: async (_, __, n) => pack.push({ name: 'dirt', count: n }),
    close() {},
  })
  t.mock.method(tidy, 'fills', (_, __, area) => [1, -1].map(x => {
    set(x, 63, 0)
    return { area, targets: [new Vec3(x, 63, 0)], next: 0, placed: 0, filled: 0 }
  }))
  order('tidy 5')
  for (let i = 0; i < 4 && !pack.length; i++) await ticker.tick()
  assert.deepEqual(pack, [{ name: 'dirt', count: 2 }])
})
