'use strict'

const Vec3 = require('vec3')
const trees = require('./tidy-trees')
const ground = require('./tidy-ground')
const litter = require('../litter')
const { cellOccupied, cellOccupiedByMob } = require('../cell-occupancy')
const flat = require('./flat')
const { structureOwner, isOwnPlaced } = require('./util')

const dry = new Set(['dead_bush', 'short_dry_grass', 'tall_dry_grass'])
const loose = new Set(['dirt', 'coarse_dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack'])
const air = b => b?.name === 'air' || b?.name === 'cave_air'

function receipt(ctx, p, name, dimension) {
  return ctx.litter?.some(e => e.x === p.x && e.y === p.y && e.z === p.z && e.name === name && e.dim === dimension)
}

// Only peel a free-standing column from above. Without placement evidence
// require air under it too, so a post rooted in the ground stays intact.
function free(bot, p, tracked) {
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    if ((x || z) && !air(bot.blockAt(p.offset(x, 0, z)))) return false
    if (!air(bot.blockAt(p.offset(x, 1, z)))) return false
    if (!tracked && !air(bot.blockAt(p.offset(x, -1, z)))) return false
  }
  return true
}

function safe(bot, ctx, t, area) {
  const { pos: p, name, kind } = t
  if (bot.game.dimension !== area.dimension) return false
  if (kind === 'tree') return trees.safe(bot, ctx, p, area)
  if (kind === 'bump') return ground.safeBump(bot, ctx, p, area)
  const b = bot.blockAt(p)
  if (b?.name !== name || b.diggable === false || litter.planned(ctx, p, name) ||
      flat.structureNear(bot, p.x, p.y, p.z) || flat.shaveDenied(bot, ctx, b, kind === 'support' || kind === 'debris') ||
      structureOwner(ctx, p, name, b.getProperties?.()) || cellOccupied(bot, p.x, p.y + 1, p.z) ||
      cellOccupiedByMob(bot, p.x, p.y + 1, p.z)) return false
  if (kind === 'support') return receipt(ctx, p, name, area.dimension) && free(bot, p, true)
  if (isOwnPlaced(ctx, b)) return false
  return kind === 'dry' ? air(bot.blockAt(p.offset(0, 1, 0))) : free(bot, p, false)
}

function plan(bot, ctx, center, radius) {
  const area = { minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius,
    minY: center.y, maxY: center.y + 24, dimension: bot.game.dimension }
  const targets = []
  const add = (pos, kind) => targets.push({ pos, name: bot.blockAt(pos).name, kind })
  for (const p of trees.survey(bot, ctx, area)) add(p, 'tree')
  for (let y = area.maxY; y >= area.minY - 4; y--) {
    for (let x = area.minX; x <= area.maxX; x++) for (let z = area.minZ; z <= area.maxZ; z++) {
      const pos = new Vec3(x, y, z)
      const name = bot.blockAt(pos)?.name
      if (dry.has(name)) add(pos, 'dry')
      else if (litter.SCAFFOLD.test(name) && receipt(ctx, pos, name, area.dimension)) add(pos, 'support')
      else if (y > area.minY && loose.has(name) && free(bot, pos, false)) add(pos, 'debris')
    }
  }
  for (const p of ground.bumps(bot, ctx, area)) add(p, 'bump')
  return { area, targets, safe }
}

module.exports = { plan, fills: ground.fills }
