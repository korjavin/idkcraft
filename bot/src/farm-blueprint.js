'use strict'

// Farm blueprint (idkcraft-qphv.1): a house-style plan (behaviours/build.js
// cells {dx,dy,dz,kind}, LAY ORDER) laid by the house builder on a
// home of kind 'farm'. One 27x9 strip, origin = SW corner at ground level:
//   x 0..6   barn: 7x6, walls 2 high, flat roof, door (3,0,0), chest inside
//            at (5,0,4); the free interior holds hay bales later;
//   x 8..16  pen: 9x9 fence ring at ground level, gate at (12,0,0) (.3 keeps animals);
//   x 18..26 field: 9x9 fence ring + gate (22,0,0), 7x7 farmland at dy -1 inside
//            around one water cell (22,-1,4).
// 'clear' cells dig natural ground (bumps, the water pit) and are no work in
// the progress count; 'farmland' is tilled with a hoe, 'water' poured from a bucket.
// Site (qphv: prod bot5 failed no-site 49 times on a flat-only rule): the
// cheapest footprint within RADIUS, graded by prep cells (castle prep
// pattern: cut above grade, fill below) laid before the barn.

const { PASTURE, PLAN, W, D, DOOR, GATE, FIELD_GATE, WATER, BARN, PEN, FIELD, inField, protects, inFieldAt } = require('./farm-plan')

const survey = require('./structure-site')
const { requirement } = require('./behaviours/toolprep')
const footprint = { w: W, d: D, needsSoil: inField, omitSoil: (x, z) => x === WATER.dx && z === WATER.dz }

function footprintCost(col, x, z) {
  return survey.footprintCost(col, x, z, footprint)
}

function canPlant({ cs, y }) {
  let field = 0
  let rock = 0
  for (const c of cs) {
    if (c.dx <= FIELD.x0 || c.dx >= FIELD.x1 || c.dz <= FIELD.z0 || c.dz >= FIELD.z1 || footprint.omitSoil(c.dx, c.dz)) continue
    field++
    if (c.gy >= y && requirement({ name: c.top })?.kind === 'pickaxe') rock++
  }
  return rock <= field / 2
}

function pickSite(bot, around, avoid = [], skipWalk = null) {
  // Prefer a field that can be graded without mining most of its planting beds.
  // An explicit owner spot and prep for a saved plot keep their existing rules.
  return survey.pickSite(bot, around, { ...footprint, avoid, skipWalk, accept: around?.exact ? null : canPlant })
}

function siteFor(bot, around, avoid) { return pickSite(bot, around, avoid).site }

// The farm's plan on its site: prep cells first, then the static PLAN.
// Append permanent footing checks so saved ring indices stay stable. Prep
// alone cannot see tunnels under an already standing fence.
const pasturePlan = [...PASTURE]
for (let dx = 0; dx <= PEN.x1 - PEN.x0; dx++) for (let dz = 0; dz <= PEN.z1; dz++) {
  pasturePlan.push({ dx, dy: -1, dz, kind: 'ground', phase: 'footing' })
}
// A full block just inside the fence lets sheep jump out over a closed ring.
for (let dx = 1; dx < PEN.x1 - PEN.x0; dx++) for (let dz = 1; dz < PEN.z1; dz++) {
  if (dx === 1 || dx === PEN.x1 - PEN.x0 - 1 || dz === 1 || dz === PEN.z1 - 1) {
    pasturePlan.push({ dx, dy: 0, dz, kind: 'clear', phase: 'escapeStep' })
  }
}
const PLANS = new WeakMap()
function planFor(fb) {
  const prep = fb && fb.site && fb.site.prep
  const plan = fb?.pasture ? pasturePlan : PLAN
  if (!Array.isArray(prep) || !prep.length) return plan
  if (!PLANS.has(prep)) {
    const cells = fb.pasture ? plan.filter(c => c.dy !== -1 ||
      !prep.some(p => p.dy === -1 && p.dx === c.dx && p.dz === c.dz && p.kind === 'ground')) : plan
    PLANS.set(prep, [...prep, ...cells])
  }
  return PLANS.get(prep)
}

// Prep cells for a stored site (memory keeps only x,y,z): re-read the footprint at its grade y.
function prepAt(bot, site, pasture = false) {
  if (pasture) {
    const cs = []
    for (let dx = 0; dx <= PEN.x1 - PEN.x0; dx++) for (let dz = 0; dz <= PEN.z1; dz++) {
      const col = survey.column(bot, site.x + dx, site.z + dz, site.y + 3)
      if (col.bad === 'unloaded') return null
      // Keep existing fences on a restart and leave buildings untouched.
      if (!col.bad && Math.abs(col.gy - site.y) <= 3) cs.push({ ...col, dx, dz })
    }
    return survey.prepCells(cs, site.y, { needsSoil: () => false, omitSoil: () => false })
  }
  const cols = new Map()
  const col = (x, z) => { const k = `${x},${z}`; if (!cols.has(k)) cols.set(k, survey.column(bot, x, z, site.y + 8)); return cols.get(k) }
  const f = footprintCost(col, site.x, site.z)
  // unloaded: null (retry when near); built (own barn/fence already up) or other: no prep, build on
  if (f.bad === 'unloaded') return null
  return f.bad ? [] : survey.prepCells(f.cs, site.y, footprint)
}

module.exports = { prepAt, protects, inFieldAt, PLAN, W, D, DOOR, GATE, FIELD_GATE, WATER, BARN, PEN, FIELD, siteFor, pickSite, planFor, footprintCost }
