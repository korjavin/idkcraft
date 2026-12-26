'use strict'

// idkcraft-qwyl: chest-first for castlefetch wood legs with cross-bot
// reuse. Before a gather leg or a craft step for a stocked material
// (planks first), the leg withdraws from a remembered chest in radius —
// own sightings plus peer bots' memory files (read-only, the
// BOT_CASTLE_PEER precedent); gather/craft cover only what chests cannot.

const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const fetch = require('../src/behaviours/castlefetch')
const stockpile = require('../src/behaviours/stockpile')

const SITE = { x: 100, y: 64, z: 200 }

function makeBot({ items = [], at = { x: SITE.x - 4, y: 64, z: SITE.z - 4 } } = {}) {
  return {
    username: 'IdkBot',
    entity: { position: { ...at } },
    inventory: { items: () => items },
    spawnPoint: { x: 0, y: 64, z: 0 },
    registry: { blocksByName: { chest: { id: 54 } } },
    findBlocks: () => [], // no footprint chest on the site
  }
}

function castleState() {
  return { site: { ...SITE }, rot: 0, blueprintVersion: 1, phase: 'body', blocked: {}, parked: false }
}

// Temp memory dir with BOT_MEMORY_FILE pointed at BotA.json; restored after.
let prevEnv
let tmpDir
afterEach(() => {
  if (prevEnv === undefined) delete process.env.BOT_MEMORY_FILE
  else process.env.BOT_MEMORY_FILE = prevEnv
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (_) { /* best-effort */ } tmpDir = null }
})

function memoryDir(peerDocs) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwyl-'))
  prevEnv = process.env.BOT_MEMORY_FILE
  process.env.BOT_MEMORY_FILE = path.join(tmpDir, 'BotA.json')
  const docs = { 'BotA.json': { v: 1 }, ...(peerDocs || {}) }
  for (const [name, doc] of Object.entries(docs)) {
    fs.writeFileSync(path.join(tmpDir, name), JSON.stringify(doc))
  }
  return tmpDir
}

function worldOf(bot) {
  return require('../src/memory').worldKey(bot)
}

describe('qwyl chest-first: remembered chests spare the gather/craft legs', () => {
  it('stocked planks: pickChest takes the remembered sighting in radius (no chop)', () => {
    const bot = makeBot()
    const chest = { x: SITE.x - 10, y: 64, z: SITE.z - 10 } // ~8 blocks away
    const ctx = { castle: castleState(), chests: [chest] }
    const f = {}
    const picked = fetch.pickChest(bot, ctx, f, 'planks')
    assert.ok(picked, 'a remembered chest in radius is picked')
    assert.equal(picked.bank, true, 'remembered chests draw like bank chests')
    assert.deepEqual([picked.at.x, picked.at.y, picked.at.z], [chest.x, chest.y, chest.z])
    assert.ok(f.chestTried.has(`${chest.x},${chest.y},${chest.z}`), 'tried stamped, never re-opened')
  })

  it('unstocked: no remembered chest in radius -> null, gather as today', () => {
    const bot = makeBot()
    const ctx = { castle: castleState(), chests: [{ x: SITE.x + 1500, y: 64, z: SITE.z }] }
    assert.equal(fetch.pickChest(bot, ctx, {}, 'planks'), null, 'far sighting out of radius: no chest leg')
    assert.equal(fetch.pickChest(bot, { castle: castleState() }, {}, 'planks'), null, 'no sightings at all: no chest leg')
  })

  it('tried sightings stay skipped', () => {
    const bot = makeBot()
    const chest = { x: SITE.x - 10, y: 64, z: SITE.z - 10 }
    const ctx = { castle: castleState(), chests: [chest] }
    const f = { chestTried: new Set([`${chest.x},${chest.y},${chest.z}`]) }
    assert.equal(fetch.pickChest(bot, ctx, f, 'planks'), null, 'drained chest never re-walked in-leg')
  })

  it('cross-bot: a peer memory chest is picked, peer file untouched', () => {
    const bot = makeBot()
    const world = worldOf(bot)
    const peerChest = { x: SITE.x - 6, y: 64, z: SITE.z - 6 }
    memoryDir({ 'BotB.json': { v: 1, world, chests: [peerChest] } })
    const before = fs.readFileSync(path.join(tmpDir, 'BotB.json'), 'utf8')
    const ctx = { castle: castleState() }
    const picked = fetch.pickChest(bot, ctx, {}, 'planks')
    assert.ok(picked, 'peer chest picked without any own sighting')
    assert.deepEqual([picked.at.x, picked.at.y, picked.at.z], [peerChest.x, peerChest.y, peerChest.z])
    assert.deepEqual(ctx.peerChests, [peerChest], 'peer sightings cached on ctx')
    assert.equal(fs.readFileSync(path.join(tmpDir, 'BotB.json'), 'utf8'), before, 'peer file never written')
  })

  it('a bare sighting cannot hide the latest valid peer read of the same chest', () => {
    const bot = makeBot()
    const world = worldOf(bot)
    const now = Date.now()
    const spot = { x: 10, y: 64, z: 10 }
    const stocked = { ...spot, at: now - 100, contents: { iron_hoe: 1 } }
    memoryDir({
      'BotB.json': { v: 1, world, chests: [spot] },
      'BotC.json': { v: 1, world, chests: [stocked] },
      'BotD.json': { v: 1, world, chests: [{ ...spot, at: now - 200, contents: {} }] },
      'BotE.json': { v: 1, world, chests: [{ ...spot, at: now + 100, contents: {} }] },
    })
    assert.deepEqual(stockpile.refreshPeerChests(bot, {}, now), [stocked])
  })

  it('peer scan skips own, other-world and corrupt files; dedupes and caps', () => {
    const bot = makeBot()
    const world = worldOf(bot)
    const dup = { x: 10, y: 64, z: 10 }
    const many = []
    for (let i = 0; i < stockpile.CHEST_SIGHT_MAX + 8; i++) many.push({ x: 1000 + i, y: 64, z: 1000 })
    memoryDir({
      'BotB.json': { v: 1, world, chests: [dup, { x: 11, y: 64, z: 11 }] },
      'BotC.json': { v: 1, world, chests: [...many, dup] },
      'BotD.json': { v: 1, world: 'spawn:9,9,9', chests: [{ x: 12, y: 64, z: 12 }] },
    })
    fs.writeFileSync(path.join(tmpDir, 'BotE.json'), '{ corrupt')
    const ctx = {}
    const peers = stockpile.refreshPeerChests(bot, ctx)
    assert.equal(peers.length, stockpile.CHEST_SIGHT_MAX + 1, 'no combined cap: every peer sighting collected once (per-file cap stays)')
    assert.deepEqual(peers[0], dup, 'first peer sighting kept once')
    assert.equal(peers.filter((c) => c.x === dup.x && c.z === dup.z).length, 1, 'cross-file dupe dropped')
    assert.ok(!peers.some((c) => c.x === 12), 'other-world file ignored')
  })

  it('a full first peer file never hides a later peer\'s nearby chest', () => {
    const bot = makeBot()
    const world = worldOf(bot)
    const far = []
    for (let i = 0; i < stockpile.CHEST_SIGHT_MAX; i++) far.push({ x: 1000 + i, y: 64, z: 1000 })
    const near = { x: SITE.x - 6, y: 64, z: SITE.z - 6 }
    memoryDir({
      'BotB.json': { v: 1, world, chests: far },
      'BotC.json': { v: 1, world, chests: [near] },
    })
    const ctx = { castle: castleState() }
    const all = stockpile.nearbyChestsAll(bot, ctx, [])
    assert.ok(all.some((c) => c.x === near.x && c.z === near.z), 'later peer nearby chest surfaces')
    assert.equal(all[0].x, near.x, 'nearest first across files')
  })

  it('empty chest opened once: every unheld kind dry-marked, no re-walks within the window', () => {
    const bot = makeBot()
    const chest = { x: SITE.x - 10, y: 64, z: SITE.z - 10 }
    const k = `${chest.x},${chest.y},${chest.z}`
    const ctx = { castle: castleState(), chests: [chest] }
    // What chestTick now does after one open of an empty bank chest: the
    // visiting kind's own drain mark plus one mark per unheld kind.
    fetch.snapshotChest(ctx, k, {})
    fetch.dryMarkEmpties(ctx, bot, k, {}, 'planks')
    fetch.markChestDry(ctx, 'planks', k)
    for (const kind of Object.keys(fetch.FETCH)) {
      assert.ok(typeof ctx.castleChestDry[`${kind}@${k}`] === 'number', `${kind} dry-marked from one open`)
    }
    assert.equal(fetch.pickChest(bot, ctx, {}, 'stone'), null, 'stone never re-walks the opened chest')
    assert.equal(fetch.pickChest(bot, ctx, {}, 'torch'), null, 'torch never re-walks the opened chest')
    // Past the window both caches expire and the chest is eligible again.
    for (const key of Object.keys(ctx.castleChestDry)) ctx.castleChestDry[key] -= fetch.CHEST_DRY_MS + 1
    ctx.castleChestState[k].ts -= fetch.CHEST_DRY_MS + 1
    assert.ok(fetch.pickChest(bot, ctx, {}, 'stone'), 'chest eligible again after the window')
  })

  it('stocked chest: the held kind stays eligible, the rest go dry', () => {
    const bot = makeBot()
    const chest = { x: SITE.x - 10, y: 64, z: SITE.z - 10 }
    const k = `${chest.x},${chest.y},${chest.z}`
    const ctx = { castle: castleState(), chests: [chest] }
    fetch.snapshotChest(ctx, k, { cobblestone: 10 })
    fetch.dryMarkEmpties(ctx, bot, k, { cobblestone: 10 }, 'planks')
    assert.ok(!ctx.castleChestDry[`stone@${k}`], 'stone held: never dry-marked')
    assert.ok(typeof ctx.castleChestDry[`torch@${k}`] === 'number', 'torch unheld: dry-marked')
    assert.ok(fetch.pickChest(bot, ctx, {}, 'stone'), 'stone still walks to its stock')
    assert.equal(fetch.pickChest(bot, ctx, {}, 'torch'), null, 'torch skips the stone-only chest')
  })

  it('snapshot alone answers: empty snapshot skips the walk, stale entries drop fast', () => {
    const bot = makeBot()
    const chest = { x: SITE.x - 10, y: 64, z: SITE.z - 10 }
    const k = `${chest.x},${chest.y},${chest.z}`
    const ctx = { castle: castleState(), chests: [chest] }
    // Repeat legs read the snapshot instead of re-walking: an empty
    // snapshot skips the chest with no dry mark at all.
    fetch.snapshotChest(ctx, k, {})
    assert.equal(fetch.pickChest(bot, ctx, {}, 'stone'), null, 'fresh empty snapshot: no walk')
    assert.ok(fetch.freshChestState(ctx, k), 'snapshot fresh within TTL')
    // Failed withdrawal against cached state: invalidate immediately.
    fetch.dropChestState(ctx, k)
    assert.equal(fetch.freshChestState(ctx, k), null, 'dropped entry reads stale at once')
    assert.ok(fetch.pickChest(bot, ctx, {}, 'stone'), 'no snapshot, no dry mark: chest tried again')
  })

  it('a bank between snapshot and pick re-arms the chest: no wait for the TTL', () => {
    const bot = makeBot()
    const chest = { x: SITE.x - 10, y: 64, z: SITE.z - 10 }
    const k = `${chest.x},${chest.y},${chest.z}`
    const ctx = { castle: castleState(), home: { chest }, chests: [chest] }
    // A stone leg opened the home chest when it held no stone.
    fetch.snapshotChest(ctx, k, {})
    fetch.dryMarkEmpties(ctx, bot, k, {}, 'planks')
    assert.equal(fetch.pickChest(bot, ctx, {}, 'stone'), null, 'empty snapshot: no walk')
    // Then stockpile banks the quarry's cobble into the home chest.
    stockpile.rearmCastleDraw(ctx, ['10 cobblestone'])
    const picked = fetch.pickChest(bot, ctx, {}, 'stone')
    assert.ok(picked, 'banked stock is drawable without waiting out the TTL')
    assert.deepEqual([picked.at.x, picked.at.y, picked.at.z], [chest.x, chest.y, chest.z])
    // Coal/dirt still leave both caches alone.
    fetch.snapshotChest(ctx, k, {})
    stockpile.rearmCastleDraw(ctx, ['64 coal'])
    assert.equal(fetch.pickChest(bot, ctx, {}, 'stone'), null, 'non-material bank: snapshot stands')
  })

  it('a home-chest bank re-arms only the home chest: remembered snapshots stand', () => {
    const bot = makeBot()
    const home = { x: SITE.x - 10, y: 64, z: SITE.z - 10 }
    const hk = `${home.x},${home.y},${home.z}`
    const rem = { x: SITE.x - 12, y: 64, z: SITE.z - 12 }
    const rk = `${rem.x},${rem.y},${rem.z}`
    const ctx = { castle: castleState(), home: { chest: home }, chests: [home, rem] }
    // Both chests opened empty by earlier legs.
    fetch.snapshotChest(ctx, hk, {})
    fetch.snapshotChest(ctx, rk, {})
    fetch.markChestDry(ctx, 'stone', hk)
    fetch.markChestDry(ctx, 'stone', rk)
    // Then stockpile banks the quarry's cobble into the home chest.
    stockpile.rearmCastleDraw(ctx, ['10 cobblestone'])
    assert.equal(fetch.freshChestState(ctx, hk), null, 'home snapshot re-armed')
    assert.ok(!ctx.castleChestDry[`stone@${hk}`], 'home dry mark re-armed')
    assert.ok(fetch.freshChestState(ctx, rk), 'remembered snapshot survives the deposit')
    assert.ok(typeof ctx.castleChestDry[`stone@${rk}`] === 'number', 'remembered dry mark survives the deposit')
    const picked = fetch.pickChest(bot, ctx, {}, 'stone')
    assert.ok(picked, 'banked stock is drawable without waiting out the TTL')
    assert.deepEqual([picked.at.x, picked.at.y, picked.at.z], [home.x, home.y, home.z])
    assert.equal(
      fetch.pickChest(bot, ctx, { chestTried: new Set([hk]) }, 'stone'),
      null,
      'remembered sighting still skipped after the re-arm',
    )
  })

  it('a flight timeout at the home bank marks only the visiting kind', () => {
    const home = { x: SITE.x - 10, y: 64, z: SITE.z - 10 }
    const hk = `${home.x},${home.y},${home.z}`
    const ctx = { castle: castleState(), home: { chest: home }, chests: [home] }
    // Slow-but-successful draw at the bot's own bank: only stone goes dry.
    fetch.markTimeoutChest(ctx, 'stone', hk)
    assert.ok(typeof ctx.castleChestDry[`stone@${hk}`] === 'number', 'visiting kind marked')
    for (const kind of Object.keys(fetch.FETCH)) {
      if (kind === 'stone') continue
      assert.ok(!ctx.castleChestDry[`${kind}@${hk}`], `${kind} spared at the own bank`)
    }
    // A remembered sighting timing out still informs every kind.
    const rem = { x: SITE.x - 12, y: 64, z: SITE.z - 12 }
    const rk = `${rem.x},${rem.y},${rem.z}`
    ctx.chests.push(rem)
    fetch.markTimeoutChest(ctx, 'stone', rk)
    for (const kind of Object.keys(fetch.FETCH)) {
      assert.ok(typeof ctx.castleChestDry[`${kind}@${rk}`] === 'number', `${kind} dry-marked at a non-bank sighting`)
    }
  })

  it('nearbyChestsAll merges own + peer, nearest first, home excluded', () => {
    const bot = makeBot()
    const home = { x: SITE.x - 4, y: 64, z: SITE.z - 4 }
    const ctx = {
      home: { chest: home },
      chests: [{ x: SITE.x - 20, y: 64, z: SITE.z - 20 }, home],
      peerChests: [{ x: SITE.x - 6, y: 64, z: SITE.z - 6 }],
      peerChestsAt: Date.now(),
    }
    const all = stockpile.nearbyChestsAll(bot, ctx, [])
    assert.deepEqual(all.map((c) => c.x), [SITE.x - 6, SITE.x - 20], 'peer-first by distance, home excluded')
    const own = stockpile.nearbyChests(bot, ctx, [])
    assert.deepEqual(own.map((c) => c.x), [SITE.x - 6, SITE.x - 20], 'all chests are shared: bring sees peer chests too')
  })
})
