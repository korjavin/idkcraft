'use strict'

// A crown may brush the timber façade, so treating every connected log
// as tree would take part of the castle with it. Stop at verified plan
// surfaces. Require a loaded air gap from all other supports.
const Vec3 = require('vec3')
const castle = require('../castle')
const { isOwnPlaced, structureOwner, inHouseFootprint } = require('./util')
const { cellOccupied, cellOccupiedByMob } = require('../cell-occupancy')
const tree = /^(oak|birch|spruce|jungle|dark_oak|acacia|mangrove|cherry|pale_oak)_(log|leaves)$/
const air = b => b?.name === 'air' || b?.name === 'cave_air'
const key = p => [p.x, p.y, p.z].join(',')
const around = []
for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
  if (x || y || z) around.push(new Vec3(x, y, z))
}
const faces = around.filter(d => d.norm() === 1)

function wild(b) {
  const prop = b?.getProperties?.()
  return String(prop?.persistent) === 'false' && Number(prop.distance) >= 1 && Number(prop.distance) <= 7
}

function inspect(bot, ctx, st, start, previous) {
  const cells = new Map(), leaves = new Set(), logs = []
  const { site, rot, blueprintVersion: v } = st
  const at = castle.absPlan(site, rot, v).at
  const decor = castle.decorPlan(site, rot, v).at
  const queue = [start], seen = new Set([key(start)])
  let species
  for (const p of queue) {
    const b = bot.blockAt(p), k = key(p)
    const type = tree.exec(b?.name)
    if (!type || (species && type[1] !== species) || b.diggable === false || isOwnPlaced(ctx, b) ||
        p.y < site.y + 2 || p.y > site.y + castle.siteTop(v) || !castle.inFootprint(st, p) ||
        inHouseFootprint(ctx.home, p) || structureOwner(ctx, p, b.name, b.getProperties?.()) ||
        at.has(k) || decor.has(k) || b.isWaterlogged || String(b.getProperties?.()?.waterlogged) === 'true') return
    species = type[1]
    if (type[2] === 'leaves') {
      if (!wild(b)) return
      leaves.add(k)
    } else {
      const below = key(p.offset(0, -1, 0))
      if (at.has(below) || decor.has(below)) return
      logs.push(p)
    }
    const id = b.name + ':' + (b.getProperties?.()?.axis || '')
    if (previous && previous.get(k) !== id) return
    cells.set(k, id)
    for (const d of around) {
      const q = p.plus(d), id = key(q)
      if (seen.has(id)) continue
      seen.add(id)
      const other = bot.blockAt(q)
      if (air(other)) continue
      const plan = decor.get(id) || at.get(id)
      if (plan && other && castle.matches(plan.kind, other.name)) {
        continue
      }
      if (!tree.test(other?.name) || queue.length >= 320) return
      queue.push(q)
    }
  }
  // Existing targets can split and lose leaves as work proceeds. The
  // original evidence covers only the exact cells and log axes surveyed.
  if (previous) return cells
  if (leaves.size < 8 || !logs.length || logs.length > 16) return
  const witnessed = logs.filter(p => faces.some(d => {
    const q = p.plus(d)
    return leaves.has(key(q)) && Number(bot.blockAt(q).getProperties().distance) === 1
  }))
  if (!witnessed.length) return
  for (const p of logs) {
    if (witnessed.includes(p)) continue
    // A broken trunk can have a short branch stub underneath the canopy.
    // Do not infer a beam from proximity alone.
    if (!around.some(d => d.y > 0 && leaves.has(key(p.plus(d)))) ||
        !faces.some(d => logs.some(q => q.equals(p.plus(d)) &&
          bot.blockAt(q).getProperties?.()?.axis !== bot.blockAt(p).getProperties?.()?.axis))) return
  }
  return cells
}

function member(bot, ctx, st, visit, p, live = false) {
  try {
    const k = key(p)
    const cache = visit.crowns ||= new Map()
    const prior = cache.get(k)
    if (live) {
      if (!prior || cellOccupied(bot, p.x, p.y + 1, p.z) || cellOccupiedByMob(bot, p.x, p.y + 1, p.z)) return false
      if (inspect(bot, ctx, st, p, prior)) return true
      // A new connection or a placed leaf invalidates the whole survey.
      for (const id of prior.keys()) if (cache.get(id) === prior) cache.delete(id)
      return false
    }
    if (prior) return true
    const cells = inspect(bot, ctx, st, p)
    if (!cells) return false
    for (const id of cells.keys()) cache.set(id, cells)
    return true
  } catch (_) { return false }
}

module.exports = { member }
