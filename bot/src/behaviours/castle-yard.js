'use strict'

const blueprint = require('../castle')
const { Vec3 } = require('vec3')

const layouts = new WeakMap()

// The rectangular dry strip ends at the inner bank. The second layer of
// the moat continues underneath the bridge, even where the deck is solid.
function yard(st) {
  const { site, rot, blueprintVersion } = st
  const { cells, at } = blueprint.absPlan(site, rot, blueprintVersion)
  if (layouts.has(at)) return layouts.get(at)
  const walls = cells.filter(p => p.kind === 'stone' && p.y === site.y)
  const xs = walls.map(p => p.x), zs = walls.map(p => p.z)
  const left = Math.min(...xs), right = Math.max(...xs)
  const north = Math.min(...zs), south = Math.max(...zs)
  const midX = Math.floor((left + right) / 2), midZ = Math.floor((north + south) / 2)
  const moat = cells.filter(p => p.kind === 'dig' && p.y === site.y - 2)
  const row = moat.filter(p => p.z === midZ).map(p => p.x)
  const col = moat.filter(p => p.x === midX).map(p => p.z)
  const x0 = Math.max(...row.filter(x => x < left)) + 1
  const x1 = Math.min(...row.filter(x => x > right)) - 1
  const z0 = Math.max(...col.filter(z => z < north)) + 1
  const z1 = Math.min(...col.filter(z => z > south)) - 1
  const tiles = []
  const contains = (x, z) => x >= x0 && x <= x1 && z >= z0 && z <= z1 &&
    (x < left || x > right || z < north || z > south)
  if ([x0, x1, z0, z1].every(Number.isFinite)) {
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) if (contains(x, z)) tiles.push({ x, z })
    }
  }
  const layout = { tiles, contains }
  layouts.set(at, layout)
  return layout
}



// A solid cap supports a station or light until that fixture is moved.
// Work down from open sky. Breaking turf also pops the plant above it.
function exposed(bot, c) {
  const name = bot.blockAt(new Vec3(c.x, c.y + 1, c.z))?.name
  return name === 'air' || name === 'cave_air' || name === 'short_grass' ||
    name === 'tall_grass' || name === 'sunflower' || name === 'red_mushroom' ||
    (name && require('./fun-nature').isFlower(name))
}

// Plant from the pack only, as part of the final cut. Small patches
// separated by clear lawn, away from the bridge and service gates.
async function plant(bot, st, c, active) {
  if (c.y !== st.site.y || (c.x - st.site.x) % 7 > 1 || (c.z - st.site.z) % 7 > 1) return
  const flower = bot.inventory.items().find(i => require('./fun-nature').isFlower(i.name))
  if (!flower) return
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  if (at.has([c.x, c.y, c.z].join()) || cells.some(p => p.kind === 'gate' &&
      (Math.abs(p.x - c.x) <= 1 || Math.abs(p.z - c.z) <= 1))) return
  const pos = new Vec3(c.x, c.y, c.z)
  const soil = pos.offset(0, -1, 0)
  const ready = () => active() && ['grass_block', 'dirt'].includes(bot.blockAt(soil)?.name) &&
    bot.blockAt(pos)?.name === 'air' && bot.blockAt(pos.offset(0, 1, 0))?.name === 'air' &&
    [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => {
      const q = pos.offset(dx, 0, dz)
      return bot.blockAt(q.offset(0, -1, 0))?.boundingBox === 'block' && bot.blockAt(q)?.boundingBox === 'empty'
    })
  if (!ready()) return
  await bot.equip(flower, 'hand')
  const canPlace = () => ready() && bot.heldItem?.name === flower.name
  if (canPlace()) await bot.placeBlock(bot.blockAt(soil), new Vec3(0, 1, 0), { canPlace })
}
module.exports = { yard, exposed, plant }
