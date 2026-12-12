'use strict'

const { Vec3 } = require('vec3')
const { cellOccupied, cellOccupiedByMob, cellOccupiedByPlayer } = require('../cell-occupancy')
const castle = require('../castle')
const litter = require('../litter')
const { stepGen } = require('../step')
const { blocksAccess } = require('./placesafe')
const { denyReason, protectedReason } = require('./util')

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
const SOIL = new Set(['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium'])
const SUPPORT = new Set([...SOIL, 'stone', 'granite', 'diorite', 'andesite', 'deepslate', 'tuff'])
const RUN_MS = 8500
const BACK_OFF_MS = 1600
const CHECK_MS = 100

const air = block => /^(air|cave_air|void_air)$/.test(block?.name)
const safeToAct = (bot, ctx) => bot.entity?.isInWater === true && !ctx.paused && !ctx.breath && !ctx.retreat &&
  !ctx.unstickNoEdit && (bot.oxygenLevel == null || bot.oxygenLevel > 10)

function safeCell(bot, ctx, p, ignoreSelf = false) {
  const { x, y, z } = p
  return !litter.planned(ctx, p, null) && !castle.yardRing(ctx.castle, p) && !castle.inCastleApron(ctx, p) &&
    !blocksAccess(bot, x, y, z) && !cellOccupiedByPlayer(bot, x, y, z, ignoreSelf) && !cellOccupiedByMob(bot, x, y, z)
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
  if (!SOIL.has(lip?.name) || !safeCell(bot, ctx, cap) || !safeCell(bot, ctx, cap.offset(0, 1, 0)) || denyReason(bot, lip, ctx) ||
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
      ![goal?.x, goal?.y, goal?.z].every(Number.isFinite)) return null
  const p = bot.entity.position
  const feet = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  if (goal.y < feet.y + 1 || bot.blockAt(feet)?.name !== 'water' || !air(bot.blockAt(feet.offset(0, 1, 0)))) return null
  if (SIDES.some(dir => bot.blockAt(feet.plus(dir))?.name === 'lava')) return null
  const native = process.env.BOT_BODY === 'baritone'
  if (native && (!bot.supportsGuardedDig || typeof bot.dig !== 'function' || typeof bot.canDigBlock !== 'function')) return null
  const item = !native && bot.inventory?.items()?.find(item => item.name === 'ladder' && item.count > 0)
  if (!native && (!item || typeof bot._placeBlockWithOptions !== 'function')) return null
  const dx = goal.x + 0.5 - p.x
  const dz = goal.z + 0.5 - p.z
  const dirs = SIDES.map(dir => ({ dir, projection: dx * dir.x + dz * dir.z }))
    .filter(({ projection }) => projection >= 1).sort((a, b) => b.projection - a.projection)
  for (const { dir } of dirs) {
    const plan = { bank: feet.plus(dir), dir, kind: native ? 'dig' : 'ladder', item }
    // The bot initially occupies the future ladder cell. Check that cell
    // at placement after backing off, when the full occupancy guard applies.
    if (readEdit(bot, ctx, plan, true)) return plan
  }
  return null
}

function clearDrive(bot) {
  for (const key of ['back', 'forward', 'jump']) bot.setControlState(key, false)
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
  if (!live() || !safeToAct(bot, ctx)) return 'failed:preempted'
  if (plan.kind === 'ladder') {
    const backUntil = Date.now() + BACK_OFF_MS
    bot.setControlState('back', true)
    while (live() && safeToAct(bot, ctx) && gap(bot, plan) < 1.15 && Date.now() < backUntil) await pause()
    if (!live()) return 'failed:preempted'
    bot.setControlState('back', false)
    if (gap(bot, plan) < 1.15) return 'failed:no-progress'
    await bot.equip(plan.item, 'hand')
  }
  if (!live() || !safeToAct(bot, ctx)) return 'failed:preempted'
  const ref = readEdit(bot, ctx, plan)
  if (!ref) return 'failed:protected'
  if (plan.kind === 'ladder') {
    if (bot.heldItem?.name !== 'ladder') return 'failed:no-kit'
    const face = plan.dir.scaled(-1)
    await bot.lookAt(ref.position.offset(0.5 + face.x * 0.5, 0.5, 0.5 + face.z * 0.5), true)
    const canPlace = () => live() && safeToAct(bot, ctx) && bot.heldItem?.name === 'ladder' &&
      gap(bot, plan) >= 1.15 && readEdit(bot, ctx, plan)?.stateId === ref.stateId
    if (!canPlace()) return 'failed:protected'
    await bot.placeBlock(ref, face, { forceLook: 'ignore', canPlace })
    if (!live()) return 'failed:preempted'
    if (bot.blockAt(plan.bank.minus(plan.dir))?.name !== 'ladder') return 'failed:place-error'
  } else {
    const canDig = () => live() && safeToAct(bot, ctx) && readEdit(bot, ctx, plan)?.stateId === ref.stateId
    let dug = null
    void bot.dig(ref, true, plan.dir.scaled(-1), canDig, {
      dimension: bot.game.dimension, expectedStateId: ref.stateId, consume: canDig,
    }).then(() => { dug = true }, () => { dug = false })
    while (dug === null && live()) await pause()
    // The bridge retains this block object for this exact dig. A late
    // cancellation cannot stop the dig started by the next body owner.
    if (dug === null && bot.targetDigBlock === ref) bot.stopDigging?.()
    if (!live()) return 'failed:preempted'
    if (!dug || !air(bot.blockAt(ref.position))) return 'failed:no-progress'
  }
  aim.y = bot.entity.position.y + (bot.entity.eyeHeight || 1.62)
  await bot.lookAt(aim, true)
  if (!live() || (bot.oxygenLevel != null && bot.oxygenLevel <= 10)) return 'failed:preempted'
  bot.setControlState('forward', true)
  bot.setControlState('jump', true)
  while (live()) {
    const ent = bot.entity
    if (ent.onGround && !ent.isInWater && ent.position.y >= plan.bank.y + 1 && gap(bot, plan) < -0.3) return 'done'
    if (ctx.breath || ctx.retreat || (bot.oxygenLevel != null && bot.oxygenLevel <= 10)) break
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
    st.owns = () => ctx.recovery === rec && rec.st === st && ctx.body?.owner === owner &&
      bot.game?.dimension === dimension && stepGen(ctx) === gen
    const live = () => st.owns() && !ctx.paused && !ctx.breath && !ctx.retreat && !ctx.unstickNoEdit &&
      st.outcome === 'running' && Date.now() < st.until
    void execute(bot, ctx, st, live).then(result => { st.outcome = result }, () => { st.outcome = 'failed:no-progress' })
      .finally(() => { if (st.owns()) clearDrive(bot) })
  }
  const st = rec.st
  if (st.outcome !== 'running') return st.outcome
  if (Date.now() < st.until && st.owns() && !ctx.paused && !ctx.breath && !ctx.retreat && !ctx.unstickNoEdit) return 'running'
  if (st.owns()) clearDrive(bot)
  st.outcome = 'failed:no-progress'
  return st.outcome
}

module.exports = { findBankStep, bankStepRun }
