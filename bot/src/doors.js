'use strict'

// Doors (idkcraft-6xno): never break them, open them on the path, close behind.
//
// Two halves in one module — the first without the second would lock the bot
// in rooms:
//
// 1. banDoorBreaks: every *_door (+ *_trapdoor, *_fence_gate) id joins
//    movements.blocksCantBreak at setMovements. The lib breaks anything
//    diggable unless banned, and the old bans were pointwise (guardOwnWalls —
//    the CURRENT house box only; guardCastle — castle blocks only), so the
//    owner's doors, village doors and the old house after 'build here' all
//    read as breakable. protectedReason (KEEP_OWN) only guards our own dig
//    executors, never A*. Doors are not planks: a global id ban is safe here
//    (8si lifted the plank ban because walls must stay diggable).
//
// 2. addDoorPassages: a getNeighbors wrap (the nocorner/swim shape) offering
//    level straight moves across a hand-openable door — any *_door except
//    iron (copper doors click open too): the target feet cell holds the
//    lower half, the head cell the upper half, and the step runs ALONG the
//    door's facing axis, i.e. across the panel plane — never diagonal, never
//    along the wall. Open doors ride the same edge (their panel reads as
//    'break' without it). A small extra cost keeps open passages preferred.
//    Iron doors stay impassable (unbreakable + no edge: routed around).
//    The hand-door ids also join movements.openable — NOT canOpenDoors (it
//    stays false): the fork's postProcessPath treats openable nodes as
//    doorways (floor centre), while getPositionOnTopOf would perch the node
//    on top of the panel and the executor would jump at the door. The lib's
//    useOne executor is deliberately unused: it clicks blind and would SHUT
//    an already-open door, and the upper half in the head cell still reads
//    as break. A* crosses head-on by construction, so the bv6 lane stays a
//    home-legs affair (shared via behaviours/util, not copied).
//
// 3. doorReflex, the executor reflex: the opener runs every tick (index.js,
//    next to unpin) and clicks a closed hand door on the plan head within
//    reach, re-reading open at the moment of the click; the closer shuts a
//    door the bot opened itself once the body is out of the doorway — never
//    a door the player opened (untracked doors are never touched), never
//    into the bot (the feet-cell + distance guard), never twice per window
//    (a lagged block update hiding our toggle must not flip it back — the
//    home.js cooldown shape). Open and shut stamps are SEPARATE maps: one
//    shared stamp would hold the shut until the bot has walked out of
//    reach (revmux 01 major-1). The shut itself runs off the 1 s tick on a
//    throttled physicsTick tap (doorShutFast, 250 ms): a walk-past crosses
//    the (1.2, 3.5] shut window in ~0.5 s, which 1 s ticks skip by phase.
//    A door past the 8-node plan window heals via one stuck cycle: the push
//    replans, the fresh head names the door, the opener fires.
//
// Fence gates (idkcraft-g0z.46: the castle fence-ring gate) ride all three:
// a gate cell gets a level straight edge (head cell clear, floor solid) and
// the reflex opens/shuts it like a door. Any cardinal step, not only along
// the facing: an open gate has no collision at all, so the facing never
// blocks the walk-through (a wrong-facing gate stays passable).
const Vec3 = require('vec3')
const Move = require('mineflayer-pathfinder/lib/move')
const { botPos, doorOpen } = require('./behaviours/util')

const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
// A door handling costs a beat (open, walk, shut): price it above a free
// step so A* prefers open passages, far below any dig.
const DOOR_PASS_EXTRA = 2
// activateBlock reach with margin (survival reach is ~4.5 from the eye).
const DOOR_REACH = 3.5
// The body is out of the doorway: past cell edge (0.5) + half body (0.3)
// with margin, so the closer never shuts the panel into the bot.
const DOOR_CLOSE_DIST = 1.2
// One toggle per door per window (home.js TOGGLE_COOLDOWN_MS shape).
const DOOR_TOGGLE_COOLDOWN_MS = 2000
// Fast-shut cadence (the physicsTick tap): a walk-past spends ~0.5 s in the
// shut window, so 250 ms catches it twice; 1 s ticks skip it by phase.
const DOOR_SHUT_FAST_MS = 250
// A gate this close to the body (cell centre, horizontal) is being walked
// through: inside DOOR_CLOSE_DIST, so adoption never shuts it at once.
const GATE_ADOPT_DIST = 1.0
// A shut gate under the feet this long is a stall, not Baritone's own click
// still in flight (that echo lands well inside it).
const GATE_FEET_MS = 1000
// Tracked doors cap (FIFO): a teleported-away bot must not grow the map.
const DOOR_TRACK_MAX = 16

function isDoorName(name) {
  return typeof name === 'string' && name.endsWith('_door')
}

function isHandDoor(name) {
  return isDoorName(name) && !name.includes('iron')
}

function isHandGate(name) {
  return typeof name === 'string' && name.endsWith('_fence_gate')
}

// What the reflex opens and the body may stand in: a hand door or a gate.
function isPassage(name) {
  return isHandDoor(name) || isHandGate(name)
}

function registryOf(movements) {
  const reg = movements && movements.bot && movements.bot.registry
  return reg && reg.blocksByName ? reg : null
}

// Part 1: doors (+ trapdoors, fence gates) are never break candidates.
function banDoorBreaks(movements) {
  if (!movements || !(movements.blocksCantBreak instanceof Set)) return
  const reg = registryOf(movements)
  if (!reg) return
  for (const name of Object.keys(reg.blocksByName)) {
    if (!/(?:_door|_trapdoor|_fence_gate)$/.test(name)) continue
    const e = reg.blocksByName[name]
    if (e && Number.isInteger(e.id)) movements.blocksCantBreak.add(e.id)
  }
}

// Part 2: hand-door and gate ids read as openable (the postProcessPath
// doorway arm — floor centre, not on top of the panel). The lib's own gate
// list (interactable.json) misses the newer woods (cherry, mangrove,
// bamboo, crimson, warped, pale_oak), so every *_fence_gate joins here
// (g0z.46 revmux 01). canOpenDoors stays false: the lib's blind useOne
// click would shut open doors.
function addHandDoorsOpenable(movements) {
  if (!movements || !(movements.openable instanceof Set)) return
  const reg = registryOf(movements)
  if (!reg) return
  for (const name of Object.keys(reg.blocksByName)) {
    if (!isPassage(name)) continue
    const e = reg.blocksByName[name]
    if (e && Number.isInteger(e.id)) movements.openable.add(e.id)
  }
}

function addDoorPassages(movements) {
  // setMovements also accepts plain movement-like objects (unit mocks carry
  // only flags): wrap only a real Movements with getNeighbors.
  if (!movements || typeof movements.getNeighbors !== 'function' || movements._doorPassInstalled) return
  movements._doorPassInstalled = true
  addHandDoorsOpenable(movements)
  const orig = movements.getNeighbors.bind(movements)
  movements.getNeighbors = (node) => {
    const out = orig(node)
    for (const [dx, dz] of DIRS) {
      const edge = doorEdge(movements, node, dx, dz) || gateEdge(movements, node, dx, dz)
      if (edge) out.push(edge)
    }
    return filterDoorExits(movements, node, out)
  }
}

// The facing of a well-formed hand doorway (lower half at feet, upper half
// at head, same door), or null. Shared by entry edges and exit filtering;
// anything unreadable fails closed to null and each caller picks its safe
// side (entries refuse the edge, exits keep lib behaviour — never trap a
// body inside a doorway on an unreadable read).
function doorwayFacing(movements, node, dx, dz) {
  let feet = null
  try { feet = movements.getBlock(node, dx, 0, dz) } catch (_) { return null }
  if (!feet || !isHandDoor(feet.name)) return null
  let head = null
  try { head = movements.getBlock(node, dx, 1, dz) } catch (_) { return null }
  if (!head || head.name !== feet.name) return null
  let props = null
  try { props = typeof feet.getProperties === 'function' ? feet.getProperties() : null } catch (_) { return null }
  if (!props || props.half !== 'lower') return null
  let headProps = null
  try { headProps = typeof head.getProperties === 'function' ? head.getProperties() : null } catch (_) { return null }
  if (!headProps || headProps.half !== 'upper') return null
  const f = props.facing
  return f === 'north' || f === 'south' || f === 'east' || f === 'west' ? f : null
}

// A body inside a doorway leaves along the facing axis only (sendback c):
// the lib offers 90° turns out of the cell that the panel/frame cannot
// execute (an L jog through the doorway plans, pushes, and burns a stuck
// cycle). Straight exits — through or back out — stay, as do in-place
// moves. Iron doorways stay unfiltered: you can only ever stand in one by
// spawn/teleport, and must be able to leave (the escape hatch).
function filterDoorExits(movements, node, moves) {
  const f = doorwayFacing(movements, node, 0, 0)
  if (!f) return moves
  const alongX = f === 'east' || f === 'west'
  return moves.filter((m) => {
    if (!m || typeof m.x !== 'number' || typeof m.z !== 'number') return true
    return alongX ? m.z === node.z : m.x === node.x
  })
}

// A level straight step into a hand-door cell, across the panel plane:
// feet = lower half, head = upper half of the same door, the move along the
// facing axis. Anything unreadable fails closed (no edge): the door stays
// shut-but-whole rather than planned through blind.
function doorEdge(movements, node, dx, dz) {
  // Across the plane = along the facing axis: north/south doors cross along
  // z, east/west along x (the home.js lane geometry). The facing read comes
  // from the lower half; the upper half carries the same facing.
  const f = doorwayFacing(movements, node, dx, dz)
  if (!f) return null
  const across = (f === 'north' || f === 'south')
    ? (dx === 0 && dz !== 0)
    : (dz === 0 && dx !== 0)
  if (!across) return null
  let feet = null
  try { feet = movements.getBlock(node, dx, 0, dz) } catch (_) { return null }
  return passMove(movements, node, dx, dz, feet)
}

// A level straight step into a fence-gate cell (g0z.46): the head cell
// above the gate must be clear (the lib reads the gate itself as unsafe,
// open or shut). Unreadable fails closed, like doorEdge.
function gateEdge(movements, node, dx, dz) {
  let feet = null
  let head = null
  try {
    feet = movements.getBlock(node, dx, 0, dz)
    if (!feet || !isHandGate(feet.name)) return null
    head = movements.getBlock(node, dx, 1, dz)
  } catch (_) { return null }
  if (!head || !head.safe) return null
  return passMove(movements, node, dx, dz, feet)
}

// The shared edge: standable floor under the passage (never place under
// one), the door-handling surcharge, exclusion and entity costs.
function passMove(movements, node, dx, dz, feet) {
  let under = null
  try { under = movements.getBlock(node, dx, -1, dz) } catch (_) { return null }
  if (!under || !under.physical) return null
  let cost = 1 + DOOR_PASS_EXTRA
  try {
    const excl = movements.exclusionStep(feet)
    if (excl >= 100) return null
    cost += excl
  } catch (_) { /* exclusion best-effort */ }
  try {
    if (feet.position) cost += movements.getNumEntitiesAt(feet.position, 0, 0, 0) * movements.entityCost
  } catch (_) { /* entity cost best-effort */ }
  return new Move(node.x + dx, node.y, node.z + dz, node.remainingBlocks, cost, [], [])
}

// Part 3: the executor reflex. Closer first so a passed door shuts on the
// same tick the next leg opens another; per-door cooldowns keep the two
// from ever double-toggling one door.
function doorReflex(bot, ctx) {
  if (!bot || !ctx) return
  try { closeOwnDoors(bot, ctx) } catch (_) { /* closer best-effort */ }
  try { openNextDoor(bot, ctx) } catch (_) { /* opener best-effort */ }
}

function doorKey(x, y, z) {
  return `${x},${y},${z}`
}

function trackedDoors(ctx) {
  if (!(ctx.doorOpened instanceof Map)) ctx.doorOpened = new Map()
  return ctx.doorOpened
}

function stampMap(ctx, field) {
  if (!ctx[field] || typeof ctx[field] !== 'object') ctx[field] = {}
  return ctx[field]
}

// Per-direction stamps (revmux 01 major-1): the opener's click must never
// hold the closer's — after the open lands, the first eligible shut fires
// at once, and each direction still gets its own anti-flap window.
function stampReady(ctx, field, key, now) {
  const stamps = stampMap(ctx, field)
  const at = stamps[key]
  if (typeof at === 'number' && now - at < DOOR_TOGGLE_COOLDOWN_MS) return false
  stamps[key] = now
  return true
}

function tryToggle(bot, block) {
  try {
    const r = bot.activateBlock(block)
    if (r && typeof r.catch === 'function') r.catch(() => {})
    return true
  } catch (_) {
    return false
  }
}

// Plan-window geometry: the index of the window node nearest the body, so
// 'ahead' means index >= that (a passed door in a stale window still
// closes; a door the body walks toward never does).
function nearestAhead(nodes, bp) {
  let best = 0
  let bestD = Infinity
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (!n || typeof n.x !== 'number' || typeof n.z !== 'number') continue
    const d = Math.hypot(n.x - bp.x, n.z - bp.z)
    if (d < bestD) { bestD = d; best = i }
  }
  return best
}

function windowIndexOf(nodes, x, y, z) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (!n || typeof n.x !== 'number' || typeof n.y !== 'number' || typeof n.z !== 'number') continue
    if (Math.floor(n.x) === x && Math.floor(n.y) === y && Math.floor(n.z) === z) return i
  }
  return -1
}

// Past the nearest window node along its incoming leg (sendback b): the
// window is capped and never refreshes on consumption, so a door at the
// last index stays nearest past the doorway — projection onto the leg
// tells approaching from consumed. Anything unreadable reads approaching
// (conservative: the next path_update refreshes the caller's guard).
function passedTailNode(nodes, ahead, bp) {
  if (ahead <= 0) return false
  const n = nodes[ahead]
  const prev = nodes[ahead - 1]
  if (!n || !prev || typeof n.x !== 'number' || typeof n.z !== 'number' ||
      typeof prev.x !== 'number' || typeof prev.z !== 'number') return false
  const dx = n.x - prev.x
  const dz = n.z - prev.z
  if (dx === 0 && dz === 0) return false
  return (bp.x - n.x) * dx + (bp.z - n.z) * dz > 0
}

// The door still blocks the shut (closer) — off-plan and behind-nearest
// are free; the nearest node itself is free only once consumed past it.
function doorStillAhead(nodes, ahead, at, bp) {
  if (at < 0) return false
  if (at > ahead) return true
  if (at < ahead) return false
  return !passedTailNode(nodes, ahead, bp)
}

function planWindow(ctx) {
  const nodes = ctx && Array.isArray(ctx.lastPathNodes) ? ctx.lastPathNodes : null
  return nodes && nodes.length > 0 ? nodes : null
}

function executorMoving(bot) {
  try {
    return !!(bot.pathfinder && typeof bot.pathfinder.isMoving === 'function' && bot.pathfinder.isMoving())
  } catch (_) {
    return false
  }
}

// The opener: the nearest closed hand door on the plan ahead within reach.
// A stale plan never opens behind the body (the ahead guard); an idle
// executor (home-legs direct control, parked stop) never opens at all.
function openNextDoor(bot, ctx) {
  if (!executorMoving(bot)) return
  const bp = botPos(bot)
  if (!bp) return
  const nodes = planWindow(ctx)
  if (!nodes) return
  const ahead = nearestAhead(nodes, bp)
  let pick = null
  let pickD = Infinity
  for (let i = ahead; i < nodes.length; i++) {
    const n = nodes[i]
    if (!n || typeof n.x !== 'number' || typeof n.y !== 'number' || typeof n.z !== 'number') continue
    // Never reopen behind the body (sendback b): a tracked door the player
    // shuts while the body stands past it at the window tail would flap
    // against the closer every window otherwise.
    if (i === ahead && passedTailNode(nodes, ahead, bp)) continue
    const x = Math.floor(n.x)
    const y = Math.floor(n.y)
    const z = Math.floor(n.z)
    let block = null
    try { block = bot.blockAt && bot.blockAt(new Vec3(x, y, z)) } catch (_) { continue }
    if (!block || !isPassage(block.name)) continue
    const d = Math.hypot(x + 0.5 - bp.x, y + 0.5 - bp.y, z + 0.5 - bp.z)
    if (d > DOOR_REACH || d >= pickD) continue
    pick = { x, y, z, block }
    pickD = d
  }
  // In-doorway (6x7.13): the lib trims reached head nodes (pathFromPlayer,
  // 0.35 m), so a plan (re)issued while the body stands in the doorway
  // starts PAST the door — the scan above never sees it and the bot pushes
  // into its own shut panel forever (DOOR-ROOM ~50%). A shut hand door
  // under the feet wins over any scan pick: it is the panel blocking this
  // body. An open one shadows nothing (the shut read gates the seed, the
  // re-read below still gates the click).
  try {
    const fx = Math.floor(bp.x)
    const fy = Math.floor(bp.y)
    const fz = Math.floor(bp.z)
    const fb = bot.blockAt && bot.blockAt(new Vec3(fx, fy, fz))
    if (fb && isPassage(fb.name) && !doorOpen(fb)) pick = { x: fx, y: fy, z: fz }
  } catch (_) { /* feet read best-effort */ }
  if (!pick) return
  // State at the moment of the click: a door the player just opened is
  // none of ours — re-read, never trust the scan above.
  let fresh = null
  try { fresh = bot.blockAt && bot.blockAt(new Vec3(pick.x, pick.y, pick.z)) } catch (_) { return }
  if (!fresh || !isPassage(fresh.name) || doorOpen(fresh)) return
  const key = doorKey(pick.x, pick.y, pick.z)
  if (!stampReady(ctx, 'doorToggleAt', key, Date.now())) return
  if (!tryToggle(bot, fresh)) return
  const tracked = trackedDoors(ctx)
  // Unseen until the open is OBSERVED (sendback a): the server update lands
  // after the click, and a fast-shut pass reading the stale closed state
  // must not untrack a door nobody has seen open yet.
  tracked.set(key, { x: pick.x, y: pick.y, z: pick.z, seen: false })
  while (tracked.size > DOOR_TRACK_MAX) tracked.delete(tracked.keys().next().value)
  try { console.log(`door open at ${pick.x} ${pick.y} ${pick.z}`) } catch (_) { /* log best-effort */ }
}

// The closer: only doors the opener tracked (its own openings), only once
// the body is out of the doorway and the door is off the walked-ahead
// plan, only within reach (a teleport away leaves the entry for the return
// visit). A missing or non-door cell and an already-shut door untrack.
// Passed gates (g0z.46, v2): Baritone opens a gate itself and never shuts
// it, and the opener above never clicks it (the bridge no-ops the open
// click mid-walk), so the closer would never learn of it. An OPEN gate
// within GATE_ADOPT_DIST of the body — the body is walking through it —
// joins the tracked set as seen, and the closer shuts it once past, like
// its own openings. Gates only: a door someone else opened stays theirs;
// an open gate in the ring left behind is a mob way in.
function adoptPassedGates(bot, ctx, bp) {
  const fx = Math.floor(bp.x)
  const fy = Math.floor(bp.y)
  const fz = Math.floor(bp.z)
  for (const [dx, dz] of [[0, 0], ...DIRS]) {
    const x = fx + dx
    const z = fz + dz
    if (Math.hypot(x + 0.5 - bp.x, z + 0.5 - bp.z) > GATE_ADOPT_DIST) continue
    let b = null
    try { b = bot.blockAt && bot.blockAt(new Vec3(x, fy, z)) } catch (_) { continue }
    if (!b || !isHandGate(b.name) || !doorOpen(b)) continue
    const tracked = trackedDoors(ctx)
    const key = doorKey(x, fy, z)
    if (tracked.has(key)) continue
    tracked.set(key, { x, y: fy, z, seen: true, adopted: true })
    while (tracked.size > DOOR_TRACK_MAX) tracked.delete(tracked.keys().next().value)
  }
}

// v2 stall (g0z.46 rig): Baritone checks a gate only in the cell it walks
// INTO. A body pressed against a shut gate has its centre past the cell edge
// (the gate's box is mid-cell), so Baritone reads it as standing in the gate
// cell and walks into the panel forever. A shut gate under the feet for
// GATE_FEET_MS is opened here; the adopt step then shuts it once past.
// Hand doors, v2 only (idkcraft-da2f): the same blind spot. A shut door's
// panel sits on one cell edge (facing=north: the south edge, so a north-wall
// house door shuts on its interior side). Walked in from the open side, the
// body stands in the cell with the panel ahead. Baritone never clicks the door
// in its own cell, and the bridge no-ops door clicks mid-walk
// (bridge/look.js), so nothing opens it: the craft/beds house-table walk
// wedged there (gallery rig, feet+head oak_door). The door stays open after
// this, like any door Baritone opens itself. v1 keeps openNextDoor's
// in-doorway seed.
function openGateUnderFeet(bot, ctx, bp) {
  const at = new Vec3(Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z))
  const b = bot.blockAt && bot.blockAt(at)
  const key = doorKey(at.x, at.y, at.z)
  // An idle body (parked, home-legs) never opens a gate; the dwell restarts on
  // resume. v2 mine/build walk with isMoving() false by design, so a live one counts.
  const busy = executorMoving(bot) || !!(bot._mine && !bot._mine.settled) || bot._build != null
  const kind = b && (isHandGate(b.name) || (process.env.BOT_BODY === 'baritone' && isHandDoor(b.name)))
  if (!busy || !kind || doorOpen(b)) { ctx.gateFeetSince = null; return }
  const now = Date.now()
  const s = ctx.gateFeetSince
  if (!s || s.key !== key) { ctx.gateFeetSince = { key, t: now }; return }
  if (now - s.t < GATE_FEET_MS) return
  if (!stampReady(ctx, 'doorToggleAt', key, now)) return
  if (!tryToggle(bot, b)) return
  try { console.log(`door open under feet at ${at.x} ${at.y} ${at.z}`) } catch (_) { /* log best-effort */ }
}

// Bounded gate holds (qphv.3): one gate cell the closer leaves open until the
// hold expires or is released (the expiry hands it back to the closer).
const GATE_HOLD_MAX_MS = 5 * 60 * 1000
const holds = new Map()
function holdGate(key, ms) { holds.set(key, Date.now() + Math.min(ms, GATE_HOLD_MAX_MS)) }
function releaseGate(key) { holds.delete(key) }
function held(key) {
  const until = holds.get(key)
  if (until === undefined) return false
  if (Date.now() < until) return true
  holds.delete(key)
  return false
}

function closeOwnDoors(bot, ctx) {
  const bp = botPos(bot)
  if (!bp) return
  try { openGateUnderFeet(bot, ctx, bp) } catch (_) { /* unstick best-effort */ }
  try { adoptPassedGates(bot, ctx, bp) } catch (_) { /* adopt best-effort */ }
  const tracked = ctx.doorOpened instanceof Map ? ctx.doorOpened : null
  if (!tracked || tracked.size === 0) return
  const nodes = planWindow(ctx)
  const ahead = nodes ? nearestAhead(nodes, bp) : 0
  const feetKey = doorKey(Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z))
  for (const [key, door] of tracked) {
    if (!door || typeof door.x !== 'number') { tracked.delete(key); continue }
    let block = null
    try { block = bot.blockAt && bot.blockAt(new Vec3(door.x, door.y, door.z)) } catch (_) { continue }
    if (!block || !(isDoorName(block.name) || isHandGate(block.name))) { tracked.delete(key); continue }
    if (!doorOpen(block)) {
      // Only an observed open untracks on shut (sendback a): a closed read
      // on an unseen entry is the open echo still in flight — stay tracked
      // and stay quiet (a lost click retries via the opener; an abandoned
      // one sits until FIFO eviction, toggling nothing).
      if (door.seen) tracked.delete(key)
      continue
    }
    door.seen = true
    if (held(key)) continue // pen lure (qphv.3): animals still to come through
    if (key === feetKey) continue // standing in the doorway
    if (nodes) {
      const at = windowIndexOf(nodes, door.x, door.y, door.z)
      if (doorStillAhead(nodes, ahead, at, bp)) continue // still walking toward it
    }
    const hd = Math.hypot(door.x + 0.5 - bp.x, door.z + 0.5 - bp.z)
    // Adopted gate (v2, no plan window — revmux 03 minor): shut only while
    // the body walks AWAY (a wobble back toward it keeps it open), and a
    // missed shut is dropped at reach, never shut ahead on a return visit.
    const nearing = door.adopted && typeof door.lastHd === 'number' && hd <= door.lastHd
    if (door.adopted) door.lastHd = hd
    if (hd <= DOOR_CLOSE_DIST || nearing) continue
    const d = Math.hypot(door.x + 0.5 - bp.x, door.y + 0.5 - bp.y, door.z + 0.5 - bp.z)
    if (d > DOOR_REACH) { if (door.adopted) tracked.delete(key); continue } // shut on the return visit (own openings only)
    if (!stampReady(ctx, 'doorShutAt', key, Date.now())) continue
    if (!tryToggle(bot, block)) continue
    try { console.log(`door shut at ${door.x} ${door.y} ${door.z}`) } catch (_) { /* log best-effort */ }
  }
}

// Fast shut (revmux 01 major-1): the physicsTick tap, throttled — the tick
// closer above stays as the slow-path backup (same guards, same shut
// stamps, so the two can never double-click one door).
function doorShutFast(bot, ctx) {
  if (!bot || !ctx) return
  const now = Date.now()
  try {
    if (typeof ctx.doorShutFastAt === 'number' && now - ctx.doorShutFastAt < DOOR_SHUT_FAST_MS) return
    ctx.doorShutFastAt = now
  } catch (_) {
    return
  }
  try { closeOwnDoors(bot, ctx) } catch (_) { /* closer best-effort */ }
}

module.exports = {
  banDoorBreaks,
  addDoorPassages,
  addHandDoorsOpenable,
  doorReflex,
  doorShutFast,
  holdGate,
  releaseGate,
  held,
  stampReady,
  isDoorName,
  isHandDoor,
  isHandGate,
  isPassage,
  DOOR_PASS_EXTRA,
  DOOR_REACH,
  DOOR_CLOSE_DIST,
  DOOR_TOGGLE_COOLDOWN_MS,
  DOOR_SHUT_FAST_MS,
}
