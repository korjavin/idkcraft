'use strict'

// 1b1a.2.3: a V2 flat restock with a full pack banks the surplus into a
// field chest outside the square, then resumes the same episode.

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const flat = require('../src/behaviours/flat')
const fs = require('../src/behaviours/field-storage')
const packroom = require('../src/behaviours/packroom')

const saved = {}
const STUBS = ['storageChests', 'fieldChestUsable', 'findChestSpot', 'placeStorageBlock', 'carriedFieldChest', 'restoreStorageCursor', 'provisionFieldChest', 'restoreFieldBuffer']

function fullPack(extra = []) {
  const items = [{ name: 'dirt', count: 64, stackSize: 64, type: 1 }, ...extra]
  let t = 100
  while (items.length < 36) items.push({ name: 'poppy', count: 64, stackSize: 64, type: t++ })
  return items
}

function mockBot(items, at = new Vec3(20, 64, 0)) {
  return {
    entity: { position: at },
    registry: { foodsByName: { bread: {} } },
    inventory: { items: () => items, emptySlotCount: () => 36 - items.length },
  }
}

function episode() {
  const f = { cx: 0, cz: 0, r: 8, level: 63, tile: { i: 1, n: 3 }, filled: 5, total: 9, holes: [{ x: 1, z: 1 }], phase: 'dig', ticks: 40 }
  f.dig = { round: flat.DIG_ROUNDS.indexOf('near'), ticks: 3 }
  return f
}

const tick = () => new Promise((r) => setImmediate(r))
async function land(ctx) {
  for (let i = 0; i < 20 && ctx.digInFlight; i++) await tick()
  await tick()
}

describe('1b1a.2.3 flat field bank', () => {
  let body, lines, log
  beforeEach(() => {
    body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    require('../src/behaviours/stockpile') // injects field storage, as at boot
    for (const k of STUBS) saved[k] = fs[k]
    saved.withChest = packroom.withChest
    fs.restoreStorageCursor = async () => {}
    fs.placeStorageBlock = async () => false
    fs.carriedFieldChest = () => null
    fs.findChestSpot = () => null
    fs.provisionFieldChest = async () => false
    fs.restoreFieldBuffer = async () => true
    lines = []
    log = console.log
    console.log = (l) => lines.push(String(l))
  })
  afterEach(() => {
    process.env.BOT_BODY = body
    for (const k of STUBS) fs[k] = saved[k]
    packroom.withChest = saved.withChest
    console.log = log
  })

  function chestAt(pos, onDeposit) {
    fs.storageChests = () => [pos]
    fs.fieldChestUsable = () => true
    packroom.withChest = async (bot, ctx, fn, at) => {
      onDeposit && onDeposit(at)
      return { status: 'ok', value: await fn({ deposit: async (type) => bot._take(type) }) }
    }
  }

  it('banks into a chest outside the square and resumes square/level/strip/progress', async () => {
    const items = fullPack([{ name: 'diamond_pickaxe', count: 1, stackSize: 1, type: 7 }])
    const bot = mockBot(items)
    bot._take = (type) => { const i = items.findIndex((s) => s.type === type); if (i >= 0) items.splice(i, 1) }
    let used = null
    chestAt(new Vec3(19, 64, 0), (at) => { used = at })
    const f = episode()
    const ctx = { flat: f }
    assert.equal(flat.bankWanted(bot, f), true)
    flat.bankTick(bot, ctx, f)
    await land(ctx)
    assert.equal(used.x, 19)
    assert.ok(items.some((i) => i.name === 'diamond_pickaxe'), 'kit stays')
    assert.ok(items.some((i) => i.name === 'dirt'), 'fill stays')
    assert.ok(bot.inventory.emptySlotCount() > 0)
    assert.equal(flat.bankWanted(bot, f), false)
    assert.deepEqual([f.cx, f.cz, f.r, f.level, f.tile.i, f.filled, f.phase], [0, 0, 8, 63, 1, 5, 'dig'])
    assert.ok(f.dig, 'the restock round continues')
    assert.ok(lines.some((l) => l.includes('room=true')), lines.join('\n'))
  })

  it('a partial fill stack accepts the drop: no banking', () => {
    const items = fullPack()
    items[0].count = 30
    assert.equal(flat.bankWanted(mockBot(items), episode()), false)
  })

  it('a partial cobblestone stack does not take the near round dirt: banks', () => {
    const items = fullPack()
    items[1] = { name: 'cobblestone', count: 10, stackSize: 64, type: 4 }
    assert.equal(flat.bankWanted(mockBot(items), episode()), true)
  })

  it('waits until the body is outside the square', () => {
    assert.equal(flat.bankWanted(mockBot(fullPack(), new Vec3(3, 64, 3)), episode()), false)
  })

  it('a carried chest is placed outside the square and filled; a full first chest falls through', async () => {
    const items = fullPack()
    const bot = mockBot(items)
    const opened = []
    chestAt(new Vec3(19, 64, 1), (at) => opened.push(at.z))
    bot._take = (type) => {
      if (opened.at(-1) === 1) throw new Error('chest full')
      const i = items.findIndex((s) => s.type === type)
      if (i >= 0) items.splice(i, 1)
    }
    fs.carriedFieldChest = () => ({ name: 'chest' })
    fs.findChestSpot = (b, c, tried, ok) => [new Vec3(5, 64, 0), new Vec3(19, 64, 2)].find(ok)
    let placed = null
    fs.placeStorageBlock = async (b, c, pos) => { placed = pos; return true }
    const f = episode()
    const ctx = { flat: f }
    flat.bankTick(bot, ctx, f)
    await land(ctx)
    assert.equal(placed.x, 19)
    assert.deepEqual(opened, [1, 2])
    assert.ok(f.dig)
    assert.ok(lines.some((l) => l.includes('room=true')), lines.join('\n'))
  })

  it('no chest anywhere: crafts one from carried wood outside the square, remembers it and resumes', async () => {
    const items = fullPack()
    const bot = mockBot(items)
    bot._take = (type) => { const i = items.findIndex((s) => s.type === type); if (i >= 0) items.splice(i, 1) }
    chestAt(new Vec3(2, 64, 0)) // inside the square: ignored
    fs.findChestSpot = (b, c, tried, ok) => [new Vec3(5, 64, 0), new Vec3(19, 64, 2)].find(ok)
    let allow = null
    fs.provisionFieldChest = async (b, c, pos, supplies, active, storage) => {
      allow = storage.allow
      assert.equal(pos.x, 19)
      return true
    }
    const f = episode()
    const ctx = { flat: f }
    flat.bankTick(bot, ctx, f)
    await land(ctx)
    assert.equal(allow({ x: 3, z: 3 }), false, 'table spots inside the square are refused')
    assert.equal(allow({ x: 19, z: 3 }), true)
    assert.deepEqual(ctx.chests, [{ x: 19, y: 64, z: 2 }])
    assert.ok(f.dig)
    assert.ok(lines.some((l) => l.includes('room=true')), lines.join('\n'))
  })

  it('provisionFieldChest never uses or places a table where storage.allow refuses', async () => {
    const real = saved.provisionFieldChest
    const placed = []
    const table = { name: 'crafting_table', count: 1, type: 9 }
    const at = new Vec3(12, 64, 0)
    const bot = {
      entity: { position: new Vec3(10.5, 64, 0.5) },
      registry: { itemsByName: {}, blocksByName: {} },
      inventory: { items: () => [table], emptySlotCount: () => 5 },
      craft: async () => {},
      equip: async () => {},
      placeBlock: async (below) => { placed.push(below.position.offset(0, 1, 0)) },
      findBlock: () => ({ name: 'crafting_table', position: new Vec3(9, 64, 0) }),
      findBlocks: () => [],
      blockAt: (p) => p.y < 64 ? { name: 'stone', boundingBox: 'block', position: p } : { name: 'air', boundingBox: 'empty', position: p },
    }
    const allow = (p) => p.x >= 11
    await real(bot, {}, at, () => [{ name: 'oak_planks', count: 8 }], () => true, { allow }, () => {})
    assert.ok(placed.length > 0, 'a table spot was tried')
    assert.ok(placed.every((p) => allow(p)), `placed ${placed.map(String)}`)
  })

  it('a stop (parked episode) during banking stops deposits and keeps the parked job', async () => {
    const items = fullPack()
    const bot = mockBot(items)
    const f = episode()
    const ctx = { flat: f }
    let n = 0
    bot._take = (type) => { n++; f.parked = true; const i = items.findIndex((s) => s.type === type); if (i >= 0) items.splice(i, 1) }
    chestAt(new Vec3(19, 64, 0))
    flat.bankTick(bot, ctx, f)
    await land(ctx)
    assert.equal(n, 1)
    assert.ok(f.dig, 'parked job untouched for a later flat resume')
    assert.ok(lines.some((l) => l.includes('stale landing dropped')))
  })

  it('V1 never banks', () => {
    process.env.BOT_BODY = ''
    assert.equal(flat.bankWanted(mockBot(fullPack()), episode()), false)
  })

  it('a chest inside the square is never used; no storage ends honestly', async () => {
    chestAt(new Vec3(2, 64, 0))
    const f = episode()
    const ctx = { flat: f }
    flat.bankTick(mockBot(fullPack()), ctx, f)
    assert.equal(ctx.digInFlight, undefined)
    assert.equal(f.dig, null)
    assert.ok(lines.some((l) => l.includes('flat bank skipped: no storage outside the square')), lines.join('\n'))
  })

  it('refused deposits back off honestly', async () => {
    const items = fullPack()
    const bot = mockBot(items)
    bot._take = () => { throw new Error('refused') }
    chestAt(new Vec3(19, 64, 0))
    const f = episode()
    const ctx = { flat: f }
    flat.bankTick(bot, ctx, f)
    await land(ctx)
    assert.equal(f.dig, null)
    assert.ok(lines.some((l) => l.includes('put=0 room=false')), lines.join('\n'))
  })

  it('a stop or new flat during banking cannot resume the old square', async () => {
    const items = fullPack()
    const bot = mockBot(items)
    bot._take = (type) => { const i = items.findIndex((s) => s.type === type); if (i >= 0) items.splice(i, 1) }
    chestAt(new Vec3(19, 64, 0))
    const f = episode()
    const ctx = { flat: f }
    flat.bankTick(bot, ctx, f)
    const g = episode()
    ctx.flat = g
    await land(ctx)
    assert.ok(lines.some((l) => l.includes('flat bank stale landing dropped')), lines.join('\n'))
    assert.ok(f.dig && g.dig)
    assert.equal(f.banks, 1)
    assert.equal(g.banks, undefined)
  })

  it('impossible bootstrap backs off and the retry cap holds', async () => {
    fs.storageChests = () => []
    fs.findChestSpot = () => new Vec3(19, 64, 0)
    fs.carriedFieldChest = () => ({ name: 'chest' })
    fs.placeStorageBlock = async () => false
    const f = episode()
    f.banks = 2
    const ctx = { flat: f }
    flat.bankTick(mockBot(fullPack()), ctx, f)
    assert.ok(lines.some((l) => l.includes('retries spent')))
    const f2 = episode()
    const ctx2 = { flat: f2 }
    flat.bankTick(mockBot(fullPack()), ctx2, f2)
    await land(ctx2)
    assert.equal(f2.dig, null)
    assert.ok(lines.some((l) => l.includes('put=0 room=false')), lines.join('\n'))
  })
})
