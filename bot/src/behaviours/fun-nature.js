'use strict'

// Nature fun projects (idkcraft-l6o2.2/.3): a tree oasis and a flower field,
// planted by the fun runner from pack or remembered-chest stock.
const projects = require('./fun-projects')
const { isSaplingName } = require('./harvest')
const { stockOf } = require('../cheststock')
const { Vec3 } = require('vec3')
const danger = require('../danger')
const castle = require('../castle')
const { isStructureMarker } = require('./flat')
const { protectedReason } = require('./util')

// Single-block flowers only: two-tall flowers need a second cell.
const FLOWERS = new Set(['dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip',
  'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'torchflower'])
// A lone dark oak never grows (2x2 only), as in reforest.
const isSapling = (n) => isSaplingName(n) && n !== 'dark_oak_sapling'
const isFlower = (n) => FLOWERS.has(n)

// [{ name, count }] of matching items in the pack and remembered chests, most first.
// extra: { name: count } on top of the stock (wild flowers the acquirer can pick).
function stockList(bot, ctx, test, extra = {}) {
  const names = new Set(Object.keys(extra))
  try { for (const it of bot.inventory.items()) if (it && test(it.name)) names.add(it.name) } catch (_) { /* pack unreadable */ }
  for (const c of [...(ctx.chests || []), ...(ctx.peerChests || [])]) {
    for (const n of Object.keys((c && c.contents) || {})) if (test(n)) names.add(n)
  }
  return [...names].map((name) => ({ name, count: stockOf(bot, ctx, (n) => n === name) + (extra[name] || 0) }))
    .filter((s) => s.count > 0).sort((a, b) => b.count - a.count)
}

// A plant cell is safe as in reforest's plantSpotOk: no danger memory, no
// known castle footprint/yard, no protected soil (a planting must never root
// in someone's build). Soil the site prep lays is checked by the builder.
function spotSafe(bot, ctx, site, dx, dz) {
  const p = { x: site.x + dx, y: site.y, z: site.z + dz }
  try {
    if (danger.near(ctx, p)) return false
    if (castle.anyCastle(ctx, (c) => castle.inFootprint(c, p) || castle.yardRing(c, p))) return false
    if ((site.prep || []).some((c) => c.kind === 'soil' && c.dx === dx && c.dz === dz)) return true
    const soil = bot.blockAt(new Vec3(p.x, p.y - 1, p.z))
    return !(soil && protectedReason(bot, soil, ctx))
  } catch (_) { return false }
}

// Danger memory as survey avoid boxes, so the site search skips past a mark.
function dangerAvoid(ctx) {
  const r = danger.AVOID_RADIUS
  return danger.spots(ctx).map((s) => ({ x0: Math.floor(s.x - r), z0: Math.floor(s.z - r), x1: Math.ceil(s.x + r), z1: Math.ceil(s.z + r) }))
}

// A wild flower is natural when it grows on plain soil with no built block
// (flat's structure markers, farmland, paths) within 2 and outside a
// recorded flower field: a player's garden is never counted or picked.
const WILD_RADIUS = 32
const WILD_SOIL = new Set(['grass_block', 'dirt', 'podzol'])
const MARGIN = 2
const isBuilt = (n) => !isFlower(n) && (isStructureMarker(n) || n === 'farmland' || n === 'dirt_path')
function naturalFlower(bot, ctx, p) {
  if (!WILD_SOIL.has(bot.blockAt(p.offset(0, -1, 0))?.name)) return false
  const f = ctx.funProject
  if (f?.id === 'flowers' && f.site && p.x >= f.site.x - MARGIN && p.x < f.site.x + f.site.w + MARGIN &&
    p.z >= f.site.z - MARGIN && p.z < f.site.z + f.site.d + MARGIN) return false
  for (let dx = -MARGIN; dx <= MARGIN; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -MARGIN; dz <= MARGIN; dz++) if (isBuilt(bot.blockAt(p.offset(dx, dy, dz))?.name)) return false
    }
  }
  return true
}

// Natural wild flowers nearby by name: the acquirer picks them like any block drop.
function wildFlowers(bot, ctx) {
  const out = {}
  try {
    const ids = [...FLOWERS].map((n) => bot.registry.blocksByName[n]?.id).filter(Number.isInteger)
    for (const p of bot.findBlocks({ matching: ids, maxDistance: WILD_RADIUS, count: 64 })) {
      const n = bot.blockAt(p)?.name
      if (isFlower(n) && naturalFlower(bot, ctx, p)) out[n] = (out[n] || 0) + 1
    }
  } catch (_) { /* world unreadable: stock only */ }
  return out
}

// Acquire source veto for the field: a flower source must be natural; an
// unloaded remembered flower cannot be checked, so it is skipped.
function acceptSource(bot, ctx, pos) {
  try {
    const p = new Vec3(pos.x, pos.y, pos.z)
    const b = bot.blockAt(p)
    if (!isFlower(b ? b.name : pos.name)) return true
    return !!b && naturalFlower(bot, ctx, p)
  } catch (_) { return false }
}

// Up to n items, round-robin over the stocked kinds so a mix shows.
function allot(stock, n) {
  const out = []
  for (let i = 0; out.length < n && stock.some((s) => s.count > i); i++) {
    for (const s of stock) if (s.count > i && out.length < n) out.push(s.name)
  }
  return out
}

// Oasis: 7x7, saplings 4 apart (corners of the inner 5x5) plus the centre,
// or a one-block pool in the centre when a bucket is already on hand.
const OASIS = 7
const TREES = [[1, 1], [5, 1], [1, 5], [5, 5]]
const MID = 3
const MIN_SAPLINGS = 2

function oasisFeasible(bot, ctx) {
  return stockOf(bot, ctx, isSapling) >= MIN_SAPLINGS
}

function oasisSite(bot, ctx) {
  const pool = stockOf(bot, ctx, (n) => n === 'water_bucket' || n === 'bucket') > 0
  const isPit = (dx, dz) => pool && dx === MID && dz === MID
  const site = projects.gradedSite(bot, ctx, { w: OASIS, d: OASIS, needsSoil: () => true, omitSoil: isPit, avoid: dangerAvoid(ctx) })
  if (!site) return null
  const spots = (pool ? TREES : [...TREES, [MID, MID]]).filter(([dx, dz]) => spotSafe(bot, ctx, site, dx, dz))
  const saplings = allot(stockList(bot, ctx, isSapling), spots.length)
  if (saplings.length < MIN_SAPLINGS) return null
  return { ...site, plants: saplings.map((block, i) => ({ dx: spots[i][0], dz: spots[i][1], block })), pool }
}

function oasisPlan(site) {
  const cells = (site.plants || []).map(({ dx, dz, block }) => ({ dx, dy: 0, dz, kind: 'block', block }))
  if (site.pool) cells.unshift({ dx: MID, dy: -1, dz: MID, kind: 'clear' }, { dx: MID, dy: -1, dz: MID, kind: 'water' })
  return cells
}

// Flower field: 9x5, flowers on the checkerboard so the bot can walk it.
const FIELD_W = 9
const FIELD_D = 5
const MIN_FLOWERS = 6
const FIELD_SPOTS = []
for (let dz = 0; dz < FIELD_D; dz++) for (let dx = 0; dx < FIELD_W; dx++) if ((dx + dz) % 2 === 0) FIELD_SPOTS.push([dx, dz])

// Stocked plus wild flowers count.
// shortcut: bone meal is not counted (no bonemeal-grass acquire route yet); add it with that route.
function fieldFeasible(bot, ctx) {
  return stockList(bot, ctx, isFlower, wildFlowers(bot, ctx)).reduce((n, s) => n + s.count, 0) >= MIN_FLOWERS
}

function fieldSite(bot, ctx) {
  const site = projects.gradedSite(bot, ctx, { w: FIELD_W, d: FIELD_D, needsSoil: () => true, avoid: dangerAvoid(ctx) })
  if (!site) return null
  const spots = FIELD_SPOTS.filter(([dx, dz]) => spotSafe(bot, ctx, site, dx, dz))
  const flowers = allot(stockList(bot, ctx, isFlower, wildFlowers(bot, ctx)), spots.length)
  if (flowers.length < MIN_FLOWERS) return null
  return { ...site, plants: flowers.map((block, i) => ({ dx: spots[i][0], dz: spots[i][1], block })) }
}

function fieldPlan(site) {
  return (site.plants || []).map(({ dx, dz, block }) => ({ dx, dy: 0, dz, kind: 'block', block }))
}

projects.register({ id: 'oasis', weight: 1, feasible: oasisFeasible, pickSite: oasisSite, plan: oasisPlan })
projects.register({ id: 'flowers', weight: 1, feasible: fieldFeasible, pickSite: fieldSite, plan: fieldPlan, accept: acceptSource })

module.exports = { isFlower, isSapling, oasisPlan, fieldPlan, acceptSource }
