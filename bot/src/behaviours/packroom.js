'use strict'

// Pack room and the adopted-chest window, moved verbatim out of stockpile.js
// (idkcraft-oqul.14): craft.js, gear.js, deep.js, forage.js and equip.js all
// read these, and the craft<->stockpile and gear->stockpile require edges
// closed 7 of the last require cycles. stockpile.js re-exports every name,
// so its other callers (bring, bringitem, gather, castlefetch, goal) do not
// move in this PR. Leaf: perception/vec3 only, plus a deferred deliver read
// for the reserve corner (deliver never requires this module back).

const { orderedFarmPending } = require('../farm-order')
const { countItems } = require('../perception')
const { Vec3 } = require('vec3')
const { trimChests } = require('../chest-memory')
const foodStock = require('../food-chest-stock')
const { worldDimensionKey } = require('../memory-location')

// Wood ceiling (idkcraft-g0z.26): while the castle is open the pack keeps
// one stack of planks and one gather load of logs — enough for any single
// wood batch (planks 32 + fence/door/chest crafts, frame 14) plus the
// sticks/torches the other steps drink from it — and banks the rest. Before,
// the castle reserve kept every plank packed while forage chopped and craft
// converted without a limit: prod held ~700 planks in 11 slots, the pack
// filled, and dig drops were lost. LOG_KEEP mirrors goal NEED_LOGS (no
// shared import: packroom must not require goal — goal requires stockpile,
// which requires packroom). The ceiling only applies on a built home:
// pre-house the budget needs every plank packed.
const PLANK_KEEP = 64
const LOG_KEEP = 14

function castleWoodOpen(ctx) {
  try {
    return !!(ctx && ctx.castle && ctx.castle.phase !== 'complete' && ctx.home && ctx.home.built)
  } catch (_) {
    return false
  }
}
// True when the pack holds planks past the ceiling (goal craft gate, craft
// conversion guard, forage log skip). Planks only (revmux 01 minor): logs
// at/above NEED_LOGS must still convert — conversion is what frees the log
// slot, and the depositPlan/surplusWood banking still caps logs at
// LOG_KEEP. Fail-open: an unreadable inventory reads empty, the old
// behaviour. Built home only, castle phase ignored (ipn.17): a complete
// castle used to lift the ceiling and craft converted logs into a 13-stack
// plank pile, tossing sticks for room. Pre-house the budget needs every
// plank packed.
function woodCapped(bot, ctx) {
  try {
    if (!(ctx && ctx.home && ctx.home.built)) return false
    return countItems(bot, (n) => n.endsWith('_planks')) >= PLANK_KEEP
  } catch (_) {
    return false
  }
}
// Reserved slot (g0z.26 R2, revmux 01 major): with no adopted chest and
// nobody online the pack must never fill past PACK_RESERVE — the last slot
// is the bootstrap chest craft's room. A 36/36 chestless pack has no drain
// that is not tossing (the owner forbids it), so diggers and crafts yield
// here instead of filling it. Binds ONLY in that corner: an adopted chest
// (banking drains, however far) or any player online (the haul drains)
// opens every gate, and pre-house the budget owns the pack. Forage's chest
// quest is exempt while it can complete (forage.js questExempt).
const PACK_RESERVE = 35
function packStacks(bot) {
  try {
    const items = invItems(bot)
    return Array.isArray(items) ? items.length : 0
  } catch (_) {
    return 0
  }
}
// The reserve corner without the stack count (forage.js chest quest): built,
// chestless and alone. The quest completes early, before the reserve binds.
function reserveCorner(bot, ctx) {
  try {
    if (!ctx || !ctx.home || !ctx.home.built) return false
    if (ctx.home.chest) return false
    let level = 'none'
    try {
      level = require('./deliver').playerStatus(bot).level
    } catch (_) {
      level = 'none'
    }
    return level === 'none'
  } catch (_) {
    return false
  }
}
function slotReserved(bot, ctx) {
  try {
    return reserveCorner(bot, ctx) && packStacks(bot) >= PACK_RESERVE
  } catch (_) {
    return false
  }
}

// Pack room for a dig drop. Pack-full yield (g0z.26): digging into a full pack drops
// the cobble on the ground and counts no-gain strikes — castlefetch fails
// fast instead, so the hold parks the leg while the stockpile step banks
// the surplus. An empty slot or room on a cobble/dirt stack reads as room;
// an unreadable inventory digs as before. R2 (revmux 01 major): with no
// adopted chest and nobody online the reserve binds one slot earlier — the
// last slot is the bootstrap chest craft's room, and a 36/36 chestless
// pack has no drain.
function roomForDrop(bot, ctx) {
  try {
    if (slotReserved(bot, ctx)) return false
  } catch (_) { /* reserve unreadable: the room check below decides */ }
  try {
    const isStone = require('../castle').isStone
    const items = (bot && bot.inventory && typeof bot.inventory.items === 'function' && bot.inventory.items()) || []
    if (!Array.isArray(items)) return true
    if (items.length < 36) return true
    for (const s of items) {
      if (!s || (!isStone(s.name) && s.name !== 'dirt')) continue
      const cap = s && typeof s.stackSize === 'number' && s.stackSize > 0 ? s.stackSize : 64
      if ((typeof s.count === 'number' ? s.count : 1) < cap) return true
    }
  } catch (_) {
    return true
  }
  return false
}

function invItems(bot) {
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    return Array.isArray(items) ? items : []
  } catch (_) {
    return []
  }
}

function ordinaryStorageWork(ctx, allowSelfBring = false) {
  return process.env.BOT_BODY === 'baritone' && !!ctx?.work && !ctx.paused &&
    (!ctx.bring || (allowSelfBring && ctx.bring.self && ctx.bring.by === 'self')) &&
    !ctx.deforest && !ctx.lead && !ctx.comehome && !ctx.gocastle &&
    !(ctx.flat && !ctx.flat.parked) && !ctx.llmOrder?.explicit &&
    !orderedFarmPending(ctx) &&
    !(ctx.taskPlanArgs?.by && ctx.taskPlanArgs.by !== 'self')
}

function capacitySlots(bot) {
  try {
    const slots = bot.inventory.emptySlotCount()
    return Number.isInteger(slots) && slots >= 0 ? slots : null
  } catch (_) { return null }
}

function prepPackLow(bot) {
  const slots = capacitySlots(bot)
  return slots !== null && slots <= 2
}

function workCapacityBlocked(bot, ctx, accepts) {
  if (!ordinaryStorageWork(ctx) || capacitySlots(bot) !== 0) return false
  return !invItems(bot).some(item => item && accepts(item.name) && item.count < (item.stackSize || 64))
}

// Above-ceiling wood in inventory order, keep-first (the ensureRoom bank
// list, craft.js). Empty when the ceiling is off.
function surplusWood(bot, ctx) {
  const out = []
  try {
    if (!castleWoodOpen(ctx)) return out
    let kp = PLANK_KEEP
    let kl = LOG_KEEP
    for (const i of invItems(bot)) {
      if (!i || typeof i.name !== 'string') continue
      const n = typeof i.count === 'number' ? i.count : 1
      if (i.name.endsWith('_planks')) {
        const k = Math.min(kp, n)
        kp -= k
        if (n - k > 0) out.push({ name: i.name, count: n - k })
      } else if (i.name.endsWith('_log')) {
        const k = Math.min(kl, n)
        kl -= k
        if (n - k > 0) out.push({ name: i.name, count: n - k })
      }
    }
  } catch (_) { /* unreadable inventory: no surplus */ }
  return out
}

// Container/place interaction reach: isMoving()==false is not arrival (no
// path reads the same), so window ops double-check the body is close
// instead of eating mineflayer's 20 s windowOpen timeout (revmux 01-review).
const INTERACT_REACH = 4

// Open the adopted chest (or the explicit chest at `at` — g0z.4 castle
// chest; ctx.home is never swapped), run fn(window), always close.
// { status: 'ok', value } | 'gone' | 'unknown' | 'error'.
// Unknown (blockAt null: unloaded chunk) is NOT gone — the caller walks
// closer and retries instead of dropping the adoption. An open throw on a
// LOADED chest (blocked lid, cat, lag) is an error, never unknown: the
// caller fails loud so failHolds parks the step (revmux 02-review).
async function withChest(bot, ctx, fn, at = null, valid = null, canOpen = null) {
  const c = at || (ctx && ctx.home && ctx.home.chest)
  if (!c || typeof bot.openChest !== 'function') return { status: 'gone' }
  let block = null
  let unknown = false
  try {
    block = bot.blockAt(new Vec3(c.x, c.y, c.z))
    if (!block) unknown = true
  } catch (_) { unknown = true }
  if (!block) return { status: unknown ? 'unknown' : 'gone' }
  if (!['chest', 'trapped_chest', 'barrel'].includes(block.name)) { // same container window (bridge openContainer)
    // y7lp: a remembered chest that is no longer a chest leaves the registry
    try { if (ctx && Array.isArray(ctx.chests)) ctx.chests = ctx.chests.filter((e) => !(e && e.x === c.x && e.y === c.y && e.z === c.z)) } catch (_) { /* best-effort */ }
    return { status: 'gone' }
  }
  try {
    const window = canOpen ? await bot.openChest(block, canOpen) : await bot.openChest(block)
    try {
      if (valid && !valid()) return { status: 'cancelled' }
      const value = await fn(window)
      // qxql.9 last-read cache for situationText (read-only there, never a
      // re-open): snapshot the open window's contents, tagged home/castle by
      // position. Runs only on an already-open chest, one sync list call.
      if (!valid || valid()) {
        try { noteChestRead(bot, ctx, c, window, value?.status !== 'unknown' && !value?.why) } catch (_) { /* cache best-effort */ }
      }
      return { status: 'ok', value }
    } finally {
      try { await window.close() } catch (_) { /* close best-effort */ }
    }
  } catch (e) {
    return { status: 'error', why: (e && e.message) || 'unknown' }
  }
}

// Which chest did withChest just open: the adopted home chest, the castle
// siteChest, or a footprint chest on the castle site (castlefetch's owner
// chest). Anything else is not a situation source and is not cached.
function chestSlot(ctx, c) {
  try {
    const h = ctx && ctx.home && ctx.home.chest
    if (h && c && c.x === h.x && c.y === h.y && c.z === h.z) return 'home'
    const s = ctx && ctx.castle && ctx.castle.siteChest
    if (s && c && c.x === s.x && c.y === s.y && c.z === s.z) return 'site'
    const st = ctx && ctx.castle
    if (st && st.site && c && typeof c.x === 'number') {
      if (require('../castle').onSite(st, c, 0, 0)) return 'castle'
    }
  } catch (_) { /* unreadable: no slot */ }
  return null
}

function noteChestRead(bot, ctx, c, window, healthy) {
  if (!ctx || typeof ctx !== 'object') return
  if (window?._closed || (bot.currentWindow && bot.currentWindow !== window)) return
  const slot = chestSlot(ctx, c)
  const stacks = typeof window?.containerItems === 'function' ? window.containerItems() : null
  if (!Array.isArray(stacks)) return
  const contents = {}
  for (const s of stacks) {
    if (!s || typeof s.name !== 'string' || !/^[a-z0-9][a-z0-9_]*$/.test(s.name)) { healthy = false; continue }
    if (!Number.isSafeInteger(s.count) || s.count <= 0) healthy = false
    contents[s.name] = (Object.hasOwn(contents, s.name) ? contents[s.name] : 0) + (typeof s.count === 'number' ? s.count : 1)
  }
  if (!healthy) return // an incomplete window must not supersede a known deposit
  const at = Date.now()
  // y7lp: any opened chest joins the registry with its snapshot (bots use any chest)
  try {
    if (!Array.isArray(ctx.chests)) ctx.chests = []
    const x = Math.floor(c.x), y = Math.floor(c.y), z = Math.floor(c.z)
    let e = ctx.chests.find((s) => s && s.x === x && s.y === y && s.z === z)
    if (!e) { e = { x, y, z }; ctx.chests.push(e) }
    const pos = new Vec3(x, y, z)
    let mate
    try {
      if (window.inventoryStart !== 27) mate = require('../supply-chests').chestMate(bot, pos)
    } catch (_) { /* retain the inventory even if a chunk unloaded */ }
    if (mate) {
      e.mate = { x: mate.x, y: mate.y, z: mate.z }
      // Reading either lid supersedes the other lid's old snapshot.
      const other = ctx.chests.find(s => s?.x === mate.x && s.y === mate.y && s.z === mate.z)
      if (other) {
        delete other.contents
        delete other.at
        delete other.mate
      }
    } else delete e.mate
    e.contents = contents
    e.at = at
    trimChests(ctx.chests)
    e.foodScope = worldDimensionKey(bot)
    if (e.foodScope && process.env.BOT_BODY === 'baritone') foodStock.publish(bot, e)
  } catch (_) { /* registry best-effort */ }
  if (!slot) return
  if (!ctx.chestLast || typeof ctx.chestLast !== 'object') ctx.chestLast = {}
  ctx.chestLast[slot] = { contents, at }
}

// Withdraw up to count of name from the adopted chest (or the explicit
// chest at `at` — the all-chests lookup). { got } — 0 when the chest is
// gone, empty of name, or the inventory is full.
async function withdrawFromChest(bot, ctx, name, count, at = null, valid = null) {
  const names = Array.isArray(name) ? name : [name]
  try {
    const res = await withChest(bot, ctx, async (window) => {
      const stacks = typeof window.containerItems === 'function' ? window.containerItems() : []
      let want = count
      let got = 0
      if (Array.isArray(stacks)) {
        for (const s of stacks) {
          if (want <= 0 || (valid && !valid())) break
          if (!s || !names.includes(s.name)) continue
          const take = Math.min(typeof s.count === 'number' ? s.count : 1, want)
          if (take <= 0) continue
          await window.withdraw(s.type, s.metadata, take)
          want -= take
          got += take
        }
      }
      return got
    }, at, valid)
    return { got: res && res.status === 'ok' ? res.value : 0 }
  } catch (_) {
    return { got: 0 }
  }
}

const OFF_HAND_SLOT = 45

function itemCount(bot, name) {
  return bot.inventory.items().reduce((sum, item) => sum + (item.name === name ? item.count : 0), 0)
}

// A crafted block can fill the last slot and then fail placement. The
// stockpile trip ends, but the next bank still owes that slot to the hand.
const deferred = new WeakMap()

function pendingFieldBuffer(bot) {
  const saved = deferred.get(bot)
  if (!saved) return null
  const hand = bot.inventory.slots?.[OFF_HAND_SLOT]
  if (hand?.name === saved.name && hand.count === saved.count && hand.hasCustomComponents === saved.hasCustomComponents) return saved
  deferred.delete(bot)
  return null
}

async function restoreBankBuffer(bot, buffered = pendingFieldBuffer(bot)) {
  if (!buffered) return true
  deferred.set(bot, buffered)
  if (!pendingFieldBuffer(bot) || bot.currentWindow || bot.inventory.selectedItem) return false
  if (!await restoreFieldBuffer(bot, buffered)) return false
  deferred.delete(bot)
  return true
}

async function restoreFieldBuffer(bot, buffered) {
  if (!buffered) return true
  const hand = bot.inventory.slots?.[OFF_HAND_SLOT]
  if (hand?.name !== buffered.name || hand.count !== buffered.count || capacitySlots(bot) <= 0) return false
  const before = itemCount(bot, buffered.name)
  await bot.unequip('off-hand')
  return !bot.inventory.slots?.[OFF_HAND_SLOT] && itemCount(bot, buffered.name) - before === buffered.count
}

function acquireCapacity(ctx, kind) {
  const waits = ctx?.castleAcquirePack
  return waits && waits.project === ctx.castle ? waits.kinds[kind] : null
}

function acquireBodyBusy(ctx) {
  return (ctx.body && ctx.body.owner !== 'work') || ctx.placeInFlight || ctx.digInFlight ||
    ctx.castleBuildFlight || ctx.castleFetchInFlight || ctx.acquire?.mining
}

function acquireCanResume(bot, ctx, hold) {
  return ordinaryStorageWork(ctx) && !acquireBodyBusy(ctx) && capacityRoom(bot, ctx, { slots: 0, step: 'castlefetch', hold })
}

function capacityRoom(bot, ctx, trip, spare = Number(!!pendingFieldBuffer(bot))) {
  const slots = capacitySlots(bot)
  // The pane/blast fetch rungs leave two empty slots for their next craft.
  const reserve = reserveCorner(bot, ctx)
  const required = trip.hold.prepFull ? 10 : trip.hold.prepSlots ? trip.hold.prepSlots + Number(reserve) :
    trip.step === 'castlefetch' && ['pane', 'blast_furnace'].includes(trip.hold.kind) ? 2 : 1
  return trip.slots !== null && slots !== null && slots - spare > trip.slots && slots - spare >= required &&
    !(reserve && packStacks(bot) + spare >= PACK_RESERVE)
}

module.exports = {
  OFF_HAND_SLOT, itemCount, pendingFieldBuffer, restoreBankBuffer, restoreFieldBuffer,
  acquireCapacity, acquireBodyBusy, acquireCanResume, capacityRoom,
  PLANK_KEEP,
  LOG_KEEP,
  PACK_RESERVE,
  INTERACT_REACH,
  castleWoodOpen,
  woodCapped,
  packStacks,
  reserveCorner,
  slotReserved,
  roomForDrop,
  invItems,
  ordinaryStorageWork,
  capacitySlots,
  prepPackLow,
  workCapacityBlocked,
  surplusWood,
  withChest,
  withdrawFromChest,
}
