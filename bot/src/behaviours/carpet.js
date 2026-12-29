'use strict'

// Furnish existing rooms in small batches. Empty floor cells in the loaded
// world are the work queue, so peers and restarts see completed tiles.
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const castle = require('../castle')
const residence = require('../residence')
const { stepDone, stepFailed, stepGen } = require('../step')
const { WOOL_COLORS } = require('./wool')
const { withChest, ordinaryStorageWork } = require('./packroom')
const { clearGoal, issueGoal, isInteractRef } = require('./util')
const { chestKeyOf, distance } = require('../supply-chests')

const up = new Vec3(0, 1, 0)
const jobs = new WeakMap()
const MAX_TILES = 12
const REACH = 3.75

function rooms(ctx) {
  const homes = [ctx.home, ctx.hutHome].filter(h => h?.built && h.site && (!h.kind || ['house', 'hut', 'castle'].includes(h.kind)))
  for (const st of [ctx.castleShelf, ctx.castle]) {
    if (st?.phase !== 'complete' || !st.site || !(st.blueprintVersion >= 2) ||
        castle.isLighthouse(st.blueprintVersion) || homes.some(h => distance(h.site, st.site) === 0)) continue
    homes.push(residence.castleHome(st))
  }
  return homes
}

// Only the living floors, never the towers, attic, partitions or approach
// lane. Keep furnishing slots free even when those blocks are still missing.
function floorCells(home) {
  const desc = residence.of(home)
  const { site } = home
  const key = chestKeyOf
  const reserved = new Set([desc.entrance(home).inside, desc.table(home)].filter(Boolean).map(key))
  const at = c => new Vec3(site.x + c.dx, site.y + (c.dy || 0), site.z + c.dz)
  for (const c of [...desc.lights(home), ...desc.chest(home), ...desc.furnace(home)]) reserved.add(key(at(c)))
  for (const b of desc.beds(home)) for (const p of [b.head, b.foot, b.sleep]) if (p) reserved.add(key(p))
  const cells = []
  if (home.kind === 'castle') {
    const v = home.castle.blueprintVersion
    if (!(v >= 2) || castle.isLighthouse(v)) return []
    const bp = castle.blueprintOf(v)
    const scale = i => Math.round(i * (bp.scale || 1))
    const local = []
    for (const dy of bp.LEVELS?.floors || [0, 4]) {
      for (let dx = scale(7) + 1; dx < scale(24) - 1; dx++) {
        for (let dz = scale(7) + 1; dz < scale(20) - 1; dz++) {
          if ((dx < scale(12) || dx >= scale(19)) && (dz < scale(12) || dz >= scale(15))) continue
          local.push({ dx, dy, dz })
        }
      }
    }
    for (const c of castle.absPlan(site, home.rot, v).cells) {
      reserved.add(key(c))
      if (c.kind === 'stairs') {
        // Leave the flight and its approach clear. Flat landing tiles
        // beside the top tread are one level higher than the approach.
        reserved.add(key(new Vec3(c.x, c.y + 1, c.z)))
        for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          reserved.add(key(new Vec3(c.x + x, c.y, c.z + z)))
        }
      }
    }
    for (const c of castle.decorPlan(site, home.rot, v).cells) reserved.add(key(c))
    for (const c of castle.rotatePlan(local, home.rot, v)) cells.push(at(c))
  } else if (home.v === 2) {
    for (const c of require('./build').blueprintFor(home)) if (c.dy === 0 && c.kind === 'clear') cells.push(at(c))
  } else {
    for (const dx of [1, 2]) for (const dz of [1, 2]) cells.push(at({ dx, dz }))
  }
  return cells.filter(p => !reserved.has(key(p)))
}

function floor(bot, p) {
  const base = bot.blockAt(p.minus(up))
  if (base?.boundingBox !== 'block' || isInteractRef(base.name)) return false
  if (base.name.endsWith('_slab')) {
    const props = base.getProperties?.()
    return ['top', 'double'].includes(props?.type) && !base.isWaterlogged && String(props.waterlogged) !== 'true'
  }
  return !/(?:stairs|fence|wall|trapdoor|carpet|bed|farmland|path)$/.test(base.name)
}

function open(bot, p) {
  return floor(bot, p) && bot.blockAt(p)?.name === 'air' && bot.blockAt(p.plus(up))?.name === 'air'
}

// A near goal can stop underneath a landing or on the last bare tile.
// Stand beside it on the target level, including already carpeted cells.
function approach(bot, p) {
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const q = p.offset(x, 0, z)
    const feet = bot.blockAt(q)?.name
    if ((feet === 'air' || feet?.endsWith('_carpet')) && floor(bot, q) && bot.blockAt(q.plus(up))?.name === 'air') {
      return new goals.GoalBlock(q.x, q.y, q.z)
    }
  }
  return new goals.GoalNear(p.x, p.y, p.z, 1)
}

function stock(items) {
  const sums = {}
  for (const i of items) sums[i.name] = (sums[i.name] || 0) + i.count
  return sums
}

function material(counts, beds) {
  for (const color of WOOL_COLORS) if (counts[color + '_carpet'] > 0) return color + '_carpet'
  const reserve = beds === 'none' ? 6 : beds === 'one' ? 3 : 0
  for (const color of WOOL_COLORS) if (counts[color + '_wool'] >= 2 + reserve) return color + '_wool'
}

function source(bot, ctx, job) {
  const items = bot.inventory.items()
  const pack = stock(items)
  const carried = material(pack, job.beds)
  // Guarded carpet crafting cannot bank or discard items. A full pack
  // needs the first matching stack to empty when two wool are consumed.
  if (carried?.endsWith('_wool') && bot.inventory.emptySlotCount?.() === 0 &&
      items.find(i => i.name === carried).count > 2) return null
  if (carried) return { name: carried }
  if (!(bot.inventory.emptySlotCount?.() > 0)) return null
  const reads = new Map()
  for (const c of [...(ctx.chests || []), ...require('./stockpile').refreshPeerChests(bot, ctx)]) {
    const k = chestKeyOf(c)
    if (!k || !c.contents || job.skip.has(k) || distance(bot.entity.position, c) > 96) continue
    if (!reads.has(k) || (c.at || 0) > (reads.get(k).at || 0)) reads.set(k, c)
  }
  const d = c => distance(bot.entity.position, c)
  for (const chest of [...reads.values()].sort((a, b) => d(a) - d(b))) {
    const combined = { ...pack }
    for (const [name, n] of Object.entries(chest.contents)) combined[name] = (combined[name] || 0) + n
    const name = material(combined, job.beds)
    if (name) return { name, chest }
  }
}

function ready(bot, ctx, facts, now, castleOnly = false) {
  if (!ordinaryStorageWork(ctx) || !bot.entity?.position || !bot.inventory?.items || !bot.pathfinder ||
      !bot.placeBlock || !bot.blockAt || bot.entity.isInWater || bot.currentWindow || ctx.placeInFlight ||
      ctx.digInFlight || ctx.castleBuildFlight || ctx.buildCellsInFlight) return false
  const old = jobs.get(ctx)
  if (old?.busy || now < old?.retry) return false
  const job = { beds: facts.beds, skip: new Set(), retry: now + 30000, laid: 0 }
  jobs.set(ctx, job)
  const pos = bot.entity.position
  const homes = rooms(ctx).filter(h => (!castleOnly || h.kind === 'castle') && distance(h.site, pos) <= 96)
  if (!homes.length) return false
  job.supply = source(bot, ctx, job)
  if (!job.supply) return false
  job.cells = homes.flatMap(floorCells).filter(p => open(bot, p))
  if (!job.cells.length) return false
  job.until = now + 90000
  return true
}

function run(bot, ctx) {
  const job = jobs.get(ctx)
  const gen = stepGen(ctx)
  if (!job) return stepFailed(ctx, 'no-target', gen)
  if (job.busy) return
  const valid = () => ctx.step === 'carpet' && stepGen(ctx) === gen && jobs.get(ctx) === job &&
    ordinaryStorageWork(ctx) && ctx.body?.owner === 'work' && !ctx.breath && !ctx.retreat
  const stop = () => {
    if (job.goal && bot.pathfinder.goal === job.goal) clearGoal(bot, ctx)
    job.goal = null
  }
  const finish = why => {
    stop()
    job.retry = Date.now() + (job.laid ? 30000 : 90000)
    console.log(`carpet end=${why} laid=${job.laid}`)
    return job.laid ? stepDone(ctx, gen) : stepFailed(ctx, why, gen)
  }
  if (Date.now() > job.until || job.laid >= MAX_TILES) return finish('batch')
  if (!valid()) return
  const here = bot.entity.position
  job.cells = job.cells.filter(p => open(bot, p))
  if (!job.cells.length) return finish('batch-ended')
  const supply = job.supply || source(bot, ctx, job)
  if (!supply) return finish('no-stock')
  const { chest, name } = supply
  const craft = !chest && name.endsWith('_wool')
  // Cover adjacent holes before moving off a bare tile underfoot.
  const feet = here.floored()
  const score = p => p.equals(feet) ? REACH : distance(p, here)
  const p = chest || (!craft && job.cells.sort((a, b) => score(a) - score(b))[0])
  // Upper floors can be within click distance through a ceiling. Walk
  // to the same level first, rather than consuming an unreachable cell.
  if (p && (distance(p, here) > REACH || (!chest && (Math.abs(p.y - here.y) > 0.6 || p.equals(feet))))) {
    if (!job.goal || job.key !== chestKeyOf(p)) {
      job.key = chestKeyOf(p)
      job.goal = chest ? new goals.GoalNear(p.x, p.y, p.z, 2) : approach(bot, p)
      job.goal.tidyWalk = true
      job.walkAt = Date.now()
      issueGoal(bot, ctx, job.goal, 'carpet:' + job.key, false)
    } else if (Date.now() - job.walkAt > 30000 || (ctx.lastPathStatus === 'noPath' && !bot.pathfinder.isMoving())) {
      stop()
      job.skip.add(job.key)
      if (!chest) job.cells.shift()
      job.supply = null
    } else if (bot.pathfinder.goal !== job.goal) {
      issueGoal(bot, ctx, job.goal, 'carpet:' + job.key, false)
    }
    return
  }
  stop()
  job.busy = true
  const act = async () => {
    job.supply = null
    if (chest) {
      job.skip.add(chestKeyOf(chest))
      await withChest(bot, ctx, async win => {
        const i = win.containerItems().find(i => i.name === name)
        if (!i || !valid()) return
        const n = Math.min(i.count, MAX_TILES)
        await win.withdraw(i.type, i.metadata, n)
        console.log(`carpet supply=${name} count=${n}`)
      }, chest, valid, valid)
    } else if (craft) {
      const { recipes, safeCraft } = require('./craft')
      const carpet = name.replace(/_wool$/, '_carpet')
      const recipe = recipes(bot, carpet, null).find(r => !r.requiresTable && r.result.count === 3)
      if (!recipe) return finish('no-recipe')
      const n = stock(bot.inventory.items())[carpet] || 0
      await safeCraft(bot, recipe, 1, null, { ctx, active: valid, guarded: true, keepInventory: true })
      if (!valid()) return
      if (!(stock(bot.inventory.items())[carpet] > n)) return finish('craft-missed')
      console.log(`carpet craft=${carpet}`)
    } else {
      job.cells.shift()
      const item = bot.inventory.items().find(i => i.name === name)
      if (!item) return
      await bot.equip(item, 'hand')
      const canPlace = () => valid() && bot.heldItem?.name === name && !p.equals(bot.entity.position.floored()) && open(bot, p)
      if (!canPlace()) return
      await bot.placeBlock(bot.blockAt(p.minus(up)), up, { canPlace })
      if (valid() && bot.blockAt(p)?.name === name) {
        job.laid++
        console.log(`carpet placed=${chestKeyOf(p)} name=${name}`)
      }
    }
  }
  act().catch(err => {
    if (valid()) {
      console.log(`carpet failed=${err.code || err.name} target=${p ? chestKeyOf(p) : name}`)
      if (craft) finish('craft-failed')
    }
  }).finally(() => { job.busy = false })
}

module.exports = { ready, run, floorCells, busy: ctx => jobs.get(ctx)?.busy }
