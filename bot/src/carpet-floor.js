'use strict'

const Vec3 = require('vec3')
const castle = require('./castle')
const residence = require('./residence')
const { chestKeyOf } = require('./supply-chests')

// Only the living floors, never the towers, attic, partitions or approach
// lane. Keep furnishing slots free even when those blocks are still missing.
function floorCells(home, bot) {
  const desc = residence.of(home)
  const { site } = home
  const key = chestKeyOf
  const reserved = new Set([desc.entrance(home).inside, desc.table(home)].filter(Boolean).map(key))
  const at = c => new Vec3(site.x + c.dx, site.y + (c.dy || 0), site.z + c.dz)
  // Missing blueprint lights must be installed before the tile is covered.
  if (bot) for (const c of desc.lights(home)) {
    const p = at(c)
    if (bot.blockAt(p)?.name !== 'torch' && !require('./wall-light').wallLight(bot, p)) reserved.add(key(p))
  }
  for (const c of [...desc.chest(home), ...desc.furnace(home)]) reserved.add(key(at(c)))
  for (const b of desc.beds(home)) for (const p of [b.head, b.foot, b.sleep]) if (p) reserved.add(key(p))
  const cells = []
  if (home.kind === 'castle') {
    const v = home.castle.blueprintVersion
    if (!(v >= 2) || castle.isLighthouse(v)) return []
    const bp = castle.blueprintOf(v)
    const scale = i => Math.round(i * (bp.scale || 1))
    const local = []
    for (const dy of bp.LEVELS?.floors || [0, 4]) {
      for (let dx = scale(7) + 1; dx < scale(24) - 1; dx++) {
        for (let dz = scale(7) + 1; dz < scale(20) - 1; dz++) {
          if ((dx < scale(12) || dx >= scale(19)) && (dz < scale(12) || dz >= scale(15))) continue
          local.push({ dx, dy, dz })
        }
      }
    }
    for (const c of castle.absPlan(site, home.rot, v).cells) {
      if (c.kind !== 'torch') reserved.add(key(c))
      if (c.kind === 'stairs') {
        // Leave the flight and its approach clear. Flat landing tiles
        // beside the top tread are one level higher than the approach.
        reserved.add(key(new Vec3(c.x, c.y + 1, c.z)))
        for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          reserved.add(key(new Vec3(c.x + x, c.y, c.z + z)))
        }
      }
    }
    for (const c of castle.decorPlan(site, home.rot, v).cells) reserved.add(key(c))
    for (const c of castle.rotatePlan(local, home.rot, v)) cells.push(at(c))
  } else if (home.v === 2) {
    for (const c of require('./behaviours/build').blueprintFor(home)) if (c.dy === 0 && c.kind === 'clear') cells.push(at(c))
  } else {
    for (const dx of [1, 2]) for (const dz of [1, 2]) cells.push(at({ dx, dz }))
  }
  return cells.filter(p => !reserved.has(key(p)))
}

module.exports = { floorCells }
