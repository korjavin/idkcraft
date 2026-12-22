'use strict'

const RESERVE_R = 2 // around the saved quarry entrance column

// The active quarry trail/entrance stays open while the run owns it.
function reserved(ctx, e) {
  const entry = ctx.castle && ctx.castle.quarryEntrance
  if (entry && Math.abs(e.x - entry.x) <= RESERVE_R && Math.abs(e.z - entry.z) <= RESERVE_R) return true
  const trail = ctx.castleFetch && ctx.castleFetch.quarryTrip && ctx.castleFetch.quarryTrip.trail
  return Array.isArray(trail) && trail.some((c) => c && Math.abs(c.x - e.x) <= 1 && Math.abs(c.z - e.z) <= 1)
}

module.exports = reserved
