'use strict'
// Stranded escape (idkcraft-h0lo.53): a bot that stood still for 5 min on a
// narrow column high above the ground (a recover/retreat pillar nothing
// brings down) gets down by any means — dig the column under itself, walk
// off toward water / a short drop, else step off and accept the fall (owner:
// dying is fine, it respawns and keeps going). Afterwards pillar_up stays
// off the menus for BACKOFF_MS so recover does not climb straight back up.
const { Vec3 } = require('vec3')
const { fullBlock } = require('./block-shape')
const { stepFailed, stepGen, isFinished } = require('./step')

const STILL_MS = 5 * 60 * 1000
const BACKOFF_MS = 10 * 60 * 1000
const MODE_MS = 30 * 1000 // per-mode budget before the next rung
const MOVE_EPS = 1.0
const SAFE_DROP = 3
const SCAN = 48
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const REACH = 8 // forced descent: walk a roof this far to its edge
const FORCE_RESPAWN = 16 // a forced descent walks up to REACH; farther = respawned

function cell(bot, x, y, z) {
  try { return bot.blockAt(new Vec3(x, y, z)) } catch (_) { return null }
}
const solid = (b) => !!b && b.boundingBox === 'block'
const wet = (b) => !!b && (b.name === 'water' || b.name === 'bubble_column')

const DROP = 3 // a meaningful height: a 1-2 block rise is walked off by any path
// Elevated on a narrow column: solid under the feet, and at least 3 of the 4
// sides open for DROP cells below the feet level.
function elevated(bot, p) {
  const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
  if (!solid(cell(bot, x, y - 1, z))) return false
  let open = 0
  for (const [dx, dz] of SIDES) {
    let clear = true
    for (let d = 1; d <= DROP && clear; d++) clear = !solid(cell(bot, x + dx, y - d, z + dz))
    if (clear) open++
  }
  return open >= 3
}
const supported = (bot, p) => solid(cell(bot, Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z)))

// Best side to step off: water first, then the shortest drop; null when no
// side is walkable at feet+head level. `safe` = water or a drop <= SAFE_DROP.
// `reach` > 1 walks a flat roof up to that far to its first open edge (h0lo.82).
function bestSide(bot, p, reach = 1) {
  const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
  let best = null
  for (const [dx, dz] of SIDES) {
    let sx = null; let sz = null
    for (let k = 1; k <= reach; k++) {
      const cx = x + dx * k; const cz = z + dz * k
      if (solid(cell(bot, cx, y, cz)) || solid(cell(bot, cx, y + 1, cz))) break
      if (reach === 1 || !solid(cell(bot, cx, y - 1, cz))) { sx = cx; sz = cz; break }
    }
    if (sx === null) continue
    let depth = SCAN; let water = false
    for (let d = 1; d <= SCAN; d++) {
      const b = cell(bot, sx, y - d, sz)
      if (wet(b)) { depth = d; water = true; break }
      if (solid(b)) { depth = d - 1; break }
    }
    const score = water ? -1 : depth
    if (!best || score < best.score) best = { sx, sz, depth, water, score }
  }
  if (best) best.safe = best.water || best.depth <= SAFE_DROP
  return best
}

function controls(bot, on) {
  try { bot.setControlState('forward', on) } catch (_) { /* body best-effort */ }
}

// h0lo.131: the 0.6-wide body can still overlap a lip after its centre
// crosses the edge. Only advance early to a loaded, clear one-block step.
const air = b => /^(air|cave_air|void_air)$/.test(b?.name)
const safeFloor = b => fullBlock(b) && !/^(magma_block|cactus|campfire|soul_campfire)$/.test(b.name)
function ledgeStep(bot, p) {
  if (!bot.entity.onGround || !Number.isInteger(p.y)) return null
  const x = Math.floor(p.x), y = p.y, z = Math.floor(p.z)
  // The body can leave the lip before it reaches the adjacent cell.
  if (!air(cell(bot, x, y - 1, z)) || !safeFloor(cell(bot, x, y - 2, z))) return null
  let grounded = false
  for (const sx of [Math.floor(p.x - 0.299), Math.floor(p.x + 0.299)]) {
    for (const sz of [Math.floor(p.z - 0.299), Math.floor(p.z + 0.299)]) {
      if (fullBlock(cell(bot, sx, y - 1, sz))) grounded = true
    }
  }
  if (!grounded) return null
  for (const [dx, dz] of SIDES) {
    const sx = x + dx, sz = z + dz
    if (!safeFloor(cell(bot, sx, y - 2, sz))) continue
    if ([-1, 0, 1].every(d => air(cell(bot, sx, y + d, sz)))) return new Vec3(sx + 0.5, y, sz + 0.5)
  }
  return null
}

async function stepOff(bot, ctx, st, target) {
  st.turning = true
  try {
    await bot.lookAt(target, true)
    if (ctx.stranded !== st || st.mode !== 'dig' || st.digging || st.ledge !== target ||
      !ledgeStep(bot, bot.entity.position)?.equals(target)) return
    st.ledgeY = target.y
    controls(bot, true)
    // At walking speed a full brain tick can overshoot the verified cell.
    clearTimeout(st.pulse)
    st.pulse = setTimeout(() => controls(bot, false), 250)
  } catch (_) { /* body best-effort */ } finally { st.turning = false }
}

function enter(bot, ctx, st, mode, now) {
  st.mode = mode
  st.modeAt = now
  console.log(`stranded escape mode=${mode} y=${Math.floor(st.y)}`)
}

function finish(bot, ctx, outcome, now) {
  const st = ctx.stranded
  clearTimeout(st.pulse)
  controls(bot, false)
  console.log(`stranded escape mode=${st.mode} outcome=${outcome}`)
  ctx.strandedBackoffUntil = now + BACKOFF_MS
  if (st.forced && outcome !== 'done') ctx.strandedForceFailUntil = now + BACKOFF_MS
  ctx.stranded = null
  ctx.recovery = null
  ctx.stuck = null
  ctx.recoverLatch = null
  ctx.retreat = null // a held retreat pillar must not resume on the same column
}

// A prep worker can land on an isolated post while collecting drops.
// Allow one short step to verified grade without digging the post.
function prepLanding(bot, ctx, p) {
  const c = ctx.castle
  if (ctx.step !== 'castle' || !c?.fleetProject || c.phase !== 'prep' || c.blueprintVersion !== 200006 ||
    !bot.entity.onGround || !(bot.health >= 16) || !c.site) return null
  const height = p.y - c.site.y
  // A suspended gallery block has no column to dig down. Bound the fall
  // to seven damage at full health and verify the landing before stepping.
  if (height !== 4 && (!Number.isInteger(height) || height < 5 || !(bot.health >= 20) ||
      !solid(cell(bot, Math.floor(p.x), p.y - 1, Math.floor(p.z))) ||
      !air(cell(bot, Math.floor(p.x), p.y - 2, Math.floor(p.z))))) return null
  if (height === 4 && !elevated(bot, p)) return null
  for (const [dx, dz] of SIDES) {
    const x = Math.floor(p.x) + dx, z = Math.floor(p.z) + dz
    if (height > 10) {
      // Above the grade drop limit, accept only three clear columns ending
      // on a walkable shelf. Measure each fall to its first loaded surface.
      let previous = null
      const runway = [0, 1, 2].every(k => {
        for (let y = p.y + 1; y >= p.y - 8; y--) {
          const block = cell(bot, x + k * dx, y, z + k * dz)
          if (air(block)) continue
          if (!safeFloor(block) || y > p.y - 2 || (previous !== null && Math.abs(y - previous) > 1)) return false
          previous = y
          return true
        }
        return false
      })
      if (runway) return new Vec3(p.x + dx, p.y, p.z + dz)
      continue
    }
    if (![0, 1, 2].every(k => safeFloor(cell(bot, x + k * dx, c.site.y - 1, z + k * dz)))) continue
    // On taller drops the third cell is runout beyond the two clear shafts.
    const clear = k => {
      for (let y = c.site.y; y <= p.y + 1; y++) {
        const block = cell(bot, x + k * dx, y, z + k * dz)
        if (height > 7 && k === 2 && y > c.site.y + 2 && safeFloor(block)) continue
        if (!air(block)) return false
      }
      return true
    }
    if (clear(0) && (height === 4 || (clear(1) && clear(2)))) {
      return new Vec3(x + 0.5, p.y, z + 0.5)
    }
  }
  return null
}

// Per tick. Returns true while the escape owns the body.
function tick(bot, ctx, now = Date.now()) {
  const p = bot && bot.entity && bot.entity.position
  if (!ctx || !p || typeof bot.blockAt !== 'function') return false
  const st = ctx.stranded
  if (st && st.mode) {
    // Respawned elsewhere, or landed (support under the feet: a dug block
    // with the body not yet dropped is still mid-descent): done.
    if (st.forced) {
      // h0lo.82: a forced descent ends on a respawn, near the target's level, or after a step-off lands.
      if (st.mode !== 'dig' && !supported(bot, p)) st.fell = true
      if (st.ledgeY != null && p.y < st.ledgeY && bot.entity.onGround) st.fell = true
      if (Math.hypot(p.x - st.x, p.z - st.z) > FORCE_RESPAWN || (supported(bot, p) && (p.y <= st.groundY + 2 || st.fell)) ||
        (st.fell && wet(cell(bot, Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))))) { finish(bot, ctx, 'done', now); return false }
    } else if (Math.hypot(p.x - st.x, p.z - st.z) > 4 || (supported(bot, p) && !elevated(bot, p))) { finish(bot, ctx, 'done', now); return false }
    st.y = p.y
    if (now - st.modeAt > MODE_MS) {
      if (st.mode === 'fall') { finish(bot, ctx, 'gave-up', now); return false }
      enter(bot, ctx, st, st.mode === 'dig' ? 'drop' : 'fall', now)
    }
    drive(bot, ctx, st, p, now)
    return true
  }
  if (staleRecovery(bot, ctx, p, now)) return false
  const moved = !st ||Math.abs(p.x - st.x) + Math.abs(p.y - st.y) + Math.abs(p.z - st.z) > MOVE_EPS
  if (moved) { ctx.stranded = { x: p.x, y: p.y, z: p.z, since: now, mode: null }; return false }
  if (now - st.since < STILL_MS || (st.prepYields >= 3 && !elevated(bot, p))) {
    if (ctx.lastPathStatus === 'noPath' && ctx.lastGoalKey && st.failedGoal !== ctx.lastGoalKey) {
      st.failedGoal = ctx.lastGoalKey
      st.failures = (st.failures || 0) + 1
    } else if (!(st.prepYields >= 3)) return false
    if (Math.max(st.failures || 0, st.prepYields || 0) < 3 || now - st.since < 30000 || now < st.retryAt) return false
    const target = prepLanding(bot, ctx, p)
    if (!target) return false
    st.prepYields = 0
    st.retryAt = now + 15000
    bot.pathfinder?.setGoal?.(null)
    ctx.lastGoalKey = ''
    Promise.resolve().then(() => bot.lookAt(target, true)).then(() => {
      if (ctx.stranded !== st || !prepLanding(bot, ctx, bot.entity.position)?.equals(target)) return
      console.log('stranded prep step to grade')
      bot.setControlState?.('sprint', false)
      controls(bot, true)
      st.pulse = setTimeout(() => controls(bot, false), 250)
    }).catch(() => { /* bridge best-effort */ })
    return true
  }
  if (!elevated(bot, p)) return false
  try { if (bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') bot.pathfinder.setGoal(null) } catch (_) { /* body best-effort */ }
  ctx.lastGoalKey = ''
  ctx.recovery = null // the pillar episode that put it here is over
  enter(bot, ctx, st, 'dig', now)
  drive(bot, ctx, st, p, now)
  return true
}

// h0lo.82: the unstick ladder found every route to a target far below noPath
// (perched on a roof or tower top): descend now — dig own blocks under the
// feet, else walk to the roof edge and drop (water / short drop first, else
// accept the fall). False when one is running or a forced one just failed here.
function force(bot, ctx, groundY, now = Date.now()) {
  const p = bot && bot.entity && bot.entity.position
  if (!ctx || !p || typeof bot.blockAt !== 'function' || (ctx.stranded && ctx.stranded.mode) || ctx.strandedForceFailUntil > now) return false
  try { if (bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') bot.pathfinder.setGoal(null) } catch (_) { /* body best-effort */ }
  ctx.lastGoalKey = ''
  ctx.stranded = { x: p.x, y: p.y, z: p.z, since: now, mode: null, forced: true, groundY }
  enter(bot, ctx, ctx.stranded, 'dig', now)
  return true
}

// h0lo.54: any recover episode (one ctx.recovery record) alive STILL_MS on
// any terrain is a loop: stuck detection is off under it. Release it and fail
// the step so the menu picks other work. Elevated bodies keep the escape above.
function staleRecovery(bot, ctx, p, now) {
  const rec = ctx.recovery
  if (!rec || typeof rec !== 'object') return false
  if (typeof rec.watchSince !== 'number') { rec.watchSince = now; rec.watchGen = stepGen(ctx); return false }
  if (now - rec.watchSince < STILL_MS || elevated(bot, p)) return false
  console.log(`recover watchdog action=${rec.action} source=${rec.source || '-'} step=${ctx.step || '-'} secs=${Math.round((now - rec.watchSince) / 1000)} outcome=released`)
  ctx.recovery = null
  ctx.stuck = null
  ctx.stuckTicks = 0 // no instant re-raise before the arbiter reads the failure
  ctx.stuckResets = 0
  try { if (bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') bot.pathfinder.setGoal(null) } catch (_) { /* body best-effort */ }
  try { if (typeof bot.clearControlStates === 'function') bot.clearControlStates() } catch (_) { /* body best-effort */ }
  ctx.lastGoalKey = ''
  // Only the step instance that owned the episode, and only if still unfinished.
  if (ctx.step && !isFinished(ctx.stepStatus)) stepFailed(ctx, 'recover-no-progress', rec.watchGen)
  return true
}

function drive(bot, ctx, st, p, now) {
  if (st.mode === 'dig') {
    const previous = st.ledge
    st.ledge = null
    if (st.digging) return
    if (st.forced && st.dugOk) { st.dugOk = false; st.modeAt = now } // a long own shaft keeps digging
    const b = cell(bot, Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z))
    if (!solid(b)) {
      if (st.forced && air(b)) {
        st.ledge = ledgeStep(bot, p)
        if (previous && st.ledge?.equals(previous)) {
          st.ledge = previous // keep a pending bridge turn valid across ticks
          if (!st.turning) void stepOff(bot, ctx, st, previous)
        }
      }
      return
    }
    // Only our own scaffold is dug (never a player's column); anything else drops.
    let deny = null
    try {
      const util = require('./behaviours/util')
      deny = !util.isOwnPlaced(ctx, b) ? 'not-own' : util.protectedReason(bot, b, ctx)
    } catch (_) { deny = 'protected' }
    if (deny || typeof bot.dig !== 'function') { enter(bot, ctx, st, 'drop', now); return drive(bot, ctx, st, p, now) }
    st.digging = true
    Promise.resolve().then(() => bot.dig(b, true)).then(() => { st.dugOk = true }).catch(() => { st.digFails = (st.digFails || 0) + 1; if (st.digFails >= 3 && st.mode === 'dig') enter(bot, ctx, st, 'drop', now) }).finally(() => { st.digging = false })
    return
  }
  const side = bestSide(bot, p, st.forced ? REACH : 1)
  // A forced route retry on a fleet roof can fire after seconds, long
  // before the last-resort pillar escape. Yield to another route instead.
  if (st.forced && ctx.castle?.fleetProject && side && !side.safe) {
    finish(bot, ctx, 'unsafe-drop', now)
    return
  }
  if (st.mode === 'drop' && (!side || !side.safe)) { enter(bot, ctx, st, 'fall', now) }
  if (!side) return // walled in at feet level: nothing to step onto; the mode budget ends it
  // Walk only once facing the chosen side (the v2 turn is an async bridge call).
  Promise.resolve().then(() => bot.lookAt(new Vec3(side.sx + 0.5, Math.floor(p.y), side.sz + 0.5), true))
    .then(() => { if (ctx.stranded === st && st.mode !== 'dig') controls(bot, true) })
    .catch(() => { /* body best-effort */ })
}

module.exports = { tick, force, elevated, bestSide, STILL_MS, BACKOFF_MS, MODE_MS }
