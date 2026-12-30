'use strict'

const { fullBlock } = require('./block-shape')

// Only a verified fleet join records this precedence. A parked or finished
// castle releases the farm, and a new explicit farm order removes the binding.
function farmDeferred(ctx) {
  const id = ctx?.farmBuild?.deferredForCastle
  const castle = ctx?.castle
  if (id && ctx.step === 'farmbuild' && ctx.stepPick?.pastureProject === id &&
      castle?.phase === 'prep' && ctx.farmBuild.built && ctx.farmBuild.pasture) return false
  return !!id && castle?.fleetId === id && !castle.parked && castle.phase !== 'complete'
}

function orderedFarmPending(ctx) {
  return !!ctx?.farmBuild?.ordered && !ctx.farmBuild.built && !farmDeferred(ctx)
}

function hiddenFarmThreat(bot, ctx, entity, distance) {
  return !!ctx?.castle?.fleetProject && orderedFarmPending(ctx) && coveredDayThreat(bot, ctx, entity, distance)
}

// A zombie under the pasture route repeatedly took the carpet crew off
// course. Keep melee, recent damage and unverified cover actionable.
function coveredWorkThreat(bot, ctx, entity, distance) {
  if (ctx?.castle?.fleetProject && (ctx.castle.phase === 'prep' || ctx.castle.phase === 'body') && bot.health >= 16 &&
      (entity.name === 'zombie' || entity.name === 'skeleton')) {
    return coveredOnRoute(bot, ctx, entity, distance, 3)
  }
  return ctx?.step === 'carpet' && entity.name === 'zombie' && bot.health >= 16 &&
    !require('./step').isFinished(ctx.stepStatus) && coveredDayThreat(bot, ctx, entity, distance, 3)
}

// Farm and delivery orders can continue above a covered cave. The bridge
// uses synchronous prismarine-world raycasts: null, an unreadable block
// or a partial shape is not proof of cover.
function coveredDayThreat(bot, ctx, entity, distance, minimum = 6) {
  return ctx.castle?.phase === 'complete' && coveredOnRoute(bot, ctx, entity, distance, minimum)
}

function coveredOnRoute(bot, ctx, entity, distance, minimum = 6) {
  if (!(distance > minimum && distance <= 16) || process.env.BOT_BODY !== 'baritone' ||
      !ctx.work || ctx.paused || ctx.castle?.parked || bot.entity?.onGround !== true ||
      !Number.isFinite(bot.health) || bot.health < 12 || Date.now() - ctx.lastHurtAt < 5000 ||
      require('./site').timeWord(bot) !== 'day') return false
  try {
    const feet = bot.entity.position
    if (!(feet.y - entity.position.y >= 3)) return false
    const solid = b => b?.boundingBox === 'block' && fullBlock(b) && !b.isWaterlogged &&
      String(b.getProperties?.()?.waterlogged) !== 'true'
    if (!solid(bot.blockAt(feet.floored().offset(0, -1, 0)))) return false
    const eye = feet.offset(0, bot.entity.height || 1.62, 0)
    const dir = entity.position.offset(0, (entity.height || 1.7) / 2, 0).minus(eye)
    const len = dir.norm()
    return !!solid(bot.world.raycast(eye, dir.scaled(1 / len), len))
  } catch (_) { return false }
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

module.exports = { farmDeferred, orderedFarmPending, hiddenFarmThreat, coveredWorkThreat, coveredDayThreat, coveredOnRoute, stopDeferredFarmBuilder }
