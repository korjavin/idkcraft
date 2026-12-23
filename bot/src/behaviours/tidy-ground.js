'use strict'

const Vec3 = require('vec3')
const castle = require('../castle')
const farm = require('../farm-plan')
const patch = require('./patch')
const { denyReason, inHouseFootprint, isOwnPlaced } = require('./util')

const RISE = 4
const soil = new Set(['dirt', 'grass_block', 'coarse_dirt', 'podzol', 'stone', 'andesite', 'diorite', 'granite', 'deepslate', 'clay'])
const ground = b => b?.boundingBox === 'block' && soil.has(b.name) && !b.isWaterlogged && String(b.getProperties?.()?.waterlogged) !== 'true'
const air = b => b?.name === 'air' || b?.name === 'cave_air'
const key = p => p.x + ',' + p.z

function valid(bot, a) {
  return a && typeof a.dimension === 'string' && bot.game?.dimension === a.dimension && [a.minX, a.minY, a.minZ, a.maxX, a.maxY, a.maxZ].every(Number.isSafeInteger) &&
    a.maxX - a.minX <= 32 && a.maxZ - a.minZ <= 32 && a.maxY - a.minY <= 24
}

function reserved(ctx, p) {
  const s = ctx?.farmBuild?.site
  return inHouseFootprint(ctx?.home, p) || castle.anyCastle(ctx, st => castle.apronOf(st, { x: p.x, z: p.z })) ||
    (s && p.x >= s.x && p.x < s.x + farm.W && p.z >= s.z && p.z < s.z + farm.D)
}

function occupied(bot, p, bottom) {
  return [bot.entity, ...Object.values(bot.players || {}).map(o => o?.entity), ...Object.values(bot.entities || {})]
    .some(e => e?.position && e.name !== 'item' && e.type !== 'projectile' &&
      e.position.y >= bottom && e.position.y < p.y + 2 &&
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
  const b = bot.blockAt(p)
  if (!ground(b) || !['dirt', 'grass_block'].includes(b.name) || b.diggable === false) return false
  // Only a single raised cube on an otherwise level natural 3x3 pad.
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    const q = p.offset(dx, 0, dz)
    const floor = bot.blockAt(q.offset(0, -1, 0))
    if ((dx || dz) && !air(bot.blockAt(q))) return false
    if (!ground(floor) || isOwnPlaced(ctx, floor) || !openAbove(bot, q, area.maxY)) return false
  }
  return !reserved(ctx, p) && !isOwnPlaced(ctx, b) && !denyReason(bot, b, ctx) && !occupied(bot, p, p.y)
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
    while (depth <= 16 && air(bot.blockAt(p.offset(0, -depth, 0)))) depth++
    const bottom = p.offset(0, -depth, 0)
    const floor = bot.blockAt(bottom)
    if (depth > 16 || !ground(floor) || occupied(bot, p, bottom.y)) return false
    // A two-block repair puts its own approved dirt below the final cap.
    if (isOwnPlaced(ctx, floor) && !(floor.name === 'dirt' && approved?.has(String(bottom)))) return false
    let grass = 0, rubble = 0
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const q = p.offset(dx, 0, dz)
      if (pit.has(key(q))) continue
      if (!openAbove(bot, q, area.maxY, true, true)) return false
      for (let i = 0; i < (dx && dz ? 1 : depth); i++) {
        const wall = bot.blockAt(q.offset(0, -i, 0))
        if (isOwnPlaced(ctx, wall)) return false
        if (wall?.name === 'grass_block' && i === 0 && (!dx || !dz)) grass++
        if (pit.size === 1 && depth === 1 && wall?.name === 'cobblestone' &&
            wall.boundingBox === 'block' && !wall.isWaterlogged && String(wall.getProperties?.()?.waterlogged) !== 'true' && !reserved(ctx, q)) rubble++
        else if (!ground(wall)) return false
      }
    }
    // Only a one-cell shallow divot in grass, never a paved opening.
    if (rubble > 3 || (rubble && grass < 2)) return false
  }
  return true
}

function fills(bot, ctx, area) {
  const jobs = []
  const claimed = new Set()
  for (const y of [...surfaces(bot, area).keys()].sort((a, b) => b - a)) {
    if (y >= area.minY + RISE) continue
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
  return jobs
}

module.exports = { fills, bumps, safeBump }
