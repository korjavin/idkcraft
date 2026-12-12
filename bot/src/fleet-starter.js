'use strict'

// qxql.120: read-only check before a searched fleet site is published —
// is there a first work cell the body can reach from a dry, firm stance
// just outside the footprint? Tries every face. No movement, no edits.
//   ready   — a stance + an adjacent first cell (face, stance, cell)
//   none    — every probed cell was readable and none qualified
//   unknown — some read was unloaded and nothing qualified
const Vec3 = require('vec3')
const blueprint = require('./castle')
const { BUILT_GROUND } = require('./site')
const { isReplaceable } = require('./behaviours/build')
const { isLiquidName } = require('./behaviours/flat')

const OPEN = (n) => n === 'air' || n === 'cave_air' || isReplaceable(n)

function starterProbe(bot, site, rot, version) {
  const { w, d } = blueprint.siteDimensions(rot | 0, version)
  let reads = 0
  let unknown = false
  const name = (x, y, z) => {
    reads++
    let b = null
    try { b = bot.blockAt(new Vec3(x, y, z)) } catch (_) {}
    if (!b || !b.name) { unknown = true; return null }
    return b.name
  }
  // Firm, dry stance with head room and no lava beside the feet.
  const stance = (x, y, z) => {
    const below = name(x, y - 1, z)
    const feet = name(x, y, z)
    const head = name(x, y + 1, z)
    if (below == null || feet == null || head == null) return false
    if (OPEN(below) || isLiquidName(below) || !OPEN(feet) || !OPEN(head) || isLiquidName(feet) || isLiquidName(head)) return false
    for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (name(x + ax, y, z + az) === 'lava') return false
    return true
  }
  // The first cell at build level: open (a placement) or natural ground (a prep cut); never a player block or liquid.
  const workable = (x, z) => {
    const n = name(x, site.y, z)
    return n != null && !isLiquidName(n) && n !== 'lava' && !BUILT_GROUND.test(n)
  }
  const faces = [
    ['north', w, (i) => [site.x + i, site.z - 1, site.x + i, site.z]],
    ['south', w, (i) => [site.x + i, site.z + d, site.x + i, site.z + d - 1]],
    ['west', d, (i) => [site.x - 1, site.z + i, site.x, site.z + i]],
    ['east', d, (i) => [site.x + w, site.z + i, site.x + w - 1, site.z + i]],
  ]
  for (const [face, len, at] of faces) {
    for (let i = 0; i < len; i++) {
      const [sx, sz, cx, cz] = at(i)
      for (const y of [site.y, site.y + 1, site.y - 1]) {
        if (stance(sx, y, sz) && workable(cx, cz)) return { kind: 'ready', face, stance: { x: sx, y, z: sz }, cell: { x: cx, y: site.y, z: cz }, reads }
      }
    }
  }
  return { kind: unknown ? 'unknown' : 'none', reads }
}

module.exports = { starterProbe }
