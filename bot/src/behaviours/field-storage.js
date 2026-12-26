'use strict'

const Vec3 = require('vec3')
const { denyReason, inHouseFootprint, isInteractRef } = require('./util')
const { blocksAccess } = require('./placesafe')
const { INTERACT_REACH, PLANK_KEEP, capacitySlots } = require('./packroom')
const stance = require('../fleet-stone-stance')

const OFF_HAND_SLOT = 45
const AIR = new Set(['air', 'cave_air', 'void_air'])
const HAZARDS = new Set(['magma_block', 'cactus', 'campfire', 'soul_campfire', 'powder_snow'])
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const WOOD = /^(?:(?!stripped_).+_log|crimson_stem|warped_stem)$/
const plankFor = name => name.replace(/_(?:log|stem)$/, '_planks')
const woodValue = item => WOOD.test(item.name) ? item.count * 4 : item.name.endsWith('_planks') ? item.count : 0

function storageChests(bot, center, radius, limit) {
  const types = ['chest', 'trapped_chest'].map(name => bot.registry?.blocksByName?.[name]?.id).filter(Number.isInteger)
  return types.length && typeof bot.findBlocks === 'function'
    ? bot.findBlocks({ point: center, matching: types, maxDistance: radius, count: limit }) : []
}

function insideWorkSite(ctx, p) {
  if (inHouseFootprint(ctx.home, p)) return true
  const castle = require('../castle')
  if (castle.anyCastle(ctx, st => castle.inFootprint(st, p))) return true
  const farm = ctx.farmBuild?.site
  if (farm) {
    const { W, D } = require('../farm-plan')
    if (p.x >= farm.x && p.x < farm.x + W && p.z >= farm.z && p.z < farm.z + D) return true
  }
  return false
}

function storageSupport(bot, ctx, p) {
  const { x, y, z } = bot.entity.position
  // leh4: any cell the bot's own 0.6x1.8 box touches, not only the floored feet:
  // an off-centre stand (Baritone stops anywhere) made the server refuse the chest/table.
  if (Math.abs(x - p.x - 0.5) < 0.8 && Math.abs(z - p.z - 0.5) < 0.8 && p.y < y + 1.8 && p.y + 1 > y) return null
  if (insideWorkSite(ctx, p) || blocksAccess(bot, p.x, p.y, p.z)) return null
  if (!AIR.has(bot.blockAt(p)?.name) || !AIR.has(bot.blockAt(p.offset(0, 1, 0))?.name)) return null
  const below = bot.blockAt(p.offset(0, -1, 0))
  return below?.boundingBox === 'block' && !isInteractRef(below.name) && !denyReason(bot, below, ctx) ? below : null
}

function chestSupport(bot, ctx, p) {
  const below = storageSupport(bot, ctx, p)
  return below && !SIDES.some(([x, z]) => bot.blockAt(p.offset(x, 0, z))?.name === 'chest') ? below : null
}

function findChestSpot(bot, ctx, tried, reachable = () => true) {
  const { x: bx, y: by, z: bz } = bot.entity.position
  const feet = new Vec3(Math.floor(bx), Math.floor(by), Math.floor(bz))
  const spots = []
  for (let x = -4; x <= 4; x++) {
    for (let z = -4; z <= 4; z++) {
      for (let y = -1; y <= 1; y++) spots.push(feet.offset(x, y, z))
    }
  }
  spots.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))
  return spots.find(p => !tried.has(String(p)) && reachable(p) && chestSupport(bot, ctx, p))
}

// support: chestSupport unless a caller pairs a chest on purpose (storageSupport, 4fup).
async function placeStorageBlock(bot, ctx, pos, item, active, evidence, support = chestSupport) {
  if (evidence) {
    const allowed = () => active() && fundedFieldSupport(bot, ctx, pos)?.stateId === evidence.floor
    if (!allowed()) return false
    await bot.equip(item, 'hand')
    if (!allowed()) return false
    const below = chestSupport(bot, ctx, pos)
    const count = itemCount(bot, item.name)
    await bot.placeBlock(below, new Vec3(0, 1, 0), { canPlace: () => allowed() && bot.heldItem?.name === item.name && plain(bot.heldItem) })
    const placed = bot.blockAt(pos)
    if (placed?.name !== item.name || !Number.isSafeInteger(placed.stateId)) return false
    evidence.confirmed(placed)
    if (!active()) return false
    // The bridge resolves on the block update. Its inventory packet can
    // still be in flight, so reconcile before any dependent work.
    if (itemCount(bot, item.name) === count) await require('./craft').syncInventory(bot)
    return active() && bot.blockAt(pos)?.stateId === placed.stateId && itemCount(bot, item.name) === count - 1
  }
  try {
    await bot.equip(item, 'hand')
    if (!active()) return false
    const below = support(bot, ctx, pos)
    if (!below) return false
    const click = canPlace => bot.placeBlock(below, new Vec3(0, 1, 0), { canPlace })
    const allowed = () => active() && !!support(bot, ctx, pos)
    const pair = support === storageSupport && item.name === 'chest' && bot.heldItem?.name === 'chest' && plain(bot.heldItem)
    const { slot, count } = bot.heldItem || {}
    try {
      await click(allowed)
    } catch (error) {
      // The server sometimes refuses just the second half over solid
      // ground. Retry once with the same held stack, never re-provision.
      if (!pair || error?.code !== 'PLACE_UNCONFIRMED' || !allowed() || bot.blockAt(pos)?.name !== 'air') throw error
      await require('./craft').syncInventory(bot)
      const retained = () => allowed() && bot.blockAt(pos)?.name === 'air' &&
        storageSupport(bot, ctx, pos)?.stateId === below.stateId &&
        bot.heldItem?.name === 'chest' && plain(bot.heldItem) && bot.heldItem.slot === slot &&
        bot.heldItem.count === count && bot.inventory.slots?.[slot]?.count === count
      if (retained()) await click(retained)
    }
  } catch (_) { /* use the observed block to decide */ }
  return bot.blockAt(pos)?.name === item.name
}

function storageBufferItem(bot, available) {
  const slots = bot.inventory.slots
  if (!Array.isArray(slots) || slots.length <= OFF_HAND_SLOT || slots[OFF_HAND_SLOT] ||
      typeof bot.unequip !== 'function') return null
  const items = bot.inventory.items().filter(item => item.name !== 'crafting_table' && available(item))
  const wood = items.reduce((total, item) => total + woodValue(item), 0)
  return items.find(item => woodValue(item) === 0) || items.find(item => wood - woodValue(item) >= 12)
}

function storageStation(bot, ctx, station, unreachable) {
  if (station && bot.blockAt(station.pos)?.name === 'crafting_table') return station
  return unreachable ? null : require('./craftany').standingTable(bot, ctx)
}

function storageRecipe(bot, name, table, pack) {
  const type = bot.registry.itemsByName[name]?.id
  const recipe = type == null ? null : bot.recipesAll?.(type, null, table || null)?.[0]
  const tailored = recipe && require('./craftany').mixPlanks(bot, recipe, pack)
  if (!tailored?.delta?.every(ingredient => ingredient.count >= 0 ||
      Object.entries(pack).some(([wood, count]) => bot.registry.itemsByName[wood]?.id === ingredient.id && count >= -ingredient.count))) return null
  return tailored
}

function plankRecipe(bot, name) {
  const plank = bot.registry.itemsByName[plankFor(name)]
  const log = bot.registry.itemsByName[name]
  if (!plank || !log) return null
  return bot.recipesFor(plank.id, null, 1, null)
    .find(r => r.delta.some(i => i.id === log.id && i.count === -1))
}

function chestCapacity(window, item, size) {
  return window.slots.slice(0, window.inventoryStart).reduce((n, stack) => {
    if (!stack) return n + size
    const matches = stack.type === item.type && (stack.metadata ?? null) === (item.metadata ?? null) &&
      !stack.nbt && !item.nbt
    return n + (matches ? Math.max(0, size - stack.count) : 0)
  }, 0)
}

async function restoreStorageCursor(bot, window, source) {
  if (!window.selectedItem || typeof bot.clickWindow !== 'function') return
  const slot = source >= window.inventoryStart && source < window.inventoryEnd && !window.slots[source]
    ? source : window.slots.findIndex((item, index) =>
      !item && index >= window.inventoryStart && index < window.inventoryEnd)
  // A refused deposit normally leaves its source slot empty. An explicit
  // click avoids the inventory helper's outside-window toss fallback.
  if (slot >= 0) await bot.clickWindow(slot, 0, 0, window)
}

function inReach(bot, pos) {
  const p = bot.entity?.position
  return !!p && Math.hypot(p.x - pos.x - 0.5, p.y - pos.y - 0.5, p.z - pos.z - 0.5) <= INTERACT_REACH
}

function fieldChestUsable(bot, ctx, pos) {
  return inReach(bot, pos) && !insideWorkSite(ctx, pos) && bot.blockAt(pos)?.name === 'chest' &&
    AIR.has(bot.blockAt(pos.offset(0, 1, 0))?.name)
}

function fieldOptions(bot, ctx, supplies, skipChests, guarded = false) {
  const p = bot.entity?.position
  if (!p || !bot.inventory || typeof bot.blockAt !== 'function' || typeof bot.openChest !== 'function' || !supplies.length) return null
  const origin = new Vec3(p.x, p.y, p.z)
  const space = guarded && fieldSpace(bot, ctx)
  const chests = storageChests(bot, origin, INTERACT_REACH + 1, 8)
    .map(at => new Vec3(at.x, at.y, at.z))
    .filter(at => !skipChests?.has(String(at)) && fieldChestUsable(bot, ctx, at) && (!space || space(bot, at, [-1, 0, 1])))
  const carried = bot.inventory.items().some(item => item.name === 'chest')
  const spot = !guarded && typeof bot.equip === 'function' && typeof bot.placeBlock === 'function' &&
    (carried || supplies.reduce((sum, item) => sum + woodValue(item), 0) >= 8)
    ? findChestSpot(bot, ctx, new Set(), at => inReach(bot, at)) : null
  return chests.length || spot ? { chests, spot } : null
}

function plain(item) {
  return item?.hasCustomComponents === false && !item.nbt && !item.customName && !item.enchants?.length
}

function carriedFieldChest(bot) {
  return bot.inventory.items().find(item => item.name === 'chest' && plain(item))
}

function chestPlanks(items, usable = () => true, need = 8) {
  const counts = new Map(), excluded = new Set()
  for (const item of items) {
    if (!item?.name?.endsWith('_planks')) continue
    if (!usable(item)) excluded.add(item.name)
    counts.set(item.name, (counts.get(item.name) || 0) + (item.count ?? 1))
  }
  for (const [name, count] of counts) if (count >= need && !excluded.has(name)) return name
  return null
}

// Match the existing site-chest funding rule without making reserved wood
// depositable. Retain the kit's plank allowance and all reserve stone.
// Without a carried table, the same wood must also fund a field-crafted one.
function fieldWoodNeed(bot) {
  return bot.inventory.items().some(item => item.name === 'crafting_table' && plain(item)) ? 8 : 12
}

function fieldChestFunding(bot, supplies) {
  const items = bot.inventory.items()
  if (capacitySlots(bot) !== 0 || typeof bot.craft !== 'function' || typeof bot.placeBlock !== 'function' ||
      typeof bot.equip !== 'function' || typeof bot.openChest !== 'function') return null
  const need = fieldWoodNeed(bot)
  const name = chestPlanks(items, item => plain(item) && Number.isInteger(bot.registry?.itemsByName?.[item.name]?.id), need)
  if (!name || !fieldWoodAvailable(bot, name, need) || !fieldBuffer(bot, supplies, [], name)) return null
  return name
}

function fieldWoodAvailable(bot, name, need = 8) {
  const wood = bot.inventory.items().filter(item => item.name.endsWith('_planks') && plain(item))
  return wood.reduce((n, item) => n + item.count, 0) >= PLANK_KEEP + need &&
    wood.filter(item => item.name === name).reduce((n, item) => n + item.count, 0) >= need &&
    !bot.inventory.items().some(item => item.name === name && !plain(item))
}

function fieldBuffer(bot, supplies, input, funding) {
  return storageBufferItem(bot, item =>
    (!funding || (item.name !== 'chest' && item.name !== funding && plain(item))) &&
    !input.some(part => part.count < 0 && part.id === bot.registry.itemsByName[item.name]?.id) &&
    supplies.filter(other => other.name === item.name).reduce((n, entry) => n + entry.count, 0) === itemCount(bot, item.name))
}

function fieldSpace(bot, ctx) {
  const st = ctx.castle, access = require('../fleet-access-record').snapshot(bot, st)
  const permit = require('../fleet-cap-permit').read(bot, st), estates = {}
  const { onDoorPath, savedEstateDeny } = require('./castle')
  const occupied = require('../temporary-egress').terrain.routeOccupied
  return (b, at, offsets) => !access.error && !permit?.error && !onDoorPath(st, at.x, at.z) && offsets.every(dy => {
    const p = at.offset(0, dy, 0)
    return !access.reserved.has(`${p.x},${p.y},${p.z}`) && !permit?.columns.has(`${p.x},${p.z}`) &&
      !savedEstateDeny(b, ctx, p, estates) && (dy < 0 || !occupied(b, p))
  })
}

function fundedFieldSupport(bot, ctx, at, space = fieldSpace(bot, ctx)) {
  const below = inReach(bot, at) && chestSupport(bot, ctx, at)
  return stance.fullBlock(below) && Number.isSafeInteger(below.stateId) &&
    !HAZARDS.has(below.name) &&
    String(below.getProperties?.()?.waterlogged) !== 'true' && space(bot, at, [-1, 0, 1]) &&
    stance.seesTop(bot, bot.entity.position, at) ? below : null
}

function fundedFieldStation(bot, ctx, p, funding, space) {
  const b = Object.assign(Object.create(bot), { entity: { ...bot.entity, position: new Vec3(p.x + 0.5, p.y, p.z + 0.5) } })
  const usable = at => !!fundedFieldSupport(b, ctx, at, space)
  const spot = findChestSpot(b, ctx, new Set(), usable)
  if (!spot) return null
  if (!funding) return { chests: [], spot, floor: fundedFieldSupport(b, ctx, spot, space).stateId }
  const table = storageStation(b, ctx)
  if (table && !table.pos.equals?.(spot) && space(b, table.pos, [-1, 0, 1]) &&
      require('./craft').tableUsable(b, table.block, table.pos)) {
    return { chests: [], spot, floor: fundedFieldSupport(b, ctx, spot, space).stateId, table, funding }
  }
  const tableSpot = findChestSpot(b, ctx, new Set([String(spot)]), usable)
  return tableSpot ? { chests: [], spot, floor: fundedFieldSupport(b, ctx, spot, space).stateId,
    tableSpot, tableFloor: fundedFieldSupport(b, ctx, tableSpot, space).stateId, funding } : null
}

function fundedStationOpen(bot, ctx, field, p, supplies) {
  if (field.funding ? fieldChestFunding(bot, supplies) !== field.funding : !carriedFieldChest(bot)) return false
  const b = Object.assign(Object.create(bot), { entity: { ...bot.entity, position: new Vec3(p.x + 0.5, p.y, p.z + 0.5) } })
  const space = fieldSpace(bot, ctx)
  if (fundedFieldSupport(b, ctx, field.spot, space)?.stateId !== field.floor) return false
  if (!field.funding) return true
  if (field.tableSpot) return fundedFieldSupport(b, ctx, field.tableSpot, space)?.stateId === field.tableFloor
  const table = field.table && b.blockAt(field.table.pos)
  return !!table && table.stateId === field.table.block.stateId && space(b, field.table.pos, [-1, 0, 1]) &&
    require('./craft').tableUsable(b, table, field.table.pos)
}

function fundedStandOpen(bot, ctx, field) {
  const terrain = require('../temporary-egress').terrain
  const here = terrain.feet(bot), p = bot.entity.position
  return here && terrain.identity(bot) === field.world && bot.entity.onGround === true && Math.abs(p.y - here.y) <= 0.02 &&
    terrain.same(here, field.stand) && terrain.stance(bot, here)?.floor === field.stand.floor &&
    require('../fleet-castle').isCurrent(bot, ctx.castle)
}

function itemCount(bot, name) {
  return bot.inventory.items().reduce((sum, item) => sum + (item.name === name ? item.count : 0), 0)
}

// A crafted block can fill the last slot and then fail placement. The
// stockpile trip ends, but the next bank still owes that slot to the hand.
const deferred = new WeakMap()

function pendingFieldBuffer(bot) {
  const saved = deferred.get(bot)
  if (!saved) return null
  const hand = bot.inventory.slots?.[OFF_HAND_SLOT]
  if (hand?.name === saved.name && hand.count === saved.count && hand.hasCustomComponents === saved.hasCustomComponents) return saved
  deferred.delete(bot)
  return null
}

async function restoreBankBuffer(bot, buffered = pendingFieldBuffer(bot)) {
  if (!buffered) return true
  deferred.set(bot, buffered)
  if (!pendingFieldBuffer(bot) || bot.currentWindow || bot.inventory.selectedItem) return false
  if (!await restoreFieldBuffer(bot, buffered)) return false
  deferred.delete(bot)
  return true
}

async function restoreFieldBuffer(bot, buffered) {
  if (!buffered) return true
  const hand = bot.inventory.slots?.[OFF_HAND_SLOT]
  if (hand?.name !== buffered.name || hand.count !== buffered.count || capacitySlots(bot) <= 0) return false
  const before = itemCount(bot, buffered.name)
  await bot.unequip('off-hand')
  return !bot.inventory.slots?.[OFF_HAND_SLOT] && itemCount(bot, buffered.name) - before === buffered.count
}

// Provision at the current stand, with at most one off-hand buffer and
// only the caller's unreserved wood. A bounded number of verified crafts
// funds a table and chest; no clearing dig or discard can make room.
async function provisionFieldChest(bot, ctx, pos, supplies, active, storage, rememberChest) {
  // leh4: every failed exit names its reason in one line (prod failed silently).
  try {
    const placed = await provisionOnce(bot, ctx, pos, supplies, active, storage, rememberChest)
    if (placed !== true) console.log(`field chest fail why=${placed || 'unknown'} at=${pos}`)
    return placed === true
  } catch (error) {
    console.log(`field chest fail why=error:${error?.message || error} at=${pos}`)
    throw error
  }
}

async function provisionOnce(bot, ctx, pos, supplies, active, storage, rememberChest) {
  const craft = require('./craft')
  const craftOne = async (recipe, name, table, valid = active) => {
    const before = itemCount(bot, name)
    try {
      await craft.safeCraft(bot, recipe, 1, table, { ctx, item: name, active: valid, keepInventory: true })
    } catch (error) {
      if (error?.message !== 'inventory-full' || capacitySlots(bot) !== 0 || storage.buffered || !valid()) throw error
      const item = fieldBuffer(bot, supplies(), recipe.delta, storage.funding)
      if (!item || item.name === 'chest') throw error
      const expected = { name: item.name, count: item.count, hasCustomComponents: item.hasCustomComponents }
      try { await bot.equip(item, 'off-hand') } catch (_) { /* verify the observed slot */ }
      const hand = bot.inventory.slots?.[OFF_HAND_SLOT]
      if (hand?.name === expected.name && hand.count === expected.count && (!storage.funding || plain(hand))) storage.buffered = expected
      if (!storage.buffered || capacitySlots(bot) === 0) throw error
      if (valid()) await craft.safeCraft(bot, recipe, 1, table, { ctx, item: name, active: valid, keepInventory: true })
    }
    if (active() && itemCount(bot, name) <= before) await craft.syncInventory(bot)
    return itemCount(bot, name) > before
  }

  // storage.usable: items the caller lets this place (demolition skips custom ones);
  // storage.pair: pos sits beside the caller's own chest on purpose (a double chest).
  const usable = item => !storage.usable || storage.usable(item)
  const support = storage.pair ? storageSupport : chestSupport
  for (let attempts = 0; attempts < (storage.double ? 12 : 8) && active(); attempts++) {
    if (!inReach(bot, pos)) return 'not-in-reach'
    if (!support(bot, ctx, pos)) return 'no-support'
    const guarded = Number.isSafeInteger(storage.floor)
    const chest = guarded ? carriedFieldChest(bot) : bot.inventory.items().find(item => item.name === 'chest' && usable(item))
    // A demolition pair needs both chests ready before the first click.
    const short = storage.double ? 2 - supplies().reduce((n, i) => n + (i.name === 'chest' ? i.count : 0), 0) : 0
    if (chest && short <= 0) {
      return await placeStorageBlock(bot, ctx, pos, chest, active, guarded && {
        floor: storage.floor, confirmed: () => rememberChest(pos),
      }, support) || `chest-place-failed:${bot.blockAt(pos)?.name}`
    }
    if (guarded && !storage.funding) return 'guarded-no-chest'
    if (typeof bot.craft !== 'function') return 'no-craft'
    const table = storageStation(bot, ctx, storage.table, storage.funding)
    // storage.allow (flat bank, 1b1a.2.3): a table spot it rejects is neither used nor placed.
    const allow = at => !storage.allow || storage.allow(at)
    const station = table && allow(table.pos) && craft.tableUsable(bot, table.block, table.pos) ? table : null
    const carryTable = bot.inventory.items().find(item => item.name === 'crafting_table' && (!storage.funding || plain(item)) && usable(item))
    // fyak: the same feet-to-corner reach tableUsable reads after placing, or the placed table is never used.
    const tableReach = at => inReach(bot, at) && bot.entity.position.distanceTo(at) <= require('../budget').TABLE_REACH
    const tableSpot = !station && (storage.funding ? storage.tableSpot : findChestSpot(bot, ctx, new Set([String(pos)]), at => tableReach(at) && allow(at)))
    if (!station && !tableSpot) {
      storage.noTableSpot = true
      return 'no-table-spot'
    }
    const spare = supplies()
    const needed = 8 * Math.max(1, short) + (station || carryTable ? 0 : 4)
    const wood = spare.reduce((sum, item) => sum + woodValue(item), 0)
    if (!storage.funding && wood < needed) return `wood=${wood}<${needed}`
    if (!station && carryTable) {
      const rememberTable = block => {
        storage.table = { block, pos: tableSpot }
        require('./tablespot').rememberRoadsideTable(ctx, tableSpot)
      }
      if (!await placeStorageBlock(bot, ctx, tableSpot, carryTable, active, storage.funding && {
        floor: storage.tableFloor, confirmed: rememberTable,
      })) return `table-place-failed:${bot.blockAt(tableSpot)?.name}@${tableSpot}`
      if (!active()) return 'inactive'
      if (!storage.funding) rememberTable(bot.blockAt(tableSpot))
      continue
    }
    const name = station ? 'chest' : 'crafting_table'
    if (storage.funding && !station) {
      // Guarded field craft of the missing table from the funded wood, in the 2x2 grid.
      const valid = () => active() && !!storage.tableSpot && !storage.tableSpot.equals(pos) &&
        fundedFieldSupport(bot, ctx, storage.tableSpot)?.stateId === storage.tableFloor &&
        fundedFieldSupport(bot, ctx, pos)?.stateId === storage.floor && fieldWoodAvailable(bot, storage.funding, 12)
      if (!valid()) return 'funded-table-invalid'
      const recipe = storageRecipe(bot, 'crafting_table', null, { [storage.funding]: 4 })
      const input = recipe?.delta?.filter(ingredient => ingredient.count < 0)
      const before = itemCount(bot, storage.funding)
      if (input?.length !== 1 || input[0].count !== -4 || input[0].id !== bot.registry.itemsByName[storage.funding]?.id ||
          !await craftOne(recipe, 'crafting_table', null, valid)) return 'craft-failed:crafting_table'
      if (active() && itemCount(bot, storage.funding) === before) await craft.syncInventory(bot)
      if (itemCount(bot, storage.funding) !== before - 4) return 'craft-unverified:crafting_table'
      continue
    }
    if (storage.funding) {
      const valid = () => {
        if (!active() || !station || fundedFieldSupport(bot, ctx, pos)?.stateId !== storage.floor ||
            !fieldWoodAvailable(bot, storage.funding)) return false
        const table = bot.blockAt(station.pos)
        return table?.name === 'crafting_table' && Number.isSafeInteger(table.stateId) &&
          table.stateId === station.block.stateId && fieldSpace(bot, ctx)(bot, station.pos, [-1, 0, 1]) &&
          craft.tableUsable(bot, table, station.pos)
      }
      if (!valid()) return 'funded-chest-invalid'
      const recipe = storageRecipe(bot, 'chest', station.block, { [storage.funding]: 8 })
      const input = recipe?.delta?.filter(ingredient => ingredient.count < 0)
      const before = itemCount(bot, storage.funding)
      if (input?.length !== 1 || input[0].count !== -8 || input[0].id !== bot.registry.itemsByName[storage.funding]?.id ||
          !await craftOne(recipe, 'chest', station.block, valid)) return 'craft-failed:chest'
      if (active() && itemCount(bot, storage.funding) === before) await craft.syncInventory(bot)
      if (itemCount(bot, storage.funding) !== before - 8) return 'craft-unverified:chest'
      continue
    }
    const pack = {}
    for (const item of spare) {
      if (item.name.endsWith('_planks')) pack[item.name] = (pack[item.name] || 0) + item.count
    }
    const recipe = storageRecipe(bot, name, station?.block, pack)
    if (recipe) {
      if (!await craftOne(recipe, name, station?.block || null)) return `craft-failed:${name}`
      continue
    }
    const log = spare.find(item => WOOD.test(item.name) && plankRecipe(bot, item.name))
    if (!log) return `no-recipe:${name}`
    if (!await craftOne(plankRecipe(bot, log.name), plankFor(log.name), null)) return `craft-failed:${plankFor(log.name)}`
  }
  return active() ? 'attempts' : 'inactive'
}

module.exports = {
  HAZARDS,
  WOOD, OFF_HAND_SLOT, plankFor, storageChests, findChestSpot, placeStorageBlock,
  storageSupport,
  chestPlanks, carriedFieldChest, fieldChestFunding, fieldSpace, fundedFieldStation, fundedStationOpen, fundedStandOpen,
  plankRecipe, storageBufferItem, storageStation, storageRecipe, chestCapacity, restoreStorageCursor,
  fieldOptions, fieldChestUsable, provisionFieldChest, restoreFieldBuffer, pendingFieldBuffer, restoreBankBuffer,
}
