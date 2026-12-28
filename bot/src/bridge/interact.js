// idkcraft-neuc.7: dig/place for the Baritone body.
//
// mineflayer signatures over the bridge wire (baritone/bridge/PROTOCOL.md,
// dig/place section): bot.dig / stopDigging / targetDigBlock /
// diggingCompleted / diggingAborted over dig.start + the mod's
// dig.progress/done/abort notifications, bot.placeBlock over place.once +
// the server's block.update for the target (mineflayer place_block.js
// waits on the same update). No artificial delays: the real client's
// break progress sets the pace.
//
// Defined from the adapter constructor, i.e. before 'spawn' — util.js
// trackPlaced/installPlaceTiming wrap bot.placeBlock at first spawn.
// _placeBlockWithOptions (neuc.24, castle stairs / faced blocks / beds):
// mineflayer's forceLook 'ignore' + half, and a held sneak control state
// rides the click like mineflayer's server-side sneak.
//
// This file requires nothing outside bot/src/bridge/ (epic section 2).
'use strict'

const chunks = require('./chunks')
const retry = require('./placement-retry')
const { withBaritonePaused, yawPitchFor, faceName } = require('./look')

const DIG_GUARD_MS = 35000 // mod aborts at 30 s; a lost notification must not hang the dig
const PLACE_WAIT_MS = 1000 // server block.update for the target after place.once

function failLog(what, e) { console.log(`bridge ${what} failed: ${(e && e.message) || e}`) }

function cell(p) { return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) } }
function same(a, b) { return !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z }
function fmt(p) { return `(${p.x}, ${p.y}, ${p.z})` } // mineflayer Vec3.toString shape

function eyeOf(bot) {
  const p = bot.entity.position
  const h = typeof bot.entity.eyeHeight === 'number' ? bot.entity.eyeHeight : 1.62
  return { x: p.x, y: p.y + h, z: p.z }
}

// mineflayer bot.digTime, held item only (helmet aqua affinity skipped).
function digTimeOf(bot, block) {
  if (!block || typeof block.digTime !== 'function') return 0
  const held = bot.heldItem
  let eyeBlock = null
  try { eyeBlock = bot.blockAt(bot.entity.position.offset(0, 1.62, 0)) } catch (_) { eyeBlock = null }
  return block.digTime(
    held ? held.type : null,
    !!(bot.game && bot.game.gameMode === 'creative'),
    !!eyeBlock && (eyeBlock.name === 'water' || eyeBlock.name === 'flowing_water'),
    !bot.entity.onGround,
    (held && held.enchants) || [],
    bot.entity.effects,
  )
}

function installInteract(bot) {
  bot.targetDigBlock = null
  bot._dig = null

  // Settle the dig in flight exactly once (done / abort / guard / stop).
  const settle = (d, err, newBlock) => {
    if (bot._dig !== d) return false
    bot._dig = null
    clearTimeout(d.guard)
    bot.targetDigBlock = null
    if (err) {
      bot.emit('diggingAborted', d.block)
      d.reject(err)
    } else {
      bot.emit('diggingCompleted', newBlock)
      d.resolve()
    }
    return true
  }
  bot._settleDig = settle

  // mineflayer dig(block, forceLook, digFace): resolves when the block is
  // gone (the mod's dig.done = the client saw air), rejects 'Digging
  // aborted' on stopDigging and on the mod's dig.abort (reason appended).
  // h0lo.38: opts.noSilk = keep the plain pick the caller equipped (cobble, not stone).
  bot.dig = async (block, forceLook, digFace, canDig, guard, opts) => {
    const noSilk = !!(opts && opts.noSilk)
    if (guard !== undefined && (!guard || bot.supportsGuardedDig !== true ||
        !Number.isSafeInteger(guard.expectedStateId) || guard.expectedStateId < 0 ||
        typeof guard.dimension !== 'string' || !guard.dimension || typeof guard.consume !== 'function' ||
        typeof canDig !== 'function')) throw new Error('guarded dig unavailable or invalid')
    if (block === null || block === undefined) throw new Error('dig was called with an undefined or null block')
    if (digTimeOf(bot, block) === Infinity) throw new Error(`dig time for ${block.name ?? block} is Infinity`)
    if (!block.position) throw new Error('dig: block has no position')
    if (!guard && bot.targetDigBlock) bot.stopDigging()
    // The mod's tool pick sees the hotbar only: a best tool in the main pack
    // (slot < 36) is equipped first, else stone is hit with whatever is held.
    if (!noSilk) try {
      const tool = bot.pathfinder && typeof bot.pathfinder.bestHarvestTool === 'function' && bot.pathfinder.bestHarvestTool(block)
      if (tool && typeof tool.slot === 'number' && (tool.slot < 36 || tool.slot > 44) && typeof bot.equip === 'function') await bot.equip(tool, 'hand')
    } catch (_) { /* best-effort: the dig still runs with the hotbar pick */ }
    const pos = cell(block.position)
    const vec = digFace && typeof digFace === 'object' && (digFace.x || digFace.y || digFace.z) ? digFace : null
    const face = vec ? faceName(vec) : 'up' // mineflayer 'auto' digs the top face
    const look = forceLook !== 'ignore'
    if (look) {
      const point = { x: pos.x + 0.5 + (vec ? vec.x * 0.5 : 0), y: pos.y + 0.5 + (vec ? vec.y * 0.5 : 0), z: pos.z + 0.5 + (vec ? vec.z * 0.5 : 0) }
      const { yaw, pitch } = yawPitchFor(eyeOf(bot), point)
      bot.entity.yaw = yaw // the mod aims from the real eye; mirror it locally
      bot.entity.pitch = pitch
    }
    await withBaritonePaused(bot, () => new Promise((resolve, reject) => {
      if (canDig && !canDig()) throw Object.assign(new Error('dig superseded'), { code: 'STALE_INTERACTION' })
      if (guard && (guard.dimension !== bot.game.dimension || bot.blockAt(block.position)?.stateId !== guard.expectedStateId)) {
        throw Object.assign(new Error('guarded dig target changed'), { code: 'STALE_INTERACTION' })
      }
      if (guard && bot._dig) throw Object.assign(new Error('guarded dig busy'), { code: 'STALE_INTERACTION' })
      // A dig that slipped in during the #pause round-trip is superseded
      // here (its own pre-await stopDigging saw no target yet).
      if (bot._dig && settle(bot._dig, new Error('Digging aborted'))) {
        bot.transport.call('dig.abort', {}).catch((e) => failLog('dig.abort', e))
      }
      const d = { id: (bot._digSeq = (bot._digSeq | 0) + 1), pos, block, resolve, reject, guard: null, t0: Date.now(), expect: digTimeOf(bot, block) }
      const params = { ...pos, face, look, id: d.id }
      if (noSilk) params.noSilk = true
      if (guard) {
        params.expectedStateId = guard.expectedStateId
        params.dimension = guard.dimension
        if (guard.consume() !== true) throw Object.assign(new Error('guarded dig refused'), { code: 'STALE_INTERACTION' })
      }
      bot._dig = d
      bot.targetDigBlock = block // stuck.js / deep.js read this mid-dig
      d.guard = setTimeout(() => {
        if (settle(d, new Error('Digging aborted (timeout)'))) {
          bot.transport.call('dig.abort', {}).catch((e) => failLog('dig.abort', e))
        }
      }, DIG_GUARD_MS)
      if (typeof d.guard.unref === 'function') d.guard.unref()
      bot.transport.call(guard ? 'dig.guarded' : 'dig.start', params).then((r) => {
        d.rpcMs = Date.now() - d.t0 // neuc.67: the start leg of wall (the mod creates the dig before it replies)
        // The mod's tool pick is selection-only: no inventory.update carries it.
        if (r && typeof r.selected === 'number' && r.selected !== bot.quickBarSlot) {
          bot.quickBarSlot = r.selected
          bot.heldItem = (bot.inventory && bot.inventory.slots && bot.inventory.slots[36 + r.selected]) || null
          d.expect = digTimeOf(bot, block) // the dig runs on the mod's tool, not the pre-switch hand
        }
      }, (e) => settle(d, e instanceof Error ? e : new Error(String(e))))
    }))
  }

  bot.stopDigging = () => {
    const d = bot._dig
    if (!d) return
    if (settle(d, new Error('Digging aborted'))) {
      bot.transport.call('dig.abort', {}).catch((e) => failLog('dig.abort', e))
    }
  }

  // mineflayer swingArm: cosmetic; the mod swings on every dig/place itself.
  bot.swingArm = () => {}

  // mineflayer _placeBlockWithOptions(referenceBlock, faceVector, options):
  // look at the face point (half 'top'/'bottom' moves a side face's cursor
  // ±0.25 like _genericPlace), or with forceLook 'ignore' keep the current
  // look — the stair/faced-block callers looked first, and the mod gets
  // bot.entity's yaw/pitch so a sub-degree look.set skip cannot leave a
  // stale rotation. Click, then settle on the server's block.update for
  // the target — the requested block places; an unchanged answer (or none within
  // 1 s) rejects with mineflayer's strings.
  bot._placeBlockWithOptions = async (referenceBlock, faceVector, options = {}) => {
    if (!referenceBlock || !referenceBlock.position || !faceVector) throw new Error('placeBlock: want (referenceBlock, faceVector)')
    if (!bot.heldItem) throw new Error('must be holding an item to place')
    const rp = cell(referenceBlock.position)
    const dest = { x: rp.x + faceVector.x, y: rp.y + faceVector.y, z: rp.z + faceVector.z }
    const cursor = { x: 0.5 + faceVector.x * 0.5, y: 0.5 + faceVector.y * 0.5, z: 0.5 + faceVector.z * 0.5 }
    if (options.topCursor) {
      const { x, y, z } = options.topCursor
      const inset = Math.min(x, 1 - x)
      if (faceVector.y !== 1 || y !== 1 || ![0.125, 0.25].includes(inset) || ![inset, 1 - inset].includes(x) || ![inset, 1 - inset].includes(z)) throw new Error('invalid top-face cursor')
      cursor.x = x
      cursor.z = z
    }
    if (options.sideCursor) {
      const { x, y, z } = options.sideCursor
      if (faceVector.y !== 0 || y !== 0.875 || (faceVector.x ? x !== cursor.x : z !== cursor.z) ||
          ![0.125, 0.875].includes(faceVector.x ? z : x)) throw new Error('invalid side-face cursor')
      Object.assign(cursor, { x, y, z })
    }
    if (cursor.y === 0.5 && options.half === 'top') cursor.y += 0.25
    else if (cursor.y === 0.5 && options.half === 'bottom') cursor.y -= 0.25
    const { yaw, pitch } = options.forceLook === 'ignore'
      ? { yaw: bot.entity.yaw || 0, pitch: bot.entity.pitch || 0 }
      : yawPitchFor(eyeOf(bot), { x: rp.x + cursor.x, y: rp.y + cursor.y, z: rp.z + cursor.z })
    const sneak = !!(bot.controlState && bot.controlState.sneak)
    const heldName = bot.heldItem.name
    const dimension = bot.game?.dimension
    await withBaritonePaused(bot, async () => {
      let oldBlock = null
      let sent = false
      // Listen before the click: the update can beat the reply.
      let seen = null
      let onUpdate = null
      let timer = null
      let done = null
      const settled = new Promise((resolve) => { done = resolve })
      onUpdate = (_o, n) => {
        if (!sent || !n || !n.position || !same(cell(n.position), dest)) return
        const wall = heldName.replace(/(torch|banner|hanging_sign|sign|head|skull)$/, 'wall_$1')
        const matches = n.name === heldName || n.name === wall || (heldName === 'bamboo' && n.name === 'bamboo_sapling') ||
          !bot.registry.blocksByName[heldName]
        if (matches && (!oldBlock || n.type !== oldBlock.type)) done({ placed: n })
        else seen = n
      }
      bot.on('blockUpdate', onUpdate)
      try {
        if (bot._selectPending) { try { await bot._selectPending } catch (_) { /* logged by select */ } }
        if (bot.game?.dimension !== dimension || bot.heldItem?.name !== heldName || (options.canPlace && !options.canPlace())) {
          throw Object.assign(new Error('placement superseded'), { code: 'STALE_INTERACTION' })
        }
        oldBlock = bot.blockAt(new bot.Vec3(dest.x, dest.y, dest.z))
        if (retry.deferred(bot, dest, heldName, oldBlock?.name)) {
          throw Object.assign(new Error('placement deferred'), { code: 'PLACE_DEFERRED' })
        }
        sent = true
        await bot.transport.call('place.once', { ...dest, face: faceName(faceVector), yaw, pitch, cursor, sneak })
        bot.entity.yaw = yaw
        bot.entity.pitch = pitch
        timer = setTimeout(() => done({ timeout: true }), PLACE_WAIT_MS)
        const r = await settled
        if (r.placed) {
          if (bot.game?.dimension === dimension) retry.landed(bot, dest, r.placed.name)
          bot.emit('blockPlaced', oldBlock, r.placed)
          return
        }
        const why = seen ? `Server refused to place ${heldName} at ${fmt(dest)}: the block is still ${seen.name}` :
          `Server did not answer the placement at ${fmt(dest)}: timeout`
        throw Object.assign(new Error(why), { code: 'PLACE_UNCONFIRMED' })
      } catch (e) {
        if (sent && bot.game?.dimension === dimension && e.code === 'PLACE_UNCONFIRMED') retry.failed(bot, dest)
        throw e
      } finally {
        clearTimeout(timer)
        bot.removeListener('blockUpdate', onUpdate)
      }
    })
  }

  // mineflayer placeBlock = _placeBlockWithOptions with swingArm (the mod swings).
  bot.placeBlock = (referenceBlock, faceVector, options) => bot._placeBlockWithOptions(referenceBlock, faceVector, { swingArm: 'right', canPlace: options?.canPlace, topCursor: options?.topCursor, sideCursor: options?.sideCursor })
}

// Mod dig notifications. dig.done writes the broken cell through (the
// logic re-reads blockAt right after the promise) and emits blockUpdate
// like a block.update would (trackPlaced un-owns dug cells on it).
function handleInteractEvent(bot, method, params) {
  if (method === 'dig.progress') return true
  if (method !== 'dig.done' && method !== 'dig.abort') return false
  const p = params || {}
  const d = bot._dig
  if (!d || p.id !== d.id || !same(d.pos, cell(p))) return true // a stale dig's outcome (ids echo dig.start)
  if (method === 'dig.done') {
    retry.forget(bot, d.pos) // intentional removal for a planned replacement
    digTiming(bot, d, p)
    const stateId = typeof p.stateId === 'number' ? p.stateId : 0
    const [oldBlock, newBlock] = chunks.applyBlockUpdate(bot, { ...d.pos, stateId })
    if (newBlock) bot.emit('blockUpdate', oldBlock, newBlock)
    bot._settleDig(d, null, newBlock)
  } else {
    bot._settleDig(d, new Error(`Digging aborted (${p.reason || 'unknown'})`))
  }
  return true
}

// neuc.67: one dig in three numbers — client ticks + client ms (the mod's
// dig.done) and wall ms here. ticks ~ expected and client ~ wall ~ slow =
// dropped client ticks (GC/host); ticks >> expected = game-side; client
// << wall = bridge/ws delivery (rpc = the dig.start round trip, the rest
// of the gap is dig.done's way back). bot._lastDig feeds stuck-replay's trace.
const DIG_SLOW = 1.3
function digTiming(bot, d, p) {
  const t = { ticks: p.ticks, clientMs: p.clientMs, wallMs: Date.now() - d.t0, rpcMs: d.rpcMs, expectMs: Math.round(d.expect) }
  bot._lastDig = t
  if (t.expectMs > 0 && Number.isFinite(t.expectMs) && t.wallMs > DIG_SLOW * t.expectMs) {
    console.log(`dig slow ${(d.block && d.block.name) || '?'} expect=${t.expectMs} ticks=${t.ticks ?? '?'} client=${t.clientMs ?? '?'} wall=${t.wallMs} rpc=${t.rpcMs ?? '?'}`)
  }
}

module.exports = { installInteract, handleInteractEvent, digTimeOf }
