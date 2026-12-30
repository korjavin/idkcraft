'use strict'

const Vec3 = require('vec3')

function support(b) {
  return b?.boundingBox === 'block' && /^(?:(?:mossy_)?(?:cobblestone|stone_bricks)|stone|(?:polished_)?(?:andesite|diorite|granite)|deepslate_bricks|bricks|.+_(?:planks|log|wood))$/.test(b.name)
}

// Follow a clear horizontal line from the old light to the first solid
// wall or pillar. Stop before the edge of a torch's light radius.
function wallLight(bot, floor, allowNew = false, allowed = () => true) {
  const p = new Vec3(floor.x, floor.y, floor.z)
  let best
  for (const height of [2, 1, 3]) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (let i = 0; i <= 13 - height; i++) {
        const pos = p.offset(dx * i, height, dz * i)
        const b = bot.blockAt(pos)
        if (!b) break
        if (b.name === 'wall_torch') return { pos, lit: true }
        if (b.name === 'air') {
          // A corner pillar can be one cell to the side of the aisle.
          if (allowNew && i > 0 && (!best || best.range > i + 1)) {
            for (const sign of [-1, 1]) {
              const ref = pos.offset(sign * dz, 0, sign * dx)
              if (support(bot.blockAt(ref)) && allowed(ref, pos)) best = { ref, face: pos.minus(ref), pos, range: i + 1 }
            }
          }
          continue
        }
        if (allowNew && i && (!best || i < best.range) && support(b)) {
          const face = new Vec3(-dx, 0, -dz)
          if (allowed(pos, pos.plus(face))) best = { ref: pos, face, pos: pos.plus(face), range: i }
        }
        break
      }
    }
  }
  return best
}

module.exports = { wallLight }
