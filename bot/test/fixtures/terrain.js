'use strict'

// h0lo.2: five terrain profiles as pure name(x, y, z) functions around a
// site near the origin; ground level 64 unless the profile says otherwise.
const ground = (y, top) => y < top - 3 ? 'stone' : y < top - 1 ? 'dirt' : y < top ? 'grass_block' : 'air'

const profiles = {
  flat: (x, y, z) => ground(y, 64),
  // Trunks on a 9-grid, a leaf canopy around them, leaf litter on the floor.
  forest(x, y, z) {
    const tx = ((x % 9) + 9) % 9, tz = ((z % 9) + 9) % 9
    if (y < 64) return ground(y, 64)
    if (tx === 4 && tz === 4 && y <= 68) return 'oak_log'
    if (y >= 67 && y <= 69 && Math.abs(tx - 4) <= 2 && Math.abs(tz - 4) <= 2) return 'oak_leaves'
    if (y === 64 && (x * 7 + z * 3) % 11 === 0) return 'leaf_litter'
    return 'air'
  },
  // A slope rising one block every 4 along x, plus a 4-block cliff step at z >= 6.
  mountain: (x, y, z) => ground(y, 64 + Math.floor(Math.max(0, x) / 4) + (z >= 6 ? 4 : 0)),
  // Shoreline along x = 0: the x < 0 half is open water, the rest an island.
  water(x, y, z) {
    if (x >= 0) return ground(y, 64)
    if (y < 60) return 'stone'
    if (y < 61) return 'sand'
    return y < 64 ? 'water' : 'air'
  },
  // The site under a stone overhang: covered sky three blocks thick.
  cave: (x, y, z) => y >= 70 && y < 73 ? 'stone' : ground(y, 64),
}

const solid = n => n !== 'air' && n !== 'water' && n !== 'leaf_litter' && n !== 'short_grass'
// A dry standable cell: solid floor, two passable non-water cells above.
const standable = (name, x, y, z) => solid(name(x, y - 1, z)) && !solid(name(x, y, z)) && name(x, y, z) !== 'water' &&
  !solid(name(x, y + 1, z))

module.exports = { profiles, solid, standable }
