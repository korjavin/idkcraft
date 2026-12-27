'use strict'

// qxql.120: read-only check before a searched fleet site is published —
// is there a first work cell the body can reach from a dry, firm stance
// just outside the fence? Tries every face. No movement, no edits.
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
  const { x0, x1, z0, z1 } = blueprint.fenceBounds({ site, rot, blueprintVersion: version })
  const w = x1 - x0 + 1, d = z1 - z0 + 1
  const planned = new Set(blueprint.rotatePlan(blueprint.blueprintOf(version).PLAN, rot | 0, version).map((c) => `${c.dx},${c.dz}`))
  let reads = 0
  const missing = []
  const block = (x, y, z) => {
    reads++
    let b = null
    try { b = bot.blockAt(new Vec3(x, y, z)) } catch (_) {}
    if (!b || !b.name) { missing.push({ x, y, z }); return null }
    return b
  }
  const name = (x, y, z) => { const b = block(x, y, z); return b && b.name }
  // Firm (collision box), dry stance with head room and no lava beside the feet; any unreadable cell disqualifies.
  const stance = (x, y, z) => {
    const below = block(x, y - 1, z)
    const feet = name(x, y, z)
    const head = name(x, y + 1, z)
    if (!below || feet == null || head == null) return false
    if (below.boundingBox !== 'block' || isLiquidName(below.name) || !OPEN(feet) || !OPEN(head) || isLiquidName(feet) || isLiquidName(head)) return false
    for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = name(x + ax, y, z + az)
      if (n == null || n === 'lava') return false
    }
    return true
  }
  // The first cell: a planned column whose build-level cell is open (a placement) or natural ground (a prep cut).
  const workable = (x, z) => {
    if (!planned.has(`${x - site.x},${z - site.z}`)) return false
    const n = name(x, site.y, z)
    return n != null && !isLiquidName(n) && n !== 'lava' && !BUILT_GROUND.test(n)
  }
  const faces = [
    ['north', w, (i) => [x0 + i, z0 - 1, x0 + i, z0]],
    ['south', w, (i) => [x0 + i, z0 + d, x0 + i, z0 + d - 1]],
    ['west', d, (i) => [x0 - 1, z0 + i, x0, z0 + i]],
    ['east', d, (i) => [x0 + w, z0 + i, x0 + w - 1, z0 + i]],
  ]
  for (const [face, len, at] of faces) {
    for (let i = 0; i < len; i++) {
      const [sx, sz, cx, cz] = at(i)
      for (const y of [site.y, site.y + 1, site.y - 1]) {
        if (stance(sx, y, sz) && workable(cx, cz)) return { kind: 'ready', face, stance: { x: sx, y, z: sz }, cell: { x: cx, y: site.y, z: cz }, reads }
      }
    }
  }
  return { kind: missing.length ? 'unknown' : 'none', reads, missing }
}

module.exports = { starterProbe }
