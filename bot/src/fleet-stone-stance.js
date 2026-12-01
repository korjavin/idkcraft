'use strict'

const Vec3 = require('vec3')
const { RaycastIterator } = require(require.resolve('prismarine-world', { paths: [require.resolve('mineflayer')] })).iterators
const { EYE_REACH } = require('./behaviours/flat')

const cross = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const key = (x, y, z) => `${x},${y},${z}`

// Traverse the actual eye ray to the specified hit point on the support face.
const UP = new Vec3(0, 1, 0)
function seesFace(bot, feet, ref, face, cursor) {
  const eye = new Vec3(feet.x, feet.y + 1.62, feet.z)
  const ray = new Vec3(
    ref.x + (cursor?.x ?? 0.5 + face.x * 0.5),
    ref.y + (cursor?.y ?? 0.5 + face.y * 0.5),
    ref.z + (cursor?.z ?? 0.5 + face.z * 0.5)
  ).minus(eye)
  const distance = ray.norm()
  if (ray.dot(face) >= 0 || distance > EYE_REACH) return false
  const side = face.y === 1 ? 1 : face.x === 1 ? 5 : face.x === -1 ? 4 : face.z === 1 ? 3 : 2
  const trace = new RaycastIterator(eye, ray.scaled(1 / distance), distance + 0.0001)
  for (let p = trace.next(); p; p = trace.next()) {
    if (p.x === ref.x && p.y === ref.y && p.z === ref.z) return p.face === side
    const block = bot.blockAt(new Vec3(p.x, p.y, p.z))
    if (block?.boundingBox !== 'empty' || /water|lava/.test(block.name)) return false
  }
  return false
}

function seesTop(bot, feet, cell, cursor) {
  if (Math.floor(feet.x) === cell.x && Math.floor(feet.z) === cell.z &&
      (Math.floor(feet.y) === cell.y || Math.floor(feet.y) + 1 === cell.y)) return false
  return seesFace(bot, feet, new Vec3(cell.x, cell.y - 1, cell.z), UP, cursor)
}

function fullBlock(block) {
  return block?.shapes?.some(s => s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 1 && s[4] === 1 && s[5] === 1)
}

function fullFooting(bot, p, safe) {
  if (!safe(bot, p)) return false
  const floor = bot.blockAt(p.offset(0, -1, 0))
  return !floor?.shapes || fullBlock(floor)
}

function airAt(bot, p) {
  const name = bot.blockAt(p)?.name
  return name === 'air' || name === 'cave_air' || name === 'void_air'
}

function stepClear(bot, a, b) {
  return a.y === b.y || airAt(bot, (a.y < b.y ? a : b).offset(0, 2, 0))
}

function rejoinLanding(bot, here, target, safe) {
  const dx = here.x - target.x, dz = here.z - target.z
  if (Math.abs(dx) + Math.abs(dz) !== 1 || here.y !== target.y || !fullFooting(bot, target, safe)) return false
  // The centre can leave the target column while the grounded 0.6-wide
  // hitbox still touches its support. Witness the actual strip of floor
  // contact and both clear columns, with no possible third column.
  const feet = bot.entity.position
  const along = dx ? feet.x - target.x : feet.z - target.z
  const across = dx ? feet.z - target.z : feet.x - target.x
  return Math.max(-along, along - 1) < 0.3 && across >= 0.3 && across <= 0.7 &&
    airAt(bot, here.offset(0, -1, 0)) && airAt(bot, here) && airAt(bot, here.offset(0, 1, 0))
}

// Only level-ground walking and single dry steps between full floors. This
// is a conservative connectivity witness; Baritone executes the no-edit walk.
function connected(bot, cache, feet, safe, site, size) {
  const start = new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z))
  const origin = key(start.x, start.y, start.z)
  const previous = cache.stoneWalkArea
  if (previous?.visited.has(origin)) return previous // a previously unreadable or airborne origin can become walkable
  const visited = new Map(), byColumn = new Map(), queue = [], checked = new Map()
  function walkable(p) {
    const k = key(p.x, p.y, p.z)
    if (!checked.has(k)) checked.set(k, fullFooting(bot, p, safe))
    return checked.get(k)
  }
  if (walkable(start)) { queue.push(start); visited.set(origin, null) }
  for (let i = 0; i < queue.length && i < 8192; i++) {
    const p = queue[i]
    const column = p.x + ',' + p.z
    if (!byColumn.has(column)) byColumn.set(column, [])
    byColumn.get(column).push(p)
    for (const [dx, dz] of cross) for (const dy of [0, 1, -1]) {
      const n = p.offset(dx, dy, dz), k = key(n.x, n.y, n.z)
      if (visited.has(k) || n.x < Math.min(site.x - 4, start.x) || n.x > Math.max(site.x + size.w + 3, start.x) ||
          n.z < Math.min(site.z - 4, start.z) || n.z > Math.max(site.z + size.d + 3, start.z) || !walkable(n)) continue
      if (!stepClear(bot, p, n)) continue
      visited.set(k, p)
      queue.push(n)
    }
  }
  return (cache.stoneWalkArea = { origin, visited, byColumn, misses: new Map() })
}

// A peer may close a passage after the component was computed. Replay the
// two tree branches to their common ancestor before handing a new goal to V2.
function routeClear(bot, area, pos, stand, safe) {
  const parent = p => area.visited.get(key(p.x, p.y, p.z))
  const from = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const back = new Map()
  for (let p = from; p; p = parent(p)) back.set(key(p.x, p.y, p.z), p)
  let meet = stand
  function open(p) {
    const next = parent(p)
    return next && fullFooting(bot, p, safe) && stepClear(bot, p, next)
  }
  while (meet && !back.has(key(meet.x, meet.y, meet.z))) {
    if (!open(meet)) return false
    meet = parent(meet)
  }
  if (!meet || !fullFooting(bot, meet, safe)) return false
  for (let p = from; !p.equals(meet); p = parent(p)) if (!open(p)) return false
  return true
}

function nearest(bot, area, pos, cell, suitable, visible = seesTop) {
  let stand = null, best = Infinity
  for (let x = cell.x - 4; x <= cell.x + 4; x++) for (let z = cell.z - 4; z <= cell.z + 4; z++) {
    for (const p of area.byColumn.get(x + ',' + z) || []) {
      const dx = p.x + 0.5 - pos.x, dy = p.y - pos.y, dz = p.z + 0.5 - pos.z
      const distance = dx * dx + dy * dy + dz * dz
      if (distance < best && visible(bot, p.offset(0.5, 0, 0.5), cell) && suitable(p)) {
        best = distance
        stand = p
      }
    }
  }
  return stand
}

module.exports = { fullBlock, seesFace, seesTop, connected, nearest, routeClear, rejoinLanding }
