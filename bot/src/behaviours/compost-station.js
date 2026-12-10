'use strict'

const Vec3 = require('vec3')
const blueprint = require('../castle')
const records = require('../fleet-composter-record')
const walls = require('../fleet-access-record')
const caps = require('../fleet-cap-permit')
const stance = require('../fleet-stone-stance')
const { stepGen } = require('../step')
const { storageSupport } = require('./field-storage')
const { INTERACT_REACH, invItems } = require('./packroom')
const { CLEAR_FLORA, isOwnComposter, isOwnStoragePlacement } = require('./util')
const { active, hasOrganicSurplus, plain, prepareComposting } = require('./compost')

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
  if (castle.onDoorPath(st, at.x, at.z)) return false
  const p = bot.entity.position.floored()
  const feet = bot.blockAt(p)
  const covered = CLEAR_FLORA.has(feet?.name) && feet.boundingBox === 'empty' && feet.shapes?.length === 0 &&
    String(feet.getProperties?.()?.waterlogged) !== 'true'
  if (!dry(bot.blockAt(p.minus(UP))) || (!AIR.has(feet?.name) && !covered) ||
      !AIR.has(bot.blockAt(p.plus(UP))?.name)) return false
  const access = walls.snapshot(bot, st), permit = caps.read(bot, st)
  if (access.error || permit?.error) return false
  const reserved = q => access.reserved.has(xyz(q)) || permit?.columns.has(`${q.x},${q.z}`)
  return ![at.minus(UP), at, at.plus(UP), p, p.plus(UP)].some(reserved) &&
    !castle.savedEstateDeny(bot, ctx, at, {})
}

function placement(bot, ctx, st, at) {
  if (!near(bot, at)) return null
  const floor = storageSupport(bot, ctx, at)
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

async function provision(bot, ctx, st, bank, at, floor, previous, planOf, plan, gen) {
  attempted.set(ctx, gen)
  const record = records.claim(bot, st, previous, {
    bank: bank.position, bankState: bank.stateId, at, floorState: floor.stateId,
  })
  if (!record) return
  const pose = bot.entity.position.clone()
  let sent = false
  const allowed = () => ctx.stockpileInFlight && active(bot, ctx, gen) && ctx.castle === st &&
    bot.entity.position.distanceTo(pose) < 0.1 && hasOrganicSurplus(bot, planOf(bot, ctx)) &&
    bankBlock(bot, bank.position)?.stateId === record.bankState &&
    placement(bot, ctx, st, at)?.stateId === record.floorState && !!records.pending(bot, st, record)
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
    if (sent && isOwnComposter(bot, ctx, bot.blockAt(at)) && records.finish(bot, st, record, 'placed')) {
      console.log('compost station confirmed')
    }
  } catch (_) { /* release only an unsent click; ambiguous placement stays pending */ } finally {
    if (!sent) records.finish(bot, st, record, 'cancelled')
  }
}

function prepareSharedCompost(bot, ctx, bankAt, planOf) {
  const gen = stepGen(ctx), st = ctx.castle
  if (!st?.fleetId || !active(bot, ctx, gen) || typeof bot.canSeeBlock !== 'function') return null
  const bank = vec(bankAt)
  if (!blueprint.onSite(st, bank, 16, 8)) return null
  const b = bankBlock(bot, bank), state = records.snapshot(bot, st)
  if (!b || state.error) return null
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
      return prepareComposting(bot, ctx, planOf, { at, allowed })
    }
    records.retire(bot, st, last)
    const current = records.snapshot(bot, st)
    if (current.last?.claim.id !== last.claim.id || current.last.status !== 'retired') return null
    last = current.last
  }
  if (attempted.get(ctx) === gen || !isOwnStoragePlacement(bot, ctx, b) || !hasOrganicSurplus(bot, planOf(bot, ctx)) ||
      typeof bot.placeBlock !== 'function' || typeof bot.equip !== 'function') return null
  const target = OFFSETS.map(([x, z]) => bank.offset(x, 0, z)).find(p => placement(bot, ctx, st, p))
  if (!target) return null
  const carried = invItems(bot).some(item => item.name === 'composter' && plain(item))
  const plan = carried ? null : funding(bot, ctx, planOf)
  if (!carried && !plan) return null
  const floor = placement(bot, ctx, st, target)
  return floor && (() => provision(bot, ctx, st, b, target, floor, last, planOf, plan, gen))
}

module.exports = { prepareSharedCompost }
