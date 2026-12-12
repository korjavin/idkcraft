'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Vec3 = require('vec3')
const registry = require('minecraft-data')('26.1.2')
const Block = require('prismarine-block')(registry)
const { BaritoneBot } = require('../src/bridge/index')
const { FakeTransport } = require('../src/bridge/transport')
const stockpile = require('../src/behaviours/stockpile')
const { trackPlaced } = require('../src/behaviours/util')
const fleet = require('../src/fleet-castle')
const records = require('../src/fleet-composter-record')

const bank = new Vec3(5, 64, 10)
const table = new Vec3(4, 64, 12)
const key = p => [p.x, p.y, p.z].join(',')
// Inventory.java describe(slot, stack) reports an empty component patch as false.
const wire = (slot, name, count = 1) => ({ slot, name, count, hasCustomComponents: false })
const floor = () => {
  const blocks = {}
  for (let x = 1; x <= 10; x++) for (let z = 7; z <= 15; z++) blocks[`${x},63,${z}`] = 'grass_block'
  return blocks
}

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-composter-'))
  const env = { BOT_BODY: 'baritone', BOT_FLEET: 'BuilderA,BuilderB', BOT_MEMORY_FILE: path.join(dir, 'memory.json'), BOT_STANDALONE: '' }
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function worker({ name = 'BuilderA', blocks = floor(), anchor, inventory = [], recipes, site = new Vec3(8, 64, 8), rot = 0 } = {}) {
    const transport = new FakeTransport({
      pos: { x: 5.5, y: 64, z: 12.5, yaw: 0, pitch: 0, onGround: true },
      blocks, inventory, recipes,
      containers: {
        [key(bank)]: { type: 'minecraft:generic_9x3', size: 27, title: 'Chest', slots: [] },
        [key(table)]: { type: 'minecraft:crafting', size: 10, title: 'Crafting', slots: [] },
      },
    })
    const bot = new BaritoneBot(transport, { Vec3, registry, username: name })
    await bot.start({ pollMs: 0 })
    t.after(() => bot.stop())
    anchor ||= fleet.publish(bot, fleet.begin(bot), { site, rot, blueprintVersion: 50003 })
    const ctx = { work: true, step: 'stockpile', stepStatus: 'running', body: { owner: 'work' },
      castle: { ...anchor, phase: 'prep', siteChest: bank }, claimedTable: table, lastGoalKey: `stockpile-site:${key(bank)}` }
    trackPlaced(bot, ctx)
    const tick = async () => {
      stockpile(bot, ctx)
      const deadline = Date.now() + 3500
      while (ctx.stockpileInFlight && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(!!ctx.stockpileInFlight, false)
    }
    return { bot, ctx, transport, tick, anchor }
  }
  return { worker }
}

async function buildBank(worker) {
  await worker.bot.placeBlock(worker.bot.blockAt(bank.offset(0, -1, 0)), new Vec3(0, 1, 0))
  // The fake emits both acknowledgements on the same queued client turn.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(worker.bot.blockAt(bank).name, 'chest')
}

function simulateFeed(worker) {
  const { bot, transport, ctx } = worker
  const call = transport.call.bind(transport)
  transport.call = async (method, args) => {
    const reply = await call(method, args)
    if (method === 'interact.block' && args.requirePrimaryUse) {
      const at = new Vec3(args.x, args.y, args.z)
      assert.deepEqual(at.toArray(), Object.values(records.snapshot(bot, ctx.castle).last.claim.at))
      const item = transport.state.inventory.find(i => i.slot === 36 + (transport.state.selected || 0))
      assert.equal(item.name, 'leaf_litter')
      const stateId = Block.fromProperties(registry.blocksByName.composter.id, { level: '1' }, 0).stateId
      transport.inject('block.update', { x: at.x, y: at.y, z: at.z, stateId })
      transport.state.inventory = transport.state.inventory.filter(i => i !== item)
      transport.inject('inventory.update', { slot: item.slot, item: null, selected: transport.state.selected })
    }
    return reply
  }
}

function atHome(a) {
  const site = bank.offset(-5, 0, -2)
  a.bot.entity.position = bank.offset(-0.5, 0, 0.5)
  a.ctx.home = { built: true, v: 2, site, chest: bank,
    interior: { min: site.offset(1, 0, 1), max: site.offset(5, 1, 4) } }
  delete a.ctx.castle
  a.ctx.lastGoalKey = `stockpile:${key(bank)}`
}

for (const scenario of ['fleet', 'home', 'solo', 'foreign', 'double', 'merged window', 'lost proof', 'order', 'stalled', 'no station', 'full']) {
  test(`chest leaves during ordinary banking: ${scenario}`, async t => {
    const inventory = [wire(36, 'chest'), wire(38, 'gravel', 3)]
    if (scenario !== 'no station') inventory.push(wire(37, 'composter'))
    const a = await project(t).worker({ inventory })
    const { bot, ctx, transport, tick } = a
    const s = transport.state
    const chest = s.containers[key(bank)]
    if (scenario === 'home') atHome(a)
    if (scenario === 'solo') delete ctx.castle.fleetId
    await buildBank(a)
    if (scenario === 'foreign') ctx.placedByBot.clear()
    if (scenario === 'double') {
      const stateId = Block.fromProperties(registry.blocksByName.chest.id, { type: 'left' }, 0).stateId
      transport.inject('block.update', { x: bank.x, y: bank.y, z: bank.z, stateId })
    }
    if (scenario === 'merged window') Object.assign(chest, { size: 54, type: 'minecraft:generic_9x6' })
    chest.slots = [{ ...wire(0, 'oak_leaves'), hasCustomComponents: true }, wire(2, 'oak_leaves', 64)]
    // FakeTransport._click strips metadata. Windows.java sends Inventory.describe
    // for every slot after a click, including the component patch flag.
    const click = transport._click.bind(transport)
    const draws = []
    transport._click = (slot, button, mode) => {
      if (mode === 1) draws.push(slot)
      click(slot, button, mode)
      for (const i of chest.slots) i.hasCustomComponents = i.slot === 0
      for (const i of s.inventory) i.hasCustomComponents = false
    }
    const dispatch = bot.clickWindow.bind(bot)
    bot.clickWindow = async (...args) => {
      if (args[2] === 1) {
        if (scenario === 'lost proof') ctx.placedByBot.clear()
        if (scenario === 'order') ctx.bring = { by: 'owner' }
        if (scenario === 'stalled') return
      }
      return dispatch(...args)
    }
    if (scenario === 'full') bot.inventory.emptySlotCount = () => 0
    const interact = bot.activateBlock.bind(bot)
    const feeds = []
    bot.activateBlock = async (...args) => {
      feeds.push([s.window, bot.heldItem?.name])
      const reply = await interact(...args)
      const item = s.inventory.find(i => i.name === 'oak_leaves')
      item.count--
      transport.inject('inventory.update', { slot: item.slot, item, selected: s.selected })
      if (scenario === 'home' && feeds.length === 6) bot.entity.onGround = false
      return reply
    }
    await tick()
    const success = ['home', 'fleet', 'solo'].includes(scenario)
    assert.ok(chest.slots.some(i => i.name === 'gravel'), 'ordinary deposit ran')
    assert.deepEqual(draws, success ? [2] : [])
    assert.deepEqual(feeds, success ? Array(6).fill([null, 'oak_leaves']) : [])
    assert.equal(ctx.chests[0].contents.oak_leaves, success ? 1 : 65)
    assert.equal(bot.inventory.items().find(i => i.name === 'oak_leaves')?.count ?? 0, success ? 58 : 0)
    if (scenario !== 'order') assert.equal(ctx.stepStatus, 'done')
    if (success && scenario !== 'home') {
      ctx.stepGen = 1
      ctx.stepStatus = 'running'
      await tick()
      await tick()
      assert.equal(feeds.length, 12, 'next visit uses carried leaves first')
      assert.equal(bot.inventory.items().find(i => i.name === 'oak_leaves')?.count, 52)
      assert.equal(ctx.stepStatus, 'done')
      assert.equal(s.windowSeq, 2, 'no repeat open for a partial stack')
      assert.deepEqual(draws, [2])
    }
  })
}

for (const reason of ['safe', 'order', 'foreign station', 'blocked top', 'lost bank proof']) {
  test(`home bank provisions only in a spare utility cell and resumes banking: ${reason}`, async t => {
    const f = project(t)
    const spot = bank.offset(-1, 0, -1)
    const blocks = floor()
    blocks[key(bank.offset(-4, 0, 0))] = 'furnace'
    blocks[key(bank.offset(-3, 0, -1))] = 'chest'
    if (reason === 'foreign station') blocks[key(spot)] = 'composter'
    if (reason === 'blocked top') blocks[key(spot.offset(0, 1, 0))] = 'stone'
    const a = await f.worker({ blocks, inventory: [wire(36, 'chest'), wire(37, 'composter'), wire(38, 'oak_leaves')] })
    atHome(a)
    await buildBank(a)
    const equip = a.bot.equip.bind(a.bot)
    a.bot.equip = async (...args) => {
      await equip(...args)
      if (reason === 'order') a.ctx.bring = { by: 'owner' }
      if (reason === 'lost bank proof') a.ctx.placedByBot.clear()
    }
    await a.tick()
    if (reason === 'order') assert.ok(a.ctx.bring)
    if (reason === 'lost bank proof') assert.equal(a.ctx.placedByBot.size, 0)
    if (reason === 'safe') {
      assert.equal(a.bot.blockAt(spot).name, 'composter')
      assert.equal(a.transport.state.placeLog.length, 2)
      await a.tick()
      assert.equal(a.transport.state.blockInteracts.filter(i => i.requirePrimaryUse).length, 1)
    } else {
      assert.equal(a.transport.state.placeLog.length, 1)
      assert.equal(a.transport.state.blockInteracts?.some(i => i.requirePrimaryUse) ?? false, false)
      delete a.ctx.bring
    }
    if (a.ctx.stepStatus === 'running') await a.tick()
    assert.equal(a.ctx.stepStatus, 'done')
    assert.equal(a.bot.inventory.items().some(i => i.name === 'oak_leaves'), false)
  })
}

test('a solo castle with a proven site bank reuses its own station', async t => {
  const a = await project(t).worker({ inventory: [wire(36, 'chest'), wire(37, 'composter'), wire(38, 'oak_leaves')] })
  delete a.ctx.castle.fleetId
  await buildBank(a)
  await a.tick()
  assert.equal(a.transport.state.placeLog.length, 2)
  await a.tick()
  assert.equal(a.transport.state.blockInteracts.filter(i => i.requirePrimaryUse).length, 1)
  await a.tick()
  assert.equal(a.ctx.stepStatus, 'done')
})

test('ordinary stockpile places once beside a proven bank and a rebooted peer uses the receipt', async t => {
  const f = project(t)
  const a = await f.worker({ inventory: [wire(36, 'chest'), wire(37, 'composter'), wire(38, 'leaf_litter')] })
  await buildBank(a)
  await a.tick()
  const { last } = records.snapshot(a.bot, a.ctx.castle)
  assert.equal(last?.status, 'placed')
  assert.equal(a.bot.blockAt(new Vec3(...Object.values(last.claim.at))).name, 'composter')
  assert.equal(a.transport.state.placeLog.length, 2)

  const b = await f.worker({ name: 'BuilderB', anchor: a.anchor, blocks: { ...a.transport.state.blocks },
    inventory: [wire(36, 'leaf_litter'), wire(37, 'composter')] })
  simulateFeed(b)
  await b.tick()
  assert.equal(b.transport.state.placeLog, undefined)
  assert.equal(b.transport.state.blockInteracts.length, 1)
  assert.equal(b.bot.inventory.items().some(item => item.name === 'leaf_litter'), false)
  assert.equal(records.snapshot(b.bot, b.ctx.castle).last.claim.id, last.claim.id)
})

test('two fleet workers cannot both claim the first station', async t => {
  const f = project(t)
  const a = await f.worker(), b = await f.worker({ name: 'BuilderB', anchor: a.anchor })
  const proposal = { bank, at: bank.offset(1, 0, 0), bankState: 1, floorState: 2 }
  const first = records.claim(a.bot, a.ctx.castle, null, proposal)
  assert.ok(first)
  assert.equal(records.claim(b.bot, b.ctx.castle, null, proposal), null)
  assert.equal(records.finish(b.bot, b.ctx.castle, first, 'placed'), false)
  assert.equal(records.finish(a.bot, a.ctx.castle, first, 'cancelled'), true)
  const prior = records.snapshot(b.bot, b.ctx.castle).last
  assert.equal(prior.status, 'cancelled')
  assert.ok(records.claim(b.bot, b.ctx.castle, prior, proposal))
})

test('a replaced station can be replaced at a different safe site without overwriting it', async t => {
  const f = project(t)
  const a = await f.worker({ inventory: [wire(36, 'chest'), wire(37, 'composter', 2), wire(38, 'leaf_litter')] })
  await buildBank(a)
  await a.tick()
  const first = records.snapshot(a.bot, a.ctx.castle).last.claim
  const { x, y, z } = first.at
  a.transport.state.blocks[key(first.at)] = 'dirt'
  a.transport.inject('block.update', { x, y, z, stateId: registry.blocksByName.dirt.defaultState })
  a.ctx.stepGen = 1
  await a.tick()
  const last = records.snapshot(a.bot, a.ctx.castle).last
  assert.equal(last.status, 'placed')
  assert.notEqual(last.claim.id, first.id)
  assert.notDeepEqual(last.claim.at, first.at)
  assert.equal(a.bot.blockAt(new Vec3(x, y, z)).name, 'dirt')
})

test('a peer with no building supplies retires a witnessed loss and an unrelated replacement stays untrusted', async t => {
  const f = project(t)
  const a = await f.worker({ inventory: [wire(36, 'chest'), wire(37, 'composter'), wire(38, 'leaf_litter')] })
  await buildBank(a)
  await a.tick()
  const { claim } = records.snapshot(a.bot, a.ctx.castle).last
  const at = new Vec3(claim.at.x, claim.at.y, claim.at.z)
  const lost = { ...a.transport.state.blocks }
  delete lost[key(at)]
  const b = await f.worker({ name: 'BuilderB', anchor: a.anchor, blocks: lost, inventory: [wire(36, 'bone', 8)] })
  const blockAt = b.bot.blockAt.bind(b.bot)
  b.bot.blockAt = p => at.equals(p) ? null : blockAt(p)
  await b.tick()
  assert.equal(records.snapshot(b.bot, b.ctx.castle).last.status, 'placed', 'unreadable station cannot retire proof')

  b.bot.blockAt = blockAt
  b.ctx.stepStatus = 'running'
  b.ctx.stepGen = 1
  b.transport.state.inventory.push(wire(37, 'bone', 8))
  b.transport.inject('inventory.update', { slot: 37, item: wire(37, 'bone', 8), selected: 0 })
  await b.tick()
  assert.equal(records.snapshot(b.bot, b.ctx.castle).last.status, 'retired')
  assert.equal(b.ctx.stepStatus, 'done', 'ordinary banking still completes')
  assert.equal(b.transport.state.placeLog, undefined)

  const reboot = await f.worker({ name: 'BuilderB', anchor: a.anchor, blocks: { ...lost, [key(at)]: 'composter' },
    inventory: [wire(36, 'leaf_litter')] })
  await reboot.tick()
  assert.equal(reboot.transport.state.blockInteracts, undefined)
  assert.equal(reboot.transport.state.placeLog, undefined)
  assert.equal(records.snapshot(reboot.bot, reboot.ctx.castle).last.status, 'retired')
  assert.equal(reboot.ctx.stepStatus, 'done')
})

test('a clear outside-footprint entrance lane is skipped when choosing the station', async t => {
  const f = project(t)
  const a = await f.worker({ site: new Vec3(11, 64, -12), rot: 3,
    inventory: [wire(36, 'chest'), wire(37, 'composter'), wire(38, 'leaf_litter')] })
  await buildBank(a)
  const lane = bank.offset(1, 0, 0)
  const castle = require('../src/behaviours/castle')
  const blueprint = require('../src/castle')
  const st = a.ctx.castle
  assert.equal(castle.onDoorPath(st, lane.x, lane.z), true)
  assert.equal(blueprint.inFootprint(st, lane), false)
  assert.equal(a.bot.blockAt(lane).name, 'air')
  await a.tick()
  const { last } = records.snapshot(a.bot, st)
  assert.equal(last?.status, 'placed')
  assert.equal(castle.onDoorPath(st, last.claim.at.x, last.claim.at.z), false)
  assert.equal(a.bot.blockAt(lane).name, 'air')
})

test('stockpile never provisions or uses an unverified bank or composter', async t => {
  const f = project(t)
  const a = await f.worker({ blocks: { ...floor(), [key(bank)]: 'chest', '6,64,10': 'composter' },
    inventory: [wire(36, 'composter'), wire(37, 'leaf_litter')] })
  await a.tick()
  assert.equal(a.transport.state.placeLog, undefined)
  assert.equal(a.transport.state.blockInteracts, undefined)
  assert.equal(records.snapshot(a.bot, a.ctx.castle).last, null)
  assert.equal(a.bot.blockAt(new Vec3(6, 64, 10)).name, 'composter')
})

test('an order after equip cancels pending placement and leaves the target empty', async t => {
  const f = project(t)
  const a = await f.worker({ inventory: [wire(36, 'chest'), wire(37, 'composter'), wire(38, 'leaf_litter')] })
  await buildBank(a)
  const place = a.bot.placeBlock
  a.bot.placeBlock = async (...args) => {
    await new Promise(resolve => setImmediate(resolve))
    a.ctx.bring = { by: 'owner' }
    return place(...args)
  }
  await a.tick()
  const { last } = records.snapshot(a.bot, a.ctx.castle)
  assert.equal(last?.status, 'cancelled')
  assert.equal(a.bot.blockAt(new Vec3(...Object.values(last.claim.at))).name, 'air')
  assert.equal(a.transport.state.placeLog.length, 1)
})

test('a late player at the proposed station cancels guarded placement', async t => {
  const f = project(t)
  const a = await f.worker({ inventory: [wire(36, 'chest'), wire(37, 'composter'), wire(38, 'leaf_litter')] })
  await buildBank(a)
  const place = a.bot.placeBlock
  a.bot.placeBlock = async (ref, face, options) => {
    a.bot.players.Visitor = { entity: { position: ref.position.plus(face).offset(0.5, 0, 0.5) } }
    return place(ref, face, options)
  }
  await a.tick()
  assert.equal(records.snapshot(a.bot, a.ctx.castle).last?.status, 'cancelled')
  assert.equal(a.transport.state.placeLog.length, 1)
  assert.equal(a.bot.inventory.items().find(item => item.name === 'composter')?.count, 1)
})

test('an owned bank without a usable table or carried composter falls through', async t => {
  const f = project(t)
  const a = await f.worker({ inventory: [wire(36, 'chest'), wire(37, 'oak_planks', 20), wire(38, 'leaf_litter')] })
  await buildBank(a)
  await a.tick()
  assert.equal(records.snapshot(a.bot, a.ctx.castle).last, null)
  assert.equal(a.transport.state.placeLog.length, 1)
})

test('crafts slabs and the station from spare stock at the standing workbench', async t => {
  const f = project(t)
  const recipes = [
    { grid: { oak_planks: 3 }, result: { name: 'oak_slab', count: 6 } },
    { grid: { oak_slab: 7 }, result: { name: 'composter', count: 1 } },
  ]
  const a = await f.worker({ blocks: { ...floor(), [key(table)]: 'crafting_table' }, recipes,
    inventory: [wire(36, 'chest'), wire(37, 'leaf_litter'), wire(38, 'oak_planks', 64), wire(39, 'oak_planks', 16)] })
  a.ctx.home = { built: true, site: new Vec3(-200, 64, -200) }
  await buildBank(a)
  // The real Java inventory serializer supplies this evidence for ordinary
  // craft outputs too. The simulated transport creates only vanilla items.
  const inject = a.transport.inject.bind(a.transport)
  a.transport.inject = (method, args) => {
    if (args?.item && ['inventory.update', 'window.slot'].includes(method)) args.item.hasCustomComponents = false
    return inject(method, args)
  }
  const call = a.transport.call.bind(a.transport)
  a.transport.call = async (...args) => {
    const reply = await call(...args)
    if (Array.isArray(reply?.slots)) for (const item of reply.slots) item.hasCustomComponents = false
    return reply
  }
  await a.tick()
  assert.equal(records.snapshot(a.bot, a.ctx.castle).last?.status, 'placed')
  assert.equal(a.transport.state.placeLog.length, 2)
  assert.equal(a.bot.inventory.items().filter(item => item.name === 'oak_planks').reduce((n, item) => n + item.count, 0), 74)
  assert.equal(a.bot.inventory.items().find(item => item.name === 'oak_slab').count, 5)
  simulateFeed(a)
  await a.tick()
  assert.equal(a.transport.state.blockInteracts.filter(i => i.requirePrimaryUse).length, 1)
  assert.equal(a.bot.inventory.items().some(item => item.name === 'leaf_litter'), false)
})
