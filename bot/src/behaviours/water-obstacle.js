'use strict'

const { Vec3 } = require('vec3')
const castle = require('../castle')
const farm = require('../farm-plan')
const { countItems } = require('../perception')
const { stepGen } = require('../step')
const { wetTarget } = require('../bridge/placement-retry')
const { level, reserved, visible, aimedAt } = require('./temporary-water')
const { inHouseFootprint, isOwnPlaced } = require('./util')
const craft = require('./craft')

const spills = new WeakMap()
const air = new Set(['air', 'cave_air', 'void_air'])
const key = p => `${p.x},${p.y},${p.z}`
const count = (bot, name) => countItems(bot, n => n === name)
const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]]

function floor(bot, ctx, p) {
  const b = bot.blockAt(p.offset(0, -1, 0))
  return b && isOwnPlaced(ctx, b) && ctx.placedNames?.get(key(b.position)) === b.name &&
    /^(dirt|cobblestone|stone|stone_bricks|cobbled_deepslate|\w+_planks)$/.test(b.name) ? b : null
}

function safeSite(bot, ctx, p) {
  return !['farm', 'farmbuild', 'build'].includes(ctx.step) &&
    !farm.inFieldAt(ctx.farmBuild, p) && !farm.protects(ctx.farmBuild, p, 'water') &&
    !inHouseFootprint(ctx.home, p) && !reserved(bot, p) &&
    bot.entities && !Object.values(bot.entities).some(e => e?.type === 'player' && e !== bot.entity &&
      (!e.position || p.distanceTo(e.position) < 8))
}

// No inference from a chunk snapshot. Only remember a new spill over a
// verified placement of ours while we were in reach and no peer was.
function install(bot, ctx) {
  if (spills.has(bot) || !bot.on) return
  const list = new Map()
  spills.set(bot, list)
  bot.on('blockUpdate', (old, next) => {
    const p = next?.position
    if (!p || (next.name !== 'water' && old?.name !== 'water')) return
    if (level(next) !== 0) return list.delete(key(p))
    if (!air.has(old?.name) || !floor(bot, ctx, p) || !safeSite(bot, ctx, p) || !visible(bot, p)) return
    const column = bot.world?.getColumnAt?.(p)
    if (!column || !bot.game?.dimension) return
    if (list.size >= 8) list.delete(list.keys().next().value)
    list.set(key(p), { p, column: new WeakRef(column), dimension: bot.game.dimension,
      until: Date.now() + 120000, retry: 0, tries: 0 })
  })
}

// Falling water needs an upstream cell directly above. Horizontal flow
// needs exactly one predecessor, one level stronger. Never guess at a fork.
function source(bot, start) {
  let p = new Vec3(start.x, start.y, start.z)
  for (let i = 0; i < 10; i++) {
    const n = level(bot.blockAt(p))
    if (n == null) return
    const above = p.offset(0, 1, 0)
    const top = bot.blockAt(above)
    if (!top) return
    const up = level(top)
    let from = null
    for (const [x, z] of sides) {
      const q = p.offset(x, 0, z)
      const b = bot.blockAt(q)
      if (!b || /^(bubble_column|kelp|kelp_plant|seagrass|tall_seagrass|lava)$/.test(b.name) ||
          String(b.getProperties?.()?.waterlogged) === 'true') return
      const m = level(b)
      if (m == null) {
        if (b.name === 'water' || b.name === 'flowing_water' || b.name === 'farmland') return
        continue
      }
      if (n === 0 && (m === 0 || m >= 8)) return
      if (n >= 8) return
      if (n > 0 && (m < n || m >= 8)) {
        if (from || (m >= 8 ? 0 : m) !== n - 1) return
        from = q
      }
    }
    if (!n) return air.has(top.name) ? p : null
    if (n >= 8 ? up == null : !from || up != null || top.name === 'water') return
    p = n >= 8 ? above : from
  }
}

// The only castle exception is a spill over our own construction floor
// obstructing an actual blueprint torch. Never fill inside a castle.
function allowed(bot, ctx, r, target, fill) {
  const p = r.p
  const support = floor(bot, ctx, p)
  if (!support || bot.game?.dimension !== r.dimension || !r.column.deref() ||
      bot.world?.getColumnAt?.(p) !== r.column.deref() || !safeSite(bot, ctx, p) || !visible(bot, p)) return false
  if (fill && (bot.entity.position.distanceTo(p.offset(0.5, 0, 0.5)) < 1.5 ||
      !['dirt', 'cobblestone', 'cobbled_deepslate'].includes(support.name))) return false
  return !castle.anyCastle(ctx, (c, own) => {
    if (!castle.apronOf(c, p) && !castle.yardRing(c, p)) return false
    if (!own || fill || ctx.step !== 'castle' || c.phase === 'complete') return true
    const { at } = castle.absPlan(c.site, c.rot, c.blueprintVersion)
    return at.get(key(target))?.kind !== 'torch' || !castle.inFootprint(c, p) ||
      !castle.protects(c, support.position, support.name) ||
      ![undefined, 'air', 'torch'].includes(at.get(key(p))?.kind)
  })
}

function ready(bot, ctx, rec, table) {
  return !ctx.paused && !ctx.unstickNoEdit && !ctx.breath && !ctx.retreat && !ctx.inShelter &&
    !ctx.lead && !ctx.bring && !ctx.fleeTargetId && !ctx.comehome && !ctx.gocastle &&
    !ctx.castleBuildFlight && !ctx.castleFlight && !ctx.farmBuilderFlight &&
    !ctx.gearInFlight && !ctx.eatInFlight && !ctx.digInFlight && !ctx.equipInFlight &&
    !ctx.temporaryEgressHeld && !ctx.reclaimInFlight && !ctx.furnaceInFlight &&
    (!bot.currentWindow || bot.currentWindow === table) && bot.entity?.onGround && !bot.pathfinder?.isMoving?.() &&
    (ctx.recovery || null) === rec
}

function bucketRecipe(bot, ctx) {
  if (count(bot, 'iron_ingot') < 3 || bot.inventory.emptySlotCount() < 2) return
  const table = require('./tablespot').tableStation(bot, ctx, { local: true })?.block
  if (!table || !craft.tableUsable(bot, table, table.position)) return
  const recipe = craft.recipes(bot, 'bucket', table)[0]
  if (recipe) return { recipe, table }
}

function clear(bot, ctx, rec = null) {
  const list = spills.get(bot)
  if (!list?.size || ctx.placeInFlight || ctx.craftInFlight || !ready(bot, ctx, rec)) return false
  const obstacle = () => rec ? bot.entity.position.floored() : wetTarget(bot)
  const target = obstacle()
  const p = target && source(bot, target)
  const r = p && list.get(key(p))
  if (!r || r.until <= Date.now() || r.retry > Date.now() || r.tries >= 2 || !allowed(bot, ctx, r, target, false)) return false
  const find = name => bot.inventory.items().find(i => i.name === name)
  const bucket = find('bucket')
  const op = !bucket && bucketRecipe(bot, ctx)
  const fill = !bucket && !op
  const item = bucket || (fill && find('dirt'))
  if (fill && (!item || !allowed(bot, ctx, r, target, true))) return false

  const gen = stepGen(ctx)
  const body = ctx.body
  const action = rec?.action
  const deadline = Date.now() + 4000
  r.retry = deadline
  r.tries++
  const live = table => {
    const q = obstacle()
    return Date.now() < Math.min(deadline, r.until) && r.retry === deadline && stepGen(ctx) === gen && ctx.body === body &&
      rec?.action === action && ready(bot, ctx, rec, table) && list.get(key(p)) === r &&
      q && key(q) === key(target) && source(bot, q)?.equals(p) && allowed(bot, ctx, r, q, fill)
  }
  void (async () => {
    if (op) {
      ctx.craftInFlight = true
      try {
        await craft.safeCraft(bot, op.recipe, 1, op.table, { ctx, item: 'bucket', guarded: true, keepInventory: true, active: live })
      } finally { ctx.craftInFlight = false }
    }
    const use = item || find('bucket')
    if (!use || !live()) return
    if (bot.heldItem?.name !== use.name) {
      ctx.equipInFlight = true
      try { await bot.equip(use, 'hand') } finally { ctx.equipInFlight = false }
    }
    const valid = () => live() && bot.heldItem?.name === use.name
    if (!valid()) return
    const full = count(bot, 'water_bucket')
    const empty = count(bot, 'bucket')
    if (fill) {
      ctx.placeInFlight = true
      try {
        await bot.placeBlock(floor(bot, ctx, p), new Vec3(0, 1, 0), { canPlace: valid })
      } finally { ctx.placeInFlight = false }
    } else {
      const aim = p.offset(0.5, 0.5, 0.5)
      await bot.lookAt(aim, true)
      const canActivate = () => valid() && aimedAt(bot, aim)
      if (!canActivate()) return
      bot.activateItem(false, { expectedItem: 'bucket', expectedSource: { ...p }, canActivate })
    }
    const verified = () => bot.game?.dimension === r.dimension && bot.world?.getColumnAt?.(p) === r.column.deref() &&
      (fill ? bot.blockAt(p)?.name === use.name :
        air.has(bot.blockAt(p)?.name) && count(bot, 'water_bucket') === full + 1 && count(bot, 'bucket') === empty - 1)
    for (let i = 0; i < 10 && !verified(); i++) await new Promise(resolve => setTimeout(resolve, 100))
    console.log(`water obstacle method=${fill ? 'fill' : 'bucket'} verified=${verified()}`)
  })().catch(() => { console.log('water obstacle interrupted') })
  return true
}

module.exports = { install, clear, source }
