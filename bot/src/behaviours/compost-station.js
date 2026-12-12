'use strict'

const Vec3 = require('vec3')
const blueprint = require('../castle')
const records = require('../fleet-composter-record')
const walls = require('../fleet-access-record')
const caps = require('../fleet-cap-permit')
const stance = require('../fleet-stone-stance')
const { stepGen, isFinished } = require('../step')
const { storageSupport } = require('./field-storage')
const { INTERACT_REACH, invItems, capacitySlots, withChest, ordinaryStorageWork } = require('./packroom')
const { CLEAR_FLORA, NATURAL_SOLID, inHouseFootprint, isOwnComposter, isOwnStoragePlacement } = require('./util')
const { blocksAccess } = require('./placesafe')
const { active, hasOrganicSurplus, plain, plainLeaves, prepareComposting } = require('./compost')

const AIR = new Set(['air', 'cave_air', 'void_air'])
const HAZARDS = new Set(['magma_block', 'cactus', 'campfire', 'soul_campfire', 'powder_snow'])
const OFFSETS = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 0], [0, 2], [-2, 0], [0, -2]]
const UP = new Vec3(0, 1, 0)
const attempted = new WeakMap()
const xyz = p => [p.x, p.y, p.z].join(',')
const vec = p => new Vec3(p.x, p.y, p.z)
const dry = b => stance.fullBlock(b) && Number.isSafeInteger(b.stateId) &&
  !HAZARDS.has(b.name) && String(b.getProperties?.()?.waterlogged) !== 'true'
const near = (bot, p) => bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) <= INTERACT_REACH

function bankBlock(bot, p) {
  const b = bot.blockAt(p)
  return b?.name === 'chest' && Number.isSafeInteger(b.stateId) && near(bot, p) && bot.canSeeBlock(b) ? b : null
}

function stationSpace(bot, ctx, st, at) {
  const castle = require('./castle')
  if (st && castle.onDoorPath(st, at.x, at.z)) return false
  const p = bot.entity.position.floored()
  const feet = bot.blockAt(p)
  const covered = CLEAR_FLORA.has(feet?.name) && feet.boundingBox === 'empty' && feet.shapes?.length === 0 &&
    String(feet.getProperties?.()?.waterlogged) !== 'true'
  if (!dry(bot.blockAt(p.minus(UP))) || (!AIR.has(feet?.name) && !covered) ||
      !AIR.has(bot.blockAt(p.plus(UP))?.name)) return false
  if (!st) return true
  const access = walls.snapshot(bot, st), permit = caps.read(bot, st)
  if (access.error || permit?.error) return false
  const reserved = q => access.reserved.has(xyz(q)) || permit?.columns.has(`${q.x},${q.z}`)
  return ![at.minus(UP), at, at.plus(UP), p, p.plus(UP)].some(reserved) &&
    !castle.savedEstateDeny(bot, ctx, at, {})
}

// Only use spare utility cells in the residence plan. Field storage
// deliberately excludes the entire house, including its utility cells.
function homeSupport(bot, ctx, at) {
  const home = ctx.home
  if (!home?.built || !home.site || home.kind === 'castle' || !inHouseFootprint(home, at) ||
      blueprint.anyCastle(ctx, c => blueprint.inFootprint(c, at))) return null
  const r = require('../residence').of(home)
  const matches = s => vec(home.site).offset(s.dx, s.dy ?? 0, s.dz).equals(at)
  if (!r.chest(home).some(matches) || r.lights(home).some(matches) ||
      blocksAccess(bot, at.x, at.y, at.z) || !AIR.has(bot.blockAt(at)?.name) ||
      !AIR.has(bot.blockAt(at.plus(UP))?.name)) return null
  const floor = bot.blockAt(at.minus(UP))
  return NATURAL_SOLID.has(floor?.name) ? floor : null
}

function placement(bot, ctx, st, at) {
  if (!near(bot, at)) return null
  const floor = st ? storageSupport(bot, ctx, at) : homeSupport(bot, ctx, at)
  if (!dry(floor) || !stance.seesFace(bot, bot.entity.position, at.minus(UP), UP) || !stationSpace(bot, ctx, st, at)) return null
  const flat = require('./flat')
  if ([at, at.plus(UP)].some(q => flat.threatenedSelf(bot, q.x, q.y, q.z) ||
      flat.threatenedByPlayer(bot, q.x, q.y, q.z) || flat.cellOccupiedByMob(bot, q.x, q.y, q.z))) return null
  return floor
}

function materials(bot, name) {
  const stacks = invItems(bot).filter(item => item.name === name)
  return stacks.every(plain) ? stacks.reduce((sum, item) => sum + item.count, 0) : 0
}

function funding(bot, ctx, planOf) {
  const table = require('./craftany').standingTable(bot, ctx)
  const craft = require('./craft')
  if (!table || !craft.tableUsable(bot, table.block, table.pos) || typeof bot.recipesAll !== 'function') return null
  const registry = bot.registry.itemsByName
  const recipes = name => bot.recipesAll(registry[name]?.id, null, table.block) || []
  const bankable = name => planOf(bot, ctx).filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0)
  for (const recipe of recipes('composter')) {
    const input = recipe.delta?.filter(item => item.count < 0)
    if (input?.length !== 1 || input[0].count !== -7) continue
    const slab = bot.registry.items?.[input[0].id]?.name
    const plank = slab?.replace(/_slab$/, '_planks')
    if (!slab?.endsWith('_slab') || !registry[plank]) continue
    const held = materials(bot, slab)
    if (held >= 7 && bankable(slab) >= 7) return { table, recipe, slab, quantity: 0 }
    // A named or otherwise customized slab makes this variant ineligible.
    if (invItems(bot).some(item => item.name === slab && !plain(item)) || bankable(slab) < held) continue
    const slabs = recipes(slab).find(r => r.result.count === 6 && r.delta?.filter(i => i.count < 0).length === 1 &&
      r.delta.some(i => i.id === registry[plank].id && i.count === -3))
    const quantity = Math.ceil((7 - held) / 6)
    if (slabs && Math.min(materials(bot, plank), bankable(plank)) >= 3 * quantity) return { table, recipe, slab, plank, slabs, quantity }
  }
  return null
}

async function provision(bot, ctx, st, bank, at, floor, previous, planOf, plan, gen, hasInput) {
  attempted.set(ctx, gen)
  const proposal = { bank: bank.position, bankState: bank.stateId, at, floorState: floor.stateId }
  const shared = !!st?.fleetId
  const record = shared ? records.claim(bot, st, previous, proposal) : proposal
  if (!record) return
  const pose = bot.entity.position.clone()
  const home = ctx.home
  let sent = false
  const allowed = () => ctx.stockpileInFlight && active(bot, ctx, gen) &&
    (st ? ctx.castle === st && !st.parked && (shared || records.same(st.siteChest, bank.position))
      : ctx.home === home && records.same(home.chest, bank.position)) &&
    bot.entity.position.distanceTo(pose) < 0.1 && hasInput() &&
    bankBlock(bot, bank.position)?.stateId === record.bankState &&
    isOwnStoragePlacement(bot, ctx, bot.blockAt(bank.position)) &&
    placement(bot, ctx, st, at)?.stateId === record.floorState &&
    (shared ? !!records.pending(bot, st, record) : localSpace(bot, ctx, st, bank.position))
  const carried = () => invItems(bot).find(item => item.name === 'composter' && plain(item))
  const available = name => Math.min(materials(bot, name),
    planOf(bot, ctx).filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0))
  try {
    if (!allowed()) return
    if (!carried() && plan) {
      const { table, slabs, quantity, slab, plank, recipe } = plan
      const craft = require('./craft')
      const tableHeld = () => allowed() && craft.tableUsable(bot, bot.blockAt(table.pos), table.pos)
      const opts = { ctx, keepInventory: true }
      if (quantity > 0) {
        const valid = () => tableHeld() && available(plank) >= 3 * quantity
        if (!valid()) return
        await craft.safeCraft(bot, slabs, quantity, table.block, { ...opts, item: slab, active: valid })
      }
      const valid = () => tableHeld() && available(slab) >= 7
      if (!valid()) return
      await craft.safeCraft(bot, recipe, 1, table.block, { ...opts, item: 'composter', active: valid })
    }
    const item = carried()
    if (!item || !allowed()) return
    await bot.equip(item, 'hand')
    if (!allowed()) return
    const below = placement(bot, ctx, st, at)
    if (!below || below.stateId !== record.floorState) return
    await bot.placeBlock(below, UP, { canPlace: () => {
      const held = bot.heldItem
      if (!allowed() || held?.name !== 'composter' || !plain(held)) return false
      sent = true
      return true
    } })
    if (sent && isOwnComposter(bot, ctx, bot.blockAt(at)) && (!shared || records.finish(bot, st, record, 'placed'))) {
      console.log('compost station confirmed')
    }
  } catch (_) { /* release only an unsent click; ambiguous placement stays pending */ } finally {
    if (shared && !sent) records.finish(bot, st, record, 'cancelled')
  }
}

function candidates(ctx, st, bank) {
  if (st) return OFFSETS.map(([x, z]) => bank.offset(x, 0, z))
  const home = ctx.home
  return require('../residence').of(home).chest(home).map(s => vec(home.site).offset(s.dx, s.dy, s.dz))
}

function localSpace(bot, ctx, st, bank) {
  return candidates(ctx, st, bank).every(p => {
    const b = bot.blockAt(p)
    return b && b.name !== 'composter'
  })
}

function prepareSharedCompost(bot, ctx, bankAt, planOf, chest) {
  const gen = stepGen(ctx)
  if (!active(bot, ctx, gen, chest?.window) || typeof bot.canSeeBlock !== 'function') return null
  const bank = vec(bankAt)
  const homeBank = ctx.home?.built && ctx.home.site && ctx.home.kind !== 'castle' && records.same(ctx.home.chest, bank)
  const st = homeBank ? null : ctx.castle
  if (!homeBank && (!st?.site || st.parked || !blueprint.onSite(st, bank, 16, 8))) return null
  if (st && !st.fleetId && !records.same(st.siteChest, bank)) return null
  const b = bankBlock(bot, bank), state = st?.fleetId ? records.snapshot(bot, st) : {}
  if (!b || state.error) return null
  if (!st?.fleetId && !localSpace(bot, ctx, st, bank)) {
    if (!st) return null // home reuse already ran at stockpile entry
    const at = candidates(ctx, st, bank).find(p => isOwnComposter(bot, ctx, bot.blockAt(p)))
    const allowed = p => ctx.castle === st && !st.parked && records.same(st.siteChest, bank) &&
      isOwnStoragePlacement(bot, ctx, bankBlock(bot, bank)) && isOwnComposter(bot, ctx, bot.blockAt(p)) &&
      stationSpace(bot, ctx, st, p)
    return at && prepareComposting(bot, ctx, planOf, { at, allowed }, chest)
  }
  let last = state.last
  if (last?.status === 'pending') {
    records.expire(bot, st, last)
    return null
  }
  if (last?.status === 'placed') {
    const at = vec(last.claim.at)
    const live = bot.blockAt(at)
    if (!live) return null
    if (live.name === 'composter') {
      const allowed = p => {
        const now = records.snapshot(bot, st).last
        if (ctx.castle !== st || now?.status !== 'placed' || now.claim.id !== last.claim.id || !records.same(p, at)) return false
        if (bot.blockAt(at)?.name !== 'composter') { records.retire(bot, st, now); return false }
        return records.same(bank, now.claim.bank) && bankBlock(bot, bank)?.stateId === now.claim.bankState &&
          bot.blockAt(at.minus(UP))?.stateId === now.claim.floorState && stationSpace(bot, ctx, st, at)
      }
      return prepareComposting(bot, ctx, planOf, { at, allowed }, chest)
    }
    records.retire(bot, st, last)
    const current = records.snapshot(bot, st)
    if (current.last?.claim.id !== last.claim.id || current.last.status !== 'retired') return null
    last = current.last
  }
  const hasInput = chest?.valid || (() => hasOrganicSurplus(bot, planOf(bot, ctx)))
  if (attempted.get(ctx) === gen || !isOwnStoragePlacement(bot, ctx, b) || !hasInput() ||
      typeof bot.placeBlock !== 'function' || typeof bot.equip !== 'function') return null
  const target = candidates(ctx, st, bank).find(p => placement(bot, ctx, st, p))
  if (!target) return null
  const carried = invItems(bot).some(item => item.name === 'composter' && plain(item))
  const plan = carried ? null : funding(bot, ctx, planOf)
  if (!carried && !plan) return null
  const floor = placement(bot, ctx, st, target)
  return floor && (() => provision(bot, ctx, st, b, target, floor, last, planOf, plan, gen, hasInput))
}

// Piggyback on an ordinary deposit. Capture ownership before opening and
// recheck it at the bridge click, including after any Baritone pause.
async function bankWithLeaves(bot, ctx, deposit, at, planOf) {
  const gen = stepGen(ctx)
  let bank, stateId
  const noLeaves = () => !invItems(bot).some(item => item.name.endsWith('_leaves'))
  const owned = () => {
    const b = bankBlock(bot, bank)
    return b?.stateId === stateId && b.getProperties?.()?.type === 'single' && isOwnStoragePlacement(bot, ctx, b)
  }
  try {
    if (!active(bot, ctx, gen) || !noLeaves()) return withChest(bot, ctx, deposit, at)
    bank = vec(at || ctx.home.chest)
    stateId = bankBlock(bot, bank)?.stateId
    if (stateId == null || !owned()) return withChest(bot, ctx, deposit, at)
  } catch (_) { return withChest(bot, ctx, deposit, at) }
  const live = (window = null) => ctx.stockpileInFlight && active(bot, ctx, gen, window) && owned()
  let provision, feed
  const visit = async window => {
    let source, station
    try {
      if (live(window) && window.inventoryStart === 27 && noLeaves()) {
        const item = window.slots.slice(0, 27).find(plainLeaves)
        if (item) {
          const { slot, count, name } = item
          const valid = () => {
            const stack = window.slots[slot]
            return owned() && noLeaves() && plainLeaves(stack) && stack.name === name && stack.count === count
          }
          source = { slot, count, name, valid, window }
          station = prepareComposting(bot, ctx, planOf, null, source) || prepareSharedCompost(bot, ctx, bank, planOf, source)
          // Keep the funding in hand. Only provisioning needs a second open.
          if (typeof station === 'function' && !provision) {
            provision = station
            return
          }
        }
      }
    } catch (_) { station = null }
    const result = await deposit(window)
    if (station?.canFeed) {
      const { slot, name, count, valid } = source
      const canClick = () => live(window) && valid() && capacitySlots(bot) > 0 && station.canFeed()
      try {
        if (canClick()) {
          await bot.clickWindow(slot, 0, 1, window, canClick)
          if (live(window) && !window.slots[slot] &&
              invItems(bot).some(item => plainLeaves(item) && item.name === name && item.count === count)) feed = station.feed
        }
      } catch (_) { /* no retry on ambiguous transfer */ }
    }
    return result
  }
  const open = () => withChest(bot, ctx, visit, bank, () => live(bot.currentWindow), () => live())
  let result = await open()
  if (provision && result.status === 'ok') {
    try { await provision() } catch (_) { /* resume banking */ }
    if (!live()) return { status: 'cancelled' }
    result = await open()
  }
  if (feed && result.status === 'ok' && live()) await feed()
  // Feeding needs a steady pose. Recording the completed bank only needs
  // the same work step to still own the body.
  return ctx.step === 'stockpile' && stepGen(ctx) === gen && !isFinished(ctx.stepStatus) &&
    ctx.body?.owner === 'work' && ordinaryStorageWork(ctx) ? result : { status: 'cancelled' }
}

module.exports = { prepareSharedCompost, bankWithLeaves }
