'use strict'

// Danger memory (idkcraft-mnx): gave-up/call_player spots that explore and
// gather must not lead back into, and gohome/forage route around (rw4.12). Separate from the resource finds store:
// these are avoidances, never targets. Distance is xz-only (pits are
// vertical; the bot's level never matches the mark exactly). Bounded + TTL,
// never throws.

const MAX_SPOTS = 64
const TTL_MS = 2 * 60 * 60 * 1000 // a filled pit goes stale within a session
const AVOID_RADIUS = 6 // pit + body + approach margin
const WATER_RADIUS = 32 // a water death bans the swim around it, not one cell
const LOW_AIR = 10 // half a tank, as in breathReflex
const FALL_RADIUS = 3 // neuc.65.6: a fall death costs the drop cell, not the house beside it
const MAX_RADIUS = 64 // widest mark: an ocean monument
const MOB_RADIUS = 16 // prod 2026-11-15 bot3: 3 mob deaths within 35 blocks of one cave on a chest route

function store(ctx) {
  if (!ctx) return null
  if (!ctx.danger) ctx.danger = { spots: [] }
  if (!Array.isArray(ctx.danger.spots)) ctx.danger.spots = []
  return ctx.danger
}

// Sanitized mark radius: finite clamps into [1, MAX_RADIUS], anything else
// reads as the default (never stored — default marks keep the old shape).
function radOf(r) {
  if (typeof r !== 'number' || !Number.isFinite(r)) return AVOID_RADIUS
  return Math.min(Math.max(r, 1), MAX_RADIUS)
}

// Effective radius of one stored spot: its own wide mark, else the default.
function spotRadius(s) {
  const r = s && typeof s.r === 'number' && Number.isFinite(s.r) ? s.r : AVOID_RADIUS
  return r > 0 ? r : AVOID_RADIUS
}

// Mark {x, y, z} dangerous now. A re-mark refreshes. radius is optional
// (9kd: water deaths ban a wide disc); default marks keep the old shape.
// Returns spot count.
function mark(ctx, p, now, radius) {
  const mem = store(ctx)
  if (!mem || !p || typeof p.x !== 'number' || typeof p.z !== 'number') return 0
  const t = typeof now === 'number' ? now : Date.now()
  prune(ctx, t)
  const y = typeof p.y === 'number' ? p.y : 0
  const i = mem.spots.findIndex((s) => Math.hypot(s.x - p.x, s.z - p.z) < 1 && Math.abs(s.y - y) < 2)
  const wasFall = i >= 0 && mem.spots[i].fall === true
  if (i >= 0) mem.spots.splice(i, 1)
  const spot = { x: p.x, y, z: p.z, at: t }
  const r = radOf(radius)
  if (r !== AVOID_RADIUS) spot.r = r
  if (wasFall) spot.fall = true // neuc.65.6: a later pit mark on the drop keeps its path cost
  mem.spots.push(spot)
  while (mem.spots.length > MAX_SPOTS) mem.spots.shift()
  return mem.spots.length
}

// True when (x, z) lies within radius of a live mark. Uniform: every mark
// reads at the one radius (default AVOID_RADIUS), so pit-identity gates
// (recover's stuck chats) and gather/flat/deep bans never widen under a
// water disc (revmux 01). Per-mark width is covers(), the ring search only.
function near(ctx, p, radius, now) {
  const mem = ctx && ctx.danger
  if (!mem || !Array.isArray(mem.spots) || mem.spots.length === 0) return false
  if (!p || typeof p.x !== 'number' || typeof p.z !== 'number') return false
  const r = typeof radius === 'number' ? radius : AVOID_RADIUS
  const t = typeof now === 'number' ? now : Date.now()
  for (const s of mem.spots) {
    if (t - s.at > TTL_MS) continue
    if (Math.hypot(s.x - p.x, s.z - p.z) <= r) return true
  }
  return false
}

// True when (x, z) lies within some live mark's OWN disc (9kd: the explore
// ring ban — a water-death disc bans picks 32 out, pit marks still 6).
function covers(ctx, p, now) {
  const mem = ctx && ctx.danger
  if (!mem || !Array.isArray(mem.spots) || mem.spots.length === 0) return false
  if (!p || typeof p.x !== 'number' || typeof p.z !== 'number') return false
  const t = typeof now === 'number' ? now : Date.now()
  for (const s of mem.spots) {
    if (t - s.at > TTL_MS) continue
    if (Math.hypot(s.x - p.x, s.z - p.z) <= spotRadius(s)) return true
  }
  return false
}

// Live marks as fresh {x, y, z} points for planning (rw4.12 detour).
// Copies: callers cannot corrupt the memory. Wide marks ride .r (default
// marks keep the old shape). Never throws.
function spots(ctx, now) {
  try {
    const mem = ctx && ctx.danger
    if (!mem || !Array.isArray(mem.spots)) return []
    const t = typeof now === 'number' ? now : Date.now()
    const out = []
    for (const s of mem.spots) {
      if (!s || typeof s.x !== 'number' || typeof s.z !== 'number') continue
      if (t - s.at > TTL_MS) continue
      const c = { x: s.x, y: typeof s.y === 'number' ? s.y : 0, z: s.z }
      const r = spotRadius(s)
      if (r !== AVOID_RADIUS) c.r = r
      out.push(c)
    }
    return out
  } catch (_) { return [] }
}

// Blocks that mean "the body is in water" (revmux 01): monuments sit in
// deep ocean, where the death cell is often kelp/seagrass/bubble, not
// plain water — exact-'water' would miss those guardian kills.
const WATER_BLOCKS = new Set(['water', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass', 'bubble_column'])

function blockName(bot, p) {
  try {
    const b = bot && bot.blockAt && p ? bot.blockAt(p) : null
    return b && typeof b.name === 'string' ? b.name : null
  } catch (_) { return null }
}

// Death in water (9kd): guardians are not in the hostile snapshot, so a
// monument kill reads as nearest=none and nothing was ever marked — the
// sheep search walked the same cell again 3 hours later. Any water death
// marks the wide disc: even a zombie-chased drowning means dangerous
// water, and the TTL bounds the ban. Feet first, then the head cell (a
// bobbing body straddles the surface). True when marked, never throws.
function markWaterDeath(bot, ctx, now) {
  try {
    const pos = bot && bot.entity && bot.entity.position
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number' || !ctx) return false
    if (WATER_BLOCKS.has(blockName(bot, pos))) {
      mark(ctx, pos, now, WATER_RADIUS)
      return true
    }
    let head = null
    try {
      head = typeof pos.offset === 'function' ? pos.offset(0, 1, 0) : { x: pos.x, y: pos.y + 1, z: pos.z }
    } catch (_) { head = null }
    if (WATER_BLOCKS.has(blockName(bot, head))) {
      mark(ctx, pos, now, WATER_RADIUS)
      return true
    }
    // Bridge only. Match hurt.classify's eye height on fractional Y.
    // When the block cache misses, require wet + low air in the same poll.
    // The death label alone can also mean a Drowned attacker on dry land.
    if (bot.waterSampleCurrent !== undefined) {
      const wet = bot.waterSampleCurrent && bot.entity.isInWater === true && bot.oxygenLevel <= LOW_AIR
      if (wet || WATER_BLOCKS.has(blockName(bot, pos.offset(0, 1.6, 0)))) {
        return mark(ctx, pos, now, WATER_RADIUS) > 0
      }
    }
    return false
  } catch (_) { return false }
}

// Fall death (idkcraft-neuc.65.6): prod v2 fell ten times in one morning
// into one doorstep crater beside its house — nothing remembered the cell,
// so every life walked the same drop. The bot never sees the cause, so a
// dry death with no hostile (live or the last tick's snapshot, the caller's
// count) reads as a fall. ponytail: lava/suffocation deaths read the same
// and mark the same small disc, which is right for them too; read the
// server death message if a non-fall cause ever needs its own reaction.
// The mark carries fall: true so addPathCost steers A* (v1) and the
// Baritone AvoidGoal (v2) round it. True when marked, never throws.
function markFallDeath(bot, ctx, hostiles, now) {
  try {
    if (!ctx || (typeof hostiles === 'number' && hostiles > 0)) return false
    const pos = bot && bot.entity && bot.entity.position
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return false
    if (!mark(ctx, pos, now, FALL_RADIUS)) return false
    ctx.danger.spots[ctx.danger.spots.length - 1].fall = true
    return true
  } catch (_) { return false }
}

// Mob death (prod 2026-11-15 bot3: zombie/creeper deaths at -189 61 162,
// -182 49 197, -185 56 177 in 80 min, each on the same far-chest route —
// nothing was marked, so every life re-walked the cave). A hostile death
// marks a MOB_RADIUS disc: wide enough (>= MOB_RADIUS) to ride the path
// cost, so v1 A* and the v2 Baritone heuristic route around it, and the
// explore ring (covers) skips it until the TTL. True when marked.
function markMobDeath(bot, ctx, hostiles, now) {
  try {
    if (!ctx || !(typeof hostiles === 'number' && hostiles > 0)) return false
    const pos = bot && bot.entity && bot.entity.position
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return false
    return mark(ctx, pos, now, MOB_RADIUS) > 0
  } catch (_) { return false }
}

// Death loop (prod bot3 2026-11-17: six deaths in 4 min at one castle
// floor cell, cause unknown). The fall disc (r 3) never stopped it: its path
// cost shrinks to nothing when the goal itself sits in the disc, and the
// castle step kept handing out that cell. LOOP_DEATHS deaths within
// LOOP_RADIUS in LOOP_WINDOW_MS, whatever the cause, mark a loop area:
// a path-cost disc (wideSpots), and setGoal refuses goals inside it until
// LOOP_MS, so any step's walk there fails and the step backs the cell off.
const LOOP_DEATHS = 2
const LOOP_RADIUS = 8
const LOOP_WINDOW_MS = 10 * 60 * 1000
const LOOP_MS = 20 * 60 * 1000

const CLUSTER_HOSTILES = 4
const CLUSTER_MS = 3 * 60 * 1000
const CLUSTER_SIGHT_MS = 10_000
const clusters = new WeakMap()
const safetyGoals = new WeakSet()

// Owner navigation can take a different route deliberately. Self-bring
// orders belong to the same guard as the work step that opened them.
function autonomousWork(ctx) {
  return ctx && !ctx.paused && (ctx.work || ctx.bring?.self) && !ctx.comehome && !ctx.gocastle && !ctx.lead &&
    !(ctx.bring && !ctx.bring.self) && !(ctx.flat && !ctx.flat.parked) && !ctx.deforest
}

function clusterAt(ctx, p, now = Date.now()) {
  if (!p) return null
  const state = clusters.get(ctx)
  return state?.areas.find((s) => s.dimension === state.bot.game?.dimension &&
    s.until > now && Math.hypot(s.x - p.x, s.z - p.z) <= MOB_RADIUS) || null
}

function clusterHoldsWork(bot, ctx) {
  return autonomousWork(ctx) && !!clusterAt(ctx, feetOf(bot))
}

function noteCluster(bot, ctx, hostiles, now, death = false) {
  const p = feetOf(bot)
  if (!ctx || !p) return null
  let state = clusters.get(ctx)
  const dimension = bot.game?.dimension
  if (hostiles >= CLUSTER_HOSTILES) {
    if (!state) clusters.set(ctx, state = { bot, areas: [] })
    state.sighting = { x: p.x, y: p.y, z: p.z, at: now, dimension }
  } else {
    // At death the server may have removed some or all of the mob entities.
    const seen = state?.sighting
    if (!death || !seen || seen.dimension !== dimension || now - seen.at > CLUSTER_SIGHT_MS ||
        Math.hypot(p.x - seen.x, p.y - seen.y, p.z - seen.z) > LOOP_RADIUS) return null
  }
  if (death) state.sighting = null
  else if (ctx.paused || !(bot.health > 0 && bot.health < 6)) return null
  const active = clusterAt(ctx, p, now)
  if (active && !death) return null
  // A stationary worker can see the same mobs through a wall forever.
  // Give it one escape window, then let it seek food or shelter until
  // it takes another hit or leaves the area.
  if (!death && state.areas.some(a => a.lowHpAt != null && a.dimension === dimension &&
      !(ctx.lastHurtAt > a.lowHpAt) && Math.hypot(a.x - p.x, a.z - p.z) <= MOB_RADIUS)) return null
  state.areas = state.areas.filter((s) => s.until > now && (s.dimension !== dimension || Math.hypot(s.x - p.x, s.z - p.z) >= 1)).slice(-3)
  const area = { x: p.x, z: p.z, dimension, until: now + (death ? CLUSTER_MS : 15_000) }
  if (!death) area.lowHpAt = now
  state.areas.push(area)
  guardGoals(bot, ctx)
  if (!state.guardsNative) {
    guardNativeWork(bot, ctx)
    state.guardsNative = true
  }
  if (autonomousWork(ctx) && (death || !safetyGoal(bot))) {
    if (bot.pathfinder?.goal) bot.pathfinder.setGoal(null)
    bot.clearControlStates?.()
    stopNativeWork(bot)
    ctx.lastGoalKey = ''
  }
  return area
}

function stopNativeWork(bot) {
  bot.cancelMine?.()
  if (bot._build && !bot._build.preempted) bot.stopBuild?.()?.catch(() => {})
}

// Native Baritone jobs bypass setGoal. The ticker cancels a mine on entry
// with mine-stopped so callers do not mark the resource as exhausted.
// Builders receive all of their target cells up front.
function guardNativeWork(bot, ctx) {
  if (typeof bot.mine === 'function') {
    const mine = bot.mine.bind(bot)
    bot.mine = (names, count, opts) => {
      if (autonomousWork(ctx) && clusterAt(ctx, feetOf(bot))) return Promise.reject(new Error('mine-stopped'))
      return mine(names, count, opts)
    }
  }
  if (typeof bot.buildCells === 'function') {
    const build = bot.buildCells.bind(bot)
    bot.buildCells = (name, origin, cells, opts) => {
      if (autonomousWork(ctx)) {
        const now = Date.now()
        const danger = origin && Array.isArray(cells) && cells.some((cell) => cell &&
          clusterAt(ctx, { x: origin.x + cell.dx, z: origin.z + cell.dz }, now))
        if (danger || clusterAt(ctx, feetOf(bot), now)) return Promise.reject(new Error('build-preempted'))
      }
      return build(name, origin, cells, opts)
    }
  }
}

function safetyGoal(bot) { return safetyGoals.has(bot.pathfinder?.goal) }

function safetyWalk(bot, ctx, fn) {
  const state = clusters.get(ctx)
  if (state?.safety) return fn()
  const before = bot.pathfinder?.goal
  if (state) state.safety = true
  try { return fn() } finally {
    if (state) state.safety = false
    const goal = bot.pathfinder?.goal
    if (goal && typeof goal === 'object' && goal !== before) safetyGoals.add(goal)
  }
}

function clusterGoal(ctx, goal, now) {
  if (!goal || goal.constructor?.name === 'GoalInvert') return null
  const target = goal.entity?.position || goal.pos || goal
  const direct = clusterAt(ctx, target, now)
  if (direct) return direct
  if (goal.goal) return clusterGoal(ctx, goal.goal, now)
  if (Array.isArray(goal.goals)) {
    for (const member of goal.goals) {
      const blocked = clusterGoal(ctx, member, now)
      if (blocked) return blocked
    }
  }
  return null
}

function clusterTick(bot, ctx, now) {
  const state = clusters.get(ctx)
  if (!state) return null
  const pf = bot.pathfinder
  if (state.retry && (state.retry.until <= now || state.retry.dimension !== bot.game?.dimension)) {
    if (!pf?.goal && autonomousWork(ctx)) ctx.lastGoalKey = ''
    state.retry = null
  }
  if (!autonomousWork(ctx)) return null
  const here = clusterAt(ctx, feetOf(bot), now)
  const goal = pf?.goal
  const stopped = goal && !safetyGoal(bot) && clusterGoal(ctx, goal, now)
  if (stopped) {
    state.retry = stopped
    pf.setGoal(null)
    ctx.lastGoalKey = ''
  }
  if (here) stopNativeWork(bot)
  return here
}

function noteDeath(bot, ctx, now) {
  try {
    const pos = bot && bot.entity && bot.entity.position
    if (!ctx || !pos || typeof pos.x !== 'number' || typeof pos.z !== 'number') return null
    const t = typeof now === 'number' ? now : Date.now()
    const log = (ctx.deathLog || []).filter((d) => t - d.at <= LOOP_WINDOW_MS)
    log.push({ x: pos.x, y: pos.y, z: pos.z, at: t })
    ctx.deathLog = log.slice(-8)
    noteZoneDeath(ctx, pos, t)
    const near = log.filter((d) => Math.hypot(d.x - pos.x, d.z - pos.z) <= LOOP_RADIUS)
    if (near.length < LOOP_DEATHS) return null
    mark(ctx, pos, t, LOOP_RADIUS)
    const spot = ctx.danger.spots[ctx.danger.spots.length - 1]
    spot.loop = true
    spot.until = t + LOOP_MS
    guardGoals(bot, ctx)
    return { x: Math.floor(pos.x), z: Math.floor(pos.z), deaths: near.length, until: spot.until }
  } catch (_) { return null }
}

// Death zone (prod 2026-11-20 v2: 7 day deaths in 50 min within 40 blocks
// of one farm; the 10-min loop window caught one pair, and every site pick,
// fun project and gather leg went straight back). ZONE_DEATHS deaths within
// ZONE_RADIUS in ZONE_KEEP_MS make a zone that self-chosen work sites skip
// (structure-site pickSite, gather, explore) for ZONE_BASE_MS after the last
// death, doubling per extra death (like failHolds), capped at ZONE_KEEP_MS.
// shortcut: in memory only, a restart forgets the zone; persist if prod shows it.
const ZONE_RADIUS = 40
const ZONE_DEATHS = 3
const ZONE_KEEP_MS = 6 * 60 * 60 * 1000
const ZONE_BASE_MS = 20 * 60 * 1000

function noteZoneDeath(ctx, pos, t) {
  const mem = store(ctx)
  const ds = (Array.isArray(mem.deaths) ? mem.deaths : []).filter((d) => t - d.at <= ZONE_KEEP_MS)
  ds.push({ x: pos.x, z: pos.z, at: t })
  mem.deaths = ds.slice(-32)
}

// The live death zone holding (x, z): { deaths, until } or null.
function deathZone(ctx, p, now) {
  const ds = ctx && ctx.danger && ctx.danger.deaths
  if (!Array.isArray(ds) || !p || typeof p.x !== 'number' || typeof p.z !== 'number') return null
  const t = typeof now === 'number' ? now : Date.now()
  const near = ds.filter((d) => t - d.at <= ZONE_KEEP_MS && Math.hypot(d.x - p.x, d.z - p.z) <= ZONE_RADIUS)
  if (near.length < ZONE_DEATHS) return null
  const last = Math.max(...near.map((d) => d.at))
  const until = last + Math.min(ZONE_BASE_MS * 2 ** (near.length - ZONE_DEATHS), ZONE_KEEP_MS)
  return until > t ? { deaths: near.length, until } : null
}

// The live loop area holding (x, z), or null.
function loopAt(ctx, p, now) {
  const mem = ctx && ctx.danger
  if (!mem || !Array.isArray(mem.spots) || !p || typeof p.x !== 'number' || typeof p.z !== 'number') return null
  const t = typeof now === 'number' ? now : Date.now()
  for (const s of mem.spots) {
    if (s && s.loop && s.until > t && Math.hypot(s.x - p.x, s.z - p.z) <= spotRadius(s)) return s
  }
  return null
}

// Wrap pathfinder.setGoal once: a goal inside a live loop area becomes no
// goal (the walk out of one, feet inside, still plans). 100 setGoal callers
// across the steps; this is the one place they all pass.
function guardGoals(bot, ctx) {
  const pf = bot && bot.pathfinder
  if (!pf || typeof pf.setGoal !== 'function' || pf._loopGuard) return
  pf._loopGuard = true
  const orig = pf.setGoal.bind(pf)
  let said = 0
  pf.setGoal = (goal, ...rest) => {
    const state = clusters.get(ctx)
    if (goal && state && !state.safety && autonomousWork(ctx)) {
      const held = clusterGoal(ctx, goal)
      if (held) {
        // Keep usable members of a search's alternatives available.
        if (goal.constructor?.name === 'GoalCompositeAny') {
          const safe = goal.goals.filter((member) => !clusterGoal(ctx, member))
          if (safe.length) return orig(new goal.constructor(safe), ...rest)
        }
        state.retry = held
        return pf.goal ? orig(null) : undefined
      }
    }
    const g = goal && typeof goal.x === 'number' && typeof goal.z === 'number' ? goal : null
    const s = g && loopAt(ctx, g)
    if (s && !loopAt(ctx, feetOf(bot))) {
      if (Date.now() - said > 10000) {
        said = Date.now()
        console.log(`death loop: goal ${g.x} ${g.z} refused, area ${Math.floor(s.x)} ${Math.floor(s.z)} until ${new Date(s.until).toISOString()}`)
      }
      return orig(null)
    }
    return orig(goal, ...rest)
  }
}

function prune(ctx, now) {
  const mem = ctx && ctx.danger
  if (!mem || !Array.isArray(mem.spots)) return 0
  const t = typeof now === 'number' ? now : Date.now()
  const before = mem.spots.length
  mem.spots = mem.spots.filter((s) => t - s.at <= TTL_MS)
  return before - mem.spots.length
}

function count(ctx) {
  const mem = ctx && ctx.danger
  return mem && Array.isArray(mem.spots) ? mem.spots.length : 0
}

function clear(ctx) {
  if (ctx && ctx.danger && Array.isArray(ctx.danger.spots)) ctx.danger.spots.length = 0
}

// Path cost (idkcraft-zj2p): water-death discs steer A* itself, so every
// walker (gohome, equip, castlefetch, forage, explore legs, homing, follow)
// routes around the drowned lake instead of re-walking its shore — the
// marks used to steer target picks only. A cost, never a ban: a target
// inside the disc (home by the water) still plans. Wide marks and fall
// marks only (r >= WATER_RADIUS or .fall, neuc.65.6): pit marks belong to
// recover/detour. Measured on the
// landing cell centre, xz like near(). Same getNeighbors wrap shape as
// jumpcost.js; installed once per Movements by movementsFor (body.js),
// reading ctx live, so a fresh mark steers the next plan.
//
// Steep on purpose (rig, DROWNED-SHORE): a 100-block leg never finishes
// inside one 40 ms pathfinder tick, and the executor walks each PARTIAL
// path — A*'s best node is the discovered node nearest the goal. At a
// gentle cost (1/move) that node sat deep inside the disc and the bot
// walked straight through it while the search went on (17k nodes, never
// finished). At PATH_COST the frontier barely enters the disc (a step in
// costs more than the whole detour around), so partial paths stop at the
// rim.
//
// Feet or goal inside the disc (the job by the water, home on the shore):
// the costed core shrinks to the deeper of the two rings — only landings
// closer to the centre than the feet's (or the goal's) own whole-block
// ring cost. The walk out, the walk along and the walk in to a shore
// target stay cheap, so the steep cost never floods A* (the heuristic is
// off by the cost) where the disc cannot be avoided, while a plan still
// bends around the centre instead of crossing it. Whole-block rings, no
// slack: the free band is under one block deep. ponytail: a body that
// still steps across a ring boundary (off-centre feet, a partial path's
// best node) re-reads the ring one block deeper on the next plan — inward
// creep is slowed, not latched; latch the ring per live goal if prod shows
// walks spiralling in. The goal is read from the live pathfinder goal (x/z
// goals and GoalFollow's entity; other goal kinds keep the full disc).
// v2 (Baritone body, idkcraft-neuc.25) reads the same discs through
// movements.dangerDiscs and turns them into a heuristic penalty in the mod.
const PATH_COST = 10
function addPathCost(movements, ctx, bot) {
  // Unit mocks carry flags only: wrap only a real Movements.
  if (!movements || typeof movements.getNeighbors !== 'function' || movements._dangerCostInstalled) return
  movements._dangerCostInstalled = true
  // neuc.25: the same live discs for a body that never calls getNeighbors
  // (bot/src/bridge: Baritone plans in the client). v1 never reads it.
  movements.dangerDiscs = (feet, goal) => wideSpots(ctx, Date.now(), feet, goal)
  const orig = movements.getNeighbors.bind(movements)
  movements.getNeighbors = (node) => {
    const ns = orig(node)
    const discs = wideSpots(ctx, Date.now(), feetOf(bot), goalXZ(bot))
    if (discs.length === 0) return ns
    for (const m of ns) {
      if (!m || typeof m.cost !== 'number') continue
      if (discs.some((s) => Math.hypot(s.x - (m.x + 0.5), s.z - (m.z + 0.5)) < s.lim)) m.cost += PATH_COST
    }
    return ns
  }
}

function feetOf(bot) {
  try {
    const p = bot && bot.entity && bot.entity.position
    return p && typeof p.x === 'number' && typeof p.z === 'number' ? p : null
  } catch (_) { return null }
}

// The xz the live goal aims at, or null when the goal kind has none.
function goalXZ(bot) {
  try {
    const g = bot && bot.pathfinder && bot.pathfinder.goal
    if (!g) return null
    if (typeof g.x === 'number' && typeof g.z === 'number') return { x: g.x + 0.5, z: g.z + 0.5 }
    const e = g.entity && g.entity.position
    if (e && typeof e.x === 'number' && typeof e.z === 'number') return e
  } catch (_) { /* unknown goal: keep the cost */ }
  return null
}

// Live water-wide and fall marks as { x, z, lim }: a landing closer than lim to the
// centre costs. Hot path (once per A* expansion): no copies of the store.
function wideSpots(ctx, t, feet, goal) {
  const ring = (s, p) => (p ? Math.floor(Math.hypot(s.x - p.x, s.z - p.z)) : Infinity)
  const mem = ctx && ctx.danger
  const out = []
  for (const s of mem?.spots || []) {
    if (!s || typeof s.x !== 'number' || typeof s.z !== 'number' || t - s.at > TTL_MS) continue
    const r = spotRadius(s)
    if (r < MOB_RADIUS && !s.fall && !s.loop) continue // pit marks (6) stay recover/detour's
    // neuc.65.6: fall discs shrink with the goal ring like water discs. A
    // whole disc on the house entrance would make the door the deepest
    // AvoidGoal node (PROTOCOL 'Danger discs on goals') and gohome would fail
    // cannot-reach-home all night; shrunk, a doorstep goal reads lim 0.
    out.push({ x: s.x, z: s.z, lim: Math.min(r, ring(s, feet), ring(s, goal)) })
  }
  const c = ctx?.fleetCreeper
  if (c?.until > t) out.push({ x: c.x, z: c.z, lim: Math.min(c.radius, ring(c, feet), ring(c, goal)) })
  const state = clusters.get(ctx)
  if (state?.areas.length && (!state.safety || state.bot.pathfinder?.goal?.hostileClusterExit) && autonomousWork(ctx)) {
    for (const s of state.areas) {
      if (s.dimension === state.bot.game?.dimension && s.until > t) out.push({ x: s.x, z: s.z, lim: Math.min(MOB_RADIUS, ring(s, feet), ring(s, goal)) })
    }
  }
  return out
}

module.exports = { addPathCost, PATH_COST, WATER_BLOCKS, mark, near, covers, spots, prune, count, clear, markWaterDeath, markFallDeath, markMobDeath, noteDeath, loopAt, deathZone, ZONE_RADIUS, spotRadius, MAX_SPOTS, TTL_MS, AVOID_RADIUS, WATER_RADIUS, FALL_RADIUS, MOB_RADIUS, MAX_RADIUS, noteCluster, clusterAt, clusterHoldsWork, clusterTick, safetyGoal, safetyWalk }
