'use strict'

const Vec3 = require('vec3')
const castle = require('../castle')
const { cellOccupied, cellOccupiedByMob } = require('../cell-occupancy')
const { planned } = require('../litter')
const { isOwnPlaced, structureOwner, denyReason } = require('./util')

const TREE = /^(oak|birch|spruce|jungle|dark_oak|acacia|mangrove|cherry|pale_oak)_(log|leaves)$/
const AIR = new Set(['air', 'cave_air'])
const key = p => `${p.x},${p.y},${p.z}`
const inside = (a, p) => p.x >= a.minX && p.x <= a.maxX && p.y >= a.minY && p.y <= a.maxY && p.z >= a.minZ && p.z <= a.maxZ
const neighbors = []
for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
  if (x || y || z) neighbors.push(new Vec3(x, y, z))
}

const faces = neighbors.filter(d => d.norm() === 1)

function seeds(bot, a) {
  if (![a.minX, a.minY, a.minZ, a.maxX, a.maxY, a.maxZ].every(Number.isSafeInteger)) return []
  const size = new Vec3(a.maxX - a.minX + 1, a.maxY - a.minY + 1, a.maxZ - a.minZ + 1)
  if (![size.x, size.y, size.z].every(n => Number.isInteger(n) && n > 0 && n <= 64)) return []
  const count = size.x * size.y * size.z
  const matching = Object.entries(bot.registry?.blocksByName || {}).filter(([name]) => TREE.test(name)).map(([, b]) => b.id)
  if (matching.length && bot.findBlocks) {
    const point = new Vec3(a.minX, a.minY, a.minZ).plus(size.scaled(0.5)).floored()
    return bot.findBlocks({ point, maxDistance: Math.ceil(size.norm() / 2), matching, count })
  }
  const out = []
  for (let x = a.minX; x <= a.maxX; x++) for (let z = a.minZ; z <= a.maxZ; z++) for (let y = a.minY; y <= a.maxY; y++) {
    const p = new Vec3(x, y, z)
    if (TREE.test(bot.blockAt(p)?.name)) out.push(p)
  }
  return out
}

// A disconnected crown must have a fully loaded air shell, even across
// the order boundary. Any other material (including diagonal contacts,
// supports, signs and persistent foliage) disqualifies the whole cluster.
function crown(bot, ctx, start, area, seen) {
  const queue = [start]
  const visited = new Set([key(start)])
  const logs = [], leaves = new Map()
  let species
  for (const p of queue) {
    seen.add(key(p))
    const b = bot.blockAt(p)
    const type = TREE.exec(b?.name)
    if (!type || (species && type[1] !== species) || b.diggable === false) return []
    species = type[1]
    const props = b.getProperties?.()
    if (isOwnPlaced(ctx, b) || planned(ctx, p, b.name) || structureOwner(ctx, p, b.name, props) ||
        castle.inFootprint(ctx?.castleShelf, p) || b.isWaterlogged || String(props?.waterlogged) === 'true') return []
    if (type[2] === 'log') {
      if (!inside(area, p)) return []
      logs.push(p)
    } else {
      const distance = Number(props?.distance)
      if (String(props?.persistent) !== 'false' || !Number.isInteger(distance) || distance < 1 || distance > 7) return []
      leaves.set(key(p), distance)
    }
    for (const delta of neighbors) {
      const q = p.plus(delta)
      const k = key(q)
      if (visited.has(k)) continue
      // Already examined from another seed and rejected. Do not flood
      // the same large, connected forest once per log or leaf.
      if (seen.has(k)) return []
      visited.add(k)
      const other = bot.blockAt(q)
      if (AIR.has(other?.name)) continue
      if (!TREE.test(other?.name) || queue.length >= 256) return []
      queue.push(q)
    }
  }

  if (!logs.length) {
    if ([...leaves.values()].some(d => d !== 7)) return []
    return queue.filter(p => inside(area, p))
  }

  // Even a single wild leaf can attest its sole supporting log, but
  // proximity alone cannot. Bare wood must be part of a vertical trunk,
  // never a beam reaching sideways from an otherwise valid remnant.
  const cuts = logs.filter(p => faces.some(d => leaves.get(key(p.plus(d))) === 1))
  const supported = new Set(cuts.map(key))
  const wood = new Map(logs.map(p => [key(p), p]))
  for (const p of cuts) {
    for (const dy of [-1, 1]) {
      const k = key(p.offset(0, dy, 0))
      if (wood.has(k) && !supported.has(k)) {
        cuts.push(wood.get(k))
        supported.add(k)
      }
    }
  }
  // Leave the evidence until last. Re-read distances after each cut.
  return cuts.length === logs.length ? cuts.reverse() : []
}

function survey(bot, ctx, area) {
  const seen = new Set()
  const out = []
  try {
    for (const p of seeds(bot, area)) {
      if (!inside(area, p) || seen.has(key(p))) continue
      out.push(...crown(bot, ctx, p, area, seen))
    }
  } catch (_) { return [] }
  return out
}

function safe(bot, ctx, pos, area) {
  try {
    const { x, y, z } = pos
    if (![x, y, z].every(Number.isSafeInteger) || cellOccupied(bot, x, y + 1, z) || cellOccupiedByMob(bot, x, y + 1, z)) return false
    if (!inside(area, pos) || !crown(bot, ctx, pos, area, new Set()).some(p => p.equals(pos))) return false
    const block = bot.blockAt(pos)
    if (!TREE.test(block?.name)) return false
    const reason = denyReason(bot, block, ctx)
    // As in deforest, a detached log can fail the ordinary rooted-tree
    // test. The complete isolated crown check above owns that proof.
    return !reason || (reason === 'protected' && block.name.endsWith('_log'))
  } catch (_) { return false }
}

module.exports = { survey, safe }
