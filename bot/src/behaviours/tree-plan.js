'use strict'

const Vec3 = require('vec3')
const { GATE, penX } = require('../farm-plan')
const { BUILT_ONLY } = require('./util')
const { isSaplingName } = require('./harvest')

const LOG = /^(oak|birch|spruce|jungle|dark_oak|acacia|mangrove|cherry|pale_oak)_log$/
const SOIL = new Set(['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'mud', 'moss_block'])
const passable = name => /^(air|cave_air|short_grass|tall_grass|snow|fern)$/.test(name) || isSaplingName(name)
const neighbors = []
for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
  if (x || y || z) neighbors.push(new Vec3(x, y, z))
}

function plantingCell(bot, low, rock) {
  for (let dy = 1; dy <= 40; dy++) {
    const p = low.offset(0, -dy, 0)
    const name = bot.blockAt(p)?.name
    if (SOIL.has(name)) return p.offset(0, 1, 0)
    if (!passable(name) && !name?.endsWith('_leaves')) {
      if (/^(stone|andesite|diorite|granite|gravel|sand)$/.test(name)) rock.push(p)
      break
    }
  }
  return null
}

// Try a nearby grass patch only beside exposed natural stone or sand.
// Paving, structures and unloaded surfaces never nominate a fallback.
function nearbyGrass(bot, ground, gate = false) {
  for (let r = 1; r <= (gate ? 9 : 4); r++) {
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
      if (Math.ceil(Math.hypot(dx, dz)) !== r) continue
      if (gate && (dz > -4 || Math.abs(dx) < 4)) continue
      const cell = ground.offset(dx, 1, dz)
      if (bot.blockAt(cell.offset(0, -1, 0))?.name !== 'grass_block') continue
      const name = bot.blockAt(cell)?.name
      if (isSaplingName(name)) return cell
      if (name !== 'air' || [1, 2, 3, 4].some(dy => bot.blockAt(cell.offset(0, dy, 0))?.name !== 'air')) continue
      if (neighbors.some(d => BUILT_ONLY.test(bot.blockAt(cell.plus(d))?.name))) continue
      return cell
    }
  }
  return null
}

// A restart can leave a lone side branch after the trunk is gone.
// Require direct natural leaf support on multiple faces and no beam contact.
function detachedBranch(bot, p, leaves) {
  if (bot.blockAt(p.offset(0, -1, 0))?.name !== 'air') return false
  let count = 0
  for (const d of neighbors) {
    if (d.norm() !== 1) continue
    const block = bot.blockAt(p.plus(d))
    if (block?.name === 'air') continue
    if (block?.name !== leaves) return false
    const props = block.getProperties?.()
    if (String(props?.persistent) !== 'false' || Number(props.distance) !== 1 || block.isWaterlogged) return false
    count++
  }
  return count >= 2
}

// Trace wood, never leaves. Rising diagonal forks belong to a tree, while
// merely sharing a canopy with the next trunk does not make it a target.
function trace(bot, seed, checked, gate) {
  const name = bot.blockAt(seed)?.name
  if (!LOG.test(name)) return null
  const leaves = name.replace(/_log$/, '_leaves')
  const logs = [seed], roots = []
  const seen = new Set([String(seed)])
  let wild = false, built = false
  for (const p of logs) {
    checked.add(String(p))
    const b = bot.blockAt(p)
    if (b?.diggable === false || b?.isWaterlogged) return null
    const under = bot.blockAt(p.offset(0, -1, 0))?.name
    if (SOIL.has(under)) roots.push(p)
    else if (under !== name && !passable(under) && !under?.endsWith('_leaves')) built = true
    for (const d of neighbors) {
      const q = p.plus(d)
      const block = bot.blockAt(q)
      if (!block) return null
      if (block.name === name) {
        const k = String(q)
        if (seen.has(k)) continue
        if (checked.has(k) || logs.length >= 256) return null
        seen.add(k)
        logs.push(q)
      } else if (d.norm() === 1) {
        // A field supply chest beside a rooted trunk can outlive
        // banking. Keep the structure veto on floating wood and on beams.
        const fieldChest = block.name === 'chest' && d.y === 0 && SOIL.has(under)
        if (gate && p === seed && q.equals(gate) && block.name.endsWith('_fence_gate')) continue
        if (!fieldChest && (BUILT_ONLY.test(block.name) || /_(sign|banner)$/.test(block.name))) built = true
        if (block.name !== leaves) continue
        const props = block.getProperties?.()
        if (String(props?.persistent) === 'true' || String(props?.waterlogged) === 'true') built = true
        else if (props?.distance == null || Number(props.distance) === 1) wild = true
      }
    }
  }
  if (built) return null
  // Two rooted crowns touching through branches are ambiguous. A compact
  // 2x2 trunk of the large species is one tree, including partially cut bases.
  if (roots.length > 1 && (!/^(dark_oak|pale_oak|jungle|spruce)_log$/.test(name) ||
      roots.some(p => roots.some(q => Math.abs(p.x - q.x) > 1 || Math.abs(p.z - q.z) > 1)))) return null
  logs.sort((a, b) => b.y - a.y)
  const low = logs.at(-1)
  if (low.y === logs[0].y) {
    if (logs.length > 1 || roots.length) return null
    if (['x', 'z'].includes(bot.blockAt(low).getProperties?.()?.axis) && !detachedBranch(bot, low, leaves)) return null
  }
  // A branch can hang over a fence or another tree. Prefer the longest
  // free column with plantable ground, regardless of the initial seed.
  let stump = roots[0] || null
  if (!stump) {
    const columns = new Map(), rock = []
    for (const p of logs) {
      const key = p.x + ',' + p.z
      columns.set(key, { p, count: (columns.get(key)?.count || 0) + 1 })
    }
    for (const { p } of [...columns.values()].sort((a, b) => b.count - a.count || a.p.y - b.p.y)) {
      const candidate = plantingCell(bot, p, rock)
      if (candidate && isSaplingName(bot.blockAt(candidate)?.name)) {
        stump = candidate
        break
      }
      stump ||= candidate
    }
    if (wild && !stump && rock.length) stump = nearbyGrass(bot, rock[0])
  }
  if (!wild && !(stump && isSaplingName(bot.blockAt(stump)?.name) &&
      logs.every(p => p.x === low.x && p.z === low.z))) return null
  return { logs, stump, name, floating: !roots.length }
}

function planTree(bot, pos) {
  if (!pos || !bot?.blockAt) return null
  return trace(bot, new Vec3(pos.x, pos.y, pos.z).floored(), new Set())
}

// Only the inner threshold of a known pasture gets the gate exception.
// Demand a straight, rooted trunk and a natural crown, never a joined beam.
function gateTree(bot, fb) {
  if (!fb?.pasture || !fb.site || !bot.blockAt) return null
  const gate = new Vec3(fb.site.x + penX(fb, GATE.dx), fb.site.y, fb.site.z + GATE.dz)
  if (!(bot.entity?.position?.distanceTo?.(gate) <= 15) || !bot.blockAt(gate)?.name.endsWith('_fence_gate')) return null
  const root = gate.offset(0, 0, 1)
  const tree = trace(bot, root, new Set(), gate)
  if (!tree || tree.floating || tree.logs.length < 3 || tree.logs.some(p =>
    p.x !== root.x || p.z !== root.z || bot.blockAt(p).getProperties?.()?.axis !== 'y')) return null
  const crown = bot.blockAt(tree.logs[0].offset(0, 1, 0))
  const props = crown?.getProperties?.()
  if (crown?.name !== tree.name.replace(/_log$/, '_leaves') ||
      String(props?.persistent) !== 'false' || Number(props.distance) !== 1) return null
  tree.stump = nearbyGrass(bot, gate.offset(0, -1, 0), true)
  tree.entrance = [-1, 0, 1].map(dz => gate.offset(0, 1, dz))
  return tree
}

function findFloating(bot, radius = 20, skip = () => false, center) {
  if (!bot?.entity?.position || !bot.findBlocks || !bot.blockAt) return null
  const matching = Object.entries(bot.registry?.blocksByName || {}).filter(([name]) => LOG.test(name)).map(([, b]) => b.id)
  if (!matching.length) return null
  const here = center || bot.entity.position.floored()
  const limit = Math.min(center ? 44 : 32, radius)
  const point = here.offset(0, 12, 0)
  const maxDistance = Math.ceil(Math.hypot(limit, 20))
  const checked = new Set()
  let fallback = null
  for (const p of bot.findBlocks({ point, maxDistance, matching, count: center ? 2048 : 256 }) || []) {
    if (checked.has(String(p)) || Math.abs(p.y - point.y) > 20 || Math.hypot(p.x - here.x, p.z - here.z) > limit) continue
    // A trunk needs a break below it. Skip ordinary bases and all its
    // continuous middle logs before tracing any fork or floating remnant.
    const below = bot.blockAt(p.offset(0, -1, 0))?.name
    if (!passable(below) && !below?.endsWith('_leaves')) continue
    const plan = trace(bot, p, checked)
    if (!plan?.floating || skip(plan)) continue
    if (plan.stump) return plan
    fallback ||= plan
  }
  return fallback
}

module.exports = { planTree, findFloating, gateTree }
