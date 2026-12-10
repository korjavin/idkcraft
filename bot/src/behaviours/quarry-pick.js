'use strict'

const Vec3 = require('vec3')
const { fullBlock, seesTop } = require('../fleet-stone-stance')
const { terrain } = require('../temporary-egress')
const { isCurrent } = require('../fleet-castle')
const { capacitySlots, ordinaryStorageWork, reserveCorner } = require('./packroom')
const { carried } = require('./toolprep')
const { stationSpot, tableStation, tableUsable, rememberRoadsideTable } = require('./tablespot')
const { fieldSpace } = require('./field-storage')
const { safeCraft, syncInventory } = require('./craft')
const { threatenedSelf } = require('./flat')

const PICK = { kind: 'pickaxe', tier: 0 }
const PICK_ITEM = 'wooden_pickaxe'
const TABLE = 'crafting_table'
const UP = new Vec3(0, 1, 0)
const plain = item => item?.hasCustomComponents === false && !item.nbt && !item.customName && !item.enchants?.length
const count = (bot, name) => bot.inventory.items().reduce((n, item) => n + (item.name === name ? item.count : 0), 0)

function stand(bot, ctx, window, started) {
  if (!bot.supportsGuardedDig || !ordinaryStorageWork(ctx) || ctx.castle?.phase !== 'prep' || ctx.castle.parked ||
      ctx.castle.quarryEntrance || ctx.retreat || ctx.inShelter || ctx.breath || ctx.capacityBank ||
      ctx.home?.ownerRequestedBuild && !ctx.home.built || bot.isSleeping || (bot.currentWindow && bot.currentWindow !== window) ||
      (!started && bot.inventory?.selectedItem) || bot.pathfinder?.goal || bot.entity?.onGround !== true ||
      typeof bot.craft !== 'function' || typeof bot.recipesAll !== 'function' || !isCurrent(bot, ctx.castle)) return null
  const here = terrain.feet(bot), world = terrain.identity(bot)
  if (!here || !world || Math.abs(bot.entity.position.y - here.y) > 0.02) return null
  const contact = terrain.stance(bot, here)
  const floor = bot.blockAt(here.minus(UP))
  return contact && fullBlock(floor) && String(floor.getProperties?.()?.waterlogged) !== 'true' &&
    fieldSpace(bot, ctx)(bot, here, [-1, 0, 1]) ? { contact, world } : null
}

function recipe(bot, result, input, table = null) {
  const entries = Object.entries(input).map(([name, amount]) => [bot.registry.itemsByName[name]?.id, amount])
  const type = bot.registry.itemsByName[result]?.id
  if (!Number.isInteger(type) || entries.some(([id]) => !Number.isInteger(id))) return null
  const amount = result === 'stick' ? 4 : 1
  return bot.recipesAll(type, null, table).find(r => {
    const spent = r.delta?.filter(part => part.count < 0)
    return r.result?.id === type && r.result.count === amount && spent?.length === entries.length &&
      entries.every(([id, n]) => spent.some(part => part.id === id && part.count === -n))
  }) || null
}

function benchSpace(bot, at, ref, space) {
  return terrain.air(bot.blockAt(at)) && terrain.air(bot.blockAt(at.plus(UP))) && fullBlock(ref) &&
    Number.isSafeInteger(ref.stateId) && ref.name !== 'magma_block' && String(ref.getProperties?.()?.waterlogged) !== 'true' &&
    !threatenedSelf(bot, at.x, at.y, at.z) && space(bot, at, [-1, 0, 1]) && seesTop(bot, bot.entity.position, at)
}

// Select complete vanilla recipes before spending anything. The ordinary
// first-tool budget can spend wood and sticks, while the quarry's stone and
// the reserved pack slot stay available for the haul.
function plan(bot, ctx, source, window) {
  const items = bot.inventory?.items?.() || []
  const woods = new Set(items.filter(item => item.name.endsWith('_planks')).map(item => item.name))
  if (!woods.size || !stand(bot, ctx, window) || carried(bot, PICK)) return null
  const space = fieldSpace(bot, ctx)
  const station = tableStation(bot, ctx, { local: true })
  const table = station && space(bot, station.pos, [-1, 0, 1]) ? station.block : null
  const carryTable = items.find(item => item.name === TABLE && plain(item))
  const approach = source ? [...(source.approach || []), ...source.plan.path] : []
  const site = !table && typeof bot.placeBlock === 'function' && typeof bot.equip === 'function' &&
    stationSpot(bot, ctx, bot.entity.position, undefined, (at, ref) => benchSpace(bot, at, ref, space) &&
      !approach.some(p => p.x === at.x && p.z === at.z && Math.abs(p.y - at.y) <= 2))
  if (!table && (!site || site.dig)) return null
  if (items.some(item => item.name === 'stick' && !plain(item))) return null
  const sticks = count(bot, 'stick'), stickCost = sticks >= 2 ? 0 : 2
  const tableCost = table || carryTable ? 0 : 4
  const slots = capacitySlots(bot)
  const freedByTable = !table && carryTable?.count === 1
  if (slots == null || slots + Number(freedByTable) < 2 + Number(stickCost > 0 && sticks === 0) + Number(reserveCorner(bot, ctx))) return null
  for (const plank of woods) {
    if (items.some(item => item.name === plank && !plain(item)) || count(bot, plank) < 3 + stickCost + tableCost) continue
    const pick = recipe(bot, PICK_ITEM, { [plank]: 3, stick: 2 }, table || true)
    const makeSticks = stickCost && recipe(bot, 'stick', { [plank]: 2 })
    const makeTable = tableCost && recipe(bot, TABLE, { [plank]: 4 })
    if (!pick || stickCost && !makeSticks || tableCost && !makeTable) continue
    if (makeTable) return { item: TABLE, recipe: makeTable, site }
    if (!table) return { item: TABLE, carryTable, site }
    if (makeSticks) return { item: 'stick', recipe: makeSticks }
    return { item: PICK_ITEM, recipe: pick, table }
  }
  return null
}

async function perform(bot, ctx, op, source, active) {
  if (!active()) return false
  if (op.carryTable) {
    const equipment = ctx.equip
    const { at, ref } = op.site
    const valid = () => {
      if (!active()) return false
      const current = plan(bot, ctx, source)
      return current?.carryTable && current.site.at.equals(at) && current.site.ref.stateId === ref.stateId
    }
    await bot.equip(op.carryTable, 'hand')
    const canPlace = () => valid() && bot.heldItem?.name === TABLE && plain(bot.heldItem)
    if (!canPlace()) return false
    const before = count(bot, TABLE)
    await bot.placeBlock(ref, UP, { canPlace })
    const block = bot.blockAt(at)
    if (block?.name !== TABLE) return false
    if (ctx.equip === equipment) equipment.tablePos = at
    rememberRoadsideTable(ctx, at)
    if (count(bot, TABLE) === before && active()) await syncInventory(bot)
    return active() && count(bot, TABLE) === before - 1 && tableUsable(bot, block, at)
  }
  const valid = (window, started) => {
    if (!active(window, started)) return false
    if (started) {
      const live = op.table && bot.blockAt(op.table.position)
      return !op.table || live?.stateId === op.table.stateId && tableUsable(bot, live, op.table.position) &&
        fieldSpace(bot, ctx)(bot, op.table.position, [-1, 0, 1])
    }
    const current = plan(bot, ctx, source, window)
    return current?.item === op.item && current.recipe && (!op.table || current.table?.position.equals(op.table.position)) &&
      JSON.stringify(current.recipe.delta) === JSON.stringify(op.recipe.delta)
  }
  const before = count(bot, op.item)
  await safeCraft(bot, op.recipe, 1, op.table || null, { ctx, item: op.item, active: valid, guarded: true, keepInventory: true })
  await syncInventory(bot)
  return count(bot, op.item) > before
}

module.exports = { stand, plan, perform, hasPick: bot => !!carried(bot, PICK) }
