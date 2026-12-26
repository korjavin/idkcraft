'use strict'

const { REMEMBERED_DRY_MS } = require('./budget')
const CHESTS_MAX = 256

// A sighting cannot displace an inspected chest, even an empty one.
// When every chest has been read, keep the most recent observations.
// An active local route failure is also evidence until its retry window.
function trimChests(chests) {
  while (chests.length > CHESTS_MAX) {
    const now = Date.now()
    let oldest = 0, earliest = Infinity
    for (let i = 0; i < chests.length; i++) {
      const row = chests[i]
      const read = row?.contents && Number.isFinite(row.at) ? row.at : 0
      const failed = row?.failAt <= now && now - row.failAt < REMEMBERED_DRY_MS ? row.failAt : 0
      const at = Math.max(read, failed)
      if (!at) { oldest = i; break }
      if (at < earliest) { oldest = i; earliest = at }
    }
    chests.splice(oldest, 1)
  }
}

module.exports = { CHESTS_MAX, trimChests }
