'use strict'

// Recovery menu (idkcraft-ef3): 'stuck' is a HARD STATE — the smart model
// picks the escape from a feasibility-gated menu of body primitives through
// the shared brain.ask(), with the FSM below as reserve and disagreement
// reference (same shape as goal.js chooseStep). The stuck fact is raised by
// the single detector in stuck.js via setStuck() below; the handwritten
// sidestep/jump the old detectors used to do lives here as the sidestep
// primitive. Safety veto is feasibility, not separate logic: a dangerous
// option never reaches the menu (lava near the dig_* primitives).
//
// Episode: the ticker routes here while ctx.stuck is set. decide() asks at
// entry and after each finished primitive only, never per tick; a running
// primitive keeps its action. A done progress primitive (pillar_up/dig_up)
// chains without re-asking (max REPEATS); anything else done ends the
// episode. 3 failures force call_player once, then the goal is dropped.

const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { countItems } = require('../perception')
const { cellOccupied, cellOccupiedByMob, cellOccupiedByPlayer } = require('../cell-occupancy')
const metrics = require('../metrics')
const danger = require('../danger')
const doors = require('../doors')
const { botPos, isInteractRef, logDeny, protectedReason, stuckDeny, stuckCost, stuckRefusal, recoverNote } = require('./util')
const reach = require('../reach')
const litter = require('../litter')
const worker = require('../worker')
const { waterUpRun, countBuckets, wall2At, findCombo, findComboStand, findWaterfall, waterfallUpRun } = require('./waterup')
const { findBankStep, bankStepRun } = require('./bank-step')
const { stepFailed, isFinished, stepGen } = require('../step')
const castle = require('../castle') // yardRing only (pure, no requires of its own)
const shaftRecord = require('../shaft-egress-record')
const apronExit = require('../apron-exit')
const { worldDimensionKey } = require('../memory-location')

const MAX_FAILS = 3 // failed primitives before call_player + drop goal
const NO_EDIT_RECOVER = new Set(['hop_step', 'sidestep', 'waterfall_up'])
const REPEATS = 4 // max chained dones of one progress primitive, no re-ask
const WAIT_TICKS = 10
const APEX_TIMEOUT_TICKS = 20
const DIG_TIMEOUT_TICKS = 40
const SIDESTEP_TIMEOUT_TICKS = 8
const DISPLACE_TIMEOUT_TICKS = 8 // dug-open patience (9sq): clear-but-still ticks before failed:no-progress
const HOP_MOUNT_TICKS = 14 // walk-in plus leap cycles (jsf.4: dig_step mounts through the same drive)
const HOP_STALL_TICKS = 2 // airborne + vel.y=0 samples before the unwedge back-off
const HOP_STALL_VY = 0.08 // stall band: a jump apex crosses it for one sample at most
const HOP_UNWEDGE_MS = 250 // unwedge back-hold: ~1 block per 1 Hz tick, re-held while stalled
const HOP_RETRY_BACK_MS = 100 // short back-off to leap stance: gap 0.25-0.5 off the face (wqt assay)
const HOP_PRESS_DIST = 1.0 // pressed: closer than this to the anchor a leap goes into the face (flush is 0.8)
const DIG_PILLAR_CENTRE_HALF = 0.1 // centred window: frac within 0.5±0.1 both axes (lip reach needs 0.35)
const DIG_PILLAR_PULSE_MS = 50 // centre-steer pulse: ~0.15 a step, lands inside the window
const DIG_PILLAR_CENTRE_TICKS = 8 // steer budget: the worst stance needs 4 pulses, then the veto decides
const REST_GAVE_UPS = 2 // consecutive rest gave-ups before the step fails
const RECOVER_BAN_FAILS = 3 // same-spot consecutive fails before a kind leaves the menu (vmzq.47)
const RECOVER_BAN_ANCHOR_DIST = 3 // 3D blocks from the ban anchor: past this the situation is new
const RECOVER_BAN_MS = 5 * 60 * 1000 // a ban expires: a transient refusal costs one retry per window, not a wedge
const STUCK_TICKS_ENTRY = 30 // slow stuck entry (stuck.js reads it; recoverText buckets use it)
const PROGRESS_TOLERANCE = 0.5
const PILLAR_ISSUE_DY = 0.6 // ascent issue height: fire place on the way up (2bh)
const PILLAR_FAST_DY = 0.9 // fast-path issue height (round-3: see below)
const PILLAR_ISSUE_MS = 150 // jump-start → place issue delay (lzw: physics, not tick phase)
const PILLAR_REARM_MS = 50 // fire-time window miss (jump not registered yet): retry step
const PILLAR_ISSUE_LAST_MS = 300 // ceiling: re-arms stop here (see firePillarTimer)
const PILLAR_LIFTOFF_DY = 0.15 // below this height the jump hasn't begun (lzw: the ceiling slides)
const PILLAR_STALL_MS = 5000 // absolute patience per arm: a stall past this yields (quit bounds the chain)
const SIDESTEP_DIST = 2
// A ledge the pathfinder will not step off (Baritone maxFallHeightNoWater 3)
// but a body survives: 4..12 blocks onto a solid floor costs 1-9 HP
// (ledgeDrop keeps >= 4 HP after landing; prod 2026-11-14 V2b sat 1 h on its
// own castle wall top over a 9-10 drop).
const LEDGE_DROP_MAX = 12
const LEDGE_SHUFFLE_DIST = 4 // a plain sidestep 'done' this near on the same floor did not free the body
const LEDGE_PULSE_MS = 250
const NEAR_PLAYER = 8
// jsf.6: a live goal nearer than this MIGHT sit inside the pit (the 4jr
// veto stands); farther out it cannot — the walls hem the body while the
// walk leg runs elsewhere (prod: 150/160 pit chosen-rows carry a live goal
// 240-320 blocks out). Above the CLUSTER half-diagonal (~14) and the 4jr
// probe dist=12; tune inside [16,32] without asking.
const PIT_GOAL_INSIDE = 24

const RECOVER_ORDER = ['bank_step', 'pillar_up', 'dig_up', 'water_up', 'waterfall_up', 'dig_pillar', 'dig_step', 'hop_step', 'sidestep', 'dig_through', 'wait', 'call_player']
// Generated skills (vf8e.2, src/skills.js): appended to RECOVER_ORDER/MENU/
// CRITERIA only under BOT_SKILLS=1; empty otherwise, so every line reading
// it is a no-op with the flag off.
const RECOVER_SKILLS = new Set()

// Menu shaping (y34: laya answers dig_step on 549/603 prod stuck menus where
// the FSM says hop_step/sidestep - digging where a hop would do). Where a hop
// works, never ask about digging: hop is feasible only for a level goal
// (|goalDy| <= 1), where dig_step is never the FSM answer, so the menu loses
// no climber. A failed hop still escalates to digging: the 4jr exclusion
// below removes hop from the ask menu first, and shaping is a no-op without
// it. Stand (/tmp/y34-stand, 45 real menus x2 reps vs laya): agreement
// 26.7% -> 77.8%, dig picks 37 -> 14, hop picks 1 -> 24. Exported so the
// rule has one source of truth, like shapeGoalMenu.
// duc: the same for sidestep, goal-gated — on a level/low goal a sidestep
// beats digging a step upward (wrong direction), but on a high goal dig is
// the FSM climber and stays. No escape on the menu ([dig,wait] pit): no
// shaping, digging out beats standing still.
function shapeRecoverMenu(names, facts) {
  // vmzq.43: where the head-dig climb works, the slower dig_step staircase
  // and the aimless sidestep/wait never get asked — the climb gains a block
  // every cycle. First (revmux 01 major): the dig_step branch below returns
  // early and would otherwise keep sidestep/wait on the menu. A failed
  // dig_pillar is already out via the 4jr exclusion, so shaping never hides
  // the escalation it falls back to.
  if (names.length > 1 && names.includes('dig_pillar')) {
    return names.filter((n) => n !== 'dig_step' && n !== 'sidestep' && n !== 'wait')
  }
  if (names.length > 1 && names.includes('dig_step')) {
    if (names.includes('hop_step')) return names.filter((n) => n !== 'dig_step')
    if (names.includes('sidestep') && facts && facts.goalDy < 2) return names.filter((n) => n !== 'dig_step')
  }
  return names
}

// --- world scan helpers (all best-effort: nulls read as free/safe) ---


function fmtPos(p) {
  if (!p) return 'unknown'
  const f = (n) => (typeof n === 'number' ? (Number.isInteger(n) ? n : n.toFixed(1)) : '0')
  return `${f(p.x)},${f(p.y)},${f(p.z)}`
}

function cellAt(bot, dx, dy, dz) {
  try {
    const p = botPos(bot)
    if (!p || !bot.blockAt) return null
    return bot.blockAt(new Vec3(Math.floor(p.x) + dx, Math.floor(p.y) + dy, Math.floor(p.z) + dz))
  } catch (_) { return null }
}

// Solid for movement: a full block. Air-like, water and lava are passable
// (lava is tracked separately as a veto fact, not a wall).
function solid(b) {
  if (!b) return false
  if (typeof b.boundingBox === 'string') return b.boundingBox !== 'empty'
  const n = typeof b.name === 'string' ? b.name : ''
  return n !== '' && !n.endsWith('air') && n !== 'water' && n !== 'lava'
}

function isLava(b) {
  return !!b && typeof b.name === 'string' && b.name.includes('lava')
}

function isWater(b) {
  return !!b && typeof b.name === 'string' && b.name.includes('water')
}

// Own-column headroom: the two cells the 1.8 body rises through. dig_up's
// gate (9sq F1): it digs exactly these cells, so free own headroom means
// nothing to dig even when a neighbour lip vetoes the pillar (oz8).
function ownHeadBlockedAt(bot) {
  return solid(cellAt(bot, 0, 1, 0)) || solid(cellAt(bot, 0, 2, 0))
}

// Headroom for a jump (oz8): the own column plus a neighbouring lip the
// drifting 0.6-wide body can reach. Rig 2026-09-28 (CLUSTER pocket, stance
// frac-x 0.30): own column free, west lip at dy+2 with air below — the jump
// wedged and failed no-apex over 20 ticks while the scan read free. A
// neighbour threatens only when the body can drift into it (dy+0 AND dy+1
// free — a dy+1-solid neighbour can never hold the 1.8 body, it is a wall
// to slide along, so chimney climbs and feet-level notches read free)
// with rock two above, and only inside the body's XZ reach (half-width 0.3
// + margin). Diagonals need both orthogonal neighbours enterable too (a
// wall in either seals the corner). The margin covers float noise at
// exact-boundary stances plus sub-tick drift; it must stay well under 0.2,
// past which centered stances (frac 0.5) would catch the side columns and
// veto working chimney jumps.
const HEAD_DRIFT_MARGIN = 0.05
// The neighbouring lip threatening the jump head (vmzq.43 r2): [dx, dz] of
// the neighbour whose dy+2 rock the drifting body can reach, or null. The
// exact neighbour half of the oz8 scan in headBlockedAt below (same reach,
// corner seals and two-cell rule) — headBlockedAt stays the boolean gate,
// this names the threat the dig_pillar centre phase steers away from.
function jumpLipAt(bot) {
  let bp = null
  try { bp = botPos(bot) } catch (_) { bp = null }
  if (!bp) return null
  const reach = 0.3 + HEAD_DRIFT_MARGIN
  const fx = Math.floor(bp.x)
  const fz = Math.floor(bp.z)
  for (let cx = Math.floor(bp.x - reach); cx <= Math.floor(bp.x + reach); cx++) {
    for (let cz = Math.floor(bp.z - reach); cz <= Math.floor(bp.z + reach); cz++) {
      const dx = cx - fx
      const dz = cz - fz
      if (dx === 0 && dz === 0) continue
      // A diagonal lip is reachable only past both orthogonal neighbours:
      // a wall in either seals the corner (revmux 01).
      if (dx !== 0 && dz !== 0) {
        if (solid(cellAt(bot, dx, 0, 0)) || solid(cellAt(bot, dx, 1, 0))) continue
        if (solid(cellAt(bot, 0, 0, dz)) || solid(cellAt(bot, 0, 1, dz))) continue
      }
      // A lip needs TWO free cells below the rock (revmux 01): with dy+1
      // solid the 1.8 body can never be inside the column at any jump
      // phase, so that neighbour is a wall to slide along, never a bonk.
      if (!solid(cellAt(bot, dx, 0, dz)) && !solid(cellAt(bot, dx, 1, dz)) &&
        solid(cellAt(bot, dx, 2, dz))) return [dx, dz]
    }
  }
  return null
}
function headBlockedAt(bot) {
  if (ownHeadBlockedAt(bot)) return true
  return jumpLipAt(bot) !== null
}

// Goalward 1x2 solidity for the dig_through menu fact (9sq F1): stuck.goal
// only, mirroring the run body (no target fallback) — without a stuck goal
// the primitive fails no-direction, so it must not be offered. Nulls read
// as open (never offer a blind dig).
function throughBlockedAt(bot, goal) {
  try {
    const bp = botPos(bot)
    if (!bp || !goal || typeof goal.x !== 'number' || typeof goal.z !== 'number') return false
    const dx = goal.x - bp.x
    const dz = goal.z - bp.z
    if (dx === 0 && dz === 0) return false
    return throughCells(bot, goal, bp).some(solid)
  } catch (_) { return false }
}

// Goalward cells dig_through clears, dig order first: feet and head, plus
// the floor ahead when the goal is >= 2 below (a staircase down — open
// ground with a low goal otherwise left wait as the only option, prod
// bot2 2026-11-20: 40 min of wait loops holding a pickaxe).
function throughCells(bot, goal, bp) {
  const dx = goal.x - bp.x
  const dz = goal.z - bp.z
  const step = Math.abs(dx) >= Math.abs(dz) ? [Math.sign(dx), 0] : [0, Math.sign(dz)]
  const cells = [cellAt(bot, step[0], 0, step[1]), cellAt(bot, step[0], 1, step[1])]
  if (typeof goal.y === 'number' && goal.y <= bp.y - 2) cells.push(cellAt(bot, step[0], -1, step[1]))
  return cells
}

// Measured displacement since the primitive started (9sq F2): sideways drift
// past the stuck tolerance, or a grounded floor rise — the sidestep freed /
// climbed pair, minus the goal-approach arm. A rise only counts on the
// ground (the ak4 apex guard, like dig_step/hop_step/sidestep).
function displaced(st, bp, grounded) {
  try {
    if (!st || !st.start || !bp) return false
    if (Math.hypot(bp.x - st.start.x, bp.z - st.start.z) > PROGRESS_TOLERANCE) return true
    return !!grounded && Math.floor(bp.y) > Math.floor(st.start.y)
  } catch (_) { return false }
}

// Blocks a bare hand breaks fast (9sh): pit dirt/grass/sand/gravel walls.
// canDigBlock with an empty hand is the arbiter where available; the name
// set is the fallback (unit mocks, unreadable registry).
const HAND_DIG = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'mud', 'muddy_mangrove_roots', 'sand', 'red_sand', 'suspicious_sand',
  'gravel', 'suspicious_gravel', 'clay', 'snow', 'snow_block', 'moss_block',
])
// Gravity blocks (idkcraft-lph3): sand/gravel/concrete-powder fall when the
// dig updates them — a gravity floor over a cave drops the pit into it
// (rig: y54-57 samples), gravity walls slump the 1x1 into a 2-wide that
// admits spiders. The dig-in vetoes them (dig, floor and walls alike);
// the walk then seeks a dirt column instead. Leaves stay diggable (they
// never fall) but never count as walls or floor (see the veto).
const GRAVITY_DIG = new Set([
  'sand', 'red_sand', 'suspicious_sand', 'gravel', 'suspicious_gravel',
  'dragon_egg',
])
function isGravityName(n) {
  return typeof n === 'string' && (GRAVITY_DIG.has(n) || n.endsWith('_concrete_powder'))
}
function handDiggable(bot, b) {
  // Round-1 finding 1: mineflayer canDigBlock checks only diggable+reach,
  // never the tool — trusting it alone calls stone hand-diggable in prod.
  // The name set governs; canDigBlock only confirms reach where present.
  if (!b || typeof b.name !== 'string' || b.name === 'air') return false
  if (!HAND_DIG.has(b.name) && !b.name.endsWith('_leaves')) return false
  try {
    if (bot && typeof bot.canDigBlock === 'function') return !!bot.canDigBlock(b)
  } catch (_) { /* reach check best-effort */ }
  return true
}

// Stone a pickaxe breaks fast (jsf.4): pit andesite/granite/diorite/stone
// walls ladder with a pick on hand. No ores — forage owns those.
const PICK_DIG = new Set([
  'stone', 'andesite', 'granite', 'diorite', 'cobblestone',
  'deepslate', 'tuff', 'calcite', 'sandstone', 'dripstone_block',
])
// Pickless (idkcraft-vmzq.37): the same stone digs bare-handed — ~7.5 s a
// block (deepslate ~15, inside DIG_TIMEOUT_TICKS), no drop — the slow hand
// staircase out of a buried pocket beats a wedge with no tool at all (prod:
// y~37, pickaxe=no, 17 min in place). Equip crafts a pick first when the
// pack funds one (castle pickRearm); this is the no-materials floor — and
// the slow one: rig CASTLE_BURY=25 NOWOOD surfaced in ~285 s (the funded
// rearm in 60 s), bare-hand stone is ~7.5 s a block.
// Only while buried (rock over the head column): an open pit keeps the
// jsf.4 rule — no pick, no stone ladder; sidestep/call_player own it.
function capped(bot) {
  return solid(cellAt(bot, 0, 2, 0)) || solid(cellAt(bot, 0, 3, 0)) || solid(cellAt(bot, 0, 4, 0))
}

// Buried flail (idkcraft-vmzq.42): rock over the head column while the
// planner has no working path (anything but a success). A buried pocket's
// shuffles and wall-chews are flail, not work: the stuck detector
// fast-enters on them instead of letting the dig hold and pacing resets
// starve the slow count. Working legs read success (forage/deep digs,
// walks with a plan) and never match, so the uqhp hold and displacement
// resets stand for them.
function buriedFlail(bot, ctx) {
  try {
    if (ctx && ctx.lastPathStatus === 'success') return false
    return capped(bot)
  } catch (_) { return false }
}
function diggable(bot, b) {
  if (handDiggable(bot, b)) return true
  if (!b || typeof b.name !== 'string') return false
  if (!PICK_DIG.has(b.name)) return false
  if (!hasPickaxe(bot) && !capped(bot)) return false
  try {
    if (bot && typeof bot.canDigBlock === 'function') return !!bot.canDigBlock(b)
  } catch (_) { /* reach check best-effort */ }
  return true
}
// Bare-hand through an ore vein (vmzq.43 r2): a 1-wide shaft cannot route
// around an ore cell the way the staircase does (side choice), and the
// escalation (sidestep tunnels) costs minutes — digging through at ~15 s
// a cell beats it. Pickless head-dig only; forage still owns ores
// everywhere else (PICK_DIG keeps excluding them). No ancient debris
// (150 s bare-hand) or budding amethyst (unbreakable).
const ORE_DIG = new Set([
  'coal_ore', 'iron_ore', 'copper_ore', 'gold_ore', 'redstone_ore',
  'lapis_ore', 'diamond_ore', 'emerald_ore',
  'deepslate_coal_ore', 'deepslate_iron_ore', 'deepslate_copper_ore',
  'deepslate_gold_ore', 'deepslate_redstone_ore', 'deepslate_lapis_ore',
  'deepslate_diamond_ore', 'deepslate_emerald_ore',
])
function pillarHeadDiggable(bot, b) {
  if (diggable(bot, b)) return true
  if (hasPickaxe(bot) || !b || typeof b.name !== 'string') return false
  if (!ORE_DIG.has(b.name)) return false
  try {
    if (bot && typeof bot.canDigBlock === 'function') return !!bot.canDigBlock(b)
  } catch (_) { /* reach check best-effort */ }
  return true
}

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]

function scanSides(bot) {
  const free = []
  let walls = 0
  for (const [dx, dz] of SIDES) {
    const blocked = solid(cellAt(bot, dx, 0, dz)) || solid(cellAt(bot, dx, 1, dz))
    if (blocked) walls++
    else free.push([dx, dz])
  }
  return { walls, free }
}

function inWater(bot) {
  return isWater(cellAt(bot, 0, 0, 0)) || !!(bot && bot.entity && bot.entity.isInWater === true)
}

// Sidestep direction. Dry: random free side (along-wall can round the
// obstacle). Wet against one wall (1wj): the shore current pushes every
// tick's prediction back into face-touch, and Paper 26.x rejects the whole
// move on any touch — a random side swims along the face and re-touches
// forever (10-20/s same-pos storm, zero displacement; rig: even accepted
// 1 cm packet nudges re-touch next tick, a 30 cm jump is dragged back in
// 0.5 s). Away from the solid side is the only escape: predictions clear
// the face, the storm stops, the body is free in ~2 s (rig: fm 0,
// executor GOAL-REACHED). Corners and open water keep the random pick.
function pickSidestepDir(bot, sides) {
  const free = sides.free
  if (free.length > 0 && inWater(bot)) {
    const blocked = SIDES.filter(([dx, dz]) => !free.some(([fx, fz]) => fx === dx && fz === dz))
    if (blocked.length === 1) {
      const away = free.find(([fx, fz]) => fx === -blocked[0][0] && fz === -blocked[0][1])
      if (away) return away
    }
  }
  return free[Math.floor(Math.random() * free.length)]
}

// Pit fact (jsf.3, shared with jsf.2 water_up): at least TWO sides rise two
// solid blocks (dy 0 AND 1) — hemmed in, not merely next to one trunk,
// house wall or cliff face (revmux 01: a lone 2-high side on open ground
// must keep sidestepping, not pillar dirt against the owner's base).
// Nulls read as open (never claim a pit blind). Lava and water never
// count (solid() reads them passable).
function pitAt(bot) {
  return pitWalls(bot) >= 2
}

// Two-high walled sides around the body (vmzq.47r2): pitAt's counter.
function pitWalls(bot) {
  let high = 0
  for (const [dx, dz] of SIDES) {
    if (solid(cellAt(bot, dx, 0, dz)) && solid(cellAt(bot, dx, 1, dz))) high++
  }
  return high
}

// Mirrors stuck.js LATCH_CLEAR (unrequired: stuck requires recover, so the
// value is pinned here with the consumer). An at-anchored latch goes stale
// past this many horizontal blocks.
const LATCH_REARM = 4

// A cell the body can be in (vmzq.47r4): air-like, or a hand-openable
// door or fence gate (g0z.46) the A* door reflex walks through (doors.js: non-iron *_door;
// iron stays a wall, routed around like the pathfinder does). Nulls read
// passable (solid() says so), so a blind read latches as before.
function passable(b) {
  if (!solid(b)) return true
  try { return doors.isPassage(b.name) } catch (_) { return false }
}

// A floor the body can stand (or swim) on: solid ground, water — or
// unknown (null reads standable, so a blind read walks level and latches
// exactly as before; only verified air starts a drop scan).
function standable(b) {
  if (!b) return true
  if (solid(b)) return true
  try { return isWater(b) } catch (_) { return false }
}

// Boxed for the release latch (vmzq.47r3/r4): can the body reach horizontal
// distance past LATCH_REARM? A latch that can never go stale wedges every
// later episode with no page. 3D BFS over reachable stands: same-level
// walk through passable feet+head (landing below when the floor drops —
// a fall is displacement too), +1 step-ups onto feet-solid with headroom,
// doors crossed like the pathfinder crosses them. Wall counts fail both
// ways: a 3x3 pit centre reads 0 adjacent walls yet boxes (max 2.8),
// while a corridor reads 2 walls yet walks free — reachability is the
// actual re-arm condition (revmux 02 core-1). r4 adds the exits the body
// really uses: doors (a hut interior is not a pit), step-ups (a 1-deep
// hole is not a pit), drops with a landing (revmux 03 body-1). Nowhere to
// stand at all (a pillar over void: every way out is an unverified drop)
// is not boxed either — stepping off leaves, and the latch's own stale
// check judges the landing (the rra pillar pins this).
function boxedIn(bot) {
  const cell = (x, y, z) => {
    try { return cellAt(bot, x, y, z) } catch (_) { return null }
  }
  const seen = new Set(['0,0,0'])
  const q = [[0, 0, 0]]
  let landedBeyond = false
  let voidDrop = false
  const push = (x, y, z) => {
    if (Math.abs(x) > 6 || Math.abs(z) > 6 || y < -6 || y > 4) return
    const k = x + ',' + y + ',' + z
    if (seen.has(k)) return
    seen.add(k)
    if (x !== 0 || z !== 0) landedBeyond = true
    q.push([x, y, z])
  }
  while (q.length) {
    const [x, y, z] = q.pop()
    if (Math.hypot(x, z) > LATCH_REARM) return false
    for (const [dx, dz] of SIDES) {
      const nx = x + dx
      const nz = z + dz
      const feet = cell(nx, y, nz)
      const head = cell(nx, y + 1, nz)
      if (passable(feet) && passable(head)) {
        // Walk, landing below when the floor gives (drop capped: deeper
        // than 6 is unverified air, not a stand).
        let ly = y
        while (ly > y - 6 && !standable(cell(nx, ly - 1, nz))) ly--
        if (standable(cell(nx, ly - 1, nz))) push(nx, ly, nz)
        else voidDrop = true
      } else if (!passable(feet) && passable(head) && passable(cell(nx, y + 2, nz))) {
        // +1 step-up: mount feet-solid with room above to stand.
        push(nx, y + 1, nz)
      }
    }
  }
  return landedBeyond || !voidDrop
}

// Climb OFFER for a hemmed body with no goal worth walking to (jsf.3,
// jsf.6): the ticker backstop fires between walk legs with no live goal
// (goalDist null), and after the 6x7.2 attribution the live goal key
// usually survives — a pit around the body with that goal hundreds of
// blocks out still means up is the only way out (a goal that far cannot
// sit inside the pit; the 44-scaffold gave-up now reads goalDist 300, not
// null). A level goal with a NEAR known dist stays unclimbable even in a
// pit (4jr: the goal sits inside the pit, a pillar to it is pointless).
// The far-goal arm is gated twice (revmux jsf.6-01 major): up must be
// toward-or-neutral to the goal (goalDy -1..: level per the recoverText
// buckets — a below goal owns the dig, climbing away from it is the 4jr
// one-way door), and the body must be really hemmed (3+ walls: a 2-sided
// corner/slot reads pit=yes but keeps its hop/sidestep escape). The
// goal-less arm stays ungated: with no walk to resume, up is the only
// directed move. hemmed defaults to the 2-side pit; water_up passes its
// one-side wall2 gate.
function pitClimb(facts, hemmed) {
  if (!facts) return false
  if (hemmed === undefined) hemmed = facts.pit
  if (!hemmed) return false
  if (facts.goalDist === null) return true
  return facts.goalDist > PIT_GOAL_INSIDE && facts.goalDy >= -1 && facts.walls >= 3
}

// Climb CONTINUATION (revmux jsf.6-01 major): once a pit climb started,
// finishing the exit is progress even after the body rises past goal
// height (goalDy drifts negative mid-chain — the offer gate answers
// "start?", this one answers "keep rising?"). Read by the climber
// repeatables and the chain arm below; the verified-height closer still
// demands risen dones and REPEATS still bounds the climb.
function pitChain(facts, hemmed) {
  if (!facts) return false
  if (hemmed === undefined) hemmed = facts.pit
  return !!hemmed && (facts.goalDist === null || facts.goalDist > PIT_GOAL_INSIDE)
}

// Boxed climb OFFER (idkcraft-vmzq.43): pitClimb with reachability instead
// of walls. A 3-wide pocket centre reads walls=0/pit=no, yet sidesteps
// lead nowhere — boxed is the actual "up is the only way out" condition,
// so there is no walls gate (unlike pitClimb's jsf.6 corner rule). The
// goal guards mirror pitClimb: a known NEAR goal stays unclimbable (4jr
// one-way door) and up must be toward-or-neutral to it.
function boxClimb(facts) {
  if (!facts || !facts.boxed) return false
  if (facts.goalDist === null) return true
  return facts.goalDist > PIT_GOAL_INSIDE && facts.goalDy >= -1
}
// Boxed climb CONTINUATION: like pitChain, without the direction arm —
// once the climb started, finishing the exit is progress.
function boxChain(facts) {
  if (!facts || !facts.boxed) return false
  return facts.goalDist === null || facts.goalDist > PIT_GOAL_INSIDE
}

// Lava in or around the mount head: digging the cap would open a flow
// onto the mount, and standing under lava is death either way. Mirrors the
// executor's dontCreateFlow refusal (liquid above or beside the break).
// The body's own jump head (vmzq.37): lava over it or beside it would flow
// into the dug cell and down onto the body.
function headLavaAt(bot) {
  return isLava(cellAt(bot, 0, 3, 0)) || SIDES.some(([dx, dz]) => isLava(cellAt(bot, dx, 2, dz)))
}
function capLavaAt(bot, dx, dz) {
  return isLava(cellAt(bot, dx, 2, dz)) || isLava(cellAt(bot, dx, 3, dz)) ||
    isLava(cellAt(bot, dx + 1, 2, dz)) || isLava(cellAt(bot, dx - 1, 2, dz)) ||
    isLava(cellAt(bot, dx, 2, dz + 1)) || isLava(cellAt(bot, dx, 2, dz - 1))
}

// Lava behind the above cell (revmux jsf.4-01 minor): breaking above lets it
// flow into the dug cell and on toward the head. lavaNear's ±1 cube covers
// above's other neighbours and capLavaAt covers the cap's whole surround —
// the two-out cell at above height is the gap (hand-dig had it too, but the
// stone ladder reaches the depths where lava sits).
function farLavaAt(bot, dx, dz) {
  return isLava(cellAt(bot, dx * 2, 1, dz * 2))
}

// A dug staircase cycle (9sh hand, jsf.4 pickaxe): the side cell at feet
// level stays as the step to mount, the side cell above it is air or digs
// (by hand, or stone with a pickaxe on hand), the mount head above that is
// air or digs the same way (adv: the 1.8 body stands the mount with its
// head in (dx,2,dz)), no lava in or around the head, none behind the dig,
// and the head has room to jump. Returns the side [dx, dz] or null.
function findDigStepDir(bot, ctx) {
  // vmzq.37: a solid jump head digs first (the buried 1x2 pocket), like the
  // side cells — only when it digs and no lava sits on it.
  const own = cellAt(bot, 0, 2, 0)
  if (solid(own) && (!diggable(bot, own) || headLavaAt(bot))) return null
  let best = null
  let bestCost = Infinity
  for (const [dx, dz] of SIDES) {
    const step = cellAt(bot, dx, 0, dz)
    if (!solid(step)) continue
    const above = cellAt(bot, dx, 1, dz)
    if (above && solid(above) && !diggable(bot, above)) continue
    const cap = cellAt(bot, dx, 2, dz)
    if (cap && solid(cap) && !diggable(bot, cap)) continue
    if (capLavaAt(bot, dx, dz)) continue
    if (farLavaAt(bot, dx, dz)) continue
    // Cheapest side on the stuck ladder (enclosed.js: natural < own < foreign
    // < keep; danger = Infinity, skipped). No ctx: cobble last (revmux jsf.4-01).
    const cells = [above, cap].filter(solid)
    const cost = ctx ? cells.reduce((a, b) => a + stuckCost(bot, ctx, b), 0)
      : cells.some((b) => b.name === 'cobblestone') ? 1 : 0
    if (cost < bestCost) { best = [dx, dz]; bestCost = cost }
  }
  return best
}

// The own-head cell a pickless buried body digs before pillaring through
// it (idkcraft-vmzq.43): the lowest solid of the two cells the 1.8 body
// rises through, or null when there is nothing to dig (pillar_up owns
// free headroom) or the head does not dig. Same gate as findDigStepDir's
// jump head, plus the ore vein a shaft cannot route around (r2): it must
// dig bare-handed via pillarHeadDiggable with no lava sitting on it.
function findDigPillarHead(bot) {
  const head1 = cellAt(bot, 0, 1, 0)
  const head2 = cellAt(bot, 0, 2, 0)
  const cell = solid(head1) ? head1 : (solid(head2) ? head2 : null)
  if (!cell) return null
  if (!pillarHeadDiggable(bot, cell) || headLavaAt(bot)) return null
  return cell
}

// A plain +1 mount (cjq): the side cell at feet level is solid, the cell
// above it is air (never a dig — the dig_step staircase owns dug mounts),
// the head has room to jump, neither cell is lava. Sides read goalward
// first so the mount walks toward the stuck goal, not away. Returns the
// side [dx, dz] or null.
function findHopStepDir(bot, gp) {
  if (solid(cellAt(bot, 0, 2, 0))) return null
  const bp = botPos(bot)
  let gx = 0
  let gz = 0
  if (gp && typeof gp.x === 'number' && bp) {
    gx = Math.sign(gp.x - bp.x)
    gz = Math.sign(gp.z - bp.z)
  }
  const sides = SIDES.slice().sort((a, b) => (b[0] * gx + b[1] * gz) - (a[0] * gx + a[1] * gz))
  for (const [dx, dz] of sides) {
    const step = cellAt(bot, dx, 0, dz)
    if (!solid(step) || isLava(step)) continue
    const above = cellAt(bot, dx, 1, dz)
    if (above && (solid(above) || isLava(above))) continue
    // Headroom after the mount: the head ends two above the step base.
    const head = cellAt(bot, dx, 2, dz)
    if (head && (solid(head) || isLava(head))) continue
    return [dx, dz]
  }
  return null
}

function lavaNearAt(bot) {
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (isLava(cellAt(bot, dx, dy, dz))) return true
      }
    }
  }
  return false
}

function lighthouseWork(bot, ctx) {
  const project = ctx?.castle
  const p = botPos(bot)
  return process.env.BOT_BODY === 'baritone' && ctx?.step === 'castle' && project?.site &&
    castle.isLighthouse(project?.blueprintVersion) && project.phase !== 'complete' &&
    p && castle.onSite(project, p) ? project : null
}

// GoalPlaceBlock stores the intended cell in pos. This is a placement
// target, never a walking destination.
function lighthousePlacementGoal(bot, ctx) {
  if (!lighthouseWork(bot, ctx)) return null
  const goal = bot.pathfinder?.goal
  const p = goal?.pos
  return goal === ctx.castleGoal && goal instanceof goals.GoalPlaceBlock &&
    p && [p.x, p.y, p.z].every(Number.isFinite) ? { x: p.x, y: p.y, z: p.z } : null
}

function isBasicScaffold(n) {
  return n === 'dirt' || n === 'cobblestone'
}

// The v2 pathfinder is already funded with the castle stone palette. Use
// the same full blocks for direct access, respecting the active list.
function isScaffoldName(n, bot, ctx) {
  if (isBasicScaffold(n)) return true
  if (!castle.isStone(n) || !lighthouseWork(bot, ctx)) return false
  if (castle.LIGHTHOUSE_MATERIALS.white_stripe.preferred.includes(n)) return false
  const ids = bot.pathfinder?.movements?.scafoldingBlocks
  return !Array.isArray(ids) || ids.includes(bot.registry?.itemsByName?.[n]?.id)
}

function availableScaffold(bot, ctx, name) {
  if (!isScaffoldName(name, bot, ctx)) return 0
  const count = countItems(bot, (n) => n === name)
  const carried = isBasicScaffold(name) ? 0 : (ctx.castleCarry?.items || []).reduce((n, it) => n + (it.name === name ? it.count : 0), 0)
  return Math.max(0, count - carried)
}

function scaffoldCount(bot, ctx) {
  let count = countItems(bot, isBasicScaffold)
  if (lighthouseWork(bot, ctx)) {
    for (const name of castle.STONE_ITEMS) if (!isBasicScaffold(name)) count += availableScaffold(bot, ctx, name)
  }
  return count
}

// Scaffold already in hand: the apply path skips the equip wait (and the
// look wait when aiming down the same column, i.e. every block after the
// first), so L drops to send + tick-align and a +100 ms issue would apply
// before the feet exit the cell (round-2 minor: rig +100 2/3, the refusal
// applied at +102). Best-effort: a false negative just keeps +0.6.
function heldScaffold(bot, ctx) {
  try {
    const h = bot && bot.heldItem
    if (!h || typeof h.name !== 'string' || (typeof h.count === 'number' && h.count <= 0)) return false
    // Keep the fast trigger consistent with the stack we actually equip.
    return isBasicScaffold(h.name) || (availableScaffold(bot, ctx, h.name) > 0 && countItems(bot, isBasicScaffold) === 0)
  } catch (_) { return false }
}

// Latency-adaptive trigger height (round-3): slow path (equip + look
// waits, L ~100-300) fires from +0.6 so the apply lands before the feet
// return (~+410); fast path (in hand, L ~ send + align) fires from +0.9
// so the apply lands after the feet exit (+154). Same-tick fall-through
// forces the re-jump guard below to use this same height.
function pillarTriggerDy(bot, ctx) {
  return heldScaffold(bot, ctx) ? PILLAR_FAST_DY : PILLAR_ISSUE_DY
}

function findScaffoldItem(bot, ctx) {
  let items = []
  try {
    items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
  } catch (_) { return null }
  if (!Array.isArray(items)) return null
  const available = items.filter((i) => i && typeof i.name === 'string' && (typeof i.count !== 'number' || i.count > 0))
  return available.find((i) => isBasicScaffold(i.name)) || available.find((i) => availableScaffold(bot, ctx, i.name) > 0) || null
}

const TOWER_AIR_TICKS = 5
const TOWER_HOVER_SPEED = 0.08
const TOWER_FOOTHOLD_COOLDOWN_MS = 30000

// Feet are air when standing normally. For this fallback both the live
// grounded flag and the loaded block immediately below must show no floor.
function towerAirborne(bot, ctx) {
  return !!lighthouseWork(bot, ctx) && bot.entity?.onGround === false &&
    /^((cave|void)_)?air$/.test(cellAt(bot, 0, -1, 0)?.name || '') &&
    /^((cave|void)_)?air$/.test(cellAt(bot, 0, 0, 0)?.name || '') && !inWater(bot)
}

// Do not steer a fall or jump at its apex. A still hover beside a loaded
// face can be caught by one full block directly below the body.
function towerFoothold(bot, ctx) {
  const v = bot.entity?.velocity
  if (!towerAirborne(bot, ctx) || !v || ![v.x, v.y, v.z].every(Number.isFinite) ||
      Math.hypot(v.x, v.y, v.z) > TOWER_HOVER_SPEED || lavaNearAt(bot)) return null
  const bp = botPos(bot)
  const pos = new Vec3(Math.floor(bp.x), Math.floor(bp.y) - 1, Math.floor(bp.z))
  if (pillarProtected(ctx, pos) || litter.planned(ctx, pos, null, 'lighthouse-access') || cellOccupied(bot, pos.x, pos.y, pos.z) ||
      cellOccupiedByMob(bot, pos.x, pos.y, pos.z)) return null
  for (const [dx, dy, dz] of [[0, -1, 0], ...SIDES.map(([x, z]) => [x, 0, z])]) {
    const ref = cellAt(bot, dx, dy - 1, dz)
    if (!ref || ref.boundingBox !== 'block' || isInteractRef(ref.name)) continue
    // Collision shapes are available in the live bridge. Full cubes keep
    // an edge click from ending on the wrong side of a partial block.
    if (Array.isArray(ref.shapes) && !ref.shapes.some((s) => s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 1 && s[4] === 1 && s[5] === 1)) continue
    return { pos, ref, face: new Vec3(-dx, -dy, -dz) }
  }
  return null
}

function towerPlaceGuard(bot, ctx, rec, st, project, item) {
  const owner = ctx.body?.owner
  const gen = stepGen(ctx)
  const dimension = bot.game?.dimension
  return () => ctx.recovery === rec && rec.st === st && ctx.body?.owner === owner && stepGen(ctx) === gen &&
    bot.game?.dimension === dimension && lighthouseWork(bot, ctx) === project && !ctx.paused &&
    !ctx.unstickNoEdit && bot.heldItem?.name === item.name
}

function towerAirRun(bot, ctx, rec, st, bp) {
  const project = lighthouseWork(bot, ctx)
  if (!project || ctx.paused || ctx.unstickNoEdit) return 'failed:preempted'
  if (!st.air) st.air = { startY: bp.y, hover: null, ticks: 0 }
  const air = st.air
  const support = cellAt(bot, 0, -1, 0)
  if (bot.entity.onGround === true && ((bp.y < air.startY - 0.25 && solid(support)) ||
      (air.pos && Math.floor(bp.y) === air.pos.y + 1 && support?.name === air.item &&
       Math.floor(bp.x) === air.pos.x && Math.floor(bp.z) === air.pos.z))) return 'done'
  if (air.error) return 'failed:place-error'
  if (++air.ticks > TOWER_AIR_TICKS) return 'failed:no-progress'
  if (air.pos) return 'running'
  const target = towerFoothold(bot, ctx)
  if (!target) { air.hover = null; return 'running' }
  const last = ctx.towerFoothold
  if (ctx.towerPlacement || (last?.dimension === bot.game?.dimension && last?.pos.equals(target.pos) &&
      Date.now() - last.at < TOWER_FOOTHOLD_COOLDOWN_MS)) return 'failed:no-progress'
  if (!air.hover || air.hover.distanceTo(bp) > 0.1) {
    air.hover = new Vec3(bp.x, bp.y, bp.z)
    return 'running' // two still samples, not a jump apex
  }
  const item = heldScaffold(bot, ctx) ? bot.heldItem : findScaffoldItem(bot, ctx)
  if (!item) return 'failed:no-scaffold'
  if (typeof bot.placeBlock !== 'function') return 'failed:no-reference'
  air.pos = target.pos
  air.item = item.name
  const ownsClick = towerPlaceGuard(bot, ctx, rec, st, project, item)
  const attempt = { pos: target.pos, name: item.name, dimension: bot.game?.dimension }
  const current = () => {
    if (!ownsClick() || air.ticks > TOWER_AIR_TICKS || (ctx.towerPlacement && ctx.towerPlacement !== attempt)) return false
    const next = towerFoothold(bot, ctx)
    return !!next && next.pos.equals(target.pos) && next.face.equals(target.face)
  }
  void (async () => {
    try {
      if (typeof bot.equip === 'function') await bot.equip(item, 'hand')
      if (!current()) { air.error = true; return }
      await bot.placeBlock(target.ref, target.face, { canPlace: () => {
        if (!current()) return false
        ctx.towerPlacement = attempt
        ctx.towerFoothold = { pos: attempt.pos, dimension: attempt.dimension, at: Date.now() }
        return true
      } })
    } catch (e) { air.error = true; st.placeErr = shortErr(e) } finally {
      if (ctx.towerPlacement === attempt) ctx.towerPlacement = null
    }
  })()
  return 'running'
}

// Fire-time rise check (2bh window, lzw timer): the +150 ms jump-start timer
// issues placeBlock only while RISING (vy > 0 past the trigger height),
// never on the fall. Measured jump: +0.42/+0.75/+1.00/+1.17 at
// +50/+100/+150/+200 ms, apex +1.25 at +250 (vy +0.003), feet re-enter the
// cell falling at ~+410. The async issue lands the server apply L later
// (prod L ~100-300: equip + look + tick align — the old +1.0 window's 0/79
// proves L is large, not localhost-small): +150 ms issues apply +250..+450
// with the feet clear, while apex (+250) issues apply up to +550, feet
// back in the cell (self-intersection refusal).
// Deliberately NO vy floor above 0 (round-2): with tick-phase issuance
// 1 Hz ticks against the exact 600 ms jump cycle phase-locked onto 3 fixed
// phases per episode (rig: 15 ticks, zero drift), so any window under
// ~200 ms could miss the whole episode — a vy > 0.1 floor timed out 0/3.
// (Fast-apply race: +100 ms issues refuse when L < 50 applies before the
// feet exit at +154 — happens whenever scaffold is already in hand, prod
// included (every block after the first). pillarTriggerDy answers it: the
// fast path fires from +0.9 instead.)
// A missing velocity (mocks) reads as inside the window.
function risingWindow(bot) {
  try {
    const v = bot && bot.entity && bot.entity.velocity
    if (!v || typeof v.y !== 'number') return true
    return v.y > 0
  } catch (_) { return true }
}

// Dig with the right tool: pillar_up leaves scaffold in hand, and digging
// stone bare-handed takes ~7.5 s instead of ~1 s (revmux 01 body-1). Same
// bestHarvestTool pattern as forage.js; a missing tool reads as "dig with
// whatever is in hand".
function digTool(bot, cell) {
  try {
    if (bot.pathfinder && typeof bot.pathfinder.bestHarvestTool === 'function') return bot.pathfinder.bestHarvestTool(cell) || null
  } catch (_) { /* tool best-effort */ }
  return null
}

// One log-safe token from a place error: the prod line carries err= so the
// next session review sees WHY the server refused, not just that it did.
function shortErr(e) {
  const m = e && typeof e.message === 'string' ? e.message : String(e)
  return m.split('\n')[0].trim().replace(/\s+/g, '_').slice(0, 80) || 'unknown'
}

function hasPickaxe(bot) {
  return countItems(bot, (n) => n.endsWith('_pickaxe')) > 0
}

function setJump(bot, on) {
  try {
    if (typeof bot.setControlState === 'function') bot.setControlState('jump', !!on)
  } catch (_) { /* control best-effort */ }
}

function setForward(bot, on) {
  try {
    if (typeof bot.setControlState === 'function') bot.setControlState('forward', !!on)
  } catch (_) { /* control best-effort */ }
}

function setBack(bot, on) {
  try {
    if (typeof bot.setControlState === 'function') bot.setControlState('back', !!on)
  } catch (_) { /* control best-effort */ }
}

// --- stuck facts ---

function recoverFacts(bot, ctx, state, target) {
  const bp = botPos(bot)
  const stuck = (ctx && ctx.stuck) || {}
  const gp = stuck.goal || (lighthouseWork(bot, ctx) && (stuck.towerGoal || ctx?.recovery?.towerGoal || lighthousePlacementGoal(bot, ctx))) || (target && target.position) || null
  let goalDy = 0
  let goalDist = null
  if (gp && typeof gp.x === 'number' && typeof gp.y === 'number' && typeof gp.z === 'number' && bp) {
    goalDy = Math.round(gp.y - bp.y)
    goalDist = Math.round(Math.hypot(gp.x - bp.x, gp.y - bp.y, gp.z - bp.z))
  }
  const sides = scanSides(bot)
  let playerOnline = false
  let playerDist = null
  let playerName = (target && target.username) || ((ctx && ctx.lead && ctx.lead.by) || null)
  try {
    const roster = worker.players(bot)
    for (const key of Object.keys(roster)) {
      playerOnline = true
      const ent = roster[key] && roster[key].entity
      if (ent && ent.position && bp) {
        const d = Math.hypot(ent.position.x - bp.x, ent.position.y - bp.y, ent.position.z - bp.z)
        if (playerDist === null || d < playerDist) {
          playerDist = d
          playerName = (roster[key] && roster[key].username) || key
        }
      }
    }
  } catch (_) { /* roster best-effort */ }
  const rec = ctx && ctx.recovery
  const towerAir = towerAirborne(bot, ctx)
  const foot = bp && new Vec3(Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z))
  const flatFill = !!ctx?.flat && ctx.body?.owner === 'recover' && sides.walls === 4 && apronExit.flatFill(bot, ctx, foot)
  return {
    flatFill,
    by: stuck.by || 'unknown',
    goalDy,
    goalDist,
    scaffold: scaffoldCount(bot, ctx),
    towerAir,
    towerFoothold: towerAir && !!towerFoothold(bot, ctx),
    pickaxe: hasPickaxe(bot),
    bucket: countBuckets(bot),
    water: inWater(bot),
    bankStep: !!stuck.goal && rec?.action !== 'bank_step' && !rec?.tries?.some(attempt => attempt.action === 'bank_step') &&
      !!findBankStep(bot, ctx, stuck.goal),
    headBlocked: headBlockedAt(bot),
    ownHeadBlocked: ownHeadBlockedAt(bot),
    throughBlocked: throughBlockedAt(bot, stuck.goal),
    // The deny predicates the runs apply, asked up front so the menu never
    // offers an action the run would refuse (prod bot3/bot4 2026-11-19).
    throughDeny: ctx ? deny(bot, ctx, throughCell(bot, stuck.goal)) : null,
    headDeny: ctx ? deny(bot, ctx, solid(cellAt(bot, 0, 1, 0)) ? cellAt(bot, 0, 1, 0) : cellAt(bot, 0, 2, 0)) : null,
    pillarDeny: foot && !flatFill ? pillarProtected(ctx, towerAir ? foot.offset(0, -1, 0) : foot) : null,
    digStep: findDigStepDir(bot, ctx),
    hopStep: findHopStepDir(bot, gp),
    digPillar: findDigPillarHead(bot) != null,
    walls: sides.walls,
    pit: pitAt(bot),
    boxed: boxedIn(bot),
    feetSolid: solid(cellAt(bot, 0, 0, 0)),
    // water_up (jsf.2): a climbable pour combo (high shaft pour with a clear
    // swim lane + a dry ledge pour above its spread) and a 2-high wall beside
    // the body (the bead's one-side pit gate — jsf.3's 2-side pit reads false
    // in 1-wide open shafts, the proven geometry). Scanned like digStep /
    // hopStep: decide-time only, never per tick.
    // neuc.34: or from a floor stand a few walks away (the run walks there).
    combo: !!findCombo(bot) || !!findComboStand(bot),
    // i1cw: a swimmable player-made fall the body already stands in (the
    // wet climber — water_up above is dry-only). Scanned like combo:
    // decide-time only, never per tick.
    fall: !!findWaterfall(bot),
    wall2: wall2At(bot),
    freeSides: sides.free,
    shuffleOut: recoverShuffleBanned(ctx, 'sidestep'),
    lavaNear: lavaNearAt(bot),
    playerOnline,
    playerDist: playerDist === null ? null : Math.round(playerDist),
    playerName,
    stuckTicks: (ctx && ctx.stuckTicks) || 0,
    resetsStuck: (ctx && ctx.stuckResets) || 0,
    resetsPlaceError: (ctx && ctx.placeErrors) || 0,
    placeError: !!(ctx && ctx.recovery && ctx.recovery.placeError),
    last: rec && rec.last ? `${rec.last.action}:${rec.last.outcome}` : 'none',
  }
}

function deny(bot, ctx, b) {
  try { return b && solid(b) ? stuckRefusal(bot, ctx, b) : null } catch (_) { return null }
}

function stuckBucket(n) {
  return n < 10 ? 'fresh' : n < STUCK_TICKS_ENTRY ? 'long' : 'very-long'
}

// Canonical facts text, ALSO the model state and the ask dedup key: bucket
// words, not raw counters (iwb lesson) — raw stuck_ticks would re-ask every
// tick while the bot stands still.
function recoverText(facts) {
  const dy = facts.goalDy >= 2 ? 'high' : facts.goalDy <= -2 ? 'low' : 'level'
  const dist = facts.goalDist === null ? 'none' : String(facts.goalDist)
  const player = !facts.playerOnline ? 'none' : facts.playerDist === null ? 'far' : facts.playerDist <= NEAR_PLAYER ? 'near' : 'far'
  // shuf=out rides only the done-banned episodes (i4wm): the model input
  // and every pinned literal stay byte-identical until the guard fires.
  const shuf = facts.shuffleOut ? ' shuf=out' : ''
  return `stuck=${stuckBucket(facts.stuckTicks)} goal=${dy} dist=${dist} ` +
    `scaffold=${facts.scaffold} pickaxe=${facts.pickaxe ? 'yes' : 'no'} bucket=${(facts.bucket || 0) >= 2 ? 'yes' : 'no'} water=${facts.water ? 'yes' : 'no'} ` +
    `head=${facts.headBlocked ? 'blocked' : 'free'} walls=${facts.walls} pit=${facts.pit ? 'yes' : 'no'} player=${player}${shuf} ` +
    `resets=${facts.resetsStuck}/${facts.resetsPlaceError} last=${facts.last}`
}

// FSM reserve and disagreement reference (bead order verbatim): climb when
// the goal is above, else sidestep, else dig through, else call, else wait.
// wait is always feasible so this always returns a menu member. Escalation,
// not repetition (prod 2026-09-23: 28 of 35 repeat wedges at the same spot):
// after a failure the just-failed primitive yields to the next feasible one
// (the model sees the same signal via last=<action>:<outcome> in the facts).
function recoverFsm(facts, names) {
  const ok = new Set(Array.isArray(names) ? names : [])
  let failed = null
  const m = /^(bank_step|pillar_up|dig_up|waterfall_up|water_up|dig_pillar|dig_step|hop_step|sidestep|dig_through|wait|call_player):failed/.exec((facts && facts.last) || '')
  if (m && ok.size > 1) failed = m[1]
  const pick = (n) => n !== failed && ok.has(n)
  if (pick('bank_step')) return 'bank_step'
  if ((facts.flatFill || facts.towerFoothold || facts.goalDy >= 2 || pitClimb(facts)) && pick('pillar_up')) return 'pillar_up'
  if ((facts.goalDy >= 2 || pitClimb(facts)) && pick('dig_up')) return 'dig_up'
  // jsf.2: buckets climb water after the scaffold/pickaxe climbers (a pillar
  // is cheaper and cannot lose the kit). High goal, or a hemmed body beside
  // a 2-high wall with the goal far away (jsf.6: the pitClimb arm with the
  // wall2 gate — one formula, not two) — never a known NEAR level goal:
  // the climb is a one-way door (4jr: the goal sits inside the pit, height
  // gained is never given back), and hop/sidestep own the level case.
  if ((facts.goalDy >= 2 || pitClimb(facts, facts.wall2)) && pick('water_up')) return 'water_up'
  // i1cw: the wet climber rides the same high-goal/hemmed gate (water_up is
  // dry-only, so the two never compete — one of them is always infeasible).
  if ((facts.goalDy >= 2 || pitClimb(facts, facts.wall2)) && pick('waterfall_up')) return 'waterfall_up'
  // vmzq.43: the pickless boxed climb — one head dig plus a pillar per
  // block beats the staircase's three digs plus a mount below, so it goes
  // first. The boxed goal-less arm answers the buried castle raise
  // (goal=level, dist=none: castle goals carry no coords).
  if ((facts.goalDy >= 1 || boxClimb(facts)) && pick('dig_pillar')) return 'dig_pillar'
  // vmzq.37: the hemmed far-goal pit climbs by staircase too (the pitClimb
  // arm of the climbers above) — a pickless buried body has nothing else.
  if ((facts.goalDy >= 2 || pitClimb(facts)) && pick('dig_step')) return 'dig_step'
  // High goal, no climb primitive, enclosed pit, player online: asking beats
  // a sideways shuffle the strict sidestep rule would fail anyway (9sh). In
  // the open (walls < 3) sidestep keeps its turn: walking goalward can still
  // gain and free the wedge, which the fja rule counts as done.
  // vf8e.3: a feasible skill is a climb candidate too (empty set with the
  // flag off: unchanged) — else the page preempts it before its turn below.
  if (facts.goalDy >= 2 && facts.playerOnline && facts.walls >= 3 && pick('call_player') &&
    !ok.has('pillar_up') && !ok.has('dig_up') && !ok.has('water_up') && !ok.has('waterfall_up') && !ok.has('dig_step') &&
    ![...RECOVER_SKILLS].some((n) => ok.has(n))) return 'call_player'
  // Level goal with a mountable +1 next to the body: hopping it beats a
  // sideways shuffle (cjq: the executor wedges on straight +1 steps with
  // path=success, and sidestep displacement just re-queues the same wedge).
  if (Math.abs(facts.goalDy) <= 1 && pick('hop_step')) return 'hop_step'
  if (pick('sidestep')) return 'sidestep'
  // Post-shuffle staircase (i4wm): sidestep looped 3 flat dones in a dry
  // box with a pick on hand, and the level goal gates every climb arm
  // above. Without this the stub falls through to wait and the pit that
  // the guard just diagnosed never digs out (the model path is policy-off
  // alone, so JEV cannot cover it on the rig either). A fail-ban does NOT
  // open this (fail storms keep the legacy fall-through); water and
  // pickless boxes keep theirs too. 4jr stands: no level pillar, digging
  // out only. Reached only past the hop/sidestep lines, so an offerable
  // hop still mounts first and a just-failed hop escalates here, never
  // repeats (the done-ban already bars sidestep from the menu itself).
  if (facts.boxed && !facts.water && facts.pickaxe && facts.shuffleOut && pick('dig_step')) return 'dig_step'
  // vf8e.2: a feasible skill (its own gate is narrow by contract) goes
  // after every hand escape and before the generic fallbacks.
  for (const n of RECOVER_SKILLS) if (pick(n)) return n
  if (pick('dig_through')) return 'dig_through'
  if (pick('call_player')) return 'call_player'
  return 'wait'
}

// One question for the smart model. Short clauses on the fact words,
// exactly like the goal step criteria: every longer variant regressed on
// the stand. Dangerous options are absent by feasibility (lava veto), never
// by instruction — the model only ever sees safe labels.
// Wording validated on the stand (bot/tools/stand-ef3.js): verbs-first v1
// beats the long v0 on laya 5/7 to 4/7 agreement (JEV ties 5/7); all runs
// 7/7 valid labels, disagreements are all safe (wait / call_player).
const RECOVER_INSTRUCTIONS = 'The bot is stuck. Pick one recovery action'
const RECOVER_CRITERIA = {
  bank_step: 'escape: make one usable step at a verified bank while swimming',
  pillar_up: 'climb: goal is high, or in a pit with the goal far away, scaffold on hand, headroom free — jump and place one block under your feet',
  dig_up: 'climb: goal is high, or in a pit with the goal far away, pickaxe on hand — dig above your head and climb',
  water_up: 'climb: goal is high, or in a pit with the goal far away, water bucket on hand — pour water on the wall, swim up the fall, scoop it back',
  waterfall_up: 'climb: goal is high, or in a pit with the goal far away, standing in falling water — swim up the fall, no buckets needed',
  dig_pillar: 'climb: buried with no pickaxe, scaffold on hand — dig the block above your head and pillar up through it',
  dig_step: 'climb: low on blocks, pit wall digs by hand or pickaxe — dig one step and climb out',
  hop_step: 'climb: level goal, solid step with air above — back up and hop one block up, no digging',
  sidestep: 'bypass: a side is open — step sideways around the obstacle',
  dig_through: 'tunnel: pickaxe on hand, no lava near — dig 1-wide 2-tall toward the goal',
  wait: 'wait: the blockage looks temporary — stand still',
  call_player: 'help: a player is online and no escape works — ask the player for a teleport',
}

// Model recovery choice with the FSM as fallback and disagreement
// reference, exactly like goal chooseStep: { action, source, fsm, model }.
// source is only-option (single feasible action, model not asked), fsm (no
// ask method: stub brain or unit tests), <brain source> (model answered) or
// stub-fallback (model consulted and failed: invalid label or error).
async function chooseRecovery(brain, facts, feasible) {
  const names = RECOVER_ORDER.filter((n) => feasible.includes(n))
  const text = recoverText(facts)
  const fsm = recoverFsm(facts, names)
  // The just-failed primitive is out of the MODEL menu (4jr): the FSM
  // already escalates past it, but laya repeated pillar_up to MAX_FAILS.
  // Kept when it is the only option; the FSM fallback below still sees it.
  // Decided on askNames, not names (round-2 minors): a menu shrunk to one
  // answer must not cost a brain call on the tick path.
  const failedM = /^(bank_step|pillar_up|dig_up|waterfall_up|water_up|dig_pillar|dig_step|hop_step|sidestep|dig_through|wait|call_player):failed/.exec((facts && facts.last) || '')
  const unshaped = (failedM && names.length > 1) ? names.filter((n) => n !== failedM[1]) : names
  // y34/duc shaping after the 4jr exclusion: a failed hop/sidestep is
  // already out, so shaping never hides the dig it escalates to. Before
  // the only-option check: a menu shrunk to one answer costs no brain
  // call (round-2 rule). Plus the askMenu call_player rule (82zl fix): the
  // synchronous ask path has no plan-path filter, so the model menu never
  // offers the owner page unless the FSM picks it — a model-picked
  // call_player on the first stuck action is the healthy-pit page regression.
  const askNames = shapeRecoverMenu(unshaped, facts).filter((n) => n !== 'call_player' || fsm === 'call_player')
  if (askNames.length <= 1) return { action: askNames[0] || 'wait', source: 'only-option', fsm, model: null }
  if (!brain || typeof brain.ask !== 'function') return { action: fsm, source: 'fsm', fsm, model: null }
  const model = (brain.source || brain.name || 'model')
  const criteria = {}
  for (const n of askNames) criteria[n] = RECOVER_CRITERIA[n]
  const fail = (reason) => {
    metrics.escalation.inc({ from: model, to: 'fsm', reason })
    return { action: fsm, source: 'stub-fallback', fsm, model }
  }
  try {
    const label = await brain.ask({ state: text, instructions: RECOVER_INSTRUCTIONS, criteria, situation: text })
    // An infeasible label is still a model opinion against the FSM
    // reference: disagree first, then fall back (acceptance: invalid answers
    // disagree in the log).
    if (label !== fsm) {
      // menu= is the asked menu (post-4jr exclusion + y34 shaping), like
      // goal's disagree line — the y34 stand replays prod stuck menus.
      console.error(`brain disagree source=${model} model=${label} fsm=${fsm} reason=stuck menu=${askNames.join(',')} facts=${text}`)
    }
    if (!askNames.includes(label)) return fail('invalid')
    return { action: label, source: model, fsm, model }
  } catch (err) {
    const msg = String((err && err.message) || err)
    const reason = (err && err.name === 'TimeoutError') ? 'timeout'
      : msg.startsWith('jev missing') ? 'invalid'
      : 'error'
    return fail(reason)
  }
}

// --- primitives: one tick each, multi-tick state in ctx.recovery.st ---
// Every primitive returns 'running' | 'done' | 'failed:<reason>'.

// Pillar up: jump, issue ONE placeBlock into the feet cell from a +150 ms
// jump-start timer (lzw — tick phase phase-locks against the 600 ms jump),
// verify. Exactly one placement in flight at a time — parallel
// placeBlock calls into one cell share one server ack and loop forever
// (idkcraft-yvi: 438 place_error, 7.5 min in place).
function pillarUpRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { phase: 'jump', waited: 0, placeInFlight: false, placed: false, placeError: false, startFloor: null })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  const tower = lighthouseWork(bot, ctx)
  if (st.air || (st.startFloor === null && towerAirborne(bot, ctx))) return towerAirRun(bot, ctx, rec, st, bp)
  // Runtime veto double-check: feasibility said yes, the world may disagree.
  if (!rec.exactFill && !(tower && (st.placeInFlight || st.placed)) && scaffoldCount(bot, ctx) === 0) { setJump(bot, false); return 'failed:no-scaffold' }
  // The veto guards the rise only (vmzq.43 r2): once the body is past the
  // start floor — a placed pillar underfoot, or a mid-air sample past it —
  // the new head is rock by construction in a sealed mass, and vetoing
  // there fails a working climb. Open-air pillars never read a blocked
  // risen head, so their ticks keep the exact old gate.
  const risen = st.startFloor !== null && Math.floor(bp.y) > st.startFloor
  if (!risen && headBlockedAt(bot)) { setJump(bot, false); return 'failed:head-blocked' }
  if (st.startFloor === null) {
    st.startFloor = Math.floor(bp.y)
    st.solidAtStart = solid(cellAt(bot, 0, 0, 0))
    if (tower) st.towerColumn = { x: Math.floor(bp.x), z: Math.floor(bp.z) }
  }
  if (st.phase === 'jump') {
    // Descending floor anchor (cm0.2): the cycle may arm mid-flight — an
    // approach jump still airborne when stuck fires (prod 09:36:48 armed at
    // +0.8 with feet=air; the 5 s place silence followed). A first tick
    // that samples the body a block too high parks the trigger above the
    // apex and the cycle jumps to no-apex (rig 3/3). Follow the body down;
    // never up (a rise is the jump the timer is timing). A grounded sample
    // below re-seeds at once; airborne samples need two in a row (1 Hz
    // ticks phase-lock against the 600 ms hop and can miss the ~50 ms
    // grounded window between bunny-hops, but a single correction blip is
    // not a landing).
    if (st.startFloor !== null && Math.floor(bp.y) < st.startFloor) {
      st.belowFloor = (st.belowFloor || 0) + 1
      if ((bot.entity && bot.entity.onGround) || st.belowFloor >= 2) {
        st.startFloor = Math.floor(bp.y)
        st.solidAtStart = solid(cellAt(bot, 0, 0, 0))
        st.belowFloor = 0 // every re-seed needs its own confirmation
      }
    } else {
      st.belowFloor = 0
    }
    // The timer owns issuance; jump-phase ticks only hold jump and the
    // no-apex budget. Armed once per cycle (the re-jump guard below resets
    // the flags so a fresh cycle arms a fresh timer).
    if (!st.timerArmed) {
      st.timerArmed = true
      st.jumpAt = Date.now()
      st.armedAt = st.jumpAt
      try {
        const t = setTimeout(() => firePillarTimer(bot, ctx, st), PILLAR_ISSUE_MS)
        if (t && typeof t.unref === 'function') t.unref()
      } catch (_) { /* timer best-effort */ }
    }
    setJump(bot, true)
    if (++st.waited > APEX_TIMEOUT_TICKS) { setJump(bot, false); return 'failed:no-apex' }
    return 'running'
  }
  if (st.placed) {
    if (st.solidAtStart) return 'failed:occupied'
    if (tower && st.towerColumn && (Math.floor(bp.x) !== st.towerColumn.x || Math.floor(bp.z) !== st.towerColumn.z)) return 'failed:no-progress'
    if (tower && (bot.entity.onGround !== true || bp.y < st.startFloor + 1)) {
      return (st.landingTicks = (st.landingTicks || 0) + 1) > TOWER_AIR_TICKS ? 'failed:no-progress' : 'running'
    }
    // Verify the block is really there before claiming done: the target is
    // the feet cell we jumped from (startFloor), whatever floor we read now.
    const placed = cellAt(bot, 0, st.startFloor - Math.floor(bp.y), 0)
    return solid(placed) && (!st.access || placed.name === st.access.name) ? 'done' : 'failed:no-place'
  }
  if (st.placeError) return 'failed:place-error'
  if (st.syncFail) return 'failed:' + st.syncFail
  if (st.placeInFlight) return 'running'
  // Fell below the issue height with a stale place phase and nothing in
  // flight (knockback): jump again and re-arm. The timer issues atomically
  // with the transition, so a live episode rarely lands here — the guard
  // matches pillarTriggerDy, and no-self-intersection comes from apply
  // timing (see risingWindow), not from this line.
  if (bp.y < st.startFloor + pillarTriggerDy(bot, ctx) - 0.01) {
    st.phase = 'jump'; st.waited = 0; st.timerArmed = false; st.jumpAt = null; st.armedAt = null
    return 'running'
  }
  const reason = issuePillarPlace(bot, ctx, st)
  if (reason) return 'failed:' + reason
  return 'running'
}

// Physics-timed issue (lzw): fire placeBlock ~150 ms after jump start with
// a FRESH height/velocity read at fire time, not on tick phase. The 1 Hz
// tick against the exact 600 ms jump cycle phase-locks onto 3 fixed phases
// per episode (rig: 15 ticks, zero drift), so a tick-phase trigger can miss
// the ~150 ms rise window the whole episode; the timer cannot. A fire-time
// miss re-arms every 50 ms — ceiling: the feet re-enter the cell falling
// at ~+410 (rig +450 refused 3/3), so re-arms stop at +300 past liftoff
// and even a slow-path apply (L ~100-300) lands before the return. The
// ceiling is liftoff-anchored: while the body is still at the start height
// the 600 ms cycle hasn't begun (stall at cycle start — rig: a jump that
// left 750 ms late), so the clock slides instead of burning and a held
// jump issues into the next rise. Absolute patience per arm is 5 s (a stall
// past that yields; with no ticks — quit — nothing re-arms and the chain
// ends instead of polling a dead bot). A dead chain always yields: the
// next jump-phase tick arms a fresh timer, so a later rise still issues
// instead of jumping to no-apex (a mid-air arm catches apex/fall only).
// Stale timers (the episode chained or released under us) only ever return.
function firePillarTimer(bot, ctx, st) {
  try {
    if (!st || !ctx || ctx.recovery == null || ctx.recovery.st !== st) return
    if (st.phase !== 'jump' || st.placed || st.placeInFlight || st.placeError || st.syncFail) return
    const bp = botPos(bot)
    if (!bp || st.startFloor === null) return
    if (bp.y >= st.startFloor + pillarTriggerDy(bot, ctx) && risingWindow(bot)) {
      st.phase = 'place'
      setJump(bot, false)
      const reason = issuePillarPlace(bot, ctx, st)
      if (reason) st.syncFail = reason
      return
    }
    const now = Date.now()
    if (bp.y < st.startFloor + PILLAR_LIFTOFF_DY) st.jumpAt = now
    if (now - (st.jumpAt || 0) < PILLAR_ISSUE_LAST_MS && now - (st.armedAt || st.jumpAt || 0) < PILLAR_STALL_MS) {
      try {
        const t = setTimeout(() => firePillarTimer(bot, ctx, st), PILLAR_REARM_MS)
        if (t && typeof t.unref === 'function') t.unref()
      } catch (_) { /* timer best-effort */ }
    } else {
      st.timerArmed = false
    }
  } catch (_) { /* timer best-effort */ }
}

// Yard-ring/apron pillar guard, shared by the place issue and the menu fact.
// Lifted where the pillar is a real escape: enclosed (src/enclosed.js or the
// recover dead-end escalation) or the live reach window's access build; the
// placement is tracked (trackPlaced) and the castle sweep removes it.
function pillarProtected(ctx, cell) {
  if (!ctx || ctx.enclosedUntil > Date.now()) return null
  if (!(ctx.step === 'castle' && ctx.castle?.phase === 'complete') && reach.nearTarget(ctx, cell)) return null
  return ((ctx.castle && castle.yardRing(ctx.castle, cell)) || castle.inCastleApron(ctx, cell)) ? 'place-protected' : null
}

// Goalward cell dig_through would dig first (null = nothing solid there).
function throughCell(bot, goal) {
  try {
    const bp = botPos(bot)
    if (!bp || !goal || typeof goal.x !== 'number' || typeof goal.z !== 'number') return null
    const dx = goal.x - bp.x
    const dz = goal.z - bp.z
    if (dx === 0 && dz === 0) return null
    const step = Math.abs(dx) >= Math.abs(dz) ? [Math.sign(dx), 0] : [0, Math.sign(dz)]
    const feet = cellAt(bot, step[0], 0, step[1])
    const head = cellAt(bot, step[0], 1, step[1])
    return solid(feet) ? feet : solid(head) ? head : null
  } catch (_) { return null }
}

// Synchronous half of the place issue, shared by the jump-start timer and
// the tick path: finds the reference, equips scaffold, starts the async
// placement. Returns a fail reason, or null once the async issue is in
// flight (or an already-solid cell verified instead). Never throws.
function issuePillarPlace(bot, ctx, st) {
  const bp = botPos(bot)
  if (!bp) return 'no-pos'
  if (st.towerColumn && (Math.floor(bp.x) !== st.towerColumn.x || Math.floor(bp.z) !== st.towerColumn.z)) return 'no-progress'
  // Already solid (a twin call, an earlier cycle): verify instead of
  // stacking a second placement into the cell (the yvi loop).
  // Partial blocks (stairs/slabs) solid at jump start must not count as placed.
  if (!st.solidAtStart && solid(cellAt(bot, 0, st.startFloor - Math.floor(bp.y), 0))) { st.placed = true; return null }
  if (st.solidAtStart) return 'occupied'
  // Reference: a solid neighbour of the feet cell, ground below first.
  const fx = Math.floor(bp.x)
  const fz = Math.floor(bp.z)
  const fy = st.startFloor
  const refs = [
    { d: [0, -1, 0], f: [0, 1, 0] },
    { d: [1, 0, 0], f: [-1, 0, 0] },
    { d: [-1, 0, 0], f: [1, 0, 0] },
    { d: [0, 0, 1], f: [0, 0, -1] },
    { d: [0, 0, -1], f: [0, 0, 1] },
  ]
  let ref = null
  let face = null
  for (const r of refs) {
    const c = cellAt(bot, fx - Math.floor(bp.x) + r.d[0], fy - Math.floor(bp.y) + r.d[1], fz - Math.floor(bp.z) + r.d[2])
    if (solid(c)) { ref = c; face = new Vec3(r.f[0], r.f[1], r.f[2]); break }
  }
  if (!ref || typeof bot.placeBlock !== 'function') return 'no-reference'
  // Yard ring (idkcraft-g0z.44): no pillar beside the castle fence — a
  // 1-high block there is a mob foothold over it. An honest fail like
  // place-error: the menu falls through, shelter digs in, the spot bans
  // (noteRecoverFail); not episode-latched, so walking out of the yard
  // re-enables the pillar. A moat pit (y < site.y) is below the ring.
  // g0z.63: the apron of every known complete castle refuses alike.
  const cell = { x: fx, y: fy, z: fz }
  // Enclosed (src/enclosed.js): getting out beats the yard-ring foothold rule.
  const prot = pillarProtected(ctx, cell)
  const flat = ctx.recovery?.flatFill
  const validFlat = () => ctx.body?.owner === 'recover' && ctx.flat === flat.order && bot.game?.dimension === flat.dim &&
    fx === flat.x && fy === flat.y && fz === flat.z && apronExit.flatFill(bot, ctx, cell)
  if (flat ? !validFlat() : prot && !apronExit.allowed(bot, ctx, cell)) return 'place-protected'
  const tower = lighthouseWork(bot, ctx)
  if (tower && litter.planned(ctx, cell, null, 'lighthouse-access')) return 'place-protected'
  // Equip first: mineflayer throws 'must be holding an item to place' on
  // an empty hand and the server refuses a held tool (prod 2026-09-27: 67
  // pillar_ups, 0 placed). Prefer the held stack: the fast trigger
  // assumed its instant apply, while findScaffoldItem returns main
  // inventory first and would pay a window move (round-3 core-1/body-2).
  // The count gate in pillarUpRun already vetoed an empty stock; this
  // covers an inventory that changed mid-jump.
  const exact = ctx.recovery?.exactFill
  const item = exact ? bot.inventory.items().find(i => i.name === exact.name) :
    heldScaffold(bot, ctx) ? bot.heldItem : findScaffoldItem(bot, ctx)
  if (!item) { setJump(bot, false); return 'no-scaffold' }
  const attempt = tower ? { pos: cell, name: item.name, dimension: bot.game?.dimension } : null
  const ownsClick = tower && towerPlaceGuard(bot, ctx, ctx.recovery, st, tower, item)
  const valid = () => {
    if (!ownsClick() || (ctx.towerPlacement && ctx.towerPlacement !== attempt)) return false
    const p = botPos(bot)
    const support = bot.blockAt(ref.position)
    return p && Math.floor(p.x) === fx && Math.floor(p.z) === fz && p.y >= fy + PILLAR_ISSUE_DY - 0.01 &&
      p.y <= fy + 1.5 && (p.y >= fy + 1 || risingWindow(bot)) &&
      solid(support) && !isInteractRef(support.name) &&
      /^((cave|void)_)?air$/.test(cellAt(bot, 0, fy - Math.floor(p.y), 0)?.name || '') &&
      !pillarProtected(ctx, cell) && !litter.planned(ctx, cell, item.name, 'lighthouse-access')
  }
  st.placeInFlight = true
  void (async () => {
    try {
      if (typeof bot.equip === 'function') await bot.equip(item, 'hand')
      if (tower && !exact) {
        if (!valid()) { st.syncFail = 'preempted'; return }
        await bot.placeBlock(ref, face, { canPlace: () => {
          if (!valid()) return false
          ctx.towerPlacement = st.access = attempt
          return true
        } })
      } else if (prot || flat || exact) {
        const fill = { ...cell, name: item.name, dim: bot.game.dimension }
        const canPlace = () => {
          const p = botPos(bot)
          const matches = exact && ctx.recovery?.exactFill === exact && ctx.scars?.includes(exact) &&
            exact.cause === 'escape' && exact.dim === fill.dim && exact.x === fx && exact.y === fy && exact.z === fz &&
            bot.heldItem?.name === exact.name && cellAt(bot, 0, fy - Math.floor(p.y), 0)?.name === 'air' &&
            solid(bot.blockAt(ref.position)) && !cellOccupiedByPlayer(bot, fx, fy, fz, true) && !cellOccupiedByMob(bot, fx, fy, fz)
          return ctx.recovery?.st === st && Math.floor(p.x) === fx && Math.floor(p.z) === fz &&
            p.y >= fy + PILLAR_ISSUE_DY && p.y <= fy + 1.5 && (p.y >= fy + 1 || risingWindow(bot)) &&
            face.y === 1 && bot.game.dimension === fill.dim &&
            (exact ? matches : isBasicScaffold(item.name) && (flat ? bot.heldItem?.name === item.name && validFlat() : apronExit.allowed(bot, ctx, cell)))
        }
        if (!canPlace()) { st.syncFail = 'preempted'; return }
        ctx.apronFill = fill
        try {
          await bot.placeBlock(ref, face, { canPlace })
          // trackPlaced also feeds the castle sweep above yard height.
          // A confirmed hillside fill is ground, not an access pillar.
          const k = `${fx},${fy},${fz}`
          ctx.placedByBot?.delete(k)
          ctx.placedNames?.delete(k)
          console.log(`apron escape filled=${fx},${fy},${fz} block=${item.name}`)
        } finally { if (ctx.apronFill === fill) ctx.apronFill = null }
      } else await bot.placeBlock(ref, face)
      st.placed = true
      recoverNote(ctx, 'pillar')
    } catch (e) { st.placeError = true; st.placeErr = shortErr(e) } finally {
      st.placeInFlight = false
      if (attempt && ctx.towerPlacement === attempt) ctx.towerPlacement = null
    }
  })()
  return null
}

// Dig in (idkcraft-ed88): the shelter fallback with no scaffold (respawn
// at world spawn with an empty kit). Hand-dig DIG_IN_DEPTH cells straight
// down, then cap the cell above the head with a dug dirt block — a closed
// 1x1 pit in ~5 s with no items. Three deep, not two: the cap needs a solid
// side neighbour as its placement reference, and on flat ground only the
// ground layer (floor0-1) has one. Not a stuck-menu action — the shelter
// step drives it and owns st. A dig the hazard/type checks refuse ends the
// descent where it is (cap attempt from there); refused at the top it fails.
const DIG_IN_DEPTH = 3
const DIG_IN_STEER_TICKS = 4 // edge-hanging (bbox on a neighbour): walk to the cell centre
const DIG_IN_STEP_MS = 150 // forward pulse per steer tick (~0.3-0.5 block)
const DIG_IN_CAP_WAIT_TICKS = 3 // dug drops reach the inventory ~0.5 s after the break
// Stone stance (rig: the world-spawn respawn stands on bare stone, grass
// patches 6-8 blocks off and a few blocks up): nearest hand-dig column
// within DIG_IN_SCAN_R, DIG_IN_SCAN_DY up or down.
const DIG_IN_SCAN_R = 8
const DIG_IN_SCAN_DY = 4
const DIG_IN_WALK_TICKS = 15
function digInHazard(bot, ox, dy, oz) {
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const c = cellAt(bot, ox + dx, dy, oz + dz)
      if (isLava(c) || isWater(c)) return true
    }
  }
  return false
}
// Why the column whose feet cell sits at (ox, oy, oz) from the body's feet
// cannot take the next dig, or null. fresh = nothing dug yet (water at the
// body then means a riverbed: never dig in under water).
// A fresh column must take the whole descent (rig: a grass skin over stone
// dug 1 deep and capped nothing): all DIG_IN_DEPTH cells hand-dig. Deeper
// steps re-check the next cell only. The reach check (canDigBlock) is for
// the cell right under the body; scan cells are judged by name. extra: the
// phantom descent starts a pillar-cell above normal, so its fresh column
// takes one more cell — the cap then lands at ground level against dirt
// walls instead of in the open pillar cell (no-cap-ref). Walk targets are
// ground columns and always veto at the normal depth.
function digInVeto(bot, ctx, ox, oy, oz, fresh, extra = 0, estate) {
  const n = fresh ? DIG_IN_DEPTH + (extra | 0) : 1
  if (fresh && process.env.BOT_BODY === 'baritone' && ctx?.castle?.fleetProject && ctx.castle.phase === 'complete') {
    const p = botPos(bot)
    if (!p || castle.apronOf(ctx.castle, { x: p.x + ox, y: p.y + oy, z: p.z + oz })) return 'protected'
  }
  if (fresh && estate) {
    const p = botPos(bot)
    if (!p || !estate(new Vec3(Math.floor(p.x) + ox, Math.floor(p.y) + oy + 2 - n, Math.floor(p.z) + oz))) return 'protected'
  }
  for (let k = 1; k <= n; k++) {
    const c = cellAt(bot, ox, oy - k, oz)
    const here = ox === 0 && oz === 0 && k === 1
    const nameOk = !!c && typeof c.name === 'string' && (HAND_DIG.has(c.name) || c.name.endsWith('_leaves'))
    if (!(here ? handDiggable(bot, c) : nameOk)) return 'undiggable:' + ((c && c.name) || 'none')
    if (c && isGravityName(c.name)) return 'gravity-dig' // sand/gravel slumps the 1x1 into a 2-wide (lph3)
    if (protectedReason(bot, c, ctx)) return 'protected'
    if (digInHazard(bot, ox, oy - k, oz)) return 'fluid'
  }
  const floor = cellAt(bot, ox, oy - n - 1, oz)
  if (!solid(floor)) return 'no-floor' // cave/water under: never drop into it
  if (floor && isGravityName(floor.name)) return 'gravity-floor' // gravel over a cave drops the pit (lph3: y54-57)
  if (!solid(cellAt(bot, ox, oy - n - 2, oz))) return 'cave-below' // thin floor over a void (lph3 probe)
  if (fresh) {
    // The finished pit's walls (feet + head at the bottom) must stand:
    // a hillside column opens sideways (rig: dug and capped, east side air).
    // The full 3x3 ring (sides + diagonals) must stand too (lph3): a pit
    // one block from a quarry, cave mouth or last night's pit shares a
    // 1-thin wall that slumps or admits spiders — a 2-wide is not a pit.
    // Gravity walls (sand/gravel) and leaf walls never count: the first
    // slumps when the dig updates it, the second is a canopy, not ground.
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dz === 0) continue
        for (const dy of [oy - n, oy - n + 1]) {
          const w = cellAt(bot, ox + dx, dy, oz + dz)
          if (!solid(w)) return 'open-side'
          if (w && (isGravityName(w.name) || (typeof w.name === 'string' && w.name.endsWith('_leaves')))) return 'open-side'
        }
      }
    }
  }
  if (digInHazard(bot, ox, oy - n - 1, oz) ||
    (fresh && (digInHazard(bot, ox, oy, oz) || digInHazard(bot, ox, oy + 1, oz)))) return 'fluid' // riverbed: never dig in under water
  return null
}
// Nearest standable column within DIG_IN_SCAN_R that takes a fresh dig:
// [dx, dy, dz] of its feet cell, or null.
function digInSpot(bot, ctx, estate, retreat = false) {
  const feet = retreat && ctx?.retreatPitHolds?.length && botPos(bot)
  const holds = feet && ctx.retreatPitHolds.filter(h => h.until > Date.now())
  let best = null
  let bestD = Infinity
  for (let dx = -DIG_IN_SCAN_R; dx <= DIG_IN_SCAN_R; dx++) {
    for (let dz = -DIG_IN_SCAN_R; dz <= DIG_IN_SCAN_R; dz++) {
      for (let dy = -DIG_IN_SCAN_DY; dy <= DIG_IN_SCAN_DY; dy++) {
        const d = Math.hypot(dx, dy, dz)
        if (d >= bestD || (dx === 0 && dz === 0)) continue
        if (solid(cellAt(bot, dx, dy, dz)) || solid(cellAt(bot, dx, dy + 1, dz))) continue
        if (!solid(cellAt(bot, dx, dy - 1, dz))) continue
        if (digInVeto(bot, ctx, dx, dy, dz, true, 0, estate)) continue
        if (holds && holds.some(h => h.x === Math.floor(feet.x) + dx &&
            h.y === Math.floor(feet.y) + dy && h.z === Math.floor(feet.z) + dz)) continue
        best = [dx, dy, dz]
        bestD = d
      }
    }
  }
  return best
}
// The neighbour cell the body's 0.6 bbox overlaps and stands on: solid
// below, two free cells to walk into. [dx, dz] or null.
function digInSupport(bot, bp) {
  const fx = Math.floor(bp.x)
  const fz = Math.floor(bp.z)
  for (let cx = Math.floor(bp.x - 0.3); cx <= Math.floor(bp.x + 0.3); cx++) {
    for (let cz = Math.floor(bp.z - 0.3); cz <= Math.floor(bp.z + 0.3); cz++) {
      const dx = cx - fx
      const dz = cz - fz
      if (dx === 0 && dz === 0) continue
      if (solid(cellAt(bot, dx, -1, dz)) && !solid(cellAt(bot, dx, 0, dz)) && !solid(cellAt(bot, dx, 1, dz))) return [dx, dz]
    }
  }
  return null
}
// The walk owns the goal key, so a later holdStill clears the goal
// instead of trusting a stale 'stay'.
function digInWalk(bot, ctx, w, noEdit) {
  const goal = new goals.GoalBlock(w.x, w.y, w.z)
  w.goal = goal
  if (w.dawnExit || noEdit) {
    w.noEdit = true
    require('../body').claimBody(bot, ctx, ctx.body?.owner || 'work', { egressWalk: true })
  }
  bot.pathfinder.setGoal(goal)
  if (ctx) ctx.lastGoalKey = 'dig-in-walk'
}
// alive (optional, vf8e.21): the driving episode's liveness predicate —
// the facade passes its own, the hand driver passes none (always live).
// The cap leg checks it after the equip await and never lands a dead cap.
function digInRun(bot, ctx, st, alive, shelterPolicy) {
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  const estate = shelterPolicy?.estate
  const feet = new Vec3(Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z))
  if (st.floor0 == null) { st.floor0 = Math.floor(bp.y); st.waited = 0; st.steer = 0; st.capWait = 0; st.airborne = 0 }
  if (st.capError) return 'failed:cap-error'
  if (st.digError) return st.digError === 'protected' ? 'failed:protected' : 'failed:dig-error'
  if (st.digInFlight || st.capInFlight) {
    if (++st.waited > DIG_TIMEOUT_TICKS) return 'failed:dig-timeout'
    return 'running'
  }
  st.waited = 0
  if (st.walk) {
    // Walking to a hand-dig column (stone stance): arrival re-seeds the
    // descent there; the pathfinder owns the body until then.
    const w = st.walk
    if (estate && !estate(new Vec3(w.x, w.y - 1, w.z))) {
      if (w.goal && bot.pathfinder.goal === w.goal) bot.pathfinder.setGoal(null)
      return 'failed:protected'
    }
    if (Math.floor(bp.x) === w.x && Math.floor(bp.y) === w.y && Math.floor(bp.z) === w.z) {
      try { bot.pathfinder.setGoal(null) } catch (_) { /* goal best-effort */ }
      st.walk = null
      st.floor0 = Math.floor(bp.y)
      return 'running'
    }
    if (++st.walkTicks > DIG_IN_WALK_TICKS) {
      // Reopening retreat used to send the bot straight back to the same unreachable pit.
      if (ctx?.retreatDig === st && process.env.BOT_BODY === 'baritone') {
        const now = Date.now()
        ctx.retreatPitHolds = (ctx.retreatPitHolds || []).filter(h => h.until > now)
        ctx.retreatPitHolds.push({ x: w.x, y: w.y, z: w.z, until: now + 60000 })
      }
      try { bot.pathfinder.setGoal(null) } catch (_) { /* goal best-effort */ }
      return 'failed:no-walk'
    }
    // A fight interlude (or any owner switch) replaced the goal: re-issue.
    try {
      const g = bot.pathfinder.goal
      if (!g || g.x !== w.x || g.y !== w.y || g.z !== w.z) digInWalk(bot, ctx, w, !!estate)
    } catch (_) { /* goal best-effort */ }
    return 'running'
  }
  // Only the first break checks the whole shaft. A knock into another
  // column must re-open the retreat menu before another break or cap.
  const cover = ctx?.retreatDig === st && process.env.BOT_BODY === 'baritone'
  if (cover && !st.digs) st.floor0 = feet.y
  if (st.coverStart && (feet.x !== st.coverStart.x || feet.z !== st.coverStart.z)) return 'failed:displaced'
  // The bridge may await tool selection or a path pause before dispatch.
  // resetNightStep can invalidate the step without replacing retreatDig.
  const gen = stepGen(ctx), owner = ctx?.body?.owner
  const stillHere = cover && (() => {
    const p = botPos(bot)
    return !!p && !ctx.paused && ctx.step === 'digin' && stepGen(ctx) === gen &&
      ctx.body?.owner === owner && (!alive || alive()) &&
      Math.floor(p.x) === feet.x && Math.floor(p.y) === feet.y && Math.floor(p.z) === feet.z
  })
  const below = cellAt(bot, 0, -1, 0)
  if (!st.capping && st.floor0 - Math.floor(bp.y) < DIG_IN_DEPTH + (st.extra | 0)) {
    if (!solid(below)) {
      // Dug out but the body still stands on a neighbour's edge (or is mid
      // fall): walk to the cell centre, the walls stop the overshoot.
      // Nothing dug yet: the body hangs over a ledge edge (rig: hilly spawn
      // ground) — walk onto the supporting cell instead, never off the drop.
      // Airborne is bounded too: floating in water (or on a ladder) never
      // lands, and an unbounded wait would never reach the hold.
      if (bot.entity && bot.entity.onGround === false) {
        return ++st.airborne > DIG_IN_STEER_TICKS ? 'failed:airborne' : 'running'
      }
      st.airborne = 0
      let to = [0, 0]
      if (!st.digs) {
        to = digInSupport(bot, bp)
        if (!to) { setForward(bot, false); return 'failed:edge' }
      }
      if (++st.steer > DIG_IN_STEER_TICKS) { setForward(bot, false); return 'failed:no-fall' }
      try {
        if (typeof bot.lookAt === 'function') {
          const p = bot.lookAt(new Vec3(Math.floor(bp.x) + to[0] + 0.5, bp.y, Math.floor(bp.z) + to[1] + 0.5), true)
          if (p && typeof p.catch === 'function') p.catch(() => {})
        }
      } catch (_) { /* look best-effort */ }
      // A short step, not a held walk: a 1 Hz tick of forward is ~4 blocks
      // and would carry the body past the support cell.
      setForward(bot, true)
      try {
        const t = setTimeout(() => setForward(bot, false), DIG_IN_STEP_MS)
        if (t && typeof t.unref === 'function') t.unref()
      } catch (_) { /* release next tick */ }
      return 'running'
    }
    setForward(bot, false)
    st.steer = 0
    const cap = new Vec3(feet.x, st.floor0 - DIG_IN_DEPTH - (st.extra | 0) + 2, feet.z)
    const fresh = !st.digs, extra = st.extra | 0
    const veto = estate && !estate(cap) ? 'protected' : digInVeto(bot, ctx, 0, 0, 0, fresh, extra)
    if (!veto) {
      if (typeof bot.dig !== 'function') return 'failed:no-dig'
      // A server that reverts the break (protection) would re-dig forever.
      if ((st.digs = (st.digs || 0) + 1) > DIG_IN_DEPTH + (st.extra | 0) + 2) return 'failed:dig-refused'
      st.digInFlight = true
      void (async () => {
        try {
          if (estate) {
            const safe = () => {
              const p = botPos(bot)
              return bot.entity.onGround === true && p && feet.equals(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) &&
                Number.isSafeInteger(below.stateId) && bot.blockAt(below.position)?.stateId === below.stateId &&
                (!alive || alive()) && shelterPolicy.live(cap, below.position) && !digInVeto(bot, ctx, 0, 0, 0, fresh, extra)
            }
            if (!safe()) { st.digError = 'protected'; return }
            await bot.dig(below, undefined, new Vec3(0, 1, 0), safe, {
              expectedStateId: below.stateId, dimension: bot.game.dimension, consume: safe,
            })
          } else if (cover) {
            st.coverStart ??= feet
            await bot.dig(below, undefined, undefined, stillHere)
          } else await bot.dig(below)
        } catch (error) {
          st.digError = estate && error?.code === 'STALE_INTERACTION' ? 'protected' : true
        } finally { st.digInFlight = false }
      })()
      return 'running'
    }
    if (Math.floor(bp.y) === st.floor0) {
      // Refused at the top: walk once to the nearest column that digs.
      const spot = !st.digs && !st.walked ? digInSpot(bot, ctx, estate, ctx?.retreatDig === st) : null
      if (!spot || typeof goals.GoalBlock !== 'function') return 'failed:' + veto
      st.walked = true
      st.extra = 0 // the perch geometry goes with the walk: arrival digs a ground column
      st.walkTicks = 0
      st.walk = { x: Math.floor(bp.x) + spot[0], y: Math.floor(bp.y) + spot[1], z: Math.floor(bp.z) + spot[2] }
      try { digInWalk(bot, ctx, st.walk, !!estate) } catch (_) { return 'failed:' + veto }
      return 'running'
    }
  }
  // Cap: the cell above the head, placed against a solid side neighbour.
  st.capping = true
  setForward(bot, false)
  if (solid(cellAt(bot, 0, 2, 0))) return 'done'
  // Yard ring (idkcraft-g0z.44): a cap above ground level beside the fence
  // is a foothold like a pillar; a flush cap (at/below site.y) is none.
  {
    const site = ctx && ctx.castle && ctx.castle.site
    const cy = Math.floor(bp.y) + 2
    const cap = { x: Math.floor(bp.x), y: cy, z: Math.floor(bp.z) }
    if (site && typeof site.y === 'number' && cy > site.y && castle.yardRing(ctx.castle, cap)) return 'failed:place-protected'
    // g0z.63: the same flush rule in the apron of every known castle.
    const apron = castle.inCastleApron(ctx, cap)
    if (apron && cy > apron.site.y) return 'failed:place-protected'
  }
  const cap = feet.offset(0, 2, 0)
  const verified = st.dawnCap && cap.equals(st.dawnCap)
  if (estate && !estate(cap)) return 'failed:protected'
  const guarded = verified || !!estate
  if (guarded && bot.entity?.onGround !== true) return ++st.airborne > DIG_IN_STEER_TICKS ? 'failed:airborne' : 'running'
  const cobble = verified && bot.inventory.items().find(i => i.name === 'cobblestone' && i.count > 0)
  const item = cobble || findScaffoldItem(bot)
  if (!item) return ++st.capWait > DIG_IN_CAP_WAIT_TICKS ? 'failed:no-cap' : 'running'
  let ref = null
  let face = null
  for (const [dx, dz] of SIDES) {
    const c = cellAt(bot, dx, 2, dz)
    if (solid(c)) { ref = c; face = new Vec3(-dx, 0, -dz); break }
  }
  if (!ref || typeof bot.placeBlock !== 'function') return 'failed:no-cap-ref'
  const dest = ref.position.plus(face)
  const project = ctx.castle, projectId = project?.fleetId, generation = project?.fleetProject, projectWorld = project?.world
  const receiptWorld = worldDimensionKey(bot)
  let dispatchedShelterCap = false
  const canCap = guarded && (() => {
    if (estate && !shelterPolicy.live(dest, dest)) return false
    const currentFeet = botPos(bot)
    return (!alive || alive()) &&
      bot.entity?.onGround && currentFeet && Math.floor(currentFeet.x) === dest.x && Math.floor(currentFeet.z) === dest.z &&
      Math.floor(currentFeet.y) + 2 === dest.y && bot.heldItem?.name === item.name &&
      bot.blockAt(dest)?.name === 'air' && Number.isSafeInteger(ref.stateId) && bot.blockAt(ref.position)?.stateId === ref.stateId
  })
  st.capInFlight = true
  // vf8e.21: the equip await can outlive the episode (a terminal tick or a
  // replaced episode while it is in flight). A place cannot be aborted like
  // a dig (stopDigging), so the cap re-checks episode liveness after the
  // await — the fire() live() shape — and never lands a dead cap.
  void (async () => {
    try {
      if (typeof bot.equip === 'function') await bot.equip(item, 'hand')
      if (alive && !alive()) {
        if (verified) st.capError = true
        return
      }
      if (canCap) {
        if (!canCap()) { st.capError = true; return }
        await bot.placeBlock(ref, face, { canPlace: () => {
          if (!canCap()) return false
          dispatchedShelterCap = ctx.step === 'shelter' && ctx.shelter?.dig === st
          return true
        } })
      } else if (cover) {
        if (!stillHere()) { st.capError = true; return }
        await bot.placeBlock(ref, face, { canPlace: stillHere })
      } else await bot.placeBlock(ref, face)
      const shelterCap = guarded ? dispatchedShelterCap : ctx.step === 'shelter' && ctx.shelter?.dig === st
      if (bot.supportsGuardedDig === true && shelterCap && ctx.castle?.fleetId === projectId &&
          ctx.castle?.fleetProject === generation && ctx.castle?.world === projectWorld && worldDimensionKey(bot) === receiptWorld) {
        const placed = bot.blockAt(dest)
        if (placed?.name === item.name) shaftRecord.receipt(bot, placed, projectId)
      }
    } catch (_) { st.capError = true } finally { st.capInFlight = false }
  })()
  return 'running'
}

// Dig up: remove headroom (feet+1, then feet+2) with the pickaxe. Done needs
// measured displacement since the start (9sq F2), not just air above — clear
// headroom with a frozen body waits out the displace budget, then fails, so
// the episode moves on to a climber (or call_player) instead of looping
// instant dones. Lava next to the dig is a runtime veto.
function digUpRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { waited: 0, digInFlight: false, digError: false })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  if (!st.start) st.start = { x: bp.x, y: bp.y, z: bp.z }
  if (!hasPickaxe(bot)) return 'failed:no-pickaxe'
  if (lavaNearAt(bot)) return 'failed:lava'
  const head1 = cellAt(bot, 0, 1, 0)
  const head2 = cellAt(bot, 0, 2, 0)
  if (!solid(head1) && !solid(head2)) {
    const grounded = !bot.entity || !!bot.entity.onGround
    if (displaced(st, bp, grounded)) return 'done'
    st.verify = (st.verify || 0) + 1
    if (st.verify > DISPLACE_TIMEOUT_TICKS) return 'failed:no-progress'
    return 'running'
  }
  if (st.digError) return 'failed:dig-error'
  if (st.digInFlight) {
    if (++st.waited > DIG_TIMEOUT_TICKS) return 'failed:dig-timeout'
    return 'running'
  }
  if (typeof bot.dig !== 'function') return 'failed:no-dig'
  const cell = solid(head1) ? head1 : head2
  const denyUp = stuckDeny(bot, ctx, cell)
  if (denyUp) { logDeny(cell, denyUp); return 'failed:' + denyUp } // idkcraft-drq
  st.digInFlight = true
  void (async () => {
    try {
      const tool = digTool(bot, cell)
      if (tool && typeof bot.equip === 'function') await bot.equip(tool, 'hand')
      await bot.dig(cell)
    } catch (_) { st.digError = true } finally { st.digInFlight = false }
  })()
  return 'running'
}

// Dig the head, then pillar through it (idkcraft-vmzq.43): the pickless
// boxed climb — one bare-hand dig per block instead of the staircase's
// three digs plus a mount. Phase 'dig' clears the own head through the
// shared digStepCell (same deny/lava/timeout shape as every other dig);
// phase 'centre' walks to the cell centre while a lip is in reach (a
// sealed 1-wide shaft reads none and skips free); phase 'pillar' runs the
// shared pillarUpRun IN PLACE on this same rec.st (its jump-start timer
// keys on st identity, so no sub-state swap — digStepCell borrows
// st.waited, and the transition resets the whole pillar field set before
// the first pillar tick). Done on the pillar verify, chainable to the mouth.
function digPillarRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { dphase: 'dig', startFloor: null, digInFlight: false, digError: false })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  if (st.dphase === 'dig') {
    const head1 = cellAt(bot, 0, 1, 0)
    const head2 = cellAt(bot, 0, 2, 0)
    const cell = solid(head1) ? head1 : (solid(head2) ? head2 : null)
    if (cell) {
      if (!pillarHeadDiggable(bot, cell) || headLavaAt(bot)) { setJump(bot, false); return 'failed:no-head-dig' }
      return digStepCell(bot, ctx, st, cell)
    }
    // Headroom clear: centre next (lips), the pillar after that.
    st.dphase = 'centre'
    st.steer = 0
  }
  if (st.dphase === 'centre') {
    // Off-centre in a wide pocket (vmzq.43 r2): every neighbour is a lip
    // (air below, rock two up), and the pillar veto fails the jump. Walk
    // to the cell centre, where no neighbour is within jump reach — the
    // sealed shaft above needs no walk and skips at once. Bounded: past
    // the budget the veto below decides (a real bonk still fails).
    const fx = bp.x - Math.floor(bp.x)
    const fz = bp.z - Math.floor(bp.z)
    const centred = Math.abs(fx - 0.5) <= DIG_PILLAR_CENTRE_HALF && Math.abs(fz - 0.5) <= DIG_PILLAR_CENTRE_HALF
    const grounded = !bot.entity || !!bot.entity.onGround
    st.steer = (st.steer || 0) + 1
    if (!centred && grounded && jumpLipAt(bot) !== null && st.steer <= DIG_PILLAR_CENTRE_TICKS) {
      try {
        if (typeof bot.lookAt === 'function') {
          const p = bot.lookAt(new Vec3(Math.floor(bp.x) + 0.5, bp.y, Math.floor(bp.z) + 0.5), true)
          if (p && typeof p.catch === 'function') p.catch(() => {})
        }
      } catch (_) { /* look best-effort */ }
      // A short step, not a held walk: a 1 Hz tick of forward is ~4 blocks
      // and would carry the body past the centre (dig-in precedent).
      setForward(bot, true)
      try {
        const t = setTimeout(() => setForward(bot, false), DIG_PILLAR_PULSE_MS)
        if (t && typeof t.unref === 'function') t.unref()
      } catch (_) { /* release next tick */ }
      return 'running'
    }
    // Centred (or nothing to walk from): reset the pillar field set on the
    // shared st and fall into the pillar cycle below, same tick.
    setForward(bot, false)
    st.dphase = 'pillar'
    st.phase = 'jump'
    st.waited = 0
    st.timerArmed = false
    st.jumpAt = null
    st.armedAt = null
    st.placeInFlight = false
    st.placed = false
    st.placeError = false
    st.syncFail = null
    st.startFloor = null
    st.belowFloor = 0
  }
  return pillarUpRun(bot, ctx)
}

// One dig of the staircase (vmzq.37 jump head; the above/cap digs below
// run the same steps inline).
function digStepCell(bot, ctx, st, cell) {
  if (lavaNearAt(bot)) { setJump(bot, false); return 'failed:lava' }
  if (st.digError) { setJump(bot, false); return 'failed:dig-error' }
  if (st.digInFlight) {
    if (++st.waited > DIG_TIMEOUT_TICKS) { setJump(bot, false); return 'failed:dig-timeout' }
    return 'running'
  }
  if (typeof bot.dig !== 'function') { setJump(bot, false); return 'failed:no-dig' }
  const deny = stuckDeny(bot, ctx, cell)
  if (deny) { setJump(bot, false); logDeny(cell, deny); return 'failed:' + deny } // idkcraft-drq
  st.digInFlight = true
  st.waited = 0
  void (async () => {
    try {
      const tool = digTool(bot, cell)
      if (tool && typeof bot.equip === 'function') await bot.equip(tool, 'hand')
      await bot.dig(cell)
    } catch (_) { st.digError = true } finally { st.digInFlight = false }
  })()
  return 'running'
}

// Dig a step and mount it (9sh hand, jsf.4 pickaxe ladder): no scaffold,
// dirt pit bare-handed, stone pit with a pick. One cycle digs the wall
// above the side step plus the mount head above that (adv), then mounts
// the step top through the shared hop leap — done on floor rise,
// repeatable to the mouth. st.dir re-scans when its step collapses
// mid-cycle.
function digStepRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { dir: null, phase: 'dig', waited: 0, digInFlight: false, digError: false, startFloor: null })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  if (st.startFloor === null) st.startFloor = Math.floor(bp.y)
  // Round-1 finding 2: a 1 Hz tick sampling the jump apex reads y+1 while
  // airborne. Done needs ground under the risen feet — landing back on the
  // pit floor is not an escape. (The step column itself is not required: a
  // natural +1 ledge nearby is genuine progress too.)
  const grounded = !bot.entity || !!bot.entity.onGround
  if (Math.floor(bp.y) > st.startFloor && grounded) { setJump(bot, false); setForward(bot, false); return 'done' }
  // Release drive controls every tick (the leap holds forward into the
  // step — without this a chained cycle walks on while digging). The mount
  // below re-asserts what it needs same-tick.
  setForward(bot, false)
  setBack(bot, false)
  if (!st.dir) {
    st.dir = findDigStepDir(bot, ctx)
    if (!st.dir) { setJump(bot, false); return 'failed:no-step' }
  }
  if (st.stepPos) {
    // Mount in progress: validate the ABSOLUTE anchor, hop-style — the
    // relative step cell reads the dug above-cell once the leap rises, so
    // a relative check collapses every leap mid-arc. The leap owns the
    // tick: no digging mid-arc.
    let anchored = null
    try {
      if (bot.blockAt) anchored = bot.blockAt(new Vec3(st.stepPos.x, st.stepPos.y, st.stepPos.z))
    } catch (_) { /* anchor read best-effort */ }
    if (!solid(anchored)) {
      st.dir = null
      st.stepPos = null
      st.leapt = false
      st.armed = false
      st.settled = false
      setJump(bot, false)
      setForward(bot, false)
      setBack(bot, false)
      return 'running'
    }
    return mountStep(bot, st, st.stepPos)
  }
  // Lava in or around the mount head re-scans before any digging: opening
  // the cells under lava would pour a flow onto the mount. The find skips
  // these sides, so this terminates.
  if (capLavaAt(bot, st.dir[0], st.dir[1])) { st.dir = null; return 'running' }
  if (farLavaAt(bot, st.dir[0], st.dir[1])) { st.dir = null; return 'running' }
  // Jump head first (vmzq.37): the mount leap needs it clear.
  const own = cellAt(bot, 0, 2, 0)
  if (own && solid(own)) {
    if (!diggable(bot, own) || headLavaAt(bot)) { setJump(bot, false); return 'failed:no-step' }
    return digStepCell(bot, ctx, st, own)
  }
  const above = cellAt(bot, st.dir[0], 1, st.dir[1])
  if (above && solid(above)) {
    if (!diggable(bot, above)) { st.dir = null; return 'running' }
    if (lavaNearAt(bot)) { setJump(bot, false); return 'failed:lava' }
    if (st.digError) { setJump(bot, false); return 'failed:dig-error' }
    if (st.digInFlight) {
      if (++st.waited > DIG_TIMEOUT_TICKS) { setJump(bot, false); return 'failed:dig-timeout' }
      return 'running'
    }
    if (typeof bot.dig !== 'function') { setJump(bot, false); return 'failed:no-dig' }
    const denyAbove = stuckDeny(bot, ctx, above)
    if (denyAbove) { setJump(bot, false); logDeny(above, denyAbove); return 'failed:' + denyAbove } // idkcraft-drq
    st.digInFlight = true
    void (async () => {
      try {
        const tool = digTool(bot, above)
        if (tool && typeof bot.equip === 'function') await bot.equip(tool, 'hand')
        await bot.dig(above)
      } catch (_) { st.digError = true } finally { st.digInFlight = false }
    })()
    return 'running'
  }
  // Mount head (adv): the body stands the mount with its head in
  // (dx,2,dz) — dig a hand-diggable solid there like above instead of
  // relying on the executor's canDig to clear it mid-mount.
  const cap = cellAt(bot, st.dir[0], 2, st.dir[1])
  if (cap && solid(cap)) {
    if (!diggable(bot, cap)) { st.dir = null; return 'running' }
    if (lavaNearAt(bot)) { setJump(bot, false); return 'failed:lava' }
    if (st.digError) { setJump(bot, false); return 'failed:dig-error' }
    if (st.digInFlight) {
      if (++st.waited > DIG_TIMEOUT_TICKS) { setJump(bot, false); return 'failed:dig-timeout' }
      return 'running'
    }
    if (typeof bot.dig !== 'function') { setJump(bot, false); return 'failed:no-dig' }
    const denyCap = stuckDeny(bot, ctx, cap)
    if (denyCap) { setJump(bot, false); logDeny(cap, denyCap); return 'failed:' + denyCap } // idkcraft-drq
    st.digInFlight = true
    void (async () => {
      try {
        const tool = digTool(bot, cap)
        if (tool && typeof bot.equip === 'function') await bot.equip(tool, 'hand')
        await bot.dig(cap)
      } catch (_) { st.digError = true } finally { st.digInFlight = false }
    })()
    return 'running'
  }
  // Headroom dug: fix the absolute anchor and mount through the shared hop
  // leap (jsf.4) — direct drive only, no executor goal: a GoalNear would
  // fight the leap at 20 Hz (7gt), and a leap from wall contact never
  // leaves the ground on Paper (wqt). The relative cell goes stale the
  // moment the body walks (floor(bp) shifts), so the target is fixed once
  // here; the mount branch above validates the anchor, never the cell.
  const step = cellAt(bot, st.dir[0], 0, st.dir[1])
  if (!solid(step)) { st.dir = null; return 'running' }
  st.phase = 'step'
  st.waited = 0
  st.leapt = false
  st.armed = false
  st.stall = 0
  st.settled = false
  const q = step && step.position
  st.stepPos = q ? { x: q.x, y: q.y, z: q.z } : null
  if (!st.stepPos) { st.dir = null; return 'running' }
  return mountStep(bot, st, st.stepPos)
}

// Shared +1 mount drive (jsf.4): the hop_step leap both climbers mount
// through. Paper 26.1.2 silently rejects (server teleport, no log) any move
// whose arc meets a wall, so a leap from contact never leaves the ground
// (wqt: rise 0.00, ~20 rejects/s; vanilla mounts the same leap). A 1 Hz
// tick cannot time a run-up leap — the body walks 4+ blocks between ticks
// and is always already pressed — so there is no run-up: pressed (under
// HOP_PRESS_DIST of the anchor) backs to leap stance on a 100 ms timer
// (gap 0.25-0.5, measured) and leaps from the standstill (measured 4/4
// mounts, 0 rejects); open floor walks in without jumping, in-flight arcs
// coast with thrust held, airborne stalls unwedge (ak4). A failed leap
// lands back pressed and re-backs (self-retry inside HOP_MOUNT_TICKS). No
// executor goal the whole mount — direct drive only, so the lib never
// fights the leap (7gt). st carries dir/waited/leapt/armed/stall/settled/
// startFloor; stepPos is the absolute anchor the caller fixed (the relative
// cell goes stale once the body walks). Returns running | done | failed:*.
function mountStep(bot, st, stepPos) {
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  const grounded = !bot.entity || !!bot.entity.onGround
  setBack(bot, false) // the back-offs below re-assert it every tick they hold
  // A full block below takeoff, the fixed +1 ledge is out of jump
  // range. Stop driving across lower stairs while chasing the old anchor.
  if (bp.y <= st.startFloor - 1) {
    setJump(bot, false)
    setForward(bot, false)
    return 'failed:no-progress'
  }
  // Airborne-stall samples (ak4): hang time at vel.y=0 with no ground reads
  // here; the stall section backs off once they pile up.
  const hopVy = bot.entity && bot.entity.velocity && typeof bot.entity.velocity.y === 'number'
    ? bot.entity.velocity.y : null
  if (!grounded && hopVy !== null && Math.abs(hopVy) < HOP_STALL_VY) st.stall = (st.stall || 0) + 1
  else st.stall = 0
  const sx = stepPos.x + 0.5
  const sz = stepPos.z + 0.5
  const dx = sx - bp.x
  const dz = sz - bp.z
  // Past the step on the ground: an arc overflowing a narrow top lands
  // beyond it at the old floor — the wedge is behind, no re-mount needed.
  if (grounded && (-dx * st.dir[0] - dz * st.dir[1]) > 1.0) { setJump(bot, false); setForward(bot, false); return 'done' }
  // Settled waits inside the same mount budget: a body knocked or coasted
  // off the top (overshoot, fight borrow, knockback) must fail out instead
  // of waiting for a grounded sample that never comes (no episode timeout).
  if (st.settled) {
    if (++st.waited > HOP_MOUNT_TICKS) { setJump(bot, false); setForward(bot, false); return 'failed:no-progress' }
    return 'running'
  }
  if (Math.floor(bp.y) > st.startFloor &&
      Math.hypot(bp.x - (stepPos.x + 0.5), bp.z - (stepPos.z + 0.5)) < 0.5) {
    // Over the top (airborne or landed): cut thrust and settle. Holding jump
    // bunny-hops past the top while the anchor-facing look walks the body
    // back off the ledge. Not released on floor rise alone: mid-leap over
    // the face still needs forward to carry over.
    st.settled = true
    st.waited = 0 // fresh landing window inside the same bound
    setJump(bot, false); setForward(bot, false)
    return 'running'
  }
  // Head veto, disarmed mid-leap: a mount that lands under a 2-high ceiling
  // is still an escape, and killing jump mid-air drops the body back off
  // the step. Re-arms on every back-off, so each fresh leap re-checks.
  if (!st.leapt && headBlockedAt(bot)) { setJump(bot, false); setForward(bot, false); return 'failed:head-blocked' }
  try {
    if (typeof bot.look === 'function') bot.look(Math.atan2(-dx, -dz), 0)
  } catch (_) { /* facing best-effort */ }
  if ((st.stall || 0) >= HOP_STALL_TICKS) {
    // Airborne stall (ak4): pressed to the face with vel.y=0 and no ground,
    // the held jump never fires (the sprint-wedge hang from index.js). Back
    // off — facing stays on the anchor, so back walks off the face — until a
    // sample reads ground, then the drive walks back in. Shares the mount
    // budget; leap state resets so the resume re-backs instead of leaping
    // from a 250 ms stance (too long a runway for a standstill leap).
    st.leapt = false
    st.armed = false
    setForward(bot, false)
    setJump(bot, false)
    // Timed hold (round 2): primitives run at 1 Hz, so a raw hold walks ~4
    // blind blocks. 250 ms backs ~1 block off the face; a still-stalled next
    // tick holds again. A stale timer only ever releases — safe across ticks.
    setBack(bot, true)
    try { setTimeout(() => setBack(bot, false), HOP_UNWEDGE_MS) } catch (_) { /* timer best-effort */ }
    if (++st.waited > HOP_MOUNT_TICKS) { setBack(bot, false); return 'failed:no-progress' }
    return 'running'
  }
  if (grounded && Math.hypot(dx, dz) < HOP_PRESS_DIST) {
    // Pressed (wqt): Paper zeroes a leap from contact, so back to leap
    // stance instead of leaping — 100 ms lands gap 0.25-0.5, and the next
    // tick leaps from the standstill. A still-pressed next tick holds
    // again. A stale timer only ever releases — safe across ticks.
    st.leapt = false
    st.armed = true
    setForward(bot, false)
    setJump(bot, false)
    setBack(bot, true)
    try { setTimeout(() => setBack(bot, false), HOP_RETRY_BACK_MS) } catch (_) { /* timer best-effort */ }
    if (++st.waited > HOP_MOUNT_TICKS) { setBack(bot, false); return 'failed:no-progress' }
    return 'running'
  }
  // Open floor: armed (just backed off) leaps from the standstill; anything
  // else walks in without jumping — a run-up leap cannot be timed on 1 Hz
  // ticks and only re-presses. Airborne samples coast with thrust held: an
  // in-flight arc must complete, never back off mid-air.
  setForward(bot, true)
  if (st.armed || !grounded) {
    setJump(bot, true)
    st.leapt = true
    st.armed = false
  } else {
    setJump(bot, false)
  }
  if (++st.waited > HOP_MOUNT_TICKS) { setJump(bot, false); setForward(bot, false); return 'failed:no-progress' }
  return 'running'
}

// Hop a plain +1 step (cjq): no digging, level goal only. Finds the
// goalward step, fixes the absolute anchor, re-scans when it is gone, and
// mounts through mountStep — done on a grounded floor rise (same
// apex-sampling guard as dig_step) or grounded past the step (an arc
// overflowing a narrow top still escapes). Single shot, never repeatable:
// one mount ends the episode.
function hopStepRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { dir: null, stepPos: null, waited: 0, startFloor: null, leapt: false, armed: false, stall: 0, settled: false })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  if (st.startFloor === null) st.startFloor = Math.floor(bp.y)
  const grounded = !bot.entity || !!bot.entity.onGround
  if (Math.floor(bp.y) > st.startFloor && grounded) { setJump(bot, false); setForward(bot, false); return 'done' }
  if (!st.dir) {
    const gp = ctx.stuck && ctx.stuck.goal
    st.dir = findHopStepDir(bot, gp)
    if (!st.dir) { setJump(bot, false); setForward(bot, false); return 'failed:no-step' }
    // Absolute anchor: the relative cell goes stale the moment the body
    // walks (floor(bp) shifts), so the mount target is fixed once here.
    const step = cellAt(bot, st.dir[0], 0, st.dir[1])
    const q = step && step.position
    if (!q) { st.dir = null; setJump(bot, false); setForward(bot, false); return 'failed:no-step' }
    st.stepPos = { x: q.x, y: q.y, z: q.z }
  }
  let step = null
  try {
    if (bot.blockAt && st.stepPos) step = bot.blockAt(new Vec3(st.stepPos.x, st.stepPos.y, st.stepPos.z))
  } catch (_) { /* anchor read best-effort */ }

  if (!solid(step)) {
    st.dir = null; st.stepPos = null; st.leapt = false; st.armed = false; st.settled = false
    setJump(bot, false); setForward(bot, false)
    return 'running'
  }
  return mountStep(bot, st, st.stepPos)
}

// Sidestep: the old wedge/nudge action, now a primitive — 2 blocks toward
// a free side with a one-tick jump. Done on displacement, failed when the
// body still does not move.
// Drop depth beside the body on side (dx,dz): blocks fallen to a standable
// floor (0 = level), null when the side is walled, the floor is deeper than
// LEDGE_DROP_MAX, or lava lands.
const HURT_FLOOR = /^(magma_block|cactus|campfire|soul_campfire|pointed_dripstone|sweet_berry_bush|powder_snow)$/
function ledgeDrop(bot, dx, dz) {
  for (let d = 0; d <= LEDGE_DROP_MAX; d++) {
    const b = cellAt(bot, dx, -1 - d, dz)
    if (isLava(b) || (b && HURT_FLOOR.test(b.name))) return null
    // Fall damage is d-3 HP (water: none); keep at least 4 HP after landing.
    if (b && standable(b)) return d > 3 && !isWater(b) && (typeof bot.health === 'number' ? bot.health : 20) - (d - 3) < 4 ? null : d
    if (solid(cellAt(bot, dx, -d, dz)) || solid(cellAt(bot, dx, 1 - d, dz))) return null
  }
  return null
}

function sidestepRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { start: null, dir: null, waited: 0, issued: false })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  if (!st.start) {
    st.start = { x: bp.x, y: bp.y, z: bp.z }
    // Snapshot the goal for the approach check below (fja): a flat shuffle
    // toward a far goal is not an escape. Null for the generic backstop.
    const gp = ctx.stuck && ctx.stuck.goal
    st.goal0 = gp && typeof gp.x === 'number' && typeof gp.y === 'number' && typeof gp.z === 'number'
      ? { x: gp.x, y: gp.y, z: gp.z }
      : null
    st.goalDist0 = st.goal0 ? Math.hypot(bp.x - st.goal0.x, bp.y - st.goal0.y, bp.z - st.goal0.z) : null
    const sides = scanSides(bot)
    if (sides.free.length === 0) return 'failed:boxed'
    st.dir = pickSidestepDir(bot, sides)
    // Perched (prod 2026-11-11 V2d on a 1x2 dirt bridge, 4 blocks up, 45 min
    // of Baritone 'Open set size: 0'): no side the pathfinder walks, one it
    // would not drop from: walk off that ledge by hand.
    // A level neighbour does not prove a way out (that bridge had one), so a
    // ledge is also taken once a plain sidestep from this cell has failed.
    st.cell = `${Math.floor(bp.x)},${Math.floor(bp.y)},${Math.floor(bp.z)}`
    const drops = sides.free.map((d) => ({ d, n: ledgeDrop(bot, d[0], d[1]) }))
    // A wall top (prod V2b): level neighbours along the wall, so a plain
    // sidestep shuffles 'done' cell to cell and never fails; stuck again
    // near the last shuffle on the same floor counts as that failure.
    const sh = ctx.sidestepDoneAt
    const shuffled = sh && sh.y === Math.floor(bp.y) && Math.hypot(bp.x - sh.x, bp.z - sh.z) <= LEDGE_SHUFFLE_DIST
    if (ctx.sidestepFailedAt === st.cell || shuffled || !drops.some((x) => x.n !== null && x.n <= 3)) {
      const ledge = drops.filter((x) => x.n !== null && x.n > 3).sort((a, b) => a.n - b.n)[0]
      if (ledge) { st.dir = ledge.d; st.ledge = ledge.n }
    }
    // b7ks: pathfinding can start inside a fence cell at the panel edge.
    // Reuse the bounded forward pulse perpendicular to the panel.
    if (bot.entity?.onGround && cellAt(bot, 0, 0, 0)?.name?.endsWith('_fence')) {
      const x = bp.x - Math.floor(bp.x) - 0.5
      const z = bp.z - Math.floor(bp.z) - 0.5
      const exit = sides.free.find(([dx, dz]) => x * dx + z * dz > 0.35 &&
        Math.abs(x * dz - z * dx) < 0.2 && ledgeDrop(bot, dx, dz) === 0 &&
        solid(cellAt(bot, dx, -1, dz)) && [0, 1].every(y => cellAt(bot, dx, y, dz)?.name === 'air'))
      if (exit) { st.dir = exit; st.ledge = 0 }
    }
  }
  // Done only when the situation really changed (fja). The strict rule
  // applies to goal-less backstop episodes (the session pit: nothing to
  // resume toward, shuffling proves nothing) and high goals (a climb
  // situation). A level goal keeps the old displacement done: a wedge that
  // walks 2 blocks sideways is genuinely free and the mode resumes pathing
  // — failing that would burn strikes and misroute to dig/call_player.
  // Backstop episodes stay strict (q0h round 2): the ticker backstop now
  // carries the live walk goal, but a 0.5-block shuffle toward it still
  // proves nothing — without this the fja pit loop returns for every
  // level-goal backstop and the rest counter never reaches its mark.
  const backstop = ctx.stuck && ctx.stuck.by === 'no-displacement'
  const strict = backstop || !st.goal0 || (st.goal0.y - st.start.y) >= 2
  // Apex guard (ak4): the 1 Hz tick samples the sidestep jump mid-air, so a
  // floor rise only counts on the ground — same rule as dig_step/hop_step.
  const climbed = (!bot.entity || !!bot.entity.onGround) && Math.floor(bp.y) > Math.floor(st.start.y)
  let gained = false
  if (strict && st.goal0 && (st.goal0.y - st.start.y) >= 2 && typeof st.goalDist0 === 'number') {
    gained = st.goalDist0 - Math.hypot(bp.x - st.goal0.x, bp.y - st.goal0.y, bp.z - st.goal0.z) > 1
  }
  const freed = !strict && Math.hypot(bp.x - st.start.x, bp.z - st.start.z) > PROGRESS_TOLERANCE
  const dropped = st.ledge != null && (!bot.entity || !!bot.entity.onGround) && Math.floor(bp.y) < Math.floor(st.start.y)
  const backedOut = st.ledge === 0 && bot.entity?.onGround &&
    Math.floor(bp.x) === Math.floor(st.start.x) + st.dir[0] &&
    Math.floor(bp.z) === Math.floor(st.start.z) + st.dir[1]
  if (climbed || gained || freed || dropped || backedOut) {
    setJump(bot, false)
    if (st.ledge != null) setForward(bot, false)
    ctx.sidestepDoneAt = st.ledge != null ? null : { x: bp.x, y: Math.floor(bp.y), z: bp.z }
    return 'done'
  }
  if (++st.waited > SIDESTEP_TIMEOUT_TICKS) {
    setJump(bot, false)
    if (st.ledge != null) setForward(bot, false)
    ctx.sidestepFailedAt = st.cell
    return 'failed:no-progress'
  }
  if (st.ledge != null) {
    if (!st.issued) {
      st.issued = true
      console.log(`recover sidestep ledge drop=${st.ledge} dir=${st.dir[0]},${st.dir[1]}`)
      try { if (bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') bot.pathfinder.setGoal(null) } catch (_) { /* best-effort */ }
      try { const p = typeof bot.lookAt === 'function' && bot.lookAt(new Vec3(bp.x + st.dir[0] * 2, bp.y + 1.6, bp.z + st.dir[1] * 2), true); if (p && typeof p.catch === 'function') p.catch(() => {}) } catch (_) { /* best-effort */ }
    }
    // A bounded pulse, never a held key (the tick is 1 Hz: a held forward
    // walks past the measured column). ~1 block at walk speed, only on the
    // ground at the start height and while the centre is less than a block
    // past the start cell's centre: the 0.6 hitbox still stands on the edge
    // a little past the boundary, so the cell alone would stall there.
    const sc = { x: Math.floor(st.start.x) + 0.5, z: Math.floor(st.start.z) + 0.5 }
    const along = (bp.x - sc.x) * st.dir[0] + (bp.z - sc.z) * st.dir[1]
    if (along < 1 && Math.floor(bp.y) === Math.floor(st.start.y) && (!bot.entity || bot.entity.onGround !== false)) {
      setForward(bot, true)
      clearTimeout(st.pulse)
      st.pulse = setTimeout(() => setForward(bot, false), LEDGE_PULSE_MS)
    } else setForward(bot, false)
    return 'running'
  }
  if (!st.issued) {
    st.issued = true
    try {
      if (bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') {
        bot.pathfinder.setGoal(new goals.GoalNear(bp.x + st.dir[0] * SIDESTEP_DIST, bp.y, bp.z + st.dir[1] * SIDESTEP_DIST, 1), false)
      }
    } catch (_) { /* goal best-effort */ }
    setJump(bot, true)
  } else {
    setJump(bot, false)
  }
  return 'running'
}

// Dig through: a 1x2 tunnel toward the goal, feet cell first, one dig at a
// time. Done needs measured displacement since the start (9sq F2), like
// dig_up: an open tunnel with a frozen body waits out the displace budget,
// then fails. Lava in a target cell is a runtime veto, like the menu
// feasibility.
function digThroughRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { waited: 0, digInFlight: false, digError: false })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  if (!st.start) st.start = { x: bp.x, y: bp.y, z: bp.z }
  if (!hasPickaxe(bot)) return 'failed:no-pickaxe'
  const stuck = ctx.stuck || {}
  const gp = stuck.goal
  let dx = 0
  let dz = 0
  if (gp && typeof gp.x === 'number' && typeof gp.z === 'number') {
    dx = gp.x - bp.x
    dz = gp.z - bp.z
  }
  if (dx === 0 && dz === 0) return 'failed:no-direction'
  const cells = throughCells(bot, gp, bp)
  if (cells.some(isLava)) return 'failed:lava'
  if (lavaNearAt(bot)) return 'failed:lava'
  // Displacement counts sideways moves only, so a stair-down step counts too.
  if (displaced(st, bp, !bot.entity || !!bot.entity.onGround)) { setForward(bot, false); return 'done' }
  const cell = cells.find(solid)
  if (!cell) {
    st.verify = (st.verify || 0) + 1
    if (st.verify > DISPLACE_TIMEOUT_TICKS) { setForward(bot, false); return 'failed:no-progress' }
    // Walk into the cleared cut: nothing else drives the body here.
    try { const p = typeof bot.lookAt === 'function' && cells[0] && bot.lookAt(new Vec3(cells[0].position.x + 0.5, bp.y + 1.6, cells[0].position.z + 0.5), true); if (p && typeof p.catch === 'function') p.catch(() => {}) } catch (_) { /* best-effort */ }
    setForward(bot, true)
    return 'running'
  }
  if (st.digError) return 'failed:dig-error'
  if (st.digInFlight) {
    if (++st.waited > DIG_TIMEOUT_TICKS) return 'failed:dig-timeout'
    return 'running'
  }
  if (typeof bot.dig !== 'function') return 'failed:no-dig'
  const denyThrough = stuckDeny(bot, ctx, cell)
  if (denyThrough) { logDeny(cell, denyThrough); return 'failed:' + denyThrough } // idkcraft-drq
  st.digInFlight = true
  void (async () => {
    try {
      const tool = digTool(bot, cell)
      if (tool && typeof bot.equip === 'function') await bot.equip(tool, 'hand')
      await bot.dig(cell)
    } catch (_) { st.digError = true } finally { st.digInFlight = false }
  })()
  return 'running'
}

// Wait out a temporary blockage. Done only on measured displacement (9sq
// F2): a full wait with a frozen body is failed:no-progress, so a hopeless
// wait burns budget toward call_player instead of ending the episode done.
function waitRun(bot, ctx) {
  const rec = ctx.recovery
  const st = rec.st || (rec.st = { n: 0 })
  const bp = botPos(bot)
  if (!bp) return 'failed:no-pos'
  if (!st.start) {
    st.start = { x: bp.x, y: bp.y, z: bp.z }
    st.towerAir = towerAirborne(bot, ctx)
  }
  const grounded = !bot.entity || !!bot.entity.onGround
  if (st.towerAir) {
    if (grounded && solid(cellAt(bot, 0, -1, 0))) return 'done'
  } else if (displaced(st, bp, grounded)) return 'done'
  st.n++
  return st.n >= WAIT_TICKS ? 'failed:no-progress' : 'running'
}

// Call the player for a teleport, exactly once per episode. Terminal: the
// episode ends after this (release drops the goal).
function callPlayerRun(bot, ctx) {
  const rec = ctx.recovery
  if (rec.calledPlayer) return 'done'
  const bp = botPos(bot)
  const facts = recoverFacts(bot, ctx, null, null)
  const name = facts.playerName
  if (!name) return 'failed:no-player'
  try {
    bot.chat(`I'm stuck at ${Math.floor(bp.x)} ${Math.floor(bp.y)} ${Math.floor(bp.z)}, /tp ${bot.username} ${name}`)
  } catch (_) { return 'failed:chat' }
  rec.calledPlayer = true
  rec.endEpisode = true
  try { stampOnlinePage(ctx) } catch (_) { /* page stamp best-effort */ }
  return 'done'
}

const RECOVER_MENU = {
  bank_step: {
    feasible: (facts, ctx) => facts.bankStep && !recoverBanned(ctx, 'bank_step'),
    run: bankStepRun,
    verb: 'climbing the bank',
  },
  pillar_up: {
    // 4jr: a pillar to a level goal is pointless — laya took the first menu
    // item anyway, 29 times in 16 min. Climb prims need the goal above —
    // jsf.3/jsf.6 except a pit with no reachable goal (pitClimb): up is the
    // only way out.
    // p4s: placing is what just failed (3 done / 49 failed:place-error a
    // day) — after a place-error in this episode pillar_up leaves the menu.
    // 5vv: jumping to the apex in water is pointless — swim exits and
    // sidestep own the escape, not the scaffold.
    feasible: (facts, ctx) => (facts.towerAir ? facts.towerFoothold :
      ((facts.flatFill || facts.goalDy >= 1 || pitClimb(facts)) && !facts.headBlocked && !facts.pillarDeny)) &&
      facts.scaffold > 0 && !facts.placeError && !facts.water && !facts.feetSolid &&
      pillarReady(ctx), // h0lo.53: no climb right after a stranded escape
    run: pillarUpRun,
    repeatable: (facts) => (facts.goalDy >= 1 || pitChain(facts)) && facts.scaffold > 0 && !facts.placeError && !facts.water && !facts.feetSolid,
    verb: 'pillaring up',
  },
  dig_up: {
    // 9sq F1: headroom already free means nothing to dig — never offer, and
    // never chain onto free headroom either (the chain is an offer with no ask).
    // jsf.3/jsf.6: like pillar_up, a pit with no reachable goal climbs (head still blocked).
    // oz8: the own-column gate — a neighbour lip vetoes the pillar above but
    // leaves nothing to dig; the fallback keeps stand/tests literals working.
    feasible: (facts) => (facts.goalDy >= 1 || pitClimb(facts)) && facts.pickaxe && !facts.lavaNear && !facts.headDeny && (facts.ownHeadBlocked ?? facts.headBlocked),
    run: digUpRun,
    repeatable: (facts) => (facts.goalDy >= 1 || pitChain(facts)) && facts.pickaxe && (facts.ownHeadBlocked ?? facts.headBlocked),
    verb: 'digging up',
  },
  water_up: {
    // jsf.2: the bare-pit climber (no scaffold, no pickaxe). Two buckets, not
    // one: a single pour cannot ratchet (a scoop takes the top source, i.e.
    // cancels the newest pour — rig), so the combo always spends a pair.
    // High goal, or a hemmed body beside a 2-high wall with the goal far
    // away (jsf.6: the FSM arm's pitClimb gate, one formula): a known NEAR
    // level goal never climbs (one-way door, see the FSM arm). The chain
    // re-scans the combo at each stand; the strip returns both buckets.
    feasible: (facts, ctx) => (facts.bucket || 0) >= 2 && facts.combo && !facts.water && !facts.lavaNear && !facts.headBlocked &&
      (facts.goalDy >= 2 || pitClimb(facts, facts.wall2)) && !recoverBanned(ctx, 'water_up'),
    run: waterUpRun,
    repeatable: (facts) => (facts.bucket || 0) >= 2 && facts.combo && !facts.water && !facts.lavaNear && !facts.headBlocked &&
      (facts.goalDy >= 2 || pitChain(facts, facts.wall2)),
    verb: 'pouring water to swim up',
  },
  waterfall_up: {
    // i1cw: the wet climber (water_up above is dry-only: it pours from
    // buckets and vetoes facts.water). A body standing IN a player-made
    // fall with the goal above swims the sheet it stands in — no kit, no
    // pour, no strip. The run holds jump-only and reports done on leaving
    // the fall column at/above the top (the wet lip stays wet, so dryness
    // is not the signal); a stall reads failed:no-progress (an S5-known
    // string) so the menu falls through to sidestep.
    feasible: (facts, ctx) => facts.water && facts.fall && !facts.lavaNear &&
      (facts.goalDy >= 2 || pitClimb(facts, facts.wall2)) && !recoverBanned(ctx, 'waterfall_up'),
    run: waterfallUpRun,
    repeatable: (facts) => facts.water && facts.fall && !facts.lavaNear &&
      (facts.goalDy >= 2 || pitChain(facts, facts.wall2)),
    verb: 'swimming up the waterfall',
  },
  dig_pillar: {
    // vmzq.43: the pickless boxed climb — one head dig plus a pillar per
    // block instead of the staircase's three digs plus a mount. Boxed-only:
    // a 3-wide pocket centre reads walls=0/pit=no, so neither gates it, and
    // on open ground this never offers (the menu stays master-identical).
    // The climb gate mirrors the other climbers plus the boxed arms; guards
    // mirror pillar_up (water) and dig_step (lava), protection refuses at
    // dig time like every other dig. A dig kind, never banned (vmzq.47).
    // No placeError latch (r4 reverts the r3 one, revmux 02 major): a pillar
    // refusal always lands post-dig, when the head is free and this is
    // already infeasible — the latch would bind only later, at a fresh
    // column with a diggable head, where it would bar the resume and force
    // a gave-up plus a full re-entry per transient refusal. pillar_up has
    // no head coupling, so its latch usefully suppresses immediate
    // retries; here the head state already does that (rig c42c: 1
    // transient refusal, 9 s sidestep detour, climb resumed same episode).
    feasible: (facts) => facts.boxed && (facts.goalDy >= 1 || boxClimb(facts)) &&
      !facts.pickaxe && facts.scaffold > 0 && facts.digPillar && !facts.lavaNear && !facts.water && !facts.feetSolid,
    run: digPillarRun,
    repeatable: (facts) => (facts.goalDy >= 1 || boxChain(facts)) &&
      !facts.pickaxe && facts.scaffold > 0 && !facts.lavaNear && !facts.water && facts.ownHeadBlocked && !facts.feetSolid,
    chainCap: 32, // verified metres, not episodes: every chained done rose a block, fuel bounds the rest
    verb: 'digging overhead and pillaring up',
  },
  dig_step: {
    feasible: (facts) => facts.digStep != null && !facts.lavaNear,
    run: digStepRun,
    repeatable: (facts) => (facts.goalDy >= 1 || pitChain(facts)) && facts.digStep != null,
    verb: 'digging a step',
  },
  hop_step: {
    feasible: (facts, ctx) => facts.hopStep != null && Math.abs(facts.goalDy) <= 1 && !facts.lavaNear && !recoverBanned(ctx, 'hop_step'),
    run: hopStepRun,
    verb: 'hopping the step',
  },
  sidestep: {
    // Enclosed: a shuffle inside a sealed pocket never progresses (prod 2026-11-15).
    feasible: (facts, ctx) => facts.walls < 4 && !recoverBanned(ctx, 'sidestep') && !(ctx && ctx.enclosedUntil > Date.now()),
    run: sidestepRun,
    verb: 'sidestepping',
  },
  dig_through: {
    // 9sq F1: nothing solid toward the goal means nothing to tunnel.
    feasible: (facts) => facts.pickaxe && !facts.lavaNear && facts.throughBlocked && !facts.throughDeny,
    run: digThroughRun,
    verb: 'digging through',
  },
  wait: {
    feasible: () => true,
    run: waitRun,
    verb: 'waiting it out',
  },
  call_player: {
    feasible: (facts, ctx) => facts.playerOnline && !(ctx && ctx.recovery && ctx.recovery.calledPlayer) && !keyPaged(ctx),
    run: callPlayerRun,
    verb: 'calling the player',
  },
}

// --- cross-episode failure memory (idkcraft-vmzq.47) ---
//
// The p4s placeError latch lives in the episode, so a persistent refusal
// re-offers the failing kind as the FIRST pick of every new episode (prod
// run7 stall962: pillar_up refused 'still air' for ~1.5h, 82 actions, the
// bot holding a pickaxe and 19 scaffold). Streaks survive release(): a
// refused pillar leaves the menu at this spot at once, any other non-dig
// kind after RECOVER_BAN_FAILS consecutive same-spot failures — the menu
// then offers the dig-out (dig_up/dig_step/dig_through) instead of the
// loop. Dig kinds are never banned (they ARE the switch); wait and
// call_player are the episode fallback and the page, not escape attempts.
// Anchor: moving RECOVER_BAN_ANCHOR_DIST (3D — a climb-out keeps XZ) is a
// new situation and clears; a done episode re-anchors and clears the kind
// that worked; bans expire after RECOVER_BAN_MS so a one-off race retries
// instead of wedging a pillar-only pocket forever.
const RECOVER_BANNABLE = new Set(['bank_step', 'pillar_up', 'water_up', 'waterfall_up', 'hop_step', 'sidestep'])
// Shuffle kinds (idkcraft-i4wm): sidestep/hop_step dones while boxed in at
// the same floor prove nothing — the c698 loop shuffled 1 block inside a
// level-goal pit and called it done, so no fail-streak ever accrued and the
// dig-out switch never engaged. Three consecutive same-anchor same-floor
// boxed dones ban the kind like three fails do. Both are bannable already,
// so the ban binds through the existing feasible gates; open ground never
// counts (a wedge that walks 2 blocks sideways is genuinely free).
const RECOVER_SHUFFLE = new Set(['sidestep', 'hop_step'])
function recoverStreakState(ctx) {
  if (!ctx) return null
  if (!ctx.recoverStreaks || typeof ctx.recoverStreaks !== 'object') ctx.recoverStreaks = { anchor: null, fails: {} }
  if (!ctx.recoverStreaks.fails || typeof ctx.recoverStreaks.fails !== 'object') ctx.recoverStreaks.fails = {}
  if (!ctx.recoverStreaks.dones || typeof ctx.recoverStreaks.dones !== 'object') ctx.recoverStreaks.dones = {}
  return ctx.recoverStreaks
}
function recoverStreaksMoved(st, bp) {
  const a = st && st.anchor
  if (!a || typeof a.x !== 'number' || !bp) return false
  return Math.hypot(bp.x - a.x, bp.y - a.y, bp.z - a.z) > RECOVER_BAN_ANCHOR_DIST
}
function resetRecoverStreaksIfMoved(ctx, bp) {
  const st = recoverStreakState(ctx)
  if (!st) return
  if (recoverStreaksMoved(st, bp)) {
    // waterfall_up column run (i1cw 02): the climb itself rises past the 3D
    // anchor, so a same-column fail run must survive the rise — only an XZ
    // departure is a new situation for it. Every other kind still clears.
    let keepWaterfall = null
    try {
      const w = st.waterfall
      if (w && bp && typeof w.x === 'number' && typeof w.z === 'number' &&
        typeof bp.x === 'number' && typeof bp.z === 'number' &&
        Math.hypot(bp.x - w.x, bp.z - w.z) <= RECOVER_BAN_ANCHOR_DIST) keepWaterfall = w
    } catch (_) { /* anchor best-effort */ }
    st.anchor = null
    st.fails = {}
    st.dones = {} // a new situation restarts the shuffle runs too (i4wm)
    st.pageKeys = {} // a new situation re-arms every detector's page
    if (keepWaterfall) st.waterfall = keepWaterfall
    else delete st.waterfall
  }
  if (bp && !st.anchor) st.anchor = { x: bp.x, y: bp.y, z: bp.z }
}

// Online page throttle (vmzq.47r3): one page per situation per stuck key.
// Without the boxed-in latch, same-key episodes re-fire by design and each
// one ends in call_player — an unthrottled page would chat every 30-60s
// for the whole trap (revmux 01 core-1). Keyed on the detector key, not
// the spot alone: a new detector at the trap (cross-step) gets its word —
// the rw4.9.1 suite pins that repeat — while same-key re-fires stay
// silent. Moving past the anchor clears — observed every tick, so a
// departure with no episode in between still re-arms (a re-trap after a
// rescue pages again: revmux 02 Failure A, revmux 03 core-1); the stamp
// is online-only, so a
// nobody-online page never eats the owner's (Failure B); and the menu
// excludes instead of silent-done, so no phantom done hits the metrics
// (the silent-'done' shape is gone). Outside boxed pits the latch holds
// re-fires anyway, so this only ever binds where the latch doesn't.
function keyPaged(ctx) {
  try {
    const st = ctx && ctx.recoverStreaks
    const key = ctx && ctx.stuck && ctx.stuck.key
    if (!st || !key || !st.pageKeys || typeof st.pageKeys !== 'object') return false
    const at = st.pageKeys[key]
    if (typeof at !== 'number') return false
    return Date.now() - at <= danger.TTL_MS
  } catch (_) { return false }
}
function stampOnlinePage(ctx) {
  const st = recoverStreakState(ctx)
  const key = ctx && ctx.stuck && ctx.stuck.key
  if (!st || !key) return
  if (!st.pageKeys || typeof st.pageKeys !== 'object') st.pageKeys = {}
  st.pageKeys[key] = Date.now()
}
function noteRecoverFail(ctx, bp, action, outcome) {
  const st = recoverStreakState(ctx)
  if (!st || !RECOVER_BANNABLE.has(action)) return
  resetRecoverStreaksIfMoved(ctx, bp)
  // Failures leave the done runs alone (i4wm): a fail is the absence of
  // progress, like a flat done — only progress (a climbing/tunneling done,
  // a floor change, leaving the anchor) breaks the run. A done,done,fail
  // flap still bans on its third flat done.
  const prev = (st.fails[action] && st.fails[action].n) || 0
  // A refused placement fast-forwards to the ban: the pillar is known
  // broken at this spot, the next pick digs instead of re-jumping.
  // place-protected (g0z.44) bans like place-error: the yard refuses too.
  const n = (action === 'pillar_up' && (outcome === 'failed:place-error' || outcome === 'failed:place-protected'))
    ? RECOVER_BAN_FAILS : prev + 1
  st.fails[action] = { n, at: Date.now() }
  if (prev < RECOVER_BAN_FAILS && n >= RECOVER_BAN_FAILS) {
    try { console.log(`recover ban action=${action} fails=${n} outcome=${outcome} pos=${fmtPos(bp)}`) } catch (_) { /* log best-effort */ }
  }
  // waterfall_up column run (i1cw 02): top-failures record at the top of
  // the fall while the anchor sits at the floor, and the rise alone wipes
  // the 3D-anchored fails above — so the cross-episode ban never reaches 3
  // on falls 5+ high. A same-column (XZ) fail run survives the rise; only
  // an XZ departure or a waterfall_up done restarts it.
  if (action === 'waterfall_up' && bp && typeof bp.x === 'number' && typeof bp.z === 'number') {
    const w = st.waterfall
    const same = !!w && typeof w.x === 'number' && typeof w.z === 'number' &&
      Math.hypot(bp.x - w.x, bp.z - w.z) <= RECOVER_BAN_ANCHOR_DIST
    st.waterfall = { n: same ? w.n + 1 : 1, at: Date.now(), x: bp.x, y: bp.y, z: bp.z }
  }
}
function noteRecoverDone(ctx, bp, action, boxed) {
  const st = recoverStreakState(ctx)
  if (!st) return
  resetRecoverStreaksIfMoved(ctx, bp)
  if (bp) st.anchor = { x: bp.x, y: bp.y, z: bp.z }
  if (action && st.fails) delete st.fails[action]
  if (action === 'waterfall_up' && st) delete st.waterfall // progress restarts the column run
  // Shuffle-done run (i4wm): a boxed same-floor shuffle done extends the
  // kind's run, anything else restarts or clears it. Open-ground shuffles
  // never count (the fja wedge genuinely walks free). A climbing/tunneling
  // done breaks the runs only once OUT of the box (revmux 01 major): a
  // staircase that stops below the rim (near goal, or REPEATS in a deep
  // pit) releases done while still boxed, and clearing there would put the
  // shuffle back on the menu between climb episodes — rise one, shuffle,
  // fall back, re-ban, forever. Kept runs refresh their clocks (an active
  // climb is the same situation, not a transient); a stalled one lapses.
  if (!st.dones || typeof st.dones !== 'object') st.dones = {}
  if (RECOVER_SHUFFLE.has(action) && bp) {
    if (boxed) {
      const prev = st.dones[action]
      const same = !!prev && typeof prev.floor === 'number' && Math.floor(bp.y) === prev.floor &&
        typeof prev.x === 'number' && Math.hypot(bp.x - prev.x, bp.y - prev.y, bp.z - prev.z) <= RECOVER_BAN_ANCHOR_DIST
      const n = same ? prev.n + 1 : 1
      st.dones[action] = { n, floor: Math.floor(bp.y), x: bp.x, y: bp.y, z: bp.z, at: Date.now() }
      if ((same ? prev.n : 0) < RECOVER_BAN_FAILS && n >= RECOVER_BAN_FAILS) {
        try { console.log(`recover ban action=${action} dones=${n} pos=${fmtPos(bp)}`) } catch (_) { /* log best-effort */ }
      }
    } else {
      delete st.dones[action]
    }
  } else if (!boxed) {
    st.dones = {}
  } else {
    for (const k of Object.keys(st.dones)) {
      if (st.dones[k] && typeof st.dones[k] === 'object') st.dones[k].at = Date.now()
    }
  }
}
// Dead-end escalation: DEAD_END_FAILS failed escapes without the body leaving
// the spot mean enclosed, whatever enclosed.js's walkable-exit flood claimed
// (prod bot4 2026-11-19: 'walkable exit' while sidestep failed no-progress 24x).
// Opens the enclosed window: own-cell digs and the yard pillar are allowed,
// the sidestep shuffle leaves the menu.
const DEAD_END_FAILS = 4
const DEAD_END_MS = 300000 // enclosed.js GRACE_MS
function noteDeadEnd(ctx, bp, action, outcome) {
  if (!ctx || !bp) return
  const d = ctx.recoverDeadEnd
  const same = d && Math.hypot(bp.x - d.x, bp.y - d.y, bp.z - d.z) <= RECOVER_BAN_ANCHOR_DIST
  const n = same ? d.n + 1 : 1
  ctx.recoverDeadEnd = same ? { ...d, n } : { x: bp.x, y: bp.y, z: bp.z, n }
  if (n !== DEAD_END_FAILS || ctx.enclosedUntil > Date.now()) return
  // Failed hops in a finished castle are not proof of entrapment.
  // Leave the emergency override to enclosed.js's walkable-exit check.
  if (ctx.castle?.phase === 'complete' && castle.yardRing(ctx.castle, bp)) return
  ctx.enclosedUntil = Date.now() + DEAD_END_MS
  console.log(`recover dead-end action=${action} why=${String(outcome).replace(/^failed:/, '')} fails=${n} pos=${fmtPos(bp)} -> enclosed`)
}
// Menu actions the deny predicates removed.
const MENU_DENY = [['pillar_up', 'pillarDeny'], ['dig_up', 'headDeny'], ['dig_through', 'throughDeny']]
function logMenuDeadEnds(ctx, facts) {
  for (const [n, k] of MENU_DENY) {
    if (!facts[k] || !RECOVER_MENU[n].feasible({ ...facts, [k]: null }, ctx)) continue
    const log = ctx.recoverDeadLog || (ctx.recoverDeadLog = {})
    const key = `${n}:${facts[k]}`
    if (Date.now() - (log[key] || 0) < 60000) continue // one line a minute per action/reason
    log[key] = Date.now()
    console.log(`recover dead-end action=${n} why=${facts[k]}`)
  }
}
function pillarReady(ctx) {
  return !recoverBanned(ctx, 'pillar_up') && !(ctx?.strandedBackoffUntil > Date.now())
}
function recoverBanned(ctx, action) {
  try {
    const st = ctx && ctx.recoverStreaks
    if (!st || !RECOVER_BANNABLE.has(action)) return false
    if (recoverStreakFresh(st.fails && st.fails[action])) return true
    // waterfall_up column run (i1cw 02): same n/at shape as a fail streak,
    // but XZ-anchored so it survives the 3D reset on tall falls.
    if (action === 'waterfall_up' && recoverStreakFresh(st.waterfall)) return true
    return recoverStreakFresh(st.dones && st.dones[action]) // three flat boxed shuffles (i4wm)
  } catch (_) { return false }
}
function recoverStreakFresh(e) {
  return !!e && (e.n || 0) >= RECOVER_BAN_FAILS &&
    typeof e.at === 'number' && Date.now() - e.at <= RECOVER_BAN_MS
}
// Done-ban only (i4wm): sidestep's shuffle run hit 3, regardless of its
// fail streak. Gates the post-shuffle staircase arm below — and only that:
// a fail-ban keeps the legacy fall-through (dig_through/wait/call), so
// fail-storm spots behave exactly as before. Oracle-safe by construction:
// one shuffle done ends its episode, so 3 dones need 3+ episodes and every
// stuck spot caps at 2 (DUGPIT-VALIDATE at 1).
function recoverShuffleBanned(ctx, action) {
  try {
    const st = ctx && ctx.recoverStreaks
    if (!st || !RECOVER_SHUFFLE.has(action)) return false
    return recoverStreakFresh(st.dones && st.dones[action])
  } catch (_) { return false }
}

// --- episode ---

function goalClose(a, b) {
  if (!a || !b) return !a && !b
  if (typeof a.x !== 'number' || typeof b.x !== 'number') return false
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= 2
}

function anyPlayerOnline(bot) {
  try {
    return Object.keys(worker.players(bot)).length > 0
  } catch (_) { /* roster best-effort */ }
  return false
}

// Rest gave-up marker (q0h): while the rest step keeps failing at one
// point, raises hold their fire there. Relocation clears it in any step or
// mode (core-1): called every tick (stuck.update) and from the gate.
const REST_GIVE_UP_DIST = 2
function clearRelocatedRestMark(ctx, bot) {
  try {
    const at = ctx && ctx.restGaveUpAt
    if (!at || typeof at.x !== 'number') return
    const bp = botPos(bot)
    if (bp && Math.hypot(bp.x - at.x, bp.z - at.z) > REST_GIVE_UP_DIST) {
      ctx.restGaveUpAt = null
      ctx.restGaveUpCalled = false
      ctx.restGaveUps = 0
    }
  } catch (_) { /* marker best-effort */ }
}

function restGaveUpHolds(ctx, bot) {
  try {
    if (!ctx || !ctx.work || ctx.step !== 'rest') return false
    const at = ctx.restGaveUpAt
    if (!at || typeof at.x !== 'number') return false
    // A player online lapses the hold once per mark (rounds 2-3): one episode
    // must stay reachable so MAX_FAILS asks for a teleport — afterwards the
    // point holds even online until relocation, instead of paging every
    // episode. The marker stays across roster changes; relocation clears all.
    if (anyPlayerOnline(bot) && !ctx.restGaveUpCalled) return false
    const bp = botPos(bot)
    if (!bp) return true // no position: hold, never spin blind
    if (Math.hypot(bp.x - at.x, bp.z - at.z) > REST_GIVE_UP_DIST) {
      clearRelocatedRestMark(ctx, bot)
      return false
    }
    return true
  } catch (_) { return false }
}

// Raise the stuck fact (stuck.js is the only caller). True on the
// transition; false when an episode runs, the fact is set, or the release
// latch holds the same situation (by+key, and a close goal unless spot:).
// A moved goal clears the latch and raises fresh.
function setStuck(ctx, by, goal, key) {
  if (!ctx || ctx.recovery || ctx.stuck) return false
  const g = goal && typeof goal.x === 'number' ? { x: goal.x, y: goal.y, z: goal.z } : null
  const k = key || by || 'unknown'
  const L = ctx.recoverLatch
  if (L && L.by === (by || 'unknown') && L.key === k) {
    // spot: keys latch on the key alone (the goal they carry is random or
    // irrelevant); other keys latch on a close goal (a moved goal is new).
    if (k.startsWith('spot:') || goalClose(L.goal, g)) return false
    ctx.recoverLatch = null // same detector, moved situation: fresh episode
  }
  ctx.stuck = { by: by || 'unknown', goal: g, key: k }
  return true
}

function blockNameOf(b) {
  try {
    return (b && typeof b.name === 'string' && b.name) || '?'
  } catch (_) { return '?' }
}

// Hop diagnostics (ak4): why the mount does or does not fire — ground
// contact, vertical speed, the step column and the own column above the
// head. Best-effort: unknown sides read '?'.
function hopDetail(bot, ctx) {
  let og = '?'
  let vy = '?'
  try {
    og = !bot.entity ? '?' : bot.entity.onGround ? '1' : '0'
    const v = bot.entity && bot.entity.velocity
    vy = v && typeof v.y === 'number' ? v.y.toFixed(2) : '?'
  } catch (_) { /* telemetry best-effort */ }
  let dir = null
  try { dir = ctx && ctx.recovery && ctx.recovery.st && ctx.recovery.st.dir } catch (_) { dir = null }
  if (!dir) {
    try { dir = findHopStepDir(bot, ctx && ctx.stuck && ctx.stuck.goal) } catch (_) { dir = null }
  }
  const nm = (dx, dy, dz) => blockNameOf(cellAt(bot, dx, dy, dz))
  const step = dir ? nm(dir[0], 0, dir[1]) : '?'
  const above = dir ? nm(dir[0], 1, dir[1]) : '?'
  const head = dir ? nm(dir[0], 2, dir[1]) : '?'
  return `hop=og:${og},vy:${vy},step:${step},above:${above},head:${head},col2:${nm(0, 2, 0)}`
}

// Chosen lines (fja) carry the facts text plus feet/head/next block names,
// so a pit, water and a wall read apart in prod logs. facts is null on
// terminal/continue lines: pos alone there.
function logRecover(bot, ctx, action, source, outcome, facts) {
  let extra = ''
  if (facts) {
    let next = '?:?'
    try {
      let n = ctx && ctx.lastPathNext
      // v2 (Baritone bridge) emits no path nodes, so lastPathNext stays null:
      // fall back to the goal (stuck goal, else the one decide() saw die) so
      // the heading still reaches the log; a level goal (no y) reads the
      // bot's own y. A Vec3, as blockAt floors it.
      if (!n || typeof n.x !== 'number') {
        const g = (ctx && ctx.stuck && ctx.stuck.goal) || (ctx && ctx.recovery && ctx.recovery.goalHint)
        if (g && typeof g.x === 'number' && typeof g.z === 'number') {
          n = new Vec3(g.x, typeof g.y === 'number' ? g.y : Math.floor(botPos(bot).y), g.z)
        }
      }
      if (n && typeof n.x === 'number') {
        next = `${n.x},${n.y},${n.z}:${blockNameOf(bot.blockAt && bot.blockAt(n))}`
      }
    } catch (_) { /* next best-effort */ }
    extra = ` facts=${recoverText(facts)} feet=${blockNameOf(cellAt(bot, 0, 0, 0))} ` +
      `head=${blockNameOf(cellAt(bot, 0, 1, 0))} next=${next}`
  }
  if (action === 'hop_step') extra += ` ${hopDetail(bot, ctx)}`
  if (outcome === 'failed:place-error') {
    try {
      const pe = ctx && ctx.recovery && ctx.recovery.st && ctx.recovery.st.placeErr
      if (pe) extra += ` err=${pe}`
    } catch (_) { /* err best-effort */ }
  }
  console.log(`recover action=${action} source=${source} outcome=${outcome} pos=${fmtPos(botPos(bot))}${extra}`)
  // gwvg: the last terminal outcome survives clearStuck for status();
  // starts ('chosen') and continuations ('continue') are not outcomes.
  if (ctx && outcome !== 'chosen' && outcome !== 'continue') ctx.lastRecover = { action, outcome, at: Date.now() }
}

// One page per pit per mark TTL: the latch zone is the same avoid radius
// that triggers paging, so gave-ups wandering one pit floor (revmux
// 01-review: A-B-A ping-pong inside 6 blocks) page once, not per episode.
// Relocation past the pit (or an expired mark) re-arms.
function repeatPaged(ctx, bp) {
  const pg = ctx && ctx.repeatGaveUpPage
  if (!pg || typeof pg.x !== 'number' || typeof pg.z !== 'number') return false
  if (typeof pg.at !== 'number' || Date.now() - pg.at > danger.TTL_MS) return false
  return Math.hypot(bp.x - pg.x, bp.z - pg.z) <= danger.AVOID_RADIUS
}

// Episode end: drop the pathfinder goal (a stale goal re-wedges the next
// tick — idkcraft-yvi), resume the owning mode, clear the fact. done =
// an escape worked; gave-up = budget spent, target stays dropped.
function release(bot, ctx, how) {
  const rec = ctx.recovery || {}
  // Boxed-in read once: the shuffle-done guard and the latch skip share it
  // (i4wm hoist — a pure read moved up, no behaviour change).
  let boxed = false
  try { boxed = boxedIn(bot) } catch (_) { boxed = false }
  // A done episode re-anchors the cross-episode memory and clears the kind
  // that worked; gave-ups keep their streaks for the next episode (vmzq.47).
  if (how === 'done') {
    try { noteRecoverDone(ctx, botPos(bot), rec.action, boxed) } catch (_) { /* bans best-effort */ }
  }
  // drop-goal (kl19) ends like a gave-up for the owner, minus the pit mark/page
  const gaveUp = how === 'gave-up' || how === 'drop-goal'
  const by = (ctx.stuck && ctx.stuck.by) || 'unknown'
  // Rest escalation (q0h): consecutive gave-ups in the rest step fail it, so
  // the goal arbiter reconsiders instead of spinning episodes in one pit. A
  // done episode is progress and clears the count; other steps never feed it.
  if (gaveUp && ctx.work && ctx.step === 'rest') {
    ctx.restGaveUps = (ctx.restGaveUps || 0) + 1
    if (ctx.restGaveUps >= REST_GAVE_UPS) {
      ctx.restGaveUps = 0
      try {
        const bp = botPos(bot)
        ctx.restGaveUpAt = bp ? { x: bp.x, y: bp.y, z: bp.z } : null
      } catch (_) { ctx.restGaveUpAt = null }
      ctx.restGaveUpCalled = false // fresh mark, fresh lapse
      stepFailed(ctx, 'cannot-reach-home')
    }
    // One lapse per mark: a gave-up while marked and online consumes it —
    // whether the /tp chat landed or the player was out of entity range
    // (failed:no-player) — so the point then holds even online until
    // relocation instead of paging or spinning every episode.
    if (ctx.restGaveUpAt && anyPlayerOnline(bot)) ctx.restGaveUpCalled = true
  } else {
    ctx.restGaveUps = 0
    if (how === 'done') { ctx.restGaveUpAt = null; ctx.restGaveUpCalled = false }
    // Budget spent on wait = no real escape was feasible: fail the step so
    // the goal FSM picks other work instead of re-entering the same wait loop.
    if (how === 'gave-up' && rec.action === 'wait' && ctx.work && ctx.step && !isFinished(ctx.stepStatus)) stepFailed(ctx, 'stuck')
  }
  try {
    if (bot.pathfinder && bot.pathfinder.goal && typeof bot.pathfinder.setGoal === 'function') {
      bot.pathfinder.setGoal(null)
    }
  } catch (_) { /* body best-effort */ }
  setJump(bot, false)
  if (by === 'lead' && ctx.lead) {
    // One escape episode per order: a still-stuck order gives up next, like
    // the old second nudge. A gave-up episode clears the order itself. The
    // stall counters restart so the resume gets a fresh give-up window.
    // nudgedAt marks real gain: only getting closer than the release point
    // earns fresh strikes (walking back to the wedge is not progress).
    ctx.lead.nudged = true
    try {
      const bp = botPos(bot)
      const t = ctx.lead.pos
      const atRelease = (bp && t) ? Math.round(Math.hypot(t.x - bp.x, t.y - bp.y, t.z - bp.z)) : null
      // The wedge point, not the release point, marks no-gain: a sidestep
      // away from the goal must not re-arm the budget on the walk back.
      const atWedge = ctx.lead.stallDist
      ctx.lead.nudgedAt = (atWedge != null && atRelease != null) ? Math.min(atWedge, atRelease)
        : (atWedge != null ? atWedge : atRelease)
    } catch (_) { ctx.lead.nudgedAt = null }
    ctx.lead.stuckTicks = 0
    ctx.lead.workTicks = 0
    if (gaveUp) ctx.lead = null
  }
  if (by === 'gather' && ctx.gather) {
    // An escape may have moved the bot somewhere reachable: scan fresh.
    // On gave-up the step's failed:* final stands and the arbiter moves on.
    if (!gaveUp) { ctx.gather.skip.clear(); ctx.gather.streak = 0 }
  }
  // Release latch (consulted by stuck.js COOLDOWN). The ticker latch
  // anchors on gave-up only (rra round 2): a 'done' may be a partial climb
  // still in the pit, and latching it would end all escapes with no page.
  // Lead latches too (6x7.2), or a mining stall re-fires every slow
  // threshold and the order never gives up. Never while boxed in
  // (vmzq.47): the latch re-arms past LATCH_REARM horizontal blocks, which
  // a boxed body cannot reach — latching it would end all escapes with no
  // page. Anything the body can walk out of (corridor, doorway, house
  // corner — the open side reaches past the re-arm) keeps the latch. The
  // cross-episode bans bound the re-fire loop instead (menus shrink; the
  // online page fires once per situation per detector, the nobody-online
  // page stays throttled by repeatPaged).
  if (!boxed && (by === 'follow' || by === 'roam' || by === 'gather' || by === 'home' || by === 'lead' || (by === 'no-displacement' && gaveUp))) {
    const sk = (ctx.stuck && ctx.stuck.key) || by
    const sg = ctx.stuck && ctx.stuck.goal
    ctx.recoverLatch = { by, key: sk, goal: sg ? { x: sg.x, y: sg.y, z: sg.z } : null }
    if (by === 'home' || by === 'roam' || by === 'no-displacement' || by === 'lead') {
      // Static goals: goal-closeness cannot tell one wedge from the next,
      // so anchor the release point (re-arms past the latch radius); lead
      // also keeps its no-gain mark (M3, core-4).
      const bp = botPos(bot)
      if (bp) ctx.recoverLatch.at = { x: bp.x, y: bp.y, z: bp.z }
      if (by === 'lead' && ctx.lead) ctx.recoverLatch.mark = ctx.lead.nudgedAt
    }
  } else if (by === 'no-displacement' && ctx.recoverLatch && ctx.recoverLatch.by === 'no-displacement') {
    ctx.recoverLatch = null
  }
  if (how === 'gave-up') {
    // Repeat page (rw4.9): gave up where a live mark already sits and
    // nobody is online — a resourceless pit is inescapable alone (prod
    // 2026-09-27 ground 3 dusks in one hole), so page the owner once per
    // mark; chat persists in the server log for the next session. Online
    // paging stays with the call_player menu item, and the rest step stays
    // with its own q0h escalation (gave-up hold + online lapse), which
    // already owns repeats there.
    try {
      const bp = botPos(bot)
      const restOwned = !!(ctx && ctx.work && ctx.step === 'rest')
      if (bp && !restOwned && !anyPlayerOnline(bot) && danger.near(ctx, bp) && !repeatPaged(ctx, bp)) {
        bot.chat(`I'm stuck at ${Math.floor(bp.x)} ${Math.floor(bp.y)} ${Math.floor(bp.z)} again with nobody online, /tp ${bot.username} <your-name>`)
        ctx.repeatGaveUpPage = { x: bp.x, y: bp.y, z: bp.z, at: Date.now() }
        console.log(`repeat gave-up at ${fmtPos(bp)}, owner paged`)
      }
    } catch (_) { /* paging best-effort */ }
    // Pit memory (mnx): the release point stays dangerous, so explore and
    // gather do not lead back into it. call_player ends here too
    // (endEpisode -> gave-up), same mark.
    try { danger.mark(ctx, botPos(bot)) } catch (_) { /* memory best-effort */ }
  }
  ctx.lastGoalKey = ''
  if (rec.towerGoal && lighthouseWork(bot, ctx)) ctx.castleGoalIdx = -1
  ctx.stuckResets = 0
  ctx.placeErrors = 0
  ctx.stuckTicks = 0
  ctx.jumpCooldown = 0
  // uqhp round 2: the streak family resets together — a stale 60-tick budget
  // would wedge the next dig leg after 30 ticks (the pre-fix shape).
  ctx.digStills = 0
  ctx.buriedStills = 0 // vmzq.42 r2: or every buried episode after the first re-raises on its first tick
  ctx.stuck = null
  ctx.recovery = null
  // Terminal dones are already counted by decide() per finished primitive;
  // counting here too doubled outcome=done in prod (fja). gave-up is only
  // ever recorded here.
  if (how !== 'done') metrics.recover.inc({ action: rec.action || 'none', source: rec.source || 'fsm', outcome: how })
  logRecover(bot, ctx, rec.action || 'none', rec.source || 'fsm', how)
  return { action: 'idle', sprint: false, source: rec.source || 'fsm' }
}

// idkcraft-kl19: a goal >= DROP_GOAL_DY up on open ground with no climb
// primitive feasible (no scaffold, no pickaxe/bucket/dig_step) cannot be
// reached by sidestep/wait/call: drop it at entry instead of burning the 28 s
// budget. Pits keep the old path (call_player/page/mark); follow keeps its
// player (stuck.js asks for help there).
// ponytail: fixed threshold, same as gather's CLIFF_DY.
const DROP_GOAL_DY = 3
function dropGoal(ctx, facts) {
  // Only on a terminal planner verdict: a plain wedge on a hill is not a cliff.
  if (ctx.lastPathStatus !== 'noPath' && ctx.lastPathStatus !== 'timeout') return false
  if (facts.towerAir) return false // the current fall may put the work back in reach
  if (facts.goalDy < DROP_GOAL_DY || facts.scaffold > 0 || facts.pit || (ctx.stuck && ctx.stuck.by === 'follow')) return false
  // Steep only (horizontal <= 3x rise): a far goal up a long slope is still
  // walkable, and sidestep walking goalward may free it.
  if (Math.sqrt(Math.max(0, facts.goalDist * facts.goalDist - facts.goalDy * facts.goalDy)) > 3 * facts.goalDy) return false
  return !['pillar_up', 'dig_up', 'water_up', 'waterfall_up', 'dig_step'].some((n) => {
    try { return RECOVER_MENU[n].feasible(facts, ctx) } catch (_) { return false }
  })
}

// Stall-point planner for stuck recovery (idkcraft-vhlb.4). The FSM stays
// the first try (fast, free); once a primitive failed in this episode — or
// at entry when the FSM pick already failed at this spot — the choice goes
// to brain.plan() (JEV or the LLM) with the shaped feasible menu and the
// rich stall state. Async like task.js fireWatchdog: fire, hold the body
// still (planHold: the wait slot, no waitRun) and consume on a later tick;
// an answer for an episode that ended or re-fired is dropped. Any planner
// failure, a hung call past PLAN_HOLD_MS, or an answer the fresh menu no
// longer offers falls back to the FSM pick — never worse than FSM-only.
// No plan() on the brain: today's path, unchanged.
const PLAN_HOLD_MS = 12000 // brain.js PLAN_TIMEOUT_MS (10 s) + slack for a hung promise
const PLAN_INSTRUCTIONS = 'The bot is physically stuck on its way to a goal. attempts lists the escape ' +
  'primitives already tried this episode with outcomes, failed_here the kinds that failed at this spot ' +
  'before, world the blocks around its feet. Pick the one recovery action most likely to free it; ' +
  'do not repeat a failed action unless the world changed.'

function wantsPlan(ctx, rec, facts, names) {
  const brain = ctx && ctx.brain
  if (!brain || typeof brain.plan !== 'function' || !rec) return false
  if ((rec.fails || 0) >= 1) return true
  if (rec.attempts > 0) return false // entry only below
  const st = ctx.recoverStreaks
  const fsm = recoverFsm(facts, names)
  return !!(st && st.fails && st.fails[fsm] && st.fails[fsm].n >= 1)
}

// The model menu chooseRecovery would ask: 4jr exclusion + y34 shaping.
// The planner never pages earlier than the FSM would (A/B: JEV picked
// call_player over the FSM's dig_step on a healthy pit and paged — a
// regression vs the strict maxCalls gate): call_player stays on the plan
// menu only when it is the FSM pick; MAX_FAILS still pages as before.
function askMenu(facts, names) {
  const failedM = /^(bank_step|pillar_up|dig_up|waterfall_up|water_up|dig_pillar|dig_step|hop_step|sidestep|dig_through|wait|call_player):failed/.exec((facts && facts.last) || '')
  const unshaped = (failedM && names.length > 1) ? names.filter((n) => n !== failedM[1]) : names
  const fsm = recoverFsm(facts, names)
  return shapeRecoverMenu(unshaped, facts).filter((n) => n !== 'call_player' || fsm === 'call_player')
}

// Fire one plan() call; true = in flight (the caller holds), false = no
// call (menu of one: the only-option path answers without a model).
function firePlan(bot, ctx, rec, facts, names) {
  const ask = askMenu(facts, names)
  if (ask.length <= 1) return false
  const criteria = {}
  for (const n of ask) criteria[n] = RECOVER_CRITERIA[n]
  let s = {}
  try { s = require('../stall-state').stallState(bot, ctx, null) } catch (_) { s = {} }
  const st = ctx.recoverStreaks
  const failedHere = {}
  try { for (const k of Object.keys((st && st.fails) || {})) failedHere[k] = st.fails[k].n } catch (_) { /* best-effort */ }
  const req = {
    state: {
      situation: 'stuck',
      facts: recoverText(facts),
      attempts: (rec.tries || []).slice(),
      failed_here: failedHere,
      target: { goal_dy: facts.goalDy, goal_dist: facts.goalDist, player: facts.playerOnline ? 'online' : 'none' },
      world: s.world,
      world_legend: s.world_legend,
      inventory: s.inventory,
    },
    instructions: PLAN_INSTRUCTIONS,
    criteria,
  }
  const seq = (rec.planSeq = (rec.planSeq || 0) + 1)
  rec.plan = { seq, firedAt: Date.now(), answer: null, fsm: recoverFsm(facts, names) }
  const brain = ctx.brain
  Promise.resolve()
    .then(() => brain.plan(req))
    .then((ans) => onRecoverPlan(ctx, rec, seq, ans, null), (err) => onRecoverPlan(ctx, rec, seq, null, err))
  return true
}

// Resolver: store for the next tick; a stale answer (the episode ended or a
// newer call fired) is dropped.
function onRecoverPlan(ctx, rec, seq, ans, err) {
  try {
    if (!ctx || ctx.recovery !== rec || !rec.plan || rec.plan.seq !== seq || rec.plan.answer) return
    if (err || !ans || typeof ans.step !== 'string') {
      const msg = String((err && err.message) || err || '')
      rec.plan.answer = { error: (err && err.name === 'TimeoutError') ? 'timeout' : (!err || /missing/.test(msg)) ? 'invalid' : /http/.test(msg) ? 'http' : 'error' }
      return
    }
    rec.plan.answer = {
      step: ans.step,
      source: typeof ans.source === 'string' ? ans.source : 'plan',
      conf: typeof ans.confidence === 'number' ? ans.confidence : null,
      reason: typeof ans.reason === 'string' ? ans.reason : '',
    }
  } catch (_) { /* a dropped answer falls back on the hold deadline */ }
}

// Consume: the planner's pick when the fresh menu still offers it, else the
// FSM (chooseRecovery with no brain = only-option or fsm).
async function consumeRecoverPlan(ctx, rec, facts, names) {
  const p = rec.plan || {}
  const a = p.answer || { error: 'timeout' }
  rec.planHold = false
  rec.plan = null
  const ms = Date.now() - (p.firedAt || Date.now())
  const ask = askMenu(facts, names)
  const fsm = recoverFsm(facts, names)
  const why = a.error ? a.error : !ask.includes(a.step) ? 'stale' : null
  try {
    console.log(`recover plan source=${a.source || 'plan'} answer=${a.step || 'none'} fsm=${fsm} why=${why || 'ok'} ms=${ms} ` +
      `conf=${a.conf === null || a.conf === undefined ? '?' : Number(a.conf).toFixed(2)} menu=${ask.join(',')} reason=${JSON.stringify(a.reason || '')}`)
  } catch (_) { /* log best-effort */ }
  if (!why) return { action: a.step, source: a.source, fsm, model: a.source }
  metrics.escalation.inc({ from: a.source || 'plan', to: 'fsm', reason: why === 'stale' ? 'invalid' : why })
  const fb = await chooseRecovery(null, facts, names)
  return fb.source === 'fsm' ? { ...fb, source: 'stub-fallback' } : fb
}

// Decision point: entry (no episode) or a finished primitive. A running
// primitive keeps its action with no re-ask. Returns a BEHAVIOURS action
// (the primitive) or idle after release.
async function decide(bot, ctx, state, target, local = null) {
  const facts = recoverFacts(bot, ctx, state, target)
  const text = recoverText(facts)
  let rec = ctx.recovery
  if (rec && rec.planHold) {
    if (!(rec.plan && rec.plan.answer) && rec.plan && Date.now() - rec.plan.firedAt < PLAN_HOLD_MS) {
      return { action: 'wait', sprint: false, source: 'plan-wait' }
    }
  } else if (rec && rec.status === 'running') {
    return { action: rec.action, sprint: false, source: rec.source }
  }
  if (!rec) {
    rec = ctx.recovery = { action: null, source: null, model: null, status: 'starting', st: null, attempts: 0, fails: 0, repeats: 0, last: null, calledPlayer: false, endEpisode: false, lastDy: null, lastY: null, flats: 0, placeError: (ctx.placeErrors || 0) > 0, local }
    rec.towerGoal = ctx.stuck?.towerGoal || lighthousePlacementGoal(bot, ctx)
    // A new episode elsewhere is a new situation: anchored streaks from a
    // far pit must not shape this menu (vmzq.47).
    try { resetRecoverStreaksIfMoved(ctx, botPos(bot)) } catch (_) { /* bans best-effort */ }
    metrics.routes.inc({ route: 'hard', reason: 'stuck' })
    // Drop the stale goal first: a live GoalFollow/GoalNear keeps driving
    // the executor (jump/forward overrides at 20 Hz) and fights every
    // primitive except sidestep, which sets its own goal afterwards.
    try {
      if (bot.pathfinder && bot.pathfinder.goal && typeof bot.pathfinder.setGoal === 'function') {
        const g = bot.pathfinder.goal // 2y8h: heading for the log lines, read before it dies
        if (typeof g.x === 'number' && typeof g.z === 'number') rec.goalHint = { x: g.x, y: g.y, z: g.z }
        bot.pathfinder.setGoal(null)
      }
    } catch (_) { /* body best-effort */ }
    if (dropGoal(ctx, facts)) {
      if (local) local.result = 'exhausted'
      logRecover(bot, ctx, 'none', 'fsm', 'drop-goal', facts)
      return release(bot, ctx, 'drop-goal')
    }
  } else if (!rec.planHold) {
    // A primitive finished: record the outcome, then continue, re-ask, or
    // give up. Terminal states feed the next facts as last=<action>:<outcome>.
    const prev = rec.action
    const outcome = rec.status
    const source = rec.source || 'fsm'
    rec.last = { action: prev, outcome }
    if (prev === 'bank_step' && rec.st?.edited) rec.bankEdited = true
    if (rec.st?.air) rec.towerFootholdTried = true
    // vhlb.4: the episode's attempts ring for plan() (bounded by MAX_FAILS + REPEATS chains).
    if (!Array.isArray(rec.tries)) rec.tries = []
    rec.tries.push({ action: prev, out: outcome })
    if (rec.tries.length > 8) rec.tries.shift()
    if (outcome === 'failed:place-error') rec.placeError = true
    // The choice below must see the just-recorded outcome: facts was built
    // before it, so FSM escalation and the model-menu exclusion would both
    // read the previous last (4jr: the model repeated pillar_up live).
    facts.last = `${prev}:${outcome}`
    metrics.recover.inc({ action: prev, source, outcome: outcome === 'done' ? 'done' : outcome })
    // Failed primitives leave a log line, not just a metric (ak4): done
    // already logs through release(), failures never did.
    if (outcome !== 'done') logRecover(bot, ctx, prev, source, outcome)
    // Cross-episode memory (vmzq.47): the streak survives release(), so a
    // kind that keeps failing at this spot leaves future menus.
    if (outcome !== 'done') {
      try { noteRecoverFail(ctx, botPos(bot), prev, outcome) } catch (_) { /* bans best-effort */ }
      try { noteDeadEnd(ctx, botPos(bot), prev, outcome) } catch (_) { /* escalation best-effort */ }
      // vmzq.43 r2: a placement refusal breaks the SPOT, not the kind — a
      // dig_pillar refusal retires pillar_up there too (its head is dug,
      // so pillar_up would otherwise retry the same refused cell next).
      if (prev === 'dig_pillar' && (outcome === 'failed:place-error' || outcome === 'failed:place-protected')) {
        try { noteRecoverFail(ctx, botPos(bot), 'pillar_up', outcome) } catch (_) { /* bans best-effort */ }
      }
    }
    // A finished goal-owner (sidestep) leaves its GoalNear live, and the
    // next primitive's direct drive would fight the lib at 20 Hz (7gt:
    // revmux-01 found hop's instance) — decide() is the one choke point
    // between primitives, so the stale goal dies here. Chains are safe:
    // pillar/dig_up/dig_step set no goals (dig_step mounts direct since
    // jsf.4), and release() clears again anyway.
    try {
      if (bot.pathfinder && bot.pathfinder.goal && typeof bot.pathfinder.setGoal === 'function') {
        bot.pathfinder.setGoal(null)
      }
    } catch (_) { /* body best-effort */ }
    if (outcome === 'done') {
      if (rec.endEpisode || rec.st?.air || !(RECOVER_MENU[prev] && RECOVER_MENU[prev].repeatable)) {
        if (local) local.result = 'progress'
        return release(bot, ctx, rec.endEpisode ? 'gave-up' : 'done')
      }
      const fresh = recoverFacts(bot, ctx, state, target)
      // Chain without re-asking only while making progress: toward the goal
      // (goalDy falling) with a goal, upward without one — goalDy stays 0
      // on the goal-less path, so the goal arm would stop a pit chain after
      // one repeat (revmux 01: every goal-less episode climbed at most 2
      // blocks). A far-goal pit climb (jsf.6) joins the upward arm: with a
      // level goal 300 out, live goalDy samples the mid-air arc and the
      // goal arm would stop the chain after 1-2 blocks (revmux jsf.6-01
      // major). High goals keep the goal arm (falling goalDy is real
      // progress there); near level goals never climb. A done fires the
      // tick the ack lands, often mid-air, so the next cycle starts at the
      // old floor and re-verifies it once before the climb resumes (prod
      // and mock alike): one flat twin chains free, a second flat or a
      // fell-back done ends the episode. REPEATS counts risen dones, so a
      // flat twin never eats the climb budget either way.
      let closer
      if (fresh.goalDist === null || (fresh.goalDy < 2 && pitChain(fresh, fresh.pit || fresh.wall2))) {
        // Verified height, not live height: the verified block (the
        // cycle's startFloor) tracks the climb while live y samples the
        // mid-air arc. Primitives without a startFloor (dig_up) fall back
        // to the live floor.
        const st = rec.st
        const verifiedY = (st && typeof st.startFloor === 'number') ? st.startFloor : null
        const bp = botPos(bot)
        const feetY = verifiedY !== null ? verifiedY : (bp ? Math.floor(bp.y) : null)
        // == null: null on entry, undefined on hand-built ctx — both first.
        if (feetY !== null && (rec.lastY == null || feetY > rec.lastY)) {
          rec.lastY = feetY
          rec.flats = 0
          rec.repeats = (rec.repeats || 0) + 1
          closer = true
        } else if (feetY !== null && feetY === rec.lastY && (rec.flats || 0) < 1) {
          rec.flats = (rec.flats || 0) + 1
          closer = true
        } else {
          closer = false
        }
      } else {
        rec.repeats = (rec.repeats || 0) + 1
        closer = rec.lastDy === null || fresh.goalDy < rec.lastDy
      }
      const chainCap = (RECOVER_MENU[prev] && RECOVER_MENU[prev].chainCap) || REPEATS
      if (!rec.flatFill && closer && rec.repeats < chainCap && RECOVER_MENU[prev].repeatable(fresh)) {
        // A boxed chain is one situation (i4wm r3): follow the streak anchor
        // along it, or the per-tick move-reset (stuck.js, which also runs
        // mid-episode) reads a 4-block staircase as leaving and wipes the
        // done-runs mid-chain — the release-time keep then has nothing to
        // keep and the shuffle returns between climb episodes (revmux 02
        // major). Page stamps re-arm only past 3 blocks from the old anchor
        // (revmux 03 minor — an unconditional clear would re-page every
        // episode); unboxed chains keep legacy wipes (an escaping climb is
        // a fresh start outside).
        if (fresh && fresh.boxed) {
          try {
            const st = recoverStreakState(ctx)
            const bp = botPos(bot)
            if (st && bp) {
              if (recoverStreaksMoved(st, bp)) st.pageKeys = {}
              st.anchor = { x: bp.x, y: bp.y, z: bp.z }
            }
          } catch (_) { /* bans best-effort */ }
        }
        rec.lastDy = fresh.goalDy
        rec.status = 'running'
        rec.st = null
        logRecover(bot, ctx, prev, source, 'continue')
        return { action: prev, sprint: false, source }
      }
      if (local) local.result = 'progress'
      return release(bot, ctx, 'done')
    }
    rec.fails = (rec.fails || 0) + 1
    rec.repeats = 0
    if (!local && rec.fails >= MAX_FAILS) {
      // Pilot budget spent: one call for help (when anyone can hear it),
      // then the goal is dropped. call_player runs through the normal
      // choice path so its chat and metric stay in one place.
      const names = RECOVER_ORDER.filter((n) => {
        try { return RECOVER_MENU[n].feasible(recoverFacts(bot, ctx, state, target), ctx) } catch (_) { return false }
      })
      // A just-failed call_player (nobody online to hear it) must not be
      // re-picked: feasibility stays true while calledPlayer is false, so
      // without this the episode loops 'chosen' forever. Falls through to
      // gave-up below instead.
      if (names.includes('call_player') && (!rec.last || rec.last.action !== 'call_player')) {
        rec.action = 'call_player'
        rec.source = 'fsm'
        rec.model = null
        rec.status = 'running'
        rec.st = null
        rec.attempts = (rec.attempts || 0) + 1
        metrics.recover.inc({ action: 'call_player', source: 'fsm', outcome: 'chosen' })
        logRecover(bot, ctx, 'call_player', 'fsm', 'chosen')
        return { action: 'call_player', sprint: false, source: 'fsm' }
      }
      return release(bot, ctx, 'gave-up')
    }
  }
  // Fresh choice: feasible menu through the smart model, FSM on failure.
  const flatFill = facts.flatFill && { order: ctx.flat, dim: bot.game.dimension, ...bot.entity.position.floored() }
  const airAction = facts.towerAir && (!local && !rec.towerFootholdTried && RECOVER_MENU.pillar_up.feasible(facts, ctx) ? 'pillar_up' : 'wait')
  const names = RECOVER_ORDER.filter((n) => {
    if (airAction && n !== airAction) return false
    if (local && (!NO_EDIT_RECOVER.has(n) || local.attempts.has(n))) return false
    if (rec.bankEdited && n !== 'wait' && n !== 'call_player' && !NO_EDIT_RECOVER.has(n)) return false
    try { return RECOVER_MENU[n].feasible(facts, ctx) } catch (_) { return false }
  })
  try { logMenuDeadEnds(ctx, facts) } catch (_) { /* log best-effort */ }
  let choice
  if (local) {
    const action = recoverFsm(facts, names)
    if (action === 'wait') {
      local.result = 'exhausted'
      return release(bot, ctx, 'exhausted')
    }
    choice = { action, source: 'fsm', model: null }
  } else if (names.includes('bank_step') && !rec.planHold) {
    choice = { action: 'bank_step', source: 'fsm', model: null }
  } else if (rec.planHold) {
    choice = await consumeRecoverPlan(ctx, rec, facts, names)
  } else {
    if (wantsPlan(ctx, rec, facts, names) && firePlan(bot, ctx, rec, facts, names)) {
      rec.planHold = true
      rec.action = 'wait'
      rec.source = 'plan-wait'
      rec.status = 'running'
      rec.st = null
      return { action: 'wait', sprint: false, source: 'plan-wait' }
    }
    choice = await chooseRecovery(ctx && ctx.brain, facts, names)
  }
  rec.flatFill = choice.action === 'pillar_up' && flatFill
  rec.action = choice.action
  rec.source = choice.source
  rec.model = choice.model
  rec.status = 'running'
  rec.st = null
  rec.attempts = (rec.attempts || 0) + 1
  metrics.recover.inc({ action: choice.action, source: choice.source, outcome: 'chosen' })
  logRecover(bot, ctx, choice.action, choice.source, 'chosen', facts)
  if (choice.action !== 'call_player' && (!rec.last || rec.last.action !== choice.action)) {
    // rw4.9.1: repeats stay silent — a live mark underfoot means this pit
    // already had its stuck chat. Same spot/TTL as the repeat-page gate,
    // so the one page stands out instead of drowning. Episodes run as
    // before; only the narration gates.
    let marked = false
    try { marked = danger.near(ctx, botPos(bot)) } catch (_) { marked = false }
    if (!marked) {
      try { bot.chat(`stuck, trying ${RECOVER_MENU[choice.action].verb} (${choice.source})`) } catch (_) { /* chat best-effort */ }
    }
  }
  return { action: choice.action, sprint: false, source: choice.source }
}

// BEHAVIOURS entry: run one tick of the episode's primitive. The ticker
// dispatches here via applyDecision, so the decision line and the decisions
// metric work unchanged.
function run(bot, ctx) {
  const rec = ctx && ctx.recovery
  if (!rec || !rec.action || !RECOVER_MENU[rec.action]) return
  if (rec.planHold) return // vhlb.4: holding still for plan(); decide() consumes
  try {
    rec.status = RECOVER_MENU[rec.action].run(bot, ctx)
  } catch (_) {
    rec.status = 'failed:error'
  }
  if (rec.local) {
    rec.local.goal = bot.pathfinder?.goal
    if (rec.status !== 'running') rec.local.attempts.set(rec.action, rec.status)
  }
}

module.exports = {
  logRecover,
  RECOVER_ORDER,
  RECOVER_SKILLS,
  RECOVER_MENU,
  RECOVER_INSTRUCTIONS,
  RECOVER_CRITERIA,
  MAX_FAILS,
  REPEATS,
  REST_GAVE_UPS,
  RECOVER_BAN_FAILS,
  RECOVER_BAN_ANCHOR_DIST,
  RECOVER_BAN_MS,
  RECOVER_SHUFFLE,
  RECOVER_BANNABLE, // vf8e.2: skills.js adds recover skills (cross-episode spot bans)
  noteRecoverFail,
  noteDeadEnd,
  DEAD_END_FAILS,
  noteRecoverDone,
  recoverBanned,
  pillarReady,
  recoverShuffleBanned,
  resetRecoverStreaksIfMoved,
  WAIT_TICKS,
  DISPLACE_TIMEOUT_TICKS,
  STUCK_TICKS_ENTRY,
  goalClose,
  buriedFlail,
  recoverFacts,
  lighthousePlacementGoal,
  recoverText,
  recoverFsm,
  shapeRecoverMenu,
  chooseRecovery,
  PLAN_HOLD_MS,
  askMenu,
  setStuck,
  restGaveUpHolds,
  clearRelocatedRestMark,
  decide,
  release,
  run,
  pillarUpRun,
  digInRun,
  digInVeto,
  digInSpot,
  DIG_IN_DEPTH,
}
