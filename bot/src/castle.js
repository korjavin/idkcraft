'use strict'

const gothic = require('./castle-gothic')

// castle: versioned blueprint data for the idkcraft-g0z castle
// (slice: bead idkcraft-g0z.1; full castle: bead idkcraft-g0z.11).
//
// Pure data only — no movement, no bot logic. Like BLUEPRINT_V2 in
// behaviours/build.js: a plan is an array of cells {dx,dy,dz,kind} in LAY
// ORDER, origin = SW corner of the site, plus a pure rotation so the
// entrance faces the player who ordered (4 rotations).
//
// Versions (a castle keeps the version it was ordered with —
// state.blueprintVersion, missing -> 1):
//   v1 the slice: ONE corner tower 5x5 (~13 high, crenellated) + inner block
//      staircase/landings + entrance, on an 11x11 site. Frozen.
//   v2 the full castle (owner-approved shape, epic g0z): 17x13 body, four
//      flush corner towers, stone ground floor, Fachwerk upper floor, stepped
//      plank roof, dry moat 2x2 with exit steps, fence, bridge, chest, on a
//      31x27 site. Layout comment above buildFullPlan.
// Torch cells light every floor/landing (lighting is v1, not cosmetics).
//
// v1 layout (rot 0, entrance faces -z / north, x 0..10, z 0..10):
//   tower 5x5 at x3..7, z3..7, walls dy=0..12, crenellations dy=13
//   door at (5,0,3), entrance apron stance at (5,0,1)
//   switchback block stairs inside the 3x3 interior (x4..6, z4..6):
//     F1 west up to landing L1 (dy=3), F2 east to L2 (dy=6),
//     F3 west to L3 (dy=9), F4 east to L4 (dy=12)
//   windows are 1x1 air openings in the outer faces
//
// Kinds (material ROLES): 'stone' (cobblestone), 'planks' (landings, floors,
// infill, roof), 'frame' (any *_log: Fachwerk beams), 'fence', 'door',
// 'chest', 'torch', 'stairs' (v3 only: any *_stairs, one per step cell,
// each carrying a face {dx,dz}), 'air' (keep clear: doorways/windows/
// stairwells — never a target), 'dig' (must end as air: the moat).
// Lay order: every place cell has a solid neighbour placed earlier or
// terrain below (same rule as the build.js header); the reach invariant
// (test/castle-reach.js) holds for every plan prefix.

// What a NEW order gets (g0z.47: v3, stairs for the 60 step cells).
// Castles already ordered keep their stored version (v1 and v2 frozen).
const BLUEPRINT_VERSION = 3
const FULL_VERSION = 3

const SITE_W = 11
const SITE_D = 11

const TOWER = { x0: 3, z0: 3, size: 5, top: 12 } // walls dy 0..12
const CRENELLATION_DY = 13

const DOOR = { dx: 5, dy: 0, dz: 3 }
const ENTRANCE = { dx: 5, dy: 0, dz: 1 } // flood start: apron in front

// The tower in LOCAL coords (0..4, door wall at z=0), shared by the v1
// slice and the four v2 corner towers.
// 1x1 window openings: [x, dy, z] on the faces.
const WINDOWS = [
  [2, 4, 0], [2, 7, 0], [2, 10, 0], // north (above the door)
  [2, 2, 4], [2, 5, 4], [2, 8, 4], [2, 11, 4], // south
  [0, 3, 2], [0, 6, 2], [0, 9, 2], // west
  [4, 3, 2], [4, 6, 2], [4, 9, 2], // east
]

// Block-step flights (stone): [x, dy, z] in lay order per flight.
const FLIGHTS = [
  [[1, 0, 1], [1, 1, 2], [1, 2, 3]], // F1 west, ground -> L1
  [[3, 4, 3], [3, 5, 2], [3, 6, 1]], // F2 east, L1 -> L2
  [[1, 7, 1], [1, 8, 2], [1, 9, 3]], // F3 west, L2 -> L3
  [[3, 10, 3], [3, 11, 2], [3, 12, 1]], // F4 east, L3 -> L4
]
// Ascent direction per flight (tower-local, rot 0): F1/F3 climb +z,
// F2/F4 climb -z. A v3 stairs cell carries its face {dx,dz}.
// Step 1 of each flight faces the direction the player walks in from the
// stairwell's open side (its approach cell, perpendicular to the run), so
// the low half is entered head-on and step 2 is a quarter-turn onto its low
// half: no jump at the bottom of any run (revmux 01 core-2, idkcraft-s575).
// F1 enters from (2,0,1); F2-F4 from the landing slab cell beside step 1.
const FLIGHT_FIRST_FACE = [{ dx: -1, dz: 0 }, { dx: 1, dz: 0 }, { dx: -1, dz: 0 }, { dx: 1, dz: 0 }]
const FLIGHT_FACE = [{ dx: 0, dz: 1 }, { dx: 0, dz: -1 }, { dx: 0, dz: 1 }, { dx: 0, dz: -1 }]
// Landing-edge stairs (v3): L1's cell beside each F1 top step becomes a stair
// too, so the last rise onto the slab is 0.5, not a jump. L2-L4 get none: the
// flight tops out level with the landing (revmux 01 core-3). Key 'x,dy,z'
// tower-local; planks today, not a LANDINGS skip.
const STAIR_EDGES = new Map([
  ['2,3,3', { dx: 1, dz: 0 }], // L1, from F1 top (1,2,3)
])

// Quarter-turn a face vector, same clockwise sense as rotatePlan/turn5.
function rotFace(r, face) {
  const n = ((r % 4) + 4) % 4
  if (!face || n === 0) return face ? { dx: face.dx, dz: face.dz } : face
  const { dx, dz } = face
  const o = n === 1 ? { dx: -dz, dz: dx } : n === 2 ? { dx: -dx, dz: -dz } : { dx: dz, dz: -dx }
  if (o.dx === 0) o.dx = 0 // -0 deep-equals 0 nowhere: normalize
  if (o.dz === 0) o.dz = 0
  return o
}
// Face vector -> Minecraft stairs facing name.
function faceName(face) {
  if (!face) return null
  if (face.dx === 1 && face.dz === 0) return 'east'
  if (face.dx === -1 && face.dz === 0) return 'west'
  if (face.dx === 0 && face.dz === 1) return 'south'
  if (face.dx === 0 && face.dz === -1) return 'north'
  return null
}

// Landing slabs (planks): full 3x3 interior minus the stairwell column
// (headroom for the flight below; the flight's top step fills one hole)
// minus the cell above each flight's first jump origin — the jump needs
// 3 air above its origin feet (pathfinder getMoveJumpUp blockA), so the
// landing above the origin stays open (revmux 01 core-1).
const LANDINGS = [
  { dy: 3, skip: new Set(['1,1', '1,2', '1,3']) }, // L1 + jump ceiling (1,3,1)
  { dy: 6, skip: new Set(['3,1', '3,2', '3,3', '2,3']) }, // L2 + jump ceiling (2,6,3)
  { dy: 9, skip: new Set(['1,1', '1,2', '1,3', '2,1']) }, // L3 + jump ceiling (2,9,1)
  { dy: 12, skip: new Set(['3,1', '3,2', '3,3', '2,3']) }, // L4 + jump ceiling (2,12,3)
]

// Torches at the centre: ground + every landing, each laid right after its
// floor layer (floor dy -> torch dy).
const TORCH_AFTER = new Map([[0, 0], [3, 4], [6, 7], [9, 10], [12, 13]])

function towerRing() {
  const cells = []
  for (let i = 0; i < 5; i++) {
    cells.push([i, 0], [i, 4])
    if (i > 0 && i < 4) cells.push([0, i], [4, i])
  }
  return cells
}

// One tower in local coords, lay order: bottom-up, walls before stairs and
// landings per layer (stair and landing cells lean on the wall ring), each
// torch right after its floor, crenellations last. Returns the place cells
// and the keep-clear markers (doorway/windows) separately.
//   top: last wall layer; door: 'door' (a door block) or 'air' (a doorway);
//   windowAt(x, dy, z): true where a WINDOWS opening stays open.
//   opts.stairs (g0z.47): flight steps and the L1 landing-edge cell are
//   kind 'stairs' with a face; otherwise stone/planks as frozen in v1/v2.
function towerPlan(top, door, windowAt, opts) {
  const plan = []
  const air = []
  const wantStairs = !!(opts && opts.stairs)
  const push = (dx, dy, dz, kind, face) => plan.push(face ? { dx, dy, dz, kind, face: { ...face } } : { dx, dy, dz, kind })
  const hole = (dx, dy, dz) => air.push({ dx, dy, dz, kind: 'air' })
  const windowSet = new Set(WINDOWS.filter(([x, dy, z]) => windowAt(x, dy, z)).map(([x, dy, z]) => x + ',' + dy + ',' + z))
  const flightByDy = new Map() // dy -> [[x,z],...] in flight order
  const flightFaceByDy = new Map() // dy -> face (each dy belongs to one flight)
  FLIGHTS.forEach((flight, fi) => {
    for (const [x, dy, z] of flight) {
      if (!flightByDy.has(dy)) flightByDy.set(dy, [])
      flightByDy.get(dy).push([x, z])
      flightFaceByDy.set(dy, dy === flight[0][1] ? FLIGHT_FIRST_FACE[fi] : FLIGHT_FACE[fi])
    }
  })
  const landingByDy = new Map(LANDINGS.map((l) => [l.dy, l]))

  for (let dy = 0; dy <= top; dy++) {
    // Walls first: stairs and landings lean on the ring.
    for (const [x, z] of towerRing()) {
      if (windowSet.has(x + ',' + dy + ',' + z)) { hole(x, dy, z); continue }
      if (x === 2 && z === 0) { // door column
        if (dy === 0 && door === 'door') push(x, dy, z, 'door')
        else if (dy <= 1) hole(x, dy, z)
        else push(x, dy, z, 'stone')
        continue
      }
      push(x, dy, z, 'stone')
    }
    // Flight steps at this layer.
    for (const [x, z] of flightByDy.get(dy) || []) {
      if (wantStairs) push(x, dy, z, 'stairs', flightFaceByDy.get(dy))
      else push(x, dy, z, 'stone')
    }
    // Landing slab at this layer, east-first row-major: the first cell of
    // each slab leans on the north wall ring, the rest on laid neighbours
    // (west-first strands cells east of the stairwell skips).
    const landing = landingByDy.get(dy)
    if (landing) {
      for (let z = 1; z <= 3; z++) {
        for (let x = 3; x >= 1; x--) {
          if (landing.skip.has(x + ',' + z)) continue
          const edge = wantStairs ? STAIR_EDGES.get(`${x},${dy},${z}`) : null
          if (edge) push(x, dy, z, 'stairs', edge)
          else push(x, dy, z, 'planks')
        }
      }
    }
    // Torch for this floor (its dy may sit above the floor layer).
    if (TORCH_AFTER.has(dy)) push(2, TORCH_AFTER.get(dy), 2, 'torch')
  }

  // Crenellated top: alternating blocks on a perimeter walk (evenly split).
  const walk = []
  for (let x = 0; x < 5; x++) walk.push([x, 0])
  for (let z = 1; z < 4; z++) walk.push([4, z])
  for (let x = 4; x >= 0; x--) walk.push([x, 4])
  for (let z = 3; z > 0; z--) walk.push([0, z])
  walk.forEach(([x, z], i) => {
    if (i % 2 === 0) push(x, top + 1, z, 'stone')
  })
  return { plan, air }
}

// v1: the slice — one tower at TOWER.x0/z0, keep-clear markers at the end.
// Frozen: castles ordered on v1 keep exactly this plan (a test pins it).
function buildPlan() {
  const { plan, air } = towerPlan(TOWER.top, 'door', () => true)
  const at = (c) => ({ dx: c.dx + TOWER.x0, dy: c.dy, dz: c.dz + TOWER.z0, kind: c.kind })
  return plan.map(at).concat(air.map(at))
}

// v2 — the full castle (g0z.11). Layout, rot 0 (gate faces -z / north),
// site x 0..30, z 0..26, ground dy=0 = site.y:
//   fence ring x=0/30, z=0/26 (gap x14..16 at z=0, in line with the bridge)
//   dry moat ring x3..27 z3..23 minus x5..25 z5..21, 2 deep (dy -1, -2);
//     the four outer corners are dug 1 deep only: exit steps
//   bridge deck x14..16 z3..4 (planks at dy -1, the moat dug under it)
//   body 17x13 at x7..23 z7..19; 5x5 towers flush in its corners
//     (x7..11 / x19..23 by z7..11 / z15..19), walls dy0..13, crenellations
//     dy14, the slice tower's stair inside, ground doorway into the body
//   gate: door (15,0,7), entrance apron (15,0,5)
//   ground floor dy0..2, cobblestone: hall (x12..18 z8..13 + the side
//     strips), staircase (west strip x8..11 z12..14), kitchen (x12..14
//     z15..18), storeroom (x16..18 z15..18, castle chest at (18,0,18))
//   floor slab dy3 (planks), Fachwerk sill/plate dy3/dy7 (frame), posts
//     (frame) + infill (planks) dy4..6, three bedrooms (x12..14 / x16..18
//     z15..18, east strip x20..22 z12..14), upper hall
//   attic slab dy7, stepped roof dy8..10 + flat cap dy11 (planks), stone
//     gables x=7/23 dy8..11
// Ordering trick (reach invariant): build.findRef places against the block
// BELOW first, whose top face is only visible from an eye above it. A floor
// at feet F sees top faces up to dy F+1, so the two wall layers above that
// are laid first, hanging off side/upper neighbours (towers, the slab)
// while the layer below them is still air: storey order dy0, 3, 2, 1 then
// 4, 7, 6, 5. The towers go up first, complete — they are the anchors.
const FULL_W = 31
const FULL_D = 27
const FULL_ENTRANCE = { dx: 15, dy: 0, dz: 5 }
const FULL_DOOR = { dx: 15, dy: 0, dz: 7 }
const TOWERS = [[7, 7, 1], [19, 7, 3], [7, 15, 1], [19, 15, 3]] // [x0, z0, rot]: doorway faces the body
const COLLIDES = new Set(['stone', 'planks', 'frame', 'fence', 'chest', 'stairs'])
const NEIGH6 = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]

function k3(x, y, z) { return x + ',' + y + ',' + z }
function inTower(x, z) { return (x <= 11 || x >= 19) && (z <= 11 || z >= 15) } // within the body box
function outerLine(x, z) { return x === 7 || x === 23 || z === 7 || z === 19 }
// Quarter-turn a 5x5 local cell, same sense as rotatePlan.
function turn5(rot, x, z) {
  if (rot === 1) return [4 - z, x]
  if (rot === 2) return [4 - x, 4 - z]
  if (rot === 3) return [z, 4 - x]
  return [x, z]
}

function buildFullPlan(opts) {
  const wantStairs = !!(opts && opts.stairs)
  const plan = []
  const air = []
  const solid = new Set()
  const add = (c) => {
    plan.push(c.face
      ? { dx: c.x, dy: c.y, dz: c.z, kind: c.kind, face: { ...c.face } }
      : { dx: c.x, dy: c.y, dz: c.z, kind: c.kind })
    if (COLLIDES.has(c.kind)) solid.add(k3(c.x, c.y, c.z))
  }
  const hole = (x, y, z) => air.push({ dx: x, dy: y, dz: z, kind: 'air' })
  // Lay a group of cells: keep-clear ones become markers; the rest go in
  // the given order, except a cell with no laid neighbour (nor terrain)
  // waits until one appears — a hanging layer spreads out from its anchors.
  const lay = (cells) => {
    const left = []
    for (const c of cells) {
      if (c.kind === 'air') hole(c.x, c.y, c.z)
      else left.push(c)
    }
    while (left.length > 0) {
      const i = left.findIndex((c) => c.y <= 0 || NEIGH6.some(([a, b, d]) => solid.has(k3(c.x + a, c.y + b, c.z + d))))
      if (i < 0) throw new Error(`castle: unsupported cell ${JSON.stringify(left[0])}`)
      add(left.splice(i, 1)[0])
    }
  }

  // Towers first, complete: the body's hanging layers lean on them.
  for (const [tx, tz, rot] of TOWERS) {
    const w = (c) => {
      const [x, z] = turn5(rot, c.dx, c.dz)
      const o = { x: tx + x, y: c.dy, z: tz + z, kind: c.kind }
      if (c.face) o.face = rotFace(rot, c.face)
      return o
    }
    const t = towerPlan(13, 'air', (x, dy, z) => { const p = w({ dx: x, dy, dz: z }); return outerLine(p.x, p.z) }, wantStairs ? { stairs: true } : undefined)
    for (const c of t.plan) add(w(c))
    for (const c of t.air) { const p = w(c); hole(p.x, p.y, p.z) }
  }

  // Outer wall segments between the towers.
  const seg = []
  for (let x = 12; x <= 18; x++) seg.push([x, 7], [x, 19])
  for (let z = 12; z <= 14; z++) seg.push([7, z], [23, z])
  const winLow = new Set(['13,7', '17,7', '13,19', '17,19', '7,13', '23,13']) // dy1
  const winHigh = new Set(['13,7', '14,7', '16,7', '17,7', '13,19', '14,19', '16,19', '17,19', '7,13', '23,13']) // dy5
  const post = (x, z) => (z === 7 || z === 19) ? (x === 12 || x === 15 || x === 18) : (z === 12 || z === 14)
  const wallKind = (x, y, z) => {
    if (x === FULL_DOOR.dx && z === FULL_DOOR.dz && y <= 1) return y === 0 ? 'door' : 'air'
    if (y === 1 && winLow.has(x + ',' + z)) return 'air'
    if (y === 5 && winHigh.has(x + ',' + z)) return 'air'
    if (y <= 2) return 'stone'
    if (y === 3 || y === 7) return 'frame'
    return post(x, z) ? 'frame' : 'planks'
  }
  const walls = (y) => seg.map(([x, z]) => ({ x, y, z, kind: wallKind(x, y, z) })).filter((c) => c.kind !== 'door')

  // Inner partitions; doorways are 2 high from the storey's floor.
  const partG = []
  for (let x = 12; x <= 18; x++) partG.push([x, 14])
  for (let z = 15; z <= 18; z++) partG.push([15, z])
  const partU = partG.concat([[19, 12], [19, 13], [19, 14]])
  const doorG = new Set(['13,14', '17,14'])
  const doorU = new Set(['13,14', '17,14', '19,13'])
  const parts = (y, base, list, doors, kind) => list.map(([x, z]) => ({ x, y, z, kind: doors.has(x + ',' + z) && y - base <= 1 ? 'air' : kind }))

  // Floors over the body interior (minus the tower squares).
  const interior = []
  for (let z = 8; z <= 18; z++) {
    for (let x = 8; x <= 22; x++) if (!inTower(x, z)) interior.push([x, z])
  }
  const slabStair = wantStairs ? new Map([['11,3,12', { dx: 1, dz: 0 }], ['18,7,11', { dx: 0, dz: 1 }]]) : null
  const slab = (y, well) => interior.map(([x, z]) => {
    if (well.has(x + ',' + z)) return { x, y, z, kind: 'air' }
    const edge = slabStair ? slabStair.get(`${x},${y},${z}`) : null
    return edge ? { x, y, z, kind: 'stairs', face: { ...edge } } : { x, y, z, kind: 'planks' }
  })
  const wellG = new Set(['8,12', '9,12', '10,12']) // over the ground stair
  const wellU = new Set(['18,8', '18,9', '18,10']) // over the attic stair
  const stairG = [{ x: 8, y: 0, z: 12 }, { x: 9, y: 1, z: 12 }, { x: 10, y: 2, z: 12 }] // leans on the NW tower
  const stairU = [{ x: 18, y: 4, z: 8 }, { x: 18, y: 5, z: 9 }, { x: 18, y: 6, z: 10 }] // leans on the NE tower
  const stairGKind = (i) => wantStairs ? { ...stairG[i], kind: 'stairs', face: i === 0 ? { dx: 0, dz: -1 } : { dx: 1, dz: 0 } } : { ...stairG[i], kind: 'stone' }
  const stairUKind = (i) => wantStairs ? { ...stairU[i], kind: 'stairs', face: i === 0 ? { dx: 1, dz: 0 } : { dx: 0, dz: 1 } } : { ...stairU[i], kind: 'planks' }
  const torches = (y, list) => list.map(([x, z]) => ({ x, y, z, kind: 'torch' }))

  // Ground storey (feet 0): dy0, then 3 and 2 hanging, then 1.
  lay([...walls(0), ...parts(0, 0, partG, doorG, 'stone'), stairGKind(0)])
  lay([...walls(3), ...slab(3, wellG)])
  lay([...walls(2), ...parts(2, 0, partG, doorG, 'stone'), stairGKind(2)])
  lay([...walls(1), ...parts(1, 0, partG, doorG, 'stone'), stairGKind(1)])
  lay(torches(0, [[15, 10], [10, 14], [21, 13], [13, 17], [16, 16]]))
  // Upper storey (feet 4): dy4, then 7 and 6 hanging, then 5.
  lay([...walls(4), ...parts(4, 4, partU, doorU, 'planks'), stairUKind(0)])
  lay([...walls(7), ...slab(7, wellU)])
  lay([...walls(6), ...parts(6, 4, partU, doorU, 'planks'), stairUKind(2)])
  lay([...walls(5), ...parts(5, 4, partU, doorU, 'planks'), stairUKind(1)])
  lay(torches(4, [[15, 10], [9, 14], [13, 17], [17, 17], [21, 13]]))

  // Attic (feet 8): eaves and gable foot, the gable top hanging off the
  // towers, then the roof steps and the flat cap.
  const row = (y, z) => { const out = []; for (let x = 12; x <= 18; x++) out.push({ x, y, z, kind: 'planks' }); return out }
  const gable = (y) => [12, 13, 14].flatMap((z) => [{ x: 7, y, z, kind: 'stone' }, { x: 23, y, z, kind: 'stone' }])
  lay([...row(8, 7), ...row(8, 19), ...gable(8)])
  lay(torches(8, [[15, 13], [10, 13], [20, 13]]))
  lay(gable(11))
  lay(gable(10))
  lay(gable(9))
  lay([...row(9, 8), ...row(9, 18)])
  lay([...row(10, 9), ...row(10, 17)])
  const cap = []
  for (let z = 10; z <= 16; z++) {
    for (let x = 8; x <= 22; x++) if (!inTower(x, z)) cap.push({ x, y: 11, z, kind: 'planks' })
  }
  lay(cap)

  // Outside (g0z.6 order: body, bridge, moat, fence): the bridge deck (it
  // replaces the ground cell: the executor digs the occupant, then places)
  // before any moat dig, so a way across exists before the moat does.
  const deck = (x, z) => x >= 14 && x <= 16 && z >= 3 && z <= 4
  const deckCells = []
  for (let z = 3; z <= 4; z++) for (let x = 14; x <= 16; x++) deckCells.push({ x, y: -1, z, kind: 'planks' })
  lay(deckCells)

  // Last place cells: the castle chest (nothing later leans on it — a
  // click on a chest opens it), then the gate (door deferral, workOrder).
  lay([{ x: 18, y: 0, z: 18, kind: 'chest' }])
  add({ x: FULL_DOOR.dx, y: FULL_DOOR.dy, z: FULL_DOOR.dz, kind: 'door' })
  for (const c of air) plan.push(c)

  // The moat: the top layer, then the bottom, the bridge columns under the
  // laid deck last (dig ground -> place deck -> dig the column below).
  const moat = []
  for (let z = 3; z <= 23; z++) {
    for (let x = 3; x <= 27; x++) if (!(x >= 5 && x <= 25 && z >= 5 && z <= 21)) moat.push([x, z])
  }
  const exitStep = (x, z) => (x === 3 || x === 27) && (z === 3 || z === 23)
  for (const [x, z] of moat) if (!deck(x, z)) plan.push({ dx: x, dy: -1, dz: z, kind: 'dig' })
  for (const [x, z] of moat) if (!exitStep(x, z) && !deck(x, z)) plan.push({ dx: x, dy: -2, dz: z, kind: 'dig' })
  for (const [x, z] of moat) if (deck(x, z)) plan.push({ dx: x, dy: -2, dz: z, kind: 'dig' })

  // Fence ring last, outside the moat, its gap in line with the bridge.
  const fence = []
  for (let x = 0; x < FULL_W; x++) {
    if (x < 14 || x > 16) fence.push({ x, y: 0, z: 0, kind: 'fence' })
    fence.push({ x, y: 0, z: FULL_D - 1, kind: 'fence' })
  }
  for (let z = 1; z < FULL_D - 1; z++) fence.push({ x: 0, y: 0, z, kind: 'fence' }, { x: FULL_W - 1, y: 0, z, kind: 'fence' })
  for (const c of fence) plan.push({ dx: c.x, dy: c.y, dz: c.z, kind: c.kind })
  return plan
}

const PLAN = buildPlan()
const BLUEPRINTS = {
  1: { version: 1, W: SITE_W, D: SITE_D, ENTRANCE, DOOR, PLAN },
  2: { version: 2, W: FULL_W, D: FULL_D, ENTRANCE: FULL_ENTRANCE, DOOR: FULL_DOOR, PLAN: buildFullPlan() },
  3: { version: 3, W: FULL_W, D: FULL_D, ENTRANCE: FULL_ENTRANCE, DOOR: FULL_DOOR, PLAN: buildFullPlan({ stairs: true }) },
}
// The v2 movement bridge enumerates BLUEPRINTS for the global castle break
// list, so loading a lighthouse must not add its palette to that list.
const LIGHTHOUSES = new Map()

// The blueprint of a castle version; unknown/missing -> v1 (every castle
// ordered before g0z.11 is v1). A scaled version (scaledVersion) builds its
// plan on first use.
function blueprintOf(version) {
  if (isLighthouse(version)) {
    const cached = LIGHTHOUSES.get(version)
    if (cached) return cached
    const h = Math.floor(version / SCALE_BASE)
    if (h >= LIGHTHOUSE_MIN && h <= LIGHTHOUSE_MAX) {
      const bp = buildLighthouse(h)
      bp.version = version
      DECOR[version] = bp.DECOR
      LIGHTHOUSES.set(version, bp)
      return bp
    }
  }
  if (version === gothic.VERSION && !BLUEPRINTS[version]) {
    const bp = buildScaledBlueprint(3, true, true)
    bp.version = version
    bp.TOP = 62
    // Finish the last turn from the spiral to the tip. Append so the
    // active crew keeps every published cell index, including the fence.
    bp.PLAN.push(
      { dx: 65, dy: 60, dz: 27, kind: 'stone' },
      { dx: 65, dy: 61, dz: 28, kind: 'stone' },
    )
    DECOR[version] = bp.DECOR
    BLUEPRINTS[version] = bp
  }
  if (!BLUEPRINTS[version] && Number.isInteger(version) && version > SCALE_BASE && [FULL_VERSION, HALL_VERSION].includes(version % SCALE_BASE)) {
    const pct = Math.floor(version / SCALE_BASE)
    if (pct > 0 && pct <= MAX_SCALE_PCT && (version % SCALE_BASE === FULL_VERSION || pct >= 100)) {
      const bp = buildScaledBlueprint(1 + pct / 100, version % SCALE_BASE === HALL_VERSION)
      bp.version = version
      DECOR[version] = bp.DECOR
      BLUEPRINTS[version] = bp
    }
  }
  return BLUEPRINTS[version] || BLUEPRINTS[1]
}

// Castle scale (owner 2026-11-12, `build castle N`): every outer dimension
// grows by N percent (0 < N <= MAX_SCALE_PCT). The scale rides in
// blueprintVersion as pct * SCALE_BASE + layout: an integer like every stored
// version, >= 2 like every full castle, > BLUEPRINT_VERSION so `castle
// upgrade` refuses it. Memory, residence, peer reads, blocked keys and every
// siteDimensions/absPlan caller carry it unchanged. A castle without it
// (every v1/v2/v3 castle) reads scale 1 and its frozen plan.
const SCALE_BASE = 1000
const MAX_SCALE_PCT = 200
// Keep already published v3 plans frozen, including their cell indices.
const HALL_VERSION = 5
function scaledVersion(version, pct) {
  if (version === FULL_VERSION && pct >= 100) return pct * SCALE_BASE + HALL_VERSION
  return pct > 0 ? pct * SCALE_BASE + version : version
}
function hallVersion(version) {
  const pct = Math.floor(version / SCALE_BASE)
  if (version % SCALE_BASE === FULL_VERSION && pct >= 100 && pct <= MAX_SCALE_PCT) return scaledVersion(FULL_VERSION, pct)
}
function remodelVersion(version, style) {
  if (style === 'gothic') return version === 200003 ? gothic.VERSION : undefined
  return hallVersion(version)
}
function isRemodel(from, to) {
  return Number.isInteger(from) && Number.isInteger(to) &&
    (hallVersion(from) === to || remodelVersion(from, 'gothic') === to)
}
function scaleOf(version) {
  return blueprintOf(version).scale || 1
}
// Height of the site volume (crenellations + headroom) every site, yard,
// fetch and litter box reads: 16 unscaled.
const SITE_TOP_BASE = 16
function siteTop(version) {
  const bp = blueprintOf(version)
  if (bp.TOP) return bp.TOP + 2 // spire or beacon plus headroom
  return Math.round(SITE_TOP_BASE * scaleOf(version))
}
// The XZ rings around the box (night band, apron) grow with the castle too.
function nightR(version) {
  return Math.round(NIGHT_BAND * scaleOf(version))
}
function apronR(version) {
  return Math.round(CASTLE_APRON * scaleOf(version))
}

// The v3 castle laid out for scale f: every main measure scales and rounds
// to whole blocks: site, moat ring and depth, body, towers, windows, roof,
// body height (cap at round(12f) - 1) and tower height (round(15f)).
// Playable parts stay one block: walls and floors 1 thick, doors 1x2. A
// storey is 3 or 2 clear + its slab (what a builder on the floor reaches:
// the v2 lay pattern F, slab, then down), so height grows by storey count;
// every flight rises 1 per step with 2 free blocks above. Towers climb by a
// spiral on their inner ring (one step per ring cell; the ring is >= 8
// long, so the lap above clears the head) to a top landing under the
// crenellations. The moat has a 1-per-block exit ramp from each outer
// corner. Same lay rule as buildFullPlan (a cell is laid once a solid
// neighbour or the ground is there). Decor: panes, fence row 2, the gate.
function buildScaledBlueprint(f, hall, cathedral = false) {
  const X = (i) => Math.round(i * f)
  const E = (i) => X(i + 1) - 1 // last block of original cell i
  const W = X(FULL_W)
  const D = X(FULL_D)
  const bx0 = X(7), bx1 = E(23), bz0 = X(7), bz1 = E(19)
  // Pitch includes the slab. Only the ground floor can support a
  // six-block rise everywhere: higher floors have stairwells below.
  // Absorb the remainder in the attic without changing the roof height.
  const height = Math.round(12 * f) - 1
  const rise = height - Math.round(3 * f)
  const n = hall ? Math.round((rise - 0.5) / 5) : Math.ceil(rise / 4)
  const m = hall ? 5 * n + Number(rise > 5 * n) : rise
  const K = height - m
  const pitch = Array.from({ length: n }, (_, k) => Math.floor(m / n) + Number(k < m % n))
  const floorAt = [0]
  for (let k = 0; k < n; k++) floorAt.push(floorAt[k] + pitch[k])
  const A = floorAt[n] - 1 // attic slab
  const storey = (y) => { let k = 0; while (k < n - 1 && y >= floorAt[k + 1]) k++; return k }
  const Dm = Math.round(2 * f) // moat depth
  const cap = A + 1 + K // roof cap (body top)
  const TT = Math.round(15 * f) - 2 // tower wall top (crenellations above)
  const S = TT - 1 // tower top landing
  const plan = []
  const air = []
  const windows = []
  const solid = new Set()
  const add = (o) => {
    plan.push(o.face ? { dx: o.x, dy: o.y, dz: o.z, kind: o.kind, face: { ...o.face } } : { dx: o.x, dy: o.y, dz: o.z, kind: o.kind })
    if (COLLIDES.has(o.kind)) solid.add(k3(o.x, o.y, o.z))
  }
  const lay = (cells) => {
    const left = []
    for (const o of cells) {
      if (o.kind === 'air') air.push({ dx: o.x, dy: o.y, dz: o.z, kind: 'air' })
      else left.push(o)
    }
    while (left.length > 0) {
      const i = left.findIndex((o) => o.y <= 0 || NEIGH6.some(([a, b, d]) => solid.has(k3(o.x + a, o.y + b, o.z + d))))
      if (i < 0) throw new Error(`castle x${f}: unsupported cell ${JSON.stringify(left[0])}`)
      add(left.splice(i, 1)[0])
    }
  }
  const outer = (x, z) => x === bx0 || x === bx1 || z === bz0 || z === bz1
  const win = (o) => { windows.push(o); return { ...o, kind: 'air' } }

  // Towers [x0, z0, doorway on the east (+1) or west (-1) wall].
  const towers = [[7, 7, 1], [19, 7, -1], [7, 15, 1], [19, 15, -1]].map(([tx, tz, side]) => {
    const t = { x0: X(tx), x1: E(tx + 4), z0: X(tz), z1: E(tz + 4) }
    t.doorX = side > 0 ? t.x1 : t.x0
    t.doorZ = (t.z0 + t.z1) >> 1
    return t
  })
  const inTowerS = (x, z) => towers.some((t) => x >= t.x0 && x <= t.x1 && z >= t.z0 && z <= t.z1)
  for (const t of towers) {
    const wall = []
    for (let x = t.x0; x <= t.x1; x++) wall.push([x, t.z0], [x, t.z1])
    for (let z = t.z0 + 1; z < t.z1; z++) wall.push([t.x0, z], [t.x1, z])
    // Inner ring, clockwise, starting at the cell inside the doorway (floor).
    const ring = []
    const ix0 = t.x0 + 1, ix1 = t.x1 - 1, iz0 = t.z0 + 1, iz1 = t.z1 - 1
    for (let x = ix0; x < ix1; x++) ring.push([x, iz0])
    for (let z = iz0; z < iz1; z++) ring.push([ix1, z])
    for (let x = ix1; x > ix0; x--) ring.push([x, iz1])
    for (let z = iz1; z > iz0; z--) ring.push([ix0, z])
    const inX = t.doorX === t.x1 ? ix1 : ix0
    const r0 = ring.findIndex(([x, z]) => x === inX && z === t.doorZ)
    const stepAt = (i) => ring[(r0 + 1 + i) % ring.length] // step i at height i
    const lastStep = new Map() // 'x,z' -> the highest step in that column
    for (let i = 0; i < S; i++) lastStep.set(stepAt(i).join(','), i)
    const midX = (t.x0 + t.x1) >> 1, midZ = (t.z0 + t.z1) >> 1
    for (let y = 0; y <= TT; y++) {
      const layer = wall.map(([x, z]) => {
        if (x === t.doorX && z === t.doorZ && y <= 1) return { x, y, z, kind: 'air' }
        const mid = (x === midX && (z === t.z0 || z === t.z1)) || (z === midZ && (x === t.x0 || x === t.x1))
        // A window never takes the wall cell a step of this layer leans on.
        const [sx, sz] = y < S ? stepAt(y) : [NaN, NaN]
        const leans = Math.abs(sx - x) + Math.abs(sz - z) === 1
        if (cathedral && !leans && outer(x, z)) {
          const [a, b] = stepAt(y + 1)
          const nextStep = y + 1 < S && Math.abs(a - x) + Math.abs(b - z) === 1
          if (!nextStep && gothic.towerWindow(z === bz0 || z === bz1 ? x - midX : z - midZ, y)) return win({ x, y, z, kind: 'air' })
        }
        if (!cathedral && mid && !leans && outer(x, z) && y >= 2 && y < TT && (y - 2) % 3 === 0) return win({ x, y, z, kind: 'air' })
        return { x, y, z, kind: 'stone' }
      })
      if (y < S) {
        const [x, z] = stepAt(y)
        const [nx, nz] = stepAt(y + 1)
        layer.push({ x, y, z, kind: 'stairs', face: { dx: nx - x, dz: nz - z } })
      }
      if (y === S) {
        for (let x = ix0; x <= ix1; x++) {
          for (let z = iz0; z <= iz1; z++) {
            const h = lastStep.get(x + ',' + z)
            // The last steps' columns stay open: head and jump room.
            layer.push({ x, y, z, kind: h !== undefined && h >= S - 3 ? 'air' : 'planks' })
          }
        }
      }
      lay(layer)
    }
    const spire = t === towers[1]
    if (!cathedral || !spire) lay([{ x: midX, y: S + 1, z: midZ, kind: 'torch' }])
    lay(wall.filter(([x, z], i) => cathedral ? (x + z) % 2 === 0 : i % 2 === 0).map(([x, z]) => ({ x, y: TT + 1, z, kind: 'stone' })))
    if (cathedral) gothic.crown(lay, midX, midZ, spire)
  }

  // Body outer walls between the towers.
  const seg = []
  for (let x = bx0; x <= bx1; x++) for (const z of [bz0, bz1]) if (!inTowerS(x, z)) seg.push([x, z])
  for (let z = bz0 + 1; z < bz1; z++) for (const x of [bx0, bx1]) if (!inTowerS(x, z)) seg.push([x, z])
  const mx = (v) => v === 23 ? bx1 : X(v)
  const mz = (v) => v === 19 ? bz1 : X(v)
  const mapSet = (list) => new Set(list.map((s) => { const [x, z] = s.split(',').map(Number); return mx(x) + ',' + mz(z) }))
  const winLow = mapSet(['13,7', '17,7', '13,19', '17,19', '7,13', '23,13'])
  const winHigh = mapSet(['13,7', '14,7', '16,7', '17,7', '13,19', '14,19', '16,19', '17,19', '7,13', '23,13'])
  const doorX = X(15)
  const postX = new Set([X(12), X(15), E(18)])
  const postZ = new Set([X(12), E(14)])
  const post = (x, z) => (z === bz0 || z === bz1) ? postX.has(x) : postZ.has(z)
  // Storey k: 0 stone, upper storeys Fachwerk; its top row is the slab
  // (frame beam).
  const wallKind = (x, y, z) => {
    const k = storey(y), r = y - floorAt[k]
    if (x === doorX && z === bz0 && y <= 1) return y === 0 ? 'door' : 'air'
    if (cathedral) return gothic.facade(x, y, z)
    if (r === 1 && (k === 0 ? winLow : winHigh).has(x + ',' + z)) return 'window'
    if (r === pitch[k] - 1) return 'frame'
    if (k === 0) return 'stone'
    return post(x, z) ? 'frame' : 'planks'
  }
  const walls = (y) => seg.map(([x, z]) => {
    const kind = wallKind(x, y, z)
    return kind === 'window' ? win({ x, y, z, kind: 'air' }) : { x, y, z, kind }
  }).filter((o) => o.kind !== 'door').concat(cathedral && y < A ? gothic.pillars(y) : [])

  // Partitions; doorways 2 high from the storey floor.
  const pz = X(14)
  const partG = []
  for (let x = X(12); x <= E(18); x++) partG.push([x, pz])
  for (let z = pz + 1; z < bz1; z++) partG.push([X(15), z])
  const partU = partG.slice()
  for (let z = X(12); z <= E(14); z++) partU.push([X(19), z])
  const doorG = new Set([X(13) + ',' + pz, X(17) + ',' + pz])
  const doorU = new Set([...doorG, X(19) + ',' + X(13)])
  const parts = (y) => {
    const k = storey(y)
    const [list, doors, kind] = k === 0 ? [partG, doorG, 'stone'] : [partU, doorU, 'planks']
    return list.filter(([x, z]) => !cathedral || x === X(19)).map(([x, z]) => ({ x, y, z, kind: doors.has(x + ',' + z) && y - floorAt[k] <= 1 ? 'air' : kind }))
  }

  // Flights, pitch-1 steps per storey, alternating: along +x beside the NW tower
  // (even storeys), along +z beside the NE tower (odd); each leans on the
  // tower wall, the slab above it is its well.
  const flight = (k) => Array.from({ length: pitch[k] - 1 }, (_, i) => (k % 2 === 0
    ? { x: X(8) + i, y: floorAt[k] + i, z: X(12), kind: 'stairs', face: i === 0 ? { dx: 0, dz: -1 } : { dx: 1, dz: 0 } }
    : { x: E(18), y: floorAt[k] + i, z: X(8) + i, kind: 'stairs', face: i === 0 ? { dx: 1, dz: 0 } : { dx: 0, dz: 1 } }))
  // (first step faces its approach, as v3's stairGKind/stairUKind)
  const interior = []
  for (let z = bz0 + 1; z < bz1; z++) for (let x = bx0 + 1; x < bx1; x++) if (!inTowerS(x, z)) interior.push([x, z])
  const slab = (y, well) => interior.filter(([x, z]) => !cathedral || y === A || gothic.gallery(x, y, z)).map(([x, z]) => {
    // Step down to the sill and up to the lintel. The middle walkway
    // doubles as the stone diameter instead of cutting through glass.
    if (cathedral && z < 24 && x >= 40 && x <= 52 && y >= 10 && y <= 20) {
      return { x, y: y + Math.sign(y - 15), z, kind: 'stone' }
    }
    return { x, y, z, kind: well.has(x + ',' + z) ? 'air' : 'planks' }
  })
  const torches = (y, list) => list.map(([x, z]) => ({ x: X(x), y, z: X(z), kind: 'torch' }))

  for (let k = 0; k < n; k++) {
    const F = floorAt[k]
    const top = F + pitch[k] - 1
    const st = flight(k)
    lay([...walls(F), ...parts(F), st[0]])
    // The well: the flight plus its approach cell (the jump onto step 0
    // needs a third free block above the approach on a 2-clear storey).
    const well = new Set(st.map((o) => o.x + ',' + o.z))
    well.add(k % 2 === 0 ? `${X(8)},${X(12) + 1}` : `${E(18) - 1},${X(8)}`)
    if (hall) {
      // Finish the flight before the high ceiling so the crew can
      // grow the slab from its landing, even beyond reach from below.
      lay(st.slice(1))
      const last = st.at(-1)
      const distance = o => Math.abs(o.x - last.x) + Math.abs(o.z - last.z)
      const band = [...walls(top), ...slab(top, well)].sort((a, b) => {
        if (cathedral && top === A) {
          const order = p => gothic.nave(p.x, p.z) ? 1000 + p.z * 100 + p.x : distance(p)
          return order(a) - order(b)
        }
        return distance(a) - distance(b)
      })
      if (cathedral) {
        for (let y = top - 1; y > F; y--) band.push(...walls(y), ...parts(y))
        if (top === 20) band.push({ x: 39, y: 21, z: 22, kind: 'stone' })
        if (top === 10) band.push({ x: 46, y: 10, z: 22, kind: 'stone' })
        const trim = p => p.z === 20 && F > 0
        lay(band.sort((a, b) => Number(trim(b)) - Number(trim(a))))
      } else {
        lay(band)
        for (let y = top - 1; y > F; y--) lay([...walls(y), ...parts(y)])
      }
    } else {
      lay([...walls(top), ...slab(top, well)])
      for (let y = top - 1; y > F; y--) lay([...walls(y), ...parts(y), st[y - F]])
    }
    lay(torches(F, k === 0 ? [[15, 10], [10, 14], [21, 13], [13, 17], [16, 16]] : [[15, 10], [9, 14], [13, 17], [17, 17], [21, 13]]).filter(o => !cathedral || !gothic.nave(o.x, o.z)))
  }

  if (cathedral) gothic.vault(lay)

  // Attic: a stepped roof (rows rising 1 per block inward to a flat cap)
  // and stone gables, laid in 3-high bands from a floor the builder stands
  // on — each band: its floor layer, its top layer (hanging off the
  // towers/gables), the middle — the storey pattern. While the cap is 3+
  // over a band's top, that top carries a loft slab (2 clear above the
  // floor) reached by a 2-step flight, so a tall roof is never out of reach.
  const roofY = (z) => A + 1 + Math.min(z - bz0, bz1 - z, K)
  const roof = []
  for (let z = bz0; z <= bz1; z++) {
    for (let x = bx0 + 1; x < bx1; x++) if (!inTowerS(x, z)) roof.push({ x, y: roofY(z), z, kind: 'planks' })
    if (!inTowerS(bx0, z)) for (let y = A + 1; y <= roofY(z); y++) roof.push({ x: bx0, y, z, kind: 'stone' }, { x: bx1, y, z, kind: 'stone' })
  }
  // Gables first in a layer: their reference is the tower's/gable's z face
  // (seen from inside), never a roof cell's x face (seen only from outside).
  const band = (y) => roof.filter((o) => o.y === y && o.kind === 'stone').concat(roof.filter((o) => o.y === y && o.kind !== 'stone'))
  const atticTorches = () => torches(A + 1, [[15, 13], [10, 13], [20, 13]])
  for (let P = A + 1, j = 0; ; j++) {
    const L = P + 2
    if (L + 3 > cap) {
      lay(band(P))
      if (j === 0) lay(atticTorches())
      for (let y = cap; y > P; y--) lay(band(y))
      break
    }
    const o = ((n + j) % 2) * (hall ? Math.max(3, pitch[n - 1] - 1) : 3) // off the flight below's well
    const fl = [0, 1].map((i) => ({ x: X(8) + o + i, y: P + i, z: X(12), kind: 'stairs', face: i === 0 ? { dx: 0, dz: -1 } : { dx: 1, dz: 0 } }))
    const well = new Set(fl.map((q) => q.x + ',' + q.z))
    well.add(`${X(8) + o},${X(12) + 1}`)
    const loft = interior.filter(([, z]) => roofY(z) >= L + 3).map(([x, z]) => ({ x, y: L, z, kind: well.has(x + ',' + z) ? 'air' : 'planks' }))
    lay([...band(P), fl[0]])
    if (j === 0) lay(atticTorches())
    lay([...band(L), ...loft])
    lay([...band(P + 1), fl[1]])
    P = L + 1
  }

  // Outside: bridge deck, chest, gate, keep-clear markers, moat, fence.
  const deck = (x, z) => x >= X(14) && x <= E(16) && z >= X(3) && z < X(5)
  const deckCells = []
  for (let z = X(3); z < X(5); z++) for (let x = X(14); x <= E(16); x++) deckCells.push({ x, y: -1, z, kind: 'planks' })
  lay(deckCells)
  lay([{ x: E(18), y: 0, z: bz1 - 1, kind: 'chest' }])
  add({ x: doorX, y: 0, z: bz0, kind: 'door' })
  for (const o of air) plan.push(o)
  const moat = []
  for (let z = X(3); z <= E(23); z++) {
    for (let x = X(3); x <= E(27); x++) if (!(x >= X(5) && x <= E(25) && z >= X(5) && z <= E(21))) moat.push([x, z])
  }
  // Exit ramps: from each outer corner along its x edge, depth 1, 2, ...
  const depth = (x, z) => {
    if (!(z === X(3) || z === E(23))) return Dm
    const j = Math.min(x - X(3), E(27) - x)
    return Math.min(Dm, j + 1)
  }
  for (let dy = -1; dy >= -Dm; dy--) {
    for (const [x, z] of moat) if (!deck(x, z) && depth(x, z) >= -dy) plan.push({ dx: x, dy, dz: z, kind: 'dig' })
  }
  for (let dy = -2; dy >= -Dm; dy--) for (const [x, z] of moat) if (deck(x, z)) plan.push({ dx: x, dy, dz: z, kind: 'dig' })
  // Leave two walkable cells between the fence and each moat lip.
  const inset = hall ? X(3) - 3 : 0
  const right = hall ? E(27) + 3 : W - 1
  const back = hall ? E(23) + 3 : D - 1
  const fence = []
  for (let x = inset; x <= right; x++) {
    if (x < X(14) || x > E(16)) fence.push([x, inset])
    fence.push([x, back])
  }
  for (let z = inset + 1; z < back; z++) fence.push([inset, z], [right, z])
  for (const [x, z] of fence) plan.push({ dx: x, dy: 0, dz: z, kind: 'fence' })

  const gap = []
  for (let x = X(14); x <= E(16); x++) if (x !== doorX) gap.push(x)
  // Gothic service gates. Reuse the old fence and top moat indices so
  // saved progress on the existing hall stays aligned. Each three-wide
  // deck spans only the trench, keeping both towpaths and all deeper digs.
  const gates = cathedral ? [
    [doorX, back, 0, -1],
    [inset, X(17) - 1, 1, 0], // level approach beside the hillside
    [right, X(13) + 1, -1, 0],
  ] : []
  const portal = (x, z) => gates.some(([gx, gz]) => gx === x && gz === z)
  if (cathedral) {
    for (const [gx, gz, dx, dz] of gates) {
      for (const c of plan) {
        if (c.kind === 'fence' && c.dx === gx && c.dz === gz) {
          c.kind = 'gate'
          c.face = { dx, dz }
        }
        if (c.kind !== 'dig' || c.dy !== -1) continue
        const along = (c.dx - gx) * dx + (c.dz - gz) * dz
        const across = (c.dx - gx) * dz - (c.dz - gz) * dx
        if (along >= 3 && along < 3 + X(5) - X(3) && Math.abs(across) <= 1) c.kind = 'planks'
      }
    }
    for (const [dx, dz] of gates) plan.push({ dx, dy: 1, dz, kind: 'air' })
    // Ground-level entrances are usable before any decorative work.
    for (const dx of gap) plan.push({ dx, dy: 0, dz: inset, kind: 'fence' })
    plan.push({ dx: doorX, dy: 0, dz: inset, kind: 'gate', face: { dx: 0, dz: 1 } })
  }
  const decor = windows.map((o) => ({ dx: o.x, dy: o.y, dz: o.z, kind: 'pane' }))
    .concat(fence.filter(([x, z]) => !portal(x, z)).map(([x, z]) => ({ dx: x, dy: 1, dz: z, kind: 'fence' })))
    .concat((cathedral ? [1] : [0, 1]).flatMap((dy) => gap.map((x) => ({ dx: x, dy, dz: inset, kind: 'fence' }))))
    .concat(cathedral ? [] : [{ dx: doorX, dy: 0, dz: inset, kind: 'gate', face: { dx: 0, dz: 1 } }])
  // Append so an existing Gothic project retains every old repair index.
  // Three enclosed lofts, the cap, and both pitches need separate lights.
  if (cathedral) {
    for (const y of [26, 29, 32, 36]) {
      for (const x of [40, 52]) for (const z of y === 26 ? [28, 52] : [30, 50]) add({ x, y, z, kind: 'torch' })
      for (const x of y === 26 ? [66] : [28, 46, 64]) add({ x, y, z: 40, kind: 'torch' })
    }
    for (const x of [40, 52]) for (const z of [24, 56]) add({ x, y: roofY(z) + 1, z, kind: 'torch' })
  }
  return {
    scale: f, W, D, ...(hall && { fence: { inset, right, back } }), PLAN: plan, DECOR: decor, LEVELS: { floors: floorAt.slice(0, n), attic: A, cap, towerLanding: S },
    ENTRANCE: { dx: doorX, dy: 0, dz: X(5) }, DOOR: { dx: doorX, dy: 0, dz: bz0 },
  }
}

// Lighthouse (idkcraft-h0lo.67, `build lighthouse [h]`): another structure
// on the castle pipeline — version h * SCALE_BASE + LIGHTHOUSE_KIND, built,
// fetched, protected and relayed to the fleet like any castle. h is the
// height of the beacon lamp over the ground. Layout (rot 0, door north):
// an 11x11 site, a round-ish 7-wide tower (7x7 ring, corners cut) centred
// at (5,5), shell in 4-high white and red stripes, windows every 6
// layers, a stair spiral on the 5x5 inner ring (one step per cell, 16 per
// lap) up to a deck at S = h - 9, a round balcony with a railing and a walk, a
// lantern room (8 posts, 4 doorways, glass panes as decor, torches round a stone core),
// a stone roof and a stepped plank spire topped by the beacon lamp.
const LIGHTHOUSE_KIND = 4
const LIGHTHOUSE_MIN = 24
const LIGHTHOUSE_MAX = 96
const LIGHTHOUSE_DEFAULT = 48
function lighthouseVersion(h) { return h * SCALE_BASE + LIGHTHOUSE_KIND }
function isLighthouse(version) { return Number.isInteger(version) && version > SCALE_BASE && version % SCALE_BASE === LIGHTHOUSE_KIND }
function nounOf(version) { return isLighthouse(version) ? 'lighthouse' : 'castle' }
// h0lo.74: a complete castle steps aside onto ctx.castleShelf
// while a lighthouse is the active project, and comes back when it ends.
// h0lo.74: owner-visible lines of a lighthouse project say lighthouse.
function say(version, line) {
  if (!isLighthouse(version)) return line
  return String(line).replace(/\bcastle\b/g, 'lighthouse').replace(/\bCastle\b/g, 'Lighthouse')
    .replace(/\b(white|red)_stripe\b/g, '$1 stripe')
}
function shelvable(st) { return !!st && !!st.site && st.phase === 'complete' && !isLighthouse(st.blueprintVersion) }
const LIGHTHOUSE_MATERIALS = Object.freeze({
  white_stripe: { preferred: ['quartz_block', 'smooth_quartz', 'white_terracotta', 'white_wool', 'white_concrete', 'diorite', 'polished_diorite', 'calcite'], fallback: 'stone' },
  red_stripe: { preferred: ['red_terracotta', 'red_wool', 'red_concrete', 'mangrove_planks', 'crimson_planks', 'acacia_planks', 'cherry_planks'], fallback: 'planks' },
  lamp: { preferred: ['glowstone', 'sea_lantern', 'lantern'], fallback: 'torch' },
})
function buildLighthouse(h) {
  const C = 5
  const S = h - 9 // deck
  const plan = []
  const air = []
  const decor = []
  const solid = new Set()
  const lay = (cells) => {
    const left = []
    for (const o of cells) {
      if (o.kind === 'air') { air.push({ dx: o.x, dy: o.y, dz: o.z, kind: 'air' }); if (o.pane) decor.push({ dx: o.x, dy: o.y, dz: o.z, kind: 'pane' }) } else left.push(o)
    }
    while (left.length > 0) {
      const i = left.findIndex((o) => o.y <= 0 || NEIGH6.some(([a, b, d]) => solid.has(k3(o.x + a, o.y + b, o.z + d))))
      if (i < 0) throw new Error(`lighthouse ${h}: unsupported cell ${JSON.stringify(left[0])}`)
      const o = left.splice(i, 1)[0]
      plan.push(o.face ? { dx: o.x, dy: o.y, dz: o.z, kind: o.kind, face: { ...o.face } } : { dx: o.x, dy: o.y, dz: o.z, kind: o.kind })
      if (COLLIDES.has(o.kind) || COLLIDES.has(LIGHTHOUSE_MATERIALS[o.kind]?.fallback)) solid.add(k3(o.x, o.y, o.z))
    }
  }
  const ring = (r) => { // Chebyshev ring r, corners cut, clockwise from north-west
    const out = []
    for (let a = -r + 1; a < r; a++) out.push([a, -r])
    for (let b = -r + 1; b < r; b++) out.push([r, b])
    for (let a = r - 1; a > -r; a--) out.push([a, r])
    for (let b = r - 1; b > -r; b--) out.push([-r, b])
    return out
  }
  const shell = ring(3)
  // Balcony floor at the deck: a round ring outside the shell (the cut corners included).
  const balcony = []
  for (let a = -5; a <= 5; a++) for (let b = -5; b <= 5; b++) if (a * a + b * b <= 29 && (Math.max(Math.abs(a), Math.abs(b)) > 3 || (Math.abs(a) === 3 && Math.abs(b) === 3))) balcony.push([a, b])
  const inner = [] // full 5x5 border, clockwise, corners kept (stairs turn there)
  for (let a = -2; a < 2; a++) inner.push([a, -2])
  for (let b = -2; b < 2; b++) inner.push([2, b])
  for (let a = 2; a > -2; a--) inner.push([a, 2])
  for (let b = 2; b > -2; b--) inner.push([-2, b])
  const r0 = inner.findIndex(([a, b]) => a === 0 && b === -2) // inside the door
  const stepAt = (i) => inner[(r0 + 1 + i) % inner.length]
  const lastStep = new Map()
  for (let i = 0; i < S; i++) lastStep.set(stepAt(i).join(','), i)
  const cell = (a, y, b, kind, extra) => ({ x: C + a, y, z: C + b, kind, ...extra })
  for (let y = 0; y <= S; y++) {
    const [sa, sb] = y < S ? stepAt(y) : [NaN, NaN]
    const layer = shell.map(([a, b]) => {
      if (a === 0 && b === -3 && y <= 1) return y === 0 ? null : cell(a, y, b, 'air') // door cell: laid last
      const mid = a === 0 || b === 0
      const leans = Math.abs(sa - a) + Math.abs(sb - b) === 1
      if (mid && !leans && !(a === 0 && b === -3) && y >= 4 && y < S - 1 && (y - 4) % 6 === 0) return cell(a, y, b, 'air', { pane: true })
      return cell(a, y, b, Math.floor(y / 4) % 2 === 0 ? 'white_stripe' : 'red_stripe')
    }).filter(Boolean)
    if (y < S) {
      const [na, nb] = stepAt(y + 1)
      layer.push(cell(sa, y, sb, 'stairs', { face: { dx: na - sa, dz: nb - sb } }))
    }
    if (y === S) {
      for (let a = -2; a <= 2; a++) {
        for (let b = -2; b <= 2; b++) {
          const st = lastStep.get(a + ',' + b)
          layer.push(cell(a, y, b, st !== undefined && st >= S - 3 ? 'air' : 'planks'))
        }
      }
      for (const [a, b] of balcony) layer.push(cell(a, y, b, 'planks'))
    }
    lay(layer)
  }
  lay([cell(0, 0, 0, 'torch')]) // the well floor
  // Railing on the balcony's outer edge (a walk stays inside it), then the
  // lantern room: posts by the cut corners, a doorway out to the balcony on
  // each side, glass elsewhere, a stone core ringed by torches.
  lay(balcony.filter(([a, b]) => a * a + b * b > 20).map(([a, b]) => cell(a, S + 1, b, 'fence')))
  for (let y = S + 1; y <= S + 3; y++) {
    lay(shell.map(([a, b]) => {
      if ((Math.abs(a) === 3 && Math.abs(b) === 2) || (Math.abs(a) === 2 && Math.abs(b) === 3)) return cell(a, y, b, 'stone')
      return cell(a, y, b, 'air', { pane: !((a === 0 || b === 0) && y <= S + 2) })
    }))
  }
  lay([cell(0, S + 1, 0, 'stone'), cell(0, S + 2, 0, 'stone')])
  lay([[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([a, b]) => !(lastStep.get(a + ',' + b) >= S - 3)).map(([a, b]) => cell(a, S + 1, b, 'torch')))
  lay([cell(0, S + 3, 0, 'torch')])
  // Roof: the octagon cap, then the spire stepping in to the beacon.
  const disc = (r) => {
    const out = []
    for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) if (!(r >= 2 && Math.abs(a) === r && Math.abs(b) === r)) out.push([a, b])
    return out
  }
  lay(disc(3).map(([a, b]) => cell(a, S + 4, b, 'stone')))
  lay(disc(2).map(([a, b]) => cell(a, S + 5, b, 'planks')))
  lay(disc(1).map(([a, b]) => cell(a, S + 6, b, 'planks')))
  lay([cell(0, S + 7, 0, 'stone'), cell(0, S + 8, 0, 'stone')])
  lay([cell(0, S + 9, 0, 'lamp')]) // the beacon
  plan.push({ dx: C, dy: 0, dz: C - 3, kind: 'door' })
  for (const o of air) plan.push(o)
  return {
    lighthouse: true, height: h, TOP: S + 9, W: 11, D: 11, PLAN: plan, DECOR: decor,
    ENTRANCE: { dx: C, dy: 0, dz: 0 }, DOOR: { dx: C, dy: 0, dz: C - 3 },
  }
}

// Quarter-turns clockwise (viewed from above): 0 entrance north, 1 east,
// 2 south, 3 west. Pure; odd turns swap the site's width and depth.
function siteDimensions(rot, version) {
  const { W, D } = blueprintOf(version)
  const r = ((rot % 4) + 4) % 4
  return (r === 1 || r === 3) ? { w: D, d: W } : { w: W, d: D }
}

function rotatePlan(plan, rot, version) {
  const { W, D } = blueprintOf(version)
  const r = ((rot % 4) + 4) % 4
  if (r === 0) return plan.map((c) => (c.face ? { ...c, face: { ...c.face } } : { ...c }))
  return plan.map((c) => {
    let dx = c.dx
    let dz = c.dz
    if (r === 1) { dx = D - 1 - c.dz; dz = c.dx }
    else if (r === 2) { dx = W - 1 - c.dx; dz = D - 1 - c.dz }
    else { dx = c.dz; dz = W - 1 - c.dx }
    const o = { dx, dy: c.dy, dz, kind: c.kind }
    if (c.face) o.face = rotFace(r, c.face)
    return o
  })
}

function isPlaceTarget(kind) {
  return kind !== 'dig' && kind !== 'air'
}

// World-block match per kind (idkcraft-g0z.2): the executor's done test
// and the protection guard share it. 'air' accepts the door's upper half
// (the server places it into the doorway hole with the lower half).
const AIR_NAMES = new Set(['air', 'cave_air', 'void_air'])
// The one castle-stone set (vmzq.38): item and placed-block names alike.
// The quarry yields granite/diorite/andesite as often as cobble; the castle
// (wall cells, fetch counts) and the pathfinder scaffold all read this set,
// so quarry yield is laid instead of hoarded into a 36/36 pack.
// vmzq.46: calcite, smooth_basalt, tuff and the deepslate variants join —
// all solid full blocks (box=block, minecraft-data 1.21.1), so quarry and
// chest yield in them lays instead of starving the fetch (prod run7 died
// holding calcite 12 + smooth_basalt 11 uncounted).
const STONE_ITEMS = Object.freeze(['cobblestone', 'stone', 'granite', 'diorite', 'andesite',
  'polished_granite', 'polished_diorite', 'polished_andesite', 'cobbled_deepslate',
  'calcite', 'smooth_basalt', 'tuff', 'deepslate', 'polished_deepslate',
  'deepslate_bricks', 'deepslate_tiles', 'cracked_deepslate_bricks',
  'cracked_deepslate_tiles', 'chiseled_deepslate'])
// Dressed stone and cobble can be part of a player's build.
const QUARRY_ROCK = Object.freeze(STONE_ITEMS.filter(n => n !== 'cobblestone' &&
  !/^(polished_|cobbled_|cracked_|chiseled_)|_(bricks|tiles)$/.test(n)))
const STONE_SET = new Set(STONE_ITEMS)
function isStone(name) {
  return STONE_SET.has(name)
}
function matches(kind, name) {
  if (typeof name !== 'string') return false
  const tower = LIGHTHOUSE_MATERIALS[kind]
  if (tower?.preferred) return tower.preferred.includes(name) || matches(tower.fallback, name)
  if (kind === 'stone') return isStone(name)
  if (kind === 'planks') return name.endsWith('_planks')
  if (kind === 'frame') return name.endsWith('_log')
  if (kind === 'door') return name.endsWith('_door')
  if (kind === 'torch') return name === 'torch' || name === 'wall_torch'
  if (kind === 'fence') return name.endsWith('_fence')
  if (kind === 'chest') return name === 'chest'
  if (kind === 'pane') return name === 'glass_pane' || name.endsWith('_stained_glass_pane')
  if (kind === 'banner') return name.endsWith('_banner') // item, standing and wall block (g0z.32)
  if (kind === 'bookshelf') return name === 'bookshelf' // attic decor (g0z.49): never the chiseled variant
  if (kind === 'enchanting_table') return name === 'enchanting_table' // attic decor (g0z.49)
  if (kind === 'blast_furnace') return name === 'blast_furnace' // kitchen decor (g0z.50)
  if (kind === 'stairs') return name.endsWith('_stairs') // v3 steps (g0z.47)
  if (kind === 'gate') return name.endsWith('_fence_gate') // fence-ring gate decor (g0z.46)
  if (kind === 'air') return AIR_NAMES.has(name) || name.endsWith('_door')
  // qxql.28 (owner 2026-11-09): water or lava in a moat cell is a done moat;
  // the bot never changes the liquid (prod had 175/326 cells wet).
  if (kind === 'dig') return AIR_NAMES.has(name) || name === 'water' || name === 'lava'
  return false
}

// Protection can check the live project and a finished peer for every
// candidate. Keep a few layouts so alternating between sites reuses them.
const SITE_LAYOUT_CACHE_LIMIT = 4
function rememberLayout(cache, layout) {
  if (cache.size === SITE_LAYOUT_CACHE_LIMIT) cache.delete(cache.keys().next().value)
  cache.set(layout.key, layout)
  return layout
}

// Absolute plan for a site+rot+version, cached by key: cells carry
// {x,y,z,kind,idx} plus a coord -> cell map for the protection guard. Pure.
// Stairs cells (v3) also carry the rotated face {dx,dz}.
const absCache = new Map()
function absPlan(site, rot, version) {
  const bp = blueprintOf(version)
  const key = `${site.x},${site.y},${site.z},${rot | 0},v${bp.version}`
  const cached = absCache.get(key)
  if (cached) return cached
  const cells = rotatePlan(bp.PLAN, rot | 0, bp.version).map((c, idx) => {
    const o = { x: site.x + c.dx, y: site.y + c.dy, z: site.z + c.dz, kind: c.kind, dy: c.dy, idx }
    if (c.face) o.face = { ...c.face }
    return o
  })
  const at = new Map()
  for (const c of cells) at.set(`${c.x},${c.y},${c.z}`, c)
  // A peer can glaze windows while another worker is still in the body phase.
  if (bp.lighthouse) {
    for (const [pos, decor] of decorPlan(site, rot, version).at) {
      const cell = at.get(pos)
      if (decor.kind === 'pane' && cell?.kind === 'air') cell.windowPane = true
    }
  }
  const gates = cells.filter(c => c.kind === 'gate')
  for (const g of gates) {
    const head = at.get(`${g.x},${g.y + 1},${g.z}`)
    if (head?.kind === 'air') head.gateHead = true
  }
  const roofLights = version === gothic.VERSION ? cells.filter(c => c.kind === 'torch' &&
    c.dy > bp.LEVELS.attic && c.dy <= bp.LEVELS.cap + 1) : []
  return rememberLayout(absCache, { key, cells, at, gates, roofLights })
}

function sidewaysGate(face, facing) {
  return !!face && !!facing && ((face.dx !== 0) !== (facing === 'east' || facing === 'west'))
}

function gatesFor(st) {
  const { site, rot, blueprintVersion } = st
  const body = absPlan(site, rot, blueprintVersion).gates
  return body.length ? body : decorPlan(site, rot, blueprintVersion).cells.filter(c => c.kind === 'gate')
}

function nearestGate(st, p) {
  const dist = c => Math.abs(c.x + 0.5 - p.x) + Math.abs(c.z + 0.5 - p.z)
  return gatesFor(st).reduce((best, c) => !best || dist(c) < dist(best) ? c : best, null)
}

// Decor layer (idkcraft-g0z.31): cosmetics laid after phase 'complete',
// never counted in progress, never blocking completion — the PLAN stays
// frozen (a prod castle reads 1722/1722). Rot-0 local cells like PLAN;
// 'pane' fills every v2 window opening: an outer-line keep-clear cell
// except the gate's upper doorway (tower doorways and the stairwells sit
// off the outer line). Off-plan idx DECOR_BASE+ (prep 1000000+, litter
// 2000000+) so the blocked map and strikes reuse their keys.
// 'banner' (g0z.32): two wall banners flanking the gate, in the air cell
// outside the gate wall above the low windows; appended so the pane idx
// stay put. `wall` is the block clicked (its outward face hangs it).
// 'fence' (g0z.45): the second fence row — one fence cell at dy 1 over every
// v2 fence ring cell, closing the 1-high foothold crossing (a mob on an
// adjacent 1-high block steps over a plain fence; a carpet on the post does
// not stop it — the bead's research verdict). Placed on the lower post's top
// face through the usual findRef (below first); appended so the pane and
// banner idx stay put.
// 'enchanting_table' + 'bookshelf' (g0z.49): the attic nook — a table at
// (15,8,12) on the dy7 slab and five shelves (13..17,8,10) along the north
// attic wall, the z11 air row between them (the real level-30 bonus row: a
// shelf counts within the radius-2 ring at the table's level or +1 with air
// between; x12 would be 3 away, x18 is the stair column). The stair well
// (x18 z8..11, dy8..10 jump headroom) stays free. Appended after the fence
// row so every earlier idx stays put.
// 'blast_furnace' (g0z.50): the kitchen blast furnace — one cell at
// (14,0,18), the south-east kitchen corner: off-plan, off the C_FURNACE
// candidates and the kitchen torch (13,0,17), off the door path. `stance`
// is the free floor north of it (14,0,17): the bot stands there and
// looks south-into-kitchen at placement, so the front faces into the
// room. Appended after the attic nook so every earlier idx stays put.
// 'gate' (g0z.46, owner 2026-10-12): the fence-ring gap (dx 14..16, dz 0,
// in line with the bridge) closes — fence posts at dx 14 and 16 (dy 0, then
// the dy 1 second row on them) and one fence gate at (15,0,0). Mobs cannot
// open a gate; the bot's reflex does (doors.js). `face` is the walkway
// axis (+z, into the castle): placed looking along it (placeStairs), so the
// gate swings across z between the posts. Appended last, idx stay put.
const DECOR_BASE = 3000000
// Owner 2026-11-12: the enchanting table left the castle project. Its DECOR
// slot stays so later idx stay put; a laid table is left in the world.
const RETIRED_DECOR = new Set(['enchanting_table'])
const DECOR = {
  2: BLUEPRINTS[2].PLAN
    .filter((c) => c.kind === 'air' && outerLine(c.dx, c.dz) && !(c.dx === FULL_DOOR.dx && c.dz === FULL_DOOR.dz))
    .map((c) => ({ dx: c.dx, dy: c.dy, dz: c.dz, kind: 'pane' }))
    .concat([13, 17].map((dx) => ({ dx, dy: 2, dz: 6, kind: 'banner', wall: { dx, dy: 2, dz: 7 } })))
    .concat(BLUEPRINTS[2].PLAN.filter((c) => c.kind === 'fence')
      .map((c) => ({ dx: c.dx, dy: c.dy + 1, dz: c.dz, kind: 'fence' })))
    .concat([{ dx: 15, dy: 8, dz: 12, kind: 'enchanting_table' }]
      .concat([13, 14, 15, 16, 17].map((dx) => ({ dx, dy: 8, dz: 10, kind: 'bookshelf' }))))
    .concat([{ dx: 14, dy: 0, dz: 18, kind: 'blast_furnace', stance: { dx: 14, dy: 0, dz: 17 } }])
    .concat([0, 1].flatMap((dy) => [14, 16].map((dx) => ({ dx, dy, dz: 0, kind: 'fence' }))))
    .concat([{ dx: 15, dy: 0, dz: 0, kind: 'gate', face: { dx: 0, dz: 1 } }]),
}
// v3 shares v2's decor (same object): the full-castle cosmetics apply to both.
DECOR[3] = DECOR[2]

const decorCache = new Map()
function decorPlan(site, rot, version) {
  const bp = blueprintOf(version)
  const key = `${site.x},${site.y},${site.z},${rot | 0},v${bp.version}`
  const cached = decorCache.get(key)
  if (cached) return cached
  const local = DECOR[bp.version] || []
  const cells = rotatePlan(local, rot | 0, bp.version).map((c, i) => {
    const o = { x: site.x + c.dx, y: site.y + c.dy, z: site.z + c.dz, kind: c.kind, dy: c.dy, idx: DECOR_BASE + i }
    if (c.face) o.face = c.face // g0z.46: the gate's walkway axis, rotated
    if (local[i].wall) {
      const w = rotatePlan([{ ...local[i].wall, kind: 'stone' }], rot | 0, bp.version)[0]
      o.wall = { x: site.x + w.dx, y: site.y + w.dy, z: site.z + w.dz }
    }
    if (local[i].stance) {
      const s = rotatePlan([{ ...local[i].stance, kind: 'stone' }], rot | 0, bp.version)[0]
      o.stance = { x: site.x + s.dx, y: site.y + s.dy, z: site.z + s.dz }
    }
    return o
  }).filter((c) => !RETIRED_DECOR.has(c.kind)) // after idx: every other cell keeps its idx
  const at = new Map()
  for (const c of cells) at.set(`${c.x},${c.y},${c.z}`, c)
  const byIdx = new Map(cells.map((c) => [c.idx, c])) // cells is not dense: a retired slot leaves a gap
  return rememberLayout(decorCache, { key, cells, at, byIdx })
}

// Protection (g0z.2 revision): a laid castle block — a positive cell whose
// world block matches its kind — is never dug by any executor. Planned
// air/dig cells and wrong occupants (grass in a wall cell) stay open.
// A laid decor cell (g0z.31: a pane in a window) is protected the same way.
// Stairs (g0z.47): a stair with the wrong facing/half is NOT protected —
// but only when the caller passes the block state (props {facing, half});
// a name-only call still reads it as laid (gather, resources).
function protects(state, pos, name, props) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number' || !pos) return false
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
    const c = absPlan(site, state.rot, state.blueprintVersion).at.get(k)
    if (!!c && isPlaceTarget(c.kind) && matches(c.kind, name)) {
      if (c.kind === 'gate' && sidewaysGate(c.face, props?.facing)) return false
      if (c.kind === 'stairs' && c.face && props && typeof props.facing === 'string') {
        if (props.facing !== faceName(c.face) || props.half !== 'bottom') return false
      }
      return true
    }
    const d = decorPlan(site, state.rot, state.blueprintVersion).at.get(k)
    return !!d && matches(d.kind, name)
  } catch (_) { return false }
}

// Ground under the site (idkcraft-g0z.14, the house's e5ba rule): a cell in
// the footprint box below site.y that is no plan cell — the walls' support
// and the v2 hall floor. Planned moat digs stay plan cells (diggable); the
// moat banks and floor around them are ground. All the way down, like e5ba.
function groundCell(state, pos) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number' || !pos) return false
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    if (y >= site.y) return false
    const { w, d } = siteDimensions(state.rot | 0, state.blueprintVersion)
    if (x < site.x || x >= site.x + w || z < site.z || z >= site.z + d) return false
    return !absPlan(site, state.rot, state.blueprintVersion).at.has(`${x},${y},${z}`)
  } catch (_) { return false }
}

// Castle footprint (idkcraft-vmzq.40): the site box at and above site.y
// (the entrance apron and door path lie inside it), plus any plan cell
// (moat digs below). What the castle step may clear there: util.protectedReason.
function inFootprint(state, pos) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number' || !pos) return false
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    const { w, d } = siteDimensions(state.rot | 0, state.blueprintVersion)
    if (x < site.x || x >= site.x + w || z < site.z || z >= site.z + d) return false
    return y >= site.y || absPlan(site, state.rot, state.blueprintVersion).at.has(`${x},${y},${z}`)
  } catch (_) { return false }
}

// Yard ring (idkcraft-g0z.44): the site box grown by 1 in x and z,
// site.y <= y <= site.y + YARD_TOP. A 1-high block beside the fence is a
// mob foothold over it (vanilla step 0.6), so A* scaffolding, recover
// pillars and dig-in caps stay out of it; the post-complete sweep bands
// inside it. Every yard rule uses this predicate, nothing else grows the
// box. Pure.
const YARD_TOP = SITE_TOP_BASE // unscaled; siteTop(version) is the live bound
function yardRing(state, pos) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number' || !pos) return false
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    const { w, d } = siteDimensions(state.rot | 0, state.blueprintVersion)
    return x >= site.x - 1 && x <= site.x + w && z >= site.z - 1 && z <= site.z + d &&
      y >= site.y && y <= site.y + siteTop(state.blueprintVersion)
  } catch (_) { return false }
}

// Night band (idkcraft-g0z.57): feet whose XZ distance from the site box is
// under NIGHT_BAND, on the surface layers (site.y - NIGHT_BAND_BELOW up to
// the yard top) — where a night pillar or pit draws creepers onto the fence
// ring. The same metric as the shelter's off-castle walk (home.js
// offCastleSpot, gap 6): its spot is always outside the band. Pure.
const NIGHT_BAND = 6
const NIGHT_BAND_BELOW = 4
function nightBand(state, pos) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number' || !pos || typeof pos.x !== 'number') return false
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    if (y < site.y - NIGHT_BAND_BELOW || y > site.y + siteTop(state.blueprintVersion)) return false
    const { w, d } = siteDimensions(state.rot | 0, state.blueprintVersion)
    const ox = x < site.x ? site.x - x : x >= site.x + w ? x - (site.x + w - 1) : 0
    const oz = z < site.z ? site.z - z : z >= site.z + d ? z - (site.z + d - 1) : 0
    const r = nightR(state.blueprintVersion)
    return ox * ox + oz * oz < r * r
  } catch (_) { return false }
}

// Castle apron (idkcraft-g0z.63): the site box grown by r in x and z,
// site.y - NIGHT_BAND_BELOW <= y <= site.y + YARD_TOP. No A* scaffolding,
// recover pillar or dig-in cap there around ANY known complete castle (prod:
// respawns at the world spawn 16 from IdkBot's box pillared, swarm helpers
// pillared beside V2's castle). The dig ban (yardDigBan) does NOT widen:
// digging terrain 10 from a castle is normal work. ponytail: a v1 bot
// wedged in a pit inside the apron relies on sidestep/dig_step; a pit
// deeper than NIGHT_BAND_BELOW is below the floor and re-enables the
// pillar. Pure.
const CASTLE_APRON = 16
function apronOf(state, pos, r = apronR(state && state.blueprintVersion)) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number' || !pos || typeof pos.x !== 'number') return false
    const x = Math.floor(pos.x), z = Math.floor(pos.z)
    const { w, d } = siteDimensions(state.rot | 0, state.blueprintVersion)
    if (!(x >= site.x - r && x < site.x + w + r && z >= site.z - r && z < site.z + d + r)) return false
    if (typeof pos.y !== 'number') return true // XZ-only query (the shelter walk-off)
    const y = Math.floor(pos.y)
    return y >= site.y - NIGHT_BAND_BELOW && y <= site.y + siteTop(state.blueprintVersion)
  } catch (_) { return false }
}
// Every known castle (ctx.castle live first, then memory.refreshKnownCastles'
// ctx.knownCastles): the first state fn(state, own) takes, else null. Pure.
function anyCastle(ctx, fn) {
  const own = ctx && ctx.castle && ctx.castle.site ? ctx.castle : null
  const list = own ? [own] : []
  // knownCastles holds ctx.castle as it was at the last refresh: once the
  // live state is replaced, that stale copy of the own castle must not
  // read as a peer (g0z.64 rig: the own lay lost its exemption).
  const same = (c) => own && c.site.x === own.site.x && c.site.y === own.site.y && c.site.z === own.site.z
  for (const c of (ctx && Array.isArray(ctx.knownCastles) ? ctx.knownCastles : [])) if (c && c !== own && c.site && !same(c)) list.push(c)
  return list.find((c) => { try { return !!fn(c, c === own) } catch (_) { return false } }) || null
}
// The v1 place guards' one predicate: the complete known castle whose
// apron holds pos, else null. The own castle's castle step (site walks,
// repairs), its house build step (build.js towers to wall/roof cells by
// the castle) and an unfinished own castle (castlefetch/gather around a
// site in progress) keep the yard ring only. ponytail: every other A*
// placement in the apron is vetoed too, flat's at/below-level bridging
// included (flat's own fill places bypass the seam).
function inCastleApron(ctx, pos) {
  return anyCastle(ctx, (c, own) => c.phase === 'complete' && !(own && (ctx.step === 'castle' || ctx.step === 'build')) && apronOf(c, pos))
}

function fenceBounds({ site, rot, blueprintVersion }) {
  const { W, D, fence } = blueprintOf(blueprintVersion)
  const { inset, right, back } = fence || { inset: 0, right: W - 1, back: D - 1 }
  const [a, b] = rotatePlan([{ dx: inset, dz: inset }, { dx: right, dz: back }], rot | 0, blueprintVersion)
  return { x0: site.x + Math.min(a.dx, b.dx), x1: site.x + Math.max(a.dx, b.dx),
    z0: site.z + Math.min(a.dz, b.dz), z1: site.z + Math.max(a.dz, b.dz) }
}

// Fence band (idkcraft-g0z.44): cells within 1 of the fence ring line,
// both sides, dy 0..3 — the post-complete sweep band. Absolute
// {x,y,z} cells, deduped. Pure.
function fenceBandCells(state, secondRow = false) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number') return []
    const { x0, x1, z0, z1 } = fenceBounds(state)
    const seen = new Set()
    const out = []
    const push = (x, y, z) => {
      const k = `${x},${y},${z}`
      if (seen.has(k)) return
      seen.add(k)
      out.push({ x, y, z })
    }
    for (let dy = 0; dy <= 3; dy++) {
      const y = site.y + dy
      if (secondRow) {
        for (let x = x0 - 2; x <= x1 + 2; x++) {
          push(x, y, z0 - 2)
          push(x, y, z1 + 2)
        }
        for (let z = z0 - 1; z <= z1 + 1; z++) {
          push(x0 - 2, y, z)
          push(x1 + 2, y, z)
        }
      }
      for (let x = x0 - 1; x <= x1 + 1; x++) {
        for (const z of [z0 - 1, z0, z0 + 1, z1 - 1, z1, z1 + 1]) push(x, y, z)
      }
      for (let z = z0 - 1; z <= z1 + 1; z++) {
        for (const x of [x0 - 1, x0, x0 + 1, x1 - 1, x1, x1 + 1]) push(x, y, z)
      }
    }
    return out
  } catch (_) { return [] }
}

// Own band cells (idkcraft-g0z.44): the fence-band subset the bot placed
// itself (the ctx.placedByBot key set) that no plan or decor cell covers —
// the rig's yard-litter candidates (read back via rcon). Pure.
function ownBandCells(placed, state, names) {
  try {
    if (!(placed instanceof Set) || !placed.size) return []
    const site = state && state.site
    if (!site || typeof site.x !== 'number') return []
    const at = absPlan(site, state.rot, state.blueprintVersion).at
    const dt = decorPlan(site, state.rot, state.blueprintVersion).at
    const out = []
    for (const c of fenceBandCells(state)) {
      const k = `${c.x},${c.y},${c.z}`
      if (!placed.has(k) || at.has(k)) continue
      // A decor cell hides only the laid decor itself (g0z.53): scaffold
      // left there carries another laid name. No recorded name = trust.
      const dc = dt.get(k)
      const nm = names instanceof Map ? names.get(k) : undefined
      if (dc && (nm === undefined || matches(dc.kind, nm))) continue
      out.push(c)
    }
    return out
  } catch (_) { return [] }
}

// Site box with a one-block margin, foundation layers included: never dig
// the castle's own ground or walls for its stone. Moved verbatim from
// behaviours/castlefetch.js (idkcraft-oqul.11) so equip.js reads it without
// the equip<->castlefetch cycle; castlefetch re-exports it.
const FETCH_SITE_TOP = SITE_TOP_BASE // unscaled; siteTop(version) is the live bound
function onSite(st, p, margin = 1, below = 3) {
  const { w, d } = siteDimensions(st.rot | 0, st.blueprintVersion)
  const dx = Math.floor(p.x) - st.site.x
  const dy = Math.floor(p.y) - st.site.y
  const dz = Math.floor(p.z) - st.site.z
  return dx >= -margin && dx < w + margin && dz >= -margin && dz < d + margin && dy >= -below && dy <= siteTop(st.blueprintVersion)
}

function billOfMaterials(plan) {
  const bom = {}
  for (const c of plan) bom[c.kind] = (bom[c.kind] || 0) + 1
  return bom
}

// h0lo.91/93: a restored complete castle never rescans; its progress is the plan's
// placement cells plus moat digs (the castle.js progress() gauge, no keep-clear air).
function completeProgress(st) {
  if (!st || st.phase !== 'complete' || !st.site) return null
  const n = absPlan(st.site, st.rot, st.blueprintVersion).cells.filter((c) => isPlaceTarget(c.kind) || c.kind === 'dig').length
  return n > 0 ? { done: n, total: n } : null
}

module.exports = {
  completeProgress,
  BLUEPRINT_VERSION,
  FULL_VERSION,
  SITE_W,
  SITE_D,
  TOWER,
  CRENELLATION_DY,
  DOOR,
  ENTRANCE,
  PLAN,
  BLUEPRINTS,
  blueprintOf,
  scaledVersion, hallVersion, remodelVersion, isRemodel,
  scaleOf,
  siteTop,
  nightR,
  apronR,
  MAX_SCALE_PCT,
  LIGHTHOUSE_MIN,
  LIGHTHOUSE_MAX,
  LIGHTHOUSE_DEFAULT,
  lighthouseVersion,
  isLighthouse,
  nounOf,
  shelvable,
  say,
  LIGHTHOUSE_MATERIALS,
  buildPlan,
  buildFullPlan,
  rotatePlan,
  rotFace,
  faceName,
  siteDimensions,
  isPlaceTarget,
  billOfMaterials,
  matches,
  STONE_ITEMS,
  QUARRY_ROCK,
  isStone,
  absPlan, gatesFor, nearestGate, sidewaysGate,
  DECOR,
  DECOR_BASE,
  decorPlan,
  protects,
  groundCell,
  inFootprint,
  yardRing,
  nightBand,
  NIGHT_BAND,
  NIGHT_BAND_BELOW,
  CASTLE_APRON,
  apronOf,
  anyCastle,
  inCastleApron,
  fenceBounds, fenceBandCells,
  ownBandCells,
  onSite,
}
