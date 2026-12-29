'use strict'

// Retreat chain (idkcraft-1tj): alone at low health with a hostile on the
// bot, laya's follow is vetoed (no player to follow) and the FSM idles —
// the bot stood in the pit and died (gat: 48 deaths). Three primitives form
// the model menu, picked through a yes/no ask chain (laya is reliable on 2
// options only): run away, pillar 2-3 blocks, walk home. Each has an honest
// feasible gate; the code routes WHEN (veto + low-health-hostile), the
// model picks WHAT — no pick order is hardcoded beyond the question order.
//
// Wiring (index.js, work block): after a vetoed brain decision
// (source fsm-noplayer, reason low-health-hostile), chooseRetreat replaces
// goal.decide for that tick. 0ay also routes taking-fire ticks (any hp,
// unreachable hostile, fresh hurt) here; those key a separate askedKey
// bucket and ask under a taking-fire premise. A hit dispatches a
// registered BEHAVIOURS action (retreat / pillar / gohome); a miss falls
// through to goal.decide, i.e. the old behaviour. Nothing here touches the
// goal menu, its text, or the normal (players online) flow: noplayer is
// implied by the veto, and the under-fire leg gates it explicitly.

const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const danger = require('../danger')
const { isFightTarget, HOSTILE_NAMES } = require('../perception')
const { botPos, clearGoal, issueGoal } = require('./util')
const recover = require('./recover')
const { stepDone, stepFailed, failReason, isFinished } = require('../step')

// Question order = owner list (1tj notes). Feasibility, not priority:
// the model answers each question, the code never skips one for it.
const RETREAT_ORDER = ['retreat', 'pillar', 'gohome']
const RETREAT_INSTRUCTIONS = 'The bot is losing a fight alone. Answer yes (take it) or no (skip it)'
// 0ay premise for healthy callers (taking fire from an unreachable
// hostile): the low-hp wording above is validated for 1tj and stays
// byte-identical on that path — this variant only serves the new leg.
const RETREAT_INSTRUCTIONS_UNDER_FIRE = 'The bot takes fire from an unreachable hostile alone. Answer yes (take it) or no (skip it)'
const RETREAT_CRITERIA = {
  retreat: 'run: a hostile is close and a side is open — run away from the hostile',
  pillar: 'climb: scaffold blocks on hand and headroom free — pillar 2-3 blocks up, out of reach',
  gohome: 'hide: the home is built and close enough to walk to — go home and inside',
  digin: 'cover: shot by a hostile you cannot reach — dig into the ground and cap the hole, out of its line of fire',
  no: 'skip this option and consider the next one',
}
const RETREAT_VERBS = {
  retreat: 'running from the hostile',
  pillar: 'pillaring up',
  gohome: 'heading home',
  digin: 'digging in',
}
const FLEE_RANGE = 6
const FLEE_DIST = 6
const FLEE_DONE_DIST = 8
// Away, then the two sides ([cos, sin] of 0, +90, -90 degrees).
const RETREAT_TURNS = [[1, 0], [0, 1], [0, -1]]
// Hysteresis (idkcraft-vmzq.49): the veto flickers — a hostile at the
// 8-block edge, hp at 6 — and every off tick re-picked castle into the
// same zombie (run8 15:52, died with one 1.1 blocks away). Each retreat
// dispatch latches the leg past the last hostile sighting; while the
// latch stands the leg re-issues without re-asking, in chooseRetreat
// and in goal.decide alike. 5 ticks at the 1 s reflex rate. A failed
// leg clears it (re-ask pillar/gohome, never hold a dead leg).
const RETREAT_HOLD_MS = 5000
function pillarRecovery(rec) {
  return rec?.action === 'pillar_up' || rec?.action === 'dig_pillar'
}
function pillarInFlight(rec) {
  return rec.st?.placeInFlight || rec.st?.digInFlight
}
function ownsPillar(ctx) {
  const rec = ctx?.recovery
  return ctx?.retreat?.action === 'pillar' && pillarRecovery(rec) && rec.retreatOwner === ctx.retreat
}
function livePillar(ctx) {
  return ownsPillar(ctx) && (ctx.recovery.status === 'running' || ctx.recovery.status === 'starting')
}
function clearPillarLatch(ctx) {
  if (ctx.retreatLatch?.action === 'pillar') ctx.retreatLatch = null
}
function releaseAbandonedPillar(ctx) {
  const rec = ctx?.recovery
  // The ticker drops retreat ownership when another leg takes the body.
  // A stuck flow can adopt that pillar, but an abandoned record would
  // otherwise leave stuck detection suspended while nobody drives it.
  if (pillarRecovery(rec) && rec.retreatOwner && rec.retreatOwner !== ctx.retreat && !ctx.stuck && !pillarInFlight(rec)) {
    ctx.recovery = null
    clearPillarLatch(ctx)
  }
}
function latchRetreat(ctx, action, now = Date.now()) {
  try {
    if (ctx && typeof action === 'string') ctx.retreatLatch = { action, until: now + RETREAT_HOLD_MS }
  } catch (_) { /* latch best-effort */ }
}
function latchedAction(ctx, now = Date.now()) {
  try {
    releaseAbandonedPillar(ctx)
    const l = ctx && ctx.retreatLatch
    if (l && typeof l.action === 'string' && typeof l.until === 'number' && now < l.until &&
        (l.action !== 'pillar' || livePillar(ctx))) return l.action
  } catch (_) { /* unlatchable */ }
  return null
}
function retreatLatched(ctx, now = Date.now()) {
  return latchedAction(ctx, now) !== null
}
// Release bands (vmzq.49): the Schmitt twin of the veto — engage is
// hp<6 with a hostile fact (fight target within 8), release needs hp>=8
// AND no hostile within 10. The margins cover regen flicker at 6 and
// radius flicker at 8 (the run8 15:52 flip); a truly clear tick (hp
// full, nothing near) releases at once instead of draining the latch,
// so the 1tj release property stands. Fail closed (hold): a blind tick
// keeps fleeing, and the latch TTL bounds it.
const RETREAT_RELEASE_HP = 8
const RETREAT_RELEASE_DIST = 10
function retreatClear(bot, state) {
  try {
    const hp = state && typeof state.bot_health === 'number' ? state.bot_health : NaN
    if (!(hp >= RETREAT_RELEASE_HP)) return false
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return false
    const entities = (bot && bot.entities && typeof bot.entities === 'object') ? Object.values(bot.entities) : null
    if (!Array.isArray(entities)) return false
    for (const e of entities) {
      if (!e || e.type === 'player' || !e.position) continue
      if (!HOSTILE_NAMES.has(e.name || '')) continue
      if (e.isValid === false) continue
      let d = null
      try { d = bp.distanceTo(e.position) } catch (_) { continue }
      if (typeof d === 'number' && d <= RETREAT_RELEASE_DIST) return false
    }
    return true
  } catch (_) {
    return false
  }
}
// "Close enough to walk to": beyond this a low-health walk through mobs is
// a death march, and pillar/flee (when feasible) dominate anyway.
const HOME_WALK_RANGE = 96

function facts(bot, ctx) {
  return recover.recoverFacts(bot, ctx, null, null)
}

function hostileDist(state) {
  const d = state && state.hostile_distance
  return typeof d === 'number' ? d : null
}

// Honest gates (1tj notes): room to run, scaffold + headroom, home built
// and close. recoverFacts is the single source for the world half, shared
// with the stuck prims.
function feasibleRetreat(bot, ctx, state, ranged = false, run) {
  let f = null
  try { f = facts(bot, ctx) } catch (_) { return [] }
  if (!f) return []
  const out = []
  const hd = hostileDist(state)
  // Cluster distance includes NO_CHASE mobs even after fresh damage ages
  // out. Match retreat() and digInRun() before offering either V2 escape.
  const checkEscape = ranged || process.env.BOT_BODY === 'baritone'
  if (hd !== null && hd <= (ranged ? (state.escapeShooter ? RETREAT_RELEASE_DIST : FLEE_DONE_DIST) : FLEE_RANGE) && (f.walls || 0) < 4 &&
      (!checkEscape || (run ?? fleeTurn(bot, ctx))?.cell)) out.push('retreat')
  // Cave ceiling (prod 2026-11-20: bots died retreating underground): dig
  // the head and pillar into it — the shaft walls seal the sides.
  // Keep a live shelter or stuck primitive under its current owner. An
  // abandoned retreat or a terminal record outside a stuck flow can yield.
  const rec = ctx?.recovery
  const pillarAvailable = !rec || (!ctx.stuck && !pillarInFlight(rec) && (rec.retreatOwner || isFinished(rec.status)))
  // A completed castle can still allow a scar repair through apronExit.
  const protectedBuild = f.pillarDeny && ctx.castle?.fleetProject && ctx.castle.phase !== 'complete'
  if (!protectedBuild && pillarAvailable && (f.scaffold || 0) > 0 && recover.pillarReady(ctx) && (!f.headBlocked || (f.digPillar && !f.headDeny && !f.lavaNear && !f.water))) out.push('pillar')
  const home = ctx && ctx.home
  if (home && home.built && home.site && typeof home.site.x === 'number') {
    let d = null
    try {
      const bp = bot.entity && bot.entity.position
      d = Math.hypot(bp.x - home.site.x, bp.y - home.site.y, bp.z - home.site.z)
    } catch (_) { d = null }
    if (d !== null && d <= HOME_WALK_RANGE) out.push('gohome')
  }
  const menu = RETREAT_ORDER.filter((n) => out.includes(n))
  // Unreachable attacker (archer, across a gap): running and pillaring stay
  // in its line of fire; a capped pit breaks it, so cover comes first.
  if ((ranged || state?.hostile_reachable === false) && !f.water && !f.lavaNear) {
    // Match digInRun: a stone stance needs a safe walk destination.
    if (!checkEscape || !recover.digInVeto(bot, ctx, 0, 0, 0, true) || recover.digInSpot(bot, ctx, undefined, true)) menu.unshift('digin')
  }
  return menu
}

const shooters = ['skeleton', 'stray', 'bogged', 'pillager']

// Fresh hits can continue beyond the eight-block fight radius. Only
// extend escape to the existing release distance, never pursuit.
function freshShooter(bot, ctx, state) {
  const age = Date.now() - ctx?.lastHurtAt
  if (process.env.BOT_BODY !== 'baritone' || !(age >= 0 && age < 5000) ||
      state.hostile || !shooters.includes(state._snap?.name)) return null
  const bp = botPos(bot)
  const mob = bp && nearestHostile(bot, bp, true)
  if (!mob || !shooters.includes(mob.name)) return null
  const d = bp.distanceTo(mob.position)
  return d > FLEE_DONE_DIST && d <= RETREAT_RELEASE_DIST ? d : null
}

function nearestHostile(bot, bp, includeShooters = false) {
  let best = null
  let bestD = Infinity
  let entities = []
  try { entities = Object.values((bot && bot.entities) || {}) } catch (_) { return null }
  for (const e of entities) {
    if (!e || !e.position || e.isValid === false) continue
    let ok = false
    try { ok = isFightTarget(e, bp, null) } catch (_) { ok = false }
    if (!ok && !(includeShooters && e.type !== 'player' && shooters.includes(e.name))) continue
    let d = Infinity
    try { d = bp.distanceTo(e.position) } catch (_) { continue }
    if (typeof d !== 'number') continue
    if (d < bestD) { bestD = d; best = e }
  }
  return best
}

// One-prim pillar episode (recover.decide shape), shared by the chain pick
// below and the goal shelter step (ipn.12): the driver (pillar wrapper /
// shelter) owns rec.status, and a later stuck flow adopts the episode
// coherently instead of meeting foreign state.
function beginPillar(ctx, source, model, action = 'pillar_up') {
  ctx.recovery = {
    action, source, model, status: 'running', st: null,
    attempts: 1, fails: 0, repeats: 0, last: null, calledPlayer: false,
    endEpisode: true, lastDy: null, placeError: (ctx.placeErrors || 0) > 0,
  }
}

function pick(bot, ctx, action, source, model) {
  ctx.retreat = { action, source, model }
  releaseAbandonedPillar(ctx)
  ctx.retreatFailed = null
  // Hysteresis latches low-hp picks only (vmzq.49): the healthy
  // under-fire leg (0ay) keys off fresh hurt, never a hold — latching
  // it would flee stale fire for the whole TTL.
  try {
    const hp = bot && typeof bot.health === 'number' ? bot.health : NaN
    if (Number.isNaN(hp) || hp < 6) latchRetreat(ctx, action)
  } catch (_) { /* unlatchable */ }
  ctx.stepStatus = 'running'
  if (action === 'digin') ctx.retreatDig = {}
  if (action === 'pillar') {
    let head = false
    try { head = !!facts(bot, ctx).headBlocked } catch (_) { head = false }
    beginPillar(ctx, source, model, head ? 'dig_pillar' : 'pillar_up')
    ctx.recovery.retreatOwner = ctx.retreat
  }
  try { bot.chat(`retreating: ${RETREAT_VERBS[action]} (${source})`) } catch (_) { /* chat best-effort */ }
  return { action, source, model }
}

// Yes/no chain over the feasible options in owner order. Returns the pick
// { action, source, model } or null (caller keeps the veto-fsm decision).
// Asks at most once per situation: an all-declined chain stamps
// retreatAskedKey, and an ongoing pick (step still running) holds without
// re-asking — model calls cost, and every answer already stands.
async function chooseRetreat(brain, bot, ctx, state, now = Date.now()) {
  const endedPillar = (ctx?.retreat?.action === 'pillar' || ctx?.retreatLatch?.action === 'pillar') && !livePillar(ctx)
  releaseAbandonedPillar(ctx)
  if (endedPillar) {
    if (ctx.retreat?.action === 'pillar') { pillar(bot, ctx); ctx.retreat = null }
    clearPillarLatch(ctx)
  }
  // A just-failed leg leaves the next menu while an alternative stands.
  const prev = ctx?.retreat
  if (prev?.action && failReason(ctx.stepStatus) !== null) {
    ctx.retreatFailed = prev.action
    ctx.retreat = null
    ctx.retreatLatch = null // vmzq.49: a failed leg re-asks, never holds
  }
  // Probe before either early return. A missing target still belongs to
  // retreat()'s completion path. Keep the verdict across releaseRun so a
  // failed final turn cannot start over at the away turn in this menu.
  const active = ctx?.retreat?.action
  // Yield before considering another escape, including a stationary
  // pillar. A replacement walk already owns the body.
  if ((!active || active === 'retreat') && yieldReplacedRun(bot, ctx)) return null
  const run = process.env.BOT_BODY === 'baritone' && (!active || active === 'retreat')
    ? fleeTurn(bot, ctx) : null
  if (run?.reason && (active === 'retreat' || ctx?.retreatLatch?.action === 'retreat' || ctx?.retreatTurn)) {
    releaseRun(bot, ctx)
    ctx.retreatTurn = null
    if (active === 'retreat') ctx.retreat = null
    if (ctx.step === 'retreat') stepFailed(ctx, run.reason)
  }
  if (ctx?.retreat?.action && (ctx.stepStatus === 'running' || livePillar(ctx))) {
    // Low-hp only (vmzq.49, the pick gate above): a healed leg drains.
    const runHp = state && typeof state.bot_health === 'number' ? state.bot_health : NaN
    if (Number.isNaN(runHp) || runHp < 6) latchRetreat(ctx, ctx.retreat.action, now) // danger persists: hold past this sighting
    return { action: ctx.retreat.action, source: ctx.retreat.source || 'retreat', model: ctx.retreat.model || null }
  }
  // Alone-only: with a player online the normal flow (and laya's follow)
  // owns the body — the veto that calls us already implies this, belt and
  // suspenders for direct callers.
  if (state && typeof state.distance_to_player === 'number') {
    if (ctx) ctx.retreat = null
    if (ctx) ctx.retreatLatch = null
    return null
  }
  // Hysteresis (vmzq.49): a latched leg re-issues without re-asking, past
  // veto flicker. A live hostile fact refreshes the latch (keep fleeing
  // until it is gone); without one the latch drains. The hold is the
  // answer, so the decline stamp clears — expiry re-asks fresh instead
  // of inheriting a stale decline into the castle flip.
  // Reachable means pursuit hasn't given up yet, even for an archer.
  // Reconsider cover at the next leg boundary, never mid-primitive.
  const age = now - ctx?.lastHurtAt
  const ranged = process.env.BOT_BODY === 'baritone' && age >= 0 && age < 5000 && // index.js HURT_FRESH_MS
    hostileDist(state) !== null && state.hostile_distance <= (state.escapeShooter ? RETREAT_RELEASE_DIST : FLEE_DONE_DIST) &&
    (state.hostile_reachable === false || shooters.includes(state.hostile?.name))
  if (ranged) ctx.retreatLatch = null
  const held = latchedAction(ctx, now)
  if (held) {
    // Low-hp only (vmzq.49, the pick gate above): a healed sighting
    // drains instead of refreshing the hold.
    const holdHp = state && typeof state.bot_health === 'number' ? state.bot_health : NaN
    if (hostileDist(state) !== null && (Number.isNaN(holdHp) || holdHp < 6)) latchRetreat(ctx, held, now)
    try { if (ctx) ctx.retreatAskedKey = null } catch (_) { /* stamp best-effort */ }
    return { action: held, source: 'retreat-hold', model: null }
  }
  const names = feasibleRetreat(bot, ctx, state, ranged, run)
  if (names.length === 0) {
    if (ctx) ctx.retreat = null
    return null
  }
  // Try a different live escape after a failed leg or a finished pillar.
  // With only pillar available, pick() starts a new primitive.
  const alternatives = names.filter((n) => n !== ctx?.retreatFailed && !(endedPillar && n === 'pillar'))
  const askNames = alternatives.length ? alternatives : names
  if (ranged) {
    const escape = ['digin', 'retreat', 'gohome', 'pillar'].find(n => askNames.includes(n))
    return pick(bot, ctx, escape, 'ranged', null)
  }
  if (askNames.length === 1) return pick(bot, ctx, askNames[0], 'only-option', null)
  const model = (brain && (brain.source || brain.name || 'model')) || 'model'
  // Even a fresh V2 menu with no flee cell needs an immediate escape.
  // Don't wait for the model or reuse a previous decline in that case.
  if (run?.reason || !brain || typeof brain.ask !== 'function') return pick(bot, ctx, askNames[0], 'fsm', null)
  const hd = hostileDist(state)
  const hp = state && typeof state.bot_health === 'number' ? Math.round(state.bot_health) : '?'
  const n = state && typeof state.nearby_hostiles === 'number' ? state.nearby_hostiles : '?'
  // Branch and bucket on RAW health: isHard gates the veto leg on raw
  // bot_health < 6, but hp above is Math.round'ed for display — at 5.5-5.99
  // the rounded value reads 6 and would take the healthy premise/bucket on
  // a genuine low-hp ask (revmux 0ay round 2).
  const rawHp = state && typeof state.bot_health === 'number' ? state.bot_health : NaN
  const lowHp = Number.isNaN(rawHp) || rawHp < 6
  const text = `${lowHp ? 'low health' : 'taking fire'} (${hp}/20), nearest hostile ${hd === null ? '?' : hd} blocks away, ${n} hostiles near, alone`
  // 0ay: a healthy decline keys its own bucket — without it a high-hp
  // 'no' would stamp '3-5' and permanently silence a later low-hp ask.
  const hpB = Number.isNaN(rawHp) ? '?' : rawHp < 3 ? '0-2' : rawHp < 6 ? '3-5' : '6-20'
  const instructions = lowHp ? RETREAT_INSTRUCTIONS : RETREAT_INSTRUCTIONS_UNDER_FIRE
  const hdB = hd === null ? '?' : hd <= 2 ? 'adj' : hd <= FLEE_RANGE ? 'near' : 'far'
  const key = `${hpB}:${hdB}:${askNames.join('+')}`
  if (ctx && ctx.retreatAskedKey === key) return null // declined already, situation unchanged
  let heard = false // any model response (even an invalid label) means it is alive
  for (const opt of askNames) {
    const criteria = { [opt]: RETREAT_CRITERIA[opt], no: RETREAT_CRITERIA.no }
    let label = null
    try {
      label = await brain.ask({ state: text, instructions, criteria, situation: text })
      heard = true
    } catch (_) { label = null }
    if (label === opt) return pick(bot, ctx, opt, model, model)
    if (label !== 'no') {
      try { console.error(`brain disagree source=${model} model=${label} fsm=none reason=retreat facts=${text}`) } catch (_) { /* log best-effort */ }
    }
    // 'no' (or an invalid label): next question.
  }
  if (!heard) return pick(bot, ctx, askNames[0], 'fsm-fallback', null)
  if (ctx) ctx.retreatAskedKey = key
  if (ctx) ctx.retreat = null
  return null
}

// Baritone retains terminal goals (including noPath), blocking cluster
// egress. Release only this run's goal and latch, never a successor's.
function releaseRun(bot, ctx) {
  if (process.env.BOT_BODY !== 'baritone') return
  const goal = ctx.retreatTurn?.goal
  if (goal && bot.pathfinder?.goal === goal) clearGoal(bot, ctx)
  if (ctx.retreatLatch?.action === 'retreat') ctx.retreatLatch = null
}

function yieldReplacedRun(bot, ctx) {
  const goal = ctx?.retreatTurn?.goal
  if (process.env.BOT_BODY !== 'baritone' || !goal || !bot.pathfinder?.goal ||
      goal === bot.pathfinder.goal || !bot.pathfinder.isMoving?.()) return false
  releaseRun(bot, ctx)
  ctx.retreatTurn = null
  ctx.retreat = null
  if (ctx.step === 'retreat') stepDone(ctx)
  return true
}

// BEHAVIOURS entry: run from the hostile, same away-goal math as the
// creeper fleeReflex. Done when nothing chases (far or gone); the stuck
// watch downstream owns a blocked run.
function retreat(bot, ctx) {
  if (yieldReplacedRun(bot, ctx)) return
  const bp = bot.entity && bot.entity.position
  if (!bp) {
    stepFailed(ctx, 'retreat-no-pos')
    ctx.retreatFailed = 'retreat'
    return
  }
  const run = fleeTurn(bot, ctx)
  if (!run) {
    // Both chooseRetreat and goal.stickyHold read this latch. A cluster
    // sighting alone must never keep refreshing a completed run.
    const goal = ctx.retreatTurn?.goal
    if (goal && bot.pathfinder?.goal === goal && bot.pathfinder.isMoving?.()) return
    releaseRun(bot, ctx)
    ctx.retreatTurn = null
    stepDone(ctx)
    return
  }
  if (run.reason) {
    releaseRun(bot, ctx)
    ctx.retreatTurn = null
    stepFailed(ctx, run.reason)
    ctx.retreatFailed = 'retreat'
    return
  }
  const { id, i, key, cell } = run
  // A target change resets direction, but the goal is ours until replaced.
  const turn = ctx.retreatTurn || (ctx.retreatTurn = {})
  turn.id = id
  turn.i = i
  let moving = false
  try { moving = !!(bot.pathfinder && typeof bot.pathfinder.isMoving === 'function' && bot.pathfinder.isMoving()) } catch (_) { /* stationary default */ }
  if (key !== ctx.lastGoalKey || !moving || (turn.goal && turn.goal !== cell)) {
    try {
      const goal = new goals.GoalBlock(cell.x, cell.y, cell.z)
      issueGoal(bot, ctx, goal, key, false)
      if (process.env.BOT_BODY === 'baritone') turn.goal = goal
    } catch (_) { /* goal best-effort */ }
  }
  ctx.stepStatus = 'running'
}

// Read-only so checking the menu never consumes a turn before dispatch.
function fleeTurn(bot, ctx) {
  const bp = botPos(bot)
  const age = Date.now() - ctx?.lastHurtAt
  const fresh = process.env.BOT_BODY === 'baritone' && age >= 0 && age < 5000
  const hostile = bp && nearestHostile(bot, bp, fresh)
  if (!hostile || bp.distanceTo(hostile.position) > (fresh ? RETREAT_RELEASE_DIST : FLEE_DONE_DIST)) return null
  let dx = bp.x - hostile.position.x
  let dz = bp.z - hostile.position.z
  if (dx === 0 && dz === 0) dx = 1
  const len = Math.hypot(dx, dz) || 1
  // A noPath away goal (a cave dead end) turns the run sideways before it
  // gives up; turning back toward the mob is never an escape.
  const turn = ctx?.retreatTurn
  let i = turn && turn.id === hostile.id ? turn.i : 0
  const keyOf = (i) => i ? `retreat:${hostile.id}:${i}` : `retreat:${hostile.id}`
  // No path for our own away goal: next direction, then fail loudly so the
  // chain offers pillar / gohome instead of holding a run that stands still.
  // Scoped to our key: lastPathStatus is shared with every other behaviour's goals.
  if (keyOf(i) === ctx?.lastGoalKey && ctx.lastPathStatus === 'noPath') {
    if (++i >= RETREAT_TURNS.length) return { reason: 'retreat-no-path' }
  }
  const v2 = process.env.BOT_BODY === 'baritone'
  // Don't enter another danger disc. A mark already underfoot can be
  // wider than a whole run, so it must still be possible to walk out.
  const avoid = v2 ? danger.spots(ctx).filter(s => Math.hypot(s.x - bp.x, s.z - bp.z) > danger.spotRadius(s)) : []
  const safe = (x, y, z) => !avoid.some(s => Math.hypot(s.x - x, s.z - z) <= danger.spotRadius(s)) &&
    fleeLanding(bot, x, y, z)
  // Keep the actual walk while it still leads away or sideways. Allow
  // half a cell diagonal for rounding a sideways ray to a block centre.
  const goal = turn?.goal
  if (v2 && goal && goal === bot.pathfinder?.goal && keyOf(i) === ctx.lastGoalKey && bot.pathfinder.isMoving?.()) {
    if (safe(goal.x, goal.y, goal.z) &&
        (goal.x + 0.5 - bp.x) * dx + (goal.z + 0.5 - bp.z) * dz >= -Math.SQRT1_2 * len) {
      return { id: hostile.id, i, key: keyOf(i), cell: goal }
    }
    // The old sideways turn no longer describes the available exits.
    // noPath advanced the key above, so exhausted turns stay exhausted.
    i = 0
  }
  // A direction with no standable cell is skipped at once (prod 2026-11-20:
  // GoalNear on solid stone, noPath twice, died standing).
  for (; i < RETREAT_TURNS.length; i++) {
    const cell = fleeCell(bp, dx / len, dz / len, i, safe)
    if (cell) return { id: hostile.id, i, key: keyOf(i), cell }
  }
  return { reason: 'retreat-no-cell' }
}

// Standable flee cell along turn i: solid floor, free feet and head (no
// fluid), searched FLEE_DIST..3 blocks out and +-2 in height. null = none.
const FLEE_DYS = [0, 1, -1, 2, -2]
function fleeLanding(bot, x, y, z) {
  const at = (x, y, z) => { try { return bot.blockAt(new Vec3(x, y, z)) } catch (_) { return null } }
  const open = (b) => !!b && b.boundingBox === 'empty' && !/water|lava/.test(b.name || '')
  const floor = at(x, y - 1, z)
  return floor && floor.boundingBox === 'block' && open(at(x, y, z)) && open(at(x, y + 1, z))
}
function fleeCell(bp, ux0, uz0, i, safe) {
  const [c, s] = RETREAT_TURNS[i]
  const ux = ux0 * c - uz0 * s
  const uz = ux0 * s + uz0 * c
  for (let d = FLEE_DIST; d >= 3; d--) {
    const x = Math.floor(bp.x + ux * d)
    const z = Math.floor(bp.z + uz * d)
    for (const dy of FLEE_DYS) {
      const y = Math.floor(bp.y) + dy
      if (safe(x, y, z)) return { x, y, z }
    }
  }
  return null
}

// BEHAVIOURS entry: dig a capped pit (recover.digInRun, the shelter dig-in)
// out of an unreachable shooter's line of fire, then hold in it while the
// hostile stays near (DIGIN_HOLD_MS cap) so the bot is not walked back out.
const DIGIN_HOLD_MS = 30000
function digin(bot, ctx) {
  const st = ctx.retreatDig || (ctx.retreatDig = {})
  if (st.doneAt) {
    const bp = bot.entity && bot.entity.position
    const h = bp && nearestHostile(bot, bp, process.env.BOT_BODY === 'baritone')
    let d = null
    try { d = h ? bp.distanceTo(h.position) : null } catch (_) { d = null }
    if (d !== null && d <= RETREAT_RELEASE_DIST * 1.6 && Date.now() - st.doneAt < DIGIN_HOLD_MS) { ctx.stepStatus = 'running'; return }
    ctx.retreatDig = null
    stepDone(ctx)
    return
  }
  let r = 'failed:error'
  try { r = recover.digInRun(bot, ctx, st, () => ctx.retreatDig === st) } catch (_) { r = 'failed:error' }
  if (r === 'done') { st.doneAt = Date.now(); ctx.stepStatus = 'running'; return }
  if (r === 'running') { ctx.stepStatus = 'running'; return }
  ctx.retreatDig = null
  stepFailed(ctx, `digin-${String(r).replace(/^failed:/, '')}`)
  ctx.retreatFailed = 'digin'
}

// BEHAVIOURS entry: the recover pillar_up prim on a retreat episode (set by
// pick), with its status mirrored to the step so done/failure re-decides.
// The shared 'pillar_up' entry stays the stuck flow's (no stepStatus there).
// A terminal prim status is mirrored, never re-driven: recover.run would
// restart the prim and overwrite the verdict with a fresh 'running'.
function pillar(bot, ctx) {
  if ((ctx.retreat?.action === 'pillar' || ctx.retreatLatch?.action === 'pillar') && !ownsPillar(ctx)) {
    if ((!ctx.step || ctx.step === 'pillar') && !isFinished(ctx.stepStatus)) {
      stepFailed(ctx, 'pillar-no-recovery')
      ctx.retreatFailed = 'pillar'
    }
    clearPillarLatch(ctx)
    return
  }
  const before = ctx && ctx.recovery && ctx.recovery.status
  if (before === 'running' || before === 'starting' || before == null) {
    recover.run(bot, ctx)
  }
  const st = ctx.recovery && ctx.recovery.status
  if (st === 'done') {
    stepDone(ctx)
    // Placement works again: clear the pillar streak (vmzq.47).
    try { recover.noteRecoverDone(ctx, botPos(bot), 'pillar_up') } catch (_) { /* bans best-effort */ }
  } else if (typeof st === 'string' && st !== 'running' && st !== 'starting') {
    stepFailed(ctx, `pillar-${st.replace(/^failed:/, '')}`)
    ctx.retreatFailed = 'pillar'
    // A refused retreat pillar bans the recover pillar here too (vmzq.47):
    // the same server says no to the same feet cell one tick later.
    // place-protected (g0z.44) bans like place-error: the yard refuses too.
    if (st === 'failed:place-error' || st === 'failed:place-protected') {
      try { recover.noteRecoverFail(ctx, botPos(bot), 'pillar_up', st) } catch (_) { /* bans best-effort */ }
    }
  } else {
    return // still running: the live episode keeps owning ctx.recovery
  }
  // Terminal verdict copied: release the episode. While ctx.recovery stands,
  // the stuck detectors stay off and a later stuck episode would release
  // instantly off this stale record (revmux 1tj round-1). Only our episode:
  // if a stuck flow adopted the prim meanwhile it cleared ctx.retreat first.
  if (ownsPillar(ctx)) ctx.recovery = null
  clearPillarLatch(ctx)
}

module.exports = { freshShooter, RETREAT_ORDER, RETREAT_INSTRUCTIONS, RETREAT_CRITERIA, HOME_WALK_RANGE, RETREAT_HOLD_MS, RETREAT_RELEASE_HP, RETREAT_RELEASE_DIST, feasibleRetreat, chooseRetreat, retreat, pillar, digin, beginPillar, latchRetreat, latchedAction, retreatLatched, retreatClear }
