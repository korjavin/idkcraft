'use strict'

const Vec3 = require('vec3')
const trees = require('./tidy-trees')
const ground = require('./tidy-ground')
const litter = require('../litter')
const { playerAbove, cellOccupiedByMob } = require('../cell-occupancy')
const flat = require('./flat')
const { protectedFloor } = require('../flat-surfaces')
const { structureOwner, isOwnPlaced } = require('./util')

const dry = new Set(['dead_bush', 'short_dry_grass', 'tall_dry_grass'])
const air = b => b?.name === 'air' || b?.name === 'cave_air'

// Only peel a pillar from above when the sides are clear.
function free(bot, p, name, peeling) {
  const clear = b => {
    if (air(b)) return true
    if (name !== 'dirt' || !b?.name?.endsWith('_leaves') || b.isWaterlogged) return false
    const props = b.getProperties?.()
    return String(props?.persistent) === 'false' && String(props.waterlogged) !== 'true' &&
      Number(props.distance) >= 1 && Number(props.distance) <= 7
  }
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    if ((x || z) && !clear(bot.blockAt(p.offset(x, 0, z)))) return false
    const above = p.offset(x, 1, z)
    if (!clear(bot.blockAt(above)) && (x || z || !peeling?.has(String(above)))) return false
  }
  return true
}

// Old dirt scaffolds can outlive the bot's placement ledger. Require a clear
// 1x1 shaft starting on a level pad, with no fittings or adjacent builds.
// Recheck the remaining column on every cut, even after it gets shorter.
function pillar(bot, ctx, top, area, base) {
  const column = []
  const peeling = new Set()
  for (let p = top; p.y >= area.minY - 4; p = p.offset(0, -1, 0)) {
    const b = bot.blockAt(p)
    if (b?.name !== 'dirt' || !free(bot, p, b.name, peeling) ||
        protectedFloor(bot, ctx, p) || isOwnPlaced(ctx, b) || litter.planned(ctx, p, b.name) ||
        flat.structureNear(bot, p.x, p.y, p.z) || flat.shaveDenied(bot, ctx, b, true) ||
        b.diggable === false || b.isWaterlogged || String(b.getProperties?.()?.waterlogged) === 'true' ||
        playerAbove(bot, p.x, p.y, p.z) || cellOccupiedByMob(bot, p.x, p.y + 1, p.z)) break
    column.push({ pos: p, name: b.name, kind: 'pillar' })
    peeling.add(String(p))
  }
  const bottom = column.at(-1)?.pos
  if (!bottom || (base ? !bottom.equals(base) : column.length < 3) || Math.abs(bottom.y - area.minY) > 3) return []
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    const b = bot.blockAt(bottom.offset(x, -1, z))
    if (!/^(grass_block|dirt|stone|andesite|granite|diorite|cobblestone)$/.test(b?.name) ||
        b.boundingBox !== 'block' || b.isWaterlogged || String(b.getProperties?.()?.waterlogged) === 'true') return []
  }
  return column.map(t => ({ ...t, base: bottom }))
}

const shaft = name => name === 'cobblestone' || name === 'dirt' || name === 'granite'
const faces = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const key = p => [p.x, p.y, p.z].join(',')
const scaffold = (ctx, p, b) => b && ctx.deforest?.supports?.get(key(p))?.name === b.name
function open(ctx, p, b) {
  return air(b) || scaffold(ctx, p, b) || (b?.name?.endsWith('_leaves') && !b.isWaterlogged &&
    String(b.getProperties?.()?.persistent) === 'false')
}

function levelPad(bot, p) {
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    if (!/^(grass_block|stone)$/.test(bot.blockAt(p.offset(x, 0, z))?.name)) return false
  }
  return true
}

function removable(bot, ctx, p, b) {
  return b && b.diggable !== false && !b.isWaterlogged && !protectedFloor(bot, ctx, p) &&
    !litter.planned(ctx, p, b.name) && !structureOwner(ctx, p, b.name, b.getProperties?.()) &&
    !flat.shaveDenied(bot, ctx, b, true) && !playerAbove(bot, p.x, p.y, p.z) &&
    !cellOccupiedByMob(bot, p.x, p.y + 1, p.z)
}

// Old builds left suspended shafts with short lateral steps between climbs.
// Follow the complete component. A platform, wall, attachment or unknown
// edge disqualifies the whole candidate, never just the offending row.
function columnGroup(bot, ctx, area, start, seen) {
  const members = new Map(), queue = [start], lines = new Map()
  let grounded = false
  for (const p of queue) {
    const k = key(p)
    if (members.has(k)) continue
    if (seen.has(k) || p.y < area.minY || p.y > area.maxY || p.x < area.minX || p.x > area.maxX ||
        p.z < area.minZ || p.z > area.maxZ || members.size >= 96) return []
    seen.add(k)
    const b = bot.blockAt(p)
    if (!b || scaffold(ctx, p, b)) return []
    members.set(k, b.name)
    const id = p.x + ',' + p.z
    if (!lines.has(id)) lines.set(id, [])
    lines.get(id).push(p)
    for (const d of faces) {
      const q = p.offset(...d), other = bot.blockAt(q)
      if (open(ctx, q, other)) continue
      if (d[1] === -1 && p.y <= area.minY + 2 && levelPad(bot, q)) {
        grounded = true
        continue
      }
      if (!shaft(other?.name) && other?.name !== 'oak_planks') return []
      queue.push(q)
    }
  }
  // Mixed offcuts left by a climb can form a small crooked pile. Never
  // start at planks or follow them into a post, deck, roof or fitted build.
  const materials = new Set(members.values())
  if (!grounded && members.size <= 12 && lines.size > 1 && materials.size > 1 && materials.has('cobblestone')) {
    const cells = [...lines.values()].flat().sort((a, b) => b.y - a.y)
    const top = cells[0], low = cells.at(-1)
    const span = (axis, row = cells) => Math.max(...row.map(p => p[axis])) - Math.min(...row.map(p => p[axis])) + 1
    const width = span('x'), depth = span('z')
    const levels = Object.values(Object.groupBy(cells, p => p.y))
    const deck = levels.some(row => row.length >= 4 && row.length === span('x', row) * span('z', row))
    if (low.y >= area.minY + 5 && top.y > low.y && !deck && width * depth <= 9 &&
        Math.max(width, depth) <= 4 && width * depth * span('y') > cells.length &&
        cells.every(p => removable(bot, ctx, p, bot.blockAt(p)))) {
      return cells.map(pos => ({ pos, foot: pos, kind: 'column', name: members.get(key(pos)), group: top.x + ',' + top.z, members }))
    }
  }
  if (materials.has('oak_planks')) return []
  const towers = [], steps = []
  for (const line of lines.values()) {
    if (line.length === 1) { steps.push(line[0]); continue }
    line.sort((a, b) => b.y - a.y)
    if (line[0].y - line.at(-1).y !== line.length - 1 ||
        (line.length < 5 && line.at(-1).y < area.minY + 5)) return []
    towers.push(line)
  }
  if (grounded && (towers.length !== 1 || steps.length || flat.structureNear(bot, towers[0][0].x, towers[0].at(-1).y, towers[0][0].z))) return []
  const horizontal = !towers.length
  if (horizontal) {
    // Suspended, one-block-thick walks sometimes have a few side steps.
    // Reject broad decks, full double rows and anything low over a path.
    if (steps.some(p => p.y !== start.y || p.y < area.minY + 5)) return []
    const span = axis => Math.max(...steps.map(p => p[axis])) - Math.min(...steps.map(p => p[axis])) + 1
    const width = span('x'), depth = span('z')
    if (Math.min(width, depth) > 2 || steps.length > 1.5 * Math.max(width, depth)) return []
    const axis = width >= depth ? 'x' : 'z'
    steps.sort((a, b) => a[axis] - b[axis])
    towers.push(steps.splice(0))
  }
  if (towers.length > 2 || steps.length > 4) return []
  towers.sort((a, b) => b[0].y - a[0].y)
  const top = towers[0][0]
  if (towers.length === 2 && (!steps.length || towers[0].at(-1).y !== towers[1][0].y)) return []
  if (steps.length) {
    const join = towers.length === 2 ? towers[1][0] : top
    if (steps.some(p => p.y !== join.y || (p.x !== join.x && p.z !== join.z)) ||
        !steps.every(p => p.x === join.x) && !steps.every(p => p.z === join.z)) return []
  }
  const targets = []
  for (const line of towers) for (const pos of line) {
    if (pos.y === (towers[1]?.[0] || top).y && line === towers[0]) {
      for (const step of steps.sort((a, b) => b.distanceTo(pos) - a.distanceTo(pos))) {
        targets.push({ pos: step, foot: line.at(-1) })
      }
    }
    targets.push({ pos, foot: horizontal ? pos : line.at(-1) })
  }
  if (!targets.every(t => removable(bot, ctx, t.pos, bot.blockAt(t.pos)))) return []
  return targets.map(t => ({ ...t, kind: 'column', name: members.get(key(t.pos)), group: top.x + ',' + top.z, members, grounded }))
}

function columns(bot, ctx, center, radius) {
  const area = { minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius,
    minY: center.y, maxY: center.y + 64, dimension: bot.game.dimension }
  const targets = [], seen = new Set()
  // Every straight run of five crosses a diagonal sample plane. Read
  // raw block definitions until a candidate warrants full block states.
  const read = bot.blockDefinitionAt?.bind(bot) || bot.blockAt.bind(bot)
  // Large scans look between the planes once the main work clears. This also
  // finds short leftovers after an interruption near the end of a run.
  for (let phase = 0; phase < 5 && (radius <= 16 || !targets.length); phase++) {
    for (let x = area.minX; x <= area.maxX; x++) for (let z = area.minZ; z <= area.maxZ; z++) {
      for (let y = area.minY + ((x + z + phase) % 5 + 5) % 5; y <= area.maxY; y += 5) {
        const p = new Vec3(x, y, z)
        if (shaft(read(p)?.name) && !seen.has(key(p))) targets.push(...columnGroup(bot, ctx, area, p, seen))
      }
    }
  }
  const sizes = new Map()
  for (const t of targets) sizes.set(t.group, (sizes.get(t.group) || 0) + 1)
  targets.sort((a, b) => sizes.get(b.group) - sizes.get(a.group))
  return { area, targets, safe }
}

// A clipped branch or dirt step can hang just above a crater, below
// the normal crown threshold. Verify the whole fragment before peeling it.
function floating(bot, ctx, area, start, seen) {
  const members = new Map(), queue = [start], axes = new Set()
  let soil = false, species
  for (const p of queue) {
    const k = key(p)
    if (members.has(k)) continue
    if (seen.has(k) || p.y < area.minY || p.y > area.maxY || p.x < area.minX || p.x > area.maxX ||
        p.z < area.minZ || p.z > area.maxZ || members.size >= 12) return []
    seen.add(k)
    const b = bot.blockAt(p)
    if (!b || !removable(bot, ctx, p, b)) return []
    if (b.name === 'dirt' || b.name === 'grass_block') soil = true
    else if (b.name.endsWith('_log')) {
      const axis = b.getProperties?.()?.axis
      if (!['x', 'y', 'z'].includes(axis) || (species && species !== b.name)) return []
      species = b.name
      axes.add(axis)
    } else return []
    members.set(k, { pos: p, name: b.name })
    for (const d of faces) {
      const q = p.offset(...d)
      if (!air(bot.blockAt(q))) queue.push(q)
    }
  }
  if (!soil && !(axes.has('y') && axes.size > 1)) return []
  return [...members.values()].map(({ pos, name }) => ({ pos, name,
    kind: 'floating', members, group: start.x + ',' + start.z })).sort((a, b) => b.pos.y - a.pos.y)
}

function safe(bot, ctx, t, area, peeling) {
  const { pos: p, name, kind } = t
  if (bot.game.dimension !== area.dimension) return false
  if (kind === 'floating') {
    for (const { pos: q, name: expected } of t.members.values()) {
      const b = bot.blockAt(q)
      if (air(b) && !q.equals(p)) continue
      if (b?.name !== expected || !removable(bot, ctx, q, b)) return false
      for (const d of faces) {
        const n = q.offset(...d)
        if (!t.members.has(key(n)) && !air(bot.blockAt(n))) return false
      }
    }
    return true
  }
  if (kind === 'column') {
    const block = bot.blockAt(p)
    if (block?.name !== name || p.y < t.foot.y || !removable(bot, ctx, p, block)) return false
    return faces.every(d => {
      const q = p.offset(...d), other = bot.blockAt(q)
      return open(ctx, q, other) || (t.grounded && p.equals(t.foot) && d[1] === -1 && levelPad(bot, q)) ||
        (d[1] !== 1 && other && t.members.get(key(q)) === other.name)
    })
  }
  if (kind === 'tree' || kind === 'debris') return trees.safe(bot, ctx, p, area)
  if (kind === 'pillar') return bot.blockAt(p)?.name === name && pillar(bot, ctx, p, area, t.base).length > 0
  if (kind === 'bump') return ground.safeBump(bot, ctx, p, area)
  const b = bot.blockAt(p)
  if (b?.name !== name || b.diggable === false || litter.planned(ctx, p, name) ||
      flat.structureNear(bot, p.x, p.y, p.z) || flat.shaveDenied(bot, ctx, b, kind === 'support') ||
      structureOwner(ctx, p, name, b.getProperties?.()) || playerAbove(bot, p.x, p.y, p.z) ||
      cellOccupiedByMob(bot, p.x, p.y + 1, p.z)) return false
  if (kind === 'support') return !protectedFloor(bot, ctx, p) && trees.receipt(ctx, p, name, area.dimension) && free(bot, p, name, peeling)
  if (isOwnPlaced(ctx, b)) return false
  return kind === 'dry' && air(bot.blockAt(p.offset(0, 1, 0)))
}

function plan(bot, ctx, center, radius, groupOf) {
  const area = { minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius,
    minY: center.y, maxY: center.y + 24, dimension: bot.game.dimension }
  const targets = []
  const add = (pos, kind) => targets.push({ pos, name: bot.blockAt(pos).name, kind })
  const loose = []
  const pillars = [], fragments = [], groundTargets = [], hanging = []
  for (let y = area.maxY; y >= area.minY - 4; y--) {
    for (let x = area.minX; x <= area.maxX; x++) for (let z = area.minZ; z <= area.maxZ; z++) {
      const pos = new Vec3(x, y, z)
      const name = bot.blockAt(pos)?.name
      // Evidence for reporting only. A bare or ambiguous log never grants a cut.
      if (name?.endsWith('_log') && y >= area.minY + 2 && air(bot.blockAt(pos.offset(0, -1, 0))) &&
          air(bot.blockAt(pos.offset(0, -2, 0)))) hanging.push(pos)
      if (y >= area.minY && (name?.endsWith('_log') || name === 'grass_block' || name === 'dirt') &&
          air(bot.blockAt(pos.offset(0, -1, 0)))) loose.push(pos)
      if (dry.has(name)) groundTargets.push({ pos, name, kind: 'dry' })
      else if (litter.SCAFFOLD.test(name) && trees.receipt(ctx, pos, name, area.dimension)) groundTargets.push({ pos, name, kind: 'support' })
      else if (y >= area.minY - 1 && name === 'dirt' && air(bot.blockAt(pos.offset(0, 1, 0))) &&
          bot.blockAt(pos.offset(0, -1, 0))?.name === 'dirt' &&
          bot.blockAt(pos.offset(0, -2, 0))?.name === 'dirt') pillars.push(pos)
      else if (y > area.minY && trees.loose.has(name) && air(bot.blockAt(pos.offset(0, -1, 0)))) fragments.push(pos)
    }
  }
  const tall = columns(bot, ctx, center, radius)
  const selected = new Set(tall.targets.map(t => String(t.pos)))
  targets.push(...tall.targets)
  for (const p of trees.survey(bot, ctx, area, fragments, groupOf)) {
    if (selected.has(String(p))) continue
    const name = bot.blockAt(p).name
    selected.add(String(p))
    add(p, trees.loose.has(name) ? 'debris' : 'tree')
  }
  for (const top of pillars) {
    if (selected.has(String(top))) continue
    for (const t of pillar(bot, ctx, top, area)) {
      selected.add(String(t.pos))
      targets.push(t)
    }
  }
  const seen = new Set()
  for (const start of loose) {
    if (selected.has(String(start)) || seen.has(key(start))) continue
    const group = floating(bot, ctx, area, start, seen)
    if (group.some(t => selected.has(String(t.pos)))) continue
    for (const t of group) {
      selected.add(String(t.pos))
      targets.push(t)
    }
  }
  // Count a lower support only when the one above is scheduled first.
  // Execution rechecks the real column without the planning exemption.
  let protectedCount = 0
  for (const t of groundTargets) {
    if (selected.has(String(t.pos))) continue
    if (!safe(bot, ctx, t, area, selected)) { protectedCount++; continue }
    targets.push(t)
    if (t.kind === 'support') selected.add(String(t.pos))
  }
  for (const p of ground.bumps(bot, ctx, area)) if (!selected.has(String(p))) add(p, 'bump')
  const rooted = new Set()
  // Ground and tree rules retain their original 24-block survey bounds.
  return { area: tall.targets.length ? tall.area : area, targets, protectedCount,
    hanging: hanging.filter(p => !trees.rooted(bot, p, rooted)),
    safe: (b, c, t) => safe(b, c, t, t.kind === 'column' ? tall.area : area) }
}

function fills(bot, ctx, area) {
  return ground.fills(bot, ctx, { ...area, maxY: Math.min(area.maxY, area.minY + 24) })
}

module.exports = { plan, columns, fills }
