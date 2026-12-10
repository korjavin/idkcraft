'use strict'

const Vec3 = require('vec3')
const { RaycastIterator } = require(require.resolve('prismarine-world', { paths: [require.resolve('mineflayer')] })).iterators
const { EYE_REACH } = require('./behaviours/flat')
const { fullBlock } = require('./block-shape')

const cross = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const key = (x, y, z) => `${x},${y},${z}`

// Traverse the actual eye ray to the specified hit point on the support face.
const UP = new Vec3(0, 1, 0)
function seesFace(bot, feet, ref, face, cursor) {
  const eye = new Vec3(feet.x, feet.y + (bot.entity?.eyeHeight ?? 1.62), feet.z)
  const ray = new Vec3(
    ref.x + (cursor?.x ?? 0.5 + face.x * 0.5),
    ref.y + (cursor?.y ?? 0.5 + face.y * 0.5),
    ref.z + (cursor?.z ?? 0.5 + face.z * 0.5)
  ).minus(eye)
  const distance = ray.norm()
  if (ray.dot(face) >= 0 || distance > EYE_REACH) return false
  const side = face.y === 1 ? 1 : face.y === -1 ? 0 : face.x === 1 ? 5 : face.x === -1 ? 4 : face.z === 1 ? 3 : 2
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

function fullFooting(bot, p, safe) {
  if (!safe(bot, p)) return false
  const floor = bot.blockAt(p.offset(0, -1, 0))
  return !floor?.shapes || fullBlock(floor)
}

function airAt(bot, p) {
  const name = bot.blockAt(p)?.name
  return name === 'air' || name === 'cave_air' || name === 'void_air'
}

function dryLeafLitter(block) {
  return block?.name === 'leaf_litter' && block.boundingBox === 'empty' && block.shapes?.length === 0 &&
    String(block.getProperties?.()?.waterlogged) !== 'true'
}

function stepClear(bot, a, b) {
  return a.y === b.y || airAt(bot, (a.y < b.y ? a : b).offset(0, 2, 0))
}

function rejoinLanding(bot, here, target, safe, feet = bot.entity.position) {
  const dx = here.x - target.x, dz = here.z - target.z
  if (Math.abs(dx) + Math.abs(dz) !== 1 || here.y !== target.y || !fullFooting(bot, target, safe)) return false
  // The centre can leave the target column while the grounded 0.6-wide
  // hitbox still touches its support. Witness the actual strip of floor
  // contact and both clear columns, with no possible third column.
  const along = dx ? feet.x - target.x : feet.z - target.z
  const across = dx ? feet.z - target.z : feet.x - target.x
  return Math.max(-along, along - 1) < 0.3 && across >= 0.3 && across <= 0.7 &&
    airAt(bot, here.offset(0, -1, 0)) && airAt(bot, here) && airAt(bot, here.offset(0, 1, 0))
}

function grassSupport(bot, p) {
  const grass = bot.blockAt(p), floor = bot.blockAt(p.offset(0, -1, 0))
  return grass?.name === 'short_grass' && grass.boundingBox === 'empty' && grass.shapes?.length === 0 &&
    Number.isSafeInteger(grass.stateId) && fullBlock(floor) && Number.isSafeInteger(floor.stateId)
    ? { p, floor: floor.stateId, grass: grass.stateId } : null
}

// A body over air can slide alongside its actual supporting cube onto a
// second, level cube. Check that their expanded contact intervals overlap
// along the stride; merely finding a safe neighboring voxel is insufficient.
function edgeDeparture(bot, pos, safe, clear, target) {
  const from = pos.floored()
  if (Math.abs(pos.y - from.y) > 0.01 || !airAt(bot, from.offset(0, -1, 0))) return null
  for (const [sx, sz] of cross) {
    const support = from.offset(sx, 0, sz)
    const contactSupport = grassSupport(bot, support)
    if (!contactSupport || !clear(support, true) ||
        !rejoinLanding(bot, from, support, () => true, pos)) continue
    for (const sign of [-1, 1]) {
      const dx = sz * sign, dz = sx * sign, to = from.offset(dx, 0, dz)
      const destinationFloor = bot.blockAt(to.offset(0, -1, 0))
      if ((target && !to.equals(target)) || !clear(to) || !safe(bot, to) || !fullBlock(destinationFloor) || !Number.isSafeInteger(destinationFloor.stateId)) continue
      const end = to.offset(0.5, 0, 0.5)
      const distance = dx ? Math.abs(end.x - pos.x) : Math.abs(end.z - pos.z)
      // A 0.6-wide grounded body starts touching the destination 0.8 from
      // its center. Demand positive overlap with the old floor at that point.
      const contact = pos.plus(end.minus(pos).scaled(Math.max(0, 1 - 0.79 / distance)))
      if (Math.abs(sx ? contact.x - support.x - 0.5 : contact.z - support.z - 0.5) >= 0.79) continue
      const corner = support.offset(dx, 0, dz)
      if (!clear(from) || !clear(corner) || !airAt(bot, corner) ||
          ![from, support, corner, to].every(p => airAt(bot, p.offset(0, 1, 0)))) continue
      to.edgeSupport = contactSupport
      return to
    }
  }
  return null
}

// On wake the centre can be in air while the hitbox still touches the
// bed top. This contact witnesses only a departure from that bed edge.
function bedEdgeContact(bot, pos) {
  const from = pos.floored()
  const height = pos.y - from.y
  if (Math.abs(height - 9 / 16) >= 0.01 || !airAt(bot, from) || !fullBlock(bot.blockAt(from.offset(0, -1, 0)))) return null
  let contact = null
  for (const [dx, dz] of cross) {
    const p = from.offset(dx, 0, dz), bed = bot.blockAt(p)
    if (!bed?.name?.endsWith('_bed') || !Number.isSafeInteger(bed.stateId) || !bed.shapes?.length ||
        bed.shapes.some(s => s[4] > height + 0.01)) continue
    const touches = bed.shapes.some(([x, , z, xx, y, zz]) => Math.abs(y - height) < 0.01 &&
      pos.x + 0.3 > p.x + x && pos.x - 0.3 < p.x + xx && pos.z + 0.3 > p.z + z && pos.z - 0.3 < p.z + zz)
    if (!touches) continue
    if (contact) return null
    contact = { p, state: bed.stateId }
  }
  return contact
}

function departureClear(bot, pos, to, clear, grass = null, bed = null) {
  // Include any third column already touched by the 0.6-wide body. On
  // descent from a partial surface its head may still cross Y + 2.
  const from = pos.floored(), dest = to.offset(0.5, 0, 0.5)
  for (let x = Math.floor(Math.min(pos.x, dest.x) - 0.3); x <= Math.floor(Math.max(pos.x, dest.x) + 0.3); x++) {
    for (let z = Math.floor(Math.min(pos.z, dest.z) - 0.3); z <= Math.floor(Math.max(pos.z, dest.z) + 0.3); z++) {
      const p = new Vec3(x, from.y, z)
      if (!clear(p, !!grass && p.equals(from)) ||
          (!p.equals(from) && (!bed || !p.equals(bed)) && !airAt(bot, p)) ||
          (bed && !fullBlock(bot.blockAt(p.offset(0, -1, 0)))) ||
          !airAt(bot, p.offset(0, 1, 0)) ||
          (pos.y - from.y + 1.8 > 2 && !airAt(bot, p.offset(0, 2, 0)))) return false
    }
  }
  return true
}

function bedEdgeDeparture(bot, pos, bed, safe, clear, target) {
  const from = pos.floored(), outward = from.minus(bed.p)
  for (const [dx, dz] of cross) {
    const to = from.offset(dx, 0, dz)
    // The target must change the native goal cell and move the hitbox
    // monotonically away from the verified contact.
    if ((target && !to.equals(target)) || to.offset(0.5, 0, 0.5).minus(pos).dot(outward) <= 0 ||
        !safe(bot, to) || !departureClear(bot, pos, to, clear, null, bed.p)) continue
    to.bedSupport = bed
    return to
  }
  return null
}

// A departure is only the first edge. The fractional origin cannot serve as
// a work stance, a route destination, or a shortcut between other cells.
function departure(bot, pos, safe, clear, target, grass = null, member = 0) {
  const from = pos.floored(), foot = bot.blockAt(from)
  if (!foot || !clear(from, !!grass)) return null
  const height = pos.y - from.y
  // Root repair: a grounded body on any level top surface (full cube, top
  // slab, interact block) whose voxel is not itself a valid root, e.g. shared.
  const support = bot.blockAt(from.offset(0, -1, 0))
  const level = height < 0.01 && !grass && airAt(bot, from) && support?.boundingBox === 'block' &&
    (fullBlock(support) || (support.shapes?.length && support.shapes.some(s => Math.abs(s[4] - 1) < 0.01)))
  // The origin and destination both have a continuous floor at the lower
  // level, even when the fractional collision surface ends before the edge.
  const partial = height > 0.02 && height < 1 && fullBlock(bot.blockAt(from.offset(0, -1, 0))) && foot.boundingBox === 'block' &&
    foot.shapes?.length && foot.shapes.every(s => s[4] <= height + 0.01) &&
    foot.shapes.some(([x, , z, xx, y, zz]) => Math.abs(y - height) < 0.01 &&
      pos.x - from.x >= x && pos.x - from.x <= xx && pos.z - from.z >= z && pos.z - from.z <= zz)
  const exits = []
  for (const [dx, dz] of cross) {
    const to = from.offset(dx, 0, dz)
    const floor = bot.blockAt(to.offset(0, -1, 0))
    if ((target && !to.equals(target)) || !fullBlock(floor) || (grass && !Number.isSafeInteger(floor.stateId)) || !safe(bot, to)) continue
    const shaped = partial || (height < 0.01 && (grass || rejoinLanding(bot, from, to, safe, pos)))
    if (!shaped && !level) continue
    if (departureClear(bot, pos, to, clear, grass)) {
      if (grass) to.edgeSupport = grass
      if (!shaped) to.repair = true
      exits.push(to)
    }
  }
  // Co-occupants pick different eligible exits by fleet member index.
  return exits.length ? exits[member % exits.length] : null
}

// Only level-ground walking and single dry steps between full floors. This
// is a conservative connectivity witness; Baritone executes the no-edit walk.
function connected(bot, cache, feet, safe, site, size, entry = null) {
  const start = new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z))
  const origin = key(start.x, start.y, start.z)
  const previous = cache.stoneWalkArea
  if (entry && previous?.origin === origin && previous.entry?.equals(entry)) return previous
  if (!entry && previous?.visited.has(origin)) return previous // a previously unreadable or airborne origin can become walkable
  const visited = new Map(), byColumn = new Map(), queue = [], checked = new Map()
  function walkable(p) {
    const k = key(p.x, p.y, p.z)
    if (!checked.has(k)) checked.set(k, fullFooting(bot, p, safe))
    return checked.get(k)
  }
  const first = entry && feet.equals?.(bot.entity.position) ? entry : start
  if (walkable(first)) { queue.push(first); visited.set(key(first.x, first.y, first.z), null) }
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
  return (cache.stoneWalkArea = { origin, entry: first === start ? null : first, visited, byColumn, misses: new Map() })
}

// A peer may close a passage after the component was computed. Replay the
// two tree branches to their common ancestor before handing a new goal to V2.
function routeClear(bot, area, pos, stand, safe) {
  const parent = p => area.visited.get(key(p.x, p.y, p.z))
  let from = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  if (area.entry && area.origin === key(from.x, from.y, from.z)) from = area.entry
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

// A caller that owns a new route from its original root can pin these edges.
function pathFromOrigin(area, stand) {
  const path = []
  for (let p = stand; p; p = area.visited.get(key(p.x, p.y, p.z))) path.push(p)
  return path.reverse()
}

function nearest(bot, area, pos, cell, suitable, visible = seesTop, prefer = null) {
  let stand = null, best = Infinity, preferred = false
  for (let x = cell.x - 4; x <= cell.x + 4; x++) for (let z = cell.z - 4; z <= cell.z + 4; z++) {
    for (const p of area.byColumn.get(x + ',' + z) || []) {
      const dx = p.x + 0.5 - pos.x, dy = p.y - pos.y, dz = p.z + 0.5 - pos.z
      const distance = dx * dx + dy * dy + dz * dz
      const priority = !!prefer?.(p)
      if ((priority && !preferred || priority === preferred && distance < best) &&
          visible(bot, p.offset(0.5, 0, 0.5), cell) && suitable(p)) {
        best = distance
        stand = p
        preferred = priority
      }
    }
  }
  return stand
}

module.exports = { fullBlock, fullFooting,seesFace, seesTop, connected, nearest, routeClear, pathFromOrigin, stepClear, rejoinLanding, departure, edgeDeparture, bedEdgeContact, bedEdgeDeparture, grassSupport, dryLeafLitter }
