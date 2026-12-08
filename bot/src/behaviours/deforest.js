'use strict'

const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const { clearGoal, issueGoal, denyReason, isOwnPlaced, isTreeLog, say } = require('./util')
const { withChest, INTERACT_REACH } = require('./packroom')
const { carried, requirement } = require('./toolprep')
const {
  WOOD, OFF_HAND_SLOT, plankFor, storageChests, findChestSpot, placeStorageBlock,
  plankRecipe, storageBufferItem, storageStation, storageRecipe, chestCapacity, restoreStorageCursor,
} = require('./field-storage')

const BATCH_LOGS = 8
const WALK_MS = 20000
const PICKUP_MS = 12000
const PLACE_ATTEMPTS = 4
const NEW_CHESTS_PER_BATCH = 2
const ROOM_TARGET = 4
const MAX_RADIUS = 64
const LOCAL_RADIUS = 16
const RADIUS_USAGE = `try: deforest 8 (radius 1–${MAX_RADIUS})`

function count(bot, name) {
  return bot.inventory.items().reduce((n, item) => n + (item.name === name ? item.count : 0), 0)
}

function targets(bot, wood, point, maxDistance, { minX, maxX, minZ, maxZ, minY, maxY }) {
  return bot.findBlocks({ point, matching: wood, maxDistance, count: 65536 })
    .filter(p => p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ && p.y >= minY && p.y <= maxY)
    .flatMap(p => {
      const block = bot.blockAt(p)
      return block && isTreeLog(bot, block) ? [{ pos: p, name: block.name }] : []
    })
}

function surveyChunks(bounds) {
  const chunks = []
  for (let x = Math.floor(bounds.minX / 16) * 16; x <= bounds.maxX; x += 16) {
    for (let z = Math.floor(bounds.minZ / 16) * 16; z <= bounds.maxZ; z += 16) {
      const minX = Math.max(x, bounds.minX), maxX = Math.min(x + 15, bounds.maxX)
      const minZ = Math.max(z, bounds.minZ), maxZ = Math.min(z + 15, bounds.maxZ)
      const point = new Vec3(Math.floor((minX + maxX) / 2), bounds.minY + 22, Math.floor((minZ + maxZ) / 2))
      chunks.push({ minX, maxX, minZ, maxZ, minY: bounds.minY, maxY: bounds.maxY, point })
    }
  }
  return chunks
}

function prepare(bot, center, radius) {
  const wood = Object.values(bot.registry.blocksByName).filter(b => WOOD.test(b.name)).map(b => b.id)
  if (!wood.length) return 'no trees found in that area'
  const bounds = { minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius,
    minY: center.y - 12, maxY: center.y + 32 }
  // Keep the immediate answer for small, loaded orders. Larger clearings
  // may span chunks not sent to the bot until it walks closer to them.
  const survey = radius > LOCAL_RADIUS ? surveyChunks(bounds) : []
  const logs = survey.length ? [] : targets(bot, wood, center, 48, bounds)
  if (!survey.length && !logs.length) return 'no trees found in that area'
  const storage = storageChests(bot, center, 32, 32)
  const base = new Map()
  for (const item of bot.inventory.items()) base.set(item.name, (base.get(item.name) || 0) + item.count)
  return { logs, survey, logTypes: wood, unseen: 0, storage, base, wood: new Set(), cut: 0, stored: 0, used: 0, missed: 0, skipped: 0, batch: 0, chestIndex: 0 }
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
  const unseen = job.unseen + job.survey.length
  say(bot, `deforest ${why ? 'stopped: ' + why : remaining || job.missed || unseen ? 'partly complete' : 'done'} — cut ${job.cut}, stored ${job.stored} planks${raw}${used}${remaining ? `, ${remaining} targets left` : ''}${job.missed ? `, ${job.missed} drops missed` : ''}${unseen ? `, ${unseen} chunks not surveyed` : ''}`)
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

function surveyTick(bot, ctx, job, now) {
  if (!job.surveyTarget) {
    const pos = bot.entity.position
    job.survey.sort((a, b) => a.point.xzDistanceTo(pos) - b.point.xzDistanceTo(pos))
    job.surveyTarget = job.survey[0]
  }
  const area = job.surveyTarget
  const { point, minX, maxX, minZ, maxZ } = area
  const key = `deforest:survey:${point.x},${point.z}`
  // The target tile and the two-block margin used to recognize leaf crowns
  // may span several world chunks. Wait for those reads before classifying.
  const ready = [minX - 2, point.x, maxX + 2].every(x =>
    [minZ - 2, point.z, maxZ + 2].every(z => bot.blockAt(new Vec3(x, point.y, z)) != null))
  if (ready) {
    // At most eight blocks horizontally and 22 vertically in any direction.
    // A small search per chunk also avoids missing distant diagonal sections
    // in the octahedral findBlocks iterator.
    job.logs = targets(bot, job.logTypes, point, 25, area)
  } else {
    const approach = new Vec3(point.x, bot.entity.position.y, point.z)
    if (walk(bot, ctx, job, approach, 2, key, now, new goals.GoalNearXZ(point.x, point.z, 2))) return
    job.unseen++
  }
  job.survey.shift()
  job.surveyTarget = null
  if (ctx.lastGoalKey === key) clearGoal(bot, ctx)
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
    const placed = await placeStorageBlock(bot, ctx, p, chest, () => active() && !job.paused)
    if (!active()) return
    if (!placed) {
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
  if (room.bufferTried) return false
  const axe = carried(bot, { kind: 'axe', tier: 0 })
  const item = storageBufferItem(bot, item => item.name !== axe?.name)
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
  const tables = require('./tablespot')
  const table = storageStation(bot, ctx, job.storageTable, job.tableUnreachable)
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
    else if ((job.logs.length || job.survey.length) && bot.inventory.emptySlotCount() >= 2) {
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
  const tailored = storageRecipe(bot, name, table?.block, pack)
  if (!tailored) {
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
    if (!job.logs.length && !job.survey.length) finish(bot, ctx, job)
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
  if (job.batch >= BATCH_LOGS || (!job.logs.length && !job.survey.length) || (job.batch && bot.inventory.emptySlotCount() < 2)) {
    bankTick(bot, ctx, job, now)
    return
  }
  if (bot.inventory.emptySlotCount() < 2) { capacityTick(bot, ctx, job, now); return }
  if (!job.logs.length) { surveyTick(bot, ctx, job, now); return }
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

module.exports = { MAX_RADIUS, LOCAL_RADIUS, RADIUS_USAGE, prepare, cancel, pause, tick }
