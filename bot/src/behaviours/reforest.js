'use strict'

// Reforest step (idkcraft-6p4l beat + idkcraft-lc55 plant + idkcraft-44rl
// grove): beat nearby leaves and bank the dropped saplings during idle
// time, then plant the banked saplings into one grove patch. Picked by the goal FSM between
// forage and explore (STEP_ORDER) when nothing better is feasible: the
// gather path below stays untouched (v1 frozen — foliage was never its
// target).
//
// Phase machine, same shape as gather.js: find (cluster-cache scan,
// one radius-32 rescan per cluster) -> walk (GoalNear + displacement
// stalls; skipped when the pick is already in BEAT_REACH) -> dig ->
// pickup (proximity vacuum; instant when already on the dug column),
// capped by leaf count or wall time — never an infinite beat loop —
// then the plant tail (lc55, groved by 44rl): plant-pick (one vetted spot
// inside the run's grove patch, dead grove spots first) -> plant-walk
// (GoalNear + displacement stalls) -> plant-place (equip + placeBlock,
// one flight), capped by planting count — never an endless phase.
// Completion goes through step.js only, with one prod line per step:
// reforest leaves=<n> saplings=+<k> fail=<reason|-> planted=<p>, plus one
// reforest plant <sapling> at <x,y,z> per planting and one chat line per
// run naming the grove (planted <n> <kind> around <x,y,z>).

const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const bring = require('./bringbase') //oqul.14: progressed() displacement check lives in the leaf
const harvest = require('./harvest') // qfus: shared harvest predicates live in the leaf
const { capacitySlots, ordinaryStorageWork, slotReserved } = require('./packroom')
const { stepDone, stepFailed, stepGen, isFinished } = require('../step')
const { plantAndFeed } = require('./fertilize')
const { say, clearGoal, issueGoal, botPos, denyReason, protectedReason, inHouseFootprint } = require('./util')
const { countItems } = require('../perception')

const REFOREST_RADIUS = 32 // bead: feasible iff *_leaves within ~32 blocks
const REFOREST_MAX_LEAVES = 8 // beaten-leaf cap per step, then done
const REFOREST_MAX_MS = 180000 // wall-time cap per step (3 min), then done
const WALK_STALL_TICKS = 10 // no-displacement walk ticks before a leaf is struck
const PICKUP_TICKS = 4 // settle ticks on the dug column while drops vacuum in
const BEAT_REACH = 4.5 // xgcf: in-reach beat radius — a cached leaf this close digs without a fresh walk goal (continuous beating inside the cluster)
const CLUSTER_STALE = 8 // xgcf: rescan radius 32 only once the body drifted this far from the scan origin (one scan per cluster, not per leaf)
const UNREACHABLE_STRIKES = 6 // enough attempts to move on from the first blocked clusters
const BLOCKED_CLUSTER_RADIUS = 3
const WALK_RANGE = 4 // walk goal range: a 3D sphere, so feet-level leaves satisfy it without climbing
const PICKUP_RANGE = 1 // pickup goal range on the dug column (XZ only: drops fall to the ground)
const PICKUP_CLOSE = 1.2 // column-centre distance that vacuums the drops (item pickup is ~1.4)
const LOW_DY = 4 // canopy guard (revmux 01 core-1/02): leaves more than 4 above the feet need a tower, not an idle beat
const PLANT_RADIUS = 30 // bead: random plant spots within ~30 blocks of the body
const GROVE_RADIUS = 8 // idkcraft-44rl: one run's plantings cluster inside this patch around the grove anchor — a visible grove, not scattered singles
const GROVE_SPOTS_MAX = 24 // remembered grove cells across runs, bounded: old entries fall off
const PLANT_MAX = 8 // plantings per step, then done — never an endless phase
const PLANT_PICK_TRIES = 16 // random candidates vetted per pick before giving up
const PLANT_FAIL_MAX = 8 // walk/place failures before the tail ends with what it planted
const PLANT_REACH = 4.5 // place reach: arrival stops the walk, like canDigBlock for digs
const PLANT_UP = 8 // surface scan above the feet for a random (x,z) ...
const PLANT_DOWN = 24 // ... and below: top-down takes the surface first, so hilltops and rims plant, never cave floors
// Deterministic feasibility probe (core-2): fixed offsets, not random
// samples, so the menu does not flicker between ticks.
const PLANT_PROBE = [[10, 0], [-10, 0], [0, 10], [0, -10], [14, 14], [14, -14], [-14, 14], [-14, -14], [22, 7], [-22, 7], [7, 22], [7, -22]]
// Deterministic grove fallback (44rl): fixed offsets inside the patch, so
// what the menu vetted the tail still reaches when random sampling misses.
const GROVE_PROBE = [[0, 0], [4, 0], [-4, 0], [0, 4], [0, -4], [4, 4], [4, -4], [-4, 4], [-4, -4], [8, 0], [-8, 0], [0, 8], [0, -8]]

// Plantable soil (lc55): gather's SAPLING_SOIL minus the cells the shared
// guard refuses anyway (moss_block, farmland read 'protected' — a mossy or
// tilled cell is someone's garden until proven otherwise). Local copy, not
// a gather require: gather's chain (stuck/bring/resources/scout) must not
// load into every reforest tick.
const PLANT_SOIL = new Set(['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'mud'])

function isLeafName(name) {
  return typeof name === 'string' && name.endsWith('_leaves')
}

// Day read for the harvest-coupled planting (idkcraft-qfus): same mirror as
// bring's self-order gate — day is timeOfDay < 12000, an unreadable clock
// reads as day (never refuse on a missing clock).
function isDayBot(bot) {
  try {
    const t = bot && bot.time && typeof bot.time.timeOfDay === 'number' ? bot.time.timeOfDay : NaN
    return !(t >= 0) ? true : t < 12000
  } catch (_) {
    return true
  }
}

// Registry leaf names, like logNames in gather.js (v1 path untouched —
// this is the new behaviour's own matcher).
function leafNames(bot) {
  try {
    const byName = (bot && bot.registry && bot.registry.blocksByName) || {}
    return Object.keys(byName).filter(isLeafName)
  } catch (_) {
    return []
  }
}

function leafIds(bot) {
  try {
    const byName = (bot && bot.registry && bot.registry.blocksByName) || {}
    const ids = []
    for (const name of Object.keys(byName)) {
      if (!isLeafName(name)) continue
      const entry = byName[name]
      if (entry && typeof entry.id === 'number' && !ids.includes(entry.id)) ids.push(entry.id)
    }
    return ids
  } catch (_) {
    return []
  }
}

function countSaplings(bot) {
  try {
    return countItems(bot, harvest.isSaplingName)
  } catch (_) {
    return 0
  }
}

function keyOf(p) {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
}

function cellNameAt(bot, x, y, z) {
  try {
    const b = bot.blockAt && bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))
    return b && b.name
  } catch (_) { return null }
}

// Harvest-coupled replant (idkcraft-qfus R1): one best-effort planting
// AT or BESIDE a felled stump cell for the gather/bring harvest legs.
// The stump cell itself is tried first (a lone trunk plants where it
// stood), then the eight same-level neighbours in fixed order — the
// first cell passing the plant tail's vetted-spot rule verbatim takes
// the sapling. Never under standing wood (headroom is part of the rule),
// never into the body's own cell (the rule refuses it): the legs plant at
// bottom-landing time, when the body is guaranteed adjacent, so the spot
// is reachable and plantable right away. Same pack pick
// (harvest.firstSapling: banked drops ride the pack like any other stock,
// a lone dark oak never plants), day-only like the step. One flight,
// never throws, never writes step status, never retries — a refusal just
// leaves the stump bare. ownerKey pins body ownership exactly like the
// gather stump flight and the plant tail: the plant only fires while the
// goal that dug the stump still owns the body. Resolves true only when a
// cell reads back as the planted sapling.
const STUMP_OFFS = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
async function replantStump(bot, ctx, stump, ownerKey) {
  const gen = stepGen(ctx)
  try {
    if (!stump || typeof stump.x !== 'number' || typeof stump.y !== 'number' || typeof stump.z !== 'number') return false
    if (!isDayBot(bot)) return false
    if (ctx && ctx.placeInFlight) return false
    if (typeof bot.equip !== 'function' || typeof bot.placeBlock !== 'function') return false
    if (ownerKey !== undefined && ctx && ctx.lastGoalKey !== ownerKey) return false
    const bx = Math.floor(stump.x), by = Math.floor(stump.y), bz = Math.floor(stump.z)
    const sapling = harvest.firstSapling(bot)
    if (!sapling) return false
    ctx.placeInFlight = true
    try {
      await bot.equip(sapling, 'hand')
      // The world and the body can change hands across the equip await
      // (gather's rule): re-pin ownership before every placement, or the
      // flight swaps a fighter's sword for a sapling onto a taken cell.
      for (const [dx, dz] of STUMP_OFFS) {
        const x = bx + dx, z = bz + dz
        if (ownerKey !== undefined && ctx && ctx.lastGoalKey !== ownerKey) return false
        if (!plantSpotOk(bot, ctx, x, by, z)) continue
        let soil = null
        try { soil = bot.blockAt && bot.blockAt(new Vec3(x, by - 1, z)) } catch (_) { soil = null }
        if (!soil || !soil.position) continue
        await plantAndFeed(bot, ctx, gen, soil, sapling.name, () => bot.placeBlock(soil, new Vec3(0, 1, 0)))
        let landed = null
        try { landed = bot.blockAt && bot.blockAt(new Vec3(x, by, z)) } catch (_) { landed = null }
        return !!(landed && landed.name === sapling.name)
      }
      return false
    } finally {
      try { ctx.placeInFlight = false } catch (_) { /* seam best-effort */ }
    }
  } catch (_) { return false }
}

// Veto predicate for one plant cell (x,y,z: the AIR cell taking the
// sapling). Fail-safe toward NOT planting: every doubt rejects — the
// house footprint (box + apron), the castle footprint, danger memory,
// the shared dig guard on the soil (a tree must never root in чужі
// builds), wrong soil, missing air or headroom. Pure reads, no writes,
// so goal.js and the tests share it. Harvest stumps use it verbatim (no
// waiver: the legs plant the base only once the trunk above is clear,
// since a sapling under wood never regrows).
function plantSpotOk(bot, ctx, x, y, z) {
  try {
    const bp = botPos(bot)
    if (!bp) return false
    if (typeof bot.blockAt !== 'function') return false
    if (Math.hypot(x - bp.x, z - bp.z) > PLANT_RADIUS) return false
    if (cellNameAt(bot, x, y, z) !== 'air') return false
    if (cellNameAt(bot, x, y + 1, z) !== 'air') return false
    // Never the cells the body stands in: the server refuses a block into
    // its own hitbox, so the veto saves the walk.
    if (Math.floor(bp.x) === x && Math.floor(bp.z) === z &&
      (y === Math.floor(bp.y) || y === Math.floor(bp.y) + 1)) return false
    const soil = cellNameAt(bot, x, y - 1, z)
    if (!PLANT_SOIL.has(soil)) return false
    const fb = ctx?.farmBuild
    if (fb?.pasture && fb.site) {
      // Keep trunks and low canopy out of the pen and its approach.
      const dx = Math.abs(x - fb.site.x - 4), dz = z - fb.site.z
      if (dx <= 6 && dz >= -2 && dz <= 10 || dx <= 2 && dz >= -6 && dz < 0) return false
      if (dx >= 3 && dx <= 10 && dz >= -10 && dz <= -3 && soil !== 'grass_block') return false
    }
    const spot = { x, y, z }
    try {
      if (inHouseFootprint(ctx && ctx.home, spot)) return false
    } catch (_) { return false }
    try {
      // Every known castle (core-3): the own one plus the read-only peer
      // records bot2 lives beside (ctx.knownCastles) — footprint and yard
      // ring alike, so no courtyard or fence line takes a sapling.
      const castleMod = require('../castle')
      if (castleMod.anyCastle(ctx, (c) => castleMod.inFootprint(c, spot) || castleMod.yardRing(c, spot))) return false
    } catch (_) { return false }
    try {
      if (require('../danger').near(ctx, spot)) return false
    } catch (_) { return false }
    try {
      const soilBlock = bot.blockAt(new Vec3(x, y - 1, z))
      if (protectedReason(bot, soilBlock, ctx)) return false
    } catch (_) { return false }
    return true
  } catch (_) { return false }
}

// Surface scan of one (x,z) column: the first vetted spot top-down, or
// null. Stops at the first non-air, non-leaf cell (core-4): below the
// surface is ground, not spots — a stone cap over a dirt pocket reads as
// a rejected column, never a cave planting. Tried cells are skipped, not
// fatal, so one dead row does not lose the column.
function surfaceSpotAt(bot, ctx, x, z, tried) {
  try {
    const bp = botPos(bot)
    if (!bp) return null
    const y0 = Math.floor(bp.y)
    for (let y = y0 + PLANT_UP; y >= y0 - PLANT_DOWN; y--) {
      if (tried && typeof tried.has === 'function' && tried.has(`${x},${y},${z}`)) continue
      const name = cellNameAt(bot, x, y, z)
      if (name !== 'air' && !isLeafName(name)) break
      if (plantSpotOk(bot, ctx, x, y, z)) return { x, y, z }
    }
  } catch (_) { /* no spot */ }
  return null
}

// Random vetted spot within the disc around the body, or null — or, with
// an anchor (44rl), inside the grove patch around it. Bounded tries;
// tried (walk/place-failed cells) never re-issue. rnd defaults to
// Math.random and is injectable for the unit pins.
function pickPlantSpot(bot, ctx, tried, rnd, anchor) {
  const rand = typeof rnd === 'function' ? rnd : Math.random
  try {
    const bp = botPos(bot)
    if (!bp) return null
    const gx = anchor && typeof anchor.x === 'number' ? anchor.x : bp.x
    const gz = anchor && typeof anchor.z === 'number' ? anchor.z : bp.z
    const rad = anchor ? GROVE_RADIUS : PLANT_RADIUS
    for (let t = 0; t < PLANT_PICK_TRIES; t++) {
      const a = rand() * Math.PI * 2
      const rr = rad * Math.sqrt(rand())
      const x = Math.floor(gx + Math.cos(a) * rr)
      const z = Math.floor(gz + Math.sin(a) * rr)
      // Flooring can move a sample past the grove boundary on the block grid.
      if (anchor && Math.hypot(x - gx, z - gz) > GROVE_RADIUS) continue
      const spot = surfaceSpotAt(bot, ctx, x, z, tried)
      if (spot) return spot
    }
    // Fallback over fixed probe columns around the same centre: what the
    // menu vetted, the tail still reaches — no instant failed:no-leaves
    // on sparse ground when random sampling misses.
    const x0 = Math.floor(gx)
    const z0 = Math.floor(gz)
    for (const [dx, dz] of anchor ? GROVE_PROBE : PLANT_PROBE) {
      const spot = surfaceSpotAt(bot, ctx, x0 + dx, z0 + dz, tried)
      if (spot) return spot
    }
  } catch (_) { /* no spot */ }
  return null
}

// Planting feasibility (core-2): a plantable sapling in the pack and a
// vetted spot on the deterministic probe columns — so banked saplings
// plant even where no leaves stand. Fixed offsets keep the menu stable
// across ticks; the tail still samples the full disc.
function plantFeasible(bot, ctx) {
  try {
    if (!harvest.firstSapling(bot)) return false
    const bp = botPos(bot)
    if (!bp) return false
    const x0 = Math.floor(bp.x)
    const z0 = Math.floor(bp.z)
    for (const [dx, dz] of PLANT_PROBE) {
      if (surfaceSpotAt(bot, ctx, x0 + dx, z0 + dz, null)) return true
    }
  } catch (_) { /* infeasible */ }
  return false
}

// The tail's give-up verdict: a step that planted — or beat leaves —
// keeps done (the work happened); one that did neither keeps the leaf
// verdict it came with, so empty steps read exactly as before.
function plantEndReason(r) {
  if ((r.planted || 0) > 0) return null
  if ((r.leaves || 0) > 0) return null
  return r.streak > 0 ? 'unreachable' : 'no-leaves'
}

// The beat ends (empty scan, leaf cap, wall cap, unreachable strikes)
// with saplings banked: plant them instead of ending the step (core-1).
// Returns true when the tail takes over, false when the step should
// finish as before. Stamps the tail's own time budget once.
function enterPlantTail(bot, ctx, r) {
  try {
    if ((r.planted || 0) >= PLANT_MAX || (r.plantFails || 0) >= PLANT_FAIL_MAX) return false
    if (countSaplings(bot) <= 0) return false
  } catch (_) { return false }
  if (!r.plantStartedAt) {
    try {
      r.plantStartedAt = Date.now()
    } catch (_) { /* stamp best-effort */ }
    // One grove per run (44rl): seed the anchor and the replant list once.
    try {
      r.grove = groveAnchor(bot, ctx, r)
    } catch (_) { r.grove = null }
    try {
      r.pendingReplant = deadGroveSpots(bot, ctx, r)
    } catch (_) { r.pendingReplant = [] }
  }
  r.spot = null
  r.phase = 'plant-pick'
  return true
}

// Grove anchor (44rl): the patch this run plants into. The beaten stand
// first (the cluster scan origin — the grove rises where the leaves fell),
// the previous grove's centre when the body is still beside it, else the
// body itself (the no-leaves tail starts where the bot stands: near the
// player or home in work mode). x/z only; the column scan takes the top.
function groveAnchor(bot, ctx, r) {
  const bp = botPos(bot)
  if (!bp) return null
  try {
    const old = ctx && ctx.grove
    if (old && old.center && typeof old.center.x === 'number' && typeof old.center.z === 'number' &&
      Math.hypot(old.center.x - bp.x, old.center.z - bp.z) <= PLANT_RADIUS - GROVE_RADIUS) {
      return { x: Math.floor(old.center.x), z: Math.floor(old.center.z) }
    }
  } catch (_) { /* no usable memory: anchor below */ }
  try {
    const at = r && r.beatCache && r.beatCache.at
    if (at && typeof at.x === 'number' && typeof at.z === 'number' &&
      Math.hypot(at.x - bp.x, at.z - bp.z) <= PLANT_RADIUS - GROVE_RADIUS) {
      return { x: Math.floor(at.x), z: Math.floor(at.z) }
    }
  } catch (_) { /* no cache: anchor at the body */ }
  return { x: Math.floor(bp.x), z: Math.floor(bp.z) }
}

// Dead or missing spots from the remembered grove (44rl): cells that read
// vetted-and-empty now — a grown trunk or a living sapling is not a hole,
// far or refused ground never re-issues. Bounded by the run's planting
// cap, so the replant pass cannot outgrow the tail.
function deadGroveSpots(bot, ctx, r) {
  const out = []
  try {
    const old = ctx && ctx.grove
    if (!old || !Array.isArray(old.spots)) return out
    for (const s of old.spots) {
      if (out.length >= PLANT_MAX) break
      if (!s || typeof s.x !== 'number' || typeof s.y !== 'number' || typeof s.z !== 'number') continue
      try {
        if (r.triedPlant && typeof r.triedPlant.has === 'function' && r.triedPlant.has(`${s.x},${s.y},${s.z}`)) continue
      } catch (_) { /* check best-effort */ }
      try {
        if (plantSpotOk(bot, ctx, s.x, s.y, s.z)) out.push({ x: s.x, y: s.y, z: s.z })
      } catch (_) { /* unreadable cell: not a hole */ }
    }
  } catch (_) { /* memory unreadable: no replants */ }
  return out
}

// Skip without planting: a property of the spot (unreachable, refused),
// not of the trip — the tries ride the fail budget, never the leaf
// strikes, so a bad patch cannot fail reachable ground.
function plantSkip(ctx, r, s) {
  try {
    if (!r.triedPlant) r.triedPlant = new Set()
    if (s && typeof s.x === 'number') r.triedPlant.add(`${s.x},${s.y},${s.z}`)
  } catch (_) { /* skip best-effort */ }
  r.plantFails = (r.plantFails || 0) + 1
  r.spot = null
  r.plantKey = null
  r.phase = 'plant-pick'
}

// Nearest live leaves within radius, honouring a trip skip set. Pure
// scan, no ctx writes — goal.js feasible() shares it. Sorted by 3D
// distance (revmux 01 core-1): a horizontal sort puts an overhead canopy
// leaf first and the walk then towers for it. Placed leaves never leave
// the scan (revmux 02 core-1): the persistent refusal rides
// `useExtraInfo`, so a hedge cannot crowd natural leaves past the count
// cap — findBlocks matchers that ignore it keep the per-candidate guard.
function leavesNear(bot, radius, skip) {
  let notPlaced = null
  try {
    notPlaced = (b) => {
      if (!b || typeof b.name !== 'string' || !isLeafName(b.name)) return false
      const props = typeof b.getProperties === 'function' && b.getProperties()
      return props?.persistent !== true && (!b.position || !skip?.has(keyOf(b.position)))
    }
  } catch (_) {
    notPlaced = null
  }
  try {
    const ids = leafIds(bot)
    if (ids.length === 0) return []
    if (typeof bot.findBlocks !== 'function') return []
    const opts = { matching: ids, maxDistance: radius, count: 16 }
    if (notPlaced) opts.useExtraInfo = notPlaced
    const found = bot.findBlocks(opts) || []
    const bp = botPos(bot)
    const open = found.filter((p) => !(skip && typeof skip.has === 'function' && skip.has(keyOf(p))))
    open.sort((a, b) => {
      try {
        if (!bp) return 0
        return Math.hypot(a.x - bp.x, a.y - bp.y, a.z - bp.z) -
          Math.hypot(b.x - bp.x, b.y - bp.y, b.z - bp.z)
      } catch (_) {
        return 0
      }
    })
    return open
  } catch (_) {
    return []
  }
}

// Beatable leaves (revmux 02 core-3): feet-level, natural cells the walk
// can reach without towering. Single source for the find pick and the
// feasibility gate, so no-leaves means the same set both places.
function beatablesNear(bot, radius, skip) {
  try {
    const bp = botPos(bot)
    if (!bp) return []
    return leavesNear(bot, radius, skip).filter((p) => Math.abs(p.y - bp.y) <= LOW_DY)
  } catch (_) {
    return []
  }
}

// xgcf cluster scan: one radius-32 rescan per cluster, cache hits per
// leaf. The cache holds the last beatablesNear result with the scan
// origin; a find serves it while the body stays within CLUSTER_STALE of
// that origin. Entries re-verify cheaply (skip set, still a leaf, still
// feet-level) — dug/decayed/struck cells fall out, and an empty or stale
// cache rescans like before. The pick loop below still drops placed
// (persistent) cells trip-scoped, so the hedge guard is untouched.
// Per-beat overhead budget, named: chained beats cost 0 scans + 0 walk
// goals (BEAT_REACH gate in find, PICKUP_CLOSE instant advance); a beat
// pays a scan + a goal only when the cluster runs out or goes stale.
function beatScan(bot, r, bp) {
  try {
    const c = r && r.beatCache
    if (c && Array.isArray(c.cells) && c.cells.length > 0 && c.at &&
      Math.hypot(bp.x - c.at.x, bp.z - c.at.z) <= CLUSTER_STALE) {
      const live = c.cells.filter((p) => {
        if (!p || typeof p.x !== 'number') return false
        if (r.skip && typeof r.skip.has === 'function' && r.skip.has(keyOf(p))) return false
        if (Math.abs(p.y - bp.y) > LOW_DY) return false
        let b = null
        try { b = bot.blockAt && bot.blockAt(asVec3(p)) } catch (_) { return false }
        return !!(b && isLeafName(b.name))
      })
      if (live.length > 0) return live
    }
  } catch (_) { /* cache unreadable: rescan below */ }
  let found = []
  try {
    found = beatablesNear(bot, REFOREST_RADIUS, r && r.skip)
  } catch (_) {
    found = []
  }
  try {
    if (r) r.beatCache = { at: { x: bp.x, y: bp.y, z: bp.z }, cells: found.slice() }
  } catch (_) { /* cache best-effort */ }
  return found
}

// Player-placed leaves (revmux 01 core-2): natural leaves decay
// (persistent=false), placed ones do not — hedges and roofs near home
// must never become idle-beat targets.
function isPersistentLeaf(bot, p) {
  try {
    const b = bot.blockAt && bot.blockAt(asVec3(p))
    const props = b && typeof b.getProperties === 'function' && b.getProperties()
    return !!(props && props.persistent === true)
  } catch (_) {
    return false
  }
}

// Feasibility predicate (bead acceptance pin): day, no active castle
// order (a castle would lose body time — qxql.2), pack room for the
// pickups, and a beatable leaf in reach (the same set the find pick
// takes, so the menu never promises what the step cannot do) — or, with
// no leaves around, banked saplings and a vetted plant spot (the tail
// picks up what the menu promises).
// Unscannable bots read infeasible so the menu never changes for them.
function reforestFeasible(facts, bot, ctx) {
  try {
    if (!facts || facts.time !== 'day') return false
    // zz85: the castle gate yields for the explicitly ordered step only —
    // the arbiter veto (vetoes.castleFirst) already does; without this the
    // pin never starts and stepWhy misreports 'no leaves nearby'.
    try {
      if (require('./explore').castleActive(ctx) && !require('../vetoes').orderOwnsStep(ctx, 'reforest') && !require('../vetoes').woodStarved(ctx)) return false
    } catch (_) {
      return false
    }
    try {
      if (require('./stockpile').packFull(bot, ctx)) return false
    } catch (_) {
      return false
    }
    // Need gate (owner 2026-11-18): reforest serves wood; with the wood
    // stock met it waits, and leaves are beaten only while saplings are short.
    const owned = require('../vetoes').orderOwnsStep(ctx, 'reforest')
    const { needMet } = require('../cheststock')
    if (!owned && needMet(bot, ctx, 'oak_log')) return false
    if (beatablesNear(bot, REFOREST_RADIUS, null).length > 0 && (owned || !needMet(bot, ctx, 'oak_sapling'))) return true
    // Banked saplings plant even where no leaves stand (core-2): the step
    // is picked for the tail when a vetted spot exists.
    try {
      return plantFeasible(bot, ctx)
    } catch (_) {
      return false
    }
  } catch (_) {
    return false
  }
}

function asVec3(p) {
  if (!p || typeof p.floored === 'function') return p
  return new Vec3(p.x, p.y, p.z)
}

function finish(bot, ctx, r, reason) {
  const leaves = (r && r.leaves) || 0
  const planted = (r && r.planted) || 0
  // Leaf work alone counts for idle gathering, never for a planting order.
  if (!planted && (!reason || reason === 'no-leaves') && require('../vetoes').orderOwnsStep(ctx, 'reforest')) {
    reason = r.plantStartedAt ? 'no-plant-site' : 'no-saplings'
  }

  // saplings=+k banks the step's beats even when the tail plants them the
  // same step (body-3): without the add-back a bank-3-plant-3 step would
  // read +0.
  let gain = 0
  try {
    gain = Math.max(0, countSaplings(bot) - ((r && r.saplings0) || 0) + planted)
  } catch (_) {
    gain = 0
  }
  try {
    clearGoal(bot, ctx)
  } catch (_) { /* goal best-effort */ }
  try {
    ctx.reforest = null
  } catch (_) { /* state best-effort */ }
  try {
    console.log(`reforest leaves=${leaves} saplings=+${gain} fail=${reason || '-'} planted=${planted}`)
  } catch (_) { /* log best-effort */ }
  // One grove per run (44rl): bank the landed cells for the next run's
  // growth check and chat where the grove stands — one line, only when
  // something was planted.
  try {
    if (planted > 0) {
      const seen = new Set()
      const merged = []
      const old = ctx && ctx.grove
      const prev = old && Array.isArray(old.spots) ? old.spots : []
      for (const s of prev.concat((r && r.plantedSpots) || [])) {
        if (!s || typeof s.x !== 'number' || typeof s.y !== 'number' || typeof s.z !== 'number') continue
        const k = `${s.x},${s.y},${s.z}`
        if (seen.has(k)) continue
        seen.add(k)
        merged.push({ x: s.x, y: s.y, z: s.z })
      }
      const anchor = (r && r.grove) || (old && old.center) || null
      const cx = anchor && typeof anchor.x === 'number' ? Math.floor(anchor.x) : 0
      const cz = anchor && typeof anchor.z === 'number' ? Math.floor(anchor.z) : 0
      const cy = anchor && typeof anchor.y === 'number' ? Math.floor(anchor.y) : (merged.length > 0 ? merged[0].y : 0)
      ctx.grove = { center: { x: cx, y: cy, z: cz }, spots: merged.slice(-GROVE_SPOTS_MAX), at: Date.now() }
      const kind = String((r && r.plantedKind) || 'oak_sapling').replace(/_sapling$/, '').replace(/_/g, ' ') || 'sapling'
      say(bot, `planted ${planted} ${kind} around ${cx},${cy},${cz}`)
    }
  } catch (_) { /* grove best-effort: the step verdict above still stands */ }
  // An explicit plan already reports its completed iterations on exit.
  if (reason === 'unreachable' && !(ctx.llmOrder?.explicit && ctx.taskPlanStep === 'reforest')) {
    say(bot, `reforest: ${leaves} leaves, ${gain} saplings, ${r.streak} blocked approaches`)
  }
  if (!reason) stepDone(ctx)
  else stepFailed(ctx, reason)
}

function strike(ctx, r, p) {
  try {
    if (!r.skip) r.skip = new Set()
    if (p && typeof p.x === 'number') r.skip.add(keyOf(p))
  } catch (_) { /* skip best-effort */ }
  r.streak = (r.streak || 0) + 1
  r.pos = null
  r.phase = 'find'
}

function strikeWalk(bot, ctx, r) {
  const p = r.pos
  for (const q of r.beatCache?.cells || []) {
    if (Math.hypot(p.x - q.x, p.z - q.z) < BLOCKED_CLUSTER_RADIUS) r.skip.add(keyOf(q))
  }
  strike(ctx, r, p)
  clearGoal(bot, ctx)
  if (r.streak >= UNREACHABLE_STRIKES && !enterPlantTail(bot, ctx, r)) finish(bot, ctx, r, 'unreachable')
}

// Skip without a strike: a property of the cell (placed, denied), not of
// the trip — beating the strike budget for it would fail reachable ground.
function skipNoStrike(ctx, r, p) {
  try {
    if (!r.skip) r.skip = new Set()
    if (p && typeof p.x === 'number') r.skip.add(keyOf(p))
  } catch (_) { /* skip best-effort */ }
  r.pos = null
  r.phase = 'find'
}

function reforest(bot, ctx, target, state) {
  try {
    if (isFinished(ctx?.stepStatus)) return
  } catch (_) { /* status unreadable: run */ }
  if (!ctx.reforest) {
    let saplings0 = 0
    try {
      saplings0 = countSaplings(bot)
    } catch (_) {
      saplings0 = 0
    }
    ctx.reforest = { phase: 'find', pos: null, block: null, skip: new Set(), streak: 0, stalls: 0, lastPos: null, leaves: 0, saplings0, startedAt: Date.now(), pickupTicks: 0, planted: 0, plantFails: 0, triedPlant: new Set(), plantInFlight: false, spot: null, plantKey: null, plantStalls: 0, plantLast: null, plantStartedAt: null }
  }
  const r = ctx.reforest
  const bp = botPos(bot)
  if (!bp) return
  // Caps: a beaten-leaf count or a wall-time bound ends the beat — never
  // an infinite beat loop — while the plant tail runs on its own count
  // and time budget (core-1): a dense forest beats its 8 leaves and then
  // plants, instead of finishing with planted=0.
  const planting = r.phase === 'plant-pick' || r.phase === 'plant-walk' || r.phase === 'plant-place'
  try {
    if (planting) {
      // A placement flight still in the air lands first (verifier minor
      // 1): finishing on the deadline tick would print planted one short
      // of what the flight then plants.
      if (r.plantInFlight) return
      if ((r.planted || 0) >= PLANT_MAX || (r.plantFails || 0) >= PLANT_FAIL_MAX ||
        (r.plantStartedAt && Date.now() - r.plantStartedAt >= REFOREST_MAX_MS)) {
        finish(bot, ctx, r, plantEndReason(r))
        return
      }
    } else if (r.leaves >= REFOREST_MAX_LEAVES || Date.now() - r.startedAt >= REFOREST_MAX_MS) {
      if (!enterPlantTail(bot, ctx, r)) {
        finish(bot, ctx, r, r.leaves === 0 && r.streak > 0 ? 'unreachable' : null)
        return
      }
      return
    }
  } catch (_) { /* cap unreadable: run */ }
  const ordinaryWork = ordinaryStorageWork(ctx)
  try {
    if (!ordinaryWork && require('./stockpile').packFull(bot, ctx)) {
      finish(bot, ctx, r, 'pack-full')
      return
    }
  } catch (_) { /* room unreadable: run */ }
  const grounded = !bot.entity || bot.entity.onGround !== false

  if (r.phase === 'find') {
    // Spend stock first on explicit orders. A detour to blocked leaves can
    // restart after each interruption without ever reaching the plant tail.
    if (require('../vetoes').orderOwnsStep(ctx, 'reforest') && enterPlantTail(bot, ctx, r)) return
    // xgcf: the cluster cache serves per leaf; a radius-32 rescan runs
    // only when the cluster is exhausted or stale.
    let found = []
    try {
      found = beatScan(bot, r, bp)
    } catch (_) {
      found = []
    }
    // First beater wins; a useExtraInfo-blind scan can still surface a
    // placed cell, which is skipped trip-scoped, never struck.
    let pick = null
    for (const p of found) {
      if (isPersistentLeaf(bot, p)) {
        skipNoStrike(ctx, r, p)
        continue
      }
      pick = p
      break
    }
    if (!pick) {
      // Nothing beatable (no low natural leaves): the plant tail (lc55)
      // when saplings are banked — never tower, never an endless phase.
      if (!enterPlantTail(bot, ctx, r)) {
        finish(bot, ctx, r, r.streak > 0 ? 'unreachable' : 'no-leaves')
        return
      }
      return
    }
    r.pos = asVec3(pick)
    try {
      const b = bot.blockAt && bot.blockAt(r.pos)
      r.block = b && isLeafName(b.name) ? b : null
    } catch (_) {
      r.block = null
    }
    // xgcf: the pick is already in dig reach (the cluster beat) — skip
    // the walk goal and dig from this stand, like the walk phase does on
    // arrival. Same gates (live leaf, not placed, diggable), no re-path.
    try {
      const live = bot.blockAt && bot.blockAt(r.pos)
      const diggable = live && isLeafName(live.name) && !isPersistentLeaf(bot, r.pos) &&
        typeof bot.canDigBlock === 'function' && bot.canDigBlock(live) &&
        Math.hypot(r.pos.x - bp.x, r.pos.y - bp.y, r.pos.z - bp.z) <= BEAT_REACH
      if (diggable) {
        try { clearGoal(bot, ctx) } catch (_) { /* goal best-effort */ }
        r.phase = 'dig'
        r.block = live
        return
      }
    } catch (_) { /* gate unreadable: walk as today */ }
    r.phase = 'walk'
    r.stalls = 0
    r.lastPos = { x: bp.x, y: bp.y, z: bp.z }
    return
  }

  if (r.phase === 'walk') {
    if (!r.pos) {
      r.phase = 'find'
      return
    }
    const key = `reforest:${Math.floor(r.pos.x)},${Math.floor(r.pos.y)},${Math.floor(r.pos.z)}`
    if (key !== ctx.lastGoalKey) {
      issueGoal(bot, ctx, new goals.GoalNear(r.pos.x, r.pos.y, r.pos.z, WALK_RANGE), key, false)
      try {
        ctx.lastPathStatus = 'none'
      } catch (_) { /* verdict best-effort */ }
      r.stalls = 0
      r.lastPos = { x: bp.x, y: bp.y, z: bp.z }
      return
    }
    let verdict = null
    try {
      verdict = ctx.lastPathStatus
    } catch (_) {
      verdict = null
    }
    if (verdict === 'noPath') {
      try {
        ctx.lastPathStatus = 'none'
      } catch (_) { /* verdict best-effort */ }
      strikeWalk(bot, ctx, r)
      return
    }
    let progressed = false
    try {
      progressed = bring.progressed(bp, r.lastPos, grounded)
    } catch (_) {
      progressed = false
    }
    if (progressed) {
      r.stalls = 0
      r.lastPos = { x: bp.x, y: bp.y, z: bp.z }
    } else if (++r.stalls >= WALK_STALL_TICKS) {
      strikeWalk(bot, ctx, r)
      return
    }
    let block = null
    try {
      block = bot.blockAt && bot.blockAt(r.pos)
    } catch (_) {
      block = null
    }
    if (!block || !isLeafName(block.name)) {
      // Chopped by decay or a stale read-back: rescan, no strike.
      r.pos = null
      r.phase = 'find'
      return
    }
    if (isPersistentLeaf(bot, r.pos)) {
      // Placed after the scan (or a hedge the scan could not tell): skip
      // trip-scoped, never struck.
      skipNoStrike(ctx, r, r.pos)
      return
    }
    let diggable = true
    try {
      diggable = typeof bot.canDigBlock === 'function' ? bot.canDigBlock(block) : true
    } catch (_) {
      diggable = false
    }
    // In reach already: stop the walk and dig (revmux 01 core-1) — waiting
    // for the executor to settle first would pillar under a canopy leaf.
    if (diggable) {
      try {
        clearGoal(bot, ctx)
      } catch (_) { /* goal best-effort */ }
      r.phase = 'dig'
      r.block = block
    }
    return
  }

  if (r.phase === 'dig') {
    // Exactly one dig at a time: while it is in flight, wait (gather's
    // rule — digging every tick breaks the executor and the count).
    if (ctx.digInFlight) return
    if (typeof bot.dig !== 'function') {
      strike(ctx, r, r.pos)
      if (r.streak >= UNREACHABLE_STRIKES && !enterPlantTail(bot, ctx, r)) finish(bot, ctx, r, 'unreachable')
      return
    }
    let block = r.block
    try {
      const live = bot.blockAt && r.pos && bot.blockAt(r.pos)
      if (live && isLeafName(live.name)) block = live
    } catch (_) { /* re-read best-effort */ }
    if (!block || !isLeafName(block.name)) {
      r.pos = null
      r.phase = 'find'
      return
    }
    let deny = null
    try {
      deny = denyReason(bot, block, ctx)
    } catch (_) {
      deny = null
    }
    if (deny) {
      // A denied leaf (e.g. protected ground) is skipped trip-scoped,
      // like gather's trap denials — no strike for a property of the cell.
      strike(ctx, r, r.pos)
      r.streak = Math.max(0, (r.streak || 1) - 1)
      return
    }
    // The target leaf can drop items of several types. Keep an unreserved
    // slot for the drops, even if a different sapling stack has room.
    if (ordinaryWork && (capacitySlots(bot) === 0 || slotReserved(bot, ctx))) {
      finish(bot, ctx, r, 'pack-full')
      return
    }
    ctx.digInFlight = true
    const run = async () => {
      try {
        await bot.dig(block)
      } catch (_) { /* gone or interrupted: count anyway */ }
      ctx.digInFlight = false
      try {
        r.leaves = (r.leaves || 0) + 1
        r.pickupTicks = 0
        r.phase = 'pickup'
      } catch (_) { /* state best-effort */ }
    }
    void run()
    return
  }

  if (r.phase === 'pickup') {
    // The dug cell's drops fall to the ground and vacuum in by proximity —
    // walk onto the dug column (XZ only, never the empty canopy cell
    // above), then take the next leaf. The inventory count at finish is
    // the truth. The give-up tick bound keeps a scattered drop from
    // holding the step, like forage's replan.
    const key = `reforest-pickup:${Math.floor(r.pos.x)},${Math.floor(r.pos.y)},${Math.floor(r.pos.z)}`
    if (key !== ctx.lastGoalKey) {
      // xgcf: already standing on the dug column (chained in-reach beat)
      // — the drops vacuum by proximity, no pickup walk and no settle.
      try {
        const dx = bp.x - (Math.floor(r.pos.x) + 0.5)
        const dz = bp.z - (Math.floor(r.pos.z) + 0.5)
        if (Math.hypot(dx, dz) <= PICKUP_CLOSE) {
          r.pos = null
          r.phase = 'find'
          return
        }
      } catch (_) { /* measure best-effort: walk as today */ }
      issueGoal(bot, ctx, new goals.GoalNearXZ(r.pos.x, r.pos.z, PICKUP_RANGE), key, false)
      r.pickupTicks = 0
      return
    }
    r.pickupTicks = (r.pickupTicks || 0) + 1
    let d = null
    try {
      d = Math.hypot(bp.x - (Math.floor(r.pos.x) + 0.5), bp.z - (Math.floor(r.pos.z) + 0.5))
    } catch (_) {
      d = null
    }
    if ((d !== null && d <= PICKUP_CLOSE) || r.pickupTicks >= PICKUP_TICKS) {
      r.pos = null
      r.phase = 'find'
    }
    return
  }

  if (r.phase === 'plant-pick') {
    // One vetted spot in the grove, or the tail ends with what it planted.
    // Dead grove spots replant first (44rl), then fresh patch ground.
    if ((r.planted || 0) >= PLANT_MAX || (r.plantFails || 0) >= PLANT_FAIL_MAX) {
      finish(bot, ctx, r, plantEndReason(r))
      return
    }
    if (!harvest.firstSapling(bot)) {
      finish(bot, ctx, r, plantEndReason(r))
      return
    }
    let spot = null
    try {
      if (r.pendingReplant && r.pendingReplant.length > 0) spot = r.pendingReplant.shift()
    } catch (_) { spot = null }
    if (!spot) spot = pickPlantSpot(bot, ctx, r.triedPlant, undefined, r.grove)
    if (!spot) {
      finish(bot, ctx, r, plantEndReason(r))
      return
    }
    r.spot = spot
    r.phase = 'plant-walk'
    r.plantStalls = 0
    r.plantLast = { x: bp.x, y: bp.y, z: bp.z }
    return
  }

  if (r.phase === 'plant-walk') {
    if (!r.spot) {
      r.phase = 'plant-pick'
      return
    }
    if (!harvest.firstSapling(bot)) {
      finish(bot, ctx, r, plantEndReason(r))
      return
    }
    const s = r.spot
    const key = `reforest-plant:${Math.floor(s.x)},${Math.floor(s.y)},${Math.floor(s.z)}`
    if (key !== ctx.lastGoalKey) {
      issueGoal(bot, ctx, new goals.GoalNear(s.x, s.y, s.z, WALK_RANGE), key, false)
      try {
        ctx.lastPathStatus = 'none'
      } catch (_) { /* verdict best-effort */ }
      r.plantStalls = 0
      r.plantLast = { x: bp.x, y: bp.y, z: bp.z }
      return
    }
    let verdict = null
    try {
      verdict = ctx.lastPathStatus
    } catch (_) {
      verdict = null
    }
    if (verdict === 'noPath') {
      try {
        ctx.lastPathStatus = 'none'
      } catch (_) { /* verdict best-effort */ }
      plantSkip(ctx, r, s)
      return
    }
    let progressed = false
    try {
      progressed = bring.progressed(bp, r.plantLast, grounded)
    } catch (_) {
      progressed = false
    }
    if (progressed) {
      r.plantStalls = 0
      r.plantLast = { x: bp.x, y: bp.y, z: bp.z }
    } else if (++r.plantStalls >= WALK_STALL_TICKS) {
      plantSkip(ctx, r, s)
      return
    }
    // Arrival stops the walk while the soil is in place reach (the leaf
    // walk's canDigBlock gate): the goal stays issued under the place, so
    // the flight below can pin body ownership on its key.
    let pd = null
    try {
      pd = Math.hypot(bp.x - (s.x + 0.5), bp.y - (s.y + 0.5), bp.z - (s.z + 0.5))
    } catch (_) {
      pd = null
    }
    if (pd !== null && pd <= PLANT_REACH) {
      r.phase = 'plant-place'
      r.plantKey = key
    }
    return
  }

  if (r.phase === 'plant-place') {
    // Exactly one placement in flight at a time, like the leaf dig — and
    // one placement GLOBALLY (the shared seam every placer honours).
    if (r.plantInFlight) return
    if (ctx && ctx.placeInFlight) return
    const s = r.spot
    const key = r.plantKey
    if (!s || !key || (ctx && ctx.lastGoalKey) !== key) {
      // Body changed hands after arrival (fight took it): drop the spot,
      // never a fighter's sword for a sapling.
      plantSkip(ctx, r, s)
      return
    }
    const sapling = harvest.firstSapling(bot)
    if (!sapling) {
      finish(bot, ctx, r, plantEndReason(r))
      return
    }
    if (!plantSpotOk(bot, ctx, s.x, s.y, s.z)) {
      plantSkip(ctx, r, s)
      return
    }
    let soilRef = null
    try {
      soilRef = bot.blockAt && bot.blockAt(new Vec3(s.x, s.y - 1, s.z))
    } catch (_) {
      soilRef = null
    }
    if (!soilRef || !soilRef.position) {
      plantSkip(ctx, r, s)
      return
    }
    if (typeof bot.equip !== 'function' || typeof bot.placeBlock !== 'function') {
      plantSkip(ctx, r, s)
      return
    }
    r.plantInFlight = true
    ctx.placeInFlight = true
    const had = r.planted || 0
    const gen = stepGen(ctx)
    const run = async () => {
      try {
        await bot.equip(sapling, 'hand')
        // The world and the body can change hands across the equip await
        // (gather's replant rule): re-pin ownership and the open vetted
        // spot before placing. bot.placeBlock itself rides the shared
        // feetClear wrapper (util.js installPlaceTiming).
        if ((ctx && ctx.lastGoalKey) !== key) return
        if (!plantSpotOk(bot, ctx, s.x, s.y, s.z)) return
        await plantAndFeed(bot, ctx, gen, soilRef, sapling.name, () => bot.placeBlock(soilRef, new Vec3(0, 1, 0)))
        // Honest accounting: the cell must read back as the sapling, or
        // the attempt counts as a refusal, never a planting.
        let landed = null
        try {
          landed = bot.blockAt && bot.blockAt(new Vec3(s.x, s.y, s.z))
        } catch (_) { landed = null }
        if (!landed || landed.name !== sapling.name) return
        r.planted = (r.planted || 0) + 1
        // The grove record (44rl): each landed cell, plus the kind for
        // the one chat line — finish() banks them to ctx.grove.
        try {
          if (!r.plantedSpots) r.plantedSpots = []
          r.plantedSpots.push({ x: s.x, y: s.y, z: s.z })
          if (!r.plantedKind) r.plantedKind = sapling.name
        } catch (_) { /* record best-effort */ }
        try {
          console.log(`reforest plant ${sapling.name} at ${s.x},${s.y},${s.z}`)
        } catch (_) { /* log best-effort */ }
      } catch (_) { /* one attempt: the spot stays bare */ }
      finally {
        // The cell is spent either way (verifier minor 2): a refusal left
        // unbanned would burn the fail budget on one stubborn cell instead
        // of moving to the next probe column.
        try {
          if (!r.triedPlant) r.triedPlant = new Set()
          r.triedPlant.add(`${s.x},${s.y},${s.z}`)
        } catch (_) { /* skip best-effort */ }
        if ((r.planted || 0) === had) r.plantFails = (r.plantFails || 0) + 1
        r.plantInFlight = false
        ctx.placeInFlight = false
        r.spot = null
        r.plantKey = null
        r.phase = 'plant-pick'
      }
    }
    void run()
    return
  }

  // Unknown phase (restored legacy state): rescan.
  r.phase = 'find'
}

module.exports = reforest
module.exports.leafNames = leafNames
module.exports.leafIds = leafIds
module.exports.isLeafName = isLeafName
module.exports.isPersistentLeaf = isPersistentLeaf
module.exports.isSaplingName = harvest.isSaplingName // leaf alias (test-pinned)
module.exports.countSaplings = countSaplings
module.exports.leavesNear = leavesNear
module.exports.beatablesNear = beatablesNear
module.exports.replantStump = replantStump
module.exports.reforestFeasible = reforestFeasible
module.exports.REFOREST_RADIUS = REFOREST_RADIUS
module.exports.REFOREST_MAX_LEAVES = REFOREST_MAX_LEAVES
module.exports.REFOREST_MAX_MS = REFOREST_MAX_MS
module.exports.WALK_STALL_TICKS = WALK_STALL_TICKS
module.exports.PICKUP_TICKS = PICKUP_TICKS
module.exports.BEAT_REACH = BEAT_REACH
module.exports.CLUSTER_STALE = CLUSTER_STALE
module.exports.beatScan = beatScan
module.exports.UNREACHABLE_STRIKES = UNREACHABLE_STRIKES
module.exports.WALK_RANGE = WALK_RANGE
module.exports.PICKUP_RANGE = PICKUP_RANGE
module.exports.LOW_DY = LOW_DY
module.exports.firstSapling = harvest.firstSapling // leaf alias (test-pinned)
module.exports.plantSpotOk = plantSpotOk
module.exports.surfaceSpotAt = surfaceSpotAt
module.exports.pickPlantSpot = pickPlantSpot
module.exports.plantFeasible = plantFeasible
module.exports.PLANT_RADIUS = PLANT_RADIUS
module.exports.GROVE_RADIUS = GROVE_RADIUS
module.exports.GROVE_SPOTS_MAX = GROVE_SPOTS_MAX
module.exports.groveAnchor = groveAnchor
module.exports.deadGroveSpots = deadGroveSpots
module.exports.PLANT_MAX = PLANT_MAX
module.exports.PLANT_PICK_TRIES = PLANT_PICK_TRIES
module.exports.PLANT_FAIL_MAX = PLANT_FAIL_MAX
module.exports.PLANT_REACH = PLANT_REACH
