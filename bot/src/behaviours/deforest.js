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
const AIR = new Set(['air', 'cave_air', 'void_air'])
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const WOOD = /^(?:(?!stripped_).+_log|crimson_stem|warped_stem)$/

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
  say(bot, `deforest ${why ? 'stopped: ' + why : remaining || job.missed ? 'partly complete' : 'done'} — cut ${job.cut}, stored ${job.stored} planks${used}${remaining ? `, ${remaining} targets left` : ''}${job.missed ? `, ${job.missed} drops missed` : ''}`)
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

function provision(bot, ctx, job, planks, now) {
  if (job.newChests >= NEW_CHESTS_PER_BATCH) {
    finish(bot, ctx, job, 'new chests could not take the harvest; keeping the planks')
    return
  }
  const chest = bot.inventory.items().find(item => item.name === 'chest')
  if (chest) { placeChest(bot, ctx, job, chest, now); return }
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
  const need = table || carriedTable ? 8 : 12
  const pack = Object.fromEntries(planks.map(name => [name, count(bot, name) - (job.base.get(name) || 0)]))
  const total = Object.values(pack).reduce((n, amount) => n + amount, 0)
  if (total < need) {
    if (job.logs.length && bot.inventory.emptySlotCount() >= 2) {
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
    } finally {
      job.used += Object.entries(pack).reduce((spent, [wood, amount]) =>
        spent + Math.max(0, amount - Math.max(0, count(bot, wood) - (job.base.get(wood) || 0))), 0)
    }
    if (!active()) return
    if (!job.paused && count(bot, name) <= before) throw new Error('craft did not land')
  })
}

function bankTick(bot, ctx, job, now) {
  for (const name of job.wood) {
    const logs = count(bot, name) - (job.base.get(name) || 0)
    if (logs <= 0) continue
    const plank = name.replace(/_(?:log|stem)$/, '_planks')
    const type = bot.registry.itemsByName[plank]?.id
    const recipe = type == null ? null : bot.recipesFor(type, null, 1, null)
      .find(r => r.delta.some(i => i.id === bot.registry.itemsByName[name]?.id && i.count === -1))
    if (!recipe) { finish(bot, ctx, job, `no recipe for ${name}`); return }
    if (bot.inventory.emptySlotCount() < 1) { finish(bot, ctx, job, 'inventory full'); return }
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'craft', async (active) => {
      const before = count(bot, name)
      await bot.craft(recipe, 1, null)
      if (active() && count(bot, name) >= before) throw new Error('log was not consumed')
    })
    return
  }
  const planks = [...new Set([...job.wood].map(name => name.replace(/_(?:log|stem)$/, '_planks')))]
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
  if (job.batch >= BATCH_LOGS || !job.logs.length || (job.batch && bot.inventory.emptySlotCount() < 2)) {
    bankTick(bot, ctx, job, now)
    return
  }
  if (bot.inventory.emptySlotCount() < 2) { finish(bot, ctx, job, 'inventory full'); return }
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
