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
function crown(bot, ctx, start, area, seen, cutting, branch = false) {
  const queue = [start]
  const visited = new Set([key(start)])
  const logs = [], leaves = new Map(), debris = []
  let species
  for (const p of queue) {
    const b = bot.blockAt(p)
    if (!branch || !b?.name?.endsWith('_leaves')) seen.add(key(p))
    const type = TREE.exec(b?.name)
    if (b?.diggable === false) return []
    if (type && !branch) {
      if (species && type[1] !== species) return []
      species = type[1]
    } else if (!type && (!loose.has(b?.name) || !inside(area, p) || p.y <= area.minY || debris.length >= 12)) return []
    const props = b.getProperties?.()
    const tracked = !type && receipt(ctx, p, b.name, area.dimension)
    if ((!tracked && isOwnPlaced(ctx, b)) || planned(ctx, p, b.name) || structureOwner(ctx, p, b.name, props) ||
        castle.inFootprint(ctx?.castleShelf, p) || b.isWaterlogged || String(props?.waterlogged) === 'true') return []
    if (!type) debris.push(p)
    else if (type[2] === 'log') {
      // Verify the whole detached crown even when it straddles the
      // horizontal edge. Never follow wood below or above the scan band.
      if (p.y < area.minY || p.y > area.maxY) return []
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
      const other = bot.blockAt(q)
      if (AIR.has(other?.name)) continue
      // In an overlapping canopy, inspect the shell of each bordering
      // leaf for construction, but never follow leaves into another tree.
      if (branch && type?.[2] === 'leaves') {
        if (!TREE.test(other?.name) && !loose.has(other?.name)) return []
        const state = other.getProperties?.()
        if (other.isWaterlogged || String(state?.waterlogged) === 'true' ||
            (other.name.endsWith('_leaves') && String(state?.persistent) !== 'false')) return []
        continue
      }
      if (seen.has(k)) return []
      if ((!TREE.test(other?.name) && !loose.has(other?.name)) || queue.length >= 256) return []
      visited.add(k)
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
  if (branch && !logs.length) return []
  if (!logs.length) {
    if ([...leaves.values()].some(d => d !== 7)) return []
    return debris.concat(queue.filter(p => leaves.has(key(p)) && inside(area, p)))
  }

  // Remnants of a decayed crown can be separated from their leaves.
  // Only a lone log with two complete air layers and a matching wild
  // canopy on the outer shell qualifies. Reject builds and unknown cells.
  if (!branch && queue.length === 1 && start.y >= area.minY + 3 && area.dimension &&
      bot.game?.dimension === area.dimension && ['x', 'y', 'z'].includes(bot.blockAt(start).getProperties?.()?.axis)) {
    let wild = false
    for (let x = -3; x <= 3; x++) for (let y = -3; y <= 3; y++) for (let z = -3; z <= 3; z++) {
      const distance = Math.max(Math.abs(x), Math.abs(y), Math.abs(z))
      if (distance < 2) continue
      const b = bot.blockAt(start.offset(x, y, z))
      if (AIR.has(b?.name)) continue
      if (distance === 2 || b?.name !== species + '_leaves' || b.isWaterlogged) return []
      const props = b.getProperties?.()
      if (String(props?.persistent) !== 'false' || String(props.waterlogged) === 'true' ||
          !(Number(props.distance) >= 1 && Number(props.distance) <= 7)) return []
      wild = true
    }
    if (wild) return [start]
  }

  // Even a single wild leaf can attest its sole supporting log, but
  // proximity alone cannot. Check vertical trunks and forks separately.
  const cuts = logs.filter(p => faces.some(d => {
    const q = p.plus(d)
    return leaves.get(key(q)) === 1 && bot.blockAt(q).name === bot.blockAt(p).name.replace(/_log$/, '_leaves')
  }))
  // Every log left outside must have its own natural leaf evidence.
  // Never rely on a trunk link that this order could remove.
  const supported = new Set(cuts.map(key))
  if (logs.some(p => !inside(area, p) && !supported.has(key(p)))) return []
  const wood = new Map(logs.map(p => [key(p), p]))
  const witnessed = new Set(supported)
  const speciesCount = new Map()
  for (const p of cuts) {
    const name = bot.blockAt(p).name
    speciesCount.set(name, (speciesCount.get(name) || 0) + 1)
  }
  for (const p of cuts) {
    for (const dy of [-1, 1]) {
      const k = key(p.offset(0, dy, 0))
      if (wood.has(k) && !supported.has(k) && bot.blockAt(wood.get(k)).name === bot.blockAt(p).name) {
        // An unreachable endpoint can be skipped. Keep its vertical
        // link until a live scan finds another witness or the endpoint is gone.
        if (cutting?.equals(p)) return []
        cuts.push(wood.get(k))
        supported.add(k)
      }
    }
  }
  // Branch joints can lack their own leaf when the canopy forks. Require
  // same-species leaf-backed wood on opposite sides, with a rise on at
  // least one side. A level row or a projecting beam is not a fork.
  const joints = []
  for (const p of logs) {
    if (supported.has(key(p))) continue
    const name = bot.blockAt(p).name
    if ((speciesCount.get(name) || 0) < 3) continue
    const near = neighbors.filter(d => {
      const q = p.plus(d)
      return supported.has(key(q)) && bot.blockAt(q).name === name
    })
    const rises = d => {
      if (d.y !== 1 || (!d.x && !d.z)) return false
      const base = p.offset(d.x, 0, d.z)
      if (!wood.has(key(base))) return true
      // Cherry forks also rise from both ends of a short horizontal joint.
      // Both tips must carry their own matching natural leaves.
      const opposite = p.offset(-d.x, 1, -d.z)
      if (name === 'cherry_log' && [p.plus(d), opposite].every(q => witnessed.has(key(q)) &&
          bot.blockAt(q).name === name && bot.blockAt(q).getProperties?.()?.axis === 'y')) return true
      // A trunk can continue through the joint. Require upright wood
      // both above and below, never just a post on top of a level beam.
      return [-1, 0, 1].every(dy => {
        const q = base.offset(0, dy, 0)
        return supported.has(key(q)) && bot.blockAt(q).name === name && bot.blockAt(q).getProperties?.()?.axis === 'y'
      })
    }
    const fork = near.some(d => rises(d) && near.some(e =>
      e.x === -d.x && e.z === -d.z && e.y >= 0 &&
      (witnessed.has(key(p.plus(d))) || witnessed.has(key(p.plus(e))))))
    if (!fork) continue
    if (cutting && near.some(d => p.plus(d).equals(cutting))) return []
    joints.push(p)
  }
  for (const p of joints) { supported.add(key(p)); cuts.push(p) }
  // Leave the evidence until last. Re-read distances after each cut.
  // An isolated bare log can touch the crown diagonally. Preserve it,
  // but do not let it veto the separate, leaf-supported trunk.
  for (const p of logs) {
    if (!supported.has(key(p)) && faces.some(d => !AIR.has(bot.blockAt(p.plus(d))?.name))) return []
  }
  return cuts.length ? debris.concat(cuts.reverse().filter(p => inside(area, p))) : []
}

function survey(bot, ctx, area, fragments = []) {
  const seen = new Set()
  const groups = []
  const add = group => { if (group.length) groups.push(group) }
  try {
    const candidates = seeds(bot, area)
    for (const p of [...candidates, ...fragments]) {
      if (!inside(area, p) || seen.has(key(p))) continue
      add(crown(bot, ctx, p, area, seen))
    }
    const checked = new Set(groups.flat().map(key))
    for (const p of candidates) {
      if (!inside(area, p) || checked.has(key(p)) || !bot.blockAt(p)?.name?.endsWith('_log')) continue
      add(crown(bot, ctx, p, area, checked, null, true))
    }
  } catch (_) { return [] }
  // Split starting points, retaining the scaffold and witness order within
  // each crown. A directly addressed bot still visits every group.
  const names = (process.env.BOT_FLEET || '').split(',').map(s => s.trim()).filter(Boolean)
  const slot = names.indexOf(bot.username)
  if (slot > 0 && process.env.BOT_STANDALONE !== '1') {
    groups.push(...groups.splice(0, Math.floor(slot * groups.length / names.length)))
  }
  return groups.flat()
}

function safe(bot, ctx, pos, area) {
  try {
    const { x, y, z } = pos
    if (![x, y, z].every(Number.isSafeInteger) || cellOccupied(bot, x, y + 1, z) || cellOccupiedByMob(bot, x, y + 1, z)) return false
    if (!inside(area, pos)) return false
    const includes = branch => crown(bot, ctx, pos, area, new Set(), pos, branch).some(p => p.equals(pos))
    if (!includes(false) && !includes(true)) return false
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
