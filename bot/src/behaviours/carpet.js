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
const { wallLight } = require('../wall-light')
const { floorCells } = require('../carpet-floor')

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

function floor(bot, p) {
  const base = bot.blockAt(p.minus(up))
  if (base?.boundingBox !== 'block' || isInteractRef(base.name)) return false
  if (base.name.endsWith('_slab')) {
    const props = base.getProperties?.()
    return ['top', 'double'].includes(props?.type) && !base.isWaterlogged && String(props.waterlogged) !== 'true'
  }
  return !/(?:stairs|fence|wall|trapdoor|carpet|bed|farmland|path)$/.test(base.name)
}

const weeds = new Set(['short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush'])

function open(bot, p, prepare = false) {
  const name = bot.blockAt(p)?.name
  if (name !== 'air' && !(prepare && bot.dig && (weeds.has(name) || name === 'torch'))) return false
  const head = bot.blockAt(p.plus(up))?.name
  return (head === 'air' || head === 'wall_torch' || (weeds.has(name) && head === name)) && floor(bot, p)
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

function source(bot, ctx, job, lighting = false) {
  const items = bot.inventory.items()
  const pack = stock(items)
  const carried = lighting ? undefined : material(pack, job.beds)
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
    const name = lighting ? chest.contents.torch > 0 && 'torch' : material(combined, job.beds)
    if (name) return { name, chest }
  }
}

function ready(bot, ctx, facts, now, castleOnly = false, allowPrep = false) {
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
  if (!job.supply && !allowPrep) return false
  job.prepOnly = !job.supply
  job.cleared = 0
  // Temporary scaffolds disappear during the next sweep. Only mount
  // castle lighting on permanent walls, away from planned windows.
  job.walls = (ref, pos) => homes.every(h => {
    const st = h.castle
    if (!st || !castle.inFootprint(st, ref)) return true
    const plan = castle.absPlan(st.site, st.rot, st.blueprintVersion).at
    return ['stone', 'frame', 'planks'].includes(plan.get(chestKeyOf(ref))?.kind) &&
      !plan.has(chestKeyOf(pos)) && !castle.decorPlan(st.site, st.rot, st.blueprintVersion).at.has(chestKeyOf(pos))
  })
  job.cells = homes.flatMap(home => floorCells(home, bot)).filter(p => open(bot, p, true))
  if (job.prepOnly) {
    // A blueprint light still needs a finished rug for the repair pass.
    // Extra lighting and vegetation can move while wool is being gathered.
    const planned = new Set(homes.flatMap(h => residence.of(h).lights(h)
      .map(c => [h.site.x + c.dx, h.site.y + (c.dy || 0), h.site.z + c.dz].join())))
    job.cells = job.cells.filter(p => {
      const n = bot.blockAt(p)?.name
      return !planned.has(chestKeyOf(p)) && (weeds.has(n) || n === 'torch')
    })
  }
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
    const progress = job.laid || job.cleared
    job.retry = Date.now() + (progress ? 30000 : 90000)
    console.log(`carpet end=${why} laid=${job.laid} cleared=${job.cleared}`)
    return progress ? stepDone(ctx, gen) : stepFailed(ctx, why, gen)
  }
  if (Date.now() > job.until || job.laid + job.cleared >= MAX_TILES) return finish('batch')
  if (!valid()) return
  const here = bot.entity.position
  job.cells = job.cells.filter(p => open(bot, p, true) && (!job.prepOnly || bot.blockAt(p)?.name !== 'air'))
  if (!job.cells.length) return finish('batch-ended')
  const supply = job.supply || (!job.prepOnly && source(bot, ctx, job))
  if (!supply && !job.prepOnly) return finish('no-stock')
  const { chest, name } = supply
  const craft = !chest && name?.endsWith('_wool')
  // Cover adjacent holes before moving off a bare tile underfoot.
  const feet = here.floored()
  const score = p => p.equals(feet) ? REACH : distance(p, here)
  const tile = !chest && !craft && (job.cells.find(q => q === job.pinned) || job.cells.sort((a, b) => score(a) - score(b))[0])
  const block = tile && bot.blockAt(tile)
  const mount = block?.name === 'torch' && wallLight(bot, tile, true, job.walls)
  const torch = mount && !mount.lit && bot.inventory.items().find(i => i.name === 'torch')
  const skipTile = () => {
    job.cells = job.cells.filter(q => q !== tile)
    job.pinned = null
  }
  if (block?.name === 'torch' && !torch && !mount?.lit) {
    const refill = mount && source(bot, ctx, job, true)
    if (!refill) return skipTile()
    job.pinned = tile
    job.supply = refill
    return
  }
  // Keep the original floor task while walking to its replacement light.
  const lighting = mount && !mount.lit
  if (lighting) job.pinned = tile
  const p = chest || (lighting ? new Vec3(mount.pos.x, tile.y, mount.pos.z) : tile)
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
      if (!chest) skipTile()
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
      if (lighting) {
        const canPlace = () => valid() && bot.heldItem?.name === 'torch' && bot.blockAt(tile)?.name === 'torch' &&
          wallLight(bot, tile, true, job.walls)?.ref?.equals(mount.ref)
        await bot.equip(torch, 'hand')
        if (canPlace()) await bot.placeBlock(bot.blockAt(mount.ref), mount.face, { canPlace })
        if (bot.blockAt(mount.pos)?.name !== 'wall_torch') skipTile()
        else console.log(`carpet wall torch=${chestKeyOf(mount.pos)} floor=${chestKeyOf(tile)}`)
        return
      }
      skipTile()
      if (block.name !== 'air') {
        const canDig = () => valid() && bot.blockAt(p)?.name === block.name && open(bot, p, true) &&
          (weeds.has(block.name) || (block.name === 'torch' && !!wallLight(bot, p)))
        if (!canDig()) return
        await bot.dig(block, undefined, undefined, canDig)
        if (!valid() || !open(bot, p)) return
        job.cleared++
        console.log(`carpet cleared=${chestKeyOf(p)} block=${block.name}`)
      }
      if (job.prepOnly) return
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
      if (lighting) skipTile()
      if (craft) finish('craft-failed')
    }
  }).finally(() => { job.busy = false })
}

module.exports = { ready, run, floorCells, busy: ctx => jobs.get(ctx)?.busy }
