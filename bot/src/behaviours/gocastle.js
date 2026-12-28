'use strict'

// 'go castle' order behaviour (idkcraft-3qia): walk to the castle entrance
// apron and hold there until countermanded (follow me / go work / stop / come home).
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { entrance, nearSite, coveredRepair, releaseRepairGoal } = require('./castle')
const blueprint = require('../castle')
const body = require('../body')
const worker = require('../worker')
const { stepDone, stepFailed } = require('../step')
const { issueGoal, NATURAL_SOLID } = require('./util')
const { ordinaryStorageWork } = require('./packroom')
const { isCurrent } = require('../fleet-castle')
const { terrain } = require('../temporary-egress')

const MOVE_TOLERANCE = 0.5
const STALL_TICKS = 10
const MAX_REISSUES = 3
// Climb-first depth (idkcraft-vmzq.50): terrain above within this many
// blocks means deep cover — an XZ leg from there dives caves (run8: the
// walk back descended to y11 water and drowned). The leg goals up
// instead (see the walk phase); the surface walk only plans from open
// sky. Unloaded reads surfaced — fail open to the old walk.
// R1: only TERRAIN counts. Canopy (leaves/logs), flora and built
// surfaces pass — the walk leaves from under a tree, it does not
// climb it (leaves used to read as deep cover and the leg towered at
// every tree). Anything passable (empty box) passes with them.
const CLIMB_HEADROOM = 8
const SURFACE_LEG_MS = 120000
const SURFACE_RETRY_MS = 30000
const SURFACE_WALK_KEY = 'gocastle-surface'
const CLIMB_AIR = new Set(['air', 'cave_air', 'water', 'bubble_column'])
const CLIMB_WALKOUT = /(_leaves$|_log$|_stem$|_sapling$|_flower$|_grass$|fern$|_bush$|roots$|vines?$|sugar_cane|cactus|mushroom$|planks$|_door$|_bed$|fence|glass|torch|ladder|_slab$|stairs$|rail$|carpet$|^snow$|web$)/
function openAbove(b) {
  if (!b) return true
  const n = b.name
  if (CLIMB_AIR.has(n)) return true
  if (b.boundingBox === 'empty') return true
  return typeof n === 'string' && CLIMB_WALKOUT.test(n)
}
function climbNeeded(bot, bp) {
  try {
    if (!bot || typeof bot.blockAt !== 'function') return false
    const p = bp || bodyPos(bot)
    if (!p || typeof p.x !== 'number') return false
    const x = Math.floor(p.x)
    const z = Math.floor(p.z)
    for (let y = Math.floor(p.y) + 1; y <= Math.floor(p.y) + CLIMB_HEADROOM; y++) {
      let b = null
      try {
        b = bot.blockAt(new Vec3(x, y, z))
      } catch (_) {
        return false
      }
      if (!openAbove(b)) return true
    }
    return false
  } catch (_) {
    return false
  }
}

function bodyPos(bot) {
  const p = bot && bot.entity && bot.entity.position
  return p && typeof p.x === 'number' ? p : null
}

function coveredFleetReturn(bot, ctx) {
  const st = ctx?.castle
  const repair = st?.adopted && !st.fleetProject && st.phase === 'complete' &&
    !ctx.digInFlight && !ctx.placeInFlight && !ctx.castleCarry && !ctx.castlePickup && !ctx.demolish &&
    !(ctx.castleRepairYieldUntil > Date.now())
  if ((!repair && (!st?.fleetProject || st.phase !== 'prep')) || st.parked || !st.site || !ordinaryStorageWork(ctx) ||
      ctx.inShelter || ctx.retreat || ctx.capacityBank || ctx.toolPrepActive ||
      (ctx.home?.ownerRequestedBuild && !ctx.home.built) || ctx.castleBuildFlight || ctx.castleFetchInFlight ||
      ctx.castleFetchMine || (ctx.step === 'castlefetch' && ctx.stepStatus === 'running' && ctx.castleFetch)) return false
  const p = terrain.feet(bot)
  const surface = ctx.gosite?.surface
  if (repair) {
    if (ctx.step === 'gocastle') return ctx.stepStatus === 'running' && ctx.stepPick?.source === 'fleet-covered-return' &&
      (!surface || surface.project === st)
    return coveredRepair(bot, ctx, st)
  }
  if (ctx.step === 'gocastle' && surface?.project === st &&
      ((ctx.stepStatus === 'running' && surface.deadline) || terrain.same(p, surface.at))) {
    return isCurrent(bot, st)
  }
  if (!p || p.y > st.site.y - CLIMB_HEADROOM) return false
  // A retreat can leave the visit radius while still close to a large site's edge.
  if (!nearSite(bot, st)) {
    const { w, d } = require('../castle').siteDimensions(st.rot | 0, st.blueprintVersion)
    const dx = Math.max(0, st.site.x - p.x, p.x - (st.site.x + w - 1))
    const dz = Math.max(0, st.site.z - p.z, p.z - (st.site.z + d - 1))
    if (Math.hypot(dx, dz) > 40) return false
  }
  // Loaded natural cover below grade is evidence of a tunnel. A low hill,
  // leaves or a built roof is insufficient evidence to leave its work.
  // Tall caves can have more than eight blocks of air below the roof.
  // Stop the extended scan at the first solid or the planned grade.
  for (let dy = 2; dy <= st.site.y - p.y; dy++) {
    const b = terrain.at(bot, terrain.shift(p, 0, dy))
    if (!b) return false
    if (b.boundingBox !== 'block') continue
    if (NATURAL_SOLID.has(b.name)) return isCurrent(bot, st)
    return false
  }
  return false
}

function suspendSurface(bot, ctx) {
  const od = ctx.gosite
  if (od?.surface?.ascent) {
    if (bot.pathfinder?.goal === od.surface.ascent) bot.pathfinder.setGoal(null)
    delete od.surface.ascent
    delete od.climbing
    body.claimBody(bot, ctx, ctx.body?.owner || 'work', { walk: true })
  }
  if (ctx.lastGoalKey === SURFACE_WALK_KEY) terrain.clearWalk(bot, ctx)
}

function surfaceCooling(bot, ctx, now = Date.now()) {
  const surface = ctx.gosite?.surface
  return !!surface && surface.project === ctx.castle && now < surface.retryAt && terrain.same(terrain.feet(bot), surface.at)
}

// A sealed cave has no walking route, however often the same search runs.
// Borrow the ordinary castle climb lease only for a dry landing in the
// active grading area. Never aim at an underground XZ match or a moat.
function landing(bot, st, p) {
  if (!blueprint.inFootprint(st, p) || !terrain.stance(bot, p) ||
      blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${p.x},${p.y - 1},${p.z}`)?.kind === 'dig' ||
      !NATURAL_SOLID.has(terrain.at(bot, terrain.shift(p, 0, -1))?.name)) return false
  for (let dy = 0; dy < CLIMB_HEADROOM; dy++) {
    const cell = terrain.shift(p, 0, dy)
    if (!terrain.air(terrain.at(bot, cell)) || (dy < 2 && terrain.routeOccupied(bot, cell))) return false
  }
  return true
}

function beginAscent(bot, ctx, od, now) {
  const st = ctx.castle, q = od.surface, from = terrain.feet(bot)
  if (process.env.BOT_BODY !== 'baritone' || !st.fleetProject || st.phase !== 'prep' ||
      blueprint.isLighthouse(st.blueprintVersion) || blueprint.scaleOf(st.blueprintVersion) <= 2 || q.surfaceCause !== 'search-exhausted' ||
      !from || !bot.entity.onGround || from.y > st.site.y - CLIMB_HEADROOM || now >= q.deadline) return false
  const above = { ...from, y: st.site.y }
  if (!blueprint.inFootprint(st, above)) return false
  for (let r = 0; r <= 8; r++) {
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
      const p = terrain.shift(above, dx, 0, dz)
      if (!landing(bot, st, p)) continue
      od.climbing = true
      body.claimBody(bot, ctx, ctx.body?.owner || 'work')
      q.ascent = new goals.GoalBlock(p.x, p.y, p.z)
      issueGoal(bot, ctx, q.ascent, 'castle-grade-ascent', false)
      console.log(`fleet castle sealed climb from=${terrain.key(from)} landing=${terrain.key(p)}`)
      return true
    }
  }
  return false
}

function surfaceReturn(bot, ctx, od, walkToSurface) {
  const now = Date.now()
  if (!od.surface?.deadline) od.surface = { project: ctx.castle, walkKey: SURFACE_WALK_KEY, deadline: now + SURFACE_LEG_MS }
  if (!ctx.castle.fleetProject) releaseRepairGoal(ctx)
  const q = od.surface
  let result
  if (q.ascent) {
    const p = terrain.feet(bot)
    if (p && bot.entity.onGround && terrain.same(p, q.ascent) && landing(bot, ctx.castle, p)) result = 'arrived'
    else if (now < q.deadline && bot.pathfinder.goal === q.ascent && landing(bot, ctx.castle, q.ascent)) return
    else { q.surfaceCause = 'climb-stopped'; result = 'blocked' }
  } else {
    result = walkToSurface(bot, ctx, q, now)
    if (result === 'blocked' && beginAscent(bot, ctx, od, now)) return
  }
  if (result === 'walking') return
  suspendSurface(bot, ctx)
  if (result === 'arrived') {
    console.log(`fleet castle surface return reached ${terrain.key(terrain.feet(bot))}`)
    stepDone(ctx)
    ctx.gosite = null
  } else {
    const s = od.surface.surfaceStats
    const counts = s ? ` visited=${s.visited} queued=${s.queued} atCap=${s.atCap} rise=${s.rise} skyOnly=${s.skyOnly}` +
      ` noStance=${s.noStance} clearance=${s.clearance} changed=${s.changed} occupied=${s.occupied}` : ''
    console.log(`fleet castle surface return failed: no verified walkable outlet cause=${od.surface.surfaceCause}${counts}`)
    od.surface = { project: ctx.castle, at: terrain.feet(bot), retryAt: now + SURFACE_RETRY_MS }
    // A sealed pocket is a route failure, not a strike against each fence.
    if (!ctx.castle.fleetProject) releaseRepairGoal(ctx, od.surface.retryAt)
    stepFailed(ctx, 'castle-surface-route')
  }
}

function atEntrance(bp, ent) {
  return Math.hypot(bp.x - (ent.x + 0.5), bp.z - (ent.z + 0.5)) <= 1.5 && Math.abs(bp.y - ent.y) <= 1.5
}

function holdStill(bot, ctx) {
  if (ctx.lastGoalKey !== 'stay') {
    try {
      if (bot.pathfinder && bot.pathfinder.isMoving()) bot.pathfinder.stop()
      else if (bot.pathfinder && bot.pathfinder.goal) bot.pathfinder.setGoal(null)
      if (typeof bot.clearControlStates === 'function') bot.clearControlStates()
    } catch (_) { /* body best-effort */ }
    ctx.lastGoalKey = 'stay'
  }
}

function setGoal(bot, ctx, key, goal) {
  if (ctx.lastGoalKey === key) return
  try {
    issueGoal(bot, ctx, goal, key, false)
    ctx.lastPathNodes = null
  } catch (_) { /* retry next tick */ }
}

function gocastle(bot, ctx, target, state, walkToSurface) {
  const order = ctx && ctx.gocastle
  // Work-step mode (idkcraft-vmzq.50): the goal arbiter's return-to-site
  // leg reuses this walk with step-local state — no owner order is armed
  // (an order would preempt work and switch the goal kind). The order
  // path below is untouched; step mode ends done/failed, never holds.
  const stepMode = !order && !!ctx && ctx.step === 'gocastle' && ctx.stepStatus === 'running'
  const od = order || (stepMode ? (ctx.gosite || (ctx.gosite = { phase: 'walk', stalls: 0, fails: 0, lastPos: null, said: false })) : null)
  if (!od) return
  const st = (order && (order.castle || (ctx && ctx.castle))) || (stepMode ? ctx.castle : null)
  if (!st || !st.site) {
    if (order) ctx.gocastle = null
    else {
      stepFailed(ctx, 'gocastle-no-site')
      ctx.gosite = null
    }
    return
  }
  let ent
  try { ent = entrance(st) } catch (_) { ent = null }
  if (!ent) {
    if (order) ctx.gocastle = null
    else {
      stepFailed(ctx, 'gocastle-no-site')
      ctx.gosite = null
    }
    return
  }
  const bp = bodyPos(bot)
  if (!bp) return

  if (stepMode && require('./castle').supplyTower(bot, ctx, Date.now())) return
  if (stepMode && ctx.stepPick?.source === 'fleet-covered-return') {
    if (!coveredFleetReturn(bot, ctx)) {
      suspendSurface(bot, ctx)
      stepFailed(ctx, 'castle-surface-preempted')
      ctx.gosite = null
      return
    }
    return surfaceReturn(bot, ctx, od, walkToSurface)
  }

  if (od.phase === 'hold') {
    if (!atEntrance(bp, ent)) {
      // Died or teleported away with the order standing: walk back to the entrance.
      od.phase = 'walk'
      od.stalls = 0
      od.fails = 0
      od.lastPos = null
      ctx.lastGoalKey = ''
      ctx.stepStatus = 'running'
      return
    }
    holdStill(bot, ctx)
    return
  }

  if (od.phase === 'guided') {
    // Guided far walk (idkcraft-jlda.5): the worker #gotos the entrance,
    // the head follows it. Fight preempts by dispatch order; arrival hands
    // back to the walk below next tick. Before the climb calc: a guided
    // head follows, it never climbs. A re-picked step leg restarts the
    // walk instead of failing stale at once (orders never re-pick).
    if (stepMode && worker.walkStale(od, ctx)) {
      worker.walkCancel(od)
      od.guided = null
      od.phase = 'walk'
      od.stalls = 0
      od.fails = 0
      od.lastPos = null
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = ''
      return
    }
    try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'gocastle', { walk: true }) } catch (_) { /* lease best-effort */ }
    try { ctx.shelterLeg = ent } catch (_) { /* lease stash best-effort */ }
    const res = worker.walkTick(bot, ctx, od, bp, (p) => atEntrance(p, ent))
    if (res === 'walk') return
    if (res === 'done') {
      od.guided = null
      od.phase = 'walk'
      od.stalls = 0
      od.fails = 0
      od.lastPos = null
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = ''
      return
    }
    // Failed: the XZ walk's own failure path, byte-identical.
    od.guided = null
    od.phase = 'failed'
    stepFailed(ctx, 'cannot-reach-castle')
    if (order) {
      ctx.gocastle = null
      holdStill(bot, ctx)
      try { bot.chat(require('../castle').say(bot._tickerCtx?.castle?.blueprintVersion, 'castle route blocked')) } catch (_) { /* chat best-effort */ }
    } else {
      ctx.gosite = null
      holdStill(bot, ctx)
    }
    return
  }

  // Walk phase. Step mode picks climb-vs-walk BEFORE the claim (R1):
  // the climb leg digs (sealed rock has no walkable up) while the XZ
  // leg stays no-dig (the cave-diving fix) — the claim carries the
  // mode so the first plan already computes with the right movements.
  let stepClimb = false
  if (stepMode) {
    const feetY = Math.floor(bp.y)
    // Depth floor (R1+R2): the leg-high watermark minus headroom — an
    // 8-descent from where the walk has been goals up instead of
    // following A* down (the bead's y>=surface-8, self-calibrating:
    // no site assumptions). R2: the watermark DECAYS 2/tick while
    // walking open, so ordinary downhill (walk/jump pace) follows the
    // floor down and never trips — only falling-or-faster outruns it
    // into a dive trigger. The check runs pre-decay (a completed
    // 8-fall still triggers); climbs track up only (stable exit).
    // Near the entrance the floor lifts (arrival digs/walks as needed).
    let seeded = false
    if (typeof od.highY !== 'number') {
      // Blind starts assume site level: a deep start climbs toward the
      // surface, not toward start-8 (R2 reverse gap). Open starts seed
      // from feet (a mountain site never contours).
      const siteY = st && st.site && typeof st.site.y === 'number' ? st.site.y : feetY
      od.highY = climbNeeded(bot, bp) ? Math.max(feetY, siteY) : feetY
      od.climbFromY = null
      seeded = true
    }
    const floorY = od.highY - CLIMB_HEADROOM
    const cover = climbNeeded(bot, bp)
    // R3: swimming skips the depth trigger — a lake drop lands deep by
    // design (infiniteLiquidDropdown), and an up-goal above water is
    // untowerable from water (no path → fail). The XZ leg swims out
    // (breath owns drowning); cover still climbs (cave water is not a lake).
    let awash = false
    try {
      const feet = bot.blockAt(new Vec3(Math.floor(bp.x), feetY, Math.floor(bp.z)))
      awash = !!feet && (feet.name === 'water' || feet.name === 'bubble_column')
    } catch (_) { awash = false }
    const below = feetY < floorY && Math.hypot(bp.x - ent.x, bp.z - ent.z) > 32 && !awash
    if (!od.climbing && !seeded) {
      od.highY = Math.max(feetY, od.highY - 2)
    } else if (od.climbing && feetY > od.highY) {
      od.highY = feetY
    }
    if (!od.climbing && (cover || below)) {
      // Entering the climb: a same-spot re-entry flaps (a cave mouth
      // — or a lake drop — the XZ leg keeps re-planning) — three
      // strikes ends the leg; far-apart episodes reset. R3 counts
      // depth entries too: a drop-climb-drop cycle re-enters at the
      // same spot (the +2 band stops hovering, not cycling).
      const at = od.climbAt
      if (at && Math.hypot(bp.x - at.x, bp.z - at.z) < 16) od.flaps = (od.flaps || 0) + 1
      else {
        od.flaps = 0
        od.climbAt = { x: bp.x, z: bp.z }
      }
      od.climbing = true
      od.climbFromY = feetY
      od.climbHighY = feetY
    } else if (od.climbing && !cover && (feetY >= floorY + 2 || (od.climbFromY != null && feetY >= od.climbFromY + 12))) {
      // Recovered: open sky past the floor, or 12 up past a low local
      // surface. R3: re-anchor the watermark to the exit — without it
      // a site-seeded floor re-trips on the next tick and the leg
      // towers in open sky toward site-8 (the cap exit never sticks).
      od.climbing = false
      od.highY = feetY
    }
    stepClimb = !!od.climbing
  }
  try { body.claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'gocastle', stepClimb ? {} : { walk: true }) } catch (_) { /* lease best-effort */ }
  try { ctx.shelterLeg = ent } catch (_) { /* lease stash best-effort */ }

  if (atEntrance(bp, ent)) {
    if (order) {
      od.phase = 'hold'
      stepDone(ctx)
      holdStill(bot, ctx)
      if (!od.said) {
        od.said = true
        try { bot.chat(require('../castle').say(bot._tickerCtx?.castle?.blueprintVersion, 'at the castle')) } catch (_) { /* chat best-effort */ }
      }
    } else {
      // Step mode: arrival ends the leg — decide() re-picks the castle
      // work (the step-change chat announces it, no arrival line here).
      stepDone(ctx)
      ctx.gosite = null
      holdStill(bot, ctx)
    }
    return
  }

  // Climb-first (vmzq.50, step mode only): from deep cover — or below
  // the leg's depth floor — goal up, never an XZ leg. A walkable exit
  // climbs and sealed rock digs (the claim above digs for this leg);
  // what neither opens noPaths and stuck→recover digs up. The order
  // walk keeps its shape.
  if (stepClimb) {
    if ((od.flaps || 0) >= 3) {
      // Cave-mouth flap cap (R1): the XZ leg keeps re-planning the
      // tunnel this climb exits. Fail it — the menu falls back instead
      // of oscillating (the castle far leg, then the watchdog).
      od.phase = 'failed'
      stepFailed(ctx, 'cannot-reach-castle')
      ctx.gosite = null
      holdStill(bot, ctx)
      return
    }
    const tx = Math.floor(bp.x)
    const ty = Math.floor(bp.y) + CLIMB_HEADROOM
    const tz = Math.floor(bp.z)
    setGoal(bot, ctx, `gocastle-up:${tx},${ty},${tz}`, new goals.GoalNear(bp.x, ty, bp.z, 2))
    ctx.stepStatus = 'running'
    // 3D progress resets: a dig-up climbs without closing XZ in, and
    // must not burn the give-up budget the order legs share. R2: moves
    // refund fails too — hand-digging is slow (a pickless block
    // outlasts a stall window), and only consecutive still windows
    // fail. R3: fails refund on NEW HEIGHT only (ratchet) — jumping,
    // bobbing or sideways shuffling never gains, so it still fails.
    const last = od.lastPos
    if (!last || Math.abs(bp.x - last.x) + Math.abs(bp.y - last.y) + Math.abs(bp.z - last.z) > MOVE_TOLERANCE) {
      od.stalls = 0
      if (typeof od.climbHighY !== 'number') od.climbHighY = od.climbFromY != null ? od.climbFromY : bp.y
      if (bp.y > od.climbHighY) {
        od.climbHighY = bp.y
        od.fails = 0
      }
      od.lastPos = { x: bp.x, y: bp.y, z: bp.z }
      return
    }
    if (++od.stalls < STALL_TICKS) return
    od.stalls = 0
    od.fails = (od.fails || 0) + 1
    let idle = true
    try { idle = !bot.pathfinder.isMoving() } catch (_) { /* retry */ }
    if (idle) ctx.lastGoalKey = ''
    if (od.fails >= MAX_REISSUES) {
      od.phase = 'failed'
      stepFailed(ctx, 'cannot-reach-castle')
      ctx.gosite = null
      holdStill(bot, ctx)
    }
    return
  }

  let loaded = false
  try {
    loaded = !!(bot.blockAt && bot.blockAt(new Vec3(ent.x, ent.y, ent.z)))
  } catch (_) { loaded = false }

  const goal = loaded
    ? new goals.GoalNear(ent.x, ent.y, ent.z, 1)
    : new goals.GoalNearXZ(ent.x, ent.z, 1)

  const last = od.lastPos
  if (!last || Math.hypot(bp.x - last.x, bp.z - last.z) > MOVE_TOLERANCE) {
    od.stalls = 0
    od.lastPos = { x: bp.x, y: bp.y, z: bp.z }
  } else if (++od.stalls >= STALL_TICKS) {
    od.stalls = 0
    od.fails = (od.fails || 0) + 1
    let idle = true
    try { idle = !bot.pathfinder.isMoving() } catch (_) { /* retry */ }
    if (idle) ctx.lastGoalKey = ''
    if (od.fails >= MAX_REISSUES) {
      // Guided far walk (idkcraft-jlda.5): the head's own XZ leg failed —
      // the worker takes the walk, the head follows. Only the XZ walk
      // delegates (the climb above never does); unloaded goals go XZ-only.
      if (worker.walkShouldDelegate(bot, ctx, 'gocastle', ent)) {
        worker.walkDelegate(bot, ctx, od, ent, { kind: 'gocastle', label: 'to the castle', key: 'gocastle-guided', xzOnly: !loaded })
        od.phase = 'guided'
        od.stalls = 0
        od.fails = 0
        od.lastPos = null
        ctx.stepStatus = 'running'
        return
      }
      od.phase = 'failed'
      stepFailed(ctx, 'cannot-reach-castle')
      if (order) {
        ctx.gocastle = null
        holdStill(bot, ctx)
        try { bot.chat(require('../castle').say(bot._tickerCtx?.castle?.blueprintVersion, 'castle route blocked')) } catch (_) { /* chat best-effort */ }
      } else {
        ctx.gosite = null
        holdStill(bot, ctx)
      }
      return
    }
  }

  setGoal(bot, ctx, loaded ? 'gocastle-walk' : 'gocastle-far', goal)
}

module.exports = gocastle
module.exports.climbNeeded = climbNeeded
module.exports.CLIMB_HEADROOM = CLIMB_HEADROOM
module.exports.coveredFleetReturn = coveredFleetReturn
module.exports.suspendSurface = suspendSurface
module.exports.surfaceCooling = surfaceCooling
