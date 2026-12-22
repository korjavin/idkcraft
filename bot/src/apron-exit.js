'use strict'

const Vec3 = require('vec3')
const castle = require('./castle')
const litter = require('./litter')
const reserved = require('./quarry-reserved')
const { fullBlock } = require('./block-shape')
const { cellOccupiedByPlayer, cellOccupiedByMob } = require('./cell-occupancy')

const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const ground = new Set(['stone', 'andesite', 'diorite', 'granite', 'dirt', 'grass_block'])
const reportAt = new WeakMap()

// A retreat can leave the feet one below the recorded dirt cuts. Only
// refill a blind shelter shaft outside the castle, never a foothold
// at or above walking grade. The world and scar ledger are re-read per rise.
function refusal(bot, ctx, cell) {
  const { x, y, z } = cell
  const site = ctx.castle.site
  let grade = site.y
  const dim = bot.game?.dimension
  if (!dim || y > grade + 2 || y < grade - 4 || !castle.apronOf(ctx.castle, cell) ||
      castle.anyCastle(ctx, c => castle.inFootprint(c, { x, y: c.site.y, z })) ||
      reserved(ctx, cell)) return 'site'
  const floor = bot.blockAt(new Vec3(x, y - 1, z))
  if (!fullBlock(floor) || !(ground.has(floor.name) || floor.name === 'cobblestone')) return 'support'
  const obstruction = p => {
    if (cellOccupiedByPlayer(bot, p.x, p.y, p.z, true)) return 'player'
    if (cellOccupiedByMob(bot, p.x, p.y, p.z)) return 'mob'
    const b = bot.blockAt(p)
    if (b?.name === 'air' || b?.name === 'cave_air') return null
    if (p.y >= grade && ['short_grass', 'tall_grass', 'torch'].includes(b?.name) &&
        b.boundingBox === 'empty' && b.shapes?.length === 0 && !b.isWaterlogged) return null
    return b?.name || 'unloaded'
  }
  const natural = p => {
    const b = bot.blockAt(p)
    return ground.has(b?.name) && fullBlock(b)
  }
  // Away from the fence the terrain can rise above the yard. Stop at
  // the lowest natural ledge, even when the recorded cut extends higher.
  if (y >= grade) {
    if (castle.anyCastle(ctx, c => castle.apronOf(c, { x, z }, 3))) return 'fence'
    grade = y + 1
    while (grade <= site.y + 3 && sides.every(([dx, dz]) => natural(new Vec3(x + dx, grade, z + dz)))) grade++
    if (grade > site.y + 3) return 'high'
  }
  let cuts = 0, currentCut = false
  for (let h = y; h <= grade + 1; h++) {
    const p = new Vec3(x, h, z)
    const obstacle = obstruction(p)
    // The first jump fits under a flush shelter cap three blocks up.
    // The existing dig_pillar checks own the next rise and any cap dig.
    const cap = h === grade - 1 && h === y + 3 && ['dirt', 'cobblestone', 'grass_block'].includes(obstacle)
    if (obstacle && !cap) return `occupied:${h}:${obstacle}`
    if (litter.planned(ctx, p, 'dirt')) return 'plan'
    if (h >= grade) continue
    if (!sides.every(([dx, dz]) => natural(p.offset(dx, 0, dz)))) return `wall:${h}`
    const cut = ctx.scars?.find(e => e.x === x && e.y === h && e.z === z && e.dim === dim)
    if (cut && (cut.cause !== 'dig' || !ground.has(cut.name))) return 'scar'
    if (cut) { cuts++; if (h === y) currentCut = true }
  }
  // A capped top can lose its scar. Stop one jump below grade in that
  // case. Only the bottom support can lack its own recorded cut.
  if (!currentCut && !(y === site.y - 4 && cuts >= 2)) return 'missing-scar'
  if (!sides.some(([dx, dz]) => {
    const p = new Vec3(x + dx, grade, z + dz)
    return natural(p.offset(0, -1, 0)) && !obstruction(p) && !obstruction(p.offset(0, 1, 0))
  })) return 'no-exit'
  return null
}

function allowed(bot, ctx, cell) {
  if (process.env.BOT_BODY !== 'baritone' || !ctx.work || ctx.paused || !ctx.castle?.fleetProject ||
      ctx.castle.phase !== 'complete' || ctx.castle.parked || ctx.retreat?.action !== 'pillar' ||
      ctx.recovery?.retreatOwner !== ctx.retreat || !['pillar_up', 'dig_pillar'].includes(ctx.recovery.action)) return false
  let reason
  try { reason = refusal(bot, ctx, cell) } catch (_) { reason = 'unknown' }
  if (!reason) return true
  const now = Date.now()
  if (!(reportAt.get(ctx) > now)) {
    reportAt.set(ctx, now + 60000)
    const { x, y, z } = cell
    const column = Array.from({ length: 6 }, (_, i) => {
      try { return bot.blockAt(new Vec3(x, y + i, z))?.name || '?' } catch (_) { return '?' }
    })
    const cuts = ctx.scars?.filter(e => e.x === x && e.z === z && e.dim === bot.game?.dimension).map(e => e.y)
    console.log(`apron escape refused=${reason} at=${x},${y},${z} column=${column.join(',')} scars=${cuts?.slice(-6).join(',') || 'none'}`)
  }
  return false
}

// A flat crew can cap all four adjacent columns while another bot is
// standing a block below them. Restore only missing ground, below the
// castle's walking grade and away from every footprint and fence.
function flatFill(bot, ctx, cell) {
  const f = ctx?.flat
  if (process.env.BOT_BODY !== 'baritone' || !f || f.parked || f.phase !== 'fill' || f.tile ||
      ctx.paused || ctx.bring || ctx.lead || ctx.comehome || ctx.gocastle || ctx.retreat ||
      ctx.unstickNoEdit || !bot.game?.dimension || !cell) return false
  const { x, y, z } = cell
  if (![f.cx, f.cz, f.r, f.level].every(Number.isInteger) || f.r < 1 || f.r > 64 ||
      Math.max(Math.abs(x - f.cx), Math.abs(z - f.cz)) > f.r || y > f.level || y < f.level - 1) return false
  try {
    if (!castle.inCastleApron(ctx, cell) || castle.anyCastle(ctx, c =>
      castle.apronOf(c, { x, z }, 3) || (castle.apronOf(c, cell) && y >= c.site.y)) ||
      reserved(ctx, cell) || litter.planned(ctx, cell, 'dirt') || require('./farm-plan').inFieldAt(ctx.farmBuild, cell)) return false
    const p = new Vec3(x, y, z)
    const floor = bot.blockAt(p.offset(0, -1, 0))
    const terrain = b => fullBlock(b) && (ground.has(b.name) || b.name === 'cobblestone' || b.name === 'tuff')
    if (!terrain(floor) && !(fullBlock(floor) && floor.name.endsWith('_log'))) return false
    const clear = q => ['air', 'cave_air'].includes(bot.blockAt(q)?.name) &&
      !cellOccupiedByPlayer(bot, q.x, q.y, q.z, true) && !cellOccupiedByMob(bot, q.x, q.y, q.z)
    if (![0, 1, 2, 3].every(dy => clear(p.offset(0, dy, 0)))) return false
    let exit = false
    for (const [dx, dz] of sides) {
      const q = p.offset(dx, 0, dz)
      const upper = q.offset(0, 1, 0)
      const cap = terrain(bot.blockAt(upper))
      const base = terrain(bot.blockAt(q))
      if ((!base && !cap) || (!base && !clear(q)) || (!cap && !clear(upper))) return false
      if ((!cap || y < f.level) && clear(q.offset(0, 2, 0)) && clear(q.offset(0, 3, 0))) exit = true
    }
    return exit
  } catch (_) { return false }
}

module.exports = { allowed, flatFill }
