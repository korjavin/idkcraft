'use strict'

const Vec3 = require('vec3')
const field = require('./behaviours/field-storage')
const { INTERACT_REACH, withChest } = require('./behaviours/packroom')

// 4fup: chests in the ring right outside the area go first, then the bot's
// own new chest there (a double one when the wood allows), then any plain
// chest farther out (castle, home, a fleet mate's) before giving up.
const RING = 10, FAR = 32
function external(job, p, range = RING) {
  const d = Math.max(Math.abs(p.x - job.cx), Math.abs(p.z - job.cz)) - job.radius
  return d > 0 && d <= range
}

function clearChest(bot, job, p, range = FAR) {
  if (!external(job, p, range) || bot.blockAt(p)?.name !== 'chest') return false
  // Check both lids and reject unknown neighbours even on bodies without pair metadata.
  for (const q of [p, p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]) {
    const block = bot.blockAt(q)
    if (!block?.name) return false
    if (block.name === 'chest' && (!external(job, q, FAR) ||
      !['air', 'cave_air', 'void_air'].includes(bot.blockAt(q.offset(0, 1, 0))?.name))) return false
  }
  return true
}

const failed = reason => ({ deposited: 0, reason })
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]

// One stack per call. The caller owns navigation (no path digs) and cancellation.
// known(): extra chest positions (home, castle, remembered, the fleet's own).
// avoid: key -> until (ms), shared across calls (fyak: one failed walk to a
// chest or an edge drops it for AVOID_MS instead of a walk every retry).
const AVOID_MS = 300000
async function unload(bot, ctx, job, item, { active, move, known = () => [], avoid = new Map(), route = {} }) {
  const live = () => active() && bot.game.dimension === job.dimension
  const near = p => bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) <= INTERACT_REACH
  const avoided = p => avoid.get(String(p)) > Date.now()
  async function reach(p) {
    if (!live() || near(p)) return live()
    // A failed descent says nothing about a walk on the chest's floor.
    // Capacity and ambiguous transfers still share their original holds.
    const walkKey = route.walk?.to.equals(p) ? route.walk.key
      : Math.floor(bot.entity.position.y) > p.y + 4 ? 'above:' + p : String(p)
    if (avoided(walkKey)) return false
    route.walk = { to: p, key: walkKey }
    const moved = await move(p) // a yielded walk keeps its starting elevation
    delete route.walk
    if (moved !== false && live() && near(p)) return true
    if (live()) avoid.set(walkKey, Date.now() + AVOID_MS)
    return false
  }
  const count = () => bot.inventory.items().reduce((n, i) => n + (i.type === item.type &&
    (i.metadata ?? null) === (item.metadata ?? null) ? i.count : 0), 0)
  // A walk failure can be ignored once close. A rejected transfer cannot:
  // let the next retry choose another chest even when still standing here.
  const depositKey = p => 'deposit:' + p
  const capacityKey = p => 'capacity:' + item.type + ':' + p
  async function deposit(position) {
    const valid = () => live() && near(position) && clearChest(bot, job, position)
    if (!valid()) return null
    const before = count()
    let requested = 0
    await withChest(bot, ctx, async window => {
      const room = field.chestCapacity(window, item, item.stackSize || bot.registry.items[item.type]?.stackSize || 1)
      requested = Math.min(before, item.count, room)
      if (!requested) return
      try {
        await window.deposit(item.type, item.metadata, requested, item.nbt)
      } finally {
        await field.restoreStorageCursor(bot, window, -1)
      }
    }, position, valid)
    if (!requested) {
      // Navigation can yield between candidates. Don't turn back to the
      // same full or unavailable window on every tick of the next walk.
      if (live()) avoid.set(capacityKey(position), Date.now() + AVOID_MS)
      return null
    }
    const deposited = before - count()
    if (deposited > 0 && deposited <= requested) return { deposited, position }
    // Never replay an ambiguous transfer in this call. Include a possible
    // second half so the same window isn't retried through the other lid.
    for (const q of [position, ...SIDES.map(([x, z]) => position.offset(x, 0, z))]) {
      if (bot.blockAt(q)?.name === 'chest') avoid.set(depositKey(q), Date.now() + AVOID_MS)
    }
    return failed('deposit-failed')
  }

  if (!live()) return failed('cancelled')
  const center = new Vec3(job.cx, job.minY, job.cz)
  const distance = p => bot.entity.position.distanceTo(p)
  const found = field.storageChests(bot, center, Math.ceil(Math.SQRT2 * (job.radius + FAR)) + 1, 4096)
  const remembered = [ctx.home?.chest, ctx.castle?.siteChest, ...(Array.isArray(ctx.chests) ? ctx.chests : []), ...known()]
  const all = [...new Map([...found, ...remembered]
    .filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.y) && Number.isFinite(p?.z))
    .map(p => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))
    .map(p => [String(p), p])).values()].sort((a, b) => distance(a) - distance(b))
  async function chests(lo, hi) {
    for (const p of all.filter(p => !external(job, p, lo) && clearChest(bot, job, p, hi))) {
      if (!live()) return failed('cancelled')
      if (avoided(depositKey(p)) || avoided(capacityKey(p)) || !await reach(p)) continue
      const result = await deposit(p)
      if (result) return result
    }
    return null
  }
  let result = await chests(0, RING)
  if (result) return result

  const allow = p => external(job, p)
  const spot = () => field.findChestSpot(bot, ctx, new Set(), p => allow(p) && near(p))
  // Custom (renamed, enchanted) items are never spent: they stay in the pack.
  const plain = i => !i.nbt && !i.hasCustomComponents && !i.customName && !i.enchants?.length
  const supplies = () => bot.inventory.items().filter(plain)
  async function place(p) {
    // fyak: only the chest needs the ring; the table goes on any cell in reach
    // (prod: one ring cell in reach left no table spot -> need-chest-or-wood).
    const storage = { usable: plain }
    let placed = false
    try {
      placed = await field.provisionFieldChest(bot, ctx, p, supplies, live, storage, () => {})
      // A second chest beside it makes a double chest: fewer trips, one spot for the fleet.
      const pair = placed && live() && SIDES.map(([x, z]) => p.offset(x, 0, z))
        .find(q => allow(q) && near(q) && field.storageSupport(bot, ctx, q) &&
          !SIDES.some(([x, z]) => !q.offset(x, 0, z).equals(p) && bot.blockAt(q.offset(x, 0, z))?.name === 'chest'))
      if (pair) {
        storage.pair = true
        await field.provisionFieldChest(bot, ctx, pair, supplies, live, storage, () => {})
      }
    } catch (_) { /* inspect buffer and report failure */ }
    if (!await field.restoreFieldBuffer(bot, storage.buffered)) return failed('storage-buffer')
    if (!live()) return failed('cancelled')
    if (!placed) return failed(storage.noTableSpot ? 'no-storage-site' : 'need-chest-or-wood')
    if (!count()) return failed('used-for-storage')
    return await deposit(p) || failed('storage-unavailable')
  }
  let p = spot()
  const own = p && await place(p)
  if (own && !['need-chest-or-wood', 'storage-unavailable', 'no-storage-site'].includes(own.reason)) return own
  if ((result = await chests(RING, FAR))) return result
  if (own && own.reason !== 'no-storage-site') return own
  if (!live()) return failed('cancelled')
  const x = Math.max(job.minX, Math.min(job.maxX, Math.floor(bot.entity.position.x)))
  const z = Math.max(job.minZ, Math.min(job.maxZ, Math.floor(bot.entity.position.z)))
  // The cut floor can be buried or over a void outside the site. Keep
  // one walk per side, preferring confirmed support close to our elevation.
  function edgeTarget(x, z) {
    const floor = new Vec3(x, job.minY, z)
    const here = Math.floor(bot.entity.position.y)
    for (const y of [here, here - 1, here + 1, job.minY]) {
      const p = new Vec3(x, y, z)
      if (field.storageSupport(bot, ctx, p)) return p
    }
    return floor
  }
  // move() yields to the next tick. Reprojecting from each step can
  // change the destination every tick and restart the walk deadline.
  route.edges ??= [[job.minX - 1, z], [job.maxX + 1, z], [x, job.minZ - 1], [x, job.maxZ + 1]]
    .map(([x, z]) => edgeTarget(x, z)).sort((a, b) => distance(a) - distance(b))
  p = null
  for (const edge of route.edges) {
    // A near edge would retry the same stance with no room for a table.
    if (own && near(edge)) continue
    if (await reach(edge) && (p = spot())) break
  }
  if (!live()) return failed('cancelled')
  if (!p) return failed('no-storage-site')
  return place(p)
}

module.exports = { unload }
