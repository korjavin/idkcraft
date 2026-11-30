'use strict'

const Vec3 = require('vec3')
const blueprint = require('./castle')
const stance = require('./fleet-stone-stance')
const record = require('./fleet-access-record')

const directions = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)]
const key = p => [p.x, p.y, p.z].join(',')
const xz = p => [p.x, p.z].join(',')
const air = b => ['air', 'cave_air', 'void_air'].includes(b?.name)

// Candidate landing and supports must already be permanent. Only the empty
// steps are new, and each has a reachable click from the preceding stance.
function find(bot, st, area, columns, policy, hooks, reserved = new Set()) {
  if (!area || policy?.error) return null
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const decor = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const stone = p => at.get(key(p))?.kind === 'stone' && blueprint.isStone(bot.blockAt(p)?.name)
  const allowed = p => !columns.has(xz(p)) && !policy?.columns.has(xz(p))
  const safePath = reserved.size ? (b, p) => !reserved.has(key(p)) && !reserved.has(key(p.offset(0, -1, 0))) &&
    !reserved.has(key(p.offset(0, 1, 0))) && hooks.safe(b, p) : hooks.safe
  const pos = bot.entity.position
  const destinations = cells.filter(c => c.kind === 'stone' && c.dy > 1 && !columns.has(xz(c)) && air(bot.blockAt(record.vec(c))) && stone(record.vec(c).offset(0, -1, 0)))
  destinations.sort((a, b) => a.y - b.y || record.vec(a).distanceSquared(pos) - record.vec(b).distanceSquared(pos) || a.idx - b.idx)
  for (const c of destinations) {
    if (hooks.gate(c)) continue
    const target = record.vec(c)
    for (const side of directions) {
      const landing = target.plus(side)
      if (!allowed(landing) || area.visited.has(key(landing)) || !stone(landing.offset(0, -1, 0)) ||
          !hooks.stand(c, landing) || !stance.seesTop(bot, landing.offset(0.5, 0, 0.5), c)) continue
      for (const face of directions) for (const sign of [-1, 1]) {
        const along = new Vec3(face.z * sign, 0, -face.x * sign)
        for (let n = 1; n <= record.MAX_STEPS; n++) {
          const start = landing.plus(face).minus(along.scaled(n)).offset(0, -n - 1, 0)
          if (!area.visited.has(key(start)) || !hooks.safe(bot, start)) continue
          const route = { start, along, face, target, stages: Array(n).fill('air') }
          if (record.overlaps(route, reserved)) continue
          const steps = record.geometry(route).steps
          if (!steps.every(({ pos, ref, stand }) => allowed(pos) && !at.has(key(pos)) && !decor.has(key(pos)) &&
              pos.y >= st.site.y && !hooks.estate(pos) && blueprint.inFootprint(st, pos) && stone(ref) && air(bot.blockAt(pos)) &&
              air(bot.blockAt(pos.offset(0, 1, 0))) && air(bot.blockAt(pos.offset(0, 2, 0))) &&
              air(bot.blockAt(stand.offset(0, 2, 0))) && stance.seesFace(bot, stand.offset(0.5, 0, 0.5), ref, face))) continue
          if (stance.routeClear(bot, area, pos, start, safePath)) return route
        }
      }
    }
  }
  return null
}

module.exports = { find, air, key, xz }
