'use strict'

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { terrain } = require('../temporary-egress')
const castleData = require('../castle')
const { HOSTILE_NAMES } = require('../perception')
const { carryOrderStamp, stepDone, stepFailed, stepGen } = require('../step') // oqul.11: was a deferred task.js require
const worker = require('../worker')
const { timeWord } = require('../site')
// goalFacts(bot, ctx).time without the arbiter (oqul.11): the same word.
const factsTime = (bot) => timeWord(bot) || 'day'
const detour = require('../detour')
const stuck = require('../stuck')
const { botPos, clearGoal, isInside, doorOpen, doorLaneDX: blockLaneDX, issueGoal } = require('./util')
const body = require('../body')
const retreatMod = require('./retreat')
const recover = require('./recover')
const buildMod = require('./build')
const residence = require('../residence')

// Night behaviours (bead rw4.5): gohome walks to the door, opens it, steps
// inside and closes it; stay holds the night, then leaves in the morning.
// A* routes wooden doors on its own since idkcraft-6xno (doors.js: the
// opener reflex), but the home door keeps its dedicated phases: the walks
// end outside, the doorway legs (enter/exit) still bypass the pathfinder
// entirely and sneak the open doorway by direct control on the bv6 lane,
// and the shut is explicit — never entrusted to the executor reflex.
//
// The door is the lower door cell at site+(1,0,0) on a v1 hut, site+(3,0,0)
// on a v2 house (jr2.1 blueprint); the outside approach cell is one north
// of it, the first interior cell one south (the v2 one lands in the common
// room, see makeHome).

// Stall by displacement, not isMoving (gather lesson: a wedged executor
// keeps reporting moving while the body stands still).
const STALL_TICKS = 10
const MOVE_TOLERANCE = stuck.MOVE_TOLERANCE
const MAX_REISSUES = 3
// A lagged block update can hide a toggle we just did; re-trying at once
// would flip the door back. One attempt per window is plenty.
const TOGGLE_COOLDOWN_MS = 2000
// Within this many blocks of the site the dawn report says 'at home'.
const HOME_NEAR_BLOCKS = 10

function dayOf(bot) {
  try {
    const d = bot && bot.time && bot.time.day
    return typeof d === 'number' ? d : 0
  } catch (_) { return 0 }
}

// Night tally (rw4.14): deaths + banked haul for the one dawn line. The
// tally is day-stamped: each new MC day re-opens it, so an unreported
// night never leaks day deaths into the next line; a death mid-night
// starts a second gohome/stay but the same-day latch keeps the day's
// first opening, so multi-episode nights still accumulate. Deaths snap
// at dusk (night-only); haul snaps at the report, so it spans dawn to
// dawn across a reported night (cold start: the first dusk). Chat-only:
// no decision reads it.
function ensureNight(bot, ctx) {
  try {
    const day = dayOf(bot)
    const n = ctx.night
    if (!n || n.reported === true || n.day !== day) {
      ctx.night = {
        deaths: ctx.deaths || 0,
        haul: (n && n.haul) ? n.haul : { ...(ctx.haul || {}) },
        reported: false,
        day,
      }
    }
  } catch (_) { /* tally best-effort */ }
}

function nightLine(bot, ctx, home) {
  let deaths = 0
  const banked = []
  try {
    const snap = (ctx && ctx.night) || {}
    deaths = Math.max(0, (ctx.deaths || 0) - (snap.deaths || 0))
    const haul = ctx.haul || {}
    const before = snap.haul || {}
    for (const d of Object.keys(haul)) {
      const g = (haul[d] || 0) - (before[d] || 0)
      if (g > 0) banked.push(`${g} ${d}`)
    }
  } catch (_) { /* report best-effort */ }
  const dText = deaths === 0 ? 'no deaths' : `${deaths} death${deaths === 1 ? '' : 's'}`
  const bText = banked.length ? `banked ${banked.join(', ')}` : 'banked nothing'
  const st = home && home.site
  let pText = st ? 'at home' : 'no home yet'
  try {
    const bp = botPos(bot)
    if (bp && st) {
      const d = Math.hypot(bp.x - st.x, bp.z - st.z)
      if (d > HOME_NEAR_BLOCKS) pText = `${Math.round(d)} blocks from home`
    }
  } catch (_) { /* position best-effort */ }
  return `night: survived, ${dText}, ${bText}, ${pText}; back to work`
}

// Entrance stances by residence (g0z.28): residence.js owns the geometry.
function doorPos(home) {
  return residence.of(home).entrance(home).door
}

function outsidePos(home) {
  return residence.of(home).entrance(home).outside
}

function insidePos(home) {
  return residence.of(home).entrance(home).inside
}

// The entrance's outward direction (0 n, 1 e, 2 s, 3 w; hut/house 0) and a
// body read against it (g0z.30: a rotated castle gate): bp is m into cell c
// when crossing it heading dir — the doorway arrivals were z-only.
function facingOf(home) {
  return residence.of(home).entrance(home).facing | 0
}
function beyond(bp, c, dir, m) {
  if (dir === 0) return bp.z <= c.z + 1 - m
  if (dir === 1) return bp.x >= c.x + m
  if (dir === 2) return bp.z >= c.z + m
  return bp.x <= c.x + 1 - m
}
// Whole body past the inside cell's near edge (enter) / out past the
// outside cell (exit) — one-sided, never standing in the doorway.
function inPast(home, bp, inn) {
  return beyond(bp, inn, (facingOf(home) + 2) % 4, 0.3)
}
function outPast(home, bp, out) {
  return beyond(bp, out, facingOf(home), 0.3)
}

function doorBlock(bot, home) {
  try {
    const b = bot.blockAt && bot.blockAt(doorPos(home))
    return b && typeof b.name === 'string' && b.name.endsWith('_door') ? b : null
  } catch (_) {
    return null
  }
}

// The home door's lane (bv6 geometry lives in behaviours/util, shared with
// the A* door reflex since idkcraft-6xno): the free-gap offset for the legs.
function doorLaneDX(bot, home) {
  try {
    if (facingOf(home) % 2) return 0 // x-axis gate (g0z.30): the lane legs cross along z only
    return blockLaneDX(doorBlock(bot, home))
  } catch (_) {
    return 0
  }
}

// A player at the door (revmux jr2.3-02 core-2/body-3): the meet is the
// one mode where the owner is expected through that door, so the night
// hold never shuts it on them — it closes once they clear it. Anyone on
// the roster counts; the bot itself never does. Only the doorway side
// counts (revmux jr2.3-03): past the door plane they are in, so the hold
// shuts the door behind them instead of standing it open all night.
const DOOR_GRACE_BLOCKS = 2.5
const PEER_CROSS_TICKS = 5
function playerAtDoor(bot, home, fleetOnly = false) {
  try {
    const door = doorPos(home)
    const cx = door.x + 0.5
    const cz = door.z + 0.5
    const inn = insidePos(home)
    const inward = (facingOf(home) + 2) % 4
    // The order roster filters out fleet peers. They still need a clear
    // doorway between their open click and the next observed enter tick.
    const roster = fleetOnly ? bot.players || {} : worker.players(bot)
    for (const key of Object.keys(roster)) {
      if (fleetOnly && (key === bot.username || !worker.isSwarmBot(key))) continue
      const ent = roster[key] && roster[key].entity
      const p = ent && ent.position
      if (!p || typeof p.x !== 'number' || typeof p.z !== 'number') continue
      if (fleetOnly && !(Math.abs(p.y - door.y) <= 1.5)) continue
      if (!beyond(p, inn, inward, 0) && Math.hypot(p.x - cx, p.z - cz) <= DOOR_GRACE_BLOCKS) return true
    }
  } catch (_) { /* unreadable roster: the old rule stands */ }
  return false
}

// Out-lane block (rw4.18, revmux 01 core-1): a hostile standing on or
// beside the outside approach cell while the exit legs would step out. The
// rw4.18 tick gate holds (door shut) instead of opening into it — the
// bead's 'не выбегая в толпу'. Radius 2 around the out-cell centre: the
// cell itself plus the adjacent ring, with a step of margin for wandering
// mobs; the gate re-checks every tick, so a cleared lane resumes at once
// and mobs pressing other walls never hold. Creepers count (the step-out
// lands inside their blast); endermen don't (neutral unless stared at or
// struck, and the legs do neither — the isFightTarget precedent), and
// players never block (stepping out to the owner is the point). Anything
// unreadable reads as clear: the exit legs validate the home themselves
// (failMeet), and a missing world must not latch a silent hold.
const OUT_LANE_BLOCKED_R = 2
function outLaneBlocked(bot, home) {
  try {
    const site = home && home.site
    if (!site || typeof site.x !== 'number') return false
    const out = outsidePos(home)
    const ox = out.x + 0.5
    const oz = out.z + 0.5
    const ents = (bot && bot.entities) || {}
    for (const key of Object.keys(ents)) {
      const e = ents[key]
      if (!e || e.isValid === false || e.type === 'player') continue
      const p = e.position
      if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') continue
      const nm = e.name || ''
      if (!HOSTILE_NAMES.has(nm) || nm === 'enderman') continue
      if (Math.hypot(p.x - ox, p.y - out.y, p.z - oz) <= OUT_LANE_BLOCKED_R) return true
    }
  } catch (_) { /* unreadable reads as clear, see above */ }
  return false
}

// Door-shut read for the rw4.18 out-lane hold (revmux 03 core-1): the hold
// only means something behind a shut door — with the door open or gone the
// legs must finish (walk out, shut it, release, hand to fight) instead of
// freezing mid-doorway. Missing/unreadable reads as NOT shut (run): there
// is no shut door to hold behind, and the legs validate the doorway
// themselves (gap-walk, wedge re-arm).
function exitDoorShut(bot, home) {
  try {
    const door = doorBlock(bot, home)
    if (!door) return false
    return !doorOpen(door)
  } catch (_) { return false }
}

// A close into a missing door is a failure, never a silent done (rw4.8):
// prod stood a whole night 'sheltered' with arrows coming through. Failing
// surfaces the fault to the arbiter (day picks can send build to repair
// the door cell). stay-hold instead logs once and keeps holding: stay is
// self-advancing, so failing there would re-pick and log every tick.
function failNoDoor(ctx, st, where) {
  st.phase = 'failed'
  stepFailed(ctx, 'no-door')
  console.log(`door missing at ${where}`)
}

// Fire-and-forget toggle, at most one per window; the phase only advances
// on the OBSERVED state, never optimistically. Untracks the door from the
// A* door reflex first (revmux 01 major-2): home owns its door from here,
// so the reflex stands down instead of double-toggling on its own cooldown.
// Returns whether the toggle was sent (false on the cooldown skip): the
// rw4.18 exit gate commits only on a send (verifier P2b).
function tryToggle(bot, ctx, st, block, activate) {
  try {
    const p = block && block.position
    if (ctx && ctx.doorOpened instanceof Map && p && typeof p.x === 'number') {
      ctx.doorOpened.delete(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`)
    }
  } catch (_) { /* untrack best-effort */ }
  const now = Date.now()
  if (st.lastToggle && now - st.lastToggle < TOGGLE_COOLDOWN_MS) return false
  st.lastToggle = now
  try {
    const r = activate ? activate() : bot.activateBlock(block)
    if (r && typeof r.catch === 'function') r.catch(() => {})
  } catch (_) { /* retry next window */ }
  return true
}

const DOOR_INPUTS = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']

function prepareGohomeDoor(bot, ctx) {
  // The door phase owns the body. A completed walk may still have a goal,
  // and a borrowed body can return with sneak or a movement key held.
  if (bot.pathfinder?.goal) clearGoal(bot, ctx)
  if (DOOR_INPUTS.some(key => bot.controlState?.[key])) {
    bot.clearControlStates()
    return false // give the body's input release a tick before interacting
  }
  return true
}

function tryGohomeToggle(bot, ctx, st, door, out) {
  if (st.doorClick || !door.position) return

  const phase = st.phase
  const step = ctx.step
  const status = ctx.stepStatus
  const gen = stepGen(ctx)
  const owner = ctx.body?.owner
  const dimension = bot.game?.dimension
  const { x, y, z } = door.position
  const canActivate = () => {
    if (ctx.gohome !== st || st.phase !== phase || ctx.step !== step || ctx.stepStatus !== status || stepGen(ctx) !== gen || ctx.paused ||
        ctx.body?.owner !== owner || bot.game?.dimension !== dimension || bot.controlState?.sneak) return false
    const home = nightHome(bot, ctx)
    if (!home?.built) return false
    const bp = botPos(bot)
    if (!bp || (!isInside(bot, home) && (phase === 'close' || !nearOut(out, 1, false)(bp)))) return false
    const current = doorBlock(bot, home)
    return current?.name === door.name && current.position?.x === x && current.position.y === y && current.position.z === z &&
      current.stateId === door.stateId && doorOpen(current) === (phase === 'close')
  }
  // Mineflayer checks the lease at dispatch here. The native body also
  // rechecks it after aiming and refuses secondary use on the game thread.
  if (!canActivate()) return
  tryToggle(bot, ctx, st, door, async () => {
    st.doorClick = true
    try {
      await bot.activateBlock(door, undefined, undefined, { requirePrimaryUse: true, canActivate })
    } finally { st.doorClick = false }
  })
}

function setGoal(bot, ctx, key, goal) {
  if (ctx.lastGoalKey === key) return
  try {
    issueGoal(bot, ctx, goal, key, false)
    // The new plan has no nodes yet: drop the previous behaviour's so the
    // sprint gate fails closed until path_update (follow.js 5vv mirror).
    ctx.lastPathNodes = null
  } catch (_) { /* retry next tick */ }
}

// Arrival is read from the approach-cell CENTRE (out+0.5), the way the goal
// does: from the integer corner the east GoalNear end cell reads ~1.58, so
// a 1.5 corner radius misses it one-sided (revmux 01-review loop+goal-5).
// Feet must also be at the threshold level (rgsi/i2bi): XZ-only read a roof
// 2.8 up or a pit below the door as arrived, then enter walked into a wall.
// A detour waypoint has no meaningful y (flat = true skips it).
function nearOut(out, range, flat) {
  return (bp) => Math.hypot(bp.x - (out.x + 0.5), bp.z - (out.z + 0.5)) <= range + 0.5 &&
    (flat || Math.abs(bp.y - out.y) <= 1.5)
}

// Walk-phase helper: arrivals are read from positions (robust without
// pathfinder events). Returns true on arrival. On stall the goal is
// re-issued; after MAX_REISSUES the step fails AND the phase is marked
// failed, so the next pick starts a fresh record instead of resuming a
// stranded one (revmux 01-review loop+goal-2).
function walkTo(bot, ctx, st, key, goal, arrived) {
  const bp = botPos(bot)
  if (!bp) return false
  if (arrived(bp)) {
    st.stalls = 0
    return true
  }
  const last = st.lastPos
  if (!last || Math.hypot(bp.x - last.x, bp.z - last.z) > MOVE_TOLERANCE) {
    st.stalls = 0
    st.lastPos = { x: bp.x, y: bp.y, z: bp.z }
  } else if (++st.stalls >= STALL_TICKS) {
    st.stalls = 0
    st.fails = (st.fails || 0) + 1
    // A still-claiming-motion executor may be mid-plan (slow A* around our
    // own walls takes ~20 s): a fresh goal restarts planning forever, so
    // re-issue only a died-silent executor.
    let idle = true
    try { idle = !bot.pathfinder.isMoving() } catch (_) { /* retry below */ }
    if (idle) ctx.lastGoalKey = '' // force re-issue below
    // i2bi: a body 2+ below the aim (a pit at the door) with no path is a
    // stuck situation the menu can solve (dig a step); gohome/comehome are
    // raise-exempt, so ask once per walk record (st.asked: a done episode
    // clears the latch, so the latch alone does not bound it).
    if (!st.asked && idle && goal && typeof goal.y === 'number' && bp.y < goal.y - 1.5 &&
        stuck.request(bot, ctx, 'no-displacement', { x: goal.x, y: goal.y, z: goal.z }, key)) {
      st.asked = true
      st.fails = 0
      return false
    }
    if (st.fails >= MAX_REISSUES) {
      st.phase = 'failed'
      stepFailed(ctx, 'cannot-reach-home')
      return false
    }
  }
  setGoal(bot, ctx, key, goal)
  return false
}

// Doorway legs (enter/exit) walk by direct control, not the pathfinder
// (see header). Sneak pace: a full-speed tick overshoots the small arrival
// window, sneak cannot. Legs stage through cell centres (out-centre, then
// inn-centre or vice versa) so a leg never cuts a wall corner — shifted onto
// the door lane when laneDX is live (bv6, see legAims). Returns true on
// arrival. The tick cap is purely anti-hang — no displacement stall, so
// there is no false-fail mode on fast ticks.
const DOOR_LEG_TICKS = 60
// Unstick: a 1-wide doorway scrapes the frame with no lateral room, so a
// leg that makes no displacement progress backs straight up (keeping its
// alignment) instead of pushing forever (live 8kc).
const UNSTICK_TICKS = 8
const UNSTICK_TOLERANCE = 0.1

function legMet(bp, p) {
  return Math.hypot(bp.x - p.x, bp.z - p.z) <= 0.6
}

// Door-plane crossing (bv6): with a live lane the middle (door) leg advances
// on CROSSING the door plane, never on the 0.6 window — an early advance
// from the near side would swap the steep near-edge correction for a shallow
// far aim and cut the corner into the panel anyway. Direction mirrors
// legAims (staging leg's side decides).
function doorCrossed(bp, legs) {
  return legs[0].z < legs[1].z ? bp.z >= legs[1].z : bp.z <= legs[1].z + 1
}

// Aim points for the legs: cell centres, shifted onto the door lane when one
// is live (bv6). Every leg shares the lane x — stage aligned, cross aligned,
// arrive aligned. The MIDDLE leg is always the door cell (all four call sites
// pass [stage, door, far]) and aims at the door cell's NEAR edge — derived
// from which side the staging leg stands on — so the lateral correction
// completes before the panel plane instead of halfway across it. With no lane
// (0/unreadable) every leg aims at the bare cell centre, exactly as before.
function legAims(legs, laneDX) {
  const dx = (typeof laneDX === 'number' && Number.isFinite(laneDX)) ? laneDX : 0
  const edge = (!dx || legs.length < 3) ? 0.5 : (legs[0].z < legs[1].z ? 0.1 : 0.9)
  return legs.map((t, i) => ({ x: t.x + 0.5 + dx, z: t.z + (dx && i === 1 && legs.length >= 3 ? edge : 0.5) }))
}

function stepThrough(bot, ctx, st, legs, arrived, laneDX) {
  const aims = legAims(legs, laneDX)
  const bp = botPos(bot)
  if (!bp) return false
  if (arrived(bp)) {
    st.legIdx = 0
    st.legTicks = 0
    st.legPos = null
    st.legStall = 0
    st.backing = 0
    st.legUnsticks = 0
    try { bot.clearControlStates() } catch (_) { /* body best-effort */ }
    return true
  }
  let idx = st.legIdx || 0
  const laneLive = typeof laneDX === 'number' && Number.isFinite(laneDX) &&
    laneDX !== 0 && aims.length >= 3
  const advanced = idx === 1 && laneLive
    ? doorCrossed(bp, legs)
    : (idx < aims.length && legMet(bp, aims[idx]))
  if (idx < aims.length && advanced) {
    idx++
    st.legStall = 0
    st.backing = 0
  }
  st.legIdx = idx
  if ((st.legTicks = (st.legTicks || 0) + 1) > DOOR_LEG_TICKS) {
    st.legIdx = 0
    st.legTicks = 0
    st.legPos = null
    st.legStall = 0
    st.backing = 0
    st.legUnsticks = 0
    try { bot.clearControlStates() } catch (_) { /* body best-effort */ }
    st.phase = 'failed'
    stepFailed(ctx, 'cannot-reach-home')
    return false
  }
  const last = st.legPos
  if (!last || Math.hypot(bp.x - last.x, bp.z - last.z) > UNSTICK_TOLERANCE) {
    st.legPos = { x: bp.x, z: bp.z }
    st.legStall = 0
  } else if (++st.legStall >= UNSTICK_TICKS && !(st.backing > 0)) {
    st.backing = UNSTICK_TICKS
    st.legStall = 0
    st.legUnsticks = (st.legUnsticks || 0) + 1
  }
  const leg = aims[Math.min(idx, aims.length - 1)]
  // Kill any live path so the executor doesn't fight manual control (the
  // pathfinder never clears control states itself).
  try {
    if (bot.pathfinder.isMoving()) bot.pathfinder.stop()
    else if (bot.pathfinder.goal) bot.pathfinder.setGoal(null)
  } catch (_) { /* body best-effort */ }
  ctx.lastGoalKey = 'home-door'
  if (st.backing > 0) {
    st.backing--
    try {
      bot.setControlState('forward', false)
      bot.setControlState('back', true)
      bot.setControlState('sneak', true)
    } catch (_) { /* retry next tick */ }
    return false
  }
  try {
    bot.lookAt(new Vec3(leg.x, bp.y + 1.62, leg.z))
    // Back must be released too: forward+back cancel in physics, so a leg
    // that backed out of frame contact would never drive again (revmux 8kc).
    bot.setControlState('back', false)
    bot.setControlState('forward', true)
    bot.setControlState('sneak', true)
  } catch (_) { /* retry next tick */ }
  return false
}

// Walk flags moved to body.js (idkcraft-6x7.3): the walk borrows no-dig
// via lease claims at the walk/seat phases (the gohome walk never digs —
// with the house unbreakable A* would tunnel through dirt beside the
// walls, live 8kc), and the flat-run sprint gate (rw4.10, same inputs as
// follow.js 5vv) runs in movementsFor off the ctx.shelterLeg stash. A raw
// setControlState would die in 50 ms (the 20 Hz executor rewrites sprint
// from allowSprinting), so the lease drives the flag the executor reads.

// Shelter-run contract (rw4.10, dispatch half in atl.12): gohome stamps
// ctx.shelterRun with Date.now() on every night walk tick. Dispatch treats
// the run as live while the stamp is fresher than this — a step switch
// away simply lets it go stale, so no ticker clearing is needed.
const SHELTER_RUN_FRESH_MS = 2500
// Post-respawn night grace (idkcraft-lph3): after a night death the bed (or
// world spawn) lands in a swarm, fight wins every tick while hostiles stay
// adjacent, and the shelter (~30-60 s to close) never builds before the
// unarmored bot dies (~20 s) — the N2-N5 bed-loop cascade. Dispatch holds
// fight preemption while this stamp is fresh (like the shelter run above),
// so the night step (shelter/gohome/stay) runs first and digs now. One
// shot per respawn: each death re-stamps, each dawn lets it go stale. The
// window covers a walk (15 s) + pillar (~10 s) + dig-in (~5 s) + cap lag.
// Night-entry fight hold (idkcraft-neuc.65.7): the atl.12 shelter-run gate
// holds fight preemption while the stamp is fresh. The walk stamped it,
// but the doorstep legs (open/enter/close) did not — 2.5 s into the door
// work the stamp went stale, fight pursuit dragged the body off the door,
// and the open leg toggled from range (or the enter legs sneak-walked
// back through the pack): night-1 gohome died 4-16 blocks out instead of
// getting inside. Every dusk/night gohome tick stamps, whatever the phase;
// dusk stamps too because gohome owns dusk (the menu) and the march home
// is the same exposure. A stalled door leg still fails out on its own cap
// (OPEN_TICKS / DOOR_LEG_TICKS), so the hold is bounded by the latch.
function stampShelterRun(bot, ctx) {
  try {
    if (factsTime(bot) !== 'day') ctx.shelterRun = Date.now()
  } catch (_) { /* unknown time: no stamp (fail closed) */ }
}
const NIGHT_GRACE_MS = 60000
function nightGrace(bot, ctx) {
  try {
    if (typeof ctx.lastRespawnAt !== 'number') return false
    if (Date.now() - ctx.lastRespawnAt >= NIGHT_GRACE_MS) return false
    return timeWord(bot) === 'night'
  } catch (_) { return false }
}
function freshGo() {
  return { phase: '', stalls: 0, fails: 0, lastPos: null, lastToggle: 0, legIdx: 0, legTicks: 0, legPos: null, legStall: 0, backing: 0 }
}

// idkcraft-1l9: the open phase had no cap (tryToggle every 2 s forever).
// ~5 toggle windows, then fail. Repeat failures at the same door latch
// gohome out for the night in goal.js (idkcraft-xhqv: gohomeLatched).
const OPEN_TICKS = 10

// A loaded door cell that holds no door (idkcraft-1l9). A dark cell
// (blockAt null) is unknown, not gone.
function doorGone(bot, home) {
  try {
    const b = bot.blockAt && bot.blockAt(doorPos(home))
    return !!b && !(typeof b.name === 'string' && b.name.endsWith('_door'))
  } catch (_) {
    return false
  }
}

// No door = no shelter, and gohome never holds a failure (self-advancing):
// failing alone re-picks gohome at the same hole every tick till dawn
// (idkcraft-1l9). The house is genuinely unfinished, so built drops and
// build repairs the door. A skipped door cell is un-skipped first (revmux
// 01): else the index.js revalidation (nextCellIdx minus skips === -1)
// flips built straight back and the hole loop returns. Once per skip stamp
// (revmux 02): a door build re-skipped after our re-probe cannot be placed,
// so it keeps its skip window instead of cycling build -> 'home done' ->
// gohome all night. That residual still fails gohome at the hole (no chat);
// goal.js latches it out for the night after repeats (idkcraft-xhqv).
function failGoneDoor(bot, ctx, st, home, where) {
  failNoDoor(ctx, st, where)
  if (home && home.kind === 'castle') return // g0z.30: the gate is the castle step's repair, no house to re-open
  try {
    const di = buildMod.blueprintFor(home).findIndex((c) => c.kind === 'door')
    const skipped = Array.isArray(ctx.buildSkip) && ctx.buildSkip.includes(di)
    const at = ctx.buildSkipAt && typeof ctx.buildSkipAt === 'object' ? ctx.buildSkipAt[di] : undefined
    if (skipped && typeof ctx.doorReprobeAt === 'number' && !(typeof at === 'number' && at < ctx.doorReprobeAt)) return
    if (skipped) {
      ctx.buildSkip = ctx.buildSkip.filter((i) => i !== di)
      if (ctx.buildSkipAt && typeof ctx.buildSkipAt === 'object') delete ctx.buildSkipAt[di]
      ctx.doorReprobeAt = Date.now()
    }
    home.built = false
  } catch (_) { /* keep built */ }
}

// One line per phase change (idkcraft-1l9): prod stood 8 minutes with
// nothing but moving=false path=success to read.
function logPhase(bot, ctx, st, home) {
  if (!st || st.logged === st.phase) return
  st.logged = st.phase
  const f = (p) => (p ? `${Math.round(p.x * 10) / 10},${Math.round(p.y * 10) / 10},${Math.round(p.z * 10) / 10}` : '?')
  let aim = null
  try {
    if (st.phase === 'walk') aim = !st.viaDone && st.via ? st.via : outsidePos(home)
    else if (st.phase === 'enter') aim = insidePos(home)
    else aim = doorPos(home)
  } catch (_) { /* aim unknown */ }
  console.log(`gohome phase=${st.phase} aim=${f(aim)} pos=${f(botPos(bot))} status=${ctx.stepStatus} built=${!!home.built}`)
}

function gohome(bot, ctx, target, state) {
  gohomeTick(bot, ctx, target, state)
  const home = nightHome(bot, ctx)
  if (home && home.site) logPhase(bot, ctx, ctx.gohome, home)
}

// The night steps' home (g0z.59): the house, or the complete castle that
// covers an unbuilt one (residence.nightHome).
function nightHome(bot, ctx) {
  return residence.nightHome(ctx, botPos(bot))
}

// Click the exposed face of the far landing from the doorway. One attempt
// per cell keeps the pathfinder fallback available if the click misses.
function patchThreshold(bot, ctx, st, inn, beyond) {
  if (st.patching) return true
  if (st.enterPath || typeof bot.placeBlock !== 'function') return false
  const floor = inn.offset(0, -1, 0)
  if (st.patchTried?.has(String(floor))) return false
  const ref = terrain.at(bot, beyond.offset(0, -1, 0))
  if (!ref?.position || ref.boundingBox !== 'block') return false
  const items = bot.inventory.items()
  const item = items.find(i => i.name === ref.name && castleData.isStone(i.name)) ||
    items.find(i => castleData.isStone(i.name)) || items.find(i => i.name === 'dirt')
  if (!item) return false
  const gen = stepGen(ctx)
  const owner = ctx.body?.owner
  const canPlace = () => ctx.gohome === st && st.phase === 'enter' && stepGen(ctx) === gen &&
    !ctx.paused && ctx.body?.owner === owner && bot.heldItem?.name === item.name &&
    terrain.air(terrain.at(bot, floor)) && terrain.at(bot, ref.position)?.name === ref.name
  st.patchTried ??= new Set()
  st.patchTried.add(String(floor))
  st.patching = true
  bot.clearControlStates()
  if (bot.pathfinder?.goal) clearGoal(bot, ctx)
  Promise.resolve().then(async () => {
    await bot.equip(item, 'hand')
    if (!canPlace()) return
    await bot.placeBlock(ref, inn.minus(beyond), { canPlace })
    console.log(`gohome: threshold repair at ${floor} observed=${terrain.at(bot, floor)?.name}`)
  }).catch(err => console.log(`gohome: threshold repair missed ${err.message}`))
    .finally(() => { st.patching = false })
  return true
}

// The outer fence gate is separate from the keep door. A dirt scaffold
// above it can exhaust the night walk before the next maintenance sweep.
function clearReturnGate(bot, ctx) {
  const st = ctx.gohome, castle = ctx.castle
  if (st?.phase !== 'walk' || !bot.supportsGuardedDig || !castle?.fleetProject || castle.phase !== 'complete' ||
      ctx.castleShelf || castleData.isLighthouse(castle.blueprintVersion) || !castle.site ||
      ctx.step !== 'gohome' || ctx.body?.owner !== 'work' || ctx.paused || ctx.breath) return false
  if (st.gateDigging) return true
  if (st.gateTried || ctx.digInFlight) return false
  const gate = castleData.nearestGate(castle, bot.entity.position)
  if (!gate?.face) return false
  const panel = new Vec3(gate.x, gate.y, gate.z)
  const head = panel.offset(0, 1, 0)
  const face = new Vec3(-gate.face.dx, 0, -gate.face.dz)
  const gen = stepGen(ctx)
  const valid = () => ctx.step === 'gohome' && ctx.gohome === st && st.phase === 'walk' && ctx.castle === castle &&
    !ctx.castleShelf && castle.phase === 'complete' &&
    ctx.body?.owner === 'work' && !ctx.paused && !ctx.breath && stepGen(ctx) === gen &&
    bot.entity.onGround && bot.entity.position.floored().equals(panel.plus(face)) &&
    castleData.matches('gate', bot.blockAt(panel)?.name) && bot.blockAt(head)?.name === 'dirt' &&
    bot.blockAt(head.offset(0, 1, 0))?.name === 'air'
  if (!valid()) return false
  const block = bot.blockAt(head)
  clearGoal(bot, ctx)
  st.gateTried = st.gateDigging = true
  bot.dig(block, undefined, face, valid, {
    expectedStateId: block.stateId, dimension: bot.game.dimension, consume: valid
  }).then(() => console.log('gohome gate head=' + bot.blockAt(head)?.name))
    .catch(err => console.log('gohome gate missed ' + err.message))
    .finally(() => { st.gateDigging = false })
  return true
}

function gohomeTick(bot, ctx, target, state) {
  const home = nightHome(bot, ctx)
  if (!home || !home.site) {
    stepFailed(ctx, 'no-home')
    // The walk borrow needs a home site: refresh to release a leaked one.
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'idle') } catch (_) { /* lease best-effort */ }
    return
  }
  if (!home.built) {
    // rw4.20: the clear-cell re-open (index.js, rw4.19) flipped the house
    // mid-walk — natural ground behind the door wedged the enter leg 60
    // ticks into cannot-reach-home (rig HOUSE-BUMP). Yield, not fail (no
    // night latch, no hold): build owns the night now and digs it out.
    if (ctx.gohome && ctx.gohome.phase !== 'done') console.log('gohome: home re-opened, yielding to build')
    ctx.gohome = null
    ctx.shelterLeg = null
    stepDone(ctx)
    // A retreat latch on gohome would re-dispatch this instant done under a
    // hostile (revmux 01 minor): drop it so the chain re-asks retreat/pillar.
    if (ctx.retreatLatch && ctx.retreatLatch.action === 'gohome') ctx.retreatLatch = null
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work') } catch (_) { /* lease best-effort */ }
    return
  }
  if (!ctx.gohome || ctx.gohome.phase === 'done' || ctx.gohome.phase === 'failed') {
    // Already inside (re-picked step, lagged first tick): skip the walk-out.
    // Restore 'running': with a stale failed status decide would otherwise
    // hand stay the step the tick the bot steps inside, leaving the door
    // open all night (revmux 03-review).
    ctx.gohome = freshGo()
    ctx.gohome.phase = isInside(bot, home) ? 'close' : 'walk'
    ctx.stepStatus = 'running'
    ctx.lastGoalKey = '' // fresh walk must replan, not latch-skip (live 8kc)
    if (process.env.BOT_BODY !== 'baritone') ensureNight(bot, ctx)
  }
  // A daytime return can cross dusk mid-walk. Open the tally at dusk.
  if (process.env.BOT_BODY === 'baritone' && factsTime(bot) !== 'day') ensureNight(bot, ctx)
  stampShelterRun(bot, ctx) // every dusk/night entry tick holds fight, whatever the phase
  const st = ctx.gohome
  const out = outsidePos(home)
  const inn = insidePos(home)
  if (st.phase === 'guided') {
    // Guided far walk (idkcraft-jlda.5): the worker #gotos the door, the
    // head follows it. Fight preempts by dispatch order (this tick never
    // runs under fight); arrival hands back to the walk below next tick. A
    // re-picked step restarts the walk instead of failing stale at once.
    if (worker.walkStale(st, ctx)) {
      worker.walkCancel(st)
      st.guided = null
      st.phase = 'walk'
      st.stalls = 0
      st.fails = 0
      st.lastPos = null
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = ''
      return
    }
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work', { walk: true }) } catch (_) { /* lease best-effort */ }
    try { ctx.shelterLeg = out } catch (_) { /* lease stash best-effort */ }
    const bp = botPos(bot)
    if (!bp) return
    const res = worker.walkTick(bot, ctx, st, bp, nearOut(out, 1, false))
    if (res === 'walk') {
      return // stamped at the tick top (night-entry fight hold)
    }
    if (res === 'done') {
      st.guided = null
      st.phase = 'walk'
      st.stalls = 0
      st.fails = 0
      st.lastPos = null
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = ''
      return
    }
    // Failed: the walk's own failure path below, byte-identical (walkTo had
    // set it before the delegation; re-set after the guidedClear).
    st.guided = null
    st.phase = 'failed'
    stepFailed(ctx, 'cannot-reach-home')
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work') } catch (_) { /* lease best-effort */ }
    ctx.shelterLeg = null; return
  }
  // A retreat can cross into the castle while the outside waypoint is active.
  // Resume the same door check as a fresh return started indoors.
  if (st.phase === 'walk' && home.kind === 'castle' && process.env.BOT_BODY === 'baritone' &&
      ctx.homeFlee?.until > Date.now() && isInside(bot, home)) {
    st.phase = 'close'
    ctx.shelterLeg = null
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work') } catch (_) { /* lease best-effort */ }
  }
  if (st.phase === 'walk') {
    // A detour cannot help when the destination itself keeps triggering
    // retreats. Spend the normal night retry budget while the threat stays.
    // Match the ten-block castle flee range in reflexes.js.
    const mark = ctx.homeFlee
    const mob = mark?.repeated && mark.until > Date.now() && bot.entities?.[mark.id]
    const p = mob?.position
    // Give a route detour two more chances than a guarded door.
    const blockedRoute = mark?.interruptions >= 4 && p &&
      Math.hypot(p.x - mark.x, p.y - mark.y, p.z - mark.z) <= 2 &&
      bot.entity.position.distanceTo(p) <= 16
    if (home.kind === 'castle' && p && mob.name === 'creeper' && mob.isValid !== false &&
        (blockedRoute || Math.hypot(p.x - out.x - 0.5, p.y - out.y, p.z - out.z - 0.5) <= 10) && !isInside(bot, home)) {
      st.phase = 'failed'
      stepFailed(ctx, blockedRoute ? 'creeper-on-route' : 'creeper-at-door')
      try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work') } catch (_) { /* lease best-effort */ }
      ctx.shelterLeg = null
      return
    }
    if (home.kind === 'castle' && clearReturnGate(bot, ctx)) return
    // Lease refresh pre-issue (the walk plans no-dig — explicit borrow,
    // the walk dispatches) + the shelter anchor for the post-dispatch
    // sprint gate.
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work', { walk: true }) } catch (_) { /* lease best-effort */ }
    try { ctx.shelterLeg = out } catch (_) { /* lease stash best-effort */ }
    // A long door or detour goal can pin Baritone against the outer fence.
    // Use the repair crew's checked crossing before planning the indoor leg.
    if (home.kind === 'castle' && home.castle?.blueprintVersion === require('../castle-gothic').VERSION &&
        process.env.BOT_BODY === 'baritone' && ctx.step === 'gohome' && bot.entity.onGround &&
        !bot.entity.isInWater && !(mark?.until > Date.now()) && (st.gateTicks || 0) < 30) {
      const to = require('./castle').repairEntry(bot, ctx, home.castle, botPos(bot), out, Date.now())?.to
      if (to) {
        st.gateTicks = (st.gateTicks || 0) + 1
        st.via = undefined // replan any danger detour from the new side
        ctx.shelterLeg = to
        setGoal(bot, ctx, `gohome-gate-${to.x},${to.z}`, new goals.GoalBlock(to.x, to.y, to.z))
        return
      }
    }
    // rw4.12: a live mark on the leg diverts via a waypoint first; a dead
    // detour leg falls back to direct once (never noPath instead of home).
    if (st.via === undefined) {
      let v = null
      try { v = detour.via(ctx, botPos(bot), out) } catch (_) { v = null }
      st.via = v
      st.viaDone = !v
    }
    // A horizontal detour below the castle can lead down an entire cave.
    // Keep the original level and switch to the door if the route drops away.
    const caveVia = st.via && process.env.BOT_BODY === 'baritone' &&
      st.via.y < ctx.castle?.site?.y - 3
    if (caveVia && bot.entity.position.y < st.via.y - 3) st.viaDone = true
    const diverting = !st.viaDone && !!st.via
    const aim = diverting ? st.via : out
    const flat = diverting && !caveVia
    const goal = flat
      ? new goals.GoalNearXZ(aim.x, aim.z, 1)
      : new goals.GoalNear(aim.x, aim.y, aim.z, 1)
    const arrived = walkTo(bot, ctx, st, diverting ? 'gohome-via' : 'gohome-walk', goal, nearOut(aim, 1, flat))
    if (st.phase === 'failed') {
      if (st.via && !st.viaDone) {
        st.phase = 'walk'
        st.stalls = 0
        st.fails = 0
        st.lastPos = null
        st.viaDone = true
        ctx.stepStatus = 'running'
        ctx.lastGoalKey = ''
        return
      }
      // Guided far walk (idkcraft-jlda.5): the head's own leg failed — the
      // worker takes the walk, the head follows. Only after the direct leg
      // (never the detour), never first.
      if (worker.walkShouldDelegate(bot, ctx, 'gohome', out)) {
        worker.walkDelegate(bot, ctx, st, out, { kind: 'gohome', label: 'home', key: 'gohome-guided' })
        st.phase = 'guided'
        st.stalls = 0
        st.fails = 0
        st.lastPos = null
        ctx.stepStatus = 'running'
        return
      }
      try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work') } catch (_) { /* lease best-effort */ }
      ctx.shelterLeg = null; return // a failed leg holds no sprint stash
    } // walkTo failed the step
    if (arrived) {
      if (st.via && !st.viaDone) {
        st.viaDone = true
        st.fails = 0 // the direct leg starts with a clean record
        ctx.lastGoalKey = ''
      } else st.phase = 'open'
    }
    else {
      // rw4.10: the walk home runs far flat legs (48 blocks take ~11 s
      // sprinted; fight churn on the way killed prod 7 times in 3.5 min),
      // gait-independent: rough legs walk but still count. The shelter-run
      // stamp is at the tick top (night-entry fight hold).
      // (rw4.10 sprint runs in movementsFor off the stash above.)
      return
    }
  }
  if (st.phase === 'open') {
    // No-dig released: the phase moved (the walk borrow is walk-scoped).
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work') } catch (_) { /* lease best-effort */ }
    if (doorGone(bot, home)) { failGoneDoor(bot, ctx, st, home, 'gohome-open'); return }
    // Dragged off the door (fight/flee preemption, knockback): walk back
    // instead of toggling from range — a ranged toggle never lands and the
    // leg fails door-stuck out in the open (neuc.65.7). Inside skips the
    // check (a lagged first tick still enters).
    const bpOpen = botPos(bot)
    if (bpOpen && !isInside(bot, home) && !nearOut(out, 1, false)(bpOpen)) {
      st.phase = 'walk'
      st.stalls = 0
      st.lastPos = null
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = '' // re-approach must replan, not latch-skip
      return
    }
    const door = doorBlock(bot, home)
    const ready = prepareGohomeDoor(bot, ctx)
    if (!door || doorOpen(door)) st.phase = 'enter'
    else if (door.name === 'iron_door' || (st.openTicks = (st.openTicks || 0) + 1) > OPEN_TICKS) {
      st.phase = 'failed'
      stepFailed(ctx, 'door-stuck')
      return
    } else {
      if (ready) tryGohomeToggle(bot, ctx, st, door, out)
      return
    }
  }
  if (st.phase === 'enter') {
    // One-sided: the whole 0.6-wide body past the door plane, so 'close'
    // cannot shut the panel into the bot (revmux 03-review).
    const door = doorPos(home)
    const inDone = (bp) => isInside(bot, home) && inPast(home, bp, inn)
    // An air gap just inside a fleet door is not a stance. Let the
    // pathfinder choose a route to the next supported cell, never drive
    // the manual leg back toward the hole while crossing it.
    let target = inn
    if (home.kind === 'castle' && ctx.castle?.fleetProject && process.env.BOT_BODY === 'baritone') {
      const dir = inn.minus(door)
      const beyond = inn.plus(dir)
      if (terrain.air(terrain.at(bot, inn.offset(0, -1, 0)))) {
        if (terrain.stance(bot, beyond)) {
          if (patchThreshold(bot, ctx, st, inn, beyond)) return
          target = beyond
        }
      } else {
        // Peers squeeze sideways while the door closes. Use the restored
        // centre as backing for either shaft beside the landing.
        for (const sign of [-1, 1]) {
          const side = inn.offset(sign * dir.z, 0, -sign * dir.x)
          if (terrain.air(terrain.at(bot, side.offset(0, -1, 0))) &&
              terrain.air(terrain.at(bot, side.offset(0, -2, 0))) &&
              patchThreshold(bot, ctx, st, side, inn)) return
        }
      }
    }
    // h0lo.96: a leg that backed off twice without progress (body wedged off
    // the lane at the doorstep, prod v2) hands the last metres to the
    // pathfinder through the open door instead of pushing till the cap.
    // v2 only: baritone walks open doors, v1 A* cannot cross the door cell.
    // Switch after the second back-off ran out; the path stops on the inside
    // cell and the manual far leg finishes the door-clearance (once).
    if (!st.enterPath && !st.enterPathDone && (target !== inn || (st.legUnsticks || 0) >= 2) && !(st.backing > 0) &&
        process.env.BOT_BODY === 'baritone') {
      st.enterPath = true
      st.stalls = 0
      st.fails = 0
      st.lastPos = null
      ctx.lastGoalKey = ''
      try { bot.clearControlStates() } catch (_) { /* body best-effort */ }
    }
    if (st.enterPath) {
      // No-dig on every (re)issue: the walk borrow is phase-scoped (player builds).
      body.claimBody(bot, ctx, ctx.body?.owner || 'work', { walk: true, noEditWalk: target !== inn })
      const key = target === inn ? 'gohome-enter' : 'gohome-enter-landing'
      const arrived = () => isInside(bot, home) && (target === inn || terrain.same(terrain.feet(bot), target) && bot.entity.onGround === true)
      if (!walkTo(bot, ctx, st, key, new goals.GoalBlock(target.x, target.y, target.z), arrived)) return
      st.enterPath = false
      st.enterPathDone = true
      st.legIdx = 2
      st.legTicks = 0
      try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work') } catch (_) { /* lease best-effort */ }
    }
    const through = stepThrough(bot, ctx, st, [out, door, inn], inDone, doorLaneDX(bot, home))
    if (st.phase === 'failed') {    return } // stepThrough failed the step
    if (through) st.phase = 'close'
    else {    return }
  }
  if (st.phase === 'close') {
    const door = doorBlock(bot, home)
    if (!door) { failGoneDoor(bot, ctx, st, home, 'gohome-close'); return }
    const ready = prepareGohomeDoor(bot, ctx)
    if (!doorOpen(door)) {
      st.phase = 'done'
      stepDone(ctx)
      ctx.inShelter = true
      // rw4.16: one arrival line per night, never by day — a re-issued
      // done (stale shortcut, retreat re-pick) must not re-chat every
      // tick (prod: 434 lines in 7 min, kick risk). Dusk and night share
      // one MC day (xhqv), so the stamp is the night; an unreadable
      // clock still chats (legacy behaviour, fail open).
      let day = false
      try { day = timeWord(bot) === 'day' } catch (_) { day = false }
      const mcDay = dayOf(bot)
      if (!day && ctx.gohomeSaidDay !== mcDay) {
        ctx.gohomeSaidDay = mcDay
        try { bot.chat('home for the night') } catch (_) { /* chat best-effort */ }
      }
      return
    }
    // Uncapped before neuc.65.7: a door that never reads shut toggled all
    // night with the new tick-top fight hold armed (revmux 01 minor). Same
    // cap as open: fail out and let the latch hand the night to shelter.
    if ((st.closeTicks = (st.closeTicks || 0) + 1) > OPEN_TICKS) {
      st.phase = 'failed'
      stepFailed(ctx, 'door-stuck')
      return
    }
    if (ready && door.name !== 'iron_door' &&
        !(process.env.BOT_BODY === 'baritone' && st.closeTicks <= PEER_CROSS_TICKS && playerAtDoor(bot, home, true))) {
      tryGohomeToggle(bot, ctx, st, door, out)
    }
  }

}

function holdStill(bot, ctx) {
  // Same guard as lead.js holdGoal: stop a live path, cancel a stationary
  // goal, and never latch stopPathing (which would swallow the next goal).
  // Also clears manual control states (the doorway sneak): the pathfinder
  // never clears them itself.
  if (ctx.lastGoalKey !== 'stay') {
    try {
      if (bot.pathfinder.isMoving()) bot.pathfinder.stop()
      else if (bot.pathfinder.goal) bot.pathfinder.setGoal(null)
      bot.clearControlStates()
    } catch (_) { /* body best-effort */ }
    ctx.lastGoalKey = 'stay'
  }
}

// Sleep (jr2.2): at night the bot sleeps in its OWN bed (bedroom A) instead
// of standing — the first sleep sets the home respawn. The owner's bed
// (bedroom B) is never touched: sleep fails closed to the old hold when the
// own bed is missing, and a sleeping body touches nothing (activateBlock
// while asleep would leave the bed). Returns true when it owns the tick.
// A failed attempt must not own the tick (revmux 01-review): only a
// sleeping body skips the rw4.8 door check — an awake one re-closes the
// door and re-evaluates shelter between tries. Transient failures (dusk,
// monsters near, a silent server refusal while the bot clock runs ahead)
// back off; the silent refusal is capped (a permanently refused bed gives
// up after a few tries); hard refusals (occupied, too far) give up tonight
// and retry tomorrow. A dawn that finds the body still asleep wakes it
// (missed wake event).
const SLEEP_REACH = 2 // from the head block (its nearest face), see headGap
// Body to the head block's nearest x/z face (idkcraft-6x7.22). The old
// corner read lost a castle bed's diagonal arrival (g0z.30); g0z.30's
// centre read lost the house: the stay-bed GoalNear(sleep, 1) arrives on
// the far row of the common room (2.1 from the centre) and stalled into
// sleepGiveUp all night (rig HOUSE-NIGHT/BUMP). The face read is <= both.
function headGap(bp, head) {
  const dx = Math.max(head.x - bp.x, 0, bp.x - (head.x + 1))
  const dz = Math.max(head.z - bp.z, 0, bp.z - (head.z + 1))
  return Math.hypot(dx, bp.y - head.y, dz)
}
const SLEEP_STALL_TICKS = 30
const FIELD_DUSK_RETRY_TICKS = 4
const SLEEP_RETRY_TICKS = 30 // transient backoff: covers dusk (~27 ticks), re-tries mobs nightly
const SLEEP_REFUSAL_TRIES = 3 // g0z.43: silent server refusals retry this often, then give up tonight
// Night bed (rw4.20): a carried bed with bedroom A empty is laid before the
// sleep — the beds step is day-only, and a bump that ate bed A's foot (prod,
// rig HOUSE-BUMP) left the bot holding a red_bed all night. Plain case only:
// both cells air (build's clear cells dug the bump) on solid ground; a dip
// or occupier holds as before and the day beds step patches it. Same forced
// facing yaw as beds.js placeTick. Three refusals give up tonight.
const NIGHT_BED_FAILS = 3
const AIR_CELLS = new Set(['air', 'cave_air', 'void_air'])
function nightBedItem(bot, a, st) {
  if ((st.bedLayFails || 0) >= NIGHT_BED_FAILS) return null
  const bedsMod = require('./beds') // deferred, as cellsOf above
  const name = (p) => { try { const b = bot.blockAt(p); return b ? b.name : null } catch (_) { return null } }
  if (!AIR_CELLS.has(name(a.foot)) || !AIR_CELLS.has(name(a.head))) return null
  for (const end of [a.foot, a.head]) {
    const g = name(new Vec3(end.x, end.y - 1, end.z))
    if (!g || bedsMod.needsFillGround(g)) return null
  }
  return bedsMod.findBedItem(bot, null)
}
function layNightBed(bot, ctx, home, a, st, item, claimA) {
  ctx.sleepInFlight = true
  void (async () => {
    try {
      const ground = bot.blockAt(new Vec3(a.foot.x, a.foot.y - 1, a.foot.z))
      await bot.equip(item, 'hand')
      if (typeof bot.look === 'function') await bot.look(require('./beds').yawOf(a.facing), 0)
      if (typeof bot._placeBlockWithOptions === 'function') {
        await bot._placeBlockWithOptions(ground, new Vec3(0, 1, 0), { forceLook: 'ignore' })
      } else {
        await bot.placeBlock(ground, new Vec3(0, 1, 0))
      }
      await new Promise((resolve) => setTimeout(resolve, 500)) // the head acks a tick after the foot
      if (!require('./beds').bedAt(bot, a.foot, a.facing)) throw new Error('bed did not take')
      // Only bedroom A claims home.bedA (the day beds step owns it); a free
      // inside spot sleeps without touching the claims.
      if (claimA !== false) {
        try { home.bedA = new Vec3(a.foot.x, a.foot.y, a.foot.z); delete home.sleptA } catch (_) { /* claim best-effort */ }
      } else if (home) {
        try { home.bedPlaced = new Vec3(a.foot.x, a.foot.y, a.foot.z) } catch (_) { /* remember best-effort */ } // knownBed reuses it
      }
      try { bot.chat('my bed is in') } catch (_) { /* chat best-effort */ }
    } catch (err) {
      st.bedLayFails = (st.bedLayFails || 0) + 1
      if (st.bedLayFails === 1) {
        try { console.log(`night bed refused: ${err && err.message ? err.message : err}`) } catch (_) { /* logging best-effort */ }
      }
    } finally {
      ctx.sleepInFlight = false
    }
  })()
}
// Night bed fallback chain (idkcraft-a8rb): the own bedroom bed first,
// then any other placed bed inside, then a carried bed laid in a free
// inside spot, then a bed crafted from the pack (3 wool of one colour +
// 3 planks, the beds.js recipe, no gathering — the night owns no hunts).
// Honest skip when none is possible. Never overrides fight/flee: a hostile
// near means the reflexes and the retreat chain own the body, not the
// sleep click. v1 huts have no bedrooms, so only the fallbacks run there.
const NEARBY_BED_R = 12 // findBlocks scan radius for a placed bed
const LAY_SPOT_R = 5 // free-spot scan radius around the inside stance
const HOSTILE_SLEEP_D = 8 // a hostile nearer than this vetoes the sleep
// Head offsets by bed facing (residence sense: 0 n, 1 e, 2 s, 3 w).
const BED_DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]]

// A hostile close enough to matter: sleep never overrides fight/flee —
// the melee reflex and the retreat chain own the tick instead.
function hostileNear(bot, minY) {
  try {
    const snap = require('../perception').snapHostiles(bot, minY)
    return !!snap && (snap.count || 0) > 0 && typeof snap.dist === 'number' && snap.dist < HOSTILE_SLEEP_D
  } catch (_) {
    return false
  }
}

// The server's monster-nearby box (vanilla ServerPlayer.startSleepInBed,
// mirrored by mineflayer's head-anchored monsterRange in bed.js) is wider
// than the 3D hostileNear sphere above: a mob at the box edge (8 out from
// the head, or a few blocks up with horizontal 7) reads dist >= 8 from the
// body, so hostileNear clears it, the click goes out, and the server
// silently refuses (prod erig: 'bot is not sleeping' at health 2). Veto the
// click on the bed box, not the body sphere: a hold tonight beats a refused
// click. Anchored on the head block (bottom centre), like the server: the
// mob's own AABB vs the box (head ±8 horizontally, ±5 vertically).
// Only Monster subclasses count: phantoms, slimes/magma cubes, ghasts and
// hoglins are Enemy but not Monster, so they never block sleep — the fight
// veto above still takes them, but the sleep box ignores them.
const SLEEP_NON_MONSTERS = new Set(['phantom', 'slime', 'magma_cube', 'ghast', 'hoglin'])
// The box's occupants (erig round 3): the snapshot behind the veto and the
// refusal log — a roamer that wanders in during the ~3 s handshake reads
// clear at click and hot at reject.
function boxOccupants(bot, head) {
  const out = []
  try {
    if (!head || typeof head.x !== 'number' || typeof head.y !== 'number' || typeof head.z !== 'number') return out
    const cx = head.x + 0.5
    const cz = head.z + 0.5
    const ents = (bot && bot.entities) || {}
    for (const key of Object.keys(ents)) {
      const e = ents[key]
      if (!e || e.isValid === false || e.type === 'player') continue
      const p = e.position
      if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') continue
      const nm = e.name || ''
      if (!HOSTILE_NAMES.has(nm) || SLEEP_NON_MONSTERS.has(nm)) continue
      // The mob's own AABB vs the bed box (minor 02): feet above
      // head.y-5-height and at most head.y+5, centre within 8+width/2.
      // Fixed floors over-veto short mobs in the storey below (a zombie at
      // head.y-7 sleeps fine on the server). Unreadable size reads as a
      // zombie (1.95 x 0.6).
      const mh = (e && typeof e.height === 'number' && e.height > 0) ? e.height : 1.95
      const mw = (e && typeof e.width === 'number' && e.width > 0) ? e.width : 0.6
      const m = 8 + mw / 2
      if (Math.abs(p.x - cx) <= m && Math.abs(p.z - cz) <= m && (p.y - head.y) >= -5 - mh && (p.y - head.y) <= 5) {
        out.push({ name: nm, x: p.x, y: p.y, z: p.z })
      }
    }
  } catch (_) { /* unreadable reads as empty, like the veto */ }
  return out
}
function monsterBlocksBed(bot, head) {
  try {
    return boxOccupants(bot, head).length > 0
  } catch (_) {
    return false
  }
}

// Prod diagnosis aid (erig): health/food on the refusal line — the bead's
// bot sat at health 2, and damage/lag reads very differently from mobs.
function sleepVitals(bot) {
  try {
    const h = bot && typeof bot.health === 'number' ? bot.health : null
    const f = bot && typeof bot.food === 'number' ? bot.food : null
    if (h === null && f === null) return ''
    return ` (health ${h === null ? '?' : h} food ${f === null ? '?' : f})`
  } catch (_) { return '' }
}

// Sleep-safe shelter (erig follow-up, prod 2026-10-28): the fixed build
// still refused one attempt at health 2.16/food 8 with pillagers roaming
// and unlit=many. The bed is found and clicked — the refusal is
// environmental. Three new pre-click gates run inside sleepInBed after the
// reach walk-in, closest blockers first (after the existing server box —
// a camper must not rack up eat holds): the wider ring, the night torch,
// then vitals right before the click. Each sustained hold owns an honest
// line; none of them moves the body or opens the door, and none overrides
// fight/flee — hostileNear still returns the tick above, an intruder still
// fights.

// Ranged/damage margin: the server box is ±8/±5, but a pillager or
// skeleton inside arrow range spoils the ~3 s handshake with a hit — and
// on the v2 body there is no client-side monster check at all, so a
// refused click is the only signal. Hold the click while any hostile roams
// within SLEEP_CLEAR_R of the head (perception's nearby_hostiles radius,
// where ranged mobs engage). A wanderer crosses the box, and an arrow
// lands, inside the ~3 s handshake — so the ring counts every HOSTILE_NAMES
// head, including the kinds the server box ignores (a phantom dive or a
// slime at the doorway spoils the click the same way). Over-holding a
// harmless circler costs a held night with an honest line, never a death.
// Never fights: the body stays inside behind the shut door, fight/flee
// keep the tick above.
const SLEEP_CLEAR_R = 16
const SLEEP_CLEAR_DY = 6
function threatInSleepRing(bot, head) {
  try {
    if (!head || typeof head.x !== 'number' || typeof head.y !== 'number' || typeof head.z !== 'number') return false
    const cx = head.x + 0.5
    const cz = head.z + 0.5
    const ents = (bot && bot.entities) || {}
    for (const key of Object.keys(ents)) {
      const e = ents[key]
      if (!e || e.isValid === false || e.type === 'player') continue
      const p = e.position
      if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') continue
      if (!HOSTILE_NAMES.has(e.name || '')) continue
      if (Math.hypot(p.x - cx, p.z - cz) <= SLEEP_CLEAR_R && Math.abs(p.y - head.y) <= SLEEP_CLEAR_DY) return true
    }
  } catch (_) {
    return false
  }
  return false
}

// Vitals, numbers or null: an unreadable body reads unknown and fails open
// (a click is harmless; a refusal costs one try of the existing budget).
function sleepVitalsRead(bot) {
  let h = null
  let f = null
  try { if (bot && typeof bot.health === 'number') h = bot.health } catch (_) { /* unknown */ }
  try { if (bot && typeof bot.food === 'number') f = bot.food } catch (_) { /* unknown */ }
  return { h, f }
}

// Regen needs food (eatReflex eats below this); half hearts means one stray
// hit can't one-shot. A broken consume must not hold all night: past the
// eat beat it fails open with a line (a click is harmless).
const SLEEP_REGEN_FOOD = 18
const SLEEP_MIN_HP = 10
const SLEEP_EAT_TICKS = 100

// One pass-through note per episode (st is fresh per stay), chat + log —
// for gates that say why and then try anyway (fail open).
function sleepNoteSay(bot, st, key, line) {
  if (st[key]) return
  st[key] = true
  try { bot.chat(line) } catch (_) { /* chat best-effort */ }
  try { console.log(`stay sleep: ${line}`) } catch (_) { /* logging best-effort */ }
}

// Verifier majors (codex): a refused torch spot must never starve the
// click — findRef reads static support, not reach, so a far or protected
// cell would re-flight forever. Loose reach pre-check (the light step's
// own 5) plus a 3-strike skip, same family as light.js REFUSALS_TO_SKIP.
const NIGHT_TORCH_FAILS = 3
const NIGHT_TORCH_REACH = 5

// Night torch: the day light step owns the yard and the bot never walks out
// at night — but the plan's INTERIOR spot above the stay cell is in place
// reach from inside. A dark room spawns the intruder (33vm), so an unlit
// interior spot with a torch on hand is placed before the click. Castle
// torch plans carry no interior flag: the gate passes trivially there.
// Returns true while owning the tick (the place flight).
function nightTorchTick(bot, ctx, home, st) {
  try {
    if (ctx.sleepInFlight) return true // the place flight below runs
    if ((st.torchFails || 0) >= NIGHT_TORCH_FAILS) return false // refused thrice: the click proceeds
    if (ctx.eatInFlight) return false // the meal owns the hand; the torch waits (verifier major)
    let spots = null
    try { spots = residence.of(home).lights(home) } catch (_) { spots = null }
    if (!Array.isArray(spots)) return false
    const site = home && home.site
    if (!site || typeof site.x !== 'number') return false
    let items = null
    try { items = (bot.inventory && typeof bot.inventory.items === 'function') ? bot.inventory.items() : null } catch (_) { items = null }
    for (const spot of spots) {
      if (!spot || !spot.interior) continue
      const p = new Vec3(site.x + spot.dx, site.y + (spot.dy || 0), site.z + spot.dz)
      let nm = null
      try { const b = bot.blockAt(p); nm = b ? b.name : null } catch (_) { nm = null }
      if (nm === 'torch' || nm === 'wall_torch') continue
      // Taken (a fallback bed landed on the spot, a station, unloaded):
      // never place into it and never hold the night on it — the mob
      // gates still cover the threat. The day step owns the rest.
      if (!AIR_CELLS.has(nm)) continue
      const torch = Array.isArray(items) ? (items.find((i) => i && i.name === 'torch') || null) : null
      if (!torch) {
        // Unreadable pack reads torchless, fail open — and a material
        // shortfall never holds the night: the mob gates still cover it.
        sleepNoteSay(bot, st, 'noTorchSaid', 'no torches to light the room, trying anyway')
        return false
      }
      const ref = buildMod.findRef(bot, p)
      if (!ref) return false // no support from here: the walk-in may fix it, retry silently
      // Loose reach pre-check: findRef is static geometry, placeBlock is
      // not — a far fallback bed would re-flight forever (verifier major).
      // Feet-based like the light step; a near miss still tries (counted).
      try {
        const bp = botPos(bot)
        if (bp && Math.hypot(bp.x - p.x, bp.y - p.y, bp.z - p.z) > NIGHT_TORCH_REACH) return false
      } catch (_) { /* unverifiable: attempt anyway, the strikes bound it */ }
      ctx.sleepInFlight = true
      void (async () => {
        try {
          await bot.equip(torch, 'hand')
          await bot.placeBlock(ref.ref, ref.face)
          try { console.log(`night torch ${p.x} ${p.y} ${p.z}`) } catch (_) { /* logging best-effort */ }
        } catch (_) {
          st.torchFails = (st.torchFails || 0) + 1
          if (st.torchFails === NIGHT_TORCH_FAILS) {
            sleepNoteSay(bot, st, 'torchFailSaid', 'could not light the room, trying anyway')
          }
        } finally {
          ctx.sleepInFlight = false
        }
      })()
      return true
    }
  } catch (_) {
    return false
  }
  return false
}

// Server refusal lines worth snooping (erig round 3): the vanilla overlay
// ("... monsters nearby", "... bed is too far away", "... only sleep at
// night ...", "This bed is occupied") arrives as a message push with
// position game_info/system — the mod forwards every system line. Player
// chat (position chat) never counts, even when it quotes one.
const SLEEP_REFUSAL_RE = /monster|too far|only sleep|night|thunderstorm|occupied|rest now|wake up|spawn/i
// Box-hot mid-click transients stop spending the effort budget, but not
// forever: a patrol route through the shelter re-fills the box every click.
const SLEEP_BOX_RETRIES = 6
// Message-push text in either adapter shape: the held path carries a
// ChatMessage-ish (text/toString) plus position/uuid args, the direct
// system push a single {message, position} object.
function sleepMsgText(a, b) {
  try {
    if (a && typeof a.text === 'string' && a.text) return a.text
    if (a && typeof a.message === 'string' && a.message) return a.message
    if (typeof b === 'string' && b && SLEEP_REFUSAL_RE.test(b)) return b
    if (a && typeof a.toString === 'function') {
      const s = String(a.toString())
      if (s && s !== '[object Object]') return s
    }
  } catch (_) { /* unreadable: no reason */ }
  return ''
}
// Early-night refusal (erig round 5): vanilla sleeps on skyDarken>=4
// (true night), not on any fixed tick — a dusk attempt, or a lagged clock
// on either side of the window, is refused. The refusal arrives either as
// mineflayer's own client-side 'it's not night...' reject (thrown before
// any packet) or as the server's 'You can sleep only at night or during
// thunderstorms' line snooped into st.sleepRefusalMsg above. Either way
// the bed is fine: the night just has not opened yet.
const EARLY_NIGHT_RE = /not night|only sleep|thunderstorm/i
function earlyNightRefusal(msg, st) {
  try {
    if (msg && EARLY_NIGHT_RE.test(msg)) return true
    const heard = st && st.sleepRefusalMsg
    if (heard && EARLY_NIGHT_RE.test(heard)) return true
  } catch (_) { /* unreadable: not an early-night refusal */ }
  return false
}
// A bed half that is no bed cell at all (dug mid-flight, lagged dark read
// excluded: unreadable fails open, the click is harmless).
function bedHalfGone(bot, pos) {
  try {
    if (!pos || typeof pos.x !== 'number') return false
    const b = bot.blockAt && bot.blockAt(pos)
    if (!b) return false
    return !(typeof b.name === 'string' && (b.name.endsWith('_bed') || b.name === 'bed'))
  } catch (_) {
    return false
  }
}
// Refusal log detail (erig round 3): the box then vs now plus the server's
// own line when one arrived — the next debug starts here, not at vitals.
function sleepRefusalDetail(msg, boxNow, st) {
  let detail = msg
  try {
    const names = (o) => (o && o.name ? o.name : '?')
    const at = Array.isArray(st.sleepBoxAtClick) ? st.sleepBoxAtClick.map(names).join(',') : ''
    const now = Array.isArray(boxNow) ? boxNow.map(names).join(',') : ''
    const flight = Array.isArray(st.sleepBoxFlight) ? st.sleepBoxFlight.map(names).join(',') : ''
    const seen = [at && `click=[${at}]`, flight && `flight=[${flight}]`, now && `reject=[${now}]`].filter(Boolean)
    if (seen.length) detail += ` box ${seen.join(' ')}`
  } catch (_) { /* names best-effort */ }
  try {
    if (st.sleepRefusalMsg) detail += ` refused=${st.sleepRefusalMsg}`
  } catch (_) { /* reason best-effort */ }
  return detail
}

// Honest line (erig): retries spent, holding awake — say why, once per
// episode (st is fresh per stay), chat + log. Transient holds (cooldown,
// box veto, the shared-bed occupied retry) stay silent: they may resolve.
function sleepGiveUpSay(bot, st, why) {
  if (st.sleepGiveUpSaid) return
  st.sleepGiveUpSaid = true
  const line = `can't sleep tonight (${why}), holding till dawn`
  try { bot.chat(line) } catch (_) { /* chat best-effort */ }
  try { console.log(`stay sleep: ${line}`) } catch (_) { /* logging best-effort */ }
}

// Both halves of a candidate bed inside the residence (a shut door stays
// shut: the bot never walks out to an outdoor bed at night).
function bedInside(home, foot, head) {
  try {
    const r = residence.of(home)
    return !!r.interior && !!r.interior(home, foot) && !!r.interior(home, head)
  } catch (_) {
    return false
  }
}

// Nearest placed bed inside that is not the owner's bedroom B (foot, head
// and claim all banned). Dark chunks read air: a dark B stays banned by
// the claim, a dark stranger reads as no bed — the walk-in re-checks
// (bedAt) before the click.
const bedKey = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
const badBed = (st, p) => !!(st && st.badBeds && p && st.badBeds.has(bedKey(p)))

function nearbyBed(bot, home, cells, st) {
  try {
    const byName = (bot.registry && bot.registry.blocksByName) || {}
    const ids = []
    for (const c of require('./bed').BED_COLORS) { // deferred, as cellsOf above
      const e = byName[`${c}_bed`]
      if (e && typeof e.id === 'number') ids.push(e.id)
    }
    if (!ids.length || typeof bot.findBlocks !== 'function') return null
    let hits = null
    try { hits = bot.findBlocks({ matching: ids, maxDistance: NEARBY_BED_R, count: 8 }) || [] } catch (_) { return null }
    const bedsMod = require('./beds') // deferred, as cellsOf above
    const banned = new Set()
    try {
      if (cells && cells.b) {
        for (const end of [cells.b.foot, cells.b.head]) {
          if (end && typeof end.x === 'number') banned.add(`${end.x},${end.y},${end.z}`)
        }
      }
      if (home && home.bedB && typeof home.bedB.x === 'number') banned.add(`${home.bedB.x},${home.bedB.y},${home.bedB.z}`)
    } catch (_) { /* ban best-effort */ }
    const bp = botPos(bot)
    let best = null
    for (const p of hits) {
      if (!p || typeof p.x !== 'number') continue
      const foot = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
      if (banned.has(`${foot.x},${foot.y},${foot.z}`) || badBed(st, foot)) continue
      for (let f = 0; f < 4; f++) {
        let bed = null
        try { bed = bedsMod.bedAt(bot, foot, f) } catch (_) { bed = null }
        if (!bed) continue
        const head = new Vec3(foot.x + BED_DIRS[f][0], foot.y, foot.z + BED_DIRS[f][1])
        if (banned.has(`${head.x},${head.y},${head.z}`)) continue
        if (!bedInside(home, foot, head)) continue
        const d = bp ? Math.hypot(foot.x + 0.5 - bp.x, foot.y - bp.y, foot.z + 0.5 - bp.z) : 0
        if (!best || d < best.d) best = { bed, foot, head, facing: f, d }
      }
    }
    return best
  } catch (_) {
    return null
  }
}

// A free foot+head pair near the inside stance for a carried/crafted bed:
// both cells air, solid ground under both, both inside. The lay keeps the
// forced-yaw shape (layNightBed); only bedroom A claims home.bedA.
function freeBedSpot(bot, home) {
  try {
    const bedsMod = require('./beds') // deferred, as cellsOf above
    const inn = insidePos(home)
    if (!inn || typeof inn.x !== 'number') return null
    const name = (p) => { try { const b = bot.blockAt(p); return b ? b.name : null } catch (_) { return null } }
    const groundOk = (x, y, z) => {
      const g = name(new Vec3(x, y - 1, z))
      return !!g && !bedsMod.needsFillGround(g)
    }
    const ix = Math.floor(inn.x)
    const iy = Math.floor(inn.y)
    const iz = Math.floor(inn.z)
    for (let r = 0; r <= LAY_SPOT_R; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
          const fx = ix + dx
          const fz = iz + dz
          for (let f = 0; f < 4; f++) {
            const foot = new Vec3(fx, iy, fz)
            const head = new Vec3(fx + BED_DIRS[f][0], iy, fz + BED_DIRS[f][1])
            if (!AIR_CELLS.has(name(foot)) || !AIR_CELLS.has(name(head))) continue
            if (!groundOk(fx, iy, fz) || !groundOk(fx + BED_DIRS[f][0], iy, fz + BED_DIRS[f][1])) continue
            if (!bedInside(home, foot, head)) continue
            return { foot, facing: f }
          }
        }
      }
    }
    return null
  } catch (_) {
    return null
  }
}

// A bed craftable from the pack right now: 3 wool of one colour + 3 planks
// (the beds.js recipe). No table needed up front: craftany finds or places
// one (owner 2026-11-18: any bed anywhere beats a sleepless night).
function craftableBed(bot, home) {
  try {
    const bedMod = require('./bed') // deferred, as cellsOf above
    const pack = bedMod.packCounts(bot)
    const color = bedMod.pickBedColor(pack)
    if (!color) return null
    const short = bedMod.bedShortfall(pack, color, 1)
    if (short.wool > 0 || short.planks > 0) return null
    return bedMod.bedTarget(color)
  } catch (_) {
    return null
  }
}

function tableInReach(bot, home) {
  try {
    const tp = residence.of(home).table(home)
    if (!tp || typeof tp.x !== 'number') return false
    const block = bot.blockAt && bot.blockAt(new Vec3(tp.x, tp.y, tp.z))
    if (!block || block.name !== 'crafting_table') return false
    return !!require('./craft').tableUsable(bot, block, tp)
  } catch (_) {
    return false
  }
}

function retireBed(st, foot, head) {
  st.badBeds ??= new Set()
  st.badBeds.add(bedKey(foot)).add(bedKey(head))
  st.sleepStalls = 0
  st.sleepAnchor = null
}

// Walk into click reach of the head, then click it. `open` is the GoalNear
// cell (the residence sleep stance when there is one, else the head).
// Returns true while owning the tick.
function sleepInBed(bot, ctx, home, st, bed, head, open, chatLine) {
  const bp = botPos(bot)
  if (!bp) return false
  if (headGap(bp, head) > SLEEP_REACH) {
    const o = open || head
    const goal = new goals.GoalNear(o.x, o.y, o.z, 1)
    setGoal(bot, ctx, 'stay-bed', goal)
    if (st === ctx.shelter && ctx.castle?.fleetProject && bot.pathfinder?.goal === goal) {
      const fieldBed = st.fieldBed
      st.fieldWalk = {
        bed: fieldBed, head,
        active: g => g === goal && ctx.step === 'shelter' && st.fieldBed === fieldBed && !st.fieldOff &&
          ctx.lastGoalKey === 'stay-bed' && ctx.castle?.fleetProject && !ctx.castle.parked &&
          bot.supportsGuardedDig === true && !ctx.followName && require('./packroom').ordinaryStorageWork(ctx),
        fail() {
          this.failed = true
          try { bot.pathfinder.setGoal(null) } catch (_) { /* best-effort */ }
        }
      }
    }
    const last = st.sleepAnchor
    if (!last || Math.hypot(bp.x - last.x, bp.z - last.z) > MOVE_TOLERANCE) {
      st.sleepStalls = 0
      st.sleepAnchor = { x: bp.x, z: bp.z }
    } else if (++st.sleepStalls >= SLEEP_STALL_TICKS) {
      // Unreachable: ban this bed for the night; the next tick picks the next candidate.
      const bpos = (bed && bed.position) || head
      if (st.fieldWalk?.active(bot.pathfinder.goal)) st.fieldWalk.fail()
      else retireBed(st, bpos, head)
      try { console.log(`sleep bed=${bedKey(bpos)} result=unreachable reason=stalled ${SLEEP_STALL_TICKS} ticks`) } catch (_) { /* logging best-effort */ }
      return false
    }
    return true
  }
  // Bed-anchored server-box veto (erig): the click would be refused, so hold
  // and retry every tick — a wandering mob clears it and the click fires at
  // once (no cooldown: nothing was spent). Past a sustained hold, say so
  // once per episode (core-1): a mob camping the wall must not hold the bot
  // awake all night silently. Runs pre-click only, after the isSleeping /
  // sleepInFlight early-outs above — a sleeping body never falls through to
  // the door check (core-4).
  if (monsterBlocksBed(bot, head)) {
    st.boxHolds = (st.boxHolds || 0) + 1
    if (!st.boxHoldSaid && st.boxHolds >= SLEEP_RETRY_TICKS) {
      st.boxHoldSaid = true
      const line = "can't sleep yet (monsters too close), holding"
      try { bot.chat(line) } catch (_) { /* chat best-effort */ }
      try { console.log(`stay sleep: ${line}`) } catch (_) { /* logging best-effort */ }
    }
    return false
  }
  st.boxHolds = 0
  // Wider ring (erig follow-up): a roamer inside arrow range spoils the
  // handshake with a hit. Hold the click, never spend a try on it; a
  // sustained hold says so once per episode (st is fresh per stay).
  if (threatInSleepRing(bot, head)) {
    st.ringHolds = (st.ringHolds || 0) + 1
    if (!st.ringHoldSaid && st.ringHolds >= SLEEP_RETRY_TICKS) {
      st.ringHoldSaid = true
      const line = "can't sleep yet (hostiles roaming close), holding"
      try { bot.chat(line) } catch (_) { /* chat best-effort */ }
      try { console.log(`stay sleep: ${line}`) } catch (_) { /* logging best-effort */ }
    }
    return false
  }
  st.ringHolds = 0
  // The room first: an unlit interior spot with a torch on hand is placed
  // before the click (owns the tick while the flight runs).
  if (nightTorchTick(bot, ctx, home, st)) return true
  // Feed and heal right before the click (erig follow-up): food below regen
  // with a meal on hand runs the shared eat beat and holds — food 8 never
  // regens, so clicking weak spends the night on refusals. A fed body below
  // half waits for regen; hunger with nothing edible says so once and tries
  // anyway (a click is harmless, a refusal costs one try).
  const vr = sleepVitalsRead(bot)
  if (vr.f !== null && vr.f < SLEEP_REGEN_FOOD) {
    let items = null
    try { items = (bot.inventory && typeof bot.inventory.items === 'function') ? bot.inventory.items() : null } catch (_) { items = null }
    const edible = Array.isArray(items) && typeof bot.consume === 'function'
      ? require('../reflexes').pickEdible(items)
      : null
    if (edible) {
      try { require('../reflexes').eatReflex(bot, ctx, null) } catch (_) { /* beat best-effort */ }
      st.eatHolds = (st.eatHolds || 0) + 1
      if (!st.eatHoldSaid && st.eatHolds >= SLEEP_RETRY_TICKS) {
        st.eatHoldSaid = true
        const line = "can't sleep yet (eating first), holding"
        try { bot.chat(line) } catch (_) { /* chat best-effort */ }
        try { console.log(`stay sleep: ${line}`) } catch (_) { /* logging best-effort */ }
      }
      // A broken consume must not hold all night: past the beat, fail open.
      if (st.eatHolds <= SLEEP_EAT_TICKS) return false
      sleepNoteSay(bot, st, 'eatFailSaid', 'still hungry, trying anyway')
    } else if (Array.isArray(items)) {
      sleepNoteSay(bot, st, 'hungrySaid', 'hungry with nothing to eat, trying anyway')
    }
    // Unreadable pack (items null): fail open silently, like lowHpNoFood.
  } else st.eatHolds = 0
  // Unknown food reads unknown: without it regen cannot be established, so
  // the hold needs food known-good (verifier major) — fail open otherwise.
  if (vr.h !== null && vr.h < SLEEP_MIN_HP && vr.f !== null && vr.f >= SLEEP_REGEN_FOOD) {
    st.healHolds = (st.healHolds || 0) + 1
    if (!st.healHoldSaid && st.healHolds >= SLEEP_RETRY_TICKS) {
      st.healHoldSaid = true
      const line = "can't sleep yet (healing first), holding"
      try { bot.chat(line) } catch (_) { /* chat best-effort */ }
      try { console.log(`stay sleep: ${line}`) } catch (_) { /* logging best-effort */ }
    }
    return false
  }
  st.healHolds = 0
  // Round-3 snapshot (a): the box at click, the head for the mid-flight
  // watch below, and the server's own refusal line if one arrives.
  st.sleepHead = head
  st.boxHotDuringFlight = false
  st.sleepBoxFlight = null
  st.sleepRefusalMsg = null
  try { st.sleepBoxAtClick = boxOccupants(bot, head) } catch (_) { st.sleepBoxAtClick = [] }
  let onSleepMsg = null
  if (typeof bot.on === 'function' && (typeof bot.off === 'function' || typeof bot.removeListener === 'function')) {
    onSleepMsg = (a, b) => {
      try {
        const pos = typeof b === 'string' ? b : (a && typeof a.position === 'string' ? a.position : null)
        if (pos === 'chat') return // a player quoting the line, not the server
        const text = sleepMsgText(a, b)
        if (text && SLEEP_REFUSAL_RE.test(text)) st.sleepRefusalMsg = text.slice(0, 120)
      } catch (_) { /* snoop best-effort */ }
    }
    try { bot.on('message', onSleepMsg) } catch (_) { onSleepMsg = null }
  }
  const dropSleepMsg = () => {
    if (!onSleepMsg) return
    try {
      if (typeof bot.off === 'function') bot.off('message', onSleepMsg)
      else bot.removeListener('message', onSleepMsg)
    } catch (_) { /* listener best-effort */ }
  }
  ctx.sleepInFlight = true
  void (async () => {
    try {
      await bot.sleep(bed)
      try { home.sleptA = true } catch (_) { /* claim best-effort */ } // vanilla sets the spawn on use
      try { console.log(`sleep bed=${bedKey((bed && bed.position) || head)} result=ok`) } catch (_) { /* logging best-effort */ }
      if (ctx.stay !== st && ctx.shelter !== st) { // p5hk: the shelter's field bed shares this flight
        // An order or the retreat chain took the body mid-flight (revmux
        // 02-review): the spawn is set, but the body must not sleep under
        // the order — wake at once, skip the chat.
        try { if (typeof bot.wake === 'function') await bot.wake() } catch (_) { /* the order wakes */ }
        return
      }
      if (!st.sleepSaid) {
        st.sleepSaid = true
        try { bot.chat(chatLine || 'sleeping in my bed') } catch (_) { /* chat best-effort */ }
      }
    } catch (err) {
      const msg = err && err.message ? String(err.message) : ''
      let boxNow = null // the reject-time box, for the one refusal log below
      // g0z.59: occupied retries too — v1 and v2 share the castle's bed A
      // (bedroom B stays the owner's): the second bot holds inside awake
      // and takes the bed if it frees, never gives up the night.
      // Erig round 5: an early-night refusal holds silently (no chat, no
      // refusal budget). Retry sooner in the open before hostiles arrive.
      // Indoors keep the ~30 s cooldown until the server
      // accepts or dawn breaks the stay. Checked before the branches below
      // so a night-gated server silence never spends the dead-bed budget.
      if (earlyNightRefusal(msg, st)) st.sleepCooldown = st.fieldBed ? FIELD_DUSK_RETRY_TICKS : SLEEP_RETRY_TICKS
      else if (/monsters nearby|not night|occupied/i.test(msg)) st.sleepCooldown = SLEEP_RETRY_TICKS
      else if (/not sleeping/i.test(msg)) {
        boxNow = []
        try { boxNow = boxOccupants(bot, head) } catch (_) { /* snapshot best-effort */ }
        // Round 3 (a): clear at click, hot at reject (or mid-flight, or the
        // server's own monster line) — a roamer spoiled the handshake, not
        // a dead bed. Hold and retry without spending the refusal budget.
        const hot = boxNow.length > 0 || st.boxHotDuringFlight === true || /monster/i.test(st.sleepRefusalMsg || '')
        if (hot) {
          st.sleepBoxRetries = (st.sleepBoxRetries || 0) + 1
          if (st.sleepBoxRetries >= SLEEP_BOX_RETRIES) {
            st.sleepGiveUp = true
            // The patrol-route signal: the box keeps re-filling mid-click.
            // Evidence for area denial (door/walls) or relocation, not
            // another retry tweak.
            sleepGiveUpSay(bot, st, 'hostiles keep spoiling the attempt')
          } else st.sleepCooldown = SLEEP_RETRY_TICKS
        } else {
          // A broken-off bed reads the same server silence: the halves
          // were live at resolve, gone at reject.
          let gone = false
          try {
            gone = bedHalfGone(bot, bed && bed.position) || bedHalfGone(bot, head)
          } catch (_) { /* unreadable: the budget path below */ }
          if (gone) {
            st.sleepGiveUp = true
            sleepGiveUpSay(bot, st, 'my bed is gone')
          } else {
            // Silent server refusal (clock skew under lag): back off and
            // retry a few times, then give up — a permanently refused bed
            // must not click all night, and each timed-out try leaks
            // mineflayer's once('sleep') listener (revmux 01-review).
            st.sleepRefusals = (st.sleepRefusals || 0) + 1
            if (st.sleepRefusals < SLEEP_REFUSAL_TRIES) st.sleepCooldown = SLEEP_RETRY_TICKS
            else {
              st.sleepGiveUp = true
              // States what is known (core-3): a 'not sleeping' refusal
              // reaches here only after the bed box read clear, so do not
              // blame mobs.
              sleepGiveUpSay(bot, st, 'the server keeps refusing my bed')
            }
          }
        }
      } else {
        st.sleepGiveUp = true // occupied/too-far: hold tonight, retry tomorrow
        sleepGiveUpSay(bot, st, msg || err)
      }
      if (!st.sleepErrSaid) {
        st.sleepErrSaid = true
        try { console.log(`sleep failed: ${sleepRefusalDetail(msg || err, boxNow, st)}${sleepVitals(bot)}`) } catch (_) { /* logging best-effort */ }
      }
    } finally {
      dropSleepMsg()
      st.sleepHead = null
      ctx.sleepInFlight = false
    }
  })()
  return true
}

function craftNightBed(bot, ctx, home) {
  const target = craftableBed(bot, home)
  if (!target) return false
  let res = null
  try { res = require('./craftany')(bot, ctx, target, 1) } catch (_) { return false }
  return res === 'running' || !!res?.done
}

// The two beds in each room share an aisle. Walk to the individual
// staging tile instead, including before trying to place a carried bed.
function fleetBedroom(bot, ctx, home, st, a, bed) {
  const bp = botPos(bot)
  if (!bp) return false
  const carried = !bed && nightBedItem(bot, a, st)
  if (!bed && !carried && !require('./beds').findBedItem(bot, null) && craftNightBed(bot, ctx, home)) return true
  const slot = home.memberIndex
  if (st.bedWait == null) st.bedWait = slot * 4
  // Space departures from the hall, never queue on the steps or in
  // the entrance. A member without a bed also waits off the main lane.
  // A monster on the roof can block every upstairs bed without
  // threatening the entrance. Wait off the stairs until the box clears.
  const blocked = bed && bp.y <= home.site.y + 0.2 && monsterBlocksBed(bot, a.head)
  if (blocked) {
    st.bedWalkStart = null
    st.bedWait = slot * 4
  }
  if (blocked || (!bed && !carried) || (bp.y <= home.site.y + 0.2 && st.bedWait-- > 0)) {
    if (bp.y > home.site.y + 0.2) return false
    const inn = insidePos(home)
    const [dx, dz] = BED_DIRS[facingOf(home)]
    const lane = [1, -1, 2, -2][slot % 4]
    const { blockNameAt } = require('./bedfacts')
    // A damaged hall may still have two clear air cells over a deep pit.
    // Spread out sideways in the cathedral, keeping each member's own lane.
    const offsets = ctx.castle?.blueprintVersion === 200006 ? [0, 2, 4] : [0]
    let wait
    for (const extra of offsets) {
      const side = lane + Math.sign(lane) * extra
      const p = inn.offset(dz * side - dx * 2, 0, -dx * side - dz * 2)
      const feet = blockNameAt(bot, p)
      if (!AIR_CELLS.has(feet) && !feet?.endsWith('_carpet')) continue
      if (!AIR_CELLS.has(blockNameAt(bot, p.offset(0, 1, 0)))) continue
      if (bot.blockAt(p.offset(0, -1, 0))?.boundingBox !== 'block') continue
      wait = p
      break
    }
    if (!wait) {
      holdStill(bot, ctx)
      return blocked
    }
    if (Math.floor(bp.x) === wait.x && Math.floor(bp.z) === wait.z && Math.abs(bp.y - wait.y) < 0.25) {
      if (blocked) holdStill(bot, ctx)
      return !!(bed || carried)
    }
    setGoal(bot, ctx, `stay-hall-${wait.x},${wait.z}`, new goals.GoalBlock(wait.x, wait.y, wait.z))
    return true
  }
  const p = a.stage
  if (Math.floor(bp.x) !== p.x || Math.floor(bp.z) !== p.z || Math.abs(bp.y - p.y) > 0.25) {
    if (st.bedWalkStart == null) st.bedWalkStart = Date.now()
    if (Date.now() - st.bedWalkStart >= 45000) {
      st.sleepGiveUp = true
      sleepGiveUpSay(bot, st, 'bedroom route blocked')
      return false
    }
    const key = 'stay-bedroom'
    if (ctx.lastGoalKey === key && !bot.pathfinder?.isMoving?.() && ++st.bedStill >= 5) {
      ctx.lastGoalKey = null
      st.bedStill = 0
    }
    if (ctx.lastGoalKey !== key) st.bedStill = 0
    setGoal(bot, ctx, key, new goals.GoalBlock(p.x, p.y, p.z))
    return true
  }
  st.bedWalkStart = null
  if (carried) {
    layNightBed(bot, ctx, home, a, st, carried)
    return true
  }
  return false
}

function fleetRoom(home) {
  return home.kind === 'castle' && Number.isInteger(home.memberIndex) && home.memberIndex >= 0 &&
    home.memberIndex < 4 && residence.CASTLE.beds(home).length === 4
}

function sleepTick(bot, ctx, home, st) {
  try {
    if (!home || !home.site) return false
    if (typeof bot.sleep !== 'function') return false
    // A cave mob under the castle can stop every resident at the first
    // stair. Ignore only mobs too far below to reach the upstairs sleep
    // radius. Keep the full veto upstairs and for all other homes.
    const climbing = fleetRoom(home) && botPos(bot)?.y < home.site.y + 3
    if (hostileNear(bot, climbing ? home.site.y - 4 : undefined)) {
      st.bedWalkStart = null
      return false
    }
    if (bot.isSleeping) return true
    if (ctx.sleepInFlight) {
      // Round 3 (a): the click is mid-handshake — watch the box while it
      // flies. A roamer wandering in now explains a 'not sleeping' reject
      // that the pre-click veto never saw; the catch retries it as a
      // transient instead of spending the refusal budget.
      try {
        if (st.sleepHead && monsterBlocksBed(bot, st.sleepHead)) {
          st.boxHotDuringFlight = true
          try { st.sleepBoxFlight = boxOccupants(bot, st.sleepHead) } catch (_) { /* flag is the signal */ }
        }
      } catch (_) { /* watch best-effort */ }
      return true
    }
    if (st.sleepGiveUp) return false
    if ((st.sleepCooldown || 0) > 0) { st.sleepCooldown--; return false } // awake and waiting: the door check runs
    // Erig round 5: no tick gate — the attempt goes out whenever the ring,
    // torch and vitals pass, and the server's answer decides. An early-night
    // refusal holds silently on the cooldown above (no chat, no budget)
    // until the server accepts or dawn breaks the stay.
    let cells = null
    try {
      cells = require('./beds').cellsOf(home) // deferred: home loads inside the behaviour chain
    } catch (_) { cells = null }
    // The own bedroom bed (bedroom A; v1 huts have no bedrooms, so only
    // the fallbacks run there). The owner's bed (B) is never touched.
    if (cells && cells.a) {
      let bed = null
      try { bed = require('./beds').bedroomBed(bot, home, 'a') } catch (_) { bed = null }
      if (fleetRoom(home)) {
        if (badBed(st, cells.a.foot)) return false
        if (fleetBedroom(bot, ctx, home, st, cells.a, bed)) return true
        if (!bed || st.sleepGiveUp) return false
      }
      if (bed && !badBed(st, cells.a.foot)) {
        try { home.bedA = new Vec3(cells.a.foot.x, cells.a.foot.y, cells.a.foot.z) } catch (_) { /* claim best-effort */ }
        return unblockBed(bot, ctx, home, cells.a.foot, cells.a.head) || sleepInBed(bot, ctx, home, st, bed, cells.a.head, cells.a.sleep, 'sleeping in my bed')
      }
      try { if (home.bedA) { delete home.bedA; delete home.sleptA } } catch (_) { /* retract best-effort */ }
      // A carried bed still lands in A first (rw4.20): the claim keeps the
      // day beds step consistent.
      const carriedA = nightBedItem(bot, cells.a, st)
      if (carriedA) { layNightBed(bot, ctx, home, cells.a, st, carriedA); return true }
    }
    // A placed bed nearby (not the owner's B): walk over and use it.
    const near = nearbyBed(bot, home, cells, st)
    if (near) return unblockBed(bot, ctx, home, near.foot, near.head) || sleepInBed(bot, ctx, home, st, near.bed, near.head, near.head, 'sleeping in a nearby bed')
    // Any other placed bed in reach (a remembered lay, a spawn bed outside).
    const kb = knownBed(bot, ctx, st)
    if (kb) {
      const head = new Vec3(kb.foot.x + BED_DIRS[kb.facing][0], kb.foot.y, kb.foot.z + BED_DIRS[kb.facing][1])
      const bed = require('./beds').bedAt(bot, kb.foot, kb.facing)
      if (bed) return unblockBed(bot, ctx, home, kb.foot, head) || sleepInBed(bot, ctx, home, st, bed, head, head, 'sleeping in my bed')
    }
    // A carried bed laid in a free inside spot.
    if ((st.bedLayFails || 0) < NIGHT_BED_FAILS) {
      let item = null
      try { item = require('./beds').findBedItem(bot, null) } catch (_) { item = null }
      if (item) {
        const spot = freeBedSpot(bot, home) || fieldBedSpot(bot, ctx) // inside first, else beside the body
        if (spot) { layNightBed(bot, ctx, home, spot, st, item, false); return true }
      }
      // Craftable from the pack (planks + wool on hand, table in reach):
      // craft, then place and sleep on the next ticks.
      if (!item && craftNightBed(bot, ctx, home)) return true
    }
    // Every bed tried was out of reach: hold tonight, say so.
    if (st.badBeds && st.badBeds.size) {
      st.sleepGiveUp = true
      sleepGiveUpSay(bot, st, "I can't reach my bed")
      return false
    }
    // Honest skip, once a night: keep the old hold, say why.
    if (!st.nobedSaid) {
      st.nobedSaid = true
      try { bot.chat('no bed in reach tonight, holding till dawn') } catch (_) { /* chat best-effort */ }
      try { console.log('stay sleep: no bed, no mats — holding till dawn') } catch (_) { /* logging best-effort */ }
    }
    return false
  } catch (_) {
    return false
  }
}

// A table/furnace hemming the bed or the door in (prod: a house table
// walled the bed off) is broken first; the pack copy re-places through
// the placesafe-checked spot scans. True while the dig owns the tick.
function unblockBed(bot, ctx, home, foot, head) {
  let door = null
  try { door = doorPos(home) } catch (_) { door = null }
  return require('./placesafe').clearBlockers(bot, ctx, [foot, head, door])
}

// Off the inside stance's storey or 4+ away (a castle bedroom/kitchen; the
// house rooms are all within 3.6 of it, so they keep the direct legs).
function farFromInside(bot, inn) {
  const bp = botPos(bot)
  if (!bp) return false
  return Math.abs(bp.y - inn.y) > 1 || Math.hypot(bp.x - (inn.x + 0.5), bp.z - (inn.z + 0.5)) >= 4
}

function stay(bot, ctx, target, state) {
  const home = nightHome(bot, ctx)
  if (!home || !home.site) {
    stepFailed(ctx, 'no-home')
    return
  }
  if (!ctx.stay || ctx.stay.phase === 'done' || ctx.stay.phase === 'failed') {
    ctx.stay = freshGo()
    ctx.stay.phase = 'hold'
    ctx.stepStatus = 'running' // same sticky restore as gohome above
    ensureNight(bot, ctx) // already-inside dusk starts the tally here
  }
  const st = ctx.stay
  // A stale stay (death, follow->work, lead order) must not hold the bot
  // outside with fight suppressed: only the walk-out phases may run while
  // not inside (revmux 01-review loop+goal-4).
  if (!isInside(bot, home) && st.phase !== 'exit' && st.phase !== 'close') {
    st.phase = 'failed'
    stepFailed(ctx, 'not-inside')
    ctx.inShelter = false
    return
  }
  ctx.inShelter = true
  let time = 'night'
  try {
    time = factsTime(bot) || 'night'
  } catch (_) { /* hold on unknown time */ }
  if (time !== 'day') {
    st.phase = 'hold'
    // jr2.2: sleep owns the tick before the door check — a sleeping body
    // must not toggle the door (activateBlock would leave the bed).
    if (sleepTick(bot, ctx, home, st)) return
    // rw4.8: the shelter is only a shelter with a shut door — an opened
    // door gets re-closed; a missing one logs once per episode (st is
    // fresh per stay) and keeps holding unsheltered so fight is not
    // suppressed through the open doorway. Failing would spin: stay
    // re-picks every tick at night (SELF_ADVANCING).
    const door = doorBlock(bot, home)
    if (!door) {
      ctx.inShelter = false
      if (!st.doorLogged) { st.doorLogged = true; console.log('door missing at stay-hold') }
    } else if (doorOpen(door) && !playerAtDoor(bot, home)) {
      // A stranded fleet peer cannot leave the house open all night.
      const peer = process.env.BOT_BODY === 'baritone' && playerAtDoor(bot, home, true)
      st.peerTicks = peer ? (st.peerTicks || 0) + 1 : 0
      if (!peer || st.peerTicks > PEER_CROSS_TICKS) tryToggle(bot, ctx, st, door)
    } else {
      st.peerTicks = 0
    }
    holdStill(bot, ctx)
    return
  }
  const out = outsidePos(home)
  const inn = insidePos(home)
  // jr2.2: dawn usually auto-wakes (vanilla), but a missed wake event must
  // not walk the exit legs asleep — wake first, then open.
  if (bot.isSleeping) {
    if (typeof bot.wake === 'function' && !ctx.sleepInFlight) {
      ctx.sleepInFlight = true
      void (async () => {
        try { await bot.wake() } catch (_) { /* already awake: the event won */ } finally { ctx.sleepInFlight = false }
      })()
    }
    return
  }
  // The dawn walk is sticky. Release the crew to repair a missing
  // landing before the straight-line exit walks everyone into the pit.
  if (home.kind === 'castle' && ctx.castle?.blueprintVersion === 200006 &&
      st.phase !== 'close' && AIR_CELLS.has(require('./bedfacts').blockNameAt(bot, inn.offset(0, -1, 0)))) {
    holdStill(bot, ctx)
    ctx.inShelter = false
    st.phase = 'done'
    stepDone(ctx)
    console.log('stay: skipping dawn exit over broken castle floor')
    return
  }
  if (st.phase === 'hold' && fleetRoom(home) && botPos(bot)?.y > inn.y + 1) {
    st.downWait ??= home.memberIndex * 4
    if (st.downWait-- > 0) { holdStill(bot, ctx); return }
  }
  if (st.phase === 'hold') st.phase = farFromInside(bot, inn) ? 'down' : 'open'
  if (st.phase === 'down') {
    // g0z.30: woken upstairs (a castle bedroom), the gate is out of click
    // reach and the sneak legs run straight lines — walk to the inside
    // stance first (walkTo caps the stall), then open and exit. No-dig, as
    // the gohome walk (the walk borrow).
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work', { walk: true }) } catch (_) { /* lease best-effort */ }
    if (!walkTo(bot, ctx, st, 'stay-down', new goals.GoalNear(inn.x, inn.y, inn.z, 1), nearOut(inn, 1))) return
    st.phase = 'open'
  }
  if (st.phase === 'open') {
    const door = doorBlock(bot, home)
    if (!door || doorOpen(door)) st.phase = 'exit'
    else if ((st.openTicks = (st.openTicks || 0) + 1) > OPEN_TICKS) {
      st.phase = 'failed'
      stepFailed(ctx, 'door-stuck') // gohome's 1l9 cap (idkcraft-470s)
      return
    } else {
      tryToggle(bot, ctx, st, door)
      return
    }
  }
  if (st.phase === 'exit') {
    // No pathfinder goal here at all (revmux 02-review): any GoalNear the
    // inside cell meets would close the door on itself without walking out.
    // (A* crosses wooden doorways since idkcraft-6xno, which only strengthens
    // the point: the exit stays on the sneak legs, never on a goal.) The
    // sneak legs cannot meet arrival in place.
    // One-sided like enter: arrival only with the whole body north of the
    // door cell, never standing in the doorway (revmux 03-review).
    const door = doorPos(home)
    const through = stepThrough(bot, ctx, st, [inn, door, out], (bp) => outPast(home, bp, out), doorLaneDX(bot, home))
    if (st.phase === 'failed') {    return } // stepThrough failed the step
    if (through) st.phase = 'close'
    else {    return }
  }
  if (st.phase === 'close') {
    const door = doorBlock(bot, home)
    // Already outside at dawn. A failed gate click must not suppress
    // combat or pin the whole fleet in stay through daylight.
    ctx.inShelter = false
    if (!door) { failNoDoor(ctx, st, 'stay-close'); return }
    if (!doorOpen(door)) {
      st.phase = 'done'
      stepDone(ctx)
      // Compose before snapshotting: the line reads the opening, then the
      // report becomes the next opening (haul spans dawn to dawn).
      let line = ''
      try { line = nightLine(bot, ctx, home) } catch (_) { /* report best-effort */ }
      try {
        if (ctx.night) {
          ctx.night.deaths = ctx.deaths || 0
          ctx.night.haul = { ...(ctx.haul || {}) }
          ctx.night.reported = true
        }
      } catch (_) { /* tally best-effort */ }
      try { if (line) bot.chat(line) } catch (_) { /* chat best-effort */ }
      return
    }
    if ((st.closeTicks = (st.closeTicks || 0) + 1) > OPEN_TICKS) {
      st.phase = 'failed'
      stepFailed(ctx, 'door-stuck')
      return
    }
    if (prepareGohomeDoor(bot, ctx)) tryToggle(bot, ctx, st, door)
  }

}

// Night shelter (idkcraft-ipn.12): the night-far step — without a bed the
// respawn is world spawn, and marching home through the dark dies on repeat
// (prod: 53 of 62 deaths in gohome). Instead the bot pillars up once where
// it stands and holds till dawn. A failed pillar still holds on the ground:
// standing beats marching. inShelter once the pillar stands (stay rule): no
// fight pursuit off the pillar — the melee reflex still swings at climbers.
// The dawn report mirrors stay's close (same night tally).
// Pillar anchor (revmux 01 core-2): death respawns (or teleports) the body
// far from the pillar while the step survives — holding there would camp
// open ground at world spawn. XZ only: the climb itself is vertical.
const SHELTER_DISPLACE_XZ = 2
const SHELTER_DRY_R = 24
// yrtx: nearest dry standing cell (solid non-water floor, two free cells
// above) within SHELTER_DRY_R. Pillaring in water never stands (the breath
// reflex lifts the body, the anchor reads 'displaced', Drowned finish it).
const WET_PLANTS = new Set(['kelp', 'kelp_plant', 'seagrass', 'tall_seagrass', 'bubble_column'])
function nearestDry(bot, skip = []) {
  const bp = botPos(bot)
  if (!bp || typeof bot.blockAt !== 'function') return null
  const x0 = Math.floor(bp.x), y0 = Math.floor(bp.y), z0 = Math.floor(bp.z)
  const wet = (b) => !b || b.isWaterlogged === true ||
    (typeof b.name === 'string' && (b.name.includes('water') || WET_PLANTS.has(b.name)))
  const free = (b) => !!b && b.boundingBox === 'empty' && !wet(b)
  let best = null
  let bd = Infinity
  for (let dx = -SHELTER_DRY_R; dx <= SHELTER_DRY_R; dx++) {
    for (let dz = -SHELTER_DRY_R; dz <= SHELTER_DRY_R; dz++) {
      const d = dx * dx + dz * dz
      if (d >= bd) continue
      for (let dy = 1; dy >= -4; dy--) { // at most a step above the surface: climbable
        const at = (k) => bot.blockAt(new Vec3(x0 + dx, y0 + dy + k, z0 + dz))
        const floor = at(-1)
        if (floor && floor.boundingBox === 'block' && !wet(floor) && free(at(0)) && free(at(1))) {
          if (skip.some((s) => s.x === x0 + dx && s.z === z0 + dz)) continue
          best = { x: x0 + dx, y: y0 + dy, z: z0 + dz }
          bd = d
          break
        }
      }
    }
  }
  return best
}
// Castle ground (idkcraft-vmzq.48): the feet stand in the site box at/above
// site.y, or the dig column below is castle-protected ground — the cell the
// dig-in veto refused as 'protected' in run8.
function castleGroundHere(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    if (!st || !st.site || typeof st.site.x !== 'number') return false
    const bp = botPos(bot)
    if (!bp) return false
    const feet = { x: Math.floor(bp.x), y: Math.floor(bp.y), z: Math.floor(bp.z) }
    if (castleData.inFootprint(st, feet)) return true
    return castleData.groundCell(st, { x: feet.x, y: feet.y - 1, z: feet.z })
  } catch (_) { return false }
}
// Off-footprint dig column (vmzq.48): the nearest standable feet cell 6+
// blocks from the castle box whose fresh dig the shared veto takes — the
// dig-in's own ±8 walk cannot leave an 11-wide site ringed by trenches
// (run8: every night failed:protected), so the shelter walks farther
// instead of holding open ground. One shot per episode (st.offCastle);
// the walk reuses digInRun's walk below, the veto is recover's.
const SHELTER_CASTLE_GAP = castleData.NIGHT_BAND // g0z.57: the spot clears the night band
const SHELTER_CASTLE_R = 24
const SHELTER_CASTLE_NEAR = 16 // outer edge of the preferred night dig-in ring, from the box
function offCastleSpot(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    const own = st && st.site && typeof st.site.x === 'number' ? st : null
    const { w, d } = own ? castleData.siteDimensions(own.rot | 0, own.blueprintVersion) : { w: 0, d: 0 }
    const g = own ? castleData.nightR(own.blueprintVersion) : SHELTER_CASTLE_GAP
    const gap2 = g * g
    const out2 = (ax, az) => {
      const ox = ax < own.site.x ? own.site.x - ax : ax >= own.site.x + w ? ax - (own.site.x + w - 1) : 0
      const oz = az < own.site.z ? own.site.z - az : az >= own.site.z + d ? az - (own.site.z + d - 1) : 0
      return ox * ox + oz * oz
    }
    const gap = (ax, az) => !own || out2(ax, az) >= gap2
    // Prod bot3: the nearest-to-body spot landed 12..26 out of a 62x54
    // box, then gocastle walked back. Try the ring just past the band first.
    const near2 = Math.max(g, SHELTER_CASTLE_NEAR) ** 2
    const ring = (ax, az) => gap(ax, az) && out2(ax, az) <= near2
    // g0z.63: and outside the apron of every known castle (the pillar and
    // the cap are refused there), XZ only — at the castle's own level. The
    // search reaches out of the apron from the box's centre (apron + half
    // the box + 1: 16 + 17 for a 31x27 box, 32 + 32 at build castle 100);
    // no such spot keeps the old gap-6 walk-off from the own box.
    const clear = (ax, az) => !castleData.inCastleApron(ctx, { x: ax, z: az })
    const reach = own ? castleData.apronR(own.blueprintVersion) + Math.ceil(Math.max(w, d) / 2) + 1 : castleData.CASTLE_APRON + 17
    const preferExit = !!own?.fleetProject && !own.parked && bot.supportsGuardedDig === true &&
      require('./packroom').ordinaryStorageWork(ctx) && !hostileNear(bot)
    return (own ? walkOffSpot(bot, ctx, (ax, az) => clear(ax, az) && ring(ax, az), reach, preferExit) : null) ||
      walkOffSpot(bot, ctx, (ax, az) => clear(ax, az) && gap(ax, az), reach, preferExit) ||
      (own ? walkOffSpot(bot, ctx, gap, SHELTER_CASTLE_R, preferExit) : null)
  } catch (_) { return null }
}
// Gohome-failure walk-off (idkcraft-neuc.65.3): a gohome that failed
// tonight (cannot-reach-home at a house the body cannot enter) leaves the
// bot on the failing approach, and the shelter pillared on that cell every
// dusk (prod v2 10-16: -85 82 -3, three nights, three deaths). Within
// SHELTER_REFAIL_GAP of tonight's failure (the xhqv latch record) the
// shelter digs in SHELTER_REFAIL_GAP+ away instead; one shot per episode.
const SHELTER_REFAIL_GAP = 8
function refailSpot(bot, ctx) {
  try {
    const gl = ctx && ctx.gohomeLatch
    const day = bot && bot.time && bot.time.day
    const bp = botPos(bot)
    if (!gl || !gl.pos || typeof gl.pos.x !== 'number' || gl.day !== day || !bp) return null
    const g2 = SHELTER_REFAIL_GAP * SHELTER_REFAIL_GAP
    const off = (p, x, z) => !p || typeof p.x !== 'number' || (x - p.x) * (x - p.x) + (z - p.z) * (z - p.z) >= g2
    // Clear of the failure spot AND the door (a failure 3 from the door
    // must not walk to the far side of the doorway).
    let door = null
    try { const nh = nightHome(bot, ctx); door = nh && nh.site ? doorPos(nh) : null } catch (_) { door = null }
    const far = (x, z) => off(gl.pos, x, z) && off(door, x, z)
    if (off(gl.pos, bp.x, bp.z)) return null
    return walkOffSpot(bot, ctx, (ax, az) => far(ax + 0.5, az + 0.5))
  } catch (_) { return null }
}
// The nearest standable feet cell within r (SHELTER_CASTLE_R) that keep(x, z)
// takes and whose fresh dig the shared veto allows (the walk-offs above).
function walkOffSpot(bot, ctx, keep, r = SHELTER_CASTLE_R, preferExit = false, exitOnly = false) {
  try {
    const bp = botPos(bot)
    if (!bp || typeof bot.blockAt !== 'function') return null
    const x0 = Math.floor(bp.x); const y0 = Math.floor(bp.y); const z0 = Math.floor(bp.z)
    const free = (b) => !!b && b.boundingBox === 'empty'
    // Sky and exit checks read whole columns. Run them only for the nearest
    // few otherwise diggable sites, keeping the closest for a survival fallback.
    // exitOnly (h0lo.15 refusal retry): a wider candidate set, verified exit or nothing.
    const nearest = []
    const limit = exitOnly ? 64 : preferExit ? 16 : 1
    const estate = require('../shaft-egress').shelterEstate(bot, ctx)
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        const ax = x0 + dx; const az = z0 + dz
        if (!keep(ax, az)) continue
        for (let dy = 1; dy >= -4; dy--) { // nearestDry's climbable band
          const dist = Math.hypot(dx, dy, dz)
          if (nearest.length === limit && dist >= nearest.at(-1).dist) continue
          const floor = bot.blockAt(new Vec3(ax, y0 + dy - 1, az))
          if (!floor || floor.boundingBox !== 'block') continue
          if (!free(bot.blockAt(new Vec3(ax, y0 + dy, az)))) continue
          if (!free(bot.blockAt(new Vec3(ax, y0 + dy + 1, az)))) continue
          if (recover.digInVeto(bot, ctx, dx, dy, dz, true, 0, estate)) continue
          nearest.push({ spot: { x: ax, y: y0 + dy, z: az }, dist })
          nearest.sort((a, b) => a.dist - b.dist)
          if (nearest.length > limit) nearest.pop()
        }
      }
    }
    if (preferExit || exitOnly) {
      const match = nearest.find(({ spot }) => require('../shaft-egress').futureShelterExit(bot, ctx, spot, recover.DIG_IN_DEPTH))
      if (match) return { ...match.spot, dawnExit: true }
      if (exitOnly) return null
    }
    return nearest[0]?.spot || null
  } catch (_) { return null }
}
function alternateShelterSpot(bot, ctx, failed, radius = failed ? 6 : SHELTER_CASTLE_R, recent = []) {
  try {
    const y = Math.floor(botPos(bot)?.y)
    // walkOffSpot's feet band is dy -4..+1: clear of the night band at every candidate height.
    const band = (ax, az) => [-4, -3, -2, -1, 0, 1].some(dy => castleData.nightBand(ctx.castle, { x: ax, y: y + dy, z: az }))
    return walkOffSpot(bot, ctx, (ax, az) =>
      !recent.some(p => p.x === ax && p.z === az) &&
      (!failed || ax !== Math.floor(failed.x) || az !== Math.floor(failed.z)) &&
      !castleData.inCastleApron(ctx, { x: ax, z: az }) && !band(ax, az),
    radius, false, true)
  } catch (_) { return null }
}
// h0lo.15: a refused walk-off (no verified dawn exit) used to stand till
// dawn unless a roof turned up. Next options, in order: one wider walk-off
// search that keeps only verified-exit spots, then (after a bounded wait for
// surface cover) a pillar. Returns true when an option was taken; false =
// declared bounded wait. A pillar that fails re-enters the dig gate, which
// still refuses an unverified pit, so the exit invariant holds.
const SHELTER_REFUSAL_COVER_MS = 15_000
// Reuse the recovery gates (including jump lip and reserved scaffold).
// A jump also needs a placement face at the grounded start, as in recover.
function shelterPillarReady(bot, ctx) {
  const p = botPos(bot)
  if (!p || !bot.entity.onGround || typeof bot.placeBlock !== 'function') return false
  const feet = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  const support = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  if (!support.some(d => bot.blockAt(feet.offset(...d))?.boundingBox === 'block')) return false
  const facts = recover.recoverFacts(bot, ctx)
  return facts.scaffold > 0 && !facts.headBlocked && !facts.pillarDeny && !facts.feetSolid
}

function refusalFallback(bot, ctx, st, now = Date.now()) {
  if (typeof st.refusedAt !== 'number') st.refusedAt = now
  // A walk can outlast the exit scan interval. Check the pillar first so
  // two unreachable exits cannot alternate after the obstruction clears.
  if (st.failedPillar && now >= (st.nextPillarCheck || 0)) {
    // recoverFacts also scans other recovery options. Keep it off the tick path.
    st.nextPillarCheck = now + 5000
    if (shelterPillarReady(bot, ctx)) {
      st.failedPillar = null
      st.refusedAt = null
      return true
    }
  }
  // One wide search. After a pillar refusal, refresh only nearby exits,
  // excluding recent failed walks. Roof and dirt checks still run first.
  if (!st.exitRetry || (st.pillarFallback && now >= st.nextExitCheck)) {
    st.failedWalks = (st.failedWalks || []).filter(p => p.until > now)
    const spot = st.exitRetry ? alternateShelterSpot(bot, ctx, null, 6, st.failedWalks) : alternateShelterSpot(bot, ctx)
    st.exitRetry = true
    st.nextExitCheck = now + SHELTER_REFUSAL_COVER_MS
    if (spot) {
      // refailWalk returns a surface failure to the pillar decision.
      st.refailWalk = true
      st.dig = { walk: spot, walkTicks: 0, walked: true, extra: 0, walkOff: true }
      st.refusedAt = null
      try { console.log(`shelter refused walk-off, next spot with a dawn exit at ${spot.x} ${spot.y} ${spot.z}`) } catch (_) { /* log best-effort */ }
      return true
    }
  }
  if (!st.pillarFallback && now - st.refusedAt >= SHELTER_REFUSAL_COVER_MS) {
    st.pillarFallback = true
    st.refusedAt = null
    try { console.log('shelter refused walk-off, no cover, pillaring here') } catch (_) { /* log best-effort */ }
    return true
  }
  if (st.pillarFallback && !st.exhaustedLogged) {
    st.exhaustedLogged = true
    try { console.log('shelter fallback exhausted, rechecking cover and exit options') } catch (_) { /* log best-effort */ }
  }
  require('../wait').wait(ctx, st.pillarFallback ? 'shelter-exhausted' : 'shelter-fallback', SHELTER_REFUSAL_COVER_MS, now)
  return false
}
// vmzq.58: one line per shelter phase change — prod spent 40 s in a
// pre-pillar phase with a zombie adjacent and nothing in the log said which.
function logShelterPhase(bot, ctx, st, phase, state) {
  if (!st || st.phaseLogged === phase) return
  st.phaseLogged = phase
  try {
    const bp = botPos(bot)
    const p = bp ? `${Math.floor(bp.x)} ${Math.floor(bp.y)} ${Math.floor(bp.z)}` : 'none'
    const hd = state && typeof state.hostile_distance === 'number' ? state.hostile_distance.toFixed(1) : 'none'
    console.log(`shelter phase=${phase} pos=${p} hostile=${hd}`)
  } catch (_) { /* log best-effort */ }
}
// vmzq.58: the shelter step is not enclosed — no pillar under the feet, no
// closed pit, no committed descent. The index.js gate releases fight here
// for a hostile at melee range instead of idling next to it; an enclosed
// (dugIn), perched or committed-dig hold keeps the no-fight hold.
const SHELTER_PREPILLAR_MS = 8000
function shelterOpen(ctx) {
  const st = ctx && ctx.shelter
  if (!st || ctx.step !== 'shelter') return false
  if (st.dugIn || st.perched || st.pit) return false
  if (st.dig && ((st.dig.digs | 0) > 0 || st.descended)) return false
  return true
}
// Field bed (idkcraft-p5hk): far from the home bed a carried bed is laid
// beside the body at night and slept in (one sleeper skips the night on the
// server), and dawn breaks it back into the pack. Any trouble (hostiles, no
// flat spot, refusals) turns it off for the night: the dig-in below runs
// unchanged. ponytail: no field craft — the night craft needs a table in reach.
const FIELD_BED_HOME_R = 48 // the home bed this near: gohome/stay own the night
const FIELD_BED_SPOT_R = 3 // foot rings around the body (place reach)
const FIELD_BED_HOLDS = 90 // night ticks without sleep before the dig-in
const FIELD_BED_PICKUP_MS = 30000 // dawn break-and-pickup budget
function bedCount(bot) {
  let n = 0
  try {
    for (const i of bot.inventory.items()) if (i && typeof i.name === 'string' && i.name.endsWith('_bed')) n += i.count || 0
  } catch (_) { /* unreadable pack: none */ }
  return n
}
function fieldBedSpot(bot, ctx) {
  const bp = botPos(bot)
  if (!bp) return null
  const bedsMod = require('./beds')
  const name = (x, y, z) => { try { const b = bot.blockAt(new Vec3(x, y, z)); return b ? b.name : null } catch (_) { return null } }
  const free = (x, y, z) => {
    if (!AIR_CELLS.has(name(x, y, z)) || !AIR_CELLS.has(name(x, y + 1, z))) return false
    const g = name(x, y - 1, z)
    if (!g || g === 'lava' || bedsMod.needsFillGround(g)) return false
    const p = { x, y, z }
    if (castleData.nightBand(ctx.castle, p) || castleData.inCastleApron(ctx, p)) return false
    try { if (require('./flat').cellOccupiedSelf(bot, x, y, z)) return false } catch (_) { /* unreadable body: allow */ }
    return true
  }
  const x0 = Math.floor(bp.x)
  const y0 = Math.floor(bp.y)
  const z0 = Math.floor(bp.z)
  for (let r = 1; r <= FIELD_BED_SPOT_R; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
        for (let f = 0; f < 4; f++) {
          const [hx, hz] = BED_DIRS[f]
          if (free(x0 + dx, y0, z0 + dz) && free(x0 + dx + hx, y0, z0 + dz + hz)) {
            return { foot: new Vec3(x0 + dx, y0, z0 + dz), facing: f }
          }
        }
      }
    }
  }
  return null
}
// A placed own bed (castle site bed, home bed A, castle night bed) within
// KNOWN_BED_R of the bot or the castle site: walk there and sleep instead of
// digging in (prod 2026-11-14: a site bed 60 off, six failed shelters a night).
// shortcut: an unloaded chunk reads as no bed, fine inside view distance.
const KNOWN_BED_R = 96
function knownBed(bot, ctx, st, avoidBed = null) {
  const bp = botPos(bot)
  if (!bp) return null
  const site = ctx.castle && ctx.castle.site
  const near = (p) => Math.hypot(bp.x - p.x, bp.z - p.z) <= KNOWN_BED_R ||
    (!!site && typeof site.x === 'number' && Math.hypot(site.x - p.x, site.z - p.z) <= KNOWN_BED_R)
  const bedsMod = require('./beds')
  const b = ctx.home && ctx.home.bedB
  const ownersB = (p) => b && Math.abs(b.x - p.x) + Math.abs(b.y - p.y) + Math.abs(b.z - p.z) <= 1
  // Every candidate: remembered slots (own, castle, peer castle) plus any
  // placed bed in sight (prod 2026-11-14 respawn bed); bedroom B stays the
  // owner's. Nearest wins; beds found unreachable tonight are skipped.
  const cands = [ctx.castle && ctx.castle.siteBed, ctx.home && ctx.home.bedA, ctx.home && ctx.home.bedPlaced, ctx.nightCastle && ctx.nightCastle.bedA]
    .filter((c) => c && typeof c.x === 'number' && near(c))
  const byName = (bot.registry && bot.registry.blocksByName) || {}
  const ids = require('./bed').BED_COLORS.map((c) => byName[`${c}_bed`]).filter((e) => e && typeof e.id === 'number').map((e) => e.id)
  if (ids.length && typeof bot.findBlocks === 'function') {
    let hits = []
    try { hits = bot.findBlocks({ matching: ids, maxDistance: SPAWN_BED_R, count: 32 }) || [] } catch (_) { hits = [] }
    for (const p of hits) if (p && typeof p.x === 'number' && !ownersB(p)) cands.push(p)
  }
  let best = null
  for (const c of cands) {
    const foot = new Vec3(Math.floor(c.x), Math.floor(c.y), Math.floor(c.z))
    // A surface bed can route a stranded prep worker deeper into caves.
    // Keep nearby beds available and fall through to local shelter below grade.
    if (ctx.step === 'shelter' && ctx.castle?.fleetProject && ctx.castle.phase === 'prep' &&
        site?.y - bp.y > SLEEP_REACH && foot.y - bp.y > SLEEP_REACH) continue
    if (badBed(st, foot)) continue
    const d = Math.hypot(foot.x + 0.5 - bp.x, foot.y - bp.y, foot.z + 0.5 - bp.z)
    if (best && d >= best.d) continue
    for (let f = 0; f < 4; f++) {
      if (!bedsMod.bedAt(bot, foot, f)) continue
      const head = new Vec3(foot.x + BED_DIRS[f][0], foot.y, foot.z + BED_DIRS[f][1])
      if (badBed(st, head)) continue
      if (avoidBed && avoidBed.some(p => foot.equals(p) || head.equals(p))) continue
      if (avoidBed && (headGap(bp, head) > SLEEP_REACH || monsterBlocksBed(bot, head) || threatInSleepRing(bot, head))) continue
      best = { foot, facing: f, d }
      break
    }
  }
  return best
}
const SPAWN_BED_R = 64 // a large castle's far bedroom sits past 32 (prod bot3)
// Night: true while the field bed owns the tick (lay, walk, sleep, hold).
function fieldBedTick(bot, ctx, home, st, time) {
  if (st.fieldOff) return false
  if (bot.isSleeping || ctx.sleepInFlight) return true
  const off = (why) => {
    st.fieldOff = true
    if (why) { try { console.log(`field bed: ${why}, digging in`) } catch (_) { /* log best-effort */ } }
    return false
  }
  try {
    if (typeof bot.sleep !== 'function') return off(null)
    const bedsMod = require('./beds')
    if (!st.fieldBed && st.fieldSpot) { // the lay flight landed (or not)
      if (bedsMod.bedAt(bot, st.fieldSpot.foot, st.fieldSpot.facing)) {
        st.fieldBed = st.fieldSpot
        st.fieldPack = bedCount(bot)
      }
      st.fieldSpot = null
    }
    if (hostileNear(bot)) return off('hostiles near')
    if (st.sleepGiveUp) return off('sleep refused')
    // A failed fleet approach spends one bed, never the whole shelter step.
    // Try one verified alternative immediately, then give cover this tick.
    const walk = st.fieldWalk
    if (walk?.failed && walk.bed === st.fieldBed) {
      st.fieldWalk = null
      if (ctx.lastGoalKey === 'stay-bed') ctx.lastGoalKey = '' // allow the alternate to reuse this key
      retireBed(st, walk.bed.foot, walk.head)
      st.fieldBed = null
      st.fieldKnown = false
      if (st.triedAlternate) return off('alternate unreachable')
      const alternate = knownBed(bot, ctx, st)
      if (!alternate) return off('no reachable bed')
      st.triedAlternate = true
      st.fieldBed = alternate
      st.fieldKnown = true
      st.fieldHolds = 0
    }
    const fb = st.fieldBed
    if (fb) {
      const bed = bedsMod.bedAt(bot, fb.foot, fb.facing)
      if (!bed) { st.fieldBed = null; return off('bed gone') }
      const head = new Vec3(fb.foot.x + BED_DIRS[fb.facing][0], fb.foot.y, fb.foot.z + BED_DIRS[fb.facing][1])
      const bp0 = botPos(bot) // the walk to a known bed is sleepInBed's stall check, not the hold cap
      // A roamer can cover just one side of the site beds. Never walk
      // towards another bed or abandon a portable bed during this hold.
      if (time === 'night' && st.fieldKnown && !st.triedAlternate && st.ringHolds === SLEEP_RETRY_TICKS &&
          threatInSleepRing(bot, head)) {
        const alternate = knownBed(bot, ctx, st, [fb.foot, head])
        if (alternate) {
          st.fieldBed = alternate
          st.triedAlternate = true
          st.ringHolds = 0
          return true
        }
      }
      if (time === 'night' && (!bp0 || headGap(bp0, head) <= SLEEP_REACH) && ++st.fieldHolds > FIELD_BED_HOLDS) return off('no sleep yet')
      if ((st.sleepCooldown || 0) > 0) { st.sleepCooldown--; return true }
      sleepInBed(bot, ctx, null, st, bed, head, head, 'sleeping in my field bed') // null home: never claims sleptA
      if (badBed(st, fb.foot)) { st.fieldBed = null; return true } // unreachable: pick the next bed
      return !st.sleepGiveUp || off('sleep refused')
    }
    const kb = knownBed(bot, ctx, st)
    if (kb) {
      st.fieldBed = kb
      st.fieldKnown = true // placed for good: dawn leaves it standing
      st.fieldHolds = 0
      try { console.log(`field bed: walking to my bed at ${kb.foot.x} ${kb.foot.y} ${kb.foot.z}`) } catch (_) { /* log best-effort */ }
      return true
    }
    const bp = botPos(bot)
    const a = home && home.bedA
    if (bp && a && typeof a.x === 'number' && Math.hypot(bp.x - a.x, bp.z - a.z) < FIELD_BED_HOME_R) return off(null)
    if ((st.bedLayFails || 0) >= NIGHT_BED_FAILS) return off('bed would not place')
    const item = bedsMod.findBedItem(bot, null)
    if (!item) return off(null)
    const spot = fieldBedSpot(bot, ctx)
    if (!spot) return off('no flat spot')
    st.fieldSpot = spot
    st.fieldHolds = 0
    layNightBed(bot, ctx, null, spot, st, item, false)
    return true
  } catch (_) {
    return off(null)
  }
}
// Dawn: wake, break the field bed, stand on its cell till the drop is back
// in the pack. True while it owns the tick; bounded by FIELD_BED_PICKUP_MS.
function fieldBedPickup(bot, ctx) {
  const st = ctx.shelter
  const fb = st && st.fieldBed
  if (!fb) return false
  if (st.fieldKnown) { st.fieldBed = null; st.fieldKnown = false; return false } // own placed bed: never broken
  const now = Date.now()
  if (!st.fieldPickupAt) st.fieldPickupAt = now
  const done = (why) => {
    st.fieldBed = null
    try { console.log(`field bed: ${why}`) } catch (_) { /* log best-effort */ }
    return false
  }
  if (now - st.fieldPickupAt > FIELD_BED_PICKUP_MS) return done('pickup timed out')
  if (ctx.sleepInFlight || st.fieldDigging) return true
  if (bot.isSleeping) {
    if (typeof bot.wake !== 'function') return done('cannot wake')
    ctx.sleepInFlight = true
    void Promise.resolve().then(() => bot.wake()).catch(() => {}).finally(() => { ctx.sleepInFlight = false })
    return true
  }
  const bed = require('./beds').bedAt(bot, fb.foot, fb.facing)
  if (bed) {
    const bp = botPos(bot)
    if (bp && Math.hypot(bp.x - (fb.foot.x + 0.5), bp.y - fb.foot.y, bp.z - (fb.foot.z + 0.5)) > 4) {
      setGoal(bot, ctx, 'fieldbed-break', new goals.GoalNear(fb.foot.x, fb.foot.y, fb.foot.z, 2))
      return true
    }
    if (typeof bot.dig !== 'function') return done('cannot dig')
    st.fieldDigging = true
    void Promise.resolve().then(() => bot.dig(bed)).catch(() => {}).finally(() => { st.fieldDigging = false })
    return true
  }
  if (bedCount(bot) > (st.fieldPack || 0)) return done('picked up')
  setGoal(bot, ctx, 'fieldbed-pickup', new goals.GoalBlock(fb.foot.x, fb.foot.y, fb.foot.z))
  return true
}
// A new night or brain restart loses the dig-in phase. Read the occupied
// pocket before starting another shelter underneath its existing roof.
function inSealedFleetPit(bot, ctx) {
  if (!ctx.castle?.fleetProject || ctx.castle.parked || bot.supportsGuardedDig !== true ||
      bot.entity?.onGround !== true || bot.entity.isInWater || !require('./packroom').ordinaryStorageWork(ctx)) return false
  const terrain = require('../temporary-egress').terrain
  const feet = terrain.feet(bot)
  const stand = feet && terrain.stance(bot, feet)
  if (!stand || terrain.routeObstruction(bot, [stand])) return false
  const firm = p => {
    const b = terrain.at(bot, p)
    return b?.boundingBox === 'block' && (b.name === 'dirt' || b.name === 'grass_block' || castleData.isStone(b.name))
  }
  if (!firm(feet.offset(0, -1, 0)) || !firm(feet.offset(0, 2, 0))) return false
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if ((dx || dz) && (!firm(feet.offset(dx, 0, dz)) || !firm(feet.offset(dx, 1, dz)))) return false
  }
  return true
}

// Keep the cap tied to the selected site and live shelter episode across
// inventory and bridge waits. Only the server-confirmed placement earns a receipt.
function shelterCapGuard(bot, ctx, dig) {
  const w = dig.walk, feet = botPos(bot)
  if (w?.dawnExit && feet && Math.floor(feet.x) === w.x && Math.floor(feet.y) === w.y && Math.floor(feet.z) === w.z &&
      require('../shaft-egress').futureShelterExit(bot, ctx, w, recover.DIG_IN_DEPTH)) {
    dig.dawnCap = { x: w.x, y: w.y - 1, z: w.z, project: ctx.castle }
  }
  const cap = dig.dawnCap
  if (!cap) return undefined
  return () => {
    const flat = require('./flat')
    return ctx.step === 'shelter' && ctx.shelter?.dig === dig && !ctx.paused && ctx.castle === cap.project &&
      require('../fleet-castle').isCurrent(bot, ctx.castle) && !flat.cellOccupiedByPlayer(bot, cap.x, cap.y, cap.z) &&
      !flat.cellOccupiedByMob(bot, cap.x, cap.y, cap.z)
  }
}

function shelterWorkPolicy(bot, ctx, dig) {
  const { shelterEstate } = require('../shaft-egress')
  const estate = shelterEstate(bot, ctx)
  if (!estate) return undefined
  const { terrain } = require('../temporary-egress')
  const fleet = require('../fleet-castle')
  const project = ctx.castle, gen = stepGen(ctx)
  return {
    estate,
    live: (cap, target) => ctx.shelter?.dig === dig && ctx.castle === project && stepGen(ctx) === gen &&
      ['work', 'shelter'].includes(ctx.body?.owner) && !ctx.retreat && !ctx.intruderFight && !ctx.breath && !ctx.eatInFlight &&
      factsTime(bot) !== 'day' && shelterEstate(bot, ctx)?.(cap) && fleet.isCurrent(bot, project) && !terrain.routeOccupied(bot, target),
  }
}

function shelterDigStarted(bot, dig) {
  if (!dig.digs || dig.walk) return false
  const terrain = require('../temporary-egress').terrain
  const feet = terrain.feet(bot)
  // The server can confirm air one tick before the body starts falling.
  return feet && (feet.y < dig.floor0 || terrain.air(terrain.at(bot, terrain.shift(feet, 0, -1))))
}

function calmFleetShelter(bot, ctx, state) {
  if (!ctx.castle?.fleetProject || ctx.castle.parked || bot.supportsGuardedDig !== true ||
      !require('./packroom').ordinaryStorageWork(ctx) || phantomNear(bot)) return false
  if (state?.hostile_reachable === false) return true
  return !hostileNear(bot) && !(state?.hostile && Number.isFinite(state.hostile_distance) && state.hostile_distance < HOSTILE_SLEEP_D)
}

function shelterInWater(bot) {
  if (bot.entity?.isInWater === true) return true
  try {
    const f = botPos(bot)
    const b = f && bot.blockAt(new Vec3(Math.floor(f.x), Math.floor(f.y), Math.floor(f.z)))
    return !!b && typeof b.name === 'string' && b.name.includes('water')
  } catch (_) { return false }
}

function shelter(bot, ctx, target, state) {
  // Homeless is fine (vmzq.32: goal's castleSiteNight picks it for a
  // homeless castle): home only answers "already inside" and the swim aim.
  const nh = ctx && nightHome(bot, ctx)
  const home = nh && nh.site ? nh : null
  // neuc.65.3: an unbuilt site's floor is no shelter — only a built home
  // (or the castle covering it) is inside.
  if (home && (home.built === true || home !== ctx.home) && isInside(bot, home)) {
    // Walked in by hand (or a lagged first tick): stay owns the inside.
    require('../shelter-cover').release(bot, ctx)
    stepDone(ctx)
    return
  }
  let time = 'night'
  try {
    time = factsTime(bot) || 'night'
  } catch (_) { /* hold on unknown time */ }
  if (time === 'day') {
    require('../shelter-cover').release(bot, ctx)
    if (ctx.shelter) delete ctx.shelter.openShaftRefused
    ctx.inShelter = false
    if (fieldBedPickup(bot, ctx)) return
    stepDone(ctx)
    // Compose before snapshotting (stay-close mirror): the line reads the
    // opening, then the report becomes the next opening.
    let line = ''
    try { line = nightLine(bot, ctx, home) } catch (_) { /* report best-effort */ }
    try {
      if (ctx.night) {
        ctx.night.deaths = ctx.deaths || 0
        ctx.night.haul = { ...(ctx.haul || {}) }
        ctx.night.reported = true
      }
    } catch (_) { /* tally best-effort */ }
    try { if (line) bot.chat(line) } catch (_) { /* chat best-effort */ }
    return
  }
  ensureNight(bot, ctx) // idempotent: the tally opens once, like gohome/stay
  if (!ctx.shelter || typeof ctx.shelter !== 'object') ctx.shelter = {}
  const st = ctx.shelter
  if (st.openShaftRefused && (ctx.step !== 'shelter' || !require('./packroom').ordinaryStorageWork(ctx))) return
  if (!st.pillared && !st.dig && !ctx.recovery) {
    if (inSealedFleetPit(bot, ctx)) {
      require('../shelter-cover').release(bot, ctx)
      st.dugIn = true
      ctx.inShelter = true
      logShelterPhase(bot, ctx, st, 'dug-in', state)
      holdStill(bot, ctx)
      return
    }
    // Constructed pits set pillared. An observed pit is checked each tick.
    if (st.dugIn) { st.dugIn = false; ctx.inShelter = false }
    if (fieldBedTick(bot, ctx, home, st, time)) {
      require('../shelter-cover').release(bot, ctx)
      logShelterPhase(bot, ctx, st, 'field-bed', state)
      ctx.inShelter = false
      return
    }
  }
  const wasUnderCover = !!st.cover
  const cover = require('../shelter-cover').tick(bot, ctx, bot.health <= SLEEP_MIN_HP || phantomNear(bot), state)
  if (cover) {
    ctx.inShelter = cover === 'roof'
    if (ctx.inShelter) { holdStill(bot, ctx); require('../wait').wait(ctx, 'shelter-hold', Infinity) }
    logShelterPhase(bot, ctx, st, cover, state)
    return
  }
  if (wasUnderCover) ctx.inShelter = false
  if (!st.dig && !st.pillared && !ctx.recovery && calmFleetShelter(bot, ctx, state) &&
      require('../shaft-egress').startDirtShelter(bot, ctx, Date.now())) {
    logShelterPhase(bot, ctx, st, 'verified-dirt-shelter', state)
    return
  }
  if (st.openShaftRefused) {
    if (calmFleetShelter(bot, ctx, state) && !shelterInWater(bot) && !refusalFallback(bot, ctx, st)) return
    st.openShaftRefused = false
  }
  try {
    const bp = botPos(bot)
    // Not while the dig-in walks to a dirt column (stone stance): arrival
    // re-anchors at the pit column below, and from then on a fight that
    // drags the body off the pit resets the record like any displacement.
    if (st.dig && st.dig.walked && !st.dig.walk && !st.dig.anchored && bp) {
      st.pillarAt = { x: bp.x, z: bp.z }
      st.dig.anchored = true
    }
    const pa = st.pillarAt
    if (!(st.dig && st.dig.walk) && bp && pa && typeof pa.x === 'number' &&
      Math.hypot(bp.x - pa.x, bp.z - pa.z) > SHELTER_DISPLACE_XZ) {
      // Displaced past the anchor: drop the hold and the stale climb, and
      // re-pillar below. A foreign non-pillar episode is never touched.
      st.pillared = false
      st.pillarAt = null
      st.dig = null
      st.perched = false
      delete st.lostPerch
      st.dugIn = false
      st.descendTried = false
      st.descended = false
      st.exposed = false // vmzq.48: a fresh episode re-arms the verdict below
      st.offCastle = false // ... and re-earns its one off-footprint walk
      st.bandTried = false // g0z.57: ... and its one band walk-out
      st.wetDeadline = false // vmzq.58: the new spot earns its own swim
      st.wetSince = null
      st.pit = false
      st.refailTried = false // neuc.65.3: ... and its one gohome-failure walk-off
      if (process.env.BOT_BODY !== 'baritone') st.digErrorRetry = false // h0lo.96: and its one dig-error re-dig
      st.refailWalk = false
      if (ctx.recovery && ctx.recovery.action === 'pillar_up') {
        try { ctx.recovery = null } catch (_) { /* release best-effort */ }
      }
      try { console.log('shelter displaced, re-pillaring') } catch (_) { /* log best-effort */ }
    }
  } catch (_) { /* anchor best-effort */ }
  if (!st.pillared && !ctx.recovery && !st.dig) {
    // yrtx: get out of the water first; the pillar anchor is set on land.
    let wet = shelterInWater(bot)
    // Pre-pillar deadline (vmzq.58): a wet phase that has not reached a
    // pillar in SHELTER_PREPILLAR_MS while the feet stand on a floor
    // (shallow water, a reached swim goal that still reads wet) pillars
    // where it stands instead of standing still. Floating (no floor) keeps
    // swimming: a pillar there never stands (yrtx).
    if (wet) {
      const now0 = Date.now()
      if (typeof st.wetSince !== 'number') st.wetSince = now0
      let grounded = false
      try { grounded = !!(bot.entity && bot.entity.onGround === true) } catch (_) { grounded = false }
      if (st.wetDeadline || (grounded && now0 - st.wetSince >= SHELTER_PREPILLAR_MS)) {
        if (!st.wetDeadline) {
          try { console.log('shelter pre-pillar deadline, pillaring where it stands') } catch (_) { /* log best-effort */ }
        }
        st.wetDeadline = true
        wet = false
      }
    } else st.wetSince = null
    if (wet) {
      logShelterPhase(bot, ctx, st, 'swim', state)
      ctx.inShelter = false
      const now = Date.now()
      const bp = botPos(bot)
      if (!st.skip) st.skip = []
      // Give-up (revmux 01): a cell the swim does not get closer to in 15 s
      // is skipped; the scan reruns at most every 5 s (no land: home goal).
      // A gap between wet ticks means fight/breath held the body: not a stall.
      if (st.wetTickAt && now - st.wetTickAt > 2000 && typeof st.dryProgressAt === 'number') {
        st.dryProgressAt += now - st.wetTickAt // pause, keep stall time already counted
      }
      st.wetTickAt = now
      if (st.dry && bp) {
        const dist = Math.hypot(bp.x - st.dry.x, bp.z - st.dry.z)
        if (!(dist < (st.dryBest === undefined ? Infinity : st.dryBest) - 0.5)) {
          if (now - st.dryProgressAt > 15000) { st.skip.push(st.dry); st.dry = null; st.scanAt = 0 }
        } else {
          st.dryBest = dist
          st.dryProgressAt = now
        }
      }
      if (!st.dry && st.skip.length < 3 && !(now - (st.scanAt || 0) < 5000)) {
        st.scanAt = now
        try { st.dry = nearestDry(bot, st.skip) } catch (_) { st.dry = null }
        st.dryBest = undefined
        st.dryProgressAt = now
        ctx.lastGoalKey = null
      }
      const d = st.dry
      // No land in reach: keep swimming toward the house (homeless: the
      // castle), never pillar here.
      const aim = (home && home.site) || (ctx.castle && ctx.castle.site) || bot.entity.position
      setGoal(bot, ctx, d ? `shelter-dry-${d.x},${d.z}` : 'shelter-dry', d
        ? new goals.GoalNear(d.x + 0.5, d.y, d.z + 0.5, 1)
        : new goals.GoalNearXZ(aim.x, aim.z, 2))
      return
    }
    if (st.dry || ctx.lastGoalKey === 'shelter-dry') {
      // Landed: drop the swim goal so it cannot fight the pillar jump.
      try { bot.pathfinder.setGoal(null) } catch (_) { /* best-effort */ }
      ctx.lastGoalKey = null
    }
    st.dry = null
    st.skip = null
  }
  // Castle night band (idkcraft-g0z.57): never pillar or dig in by the
  // fence ring — creepers follow the bot there and blow the ring. Walk out
  // of the band first (offCastleSpot: 6+ from the box, the band's edge) and
  // dig in there; one shot per episode, like the vmzq.48 walk-off below.
  // No ground out there keeps the old pillar in place. g0z.63: the apron
  // of any known complete castle (a peer's too) walks off the same way.
  if (!st.pillared && !st.bandTried && !st.offCastle && !ctx.recovery && !st.dig && (castleData.nightBand(ctx.castle, botPos(bot)) || castleData.inCastleApron(ctx, botPos(bot)))) {
    st.bandTried = true
    let spot = null
    try { spot = offCastleSpot(bot, ctx) } catch (_) { spot = null }
    if (spot) {
      st.offCastle = true // the vmzq.48 walk-off marker: a failed walk holds exposed
      st.dig = { walk: spot, walkTicks: 0, walked: true, extra: 0, walkOff: true }
      try { console.log(`shelter leaving the castle band, digging in at ${spot.x} ${spot.y} ${spot.z}`) } catch (_) { /* log best-effort */ }
    }
  }
  if (!st.pillared && !st.refailTried && !st.offCastle && !ctx.recovery && !st.dig) {
    st.refailTried = true // one scan per episode, spot or not
    let spot = null
    try { spot = refailSpot(bot, ctx) } catch (_) { spot = null }
    if (spot) {
      st.refailWalk = true
      st.dig = { walk: spot, walkTicks: 0, walked: true, extra: 0, walkOff: true }
      try { console.log(`shelter leaving the gohome failure spot, digging in at ${spot.x} ${spot.y} ${spot.z}`) } catch (_) { /* log best-effort */ }
    }
  }
  if (!st.pillared) {
    // Climbing unsheltered (revmux 01 core-1): arming inShelter before the
    // pillar stands turns every fight tick idle at the ticker gate — and
    // stopOnce kills the pillar jump — freezing the climb on the first
    // hostile. Fight and the retreat chain run during the climb; the
    // shelter arms once the pillar stands. A phantom descent in progress
    // (lph3: descended && dig) keeps the hold instead: the dig runs
    // under the drive gate on fight ticks, never pursued off the perch.
    if (!(st.descended && st.dig)) ctx.inShelter = false
    // A foreign live episode (a stuck flow's non-pillar prim) is never
    // touched: the hold is the point, the pillar best-effort.
    if (!ctx.recovery && !st.dig) {
      try { retreatMod.beginPillar(ctx, 'shelter', null) } catch (_) { /* episode best-effort */ }
      try {
        const bp0 = botPos(bot)
        if (bp0) st.pillarAt = { x: bp0.x, z: bp0.z }
      } catch (_) { /* anchor best-effort */ }
    }
    if (!st.dig && (!ctx.recovery || ctx.recovery.action === 'pillar_up')) {
      const before = ctx.recovery && ctx.recovery.status
      if (before === 'running' || before === 'starting' || before == null) {
        try { recover.run(bot, ctx) } catch (_) { /* prim best-effort */ }
      }
      const rec = ctx.recovery && ctx.recovery.status
      if (rec === 'running' || rec === 'starting' || rec == null) { // still climbing
        logShelterPhase(bot, ctx, st, 'pillar', state)
        return
      }
      // Terminal verdict (pillar-wrapper mirror): pillared or not, the hold
      // starts — even a failed pillar beats the march. Release the episode
      // so a later stuck flow never adopts this stale record.
      if (rec === 'done') {
        st.perched = true // atop the pillar: walkers cannot reach, phantoms can (descent below)
        if (process.env.BOT_BODY === 'baritone') {
          st.perchY = Math.floor(botPos(bot)?.y)
          st.perchHp = bot.health
        }
        // Placement works again: clear the pillar streak (vmzq.47).
        try { recover.noteRecoverDone(ctx, botPos(bot), 'pillar_up') } catch (_) { /* bans best-effort */ }
      } else {
        // Any terminal pillar failure digs in by hand (vmzq.30: run6
        // place-error with scaffold on hand held on open ground and a
        // phantom killed the bot; ed88 covered no-scaffold only). The
        // dig-in vetoes still refuse stone/water/protected ground into
        // the hold below. Stop any live path first so the walk cannot
        // drag the body off the pit column.
        // setGoal(null), never stop(): stop() on a live path only latches,
        // and the latch would swallow a same-tick dig-in walk goal (revmux 03).
        let err = ''
        try {
          const se = ctx.recovery && ctx.recovery.st && ctx.recovery.st.placeErr
          if (se) err = ` err=${se}`
        } catch (_) { /* token best-effort */ }
        try { console.log(`shelter pillar ${rec}${err}, digging in`) } catch (_) { /* log best-effort */ }
        if (['failed:no-scaffold', 'failed:head-blocked', 'failed:no-reference', 'failed:place-protected'].includes(rec) &&
            calmFleetShelter(bot, ctx, state)) {
          st.failedPillar = rec
          st.pillarFallback = true
        }
        // A refused shelter pillar bans the recover pillar at this spot too
        // (vmzq.47): the dig-in below inherits the same refusal, and the
        // morning episodes must dig out instead of re-pillaring.
        if (rec === 'failed:place-error' || rec === 'failed:place-protected') {
          try { recover.noteRecoverFail(ctx, botPos(bot), 'pillar_up', rec) } catch (_) { /* bans best-effort */ }
        }
        st.dig = {}
        try {
          bot.pathfinder.setGoal(null)
          bot.clearControlStates()
        } catch (_) { /* body best-effort */ }
        ctx.lastGoalKey = 'stay'
      }
      try { ctx.recovery = null } catch (_) { /* release best-effort */ }
    }
    if (st.dig) {
      // The final cap has a dawn exit, but an interrupted three-deep descent
      // has no cap receipt and no recoverable route through its bottom walls.
      // Beds and existing roofs remain available on subsequent shelter ticks.
      // h0lo.14: a one-shot walk-off plan is a deliberate new pit, not an
      // interrupted descent; dropping it left the bot exposed until dawn.
      // Kept only with a verified dawn exit: at pick (walk.dawnExit), then
      // re-verified on arrival (shelterCapGuard's dawnCap) before any break.
      const verifiedWalkOff = st.dig.walkOff && (st.dig.walk ? st.dig.walk.dawnExit : st.dig.dawnCap)
      if (!verifiedWalkOff && !st.dig.digInFlight && !st.dig.capInFlight && calmFleetShelter(bot, ctx, state) && !shelterDigStarted(bot, st.dig)) {
        const walk = st.dig.walk
        if (walk?.goal && bot.pathfinder.goal === walk.goal) {
          bot.pathfinder.setGoal(null)
          ctx.lastGoalKey = null
        }
        st.dig = null
        st.openShaftRefused = true
        ctx.inShelter = false
        logShelterPhase(bot, ctx, st, 'exposed-no-recoverable-descent', state)
        return
      }
      let r = 'failed:error'
      try {
        r = recover.digInRun(bot, ctx, st.dig, shelterCapGuard(bot, ctx, st.dig), shelterWorkPolicy(bot, ctx, st.dig))
      } catch (_) { /* fail into the hold */ }
      // Committed once the descent starts (rig: fight ticks abandoned a
      // half-dug pit to chase, then died outside it): fight suppresses
      // and the dig finishes under melee cover. The walk to the pit
      // (digs 0) still fights — exposed and nothing to abandon.
      if (r === 'running') {
        try { if (st.dig.digs > 0) ctx.inShelter = true } catch (_) { /* gate best-effort */ }
        logShelterPhase(bot, ctx, st, st.dig && st.dig.walk ? 'walk' : 'dig-in', state)
        return
      }
      // Committed pits keep the armed hold below: measured descent once
      // the dig column is reached and a dig was sent. st.digs counts
      // dispatched digs, and a refused first break leaves the body on
      // the surface (revmux 02 core-1); floor0 seeds when the walk
      // starts, so a walk that descends and times out is not a dug pit
      // either (revmux 03 core-1: a failed walk keeps st.walk set, so
      // !walk reads arrival — or no walk at all). Unknown reads as
      // surface (exposed).
      const bp0 = botPos(bot)
      const dugDown = (!st.dig.walk && (st.dig.digs | 0) > 0 && st.dig.floor0 != null && bp0)
        ? Math.max(0, st.dig.floor0 - Math.floor(bp0.y)) : 0
      const lastDig = st.dig
      st.dig = null
      st.pillarAt = null // re-anchored below, at the pit
      // A refused first break on the surface often fails again in place.
      // Try one other verified column across all three dig paths. Never
      // abandon a partial descent, or let a displacement renew this retry.
      if (process.env.BOT_BODY === 'baritone' && r === 'failed:dig-error' && !dugDown && bp0 &&
          lastDig.floor0 === Math.floor(bp0.y) && lastDig.digs === 1 && !st.digErrorRetry) {
        st.digErrorRetry = true
        ctx.inShelter = false
        const spot = alternateShelterSpot(bot, ctx, bp0)
        if (spot) {
          st.descended = false
          st.refailWalk = true
          st.dig = { walk: spot, walkTicks: 0, walked: true, extra: 0, walkOff: true }
          console.log('shelter dig-error, walking to another verified exit')
          return
        }
        st.refailWalk = true // no safe alternate: take the pillar fallback below
      }
      if (r === 'done') {
        st.dugIn = true // closed pit: covered from phantoms and walkers alike
        st.descended = false
      } else if (st.descended) {
        // Descent dig failed (short dirt pillar: no-cap-ref at the
        // surface; walked column: walk/dig/cap failed): climb back up
        // once instead of holding where the dig died. Consumed — a
        // second failure holds (no pillar-dig loop); descendTried
        // stays set so the re-pillared top holds without re-descending.
        st.descended = false
        try { console.log(`shelter descent ${r}, re-pillaring`) } catch (_) { /* log best-effort */ }
        // Unarm for the climb (lph3): the descent kept the hold (see the
        // climb gate above), and with st.dig now null the drive gate
        // would idle fight ticks instead of re-pillaring.
        try { ctx.inShelter = false } catch (_) { /* unarm best-effort */ }
        return
      }
      // A terminal dig failure (done falls to the shared log below, the
      // descended failure re-pillars above): castle ground walks once off
      // the footprint instead of holding open ground (vmzq.48: the dig-in
      // veto refused the footprint and its own ±8 walk found nothing).
      // The walk reuses digInRun's walk (arrival digs, the anchor
      // follows); walked is set so arrival refuses into the hold instead
      // of walking again.
      // vmzq.58 (revmux 01): a failed dig that left the body down a pit is
      // still a committed descent — the fight release never climbs out.
      st.pit = dugDown > 0
      if (r !== 'done' && st.refailWalk && dugDown === 0) {
        // h0lo.96: a thrown break (body/bridge hiccup) at the arrived
        // walk-off spot re-digs it once in place (arrival re-verifies the
        // dawn exit) instead of pillaring next to an unbuilt pit.
        const bpR = botPos(bot)
        if (r === 'failed:dig-error' && !st.digErrorRetry && lastDig && lastDig.walkOff && !lastDig.walk && bpR) {
          st.digErrorRetry = true
          const here = { x: Math.floor(bpR.x), y: Math.floor(bpR.y), z: Math.floor(bpR.z), dawnExit: !!lastDig.dawnCap }
          st.dig = { walk: here, walkTicks: 0, walked: true, extra: 0, walkOff: true }
          try { console.log('shelter walk-off failed:dig-error, re-digging once here') } catch (_) { /* log best-effort */ }
          return
        }
        // neuc.65.3: the walk-off (or its dig) failed on the surface —
        // return to the pillar decision, respecting a known refusal.
        st.refailWalk = false
        st.pillarAt = null
        if (st.failedPillar && calmFleetShelter(bot, ctx, state)) {
          // A rejected first break can follow us across every nearby column.
          // Back off only the exit walk, leaving cover and pillar checks live.
          if (r === 'failed:dig-error') {
            const now = Date.now()
            if (st.surfaceBreakUntil > now) st.nextExitCheck = now + 60_000
            st.surfaceBreakUntil = now + 60_000
            console.log(`shelter surface break failed pillar=${st.failedPillar} retryMs=${Math.max(0, st.nextExitCheck - now)}`)
          }
          // Keep both ends of a failed shuttle out of the next scans.
          const p = lastDig.walk || bp0
          if (p) (st.failedWalks ||= []).push({ x: Math.floor(p.x), z: Math.floor(p.z), until: Date.now() + 60_000 })
          st.openShaftRefused = true
          ctx.inShelter = false
          return
        }
        try { console.log(`shelter walk-off ${r}, pillaring here`) } catch (_) { /* log best-effort */ }
        return
      }
      st.refailWalk = false
      if (r !== 'done') {
        if (r === 'failed:protected' && !st.offCastle && castleGroundHere(bot, ctx)) {
          let spot = null
          try { spot = offCastleSpot(bot, ctx) } catch (_) { spot = null }
          if (spot) {
            st.offCastle = true
            st.dig = { walk: spot, walkTicks: 0, walked: true, extra: 0, walkOff: true }
            try { console.log(`shelter leaving the castle footprint, digging in at ${spot.x} ${spot.y} ${spot.z}`) } catch (_) { /* log best-effort */ }
            return
          }
        }
        // No ground past the footprint (or the walk-off dig died with
        // the body still on the surface): the hold is exposed — fight
        // preempts instead of idling next to a hostile (run8: the armed
        // hold died to a zombie). Any terminal no-descent failure
        // exposes on castle ground — a deck of laid blocks
        // (undiggable), a failed walk (no-walk), or a refused first
        // break (dig-error) strands the body in the open exactly like
        // the protected veto (revmux 01 core-2) — while a descended
        // pit keeps the armed hold (ed88's committed descent:
        // abandoning it to chase is worse than holding it). Off the
        // castle every failure keeps the old armed hold.
        const onCastle = st.offCastle || castleGroundHere(bot, ctx) ||
          (r === 'failed:protected' && require('../shaft-egress').shelterEstate(bot, ctx))
        if (onCastle && dugDown === 0) st.exposed = true
      }
      try { console.log(`shelter dig-in ${r}`) } catch (_) { /* log best-effort */ }
    }
    // Anchor the hold (revmux 02): a foreign live episode skips beginPillar
    // above, so holding here would leave pillarAt null and the death/
    // respawn displacement check dead — the round-1 open-ground camp on
    // another path. Anchor at the current body instead.
    if (!st.pillarAt) {
      try {
        const bp2 = botPos(bot)
        if (bp2) st.pillarAt = { x: bp2.x, z: bp2.z }
      } catch (_) { /* anchor best-effort */ }
    }
    st.pillared = true
  }
  if (st.pillared && st.perched && !st.dugIn && time !== 'day' && !st.descendTried && phantomNear(bot)) {
    // Late phantoms over a dusk pillar (they spawn after arming): the top
    // is exposed and fight is suppressed up here. Come down by digging
    // in — own dirt pillar digs by hand, cobble/stone walks to a dirt
    // column — one shot per arming (revmux 01 core-1: a failed descent
    // re-pillars once below instead of holding where the dig died —
    // the top beats open ground against walkers even with the phantom
    // still up).
    st.descendTried = true
    st.descended = true
    st.perched = false
    st.pillared = false
    st.pillarAt = null
    // A cell above normal: the descent digs one deeper so the cap lands
    // at ground level against dirt walls (3-deep caps in the open
    // pillar cell and fails no-cap-ref).
    st.dig = { extra: 1 }
    try {
      bot.pathfinder.setGoal(null)
      bot.clearControlStates()
    } catch (_) { /* body best-effort */ }
    ctx.lastGoalKey = 'stay'
    // Keep the hold (lph3 revmux 02): the perched hold armed inShelter,
    // and the drive gate runs this dig on fight ticks (descended covers
    // digs 0) — unarming here would pursue walkers off the perch and
    // starve the dig. The climb gate above keeps it across work ticks;
    // the failure branch below unarms for the re-pillar.
    try { console.log('shelter phantom overhead, digging in') } catch (_) { /* log best-effort */ }
    return
  }
  // vmzq.48: a shelter that never enclosed on castle ground holds exposed
  // (st.exposed above) so fight preempts; every other hold arms as before.
  ctx.inShelter = !st.exposed
  if (st.lostPerch && st.coverRetryAt > Date.now()) {
    require('../wait').wait(ctx, 'shelter-exhausted', require('../shelter-cover').RETRY_MS)
  }
  // h0lo.15 (prod bot3 perched 60 s undeclared): a sheltered hold is the plan till dawn.
  if (ctx.inShelter && (st.perched || st.dugIn)) require('../wait').wait(ctx, 'shelter-hold', Infinity)
  logShelterPhase(bot, ctx, st, st.exposed ? 'exposed' : st.dugIn ? 'dug-in' : st.perched ? 'perched' : 'hold', state)
  holdStill(bot, ctx)
}

// Any live phantom within PHANTOM_R of the body. Phantoms circle high
// (20-30 up) before they swoop, so the fight radius (8) sees them only
// on the dive — too late to dig. Alone at night every phantom targets
// the bot, so any one in range is a threat.
const PHANTOM_R = 32
function phantomNear(bot) {
  try {
    const bp = botPos(bot)
    if (!bp) return false
    for (const e of Object.values((bot && bot.entities) || {})) {
      if (!e || e.isValid === false || !e.position || (e.name || '') !== 'phantom') continue
      let d = null
      try { d = bp.distanceTo ? bp.distanceTo(e.position) : Math.hypot(bp.x - e.position.x, bp.y - e.position.y, bp.z - e.position.z) } catch (_) { continue }
      if (typeof d === 'number' && d <= PHANTOM_R) return true
    }
  } catch (_) { /* no scan: hold */ }
  return false
}

// Meet target (jr2.3 'come home'): the common-room cell behind the door on a
// v2 house, the inside cell on a v1 hut. Named separately from insidePos so
// the jr2.2 bedroom/sleep targeting cannot hijack the meeting: the owner is
// met in the common room, never in a bedroom.
function meetPos(home) {
  return insidePos(home)
}

// Fresh meet record (jr2.3): inside settles straight into the hold (say hi,
// leave the door to whoever is using it), outside walks in. The order pins
// its house at creation: 'build here' may swap ctx.home mid-order, and the
// walk/legs must keep running against the pinned geometry (revmux 01 core-1).
function startMeet(by, inside, home) {
  return { ...freshGo(), by: by || null, exiting: false, phase: inside ? 'close' : 'walk', settle: !!inside, home: home || null }
}

// Release (jr2.3): a move command while the meet stands. Outside the order
// simply ends; inside, the exit legs (exitMeet) run before the new mode's
// first path — clearing here would hand A* a through-wall plan (probed: an
// unguarded plan eats two wall planks, a guarded one tunnels under the
// house). Arms inShelter with the exit so fight pursuit cannot preempt the
// doorway either. Idempotent: an armed exit is left alone, so double-release
// paths (setBring + startBlockOrder) cannot reset running legs.
function releaseMeet(bot, ctx) {
  const order = ctx && ctx.comehome
  if (!order) return
  // An armed exit persists across double-release paths (setBring +
  // startBlockOrder) with its shelter intact: fight must not preempt the
  // doorway. setHome's unshelter lands between two releases, so keeping
  // refreshes it (revmux 01 core-1).
  if (order.exiting) {
    ctx.inShelter = true
    return
  }
  let inside = false
  try { inside = isInside(bot, ctx.home) } catch (_) { inside = false }
  if (!inside) {
    ctx.comehome = null
    return
  }
  ctx.comehome = { ...freshGo(), by: order.by, exiting: true, phase: 'open', lastToggle: order.lastToggle || 0, home: order.home || ctx.home }
  try { carryOrderStamp(order, ctx.comehome) } catch (_) { /* stamp best-effort */ }
  ctx.lastGoalKey = ''
  ctx.inShelter = true
  // rw4.17 (#311 reuse): the exit may yet release unsheltered-while-inside
  // (door-stuck fail, an order handover clearing the flag), and the next A*
  // from inside would eat the walls — the doorway hold is the protection,
  // the guard is the backstop. Exit-context install: the box stays put
  // across a home move while the body stands inside it (no runtime
  // movements swap exists), so one arming covers the episode; the exiting
  // branch above deliberately does not re-arm.
  try { buildMod.guardExitWalls(bot, ctx) } catch (_) { /* guard best-effort */ }
}

// The order ends out loud (lead precedent): one chat line, then the body is
// released to the standing mode. The console keeps the machine reason.
function failMeet(bot, ctx, status) {
  const order = ctx && ctx.comehome
  const exiting = !!(order && order.exiting)
  if (order) order.phase = 'failed'
  ctx.stepStatus = status
  ctx.comehome = null
  if (exiting) ctx.inShelter = false // exit path: the shelter flag was armed by releaseMeet
  if (exiting) {
    // rw4.17 (#311 reuse): clearing the flag while the body is still inside
    // the exited house must arm the wall guard first — the released body's
    // A* (fight/work) otherwise digs the walls (the old revmux 01 minor on
    // the door-stuck leg below). The box is the EXITED (pinned) house, not
    // ctx.home — a 'build here' swap may have moved on mid-exit — and it
    // stays put across later re-box ticks until the body leaves (sticky).
    try {
      const done = order.home || ctx.home
      if (done && isInside(bot, done)) buildMod.guardExitWalls(bot, ctx, done)
    } catch (_) { /* guard best-effort */ }
  }
  try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'idle') } catch (_) { /* lease best-effort */ }
  ctx.shelterLeg = null
  try { bot.clearControlStates() } catch (_) { /* body best-effort */ }
  if (status === 'failed:cannot-seat') {
    try { bot.chat('common room route blocked') } catch (_) { /* chat best-effort */ }
    console.log(`comehome ${status}`)
    return
  }
  if (exiting && status === 'failed:door-stuck') {
    try { bot.chat('door jammed') } catch (_) { /* chat best-effort */ }
    console.log(`comehome ${status}`)
    return
  }
  const why = status === 'failed:no-door' ? ': no door' : status === 'failed:no-home' ? ': no home' : status === 'failed:door-stuck' ? ': door stuck' : ''
  try { bot.chat(`home route blocked${why}`) } catch (_) { /* chat best-effort */ }
  console.log(`comehome ${status}`)
}

// Arrival shared by the door close and the seating walk: hold the room,
// sheltered, one line out loud. Restores the walk's borrowed canDig.
function arriveMeet(bot, ctx, order) {
  order.phase = 'hold'
  stepDone(ctx)
  ctx.inShelter = true
  try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'idle') } catch (_) { /* lease best-effort */ }
  try { bot.chat('home') } catch (_) { /* chat best-effort */ }
}

// Exit completion: normally the body releases to the flipped mode, but a
// re-ordered meet (jr2.3 reseek) walks to the current home instead.
function finishExit(bot, ctx, order) {
  const by = order && order.by
  if (order && order.reseek && ctx.home && ctx.home.site) {
    ctx.comehome = startMeet(by, false, ctx.home)
    // No stamp carry (R3 body-1): the destination changed to the new home,
    // so the reseek re-baselines instead of inheriting the old dist clock.
    ctx.inShelter = false
    ctx.stepStatus = 'running'
    ctx.lastGoalKey = ''
    return
  }
  ctx.comehome = null
  ctx.inShelter = false
  ctx.stepStatus = 'running'
}

// Release walk (jr2.3): the exit legs mirrored from stay, with release
// semantics. Missing door on the way out is success (walk the gap, nothing
// to shut); a wedged leg re-arms silently like stay (the doorway usually
// clears), never failing into a wall-digging fallback. Already-out means
// released — except mid-doorway with the exit legs running, where the close
// phase still shuts the door. The gate is the toggle-reach bound: close must
// only run within activateBlock reach of the door, never toggling at air
// from across the yard. Death/respawn and teleports jump past it and release
// at once instead of sneak-marching the legs back from spawn.
const EXIT_SHUT_BLOCKS = 2.5
// Settle seats when farther than this (2D, meet centre): a walk-in arrival
// ends within ~1.4, a bedroom or the partition row beyond 2.
const SEAT_FAR = 1.5
function exitMeet(bot, ctx, home, order) {
  if (!isInside(bot, home)) {
    let shut = false
    if (order.phase === 'exit' || order.phase === 'close') {
      try {
        const bp = botPos(bot)
        const door = doorPos(home)
        shut = !!bp && Math.hypot(bp.x - (door.x + 0.5), bp.z - (door.z + 0.5)) <= EXIT_SHUT_BLOCKS
      } catch (_) { shut = false }
    }
    if (!shut) {
      finishExit(bot, ctx, order)
      return
    }
  }
  ctx.inShelter = true
  const out = outsidePos(home)
  const meet = meetPos(home)
  if (order.phase === 'hold') order.phase = 'open'
  if (order.phase === 'open') {
    const door = doorBlock(bot, home)
    if (!door || doorOpen(door)) order.phase = 'exit'
    else if ((order.openTicks = (order.openTicks || 0) + 1) > OPEN_TICKS) {
      failMeet(bot, ctx, 'failed:door-stuck') // gohome's 1l9 cap (idkcraft-470s); failMeet arms the wall guard, so the released body's A* routes via door/gap instead of the wall (rw4.17 closes the old revmux 01 minor)
      return
    } else {
      // rw4.18/04: the legs started the exit. Commit only on a send: a
      // cooldown skip (releaseMeet carries the hold's lastToggle) must not
      // mark an untouched exit started, or the night/lane hold is bypassed
      // (verifier P2b). The tick gate finishes a committed exit at any
      // clock; without the flag a re-armed 'open' is indistinguishable
      // from a door the legs never touched.
      if (tryToggle(bot, ctx, order, door)) order.committed = true
      return
    }
  }
  if (order.phase === 'exit') {
    const door = doorPos(home)
    const through = stepThrough(bot, ctx, order, [meet, door, out], (bp) => outPast(home, bp, out), doorLaneDX(bot, home))
    if (order.phase === 'failed') {
      const keepBy = order.by
      // Committed unconditionally (not carried): the re-arm proves the legs
      // drove — even through a gap or a pre-open door that never needed a
      // toggle — so dusk/night finishes instead of freezing behind it.
      ctx.comehome = { ...freshGo(), by: keepBy, exiting: true, phase: 'open', home: order.home, reseek: order.reseek || false, committed: true }
      try { carryOrderStamp(order, ctx.comehome) } catch (_) { /* stamp best-effort */ }
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = ''
      return
    }
    if (through) order.phase = 'close'
    else return
  }
  if (order.phase === 'close') {
    const door = doorBlock(bot, home)
    if (!door || !doorOpen(door)) {
      finishExit(bot, ctx, order) // gap walked or door shut: released
      return
    }
    tryToggle(bot, ctx, order, door)
  }
}

// 'Come home' order (jr2.3): the walk→open→enter→close wire mirrors gohome
// (same door primitives, same staging, same arrival predicates — only the
// meet target is named), then the bot HOLDS the common room until
// countermanded: day steps work the house through the walls, so ending the
// order inside would strand the next step against them (A* opens wooden
// doors since idkcraft-6xno, but the exit legs stay the doorway's owners).
// A move command while inside arms
// the exit via releaseMeet; death/respawn outside silently re-arms the walk.
// Fight preempts like every other explicit order.
function comehome(bot, ctx, target, state) {
  const order = ctx && ctx.comehome
  if (!order) return
  const home = order.home
  if (!home || !home.site) {
    failMeet(bot, ctx, 'failed:no-home')
    return
  }
  if (order.exiting) {
    exitMeet(bot, ctx, home, order)
    return
  }
  if (order.phase === 'hold') {
    if (!isInside(bot, home)) {
      // Died or teleported out with the order standing: walk back home.
      order.phase = 'walk'
      order.stalls = 0
      order.fails = 0
      order.lastPos = null
      order.via = undefined // re-route from the new position
      order.viaDone = false
      ctx.lastGoalKey = ''
      ctx.stepStatus = 'running'
      return
    }
    // Stay's rw4.8 rule, night half: the shelter is only a shelter with a
    // shut door. By day the door belongs to whoever is using it (no
    // re-close into the owner's face); at night the hold secures it, and
    // with no door at all the hold drops the shelter flag so fight pursuit
    // stays legal through the gap (revmux 01 body-3).
    const held = doorBlock(bot, home)
    if (!held) ctx.inShelter = false
    else {
      let nightish = false
      try { nightish = factsTime(bot) !== 'day' } catch (_) { nightish = false }
      if (nightish && doorOpen(held) && !playerAtDoor(bot, home)) tryToggle(bot, ctx, order, held)
    }
    holdStill(bot, ctx)
    return
  }
  const out = outsidePos(home)
  const meet = meetPos(home)
  if (order.phase === 'guided') {
    // Guided far walk (idkcraft-jlda.5): the worker #gotos the door, the
    // head follows it. Fight preempts by dispatch order; arrival hands back
    // to the walk below next tick.
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'comehome', { walk: true }) } catch (_) { /* lease best-effort */ }
    try { ctx.shelterLeg = out } catch (_) { /* lease stash best-effort */ }
    const bp = botPos(bot)
    if (!bp) return
    const res = worker.walkTick(bot, ctx, order, bp, nearOut(out, 1, false))
    if (res === 'walk') return
    if (res === 'done') {
      order.guided = null
      order.phase = 'walk'
      order.stalls = 0
      order.fails = 0
      order.lastPos = null
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = ''
      return
    }
    order.guided = null
    failMeet(bot, ctx, 'failed:cannot-reach-home')
    return
  }
  if (order.phase === 'walk') {
    // Lease refresh pre-issue (the walk plans no-dig — explicit borrow,
    // the walk dispatches) + the shelter anchor for the post-dispatch
    // sprint gate.
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'comehome', { walk: true }) } catch (_) { /* lease best-effort */ }
    try { ctx.shelterLeg = out } catch (_) { /* lease stash best-effort */ }
    // rw4.12 detour mirror: a live mark diverts via a waypoint first; a dead
    // detour leg falls back to direct once.
    if (order.via === undefined) {
      let v = null
      try { v = detour.via(ctx, botPos(bot), out) } catch (_) { v = null }
      order.via = v
      order.viaDone = !v
    }
    const diverting = !order.viaDone && !!order.via
    const aim = diverting ? order.via : out
    const goal = diverting
      ? new goals.GoalNearXZ(aim.x, aim.z, 1)
      : new goals.GoalNear(aim.x, aim.y, aim.z, 1)
    const arrived = walkTo(bot, ctx, order, diverting ? 'comehome-via' : 'comehome-walk', goal, nearOut(aim, 1, diverting))
    if (order.phase === 'failed') {
      if (order.via && !order.viaDone) {
        order.phase = 'walk'
        order.stalls = 0
        order.fails = 0
        order.lastPos = null
        order.viaDone = true
        ctx.stepStatus = 'running'
        ctx.lastGoalKey = ''
        return
      }
      // Guided far walk (idkcraft-jlda.5): the head's own leg failed — the
      // worker takes the walk, the head follows. Only after the direct leg,
      // never first.
      if (worker.walkShouldDelegate(bot, ctx, 'comehome', out)) {
        worker.walkDelegate(bot, ctx, order, out, { kind: 'comehome', label: 'home', key: 'comehome-guided' })
        order.phase = 'guided'
        order.stalls = 0
        order.fails = 0
        order.lastPos = null
        ctx.stepStatus = 'running'
        return
      }
      failMeet(bot, ctx, 'failed:cannot-reach-home')
      return
    }
    if (arrived) {
      if (order.via && !order.viaDone) {
        order.viaDone = true
        order.fails = 0
        ctx.lastGoalKey = ''
      } else order.phase = 'open'
    } else {
      // Same flat-run sprint as the night walk (rw4.10, in movementsFor);
      // no shelterRun stamp: the atl.12 gate only holds fight for work
      // steps, and the meet is an order — fight preempts it like
      // lead/bring/flat.
      return
    }
  }
  if (order.phase === 'open') {
    // No-dig released: the phase moved (the walk borrow is walk-scoped).
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'comehome') } catch (_) { /* lease best-effort */ }
    const door = doorBlock(bot, home)
    if (!door || doorOpen(door)) order.phase = 'enter'
    else if ((order.openTicks = (order.openTicks || 0) + 1) > OPEN_TICKS) {
      failMeet(bot, ctx, 'failed:door-stuck') // gohome's 1l9 cap (idkcraft-xhqv)
      return
    } else {
      tryToggle(bot, ctx, order, door)
      return
    }
  }
  if (order.phase === 'enter') {
    // One-sided like gohome: the whole body past the door plane, so 'close'
    // cannot shut the panel into the bot.
    const door = doorPos(home)
    const through = stepThrough(bot, ctx, order, [out, door, meet],
      (bp) => isInside(bot, home) && inPast(home, bp, meet), doorLaneDX(bot, home))
    if (order.phase === 'failed') {
      failMeet(bot, ctx, 'failed:cannot-reach-home')
      return
    }
    if (through) order.phase = 'close'
    else return
  }
  if (order.phase === 'seat') {
    // Ordered while inside but away from the meet cell (a v2 bedroom or the
    // partition row): walk the room to the common room — never hold a
    // bedroom (revmux 01 core-2). A* around the furniture; the door stays
    // whoever's it is.
    if (!isInside(bot, home)) {
      order.phase = 'walk'
      order.stalls = 0
      order.fails = 0
      order.lastPos = null
      order.via = undefined
      order.viaDone = false
      ctx.lastGoalKey = ''
      ctx.stepStatus = 'running'
      return
    }
    // Lease refresh pre-issue (the seat walk plans no-dig — explicit
    // borrow, the walk dispatches) + the shelter anchor for the
    // post-dispatch sprint gate.
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'comehome', { walk: true }) } catch (_) { /* lease best-effort */ }
    try { ctx.shelterLeg = meet } catch (_) { /* lease stash best-effort */ }
    // Arrival matches the settle radius (revmux jr2.3-02 body-2): a
    // tighter band strands a seat that stops in (1.2, 1.5] — inside the
    // room, failing 'cannot reach the common room'.
    const arrived = walkTo(bot, ctx, order, 'comehome-seat', new goals.GoalNear(meet.x, meet.y, meet.z, 1), (bp) => {
      try {
        const dx = bp.x - (meet.x + 0.5)
        const dz = bp.z - (meet.z + 0.5)
        return Math.hypot(dx, dz) <= SEAT_FAR
      } catch (_) { return false }
    })
    if (order.phase === 'failed') {
      failMeet(bot, ctx, 'failed:cannot-seat')
      return
    }
    if (arrived) arriveMeet(bot, ctx, order)
    return // (seat sprint runs in movementsFor off the stash above)
  }
  if (order.phase === 'close') {
    // A settle (ordered while already inside) holds as-is: the bot is home,
    // and the door belongs to whoever is using it — no toggle at air from
    // across the room, no panel shut in the owner's face. Far from the meet
    // cell it seats first (see above): v1 maxes at 1.41, so only v2
    // bedrooms and the partition row ever seat.
    const door = doorBlock(bot, home)
    if (!door && !order.settle) {
      failMeet(bot, ctx, 'failed:no-door')
      return
    }
    if (order.settle) {
      let far = false
      try {
        const bp = botPos(bot)
        far = !!bp && Math.hypot(bp.x - (meet.x + 0.5), bp.z - (meet.z + 0.5)) > SEAT_FAR
      } catch (_) { far = false }
      if (far) {
        order.phase = 'seat'
        order.stalls = 0
        order.fails = 0
        order.lastPos = null
        ctx.lastGoalKey = ''
        ctx.stepStatus = 'running'
        return
      }
      arriveMeet(bot, ctx, order)
      return
    }
    if (!doorOpen(door)) {
      arriveMeet(bot, ctx, order)
      return
    }
    tryToggle(bot, ctx, order, door)
  }
}

module.exports = { gohome, stay, shelter, offCastleSpot, shelterOpen, SHELTER_PREPILLAR_MS, comehome, releaseMeet, startMeet, isInside, meetPos, outLaneBlocked, exitDoorShut, SHELTER_RUN_FRESH_MS, NIGHT_GRACE_MS, nightGrace, phantomNear, PHANTOM_R, hostileNear, monsterBlocksBed, boxOccupants, threatInSleepRing, nearbyBed, freeBedSpot, craftableBed, tableInReach }
module.exports.clearReturnGate = clearReturnGate
