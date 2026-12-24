'use strict'

const Vec3 = require('vec3')
const trees = require('./tidy-trees')
const ground = require('./tidy-ground')
const litter = require('../litter')
const { cellOccupied, cellOccupiedByMob } = require('../cell-occupancy')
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
        cellOccupied(bot, p.x, p.y + 1, p.z) || cellOccupiedByMob(bot, p.x, p.y + 1, p.z)) break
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

function safe(bot, ctx, t, area, peeling) {
  const { pos: p, name, kind } = t
  if (bot.game.dimension !== area.dimension) return false
  if (kind === 'tree' || kind === 'debris') return trees.safe(bot, ctx, p, area)
  if (kind === 'pillar') return bot.blockAt(p)?.name === name && pillar(bot, ctx, p, area, t.base).length > 0
  if (kind === 'bump') return ground.safeBump(bot, ctx, p, area)
  const b = bot.blockAt(p)
  if (b?.name !== name || b.diggable === false || litter.planned(ctx, p, name) ||
      flat.structureNear(bot, p.x, p.y, p.z) || flat.shaveDenied(bot, ctx, b, kind === 'support') ||
      structureOwner(ctx, p, name, b.getProperties?.()) || cellOccupied(bot, p.x, p.y + 1, p.z) ||
      cellOccupiedByMob(bot, p.x, p.y + 1, p.z)) return false
  if (kind === 'support') return !protectedFloor(bot, ctx, p) && trees.receipt(ctx, p, name, area.dimension) && free(bot, p, name, peeling)
  if (isOwnPlaced(ctx, b)) return false
  return kind === 'dry' && air(bot.blockAt(p.offset(0, 1, 0)))
}

function plan(bot, ctx, center, radius) {
  const area = { minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius,
    minY: center.y, maxY: center.y + 24, dimension: bot.game.dimension }
  const targets = []
  const add = (pos, kind) => targets.push({ pos, name: bot.blockAt(pos).name, kind })
  const pillars = [], fragments = [], groundTargets = [], hanging = []
  for (let y = area.maxY; y >= area.minY - 4; y--) {
    for (let x = area.minX; x <= area.maxX; x++) for (let z = area.minZ; z <= area.maxZ; z++) {
      const pos = new Vec3(x, y, z)
      const name = bot.blockAt(pos)?.name
      // Evidence for reporting only. A bare or ambiguous log never grants a cut.
      if (name?.endsWith('_log') && y >= area.minY + 2 && air(bot.blockAt(pos.offset(0, -1, 0))) &&
          air(bot.blockAt(pos.offset(0, -2, 0)))) hanging.push(pos)
      if (dry.has(name)) groundTargets.push({ pos, name, kind: 'dry' })
      else if (litter.SCAFFOLD.test(name) && trees.receipt(ctx, pos, name, area.dimension)) groundTargets.push({ pos, name, kind: 'support' })
      else if (y >= area.minY - 1 && name === 'dirt' && air(bot.blockAt(pos.offset(0, 1, 0))) &&
          bot.blockAt(pos.offset(0, -1, 0))?.name === 'dirt' &&
          bot.blockAt(pos.offset(0, -2, 0))?.name === 'dirt') pillars.push(pos)
      else if (y > area.minY && trees.loose.has(name) && air(bot.blockAt(pos.offset(0, -1, 0)))) fragments.push(pos)
    }
  }
  const selected = new Set()
  for (const p of trees.survey(bot, ctx, area, fragments)) {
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
  return { area, targets, protectedCount, hanging: hanging.filter(p => !trees.rooted(bot, p, rooted)), safe }
}

module.exports = { plan, fills: ground.fills }
