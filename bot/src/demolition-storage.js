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

// An outside wall or canopy can be within reach from the roof. Anchor
// both halves to the work site's ground, never to the worker's elevation.
function grounded(bot, job, p) {
  if (Math.abs(p.y - job.minY) > 1) return false
  for (let y = p.y - 1; y >= Math.min(p.y, job.minY) - 1; y--) {
    const b = bot.blockAt(new Vec3(p.x, y, p.z))
    if (b?.boundingBox !== 'block' || b.name?.endsWith('_leaves')) return false
  }
  return true
}

function clearChest(bot, job, p, range = FAR) {
  if (!external(job, p, range) || bot.blockAt(p)?.name !== 'chest') return false
  // Check both lids and reject unknown neighbours even on bodies without pair metadata.
  for (const q of [p, p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]) {
    const block = bot.blockAt(q)
    if (!block?.name) return false
    if (block.name === 'chest' && (!external(job, q, FAR) || q.y > job.minY + 1 ||
      !['air', 'cave_air', 'void_air'].includes(bot.blockAt(q.offset(0, 1, 0))?.name))) return false
  }
  return true
}

const failed = reason => ({ deposited: 0, reason })
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]

// Both clicks use the centre of the supporting block's top face. The
// server faces the chest towards the player; avoid yaw on a quadrant seam.
function facing(bot, p) {
  const x = bot.entity.position.x - p.x - 0.5
  const z = bot.entity.position.z - p.z - 0.5
  if (Math.abs(Math.abs(x) - Math.abs(z)) < 0.1 || bot.controlState?.sneak) return
  return Math.abs(x) > Math.abs(z) ? (x > 0 ? 'east' : 'west') : (z > 0 ? 'south' : 'north')
}

function paired(bot, p) {
  return !!require('./supply-chests').chestMate(bot, p)
}

// One stack per call. The caller owns navigation (no path digs) and cancellation.
// known(): extra chest positions (home, castle, remembered, the fleet's own).
// avoid: key -> until (ms), shared across calls (fyak: one failed walk to a
// chest or an edge drops it for AVOID_MS instead of a walk every retry).
const AVOID_MS = 300000, DEPOSIT_HOLD_MS = 5000
const plain = i => !i.nbt && !i.hasCustomComponents && !i.customName && !i.enchants?.length
async function unload(bot, ctx, job, item, { active, move, known = () => [], avoid = new Map(), route = {}, onlyAt }) {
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
  async function deposit(position, mate) {
    const valid = () => live() && near(position) && clearChest(bot, job, position)
    if (!valid()) return null
    const before = count()
    let requested = 0
    await withChest(bot, ctx, async window => {
      if (mate) {
        const double = window.inventoryStart === 54 || (!window.inventoryStart && paired(bot, position))
        if (!double) avoid.set('pair:' + position, Date.now() + AVOID_MS)
        console.log(`demolition storage ${double ? 'double' : 'single'} pos=${position} slots=${window.inventoryStart}`)
      }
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
    const until = Date.now() + DEPOSIT_HOLD_MS
    for (const q of [position, ...SIDES.map(([x, z]) => position.offset(x, 0, z))]) {
      if (bot.blockAt(q)?.name === 'chest') avoid.set(depositKey(q), until)
    }
    return failed('deposit-failed')
  }

  if (!live()) return failed('cancelled')
  // Extra recovered stone on an existing stop: no walk, new chest or second store.
  if (onlyAt) {
    if (avoided(depositKey(onlyAt)) || avoided(capacityKey(onlyAt))) return failed('storage-unavailable')
    return await deposit(onlyAt) || failed('storage-unavailable')
  }
  const center = new Vec3(job.cx, job.minY, job.cz)
  const distance = p => bot.entity.position.distanceTo(p)
  const found = field.storageChests(bot, center, Math.ceil(Math.SQRT2 * (job.radius + FAR)) + 1, 4096)
  const remembered = [ctx.home?.chest, ctx.castle?.siteChest, ...(Array.isArray(ctx.chests) ? ctx.chests : []), ...known()]
  const all = [...new Map([...found, ...remembered]
    .filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.y) && Number.isFinite(p?.z))
    .map(p => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))
    .map(p => [String(p), p])).values()].sort((a, b) => distance(a) - distance(b))
  async function chests(lo, hi, double) {
    for (const p of all.filter(p => !external(job, p, lo) && clearChest(bot, job, p, hi) && (double == null || paired(bot, p) === double))) {
      if (!live()) return failed('cancelled')
      if (avoided(depositKey(p)) || avoided(capacityKey(p)) || !await reach(p)) continue
      const result = await deposit(p)
      if (result) return result
    }
    return null
  }
  // During an uncertain transfer, prefer another existing store. If
  // both lids of our only chest are cooling down, let the caller re-read
  // surplus after the hold instead of asking for wood to build a new one.
  const held = all.find(p => avoided(depositKey(p)) && clearChest(bot, job, p))
  if (held) {
    const other = await chests(0, FAR)
    return other || { ...failed('deposit-pending'), retryAt: avoid.get(depositKey(held)) }
  }
  const allow = p => external(job, p) && near(p) && grounded(bot, job, p)
  // Custom (renamed, enchanted) items are never spent: they stay in the pack.
  const supplies = () => bot.inventory.items().filter(plain)
  // Draw only the missing plain kit from the nearest outer chest(s).
  // Never take a renamed stack or touch a container awaiting evacuation.
  function missing(n) {
    const pack = supplies()
    const chests = pack.reduce((k, i) => k + (i.name === 'chest' ? i.count : 0), 0)
    const wood = pack.reduce((k, i) => k + (field.WOOD.test(i.name) ? 4 : i.name.endsWith('_planks') ? 1 : 0) * i.count, 0)
    const table = pack.some(i => i.name === 'crafting_table') || field.storageStation(bot, ctx)
    return { chests: n - chests, wood: 8 * (n - chests) + (table ? 0 : 4) - wood }
  }
  async function fund(n) {
    if (typeof bot.craft !== 'function') return
    for (const p of all.filter(p => allow(p) && clearChest(bot, job, p) && !avoided('fund:' + p) && !avoided(depositKey(p))).slice(0, 2)) {
      const need = missing(n)
      if (!live() || need.chests <= 0 || need.wood <= 0 || !bot.inventory.emptySlotCount?.()) break
      const valid = () => live() && near(p) && clearChest(bot, job, p)
      avoid.set('fund:' + p, Date.now() + 30000)
      await withChest(bot, ctx, async window => {
        const stacks = window.containerItems?.() || []
        const stock = stacks.filter(i => plain(i) && !stacks.some(j => i.type === j.type && !plain(j)))
        const take = stock.find(i => i.name === 'chest') || stock.find(i => i.name.endsWith('_planks')) || stock.find(i => field.WOOD.test(i.name))
        if (!take || !valid()) return
        const amount = take.name === 'chest' ? need.chests : Math.ceil(need.wood / (field.WOOD.test(take.name) ? 4 : 1))
        await window.withdraw(take.type, take.metadata, Math.min(take.count, amount))
      }, p, valid)
    }
  }
  function mate(p, existing) {
    const props = existing && bot.blockAt(p)?.getProperties?.()
    const direction = props?.facing || facing(bot, p)
    if (!direction || (existing && props && props.type !== 'single')) return
    const across = ['north', 'south'].includes(direction)
    return SIDES.filter(([x]) => !!x === across).map(([x, z]) => p.offset(x, 0, z))
      .find(q => allow(q) && facing(bot, q) === direction && field.storageSupport(bot, ctx, q) &&
        SIDES.every(([x, z]) => {
          const n = q.offset(x, 0, z), name = bot.blockAt(n)?.name
          return name && (n.equals(p) || name !== 'chest')
        }))
  }
  const pairSpot = () => field.findChestSpot(bot, ctx, new Set(), p => allow(p) && mate(p, false))
  const spot = () => field.findChestSpot(bot, ctx, new Set(), allow)
  async function place(p, q, extend = false) {
    const storage = { usable: plain, double: !!q, allow: at => !q?.equals(at) && !p.equals(at) }
    const provision = (at, valid) => field.provisionFieldChest(bot, ctx, at, supplies, valid, storage, () => {})
    let placed = extend
    try {
      if (!extend) placed = await provision(p, () => live() && allow(p) && (!q || mate(p, false)?.equals(q)))
      if (placed && q && live()) {
        storage.double = false
        storage.pair = true
        const valid = () => live() && clearChest(bot, job, p) &&
          mate(p, true)?.equals(q)
        if (valid()) await provision(q, valid)
      }
    } catch (_) { /* inspect buffer and report failure */ }
    if (!await field.restoreFieldBuffer(bot, storage.buffered)) return failed('storage-buffer')
    if (!live()) return failed('cancelled')
    if (!placed) return failed(storage.noTableSpot ? 'no-storage-site' : 'need-chest-or-wood')
    if (!count()) return failed('used-for-storage')
    return await deposit(p, q) || failed('storage-unavailable')
  }
  const fallback = result => ['need-chest-or-wood', 'storage-unavailable', 'no-storage-site'].includes(result?.reason)
  async function buildPair() {
    if (!live()) return failed('cancelled')
    const p = pairSpot()
    if (!p) return
    const q = mate(p, false)
    await fund(2)
    return q && place(p, q)
  }
  let result = await chests(0, RING, true)
  if (result) return result
  // Pin a single approach across yielded walks. The nearest eligible
  // chest can change mid-walk and must not start a tour of every single.
  const eligible = p => clearChest(bot, job, p, RING) && !avoided(depositKey(p)) && !avoided(capacityKey(p)) &&
    !avoided('pair:' + p) && bot.blockAt(p)?.getProperties?.()?.type === 'single'
  if (route.single === undefined) route.single = all.find(eligible) || null
  const single = route.single
  if (single && eligible(single) && await reach(single)) {
    const q = mate(single, true)
    if (q) {
      await fund(1)
      const extended = await place(single, q, true)
      if (!fallback(extended)) return extended
    }
  }
  route.single = null
  if (all.some(p => avoided('pair:' + p)) && (result = await chests(0, RING, false))) return result
  const pair = await buildPair()
  if (pair && !fallback(pair)) return pair
  if ((result = await chests(0, RING, false))) return result
  let p = spot()
  const own = p && await place(p)
  if (own && !fallback(own)) return own
  if ((result = await chests(RING, FAR))) return result
  if (own && own.reason !== 'no-storage-site') return own
  if (!live()) return failed('cancelled')
  const x = Math.max(job.minX, Math.min(job.maxX, Math.floor(bot.entity.position.x)))
  const z = Math.max(job.minZ, Math.min(job.maxZ, Math.floor(bot.entity.position.z)))
  // The cut floor can be buried or over a void outside the site. Keep
  // one walk per side, looking for firm ground near the original floor.
  function edgeTarget(x, z) {
    const floor = new Vec3(x, job.minY, z)
    for (const y of [job.minY, job.minY - 1, job.minY + 1]) {
      const p = new Vec3(x, y, z)
      if (grounded(bot, job, p) && field.storageSupport(bot, ctx, p)) return p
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
  const double = await buildPair()
  return double && !fallback(double) ? double : place(p)
}

module.exports = { unload, plain }
