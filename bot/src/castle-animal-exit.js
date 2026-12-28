'use strict'

const Vec3 = require('vec3')
const blueprint = require('./castle')
const { fullBlock } = require('./block-shape')

const walkers = new Set(['horse', 'skeleton_horse', 'zombie_horse', 'donkey', 'mule', 'llama', 'trader_llama',
  'cow', 'mooshroom', 'sheep', 'pig', 'wolf', 'cat', 'rabbit', 'goat'])
const ground = new Set(['dirt', 'grass_block', 'coarse_dirt', 'stone', 'cobblestone', 'andesite', 'granite', 'diorite'])

// A two-deep grading pit only needs a one-step notch. Reconstruct the
// notch from live geometry so another worker won't fill it behind us.
function animalExit(bot, st, list) {
  const y = st.site.y - 1
  for (const e of Object.values(bot.entities || {})) {
    const p = e?.position
    if (!p || p.y !== y - 1 || !walkers.has(e.name) || e.isValid === false || !(e.width > 0 && e.width <= 2)) continue
    const x = Math.floor(p.x), z = Math.floor(p.z)
    if (!list.some(c => c.prep === 'fill' && c.x === x && c.z === z && c.y === y)) continue
    const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
    const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
    const size = Math.ceil(e.width)
    const startX = Math.floor(p.x - e.width / 2 + 0.001), startZ = Math.floor(p.z - e.width / 2 + 0.001)
    const read = q => bot.blockAt(q)
    const open = q => ['air', 'cave_air'].includes(read(q)?.name)
    const solid = q => ground.has(read(q)?.name) && fullBlock(read(q))
    let best
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const row = Array.from({ length: size }, (_, i) => new Vec3(
        startX + (dx ? (dx > 0 ? size : -1) : i), y,
        startZ + (dz ? (dz > 0 ? size : -1) : i)))
      if (!row.every(q => {
        if (q.x < st.site.x || q.x >= st.site.x + w || q.z < st.site.z || q.z >= st.site.z + d ||
            at.has([q.x, y, q.z].join(',')) || !solid(q.offset(0, -1, 0)) ||
            !(open(q) || solid(q))) return false
        for (let n = 0; n <= size; n++) {
          const foot = q.offset(dx * n, 0, dz * n)
          if (n && !solid(foot)) return false
          for (let h = 1; h <= Math.ceil(e.height || 2); h++) if (!open(foot.offset(0, h, 0))) return false
        }
        return true
      })) continue
      const cuts = row.filter(q => !open(q))
      if (!best || cuts.length < best.cuts.length) best = {
        passage: row.flatMap(q => Array.from({ length: size + 1 }, (_, n) => q.offset(dx * n, 0, dz * n))),
        cuts, animal: e.name,
      }
    }
    if (best) return best
  }
  return null
}

module.exports = animalExit
