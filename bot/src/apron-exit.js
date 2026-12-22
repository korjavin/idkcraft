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
// refill a blind, open-topped shaft outside the castle, never a foothold
// at or above walking grade. The world and scar ledger are re-read per rise.
function refusal(bot, ctx, cell) {
  const { x, y, z } = cell
  const site = ctx.castle.site
  const grade = site.y
  const dim = bot.game?.dimension
  if (!dim || y >= grade || y < grade - 4 || !castle.apronOf(ctx.castle, cell) ||
      castle.anyCastle(ctx, c => castle.inFootprint(c, { x, y: c.site.y, z })) ||
      reserved(ctx, cell)) return 'site'
  const floor = bot.blockAt(new Vec3(x, y - 1, z))
  if (!fullBlock(floor) || !(ground.has(floor.name) || floor.name === 'cobblestone')) return 'support'
  const open = p => bot.blockAt(p)?.name === 'air' &&
    !cellOccupiedByPlayer(bot, p.x, p.y, p.z, true) && !cellOccupiedByMob(bot, p.x, p.y, p.z)
  const natural = p => {
    const b = bot.blockAt(p)
    return ground.has(b?.name) && fullBlock(b)
  }
  let cuts = 0, currentCut = false
  for (let h = y; h <= grade + 1; h++) {
    const p = new Vec3(x, h, z)
    if (!open(p)) return 'occupied'
    if (litter.planned(ctx, p, 'dirt')) return 'plan'
    if (h >= grade) continue
    if (!sides.every(([dx, dz]) => natural(p.offset(dx, 0, dz)))) return 'wall'
    const cut = ctx.scars?.find(e => e.x === x && e.y === h && e.z === z && e.dim === dim)
    if (cut && (cut.cause !== 'dig' || !ground.has(cut.name))) return 'scar'
    if (cut) { cuts++; if (h === y) currentCut = true }
  }
  // A capped top can lose its scar. Stop one jump below grade in that
  // case. Only the bottom support can lack its own recorded cut.
  if (!currentCut && !(y === grade - 4 && cuts >= 2)) return 'missing-scar'
  if (!sides.some(([dx, dz]) => {
    const p = new Vec3(x + dx, grade, z + dz)
    return natural(p.offset(0, -1, 0)) && open(p) && open(p.offset(0, 1, 0))
  })) return 'no-exit'
  return null
}

function allowed(bot, ctx, cell) {
  if (process.env.BOT_BODY !== 'baritone' || !ctx.work || ctx.paused || !ctx.castle?.fleetProject ||
      ctx.castle.phase !== 'complete' || ctx.castle.parked || ctx.retreat?.action !== 'pillar' ||
      ctx.recovery?.retreatOwner !== ctx.retreat || ctx.recovery.action !== 'pillar_up') return false
  let reason
  try { reason = refusal(bot, ctx, cell) } catch (_) { reason = 'unknown' }
  if (!reason) return true
  const now = Date.now()
  if (!(reportAt.get(ctx) > now)) {
    reportAt.set(ctx, now + 60000)
    console.log(`apron escape refused=${reason} at=${cell.x},${cell.y},${cell.z}`)
  }
  return false
}

module.exports = { allowed }
