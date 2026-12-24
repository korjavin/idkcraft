'use strict'

// A later supply trip must not harvest the floor of a previous flat job.
function saved(rows) {
  if (!Array.isArray(rows)) return []
  return rows.filter(s => s && typeof s.dimension === 'string' && s.dimension &&
    [s.cx, s.cz, s.r, s.level].every(Number.isSafeInteger) && s.r > 0 && s.r <= 256).slice(-32)
}

function remember(bot, ctx, { cx, cz, r, level }) {
  const dimension = bot.game?.dimension
  if (!dimension) return
  const other = (ctx.flatSurfaces || []).filter(s => s.cx !== cx || s.cz !== cz || s.r !== r || s.dimension !== dimension)
  ctx.flatSurfaces = saved([...other, { cx, cz, r, level, dimension }])
}

function protectedFloor(bot, ctx, p) {
  return !!p && !!ctx?.flatSurfaces?.some(s => s.dimension === bot.game?.dimension &&
    s.level === p.y && Math.max(Math.abs(p.x - s.cx), Math.abs(p.z - s.cz)) <= s.r)
}

module.exports = { saved, remember, protectedFloor }
