'use strict'
// Park / castle-first / home-leg vetoes, moved verbatim out of goal.js
// (idkcraft-oqul.11): forage and stockpile read them without loading the
// arbiter. goal.js re-exports the same names. The behaviour reads stay
// deferred (explore/castlefetch load inside the behaviour chain).

// Task park (idkcraft-vmzq.3, supersedes g0z.24): ANY parked task — owner
// castle stop or the L2 episode — vetoes the built-home explore. The veto
// is a property of the parked task, never of a castle word (g0z.24's
// design is rejected: it would strand a tool-less bot). Forage stays as
// side work (owner Q2) but only near finds: the pickers in forage.js skip
// cells past PARK_FORAGE_RADIUS of home/castle while parked, so a parked
// bot cannot chain to a 300-block remembered diamond. 64 is the epic's
// own bound (stage-2: ends at home/site, not >64 away).
const PARK_FORAGE_RADIUS = 64
// Castle-first veto (idkcraft-vmzq.19): while an unfinished, unparked
// castle stands, the house-side steps (beds, build) yield — run3 picked
// equip then beds over a feasible castle, walked 500 blocks to the house,
// and never laid a cell. Equip is only outranked (STEP_ORDER), never
// vetoed: the castle chain needs its kit. Parked/complete releases (the
// L2 park's side work IS house work). Deferred require (the beds
// precedent — goal.js loads inside the behaviour chain).
// (.22) a house-<step> unlock lifts the veto for that step only — never
// wholesale (peer Q3). Pass the step name; omitted keeps the veto.
// The castle fetch named the wood ceiling (castlefetch NO_WOOD status).
function houseOrderPending(ctx) {
  return !!(ctx && ctx.home && ctx.home.ownerRequestedBuild && !ctx.home.built)
}
function towerCleanup(ctx) {
  const st = ctx?.castle
  return !!(st?.fleetProject && st.phase === 'complete' && st.upkeepOwed && !st.parked &&
    !houseOrderPending(ctx) && require('./castle').isLighthouse(st.blueprintVersion))
}
function deferHouse(ctx) {
  if (houseOrderPending(ctx) || orderOwnsStep(ctx, 'build')) return false
  // Only an assigned castle counts. Old addresses remain in homes after forget.
  return towerCleanup(ctx) || (!ctx?.home?.built && require('./castle').shelvable(ctx?.castleShelf || ctx?.castle))
}
function woodStarved(ctx) {
  const st = ctx && ctx.castle && ctx.castle.status
  return typeof st === 'string' && st.startsWith('no wood within')
}
function castleFirst(ctx, step = null) {
  try {
    if (houseOrderPending(ctx)) return false // qxql.92: a newer explicit house order outranks the castle
    if (step === 'build' && deferHouse(ctx)) return true
    if (step) {
      try {
        const { goalUnlock } = require('./goal-unlock')
        if (goalUnlock(ctx, 'houseStep') === step) return false
      } catch (_) { /* no unlock */ }
      // zz85: a player-issued order outranks the veto for its own step.
      if (orderOwnsStep(ctx, step)) return false
      // owner 2026-11-13: no tree near the castle -> grow one; reforest runs under the castle order
      if (step === 'reforest' && woodStarved(ctx)) return false
    }
    return !!require('./behaviours/explore').castleActive(ctx)
  } catch (_) {
    return false
  }
}
// Home-leg leash (vmzq.19 R2, major 2): the home-anchored steps (light,
// stockpile, gear) with an active castle run only near home — past the
// task radius the legs cross the map, and laya (which the castle-rule
// below only skips for a runnable castle) would pick them over the
// chain's gather/craft/equip. Unreadable position reads near (fail open,
// the nightFarFromHome rule).
// (.22) same per-step unlock seam as castleFirst (houseStep is build or
// beds, so light/stockpile/gear never lift — they stay vetoed by shape).
function homeLegVetoed(bot, ctx, step = null) {
  try {
    if (step) {
      try {
        const { goalUnlock } = require('./goal-unlock')
        if (goalUnlock(ctx, 'houseStep') === step) return false
      } catch (_) { /* no unlock */ }
    }
    if (!castleFirst(ctx)) return false
    const h = ctx && ctx.home && ctx.home.site
    const bp = bot && bot.entity && bot.entity.position
    if (!h || typeof h.x !== 'number' || !bp || typeof bp.x !== 'number') return false
    return Math.hypot(bp.x - h.x, bp.z - h.z) > require('./behaviours/explore').TASK_SEARCH_RADIUS
  } catch (_) {
    return false
  }
}
// packFull moved to behaviours/stockpile (oqul.12: the vetoes->castlefetch
// edge closed 19 require cycles through stockpile).
function taskParked(ctx) {
  try {
    if (ctx && ctx.castle && ctx.castle.parked) return true
  } catch (_) { /* unparked */ }
  try {
    if (ctx && ctx.home && ctx.home.parked) return true
  } catch (_) { /* unparked */ }
  return false
}

// zz85: a player-issued order outranks the castle veto for its own step
// only. The chooser (by 'self') and the stall planner (no llmOrder at
// all) never own a step; peer-bot lines never install an order
// (chat.js guard). Read the live order step (steps[o.i]) so the lift
// covers the pin and every counted repeat, and ends with the order.
function orderOwnsStep(ctx, step) {
  try {
    if (!step || !ctx || typeof ctx !== 'object') return false
    const o = ctx.llmOrder
    if (!o || !o.explicit || !Array.isArray(o.steps)) return false
    const s = o.steps[o.i]
    return !!(s && s.step === step)
  } catch (_) {
    return false
  }
}

module.exports = { deferHouse, towerCleanup, PARK_FORAGE_RADIUS, houseOrderPending, castleFirst, woodStarved, homeLegVetoed, taskParked, orderOwnsStep }
