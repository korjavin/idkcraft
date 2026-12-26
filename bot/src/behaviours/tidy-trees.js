'use strict'

const Vec3 = require('vec3')
const castle = require('../castle')
const { cellOccupied, cellOccupiedByMob } = require('../cell-occupancy')
const { planned } = require('../litter')
const { isOwnPlaced, structureOwner, denyReason } = require('./util')

const TREE = /^(oak|birch|spruce|jungle|dark_oak|acacia|mangrove|cherry|pale_oak)_(log|leaves)$/
const loose = new Set(['dirt', 'coarse_dirt', 'stone', 'andesite', 'diorite', 'granite', 'cobblestone', 'cobbled_deepslate', 'netherrack'])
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
    } else if (!type && (!loose.has(b?.name) || !inside(area, p) || p.y <= area.minY || debris.length >= 48)) return []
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
      // A cherry branch can graze an oak diagonally. Never treat
      // the oak as a witness or include it in the branch.
      if (branch && b.name === 'oak_log' && other?.name === 'cherry_log' && delta.norm() > 1) return []
      if (branch && b.name === 'cherry_log' && other?.name === 'oak_log' && delta.norm() > 1 &&
          other.getProperties?.()?.axis === 'y') continue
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
  // A platform in the middle of a large suspended crown used to
  // veto every branch and every other level. Preserve its entire plane.
  const decks = new Set(debris.filter(p => [[1, 0], [0, 1], [1, 1]].every(([x, z]) =>
    material.has(key(p.offset(x, 0, z))))).map(p => p.y))
  const walls = new Set()
  for (const p of debris) for (const [x, z] of [[1, 0], [0, 1]]) {
    const panel = [p, p.offset(x, 0, z), p.offset(0, 1, 0), p.offset(x, 1, z)].map(key)
    if (panel.every(k => material.has(k))) for (const k of panel) walls.add(k)
  }
  if (walls.size || decks.size || debris.length > 12) {
    // Only expand the small-fragment rule with independent evidence
    // of a detached natural crown across multiple heights.
    const witnessed = logs.filter(p => faces.some(d => leaves.get(key(p.plus(d))) === 1 &&
      bot.blockAt(p.plus(d)).name === bot.blockAt(p).name.replace(/_log$/, '_leaves')))
    if (!witnessed.length || leaves.size < 8) return []
    // Keep peeling the last leaf-backed wood after the other heights
    // are gone, but grant no further scaffold cuts on that evidence.
    if (new Set(witnessed.map(p => p.y)).size < 2) debris.length = 0
    for (let i = debris.length - 1; i >= 0; i--) {
      if (decks.has(debris[i].y) || walls.has(key(debris[i]))) debris.splice(i, 1)
    }
  }
  if ((debris.length > 2 || debris.some(inRow)) && debris.every(p => p.y === debris[0].y)) return []
  // Start with connected rows. Removing the last raised piece first
  // would turn the rest into a protected beam on the very next recheck.
  debris.sort((a, b) => Number(inRow(b)) - Number(inRow(a)) || b.y - a.y)
  if (branch && !logs.length) return []
  if (!logs.length) {
    if ([...leaves.values()].some(d => d !== 7)) return []
    return debris.concat(queue.filter(p => leaves.has(key(p)) && inside(area, p)))
  }

  // An upright trunk can remain after every leaf has decayed. Verify
  // three clear layers around the whole shaft on each cut. Horizontal
  // logs still need a matching wild canopy on the outer shell.
  if (!branch && queue.length === logs.length && area.dimension && bot.game?.dimension === area.dimension &&
      logs.every(p => p.x === start.x && p.z === start.z && inside(area, p) && p.y >= area.minY + 3)) {
    logs.sort((a, b) => b.y - a.y)
    const upright = logs.every(p => bot.blockAt(p).getProperties?.()?.axis === 'y')
    if (!upright && (logs.length !== 1 || !['x', 'z'].includes(bot.blockAt(start).getProperties?.()?.axis))) return []
    let wild = false
    const low = logs.at(-1).y, high = logs[0].y
    for (let x = -3; x <= 3; x++) for (let y = low - 3; y <= high + 3; y++) for (let z = -3; z <= 3; z++) {
      const distance = Math.max(Math.abs(x), Math.abs(z), low - y, y - high)
      if (distance < 2) continue
      const b = bot.blockAt(new Vec3(start.x + x, y, start.z + z))
      if (AIR.has(b?.name)) continue
      if (distance === 2 || b?.name !== species + '_leaves' || b.isWaterlogged) return []
      const props = b.getProperties?.()
      if (String(props?.persistent) !== 'false' || String(props.waterlogged) === 'true' ||
          !(Number(props.distance) >= 1 && Number(props.distance) <= 7)) return []
      wild = true
    }
    return upright || wild ? logs : []
  }

  // Even a single wild leaf can attest its sole supporting log, but
  // proximity alone cannot. Check vertical trunks and forks separately.
  const cuts = logs.filter(p => faces.some(d => {
    const q = p.plus(d)
    return leaves.get(key(q)) === 1 && bot.blockAt(q).name === bot.blockAt(p).name.replace(/_log$/, '_leaves')
  }))
  // Outer leaves from another canopy can fill every face of a suspended
  // trunk. Require a matching wild leaf one step beyond a direct leaf,
  // keep the evidence overhead and recheck the air gap after each cut.
  if (!cuts.length && branch && !debris.length && logs.every(p => inside(area, p) &&
      p.x === start.x && p.z === start.z && bot.blockAt(p).name === bot.blockAt(start).name &&
      bot.blockAt(p).getProperties?.()?.axis === 'y')) {
    logs.sort((a, b) => a.y - b.y)
    const cap = logs.at(-1), leafName = bot.blockAt(cap).name.replace(/_log$/, '_leaves')
    const direct = faces.map(d => cap.plus(d)).filter(q => leaves.get(key(q)) === 1)
    if (direct.length >= 2 && [1, 2, 3].every(n => AIR.has(bot.blockAt(logs[0].offset(0, -n, 0))?.name)) &&
        direct.some(q => faces.some(d => {
          const p = q.plus(d)
          return leaves.get(key(p)) === 2 && bot.blockAt(p).name === leafName
        }))) return !cutting || cutting.equals(logs[0]) ? logs : []
  }
  // Every log left outside must have its own natural leaf evidence.
  // Never rely on a trunk link that this order could remove.
  const supported = new Set(cuts.map(key))
  const wood = new Map(logs.map(p => [key(p), p]))
  if (branch && !debris.length && cuts.length >= 3 && logs.some(p => !inside(area, p)) &&
      logs.every(p => bot.blockAt(p).name === 'cherry_log' && p.y >= area.minY + 3)) {
    // At an order boundary each outside stem must keep its own leafy
    // top. A bare junction inside can bridge two such rising stems.
    const capped = p => {
      for (let dy = 0; dy <= 2 && wood.has(key(p)); dy++, p = p.offset(0, 1, 0)) {
        if (supported.has(key(p))) return true
      }
      return false
    }
    const bare = logs.filter(p => !capped(p))
    const joint = p => inside(area, p) && neighbors.some(d => d.y === 1 && (d.x || d.z) && capped(p.plus(d)) &&
      neighbors.some(e => e.y >= 0 && capped(p.plus(e)) && e.x * d.x + e.z * d.z <= 0))
    if (bare.every(joint) && require('./tree-plan').planTree(bot, start)?.floating) {
      const order = logs.filter(p => inside(area, p)).sort((a, b) => Number(capped(a)) - Number(capped(b)) || a.y - b.y)
      if (cutting && (bare.length && capped(cutting) || wood.has(key(cutting.offset(0, -1, 0))))) return []
      return order
    }
  }
  if (logs.some(p => !inside(area, p) && !supported.has(key(p)))) return []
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

  // A cherry branch can turn up twice in a staircase. A single bare
  // end below the first turn must come off before its leafy witnesses.
  for (const p of logs) {
    if (supported.has(key(p)) || bot.blockAt(p).name !== 'cherry_log') continue
    const axis = bot.blockAt(p).getProperties?.()?.axis
    if (axis !== 'x' && axis !== 'z') continue
    const touching = faces.filter(d => !AIR.has(bot.blockAt(p.plus(d))?.name))
    if (touching.length !== 1 || !touching[0][axis]) continue
    const d = touching[0], elbow = p.plus(d)
    const matches = (q, direction) => wood.has(key(q)) && bot.blockAt(q).name === 'cherry_log' &&
      bot.blockAt(q).getProperties?.()?.axis === direction
    if (!matches(elbow, axis)) continue
    const rise = elbow.offset(0, 1, 0), top = rise.offset(0, 1, 0)
    const bend = top.plus(d), end = bend.plus(d), tip = end.offset(0, 1, 0)
    const witnesses = [rise, top, bend, end, tip]
    if (!witnesses.every(q => witnessed.has(key(q)) && matches(q, q === bend || q === end ? axis : 'y'))) continue
    if (cutting && (elbow.equals(cutting) || witnesses.some(q => q.equals(cutting)))) return []
    supported.add(key(p))
    cuts.push(p)
  }
  // Leave the evidence until last. Re-read distances after each cut.
  // An isolated bare log can touch the crown diagonally. Preserve it,
  // but do not let it veto the separate, leaf-supported trunk.
  for (const p of logs) {
    if (!supported.has(key(p)) && faces.some(d => !AIR.has(bot.blockAt(p.plus(d))?.name))) return []
  }
  return cuts.length ? debris.concat(cuts.reverse().filter(p => inside(area, p))) : []
}

// A branch with air below can still be connected to a rooted trunk
// above the scan band. This only filters the report, never grants a dig.
function rooted(bot, start, known) {
  const name = bot.blockAt(start)?.name
  const queue = [start], seen = new Set([key(start)])
  for (const p of queue) {
    if (known.has(key(p)) || /^(grass_block|dirt|podzol|rooted_dirt|moss_block|mycelium)$/.test(bot.blockAt(p.offset(0, -1, 0))?.name)) {
      for (const k of seen) known.add(k)
      return true
    }
    for (const d of neighbors) {
      const q = p.plus(d), k = key(q)
      if (seen.has(k) || queue.length >= 128 || bot.blockAt(q)?.name !== name) continue
      seen.add(k)
      queue.push(q)
    }
  }
  return false
}

// A growing cherry can surround the last upright piece of an older oak.
// Check the exposed end first so the two wild oak leaves flanking the
// live branch remain available for the next cut and for interrupted jobs.
function clippedOak(bot, ctx, base, area) {
  if (bot.blockAt(base)?.name !== 'oak_log' || base.y < area.minY + 3 ||
      ![1, 2, 3].every(n => AIR.has(bot.blockAt(base.offset(0, -n, 0))?.name))) return []
  const above = base.offset(0, 1, 0)
  const logs = bot.blockAt(above)?.name === 'oak_log' ? [above, base] : [base]
  const wild = new Set()
  for (const p of logs) {
    if (!inside(area, p) || bot.blockAt(p).getProperties?.()?.axis !== 'y') return []
    for (const d of [...neighbors, new Vec3(0, 0, 0)]) {
      const q = p.plus(d), b = bot.blockAt(q)
      if (AIR.has(b?.name)) continue
      const props = b?.getProperties?.()
      if (!b || b.diggable === false || isOwnPlaced(ctx, b) || planned(ctx, q, b.name) ||
          structureOwner(ctx, q, b.name, props) || castle.inFootprint(ctx?.castleShelf, q) ||
          b.isWaterlogged || String(props?.waterlogged) === 'true') return []
      if (logs.some(o => o.equals(q)) || b.name === 'cherry_log') continue
      if (!['oak_leaves', 'cherry_leaves'].includes(b.name) || String(props?.persistent) !== 'false' ||
          !(Number(props.distance) >= 1 && Number(props.distance) <= 7)) return []
      if (Number(props.distance) === 1) wild.add(key(q))
    }
    if (faces.filter(d => wild.has(key(p.plus(d)))).length < 2) return []
  }
  for (const d of faces) {
    if (d.y) continue
    const stem = base.plus(d)
    if (!logs.every(p => bot.blockAt(p.plus(d))?.name === 'cherry_log' &&
        bot.blockAt(p.plus(d)).getProperties?.()?.axis === 'y')) continue
    if ([-1, 1].every(n => {
      const q = stem.offset(d.z * n, 0, d.x * n)
      return wild.has(key(q)) && bot.blockAt(q).name === 'oak_leaves'
    }) && rooted(bot, stem, new Set())) return logs
  }
  return []
}

function survey(bot, ctx, area, fragments = [], groupOf) {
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
      if (!inside(area, p) || checked.has(key(p))) continue
      const oak = clippedOak(bot, ctx, p, area)
      for (const q of oak) checked.add(key(q))
      add(oak)
    }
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
  if (groupOf) for (const group of groups) for (const p of group) groupOf.set(p, group[0])
  return groups.flat()
}

function safe(bot, ctx, pos, area) {
  try {
    const { x, y, z } = pos
    if (![x, y, z].every(Number.isSafeInteger) || cellOccupied(bot, x, y + 1, z) || cellOccupiedByMob(bot, x, y + 1, z)) return false
    if (!inside(area, pos)) return false
    const includes = branch => crown(bot, ctx, pos, area, new Set(), pos, branch).some(p => p.equals(pos))
    if (!includes(false) && !includes(true)) {
      const below = pos.offset(0, -1, 0)
      const base = bot.blockAt(below)?.name === 'oak_log' ? below : pos
      if (!clippedOak(bot, ctx, base, area)[0]?.equals(pos)) return false
    }
    const block = bot.blockAt(pos)
    if (loose.has(block?.name)) return !require('./flat').shaveDenied(bot, ctx, block, true)
    if (!TREE.test(block?.name)) return false
    const reason = denyReason(bot, block, ctx)
    // As in deforest, a detached log can fail the ordinary rooted-tree
    // test. The complete isolated crown check above owns that proof.
    return !reason || (reason === 'protected' && block.name.endsWith('_log'))
  } catch (_) { return false }
}

module.exports = { survey, safe, loose, receipt, rooted }
