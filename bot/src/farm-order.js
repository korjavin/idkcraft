'use strict'

// Only a verified fleet join records this precedence. A parked or finished
// castle releases the farm, and a new explicit farm order removes the binding.
function farmDeferred(ctx) {
  const id = ctx?.farmBuild?.deferredForCastle
  const castle = ctx?.castle
  return !!id && castle?.fleetId === id && !castle.parked && castle.phase !== 'complete'
}

function orderedFarmPending(ctx) {
  return !!ctx?.farmBuild?.ordered && !ctx.farmBuild.built && !farmDeferred(ctx)
}

// The bridge acknowledges #stop before the physical batch's final event.
function stopDeferredFarmBuilder(bot, ctx) {
  const flight = ctx.farmBuilderFlight
  if (flight && !flight.stopping && farmDeferred(ctx)) {
    flight.stopping = true
    try { bot.stopBuild?.().catch(() => { /* batch deadline still applies */ }) } catch (_) { /* best effort */ }
  }
  return !!flight?.stopping
}

module.exports = { farmDeferred, orderedFarmPending, stopDeferredFarmBuilder }
