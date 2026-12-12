'use strict'

const { setTimeout: delay } = require('node:timers/promises')
const blueprint = require('../castle')
const fleetCastle = require('../fleet-castle')
const { isFinished, stepGen } = require('../step')
const { INTERACT_REACH, capacitySlots, invItems, ordinaryStorageWork } = require('./packroom')
const { inHouseFootprint, isOwnComposter } = require('./util')

// Only feed the share released by stockpile's replant reserves.
const EXTRA_SEEDS = new Set(['beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'torchflower_seeds'])
const ORGANIC = new Set([
  ...EXTRA_SEEDS, 'wheat_seeds', 'mangrove_propagule',
  'oak_sapling', 'spruce_sapling', 'birch_sapling', 'jungle_sapling', 'dark_oak_sapling',
  'pale_oak_sapling', 'cherry_sapling', 'acacia_sapling',
  'leaf_litter', 'wildflowers', 'oak_leaves', 'spruce_leaves', 'birch_leaves',
  'jungle_leaves', 'acacia_leaves', 'cherry_leaves', 'dark_oak_leaves', 'pale_oak_leaves',
  'mangrove_leaves', 'azalea_leaves', 'flowering_azalea_leaves',
])
const MAX_CLICKS = 6
const FEED_WAIT_MS = 350
const OUTPUT_WAIT_MS = 700
const UNCONFIRMED_RETRY_MS = 5000
const attempts = new WeakMap()

const plain = item => item.hasCustomComponents === false && !item.customName && !item.nbt
const eligible = item => item && ORGANIC.has(item.name) && plain(item) && item.count > 0

function handState(item) {
  if (!item) return null
  return {
    name: item.name, type: item.type, slot: item.slot, count: item.count,
    customName: item.customName || null, hasCustomComponents: item.hasCustomComponents,
  }
}

function sameHand(item, snapshot) {
  const live = handState(item)
  if (!live || !snapshot) return live === snapshot
  return live.name === snapshot.name && live.type === snapshot.type &&
    live.slot === snapshot.slot && live.count === snapshot.count &&
    live.customName === snapshot.customName && live.hasCustomComponents === snapshot.hasCustomComponents
}

function total(bot, name) {
  const items = bot.inventory.items()
  return Array.isArray(items) ? items.reduce((n, item) => n + (item?.name === name ? item.count : 0), 0) : null
}

function active(bot, ctx, gen, window = null) {
  return ordinaryStorageWork(ctx) && ctx.step === 'stockpile' && stepGen(ctx) === gen &&
    !isFinished(ctx.stepStatus) && ctx.body?.owner === 'work' && !ctx.capacityBank &&
    !ctx.retreat && !ctx.breath && !ctx.eatInFlight && !ctx.placeInFlight && !ctx.digInFlight &&
    (bot.currentWindow ?? null) === window && !window?.selectedItem && !bot.inventory?.selectedItem && !bot.isSleeping && !bot.usingHeldItem &&
    bot.game?.gameMode !== 'creative' && bot.entity?.onGround === true && bot.pathfinder?.isMoving() === false
}

function permitted(bot, ctx, at) {
  if (ctx.home?.built && at.y >= ctx.home.site?.y - 1 && inHouseFootprint(ctx.home, at)) return true
  const project = ctx.castle
  return !!project?.site && !!project.fleetId && !project.parked &&
    blueprint.onSite(project, at, 0) && fleetCastle.isCurrent(bot, project)
}

function readLevel(bot, at) {
  const block = bot.blockAt(at)
  if (block?.name !== 'composter' || !Number.isInteger(block.stateId)) return null
  const raw = block.getProperties?.()?.level
  const level = typeof raw === 'string' && /^[0-8]$/.test(raw) ? Number(raw) : raw
  return Number.isInteger(level) && level >= 0 && level <= 8 ? { block, level } : null
}

function usable(bot, ctx, at, shared) {
  const pose = bot.entity.position
  const distance = Math.hypot(pose.x - at.x - 0.5, pose.y + (bot.entity.eyeHeight ?? 1.62) - at.y - 0.5, pose.z - at.z - 0.5)
  if (distance > INTERACT_REACH || (shared && !shared.allowed(at))) return null
  const state = readLevel(bot, at)
  // The footprint authorizes work in the area. The placement ledger
  // separately establishes permission to use this particular station.
  return state && (shared || (permitted(bot, ctx, at) && isOwnComposter(bot, ctx, state.block))) &&
    bot.canSeeBlock(state.block) ? state : null
}

function canCollect(bot, at) {
  const pose = bot.entity.position
  return Math.hypot(pose.x - at.x - 0.5, pose.z - at.z - 0.5) <= 1.15 &&
    Math.abs(pose.y - at.y) <= 0.75 && /^(?:air|cave_air|void_air)$/.test(bot.blockAt(at.offset(0, 1, 0))?.name) &&
    (capacitySlots(bot) > 0 || invItems(bot).some(item =>
      item?.name === 'bone_meal' && plain(item) && item.count < (item.stackSize || 64)))
}

async function observe(bot, at, name, before, level, collecting, alive) {
  const deadline = Date.now() + (collecting ? OUTPUT_WAIT_MS : FEED_WAIT_MS)
  let after, delta
  do {
    if (!alive()) return false
    after = readLevel(bot, at)?.level
    const now = total(bot, name)
    delta = now == null ? null : (now - before) * (collecting ? 1 : -1)
    if (delta && (!collecting || after === 0)) break
    await delay(50)
  } while (Date.now() < deadline)
  if (!collecting && delta === 1 && after === level) {
    // The slot and block updates can arrive separately. Allow one game tick
    // for the level change before the next feed reads it again.
    await delay(50)
    if (!alive()) return false
    after = readLevel(bot, at)?.level
  }
  const confirmed = delta === 1 && (collecting ? after === 0 : after === level || after === level + 1)
  console.log(`compost action=${collecting ? 'collect' : 'feed'} outcome=${confirmed ? 'confirmed' : 'unconfirmed'} ` +
    `consumed=${!collecting && delta === 1 ? 1 : 0} output=${collecting && confirmed ? 1 : 0} ` +
    `level=${level}->${after ?? 'unknown'} freeSlots=${capacitySlots(bot) ?? 'unknown'}`)
  return confirmed
}

function nextInput(bot, plan) {
  const items = invItems(bot).filter(item => eligible(item) && plan.some(p => p.name === item.name && p.count > 0))
  return items.find(item => item.name.endsWith('_leaves')) || items[0]
}

async function compost(bot, ctx, at, depositPlan, attempt, alive, shared) {
  for (let clicks = 0; clicks < MAX_CLICKS && alive(); clicks++) {
    const state = usable(bot, ctx, at, shared)
    if (!state || state.level === 7) return
    const stateId = state.block.stateId
    const collecting = state.level === 8
    const input = !collecting && nextInput(bot, depositPlan(bot, ctx))
    if (collecting ? !canCollect(bot, at) : !input) return
    const { x, y, z } = bot.entity.position
    if (!collecting) await bot.equip(input, 'hand')
    const hand = handState(bot.heldItem)
    if (!collecting && (!eligible(bot.heldItem) || hand.name !== input.name || hand.type !== input.type)) return
    const name = collecting ? 'bone_meal' : input.name
    const before = total(bot, name)
    if (before == null || (before < 1 && !collecting) || !alive()) return
    let sent = false
    let reply
    try {
      reply = await bot.activateBlock(state.block, undefined, undefined, { requirePrimaryUse: true, canActivate: () => {
        const p = bot.entity?.position
        if (!p || !alive() || Math.hypot(p.x - x, p.y - y, p.z - z) >= 0.1 ||
            !sameHand(bot.heldItem, hand) ||
            (!collecting && (!eligible(bot.heldItem) || !depositPlan(bot, ctx).some(p => p.name === name && p.count > 0))) ||
            total(bot, name) !== before ||
            usable(bot, ctx, at, shared)?.block.stateId !== stateId || (collecting && !canCollect(bot, at))) return false
        sent = true
        return true
      } })
    } catch (_) { /* a reply can be lost after the click was sent */ }
    if (!sent || reply?.attempted === false) return
    const confirmed = await observe(bot, at, name, before, state.level, collecting, alive)
    if (!confirmed || reply?.ok !== true || /^(?:fail|pass)\b/i.test(reply.result)) {
      attempt.retryAt = Date.now() + UNCONFIRMED_RETRY_MS
      if (!confirmed) attempt.unconfirmed = { name, before, stateId }
      return
    }
  }
}

function prepareComposting(bot, ctx, depositPlan, shared, chest) {
  const gen = stepGen(ctx)
  const last = attempts.get(ctx)
  if (!active(bot, ctx, gen, chest?.window) || last?.gen === gen || last?.retryAt > Date.now() ||
      (!shared && typeof bot.findBlocks !== 'function') || typeof bot.canSeeBlock !== 'function' ||
      typeof bot.activateBlock !== 'function' || typeof bot.equip !== 'function') return false
  const type = bot.registry?.blocksByName?.composter?.id
  if (!Number.isInteger(type)) return false
  const positions = shared ? [shared.at] : bot.findBlocks({ matching: type, maxDistance: INTERACT_REACH + 1, count: 8 })
  let surplus
  const at = positions.find(p => {
    const state = usable(bot, ctx, p, shared)
    const uncertain = last?.unconfirmed
    if (uncertain && p.equals(last.at) && state?.block.stateId === uncertain.stateId &&
        total(bot, uncertain.name) === uncertain.before) return false
    if (!state || state.level === 7) return false
    if (chest) return state.level < 7
    if (state.level === 8) return canCollect(bot, p)
    return surplus ??= hasOrganicSurplus(bot, depositPlan(bot, ctx))
  })
  if (!at) return false
  const attempt = { gen, at }
  const dimension = bot.game?.dimension
  const alive = () => ctx.stockpileInFlight && bot.game?.dimension === dimension && active(bot, ctx, gen)
  const feed = async () => {
    const drawn = chest?.name || last?.keep
    const before = drawn && total(bot, drawn)
    attempts.set(ctx, attempt)
    try { await compost(bot, ctx, at, depositPlan, attempt, alive, shared) } catch (_) {
      attempt.retryAt = Date.now() + UNCONFIRMED_RETRY_MS
    }
    // Keep a partly consumed draw out of this visit's deposits. A failed
    // feed, missing station or capacity trip always releases it for banking.
    const left = drawn && total(bot, drawn)
    if (!attempt.retryAt && left > 0 && left < before) attempt.keep = drawn
  }
  if (!chest) return feed
  const stateId = usable(bot, ctx, at, shared).block.stateId
  return { feed, canFeed: () => usable(bot, ctx, at, shared)?.block.stateId === stateId }
}

function compostReserve(ctx) {
  const attempt = attempts.get(ctx)
  if (attempt?.keep && ctx.step === 'stockpile' && stepGen(ctx) === attempt.gen && !isFinished(ctx.stepStatus)) return attempt.keep
}

function hasOrganicSurplus(bot, plan) {
  return !!nextInput(bot, plan)
}

const plainLeaves = item => eligible(item) && item.name.endsWith('_leaves')
module.exports = { prepareComposting, compostReserve, hasOrganicSurplus, active, plain, plainLeaves, EXTRA_SEEDS }
