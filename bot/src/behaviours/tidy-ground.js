'use strict'

const Vec3 = require('vec3')
const castle = require('../castle')
const farm = require('../farm-plan')
const patch = require('./patch')
const { denyReason, inHouseFootprint, isOwnPlaced } = require('./util')

const RISE = 4
const soil = new Set(['dirt', 'grass_block', 'coarse_dirt', 'podzol', 'stone', 'andesite', 'diorite', 'granite', 'deepslate', 'clay'])
const ground = b => b?.boundingBox === 'block' && soil.has(b.name) && !b.isWaterlogged && String(b.getProperties?.()?.waterlogged) !== 'true'
const rubble = b => b?.name === 'cobblestone' && b.boundingBox === 'block' && !b.isWaterlogged && String(b.getProperties?.()?.waterlogged) !== 'true'
const air = b => b?.name === 'air' || b?.name === 'cave_air'
const key = p => p.x + ',' + p.z

function valid(bot, a, span = 32) {
  return a && typeof a.dimension === 'string' && bot.game?.dimension === a.dimension && [a.minX, a.minY, a.minZ, a.maxX, a.maxY, a.maxZ].every(Number.isSafeInteger) &&
    a.maxX - a.minX <= span && a.maxZ - a.minZ <= span && a.maxY - a.minY <= 24
}

function reserved(ctx, p) {
  const s = ctx?.farmBuild?.site
  return inHouseFootprint(ctx?.home, p) || castle.anyCastle(ctx, st => castle.apronOf(st, { x: p.x, z: p.z })) ||
    (s && p.x >= s.x && p.x < s.x + farm.W && p.z >= s.z && p.z < s.z + farm.D)
}

function occupied(bot, p, bottom, top = p.y + 2) {
  return [bot.entity, ...Object.values(bot.players || {}).map(o => o?.entity), ...Object.values(bot.entities || {})]
    .some(e => e?.position && e.name !== 'item' && e.type !== 'projectile' &&
      e.position.y >= bottom && e.position.y < top &&
      Math.max(Math.abs(e.position.x - p.x - 0.5), Math.abs(e.position.z - p.z - 0.5)) < 0.5 + (e.width || 0.6) / 2)
}

// A flower beside a hole is not a roof. Only ignore it on an untouched
// rim, never in the placement column or above an excavation target.
const rimPlants = new Set(['short_grass', 'fern', 'dandelion', 'poppy', 'oxeye_daisy', 'cornflower', 'azure_bluet'])

function wildLeaf(b) {
  const props = b?.getProperties?.()
  return b?.name?.endsWith('_leaves') && String(props?.persistent) === 'false' &&
    !b.isWaterlogged && String(props.waterlogged) !== 'true' && Number(props.distance) >= 1 && Number(props.distance) <= 7
}

// This only permits a soil repair far below a canopy. It never grants a cut.
function canopy(bot, b, p) {
  if (wildLeaf(b)) return true
  if (!b?.name?.endsWith('_log') || b.isWaterlogged) return false
  let leaves = 0
  for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const near = bot.blockAt(p.offset(x, y, z))
    if (wildLeaf(near) && Number(near.getProperties().distance) === 1) leaves++
  }
  return leaves >= 2
}

function openAbove(bot, p, maxY, rim = false, pit = false) {
  for (let y = p.y + 1; y <= maxY; y++) {
    const q = new Vec3(p.x, y, p.z)
    const b = bot.blockAt(q)
    if (pit && y >= p.y + 4 && canopy(bot, b, q)) continue
    if (!air(b) && !(rim && y === p.y + 1 && rimPlants.has(b?.name))) return false
  }
  return true
}

function safeBump(bot, ctx, p, area) {
  if (!valid(bot, area) || p.x <= area.minX || p.x >= area.maxX || p.z <= area.minZ || p.z >= area.maxZ ||
      Math.abs(p.y - area.minY) > RISE || p.y >= area.maxY) return false
  // The entire mound must be one layer high, with a continuous level
  // pad underneath and a clear ring. Never shave the edge of a hill.
  const mound = new Map([[key(p), p]])
  for (const cell of mound.values()) {
    const b = bot.blockAt(cell)
    if (!ground(b) || !['dirt', 'grass_block'].includes(b.name) || b.diggable === false ||
        reserved(ctx, cell) || isOwnPlaced(ctx, b) || denyReason(bot, b, ctx) || occupied(bot, cell, cell.y) ||
        require('../flat-surfaces').protectedFloor(bot, ctx, cell)) return false
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const q = cell.offset(dx, 0, dz)
      const floor = bot.blockAt(q.offset(0, -1, 0))
      if ((!ground(floor) && !rubble(floor)) || isOwnPlaced(ctx, floor) || reserved(ctx, q)) return false
      if (dx || dz) {
        const neighbor = bot.blockAt(q)
        if (!air(neighbor) && !rimPlants.has(neighbor?.name)) {
          if (dx && dz) {
            // A corner contact alone doesn't make a second mound part of this one.
            if (![cell.offset(dx, 0, 0), cell.offset(0, 0, dz)].some(r => ground(bot.blockAt(r)))) return false
          }
          if (q.x <= area.minX || q.x >= area.maxX || q.z <= area.minZ || q.z >= area.maxZ) return false
          mound.set(key(q), q)
          if (mound.size > 6) return false
        }
      }
      if (!openAbove(bot, q, area.maxY, false, true)) return false
    }
  }
  return true
}

// Use exposed terrain heights nearby, never a global average that cuts
// through hills. Bounds are inclusive and the speaker's feet are above grade.
function surfaces(bot, area) {
  const levels = new Map()
  if (!valid(bot, area)) return levels
  for (let x = area.minX; x <= area.maxX; x++) for (let z = area.minZ; z <= area.maxZ; z++) {
    for (let y = area.maxY; y >= area.minY - 1 - RISE; y--) {
      const p = new Vec3(x, y, z)
      const block = bot.blockAt(p)
      if (air(block) || rimPlants.has(block?.name) || wildLeaf(block)) continue
      if (ground(block) && y <= area.minY + RISE) {
        if (!levels.has(y)) levels.set(y, [])
        levels.get(y).push(p)
      }
      break
    }
  }
  return levels
}

function bumps(bot, ctx, area) {
  return [...surfaces(bot, area).values()].flat().filter(p => safeBump(bot, ctx, p, area))
}

// Reject a whole opening if a wall, floor or rim is constructed, wet,
// unloaded or undercut. Peer dirt fills may shorten a column on recheck.
function safePit(bot, ctx, area, pit, approved) {
  for (const p of pit.values()) {
    if (reserved(ctx, p) || !openAbove(bot, p, area.maxY, false, true)) return false
    const cap = bot.blockAt(p)
    if (!air(cap) && cap?.name !== 'dirt') return false
    let depth = 1
    while (depth <= patch.MAX_DEPTH && air(bot.blockAt(p.offset(0, -depth, 0)))) depth++
    const bottom = p.offset(0, -depth, 0)
    const floor = bot.blockAt(bottom)
    const shallow = depth === 1 && pit.size <= 6
    if (depth > patch.MAX_DEPTH || (!ground(floor) && !(shallow && rubble(floor))) || occupied(bot, p, bottom.y, cap.name === 'dirt' ? p.y + 1 : p.y + 2)) return false
    // A two-block repair puts its own approved dirt below the final cap.
    if (isOwnPlaced(ctx, floor) && !(floor.name === 'dirt' && approved?.has(String(bottom)))) return false
    let grass = 0, paved = 0
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const q = p.offset(dx, 0, dz)
      if (pit.has(key(q))) continue
      if (!openAbove(bot, q, area.maxY, true, true)) return false
      for (let i = 0; i < (dx && dz ? 1 : depth); i++) {
        const wall = bot.blockAt(q.offset(0, -i, 0))
        if (isOwnPlaced(ctx, wall)) return false
        if (wall?.name === 'grass_block' && i === 0 && (!dx || !dz)) grass++
        if (shallow && rubble(wall) && !reserved(ctx, q)) {
          if (!dx || !dz) paved++
        } else if (!ground(wall)) return false
      }
    }
    // A diagonal cobble touches no placement face. Require actual turf
    // beside rubble, or exposed turf below a break in a mixed surface.
    if (rubble(floor) && grass < 3) return false
    if (paved && grass < 2 && !(floor.name === 'grass_block' && grass >= 1)) return false
  }
  return true
}

// A flat job can leave one layer of mixed turf and cobble over uneven
// ground. A break in that layer has no continuous pit walls. Bridge only
// short gaps between matching banks at the speaker's grade.
function flatGap(bot, ctx, area, p, manual, approved = false) {
  if (!air(bot.blockAt(p)) || reserved(ctx, p)) return
  const limit = manual ? patch.MAX_SPAN : 6
  const spans = []
  let layer = Infinity
  for (const [x, z] of [[1, 0], [0, 1]]) {
    const bank = sign => {
      for (let i = 1; i <= limit; i++) {
        const q = p.offset(x * sign * i, 0, z * sign * i)
        const b = bot.blockAt(q)
        if (ground(b) || rubble(b)) return i
        if (!air(b) || q.x < area.minX || q.x > area.maxX || q.z < area.minZ || q.z > area.maxZ) break
      }
      return Infinity
    }
    const a = bank(-1), b = bank(1)
    if (a + b <= limit + 1) {
      spans.push(a + b - 1)
      layer = Math.min(layer, a, b)
    }
  }
  if (!spans.length || !openAbove(bot, p, area.maxY, false, true)) return
  let depth = 1
  while (depth <= patch.MAX_DEPTH && air(bot.blockAt(p.offset(0, -depth, 0)))) depth++
  const floor = bot.blockAt(p.offset(0, -depth, 0))
  // Bridge over low water under a broken flat pad only. Never replace
  // water, bridge an open shoreline or close a long narrow channel.
  const wet = manual && floor?.name === 'water'
  if (!manual && depth > 6) return
  if (depth > patch.MAX_DEPTH || (wet ? depth < 4 : !ground(floor) && !rubble(floor)) ||
      occupied(bot, p, p.y - (wet ? patch.MAX_DEPTH : depth))) return
  if (wet || depth > 6 || Math.min(...spans) > 6) {
    // A peer cap can narrow a previously approved opening.
    if (spans.length !== 2 || (!approved && Math.min(...spans) <= 2 && Math.max(...spans) > 5)) return
  }
  let turf = 0, cobble = 0, suspended = 0
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
    const q = p.offset(x, 0, z)
    const b = bot.blockAt(q)
    if (Math.abs(x) + Math.abs(z) === 1) {
      if (reserved(ctx, q) || !openAbove(bot, q, area.maxY, true, true)) return
      for (let i = 0; i < depth; i++) {
        const wall = bot.blockAt(q.offset(0, -i, 0))
        if (manual && i >= 3 && wall?.name === 'water') continue
        if (manual && wall?.name === 'cobbled_deepslate' && wall.boundingBox === 'block') continue
        if (!ground(wall) && !air(wall) && !rubble(wall)) return
      }
    }
    if (rubble(b)) cobble++
    else if (ground(b) && ['grass_block', 'dirt'].includes(b.name)) turf++
    else continue
    if (air(bot.blockAt(q.offset(0, -1, 0)))) suspended++
  }
  if (turf >= 3 && cobble >= 3 && suspended >= 4) return layer
}

function fills(bot, ctx, area, claimed) {
  const jobs = []
  const manual = !!claimed
  claimed ??= new Set()
  for (const y of [...surfaces(bot, area).keys()].sort((a, b) => b - a)) {
    if (y >= area.minY + RISE || (manual && y === area.minY - 1)) continue
    const level = { ...area, minY: y + 1 }
    const covers = new Map()
    const targets = patch.survey(bot, level, null, covers)
    const columns = new Map()
    const accepted = new Map()
    for (const p of targets) if (p.y === y) columns.set(key(p), p)
    // Keep patch's original target order and Vec3 identity (cover keys).
    // Filter whole groups together, including diagonal contacts.
    for (const [k, start] of columns) {
      const pit = new Map([[k, start]])
      columns.delete(k)
      for (const p of pit.values()) {
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
          const id = key(p.offset(dx, 0, dz))
          if (columns.has(id)) pit.set(id, columns.get(id))
          columns.delete(id)
        }
      }
      // A restarted cover can have dirt above air between the remaining
      // targets. Check the original pit, including those covered columns,
      // so they cannot be mistaken for an undercut wall.
      const original = covers.get(start)?.pit
      if (original) for (const p of original.values()) {
        pit.set(key(p), p)
        columns.delete(key(p))
      }
      if ([...pit.keys()].some(id => claimed.has(id)) || !safePit(bot, ctx, area, pit)) continue
      for (const id of pit.keys()) { accepted.set(id, pit); claimed.add(id) }
    }
    const safe = targets.filter(p => accepted.has(key(p)))
    if (!safe.length) continue
    for (const p of covers.keys()) if (!accepted.has(key(p))) covers.delete(p)
    const approved = new Set(safe.map(String))
    const safeGround = (body, state, p) => {
      const pit = accepted.get(key(p))
      return !!pit && approved.has(String(p)) && valid(body, area) && safePit(body, state, area, pit, approved)
    }
    jobs.push({ area: level, targets: safe, covers, approved, placed: 0, filled: 0, next: 0, safeGround })
  }
  // Large patch commands retain the bounded grade scan. The more
  // expensive search for other local levels stays within tidy's radius.
  const span = manual ? 128 : 32
  if (!valid(bot, area, span)) return jobs
  const layers = new Map()
  for (let x = area.minX; x <= area.maxX; x++) for (let z = area.minZ; z <= area.maxZ; z++) {
    const p = new Vec3(x, area.minY - 1, z)
    if (claimed.has(key(p))) continue
    const layer = flatGap(bot, ctx, area, p, manual)
    if (layer) layers.set(p, layer)
  }
  if (layers.size) {
    const targets = [...layers.keys()]
    patch.rotateColumns(bot, targets)
    targets.sort((a, b) => layers.get(a) - layers.get(b))
    const safeGround = (body, state, p) => layers.has(p) && valid(body, area, span) && flatGap(body, state, area, p, manual, true) === 1
    jobs.push({ area, targets, covers: new Map(), flatGap: true, placed: 0, filled: 0, next: 0, safeGround })
  }
  return jobs
}

// Keep the original bottom-up survey first. Reserve whole columns so
// a second local grade cannot target the floor of a pit already capped.
function jobs(bot, ctx, area) {
  const covers = new Map()
  const targets = patch.survey(bot, area, null, covers)
  const result = []
  if (targets.length) result.push({ area, targets, covers, approved: new Set(targets.map(String)), placed: 0, filled: 0, next: 0 })
  const claimed = new Set(targets.map(key))
  const band = { ...area, maxY: Math.min(area.maxY, area.minY + 24) }
  return result.concat(fills(bot, ctx, band, claimed))
}

module.exports = { jobs, fills, bumps, safeBump }
