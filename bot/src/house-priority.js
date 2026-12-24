'use strict'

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

module.exports = { deferHouse, towerCleanup, houseOrderPending, orderOwnsStep }
