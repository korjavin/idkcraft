// idkcraft-neuc.7: dig/place parity over the bridge (FakeTransport = the mod).
'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')

const { BaritoneBot } = require('../src/bridge/index')
const { FakeTransport } = require('../src/bridge/transport')
const { trackPlaced, installPlaceTiming } = require('../src/behaviours/util') // REAL wrappers, unchanged

const REGISTRY = require('minecraft-data')('26.1.2')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

describe('bridge dig/place (idkcraft-neuc.7)', () => {
  let transport
  let bot
  beforeEach(async () => {
    transport = new FakeTransport({
      pos: { x: 4.5, y: 64, z: 5.5, yaw: 0, pitch: 0, onGround: true },
      blocks: { '5,64,5': 'dirt', '5,63,5': 'bedrock', '6,64,5': 'stone' },
      inventory: [{ slot: 36, name: 'cobblestone', count: 3 }],
    })
    bot = new BaritoneBot(transport, { Vec3, registry: REGISTRY, username: 'IdkBody' })
    await bot.start({ pollMs: 0 })
  })
  afterEach(async () => { await bot.stop() })

  it('dig: dig.start -> progress -> done; targetDigBlock set mid-dig, cleared after; diggingCompleted', async () => {
    const b = bot.blockAt(new Vec3(5, 64, 5))
    const seen = []
    bot.on('diggingCompleted', (nb) => seen.push(nb && nb.name))
    const p = bot.dig(b)
    assert.equal(bot.targetDigBlock, b) // stuck.js reads it while the dig runs
    await p
    assert.equal(bot.targetDigBlock, null)
    assert.deepEqual(seen, ['air'])
    assert.equal(bot.blockAt(new Vec3(5, 64, 5)).name, 'air') // re-read right after resolves air
    assert.deepEqual(transport.state.digLog, [{ x: 5, y: 64, z: 5, face: 'up', look: true, id: 1 }])
  })

  it('dig: face vector and forceLook ignore cross the wire', async () => {
    await bot.dig(bot.blockAt(new Vec3(5, 64, 5)), 'ignore', new Vec3(-1, 0, 0))
    assert.deepEqual(transport.state.digLog, [{ x: 5, y: 64, z: 5, face: 'west', look: false, id: 1 }])
  })

  it('dig: a mod dig.abort rejects Digging aborted (reason), emits diggingAborted, clears the target', async () => {
    transport.state.digScript = 'abort'
    const b = bot.blockAt(new Vec3(5, 64, 5))
    const aborted = []
    bot.on('diggingAborted', (blk) => aborted.push(blk))
    await assert.rejects(bot.dig(b), /^Error: Digging aborted \(moved\)$/)
    assert.deepEqual(aborted, [b])
    assert.equal(bot.targetDigBlock, null)
    assert.equal(bot.blockAt(new Vec3(5, 64, 5)).name, 'dirt')
  })

  it('stopDigging mid-dig rejects Digging aborted and sends dig.abort; a no-op when idle', async () => {
    bot.stopDigging() // idle: mineflayer's noop
    assert.equal(transport.state.digAborts | 0, 0)
    transport.state.digScript = 'hang'
    const p = bot.dig(bot.blockAt(new Vec3(5, 64, 5)))
    await sleep(5)
    bot.stopDigging()
    await assert.rejects(p, /^Error: Digging aborted$/)
    assert.equal(transport.state.digAborts, 1)
    assert.equal(bot.targetDigBlock, null)
  })

  it('a stale same-cell dig.abort (older id) never rejects the re-dig', async () => {
    transport.state.digScript = 'hang'
    const first = bot.dig(bot.blockAt(new Vec3(5, 64, 5)))
    await sleep(5)
    bot.stopDigging()
    await assert.rejects(first, /Digging aborted/)
    const second = bot.dig(bot.blockAt(new Vec3(5, 64, 5)))
    await sleep(5)
    transport.inject('dig.abort', { x: 5, y: 64, z: 5, id: 1, reason: 'cancelled' }) // the first dig's late echo
    assert.equal(bot.targetDigBlock && bot.targetDigBlock.name, 'dirt')
    transport.inject('dig.done', { x: 5, y: 64, z: 5, id: 2, broke: true, stateId: 0 })
    await second
  })

  it('neuc.67: dig.done ticks/clientMs + wall land in _lastDig; dig slow logs past 1.3x expect only', async () => {
    const logs = []
    const orig = console.log
    console.log = (...a) => { logs.push(a.join(' ')); }
    try {
      transport.state.digScript = 'hang'
      const b = bot.blockAt(new Vec3(5, 64, 5))
      const p = bot.dig(b)
      await sleep(5)
      bot._dig.expect = 1 // force wall > 1.3 x expect
      transport.inject('dig.done', { x: 5, y: 64, z: 5, id: bot._dig.id, broke: true, stateId: 0, ticks: 15, clientMs: 760 })
      await p
      assert.equal(bot._lastDig.ticks, 15)
      assert.equal(bot._lastDig.clientMs, 760)
      assert.ok(bot._lastDig.wallMs >= 0) // real wall clock; a timer can fire early/late on a loaded runner, so no tighter bound
      assert.match(logs.find((l) => l.startsWith('dig slow')) || '', /^dig slow dirt expect=1 ticks=15 client=760 wall=\d+ rpc=\d+$/)
      logs.length = 0
      const q = bot.dig(bot.blockAt(new Vec3(6, 64, 5)))
      await sleep(1)
      transport.inject('dig.done', { x: 6, y: 64, z: 5, id: bot._dig.id, broke: true, stateId: 0, ticks: 150, clientMs: 7500 })
      await q
      assert.equal(logs.some((l) => l.startsWith('dig slow')), false) // stone by hand: wall << expect
    } finally { console.log = orig }
  })

  it('overlapping digs across the #pause round-trip both settle', async () => {
    transport.state.digScript = 'hang'
    bot._pathing = true
    const a = bot.dig(bot.blockAt(new Vec3(5, 64, 5)))
    const b = bot.dig(bot.blockAt(new Vec3(6, 64, 5)))
    await assert.rejects(Promise.race([a, b]), /Digging aborted/)
    bot.stopDigging()
    const r = await Promise.allSettled([a, b])
    assert.deepEqual(r.map((x) => x.status), ['rejected', 'rejected'])
  })

  it('a best tool in the main pack (not hotbar) is equipped before the dig (prod bot2 hit stone with bread)', async () => {
    // no tool name is hardcoded: the fastest harvest tool in the pack wins
    transport.state.inventory.push({ slot: 12, name: 'wooden_pickaxe', count: 1 }, { slot: 20, name: 'diamond_pickaxe', count: 1 })
    await bot.refresh()
    const equipped = []
    const orig = bot.equip
    bot.equip = async (item, dest) => { equipped.push([item.name, dest]) }
    try { await bot.dig(bot.blockAt(new Vec3(6, 64, 5))) } finally { bot.equip = orig }
    assert.deepEqual(equipped, [['diamond_pickaxe', 'hand']])
  })

  it('the mod tool pick (selection-only) lands in quickBarSlot/heldItem', async () => {
    transport.state.inventory.push({ slot: 37, name: 'wooden_shovel', count: 1 })
    await bot.refresh()
    transport.state.digSelect = 1
    await bot.dig(bot.blockAt(new Vec3(5, 64, 5)))
    assert.equal(bot.quickBarSlot, 1)
    assert.equal(bot.heldItem.name, 'wooden_shovel')
  })

  it('rechecks a guarded dig after equipping in the adapter', async () => {
    transport.state.inventory.push({ slot: 12, name: 'diamond_pickaxe', count: 1 })
    await bot.refresh()
    const block = bot.blockAt(new Vec3(6, 64, 5))
    const pending = Promise.withResolvers()
    bot.equip = () => pending.promise
    const dig = bot.dig(block, undefined, undefined, () => bot.blockAt(block.position).name === block.name)
    transport.inject('block.update', { x: 6, y: 64, z: 5, stateId: REGISTRY.blocksByName.andesite.defaultState })
    pending.resolve()
    await assert.rejects(dig, { code: 'STALE_INTERACTION' })
    assert.deepEqual(transport.state.digLog || [], [])
    assert.equal(bot.targetDigBlock, null)
  })

  it('sends an exact guarded dig once after equip only when the one-use claim succeeds', async () => {
    bot.supportsGuardedDig = true
    const b = bot.blockAt(new Vec3(6, 64, 5))
    const calls = []
    const call = transport.call.bind(transport)
    transport.call = async (method, params) => {
      if (method !== 'dig.guarded') return call(method, params)
      calls.push(params)
      setImmediate(() => transport.inject('dig.done', { ...params, broke: true, stateId: 0 }))
      return { ok: true }
    }
    const events = []
    const guard = { expectedStateId: b.stateId, dimension: 'overworld', consume: () => { events.push('consume'); return false } }
    const check = () => { events.push('check'); return true }
    await assert.rejects(bot.dig(b, undefined, undefined, check, guard), { code: 'STALE_INTERACTION' })
    assert.deepEqual(calls, [])
    assert.equal(bot.targetDigBlock, null)
    guard.consume = () => { events.push('consume'); return true }
    await bot.dig(b, undefined, undefined, check, guard)
    assert.deepEqual(events, ['check', 'consume', 'check', 'consume'])
    assert.deepEqual(calls, [{ x: 6, y: 64, z: 5, face: 'up', look: true, id: 2, dimension: 'overworld', expectedStateId: b.stateId }])
    assert.deepEqual(transport.state.digLog || [], [])
  })

  it('refuses old bodies, changed dimensions and exact block states without spending a claim', async () => {
    const b = bot.blockAt(new Vec3(5, 64, 5))
    let claims = 0
    const guard = { expectedStateId: b.stateId, dimension: bot.game.dimension, consume: () => { claims++; return true } }
    const send = () => bot.dig(b, undefined, undefined, () => true, guard)
    await assert.rejects(send(), /guarded dig unavailable/)
    bot.supportsGuardedDig = true
    bot.game.dimension = 'the_nether'
    await assert.rejects(send(), { code: 'STALE_INTERACTION' })
    bot.game.dimension = 'overworld'
    transport.state.inventory.push({ slot: 12, name: 'diamond_shovel', count: 1 })
    await bot.refresh()
    const equipped = Promise.withResolvers()
    bot.equip = () => equipped.promise
    const pending = send()
    transport.inject('block.update', { x: 5, y: 64, z: 5, stateId: REGISTRY.blocksByName.grass_block.defaultState })
    equipped.resolve()
    await assert.rejects(pending, { code: 'STALE_INTERACTION' })
    assert.equal(claims, 0)
    assert.deepEqual(transport.state.digLog || [], [])
  })

  it('leaves an active ordinary dig running when a guarded request races it', async () => {
    transport.state.digScript = 'hang'
    bot.supportsGuardedDig = true
    const active = bot.blockAt(new Vec3(6, 64, 5))
    const pending = bot.dig(active)
    const other = bot.blockAt(new Vec3(5, 64, 5))
    const guard = { expectedStateId: other.stateId, dimension: bot.game.dimension, consume: () => assert.fail('spent a claim while busy') }
    await assert.rejects(bot.dig(other, undefined, undefined, () => true, guard), /guarded dig busy/)
    assert.equal(bot.targetDigBlock, active)
    assert.equal(transport.state.digAborts | 0, 0)
    bot.stopDigging()
    await assert.rejects(pending, /Digging aborted/)
  })

  it('Baritone pauses across a dig while pathing and resumes after', async () => {
    bot._pathing = true
    await bot.dig(bot.blockAt(new Vec3(5, 64, 5)))
    assert.deepEqual(transport.state.baritonePauses, ['#pause', '#resume'])
  })

  it('dig refuses like mineflayer: null block, Infinity dig time', async () => {
    await assert.rejects(bot.dig(null), /dig was called with an undefined or null block/)
    await assert.rejects(bot.dig(bot.blockAt(new Vec3(5, 63, 5))), /dig time for bedrock is Infinity/)
  })

  it('keeps upper side clicks on the selected face', async () => {
    await bot.dig(bot.blockAt(new Vec3(6, 64, 5)))
    const ref = bot.blockAt(new Vec3(5, 64, 5))
    const sideCursor = { x: 1, y: 0.875, z: 0.125 }
    await assert.rejects(bot.placeBlock(ref, new Vec3(-1, 0, 0), { sideCursor }), /invalid side-face/)
    await bot.placeBlock(ref, new Vec3(1, 0, 0), { sideCursor })
    assert.deepEqual(transport.state.placeLog[0].cursor, sideCursor)
  })

  it('allows paired eighth points only on the top face', async () => {
    const ref = bot.blockAt(new Vec3(5, 64, 5))
    const topCursor = { x: 0.125, y: 1, z: 0.875 }
    await assert.rejects(bot.placeBlock(ref, new Vec3(1, 0, 0), { topCursor }), /invalid top-face/)
    await bot.placeBlock(ref, new Vec3(0, 1, 0), { topCursor })
    assert.deepEqual(transport.state.placeLog[0].cursor, topCursor)
  })

  it('placeBlock resolves on the target block.update, emits blockPlaced, places at ref+face', async () => {
    const ref = bot.blockAt(new Vec3(5, 64, 5))
    const placed = []
    bot.on('blockPlaced', (o, n) => placed.push([o.name, n.name]))
    await bot.placeBlock(ref, new Vec3(0, 1, 0))
    assert.equal(bot.blockAt(new Vec3(5, 65, 5)).name, 'cobblestone')
    assert.deepEqual(placed, [['air', 'cobblestone']])
    const call = transport.state.placeLog[0]
    assert.deepEqual([call.x, call.y, call.z, call.face], [5, 65, 5, 'up'])
    assert.deepEqual(call.cursor, { x: 0.5, y: 1, z: 0.5 }) // mineflayer's face-centre look point
    assert.equal(bot.heldItem.count, 2)
  })

  it('_placeBlockWithOptions (neuc.24 castle stairs): forceLook ignore keeps the looked yaw, half bottom lowers a side cursor, held sneak rides the click', async () => {
    const castle = require('../src/behaviours/castle')
    const ref = bot.blockAt(new Vec3(6, 64, 5)) // stone; its north face -> (6,64,4)
    await bot.look(Math.PI / 2, 0) // stair plan face: whatever the caller looked along
    bot.setControlState('sneak', true)
    await bot._placeBlockWithOptions(ref, new Vec3(0, 0, -1), { forceLook: 'ignore', half: 'bottom', swingArm: 'right' })
    bot.setControlState('sneak', false)
    const call = transport.state.placeLog[0]
    assert.deepEqual([call.x, call.y, call.z, call.face], [6, 64, 4, 'north'])
    assert.equal(call.yaw, Math.PI / 2) // not re-aimed at the face centre: the stair faces the plan
    assert.equal(call.pitch, 0)
    assert.deepEqual(call.cursor, { x: 0.5, y: 0.25, z: 0 })
    assert.equal(call.sneak, true)
    assert.equal(bot.blockAt(new Vec3(6, 64, 4)).name, 'cobblestone')
    // the castle stair site places through it on v2 (no placeBlock fallback re-aim)
    await castle.placeFaced(bot, { ref: bot.blockAt(new Vec3(6, 64, 5)), face: new Vec3(0, 1, 0) }, { x: 6, y: 65, z: 5 })
    const faced = transport.state.placeLog[1]
    // placeFaced's lookAt aims at the cell centre (6.5,65.5,5.5) from the eye at y 65.62;
    // a placeBlock re-aim would send the top-face centre pitch atan2(0.38, 2) instead
    assert.equal(faced.yaw, Math.atan2(-2, -0))
    assert.ok(Math.abs(faced.pitch - Math.atan2(65.5 - 65.62, 2)) < 1e-9, `pitch ${faced.pitch}`)
    assert.equal(faced.sneak, false)
    // plain placeBlock still aims at the face centre
    await bot.placeBlock(bot.blockAt(new Vec3(5, 64, 5)), new Vec3(0, 1, 0))
    assert.deepEqual(transport.state.placeLog[2].cursor, { x: 0.5, y: 1, z: 0.5 })
  })

  it('placeBlock refusals reject with mineflayer strings', async () => {
    const ref = bot.blockAt(new Vec3(5, 64, 5))
    transport.state.refusePlace = true
    await assert.rejects(bot.placeBlock(ref, new Vec3(0, 1, 0)),
      { message: 'Server refused to place cobblestone at (5, 65, 5): the block is still air', code: 'PLACE_UNCONFIRMED' })
    transport.state.refusePlace = false
    transport.state.placeSilent = true
    await assert.rejects(bot.placeBlock(ref, new Vec3(0, 1, 0)), { message: 'Server did not answer the placement at (5, 65, 5): timeout', code: 'PLACE_UNCONFIRMED' })
    transport.state.inventory = []
    await bot.refresh()
    await assert.rejects(bot.placeBlock(ref, new Vec3(0, 1, 0)), /^Error: must be holding an item to place$/)
  })

  it('re-reads water after pending selection and never dispatches a wet torch', async () => {
    const ref = bot.blockAt(new Vec3(5, 64, 5))
    bot.heldItem = { name: 'torch' }
    // PROTOCOL.md block.update carries the state id of the changed cell.
    bot._selectPending = Promise.resolve().then(() => transport.inject('block.update', {
      ...ref.position, y: ref.position.y + 1, stateId: REGISTRY.blocksByName.water.defaultState,
    }))
    await assert.rejects(bot.placeBlock(ref, new Vec3(0, 1, 0)), { code: 'PLACE_DEFERRED' })
    assert.equal(transport.state.placeLog?.length || 0, 0)
  })

  it('bounds incorrect non-torch replacements, skips cancelled calls and permits another target', async () => {
    const ref = bot.blockAt(new Vec3(5, 64, 5))
    const up = new Vec3(0, 1, 0)
    await assert.rejects(bot.placeBlock(ref, up, { canPlace: () => false }), { code: 'STALE_INTERACTION' })
    // FakeTransport answers place.once with block.update per PROTOCOL.md.
    const target = ref.position.plus(up)
    transport.state.blocks[transport.key(target.x, target.y, target.z)] = 'water'
    for (let i = 0; i < 3; i++) {
      await assert.rejects(bot.placeBlock(ref, up), { code: 'PLACE_UNCONFIRMED' })
    }
    await assert.rejects(bot.placeBlock(ref, up), { code: 'PLACE_DEFERRED' })
    assert.equal(transport.state.placeLog.length, 3)
    await bot.placeBlock(bot.blockAt(new Vec3(6, 64, 5)), up)
    assert.equal(transport.state.placeLog.length, 4)
  })

  it('retains a cell budget across material changes and clears it after stable placement', t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const retry = require('../src/bridge/placement-retry')
    const p = bot.entity.position.floored()
    const dimension = bot.game.dimension
    for (const material of ['cobblestone', 'spruce_planks', 'dirt']) {
      retry.landed(bot, p, material)
      t.mock.timers.tick(5000)
      retry.observe(bot, p, 'air')
    }
    assert.ok(retry.deferred(bot, p, 'oak_planks', 'water'))
    bot.game.dimension = 'another'
    assert.equal(retry.deferred(bot, p, 'oak_planks', 'water'), false)
    bot.game.dimension = dimension
    t.mock.timers.tick(31000)
    assert.equal(retry.deferred(bot, p, 'oak_planks', 'air'), false)
    retry.failed(bot, p)
    t.mock.timers.tick(31000)
    assert.ok(retry.deferred(bot, p, 'oak_planks', 'air'))
    t.mock.timers.tick(30000)
    retry.landed(bot, p, 'oak_planks')
    t.mock.timers.tick(31000)
    retry.observe(bot, p, 'oak_planks')
    retry.failed(bot, p)
    assert.equal(retry.deferred(bot, p, 'oak_planks', 'air'), false)
  })

  it('REAL util.js trackPlaced + installPlaceTiming wrap the adapter placeBlock before spawn; a dig un-owns the cell', async () => {
    const ctx = {}
    trackPlaced(bot, ctx)
    installPlaceTiming(bot)
    assert.equal(bot._placedTrackInstalled, true) // installed now, not deferred to spawn
    assert.equal(bot._placeTimingInstalled, true)
    await bot.placeBlock(bot.blockAt(new Vec3(5, 64, 5)), new Vec3(0, 1, 0))
    assert.ok(ctx.placedByBot.has('5,65,5'))
    assert.equal(ctx.placedNames.get('5,65,5'), 'cobblestone')
    await bot.dig(bot.blockAt(new Vec3(5, 65, 5)))
    assert.equal(ctx.placedByBot.has('5,65,5'), false) // blockUpdate on dig.done
  })
})
