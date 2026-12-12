'use strict'

const { Vec3 } = require('vec3')
const { cellOccupied, cellOccupiedByMob, cellOccupiedByPlayer } = require('../cell-occupancy')
const castle = require('../castle')
const { inFieldAt } = require('../farm-plan')
const litter = require('../litter')
const { stepGen } = require('../step')
const { blocksAccess } = require('./placesafe')
const { denyReason, isWetDigName, protectedReason } = require('./util')

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
const SOIL = new Set(['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium'])
const SUPPORT = new Set([...SOIL, 'stone', 'granite', 'diorite', 'andesite', 'deepslate', 'tuff'])
const RUN_MS = 8500
const BACK_OFF_MS = 1600
const CHECK_MS = 100

const air = block => /^(air|cave_air|void_air)$/.test(block?.name)
const enoughAir = bot => bot.oxygenLevel == null || bot.oxygenLevel > 10
const safeToAct = (bot, ctx) => !ctx.paused && !ctx.breath && !ctx.retreat && !ctx.unstickNoEdit && enoughAir(bot)

function waterSurface(bot, allowBob) {
  const ent = bot.entity
  const p = ent?.position
  if (![p?.x, p?.y, p?.z].every(Number.isFinite)) return null
  const feet = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  const wetFeet = bot.blockAt(feet)?.name === 'water'
  if (wetFeet && air(bot.blockAt(feet.offset(0, 1, 0)))) return feet
  // Dropping pathfinder's jump can sink the body a block. Its last jump
  // can also briefly lift the feet above the same surface.
  if (!allowBob) return null
  const next = feet.offset(0, wetFeet ? 1 : -1, 0)
  if ((!wetFeet && (ent.onGround || p.y - feet.y > 0.25)) || bot.blockAt(next)?.name !== 'water') return null
  return air(bot.blockAt(next.offset(0, 1, 0))) ? next : null
}

function lavaAtSurface(bot, surface) {
  return SIDES.some(dir => {
    const side = surface.plus(dir)
    return /^(?:flowing_)?lava$/.test(bot.blockAt(side)?.name) ||
      /^(?:flowing_)?lava$/.test(bot.blockAt(side.offset(0, 1, 0))?.name)
  })
}

function onSurface(bot, plan) {
  // A ladder attempt starts with exposed water at its feet. Once under
  // way, keep the same surface anchor when the back-off briefly dips.
  const surface = waterSurface(bot, true)
  if (!surface) return false
  const start = plan.bank.minus(plan.dir)
  return (surface.equals(start) || (plan.kind === 'ladder' && surface.equals(start.minus(plan.dir)))) &&
    !lavaAtSurface(bot, surface)
}

function safeCell(bot, ctx, p, ignoreSelf = false) {
  const { x, y, z } = p
  return !litter.planned(ctx, p, null) && !castle.yardRing(ctx.castle, p) && !castle.yardRing(ctx.castleShelf, p) &&
    !castle.inCastleApron(ctx, p) && !inFieldAt(ctx.farmBuild, p) &&
    !blocksAccess(bot, x, y, z) && !cellOccupiedByPlayer(bot, x, y, z, ignoreSelf) && !cellOccupiedByMob(bot, x, y, z)
}

function fluidFree(bot, pos) {
  const block = bot.blockAt(pos)
  return !!block && !isWetDigName(block.name) && !/^(?:flowing_)?(?:lava|water)$/.test(block.name) &&
    block.getProperties?.()?.waterlogged !== true
}

function readEdit(bot, ctx, plan, offering = false) {
  const ref = bot.blockAt(plan.bank)
  if (!SUPPORT.has(ref?.name) || protectedReason(bot, ref, ctx) || !safeCell(bot, ctx, plan.bank)) return null
  const cap = plan.bank.offset(0, 1, 0)
  const lip = bot.blockAt(cap)
  if (!air(bot.blockAt(cap.offset(0, 1, 0)))) return null
  if (plan.kind === 'ladder') {
    const water = plan.bank.minus(plan.dir)
    if (!air(lip) || bot.blockAt(water)?.name !== 'water' || !air(bot.blockAt(water.offset(0, 1, 0))) ||
        !safeCell(bot, ctx, water, offering) || (!offering && cellOccupied(bot, water.x, water.y, water.z))) return null
    return ref
  }
  const behind = cap.plus(plan.dir)
  if (!SOIL.has(lip?.name) || !Number.isSafeInteger(lip.stateId) || !safeCell(bot, ctx, cap) ||
      !safeCell(bot, ctx, cap.offset(0, 1, 0)) || denyReason(bot, lip, ctx) ||
      !air(bot.blockAt(cap.offset(0, 2, 0))) ||
      SIDES.some(dir => !fluidFree(bot, cap.plus(dir)) || !fluidFree(bot, cap.plus(dir).offset(0, 1, 0))) ||
      !SUPPORT.has(bot.blockAt(behind)?.name) || !air(bot.blockAt(behind.offset(0, 1, 0))) ||
      !air(bot.blockAt(behind.offset(0, 2, 0))) || !bot.canDigBlock(lip)) return null
  return lip
}

// Surface starts only, and only for a live goal across the bank. Bare
// Mineflayer cannot mount this lip on Paper; the ladder must be carried.
// Native Java can already mount a one-block bank, so only a two-block lip
// needs the single soil dig there.
function findBankStep(bot, ctx, goal) {
  if (!safeToAct(bot, ctx) || typeof bot.blockAt !== 'function' || typeof bot.lookAt !== 'function' ||
      typeof bot.setControlState !== 'function' || ![goal?.x, goal?.y, goal?.z].every(Number.isFinite)) return null
  const native = process.env.BOT_BODY === 'baritone'
  const feet = waterSurface(bot, native)
  if (!feet || goal.y < feet.y + 1 || goal.y > feet.y + 3) return null
  if (lavaAtSurface(bot, feet)) return null
  if (native && (!bot.supportsGuardedDig || !bot.game?.dimension || typeof bot.dig !== 'function' ||
      typeof bot.canDigBlock !== 'function')) return null
  const item = native ? null : bot.inventory?.items?.().find(item => item.name === 'ladder' && item.count > 0)
  if (!native && (!item || typeof bot.equip !== 'function' || typeof bot.placeBlock !== 'function' ||
      typeof bot._placeBlockWithOptions !== 'function')) return null
  const dx = goal.x + 0.5 - bot.entity.position.x
  const dz = goal.z + 0.5 - bot.entity.position.z
  const dirs = SIDES.filter(dir => dx * dir.x + dz * dir.z >= Math.max(1, Math.abs(dx * dir.z - dz * dir.x)))
  for (const dir of dirs) {
    const plan = { bank: feet.plus(dir), dir, kind: native ? 'dig' : 'ladder', item }
    // The bot initially occupies the future ladder cell. Check that cell
    // at placement after backing off, when the full occupancy guard applies.
    if (readEdit(bot, ctx, plan, true)) return plan
  }
  return null
}

function gap(bot, plan) {
  const p = bot.entity.position
  return (plan.bank.x + 0.5 - p.x) * plan.dir.x + (plan.bank.z + 0.5 - p.z) * plan.dir.z - 0.5
}

const pause = () => new Promise(resolve => setTimeout(resolve, CHECK_MS))

async function execute(bot, ctx, st, live) {
  const { plan } = st
  const aim = plan.bank.offset(0.5, 0, 0.5)
  aim.y = bot.entity.position.y + (bot.entity.eyeHeight || 1.62)
  await bot.lookAt(aim, true)
  if (!live() || !onSurface(bot, plan)) return 'failed:preempted'
  if (plan.kind === 'ladder') {
    const backUntil = Date.now() + BACK_OFF_MS
    st.drive('back', true)
    while (live() && onSurface(bot, plan) && gap(bot, plan) < 1.15 && Date.now() < backUntil) await pause()
    if (!live()) return 'failed:preempted'
    st.drive('back', false)
    if (gap(bot, plan) < 1.15) return 'failed:no-progress'
    await bot.equip(plan.item, 'hand')
  }
  if (!live() || !onSurface(bot, plan)) return 'failed:preempted'
  const ref = readEdit(bot, ctx, plan)
  if (!ref) return 'failed:protected'
  if (plan.kind === 'ladder') {
    if (bot.heldItem?.name !== 'ladder') return 'failed:no-kit'
    const face = plan.dir.scaled(-1)
    await bot.lookAt(ref.position.offset(0.5 + face.x * 0.5, 0.5, 0.5 + face.z * 0.5), true)
    const canPlace = () => live() && onSurface(bot, plan) && bot.heldItem?.name === 'ladder' &&
      gap(bot, plan) >= 1.15 && readEdit(bot, ctx, plan)?.stateId === ref.stateId
    if (!canPlace()) return 'failed:protected'
    st.edited = true
    await bot.placeBlock(ref, face, { guardedPlacement: true, canPlace })
    if (!live()) return 'failed:preempted'
    if (bot.blockAt(plan.bank.minus(plan.dir))?.name !== 'ladder') return 'failed:place-error'
  } else {
    const canDig = () => live() && onSurface(bot, plan) && readEdit(bot, ctx, plan)?.stateId === ref.stateId
    let dug = null
    st.digTarget = ref
    st.edited = true
    void bot.dig(ref, true, plan.dir.scaled(-1), canDig, {
      dimension: bot.game.dimension, expectedStateId: ref.stateId, consume: canDig,
    }).then(() => { dug = true }, () => { dug = false })
    while (dug === null && live()) await pause()
    if (!live()) return 'failed:preempted'
    if (!dug || !air(bot.blockAt(ref.position))) return 'failed:no-progress'
  }
  aim.y = bot.entity.position.y + (bot.entity.eyeHeight || 1.62)
  await bot.lookAt(aim, true)
  if (!live()) return 'failed:preempted'
  st.drive('forward', true)
  st.drive('jump', true)
  while (live()) {
    const ent = bot.entity
    if (ent.onGround && !ent.isInWater && ent.position.y >= plan.bank.y + 1 && gap(bot, plan) < -0.3) return 'done'
    await pause()
  }
  return 'failed:no-progress'
}

function bankStepRun(bot, ctx) {
  const rec = ctx.recovery
  if (!rec.st) {
    const plan = findBankStep(bot, ctx, ctx.stuck?.goal)
    if (!plan) return 'failed:no-step'
    const st = rec.st = { plan, until: Date.now() + RUN_MS, outcome: 'running' }
    const owner = ctx.body?.owner
    const dimension = bot.game?.dimension
    const gen = stepGen(ctx)
    const sameDriver = () => ctx.recovery === rec && rec.st === st && ctx.body?.owner === owner
    const keys = new Set()
    st.drive = (key, enabled) => {
      if (enabled) keys.add(key)
      else keys.delete(key)
      bot.setControlState(key, enabled)
    }
    st.stop = () => {
      // Body hand-offs already clear controls. With the same driver, an
      // order, timeout or generation change still needs to release ours.
      // A watchdog can also clear the episode without replacing its driver.
      if (sameDriver() || (!ctx.recovery && ctx.body?.owner === owner)) {
        for (const key of keys) bot.setControlState(key, false)
      }
      keys.clear()
      // The bridge retains the exact block object for this dig. A late
      // cancel must leave a successor's dig alone.
      if (st.digTarget && bot.targetDigBlock === st.digTarget) bot.stopDigging?.()
    }
    st.live = () => sameDriver() && bot.game?.dimension === dimension && stepGen(ctx) === gen &&
      !ctx.paused && !ctx.breath && !ctx.retreat && !ctx.unstickNoEdit && enoughAir(bot) &&
      st.outcome === 'running' && Date.now() < st.until
    void execute(bot, ctx, st, st.live).then(result => { st.outcome = result }, () => { st.outcome = 'failed:no-progress' })
      .finally(st.stop)
  }
  const st = rec.st
  if (st.outcome !== 'running') return st.outcome
  if (st.live()) return 'running'
  st.stop()
  st.outcome = 'failed:no-progress'
  return st.outcome
}

module.exports = { findBankStep, bankStepRun }
