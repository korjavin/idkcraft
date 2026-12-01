'use strict'

const { stepGen } = require('./step')

// Each project may try a preferred placement and one alternate for a cell.
// Re-read through the normal selector. This record never authorizes a click.
function current(ctx, project, now) {
  const prior = ctx.fleetBuildOptions
  if (!prior) return null
  if (prior.project !== project || prior.gen !== stepGen(ctx)) {
    ctx.fleetBuildOptions = null
    return null
  }
  for (const [idx, entry] of prior.targets) if (entry.until <= now) prior.targets.delete(idx)
  if (!prior.targets.size) ctx.fleetBuildOptions = null
  return ctx.fleetBuildOptions
}

function sameState(a, b) {
  return !!a && !!b && a.name === b.name && a.stateId === b.stateId
}

function allowed(entry, support, feet) {
  return entry.tried.length < 2 && !entry.tried.some(w => w.support === support && w.stand.equals(feet))
}

function observe(ctx, project, cell, support, ref, stand, after, matched, now, retryMs) {
  let state = current(ctx, project, now)
  if (matched) {
    if (state?.targets.delete(cell.idx)) console.log(`castle alternate confirmed ${cell.kind} at ${cell.x} ${cell.y} ${cell.z}`)
    return
  }
  if (!state) ctx.fleetBuildOptions = state = { project, gen: stepGen(ctx), targets: new Map() }
  const entry = state.targets.get(cell.idx) || { cell, tried: [] }
  if (!allowed(entry, support, stand)) return
  entry.tried.push({ support, ref: ref.position, name: ref.name, stateId: ref.stateId, stand })
  entry.after = { name: after.name, stateId: after.stateId }
  entry.until = now + retryMs
  state.targets.set(cell.idx, entry)
  console.log(`castle placement unconfirmed ${cell.kind} at ${cell.x} ${cell.y} ${cell.z} from ${stand.x} ${stand.y} ${stand.z}`)
}

module.exports = { current, sameState, allowed, observe }
