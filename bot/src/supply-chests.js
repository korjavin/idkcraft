'use strict'

const { Vec3 } = require('vec3')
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

// A double chest has two approaches but one inventory. Build a single view
// without writing a peer's observation back into this bot's disk memory.
function supplyView(ctx, cells = [], bot = null, origin = bot?.entity?.position, only = null) {
  const now = Date.now()
  const spots = new Map(), reads = new Map(), failed = new Map(), local = new Map()
  for (const list of [ctx.chests, ctx.peerChests, cells]) {
    if (!Array.isArray(list)) continue
    for (const c of list) {
      if (only && (c?.y !== only.y || Math.abs(c.x - only.x) + Math.abs(c.z - only.z) > 1)) continue
      const k = chestKeyOf(c)
      if (!k) continue
      if (!spots.has(k)) spots.set(k, c)
      if (list === ctx.chests && c.failAt <= now && now - c.failAt < CHEST_STALE_MS) failed.set(k, c.failAt)
      if (!c.contents || !Number.isSafeInteger(c.at) || c.at <= 0 || c.at > now) continue
      if (list === ctx.chests) local.set(k, c.at)
      if (c.at > (reads.get(k)?.at || 0)) reads.set(k, c)
    }
  }
  const pairs = new Map()
  for (const [k, c] of reads) {
    if (!c.mate) continue
    const m = chestKeyOf(c.mate)
    pairs.set(k, m)
    pairs.set(m, k)
  }
  if (only?.mate) {
    const k = chestKeyOf(only), m = chestKeyOf(only.mate)
    pairs.set(k, m)
    pairs.set(m, k)
  }
  // Old snapshots lack pair information. Confirm a live pair by facing
  // and type, never by mere adjacency.
  if (bot?.blockAt) for (const [k, c] of spots) {
    if (pairs.has(k)) continue
    try {
      const mate = chestMate(bot, new Vec3(c.x, c.y, c.z))
      if (mate) {
        const m = chestKeyOf(mate)
        pairs.set(k, m)
        pairs.set(m, k)
      }
    } catch (_) { /* unloaded */ }
  }
  const view = new Map()
  for (const [k, c] of spots) {
    if (view.has(k)) continue
    const m = pairs.get(k)
    const keys = m ? [k, m] : [k]
    let best, localAt = 0, failAt = 0
    for (const key of keys) {
      const row = reads.get(key)
      if (row && (!best || row.at > best.at)) best = row
      failAt = Math.max(failAt, failed.get(key) || 0)
      localAt = Math.max(localAt, local.get(key) || 0)
    }
    const { x, y, z } = c
    const blocked = failAt && failAt >= localAt
    let result = best || c
    if (blocked) result = { x, y, z, failAt }
    else if (!best && (c.contents || c.failAt)) result = { x, y, z }
    else if (result.failAt) { result = { ...result }; delete result.failAt }
    if (m) {
      const [mx, my, mz] = m.split(',').map(Number)
      const mate = { x: mx, y: my, z: mz }
      result = origin && distance(origin, mate) < distance(origin, c)
        ? { ...result, ...mate, mate: { x, y, z } }
        : { ...result, x, y, z, mate }
      view.set(m, result)
    }
    view.set(k, result)
  }
  return view
}

function sharedObservation(ctx, c) {
  return supplyView(ctx, [], null, null, c).get(chestKeyOf(c))
}

function sharedHope(ctx, c, wants) {
  const row = sharedObservation(ctx, c)
  return row ? chestHope({ chests: [row] }, row, wants) : 1
}

function nearest(bot, ctx, wants, radius, skip, origin = bot.entity?.position) {
  if (!origin) return null
  let best = null
  const view = supplyView(ctx, [ctx.home?.chest, ctx.castle?.siteChest, ...localContainers(bot)], bot, origin)
  for (const c of new Set(view.values())) {
    const k = chestKeyOf(c)
    const d = distance(origin, c)
    if (!(d <= radius) || (best && d >= best.d) || skip?.(c, k)) continue
    if (c.mate && skip?.(c.mate, chestKeyOf(c.mate))) continue
    if (!chestHope({ chests: [c] }, c, wants)) continue
    best = { c, k, d }
  }
  return best
}

// A sighting alone is not worth descending more than a chunk section.
function deepSupply(bot, pos) {
  return process.env.BOT_BODY === 'baritone' && bot.entity?.position?.y - pos.y > 16
}

module.exports = { supplyView, sharedObservation, chestMate, lidBlocked, deepSupply, chestKeyOf, chestHope, sharedHope, CHEST_STALE_MS, localContainers, nearest, distance }
