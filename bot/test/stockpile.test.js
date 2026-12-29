'use strict'

// Home chest stockpile (idkcraft-atl.14): keeps, spot scan, withdraw
// helpers and the step behaviour against a fake chest window.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const stockpile = require('../src/behaviours/stockpile')
const { trackPlaced } = require('../src/behaviours/util')

function pos(x, y, z) {
  return {
    x, y, z,
    distanceTo: (q) => Math.hypot(x - q.x, y - q.y, z - q.z),
    clone() { return pos(x, y, z) },
    floored() { return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } },
  }
}

// Fake block world: key 'x,y,z' -> name, default 'air'. Solid ground plane
// at y=63 (dirt) so dy-0 spots always have ground unless overridden.
function world(over = {}) {
  const cells = { ...over }
  return {
    cells,
    blockAt: (p) => ({ name: cells[`${p.x},${p.y},${p.z}`] || (p.y < 64 ? 'dirt' : 'air'), position: pos(p.x, p.y, p.z) }),
  }
}

function mockBot({ inv = [], cells = {}, chest = [], failDeposit = false, failOpen = false, failDig = false } = {}) {
  const w = world(cells)
  const chats = []
  const calls = { goals: [], opens: 0, deposits: [], withdraws: [], closes: 0, digs: [] }
  const ids = {}
  let nextId = 1
  const idOf = (name) => {
    if (!(name in ids)) ids[name] = nextId++
    return ids[name]
  }
  for (const i of inv) idOf(i.name)
  for (const s of chest) idOf(s.name)
  const bot = {
    calls, chats, inv, chest,
    entity: { position: pos(0, 64, 0), onGround: true },
    world: { getBlock: () => null },
    registry: { itemsByName: new Proxy({}, { get: (_, n) => ({ id: idOf(n) }) }) },
    pathfinder: {
      goal: null,
      setGoal: (g) => { calls.goals.push(g && g.constructor && g.constructor.name); bot.pathfinder.goal = g },
      isMoving: () => false,
    },
    inventory: { items: () => inv },
    blockAt: (p) => w.blockAt(p),
    equip: async () => {},
    dig: async (cell) => {
      if (failDig) throw new Error('dig refused')
      calls.digs.push(cell && cell.name)
      const q = cell && cell.position
      if (q) delete w.cells[`${Math.floor(q.x)},${Math.floor(q.y)},${Math.floor(q.z)}`]
    },
    placeBlock: async (ref, face) => {
      const p = ref && ref.position ? ref.position : { x: 5, y: 63, z: 1 }
      const f = face || { x: 0, y: 1, z: 0 }
      w.cells[`${p.x + f.x},${p.y + f.y},${p.z + f.z}`] = 'chest'
      const ix = inv.findIndex((i) => i.name === 'chest')
      if (ix >= 0) {
        if (inv[ix].count <= 1) inv.splice(ix, 1)
        else inv[ix].count--
      }
    },
    openChest: async () => {
      calls.opens++
      if (failOpen) throw new Error('chest blocked')
      return {
        containerItems: () => chest.map((s) => ({ name: s.name, type: idOf(s.name), metadata: null, count: s.count })),
        deposit: async (type, _meta, count) => {
          if (failDeposit) throw new Error('full')
          const name = Object.keys(ids).find((k) => ids[k] === type)
          let n = count
          for (let k = inv.length - 1; k >= 0 && n > 0; k--) {
            if (inv[k].name !== name) continue
            const take = Math.min(inv[k].count, n)
            inv[k].count -= take
            n -= take
            calls.deposits.push(`${take} ${name}`)
            if (inv[k].count <= 0) inv.splice(k, 1)
          }
          const at = chest.find((s) => s.name === name)
          if (at) at.count += count - n
          else if (count - n > 0) chest.push({ name, count: count - n })
        },
        withdraw: async (type, _meta, count) => {
          const name = Object.keys(ids).find((k) => ids[k] === type)
          let n = count
          for (let k = chest.length - 1; k >= 0 && n > 0; k--) {
            if (chest[k].name !== name) continue
            const take = Math.min(chest[k].count, n)
            chest[k].count -= take
            n -= take
            calls.withdraws.push(`${take} ${name}`)
            if (chest[k].count <= 0) chest.splice(k, 1)
          }
          const got = count - n
          if (got > 0) {
            const at = inv.find((i) => i.name === name)
            if (at) at.count += got
            else inv.push({ name, count: got })
          }
        },
        close: () => { calls.closes++ },
      }
    },
    chat: (m) => { chats.push(String(m)) },
  }
  return bot
}

function homeCtx(over = {}) {
  return {
    lastGoalKey: null, stepStatus: 'running',
    home: { site: { x: 0, y: 64, z: 0 }, built: true, chest: null, ...(over.home || {}) },
    ...over.ctx,
  }
}

const flush = () => new Promise((r) => { setImmediate(() => setImmediate(r)) })

describe('ordinary V2 stockpile composting', () => {
  const registry = require('minecraft-data')('26.1.2')
  const Block = require('prismarine-block')(registry)

  async function fixture(t, { level = 1, body = 'baritone', count = 4 } = {}) {
    const prior = process.env.BOT_BODY
    process.env.BOT_BODY = body
    t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
    const at = new Vec3(1, 64, 0)
    const item = { name: 'leaf_litter', count, type: 11, slot: 36, hasCustomComponents: false }
    const bot = mockBot({ inv: [item, { name: 'wheat_seeds', count: 8 }, { name: 'bread', count: 10 }], cells: { '2,64,0': 'chest' } })
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    bot.game = { dimension: 'overworld' }
    const column = {}
    bot.world.getColumnAt = () => column
    const composter = registry.blocksByName.composter
    bot.registry.blocksByName = { composter }
    bot.findBlocks = () => [at]
    bot.canSeeBlock = () => true
    bot.inventory.emptySlotCount = () => 36 - bot.inv.length
    bot.equip = async invItem => { bot.heldItem = invItem }
    const ctx = homeCtx({
      home: { chest: new Vec3(2, 64, 0), interior: { min: new Vec3(0, 64, 0), max: new Vec3(5, 68, 5) } },
      ctx: { work: true, step: 'stockpile', body: { owner: 'work' } },
    })
    const state = { level, replaced: false, calls: 0 }
    const read = bot.blockAt
    bot.blockAt = p => {
      if (!at.equals(p)) return read(p)
      const block = state.replaced
        ? Block.fromStateId(registry.blocksByName.chest.defaultState, 0)
        : Block.fromProperties(composter.id, { level: String(state.level) }, 0)
      block.position = at
      return block
    }
    bot.placeBlock = async () => {}
    bot.heldItem = { name: 'composter' }
    trackPlaced(bot, ctx)
    await bot.placeBlock({ position: at.offset(0, -1, 0) }, new Vec3(0, 1, 0))
    bot.heldItem = null
    bot.activateBlock = async (_block, _face, _cursor, { canActivate }) => {
      if (!canActivate()) return
      state.calls++
      item.count--
      if (item.count === 0) bot.inv.splice(bot.inv.indexOf(item), 1)
      state.level++
      return { ok: true, result: 'SUCCESS' }
    }
    async function waitForPass() {
      const deadline = Date.now() + 2000
      while (ctx.stockpileInFlight && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(!!ctx.stockpileInFlight, false)
    }
    async function bank() {
      stockpile(bot, ctx)
      stockpile(bot, ctx)
      await flush()
    }
    return { bot, ctx, state, item, waitForPass, bank }
  }

  it('uses the string level from a real V2 chunk and confirms its inventory update', async t => {
    const { ctx, waitForPass } = await fixture(t)
    const { BaritoneBot } = require('../src/bridge/index')
    const { FakeTransport } = require('../src/bridge/transport')
    const transport = new FakeTransport({
      pos: { x: 0.5, y: 64, z: 0.5, onGround: true },
      blocks: { '1,63,0': 'stone', '2,64,0': 'chest', '0,63,0': 'stone' },
      inventory: [
        { slot: 36, name: 'composter', count: 1, hasCustomComponents: false },
        { slot: 37, name: 'leaf_litter', count: 1, hasCustomComponents: false },
      ],
    })
    const bot = new BaritoneBot(transport, { Vec3, registry, username: 'Worker' })
    t.after(() => bot.stop())
    await bot.start({ pollMs: 0 })
    const at = new Vec3(1, 64, 0)
    trackPlaced(bot, ctx)
    await bot.placeBlock(bot.blockAt(at.offset(0, -1, 0)), new Vec3(0, 1, 0))
    assert.equal(bot.blockAt(at).getProperties().level, '0')
    assert.equal(bot.canSeeBlock(bot.blockAt(at)), true)
    assert.equal(bot.inventory.items()[0].hasCustomComponents, false)
    const call = transport.call.bind(transport)
    transport.call = async (method, params) => {
      const reply = await call(method, params)
      if (method === 'interact.block' && reply.attempted !== false) {
        assert.equal(params.requirePrimaryUse, true)
        assert.deepEqual([params.x, params.y, params.z], at.toArray())
        assert.equal(bot.heldItem.name, 'leaf_litter')
        const stateId = Block.fromProperties(registry.blocksByName.composter.id, { level: '1' }, 0).stateId
        transport.inject('block.update', { x: at.x, y: at.y, z: at.z, stateId })
        transport.state.inventory = []
        transport.inject('inventory.update', { slot: 37, item: null, selected: 1 })
      }
      return reply
    }
    // Native crouch can change after the last state poll. The wire must
    // refuse this click before vanilla's secondary-use placement path.
    transport.state.input.sneak = true
    stockpile(bot, ctx)
    await waitForPass()
    assert.equal(transport.state.blockInteracts, undefined)
    assert.equal(bot.blockAt(at).getProperties().level, '0')
    assert.equal(bot.heldItem.count, 1)

    transport.state.input.sneak = false
    ctx.stepGen = 1
    stockpile(bot, ctx)
    assert.equal(ctx.stockpileInFlight, true)
    await waitForPass()
    assert.equal(transport.state.blockInteracts?.length, 1)
    assert.equal(bot.blockAt(at).getProperties().level, '1')
    assert.equal(bot.inventory.items().length, 0)
  })

  it('distinguishes consumed inputs with and without a level advance and banks after an unconfirmed click', async t => {
    const f = await fixture(t)
    const logs = t.mock.method(console, 'log', () => {})
    f.bot.activateBlock = async (_block, _face, _cursor, { canActivate }) => {
      assert.equal(canActivate(), true)
      if (++f.state.calls <= 2) f.item.count--
      if (f.state.calls === 1) f.state.level++
      return { ok: true, result: 'SUCCESS' }
    }
    stockpile(f.bot, f.ctx)
    assert.equal(f.ctx.stockpileInFlight, true)
    stockpile(f.bot, f.ctx)
    await f.waitForPass()
    assert.equal(f.state.calls, 3)
    assert.equal(f.item.count, 2)
    assert.deepEqual(f.bot.calls.goals, [])
    const compost = logs.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('compost action='))
    assert.match(compost[0], /confirmed consumed=1 .*level=1->2/)
    assert.match(compost[1], /confirmed consumed=1 .*level=2->2/)
    assert.match(compost[2], /unconfirmed consumed=0 .*level=2->2/)
    const now = Date.now()
    t.mock.method(Date, 'now', () => now + 6000)
    f.ctx.stepGen = 1
    await f.bank()
    assert.equal(f.state.calls, 3)
    assert.deepEqual(f.bot.calls.deposits, ['2 leaf_litter'])
    assert.deepEqual(f.bot.calls.withdraws, [])
    assert.equal(f.ctx.stepStatus, 'done')
  })

  it('bounds a productive pass and sends the remainder to storage', async t => {
    const f = await fixture(t, { level: 2, count: 10 })
    f.bot.activateBlock = async (_block, _face, _cursor, { canActivate }) => {
      assert.equal(canActivate(), true)
      f.state.calls++
      f.item.count--
      return { ok: true, result: 'SUCCESS' }
    }
    stockpile(f.bot, f.ctx)
    await f.waitForPass()
    assert.equal(f.state.calls, 6)
    await f.bank()
    assert.deepEqual(f.bot.calls.deposits, ['4 leaf_litter'])
  })

  it('feeds leaves before surplus plants, retaining the pooled saplings and each seed reserve', async t => {
    const f = await fixture(t, { count: 1 })
    const stack = (name, count, slot) => ({ name, count, slot, type: registry.itemsByName[name].id, hasCustomComponents: false })
    f.bot.inv.splice(0, 2, stack('birch_sapling', 4, 36), stack('oak_sapling', 5, 37),
      stack('wheat_seeds', 9, 38), stack('pumpkin_seeds', 9, 39), stack('oak_leaves', 1, 40),
      { ...stack('birch_leaves', 3, 41), hasCustomComponents: true })
    const clicks = []
    // bridge/look.js calls canActivate at dispatch and returns the raw interact reply.
    f.bot.activateBlock = async (_b, _face, _cursor, opts) => {
      if (!opts.canActivate()) return
      clicks.push(f.bot.heldItem.name)
      f.bot.heldItem.count--
      f.state.level++
      return { ok: true, result: 'SUCCESS' }
    }
    stockpile(f.bot, f.ctx)
    await f.waitForPass()
    assert.deepEqual(clicks, ['oak_leaves', 'oak_sapling', 'wheat_seeds', 'pumpkin_seeds'])
    assert.deepEqual(f.bot.inv.slice(0, 6).map(i => i.count), [4, 4, 8, 8, 0, 3])
  })

  it('rechecks the pooled reserve after equipping a sapling', async t => {
    const f = await fixture(t, { count: 5 })
    f.item.name = 'oak_sapling'
    f.bot.inv.unshift({ name: 'birch_sapling', count: 4, hasCustomComponents: false })
    f.bot.equip = async item => { f.bot.heldItem = item; f.bot.inv[0].count-- }
    stockpile(f.bot, f.ctx)
    await f.waitForPass()
    assert.equal(f.state.calls, 0)
    assert.equal(f.item.count, 5)
  })

  it('collects after the final leaf matures on a later pass and retains plain meal for planting', async t => {
    const f = await fixture(t, { level: 6, count: 1 })
    f.item.name = 'oak_leaves'
    stockpile(f.bot, f.ctx)
    await f.waitForPass()
    assert.equal(f.state.level, 7)
    f.ctx.stepGen = 1
    f.state.level = 8
    f.bot.heldItem = null
    f.bot.activateBlock = async (_b, _face, _cursor, opts) => {
      if (!opts.canActivate()) return
      f.state.level = 0
      f.bot.inv.push({ name: 'bone_meal', count: 1, hasCustomComponents: false })
      return { ok: true, result: 'SUCCESS' }
    }
    stockpile(f.bot, f.ctx)
    await f.waitForPass()
    assert.equal(f.state.level, 0)
    assert.deepEqual(stockpile.depositPlan(f.bot, f.ctx), [])
    f.bot.inv.at(-1).count = 9
    assert.deepEqual(stockpile.depositPlan(f.bot, f.ctx), [{ name: 'bone_meal', count: 1 }])
    await f.bank()
    assert.deepEqual(f.bot.calls.deposits, ['1 bone_meal'])
  })

  it('stops feeding when the composter reaches level seven', async t => {
    const f = await fixture(t, { level: 6 })
    stockpile(f.bot, f.ctx)
    await f.waitForPass()
    assert.deepEqual(f.state, { level: 7, replaced: false, calls: 1 })
    await f.bank()
    assert.deepEqual(f.bot.calls.deposits, ['3 leaf_litter'])
  })

  for (const produces of [true, false]) {
    it(`collects at level eight and credits ${produces ? 'a real' : 'no unobserved'} bone-meal increment`, async t => {
      const f = await fixture(t, { level: 8, count: 1 })
      const logs = t.mock.method(console, 'log', () => {})
      const feed = f.bot.activateBlock
      f.bot.activateBlock = async (...args) => {
        if (f.state.level !== 8) return feed(...args)
        assert.equal(args[3].canActivate(), true)
        f.state.calls++
        f.state.level = 0
        if (produces) setTimeout(() => f.bot.inv.push({ name: 'bone_meal', count: 1, hasCustomComponents: false }), 60)
        return { ok: true, result: 'SUCCESS' }
      }
      stockpile(f.bot, f.ctx)
      await f.waitForPass()
      assert.ok(logs.mock.calls.some(call => call.arguments[0].includes(
        `compost action=collect outcome=${produces ? 'confirmed' : 'unconfirmed'} consumed=0 output=${produces ? 1 : 0} level=8->0`)))
      assert.equal(f.state.calls, produces ? 2 : 1)
      assert.deepEqual(f.bot.calls.goals, [])
    })
  }

  for (const late of ['owner', 'order', 'cursor', 'window', 'pose', 'block', 'station receipt', 'hand', 'component flag']) {
    it(`rechecks ${late} after aiming, before a feed click`, async t => {
      const f = await fixture(t)
      const click = f.bot.activateBlock
      f.bot.activateBlock = async (...args) => {
        await flush()
        if (late === 'owner') f.ctx.body.owner = 'fight'
        if (late === 'order') f.ctx.bring = { by: 'owner' }
        if (late === 'cursor') f.bot.inventory.selectedItem = f.item
        if (late === 'window') f.bot.currentWindow = {}
        if (late === 'pose') f.bot.entity.position.x += 0.2
        if (late === 'block') f.state.replaced = true
        if (late === 'station receipt') f.ctx.placedByBot.clear()
        if (late === 'hand') f.bot.heldItem = { name: 'oak_sapling', type: 17, count: 1 }
        if (late === 'component flag') f.item.hasCustomComponents = true
        return click(...args)
      }
      stockpile(f.bot, f.ctx)
      await f.waitForPass()
      assert.equal(f.state.calls, 0)
      assert.equal(f.item.count, 4)
      assert.equal(f.ctx.stepStatus, 'running')
    })
  }

  for (const reason of ['v1', 'invisible', 'foreign', 'untracked', 'new column', 'new dimension', 'no output room', 'too far for output', 'named input', 'custom components', 'legacy inventory wire']) {
    it(`uses ordinary banking when composting cannot run: ${reason}`, async t => {
      const output = reason === 'no output room' || reason === 'too far for output'
      const f = await fixture(t, { body: reason === 'v1' ? 'mineflayer' : 'baritone', level: output ? 8 : 1 })
      if (reason === 'invisible') f.bot.canSeeBlock = () => false
      if (reason === 'foreign') f.ctx.home.interior = { min: new Vec3(15, 64, 15), max: new Vec3(20, 68, 20) }
      if (reason === 'untracked') f.ctx.placedByBot.clear()
      if (reason === 'new column') f.bot.world.getColumnAt = () => ({})
      if (reason === 'new dimension') f.bot.game.dimension = 'the_nether'
      if (reason === 'no output room') f.bot.inventory.emptySlotCount = () => 0
      if (reason === 'too far for output') f.bot.entity.position.z += 2
      if (reason === 'named input') f.item.customName = 'Keep'
      if (reason === 'custom components') f.item.hasCustomComponents = true
      if (reason === 'legacy inventory wire') delete f.item.hasCustomComponents
      await f.bank()
      assert.equal(f.state.calls, 0)
      assert.deepEqual(f.bot.calls.deposits, ['4 leaf_litter'])
      assert.deepEqual(f.bot.calls.withdraws, [])
    })
  }
})

describe('V2 capacity banking', () => {
  const { decide, goalFacts } = require('../src/goal')
  const chestAt = { x: 2, y: 64, z: 0 }

  function capacityBot(t, { inv, chest, cells = { '2,64,0': 'chest' }, failOpen = false } = {}) {
    const priorBody = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (priorBody === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = priorBody })
    const bot = mockBot({
      inv: inv || [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
        ...Array.from({ length: 34 }, () => ({ name: 'bone', count: 64 }))],
      cells, chest, failOpen,
    })
    bot.inventory.emptySlotCount = () => 36 - bot.inv.length
    bot._syncWindow = async () => {}
    const open = bot.openChest
    bot.openChest = async (...args) => {
      const window = await open(...args)
      window.inventoryStart = 27
      window.inventoryEnd = 63
      const item = stack => ({ ...stack, type: bot.registry.itemsByName[stack.name].id, metadata: null, stackSize: 64 })
      Object.defineProperty(window, 'slots', { get() {
        const contents = []
        for (const stack of bot.chest) {
          for (let left = stack.count; left > 0; left -= 64) contents.push(item({ ...stack, count: Math.min(left, 64) }))
        }
        const slots = Array(63).fill(null)
        contents.slice(0, 27).forEach((entry, i) => { slots[i] = entry })
        bot.inv.forEach((entry, i) => { slots[27 + i] = item(entry) })
        return slots
      } })
      return window
    }
    bot.time = { timeOfDay: 6000 }
    bot.health = bot.food = 20
    bot.players = { Owner: { username: 'Owner', entity: { position: pos(2, 64, 2) } } }
    return bot
  }

  function blockedGather() {
    return homeCtx({
      home: { chest: chestAt },
      ctx: {
        work: true, step: 'gather', stepStatus: 'failed:pack-full', haul: { bone: 64 },
        gather: { final: 'failed:pack-full', atLogs: 0, failPos: pos(0, 64, 0) },
      },
    })
  }

  async function deposit(bot, ctx) {
    stockpile(bot, ctx) // aim at the chest
    stockpile(bot, ctx) // open and deposit
    await flush()
  }

  function heldStone(t) {
    const fetch = require('../src/behaviours/castlefetch')
    const castle = require('../src/behaviours/castle')
    const bot = capacityBot(t, { cells: {} })
    bot.mine = t.mock.fn(async () => {})
    bot.tossStack = t.mock.fn()
    const ctx = homeCtx({ ctx: { work: true, step: 'castlefetch', stepStatus: 'running',
      castle: { site: pos(10, 64, 0), rot: 0, blueprintVersion: 1, phase: 'body', blocked: {} },
      castleWord: { kind: 'stone', left: 100 } } })
    t.mock.method(castle, 'menuFact', () => 'stone-none')
    const stone = { at: Date.now(), pos: pos(42, 64, 0), hopTried: ['2,64,0'] }
    const torch = { at: Date.now(), pos: pos(15, 64, 0) }
    const sources = { kind: 'stone', at: Date.now(), kinds: { stone, torch } }
    ctx.stepFail = { castlefetch: sources }
    return { bot, ctx, fetch, sources, stone, torch }
  }

  function adoptChest(bot, ctx) {
    ctx.home.chest = chestAt
    const blockAt = bot.blockAt
    bot.blockAt = p => p.x === 2 && p.y === 64 && p.z === 0
      ? { name: 'chest', position: pos(2, 64, 0) } : blockAt(p)
  }

  function directStone(t) {
    const state = heldStone(t)
    const { bot, ctx, sources } = state
    // The stone quarry has no source hold, so the real fetch uses its
    // normal storage/dig ladder. Another material keeps its own hold.
    delete sources.kinds.stone
    sources.kind = 'torch'
    bot.heldItem = bot.inv[0]
    return state
  }

  // The unblocked direct/acquire leg has a genuinely loaded outdoor face.
  // Its first new operation must preserve capacity and use checked digging.
  function expectQuarryAfterRoom(bot, ctx, fetch) {
    bot.entity.position = pos(-45.5, 64, 0.5)
    bot.heldItem = bot.inv.find(i => i.name.endsWith('_pickaxe'))
    bot.supportsGuardedDig = true
    bot.game = { dimension: 'overworld', minY: 0, height: 80 }
    bot.spawnPoint = pos(0, 64, 0)
    bot.blockAt = p => {
      const rock = p.x === -45 && p.y === 64 && p.z === 0
      const name = p.y < 64 ? 'bedrock' : rock ? 'andesite' : 'air'
      return { position: p, name, stateId: rock ? 2 : name === 'air' ? 0 : 1, boundingBox: name === 'air' ? 'empty' : 'block' }
    }
    let started = 0
    bot.dig = async (_b, _look, _face, check, guard) => {
      assert.equal(guard.expectedStateId, 2)
      assert.ok(check() && guard.consume())
      started++
    }
    fetch(bot, ctx)
    assert.equal(started, 1)
    assert.equal(bot.mine.mock.callCount(), 0)
  }

  it('uses the existing lawful bank for a same-project prep shortage and releases only after a real deposit', async t => {
    const { bot, ctx, fetch } = directStone(t)
    adoptChest(bot, ctx)
    Object.assign(ctx.castle, { fleetProject: 1, phase: 'prep' })
    ctx.castleWord = { word: 'blocked', prepSupply: true }
    require('../src/behaviours/castle').menuFact.mock.mockImplementation(() => 'blocked')
    t.mock.method(fetch, 'prepStoneNeed', () => 64)
    stockpile.holdAcquireCapacity(ctx, 'stone', 'dirt')
    const wait = stockpile.acquireCapacity(ctx, 'stone')
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    const trip = ctx.capacityBank
    assert.equal(trip.hold, wait)
    ctx.castleWord = { word: 'blocked', prepSupply: true }
    assert.equal(stockpile.currentCapacityBank(ctx), trip)
    const project = ctx.castle
    ctx.castle = { ...project }
    assert.equal(stockpile.currentCapacityBank(ctx), null)
    ctx.castle = project
    ctx.castleWord = { kind: 'stone', left: 3 }
    assert.equal(stockpile.currentCapacityBank(ctx), null)
    ctx.castleWord = { word: 'blocked', prepSupply: true }
    assert.equal(bot.inventory.emptySlotCount(), 0)
    await deposit(bot, ctx)
    assert.ok(trip.ready)
    assert.ok(bot.inventory.emptySlotCount() > 0)
    assert.ok(bot.chest.some(i => i.name === 'bone' && i.count > 0))
    assert.ok(!stockpile.acquireCapacity(ctx, 'stone'))
    assert.equal(bot.tossStack.mock.callCount(), 0)
  })

  it('resumes direct stone from another work step after real inventory room returns', async t => {
    const { bot, ctx, fetch, sources } = directStone(t)
    assert.ok(!fetch.demand(bot, ctx).acquire)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    assert.notEqual((await decide(bot, ctx)).action, 'castlefetch')
    for (let i = 0; i < 3; i++) {
      assert.equal(fetch.demand(bot, ctx), null)
      assert.notEqual((await decide(bot, ctx)).action, 'castlefetch')
    }
    assert.equal(bot.mine.mock.callCount(), 0)
    assert.equal(bot.tossStack.mock.callCount(), 0)
    bot.inv[2] = { name: 'dirt', count: 12 }
    assert.equal(fetch.demand(bot, ctx), null, 'a partial dirt stack cannot accept mixed quarry drops')
    bot.inv.pop()
    assert.equal((await decide(bot, ctx)).action, 'castlefetch')
    assert.ok(!fetch.demand(bot, ctx).acquire)
    assert.equal(ctx.stepFail.castlefetch, sources)
    expectQuarryAfterRoom(bot, ctx, fetch)
  })

  it('starts a bounded bank when a direct stone route becomes available after the terminal tick', async t => {
    const { bot, ctx, fetch, sources } = directStone(t)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    assert.notEqual((await decide(bot, ctx)).action, 'stockpile')
    adoptChest(bot, ctx)
    now += 5100
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    assert.equal(ctx.capacityBank.step, 'castlefetch')
    await deposit(bot, ctx)
    assert.ok(ctx.capacityBank.ready)
    assert.equal((await decide(bot, ctx)).action, 'castlefetch')
    assert.equal(ctx.stepFail.castlefetch, sources)
    assert.equal(bot.tossStack.mock.callCount(), 0)
  })

  it('lays a direct stone partial from a full pack without claiming the quarry has failed', async t => {
    const { bot, ctx, fetch, sources } = directStone(t)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    await decide(bot, ctx)
    // The bag is still full. Eight stones above the reserve can already
    // be laid, less than a full building batch.
    bot.inv[2] = { name: 'andesite', count: 32 }
    bot.blockAt = () => null
    require('../src/behaviours/castle').menuFact.mock.restore()
    assert.equal(goalFacts(bot, ctx).castle, 'stone-some')
    require('../src/step').stepDone(ctx)
    assert.equal((await decide(bot, ctx)).action, 'castle')
    assert.equal(ctx.stepFail.castlefetch, sources)
    assert.equal(sources.kinds.stone, undefined)
    assert.equal(bot.mine.mock.callCount(), 0)
  })

  it('immediately lays a direct partial when the chestless reserve holds the last slot', async t => {
    const { bot, ctx, fetch, sources } = directStone(t)
    bot.players = {}
    bot.inv.pop()
    bot.inv[2] = { name: 'andesite', count: 32 }
    bot.blockAt = () => null
    require('../src/behaviours/castle').menuFact.mock.restore()
    assert.equal(bot.inventory.emptySlotCount(), 1)
    assert.equal(stockpile.roomForDrop(bot, ctx), false)
    assert.equal(goalFacts(bot, ctx).castle, 'stone-some')
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    assert.ok(stockpile.acquireCapacity(ctx, 'stone'))
    assert.equal((await decide(bot, ctx)).action, 'castle')
    assert.equal(ctx.stepFail.castlefetch, sources)
    assert.equal(sources.kinds.stone, undefined)
    assert.equal(bot.mine.mock.callCount(), 0)
    assert.equal(bot.tossStack.mock.callCount(), 0)
  })

  it('banks for a partial lighthouse stripe draw instead of abandoning the stocked chest', async t => {
    const { bot, ctx, fetch } = directStone(t)
    adoptChest(bot, ctx)
    ctx.castle.blueprintVersion = require('../src/castle').lighthouseVersion(92)
    ctx.castleWord = { kind: 'white_stripe', left: 100 }
    require('../src/behaviours/castle').menuFact.mock.mockImplementation(() => 'white_stripe-none')
    const draw = t.mock.method(stockpile, 'withdrawAnyFromChest', async () => ({
      got: 3, name: 'diorite', counts: { granite: 64, oak_planks: 64 }, why: 'pack-full',
    }))
    fetch(bot, ctx)
    await flush()
    fetch(bot, ctx)
    assert.ok(stockpile.acquireCapacity(ctx, 'white_stripe'))
    assert.equal(draw.mock.callCount(), 1)
    assert.equal(bot.mine.mock.callCount(), 0)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
  })

  it('banks a direct stone capacity failure immediately when a safe chest is already available', async t => {
    const { bot, ctx, fetch, sources } = directStone(t)
    adoptChest(bot, ctx)
    // The source chest was tried before digging. It can still take a deposit.
    ctx.castleFetch = { kind: 'stone', chestDone: true, chestTried: new Set(['2,64,0']) }
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    await deposit(bot, ctx)
    assert.ok(ctx.capacityBank.ready)
    assert.equal((await decide(bot, ctx)).action, 'castlefetch')
    assert.equal(ctx.stepFail.castlefetch, sources)
  })

  it('only wakes the same direct stone project while ordinary safe work still needs stone', async t => {
    const { bot, ctx, fetch } = directStone(t)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    fetch(bot, ctx)
    await decide(bot, ctx)
    adoptChest(bot, ctx)
    now += 5100
    const wait = stockpile.acquireCapacity(ctx, 'stone')
    assert.ok(wait)
    ctx.paused = true
    await decide(bot, ctx)
    assert.ok(!ctx.capacityBank)
    ctx.paused = false
    ctx.llmOrder = { explicit: true }
    await decide(bot, ctx)
    assert.ok(!ctx.capacityBank)
    ctx.llmOrder = null
    bot.time.timeOfDay = 18000
    await decide(bot, ctx)
    assert.ok(!ctx.capacityBank)
    bot.time.timeOfDay = 6000
    bot.entities = { 1: { type: 'mob', name: 'zombie', position: pos(2, 64, 0) } }
    await decide(bot, ctx)
    assert.ok(!ctx.capacityBank)
    bot.entities = {}
    ctx.castleWord.left = 0
    await decide(bot, ctx)
    assert.ok(!ctx.capacityBank)
    ctx.castleWord.left = 100
    ctx.castle = { ...ctx.castle, site: pos(25, 64, 0) }
    await decide(bot, ctx)
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), null)
    assert.ok(!ctx.capacityBank)
    assert.equal(bot.calls.deposits.length, 0)
    assert.equal(bot.mine.mock.callCount(), 0)
  })

  it('retains the actual acquire capacity failure until a free slot allows the owed stone again', async t => {
    const { bot, ctx, fetch, sources } = heldStone(t)
    assert.equal(fetch.demand(bot, ctx).acquire, true)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    assert.equal(ctx.acquireHeld?.stone, undefined)
    await decide(bot, ctx)
    assert.equal(ctx.stepFail.castlefetch, sources)
    for (let i = 0; i < 3; i++) {
      assert.equal(fetch.demand(bot, ctx), null)
      assert.notEqual((await decide(bot, ctx)).action, 'castlefetch')
    }
    assert.equal(bot.tossStack.mock.callCount(), 0)
    assert.equal(bot.mine.mock.callCount(), 0)
    bot.inv.pop()
    assert.equal((await decide(bot, ctx)).action, 'castlefetch')
    assert.equal(fetch.demand(bot, ctx).acquire, true)
    expectQuarryAfterRoom(bot, ctx, fetch)
    assert.equal(ctx.stepFail.castlefetch, sources)
  })

  it('recovers delayed acquire capacity through a verified bank while retaining genuine source holds', async t => {
    const { bot, ctx, fetch, sources, stone, torch } = heldStone(t)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    await decide(bot, ctx)
    assert.equal(ctx.capacityBank, undefined)
    adoptChest(bot, ctx)
    now += 5001
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    assert.equal(ctx.capacityBank.step, 'castlefetch')
    await deposit(bot, ctx)
    assert.equal(ctx.capacityBank.ready, true)
    assert.ok(bot.calls.deposits.length > 0)
    assert.equal((await decide(bot, ctx)).action, 'castlefetch')
    assert.equal(ctx.stepFail.castlefetch, sources)
    assert.deepEqual(sources.kinds, { stone, torch })
    expectQuarryAfterRoom(bot, ctx, fetch)
    assert.equal(bot.tossStack.mock.callCount(), 0)
  })

  it('preserves an actual non-capacity acquire failure and its site cooldown', t => {
    const { bot, ctx, fetch } = heldStone(t)
    bot.mine = undefined
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-no-stone')
    assert.ok(ctx.acquireHeld.stone)
    assert.equal(ctx.castleFetchFailSite.kind, 'stone')
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), null)
  })

  it('hands a usable stone variant to the builder without spending the quarry hold', t => {
    const { bot, ctx, fetch, sources } = heldStone(t)
    bot.inv[2] = { name: 'andesite', count: 32 }
    fetch(bot, ctx)
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.acquireHeld?.stone, undefined)
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), null)
    require('../src/goal').recordOutcome(bot, ctx, {}, 'castlefetch', 'done', true, '')
    assert.equal(ctx.stepFail.castlefetch, sources)
    assert.ok(sources.kinds.stone)
  })

  it('stops the pending acquire bank when a different castle replaces its project', async t => {
    const { bot, ctx, fetch, sources } = heldStone(t)
    adoptChest(bot, ctx)
    fetch(bot, ctx)
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    const trip = ctx.capacityBank
    assert.equal(trip.step, 'castlefetch')
    ctx.castle = { ...ctx.castle, site: pos(20, 64, 0) }
    assert.equal(stockpile.currentCapacityBank(ctx), null)
    stockpile(bot, ctx)
    await decide(bot, ctx)
    assert.notEqual(ctx.capacityBank, trip)
    assert.equal(bot.calls.deposits.length, 0)
    assert.equal(ctx.stepFail.castlefetch, sources)
  })

  it('lets an owned interaction finish and a funded castle lay its batch before deferred banking', async t => {
    const { bot, ctx, fetch } = heldStone(t)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    fetch(bot, ctx)
    await decide(bot, ctx)
    adoptChest(bot, ctx)
    now += 5001
    for (const field of ['placeInFlight', 'digInFlight', 'castleBuildFlight']) {
      ctx[field] = true
      await decide(bot, ctx)
      assert.equal(ctx.capacityBank, undefined, field)
      ctx[field] = false
    }
    ctx.body = { owner: 'recover' }
    await decide(bot, ctx)
    assert.equal(ctx.capacityBank, undefined)
    bot.inv.pop()
    assert.equal(fetch.demand(bot, ctx), null, 'a free slot cannot preempt recovery')
    ctx.body.owner = 'work'
    ctx.placeInFlight = true
    assert.equal(fetch.demand(bot, ctx), null, 'a free slot cannot interrupt a placement')
    ctx.placeInFlight = false
    bot.inv[2] = { name: 'cobblestone', count: 48 }
    require('../src/behaviours/castle').menuFact.mock.mockImplementation(() => 'stone-batch')
    ctx.step = 'castle'
    ctx.stepStatus = 'running'
    assert.equal((await decide(bot, ctx)).action, 'castle')
    assert.equal(ctx.capacityBank, undefined)
    assert.equal(bot.calls.opens, 0)
  })

  it('banks a blocked gather before a waiting player haul and retries the gather', async t => {
    const bot = capacityBot(t)
    const ctx = blockedGather()
    const otherHold = { status: 'failed:unreachable' }
    ctx.stepFail = { forage: otherHold }
    assert.equal(goalFacts(bot, ctx).haul, 'waiting')
    assert.equal(goalFacts(bot, ctx).player, 'near')
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    assert.equal(ctx.capacityBank.step, 'gather')
    await deposit(bot, ctx)
    assert.ok(bot.inventory.emptySlotCount() > 0)
    assert.equal(bot.calls.opens, 1)
    assert.equal(bot.inv.some(item => item.name === 'stone_pickaxe'), true)
    assert.equal(ctx.stepFail.gather, undefined)
    assert.equal(ctx.stepFail.forage, otherHold)
    assert.equal(ctx.gather.final, null)
    assert.equal((await decide(bot, ctx)).action, 'gather')
  })

  it('keeps the originating hold when a partial deposit leaves every slot occupied', async t => {
    const inv = [{ name: 'dirt', count: stockpile.SCAFFOLD_KEEP + 1 }, { name: 'stone_pickaxe', count: 1 },
      ...Array.from({ length: 34 }, () => ({ name: 'bone', count: 64 }))]
    const bot = capacityBot(t, { inv })
    const open = bot.openChest
    bot.openChest = async (...args) => {
      const window = await open(...args)
      const put = window.deposit
      const dirt = bot.registry.itemsByName.dirt.id
      window.deposit = async (type, meta, count) => {
        if (type !== dirt) throw new Error('chest full')
        return put(type, meta, count)
      }
      return window
    }
    const ctx = blockedGather()
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    const hold = ctx.stepFail.gather
    await deposit(bot, ctx)
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.ok(bot.calls.deposits.length > 0)
    assert.equal(ctx.stepFail.gather, hold)
    assert.equal(ctx.gather.final, 'failed:pack-full')
    assert.equal(ctx.capacityBank.ready, undefined)
    await decide(bot, ctx)
    assert.equal(ctx.capacityBank, null)
  })

  it('uses a carried chest and then banks without attempting a discard', async t => {
    const inv = [{ name: 'chest', count: 1 }, { name: 'stone_pickaxe', count: 1 },
      ...Array.from({ length: 34 }, () => ({ name: 'bone', count: 64 }))]
    const bot = capacityBot(t, { inv })
    bot.entity.position = pos(4, 64, 0)
    const ctx = blockedGather()
    ctx.home.chest = null
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    await deposit(bot, ctx)
    assert.ok(ctx.home.chest, 'the real placement is adopted')
    await deposit(bot, ctx)
    assert.equal(ctx.stepFail.gather, undefined)
    assert.ok(bot.calls.deposits.length > 0)
  })

  it('retires only the blocked castle material hold after banking', async t => {
    const bot = capacityBot(t)
    const torch = { at: Date.now(), pos: pos(12, 64, 0) }
    const ctx = blockedGather()
    ctx.step = 'castlefetch'
    ctx.stepStatus = 'failed:castlefetch-pack-full'
    ctx.castleFetchFailKind = 'stone'
    ctx.stepFail = { castlefetch: { kinds: { torch }, parked: { fence: 'today' } } }
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    await deposit(bot, ctx)
    assert.ok(ctx.capacityBank.ready)
    assert.deepEqual(ctx.stepFail.castlefetch.kinds, { torch })
    assert.deepEqual(ctx.stepFail.castlefetch.parked, { fence: 'today' })
  })

  it('ends an expired banking walk and keeps the original hold', async t => {
    const bot = capacityBot(t)
    const ctx = blockedGather()
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    stockpile(bot, ctx)
    assert.ok(stockpile.capacityBankWalk(bot, ctx))
    ctx.capacityBank.until = Date.now() - 1
    stockpile(bot, ctx)
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(ctx.stepStatus, 'failed:capacity-banking-timeout')
    assert.equal(ctx.stepFail.gather.status, 'failed:pack-full')
    assert.equal(bot.calls.opens, 0)
  })

  it('never starts a transfer into a full incompatible chest', async t => {
    const bot = capacityBot(t, { chest: Array.from({ length: 27 }, () => ({ name: 'obsidian', count: 64 })) })
    const ctx = blockedGather()
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    await deposit(bot, ctx)
    assert.equal(bot.calls.opens, 1)
    assert.deepEqual(bot.calls.deposits, [])
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.equal(ctx.stepFail.gather.status, 'failed:pack-full')
  })

  it('puts a refused transfer back in a player slot before closing', async t => {
    const bot = capacityBot(t)
    const open = bot.openChest
    const restored = []
    bot.openChest = async () => {
      const window = await open()
      window.deposit = async () => {
        window.selectedItem = bot.inv.pop()
        throw new Error('destination refused the item')
      }
      bot.clickWindow = async (slot, button, mode) => {
        restored.push({ slot, button, mode })
        bot.inv.push(window.selectedItem)
        window.selectedItem = null
      }
      return window
    }
    const ctx = blockedGather()
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    await deposit(bot, ctx)
    assert.ok(restored.length > 0)
    assert.ok(restored.every(move => move.slot >= 27 && move.slot < 63 && move.button === 0 && move.mode === 0))
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.equal(bot.calls.closes, 1)
    assert.equal(ctx.stepFail.gather.status, 'failed:pack-full')
  })

  it('cancels a late open on a new order without depositing or erasing a replacement goal', async t => {
    const bot = capacityBot(t)
    const ctx = blockedGather()
    const open = bot.openChest
    let finishOpening
    bot.openChest = () => new Promise(resolve => { finishOpening = () => resolve(open()) })
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    const hold = ctx.stepFail.gather
    const replacement = {}
    bot.pathfinder.setGoal(replacement)
    ctx.lead = {}
    stockpile.cancelCapacityBank(bot, ctx)
    finishOpening()
    await flush()
    assert.equal(bot.pathfinder.goal, replacement)
    assert.equal(bot.calls.deposits.length, 0)
    assert.equal(bot.calls.closes, 1)
    assert.equal(ctx.stepFail.gather, hold)
  })

  for (const command of ['bring me food', 'go work']) {
    it(`waits for a picked-up bank stack to return before dispatching ${command}`, async t => {
      const { createTicker, handleChat, BEHAVIOURS } = require('../src/index')
      const bot = capacityBot(t)
      const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'idle', source: 'stub' }) } })
      const ctx = Object.assign(bot._tickerCtx, blockedGather())
      const open = bot.openChest
      let settleTransfer
      let restored = false
      bot.openChest = async (...args) => {
        const window = await open(...args)
        const close = window.close
        window.deposit = type => {
          const i = bot.inv.findIndex(item => bot.registry.itemsByName[item.name].id === type)
          window.selectedItem = bot.inv.splice(i, 1)[0]
          return new Promise((resolve, reject) => { settleTransfer = () => reject(new Error('refused deposit')) })
        }
        window.close = () => { bot.currentWindow = null; close() }
        bot.currentWindow = window
        return window
      }
      bot.clickWindow = async (slot, button, mode, window) => {
        assert.equal(window, bot.currentWindow)
        assert.ok(slot >= window.inventoryStart && slot < window.inventoryEnd && !window.slots[slot])
        bot.inv.push(window.selectedItem)
        window.selectedItem = null
        restored = true
      }
      const bring = t.mock.method(BEHAVIOURS, 'bring', async () => {
        assert.equal(bot.currentWindow, null)
        bot.currentWindow = { title: 'order chest' }
      })
      assert.equal((await decide(bot, ctx)).action, 'stockpile')
      stockpile(bot, ctx)
      stockpile(bot, ctx)
      await flush()
      assert.equal(typeof settleTransfer, 'function')
      assert.equal(bot.currentWindow.selectedItem.name, 'bone')
      handleChat(bot, ticker, 'Owner', command)
      assert.equal(ctx.capacityBank, null)
      assert.equal((await ticker.tick()).decision.source, 'bank-window')
      assert.equal(bring.mock.callCount(), 0)
      settleTransfer()
      await flush()
      assert.equal(restored, true)
      assert.equal(bot.calls.closes, 1)
      assert.equal(bot.inventory.emptySlotCount(), 0)
      const next = (await ticker.tick()).decision
      if (command === 'bring me food') assert.equal(next.action, 'bring')
      else assert.notEqual(next.source, 'bank-window')
    })
  }

  it('invalidates an unfinished chest open when daylight ends', async t => {
    const bot = capacityBot(t)
    const ctx = blockedGather()
    const open = bot.openChest
    let finishOpening
    bot.openChest = () => new Promise(resolve => { finishOpening = () => resolve(open()) })
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    bot.time.timeOfDay = 16000
    assert.equal((await decide(bot, ctx)).action, 'idle')
    assert.equal(ctx.capacityBank, null)
    finishOpening()
    await flush()
    assert.equal(bot.calls.deposits.length, 0)
    assert.equal(bot.calls.closes, 1)
    assert.equal(ctx.stepFail.gather.status, 'failed:pack-full')
  })

  it('neither overrides a completing explicit plan nor admits banking with no chest', async t => {
    const bot = capacityBot(t)
    const ctx = blockedGather()
    ctx.llmOrder = { explicit: true }
    ctx.observePlanTerminal = () => { ctx.llmOrder = null }
    await decide(bot, ctx)
    assert.equal(ctx.capacityBank, undefined)
    const homeless = { ...blockedGather(), home: null }
    await decide(bot, homeless)
    assert.equal(homeless.capacityBank, undefined)
  })

  function fieldBot(t, { blocks = {}, ...options } = {}) {
    const inv = options.inv || [{ name: 'stone_axe', count: 1 }, ...Array.from({ length: 35 }, () => ({ name: 'bone', count: 64 }))]
    const cells = { '1,64,0': 'oak_log', '1,65,0': 'oak_log', '1,66,0': 'oak_leaves', ...blocks }
    const bot = capacityBot(t, { ...options, inv, cells })
    const at = bot.blockAt
    bot.blockAt = p => {
      const block = at(p)
      block.boundingBox = block.name === 'air' || block.name === 'water' ? 'empty' : 'block'
      return block
    }
    bot.registry.blocksByName = Object.fromEntries(['oak_log', 'oak_leaves', 'chest', 'trapped_chest', 'crafting_table'].map(name => [name, bot.registry.itemsByName[name]]))
    bot.findBlocks = ({ matching }) => Object.entries(cells)
      .filter(([, name]) => [matching].flat().includes(bot.registry.blocksByName[name]?.id))
      .map(([key]) => pos(...key.split(',').map(Number)))
    bot.canDigBlock = () => true
    bot.equip = async item => { bot.heldItem = item }
    bot.tossStack = () => assert.fail('field recovery must retain the pack')
    return bot
  }

  async function cutOrBlock(bot, ctx) {
    const gather = require('../src/behaviours/gather')
    for (let i = 0; i < 12 && ctx.stepStatus === 'running' && !bot.calls.digs.length; i++) {
      gather(bot, ctx)
      await flush()
    }
  }

  it('banks a real no-home gather at a local chest and cuts the pending tree with its own axe', async t => {
    const axe = { name: 'stone_axe', count: 1 }
    const spare = { name: 'stone_axe', count: 1, durabilityUsed: 120 }
    const inv = [axe, spare, ...Array.from({ length: 34 }, () => ({ name: 'bone', count: 64 }))]
    const bot = fieldBot(t, { inv, blocks: { '2,64,0': 'chest' } })
    const ctx = { work: true, step: 'gather', stepStatus: 'running' }
    await cutOrBlock(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:pack-full')
    const target = ctx.gather.pos
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    assert.equal(ctx.capacityBank.field.chests.length, 1)
    stockpile(bot, ctx)
    await flush()
    assert.equal(bot.calls.opens, 1)
    assert.equal(bot.calls.closes, 1)
    assert.deepEqual(bot.inv.filter(item => item.name === 'stone_axe'), [axe, spare])
    assert.ok(bot.inventory.emptySlotCount() > 0)
    assert.equal((await decide(bot, ctx)).action, 'gather')
    assert.deepEqual(ctx.gather.pos, target)
    await cutOrBlock(bot, ctx)
    assert.deepEqual(bot.calls.digs, ['oak_log'])
    assert.equal(bot.heldItem, axe)
  })

  it('keeps ordinary gather running on a compatible partial stack in a full pack', async t => {
    const inv = [{ name: 'stone_axe', count: 1 }, { name: 'oak_log', count: 1, stackSize: 64 },
      ...Array.from({ length: 34 }, () => ({ name: 'bone', count: 64 }))]
    const bot = fieldBot(t, { inv, blocks: { '2,64,0': 'chest' } })
    const ctx = { work: true, step: 'gather', stepStatus: 'running' }
    await cutOrBlock(bot, ctx)
    assert.deepEqual(bot.calls.digs, ['oak_log'])
    assert.equal(bot.calls.opens, 0)
    assert.equal(ctx.capacityBank, undefined)
  })

  // bridge/inventory.js items() excludes slot 45. Off-hand unequip needs
  // an empty player slot and applies the returned inventory snapshot.
  function fullFieldBootstrapBot(t, occupied = false, pack = null) {
    const inv = pack || [{ name: 'stone_axe', count: 1 }, { name: 'oak_planks', count: 16, stackSize: 64 },
      ...Array.from({ length: 34 }, () => ({ name: 'bone', count: 64 }))]
    const bot = fieldBot(t, { inv })
    const equipped = bot.equip
    const heldOffHand = occupied ? { name: 'shield', count: 1 } : null
    let buffered = heldOffHand
    bot.inventory.inventoryStart = 9
    bot.inventory.inventoryEnd = 45
    Object.defineProperty(bot.inventory, 'slots', { get() {
      const slots = Array(46).fill(null)
      bot.inv.forEach((item, index) => { slots[9 + index] = { ...item, type: bot.registry.itemsByName[item.name].id } })
      slots[45] = buffered
      return slots
    } })
    bot.equip = async (item, dest) => {
      if (dest !== 'off-hand') return equipped(item, dest)
      assert.equal(buffered, null)
      buffered = bot.inv.splice(bot.inv.indexOf(item), 1)[0]
    }
    bot.unequip = async dest => {
      assert.equal(dest, 'off-hand')
      if (!bot.inventory.emptySlotCount()) throw new Error('destination full')
      bot.inv.push(buffered)
      buffered = null
    }
    const plankId = bot.registry.itemsByName.oak_planks.id
    const stationRecipes = Object.fromEntries([['crafting_table', 4], ['chest', 8]].map(([name, n]) => {
      const type = bot.registry.itemsByName[name].id
      return [type, { result: { id: type, name, count: 1 }, delta: [{ id: plankId, count: -n }, { id: type, count: 1 }] }]
    }))
    bot.recipesAll = type => [stationRecipes[type]].filter(Boolean)
    const placing = bot.placeBlock
    const placed = []
    bot.placeBlock = async (ref, face, { canPlace } = {}) => {
      assert.ok(!canPlace || canPlace())
      const key = `${ref.position.x + face.x},${ref.position.y + face.y},${ref.position.z + face.z}`
      if (bot.heldItem.name === 'chest') await placing(ref, face)
      else {
        const read = bot.blockAt
        bot.blockAt = at => `${at.x},${at.y},${at.z}` === key
          ? { name: 'crafting_table', position: at, boundingBox: 'block', stateId: 3 } : read(at)
        bot.heldItem.count--
        if (!bot.heldItem.count) bot.inv.splice(bot.inv.indexOf(bot.heldItem), 1)
      }
      placed.push(bot.heldItem.name)
    }
    bot.craft = async (recipe, amount, table) => {
      assert.equal(amount, 1)
      if (recipe.result.name === 'chest') assert.equal(table.name, 'crafting_table')
      assert.ok(bot.inventory.emptySlotCount() > 0)
      bot.inv.find(item => item.name === 'oak_planks').count += recipe.delta[0].count
      bot.inv.push({ name: recipe.result.name, count: 1, hasCustomComponents: false })
    }
    return { bot, placed, offHand: () => buffered, heldOffHand }
  }

  for (const alone of [false, true]) {
    const location = alone ? 'with a distant chestless home and no players' : 'with no home'
    it(`provisions a local table and chest from a full pack ${location}`, async t => {
      const { bot, placed, offHand } = fullFieldBootstrapBot(t)
      const home = alone ? { built: true, site: pos(100, 64, 0) } : null
      if (alone) bot.players = {}
      const ctx = { ...blockedGather(), home, haul: null, autonomous: alone }
      assert.equal((await decide(bot, ctx)).action, 'stockpile')
      stockpile(bot, ctx)
      for (let i = 0; i < 250 && ctx.stockpileInFlight; i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.deepEqual(placed, ['crafting_table', 'chest'])
      assert.equal(offHand(), null)
      assert.ok(bot.inventory.emptySlotCount() >= (alone ? 2 : 1))
      assert.equal(bot.inv.find(item => item.name === 'oak_planks').count, 4)
      const packBones = bot.inv.filter(item => item.name === 'bone').reduce((n, item) => n + item.count, 0)
      assert.equal(bot.chest.find(item => item.name === 'bone').count + packBones, 64 * 34)
      assert.equal(ctx.capacityBank.ready, true)
      assert.equal((await decide(bot, ctx)).action, 'gather')
    })
  }

  it('recovers the exact buffer across failed castlefetch provisioning before digging again', async t => {
    const { ctx, fetch } = directStone(t)
    ctx.home.site = pos(100, 64, 0)
    const pack = [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
      { name: 'oak_planks', count: 64 }, { name: 'oak_planks', count: 24 },
      ...Array.from({ length: 32 }, () => ({ name: 'bone', count: 64 }))]
    const { bot, offHand } = fullFieldBootstrapBot(t, false, pack)
    bot.heldItem = pack[0]
    bot.mine = t.mock.fn()
    const place = bot.placeBlock
    bot.placeBlock = async () => {}
    fetch(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:castlefetch-pack-full')
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    stockpile(bot, ctx)
    for (let i = 0; i < 250 && ctx.stockpileInFlight; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(ctx.stepStatus, 'failed:capacity-field-storage')
    assert.equal(bot.inventory.emptySlotCount(), 0)
    const stored = offHand()
    assert.equal(stored?.name, 'bone')
    assert.equal(pack.find(i => i.name === 'crafting_table')?.count, 1)
    assert.equal((await decide(bot, ctx)).action, 'equip')
    assert.equal(ctx.capacityBank, null)
    ctx.capacityBankRetryAt = 0
    bot.placeBlock = place
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    assert.ok(ctx.capacityBank.field)
    stockpile(bot, ctx)
    for (let i = 0; i < 250 && ctx.stockpileInFlight; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(offHand(), null)
    assert.ok(bot.inventory.emptySlotCount() > 0)
    const total = name => [...pack, ...bot.chest].reduce((n, i) => n + (i.name === name ? i.count : 0), 0)
    assert.equal(total('bone'), 32 * 64)
    assert.equal(total('oak_planks'), 88 - 12)
    assert.ok(ctx.capacityBank.ready)
    assert.equal((await decide(bot, ctx)).action, 'castlefetch')
    expectQuarryAfterRoom(bot, ctx, fetch)
  })

  it('drops the deferred claim when a different stack takes over the off-hand', async t => {
    const { restoreBankBuffer, pendingFieldBuffer } = require('../src/behaviours/field-storage')
    const { bot, offHand } = fullFieldBootstrapBot(t)
    const saved = { name: 'bone', count: 64, hasCustomComponents: false }
    const stack = bot.inv.find(i => i.name === saved.name)
    stack.hasCustomComponents = false
    await bot.equip(stack, 'off-hand')
    const unequip = bot.unequip
    bot.unequip = async () => { throw new Error('destination full') }
    await assert.rejects(restoreBankBuffer(bot, saved), /destination full/)
    assert.equal(pendingFieldBuffer(bot), saved)
    bot.unequip = unequip
    await bot.unequip('off-hand')
    const replacement = bot.inv.find(i => i.name === saved.name && i !== stack)
    replacement.hasCustomComponents = true
    await bot.equip(replacement, 'off-hand')
    await restoreBankBuffer(bot)
    assert.equal(pendingFieldBuffer(bot), null)
    assert.equal(offHand(), replacement)
  })

  it('backs off from impossible full-pack bootstrap when the off-hand is already occupied', async t => {
    const { bot, placed, offHand, heldOffHand } = fullFieldBootstrapBot(t, true)
    const ctx = { ...blockedGather(), home: null, haul: null }
    const before = bot.inv.map(item => ({ ...item }))
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    stockpile(bot, ctx)
    await flush()
    assert.equal(ctx.stepStatus, 'failed:capacity-field-storage')
    assert.deepEqual(placed, [])
    assert.equal(offHand(), heldOffHand)
    assert.deepEqual(bot.inv, before)
    await decide(bot, ctx)
    assert.equal(ctx.stepFail.gather.status, 'failed:pack-full')
    assert.equal(ctx.capacityBank, null)
  })

  function fleetQuarryBank(t, { occupied = false, chest = false, source = true } = {}) {
    const { setup, names } = require('./fixtures/fleet-castle')
    const { bot: actor } = setup(t).client(names[0])
    const pack = [
      { name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 24, stackSize: 64 },
      { name: 'crafting_table', count: 3, stackSize: 64 }, { name: 'feather', count: 3, stackSize: 64 },
      ...[64, 64, 63, 39].map(count => ({ name: 'oak_planks', count, stackSize: 64 })),
      ...Array.from({ length: 28 }, () => ({ name: 'bone', count: 64, stackSize: 64 })),
    ]
    for (const item of pack) item.hasCustomComponents = false
    const fixture = fullFieldBootstrapBot(t, occupied, pack)
    const { bot } = fixture
    Object.assign(bot, { username: actor.username, game: actor.game, spawnPoint: actor.spawnPoint, players: {}, entities: {} })
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    bot.entity.onGround = true
    bot.canSeeBlock = () => true
    bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
    bot.pathfinder.setMovements = () => {}
    const original = bot.blockAt
    bot.blockAt = (p) => {
      const b = original(p)
      const name = chest && p.x === -2 && p.y === 64 && p.z === 0 ? 'chest' : b.name
      const air = name === 'air'
      return { ...b, name, stateId: air ? 0 : name === 'dirt' ? 1 : 2, position: new Vec3(p.x, p.y, p.z),
        shapes: air ? [] : [[0, 0, 0, 1, 1, 1]], boundingBox: air ? 'empty' : 'block' }
    }
    const fleet = require('../src/fleet-castle')
    const project = fleet.publish(bot, fleet.begin(bot), { site: { x: -7, y: 64, z: -7 }, rot: 0, blueprintVersion: 1 })
    if (chest) project.siteChest = { x: -2, y: 64, z: 0 }
    const ctx = { castle: { ...project, phase: 'prep' }, work: true, step: 'castle', stepStatus: 'running', body: { owner: 'work' },
      castleWord: { word: 'blocked', prepSupply: true } }
    if (source) stockpile.holdAcquireCapacity(ctx, 'stone', 'dirt', false, 1)
    else {
      ctx.fleetPrepBlocked = ctx.castle
      t.mock.method(require('../src/behaviours/castlefetch'), 'prepSupply', (_bot, _ctx, report) => {
        report({ state: 'exhausted', reason: 'stone-reserve-met' })
        return null
      })
    }
    t.mock.method(require('../src/behaviours/castle'), 'menuFact', () => 'blocked')
    t.mock.method(require('../src/behaviours/castlefetch'), 'prepStoneNeed', () => 64)
    return { ...fixture, ctx, pack }
  }

  async function reachQuarryBank(bot, ctx, placed) {
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    assert.ok(ctx.capacityBank?.field && ctx.capacityBank.offer?.approach.length > 1)
    for (const p of ctx.capacityBank.offer.approach.slice(1)) {
      stockpile(bot, ctx)
      assert.equal(placed.length, 0)
      const g = bot.pathfinder.goal
      assert.deepEqual([g.x, g.y, g.z], [p.x, p.y, p.z])
      bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
    }
  }

  it('banks a blocked bridge quarry drop with one guarded project chest outside the worksite', async t => {
    const { bot, ctx, placed, offHand, pack } = fleetQuarryBank(t)
    assert.equal(bot.inventory.emptySlotCount(), 0)
    await reachQuarryBank(bot, ctx, placed)
    stockpile(bot, ctx)
    for (let i = 0; i < 250 && ctx.stockpileInFlight; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), undefined)
    assert.deepEqual(placed, ['crafting_table', 'chest'])
    assert.equal(offHand(), null)
    assert.ok(bot.inventory.emptySlotCount() >= 1)
    assert.equal(pack.filter(i => i.name === 'oak_planks').reduce((n, i) => n + i.count, 0), 222)
    assert.equal(pack.find(i => i.name === 'cobblestone').count, 24)
    assert.ok(!bot.chest.some(i => i.name === 'oak_planks' || i.name === 'cobblestone'))
    assert.notEqual((await decide(bot, ctx)).action, 'stockpile')
  })

  it('keeps an existing site bank ahead of provisioning', t => {
    const existing = fleetQuarryBank(t, { chest: true })
    assert.deepEqual(stockpile.capacityBankRoute(existing.bot, existing.ctx), { site: true })
  })

  for (const slots of [0, 2, 3]) it(`active remodel with ${slots} slots uses the nearest available store and resumes`, async t => {
    const { bot, ctx, pack } = fleetQuarryBank(t, { source: false })
    const st = ctx.castle
    st.remodelFrom = 1
    ctx.fleetPrepBlocked = null
    require('../src/behaviours/castle').menuFact.mock.mockImplementation(() => 'clear')
    const kit = slots ? [{ name: 'stone_axe', count: 1 }, { name: 'bread', count: 24 }] : []
    pack.splice(0, pack.length, ...kit, ...Array.from({ length: 36 - slots - kit.length },
      () => ({ name: 'oak_planks', count: 64, stackSize: 64, hasCustomComponents: false })))
    const at = x => ({ x, y: 64, z: 0 })
    ctx.chests = [at(-12), at(-9), at(-10), { ...at(-8), failAt: Date.now() }]
    const read = bot.blockAt
    bot.blockAt = p => p.x <= -8 && p.y === 64 && p.z === 0 ? { name: 'chest', position: p } : read(p)
    const open = bot.openChest
    bot.openChest = async block => {
      bot.chest.splice(0, bot.chest.length)
      if (block.position.x === -9) bot.chest.push({ name: 'bone', count: 27 * 64 })
      return open(block)
    }
    ctx.castleGoal = bot.pathfinder.goal = { x: 2 }
    if (slots === 3) {
      assert.equal((await decide(bot, ctx)).action, 'castle')
      return
    }
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    for (const x of [-9, -10]) {
      assert.equal(ctx.capacityBank.nearby?.x, x)
      bot.entity.position = new Vec3(x + 1, 64, 0)
      await deposit(bot, ctx)
    }
    assert.equal(ctx.capacityBank.ready, true)
    assert.equal(bot.inventory.emptySlotCount(), 10)
    assert.equal(bot.chest[0].count, (10 - slots) * 64)
    assert.deepEqual(pack.slice(0, kit.length), kit)
    assert.equal((await decide(bot, ctx)).action, 'castle')
    assert.equal(ctx.castle, st)
  })

  it('keeps a working kit while freeing ten slots in a mixed remodel pack', async t => {
    const { bot, ctx, pack } = fleetQuarryBank(t, { source: false })
    ctx.castle.remodelFrom = 200003
    ctx.castle.blueprintVersion = 200006
    ctx.chests = [{ x: -9, y: 64, z: 0 }]
    const read = bot.blockAt
    bot.blockAt = p => p.x === -9 && p.y === 64 && p.z === 0 ? { name: 'chest', position: p } : read(p)
    const kit = { stone_sword: 1, diamond_shovel: 1, apple: 1, arrow: 64, diamond_pickaxe: 1, trident: 1,
      stick: 44, bucket: 1, stone_shovel: 1, wooden_hoe: 1, torch: 16, oak_log: 14, crossbow: 1,
      stone_pickaxe: 1, oak_sapling: 5, cooked_beef: 4, shears: 1, birch_sapling: 4, crafting_table: 1,
      dirt: 64, diamond_axe: 1, bow: 1, diamond_hoe: 1, wheat_seeds: 6, cobblestone: 57 }
    const mixed = { diorite: 14, sand: 7, andesite: 15, rotten_flesh: 1, cherry_fence: 5,
      cherry_planks: 12, cobblestone_stairs: 16, birch_planks: 21, ...kit }
    pack.splice(0, pack.length, ...Object.entries(mixed).map(([name, count]) => ({ name, count })),
      ...Array.from({ length: 3 }, () => ({ name: 'oak_planks', count: 64 })))
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    bot.entity.position = new Vec3(-8, 64, 0)
    await deposit(bot, ctx)
    assert.equal(bot.inventory.emptySlotCount(), 10)
    assert.deepEqual(new Set(pack.map(i => i.name)), new Set([...Object.keys(kit), 'oak_planks']))
    for (const [name, count] of Object.entries({ apple: 1, cooked_beef: 4, oak_planks: 64, cobblestone: 57 })) {
      assert.equal(pack.find(i => i.name === name).count, count)
    }
  })

  it('banks a waiting full castle pack without a verified stone shortage', async t => {
    const { bot, ctx, placed, offHand, pack } = fleetQuarryBank(t, { source: false })
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.equal(ctx.chests, undefined)
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), null)
    await reachQuarryBank(bot, ctx, placed)
    stockpile(bot, ctx)
    for (let i = 0; i < 250 && ctx.stockpileInFlight; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(placed, ['crafting_table', 'chest'])
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.capacityBank.ready, true)
    assert.equal(offHand(), null)
    assert.ok(bot.inventory.emptySlotCount() >= 1)
    assert.ok(bot.chest.some(i => i.name === 'bone' && i.count > 0))
    assert.equal(pack.find(i => i.name === 'cobblestone').count, 24)
    assert.ok(!bot.chest.some(i => i.name === 'oak_planks' || i.name === 'cobblestone'))
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), null)
    assert.equal((await decide(bot, ctx)).action, 'castle')
    assert.equal(ctx.capacityBank, null)
  })

  it('field-crafts the missing table from funded wood before banking a full waiting pack', async t => {
    const { bot, ctx, placed, offHand, pack } = fleetQuarryBank(t, { source: false })
    pack[2] = { name: 'bone', count: 64, stackSize: 64, hasCustomComponents: false }
    const planks = () => bot.inv.filter(i => i.name === 'oak_planks').reduce((n, i) => n + i.count, 0)
    const before = planks()
    await reachQuarryBank(bot, ctx, placed)
    stockpile(bot, ctx)
    for (let i = 0; i < 250 && ctx.stockpileInFlight; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(placed, ['crafting_table', 'chest'])
    assert.equal(ctx.capacityBank.ready, true)
    assert.equal(offHand(), null)
    assert.equal(planks(), before - 12)
    assert.ok(bot.inventory.emptySlotCount() >= 1)
    assert.ok(bot.chest.some(i => i.count > 0), JSON.stringify(bot.chest))
  })

  it('keeps the waiting castle pack intact when full-pack provisioning cannot use off-hand', async t => {
    const { bot, ctx, placed, offHand, heldOffHand } = fleetQuarryBank(t, { source: false, occupied: true })
    assert.equal((await decide(bot, ctx)).action, 'castle')
    assert.equal(ctx.capacityBank, undefined)
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.deepEqual(placed, [])
    assert.equal(offHand(), heldOffHand)
  })

  it('banks a full waiting pack while leaving an inapplicable earlier quarry hold intact', async t => {
    const { bot, ctx, placed, pack } = fleetQuarryBank(t, { source: false })
    pack.find(i => i.name === 'cobblestone').count = 25
    stockpile.holdAcquireCapacity(ctx, 'stone', 'dirt', false, 1)
    const hold = stockpile.acquireCapacity(ctx, 'stone')
    await reachQuarryBank(bot, ctx, placed)
    stockpile(bot, ctx)
    for (let i = 0; i < 250 && ctx.stockpileInFlight; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(ctx.capacityBank.ready, true)
    assert.equal(stockpile.acquireCapacity(ctx, 'stone'), hold)
  })

  it('places a carried chest but requires the chest to receive surplus before completing the bank', async t => {
    const { bot, ctx, placed, pack } = fleetQuarryBank(t, { source: false, occupied: true })
    t.mock.method(require('../src/behaviours/castle'), 'stowSpot', () => null)
    pack[2] = { name: 'chest', count: 1, stackSize: 64, hasCustomComponents: false }
    const open = bot.openChest
    bot.openChest = async (...args) => {
      const window = await open(...args)
      window.deposit = async () => {}
      return window
    }
    await reachQuarryBank(bot, ctx, placed)
    stockpile(bot, ctx)
    await flush()
    assert.deepEqual(placed, ['chest'])
    assert.ok(bot.inventory.emptySlotCount() >= 1)
    assert.equal(bot.chest.length, 0)
    assert.equal(ctx.capacityBank.ready, undefined)
    assert.equal(ctx.stepStatus, 'failed:capacity-field-insufficient')
  })

  it('skips an open outside-footprint entrance lane when choosing both field cells', t => {
    const { bot, ctx } = fleetQuarryBank(t)
    const blueprint = require('../src/castle')
    const { onDoorPath } = require('../src/behaviours/castle')
    const { fieldSpace, fundedFieldStation } = require('../src/behaviours/field-storage')
    const onPath = p => onDoorPath(ctx.castle, p.x, p.z)
    let stand, openLane
    for (let x = -16; x <= 16 && !stand; x++) for (let z = -16; z <= 16 && !stand; z++) {
      const p = new Vec3(x, 64, z)
      const unconstrained = fundedFieldStation(bot, ctx, p, 'oak_planks', () => true)
      const lane = unconstrained && [unconstrained.spot, unconstrained.tableSpot].find(onPath)
      if (lane) { stand = p; openLane = lane }
    }
    assert.ok(openLane && !blueprint.inFootprint(ctx.castle, openLane))
    assert.equal(bot.blockAt(openLane).name, 'air')
    const field = fundedFieldStation(bot, ctx, stand, 'oak_planks', fieldSpace(bot, ctx))
    assert.ok(field?.spot && field.tableSpot)
    assert.equal(onPath(field.spot), false)
    assert.equal(onPath(field.tableSpot), false)
  })

  it('keeps the exact off-hand buffer and holds the quarry when preempted after a full-pack craft', async t => {
    const { bot, ctx, placed, offHand, pack } = fleetQuarryBank(t)
    const craft = bot.craft
    let finish, started
    const inCraft = new Promise(resolve => { started = resolve })
    bot.craft = async (...args) => {
      await craft(...args)
      started()
      await new Promise(resolve => { finish = resolve })
    }
    await reachQuarryBank(bot, ctx, placed)
    stockpile(bot, ctx)
    await inCraft
    assert.equal(bot.inventory.emptySlotCount(), 0)
    assert.deepEqual(offHand(), { name: 'feather', count: 3, stackSize: 64, hasCustomComponents: false })
    bot.time.timeOfDay = 16000
    await decide(bot, ctx)
    assert.equal(ctx.capacityBank, null)
    finish()
    await flush()
    assert.deepEqual(placed, ['crafting_table'])
    assert.equal(bot.calls.opens, 0)
    assert.ok(pack.some(item => item.name === 'chest' && item.count === 1))
    assert.equal(offHand()?.name, 'feather')
    assert.equal(offHand()?.count, 3)
    assert.ok(stockpile.acquireCapacity(ctx, 'stone'))
  })

  it('refuses remote project provisioning when the full pack cannot use off-hand', t => {
    const { bot, ctx, placed, heldOffHand, offHand } = fleetQuarryBank(t, { occupied: true })
    assert.equal(stockpile.capacityBankRoute(bot, ctx), null)
    assert.deepEqual(placed, [])
    assert.equal(offHand(), heldOffHand)
    assert.ok(stockpile.acquireCapacity(ctx, 'stone'))
  })

  it('tries one local field chest after the home capacity route refuses access', async t => {
    const bot = fieldBot(t, { blocks: { '2,64,0': 'chest', '0,64,2': 'chest' } })
    const open = bot.openChest
    const attempts = []
    bot.openChest = async block => {
      attempts.push([block.position.x, block.position.z])
      if (block.position.x === 2) throw new Error('home lid refused')
      return open(block)
    }
    const ctx = blockedGather()
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    assert.equal(ctx.capacityBank.site, true)
    await deposit(bot, ctx)
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    stockpile(bot, ctx)
    await flush()
    assert.deepEqual(attempts, [[2, 0], [0, 2]])
    assert.equal(ctx.capacityBank.ready, true)
    assert.equal((await decide(bot, ctx)).action, 'gather')
  })

  it('closes an outstanding field open after stop without banking old inventory', async t => {
    const { createTicker, handleChat } = require('../src/index')
    const bot = fieldBot(t, { blocks: { '2,64,0': 'chest' } })
    const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'idle', source: 'stub' }) } })
    const ctx = Object.assign(bot._tickerCtx, { ...blockedGather(), home: null, haul: null })
    const open = bot.openChest
    let release
    bot.openChest = block => new Promise(resolve => { release = () => resolve(open(block)) })
    assert.equal((await decide(bot, ctx)).action, 'stockpile')
    stockpile(bot, ctx)
    await flush()
    assert.equal(typeof release, 'function')
    handleChat(bot, ticker, 'Owner', 'stop')
    release()
    await flush()
    assert.equal(ctx.capacityBank, null)
    assert.equal(ctx.capacityBankWindow, false)
    assert.equal(bot.calls.closes, 1)
    assert.equal(bot.calls.deposits.length, 0)
    assert.equal(bot.inventory.emptySlotCount(), 0)
  })

  for (const mode of ['full', 'refused', 'blocked lid', 'trapped chest', 'no materials']) {
    it(`preserves the inventory and originating hold when field storage is ${mode}`, async t => {
      const cells = mode === 'no materials' ? {} : {
        '2,64,0': mode === 'trapped chest' ? 'trapped_chest' : 'chest',
        ...(mode === 'blocked lid' ? { '2,65,0': 'stone' } : {}),
      }
      const chest = mode === 'full' ? Array.from({ length: 27 }, () => ({ name: 'obsidian', count: 64 })) : []
      const bot = fieldBot(t, { blocks: cells, chest, failOpen: mode === 'refused' })
      const ctx = { ...blockedGather(), home: null, haul: null }
      const before = bot.inv.map(item => ({ ...item }))
      const first = await decide(bot, ctx)
      if (mode === 'full' || mode === 'refused') {
        assert.equal(first.action, 'stockpile')
        stockpile(bot, ctx)
        await flush()
        assert.equal(ctx.stepStatus, 'failed:capacity-field-insufficient')
        await decide(bot, ctx)
        assert.equal(ctx.capacityBank, null)
        assert.equal(bot.calls.opens, 1)
      } else assert.equal(bot.calls.opens, 0)
      assert.equal(ctx.stepFail.gather.status, 'failed:pack-full')
      assert.deepEqual(bot.inv, before)
      assert.equal(bot.inventory.selectedItem, undefined)
      assert.equal(bot.calls.deposits.length, 0)
    })
  }
})

describe('stockpile depositPlan', () => {
  it('banks logs, planks and ores, keeps tools and light fuel', () => {
    const bot = mockBot({ inv: [
      { name: 'oak_log', count: 10 }, { name: 'oak_planks', count: 20 },
      { name: 'coal', count: 4 }, { name: 'torch', count: 8 }, { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
      { name: 'iron_helmet', count: 1 }, { name: 'shears', count: 1 },
    ] })
    assert.deepEqual(stockpile.depositPlan(bot), [
      { name: 'oak_log', count: 10 }, { name: 'oak_planks', count: 20 },
    ])
  })

  it('keeps the first 10 edibles and banks the rest', () => {
    const bot = mockBot({ inv: [{ name: 'bread', count: 14 }, { name: 'apple', count: 3 }] })
    assert.deepEqual(stockpile.depositPlan(bot), [
      { name: 'bread', count: 4 }, { name: 'apple', count: 3 },
    ])
    assert.equal(stockpile.surplusCount(bot), 7)
  })

  it('keeps safe raw meat as food for the eat reflex (vmzq.34)', () => {
    const bot = mockBot({ inv: [{ name: 'beef', count: 14 }] })
    assert.deepEqual(stockpile.depositPlan(bot), [{ name: 'beef', count: 4 }])
  })

  it('fills the food keep with cooked before raw, whatever the slot order (vmzq.34 R2)', () => {
    const bot = mockBot({ inv: [{ name: 'beef', count: 12 }, { name: 'cooked_beef', count: 8 }] })
    assert.deepEqual(stockpile.depositPlan(bot), [{ name: 'beef', count: 10 }])
  })

  it('keeps the 32-block pillar reserve, dirt first', () => {
    const bot = mockBot({ inv: [{ name: 'dirt', count: 20 }, { name: 'cobblestone', count: 20 }] })
    assert.deepEqual(stockpile.depositPlan(bot), [{ name: 'cobblestone', count: 8 }])
  })

  it('empty pack has no surplus', () => {
    const bot = mockBot({ inv: [{ name: 'stone_pickaxe', count: 1 }, { name: 'bread', count: 5 }] })
    assert.deepEqual(stockpile.depositPlan(bot), [])
    assert.equal(stockpile.surplusCount(bot), 0)
  })
})

describe('stockpile chestSpotFor', () => {
  it('prefers table+1 east (5,0,1)', () => {
    const bot = mockBot()
    const ctx = homeCtx()
    assert.deepEqual(stockpile.chestSpotFor(bot, ctx), { x: 5, y: 64, z: 1, adopt: false })
  })

  it('adopts a chest an earlier run left behind', () => {
    const bot = mockBot({ cells: { '5,64,1': 'chest' } })
    const ctx = homeCtx()
    assert.deepEqual(stockpile.chestSpotFor(bot, ctx), { x: 5, y: 64, z: 1, adopt: true })
  })

  it('falls back when the preferred cell is blocked or hanging', () => {
    const bot = mockBot({ cells: { '5,64,1': 'stone', '5,63,1': 'air' } })
    const ctx = homeCtx()
    const spot = stockpile.chestSpotFor(bot, ctx)
    assert.deepEqual(spot, { x: 4, y: 64, z: 0, adopt: false })
  })

  it('returns null with no site or no ground anywhere', () => {
    const bot = mockBot()
    assert.equal(stockpile.chestSpotFor(bot, {}), null)
    const cells = {}
    for (const s of stockpile.CHEST_SPOTS) cells[`${s.dx},63,${s.dz}`] = 'air'
    const air = mockBot({ cells })
    assert.equal(stockpile.chestSpotFor(air, homeCtx()), null)
  })

  it('adopts a chest at a later spot over air at the first', () => {
    const bot = mockBot({ cells: { '4,64,0': 'chest' } })
    assert.deepEqual(stockpile.chestSpotFor(bot, homeCtx()), { x: 4, y: 64, z: 0, adopt: true })
  })

  it('treats clearable flora as placeable, skips torches', () => {
    const grass = mockBot({ cells: { '5,64,1': 'short_grass' } })
    assert.deepEqual(stockpile.chestSpotFor(grass, homeCtx()), { x: 5, y: 64, z: 1, adopt: false })
    const torch = mockBot({ cells: { '5,64,1': 'torch' } })
    assert.deepEqual(stockpile.chestSpotFor(torch, homeCtx()), { x: 4, y: 64, z: 0, adopt: false })
  })

  it('returns unknown when no candidate is decidable', () => {
    const bot = mockBot()
    bot.blockAt = () => null
    assert.equal(stockpile.chestSpotFor(bot, homeCtx()), 'unknown')
  })
})

describe('stockpile chestTodo', () => {
  it('adopts a standing chest without anything in hand', () => {
    const bot = mockBot({ cells: { '5,64,1': 'chest' }, inv: [] })
    assert.equal(stockpile.chestTodo(bot, homeCtx(), 0), 'adopt')
  })
  it('places with a chest item or 8 same-wood planks', () => {
    const item = mockBot({ inv: [{ name: 'chest', count: 1 }] })
    assert.equal(stockpile.chestTodo(item, homeCtx(), 0), 'place')
    const planks = mockBot({ inv: [{ name: 'oak_planks', count: 8 }] })
    assert.equal(stockpile.chestTodo(planks, homeCtx(), 8), 'place')
  })
  it('adopts despite a fresh no-spot stamp', () => {
    const bot = mockBot({ cells: { '5,64,1': 'chest' }, inv: [] })
    const stamped = homeCtx({ ctx: { chestNoSpotAt: Date.now() } })
    assert.equal(stockpile.chestTodo(bot, stamped, 0), 'adopt')
  })

  it('honors a fresh no-spot stamp even when ready', () => {
    const bot = mockBot({ inv: [{ name: 'oak_planks', count: 8 }] })
    const fresh = homeCtx({ ctx: { chestNoSpotAt: Date.now() } })
    assert.equal(stockpile.chestTodo(bot, fresh, 8), 'none')
    const stale = homeCtx({ ctx: { chestNoSpotAt: Date.now() - 61 * 60 * 1000 } })
    assert.equal(stockpile.chestTodo(bot, stale, 8), 'place')
  })

  it('reports none when unready and nothing stands', () => {
    const bot = mockBot({ inv: [{ name: 'oak_planks', count: 7 }] })
    assert.equal(stockpile.chestTodo(bot, homeCtx(), 7), 'none')
    const dark = mockBot({ inv: [] })
    dark.blockAt = () => null
    assert.equal(stockpile.chestTodo(dark, homeCtx(), 0), 'none')
  })

  it('sheds the unfunded quest corner at 34+ stacks, never when funded or narrow (g0z.26 R4)', () => {
    // Revmux 03 major: the quest cannot chop without free slots, so the
    // menu runs the stockpile shed until the quest fits (33).
    const dirt = (n) => Array.from({ length: n }, () => ({ name: 'dirt', count: 64 }))
    assert.equal(stockpile.chestTodo(mockBot({ inv: dirt(35) }), homeCtx(), 0), 'shed')
    assert.equal(stockpile.chestTodo(mockBot({ inv: dirt(34) }), homeCtx(), 0), 'shed')
    assert.equal(stockpile.chestTodo(mockBot({ inv: dirt(33) }), homeCtx(), 0), 'none')
    const funded = mockBot({ inv: [{ name: 'oak_planks', count: 8 }, ...dirt(34)] })
    assert.equal(stockpile.chestTodo(funded, homeCtx(), 8), 'place')
    const item = mockBot({ inv: [{ name: 'chest', count: 1 }, ...dirt(34)] })
    assert.equal(stockpile.chestTodo(item, homeCtx(), 0), 'place')
    const online = mockBot({ inv: dirt(35) })
    online.players = { owner: { username: 'owner', entity: { position: pos(1, 64, 1) } } }
    assert.equal(stockpile.chestTodo(online, homeCtx(), 0), 'none')
  })
})

describe('stockpile withdraw helpers', () => {
  function chestBot(chest) {
    const bot = mockBot({ inv: [], chest })
    const cells = { '5,64,1': 'chest' }
    bot.blockAt = world(cells).blockAt
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    return { bot, ctx }
  }

  it('withdraws up to the want across stacks', async () => {
    const { bot, ctx } = chestBot([{ name: 'coal', count: 3 }, { name: 'coal', count: 4 }])
    const res = await stockpile.withdrawFromChest(bot, ctx, 'coal', 5)
    assert.equal(res.got, 5)
    assert.deepEqual(bot.inv, [{ name: 'coal', count: 5 }])
    assert.equal(bot.calls.closes, 1)
  })

  it('withdraws nothing when the chest lacks the item', async () => {
    const { bot, ctx } = chestBot([{ name: 'oak_log', count: 2 }])
    const res = await stockpile.withdrawFromChest(bot, ctx, 'coal', 5)
    assert.equal(res.got, 0)
    assert.deepEqual(bot.inv, [])
  })

  it('withdraws nothing when the chest is gone', async () => {
    const { bot, ctx } = chestBot([{ name: 'coal', count: 2 }])
    bot.blockAt = world({}).blockAt
    const res = await stockpile.withdrawFromChest(bot, ctx, 'coal', 5)
    assert.equal(res.got, 0)
    assert.equal(bot.calls.opens, 0)
  })

  it('withdrawEdible takes the first edible only', async () => {
    const { bot, ctx } = chestBot([{ name: 'oak_log', count: 9 }, { name: 'bread', count: 2 }])
    const res = await stockpile.withdrawEdible(bot, ctx, 5)
    assert.deepEqual(res, { got: 2, name: 'bread' })
    assert.deepEqual(bot.inv, [{ name: 'bread', count: 2 }])
  })

  it('withdrawEdible reports null with no food', async () => {
    const { bot, ctx } = chestBot([{ name: 'oak_log', count: 9 }])
    assert.deepEqual(await stockpile.withdrawEdible(bot, ctx, 5), { got: 0, name: null, dry: true })
  })

  it('a blocked open withdraws nothing and keeps the adoption', async () => {
    const bot = mockBot({ inv: [], chest: [{ name: 'coal', count: 5 }], failOpen: true })
    bot.blockAt = world({ '5,64,1': 'chest' }).blockAt
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    const res = await stockpile.withdrawFromChest(bot, ctx, 'coal', 5)
    assert.equal(res.got, 0)
    assert.deepEqual(ctx.home.chest, { x: 5, y: 64, z: 1 })
  })
})

describe('stockpile behaviour', () => {
  it('fails with no home', () => {
    const bot = mockBot()
    const ctx = { stepStatus: 'running' }
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:no-home')
  })

  it('fails with no placable spot', () => {
    const cells = {}
    for (const s of stockpile.CHEST_SPOTS) cells[`${s.dx},63,${s.dz}`] = 'air'
    const bot = mockBot({ cells })
    const ctx = homeCtx()
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:no-spot')
    assert.equal(typeof ctx.chestNoSpotAt, 'number')
  })

  it('adopts the chest on sight and finishes with an empty surplus', () => {
    const bot = mockBot({ cells: { '5,64,1': 'chest' }, inv: [{ name: 'bread', count: 3 }] })
    const ctx = homeCtx({ ctx: { chestFull: true, chestFullAt: 1, chestErrorAt: 2, chestNoSpotAt: 3 } })
    stockpile(bot, ctx)
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 })
    assert.equal(typeof ctx.home.chest.floored, 'function', 'Vec3 claim (h9z): withChest blockAt()s it')
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.chestFull, false) // a claim proves the chest works: parks cleared
    assert.equal(ctx.chestErrorAt, null)
    assert.equal(ctx.chestNoSpotAt, null)
  })

  it('places a carried chest, then adopts it', async () => {
    const bot = mockBot({ inv: [{ name: 'chest', count: 1 }, { name: 'bread', count: 2 }] })
    const ctx = homeCtx()
    stockpile(bot, ctx) // approach
    assert.ok(ctx.lastGoalKey.startsWith('stockpile-place:'))
    assert.deepEqual(bot.calls.goals, ['GoalPlaceBlock'])
    bot.entity.position = pos(5, 64, 1) // arrived
    stockpile(bot, ctx) // arrived: place
    await flush()
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 })
    assert.ok(bot.chats.includes('placed the home chest'))
  })

  it('fails no-chest with neither item nor recipe', () => {
    const bot = mockBot({ inv: [{ name: 'oak_planks', count: 3 }] })
    bot.recipesFor = () => []
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:no-chest')
  })

  it('deposits the surplus and chats what moved', async () => {
    const bot = mockBot({
      cells: { '5,64,1': 'chest' },
      inv: [
        { name: 'oak_log', count: 6 }, { name: 'stone_pickaxe', count: 1 },
        { name: 'bread', count: 12 }, { name: 'dirt', count: 40 },
      ],
      chest: [],
    })
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    stockpile(bot, ctx) // approach
    assert.ok(ctx.lastGoalKey.startsWith('stockpile:5,64,1'))
    bot.entity.position = pos(5, 64, 1) // arrived
    stockpile(bot, ctx) // arrived: deposit
    await flush()
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(bot.inv, [
      { name: 'oak_log', count: 1 }, // ipn.8: open ladder keeps one log for sticks
      { name: 'stone_pickaxe', count: 1 }, { name: 'bread', count: 10 }, { name: 'dirt', count: 32 },
    ])
    assert.ok(bot.chats.some((m) => m.startsWith('stockpiled ')), `chats: ${bot.chats.join('|')}`)
    assert.equal(ctx.chestFull, false)
  })

  it('a nearer known chest wins over a far home chest; a full one falls back home', async () => {
    const bot = mockBot({ cells: { '5,64,1': 'chest', '503,64,0': 'chest' }, inv: [{ name: 'dirt', count: 40 }], chest: [] })
    bot.entity.position = pos(500, 64, 0)
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } }, ctx: { chests: [{ x: 503, y: 64, z: 0 }] } })
    stockpile(bot, ctx)
    assert.equal(ctx.lastGoalKey, 'stockpile:503,64,0')
    stockpile(bot, ctx) // arrived (within reach): deposit
    await flush()
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(bot.inv, [{ name: 'dirt', count: 32 }])
    assert.equal(ctx.chests[0].contents.dirt, 8, 'the read is remembered')
    ctx.chests[0].fullAt = Date.now()
    bot.inv[0].count = 40
    ctx.stepStatus = 'running'
    ctx.lastGoalKey = null
    stockpile(bot, ctx)
    assert.equal(ctx.lastGoalKey, 'stockpile:5,64,1', 'full nearby chest: home again')
  })

  it('parks itself when the chest is full', async () => {
    const bot = mockBot({
      cells: { '5,64,1': 'chest' },
      inv: [{ name: 'oak_log', count: 6 }],
      chest: [],
      failDeposit: true,
    })
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    bot.entity.position = pos(5, 64, 1) // arrived
    stockpile(bot, ctx)
    await flush()
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.chestFull, true)
    assert.equal(typeof ctx.chestFullAt, 'number')
    assert.ok(bot.chats.includes('the home chest is full'))
    assert.deepEqual(bot.inv, [{ name: 'oak_log', count: 6 }])
  })

  it('re-places a mined (ghost) claim in the same step', () => {
    const bot = mockBot({ inv: [{ name: 'chest', count: 1 }] })
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    assert.equal(ctx.home.chest, null)
    assert.ok(ctx.lastGoalKey.startsWith('stockpile-place:'), ctx.lastGoalKey)
  })

  it('an unknown chunk walks closer and keeps the adoption', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 6 }] })
    bot.blockAt = () => null // nothing loaded: far from home
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    assert.deepEqual(ctx.home.chest, { x: 5, y: 64, z: 1 })
    assert.ok(ctx.lastGoalKey.startsWith('stockpile:5,64,1'))
    assert.equal(ctx.stepStatus, 'running')
  })

  it('hands a blocked prep trip back for field banking before walking to distant home', t => {
    const prior = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
    const bot = mockBot({ inv: [{ name: 'diorite', count: 64 }] })
    bot.blockAt = () => null
    const castle = { phase: 'prep' }
    const chests = [20, 25, 30].map(x => ({ x, y: 64, z: 1 }))
    const ctx = homeCtx({ home: { site: { x: -251, y: 66, z: 810 } },
      ctx: { step: 'stockpile', work: true, castle, chests } })
    stockpile.startCapacityBank(bot, ctx, 'castle', { prepFull: true, project: castle },
      { site: true, nearby: chests[0] })
    for (const chest of chests) {
      assert.equal(ctx.capacityBank.nearby.x, chest.x)
      for (let i = 0; i < 6; i++) stockpile(bot, ctx)
    }
    assert.equal(ctx.capacityBank.chests.size, 3)
    assert.equal(ctx.stepStatus, 'failed:far')
    assert.equal(bot.calls.opens, 0)
  })

  it('an unreachable chest fails far without opening', () => {
    const bot = mockBot({
      cells: { '5,64,1': 'chest' },
      inv: [{ name: 'oak_log', count: 6 }],
    })
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    stockpile(bot, ctx) // goal issued; the body stays at spawn (no path)
    stockpile(bot, ctx) // one far tick never fails: recovering pathfinder
    assert.equal(ctx.stepStatus, 'running')
    for (let i = 0; i < 4; i++) stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:far')
    assert.equal(bot.calls.opens, 0)
    assert.deepEqual(ctx.home.chest, { x: 5, y: 64, z: 1 })
  })

  it('an unreachable spot fails far without placing', () => {
    const bot = mockBot({ inv: [{ name: 'chest', count: 1 }] })
    const ctx = homeCtx()
    stockpile(bot, ctx)
    stockpile(bot, ctx) // standing at spawn, spot 5 blocks out
    assert.equal(ctx.stepStatus, 'running')
    for (let i = 0; i < 4; i++) stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:far')
  })

  it('crafts the chest at the table: walks in, then crafts', async () => {
    const bot = mockBot({
      cells: { '4,64,1': 'crafting_table' },
      inv: [{ name: 'oak_planks', count: 8 }],
    })
    bot.recipesFor = () => [{}]
    bot.craft = async () => { bot.inv.push({ name: 'chest', count: 1 }) }
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    stockpile(bot, ctx) // far from the table: walk, do not craft
    assert.ok(ctx.lastGoalKey.startsWith('stockpile-table:'), ctx.lastGoalKey)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.inv.some((i) => i.name === 'chest'), false)
    bot.entity.position = pos(4, 64, 1) // at the table
    stockpile(bot, ctx)
    await flush()
    assert.equal(bot.inv.some((i) => i.name === 'chest'), true)
  })

  it('a dark home scan walks to the site instead of failing', () => {
    const bot = mockBot({ inv: [{ name: 'oak_planks', count: 8 }] })
    bot.blockAt = () => null
    bot.entity.position = pos(200, 64, 200)
    const ctx = homeCtx()
    stockpile(bot, ctx)
    assert.ok(ctx.lastGoalKey.startsWith('stockpile-site:'), ctx.lastGoalKey)
    assert.equal(ctx.stepStatus, 'running')
    for (let i = 0; i < 5; i++) stockpile(bot, ctx) // standing, still far: no path home
    assert.equal(ctx.stepStatus, 'failed:far')
  })

  it('a blocked chest fails the deposit loudly', async () => {
    const bot = mockBot({
      cells: { '5,64,1': 'chest' },
      inv: [{ name: 'oak_log', count: 20 }],
      chest: [],
      failOpen: true,
    })
    bot.entity.position = pos(5, 64, 1)
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    assert.equal(ctx.stepStatus, 'failed:deposit')
    assert.deepEqual(ctx.home.chest, { x: 5, y: 64, z: 1 })
    assert.equal(typeof ctx.chestErrorAt, 'number')
  })

  it('digs clearable flora before placing', async () => {
    const bot = mockBot({ cells: { '5,64,1': 'short_grass' }, inv: [{ name: 'chest', count: 1 }] })
    const ctx = homeCtx()
    stockpile(bot, ctx)
    bot.entity.position = pos(5, 64, 1)
    stockpile(bot, ctx)
    await flush()
    assert.deepEqual(bot.calls.digs, ['short_grass'])
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 })
  })

  it('drq skips a below-feet flora dig in a pit, places anyway (grass is replaceable)', async () => {
    const bot = mockBot({
      cells: { '5,64,1': 'short_grass', '6,65,1': 'dirt', '4,65,1': 'dirt', '5,65,2': 'dirt', '5,65,0': 'dirt' },
      inv: [{ name: 'chest', count: 1 }],
    })
    const ctx = homeCtx()
    stockpile(bot, ctx)
    bot.entity.position = pos(5, 65, 1) // 1 above the spot, walled: a pit
    stockpile(bot, ctx)
    await flush()
    assert.deepEqual(bot.calls.digs, [], 'below-feet flora in a pit never dug')
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 }, 'chest still lands')
  })

  it('a refused dig fails the step loudly', async () => {
    const bot = mockBot({ cells: { '5,64,1': 'poppy' }, inv: [{ name: 'chest', count: 1 }], failDig: true })
    bot.entity.position = pos(5, 64, 1)
    const ctx = homeCtx()
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    assert.equal(ctx.stepStatus, 'failed:dig')
    assert.equal(ctx.home.chest, null)
  })

  it('places from a valid GoalPlaceBlock end node (+x/+z side)', async () => {
    const bot = mockBot({ inv: [{ name: 'chest', count: 1 }, { name: 'bread', count: 2 }] })
    const ctx = homeCtx()
    stockpile(bot, ctx)
    // End node at spot+(3,0,2): head-to-face is in range, feet-to-corner
    // (4.3) is not — the centre-based gate must still accept it.
    bot.entity.position = pos(8.5, 64, 3.5)
    stockpile(bot, ctx)
    await flush()
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 })
  })

  it('a failed craft fails the step loudly', async () => {
    const bot = mockBot({
      cells: { '4,64,1': 'crafting_table' },
      inv: [{ name: 'oak_planks', count: 8 }],
    })
    bot.recipesFor = () => [{}]
    bot.craft = async () => { throw new Error('windowOpen timeout') }
    bot.entity.position = pos(4, 64, 1)
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    await flush()
    assert.equal(ctx.stepStatus, 'failed:craft')
  })
})

describe('stockpile helper residuals (idkcraft-cq7)', () => {
  function adoptedBot(over = {}) {
    const bot = mockBot({ cells: { '5,64,1': 'chest' }, inv: [{ name: 'oak_log', count: 20 }], ...over })
    bot.entity.position = pos(5, 64, 1)
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    ctx.lastGoalKey = 'stockpile:5,64,1'
    return { bot, ctx }
  }


  // oqul.3: edibles() reads reflexes.EDIBLE_FOODS (its owner), no longer the
  // index re-export, so the stub moves to reflexes; same fallback contract.
  it('H-edibles a missing reflexes set falls back to the built-in foods', () => {
    const reflexes = require('../src/reflexes')
    const keep = reflexes.EDIBLE_FOODS
    reflexes.EDIBLE_FOODS = null
    try {
      // baked_potato is reflexes-only: without the set it banks, none kept.
      const plan = stockpile.depositPlan({ inventory: { items: () => [{ name: 'baked_potato', count: 12 }] } })
      assert.deepEqual(plan, [{ name: 'baked_potato', count: 12 }])
    } finally {
      reflexes.EDIBLE_FOODS = keep
    }
    const plan = stockpile.depositPlan({ inventory: { items: () => [{ name: 'baked_potato', count: 12 }] } })
    assert.deepEqual(plan, [{ name: 'baked_potato', count: 2 }])
  })

  it('H-invthrow a dying inventory reads empty, the step finishes', () => {
    const { bot, ctx } = adoptedBot()
    bot.inventory.items = () => { throw new Error('window flicker') }
    assert.doesNotThrow(() => stockpile(bot, ctx))
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(stockpile.depositPlan(bot), [])
  })

  it('H-invshape a non-array inventory reads empty instead of crashing', () => {
    const bot = mockBot()
    bot.inventory.items = () => ({})
    assert.deepEqual(stockpile.depositPlan(bot), [])
    assert.equal(stockpile.surplusCount(bot), 0)
  })

  it('H-nullslots null and nameless slots never reach the keeps', () => {
    const plan = stockpile.depositPlan({ inventory: { items: () => [null, { count: 1 }, { name: 'dirt', count: 40 }] } })
    assert.deepEqual(plan, [{ name: 'dirt', count: 8 }])
  })

  it('H-nocount a count-less stack banks a single item', () => {
    const plan = stockpile.depositPlan({ inventory: { items: () => [{ name: 'oak_log' }] } })
    assert.deepEqual(plan, [{ name: 'oak_log', count: 1 }])
  })

  it('H-scanthrow a throwing scan degrades the spot hunt to unknown', () => {
    const bot = mockBot()
    bot.blockAt = () => { throw new Error('chunk dark') }
    assert.equal(stockpile.chestSpotFor(bot, homeCtx()), 'unknown')
  })

  it('H-badsite a non-numeric site scans nothing, returns null', () => {
    let calls = 0
    const bot = mockBot()
    bot.blockAt = (p) => {
      calls++
      if (typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') throw new Error('NaN read')
      return { name: 'air' }
    }
    assert.equal(stockpile.chestSpotFor(bot, homeCtx({ home: { site: { x: 'a' } } })), null)
    assert.equal(calls, 0, 'no junk reads on a bad site')
  })

  it('H-darkbelow air cells over an unreadable floor read unknown', () => {
    const bot = mockBot()
    bot.blockAt = (p) => (p.y === 64 ? { name: 'air' } : null)
    assert.equal(stockpile.chestSpotFor(bot, homeCtx()), 'unknown')
  })

  it('H-stalestamp an expired no-spot stamp places again', () => {
    const bot = mockBot({ inv: [{ name: 'chest', count: 1 }] })
    const ctx = homeCtx({ ctx: { chestNoSpotAt: Date.now() - 2 * 60 * 60 * 1000 } })
    assert.equal(stockpile.chestTodo(bot, ctx, 0), 'place')
  })

  it('H-farkey a fresh goal key restarts the far patience', () => {
    const bot = mockBot({ cells: { '5,64,1': 'chest' }, inv: [{ name: 'oak_log', count: 20 }] })
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    ctx.lastGoalKey = 'stockpile:5,64,1'
    ctx.stockpileFar = { key: 'stockpile-table:1,2,3', n: 4 }
    stockpile(bot, ctx) // far on a new key: patience restarts, no fail
    assert.equal(ctx.stepStatus, 'running')
    assert.deepEqual(ctx.stockpileFar, { key: 'stockpile:5,64,1', n: 1 })
  })

  it('H-zerotake a zero-count chest stack issues no withdraw', async () => {
    const bot = mockBot({ inv: [], chest: [] })
    bot.blockAt = world({ '5,64,1': 'chest' }).blockAt
    const asked = []
    bot.openChest = async () => ({
      containerItems: () => [{ name: 'dirt', type: 1, metadata: null, count: 0 }],
      withdraw: async (type, meta, count) => { asked.push(count) },
      close: () => {},
    })
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    const res = await stockpile.withdrawFromChest(bot, ctx, 'dirt', 5)
    assert.equal(res.got, 0)
    assert.deepEqual(asked, [], 'no zero-count window click')
  })

  it('H-notake a count-less chest stack withdraws a single item', async () => {
    const bot = mockBot({ inv: [], chest: [{ name: 'dirt' }] })
    bot.blockAt = world({ '5,64,1': 'chest' }).blockAt
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    const res = await stockpile.withdrawFromChest(bot, ctx, 'dirt', 5)
    assert.equal(res.got, 1)
  })

  it('H-wdnullbot a null bot withdraws nothing instead of throwing', async () => {
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    assert.deepEqual(await stockpile.withdrawFromChest(null, ctx, 'dirt', 5), { got: 0 })
    assert.deepEqual(await stockpile.withdrawFromChest(undefined, ctx, 'dirt', 5), { got: 0 })
  })

  it('H-wenullbot a null bot withdraws no edible instead of throwing', async () => {
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    assert.deepEqual(await stockpile.withdrawEdible(null, ctx, 5), { got: 0, name: null })
  })

  it('H-weirdstacks a non-array chest listing reports empty with status', async () => {
    const bot = mockBot({ inv: [], chest: [] })
    bot.blockAt = world({ '5,64,1': 'chest' }).blockAt
    bot.openChest = async () => ({ containerItems: () => 'weird', close: () => {} })
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    const res = await stockpile.withdrawEdible(bot, ctx, 5)
    assert.deepEqual(res, { got: 0, name: null, status: 'ok' })
  })
})

describe('stockpile guard residuals (idkcraft-cq7 batch B1)', () => {
  function adoptedNear(over = {}) {
    const bot = mockBot({ cells: { '5,64,1': 'chest' }, inv: [{ name: 'oak_log', count: 20 }], ...over })
    bot.entity.position = pos(5, 64, 1)
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    ctx.lastGoalKey = 'stockpile:5,64,1'
    return { bot, ctx }
  }

  it('B-ctx a missing ctx returns silently', () => {
    const bot = mockBot()
    assert.doesNotThrow(() => stockpile(bot, null))
    assert.doesNotThrow(() => stockpile(bot, undefined))
  })

  it('B-inflight a flying op blocks a second one', () => {
    const { bot, ctx } = adoptedNear()
    ctx.stockpileInFlight = true
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.goals.length, 0)
    assert.equal(bot.calls.opens, 0)
  })

  it('B-bp a missing body returns silently', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 20 }] })
    delete bot.entity
    const ctx = homeCtx()
    assert.doesNotThrow(() => stockpile(bot, ctx))
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.goals.length, 0)
  })

  it('B-say a throwing chat still banks the deposit', async () => {
    const { bot, ctx } = adoptedNear()
    bot.chat = () => { throw new Error('chat dead') }
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'done', `errs: ${ctx.stepStatus}`)
    assert.deepEqual(bot.calls.deposits, ['19 oak_log']) // ipn.8: one log kept for the open ladder
  })

  it('B-close a throwing close still banks the deposit', async () => {
    const { bot, ctx } = adoptedNear()
    const open = bot.openChest
    bot.openChest = async (block) => {
      const w = await open(block)
      w.close = () => { throw new Error('close stuck') }
      return w
    }
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.chestErrorAt, null)
    assert.deepEqual(bot.calls.deposits, ['19 oak_log']) // ipn.8: one log kept for the open ladder
  })

  it('B-noopen a missing chest driver unadopts instead of failing', async () => {
    const { bot, ctx } = adoptedNear()
    delete bot.openChest
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.home.chest, null)
  })


  it('B-unregbank an unregistered surplus parks full instead of banking air', async () => {
    const { bot, ctx } = adoptedNear({ inv: [{ name: 'mystery_ore', count: 20 }] })
    bot.registry = { itemsByName: {} }
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.chestFull, true)
    assert.ok(bot.chats.join(' ').includes('full'), `chats: ${bot.chats}`)
    assert.deepEqual(bot.calls.deposits, [])
  })
})

describe('stockpile place residuals (idkcraft-cq7 batch B2)', () => {
  function placeBot(over = {}) {
    const bot = mockBot({ inv: [{ name: 'chest', count: 1 }], ...over })
    bot.entity.position = pos(5, 64, 1)
    return { bot, ctx: homeCtx() }
  }

  it('B-notable no table anywhere fails no-chest instead of throwing', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 20 }] })
    bot.recipesFor = () => [{}] // craftable: without the guard the null tablePos would crash the tick
    const ctx = homeCtx()
    assert.doesNotThrow(() => stockpile(bot, ctx))
    assert.equal(ctx.stepStatus, 'failed:no-chest')
  })

  it('B-claimedtable a menu-claimed table crafts past a missing home table', () => {
    const bot = mockBot({ cells: { '4,64,1': 'crafting_table' }, inv: [{ name: 'oak_log', count: 20 }] })
    bot.recipesFor = () => [{}]
    const ctx = homeCtx({ ctx: { claimedTable: { x: 4, y: 64, z: 1 } } })
    stockpile(bot, ctx) // far from the table: a walk is issued, no fail
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.lastGoalKey, 'stockpile-table:4,64,1')
  })

  it('B-wrongtable a non-table block at the claim fails no-chest', () => {
    const bot = mockBot({ cells: { '4,64,1': 'dirt' }, inv: [{ name: 'oak_log', count: 20 }] })
    bot.recipesFor = () => [{}] // craftable: without the name check the walk would issue
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    assert.doesNotThrow(() => stockpile(bot, ctx))
    assert.equal(ctx.stepStatus, 'failed:no-chest')
  })

  it('B-norecipe a table without ingredients fails no-chest', () => {
    const bot = mockBot({ cells: { '4,64,1': 'crafting_table' }, inv: [{ name: 'oak_log', count: 20 }] })
    bot.recipesFor = () => []
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:no-chest')
  })






  it('B-itemgone a chest lost during the flora dig fails no-chest', async () => {
    const { bot, ctx } = placeBot({ cells: { '5,64,1': 'short_grass' } })
    const dig = bot.dig
    bot.dig = async (cell) => {
      await dig(cell)
      const ix = bot.inv.findIndex((i) => i.name === 'chest')
      if (ix >= 0) bot.inv.splice(ix, 1) // pack changes across the dig await
    }
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:no-chest')
    assert.equal(ctx.stockpileInFlight, false)
  })

  it('B-weirdinv a flaked inventory after the flora dig fails no-chest', async () => {
    const { bot, ctx } = placeBot({ cells: { '5,64,1': 'short_grass' } })
    const items = bot.inventory.items
    let dug = false
    const dig = bot.dig
    bot.dig = async (cell) => { await dig(cell); dug = true }
    bot.inventory.items = () => (dug ? 'weird' : items())
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:no-chest')
    assert.equal(ctx.stockpileInFlight, false)
  })

  it('B-noequipfn a missing hold driver still places', async () => {
    const { bot, ctx } = placeBot()
    delete bot.equip
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 })
    assert.equal(ctx.stepStatus, 'running')
  })

  it('B-noland a placement that leaves no chest fails place', async () => {
    const { bot, ctx } = placeBot()
    bot.placeBlock = async () => {} // server eats it: reread finds air
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:place')
    assert.equal(ctx.home.chest, null)
    assert.ok(!bot.chats.join(' ').includes('placed'), `chats: ${bot.chats}`)
  })

  it('B-holdthrow a throwing hold fails place', async () => {
    const { bot, ctx } = placeBot()
    bot.equip = async () => { throw new Error('hand stuck') }
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:place')
    assert.equal(ctx.stockpileInFlight, false)
  })

  it('B-placethrow a refused placement fails place', async () => {
    const { bot, ctx } = placeBot()
    bot.placeBlock = async () => { throw new Error('placement refused') }
    stockpile(bot, ctx)
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:place')
    assert.equal(ctx.stockpileInFlight, false)
  })
})

describe('stockpile walk residuals (idkcraft-cq7 batch W)', () => {
  const SITE_KEY = 'stockpile-site:0,64,0'
  const CHEST_KEY = 'stockpile:5,64,1'

  it('W-sitemove a moving body keeps walking to the dark site', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 20 }] })
    bot.blockAt = () => null // home chunk dark
    bot.entity.position = pos(100, 64, 100)
    bot.pathfinder.isMoving = () => true
    const ctx = homeCtx()
    ctx.lastGoalKey = SITE_KEY
    ctx.stockpileFar = { key: SITE_KEY, n: 4 }
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.stockpileFar.n, 4, 'moving accrues no far tick')
  })

  it('W-siteretry an arrived-but-dark scan retries instead of failing', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 20 }] })
    bot.blockAt = () => null
    const ctx = homeCtx()
    ctx.lastGoalKey = SITE_KEY
    ctx.stockpileFar = { key: SITE_KEY, n: 4 }
    stockpile(bot, ctx) // near the site (spawn), standing, still dark
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.goals.length, 0)
  })

  it('W-adoptmove a moving body keeps walking to the dark chest', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 20 }] })
    bot.blockAt = () => null
    bot.entity.position = pos(100, 64, 100)
    bot.pathfinder.isMoving = () => true
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    ctx.lastGoalKey = CHEST_KEY
    ctx.stockpileFar = { key: CHEST_KEY, n: 4 }
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.deepEqual(ctx.home.chest, { x: 5, y: 64, z: 1 }, 'unknown never unadopts')
  })

  it('W-adoptretry an arrived-but-dark chest retries instead of failing', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 20 }] })
    bot.blockAt = () => null
    bot.entity.position = pos(5, 64, 1)
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    ctx.lastGoalKey = CHEST_KEY
    ctx.stockpileFar = { key: CHEST_KEY, n: 4 }
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.deepEqual(ctx.home.chest, { x: 5, y: 64, z: 1 })
  })

  it('W-adoptfar five far ticks on a dark chest fail far', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 20 }] })
    bot.blockAt = () => null
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    ctx.lastGoalKey = CHEST_KEY
    ctx.stockpileFar = { key: CHEST_KEY, n: 4 }
    stockpile(bot, ctx) // standing at spawn: far from the dark chest
    assert.equal(ctx.stepStatus, 'failed:far')
    assert.deepEqual(ctx.home.chest, { x: 5, y: 64, z: 1 }, 'far keeps the claim')
  })

  it('W-walkmove a moving body opens nothing on the way in', () => {
    const bot = mockBot({ cells: { '5,64,1': 'chest' }, inv: [{ name: 'oak_log', count: 20 }] })
    bot.entity.position = pos(5, 64, 1)
    bot.pathfinder.isMoving = () => true
    const ctx = homeCtx({ home: { chest: { x: 5, y: 64, z: 1 } } })
    ctx.lastGoalKey = CHEST_KEY
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.opens, 0)
  })

  it('W-tablemove a moving body keeps walking to the table', () => {
    const bot = mockBot({ cells: { '4,64,1': 'crafting_table' }, inv: [{ name: 'oak_log', count: 20 }] })
    bot.recipesFor = () => [{}]
    bot.pathfinder.isMoving = () => true
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    ctx.lastGoalKey = 'stockpile-table:4,64,1'
    ctx.stockpileFar = { key: 'stockpile-table:4,64,1', n: 4 }
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.stockpileFar.n, 4)
  })

  it('W-tablefar five far ticks on the table walk fail far', () => {
    const bot = mockBot({ cells: { '4,64,1': 'crafting_table' }, inv: [{ name: 'oak_log', count: 20 }] })
    bot.recipesFor = () => [{}]
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    ctx.lastGoalKey = 'stockpile-table:4,64,1'
    ctx.stockpileFar = { key: 'stockpile-table:4,64,1', n: 4 }
    stockpile(bot, ctx) // standing at spawn: far from the table
    assert.equal(ctx.stepStatus, 'failed:far')
  })

  it('W-placemove a moving body places nothing on the way in', () => {
    const bot = mockBot({ inv: [{ name: 'chest', count: 1 }] })
    bot.entity.position = pos(5, 64, 1)
    bot.pathfinder.isMoving = () => true
    const ctx = homeCtx()
    ctx.lastGoalKey = 'stockpile-place:5,64,1'
    stockpile(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.ok(!ctx.stockpileInFlight, 'no window op while walking')
  })
})

// NOTE (idkcraft-cq7 mutant review): the following source mutants survive the
// suite and are equivalent or unreachable, not coverage gaps — verified by
// probing, not by inspection alone:
// - nearPos catch: unreachable — the head bp read and the nearPos re-read
//   run in one synchronous tick, so a deterministic read cannot throw in one
//   and not the other; the `!bp`/non-number guards cover the honest shapes.
// - isKeep non-string guard: unreachable via depositPlan (nameless slots
//   filter first) and isKeep is unexported; dropping depositPlan's own
//   typeof arm is equivalent because isKeep would keep them anyway.
// - `n <= 0` skip: equivalent over realistic counts — a zero count no-ops
//   through the keep math and still fails `n > 0` (only negative counts,
//   which no inventory holds, would diverge).
// - blockNameAt `b &&`: equivalent — a null block throws inside the same
//   try and the catch returns null either way.
// - chestTodo `!=` vs `!==`: equivalent — an undefined stamp NaNs the
//   time math to false, the same as skipping.
// - withdraw `want <= 0` break: equivalent — without it the take math
//   yields 0 and the take guard continues, issuing no window call.
// - withdrawEdible `!first` early return: equivalent — without it the
//   undefined dereference lands in withChest's catch and reports the same
//   { got: 0, name: null }.
// - withdraw `res &&`: equivalent — withChest always resolves an object.
// - `before > 0`: equivalent — before is the same plan sum, so it is 0
//   only when the plan is empty, which returns done earlier.
// - deposit outer catch: unreachable — every inner op is individually
//   guarded (per-item deposit, say, withChest), leaving no realistic throw.
// - place no-ground arms: unreachable — the below re-read runs before the
//   first await, in one synchronous tick with the scan, so a deterministic
//   world cannot show ground at scan time and air at re-read. (The item
//   re-read IS reachable — it runs after the flora-dig await — and is
//   pinned by B-itemgone/B-weirdinv; round-1 minor.)
// - mid-open unknown: unreachable via the step (same-tick reread); via
//   withdraw unknown and gone both report { got: 0 }, so the distinction is
//   untestable. (The gone branch itself IS pinned — B-noopen drives it with
//   a missing chest driver and kills the dropped-branch mutant.)

describe('stockpile gear reserve (idkcraft-ipn.8)', () => {
  const gear = require('../src/behaviours/gear')
  const FULL_GIVEN = {
    iron_sword: 1, iron_pickaxe: 1, diamond_sword: 1, diamond_pickaxe: 1, water_bucket: 2,
    iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1,
    diamond_helmet: 1, diamond_chestplate: 1, diamond_leggings: 1, diamond_boots: 1,
  }
  const openCtx = (over = {}) => homeCtx({ ctx: over })
  const doneCtx = (over = {}) => homeCtx({ ctx: { gearGiven: { ...FULL_GIVEN }, ...over } })

  it('prod 10:37 shape: 106 planks + table + 7 cobble keeps the rung alive', () => {
    const bot = mockBot({ inv: [
      { name: 'acacia_planks', count: 64 }, { name: 'acacia_planks', count: 42 },
      { name: 'crafting_table', count: 1 }, { name: 'cobblestone', count: 7 },
      { name: 'coal', count: 4 },
    ] })
    assert.deepEqual(stockpile.depositPlan(bot, openCtx()), [
      { name: 'acacia_planks', count: 60 }, { name: 'acacia_planks', count: 42 },
    ])
  })

  it('keeps one log when the pack holds no sticks material', () => {
    const bot = mockBot({ inv: [{ name: 'oak_log', count: 6 }] })
    assert.deepEqual(stockpile.depositPlan(bot, openCtx()), [{ name: 'oak_log', count: 5 }])
  })

  it('banks all logs when planks already cover the sticks', () => {
    const bot = mockBot({ inv: [{ name: 'oak_planks', count: 10 }, { name: 'oak_log', count: 6 }] })
    assert.deepEqual(stockpile.depositPlan(bot, openCtx()), [
      { name: 'oak_planks', count: 6 }, { name: 'oak_log', count: 6 },
    ])
  })

  it('keeps furnace cobble ahead of the dirt-first scaffold pool', () => {
    const dirtFirst = mockBot({ inv: [{ name: 'dirt', count: 40 }, { name: 'cobblestone', count: 7 }] })
    assert.deepEqual(stockpile.depositPlan(dirtFirst, openCtx()), [{ name: 'dirt', count: 8 }])
    const cobbleFirst = mockBot({ inv: [{ name: 'cobblestone', count: 7 }, { name: 'dirt', count: 40 }] })
    assert.deepEqual(stockpile.depositPlan(cobbleFirst, openCtx()), [{ name: 'dirt', count: 8 }])
    const surplus = mockBot({ inv: [{ name: 'cobblestone', count: 50 }] })
    assert.deepEqual(stockpile.depositPlan(surplus, openCtx()), [{ name: 'cobblestone', count: 10 }])
  })

  it('keeps one crafting table, banks the spares', () => {
    const bot = mockBot({ inv: [{ name: 'crafting_table', count: 2 }] })
    assert.deepEqual(stockpile.depositPlan(bot, openCtx()), [{ name: 'crafting_table', count: 1 }])
  })

  it('a finished ladder banks everything (old behaviour)', () => {
    const bot = mockBot({ inv: [
      { name: 'oak_planks', count: 20 }, { name: 'oak_log', count: 10 },
      { name: 'crafting_table', count: 1 }, { name: 'cobblestone', count: 20 },
      { name: 'iron_pickaxe', count: 1 }, { name: 'diamond_pickaxe', count: 1 },
    ] })
    assert.deepEqual(stockpile.depositPlan(bot, doneCtx()), [
      { name: 'oak_planks', count: 20 }, { name: 'oak_log', count: 10 },
      { name: 'crafting_table', count: 1 },
    ])
  })

  it('gearLadderDone reads the ledger plus the self picks', () => {
    const picks = mockBot({ inv: [{ name: 'iron_pickaxe', count: 1 }, { name: 'diamond_pickaxe', count: 1 }] })
    assert.equal(stockpile.gearLadderDone(picks, doneCtx()), true)
    assert.equal(stockpile.gearLadderDone(picks, openCtx()), false)
    const short = doneCtx()
    short.gearGiven.iron_sword = 0
    assert.equal(stockpile.gearLadderDone(picks, short), false)
    assert.equal(stockpile.gearLadderDone(mockBot({ inv: [] }), doneCtx()), false)
    const dry = doneCtx({ gear: { noWater: true } })
    dry.gearGiven.water_bucket = 0
    assert.equal(stockpile.gearLadderDone(picks, dry), true)
    assert.equal(stockpile.gearLadderDone(null, null), false)
  })

  it('the menu is parked, but kept planks still keep the ladder core off want-logs (owner 2026-10-26, R1)', () => {
    // Parked contract: menuPlan reads parked-done; the reserve math below
    // pins the untouched planFor core the parked menu no longer consults.
    const kept = { sticks: 0, maxPlanks: stockpile.GEAR_RESERVE_PLANKS, logs: 0 }
    assert.deepEqual(gear.menuPlan(kept, openCtx()), { state: 'done', key: 'done' })
    const C = (over) => ({
      ironOre: 0, ingots: 0, diamonds: 0, sticks: 0, planks: 0, logs: 0,
      iron_pickaxe: 0, iron_sword: 0, diamond_pickaxe: 0, diamond_sword: 0,
      tablePlaced: false, furnaceClaim: false, furnaceItem: 0, cobble: 0, fuel: 0,
      ...(over || {}),
    })
    const plan = gear.planFor(C({ planks: kept.maxPlanks }), openCtx(), {})
    assert.equal(plan.state, 'ready')
    assert.equal(plan.action, 'sticks')
    const stripped = gear.planFor(C({}), openCtx(), {})
    assert.equal(stripped.key, 'want-logs')
  })
})

describe('stockpile bootstrap (g0z.26 R2, revmux 01 major)', () => {
  const dirt = (n) => Array.from({ length: n }, () => ({ name: 'dirt', count: 64 }))
  const ownerOnline = { owner: { username: 'owner', entity: { position: pos(1, 64, 1) } } }

  it('a room-failed chest craft still hands the surplus over when a player is online', async () => {
    // 36/36 with a 9-plank stack: the chest recipe neither fits nor frees
    // its slot, so the craft fails honestly — and the haul drains the pack.
    const bot = mockBot({
      cells: { '4,64,1': 'crafting_table' },
      inv: [{ name: 'oak_planks', count: 9 }, ...dirt(35)],
    })
    bot.players = ownerOnline
    bot.recipesFor = () => [{}]
    bot.entity.position = pos(4, 64, 1) // at the table
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    stockpile(bot, ctx)
    await flush()
    await flush()
    assert.equal(ctx.stepStatus, 'failed:craft')
    assert.ok((ctx.haul && ctx.haul.dirt) > 0, `haul: ${JSON.stringify(ctx.haul)}`)
    assert.ok(bot.chats.some((l) => l.includes('bringing the surplus to you')), `chats: ${bot.chats}`)
    assert.equal(bot.inv.length, 36, 'nothing tossed, nothing banked without a chest')
  })

  it('36/36 funded with nobody online: shed one stack, the chest lands (round-1 test, R3)', async () => {
    // Revmux 02 M2: the 36/36 exit. Prevention alone cannot hold the
    // reserve (ambient pickups bypass every dig gate), so a funded pack
    // sheds its smallest junk stack into a pillar — placed, not tossed —
    // the freed slot takes the chest craft, and the chest lands on its
    // spot and adopts. The pillar skips the chest spot column.
    const CHEST_RECIPE = { result: { name: 'chest', count: 1 } }
    const inv = [{ name: 'oak_planks', count: 12 }, { name: 'dirt', count: 3 }, ...dirt(34)]
    assert.equal(inv.length, 36)
    const bot = mockBot({ cells: { '4,64,1': 'crafting_table' }, inv })
    bot._syncWindow = async () => {}
    bot.recipesFor = (id) => {
      if (id === bot.registry.itemsByName['chest'].id) return [CHEST_RECIPE]
      throw new Error(`unexpected recipesFor(${id})`)
    }
    const crafts = []
    bot.craft = async (recipe) => {
      crafts.push('chest')
      const pi = bot.inv.findIndex((i) => i.name === 'oak_planks')
      bot.inv[pi].count -= 8
      bot.inv.push({ name: 'chest', count: 1 })
    }
    // Generic placement: consume the equipped stack, land the named cell.
    let held = null
    bot.equip = async (item) => { held = item && item.name }
    const placed = {}
    const origBlockAt = bot.blockAt
    bot.blockAt = (p) => {
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      if (placed[key]) return { name: placed[key], position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) }
      return origBlockAt(p)
    }
    bot.placeBlock = async (ref, face) => {
      const p = ref && ref.position ? ref.position : { x: 0, y: 63, z: 0 }
      const f = face || { x: 0, y: 1, z: 0 }
      const key = `${p.x + f.x},${p.y + f.y},${p.z + f.z}`
      placed[key] = held || 'chest'
      const ix = bot.inv.findIndex((i) => i.name === (held || 'chest'))
      if (ix >= 0) {
        if (bot.inv[ix].count <= 1) bot.inv.splice(ix, 1)
        else bot.inv[ix].count--
      }
    }
    bot.entity.position = pos(4, 64, 1) // at the table
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } } })
    stockpile(bot, ctx) // at the table: shed, then the chest craft
    const t0 = Date.now()
    while (!crafts.includes('chest') && Date.now() - t0 < 10000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(crafts.includes('chest'), 'the chest crafts after the shed')
    assert.deepEqual(
      Object.keys(placed).sort(),
      ['5,64,2', '5,65,2', '5,66,2'], // diagonals first (vmzq.38)
      'the dirt-3 victim pillars beside the bot, skipping the (5,*,1) spot column',
    )
    await flush()
    await flush()
    stockpile(bot, ctx) // the spot is near: issue the place goal
    stockpile(bot, ctx) // arrived: place and adopt
    await flush()
    await flush()
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 })
    assert.equal(placed['5,64,1'], 'chest')
    assert.equal(bot.inv.find((i) => i.name === 'oak_planks').count, 4, '8 planks fund the chest')
    assert.ok(!bot.inv.some((i) => i.name === 'dirt' && i.count !== 64), 'only the victim dirt left the pack')
    assert.equal(bot.inv.filter((i) => i.name === 'dirt').length, 34, 'the 34 dirt-64 stacks stay packed')
    assert.deepEqual(ctx.haul || {}, {})
    assert.ok(!bot.chats.some((l) => l.includes('bringing the surplus')), `chats: ${bot.chats}`)
  })

  it('36/36 with a log load and plank room: craft frees the slot, the chest lands', async () => {
    // The reachable recovery (revmux 01 major, adapted): conversion stacks
    // onto plank room and empties the log stack exactly, the freed slot
    // takes the chest craft, and the stockpile step reaches a placed chest.
    const craft = require('../src/behaviours/craft')
    const PLANK_RECIPE = { result: { name: 'oak_planks', count: 4 } }
    const CHEST_RECIPE = { result: { name: 'chest', count: 1 } }
    const inv = [{ name: 'oak_log', count: 14 }, { name: 'oak_planks', count: 5 }, ...dirt(34)]
    assert.equal(inv.length, 36)
    const bot = mockBot({ cells: { '4,64,1': 'crafting_table' }, inv })
    bot._syncWindow = async () => {} // the post-craft resync is instant here
    bot.recipesFor = (id) => {
      if (id === bot.registry.itemsByName['oak_planks'].id) return [PLANK_RECIPE]
      if (id === bot.registry.itemsByName['chest'].id) return [CHEST_RECIPE]
      throw new Error(`unexpected recipesFor(${id})`)
    }
    const crafts = []
    bot.craft = async (recipe, count) => {
      crafts.push(recipe === CHEST_RECIPE ? 'chest' : 'planks')
      if (recipe === CHEST_RECIPE) {
        const pi = bot.inv.findIndex((i) => i.name === 'oak_planks')
        bot.inv[pi].count -= 8
        bot.inv.push({ name: 'chest', count: 1 })
        return
      }
      const li = bot.inv.findIndex((i) => i.name === 'oak_log')
      bot.inv[li].count -= 1
      if (bot.inv[li].count <= 0) bot.inv.splice(li, 1)
      bot.inv.find((i) => i.name === 'oak_planks').count += 4
    }
    bot.entity.position = pos(4, 64, 1)
    const ctx = homeCtx({ home: { table: { x: 4, y: 64, z: 1 } }, ctx: { castle: { phase: 'body', blueprintVersion: 2 } } })
    craft(bot, ctx, null, {})
    const t0 = Date.now()
    while (crafts.length < 14 && Date.now() - t0 < 10000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(crafts.length, 14, 'the full load converts')
    assert.equal(bot.inv.length, 35, 'the emptied log stack frees its slot')
    await flush()
    await flush()
    assert.equal(ctx.craftInFlight, false, 'the batch settles')
    craft(bot, ctx, null, {}) // nothing left to convert: the step dones
    assert.equal(ctx.stepStatus, 'done')
    ctx.stepStatus = 'running' // the re-pick resets the status (decide.js)
    stockpile(bot, ctx) // at the table: the chest craft takes the freed slot
    const t1 = Date.now()
    while (!crafts.includes('chest') && Date.now() - t1 < 10000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(crafts.includes('chest'), 'the chest crafts')
    await flush()
    await flush()
    stockpile(bot, ctx) // the spot is near: issue the place goal
    stockpile(bot, ctx) // arrived: place and adopt
    await flush()
    await flush()
    assert.deepEqual({ x: ctx.home.chest.x, y: ctx.home.chest.y, z: ctx.home.chest.z }, { x: 5, y: 64, z: 1 })
  })

  // Generic placement rig for the quest-shed tests: consume the equipped
  // stack, land the named cell over the mock world.
  function shedBot({ inv, cells = {}, at = pos(0, 64, 0) }) {
    const bot = mockBot({ cells, inv })
    let held = null
    bot.equip = async (item) => { held = item && item.name }
    const placed = {}
    const origBlockAt = bot.blockAt
    bot.blockAt = (p) => {
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      if (placed[key]) return { name: placed[key], position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) }
      return origBlockAt(p)
    }
    bot.placeBlock = async (ref, face) => {
      const p = ref && ref.position ? ref.position : { x: 0, y: 63, z: 0 }
      const f = face || { x: 0, y: 1, z: 0 }
      const key = `${p.x + f.x},${p.y + f.y},${p.z + f.z}`
      placed[key] = held || 'chest'
      const ix = bot.inv.findIndex((i) => i.name === (held || 'chest'))
      if (ix >= 0) {
        if (bot.inv[ix].count <= 1) bot.inv.splice(ix, 1)
        else bot.inv[ix].count--
      }
    }
    bot.entity.position = at
    return { bot, placed }
  }

  it('quest shed run 1: sheds in place with no aside, done at 34 (g0z.26 R4)', async () => {
    const inv = [{ name: 'dirt', count: 3 }, ...dirt(34)]
    assert.equal(inv.length, 35)
    const { bot, placed } = shedBot({ inv })
    const ctx = homeCtx()
    stockpile(bot, ctx)
    const t0 = Date.now()
    while (bot.inv.length > 34 && Date.now() - t0 < 10000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await flush()
    await flush()
    assert.equal(bot.inv.length, 34, 'one stack shed')
    assert.equal(ctx.stepStatus, 'done')
    assert.deepEqual(Object.keys(placed).sort(), ['1,64,1', '1,65,1', '1,66,1']) // diagonals first (vmzq.38)
    assert.deepEqual(bot.calls.goals, [], 'no aside on fresh ground')
    assert.ok(ctx.shedAt, 'the shed site is remembered')
    assert.equal(stockpile.chestTodo(bot, ctx, 0), 'shed', '34 sheds again')
  })

  it('quest shed run 2: asides past its own pillars, unfit ground fails held (g0z.26 R4)', async () => {
    // 34 uniform dirt-64s on the run-1 pillars: the survey no longer fits,
    // so the run walks aside — and the mock body never arrives, so the
    // best-effort in-place shed refuses and holds (bounded, same text).
    const inv = dirt(34)
    const { bot } = shedBot({ inv })
    const placed = {}
    const origBlockAt = bot.blockAt
    bot.blockAt = (p) => {
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      if (placed[key]) return { name: placed[key], position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) }
      return origBlockAt(p)
    }
    placed['1,64,0'] = 'dirt'
    placed['1,65,0'] = 'dirt'
    placed['1,66,0'] = 'dirt'
    const ctx = homeCtx({ ctx: { shedAt: { x: 0, y: 64, z: 0 } } })
    for (let i = 0; i < 8; i++) {
      stockpile(bot, ctx)
      await flush()
    }
    assert.ok(bot.calls.goals.length > 0, 'the aside walk issues')
    assert.equal(ctx.stepStatus, 'failed:shed')
    assert.equal(bot.inv.length, 34, 'nothing shed on unfit ground')
    assert.deepEqual(placed, { '1,64,0': 'dirt', '1,65,0': 'dirt', '1,66,0': 'dirt' }, 'no doomed pillars on unfit ground')
    assert.deepEqual(ctx.shedAsideDest, { x: 6, y: 64, z: 0 }, 'the aside remembers its dest')
  })

  it('quest shed aside skips blocked headroom (g0z.26 R4)', async () => {
    // The +x aside ground stands under a wall: the aside picks -x instead
    // of issuing a walk into stone.
    const inv = dirt(34)
    const { bot } = shedBot({ inv, cells: { '6,64,0': 'stone', '6,65,0': 'stone' } })
    const ctx = homeCtx({ ctx: { shedAt: { x: 0, y: 64, z: 0 } } })
    stockpile(bot, ctx)
    await flush()
    assert.deepEqual(ctx.shedAsideDest, { x: -6, y: 64, z: 0 })
  })

  it('shedForQuest refuses a narrow pack: no pillars below 34 (g0z.26 R4)', async () => {
    // Defense in depth with the 34-wide todo: a direct narrow call sheds
    // nothing, so a caller slip cannot pillar on a pack the quest fits.
    const craft = require('../src/behaviours/craft')
    const inv = dirt(33)
    const { bot } = shedBot({ inv })
    let attempts = 0
    const origPlace = bot.placeBlock
    bot.placeBlock = async (...a) => { attempts++; return origPlace(...a) }
    const ctx = homeCtx()
    assert.equal(await craft.shedForQuest(bot, ctx), false)
    assert.equal(attempts, 0)
    assert.equal(bot.inv.length, 33)
  })

  it('quest shed arrival: fresh ground sheds to 33 and the quest chops (g0z.26 R4)', async () => {
    const inv = dirt(34)
    const { bot } = shedBot({ inv, at: pos(6, 64, 0) })
    const placed = {}
    const origBlockAt = bot.blockAt
    bot.blockAt = (p) => {
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      if (placed[key]) return { name: placed[key], position: pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) }
      return origBlockAt(p)
    }
    bot.placeBlock = async (ref, face) => {
      const p = ref && ref.position ? ref.position : { x: 0, y: 63, z: 0 }
      const f = face || { x: 0, y: 1, z: 0 }
      const key = `${p.x + f.x},${p.y + f.y},${p.z + f.z}`
      placed[key] = 'dirt'
      const ix = bot.inv.findIndex((i) => i.name === 'dirt')
      if (ix >= 0) {
        if (bot.inv[ix].count <= 1) bot.inv.splice(ix, 1)
        else bot.inv[ix].count--
      }
    }
    placed['1,64,0'] = 'dirt' // run-1 pillar, far outside the fresh survey
    placed['1,65,0'] = 'dirt'
    placed['1,66,0'] = 'dirt'
    const ctx = homeCtx({ ctx: { shedAt: { x: 0, y: 64, z: 0 }, shedAsideDest: { x: 6, y: 64, z: 0 } } })
    stockpile(bot, ctx)
    const t0 = Date.now()
    while (bot.inv.length > 33 && Date.now() - t0 < 10000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await flush()
    await flush()
    assert.equal(bot.inv.length, 33, 'the dirt-64 sheds on fresh columns')
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.shedAsideDest, null, 'the arrival dest is consumed')
    // And the exit: plankless at 33, the quest chop is exempt and plans.
    const forage = require('../src/behaviours/forage')
    const qbot = { entity: { position: pos(6, 64, 0) }, inventory: { items: () => bot.inv }, players: {} }
    assert.equal(forage.questExempt(qbot, ctx, { kind: 'log', name: 'oak_log' }), true)
    const resources = require('../src/resources')
    resources.noteSpots(ctx, [{ x: 20, y: 64, z: 0, name: 'oak_log' }], 1000)
    const plan = forage.planForage(qbot, ctx)
    assert.equal(plan && plan.kind, 'log', 'the quest chops')
  })
})

describe('sapling replant reserve (idkcraft-gc3j)', () => {
  // gather replants a pack sapling on each felled home stump — the deposit
  // plan must leave the reserve packed and bank only the surplus.
  const planBot = (inv) => ({ inventory: { items: () => inv } })
  const banked = (plan, name) => plan.filter((p) => p.name === name).reduce((n, p) => n + p.count, 0)
  it('keeps 8 saplings packed, banks the surplus', () => {
    const plan = stockpile.depositPlan(planBot([{ name: 'oak_sapling', count: 10 }]), { home: null })
    assert.equal(banked(plan, 'oak_sapling'), 2)
  })
  it('a short pack keeps every sapling', () => {
    const plan = stockpile.depositPlan(planBot([{ name: 'oak_sapling', count: 5 }]), { home: null })
    assert.equal(banked(plan, 'oak_sapling'), 0)
  })
  it('mangrove propagules draw from the same reserve', () => {
    const plan = stockpile.depositPlan(planBot([
      { name: 'oak_sapling', count: 6 },
      { name: 'mangrove_propagule', count: 4 },
    ]), { home: null })
    assert.equal(banked(plan, 'oak_sapling') + banked(plan, 'mangrove_propagule'), 2)
  })
})

describe('wheat and seed farm reserve (idkcraft-1z1m, idkcraft-8ytm)', () => {
  const planBot = (inv) => ({ inventory: { items: () => inv } })
  const banked = (plan, name) => plan.filter((p) => p.name === name).reduce((n, p) => n + p.count, 0)

  it('keeps 2 wheat for sheep feeding/breeding and banks the surplus', () => {
    const plan = stockpile.depositPlan(planBot([{ name: 'wheat', count: 12 }]), { home: null })
    assert.equal(banked(plan, 'wheat'), 10, '12 wheat -> 2 kept, 10 banked')
  })

  it('a short wheat pack (<= 2) keeps all wheat', () => {
    const plan1 = stockpile.depositPlan(planBot([{ name: 'wheat', count: 1 }]), { home: null })
    assert.equal(banked(plan1, 'wheat'), 0)
    const plan2 = stockpile.depositPlan(planBot([{ name: 'wheat', count: 2 }]), { home: null })
    assert.equal(banked(plan2, 'wheat'), 0)
  })

  it('keeps 8 wheat_seeds for planting and banks the surplus', () => {
    const plan = stockpile.depositPlan(planBot([{ name: 'wheat_seeds', count: 15 }]), { home: null })
    assert.equal(banked(plan, 'wheat_seeds'), 7, '15 seeds -> 8 kept, 7 banked')
  })

  it('a short seed pack (<= 8) keeps all seeds', () => {
    const plan = stockpile.depositPlan(planBot([{ name: 'wheat_seeds', count: 5 }]), { home: null })
    assert.equal(banked(plan, 'wheat_seeds'), 0)
  })
})
