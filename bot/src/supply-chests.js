'use strict'

const { fullBlock } = require('./block-shape')
const { resolveIds } = require('./blockids')

function chestMate(bot, p, block = bot.blockAt(p)) {
  const props = block?.getProperties?.()
  if (!['left', 'right'].includes(props?.type)) return null
  const side = { north: [1, 0], east: [0, 1], south: [-1, 0], west: [0, -1] }[props.facing]
  if (!side) return null
  const n = props.type === 'left' ? 1 : -1
  const q = p.offset(n * side[0], 0, n * side[1])
  const other = bot.blockAt(q)
  const mate = other?.getProperties?.()
  return other?.name === block.name && mate?.facing === props.facing && mate.type === (n === 1 ? 'right' : 'left') ? q : null
}

// A full opaque block over either lid prevents opening both halves.
// Unknown chunks, glass, partial blocks and covered barrels remain candidates.
function lidBlocked(bot, p) {
  try {
    const chest = bot.blockAt?.(p)
    if (chest?.name !== 'chest' && chest?.name !== 'trapped_chest') return false
    const blocked = q => {
      const above = bot.blockAt(q.offset(0, 1, 0))
      return above?.transparent === false && fullBlock(above)
    }
    if (blocked(p)) return true
    const mate = chestMate(bot, p, chest)
    return !!mate && !!blocked(mate)
  } catch (_) { return false }
}

function chestKeyOf(p) {
  try {
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return null
    return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  } catch (_) {
    return null
  }
}

const CHEST_STALE_MS = require('./budget').REMEMBERED_DRY_MS
function chestHope(ctx, pos, wants) {
  try {
    const k = chestKeyOf(pos)
    const e = k !== null && Array.isArray(ctx && ctx.chests) ? ctx.chests.find((c) => chestKeyOf(c) === k) : null
    // a failed walk/open (markChestFailed) newer than any read: skip until stale
    if (e && Number.isFinite(e.failAt) && Date.now() - e.failAt < CHEST_STALE_MS && !(e.at > e.failAt)) return 0
    if (!e || !e.contents || !Number.isFinite(e.at) || Date.now() - e.at >= CHEST_STALE_MS) return 1
    return Object.entries(e.contents).some(([n, v]) => v > 0 && wants(n)) ? 2 : 0
  } catch (_) { return 1 }
}

// A scan finds unrecorded containers at the work site. Reuse it across
// ingredient checks, but refresh after travelling to another area.
const scans = new WeakMap()
function localContainers(bot) {
  const p = bot.entity?.position
  if (!p || !bot.findBlocks || !bot.openChest) return []
  const now = Date.now()
  const last = scans.get(bot)
  if (last && last.dimension === bot.game?.dimension && now - last.at < 10000 &&
      Math.hypot(p.x - last.x, p.y - last.y, p.z - last.z) < 16) return last.cells
  const matching = resolveIds(bot, ['chest', 'trapped_chest', 'barrel'])
  if (!matching.length) return []
  try {
    const cells = bot.findBlocks({ matching, maxDistance: 64, count: 32 }) || []
    scans.set(bot, { x: p.x, y: p.y, z: p.z, dimension: bot.game?.dimension, at: now, cells })
    return cells
  } catch (_) { return [] }
}

function distance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) }

// Keep local failures and empty reads authoritative. A sighting with no
// local contents can still use a peer's recent read.
function sharedHope(ctx, c, wants) {
  const rank = chestHope(ctx, c, wants)
  return rank === 1 ? chestHope({ chests: ctx.peerChests }, c, wants) : rank
}

function nearest(bot, ctx, wants, radius, skip, origin = bot.entity?.position) {
  if (!origin) return null
  let best = null
  const seen = new Set()
  for (const c of [ctx.home?.chest, ctx.castle?.siteChest, ...(ctx.chests || []), ...(ctx.peerChests || []), ...localContainers(bot)]) {
    const k = chestKeyOf(c)
    if (!k || seen.has(k)) continue
    seen.add(k)
    const d = distance(origin, c)
    if (!(d <= radius) || (best && d >= best.d) || skip?.(c, k)) continue
    if (!sharedHope(ctx, c, wants)) continue
    best = { c, k, d }
  }
  return best
}

// A sighting alone is not worth descending more than a chunk section.
function deepSupply(bot, pos) {
  return process.env.BOT_BODY === 'baritone' && bot.entity?.position?.y - pos.y > 16
}

module.exports = { chestMate, lidBlocked, deepSupply, chestKeyOf, chestHope, sharedHope, CHEST_STALE_MS, localContainers, nearest, distance }
