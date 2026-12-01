'use strict'

// A terminal food walk belongs to this body in this world. Ordinary chest
// sightings (including peer sightings) have their own, much busier cache.
const HOLD_MS = 15 * 60 * 1000
const MAX_ROUTES = 32
const recent = (at, now) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at < HOLD_MS

function routesOf(rows, now) {
  const routes = new Map()
  for (const p of Array.isArray(rows) ? rows : []) {
    if (!p || ![p.x, p.y, p.z].every(Number.isSafeInteger) || !recent(p.foodNoPathAt, now)) continue
    const key = `${p.x},${p.y},${p.z}`
    if ((routes.get(key)?.foodNoPathAt || 0) < p.foodNoPathAt) {
      routes.set(key, { x: p.x, y: p.y, z: p.z, foodNoPathAt: p.foodNoPathAt })
    }
  }
  return [...routes.values()].sort((a, b) => a.foodNoPathAt - b.foodNoPathAt).slice(-MAX_ROUTES)
}

// Before the separate store, the same timestamp lived on the local chest record.
const fromDocument = (doc, now) => routesOf(doc.foodChestRoutes ?? doc.chests, now)

module.exports = { HOLD_MS, recent, routesOf, fromDocument }
