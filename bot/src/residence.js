'use strict'

// residence: the geometry of where the bot lives (idkcraft-g0z.28, slice 1
// of g0z.9). One descriptor per residence kind, pure (no bot/world reads):
//
//   entrance(home) -> { door, outside, inside, facing }   world cells
//   beds(home)     -> [{ foot, head, stage, facing, sleep }] world cells
//                     (stage: where the place stands; sleep: where the
//                     sleep click stands, within 2 of the head)
//   lights(home)   -> [{ dx, dy?, dz, ... }]  light plan, site-relative
//   chest(home)    -> [{ dx, dy, dz }]        chest candidates, site-relative
//   furnace(home)  -> [{ dx, dy, dz }]        furnace spots, site-relative
//                     ([] = roadside: placed beside the body)
//   table(home)    -> world cell of the workbench
//   interior(home, pos) -> bool               pos on a residence floor
//   box(home)      -> { min, max }            whole building, inclusive
//
// facing: 0 north (-z), 1 east (+x), 2 south (+z), 3 west (-x) — the castle
// rot sense (rot r = entrance faces r). For a bed: foot -> head.
//
// hut/house are EXTRACTED from the call sites (home.js stances, beds.js
// cells, light/stockpile spot plans, the home.interior box): same values.
// The castle descriptor is live since g0z.30 (residence.wanted selects it).

const Vec3 = require('vec3')
const castle = require('./castle')

// --- hut (v1) / house (v2) ---------------------------------------------

// Light spot plans: comments live with the light step (behaviours/light.js).
const LIGHT_SPOTS = [
  { dx: 1, dz: -2 },
  { dx: -2, dz: -2 }, { dx: 4, dz: -2 },
  { dx: -2, dz: 1 }, { dx: 5, dz: -1 },
  { dx: -2, dz: 4 }, { dx: 4, dz: 4 },
  { dx: 1, dz: 5 },
  { dx: 1, dy: 3, dz: 1, stage: { dx: 0, dz: -1 } },
  { dx: 2, dz: 2, stage: { dx: 1, dz: -1 }, interior: true },
]
const LIGHT_SPOTS_V2 = [
  { dx: 3, dz: -2 },
  { dx: -2, dz: -2 }, { dx: 8, dz: -2 },
  { dx: -2, dz: 1 }, { dx: 8, dz: 1 },
  { dx: -2, dz: 4 }, { dx: 8, dz: 4 },
  { dx: 3, dz: 7 },
  { dx: 3, dy: 3, dz: 1, stage: { dx: 3, dz: -1 } },
  { dx: 1, dz: 1, stage: { dx: 3, dz: -1 }, interior: true },
]

// Chest candidate cells: comments live with the stockpile step.
const CHEST_SPOTS = [
  { dx: 5, dy: 0, dz: 1 },
  { dx: 4, dy: 0, dz: 0 },
  { dx: 4, dy: 0, dz: 2 },
  { dx: 5, dy: 0, dz: 0 },
  { dx: 5, dy: 0, dz: 2 },
  { dx: 6, dy: 0, dz: 1 },
]
const CHEST_SPOTS_V2 = [
  { dx: 5, dy: 0, dz: 2 },
  { dx: 1, dy: 0, dz: 2 },
  { dx: 2, dy: 0, dz: 1 },
  { dx: 1, dy: 0, dz: 1 },
  { dx: 4, dy: 0, dz: 1 },
]

// Fixed furnace cells inside the v2 common room (jr2.1): (4,0,1) first,
// then fallbacks clear of the door path and bedroom approaches. Placed from
// outside through the wall (the light.js interior-torch shape, live-verified
// on the rig); a standing furnace at any of them adopts on sight, so a
// restart never duplicates the station (memory drops the claim).
const FURNACE_SPOTS = [
  { dx: 4, dy: 0, dz: 1 },
  { dx: 1, dy: 0, dz: 2 },
  { dx: 2, dy: 0, dz: 1 },
  { dx: 1, dy: 0, dz: 1 },
]

function at(home, dx, dy, dz) {
  const s = home.site
  return new Vec3(s.x + dx, s.y + dy, s.z + dz)
}

// Door in the north wall at x = doorDx; stances one cell out / in.
function hutEntrance(doorDx) {
  return (home) => ({
    door: at(home, doorDx, 0, 0),
    outside: at(home, doorDx, 0, -1),
    inside: at(home, doorDx, 0, 1),
    facing: 0,
  })
}

// The home.interior box (goal.makeHome), floored: the box holds inclusive
// BLOCK coords and the entity carries a float (live jr2.3).
function boxInterior(home, pos) {
  const box = home && home.interior
  if (!pos || !box || !box.min || !box.max) return false
  const fx = Math.floor(pos.x)
  const fy = Math.floor(pos.y)
  const fz = Math.floor(pos.z)
  return fx >= box.min.x && fx <= box.max.x &&
    fy >= box.min.y && fy <= box.max.y &&
    fz >= box.min.z && fz <= box.max.z
}

const HUT = {
  kind: 'hut',
  entrance: hutEntrance(1),
  beds: () => [], // no bedrooms
  lights: () => LIGHT_SPOTS,
  chest: () => CHEST_SPOTS,
  furnace: () => [], // roadside
  table: (home) => at(home, 4, 0, 1), // build BLUEPRINT[0], outside the east wall
  interior: boxInterior,
  box: (home) => ({ min: at(home, 0, 0, 0), max: at(home, 3, 2, 3) }),
}

// House bedrooms (jr2.2): A is the bot's (sleep sets the respawn), B the
// owner's; head +x, placed through the south wall from foot.z + 2.
function houseBed(home, fx) {
  const foot = at(home, fx, 0, 4)
  return { foot, head: at(home, fx + 1, 0, 4), stage: at(home, fx, 0, 6), facing: 1, sleep: at(home, 2, 0, 3) }
}

const HOUSE = {
  kind: 'house',
  entrance: hutEntrance(3),
  beds: (home) => [houseBed(home, 1), houseBed(home, 4)],
  lights: () => LIGHT_SPOTS_V2,
  chest: () => CHEST_SPOTS_V2,
  furnace: () => FURNACE_SPOTS,
  table: (home) => at(home, 5, 0, 1), // BLUEPRINT_V2[0], common room
  interior: boxInterior,
  box: (home) => ({ min: at(home, 0, -1, 0), max: at(home, 6, 2, 5) }), // dy -1: the bedroom floor fill
}

// --- castle (blueprint v2, the full castle) ----------------------------
//
// home carries the castle state shape: { site, rot } (the SW-corner site of
// castle.absPlan). Only the v2 castle has rooms: the v1 slice tower is no
// residence, so the descriptor always reads v2 — g0z.29 must never select
// it for a v1 castle.
const CV = 2
const BP = castle.blueprintOf(CV)
const COLLIDES = new Set(['stone', 'planks', 'frame', 'fence', 'chest', 'stairs'])

// rot-0 local cells (all checked against the plan in residence.test.js:
// no plan cell, no keep-clear cell). Bedrooms are the upper-storey rooms
// behind the partition (x12..14 / x16..18, z15..18, feet dy 4); each bed
// runs south along a wall, staged from the cell beside its foot.
const C_BEDS = [
  { foot: [12, 4, 17], head: [12, 4, 18], stage: [13, 4, 16], sleep: [13, 4, 18] },
  { foot: [18, 4, 17], head: [18, 4, 18], stage: [17, 4, 16], sleep: [17, 4, 18] },
]
const C_TABLE = [16, 0, 18] // ground storeroom, beside the plan chest (18,0,18)
// Kitchen corner (g0z.36): (12,0,18) sits against the SW tower wall x=11
// and the south wall z=19, off the kitchen doorway (13,0,14) and the hall.
const C_FURNACE = [[12, 0, 18], [13, 0, 18], [12, 0, 17]]
const C_INSIDE = [BP.DOOR.dx, 0, BP.DOOR.dz + 1] // first hall cell behind the gate

// Residence floors, rot 0: every body-interior column (towers excluded —
// their stairwells are no living space) with a standable feet cell: free
// 2-high over the terrain (dy 0) or over a plan block (g0z.30: the ground
// stair steps and the upper storey on the dy 3 slab, so a bot climbing to
// its bed never reads outside mid-stair; the stairwell over the ground
// stair has no slab and reads no floor at dy 4). Hall, kitchen,
// storeroom, stairs and bedrooms, listed from the plan, not one box.
function castleFloors() {
  const plan = new Map(BP.PLAN.map((c) => [`${c.dx},${c.dy},${c.dz}`, c.kind]))
  const solid = (x, y, z) => COLLIDES.has(plan.get(`${x},${y},${z}`))
  const out = []
  for (let z = 8; z <= 18; z++) {
    for (let x = 8; x <= 22; x++) {
      if ((x <= 11 || x >= 19) && (z <= 11 || z >= 15)) continue // a corner tower
      for (let y = 0; y <= 6; y++) {
        if (solid(x, y, z) || solid(x, y + 1, z)) continue
        if (y > 0 && !solid(x, y - 1, z)) continue
        out.push({ dx: x, dy: y, dz: z })
      }
    }
  }
  return out
}
const C_FLOORS = castleFloors()

const rot = (home) => (home.rot | 0)
// The home castle's blueprint version; a scaled castle (build castle N) has
// no room plan, so its geometry reads from its own blueprint (door, chest,
// torches, box) and its placed beds are found inside the box (sleep scan).
const verOf = (home) => (home && home.castle && Number.isInteger(home.castle.blueprintVersion) ? home.castle.blueprintVersion : CV)
const scaled = (home) => castle.scaleOf(verOf(home)) !== 1
// rot-0 local [x,y,z] -> site-relative {dx,dy,dz} for the castle's rot.
function local(home, cells) {
  return castle.rotatePlan(cells.map(([dx, dy, dz]) => ({ dx, dy, dz, kind: 'air' })), rot(home), scaled(home) ? verOf(home) : CV)
    .map(({ dx, dy, dz }) => ({ dx, dy, dz }))
}
function world(home, cells) {
  return local(home, cells).map((c) => at(home, c.dx, c.dy, c.dz))
}
// The world direction of a foot -> head pair.
function dirOf(a, b) {
  if (b.z < a.z) return 0
  if (b.x > a.x) return 1
  if (b.z > a.z) return 2
  return 3
}

let floorCache = null
function floorSet(home) {
  const s = home.site
  const key = `${s.x},${s.y},${s.z},${rot(home)}`
  if (floorCache && floorCache.key === key) return floorCache.set
  const set = new Set(world(home, C_FLOORS.map((c) => [c.dx, c.dy, c.dz])).map((p) => `${p.x},${p.y},${p.z}`))
  floorCache = { key, set }
  return set
}

const CASTLE = {
  kind: 'castle',
  entrance: (home) => {
    if (scaled(home)) {
      const b = castle.blueprintOf(verOf(home))
      const [door, outside, inside] = world(home, [[b.DOOR.dx, b.DOOR.dy, b.DOOR.dz], [b.ENTRANCE.dx, b.ENTRANCE.dy, b.ENTRANCE.dz], [b.DOOR.dx, 0, b.DOOR.dz + 1]])
      return { door, outside, inside, facing: rot(home) % 4 }
    }
    const [door, outside, inside] = world(home, [
      [BP.DOOR.dx, BP.DOOR.dy, BP.DOOR.dz],
      [BP.ENTRANCE.dx, BP.ENTRANCE.dy, BP.ENTRANCE.dz],
      C_INSIDE,
    ])
    return { door, outside, inside, facing: rot(home) % 4 }
  },
  beds: (home) => scaled(home) ? [] : C_BEDS.map((b) => {
    const [foot, head, stage, sleep] = world(home, [b.foot, b.head, b.stage, b.sleep])
    return { foot, head, stage, facing: dirOf(foot, head), sleep }
  }),
  lights: (home) => local(home, castle.blueprintOf(scaled(home) ? verOf(home) : CV).PLAN.filter((c) => c.kind === 'torch').map((c) => [c.dx, c.dy, c.dz])),
  chest: (home) => local(home, castle.blueprintOf(scaled(home) ? verOf(home) : CV).PLAN.filter((c) => c.kind === 'chest').map((c) => [c.dx, c.dy, c.dz])),
  furnace: (home) => scaled(home) ? [] : local(home, C_FURNACE),
  table: (home) => scaled(home) ? null : world(home, [C_TABLE])[0],
  // The feet cell, or the one below it (g0z.30 02: a step-down edge on the
  // stair floors the feet over the open stairwell for ~70 ms; a jump too).
  interior: (home, pos) => {
    if (!pos) return false
    const x = Math.floor(pos.x)
    const y = Math.floor(pos.y)
    const z = Math.floor(pos.z)
    if (scaled(home)) { // no room plan: strictly inside the outer box
      const b = CASTLE.box(home)
      return x > b.min.x && x < b.max.x && z > b.min.z && z < b.max.z && y >= b.min.y && y <= b.max.y
    }
    const set = floorSet(home)
    // y + 1: feet inside a v3 stair step (low half stands at dy + 0.5); a
    // floor sits at y + 1 only over a solid cell, so no other column matches.
    return set.has(`${x},${y},${z}`) || set.has(`${x},${y - 1},${z}`) || set.has(`${x},${y + 1},${z}`)
  },
  box: (home) => {
    const cells = castle.absPlan(home.site, rot(home), scaled(home) ? verOf(home) : CV).cells
    const min = { x: Infinity, y: Infinity, z: Infinity }
    const max = { x: -Infinity, y: -Infinity, z: -Infinity }
    for (const c of cells) {
      for (const k of ['x', 'y', 'z']) { min[k] = Math.min(min[k], c[k]); max[k] = Math.max(max[k], c[k]) }
    }
    return { min: new Vec3(min.x, min.y, min.z), max: new Vec3(max.x, max.y, max.z) }
  },
}

// The descriptor of a home: a castle by kind, else by blueprint version —
// v2 the house, anything else (v1, or a home that predates the version
// mark) the hut.
function of(home) {
  if (home && home.kind === 'castle') return CASTLE
  return home && home.v === 2 ? HOUSE : HUT
}

// --- selection (g0z.29) -------------------------------------------------
//
// The active residence is ctx.home; a castle home is
//   { kind: 'castle', site, rot, castle: { site, rot, blueprintVersion }, built, door }
// (site/rot mirror the castle ref so the descriptor reads it like the castle
// state). The last hut home rides as ctx.hutHome (memory restores it from
// the homes history) and comes back when the castle is forgotten.
// On since g0z.30 (gohome/stay/beds/sleep/table read the castle shape);
// tests flip module.exports.RESIDENCE_CASTLE.
const RESIDENCE_CASTLE = true

function castleHome(st) {
  const site = new Vec3(st.site.x, st.site.y, st.site.z)
  const home = {
    kind: 'castle',
    site,
    rot: st.rot | 0,
    castle: { site: { x: site.x, y: site.y, z: site.z }, rot: st.rot | 0, blueprintVersion: st.blueprintVersion },
    interior: null,
    door: null,
    table: null,
    built: true,
    v: 1,
  }
  home.door = CASTLE.entrance(home).door
  return home
}

function sameCastle(home, st) {
  const a = home && home.castle && home.castle.site
  const b = st && st.site
  return !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z && (home.castle.rot | 0) === (st.rot | 0)
}

// A newly recovered site stays read-only until resumed. Selecting it as a home
// would let beds, lighting and storage work bypass the castle work guard.
function pausedAdoption(st) {
  return st?.adopted && st.parked && !st.residence
}

// The home the bot should live in: undefined = no change (idempotent), else
// the home to switch to (null = none). Only a complete v2+ castle is a
// residence, adopted once per castle; a park, an unloaded site or a demolished entrance never
// un-selects it (no flapping) and a new order keeps the old castle until the
// new one completes. Only a forget (no castle at all) or the flag off falls
// back to the hut.
// A scaled castle (build castle N) is a residence too: CASTLE reads its own
// blueprint (prod bot3: a complete 62x54 castle, nights 600 blocks away).
function wanted(ctx) {
  if (!ctx) return undefined
  const h = ctx.home
  const st = ctx.castleShelf || ctx.castle // h0lo.74: a shelved castle stays the residence
  const on = module.exports.RESIDENCE_CASTLE === true
  const isCastle = !!h && h.kind === 'castle'
  if (pausedAdoption(st)) return isCastle && sameCastle(h, st) ? ctx.hutHome || null : undefined
  if (on && st && st.site && st.phase === 'complete' && st.blueprintVersion >= 2 && !castle.isLighthouse(st.blueprintVersion)) {
    // Edge, not level (01-review): adopted once (st.residence, persisted),
    // a later 'build here' stands until a new castle completes.
    return (isCastle && sameCastle(h, st)) || st.residence ? undefined : castleHome(st)
  }
  if (!isCastle || (on && st && st.site)) return undefined
  return ctx.hutHome || null
}

// Night residence (idkcraft-g0z.59, owner 2026-10-14: at night the bot is
// inside the castle or its house). Without a built home — an unbuilt house
// order (a 'build here' after the castle was adopted), or none — a complete
// v2+ castle is where the night steps (gohome/stay/sleep) go: the bot's own,
// else a peer bot's read-only record (ctx.peerCastle, memory.js). Only
// within NIGHT_CASTLE_RANGE of the house site (homeless: of pos); the house
// order resumes by day. The castle home is cached on ctx (bed claims ride
// on it through the night). Pure; ctx.home otherwise.
const NIGHT_CASTLE_RANGE = 96 // retreat.HOME_WALK_RANGE: a walkable night
function nightHome(ctx, pos) {
  try {
    const own = ctx.castleShelf || ctx.castle
    const paused = pausedAdoption(own)
    const h = paused && sameCastle(ctx.home, own) ? ctx.hutHome : ctx.home
    if (h && h.built === true) return h
    const st = !paused && own?.phase === 'complete' ? own : ctx.peerCastle
    if (pausedAdoption(st) || (paused && sameCastle({ castle: own }, st))) return h
    if (!st || !st.site || st.phase !== 'complete' || !(st.blueprintVersion >= 2) || castle.isLighthouse(st.blueprintVersion)) return h // h0lo.67: no residence layout
    const a = h && h.site ? h.site : pos
    if (!a || typeof a.x !== 'number' || Math.hypot(a.x - st.site.x, a.z - st.site.z) > NIGHT_CASTLE_RANGE) return h
    if (!sameCastle(ctx.nightCastle, st)) ctx.nightCastle = castleHome(st)
    return ctx.nightCastle
  } catch (_) {
    return ctx && ctx.home
  }
}

module.exports = { of, HUT, HOUSE, CASTLE, LIGHT_SPOTS, LIGHT_SPOTS_V2, CHEST_SPOTS, CHEST_SPOTS_V2, FURNACE_SPOTS, RESIDENCE_CASTLE, castleHome, pausedAdoption, wanted, nightHome, NIGHT_CASTLE_RANGE }
