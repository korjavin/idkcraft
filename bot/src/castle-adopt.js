'use strict'

const Vec3 = require('vec3')
const blueprint = require('./castle')

const structural = new Set(['stone', 'planks', 'frame', 'stairs'])
const versions = new Set(Array.from({ length: blueprint.MAX_SCALE_PCT + 1 },
  (_, pct) => blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, pct)))

// Require evidence on both doorposts and all four tower corners. Use the
// unrotated plan because scaled walls round independently of the yard.
function landmarks(bp) {
  const stone = bp.PLAN.filter(c => c.kind === 'stone')
  const xs = stone.map(c => c.dx)
  const zs = stone.map(c => c.dz)
  const columns = new Set()
  for (const x of [Math.min(...xs), Math.max(...xs)]) {
    for (const z of [Math.min(...zs), Math.max(...zs)]) columns.add(`${x},${z}`)
  }
  for (const side of [-1, 1]) columns.add(`${bp.DOOR.dx + side},${bp.DOOR.dz}`)
  return columns
}

function matchCastle(bot, { site, rot, blueprintVersion }) {
  let total = 0
  let matched = 0
  const result = reason => ({ ok: reason === 'ok', reason, matched, total })
  if (!versions.has(blueprintVersion) || ![0, 1, 2, 3].includes(rot) ||
      ![site?.x, site?.y, site?.z].every(Number.isSafeInteger)) return result('unsupported')

  const bp = blueprint.blueprintOf(blueprintVersion)
  const pending = landmarks(bp)
  const { cells } = blueprint.absPlan(site, rot, blueprintVersion)
  for (const c of cells) if (structural.has(c.kind)) total++
  for (const c of cells) {
    if (!structural.has(c.kind)) continue
    try {
      const block = bot.blockAt(new Vec3(c.x, c.y, c.z))
      if (typeof block?.name !== 'string') return result('unloaded')
      if (!blueprint.matches(c.kind, block.name)) continue
      if (c.kind === 'stairs' && c.face) {
        const props = block.getProperties?.()
        if (!props?.facing || !props.half) return result('unloaded')
        if (props.facing !== blueprint.faceName(c.face) || props.half !== 'bottom') continue
      }
    } catch (_) { return result('unloaded') }
    matched++
    if (pending.size && c.kind === 'stone') {
      const { dx, dz } = bp.PLAN[c.idx]
      pending.delete(`${dx},${dz}`)
    }
  }
  if (pending.size) return result('landmarks')
  return result(matched * 20 >= total * 19 ? 'ok' : 'mismatch')
}

module.exports = { matchCastle }
