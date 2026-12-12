// idkcraft-neuc.9: look/attack/interact/sleep over the bridge. The REAL
// BaritoneBot adapter + REAL eatReflex (reflexes.js) run unchanged against
// FakeTransport fixtures shaped like the mod's look.* wire (PROTOCOL.md).
'use strict'

const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { BaritoneBot } = require('../src/bridge/index')
const { FakeTransport } = require('../src/bridge/transport')
const { eatReflex, meleeReflex } = require('../src/reflexes')

const REGISTRY = { blocksByName: { air: { id: 0 } }, entitiesByName: {} }
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))

async function lookBot(state = {}) {
  const transport = new FakeTransport({
    pos: { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true, vel: { x: 0, y: 0, z: 0 } },
    ...state,
  })
  const bot = new BaritoneBot(transport, { Vec3, registry: REGISTRY, username: 'IdkBody' })
  await bot.start({ pollMs: 0 })
  return { transport, bot }
}

describe('bridge look/lookAt (idkcraft-neuc.9)', () => {
  let bot
  afterEach(async () => { if (bot) await bot.stop(); bot = null })

  it('lookAt aims the four cardinal directions with mineflayer yaw', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    // Eye at (0, 65.62, 0): mineflayer yaw = atan2(-dx, -dz).
    const cases = [
      [new Vec3(0, 65.62, -10), 0, 'north'],
      [new Vec3(0, 65.62, 10), Math.PI, 'south'],
      [new Vec3(10, 65.62, 0), -Math.PI / 2, 'east'],
      [new Vec3(-10, 65.62, 0), Math.PI / 2, 'west'],
    ]
    for (const [point, wantYaw, label] of cases) {
      await bot.lookAt(point)
      const got = Math.abs(bot.entity.yaw) === Math.PI ? Math.PI : bot.entity.yaw
      assert.ok(Math.abs(got - wantYaw) < 1e-9, `${label}: yaw ${bot.entity.yaw} != ${wantYaw}`)
      assert.equal(bot.entity.pitch, 0, label)
    }
    assert.equal(transport.state.lookLog.filter((l) => l.method === 'look.at').length, 4)
  })

  it('look skips sub-degree changes (reflex tick cheapness) but force sends', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    await bot.look(1, 0) // baseline, crosses the wire
    assert.equal(transport.state.lookLog.length, 1)
    await bot.look(1 + Math.PI / 360, 0) // +0.5 deg: skipped
    assert.equal(transport.state.lookLog.length, 1)
    assert.ok(Math.abs(bot.entity.yaw - (1 + Math.PI / 360)) < 1e-12) // local still tracks
    await bot.look(1 + Math.PI / 360, 0, true) // forced: sends
    assert.equal(transport.state.lookLog.length, 2)
  })

  it('attack pauses and resumes Baritone around the hit while pathing', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    assert.equal(bot.pathfinder.isMoving(), true)
    const seqBefore = transport.state.baritoneSeq
    bot.attack({ id: 42 })
    await tick(150) // pause + resume + the one-tick status wait
    assert.deepEqual(transport.state.attacks, [42])
    assert.deepEqual(transport.state.baritonePauses, ['#pause', '#resume'])
    assert.equal(bot.pathfinder.isMoving(), true) // goal survived the pause
    assert.equal(transport.state.baritoneSeq, seqBefore) // and was NOT re-issued (fresh post-resume status)
  })

  it('keeps swinging after a transient aim rejection in the melee reflex', async (t) => {
    let transport
    ;({ transport, bot } = await lookBot())
    const hostile = { id: 42, name: 'zombie', height: 1.95, position: new Vec3(2, 64, 0) }
    const ctx = {}
    const state = { hostile }
    const log = t.mock.method(console, 'log', () => {})
    const call = transport.call.bind(transport)
    let rejectAim = true
    t.mock.method(transport, 'call', async (method, params) => {
      if (method === 'look.at' && rejectAim) {
        rejectAim = false
        throw new Error('bridge: not in world')
      }
      return call(method, params)
    })

    assert.equal(meleeReflex(bot, ctx, state), true)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(transport.state.attacks, [hostile.id])
    assert.ok(log.mock.calls.some(({ arguments: args }) =>
      args[0] === 'fight aim failed: bridge: not in world'))

    hostile.position = new Vec3(0, 64, 2)
    assert.equal(meleeReflex(bot, ctx, state), true)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(transport.state.attacks, [hostile.id, hostile.id])
    const aim = transport.state.lookLog.at(-1)
    assert.equal(aim.method, 'look.at')
    assert.deepEqual([aim.x, aim.y, aim.z], [hostile.position.x, hostile.position.y + hostile.height * 0.8, hostile.position.z])
  })

  it('a refresh during a pause does not verdict the live goal', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    let resets = 0
    bot.on('path_reset', () => { resets++ })
    transport.state.baritoneStatus = { id: bot._goalId, pathing: false, last: 'success' }
    transport.state.baritonePhase = 1
    bot._pausedDepth = 1 // withBaritonePaused outstanding
    await bot.refresh()
    assert.equal(resets, 0)
    assert.equal(bot.pathfinder.isMoving(), true)
    bot._pausedDepth = 0
    await bot.refresh()
    assert.equal(resets, 1) // the same verdict lands once the pause lifts
  })

  it('re-issues the latched goal when Baritone drops it silently during a pause', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    const seqBefore = transport.state.baritoneSeq
    // Baritone cancelled without a terminal: status for our id, idle, none.
    transport.state.baritoneStatus = { id: bot._goalId, pathing: false, last: 'none' }
    transport.state.baritonePhase = 1
    bot.attack({ id: 7 })
    await tick(150) // pause + resume + the one-tick status wait
    assert.ok(transport.state.baritoneSeq > seqBefore, 'latched goal re-issued after resume')
  })

  it('activateBlock looks at the centre and interacts with the mapped face; doors are a no-op while moving', async () => {
    let transport
    ;({ transport, bot } = await lookBot({ blocks: { '5,64,5': 'chest', '6,64,5': 'oak_door' } }))
    const chest = { name: 'chest', position: new Vec3(5, 64, 5) }
    await bot.activateBlock(chest, new Vec3(0, 0, -1))
    assert.deepEqual(transport.state.blockInteracts, [
      { x: 5, y: 64, z: 5, face: 'north', cursor: { x: 0.5, y: 0.5, z: 0.5 }, sneak: false },
    ])
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    await bot.activateBlock({ name: 'oak_door', position: new Vec3(6, 64, 5) })
    assert.equal(transport.state.blockInteracts.length, 1) // Baritone opens it; no double-toggle
    // g0z.46: a shut gate's open click no-ops mid-walk (Baritone opens it)…
    await bot.activateBlock({ name: 'oak_fence_gate', position: new Vec3(6, 64, 5), getProperties: () => ({ open: false }) })
    assert.equal(transport.state.blockInteracts.length, 1)
    // …but shutting an open gate behind the body goes through.
    await bot.activateBlock({ name: 'oak_fence_gate', position: new Vec3(6, 64, 5), getProperties: () => ({ open: true }) })
    assert.equal(transport.state.blockInteracts.length, 2)
    // …and a shut gate under the feet (Baritone stall) is opened.
    const feet = bot.entity.position.floored()
    await bot.activateBlock({ name: 'oak_fence_gate', position: feet, getProperties: () => ({ open: false }) })
    assert.equal(transport.state.blockInteracts.length, 3)
    // da2f: a shut door under the feet (the doorway wedge) is opened too…
    await bot.activateBlock({ name: 'oak_door', position: feet, getProperties: () => ({ open: false }) })
    assert.equal(transport.state.blockInteracts.length, 4)
    // …but an open one under the feet is never shut mid-walk.
    await bot.activateBlock({ name: 'oak_door', position: feet, getProperties: () => ({ open: true }) })
    assert.equal(transport.state.blockInteracts.length, 4)
  })

  it('activateBlock checks the guarded click after aiming and returns its reply', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    const block = { name: 'composter', position: new Vec3(1, 64, 0) }
    const aim = Promise.withResolvers()
    const look = bot.lookAt
    bot.lookAt = async (...args) => {
      await look(...args)
      await aim.promise
    }
    let owned = true
    const stale = bot.activateBlock(block, undefined, undefined, { canActivate: () => owned })
    await tick()
    assert.equal(transport.state.lookLog.at(-1).method, 'look.at')
    owned = false
    aim.resolve()
    await assert.rejects(stale, { code: 'STALE_INTERACTION' })
    assert.equal(transport.state.blockInteracts, undefined)
    owned = true
    assert.deepEqual(await bot.activateBlock(block, undefined, undefined, { canActivate: () => owned }), { ok: true, result: 'SUCCESS' })
    assert.equal(transport.state.blockInteracts.length, 1)
  })

  it('useOn/activateEntity interact with the entity id (idkcraft-h1nl)', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    bot.useOn({ id: 11 }) // fire-and-forget, like attack
    await tick(150) // pause + resume + the one-tick status wait
    assert.deepEqual(transport.state.entityInteracts, [11])
    assert.deepEqual(transport.state.baritonePauses, ['#pause', '#resume'])
    assert.equal(bot.pathfinder.isMoving(), true) // goal survived the pause
    bot.useOn(null) // invalid target: no call, no throw
    bot.useOn({}) // no id: no call, no throw
    await tick(60)
    assert.deepEqual(transport.state.entityInteracts, [11])
    // activateEntity aims first (mineflayer parity), then interacts.
    await bot.activateEntity({ id: 12, position: new Vec3(3, 64, 4) })
    const aims = transport.state.lookLog.filter((l) => l.method === 'look.at')
    assert.equal(aims.length, 1)
    assert.deepEqual([aims[0].x, aims[0].y, aims[0].z], [3, 65, 4])
    assert.deepEqual(transport.state.entityInteracts, [11, 12])
    await assert.rejects(() => bot.activateEntity({}), /want an entity/)
  })

  it('activateItem/deactivateItem start and stop the held-item use', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    bot.activateItem()
    await tick()
    assert.deepEqual(transport.state.itemUses, [{ hand: 'main' }])
    assert.equal(bot.usingHeldItem, true)
    bot.deactivateItem()
    await tick()
    assert.equal(transport.state.usingItem, false)
    assert.equal(bot.usingHeldItem, false)
  })

  it('requires explicit bucket intent in either hand and allows the next matching action', async () => {
    let transport
    ;({ transport, bot } = await lookBot({ inventory: [
      { slot: 36, name: 'bucket', count: 1 }, { slot: 45, name: 'water_bucket', count: 1 },
    ] }))
    bot.activateItem()
    bot.activateItem(true)
    bot.activateItem(false, { expectedItem: 'water_bucket' })
    bot.activateItem(true, { expectedItem: 'bucket' })
    bot.activateItem(true, { expectedItem: 'water_bucket', canActivate: () => false })
    await tick()
    assert.equal(transport.state.itemUses, undefined)
    assert.equal(bot.activateItem(false, { expectedItem: 'bucket' }), undefined)
    bot.activateItem(true, { expectedItem: 'water_bucket' })
    await tick()
    assert.deepEqual(transport.state.itemUses, [
      { hand: 'main', expectedItem: 'bucket' }, { hand: 'off', expectedItem: 'water_bucket' },
    ])
  })

  it('pins only the intended water source coordinates before the pathing pause', async () => {
    let transport
    ;({ transport, bot } = await lookBot({ inventory: [{ slot: 36, name: 'bucket', count: 1 }] }))
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    const target = { x: -1, y: 2, z: 3, key: 'other metadata' }
    bot.activateItem(false, { expectedItem: 'bucket', expectedSource: target })
    target.x++
    await tick(120)
    assert.deepEqual(transport.state.itemUses, [
      { hand: 'main', expectedItem: 'bucket', expectedSource: { x: -1, y: 2, z: 3 } },
    ])
    assert.equal(bot.pathfinder.isMoving(), true)
  })

  it('rechecks scoop, ordinary use and consumption after queued pauses', async () => {
    let transport
    ;({ transport, bot } = await lookBot({ food: 10, inventory: [{ slot: 36, name: 'bucket', count: 1 }] }))
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    await assert.rejects(bot.consume(), /bucket/)
    for (const name of ['bucket', 'bread']) {
      bot.heldItem = { name }
      bot.activateItem(false, name === 'bucket' ? { expectedItem: name } : {})
      bot.heldItem = { name: 'water_bucket' }
      await tick(120)
      assert.equal(bot.usingHeldItem, false)
      assert.equal(bot.pathfinder.isMoving(), true)
    }
    bot.heldItem = { name: 'bread' }
    const eating = bot.consume()
    bot.heldItem = { name: 'water_bucket' }
    await assert.rejects(eating, /item use cancelled/)
    assert.equal(transport.state.itemUses, undefined)
    await assert.rejects(bot.consume(), /bucket/)
  })

  it('waitForTicks waits n*50 ms', async () => {
    ;({ bot } = await lookBot())
    const t0 = Date.now()
    await bot.waitForTicks(2)
    assert.ok(Date.now() - t0 >= 90)
    await bot.waitForTicks(0) // no-op, must not hang
  })
})

describe('bridge consume/sleep (idkcraft-neuc.9)', () => {
  let bot
  afterEach(async () => { if (bot) await bot.stop(); bot = null })

  it('the REAL eatReflex eats bread when food < 18', async () => {
    let transport
    ;({ transport, bot } = await lookBot({
      food: 10,
      inventory: [{ slot: 36, name: 'bread', count: 2 }],
      eatDelayMs: 80,
    }))
    const ctx = {}
    assert.equal(eatReflex(bot, ctx, {}), true)
    assert.equal(ctx.eatInFlight, true)
    for (let i = 0; i < 40 && ctx.eatInFlight; i++) await tick(25)
    assert.equal(ctx.eatInFlight, false)
    assert.equal(transport.state.inventory[0].count, 1) // one bread consumed
    assert.deepEqual(transport.state.itemUses, [{ hand: 'main', expectedItem: 'bread' }])
  })

  it('consume rejects with mineflayer\'s message at full food', async () => {
    ;({ bot } = await lookBot({ food: 20, inventory: [{ slot: 36, name: 'bread', count: 1 }] }))
    await assert.rejects(() => bot.consume(), /Food is full/)
  })

  it('consume rejects visibly when nothing is eaten in the window', async () => {
    ;({ bot } = await lookBot({ food: 10, inventory: [{ slot: 36, name: 'bread', count: 1 }] }))
    await assert.rejects(() => bot.consume(), /not consumed/)
  })

  it('a hand swap mid-use is not a meal (prod bot2: 100 phantom eats at food=17)', async () => {
    let transport
    ;({ transport, bot } = await lookBot({
      food: 17,
      inventory: [{ slot: 36, name: 'bread', count: 3 }, { slot: 37, name: 'stone_sword', count: 1 }],
    }))
    const p = bot.consume()
    await tick(120)
    transport.state.selected = 1 // another step equips the sword; no bread was eaten
    await assert.rejects(() => p, /not consumed/)
    assert.equal(transport.state.inventory[0].count, 3)
  })

  it('another step\'s hand equip waits for the meal instead of cancelling it', async () => {
    let transport
    ;({ transport, bot } = await lookBot({
      food: 17,
      inventory: [{ slot: 36, name: 'bread', count: 3 }, { slot: 37, name: 'stone_pickaxe', count: 1 }],
      eatDelayMs: 300,
    }))
    const ctx = {}
    assert.equal(eatReflex(bot, ctx, {}), true)
    await tick(60)
    const pick = bot.inventory.items().find((i) => i.name === 'stone_pickaxe')
    const eq = bot.equip(pick, 'hand') // a dig step re-arms its tool mid-bite
    for (let i = 0; i < 80 && ctx.eatInFlight; i++) await tick(25)
    await eq
    assert.equal(transport.state.inventory.find((i) => i.name === 'bread').count, 2) // the bite landed
    assert.equal(bot.heldItem && bot.heldItem.name, 'stone_pickaxe') // then the tool
  })

  it('a deferred hand equip is dropped when the step changed during the meal', async () => {
    ;({ bot } = await lookBot({
      food: 17,
      inventory: [{ slot: 36, name: 'bread', count: 3 }, { slot: 37, name: 'stone_pickaxe', count: 1 }],
      eatDelayMs: 300,
    }))
    const ctx = { step: 'gather', body: { owner: 'work' } }
    assert.equal(eatReflex(bot, ctx, {}), true)
    await tick(60)
    const eq = bot.equip(bot.inventory.items().find((i) => i.name === 'stone_pickaxe'), 'hand')
    ctx.step = 'castle' // the step moved on mid-bite
    for (let i = 0; i < 80 && ctx.eatInFlight; i++) await tick(25)
    await eq
    await tick(60)
    assert.notEqual(bot.heldItem && bot.heldItem.name, 'stone_pickaxe')
  })

  it('overlapping interactions share one pause/resume pair (refcounted)', async () => {
    let transport
    ;({ transport, bot } = await lookBot())
    bot.pathfinder.setGoal(new goals.GoalNear(10, 64, 10, 1))
    await tick()
    bot.attack({ id: 5 }) // fire-and-forget, overlaps the awaited lookAt
    await bot.lookAt(new Vec3(5, 65, 5))
    await tick(60)
    assert.deepEqual(transport.state.baritonePauses, ['#pause', '#resume'])
    assert.deepEqual(transport.state.attacks, [5])
  })

  it('sleep clicks the bed, wake flips back on the mod notification', async () => {
    let transport
    ;({ transport, bot } = await lookBot({ blocks: { '3,64,3': 'red_bed' } }))
    const bed = { name: 'red_bed', position: new Vec3(3, 64, 3) }
    await assert.rejects(() => bot.wake(), /already awake/)
    await bot.sleep(bed)
    assert.equal(bot.isSleeping, true)
    assert.deepEqual(transport.state.sleepCalls, [{ x: 3, y: 64, z: 3 }])
    await assert.rejects(() => bot.sleep(bed), /already sleeping/)
    let wakes = 0
    bot.on('wake', () => { wakes++ })
    await bot.wake()
    transport.inject('wake', {})
    assert.equal(bot.isSleeping, false)
    assert.equal(wakes, 1)
    await assert.rejects(() => bot.sleep({ name: 'stone', position: new Vec3(0, 64, 0) }), /not a bed/)
  })

  it('sleep aims the crosshair at the bed centre before the click (erig round 3)', async () => {
    let transport
    ;({ transport, bot } = await lookBot({ blocks: { '3,64,5': 'red_bed' } }))
    const bed = { name: 'red_bed', position: new Vec3(3, 64, 5) }
    await bot.sleep(bed)
    const aims = transport.state.lookLog.filter((l) => l.method === 'look.at')
    assert.equal(aims.length, 1, 'one aim, then the click')
    assert.deepEqual([aims[0].x, aims[0].y, aims[0].z], [3.5, 64.5, 5.5])
    assert.equal(transport.state.sleepCalls.length, 1)
    assert.deepEqual(transport.state.sleepCalls, [{ x: 3, y: 64, z: 5 }])
  })

  it('a sleep→wake flicker still counts the fired click (edge latch, erig round 3)', async () => {
    let transport
    // refuseSleep: the poll never reads asleep — only the push edges speak.
    ;({ transport, bot } = await lookBot({ blocks: { '3,64,3': 'red_bed' }, refuseSleep: true }))
    const bed = { name: 'red_bed', position: new Vec3(3, 64, 3) }
    const p = bot.sleep(bed)
    await tick(100) // inside the 3 s wait
    transport.inject('sleep', {})
    transport.inject('wake', {})
    await p // resolves: the edge fired, even though the poll reads awake
    assert.equal(bot.isSleeping, false)
  })

  it('a client-rejected click names the verdict (erig round 3)', async () => {
    let transport
    ;({ transport, bot } = await lookBot({ blocks: { '3,64,3': 'red_bed' }, refuseSleep: true }))
    const bed = { name: 'red_bed', position: new Vec3(3, 64, 3) }
    await assert.rejects(() => bot.sleep(bed), /bot is not sleeping \(click rejected\)/)
  })
})

describe('eat hand ownership: the meal\'s own hotbar select (v1 mineflayer equip)', () => {
  it('mineflayer-style equip selects the food slot immediately; a foreign select still waits', async () => {
    const selects = []
    const bot = {
      food: 17,
      heldItem: { name: 'stone_pickaxe', count: 1 },
      inventory: { items: () => [{ name: 'bread', count: 3, slot: 37 }] },
      setQuickBarSlot(n) { selects.push(n) },
      async equip(item, dest) { this.setQuickBarSlot(1); this.heldItem = item }, // mineflayer equip selects internally
      async consume() { await new Promise((r) => setTimeout(r, 150)) },
    }
    const ctx = {}
    assert.equal(eatReflex(bot, ctx, {}), true)
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(selects, [1], 'the food select ran during the meal, not deferred')
    bot.setQuickBarSlot(5) // another step mid-bite
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(selects, [1], 'a foreign select waits for the meal')
    for (let i = 0; i < 40 && ctx.eatInFlight; i++) await new Promise((r) => setTimeout(r, 25))
    await new Promise((r) => setTimeout(r, 120))
    assert.deepEqual(selects, [1, 5])
  })
})
