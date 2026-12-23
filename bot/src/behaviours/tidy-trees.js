'use strict'

const Vec3 = require('vec3')
const castle = require('../castle')
const { cellOccupied, cellOccupiedByMob } = require('../cell-occupancy')
const { planned } = require('../litter')
const { isOwnPlaced, structureOwner, denyReason } = require('./util')

const TREE = /^(oak|birch|spruce|jungle|dark_oak|acacia|mangrove|cherry|pale_oak)_(log|leaves)$/
const loose = new Set(['dirt', 'coarse_dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack'])
const AIR = new Set(['air', 'cave_air'])
const key = p => `${p.x},${p.y},${p.z}`
const inside = (a, p) => p.x >= a.minX && p.x <= a.maxX && p.y >= a.minY && p.y <= a.maxY && p.z >= a.minZ && p.z <= a.maxZ
const neighbors = []
for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
  if (x || y || z) neighbors.push(new Vec3(x, y, z))
}

const faces = neighbors.filter(d => d.norm() === 1)

function receipt(ctx, p, name, dimension) {
  return ctx.litter?.some(e => e.x === p.x && e.y === p.y && e.z === p.z && e.name === name && e.dim === dimension)
}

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
// signs and persistent foliage) disqualifies the whole cluster except
// for small irregular remnants of dirt and cobble scaffolding.
function crown(bot, ctx, start, area, seen, cutting) {
  const queue = [start]
  const visited = new Set([key(start)])
  const logs = [], leaves = new Map(), debris = []
  let species
  for (const p of queue) {
    seen.add(key(p))
    const b = bot.blockAt(p)
    const type = TREE.exec(b?.name)
    if (b?.diggable === false) return []
    if (type) {
      if (species && type[1] !== species) return []
      species = type[1]
    } else if (!loose.has(b?.name) || !inside(area, p) || p.y <= area.minY || debris.length >= 12) return []
    const props = b.getProperties?.()
    const tracked = !type && receipt(ctx, p, b.name, area.dimension)
    if ((!tracked && isOwnPlaced(ctx, b)) || planned(ctx, p, b.name) || structureOwner(ctx, p, b.name, props) ||
        castle.inFootprint(ctx?.castleShelf, p) || b.isWaterlogged || String(props?.waterlogged) === 'true') return []
    if (!type) debris.push(p)
    else if (type[2] === 'log') {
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
      if ((!TREE.test(other?.name) && !loose.has(other?.name)) || queue.length >= 256) return []
      queue.push(q)
    }
  }

  // Leave level beams and platforms intact. Peel loose material first
  // so a live recheck can still use the leaves as evidence for the logs.
  const material = new Set(debris.map(key))
  const inRow = p => faces.some(d => !d.y && material.has(key(p.plus(d))))
  if ((debris.length > 2 || debris.some(inRow)) && debris.every(p => p.y === debris[0].y)) return []
  if (debris.some(p => [[1, 0], [0, 1], [1, 1]].every(([x, z]) => material.has(key(p.offset(x, 0, z)))))) return []
  // Start with connected rows. Removing the last raised piece first
  // would turn the rest into a protected beam on the very next recheck.
  debris.sort((a, b) => Number(inRow(b)) - Number(inRow(a)) || b.y - a.y)
  if (!logs.length) {
    if ([...leaves.values()].some(d => d !== 7)) return []
    return debris.concat(queue.filter(p => leaves.has(key(p)) && inside(area, p)))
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
        // An unreachable endpoint can be skipped. Keep its vertical
        // link until a live scan finds another witness or the endpoint is gone.
        if (cutting?.equals(p)) return []
        cuts.push(wood.get(k))
        supported.add(k)
      }
    }
  }
  // Leave the evidence until last. Re-read distances after each cut.
  // An isolated bare log can touch the crown diagonally. Preserve it,
  // but do not let it veto the separate, leaf-supported trunk.
  for (const p of logs) {
    if (!supported.has(key(p)) && faces.some(d => !AIR.has(bot.blockAt(p.plus(d))?.name))) return []
  }
  return cuts.length ? debris.concat(cuts.reverse()) : []
}

function survey(bot, ctx, area, fragments = []) {
  const seen = new Set()
  const out = []
  try {
    for (const p of [...seeds(bot, area), ...fragments]) {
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
    if (!inside(area, pos) || !crown(bot, ctx, pos, area, new Set(), pos).some(p => p.equals(pos))) return false
    const block = bot.blockAt(pos)
    if (loose.has(block?.name)) return !require('./flat').shaveDenied(bot, ctx, block, true)
    if (!TREE.test(block?.name)) return false
    const reason = denyReason(bot, block, ctx)
    // As in deforest, a detached log can fail the ordinary rooted-tree
    // test. The complete isolated crown check above owns that proof.
    return !reason || (reason === 'protected' && block.name.endsWith('_log'))
  } catch (_) { return false }
}

module.exports = { survey, safe, loose, receipt }
