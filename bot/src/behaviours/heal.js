'use strict'

// Heal step (idkcraft-mhv0.2): refill due scar-ledger cells (src/scars.js)
// bottom-up with one bot.buildCells batch at a time (v2 body). Each cell is
// re-checked right before its batch: a cell that is no longer air, is planned
// or sits next to a player build drops out of the ledger; an occupied,
// unsupported or unloaded cell waits. A column's top cell takes the surface
// family of its rim, lower cells the ledgered block (or any fill block).
// Pack stock only, above the castle/shelter reserves. Bounded per step.

const { Vec3 } = require('vec3')
const scars = require('../scars')
const { stepDone, stepGen } = require('../step')
const { SCAFFOLD_LOW } = require('../budget')

const BATCH_R = 8
const MAX_PLACED = 48
const MAX_MS = 3 * 60 * 1000
const MAX_FAILS = 3
const HOLD_MS = 5 * 60 * 1000 // nothing fillable now: let the menu move on
const STONE = new Set(['stone', 'cobblestone', 'cobbled_deepslate', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff'])
const FILL = new Set(['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', ...STONE])
const DIRTY = new Set(['dirt', 'grass_block', 'podzol', 'coarse_dirt', 'rooted_dirt', 'mycelium'])
const LOWER = { stone: 'cobblestone', deepslate: 'cobbled_deepslate', grass_block: 'dirt', podzol: 'dirt', mycelium: 'dirt' }
const isAir = (b) => /^(air|cave_air|void_air)$/.test(b.name)
let said = false

// Spendable pack blocks: per-name counts plus the reserve pools (castle
// stone reserve SCAFFOLD_LOW + shelter pillar, shelter dirt reserve).
function stock(bot) {
  const count = {}
  try {
    for (const it of bot.inventory.items() || []) if (it && it.count > 0) count[it.name] = (count[it.name] || 0) + it.count
  } catch (_) { /* no inventory: none */ }
  const shelter = require('./castle').SHELTER_RESERVE
  let stone = -(SCAFFOLD_LOW + shelter)
  for (const n of STONE) stone += count[n] || 0
  return { count, pool: { stone, dirt: (count.dirt || 0) - shelter } }
}
const poolOf = (n) => (STONE.has(n) ? 'stone' : n === 'dirt' ? 'dirt' : null)
function can(s, n) {
  const p = poolOf(n)
  return (s.count[n] || 0) > 0 && (!p || s.pool[p] > 0)
}
function take(s, n) {
  s.count[n]--
  const p = poolOf(n)
  if (p) s.pool[p]--
  return n
}
function anyStock(bot) {
  const s = stock(bot)
  return [...FILL, 'sand', 'red_sand', 'gravel'].some((n) => can(s, n))
}

// Top cell: the rim's surface family; null = wait for that block.
function topBlock(bot, e, s) {
  const tally = {}
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const b = (dx || dz) && bot.blockAt(new Vec3(e.x + dx, e.y, e.z + dz))
      if (!b || isAir(b)) continue
      const f = DIRTY.has(b.name) ? 'dirt' : STONE.has(b.name) ? 'stone' : /^(sand|red_sand|gravel)$/.test(b.name) ? b.name : null
      if (f) tally[f] = (tally[f] || 0) + 1
    }
  }
  const own = DIRTY.has(e.name) ? 'dirt' : STONE.has(e.name) ? 'stone' : e.name
  const fam = Object.keys(tally).sort((a, b) => tally[b] - tally[a])[0] || own
  const want = fam === 'dirt' ? ['grass_block', 'dirt'] : fam === 'stone' ? ['stone', 'cobblestone', 'deepslate', 'cobbled_deepslate'] : [fam]
  const n = want.find((w) => can(s, w))
  return n ? take(s, n) : null
}

function lowerBlock(e, s) {
  const n = [e.name, LOWER[e.name]].find((w) => w && FILL.has(w) && can(s, w)) || [...FILL].find((w) => can(s, w))
  return n ? take(s, n) : null
}

function drop(ctx, e, why) {
  const i = (ctx.scars || []).indexOf(e)
  if (i >= 0) ctx.scars.splice(i, 1)
  console.log(`heal drop ${e.x},${e.y},${e.z} why=${why}`)
}

function strike(ctx, e, why) {
  e.fails = (e.fails || 0) + 1
  if (e.fails < MAX_FAILS) return
  console.log(`heal retire ${e.x},${e.y},${e.z} ${e.name} why=${why}`)
  drop(ctx, e, 'retired')
}

// Re-verified cells of the nearest fillable due group, bottom-up, each with a block.
function plan(bot, ctx, h, cap) {
  const due = scars.due(bot, ctx).filter((e) => (e.fails || 0) < MAX_FAILS)
  const seen = new Set()
  for (const c0 of due) {
    if (seen.has(c0)) continue
    const group = due.filter((e) => !seen.has(e) && Math.hypot(e.x - c0.x, e.y - c0.y, e.z - c0.z) <= BATCH_R).sort((a, b) => a.y - b.y)
    for (const e of group) seen.add(e)
    const cells = planGroup(bot, ctx, h, group)
    if (cells.length) return cells.slice(0, cap) // bottom-up prefix keeps every floor
  }
  return null
}

function planGroup(bot, ctx, h, group) {
  const flat = require('./flat')
  const occ = require('../cell-occupancy')
  const litter = require('../litter')
  const k = (x, y, z) => `${x},${y},${z}`
  const inGroup = new Set(group.map((e) => k(e.x, e.y, e.z)))
  const ok = new Set()
  const s = stock(bot)
  const cells = []
  for (const e of group) {
    const pos = new Vec3(e.x, e.y, e.z)
    const b = bot.blockAt(pos)
    if (!b) { h.why = 'unloaded'; continue } // never blind
    if (!isAir(b)) { drop(ctx, e, `now-${b.name}`); continue }
    const marker = flat.structureNear(bot, e.x, e.y, e.z)
    if (marker || litter.planned(ctx, pos, e.name)) { drop(ctx, e, marker ? `near-${marker}` : 'planned'); continue }
    if (occ.cellOccupied(bot, e.x, e.y, e.z) || occ.cellOccupiedByMob(bot, e.x, e.y, e.z)) { h.why = 'occupied'; continue }
    const below = bot.blockAt(pos.offset(0, -1, 0))
    const floored = ok.has(k(e.x, e.y - 1, e.z)) || (below && below.boundingBox === 'block' && !flat.isLiquidName(below.name))
    if (!floored) { h.why = 'no-floor'; continue }
    const top = !inGroup.has(k(e.x, e.y + 1, e.z))
    const block = top ? topBlock(bot, e, s) : lowerBlock(e, s)
    if (!block) { h.why = top ? 'top-waits' : 'no-fill'; continue }
    ok.add(k(e.x, e.y, e.z))
    cells.push({ e, block })
  }
  return cells
}

function finish(bot, ctx, h, gen, why) {
  const left = scars.due(bot, ctx).length
  console.log(`heal filled=${h.placed} left=${left} why=${why}`)
  if (!h.placed) ctx.healHoldUntil = Date.now() + HOLD_MS
  stepDone(ctx, gen)
}

function heal(bot, ctx) {
  const gen = stepGen(ctx)
  const now = Date.now()
  const h = ctx.heal && ctx.heal.gen === gen ? ctx.heal : (ctx.heal = { gen, t0: now, placed: 0, why: null, ended: false })
  if (h.ended || ctx.buildCellsInFlight) return
  if (h.stop || h.placed >= MAX_PLACED || now - h.t0 >= MAX_MS) { h.ended = true; return finish(bot, ctx, h, gen, h.stop ? h.why : 'budget') }
  const cells = plan(bot, ctx, h, MAX_PLACED - h.placed)
  if (!cells) { h.ended = true; return finish(bot, ctx, h, gen, h.why || '-') }
  h.fill = new Set(cells.map(({ e }) => `${e.x},${e.y},${e.z}`)) // litter.js: fills are not scaffold
  if (!said) {
    said = true
    try { bot.chat('on my own: filling holes near the castle') } catch (_) { /* chat best-effort */ }
  }
  const origin = { x: Math.min(...cells.map((c) => c.e.x)), y: Math.min(...cells.map((c) => c.e.y)), z: Math.min(...cells.map((c) => c.e.z)) }
  const wire = cells.map(({ e, block }) => ({ dx: e.x - origin.x, dy: e.y - origin.y, dz: e.z - origin.z, block }))
  const landed = (c) => { const b = bot.blockAt(new Vec3(c.e.x, c.e.y, c.e.z)); return !!b && b.name === c.block }
  const settle = (failed) => {
    ctx.buildCellsInFlight = false
    let n = 0
    for (const c of cells) {
      if (landed(c)) { n++; const i = (ctx.scars || []).indexOf(c.e); if (i >= 0) ctx.scars.splice(i, 1) } // blockUpdate may lag
      else if (failed || (stock(bot).count[c.block] || 0) > 0) strike(ctx, c.e, failed || 'refused')
    }
    h.placed += n
    if (n) ctx.progressMarks = (ctx.progressMarks || 0) + n
  }
  ctx.buildCellsInFlight = true
  try {
    // Only an attempted batch strikes (refused on resolve, or the stall
    // watchdog); busy/bridge errors end the step without a strike.
    bot.buildCells('heal', origin, wire).then(() => settle(null), (err) => {
      const why = (err && err.message) || 'build-failed'
      if (why === 'build-preempted') { ctx.buildCellsInFlight = false; return }
      if (why === 'build-stall') return settle(why)
      ctx.buildCellsInFlight = false
      h.why = why
      h.stop = true // end the step next tick
    })
  } catch (err) {
    ctx.buildCellsInFlight = false
    h.why = 'build-failed'
    h.stop = true
  }
}

function healFeasible(facts, bot, ctx, now = Date.now()) {
  return healWhy(facts, bot, ctx, now) === null
}

// null = feasible, else the menu reason.
function healWhy(facts, bot, ctx, now = Date.now()) {
  if (!bot || typeof bot.buildCells !== 'function') return 'heal: v2 body only'
  if (!facts || facts.time !== 'day') return 'heal: waiting for daylight'
  if (require('../vetoes').castleFirst(ctx, 'heal')) return 'heal: castle comes first'
  if (ctx.healHoldUntil && now < ctx.healHoldUntil) return 'heal: nothing fillable right now'
  if (!scars.due(bot, ctx).length) return 'heal: no holes to fill'
  if (!anyStock(bot)) return 'heal: no fill blocks'
  return null
}

module.exports = heal
module.exports.healFeasible = healFeasible
module.exports.healWhy = healWhy
module.exports._reset = () => { said = false }
module.exports.MAX_PLACED = MAX_PLACED
module.exports.MAX_MS = MAX_MS
