'use strict'
const useBucket = require('./use-bucket')

// build: lay the house plank by plank (bead rw4.4, two blueprints since jr2.1).
//
// v1 (BLUEPRINT, frozen): the 4x4 hut old prod houses were built from —
// walls 2 high, flat roof, interior 2x2, door in the north wall at
// (1,0,0), workbench OUTSIDE at the east wall (4,0,1). Adopted houses keep
// repairing from this plan; nothing new is founded on it.
//
// v2 (BLUEPRINT_V2): the 7x6 house (dx 0..6, dz 0..5) — common room-kitchen
// (x1..5, z1..2: table, chest, furnace, torch, free 2x2, door path) plus
// two bedrooms behind a partition (openings at (2,3) and (4,3), beds land
// in jr2.2):
//
//   y=2  roof: full 7x6 (42 planks)
//   y=1  wall ring (21 planks; the door upper half at (3,1,0) is placed by
//        the server together with the lower half, so it is not in the plan)
//   y=0  wall ring (21 planks) + door lower half at (3,0,0)
//        workbench INSIDE the common room at (5,0,1)
//   y=0..1 partition posts (1,3),(3,3),(5,3) + bedroom divider (3,4)
//        (8 planks, laid last)
//   y=-1 bedroom floor (1c4): ground-fill under the four bed halves
//        (1,4),(2,4),(4,4),(5,4) plus the doorway (3,0) — the door hangs
//        on the block below like a bed. Done means SOLID ground (dirt
//        counts), so flat sites place nothing and only dips take a plank.
//        The doorway cell is the door's sill: never natural ground on v2 (z591).
//   y=0..1 interior clear (rw4.19): natural ground left inside the rooms
//        (a relief-1 bump) is dug out first, before the table.
//
// Both plans are in LAY ORDER: table first (crafting precedes walls — the
// door is crafted at the table while it still stands on open ground), then
// (v2) the bedroom floor like a foundation, the lower ring, the door, the
// upper ring, the roof, then (v2) the partition. Every ring sits on the
// previous one, so the block below is always the place reference.
//
// One behaviour tick advances at most one async place flight (guarded by
// ctx.placeInFlight, same seam as eatInFlight/doEat). Materials are checked
// BEFORE walking, so the material leg can finish without spending the
// placement budget.

const Vec3 = require('vec3')
const fleet = require('../fleet-castle')
const { clearGoal, denyReason, structureOwner, logDeny, isInteractRef, NATURAL_SOLID, isOwnPlaced, inHouseFootprint } = require('./util')
const { goals } = require('mineflayer-pathfinder')
const stuck = require('../stuck')
const reach = require('../reach')
const { stepDone, stepFailed, stepGen, failReason, isFinished } = require('../step')
const { countItems } = require('../perception')
const { aimFace, faceVisible, USE_REACH } = require('./waterup')

const PLACE_RANGE = 4 // GoalPlaceBlock range for the approach
const FAR_PROGRESS = 1 // blocks of approach shortening that forgive a far reset (revmux 01 major)
// Per-cell attempt budget (idkcraft-ipn.10): refusals are not the only way a
// cell stalls — a wedged executor (moving forever), a hung place flight, or
// a success-without-effect cycle never touch buildFails, and prod looped one
// fill cell 316 min ('building 98/99'). Ticks on one cell without progress
// (no advance past the max cell, no displacement past CELL_PROGRESS) skip it
// like a refusal. 120 ticks ≈ 2 min — a healthy cell places in <30 (A*
// replan gaps ~20, flights settle in seconds); genuine approach walks
// displace and never trip it.
const CELL_TICK_BUDGET = 120
const CELL_PROGRESS = 1
// Hard per-cell cap (revmux 01 core-3): displacement forgiveness cannot tell
// an approach from an oscillation, and a back-and-forth re-approach would
// reset the stall budget forever. 600 ticks ≈ 10 min bound every shape of
// the loop — a 230-block death-walkback (~4 min) still fits — and with the
// 1h skip retry a false skip re-probes instead of fossilizing.
const CELL_HARD_CAP = 600
// Hung own-flight deadline (craft-timeout precedent): a place flight that
// never settles wedges every later tick on the placeInFlight early-return.
// Only build's own flights carry the stamp — a foreign (beds/light) flight
// holds the step as today.
const FLIGHT_TIMEOUT_MS = 30000
// Reach check: head (eyes) to cell CENTRE. GoalPlaceBlock.isEnd measures
// head-to-face-centre <= PLACE_RANGE; the clicked face centre sits up to
// ~1 off the cell centre and the float head up to ~0.9 off the
// pathfinder's node-centred head, so range + 1.5 accepts every valid end
// node. Feet-to-corner over-measured by ~2 on slopes (the +1.6 head, the
// corner vs the centre) and livelocked: goal reached, check 'far', reset,
// setGoal into an already-reached goal — 2/94 forever (idkcraft-jr2.4).
const PLACE_REACH = PLACE_RANGE + 1.5

// Plan entry: cell offset from the home origin (SW corner, ground level)
// plus what belongs there.
const BLUEPRINT = (() => {
  const plan = [{ dx: 4, dy: 0, dz: 1, kind: 'table' }]
  const ring = (dy) => {
    for (const dx of [0, 2, 3]) plan.push({ dx, dy, dz: 0, kind: 'planks' })
    for (const dx of [0, 1, 2, 3]) plan.push({ dx, dy, dz: 3, kind: 'planks' })
    for (const dz of [1, 2]) {
      plan.push({ dx: 0, dy, dz, kind: 'planks' })
      plan.push({ dx: 3, dy, dz, kind: 'planks' })
    }
  }
  ring(0)
  plan.push({ dx: 1, dy: 0, dz: 0, kind: 'door' })
  ring(1)
  for (let dz = 0; dz < 4; dz++) {
    for (let dx = 0; dx < 4; dx++) plan.push({ dx, dy: 2, dz, kind: 'planks' })
  }
  return plan
})()

const BLUEPRINT_V2 = (() => {
  const plan = [{ dx: 5, dy: 0, dz: 1, kind: 'table' }]
  // Bedroom floor (idkcraft-1c4): ground-fill under the jr2.2 bed halves
  // plus the doorway — the v2 bedrooms used to sit on raw terrain and a
  // dip stranded bed placement (rig-proven: air under A-foot); the door
  // hangs on the block below like a bed, so its dip strands it the same
  // way (rig-proven: air under (3,0) refused the door 3x). Bed cells
  // pinned to beds.cellsOf. bed: the z591 sill rule (idkcraft-8542) — on
  // v2 natural ground under a bed half is swapped for a plank while no bed
  // stands there (a bed pops when v2 mines its dirt from below); a standing
  // bed keeps its floor (never popped for it), and isComplete keeps the old
  // solid-ground rule (best effort: a re-opened house never waits on it).
  for (const [dx, dz] of [[1, 4], [2, 4], [4, 4], [5, 4]]) {
    plan.push({ dx, dy: -1, dz, kind: 'fill', bed: true })
  }
  // The door's sill (idkcraft-z591): on the v2 body natural ground never
  // counts as done here. Baritone break bans are names only; v2 hard-bans
  // planks and the other built kinds (body.js castle guard), not dirt, and
  // dirt under the door was broken from below by a body climbing out of the
  // void under the house — the door popped. A natural sill reads undone, so
  // holeOwed re-opens a built house and the builder swaps it for a plank
  // (the door pops once and is re-laid). A built kind (cobble) stays done:
  // it is banned too, and the builder could never replace it.
  plan.push({ dx: 3, dy: -1, dz: 0, kind: 'fill', sill: true })
  const ring = (dy) => {
    for (const dx of [0, 1, 2, 4, 5, 6]) plan.push({ dx, dy, dz: 0, kind: 'planks' })
    for (let dx = 0; dx <= 6; dx++) plan.push({ dx, dy, dz: 5, kind: 'planks' })
    for (let dz = 1; dz <= 4; dz++) {
      plan.push({ dx: 0, dy, dz, kind: 'planks' })
      plan.push({ dx: 6, dy, dz, kind: 'planks' })
    }
  }
  ring(0)
  plan.push({ dx: 3, dy: 0, dz: 0, kind: 'door' })
  ring(1)
  for (let dz = 0; dz <= 5; dz++) {
    for (let dx = 0; dx <= 6; dx++) plan.push({ dx, dy: 2, dz, kind: 'planks' })
  }
  for (const dy of [0, 1]) {
    for (const [dx, dz] of [[1, 3], [3, 3], [5, 3], [3, 4]]) {
      plan.push({ dx, dy, dz, kind: 'planks' })
    }
  }
  // Interior clear (idkcraft-rw4.19): the site check accepts relief 1, so a
  // dirt bump at feet level inside the house survived the build — the
  // doorway was 1 high (gohome never got in) and the bed foot read 'blocked
  // by dirt'. Every interior-box cell (x1..5, y0..1, z1..4 = home.interior)
  // except the partition posts and the table cell (their own plan cells)
  // is dug free of natural ground. APPENDED so persisted skip indices stay
  // put; v2Order visits them first (open site, long before the door).
  // Natural ground in a post/wall cell is dug by the place flow (neuc.42);
  // ponytail: in the table cell it still refuses its placement.
  const part = new Set(['1,3', '3,3', '5,3', '3,4'])
  for (let dz = 1; dz <= 4; dz++) {
    for (const dy of [1, 0]) {
      for (let dx = 1; dx <= 5; dx++) {
        if (part.has(`${dx},${dz}`) || (dx === 5 && dy === 0 && dz === 1)) continue
        plan.push({ dx, dy, dz, kind: 'clear' })
      }
    }
  }
  // Doorstep row (idkcraft-neuc.65.6.1): prod v2 founded on a 1-block crust
  // over a void; the doorstep crust (outsidePos, dz -1) fell in and every
  // walk into the house dropped 6 (10 fall deaths at one cell). The row
  // (dx 2..4, inHouseFootprint's door apron) is fill cells, so holeOwed
  // re-opens a built house and build refills it. APPENDED (persisted skip
  // indices stay put).
  for (let dx = 2; dx <= 4; dx++) plan.push({ dx, dy: -1, dz: -1, kind: 'fill' })
  // Interior floor (idkcraft-mlob): dy -1 under every interior cell the bed
  // floor above does not already own — prod's house lost the cell under the
  // table to the gallery void. floor:true cells skip the Baritone builder
  // batch: BuilderProcess wants sight of the hole's face and stalled behind
  // the walls (neuc.65.6.1 rig: build-stall, house unbuilt 30 min). The
  // per-cell path places them from any stand within 2 of the cell above
  // (inside or through the wall: place.once needs reach, not sight). Best
  // effort like clear: a refused floor cell never holds the house back.
  // APPENDED (persisted skip indices stay put). ponytail: the north-wall
  // line (dz 0 under the wall planks, prod 10-18) is not a cell — nobody
  // walks there; add it if a wall ever drops.
  const bedFloor = new Set(['1,4', '2,4', '4,4', '5,4'])
  for (let dz = 1; dz <= 4; dz++) {
    for (let dx = 1; dx <= 5; dx++) {
      if (!bedFloor.has(`${dx},${dz}`)) plan.push({ dx, dy: -1, dz, kind: 'fill', floor: true })
    }
  }
  return plan
})()

// Natural rock v2 hard-bans near its own castle (body.js LAID_ROCK): the
// builder could never swap such a sill, so it stays done (z591 revmux 02).
const SILL_KEEP = new Set(['granite', 'diorite', 'andesite', 'tuff', 'calcite'])
const PLANK_COUNT = BLUEPRINT.filter((c) => c.kind === 'planks').length
const PLANK_COUNT_V2 = BLUEPRINT_V2.filter((c) => c.kind === 'planks').length

// Blueprint by home version (jr2.1): v2 homes build the 7x6 house, anything
// else (v1, or a home that predates the version mark) the frozen 4x4 plan.
// A castle residence (g0z.30) has no house plan: nothing to build or
// repair at castle coords (its holes are the castle step's own repair), so
// build is infeasible and every plan scan reads empty/complete.
const NO_PLAN = Object.freeze([])
function blueprintFor(home) {
  if (home && home.kind === 'castle') return NO_PLAN
  if (home && home.kind === 'project') return home.blueprint || NO_PLAN
  if (home && home.kind === 'farm') return require('../farm-blueprint').planFor(home) // qphv.1: prep cells + plan
  return home && home.v === 2 ? BLUEPRINT_V2 : BLUEPRINT
}

// Blocks the place flow is allowed to clear: a refusal usually means grass
// or a flower grew into the cell. Anything else is left alone.
// g0z.22: the 1.21.5+ ground flora (leaf litter, wildflowers, bushes, dry
// grasses) plus the older tall flowers; sweet_berry_bush stays out
// (thorns, often a player farm).
const REPLACEABLE = new Set([
  'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow',
  'torch', 'vine', 'glow_lichen', 'poppy', 'dandelion', 'oxeye_daisy',
  'cornflower', 'azure_bluet', 'allium',
  'leaf_litter', 'wildflowers', 'bush', 'firefly_bush',
  'short_dry_grass', 'tall_dry_grass', 'pink_petals',
  'blue_orchid', 'lily_of_the_valley', 'sunflower', 'lilac',
  'rose_bush', 'peony', 'golden_dandelion', 'cactus_flower',
])

function isReplaceable(name) {
  return typeof name === 'string' && (REPLACEABLE.has(name) || name.endsWith('_tulip'))
}

// Ground a bed can stand on (idkcraft-1c4 floor rule): anything solid.
// Air-like, water and flora take a plank patch; lava reads missing too —
// the placement refuses, the cell skips after 3, and the beds step fails
// loud instead of burning a patch.
function isSolidGround(name) {
  if (typeof name !== 'string') return false
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return false
  if (name === 'water' || name === 'lava') return false
  return !isReplaceable(name)
}

// Collision half of the floor rule (revmux 01 core-1/body-1): the name
// rule cannot enumerate every flora (mushrooms, lilies, carpets...), but
// everything without collision shares the empty bounding box — the same
// solidity signal findRef uses. Unreadable reads missing, never done.
function hasCollision(bot, p) {
  try {
    const b = bot.blockAt(p)
    return !!b && b.boundingBox !== 'empty'
  } catch (_) { return false }
}

// A fill dip can hold unlisted flora the name rule never heard of: any
// NAMED block without collision clears like flora so the patch lands
// (air-likes and water are placeable as-is and never need a dig). Walls
// keep the strict REPLACEABLE allowlist.
function clearableFillGround(bot, p, cell) {
  if (!cell || cell.kind !== 'fill') return false
  try {
    const b = bot.blockAt(p)
    if (!b || typeof b.name !== 'string') return false
    if (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air' || b.name === 'water') return false
    return b.boundingBox === 'empty'
  } catch (_) { return false }
}

function cellAbs(home, cell) {
  return new Vec3(home.site.x + cell.dx, home.site.y + cell.dy, home.site.z + cell.dz)
}

function placementStands(bot, home, cell, target) {
  return [cell.stand, ...(cell.alternateStands || [])].map((p) => cellAbs(home, p)).filter((p) => {
    if (Math.hypot(p.x - target.x, p.y + 1.1 - target.y, p.z - target.z) >= PLACE_REACH) return false
    try {
      const open = (b) => b?.boundingBox === 'empty' && !/^(water|lava|bubble_column|fire|soul_fire)$/.test(b.name)
      return bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block' &&
        open(bot.blockAt(p)) && open(bot.blockAt(p.offset(0, 1, 0)))
    } catch (_) { return false }
  })
}

function onPlacementStand(bot, stands) {
  const pos = bot.entity?.position
  const feet = pos && new Vec3(pos.x, pos.y, pos.z).floored()
  return feet && stands.some(p => p.equals(feet))
}

function walkToPlacementStand(bot, ctx, stands, idx, p, moving) {
  const key = String(p)
  let walk = ctx.buildStandWalk
  if (!walk || walk.key !== key) ctx.buildStandWalk = walk = { key, tried: new Set() }
  if (walk.goal && bot.pathfinder.goal === walk.goal) {
    if (stands.some(at => at.equals(walk.at))) {
      if (moving || ctx.lastPathStatus !== 'noPath') return
      walk.tried.add(String(walk.at))
    }
    if (!stands.length) {
      try { bot.pathfinder.setGoal(null) } catch (_) { /* obstruction may clear */ }
    }
  }
  if (!stands.length) return // a temporary obstruction can clear within the cell budget
  const at = stands.find(pos => !walk.tried.has(String(pos)))
  if (!at) {
    if (bot.pathfinder.goal === walk.goal) {
      try { bot.pathfinder.setGoal(null) } catch (_) { /* skip owns this cell */ }
    }
    skipCell(ctx, idx, p, 'unreachable-stand')
    ctx.buildStandWalk = null
    return
  }
  const goal = new goals.GoalBlock(at.x, at.y, at.z)
  try {
    // Baritone does not emit goal_updated for a fresh bridge goal.
    ctx.lastPathStatus = 'none'
    bot.pathfinder.setGoal(goal)
    walk.at = at
    walk.goal = goal
  } catch (_) { /* retry next tick */ }
}

// Blueprint invariant (8si): the doorway column and the living rooms are
// never plank targets — planks walled in there break adopt and churn the
// rebuild. Checked for planks cells before every placement, not just at
// plan authorship. v1: doorway (dx 1, dz 0, both halves) + the 2x2
// interior; v2: doorway (dx 3, dz 0) + common room + partition openings +
// bedrooms (the partition posts themselves are legit targets).
function isDoorwayOrInterior(cell, home) {
  if (!cell || typeof cell.dx !== 'number') return false
  if (home && (home.kind === 'farm' || home.kind === 'project')) return false
  if (home && home.v === 2) {
    if (cell.dy > 1) return false // the roof above is always legit
    if (cell.dx === 3 && cell.dz === 0) return true
    if (cell.dx >= 1 && cell.dx <= 5 && cell.dz >= 1 && cell.dz <= 2) return true
    if ((cell.dx === 2 || cell.dx === 4) && cell.dz === 3) return true
    if (cell.dz === 4 && ((cell.dx >= 1 && cell.dx <= 2) || (cell.dx >= 4 && cell.dx <= 5))) return true
    return false
  }
  // Doorway column is the two wall heights only: the roof above the door
  // (dy 2) is a legit planks cell.
  if (cell.dx === 1 && cell.dz === 0 && cell.dy <= 1) return true
  return cell.dx >= 1 && cell.dx <= 2 && cell.dz >= 1 && cell.dz <= 2 && cell.dy <= 1
}

// A wall/door/partition/roof cell of the home's plan (d7i): the equip step
// never drops its station there (rig: it landed in the doorway and the door
// could never be placed). The table cell is excluded — any table there IS
// the home table — and fill cells sit below ground.
function isPlanCell(home, x, y, z) {
  try {
    if (!home || !home.site) return false
    const s = home.site
    // g0z.30: a castle residence keeps its own plan clear — walls, keep-clear
    // doorways/stairwells, torches (a station there cuts the path to a bed).
    if (home.kind === 'castle') return require('../castle').absPlan(s, home.rot | 0, 2).at.has(`${x},${y},${z}`)
    return blueprintFor(home).some((c) => {
      if (c.kind === 'table' || c.kind === 'fill') return false
      if (s.x + c.dx === x && s.y + c.dy === y && s.z + c.dz === z) {
        return c.kind !== 'clear' || home.kind === 'farm'
      }
      return approachCells(home, c, cellAbs(home, c)).some((p) => p.x === x && p.y === y && p.z === z)
    })
  } catch (_) { return false }
}

function approachCells(home, cell, p) {
  if (cell.kind === 'door' && home.kind !== 'farm') return [p.offset(0, 1, 0)]
  if (home.kind !== 'farm' || (cell.kind !== 'door' && cell.kind !== 'gate')) return []
  return [p.offset(0, 1, 0), p.offset(0, 0, -1), p.offset(0, 1, -1),
    p.offset(0, 0, 1), p.offset(0, 1, 1)]
}

function movableTable(bot, ctx, block) {
  const pos = block.position
  const home = ctx?.home
  const table = houseTableAt(bot, home)
  return ![home?.table, table].some((p) => p && p.x === pos.x && p.y === pos.y && p.z === pos.z) &&
    !structureOwner(ctx, pos, block.name)
}

function tableObstruction(bot, home, cell) {
  const p = cellAbs(home, cell)
  if (cell.kind === 'table' || (cell.kind === 'block' && cell.block === 'crafting_table')) return null
  return [p, ...approachCells(home, cell, p)].find((at) => blockNameAt(bot, at) === 'crafting_table') || null
}

function blockNameAt(bot, p) {
  try {
    const b = bot.blockAt(p)
    return b && typeof b.name === 'string' ? b.name : null
  } catch (_) {
    return null
  }
}

// 45j: the chunk under the cell is loaded — mineflayer answers null for an
// unloaded chunk. Unloaded cells read as undone, which is not the same as
// known-missing. A throwing read stays on the old (loaded) path.
function cellLoaded(bot, home, cell) {
  try {
    return bot.blockAt(cellAbs(home, cell)) !== null
  } catch (_) {
    return true
  }
}

function fillGround(bot, home, cell, name) {
  return isSolidGround(name) && hasCollision(bot, cellAbs(home, cell))
}

// Progress = plan blocks standing in the world; air-by-plan clear cells
// are no work (prod bot5 read 48/149 over an untouched field).
function houseProgress(bot, home, { includeClear = false } = {}) {
  let done = 0
  let total = 0
  for (const cell of blueprintFor(home)) {
    if (cell.kind === 'clear' && !includeClear) continue
    total++
    try {
      if (cellDone(bot, home, cell)) done++
    } catch (_) { /* unreadable reads undone */ }
  }
  return { done, total }
}

function waterSourceAt(bot, p) {
  try {
    const b = bot.blockAt(p)
    return b?.name === 'water' && Number(b.getProperties?.()?.level ?? b.metadata ?? 0) === 0
  } catch (_) { return false }
}

function cellDone(bot, home, cell) {
  const p = cellAbs(home, cell)
  if ((cell.kind === 'door' || cell.kind === 'gate') && tableObstruction(bot, home, cell)) return false
  if (cell.kind === 'water') return waterSourceAt(bot, p)
  if (cell.kind === 'gate' && home.pasture && require('../farm-plan').sidewaysGate(home, bot.blockAt(p))) return false
  const name = blockNameAt(bot, p)
  if (name == null) return false
  if (cell.kind === 'block') return name === cell.block
  if (cell.kind === 'table') return name === 'crafting_table'
  if (cell.kind === 'door') return name.endsWith('_door')
  // A pre-existing solid floor (including logs) already seals the pen.
  if (cell.phase === 'escapeStep') {
    if (name !== 'grass_block' || blockNameAt(bot, p.offset(0, 1, 0)) !== 'air') return true
    const below = p.offset(0, -1, 0)
    if (!isSolidGround(blockNameAt(bot, below) || '') || !hasCollision(bot, below)) return true
    const above = p.offset(0, 1, 0)
    return [bot.entity, ...Object.values(bot.entities || {})].some(e => e?.position && above.equals(e.position.floored()))
  }
  if (cell.phase === 'footing' || (home.pasture && cell.kind === 'ground' && cell.dy === -1)) return fillGround(bot, home, cell, name)
  if (FARM_KINDS[cell.kind]) return FARM_KINDS[cell.kind](name)
  if (cell.kind === 'fill') {
    if (name === 'crafting_table') return false
    if ((cell.sill || cell.bed) && process.env.BOT_BODY === 'baritone' && NATURAL_SOLID.has(name) && !SILL_KEEP.has(name) &&
      !(cell.bed && String(blockNameAt(bot, cellAbs(home, cell).offset(0, 1, 0))).endsWith('_bed'))) return false
    return fillGround(bot, home, cell, name)
  }
  // Farm clear cells also keep the barn and field free of stray workbenches.
  if (cell.kind === 'clear' && home.kind === 'farm' && name === 'crafting_table') return false
  // Natural terrain with collision needs clearing. Existing furniture stays.
  if (cell.kind === 'clear') return !(NATURAL_SOLID.has(name) && hasCollision(bot, cellAbs(home, cell)))
  return name.endsWith('_planks')
}

// Done means placed (idkcraft-vmzq.10): every plan cell physically in
// place, skips ignored. nextCellIdx===-1 alone counts given-up cells as
// done — the prod house reported 'home done' over 30 skipped cells (whole
// no-ref rows on an unvalidated shore site) and the oracle scored a false
// PASS. All three verdict sites (build's own done branch, the index.js
// stale-built revalidation, setComehome's silent flip) gate on this; the
// world wins over the bookkeeping, so a stale skip over a placed cell
// still reads complete. Doorway/interior plank cells are not holes (8si):
// the invariant forbids placing there, so a correctly empty one reads
// complete — a corrupt plan entry must skip, not brick the house.
//
// Clear cells (rw4.19) are best effort: build digs them first, but a
// refused one (skipped) never holds the structure back from done — the
// house stays usable as before the fix. clearOwed re-opens a built house.
function isComplete(bot, home) {
  try {
    const plan = blueprintFor(home)
    for (const cell of plan) {
      if (cell.kind === 'clear' || cell.floor) continue
      if (cell.kind === 'planks' && isDoorwayOrInterior(cell, home)) continue
      if (cell.bed ? !fillGround(bot, home, cell, blockNameAt(bot, cellAbs(home, cell))) : !cellDone(bot, home, cell)) return false
    }
    return true
  } catch (_) { return false }
}

// First plan entry (in lay order) that still needs placing, skipping cells
// already given up on (ctx.buildSkip). Returns the blueprint index, or -1
// when every remaining cell is in place.
// A clear cell holding our own block this session (ctx given: build's own
// pick) waits until nothing else is owed (idkcraft-6x7.21): that is the
// pathfinder's scaffold pillar for a wall/roof cell, and digging it first
// livelocks — the approach re-pillars, the clear cell (visited first)
// preempts again, the wall cell never lands (JR-BUILD rig: ring(1) cell 37
// <-> clear 123/127 for the whole 300 s window). Natural ground still goes
// first (rw4.19); the pillar is still dug out at the end.
function nextCellIdx(bot, home, skipped, ctx) {
  const skip = new Set(Array.isArray(skipped) ? skipped : [])
  const plan = blueprintFor(home)
  // Farm prep is sorted top-down for cuts, then bottom-up for fills.
  // Spread only the first unfinished layer. Keep the original plan indices
  // for skip/retry, and keep a walk stable when a peer finishes elsewhere.
  let layer
  let own = -1
  for (const i of (home && home.v === 2 ? v2Order(plan) : plan.keys())) {
    if (layer && (plan[i].phase !== 'prep' || plan[i].dy !== plan[layer[0]].dy)) break
    if (skip.has(i)) continue
    if (cellDone(bot, home, plan[i])) continue
    let own0 = false
    try { own0 = !!ctx && plan[i].kind === 'clear' && isOwnPlaced(ctx, bot.blockAt(cellAbs(home, plan[i]))) } catch (_) { own0 = false }
    if (own0) {
      if (own < 0) own = i
      continue
    }
    if (!layer) {
      if (home?.kind !== 'farm' || plan[i].phase !== 'prep' || fleet.role(bot) !== 'member') return i
      layer = []
    }
    if (ctx?.buildGoalIdx === i) return i
    layer.push(i)
  }
  if (!layer) return own
  const n = Math.min(fleet.roster().length, layer.length)
  return layer[Math.floor((fleet.memberIndex(bot) % n) * layer.length / n)]
}

// v2 visit order (idkcraft-d7i): the partition is laid right before the
// door, not after the roof. The pathfinder never opens doors, so once the
// door stood the interior was sealed and the last 7-8 posts were never
// reachable (rig: 92/99, TIMEOUT) — or the body got in first and wedged in
// the roofed bedroom (page). Before the door the doorway is open and the
// walls are one high. Indices stay the blueprint's (persisted skips key on
// them); only the visiting order changes.
function v2Order(plan) {
  const isPartition = (c) => c.kind === 'planks' && c.dy <= 1 && c.dz >= 3 && c.dz <= 4 && c.dx >= 1 && c.dx <= 5
  const idx = [...plan.keys()]
  const part = idx.filter((i) => isPartition(plan[i]))
  const clear = idx.filter((i) => plan[i].kind === 'clear')
  // neuc.65.6.1 revmux 01: the doorstep row before everything else — a
  // missing door is laid only once a door item exists, and craft refuses
  // the house-table walk while the doorstep is holed (entrance-holed).
  const step = idx.filter((i) => plan[i].kind === 'fill' && plan[i].dz === -1)
  const rest = idx.filter((i) => !isPartition(plan[i]) && plan[i].kind !== 'clear' && !step.includes(i))
  const door = rest.findIndex((i) => plan[i].kind === 'door')
  return door < 0 ? idx : [...step, ...clear, ...rest.slice(0, door), ...part, ...rest.slice(door)]
}

// A built house with natural ground in a live clear cell (rw4.19 revmux 01
// major): homes saved built=true before the clear cells existed (the prod
// relief-1 house) never re-enter build, so the index.js revalidation
// re-opens them through this. Skipped cells do not count — a refused dig
// leaves the house built until the 1h skip retry.
function clearOwed(bot, home, skipped) {
  try {
    if (!home || !home.site || home.v !== 2) return false
    const skip = new Set(Array.isArray(skipped) ? skipped : [])
    return blueprintFor(home).some((c, i) => c.kind === 'clear' && !skip.has(i) &&
      cellLoaded(bot, home, c) && !cellDone(bot, home, c))
  } catch (_) { return false }
}

// A built v2 house with a loaded hole in the doorstep row (dz -1;
// idkcraft-neuc.65.6.1) or the interior floor (idkcraft-mlob): the index.js
// revalidation re-opens it so build refills it before any walk drops
// through, and the interior walks fail soft (entrance-holed) meanwhile. On
// v2 the door sill (z591) re-opens too: it is placed from the doorstep,
// outside the door. On v2 an empty bed slot's floor (8542) re-opens too, or
// the index.js flip ends the build before the per-cell swap reaches it (gallery
// rig); a standing bed reads done, so it is never popped. Skips do not count
// (the clearOwed rule: a refused fill waits for the 1h skip retry).
function holeOwed(bot, home, skipped) {
  try {
    if (!home || !home.site || home.v !== 2) return false
    const skip = new Set(Array.isArray(skipped) ? skipped : [])
    return blueprintFor(home).some((c, i) => c.kind === 'fill' && (c.dz === -1 || c.floor || ((c.sill || c.bed) && process.env.BOT_BODY === 'baritone')) && !skip.has(i) &&
      cellLoaded(bot, home, c) && !cellDone(bot, home, c))
  } catch (_) { return false }
}

// An interior walk to pos waits for the house (neuc.65.6.1, mlob): pos in
// the house footprint while holeOwed — the walk would cross the hole. The
// callers fail soft (entrance-holed) or pick another source; the re-opened
// build refills first.
// idkcraft-8qz6: only while that refill can run. Castle-first or a parked
// house vetoes the build step (goal.js MENU.build), so the wait never ends:
// prod hid the house table from castlefetch's stairs craft for hours
// (castlefetch-no-stairs, castle flat). Then the walks go as before mlob.
// ponytail: walks may cross the hole while the build is vetoed; a refill
// exemption from castle-first (pack has no planks on that prod shape) is
// the upgrade if a fall shows up.
function entranceHoled(bot, ctx, pos) {
  try {
    if (!(ctx && inHouseFootprint(ctx.home, pos))) return false
    if (ctx.home.parked || refillCastleVetoed(ctx)) return false
    return holeOwed(bot, ctx.home, ctx.buildSkip)
  } catch (_) { return false }
}
// MENU.build's castle vetoes inlined: vetoes.castleFirst(ctx, 'build') and
// goal.castleParkLeash (an auto-parked castle past explore.TASK_SEARCH_RADIUS
// = 64 from home). Requiring vetoes/explore closes a require cycle (-> castle
// -> build), so keep this in step with explore.castleActive by hand.
function refillCastleVetoed(ctx) {
  if (require('../house-priority').deferHouse(ctx)) return true
  const st = ctx.castle
  if (!st || !st.site || typeof st.site.x !== 'number') return false
  const h = ctx.home && ctx.home.site
  if (st.taskPark && st.taskPark.auto === true && h && typeof h.x === 'number' &&
    Math.hypot(h.x - st.site.x, h.z - st.site.z) > 64) return true
  if (require('../goal-unlock').goalUnlock(ctx, 'houseStep') === 'build') return false
  return !st.parked && st.phase !== 'complete'
}

// The house table cell (plan[0]) is loaded, empty and not given up
// (idkcraft-neuc.41): only a table ITEM lays it, so a station standing
// anywhere else (equip's roadside claim) must not stop craft from making
// one — rig: the claim held craft off while build failed no-planks on the
// table cell with 113 planks, forever. Only a real read counts: unloaded
// or unreadable is not owed (45j: the build walk loads it first).
function houseTableOwed(bot, home, skipped) {
  try {
    if (!home || !home.site) return false
    const t = blueprintFor(home)[0]
    if (!t || t.kind !== 'table') return false
    if (Array.isArray(skipped) && skipped.includes(0)) return false
    const name = blockNameAt(bot, cellAbs(home, t))
    return name != null && name !== 'crafting_table'
  } catch (_) { return false }
}

// A house-owed door (idkcraft-q9i0): the demand-driven twin of
// houseTableOwed — true while the plan's door cell stands unplaced and
// ungiven-up, so craft regrows the door exactly when the build needs it
// (idle door upkeep stays off per owner 2026-10-26).
function houseDoorOwed(bot, home, skipped) {
  try {
    if (!home || !home.site) return false
    const plan = blueprintFor(home)
    const idx = plan.findIndex((c) => c && c.kind === 'door')
    if (idx < 0) return false
    if (Array.isArray(skipped) && skipped.includes(idx)) return false
    const name = blockNameAt(bot, cellAbs(home, plan[idx]))
    return name != null && !String(name).endsWith('_door')
  } catch (_) { return false }
}

// The house table cell's coords when a crafting table stands in it, else
// null (idkcraft-neuc.47). build claims home.table only on its NEXT tick,
// but the facts read runs first: the tick after the table landed read
// table=0 and no station, so craft made a second table from the house
// planks (equip then placed it roadside) — 4 of the kit's planks gone,
// and the build ran short and walked off to gather (rig: JR-BUILD v2).
// Only a real read counts (unloaded is null, unlike stationStanding).
function houseTableAt(bot, home) {
  try {
    if (!home || !home.site) return null
    // A castle residence's workbench cell (nothing claims it into home.table).
    if (home.kind === 'castle') {
      const c = require('../residence').of(home).table(home)
      const p = c && new Vec3(c.x, c.y, c.z)
      return p && blockNameAt(bot, p) === 'crafting_table' ? p : null
    }
    const t = blueprintFor(home)[0]
    if (!t || t.kind !== 'table') return null
    const p = cellAbs(home, t)
    return blockNameAt(bot, p) === 'crafting_table' ? p : null
  } catch (_) { return null }
}

// Remaining loose planks to lay (door/table need items, not planks). Without
// a home there is no origin to scan from, so the whole wall+roof count.
function countRemainingPlanks(bot, home, skipped) {
  if (!home || !home.site) return PLANK_COUNT_V2 // a future site is founded v2
  const skip = new Set(Array.isArray(skipped) ? skipped : [])
  const plan = blueprintFor(home)
  let n = 0
  for (let i = 0; i < plan.length; i++) {
    if (plan[i].kind !== 'planks' || skip.has(i)) continue
    if (!cellDone(bot, home, plan[i])) n++
  }
  return n
}

function findItem(bot, pred) {
  try {
    const items = bot.inventory.items()
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item && typeof item.name === 'string' && pred(item.name)) return item
      }
    }
  } catch (_) { /* no inventory: no item */ }
  return null
}

// Farm kinds (qphv.1): what stands in a done cell, and the item that makes it.
const FARM_KINDS = {
  fence: (n) => n.endsWith('_fence') && n !== 'nether_brick_fence',
  gate: (n) => n.endsWith('_fence_gate'),
  chest: (n) => n === 'chest',
  farmland: (n) => n === 'farmland',
  // Farm site prep fills (qphv): field soil tills, other fill is any cheap block.
  soil: (n) => n === 'dirt' || n === 'grass_block' || n === 'farmland',
  ground: (n) => NATURAL_SOLID.has(n) || FILLERS.has(n),
}
// Derived kind -> the base kind it is made from in place (till/path/strip).
const BASE_KINDS = { farmland: 'soil' }
// Derived cells that fell back to their base on their own (farmland -> dirt:
// dry or trampled; nothing dug it). seen: Set of cell keys once done, kept by
// the caller; a key is reported once per revert and re-armed when done again.
function revertedCells(bot, home, seen) {
  const out = []
  for (const cell of blueprintFor(home)) {
    const base = BASE_KINDS[cell.kind]
    if (!base) continue
    const p = cellAbs(home, cell)
    const key = `${p.x},${p.y},${p.z}`
    const name = blockNameAt(bot, p)
    if (name == null) continue
    if (cellDone(bot, home, cell)) { seen.add(key); continue }
    if (!seen.has(key) || !FARM_KINDS[base](name)) continue
    seen.delete(key)
    out.push({ cell, key, from: cell.kind, to: name, why: cell.kind === 'farmland' ? (waterNear(bot, p) ? 'trample' : 'dry') : 'unknown' })
  }
  return out
}
// Farmland hydration reach: water within 4 horizontally, same level or one up.
function waterNear(bot, p) {
  for (let dy = 0; dy <= 1; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) if (blockNameAt(bot, p.offset(dx, dy, dz)) === 'water') return true
    }
  }
  return false
}
const FILLERS = new Set(['dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite', 'tuff', 'deepslate', 'netherrack', 'coarse_dirt'])
const FARM_ITEMS = { water: (n) => n === 'water_bucket', farmland: (n) => n.endsWith('_hoe'), soil: (n) => n === 'dirt', ground: (n) => FILLERS.has(n) }
function wantItem(cell) {
  if (cell.kind === 'block') return (n) => n === cell.block
  if (cell.kind === 'table') return (n) => n === 'crafting_table'
  if (FARM_ITEMS[cell.kind]) return FARM_ITEMS[cell.kind]
  if (FARM_KINDS[cell.kind]) return FARM_KINDS[cell.kind]
  if (cell.kind === 'door') return (n) => n.endsWith('_door')
  return (n) => n.endsWith('_planks')
}

// Fill kinds (house fill, farm prep soil/ground) and their support walk:
// the lowest open block under p (<= 8 down) whose own floor is solid.
const FILL_KINDS = new Set(['fill', 'soil', 'ground'])
function supportBelow(bot, p) {
  let q = p
  for (let i = 0; i < 8; i++) {
    let b = null
    try { b = bot.blockAt(q.offset(0, -1, 0)) } catch (_) { b = null }
    if (!b || b.boundingBox !== 'empty') return q
    q = q.offset(0, -1, 0)
  }
  return p // bottomless: leave the cell to the refusal/skip path
}
// A placed block is new support: skipped fill cells beside or above it are workable again.
function unskipAround(ctx, q) {
  try {
    if (!Array.isArray(ctx.buildSkip) || !ctx.buildSkip.length) return
    const plan = blueprintFor(ctx.home)
    ctx.buildSkip = ctx.buildSkip.filter((i) => {
      const a = plan[i] && cellAbs(ctx.home, plan[i])
      return !a || !FILL_KINDS.has(plan[i].kind) || Math.abs(a.x - q.x) + Math.abs(a.y - q.y) + Math.abs(a.z - q.z) !== 1
    })
  } catch (_) { /* best-effort */ }
}

function canSourceMaterials(bot) {
  return !!bot && (typeof bot.mine === 'function' || typeof bot.openChest === 'function')
}

// Neighbor scan order: below first — every plan cell sits on the previous
// layer by construction, so the reference is almost always the ground or
// our own earlier cell.
const REF_DIRS = [
  [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0],
]

// The reference is a real Block, not a position: bot.placeBlock derefs
// referenceBlock.position on the first line, so a bare Vec3 rejects every
// placement (live bug: a whole site skipped as refused-on-air).
// opts.excludeTop (g0z.47 stairs): skip the (0,1,0) ref — clicking the
// bottom face of the block above lays the stair half='top'.
function findRef(bot, p, opts) {
  let fallback = null
  const excludeTop = !!(opts && opts.excludeTop)
  for (const [ox, oy, oz] of REF_DIRS) {
    if (excludeTop && ox === 0 && oy === 1 && oz === 0) continue
    const q = new Vec3(p.x + ox, p.y + oy, p.z + oz)
    let block = null
    try {
      block = bot.blockAt(q)
    } catch (_) { /* treat as open */ }
    if (block && block.name !== 'air' && block.boundingBox !== 'empty' && !isInteractRef(block.name)) {
      const candidate = { ref: block, face: new Vec3(-ox, -oy, -oz) }
      if (!opts?.prefer || opts.prefer(block, candidate.face)) return candidate
      fallback ??= candidate
    }
  }
  return fallback
}

// Own-home guard (cww, 8si, narrowed cjq): the GoalPlaceBlock approach
// paths through our own walls with canDig (movements default) and eats a
// corner — then the rebuild takes priority by lay order and the roof never
// starts (the prod 23/40<->24/40 flap). Live the approach also ate the oak
// door, which broke adopt (no door near spawn) and each rebuild drifted
// fresh walls over the old doorway. So the executor must not break the
// house — but only the house: the old session-global id ban (every
// *_planks/*_door/crafting_table anywhere, for every behaviour) also locked
// the planner out of digging stray planks far from home, which funnels
// paths into the guarded corners the 4ac filter then has to route around.
// blocksCantBreak is id-global by lib design, so the box lives in
// exclusionAreasBreak instead: 100 inside the blueprint box for guarded
// kinds, 0 outside. Refreshed on movements swap or home move (the old
// closure is detached); a missing movements, exclusion list or home
// degrades to no guard, never a throw.
function guardOwnWalls(bot, ctx, homeOpt) {
  try {
    const mov = bot && bot.pathfinder && bot.pathfinder.movements
    if (!mov || !Array.isArray(mov.exclusionAreasBreak)) return
    // Optional override (rw4.17): the comehome exit guards the EXITED house,
    // which a 'build here' swap may have pinned older than ctx.home.
    const home = (homeOpt && homeOpt.site) ? homeOpt : (ctx && ctx.home)
    const site = home && home.site
    if (!site || typeof site.x !== 'number') return
    const key = `${site.x},${site.y},${site.z}`
    if (ctx.buildGuardedMov === mov && ctx.buildGuardKey === key) return
    // Sticky exit box (rw4.17 revmux 01 minor): an exit-installed guard is
    // not freed by a home move while the body still stands inside the
    // guarded box — freeing it there hands the next A* the walls (swap +
    // door-stuck fail, then a build tick re-boxes to the new site). The
    // next call after leaving re-boxes, so nothing leaks. Build-installed
    // guards (flag unset) re-box as before. Unknown position fails open to
    // today's behaviour.
    if (ctx.buildGuardFn && ctx.buildGuardExit && ctx.buildGuardBox &&
      posInBox(bot && bot.entity && bot.entity.position, ctx.buildGuardBox)) return
    if (ctx.buildGuardFn) {
      const prev = ctx.buildGuardedMov
      if (prev && Array.isArray(prev.exclusionAreasBreak)) {
        prev.exclusionAreasBreak = prev.exclusionAreasBreak.filter((f) => f !== ctx.buildGuardFn)
      }
      if (prev !== mov) {
        mov.exclusionAreasBreak = mov.exclusionAreasBreak.filter((f) => f !== ctx.buildGuardFn)
      }
      ctx.buildGuardFn = null
    }
    const byName = (bot.registry && bot.registry.blocksByName) || {}
    const ids = new Set()
    const names = []
    for (const name of Object.keys(byName)) {
      const entry = byName[name]
      if (typeof name !== 'string' || !entry || typeof entry.id !== 'number') continue
      if (name.endsWith('_planks') || name.endsWith('_door') || name === 'crafting_table') {
        ids.add(entry.id)
        names.push(name)
      }
    }
    if (ids.size === 0) return
    const v2 = home && home.v === 2
    const box = v2
      ? { x0: site.x, x1: site.x + 6, y0: site.y, y1: site.y + 2, z0: site.z, z1: site.z + 5 }
      : { x0: site.x, x1: site.x + 4, y0: site.y, y1: site.y + 2, z0: site.z, z1: site.z + 3 }
    const idOf = (b) => {
      if (b && typeof b.type === 'number') return b.type
      const e = b && byName[b.name]
      return e && typeof e.id === 'number' ? e.id : -1
    }
    const fn = (block) => {
      try {
        if (!ids.has(idOf(block))) return 0
        const q = block && block.position
        if (!q) return 0
        return (q.x >= box.x0 && q.x <= box.x1 && q.y >= box.y0 && q.y <= box.y1 &&
          q.z >= box.z0 && q.z <= box.z1) ? 100 : 0
      } catch (_) { return 0 }
    }
    // v2 has no per-cell break cost: the bridge adapter reads these names
    // into Baritone's blocksToAvoidBreaking (idkcraft-neuc.27). v1 ignores it.
    fn.guardNames = names
    mov.exclusionAreasBreak.push(fn)
    ctx.buildGuardFn = fn
    ctx.buildGuardedMov = mov
    ctx.buildGuardKey = key
    ctx.buildGuardBox = box
    ctx.buildGuardExit = false // a fresh install is build-context until guardExitWalls adopts it
  } catch (_) { /* best-effort: approach still walks */ }
}

// Feet-in-box test for the sticky exit box: floor to the standing block
// first (the isInside lesson — a raw float misreads the back row).
function posInBox(bp, box) {
  try {
    if (!bp || typeof bp.x !== 'number' || !box) return false
    const x = Math.floor(bp.x)
    const y = Math.floor(bp.y)
    const z = Math.floor(bp.z)
    return x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1 && z >= box.z0 && z <= box.z1
  } catch (_) { return false }
}

// Exit-context install (rw4.17): same box as guardOwnWalls, but the guard
// stays put across a home move while the body stands inside it (see the
// sticky branch above). The comehome exit's backstop — build/light/decide
// keep calling guardOwnWalls and re-box as before.
function guardExitWalls(bot, ctx, home) {
  guardOwnWalls(bot, ctx, home)
  try {
    if (ctx.buildGuardFn) ctx.buildGuardExit = true
  } catch (_) { /* flag best-effort */ }
}

// Failure verdict (idkcraft-67z3): every failure carries its reason on one
// log line — a silent stepStatus stranded the post-park rig in a
// build<->rest oscillation with no line naming the cause. Once per episode
// (the holes-line precedent): repeated ticks on a failed step stay silent.
function failBuild(ctx, reason, gen) {
  const fresh = failReason(ctx.stepStatus) !== reason
  stepFailed(ctx, reason, gen)
  if (fresh) console.log(`build failed:${reason}`)
}

// Builder batch (idkcraft-neuc.54): on the Baritone body (bot.buildCells
// present) the plain-cube cells (planks + fill, which also takes a plank)
// go to BuilderProcess in one call per batch, instead of the per-cell
// GoalPlaceBlock/place/retry/skip loop above. Door, table and clear cells
// keep the JS path (facing, beds, digs) — they never enter the schematic.
// One batch in flight at a time (the adapter serializes); a settled batch
// with missing cells fails material (no-planks) so the FSM fetches like
// today, a wedged builder fails build-stall loud.
const BUILDER_KINDS = new Set(['planks', 'fill'])
const BUILDER_BATCH = 256
const HOUSE_BATCH_OFF_MS = 10 * 60 * 1000 // per-cell spell after a pathless builder stall
function builderCells(bot, home, skipped) {
  try {
    if (!home || !home.site) return null
    const skip = new Set(Array.isArray(skipped) ? skipped : [])
    const plan = blueprintFor(home)
    const item = findItem(bot, wantItem({ kind: 'planks' }))
    if (!item || typeof item.name !== 'string') return null // no-planks via the old path
    const cells = []
    const batchSize = Math.min(BUILDER_BATCH, countItems(bot, (n) => n === item.name))
    for (let i = 0; i < plan.length && cells.length < batchSize; i++) {
      const cell = plan[i]
      if (!BUILDER_KINDS.has(cell.kind) || cell.floor || cell.stand || skip.has(i)) continue
      if (cell.kind === 'planks' && isDoorwayOrInterior(cell, home)) continue
      if (!cellLoaded(bot, home, cell) || cellDone(bot, home, cell) || tableObstruction(bot, home, cell)) continue
      // an unsupported fill (hole under it) goes per-cell: supportBelow fills its column bottom-up
      if (cell.kind === 'fill' && !findRef(bot, cellAbs(home, cell), { excludeTop: true })) continue
      // 8542: BuilderProcess never swapped bed-floor dirt (gallery rig: 3x
      // build-stall on both cells); the per-cell path digs it, the batch fills the hole.
      if (cell.bed && NATURAL_SOLID.has(blockNameAt(bot, cellAbs(home, cell)))) continue
      cells.push({ idx: i, dx: cell.dx, dy: cell.dy, dz: cell.dz, block: item.name })
    }
    if (cells.length === 0) return null
    return { home, origin: { x: home.site.x, y: home.site.y, z: home.site.z }, cells, block: item.name }
  } catch (_) {
    return null
  }
}
// Strike-back (core-3, round-2 core-2): only a fresh-gen watchdog stall
// strikes — the batch demonstrably attempted those cells with material on
// hand and got refusals. Starved resolves fetch and retry whole; stale
// completions (a preemption's late final) and non-stall errors never
// strike, or three fights would skip the whole house. A landed cell's
// entry clears, so a retry starts fresh.
function noteBatchMisses(bot, ctx, home, batch) {
  try {
    const plan = blueprintFor(home)
    if (!ctx.buildBatchStrikes || typeof ctx.buildBatchStrikes !== 'object') ctx.buildBatchStrikes = {}
    const held = !!findItem(bot, wantItem({ kind: 'planks' }))
    for (const c of batch.cells) {
      const cell = plan[c.idx]
      if (!cell || cellDone(bot, home, cell)) {
        delete ctx.buildBatchStrikes[c.idx]
        continue
      }
      if (!held) continue
      const p = cellAbs(home, cell)
      const n = (ctx.buildBatchStrikes[c.idx] = (ctx.buildBatchStrikes[c.idx] | 0) + 1)
      if (n >= 3) {
        delete ctx.buildBatchStrikes[c.idx]
        skipCell(ctx, c.idx, p, 'build-miss')
      }
    }
  } catch (_) { /* strike-back best-effort */ }
}
function builderBatch(bot, ctx) {
  if (ctx.buildCellsInFlight) return true
  if (ctx.buildBatchOff > Date.now()) return false
  const batch = builderCells(bot, ctx.home, ctx.buildSkip)
  if (!batch) return false
  ctx.buildCellsInFlight = true
  const gen = stepGen(ctx) // stale batches must not fail a newer step (core-5)
  const wireCells = batch.cells.map(({ dx, dy, dz, block }) => ({ dx, dy, dz, block }))
  // Fire line (r185): batch composition the stall watchdog cannot see.
  try {
    console.log(`build builder house: ${wireCells.length} cells block=${batch.block}`)
  } catch (_) { /* fire line best-effort */ }
  try {
    bot.buildCells('house', batch.origin, wireCells, { forbid: [batch.block] }).then(
      ({ missing }) => {
        ctx.buildCellsInFlight = false
        if (missing > 0 && gen === stepGen(ctx)) failBuild(ctx, 'no-planks', gen)
      },
      (err) => {
        ctx.buildCellsInFlight = false
        // Preempted (round-3 core-2: fight took the body, same stepGen):
        // neither a strike nor a failure — the step keeps running and
        // re-batches next tick.
        if (err && err.message === 'build-preempted') return
        // Pathless stall (rw4.21 prod: the last 2 house planks air over
        // planks, builder nopath, 14 timeouts/h): like castle's BATCH_OFF,
        // the per-cell path places from where it stands for a spell.
        if (err && err.message === 'build-stall' && err.nopath && gen === stepGen(ctx)) {
          ctx.buildBatchOff = Date.now() + HOUSE_BATCH_OFF_MS
          try { console.log(`build builder house: nopath, per-cell for ${HOUSE_BATCH_OFF_MS / 60000} min`) } catch (_) { /* log best-effort */ }
          return
        }
        if (err && err.message === 'build-stall' && gen === stepGen(ctx)) {
          noteBatchMisses(bot, ctx, batch.home, batch)
        }
        failBuild(ctx, err && err.message === 'build-stall' ? 'build-stall' : 'build-failed', gen)
      },
    )
  } catch (err) {
    ctx.buildCellsInFlight = false
    failBuild(ctx, 'build-failed', gen)
  }
  return true
}

function skipCell(ctx, idx, p, why) {
  if (!Array.isArray(ctx.buildSkip)) ctx.buildSkip = []
  if (!ctx.buildSkip.includes(idx)) ctx.buildSkip.push(idx)
  // Wall-clock verdict stamp (revmux 01 core-4): a skip is retried after
  // BUILD_SKIP_RETRY_MS — transient refusals heal, structural cells
  // re-skip budget-capped — so persistence can never fossilize a hole.
  try {
    if (!ctx.buildSkipAt || typeof ctx.buildSkipAt !== 'object') ctx.buildSkipAt = {}
    ctx.buildSkipAt[idx] = Date.now()
  } catch (_) { /* stamp best-effort */ }
  // The next cell starts its own budget (revmux 02): without this a skip
  // below a fully-traversed max hands the next lower cell the exhausted
  // remainder and skips it on its first tick.
  ctx.buildFails = 0
  ctx.buildStallTicks = 0
  ctx.buildHardTicks = 0
  ctx.buildAnchor = null
  if (why === 'cell-budget') console.log(`build skip ${p.x} ${p.y} ${p.z} after ${CELL_TICK_BUDGET} ticks without progress (${why})`)
  else if (why === 'cell-hard-cap') console.log(`build skip ${p.x} ${p.y} ${p.z} after ${CELL_HARD_CAP} ticks on one cell (${why})`)
  else if (why === 'wedged') console.log(`build skip ${p.x} ${p.y} ${p.z} after a gave-up recover episode (${why})`)
  else console.log(`build skip ${p.x} ${p.y} ${p.z} after 3 refusals (${why})`)
}

// Skip retry (revmux 01 core-4): re-probe skips older than the window —
// transient refusals (a mob in the cell) lay on retry, structural cells
// re-skip budget-capped. Unstamped skips (pre-fix sessions, hand-set tests)
// never prune: only verdicts this code stamped may expire. Called from the
// build menu gate (the live re-probe; restored stale skips drop on the
// first decide, so a deploy heals stale holes like the pre-persistence
// code did).
const BUILD_SKIP_RETRY_MS = 3600000
function pruneBuildSkips(ctx, now) {
  try {
    if (!ctx || !Array.isArray(ctx.buildSkip) || ctx.buildSkip.length === 0) return
    const t = typeof now === 'number' ? now : Date.now()
    const at = ctx.buildSkipAt && typeof ctx.buildSkipAt === 'object' ? ctx.buildSkipAt : {}
    const fresh = ctx.buildSkip.filter((i) => typeof at[i] !== 'number' || t - at[i] < BUILD_SKIP_RETRY_MS)
    if (fresh.length === ctx.buildSkip.length) return
    ctx.buildSkip = fresh
    const keep = {}
    for (const i of fresh) {
      if (typeof at[i] === 'number') keep[i] = at[i]
    }
    ctx.buildSkipAt = keep
  } catch (_) { /* prune best-effort */ }
}

// Last-pass retry (idkcraft-6x7.20): a skip judges the body's stand at the
// time, not the cell — JR-BUILD-FRESH skipped two wall-base cells
// 'unreachable' while the body sat in its own scaffold-dig pit, the four
// cells above them followed as 'no-ref', and the house held those holes
// past the 30-min window (the 1h re-probe never came). Once everything
// else stands, each stamped skip gets ONE more try at this site; a cell
// that refuses again stays skipped until the 1h re-probe. Unstamped skips
// (restored pre-stamp, hand-set) keep the pruneBuildSkips rule: never.
function retrySkipsOnce(ctx) {
  try {
    const s = ctx.home && ctx.home.site
    if (!s || !Array.isArray(ctx.buildSkip)) return false
    const at = ctx.buildSkipAt && typeof ctx.buildSkipAt === 'object' ? ctx.buildSkipAt : {}
    const key = `${s.x},${s.y},${s.z},v${ctx.home.v === 2 ? 2 : 1}`
    if (!ctx.buildSkipRetry || ctx.buildSkipRetry.key !== key) ctx.buildSkipRetry = { key, done: [] }
    const R = ctx.buildSkipRetry
    // Another pass while the last one closed a hole (idkcraft-neuc.42): the
    // pass walks lay order, so a wall cell whose only reference is a later
    // hole (rig: 54,63,-33 over a dip, beside the skipped 55,63,-33 and
    // under the skipped upper cell) re-skips no-ref before its neighbours
    // land. Bounded: each new pass starts with strictly fewer skips.
    if (typeof R.n === 'number' && ctx.buildSkip.length < R.n) R.done = []
    const done = R.done
    const again = ctx.buildSkip.filter((i) => typeof at[i] === 'number' && !done.includes(i))
    if (again.length === 0) return false
    R.n = ctx.buildSkip.length
    done.push(...again)
    ctx.buildSkip = ctx.buildSkip.filter((i) => !again.includes(i))
    for (const i of again) delete at[i]
    console.log(`build holes: retrying ${again.length} skipped cells once`)
    return true
  } catch (_) { return false }
}

// A release latch born while this cell was current (not the one seen at
// cell start), anchored near it, after build itself saw the stall build up
// on this cell (d7i): the detector counts 30 still ticks before it raises,
// and build ticks through them, so a latch from another step's wedge (an
// equip dig beside the house) never skips a house cell. ponytail: 8
// blocks ≈ the house diagonal plus reach; a wedge on a long approach walk
// farther out keeps the stall budget.
const WEDGE_RADIUS = 8
const WEDGE_STILLS = 10
const WEDGE_WINDOW_MS = 120000
function wedgeLatched(ctx, p, idx) {
  try {
    const L = ctx.recoverLatch
    if (ctx.buildSuspectIdx !== idx || !(Date.now() - (ctx.buildSuspectAt || 0) < WEDGE_WINDOW_MS)) return false
    if (!L || L === ctx.buildLatchSeen || !L.at || typeof L.at.x !== 'number') return false
    return Math.hypot(L.at.x - (p.x + 0.5), L.at.z - (p.z + 0.5)) <= WEDGE_RADIUS
  } catch (_) { return false }
}

function walkToSite(bot, ctx, p, goal, reason) {
  const bp = bot.entity && bot.entity.position
  if (!bp || typeof bp.x !== 'number') return
  // Progress = a new closest approach, not displacement: prod bot5 walked
  // toward an unloaded farm site for hours (moving=true path=success, 0/199);
  // every Baritone segment moved the body and reset a displacement budget
  // forever. A circling or oscillating walk sets no new best and fails.
  const d = Math.hypot(bp.x - (p.x + 0.5), bp.z - (p.z + 0.5))
  const w = ctx.buildSiteWalk
  if (!w) {
    ctx.buildSiteWalk = { x: bp.x, z: bp.z, ticks: 0, best: d }
  } else if (typeof w.best === 'number' && d < w.best - CELL_PROGRESS) {
    w.x = bp.x // re-anchor in place: the sky walk's latch rides along
    w.z = bp.z
    w.best = d
    w.ticks = 0
  } else {
    if (typeof w.best !== 'number') w.best = d
    if (++w.ticks >= CELL_TICK_BUDGET) {
      console.log(`build site-walk gave up target=${p.x},${p.y},${p.z} dist=${d.toFixed(1)} best=${w.best.toFixed(1)} after ${CELL_TICK_BUDGET} ticks without getting closer`)
      ctx.buildSiteWalk = null
      ctx.buildGoalIdx = -1
      failBuild(ctx, reason || 'cannot-reach-site')
      return
    }
  }
  const now = Date.now()
  if (now - (ctx.buildSiteWalkLog || 0) >= 30000) { // why the step walks instead of placing
    ctx.buildSiteWalkLog = now
    const ww = ctx.buildSiteWalk
    console.log(`build site-walk target=${p.x},${p.y},${p.z} why=${reason || 'unloaded'} dist=${d.toFixed(1)} best=${ww.best.toFixed(1)} still=${ww.ticks}/${CELL_TICK_BUDGET}`)
  }
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* re-issue */ }
  // Re-issue on idle: A* toward unloaded ground ends on a partial path,
  // each re-plan from the new stand gets further.
  if (ctx.buildGoalIdx === 'site' && moving) return
  ctx.buildGoalIdx = 'site'
  try { bot.pathfinder.setGoal(goal || new goals.GoalNearXZ(p.x, p.z, PLACE_RANGE)) } catch (_) { /* retry next tick */ }
}

// No-site walk (neuc.35, v2): homeless deep in a cave, every scan reads
// the rock above as ground, so walk toward the nearest open-sky cell and
// re-scan from there (skySiteNear runs every homeless tick). The target is
// latched at the start (revmux 01 major: a per-tick re-pick never
// arrives); arrival returns false, so that tick's scan was the re-scan and
// the caller fails no-site. Give-ups: walkToSite's no-progress budget, and
// SKY_WALK_CAP ticks in all whatever the displacement. At the surface the
// nearest sky cell is the body's own column: no walk. False when there is
// nowhere to walk — the caller fails no-site.
const SKY_ARRIVE = 3
const SKY_WALK_CAP = 600
const SKY_STALE_MS = 5000
function skyWalk(bot, ctx) {
  const bp = bot.entity && bot.entity.position
  if (!bp || typeof bp.x !== 'number') return false
  const far = (c) => Math.hypot(c.x + 0.5 - bp.x, c.y - bp.y, c.z + 0.5 - bp.z) > SKY_ARRIVE
  let w = ctx.buildSiteWalk
  // A latch not ticked for SKY_STALE_MS is an old episode (death, a night, another step): re-pick (revmux 02 minor).
  if (!w || !w.sky || Date.now() - (w.seen || 0) > SKY_STALE_MS) {
    let c = null
    try { c = require('../site').skyCellNear(bot, bp) } catch (_) { c = null }
    if (!c || !far(c)) {
      ctx.buildSiteWalk = null
      return false
    }
    console.log(`build no-site: walking to open sky at ${c.x} ${c.y} ${c.z}`)
    w = ctx.buildSiteWalk = { x: bp.x, z: bp.z, ticks: 0, sky: c, total: 0 }
    ctx.buildGoalIdx = -1
  }
  const c = w.sky
  w.seen = Date.now()
  if (!far(c) || ++w.total > SKY_WALK_CAP) {
    ctx.buildSiteWalk = null
    ctx.buildGoalIdx = -1
    return false
  }
  walkToSite(bot, ctx, c, new goals.GoalNear(c.x, c.y, c.z, 2), 'no-site')
  return true
}

function build(bot, ctx, target, state, acquireMaterial, noteDig) {
  if (!ctx.buildSkip) ctx.buildSkip = []
  // g0z.30: a castle residence has no house plan (blueprintFor) — never
  // lay hut cells at castle coords.
  if (ctx.home && ctx.home.kind === 'castle') { failBuild(ctx, 'castle-residence'); return }
  // First build step without a home: default the site to world spawn
  // (site.js siteFor; the owner moves it with 'build here'), else around
  // the body (idkcraft-neuc.27: a fresh-memory bot far from spawn, or a
  // spawn ringed by water/builds/relief, never validates a spawn site —
  // rig: no-site forever on both bodies; 'build here' anchors the same way).
  if (!ctx.home) {
    const site = require('../site')
    try {
      ctx.home = site.siteFor(bot, bot.spawnPoint)
      if (!ctx.home) {
        // Only at the surface: underground the scan reads the rock above
        // as flat ground (site y far above the feet) — refuse that.
        const p = bot.entity && bot.entity.position
        const near = p ? site.siteFor(bot, p) : null
        if (near && Math.abs(near.site.y - Math.floor(p.y)) <= 1) ctx.home = near
        // neuc.32: v2 under cover (lake bed, overhang) widens to the
        // nearest open-sky site within ~30; v1 (BOT_BODY unset) unchanged.
        if (!ctx.home && p && process.env.BOT_BODY === 'baritone') ctx.home = site.skySiteNear(bot, p)
      }
    } catch (_) {
      ctx.home = null
    }
    // vmzq.12: no validated site at spawn (unloaded chunks, water, or no
    // flat ground) fails the step instead of idling — the stepFail hold
    // paces retries (a 'build here' or relocation releases it) and the
    // stall clock sees the failure. The next attempt validates once
    // chunks load.
    if (!ctx.home) {
      if (process.env.BOT_BODY === 'baritone' && skyWalk(bot, ctx)) return
      failBuild(ctx, 'no-site')
      return
    }
    ctx.buildSiteWalk = null
    ctx.buildGoalIdx = -1
    ctx.buildSkip = []
    ctx.buildSkipAt = {}
    ctx.buildSkipRetry = null
    ctx.buildBatchStrikes = {} // a new site re-arms strike-back (round-2 core-2)
    ctx.buildBatchOff = 0 // ...and the builder batch (rw4.21)
    ctx.buildFails = 0
    ctx.buildFailIdx = -1
    ctx.buildFarIdx = -1
  }
  // A stop request is acknowledged before the bridge settles its old
  // farm batch. Wait for that settlement before using the house builder.
  if (ctx.home.ownerRequestedBuild && (ctx.farmBuild?.state?.buildCellsInFlight || ctx.castleBuildFlight)) return
  // Hung own flight (ipn.10): drop the flag so the cell re-attempts; the
  // strike counts like a refusal, so three hangs skip the cell. A late
  // settlement lands through the flightIdx guard in the flight below.
  if (ctx.placeInFlight && ctx.buildFlightSince != null && ctx.home &&
    Date.now() - ctx.buildFlightSince > FLIGHT_TIMEOUT_MS) {
    ctx.placeInFlight = false
    ctx.buildFlightSince = null
    const hIdx = nextCellIdx(bot, ctx.home, ctx.buildSkip, ctx)
    if (hIdx >= 0) {
      if (ctx.buildFailIdx !== hIdx) {
        ctx.buildFailIdx = hIdx
        ctx.buildFails = 0
      }
      ctx.buildFails = (ctx.buildFails || 0) + 1
      if (ctx.buildFails >= 3) skipCell(ctx, hIdx, cellAbs(ctx.home, blueprintFor(ctx.home)[hIdx]), 'flight-hang')
    }
  }
  if (ctx.placeInFlight || ctx.buildCellsInFlight || ctx.gearInFlight ||
      ctx.acquire?.buildChestBusy || (ctx.craftany?.recoverTable && ctx.craftany.tableP)) return
  if (!ctx.home) return
  if (ctx.home.kind !== 'project') guardOwnWalls(bot, ctx)
  // Claim the table coords the moment the workbench stands (see makeHome):
  // another table placed here earlier (or by anyone) counts the same.
  if (!ctx.home.table && blueprintFor(ctx.home)[0]?.kind === 'table' && cellDone(bot, ctx.home, blueprintFor(ctx.home)[0])) {
    const t = blueprintFor(ctx.home)[0]
    ctx.home.table = new Vec3(ctx.home.site.x + t.dx, ctx.home.site.y + t.dy, ctx.home.site.z + t.dz)
  }

  const idx = nextCellIdx(bot, ctx.home, ctx.buildSkip, ctx)
  if (idx === -1) {
    // Holes remain (vmzq.10): every remaining cell is placed but given-up
    // cells are still missing — fail the step, never announce done. The
    // 1h skip retry re-probes; structural cells re-skip and fail again
    // instead of fossilizing a false 'home done'.
    if (!isComplete(bot, ctx.home)) {
      if (retrySkipsOnce(ctx)) return
      const n = Array.isArray(ctx.buildSkip) ? ctx.buildSkip.length : 0
      if (failReason(ctx.stepStatus) !== 'skipped-cells') {
        console.log(`build holes remain: ${n} skipped cells still missing`)
      }
      failBuild(ctx, 'skipped-cells')
      return
    }
    ctx.home.built = true; delete ctx.home.ownerRequestedBuild // qxql.92: a later reopen is not the old order
    stepDone(ctx)
    const s = ctx.home.site
    try { if (ctx.home.kind !== 'project') bot.chat(ctx.home.kind === 'farm' ? `farm done at ${s.x} ${s.y} ${s.z}` : `home done at ${s.x} ${s.y} ${s.z}`) } catch (_) { /* chat best-effort */ }
    return
  }
  const plan = blueprintFor(ctx.home)
  let cell = plan[idx]
  let p = cellAbs(ctx.home, cell)
  if (cell.kind === 'planks' && isDoorwayOrInterior(cell, ctx.home)) {
    skipCell(ctx, idx, p, 'doorway-interior')
    return
  }
  // Unloaded site (45j, e.g. respawn ~150 blocks away): the scan reads
  // nothing out here, so walk toward the site and re-scan once it loads.
  // No item check (the next cell is unknown) and no cell budget; a walk
  // that stops getting anywhere fails the step instead.
  if (!cellLoaded(bot, ctx.home, cell)) {
    walkToSite(bot, ctx, p)
    return
  }
  ctx.buildSiteWalk = null
  const blockedByTable = tableObstruction(bot, ctx.home, cell)
  if (blockedByTable) {
    p = blockedByTable
    cell = { kind: 'clear', phase: 'prep' }
  }
  // Derived cell (farmland = tilled soil) with no base in place (air, water,
  // stone): lay the base kind this tick (acquire/dig/place as that kind); the
  // transform runs once the base stands.
  const soilRetry = ctx.home.soilRetry?.cell === cell ? ctx.home.soilRetry : null
  const base = BASE_KINDS[cell.kind]
  if (base && !FARM_KINDS[base](blockNameAt(bot, p) || '')) cell = { ...cell, kind: base }
  // Baritone faces the placement cursor. Stand straight north or south
  // of the gate so its hinges connect both fences along the x axis.
  const gate = ctx.home.pasture && cell.kind === 'gate'
  const rotate = gate && require('../farm-plan').sidewaysGate(ctx.home, bot.blockAt(p))
  if (gate) {
    const stand = dz => ({ dx: cell.dx, dy: cell.dy, dz: cell.dz + dz })
    cell = { ...cell, stand: stand(-1), alternateStands: [-2, 1, 2].map(stand) }
  }
  const item = cell.kind === 'clear' ? null : findItem(bot, wantItem(cell))
  if (!item && !rotate && cell.kind !== 'clear' && acquireMaterial && canSourceMaterials(bot)) {
    ctx.buildGoalIdx = -1
    const reason = failReason(acquireMaterial(bot, ctx, ctx.home, cell))
    if (reason != null) failBuild(ctx, reason)
    return
  }
  // A fill with no floor or side support (a hole deeper than the plan, a
  // cave, a misread column) builds its column bottom-up: the lowest open block first.
  const unsupported = FILL_KINDS.has(cell.kind) && !findRef(bot, p, { excludeTop: true })
  if (unsupported && soilRetry) return // never backfill below a skipped planting cell
  if (unsupported) p = supportBelow(bot, p)
  // Per-cell attempt budget (ipn.10): ticks on one cell without progress —
  // no advance past the max cell, no displacement past CELL_PROGRESS —
  // skip it like a refusal. Keyed by site, so a home move re-arms without
  // touching the setHome/adopt reset lists. An unreadable body counts:
  // two minutes of unknown position is broken by any definition. The hard
  // cap below counts every non-advancing tick unforgiven, so an
  // oscillation that keeps displacing still ends (revmux 01 core-3). Both
  // counters are keyed to the cell (revmux 02): once the house is fully
  // traversed a later lower cell must get its own budget, not the
  // remainder of a shared one.
  try {
    const site = ctx.home.site
    const siteKey = `${site.x},${site.y},${site.z},v${ctx.home.v === 2 ? 2 : 1}`
    if (ctx.buildCellSite !== siteKey) {
      ctx.buildCellSite = siteKey
      ctx.buildMaxIdx = -1
      ctx.buildCellIdx = -1
      ctx.buildStallTicks = 0
      ctx.buildHardTicks = 0
      ctx.buildAnchor = null
    }
    if (ctx.buildCellIdx !== idx) {
      ctx.buildCellIdx = idx
      ctx.buildStallTicks = 0
      ctx.buildHardTicks = 0
      ctx.buildLatchSeen = ctx.recoverLatch || null
      ctx.buildSuspectIdx = -1
      const bpc = bot.entity && bot.entity.position
      ctx.buildAnchor = bpc && typeof bpc.x === 'number' ? { x: bpc.x, y: bpc.y, z: bpc.z } : null
    }
    // Gave-up wedge (idkcraft-d7i): a recover episode on this cell ended
    // gave-up (the release latch is new since the cell started and anchored
    // at the cell) — the menu already spent its budget here, and the latch
    // now holds every re-wedge out of the menu, so the stall budget would
    // only burn minutes more. Skip it like 3 refusals.
    // Armed by a real stall only (revmux 02 minor): 10+ still ticks seen
    // under build on this cell, recently — the episode follows the 30th
    // still tick and runs well under the window, so a stall build saw long
    // before another step's wedge never arms it.
    const sv = stuck.verdict(ctx)
    if ((sv.state === 'SUSPECT' || sv.state === 'STUCK') && sv.stills >= WEDGE_STILLS) {
      ctx.buildSuspectIdx = idx
      ctx.buildSuspectAt = Date.now()
    }
    if (wedgeLatched(ctx, p, idx)) {
      skipCell(ctx, idx, p, 'wedged')
      return
    }
    if (idx > (typeof ctx.buildMaxIdx === 'number' ? ctx.buildMaxIdx : -1)) {
      ctx.buildMaxIdx = idx
      ctx.buildStallTicks = 0
      ctx.buildHardTicks = 0
      const bp0 = bot.entity && bot.entity.position
      ctx.buildAnchor = bp0 && typeof bp0.x === 'number' ? { x: bp0.x, y: bp0.y, z: bp0.z } : null
    } else {
      ctx.buildHardTicks = (ctx.buildHardTicks || 0) + 1
      if (ctx.buildHardTicks >= CELL_HARD_CAP) {
        skipCell(ctx, idx, p, 'cell-hard-cap')
        return
      }
      let moved = false
      try {
        const bp = bot.entity && bot.entity.position
        const a = ctx.buildAnchor
        if (bp && typeof bp.x === 'number' && a && typeof a.x === 'number' &&
          Math.hypot(bp.x - a.x, bp.y - a.y, bp.z - a.z) > CELL_PROGRESS) moved = true
      } catch (_) { moved = false }
      if (moved) {
        ctx.buildStallTicks = 0
        try {
          const bp1 = bot.entity.position
          ctx.buildAnchor = { x: bp1.x, y: bp1.y, z: bp1.z }
        } catch (_) { /* anchor best-effort */ }
      } else {
        ctx.buildStallTicks = (ctx.buildStallTicks || 0) + 1
        if (ctx.buildStallTicks >= CELL_TICK_BUDGET) {
          skipCell(ctx, idx, p, 'cell-budget')
          return
        }
      }
    }
  } catch (_) { /* budget best-effort: the refusal counters still guard */ }

  // Progress line, at most one per 10 s.
  const now = Date.now()
  if (ctx.home.kind !== 'farm' && ctx.home.kind !== 'project' && now - (ctx.buildLastProgressLog || 0) >= 10000) { // the farm logs its own line
    ctx.buildLastProgressLog = now
    // World truth only: skipped cells are not built (task.houseProgress).
    const prog = houseProgress(bot, ctx.home)
    try { bot.chat(`building ${prog.done}/${prog.total}`) } catch (_) { /* chat best-effort */ }
  }

  // v2 builder (neuc.54): plain-cube cells batch through BuilderProcess;
  // door/table/clear fall through to the per-cell path below.
  // A site still in prep (farm cut/fill) is never batched over: the barn
  // planks would wait on the ground and fail no-planks mid-prep.
  if (typeof bot.buildCells === 'function' && cell.phase !== 'prep' && !unsupported && builderBatch(bot, ctx)) return

  if (!item && !rotate && cell.kind !== 'clear') {
    // no-planks stays the plank reason; table/door cells name themselves.
    failBuild(ctx, cell.kind === 'table' ? 'no-table' : cell.kind === 'door' ? 'no-door' : 'no-planks')
    return
  }

  if (ctx.buildFailIdx !== idx) {
    ctx.buildFailIdx = idx
    ctx.buildFails = 0
  }

  const bp = bot.entity?.position
  const farDist = bp && typeof bp.x === 'number'
    ? Math.hypot(bp.x - (p.x + 0.5), (bp.y + 1.6) - (p.y + 0.5), bp.z - (p.z + 0.5))
    : -1
  if (blockedByTable && farDist >= 0 && farDist <= PLACE_REACH) {
    clearGoal(bot, ctx)
    ctx.buildGoalIdx = -1
    digClear(bot, ctx, idx, p, true)
    return
  }

  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (cell.stand) {
    const stands = placementStands(bot, ctx.home, cell, p)
    if (!onPlacementStand(bot, stands)) {
      walkToPlacementStand(bot, ctx, stands, idx, p, moving)
      return
    }
    ctx.buildStandWalk = null
  }
  // A bottom-up fill changes target Y while its blueprint index stays fixed.
  const goalY = blockedByTable ? `table:${p.x},${p.y},${p.z}`
    : typeof bot.buildCells === 'function' && FILL_KINDS.has(cell.kind) ? p.y : null
  if (!cell.stand && (ctx.buildGoalIdx !== idx || ctx.buildGoalY !== goalY)) {
    // (Re)approach: GoalPlaceBlock walks into place range of the cell.
    // When the walk ends (!isMoving) the flight below places.
    ctx.buildGoalIdx = idx
    ctx.buildGoalY = goalY
    // The v2 door goes in from the doorstep side (d7i): after the partition
    // the body stands inside, and a door set from in there seals it in (the
    // pathfinder never opens doors). The north wall holds the door, so
    // outside is -z.
    try {
      // h0lo.56: farmland is tilled from outside the field ring, never from tilled ground;
      // h0lo.58: the field's fence/gate ring is set from the stand one out (fieldStance d=1)
      const st = cell.kind === 'farmland' || cell.kind === 'soil' || (cell.phase === 'field' && (cell.kind === 'fence' || cell.kind === 'gate')) ? require('../farm-plan').fieldStance(ctx.home, p, (s) => require('../farm-plan').standable(bot, s)) : null
      // h0lo.61: after an occluded pour the next rim cell is the stand (see useCell)
      // h0lo.63: with a crop on a side rim cell the first approach is a free rim stand too (GoalNear 1 could stand on the crop)
      const ws = cell.kind === 'water' && ctx.buildWaterStand ? POUR_RIM[(ctx.buildWaterStand - 1) % POUR_RIM.length]
        : cell.kind === 'water' && POUR_RIM.slice(0, 4).some((r) => !rimFree(bot, p, r)) ? POUR_RIM.find((r) => rimFree(bot, p, r)) || null : null
      const goal = ws ? new goals.GoalBlock(p.x + ws[0], p.y + 1, p.z + ws[1])
        : st ? new goals.GoalBlock(st.x, st.y, st.z)
        : cell.kind === 'door' && ctx.home.v === 2
        ? new goals.GoalNearXZ(p.x, p.z - 2, 1)
        : cell.kind === 'clear' // a dig, not a place: no face, no LOS (dig 'auto')
          ? new goals.GoalNear(p.x, p.y, p.z, PLACE_RANGE - 1)
          // mlob: a floor hole is placed from any stand within 2 of the
          // cell above it — GoalPlaceBlock's bridge side pick aims at a wall
          // column, and sight is not needed (place.once checks reach only,
          // baritone/bridge/PROTOCOL.md dig/place table).
          : (cell.floor || cell.bed || cell.phase === 'footing' || cell.kind === 'farmland' || cell.kind === 'water') ? new goals.GoalNear(p.x, p.y + 1, p.z, cell.kind === 'water' ? 1 : 2) // water must see into the pit
          : new goals.GoalPlaceBlock(p, bot.world, { range: PLACE_RANGE })
      bot.pathfinder.setGoal(goal)
    } catch (_) { /* retry next tick */ }
    return
  }
  if (moving) return
  // h0lo.58: a field ring cell is never set from inside the field (it would fence the body in):
  // re-approach; the cell budget above skips it if the body cannot get out.
  if (cell.phase === 'field' && (cell.kind === 'fence' || cell.kind === 'gate') && require('../farm-plan').inFieldAt(ctx.home, bot.entity?.position)) {
    ctx.buildGoalIdx = -1
    return
  }

  // At the cell (or the walk never started): place — but only in reach.
  // A preemption that carried the body away (fight, flee, lead, follow me)
  // leaves a stale buildGoalIdx: attempting from out there burns refusals
  // and skips a good cell, so force a fresh approach instead. Counted on
  // its own streak, forgiven by approach progress: a long walk-in crosses
  // far-idle ticks between A* timeout segments (the pathfinder never
  // chains them by itself), and those must not spend refusal strikes nor
  // combine with them — only a stand that stops getting closer skips the
  // cell as 'unreachable' (revmux 01 major).
  try {
    if (farDist > PLACE_REACH) {
      if (ctx.buildFarIdx !== idx) {
        ctx.buildFarIdx = idx
        ctx.buildFarFails = 0
        ctx.buildFarDist = farDist
      }
      if (farDist < ctx.buildFarDist - FAR_PROGRESS) ctx.buildFarFails = 0
      else ctx.buildFarFails = (ctx.buildFarFails || 0) + 1
      ctx.buildFarDist = farDist
      // Castle ladder rung (reach.js): before the skip, one access-build window
      // (pillar/bridge, Baritone allowPlace) and its hold for this cell.
      if (ctx.buildFarFails >= 3 && (!ctx.reachBuild || `${ctx.reachBuild.x},${ctx.reachBuild.y},${ctx.reachBuild.z}` !== `${p.x},${p.y},${p.z}`)) {
        reach.arm(ctx, p)
        ctx.buildFarFails = 0
        ctx.buildGoalIdx = -1
      } else if (ctx.buildFarFails >= 3 && !reach.holding(ctx, p)) {
        reach.done(ctx, p, 'fail:unreachable')
        skipCell(ctx, idx, p, 'unreachable')
      } else ctx.buildGoalIdx = -1
      return
    }
    // Reach proven: a later far episode starts its streak fresh, so
    // repeated preemptions with returns in between never accumulate
    // into a skip (revmux 02 minor). A static far stand never reaches
    // this line, so it still skips after 3.
    ctx.buildFarFails = 0
  } catch (_) { /* unverifiable: attempt anyway */ }
  if (!blockedByTable && cellDone(bot, ctx.home, cell)) return // lagged double-place guard
  if (rotate) {
    const farm = ctx.home
    const safe = () => ctx.step === 'farmbuild' && ctx.farmBuild === farm &&
      require('../farm-plan').sidewaysGate(farm, bot.blockAt(p))
    if (!safe()) return
    ctx.placeInFlight = true
    ctx.buildFlightSince = Date.now()
    void bot.dig(bot.blockAt(p), true, undefined, safe, undefined, { rotatePastureGate: true }).then(() => {
      console.log(`farm gate reorient at=${p}`)
      if (ctx.step === 'farmbuild' && ctx.farmBuild === farm) noteDig?.(bot, ctx, p)
    }).catch(() => {}).finally(() => { ctx.placeInFlight = false; ctx.buildFlightSince = null })
    return
  }
  if (cell.kind === 'clear') {
    digClear(bot, ctx, idx, p, !!blockedByTable)
    return
  }
  if (cell.kind === 'farmland' || cell.kind === 'water') {
    useCell(bot, ctx, idx, p, item, cell)
    return
  }
  let ref
  if (cell.kind === 'door' || gate) {
    // Doors hang on the block below, face up.
    let below = null
    try {
      below = bot.blockAt(new Vec3(p.x, p.y - 1, p.z))
    } catch (_) { /* treat as open */ }
    if (below && below.position) ref = { ref: below, face: new Vec3(0, 1, 0) }
  } else {
    ref = findRef(bot, p)
  }
  if (!ref) {
    // Nothing solid to build against: while still arriving this is
    // transient, but after three ticks the cell is unplaceable — count it
    // like a refusal so the skip escape applies instead of looping forever.
    if (ctx.buildFailIdx !== idx) {
      ctx.buildFailIdx = idx
      ctx.buildFails = 0
    }
    ctx.buildFails = (ctx.buildFails || 0) + 1
    if (ctx.buildFails >= 3) skipCell(ctx, idx, p, 'no-ref')
    else ctx.buildGoalIdx = -1
    return
  }

  ctx.placeInFlight = true
  ctx.buildFlightSince = Date.now()
  const flightIdx = idx
  const gen = stepGen(ctx)
  const canPlaceFromHere = () => !cell.stand || (stepGen(ctx) === gen &&
    onPlacementStand(bot, placementStands(bot, ctx.home, cell, p)))
  const fails = () => ctx.buildFails || 0
  ;(async () => {
    try {
      await bot.equip(item, 'hand')
      if (!canPlaceFromHere()) return
      if (soilRetry && (ctx.home.soilRetry !== soilRetry || stepGen(ctx) !== gen ||
          !ctx.work || ctx.body?.owner !== 'work' || ctx.step !== 'farmbuild' || isFinished(ctx.stepStatus) ||
          ctx.retreat || ctx.breath || ctx.eatInFlight || bot.currentWindow || bot.heldItem?.name !== 'dirt' ||
          !soilRetry.safe() || !['air', 'cave_air'].includes(blockNameAt(bot, p)))) return
      await bot.placeBlock(ref.ref, ref.face)
      if (ctx.buildFailIdx === flightIdx) ctx.buildFails = 0
      unskipAround(ctx, p)
    } catch (err) {
      if (soilRetry) return // never clear an occupier after a refused cap
      // Stale flight (ipn.10): the cell moved on (budget skip) while this
      // verdict was in the air — it must neither strike nor clear for the
      // new cell, and must not dig for the dead one.
      if (ctx.buildFailIdx !== flightIdx) return
      ctx.buildFails = fails() + 1
      const occupier = blockNameAt(bot, p)
      // Landed only when the occupier is THIS cell's kind (d7i): the equip
      // step's station table landed in the doorway and read as 'landed'
      // forever — every refusal forgiven, no skip, the body wedged into a
      // recover page. A stray table in a non-table cell clears like flora
      // (denyReason still guards a player's table), and so does our own
      // block from this session (6x7.23: the pathfinder's scaffold dirt in
      // a wall cell refused 3x, the retry re-skipped it, the house failed
      // skipped-cells); any other wrong-kind occupier counts as a refusal.
      // Natural ground in a plank cell (idkcraft-neuc.42) clears too: the
      // Baritone body's scaffold dirt is never tracked as ours (rig: dirt
      // appeared mid-build in wall cell 51,64,-28 and failed the house).
      // The plank lands in that very cell, so the house-footprint ground
      // rule is checked without the home (digClear precedent).
      // ponytail: natural names only; Baritone scaffolds cobble when it
      // holds no dirt, and foreign cobble here still refuses — widen if seen.
      const ground = (cell.kind === 'planks' || cell.bed || FARM_KINDS[cell.kind]) && NATURAL_SOLID.has(occupier) // 8542: bed floor too; qphv.1 farm bumps
      if (occupier != null && wantItem(cell)(occupier)) {
        ctx.buildFails = 0 // landed while we walked: someone (us) placed it
      } else if (occupier != null && occupier !== 'air' && (isReplaceable(occupier) || clearableFillGround(bot, p, cell) ||
        (occupier === 'crafting_table' && cell.kind !== 'table') || ground || isOwnPlaced(ctx, bot.blockAt(p)))) {
        let cell = null
        try { cell = bot.blockAt(p) } catch (_) { cell = null }
        const clearDeny = cell && denyReason(bot, cell, ground ? { ...ctx, home: null } : ctx)
        if (clearDeny) {
          logDeny(cell, clearDeny) // idkcraft-drq: never clear foreign torches to build
        } else {
          try {
            await bot.dig(cell || bot.blockAt(p))
            await bot.equip(item, 'hand')
            if (!canPlaceFromHere()) return
            await bot.placeBlock(ref.ref, ref.face)
            ctx.buildFails = 0
          } catch (_) {
            ctx.buildFails = fails() + 1
          }
        }
      }
      if (fails() >= 3) skipCell(ctx, idx, p, occupier || 'refused')
    } finally {
      ctx.placeInFlight = false
      ctx.buildFlightSince = null
    }
  })().catch(() => { ctx.placeInFlight = false; ctx.buildFlightSince = null })
}

// The bucket ray has to hit a face bordering the pit. Check the floor
// first, then the sides for a close stand where the rim hides the bottom.
// Rim stands around the pit (feet one above the pit cell), sides first.
const POUR_RIM = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]
function rimFree(bot, p, [dx, dz]) {
  const b = blockNameAt(bot, p.offset(dx, 1, dz))
  return b == null || b === 'air' || b === 'cave_air'
}
function waterPourAim(bot, p) {
  const pos = bot.entity.position
  const eye = new Vec3(pos.x, pos.y + (bot.entity.eyeHeight ?? 1.62), pos.z)
  for (const [dx, dy, dz] of REF_DIRS) {
    const ref = p.offset(dx, dy, dz)
    const face = [-dx, -dy, -dz]
    const aim = aimFace(ref, face)
    if (eye.distanceTo(aim) <= USE_REACH && faceVisible(bot, eye, ref, face)) return aim
  }
  return null
}

// Use-cell flight (qphv.1): farmland = the hoe used on the soil (flora above
// dug first, a hoe needs air there); water = the bucket poured into the
// cleared pit (buckets pour through use, the farm.js lesson). A throw
// strikes like a refusal; a silent no-op is caught by the cell budget.
function useCell(bot, ctx, idx, p, item, cell) {
  const retry = ctx.home.soilRetry
  const gen = stepGen(ctx)
  ctx.placeInFlight = true
  ctx.buildFlightSince = Date.now()
  const flightIdx = idx
  ;(async () => {
    try {
      await bot.equip(item, 'hand')
      if (cell.kind === 'farmland') {
        if (retry?.cell === cell) {
          const canActivate = () => ctx.work && ctx.body?.owner === 'work' && ctx.step === 'farmbuild' &&
            stepGen(ctx) === gen && !isFinished(ctx.stepStatus) && !ctx.retreat && !ctx.breath && !ctx.eatInFlight &&
            !bot.currentWindow && bot.heldItem?.name === item.name && item.name.endsWith('_hoe') &&
            ctx.home.soilRetry === retry && retry.safe() && ['dirt', 'grass_block'].includes(blockNameAt(bot, p))
          if (canActivate()) await bot.activateBlock(bot.blockAt(p), undefined, undefined, { canActivate, requirePrimaryUse: true })
          return
        }
        const up = bot.blockAt(p.offset(0, 1, 0))
        if (up && up.name !== 'air' && isReplaceable(up.name)) await bot.dig(up)
        const b = bot.blockAt(p)
        if (!b || (b.name !== 'grass_block' && b.name !== 'dirt')) throw new Error(`untillable-${b ? b.name : 'unloaded'}`)
        await bot.activateBlock(b)
      } else {
        const aim = waterPourAim(bot, p)
        // A shallow ray hits the rim and pours above the field, where the
        // bucket refill can scoop it right back up.
        // h0lo.63: a rim stand holding a crop is skipped (walking onto it tramples the planted cell)
        let next = (ctx.buildWaterStand | 0) + 1
        while (next <= POUR_RIM.length && !rimFree(bot, p, POUR_RIM[next - 1])) next++
        if (!aim && next <= POUR_RIM.length) {
          // h0lo.61: occluded from this stand: re-approach from the next rim cell, no strike
          ctx.buildWaterStand = next
          ctx.buildGoalIdx = -1
          console.log(`build water pour occluded at ${p.x},${p.y},${p.z} -> rim stand ${ctx.buildWaterStand}/${POUR_RIM.length}`)
          return
        }
        // h0lo.63: every stand failed: the one cell all rays share is the one over the pit — dig it once, try the stands again
        const over = !aim && !ctx.buildWaterBlockerDug ? bot.blockAt(p.offset(0, 1, 0)) : null
        if (over && !/^(air|cave_air|void_air|water)$/.test(over.name) && !denyReason(bot, over, ctx)) {
          ctx.buildWaterBlockerDug = true
          console.log(`build water pour blocker ${over.name} over ${p.x},${p.y},${p.z} -> dig, rim stands again`)
          await bot.dig(over)
          ctx.buildWaterStand = 0
          ctx.buildGoalIdx = -1
          return
        }
        if (!aim) throw new Error('water-pit-occluded')
        await bot.lookAt(aim, true)
        await useBucket(bot, 'water_bucket')
        if (!waterSourceAt(bot, p)) {
          await new Promise((resolve) => setTimeout(resolve, 500)) // wait for the block update
          if (!waterSourceAt(bot, p)) throw new Error('water-placement-missed')
        }
      }
      if (ctx.buildFailIdx === flightIdx) ctx.buildFails = 0
    } catch (err) {
      if (ctx.buildFailIdx !== flightIdx) return // stale verdict (ipn.10)
      ctx.buildFails = (ctx.buildFails || 0) + 1
      if (ctx.buildFails >= 3) skipCell(ctx, idx, p, (err && err.message) || 'use-refused')
    } finally {
      ctx.placeInFlight = false
      ctx.buildFlightSince = null
    }
  })().catch(() => { ctx.placeInFlight = false; ctx.buildFlightSince = null })
}

// Clear-cell dig (rw4.19). The house-footprint rule (e5ba) guards natural
// ground in the box as floor/support; an interior cell at feet level or
// above is neither, so the deny check runs without the home — the trap,
// gravity, breath, bed and castle rules still apply. A refusal counts like
// a placement refusal: three skip the cell (never an endless dig).
function digClear(bot, ctx, idx, p, tableOnly = false) {
  ctx.placeInFlight = true
  ctx.buildFlightSince = Date.now()
  const flightIdx = idx
  ;(async () => {
    try {
      const b = bot.blockAt(p)
      if (tableOnly && b?.name !== 'crafting_table') return
      let deny = b ? denyReason(bot, b, { ...ctx, home: null }) : 'unreadable'
      if (tableOnly && (deny === null || deny === 'protected')) {
        deny = movableTable(bot, ctx, b) ? null : 'protected'
      }
      if (deny) {
        if (b) logDeny(b, deny)
        throw new Error(deny)
      }
      await bot.dig(b)
      if (tableOnly) {
        if (blockNameAt(bot, p) === 'crafting_table') throw new Error('table-dig-refused')
        console.log(`build cleared crafting table at ${p.x},${p.y},${p.z}`)
        ctx.buildGoalIdx = -1
      }
      if (ctx.buildFailIdx === flightIdx) ctx.buildFails = 0
    } catch (err) {
      if (ctx.buildFailIdx !== flightIdx) return // stale verdict (ipn.10)
      ctx.buildFails = (ctx.buildFails || 0) + 1
      if (ctx.buildFails >= 3) skipCell(ctx, idx, p, (err && err.message) || 'clear-refused')
    } finally {
      ctx.placeInFlight = false
      ctx.buildFlightSince = null
    }
  })().catch(() => { ctx.placeInFlight = false; ctx.buildFlightSince = null })
}

module.exports = build
module.exports.findRef = findRef
module.exports.isReplaceable = isReplaceable
module.exports.guardOwnWalls = guardOwnWalls
module.exports.guardExitWalls = guardExitWalls
module.exports.BLUEPRINT = BLUEPRINT
module.exports.BLUEPRINT_V2 = BLUEPRINT_V2
module.exports.PLANK_COUNT = PLANK_COUNT
module.exports.PLANK_COUNT_V2 = PLANK_COUNT_V2
module.exports.blueprintFor = blueprintFor
module.exports.FILLERS = FILLERS
module.exports.isDoorwayOrInterior = isDoorwayOrInterior
module.exports.isPlanCell = isPlanCell
module.exports.nextCellIdx = nextCellIdx
module.exports.isComplete = isComplete
module.exports.clearOwed = clearOwed
module.exports.holeOwed = holeOwed
module.exports.entranceHoled = entranceHoled
module.exports.houseTableOwed = houseTableOwed
module.exports.houseDoorOwed = houseDoorOwed
module.exports.houseTableAt = houseTableAt
module.exports.countRemainingPlanks = countRemainingPlanks
module.exports.cellDone = cellDone
module.exports.tableObstruction = tableObstruction
module.exports.movableTable = movableTable
module.exports.SILL_KEEP = SILL_KEEP
module.exports.cellLoaded = cellLoaded
module.exports.builderCells = builderCells
module.exports.builderBatch = builderBatch
module.exports.BUILDER_KINDS = BUILDER_KINDS
module.exports.pruneBuildSkips = pruneBuildSkips
module.exports.retrySkipsOnce = retrySkipsOnce
module.exports.BUILD_SKIP_RETRY_MS = BUILD_SKIP_RETRY_MS
module.exports.PLACE_RANGE = PLACE_RANGE
module.exports.PLACE_REACH = PLACE_REACH
module.exports.CELL_TICK_BUDGET = CELL_TICK_BUDGET
module.exports.CELL_PROGRESS = CELL_PROGRESS
module.exports.SKY_WALK_CAP = SKY_WALK_CAP
module.exports.CELL_HARD_CAP = CELL_HARD_CAP
module.exports.FLIGHT_TIMEOUT_MS = FLIGHT_TIMEOUT_MS
module.exports.houseProgress = houseProgress
module.exports.revertedCells = revertedCells
module.exports.waterNear = waterNear
module.exports.wantItem = wantItem
module.exports.canSourceMaterials = canSourceMaterials
