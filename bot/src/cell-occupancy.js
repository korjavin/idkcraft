'use strict'

function covers(ent, x, y, z) {
  const p = ent && ent.position
  if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return false
  const fx = Math.floor(p.x)
  const fy = Math.floor(p.y)
  const fz = Math.floor(p.z)
  return fx === x && fz === z && (fy === y || fy + 1 === y)
}

// Never place into the bot's own feet/head or any visible player's feet/head.
// Split three ways: self-occupancy steps aside (the bot can move), a camping
// player counts toward the skip, and the union stays for support cells.
function cellOccupiedSelf(bot, x, y, z) {
  try {
    return !!(bot.entity && covers(bot.entity, x, y, z))
  } catch (_) {
    return false
  }
}

function cellOccupiedByPlayer(bot, x, y, z, ignoreSelf = false) {
  try {
    // Raw roster, worker included on purpose (revmux 02 core-1): this is a
    // collision check, not a presence count, and the worker has a hitbox.
    for (const player of Object.values((bot && bot.players) || {})) {
      if (ignoreSelf && player?.entity === bot.entity) continue
      if (player && player.entity && covers(player.entity, x, y, z)) return true
    }
  } catch (_) { /* unverifiable: treat as free, the place may refuse */ }
  return false
}

// A mob standing in the cap cell makes the server reject the placement
// (cm0.1: verified on the rig — 0/6 placed into a sheep, 6/6 into the
// empty cell). Attempting into it burns all three attempts and skips a
// fillable hole as refused, so a mob waits out like a player instead.
// Only colliding entities count: drops, orbs and projectiles never block
// a placement (5/5 placed into a cell holding only a drop), so a hole
// holding a stray drop still places. Boats count: they do collide.
const NONBLOCKERS = new Set(['item', 'item_stack', 'experience_orb'])
// Wide-mob overhang (hzw): covers() only tests the floored centre, but a
// cow (0.9) or spider (1.4) centred in the neighbour cell overhangs the
// cap with its hitbox and the server still refuses the placement (rig:
// overhanging cow/spider 0/6 each, same 'still air' text). For mobs test
// box overlap instead; players/self keep covers(). A missing width
// (unknown entity, old mocks) falls back to covers(), i.e. cm0.1 behavior.
function mobOverlaps(ent, x, y, z) {
  const p = ent && ent.position
  if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return false
  const w = ent.width
  if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) return covers(ent, x, y, z)
  if (Math.abs(p.x - (x + 0.5)) >= 0.5 + w / 2) return false
  if (Math.abs(p.z - (z + 0.5)) >= 0.5 + w / 2) return false
  const fy = Math.floor(p.y)
  return fy === y || fy + 1 === y
}
function cellOccupiedByMob(bot, x, y, z) {
  try {
    for (const e of Object.values((bot && bot.entities) || {})) {
      if (!e || !e.position) continue
      if (e.type === 'player' || e.type === 'projectile') continue
      if (bot.entity && e === bot.entity) continue
      if (NONBLOCKERS.has((e.name || '').toLowerCase())) continue
      if (mobOverlaps(e, x, y, z)) return true
    }
  } catch (_) { /* unverifiable: treat as free, the place may refuse */ }
  return false
}

function cellOccupied(bot, x, y, z) {
  return cellOccupiedSelf(bot, x, y, z) || cellOccupiedByPlayer(bot, x, y, z)
}

// Temporary scaffolds can be dozens of blocks tall. Include peers and
// players straddling a block edge, even when the base is far below them.
function playerAbove(bot, x, y, z, ignoreSelf = false) {
  const above = p => p && p.y > y && Math.abs(p.x - x - 0.5) < 0.85 && Math.abs(p.z - z - 0.5) < 0.85
  if (!ignoreSelf && above(bot.entity?.position)) return true
  return Object.values(bot.players || {}).some(player =>
    (!ignoreSelf || player?.entity !== bot.entity) && above(player?.entity?.position))
}

module.exports = { playerAbove, cellOccupied, cellOccupiedSelf, cellOccupiedByPlayer, cellOccupiedByMob }
