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
const adjacent = [...sides.map(([x, z]) => [x, 0, z]), [0, 1, 0], [0, -1, 0]]

function floor(bot, p) {
  const b = bot.blockAt(p.offset(0, -1, 0))
  return b && /^(dirt|cobblestone|stone|stone_bricks|cobbled_deepslate|\w+_planks)$/.test(b.name) ? b : null
}

function safeSite(bot, ctx, p) {
  // An outlet may stop firing before the obstruction is investigated.
  // Exclude dispensers both at source appearance and at dispatch.
  for (const offset of adjacent) {
    const b = bot.blockAt(p.offset(...offset))
    if (!b || b.name === 'dispenser') return false
  }
  return !['farm', 'farmbuild', 'build'].includes(ctx.step) &&
    !farm.inFieldAt(ctx.farmBuild, p) && !farm.protects(ctx.farmBuild, p, 'water') &&
    !inHouseFootprint(ctx.home, p) && !reserved(bot, p) &&
    bot.entities && !Object.values(bot.entities).some(e => e?.type === 'player' && e !== bot.entity &&
      (!e.position || p.distanceTo(e.position) < 8))
}

// Direct placements carry a blockPlaced event from bridge/interact. The
// builder's aggregate progress never establishes ownership of a floor.
function install(bot, ctx) {
  if (spills.has(bot) || !bot.on) return
  const list = new Map()
  const supports = new Map()
  const recent = []
  const state = { list, supports, recent }
  spills.set(bot, state)
  const note = event => {
    if (recent.length >= 12) state.droppedAt = recent.shift().at
    recent.push({ ...event, at: Date.now() })
  }
  bot.on('bucketSlotChange', poured => {
    note({
      poured: poured && ctx.step === 'castle' && !ctx.recovery && !bot.currentWindow &&
        !ctx.farm?.trench && !ctx.farmBuilderFlight && !ctx.equipInFlight,
      dimension: bot.game?.dimension, gen: stepGen(ctx),
      full: count(bot, 'water_bucket'), empty: count(bot, 'bucket'),
    })
  })
  bot.on('blockPlaced', (_, b) => {
    const column = b?.position && bot.world?.getColumnAt?.(b.position)
    if (!column) return
    if (supports.size >= 256) supports.delete(supports.keys().next().value)
    supports.set(key(b.position), { column: new WeakRef(column), dimension: bot.game.dimension })
  })
  bot.on('blockUpdate', (old, next) => {
    const pos = next?.position
    if (!pos) return
    if (old?.type !== next.type) {
      if (supports.size) supports.delete(key(pos))
      if (list.size) list.delete(`${pos.x},${pos.y + 1},${pos.z}`)
    }
    if (next.name !== 'water' && old?.name !== 'water') return
    const p = new Vec3(pos.x, pos.y, pos.z)
    if (level(next) !== 0) return list.delete(key(p))
    if (level(old) === 0 || !bot.entity?.position || p.distanceTo(bot.entity.position) > 7) return
    const support = floor(bot, p)
    const r = { p, gen: stepGen(ctx), at: Date.now(), retry: 0, tries: 0 }
    note({ source: r })
    if (!air.has(old?.name) || !support || !safeSite(bot, ctx, p) || !visible(bot, p)) return
    const column = bot.world?.getColumnAt?.(p)
    if (!column || !bot.game?.dimension) return
    r.column = new WeakRef(column)
    r.dimension = bot.game.dimension
    r.support = supports.get(key(support.position))
    r.until = r.at + 120000
    if (!r.support && (ctx.step !== 'castle' || ctx.recovery || !ctx.castle?.site)) return
    if (list.size >= 8) list.delete(list.keys().next().value)
    list.set(key(p), r)
  })
}

// The floor never proves who poured. Pair a unique new source and selected
// hand transition, letting the whole multi-slot diff settle to rule out swaps.
function spilled(bot, ctx, r) {
  if (stepGen(ctx) !== r.gen || (!r.support && ctx.recovery) || Date.now() - r.at <= 1000) return false
  if (r.confirmed) return true
  const state = spills.get(bot)
  if (state.droppedAt >= r.at - 1000) return false
  const events = state.recent.filter(e => Math.abs(e.at - r.at) <= 1000)
  const hand = events.find(e => e.poured)
  const confirmed = events.length === 2 && events.some(e => e.source === r) && hand &&
    Math.abs(hand.at - r.at) <= 500 && hand.gen === r.gen && hand.dimension === r.dimension &&
    count(bot, 'water_bucket') === hand.full && count(bot, 'bucket') === hand.empty
  // Once confirmed on our own support, the empty bucket can be stored
  // before recovery. Never relax the stricter batch-floor inventory guard.
  if (confirmed && r.support) r.confirmed = true
  return confirmed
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
  const support = floor(bot, p)
  if (!support || bot.game?.dimension !== r.dimension || !r.column.deref() ||
      bot.world?.getColumnAt?.(p) !== r.column.deref() || !safeSite(bot, ctx, p) || !visible(bot, p)) return false
  if (r.support) {
    if (spills.get(bot).supports.get(key(support.position)) !== r.support ||
        r.support.column.deref() !== r.column.deref() || r.support.dimension !== r.dimension ||
        !isOwnPlaced(ctx, support) || ctx.placedNames?.get(key(support.position)) !== support.name) return false
  } else if (fill || !ctx.castle?.site || !castle.yardRing(ctx.castle, p)) return false
  if (!spilled(bot, ctx, r)) return false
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
  const list = spills.get(bot)?.list
  if (!list?.size || ctx.placeInFlight || ctx.craftInFlight || !ready(bot, ctx, rec)) return false
  for (const r of list.values()) {
    if (r.until <= Date.now()) list.delete(key(r.p))
    else if (r.support && !r.confirmed && r.dimension === bot.game?.dimension) spilled(bot, ctx, r)
  }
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
        await bot.placeBlock(floor(bot, p), new Vec3(0, 1, 0), { canPlace: valid })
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
