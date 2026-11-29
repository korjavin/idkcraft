'use strict'

const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const { clearGoal, issueGoal, denyReason, inHouseFootprint, isInteractRef, isOwnPlaced, isTreeLog, say } = require('./util')
const { withChest, INTERACT_REACH } = require('./packroom')
const { carried, requirement } = require('./toolprep')
const { blocksAccess } = require('./placesafe')

const BATCH_LOGS = 8
const WALK_MS = 20000
const PICKUP_MS = 12000
const CHEST_RADIUS = 32
const PLACE_ATTEMPTS = 4
const NEW_CHESTS_PER_BATCH = 2
const OFF_HAND_SLOT = 45
const ROOM_TARGET = 4
const AIR = new Set(['air', 'cave_air', 'void_air'])
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const WOOD = /^(?:(?!stripped_).+_log|crimson_stem|warped_stem)$/
const plankFor = name => name.replace(/_(?:log|stem)$/, '_planks')

function count(bot, name) {
  return bot.inventory.items().reduce((n, item) => n + (item.name === name ? item.count : 0), 0)
}

function targets(bot, center, radius) {
  const wood = Object.values(bot.registry.blocksByName).filter(b => WOOD.test(b.name)).map(b => b.id)
  if (!wood.length) return []
  return bot.findBlocks({ point: center, matching: wood, maxDistance: 48, count: 65536 })
    .filter(p => Math.abs(p.x - center.x) <= radius && Math.abs(p.z - center.z) <= radius &&
      p.y >= center.y - 12 && p.y <= center.y + 32)
    .flatMap(p => {
      const block = bot.blockAt(p)
      return block && isTreeLog(bot, block) ? [{ pos: p, name: block.name }] : []
    })
}

function chests(bot, center) {
  const types = ['chest', 'trapped_chest'].map(name => bot.registry.blocksByName[name]?.id).filter(Number.isInteger)
  return types.length ? bot.findBlocks({ point: center, matching: types, maxDistance: CHEST_RADIUS, count: 32 }) : []
}

function prepare(bot, center, radius) {
  const logs = targets(bot, center, radius)
  if (!logs.length) return 'no trees found in that area'
  const storage = chests(bot, center)
  const base = new Map()
  for (const item of bot.inventory.items()) base.set(item.name, (base.get(item.name) || 0) + item.count)
  return { logs, storage, base, wood: new Set(), cut: 0, stored: 0, used: 0, missed: 0, skipped: 0, batch: 0, chestIndex: 0 }
}

function cancel(bot, ctx) {
  if (!ctx?.deforest) return
  ctx.deforest = null
  if (ctx.lastGoalKey?.startsWith('deforest:')) clearGoal(bot, ctx)
  if (ctx.deforestFlight === 'dig' && bot.targetDigBlock) bot.stopDigging?.()
}

function pause(ctx) {
  if (ctx.deforest) ctx.deforest.paused = true
}

function finish(bot, ctx, job, why = '') {
  cancel(bot, ctx)
  const remaining = job.logs.length + job.skipped
  const used = job.used ? `, used ${job.used} planks for storage` : ''
  const raw = job.storedLogs ? ` and ${job.storedLogs} logs` : ''
  say(bot, `deforest ${why ? 'stopped: ' + why : remaining || job.missed ? 'partly complete' : 'done'} — cut ${job.cut}, stored ${job.stored} planks${raw}${used}${remaining ? `, ${remaining} targets left` : ''}${job.missed ? `, ${job.missed} drops missed` : ''}`)
}

function walk(bot, ctx, job, p, range, key, now, goal = new goals.GoalNear(p.x, p.y, p.z, range)) {
  const pos = bot.entity.position
  const dist = pos.distanceTo(p.offset(0.5, 0, 0.5))
  if (job.walk?.key !== key) job.walk = { key, dist, at: now }
  if (dist < job.walk.dist - 0.5) job.walk = { key, dist, at: now }
  if (now - job.walk.at >= WALK_MS) return false
  if (ctx.lastGoalKey !== key || !bot.pathfinder.goal) {
    issueGoal(bot, ctx, goal, key, false)
  }
  return true
}

function run(bot, ctx, job, kind, action) {
  ctx.deforestFlight = kind
  const active = () => ctx.deforest === job
  void action(active).catch(() => {
    if (active()) finish(bot, ctx, job, `${kind} failed`)
  }).finally(() => { ctx.deforestFlight = null })
}

function selectLog(bot, job) {
  const pos = bot.entity.position
  // Nearest horizontal column first, bottom up so the crown stays intact.
  job.logs.sort((a, b) => Math.hypot(a.pos.x - pos.x, a.pos.z - pos.z) -
    Math.hypot(b.pos.x - pos.x, b.pos.z - pos.z) || a.pos.y - b.pos.y)
  job.target = job.logs[0]
}

function dropTick(bot, ctx, job, now) {
  const { name, pos, before, until } = job.pickup
  const got = count(bot, name) > before
  if (!got && now < until) {
    const drop = Object.values(bot.entities || {}).find(e => e.position && Math.hypot(e.position.x - pos.x, e.position.z - pos.z) <= 3 &&
      e.position.y <= pos.y + 2 && e.position.y >= pos.y - 40 &&
      e.getDroppedItem?.()?.name?.replace(/^minecraft:/, '') === name)
    if (drop) {
      const p = drop.position.floored()
      walk(bot, ctx, job, p, 0, `deforest:pickup:${p}`, now)
    }
    return
  }
  if (got) {
    job.wood.add(name)
    job.batch++
  } else job.missed++
  job.pickup = null
  clearGoal(bot, ctx)
}

function chestSupport(bot, ctx, p) {
  if (bot.entity.position.floored().equals(p) || inHouseFootprint(ctx.home, p) || blocksAccess(bot, p.x, p.y, p.z)) return null
  const castle = require('../castle')
  if (castle.anyCastle(ctx, st => castle.inFootprint(st, p))) return null
  const farm = ctx.farmBuild?.site
  if (farm) {
    const { W, D } = require('../farm-plan')
    if (p.x >= farm.x && p.x < farm.x + W && p.z >= farm.z && p.z < farm.z + D) return null
  }
  if (!AIR.has(bot.blockAt(p)?.name) || !AIR.has(bot.blockAt(p.offset(0, 1, 0))?.name)) return null
  if (SIDES.some(([x, z]) => bot.blockAt(p.offset(x, 0, z))?.name === 'chest')) return null
  const below = bot.blockAt(p.offset(0, -1, 0))
  return below?.boundingBox === 'block' && !isInteractRef(below.name) && !denyReason(bot, below, ctx) ? below : null
}

function findChestSpot(bot, ctx, tried) {
  const feet = bot.entity.position.floored()
  const spots = []
  for (let x = -4; x <= 4; x++) {
    for (let z = -4; z <= 4; z++) {
      for (let y = -1; y <= 1; y++) spots.push(feet.offset(x, y, z))
    }
  }
  spots.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))
  return spots.find(p => !tried.has(String(p)) && chestSupport(bot, ctx, p))
}

function placeChest(bot, ctx, job, chest, now) {
  const tried = job.triedSpots || (job.triedSpots = new Set())
  const p = job.chestSpot || (job.chestSpot = tried.size < PLACE_ATTEMPTS && findChestSpot(bot, ctx, tried))
  if (!p) { finish(bot, ctx, job, 'no safe reachable chest spot; keeping the planks'); return }
  const reject = () => {
    tried.add(String(p))
    job.chestSpot = null
    clearGoal(bot, ctx)
  }
  if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > INTERACT_REACH) {
    if (!walk(bot, ctx, job, p, 2, `deforest:storage:${p}`, now)) reject()
    return
  }
  clearGoal(bot, ctx)
  run(bot, ctx, job, 'chest placement', async (active) => {
    try {
      await bot.equip(chest, 'hand')
      if (!active() || job.paused) return
      const support = chestSupport(bot, ctx, p)
      if (support) await bot.placeBlock(support, new Vec3(0, 1, 0))
    } catch (_) { /* use the observed block to decide */ }
    if (!active()) return
    if (bot.blockAt(p)?.name !== 'chest') {
      if (!job.paused) reject()
      return
    }
    job.storage.push(p)
    job.chestSpot = null
    job.chestNeeded = false
    job.newChests = (job.newChests || 0) + 1
    tried.clear()
    require('./stockpile').rememberChests(ctx, [p])
  })
}

function plankRecipe(bot, name) {
  const plank = bot.registry.itemsByName[plankFor(name)]
  const log = bot.registry.itemsByName[name]
  if (!plank || !log) return null
  return bot.recipesFor(plank.id, null, 1, null)
    .find(r => r.delta.some(i => i.id === log.id && i.count === -1))
}

function convertStorageWood(bot, ctx, job, room) {
  for (const item of bot.inventory.items()) {
    const name = item.name
    if (!WOOD.test(name) || room.triedWood.has(name)) continue
    const recipe = plankRecipe(bot, name)
    if (!recipe) continue
    const plank = plankFor(name)
    const before = count(bot, name)
    const beforePlanks = count(bot, plank)
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'storage wood craft', async (active) => {
      try {
        // These planks fund the storage itself. They may use the bootstrap
        // slot, with safeCraft still checking room for the actual result.
        await require('./craft').safeCraft(bot, recipe, 1, null, {
          ctx, active: () => active() && !job.paused, keepInventory: true,
        })
      } catch (_) { /* inventory may still have changed */ }
      if (!active()) return
      const used = Math.max(0, before - count(bot, name))
      const original = Math.min(used, job.base.get(name) || 0)
      const made = Math.max(0, count(bot, plank) - beforePlanks)
      job.base.set(name, (job.base.get(name) || 0) - original)
      if (original && made) job.base.set(plank, (job.base.get(plank) || 0) + made)
      if (used && made) {
        if (!original) job.wood.add(name)
        room.triedWood.clear()
      } else if (!job.paused) room.triedWood.add(name)
    })
    return true
  }
  return false
}

// An unused off-hand can hold one nonessential stack while the bot makes a
// chest on a genuinely full pack. No cursor hold or dropped stack is needed.
function bufferForStorage(bot, ctx, job, room) {
  const slots = bot.inventory.slots
  if (room.bufferTried || !Array.isArray(slots) || slots.length <= OFF_HAND_SLOT ||
      slots[OFF_HAND_SLOT] || typeof bot.unequip !== 'function') return false
  const axe = carried(bot, { kind: 'axe', tier: 0 })
  const items = bot.inventory.items().filter(i => i.name !== axe?.name && i.name !== 'crafting_table')
  const woodValue = i => WOOD.test(i.name) ? i.count * 4 : i.name.endsWith('_planks') ? i.count : 0
  const wood = items.reduce((n, i) => n + woodValue(i), 0)
  const item = items.find(i => woodValue(i) === 0) || items.find(i => wood - woodValue(i) >= 12)
  if (!item) return false
  room.bufferTried = true
  run(bot, ctx, job, 'off-hand storage buffer', async (active) => {
    const before = count(bot, item.name)
    try { await bot.equip(item, 'off-hand') } catch (_) { /* verify the observed slot */ }
    if (!active()) return
    const hand = bot.inventory.slots?.[OFF_HAND_SLOT]
    const moved = hand?.name === item.name ? Math.min(hand.count, before - count(bot, item.name)) : 0
    if (moved > 0) {
      const base = job.base.get(item.name) || 0
      const original = Math.min(base, moved)
      room.buffered = { name: item.name, original }
      if (original) job.base.set(item.name, base - original)
      room.storageCraftBlocked = false
      room.triedWood.clear()
    }
  })
  return true
}

function provision(bot, ctx, job, planks, now) {
  if (job.newChests >= NEW_CHESTS_PER_BATCH) {
    finish(bot, ctx, job, 'new chests could not take the harvest; keeping the planks')
    return
  }
  const chest = bot.inventory.items().find(item => item.name === 'chest')
  if (chest) { placeChest(bot, ctx, job, chest, now); return }
  const room = job.room
  if (room?.storageCraftBlocked) {
    if (!bufferForStorage(bot, ctx, job, room)) finish(bot, ctx, job, 'no room to craft storage; keeping the inventory')
    return
  }
  const craft = require('./craft')
  const { standingTable, mixPlanks } = require('./craftany')
  const tables = require('./tablespot')
  const station = job.storageTable
  let table = station && bot.blockAt(station.pos)?.name === 'crafting_table'
    ? station : job.tableUnreachable ? null : standingTable(bot, ctx)
  if (!job.tableUnreachable) {
    const pos = tables.seenTable(bot, bot.entity.position)
    const block = pos && bot.blockAt(pos)
    if (block?.name === 'crafting_table' && (!table ||
        tables.dist3(bot.entity.position, pos) < tables.dist3(bot.entity.position, table.pos))) table = { block, pos }
  }
  const carriedTable = count(bot, 'crafting_table') > 0
  // With pressure and no table, stage its four planks first. Consuming
  // that whole stack can fit at zero empty slots and releases it on place.
  const need = table ? 8 : room ? (carriedTable ? 0 : 4) : (carriedTable ? 8 : 12)
  const pack = Object.fromEntries(planks.map(name => [name, count(bot, name) - (room ? 0 : job.base.get(name) || 0)]))
  const total = Object.values(pack).reduce((n, amount) => n + amount, 0)
  if (total < need) {
    if (room && convertStorageWood(bot, ctx, job, room)) return
    if (room?.triedWood.size && bufferForStorage(bot, ctx, job, room)) return
    if (room) finish(bot, ctx, job, 'no room or materials to make storage; keeping the inventory')
    else if (job.logs.length && bot.inventory.emptySlotCount() >= 2) {
      job.batch = 0 // collect more of the ordered clearing before trying again
      clearGoal(bot, ctx)
    } else finish(bot, ctx, job, `need ${need} harvested planks for storage; keeping the planks`)
    return
  }
  if (table && !craft.tableUsable(bot, table.block, table.pos)) {
    if (!walk(bot, ctx, job, table.pos, 3, `deforest:table:${table.pos}`, now, craft.tableGoal(bot, table.pos))) {
      job.storageTable = null
      job.tableUnreachable = true
      clearGoal(bot, ctx)
    }
    return
  }
  clearGoal(bot, ctx)
  if (!table && carriedTable) {
    job.tableTries = (job.tableTries || 0) + 1
    if (job.tableTries > PLACE_ATTEMPTS) { finish(bot, ctx, job, 'no safe reachable crafting table'); return }
    run(bot, ctx, job, 'crafting table placement', async (active) => {
      const placed = await tables.tableFor(bot, ctx, {
        local: true, active: () => active() && !job.paused, allowDig: false,
      }).catch(() => null) // tablespot remembers rejected placement cells
      if (placed && active()) job.storageTable = placed
    })
    return
  }
  const name = table ? 'chest' : 'crafting_table'
  const type = bot.registry.itemsByName[name]?.id
  const recipe = type == null ? null : bot.recipesAll?.(type, null, table?.block || null)?.[0]
  const tailored = recipe && mixPlanks(bot, recipe, pack)
  if (!tailored?.delta?.every(ingredient => ingredient.count >= 0 ||
      planks.some(wood => bot.registry.itemsByName[wood]?.id === ingredient.id && pack[wood] >= -ingredient.count))) {
    finish(bot, ctx, job, `no usable recipe for ${name}; keeping the planks`)
    return
  }
  const before = count(bot, name)
  if (name === 'chest') job.chestNeeded = true
  run(bot, ctx, job, `${name} craft`, async (active) => {
    try {
      await craft.safeCraft(bot, tailored, 1, table?.block || null, { ctx, item: name, active: () => active() && !job.paused, keepInventory: true })
      if (active() && !job.paused && count(bot, name) <= before) await craft.syncInventory(bot)
    } catch (error) {
      if (!room || error?.message !== 'inventory-full') throw error
      if (active() && !job.paused) room.storageCraftBlocked = true
      return
    } finally {
      for (const [wood, amount] of Object.entries(pack)) {
        const base = job.base.get(wood) || 0
        const spent = Math.max(0, amount - Math.max(0, count(bot, wood) - (room ? 0 : base)))
        job.used += spent
        if (room && spent) job.base.set(wood, Math.max(0, base - spent))
      }
    }
    if (!active()) return
    if (!job.paused && count(bot, name) <= before) throw new Error('craft did not land')
  })
}

function chestCapacity(window, item, size) {
  return window.slots.slice(0, window.inventoryStart).reduce((n, stack) => {
    if (!stack) return n + size
    const matches = stack.type === item.type && (stack.metadata ?? null) === (item.metadata ?? null) &&
      !stack.nbt && !item.nbt
    return n + (matches ? Math.max(0, size - stack.count) : 0)
  }, 0)
}

async function restoreStorageCursor(bot, window) {
  if (!window.selectedItem || typeof bot.clickWindow !== 'function') return
  const slot = window.slots.findIndex((item, index) =>
    !item && index >= window.inventoryStart && index < window.inventoryEnd)
  // A refused deposit normally leaves its source slot empty. An explicit
  // click avoids the inventory helper's outside-window toss fallback.
  if (slot >= 0) await bot.clickWindow(slot, 0, 0, window)
}

function capacityTick(bot, ctx, job, now) {
  // safeCraft clears the player cursor, which can drop it when the pack has
  // no room. A stale cursor must never be cleared to start bulk storage.
  if (bot.inventory.selectedItem) {
    finish(bot, ctx, job, 'inventory cursor occupied; keeping the inventory')
    return
  }
  const room = job.room || (job.room = { chestIndex: 0, triedWood: new Set() })
  const at = job.storage[room.chestIndex]
  if (!at) {
    const planks = [...new Set(bot.inventory.items().map(item => item.name).filter(name => name.endsWith('_planks')))]
    provision(bot, ctx, job, planks, now)
    return
  }
  if (bot.entity.position.distanceTo(at.offset(0.5, 0.5, 0.5)) > INTERACT_REACH) {
    if (!walk(bot, ctx, job, at, 2, `deforest:chest:${at}`, now)) room.chestIndex++
    return
  }
  clearGoal(bot, ctx)
  run(bot, ctx, job, 'inventory deposit', async (active) => {
    const valid = () => active() && !job.paused
    const axe = carried(bot, { kind: 'axe', tier: 0 })
    const harvestPlanks = new Set([...job.wood].map(plankFor))
    const isHarvest = name => job.wood.has(name) || harvestPlanks.has(name)
    const stacks = [...bot.inventory.items()].sort((a, b) => Number(isHarvest(a.name)) - Number(isHarvest(b.name)))
    const transfers = new Map()
    let cursorUnresolved = false
    let free = bot.inventory.emptySlotCount()
    await withChest(bot, ctx, async window => {
      try {
        for (const item of stacks) {
          if (!valid()) return
          if (free >= 2 && isHarvest(item.name)) break
          if (free >= ROOM_TARGET && transfers.size) break
          const entry = bot.registry.itemsByName[item.name]
          if (!entry) continue
          const transfer = transfers.get(item.name) || { before: count(bot, item.name), amount: 0 }
          const remaining = transfer.before - transfer.amount - Number(axe?.name === item.name)
          const capacity = chestCapacity(window, { ...item, type: entry.id }, entry.stackSize)
          const amount = Math.min(item.count, remaining, capacity)
          if (amount <= 0) continue
          transfers.set(item.name, transfer)
          transfer.amount += amount
          await window.deposit(entry.id, item.metadata ?? null, amount, item.nbt)
          if (amount === item.count) free++
        }
      } finally {
        try { await restoreStorageCursor(bot, window) } catch (_) { /* recount after close */ }
        cursorUnresolved = !!window.selectedItem
      }
    }, at, valid)
    if (transfers.size) {
      try { await require('./craft').syncInventory(bot) } catch (_) { /* use the observed pack */ }
    }
    if (cursorUnresolved) {
      if (valid()) finish(bot, ctx, job, 'chest transfer could not be verified')
      return
    }
    for (const [name, { before, amount }] of transfers) {
      const moved = Math.max(0, Math.min(amount, before - count(bot, name)))
      const base = job.base.get(name) || 0
      const original = Math.min(base, moved)
      if (original) job.base.set(name, base - original)
      if (harvestPlanks.has(name)) job.stored += moved - original
      else if (job.wood.has(name)) job.storedLogs = (job.storedLogs || 0) + moved - original
    }
    if (!valid()) return
    const slots = bot.inventory.emptySlotCount()
    if (slots >= 2) {
      const buffered = room.buffered
      if (buffered && bot.inventory.slots?.[OFF_HAND_SLOT]?.name === buffered.name) {
        const before = count(bot, buffered.name)
        room.buffered = null
        try { await bot.unequip('off-hand') } catch (_) { /* preserve it in the off-hand on failure */ }
        const returned = Math.min(buffered.original, Math.max(0, count(bot, buffered.name) - before))
        if (returned) job.base.set(buffered.name, (job.base.get(buffered.name) || 0) + returned)
        return
      }
      job.room = null
      job.chestIndex = 0
      job.newChests = 0
      job.chestNeeded = false
      console.log(`deforest storage resumed freeSlots=${slots}`)
    } else room.chestIndex++
  })
}

function bankTick(bot, ctx, job, now) {
  for (const name of job.wood) {
    const logs = count(bot, name) - (job.base.get(name) || 0)
    if (logs <= 0) continue
    const recipe = plankRecipe(bot, name)
    if (!recipe) { finish(bot, ctx, job, `no recipe for ${name}`); return }
    if (bot.inventory.emptySlotCount() < 1) { capacityTick(bot, ctx, job, now); return }
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'craft', async (active) => {
      const before = count(bot, name)
      await bot.craft(recipe, 1, null)
      if (active() && count(bot, name) >= before) throw new Error('log was not consumed')
    })
    return
  }
  const planks = [...new Set([...job.wood].map(plankFor))]
    .filter(name => count(bot, name) > (job.base.get(name) || 0))
  if (!planks.length && job.chestNeeded && count(bot, 'chest') > 0) {
    provision(bot, ctx, job, planks, now) // the final chest recipe may have spent the whole batch
    return
  }
  if (!planks.length) {
    job.batch = 0
    job.newChests = 0
    job.wood.clear()
    job.chestIndex = 0
    if (!job.logs.length) finish(bot, ctx, job)
    return
  }

  const at = job.storage[job.chestIndex]
  if (!at) { provision(bot, ctx, job, planks, now); return }
  if (bot.entity.position.distanceTo(at.offset(0.5, 0.5, 0.5)) > INTERACT_REACH) {
    if (!walk(bot, ctx, job, at, 2, `deforest:chest:${at}`, now)) job.chestIndex++
    return
  }
  clearGoal(bot, ctx)
  run(bot, ctx, job, 'deposit', async (active) => {
    const attempts = []
    await withChest(bot, ctx, async window => {
      for (const name of planks) {
        if (!active()) return
        const item = bot.registry.itemsByName[name]
        const before = count(bot, name)
        const capacity = window.slots.slice(0, window.inventoryStart).reduce((n, stack) => {
          if (!stack) return n + item.stackSize
          return n + (stack.type === item.id ? item.stackSize - stack.count : 0)
        }, 0)
        const amount = Math.min(before - (job.base.get(name) || 0), capacity)
        if (amount <= 0) continue
        attempts.push({ name, before, amount })
        await window.deposit(item.id, null, amount)
      }
    }, at, active)
    // Mineflayer copies the container's player slots back on close.
    for (const { name, before, amount } of attempts) {
      job.stored += Math.max(0, Math.min(amount, before - count(bot, name)))
    }
    if (active()) job.chestIndex++
  })
}

function tick(bot, ctx, now) {
  const job = ctx.deforest
  if (!job || ctx.deforestFlight || ctx.digInFlight || ctx.craftInFlight || ctx.gearInFlight ||
      ctx.equipInFlight || ctx.stockpileInFlight || ctx.reclaimInFlight || bot.currentWindow) return
  job.paused = false
  if (job.pickup) { dropTick(bot, ctx, job, now); return }
  if (job.room) { capacityTick(bot, ctx, job, now); return }
  if (job.batch >= BATCH_LOGS || !job.logs.length || (job.batch && bot.inventory.emptySlotCount() < 2)) {
    bankTick(bot, ctx, job, now)
    return
  }
  if (bot.inventory.emptySlotCount() < 2) { capacityTick(bot, ctx, job, now); return }
  if (!job.target) selectLog(bot, job)
  const { pos, name } = job.target
  const advance = () => {
    job.logs.shift()
    job.target = null
    clearGoal(bot, ctx)
  }
  const block = bot.blockAt(pos)
  if (block && block.name !== name) { advance(); return }
  if (block && !isOwnPlaced(ctx, block) && isTreeLog(bot, block) &&
      !denyReason(bot, block, ctx) && bot.canDigBlock(block)) {
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'dig', async (active) => {
      const req = requirement(block)
      const axe = req && carried(bot, req)
      if (axe && bot.heldItem?.name !== axe.name && !job.axeFailed) {
        try { await bot.equip(axe, 'hand') } catch (_) { job.axeFailed = true }
      }
      if (!active()) return
      const current = bot.blockAt(pos)
      if (current?.name !== name || isOwnPlaced(ctx, current) || !isTreeLog(bot, current) ||
          denyReason(bot, current, ctx) || !bot.canDigBlock(current)) return
      const before = count(bot, name)
      try { await bot.dig(current) } catch (_) { /* verify below */ }
      if (!active()) return
      const after = bot.blockAt(pos)
      if (after && after.name !== name) {
        job.cut++
        job.pickup = { name, pos, before, until: Date.now() + PICKUP_MS }
      } else job.skipped++
      advance()
    })
  } else if ((block && (isOwnPlaced(ctx, block) || !isTreeLog(bot, block))) ||
      !walk(bot, ctx, job, pos, 2, `deforest:log:${pos}`, now)) {
    job.skipped++
    advance()
  }
}

module.exports = { prepare, cancel, pause, tick }
