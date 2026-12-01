'use strict'

const { goals } = require('mineflayer-pathfinder')
const { terrain } = require('./temporary-egress')

const cardinal = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const near = [[0, 0, 0], [0, 1, 0], [0, -1, 0], ...cardinal.map(([x, z]) => [x, 0, z])]

function hasLanding(bot, goal) {
  return near.some(([x, y, z]) => terrain.stance(bot, terrain.shift(goal, x, y, z)))
}

// Find a short connected escape without stepping closer to the current threat.
// Only inspect loaded, grounded one-block steps. A single native walk aims at
// the first straight leg, leaving bends for the next observed body position.
function escapeLeg(bot, threat, failed) {
  if (!bot.entity.onGround) return null
  const feet = terrain.feet(bot)
  const start = feet && terrain.stance(bot, feet)
  if (!start) return null
  const separation = p => Math.hypot(p.x + 0.5 - threat.x, p.y - threat.y, p.z + 0.5 - threat.z)
  const initial = bot.entity.position.distanceTo(threat)
  const queue = [{ p: start, distance: initial, depth: 0 }]
  const reached = new Set([terrain.key(start)])
  const stands = new Map()
  let best = null
  for (const n of queue) {
    if (n.depth === 8 || queue.length >= 128) break
    for (const [dx, dz] of cardinal) for (const dy of [0, -1, 1]) {
      if (queue.length >= 128) break
      const q = terrain.shift(n.p, dx, dy, dz)
      const key = terrain.key(q)
      const distance = separation(q)
      if (reached.has(key) || distance < n.distance) continue
      if (!stands.has(key)) stands.set(key, terrain.stance(bot, q))
      const p = stands.get(key)
      if (!p || !terrain.stepClear(bot, n.p, p) || terrain.routeObstruction(bot, [n.p, p])) continue
      const straight = !n.leg || (n.straight && dx === n.dx && dz === n.dz)
      const leg = straight ? p : n.leg
      if (terrain.same(leg, failed)) continue
      reached.add(key)
      const next = { p, dx, dz, straight, leg, depth: n.depth + 1, distance }
      queue.push(next)
      if (next.distance > (best?.distance ?? initial + 1) && separation(leg) > initial) best = next
    }
  }
  return best && new goals.GoalBlock(best.leg.x, best.leg.y, best.leg.z)
}

module.exports = { hasLanding, escapeLeg }
