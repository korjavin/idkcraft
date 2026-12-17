'use strict'

const Vec3 = require('vec3')
const field = require('./behaviours/field-storage')
const { INTERACT_REACH, withChest } = require('./behaviours/packroom')

function external(job, p) {
  const d = Math.max(Math.abs(p.x - job.cx), Math.abs(p.z - job.cz)) - job.radius
  return d > 0 && d <= 10
}

function clearChest(bot, job, p) {
  if (!external(job, p) || bot.blockAt(p)?.name !== 'chest') return false
  // Check both lids and reject unknown neighbours even on bodies without pair metadata.
  for (const q of [p, p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]) {
    const block = bot.blockAt(q)
    if (!block?.name) return false
    if (block.name === 'chest' && (!external(job, q) ||
      !['air', 'cave_air', 'void_air'].includes(bot.blockAt(q.offset(0, 1, 0))?.name))) return false
  }
  return true
}

const failed = reason => ({ deposited: 0, reason })

// One stack per call. The caller owns navigation (no path digs) and cancellation.
async function unload(bot, ctx, job, item, { active, move }) {
  const live = () => active() && bot.game.dimension === job.dimension
  const near = p => bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) <= INTERACT_REACH
  const reach = async p => live() && (near(p) || (await move(p) !== false && live() && near(p)))
  const count = () => bot.inventory.items().reduce((n, i) => n + (i.type === item.type &&
    (i.metadata ?? null) === (item.metadata ?? null) ? i.count : 0), 0)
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
    }, position, valid, valid)
    if (!requested) return null
    const deposited = before - count()
    return deposited > 0 && deposited <= requested ? { deposited, position } : failed('deposit-failed')
  }

  if (!live()) return failed('cancelled')
  const center = new Vec3(job.cx, job.minY, job.cz)
  const distance = p => bot.entity.position.distanceTo(p)
  const chests = field.storageChests(bot, center, Math.ceil(Math.SQRT2 * (job.radius + 10)) + 1, 4096)
    .map(p => new Vec3(p.x, p.y, p.z)).filter(p => clearChest(bot, job, p))
    .sort((a, b) => distance(a) - distance(b))
  for (const p of chests) {
    if (!live()) return failed('cancelled')
    if (!await reach(p)) continue
    const result = await deposit(p)
    if (result) return result
  }

  if (!live()) return failed('cancelled')
  const allow = p => external(job, p)
  const spot = () => field.findChestSpot(bot, ctx, new Set(), p => allow(p) && near(p))
  let p = spot()
  if (!p) {
    const x = Math.max(job.minX, Math.min(job.maxX, Math.floor(bot.entity.position.x)))
    const z = Math.max(job.minZ, Math.min(job.maxZ, Math.floor(bot.entity.position.z)))
    const edges = [[job.minX - 1, z], [job.maxX + 1, z], [x, job.minZ - 1], [x, job.maxZ + 1]]
      .map(([x, z]) => new Vec3(x, job.minY, z)).sort((a, b) => distance(a) - distance(b))
    for (const edge of edges) {
      if (await reach(edge) && (p = spot())) break
    }
  }
  if (!live()) return failed('cancelled')
  if (!p) return failed('no-storage-site')
  const plain = i => !i.nbt && !i.hasCustomComponents && !i.customName && !i.enchants?.length
  const supplies = () => bot.inventory.items().filter(plain)
  if (bot.inventory.items().some(i => ['chest', 'crafting_table'].includes(i.name) && !plain(i))) {
    return failed('custom-storage-item')
  }
  const storage = { allow }
  let placed = false
  try {
    placed = await field.provisionFieldChest(bot, ctx, p, supplies, live, storage, () => {})
  } catch (_) { /* inspect buffer and report failure */ }
  if (!await field.restoreFieldBuffer(bot, storage.buffered)) return failed('storage-buffer')
  if (!live()) return failed('cancelled')
  if (!placed) return failed('need-chest-or-wood')
  if (!count()) return failed('used-for-storage')
  return await deposit(p) || failed('storage-unavailable')
}

module.exports = { unload }
