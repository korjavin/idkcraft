'use strict'

// craftany: craft-to-bring (idkcraft-did.2). One generic primitive over
// bot.recipesAll instead of a function per item: pick the covered recipe,
// craft one intermediate layer (planks<-logs, sticks<-planks) through the
// gear ops, execute through gear.runOp (safeCraft + settle + verify-and-
// retry, the ph7 phantom workaround). Bring drives it as phase 'craft';
// jr2.2 beds reuse craftItem directly from their step.
//
// Data, not a tree: candidates (bring passes tool families best-tier-first),
// recipe variants (cobble/deepslate/blackstone stone_axe), and the material
// counts all come from recipesAll deltas. An active bring craft can hand
// newly missing materials back to bring's existing acquisition ladder.

const { goals } = require('mineflayer-pathfinder')
const craftMod = require('./craft')
const gearMod = require('./gear')
const { tableFor, tableStation, dayOf, repairBenchLeg } = require('./tablespot') // oqul.14: the pack-table placement lives in the leaf, not equip
const { countItems } = require('../perception')
const { clearGoal, say } = require('./util')
const { failReason, stepGen } = require('../step')
const WALK_GIVE_UP = 20 // table-walk ticks before the honest no-table line
const TABLE_TRIES = 3 // place attempts before a crafted table gives up

// Tool material rank for the missing-report tie-break. Mirrors
// bring.PICKAXE_RANK; kept local so the bring->craftany edge stays acyclic.
const MAT_RANK = { wooden: 0, golden: 0, stone: 1, iron: 2, diamond: 3, netherite: 4 }
function matRank(name) {
  const m = typeof name === 'string' && name.match(/^(\w+?)_(pickaxe|axe|shovel|hoe|sword)$/)
  if (!m) return 0
  return m[1] in MAT_RANK ? MAT_RANK[m[1]] : -1
}

function have(bot, name) {
  try {
    return countItems(bot, (n) => n === name)
  } catch (_) {
    return 0
  }
}

function packCounts(bot) {
  const counts = {}
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    if (Array.isArray(items)) {
      for (const i of items) {
        if (!i || typeof i.name !== 'string') continue
        counts[i.name] = (counts[i.name] || 0) + (i.count || 0)
      }
    }
  } catch (_) { /* unreadable inventory: empty plan */ }
  return counts
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function isPlanks(name) {
  return typeof name === 'string' && name.endsWith('_planks')
}

function isSubstitutable(name) {
  return name === 'stick' || isPlanks(name) // the one intermediate layer
}

// Ingredient needs from the recipe delta (negatives = consumed). Null when
// the recipe carries no usable data (mock {} probes, registry gaps) — the
// planner skips it instead of crafting blind.
function needsOf(recipe, idToName) {
  try {
    const delta = recipe && recipe.delta
    if (!Array.isArray(delta)) return null
    const needs = []
    for (const d of delta) {
      if (!d || typeof d.count !== 'number' || d.count >= 0) continue
      const name = idToName[d.id]
      if (!name) return null
      needs.push({ name, need: -d.count })
    }
    if (needs.length === 0) return null
    return needs
  } catch (_) {
    return null
  }
}

// The registry's planks recipe names only <wood>_log, but the game takes
// the whole #<wood>_logs tag: a pack of stripped logs or wood blocks
// failed every planks craft ("need 1 spruce_log") while facts said
// logs=few. Clone the recipe with the held variant's id swapped in.
function logVariants(rs, pack, byName, idToName) {
  const out = []
  for (const r of rs) {
    const log = (r && Array.isArray(r.delta) ? r.delta : []).find((d) => d && d.count < 0 && /_(log|stem)$/.test(idToName[d.id] || ''))
    if (!log) continue
    const base = idToName[log.id]
    const wood = base.replace(/_(log|stem)$/, '')
    const kind = base.endsWith('_stem') ? 'hyphae' : 'wood'
    for (const v of [`stripped_${base}`, `${wood}_${kind}`, `stripped_${wood}_${kind}`]) {
      const e = byName[v]
      if (!(pack[v] > 0) || !e || typeof e.id !== 'number') continue
      const swap = (d) => (d && d.id === log.id ? { ...d, id: e.id } : d)
      out.push({ ...r, delta: r.delta.map(swap), ingredients: Array.isArray(r.ingredients) ? r.ingredients.map(swap) : r.ingredients, inShape: Array.isArray(r.inShape) ? r.inShape.map((row) => row.map(swap)) : r.inShape })
    }
  }
  return out
}

function resultCount(recipe) {
  try {
    const n = recipe && recipe.result && recipe.result.count
    return typeof n === 'number' && n > 0 ? n : 1
  } catch (_) {
    return 1
  }
}

function totalPlanks(pack) {
  let n = 0
  for (const [name, c] of Object.entries(pack)) {
    if (isPlanks(name)) n += c
  }
  return n
}

// Logs gear.opPlanks can turn into planks (<wood>_log with <wood>_planks;
// stripped logs only go through planCraft's logVariants).
function plankLogs(pack) {
  let n = 0
  for (const [name, c] of Object.entries(pack)) {
    if (/_log$/.test(name) && !name.startsWith('stripped_')) n += c
  }
  return n
}

function totalLogs(pack) {
  let n = 0
  for (const [name, c] of Object.entries(pack)) {
    if (typeof name === 'string' && name.endsWith('_log')) n += c
  }
  return n
}

// Uncovered needs after the one intermediate layer: sticks close from any
// planks/logs past the direct planks reserve, exact-wood planks from their
// own logs (opPlanks burns the biggest stack — mixed-wood exact counts may
// still fail honestly at execution, see nextOp). Raws close exact.
function gapOf(needs, pack, times, pooled) {
  const missing = []
  let sticksNeed = 0
  const planksDirect = new Map()
  for (const { name, need } of needs) {
    const n = need * times
    if (name === 'stick') sticksNeed += n
    else if (isPlanks(name)) planksDirect.set(name, (planksDirect.get(name) || 0) + n)
    else if ((pack[name] || 0) < n) missing.push({ name, need: n, have: pack[name] || 0 })
  }
  // Planks are one #planks tag in the game (chest, table, sticks take any
  // mix): the direct need pools over every held planks variant and every
  // log (prod bot3: "need 8 oak_planks (have 2)" with other wood held).
  // Only for outputs with no wood in their name: oak_door/birch_fence take
  // their own planks, so those keep the per-variant count.
  let directTotal = 0
  for (const [name, n] of planksDirect) {
    directTotal += n
    if (pooled) continue
    const wood = name.slice(0, -'_planks'.length)
    const avail = (pack[name] || 0) + 4 * (pack[`${wood}_log`] || 0)
    if (avail < n) missing.push({ name, need: n, have: pack[name] || 0 })
  }
  if (pooled && directTotal > totalPlanks(pack) + 4 * plankLogs(pack)) {
    const [name] = planksDirect.keys()
    missing.push({ name, need: directTotal, have: totalPlanks(pack) })
  }
  if (sticksNeed > 0) {
    const short = sticksNeed - (pack.stick || 0)
    if (short > 0) {
      const ops = Math.ceil(short / 4) // one sticks op yields 4 for 2 planks
      const avail = totalPlanks(pack) + 4 * totalLogs(pack) - directTotal
      if (avail < 2 * ops) {
        missing.push({ name: 'stick', need: sticksNeed, have: pack.stick || 0 })
        // The planks gap carries the sticks' wood too (whole ops, the
        // spare already counted): filling it makes the recipe craftable,
        // never one short after the sticks op eats it (prod 2026-11-16
        // bot3: "need 24 any planks (have 23), 12 stick (have 11)" x28/h).
        const pl = missing.find((e) => isPlanks(e.name))
        if (pl) {
          const own = pooled ? totalPlanks(pack) + 4 * plankLogs(pack) : (pack[pl.name] || 0) + 4 * (pack[`${pl.name.slice(0, -'_planks'.length)}_log`] || 0)
          pl.need += Math.max(0, 2 * ops - Math.max(0, avail + pl.need - own)) // other woods past the gap still pay for sticks
        }
      }
    }
  }
  return missing
}

// Missing competition: a gap in a substitutable kind (sticks/planks) means
// the intermediate layer is dry too, so raw-only gaps win (one gather
// away), then fewest units, then the closest to covered, then the cheapest
// tier — the refusal names the smallest honest gap ("need 3 cobblestone",
// not iron, on a bare log). Full ties keep the later variant: the
// registry lists the overworld default last (cobble after deepslate and
// blackstone, oak after every wood — assayed across stone/wooden tools).
// Nether-last (idkcraft-szr1): the wood candidates sort birch-first then
// A-Z, so the nether woods (crimson, warped) win every full tie — and the
// refusal names an unobtainable gap ("need 1 warped_stem") while the
// overworld stands equally short. Gather chops overworld logs, never
// nether stems, so a nether-named gap can never refill: among full ties
// the overworld variant wins and the refusal names the fetchable gap.
const NETHER_WOOD = /^(warped|crimson)_/
function gapCmp(a, b) {
  const sub = (m) => m.missing.filter((e) => isSubstitutable(e.name)).length
  const units = (m) => m.missing.reduce((n, e) => n + Math.max(0, e.need - e.have), 0)
  const has = (m) => m.missing.reduce((n, e) => n + Math.min(e.have, e.need), 0)
  const nether = (m) => m.missing.filter((e) => NETHER_WOOD.test(e.name)).length + (NETHER_WOOD.test(m.target) ? 1 : 0)
  if (sub(a) !== sub(b)) return sub(a) - sub(b)
  if (units(a) !== units(b)) return units(a) - units(b)
  if (has(a) !== has(b)) return has(b) - has(a)
  if (matRank(a.target) !== matRank(b.target)) return matRank(a.target) - matRank(b.target)
  if (nether(a) !== nether(b)) return nether(a) - nether(b)
  return 0
}

// True when the item takes the #planks tag (chest, table, stick, bookshelf):
// no wood variant in its name. birch_door/oak_fence need their own planks.
function poolsPlanks(bot, name) {
  const byName = (bot && bot.registry && bot.registry.itemsByName) || {}
  const parts = String(name).split('_')
  for (let i = 1; i < parts.length; i++) {
    if (byName[`${parts.slice(0, i).join('_')}_planks`]) return false
  }
  return true
}

function missingLine(target, missing) {
  return `${target} materials: ${missing.map((e) => `${e.have}/${e.need} ${e.name}`).join(', ')}`
}

const TABLE_LINE = 'crafting table: 0/1 ready'
const TABLE_WALK_LINE = 'crafting table: 0/1 within reach'

// Table path for a table recipe: the verified standing claim, the pack, or
// 4 planks-worth to make one (any wood, logs count quadruple — the recipe
// lookup filters by held). Null reads as the honest no-table refusal,
// never a craft attempt.
// Standing table; under ctx.craftanyLocal (vmzq.37 buried pick rearm) only
// one within reach counts — a far one would be walked to, and a body
// sealed underground cannot walk; it places its own instead.
// neuc.50 review 02: a table whose walk gave up today (the ajoe latch
// tableFor keeps) is skipped, so the run crafts and places its own instead
// of re-walking the same dead table every leg.
function recoveringTable(bot, ctx, recoverTable) {
  return recoverTable && ctx?.equipTableUnreachable?.day === dayOf(bot)
}

function standingTable(bot, ctx, recoverTable = false, skipTables = null) {
  return tableStation(bot, ctx, { local: recoveringTable(bot, ctx, recoverTable), skipTables })
}

// One fence/gate batch including sticks and the castle's plank reserve.
function repairBatchCost(repair, pack) {
  const fence = repair.kind === 'fence'
  const sticks = (pack.stick || 0) >= (fence ? 2 : 4) ? 0 : 2
  return (fence ? 4 : 2) + sticks + require('./castle').reserveOf('planks')
}

function repairTableFunded(repair, pack) {
  if (!repair) return true
  return !repair.madeTable && totalPlanks(pack) + 4 * plankLogs(pack) >= 4 + repairBatchCost(repair, pack)
}

function tablePathOf(bot, ctx, pack, recoverTable, skipTables) {
  try {
    if (standingTable(bot, ctx, recoverTable, skipTables)) return 'placed'
  } catch (_) { /* unreadable claim: fall through */ }
  if ((pack.crafting_table || 0) > 0) return 'pack'
  // Logs fund the table through a planks op first (did.4 core-1): the
  // executor converts, the planner only checks the worth here.
  if (tableWood(pack) && repairTableFunded(repairBenchLeg(bot, ctx), pack)) return 'make'
  return null
}

// A table is one wood's 4 planks (idkcraft-stairs): 2 oak + 2 spruce read
// 'make' on the total, pickTableRecipe found no variant, and the stairs
// craft refused 'need a crafting table' forever while castlefetch read the
// table as funded and never chopped a log.
function tableWood(pack) {
  return plankLogs(pack) >= 1 || totalPlanks(pack) >= 4 // any mix (mixPlanks)
}

// Registry id -> item name (planCraft builds its own inline; the executor
// needs the same map to read the table wood out of its recipe).
function buildIdToName(bot) {
  const byName = (bot.registry && bot.registry.itemsByName) || {}
  const map = {}
  for (const [n, e] of Object.entries(byName)) {
    if (e && typeof e.id === 'number') map[e.id] = n
  }
  return map
}

// The wood a table recipe burns (its _planks delta), or null.
function tableWoodOf(recipe, idToName) {
  try {
    for (const d of (recipe && recipe.delta) || []) {
      if (d && d.count < 0 && isPlanks(idToName[d.id])) return idToName[d.id]
    }
  } catch (_) { /* malformed recipe: no wood */ }
  return null
}

// Table recipes unfiltered (revmux 02 core-1/body-1): craftMod.recipes is
// bot.recipesFor, which hides the table while the pack holds logs but no
// planks yet — exactly when the make-path needs to SEE it. recipesAll
// lists regardless of inventory; affordability is the caller's own count.
function tableRecipes(bot) {
  try {
    const byName = (bot.registry && bot.registry.itemsByName) || {}
    const e = byName.crafting_table
    if (!e || typeof e.id !== 'number' || typeof bot.recipesAll !== 'function') return []
    return bot.recipesAll(e.id, null, null) || []
  } catch (_) { return [] }
}

// The table variant to make: the first affordable (4+ planks-worth of its
// wood in the pack, logs counting quadruple) one that burns no wood the
// final needs directly — otherwise the
// make-op eats the recipe's own stack on mixed-wood packs (revmux 02: 5
// oak + 4 birch promised a birch axe, burned the birch into the table,
// then refused). Falls back to the first affordable variant when every
// wood is direct (or none is). Null when no variant is affordable: the
// planner must not promise a table the pack cannot fund (did.4 rig: 4 oak
// promised a spruce table, then failed loud at execution).
function pickTableRecipe(bot, idToName, needs, pack) {
  let found = []
  try {
    found = tableRecipes(bot) || []
  } catch (_) { found = [] }
  if (!Array.isArray(found) || found.length === 0) return null
  if (totalPlanks(pack || {}) + 4 * plankLogs(pack || {}) < 4) return null
  const own = (r) => {
    const w = tableWoodOf(r, idToName)
    return w && ((pack[w] || 0) + 4 * (pack[`${w.slice(0, -'_planks'.length)}_log`] || 0)) >= 4
  }
  // One wood funds it alone: that variant. Else any held mix (mixPlanks
  // re-points the cells), named by the biggest held planks stack.
  let affordable = found.filter(own)
  if (affordable.length === 0) {
    const held = (r) => pack[tableWoodOf(r, idToName)] || 0
    affordable = found.filter((r) => tableWoodOf(r, idToName)).sort((x, y) => held(y) - held(x)).slice(0, 1)
  }
  if (affordable.length === 0) return null
  const direct = new Set()
  for (const { name } of needs) {
    if (isPlanks(name)) direct.add(name)
  }
  if (direct.size === 0) return affordable[0]
  return affordable.find((r) => {
    const w = tableWoodOf(r, idToName)
    return w && !direct.has(w)
  }) || affordable[0]
}

// Pack minus the 4 planks-worth the made table eats from its own variant's
// wood: the 'make' plan checks coverage against this, so the same planks
// never fund both the table and the recipe (revmux 01: 3 cobble + 4 planks
// promised an axe, burned the planks into a stray table, then refused).
// Planks first, then logs, conservatively (did.4 core-1): a log burned for
// 1-3 missing planks leaves no change in the fund, so the plan may fetch
// one log too many, never one too few.
function packMinusTable(pack, wood) {
  if (!isPlanks(wood)) return { ...pack }
  const sub = { ...pack }
  let need = 4 // the picked wood first, then any planks mix (mixPlanks), then any log
  for (const n of [wood, ...Object.keys(sub)]) {
    if (need <= 0 || !isPlanks(n) || !(sub[n] > 0)) continue
    const take = Math.min(sub[n], need)
    sub[n] -= take
    need -= take
  }
  for (const n of Object.keys(sub)) {
    if (need <= 0 || !n.endsWith('_log') || n.startsWith('stripped_') || !(sub[n] > 0)) continue
    sub[n] -= 1
    need -= 4
  }
  return sub
}

// The recipe with every planks cell re-pointed at the planks actually held,
// biggest stack first (the game's #planks tag takes any mix; the registry
// lists one variant per recipe). Delta rebuilt to match. Unchanged when no
// planks are needed or the pack cannot cover them.
function mixPlanks(bot, recipe, pack) {
  const byName = (bot.registry && bot.registry.itemsByName) || {}
  const idToName = buildIdToName(bot)
  const isP = (it) => it && it.id >= 0 && isPlanks(idToName[it.id])
  const left = Object.entries(pack).filter(([n, c]) => isPlanks(n) && c > 0 && byName[n]).sort((a, b) => b[1] - a[1])
  const need = ((recipe && recipe.delta) || []).filter(isP).reduce((n, d) => n - d.count, 0)
  if (need <= 0 || left.reduce((n, [, c]) => n + c, 0) < need) return recipe
  if (!Array.isArray(recipe.inShape) && !Array.isArray(recipe.ingredients)) return recipe // no cells to re-point
  if (recipe.delta.every((d) => !isP(d) || (pack[idToName[d.id]] || 0) >= -d.count)) return recipe // its own wood covers
  const swap = (it) => {
    if (!isP(it)) return it
    const k = Math.abs(it.count || 1)
    const e = left.find((x) => x[1] >= k) || left[0]
    e[1] -= k
    return { ...it, id: byName[e[0]].id }
  }
  const inShape = Array.isArray(recipe.inShape) ? recipe.inShape.map((row) => row.map(swap)) : recipe.inShape
  const ingredients = !inShape && Array.isArray(recipe.ingredients) ? recipe.ingredients.map(swap) : recipe.ingredients
  const used = new Map()
  for (const it of [].concat(...(inShape || [ingredients || []]))) {
    if (isP(it)) used.set(it.id, (used.get(it.id) || 0) + Math.abs(it.count || 1))
  }
  const delta = recipe.delta.filter((d) => !isP(d)).concat([...used].map(([id, c]) => ({ id, metadata: null, count: -c })))
  return { ...recipe, inShape, ingredients, delta }
}

// Pure sync plan over the pack: candidates in try order (bring sorts tool
// families best-tier-first), recipe variants in registry order (the covered
// stone wins over deepslate/blackstone). Third recipesAll arg is truthy on
// purpose: mineflayer only uses it to filter requiresTable, and planning
// must SEE table recipes before any table is near.
function planCraft(bot, ctx, names, count, { recoverTable = false, skipTables = null } = {}) {
  const cands = Array.isArray(names) ? names : [names]
  if (!bot || typeof bot.recipesAll !== 'function') return { ok: false, fail: 'no-recipe' }
  const byName = (bot.registry && bot.registry.itemsByName) || {}
  const idToName = {}
  for (const [n, e] of Object.entries(byName)) {
    if (e && typeof e.id === 'number' && !(e.id in idToName)) idToName[e.id] = n
  }
  const pack = packCounts(bot)
  // A made table eats 4 planks before the recipe runs, so on the 'make'
  // path table recipes plan against the pack minus the picked variant's
  // wood — the same stack never funds both the table and the recipe
  // (revmux 01), and plan and execution agree on the wood (revmux 02).
  // Uniform per recipe shape, or variants compete on different packs.
  let reach = tablePathOf(bot, ctx, pack, recoverTable, skipTables)
  try {
    if (reach === 'make' && tableRecipes(bot).length === 0) reach = null
  } catch (_) { reach = null }
  let refusal = null
  let tableBlocked = null
  const gaps = [] // every variant's gap: acquire may take another variant's input (charcoal for coal)
  for (const target of cands) {
    const e = byName[target]
    if (!e || typeof e.id !== 'number') continue
    let rs = []
    try {
      rs = bot.recipesAll(e.id, null, true) || []
    } catch (_) { rs = [] }
    if (!Array.isArray(rs)) continue
    if (isPlanks(target)) rs = rs.concat(logVariants(rs, pack, byName, idToName))
    for (const r of rs) {
      const needs = needsOf(r, idToName)
      if (!needs) continue
      const times = Math.max(1, Math.ceil((count || 1) / resultCount(r)))
      const requiresTable = !!r.requiresTable
      let trec = null
      let fund = pack
      if (requiresTable && reach === 'make') {
        trec = pickTableRecipe(bot, idToName, needs, pack)
        if (!trec) {
          // No affordable table variant (split woods, or no table recipe
          // at all): this recipe cannot run. A mats-covered recipe records
          // the table block — the honest no-table line wins below; a short
          // one competes its mats normally against the unreduced pack.
          if (gapOf(needs, pack, times, poolsPlanks(bot, target)).length === 0) {
            if (!tableBlocked) tableBlocked = target
            continue
          }
        } else {
          fund = packMinusTable(pack, tableWoodOf(trec, idToName))
        }
      }
      const missing = gapOf(needs, requiresTable ? fund : pack, times, poolsPlanks(bot, target))
      // Making a workbench already budgets the repair batch. Keep the
      // same buffer with a standing or carried workbench.
      if (!missing.length && (reach === 'placed' || reach === 'pack') && /_fence(_gate)?$/.test(target)) {
        const repair = repairBenchLeg(bot, ctx)
        if (repair) {
          const need = repairBatchCost(repair, pack)
          const have = totalPlanks(pack) + 4 * plankLogs(pack)
          if (have < need) missing.push({ name: 'planks', need, have })
        }
      }
      if (missing.length === 0) {
        if (requiresTable && !reach) {
          return { ok: false, fail: 'no-table', target, line: TABLE_LINE }
        }
        return { ok: true, target, recipe: r, needs, times, requiresTable, tableRecipe: trec }
      }
      const cand = { target, missing, makeTable: requiresTable && reach === 'make' && !!trec }
      gaps.push(missing)
      if (!refusal || gapCmp(cand, refusal) <= 0) refusal = cand
    }
  }
  if (tableBlocked) return { ok: false, fail: 'no-table', target: tableBlocked, line: TABLE_LINE }
  // The structured gaps ride along for did.4 sub-orders (the winning
  // variant's [{name, need, have}]); existing callers read ok/fail/target/
  // line only and are unaffected.
  if (refusal) return { ok: false, fail: 'missing', target: refusal.target, line: missingLine(refusal.target, refusal.missing), missing: refusal.missing, gaps, ...(refusal.makeTable ? { makeTable: true } : {}) }
  return { ok: false, fail: 'no-recipe' }
}

// Next live op from the pack: exact-wood planks first (a sticks op would
// burn the final's stack — biggest-first, no steering), then sticks, then
// the final. Null when the pack no longer covers (mats wandered off) —
// the caller recomputes the honest gap instead of failing blind.
function nextOp(bot, plan, table) {
  const pack = packCounts(bot)
  let sticksNeed = 0
  const planksDirect = []
  for (const { name, need } of plan.needs) {
    const n = need * plan.times
    if (name === 'stick') sticksNeed += n
    else if (isPlanks(name)) planksDirect.push([name, n])
    else if ((pack[name] || 0) < n) return null
  }
  const pooled = poolsPlanks(bot, plan.target)
  for (const [name, n] of pooled ? [] : planksDirect) {
    if ((pack[name] || 0) >= n) continue
    const wood = name.slice(0, -'_planks'.length)
    if ((pack[`${wood}_log`] || 0) < 1) return null
    return gearMod.opPlanks(bot)
  }
  // Pooled planks (any variant counts, mixPlanks re-points the recipe).
  const direct = planksDirect.reduce((n, [, c]) => n + c, 0)
  if (totalPlanks(pack) < direct) return plankLogs(pack) >= 1 ? gearMod.opPlanks(bot) : null
  if ((pack.stick || 0) < sticksNeed) {
    if (totalPlanks(pack) - direct >= 2) return gearMod.opSticks(bot)
    if (totalLogs(pack) >= 1) return gearMod.opPlanks(bot)
    return null
  }
  return { item: plan.target, recipe: pooled ? mixPlanks(bot, plan.recipe, pack) : plan.recipe, count: 1, table: table || null }
}

function clearRun(ctx) {
  try {
    ctx.craftany = null
  } catch (_) { /* cleanup best-effort */ }
}

function ownerCraft(ctx, names) {
  const o = ctx?.bring
  if (!orderRungs.has(ctx) || o?.phase !== 'craft' || o.self || o.internalTool || o.subFor || o.recipe?.executing) return null
  return Array.isArray(o.names) && o.names.some((name) => names.includes(name)) ? o : null
}

// Only a directly dispatched bring craft can move its order to another
// rung. Food recovery and skills may craft the same item while it is paused.
const orderRungs = new WeakMap()
function withOrderRungs(ctx, rungs, tick) {
  orderRungs.set(ctx, rungs)
  try { return tick() } finally { orderRungs.delete(ctx) }
}

function openCraftRung(bot, ctx, order, plan, remaining) {
  if (!order) return false
  const rungs = orderRungs.get(ctx)
  const line = plan.fail === 'no-table' ? rungs.openTableSub(bot, ctx, order, plan.target) : null
  const gap = plan.fail === 'missing' ? rungs.planGap(bot, ctx, order, plan) : null
  if (!line && !gap?.open) return false
  if (remaining !== undefined) order.craftCount = remaining
  if (ctx.lastGoalKey?.startsWith('craftany-table:')) clearGoal(bot, ctx)
  say(bot, line || gap.line)
  return true
}

function craftProgress(bot, st) {
  const { target } = st.plan
  return `${target}: ${Math.max(0, have(bot, target) - st.have0)}/${st.finalNeed} crafted`
}

function remainingOutput(bot, st) {
  return Math.max(1, st.finalNeed - (have(bot, st.plan.target) - st.have0))
}

function tableRetryLeg(ctx, key) {
  if (ctx?.step === 'castlefetch') return ctx.castleFetch
  const run = ctx?.foodRecovery
  if (ctx?.step === 'foodRecovery' && key === 'breadx1' && run?.valid && run.phase === 'bread' && run.bread?.item === 'bread') return run.bread
  return null
}

// Stateful tick primitive for bring phase 'craft' and jr2.2 beds: plan on
// a new key, then walk/table/make/ops legs to completion. 'running' while
// busy; terminal { done } clears the run. gear.runOp reports its loud
// failure via ctx.stepStatus — the run snapshots (and clears) stale work
// failures at open, so only its own ops can trip it.
function craftItem(bot, ctx, name, count, { recoverTable = false } = {}) {
  const names = Array.isArray(name) ? name : [name]
  const key = `${names.join(',')}x${count || 1}`
  const order = ownerCraft(ctx, names)
  const leg = tableRetryLeg(ctx, key)
  const skipTables = order ? (order.craftBlockedTables ||= new Set()) : leg?.craftBlockedTables
  const tableOptions = { recoverTable, skipTables }
  let st = null
  try {
    st = ctx.craftany
  } catch (_) { st = null }
  // A repair can lay the whole batch before the next crafting tick.
  // Each new fetch needs its own inventory baseline and reserve check.
  const repair = repairBenchLeg(bot, ctx)
  if (st && repair && repair.craftRun !== st) {
    if (ctx.gearInFlight) return 'running'
    clearRun(ctx)
    st = null
  }
  if (!st || st.key !== key || !!st.recoverTable !== recoverTable) {
    const plan = planCraft(bot, ctx, names, count || 1, tableOptions)
    if (!plan.ok) {
      if (openCraftRung(bot, ctx, order, plan)) return 'running'
      return { done: false, fail: plan.fail, line: plan.line || `${names[0] || 'item'}: 0 known recipes` }
    }
    st = { key, plan, recoverTable, have0: have(bot, plan.target), finalNeed: plan.times * resultCount(plan.recipe), table: null, tableTries: 0, tableP: false, walkTicks: 0, lastDist: null }
    try {
      if (failReason(ctx.stepStatus)?.startsWith('gear-')) ctx.stepStatus = null
      ctx.craftany = st
      if (repair) repair.craftRun = st
    } catch (_) { /* state best-effort */ }
  }
  const plan = st.plan
  try {
    if (failReason(ctx.stepStatus)?.startsWith('gear-')) {
      ctx.stepStatus = null
      clearRun(ctx)
      return { done: false, fail: 'craft', line: craftProgress(bot, st) }
    }
  } catch (_) { /* status best-effort */ }
  try {
    if (ctx.gearInFlight) return 'running'
  } catch (_) { /* flag best-effort */ }
  const bp = bot.entity && bot.entity.position
  if (!bp) return 'running'
  if (have(bot, plan.target) - st.have0 >= st.finalNeed) {
    clearRun(ctx)
    return { done: true, target: plan.target }
  }
  // A workbench can be removed or left out of reach between batches.
  if (st.table?.position) {
    const pos = st.table.position
    let block = null
    try { block = bot.blockAt?.(pos) } catch (_) { /* unloaded */ }
    if (block?.name !== 'crafting_table' || !craftMod.tableUsable(bot, block, pos)) st.table = null
  }
  if (plan.requiresTable && !st.table) {
    let tb = null
    try {
      tb = standingTable(bot, ctx, recoverTable, skipTables)
    } catch (_) { tb = null }
    if (tb) {
      if (!craftMod.tableUsable(bot, tb.block, tb.pos)) { // g0z.40: reach + sight
        const tableKey = `${tb.pos.x},${tb.pos.y},${tb.pos.z}`
        const tkey = `craftany-table:${tableKey}`
        if (tkey !== ctx.lastGoalKey) {
          try {
            const goal = craftMod.tableGoal(bot, tb.pos)
            bot.pathfinder.setGoal(goal, false)
            // Shared noPath fires before WALK_GIVE_UP. Spend the leg's
            // single table retry here without losing the batch baseline.
            if (leg && ctx.step === 'foodRecovery' && process.env.BOT_BODY === 'baritone') st.foodTableKey = g => g === goal ? tableKey : null
            if (leg && !leg.tableRetry) {
              const gen = stepGen(ctx)
              st.onTableNoPath = g => {
                if (g !== goal || ctx.lastGoalKey !== tkey || tableRetryLeg(ctx, key) !== leg ||
                    stepGen(ctx) !== gen || leg.tableRetry) return false
                leg.tableRetry = true
                leg.craftBlockedTables = new Set([...(leg.craftBlockedTables || []), tableKey])
                ctx.equipTableUnreachable = { day: dayOf(bot), x: tb.pos.x, y: tb.pos.y, z: tb.pos.z }
                st.walkTicks = 0
                st.lastDist = null
                clearGoal(bot, ctx)
                console.log(`${ctx.step} ${leg.kind || leg.item}: table ${tableKey} unreachable, retrying elsewhere`)
                return true
              }
            }
          } catch (_) { /* retry next tick */ }
          ctx.lastGoalKey = tkey
        }
        // Progress-based stall (bring walk-leg shape): a far table stays
        // walkable while the bot closes in; only standing still gives up.
        const d = dist3(bp, tb.pos)
        if (st.lastDist != null && d < st.lastDist - 1) st.walkTicks = 0
        else st.walkTicks += 1
        st.lastDist = d
        if (st.walkTicks > WALK_GIVE_UP) {
          // A moving Baritone goal can stall without ever emitting noPath.
          // Spend the same single bread retry before the food-only cooldown.
          if (ctx.step === 'foodRecovery' && st.foodTableKey?.(bot.pathfinder.goal) === tableKey &&
              st.onTableNoPath?.(bot.pathfinder.goal)) return 'running'
          try { ctx.equipTableUnreachable = { day: dayOf(bot), x: tb.pos.x, y: tb.pos.y, z: tb.pos.z } } catch (_) { /* latch best-effort */ }
          if (order) {
            // Keep the baseline for batches already crafted. The latch
            // makes the next tick use a table in reach or start the wood rung.
            skipTables.add(tableKey)
            st.walkTicks = 0
            st.lastDist = null
            clearGoal(bot, ctx)
            return 'running'
          }
          clearRun(ctx)
          if (recoverTable) {
            clearGoal(bot, ctx)
            return 'running'
          }
          return { done: false, fail: 'table-unreachable', line: TABLE_WALK_LINE }
        }
        return 'running'
      }
      st.walkTicks = 0
      st.lastDist = null
      st.table = tb.block
    } else {
      if (!st.tableP) {
        const pack = packCounts(bot)
        if ((pack.crafting_table || 0) > 0 || totalPlanks(pack) >= 4 || totalLogs(pack) >= 1) {
          if (st.tableTries >= TABLE_TRIES) {
            clearRun(ctx)
            return { done: false, fail: 'no-table', line: TABLE_LINE }
          }
          // A pack table places via the h9z tableFor contract; with planks
          // but no table the make-op lands one first, then we retry. The
          // make-op re-issues while the pack lacks the table (a phantom
          // first craft retries like any op — no latch); runOp fails loud
          // past its own retry budget and the tick top ends the run.
          if ((pack.crafting_table || 0) > 0) {
            st.tableP = true
            st.tableTries += 1
            void tableFor(bot, ctx, { local: recoveringTable(bot, ctx, recoverTable), skipTables, allowDig: !repair }).then(
              (t) => {
                st.tableP = false
                if (t) st.table = t.block
                else st.tableTries -= 1 // null = walking in, not a spent try (idkcraft-unm6); tableFor bounds the walk (20 waits, then it rejects)
              },
              (e) => { // idkcraft-8njf: the refusal reason used to die here ('need a crafting table' after TABLE_TRIES)
                st.tableP = false
                try { console.log(`craftany ${plan.target}: table place ${st.tableTries}/${TABLE_TRIES} failed: ${(e && e.message) || e}`) } catch (_) { /* log best-effort */ }
              },
            )
            return 'running'
          }
          // Affordable first (revmux 03 core-2/body-1): the registry-first
          // variant (cherry) is usually unfunded — the table vanished
          // mid-run, so re-pick like the planner instead of crafting blind.
          if (!repairTableFunded(repair, pack)) {
            clearRun(ctx)
            return { done: false, fail: 'no-table', line: TABLE_LINE }
          }
          const trec = plan.tableRecipe || pickTableRecipe(bot, buildIdToName(bot), plan.needs || [], pack)
          // Logs fund the table through a planks op for the table's own
          // wood first (did.4 core-1): the generic biggest-first op could
          // burn a whole other stack while this wood stays short. One op
          // lands 4 planks, so the next tick makes the table.
          if (trec && totalPlanks(pack) < 4 && plankLogs(pack) > 0) {
            const op = gearMod.opPlanks(bot)
            if (!op || op.fail) {
              clearRun(ctx)
              return { done: false, fail: 'no-table', line: TABLE_LINE }
            }
            gearMod.runOp(bot, ctx, op)
            return 'running'
          }
          if (trec) {
            if (repair) repair.madeTable = true
            gearMod.runOp(bot, ctx, { item: 'crafting_table', recipe: mixPlanks(bot, trec, pack), count: 1, table: null })
            return 'running'
          }
        }
        clearRun(ctx)
        const noTable = { fail: 'no-table', target: plan.target }
        if (openCraftRung(bot, ctx, order, noTable, remainingOutput(bot, st))) return 'running'
        return { done: false, fail: 'no-table', line: TABLE_LINE }
      }
      return 'running'
    }
  }
  // 8hpy.1: a multi-batch run checks only the batches still to craft
  const remaining = remainingOutput(bot, st)
  const left = Math.ceil(remaining / resultCount(plan.recipe))
  const op = nextOp(bot, { ...plan, times: left }, st.table)
  if (!op || op.fail) {
    const missing = gapOf(plan.needs, packCounts(bot), left, poolsPlanks(bot, plan.target))
    clearRun(ctx)
    // A run planned on a wood the pack no longer holds (spruce_planks after
    // the spruce logs went, birch held) re-plans next tick instead of failing.
    if (missing.length > 0) {
      const again = planCraft(bot, ctx, names, order ? remaining : count || 1, tableOptions)
      if (again.ok && again.target !== plan.target) {
        if (order) order.craftCount = remaining
        return 'running'
      }
      const gap = { fail: 'missing', target: plan.target, missing, line: missingLine(plan.target, missing) }
      if (openCraftRung(bot, ctx, order, gap, remaining)) return 'running'
      return { done: false, fail: gap.fail, line: gap.line }
    }
    return { done: false, fail: 'craft', line: craftProgress(bot, st) }
  }
  // The builder resumes as soon as the first batch lands.
  const onDone = recoverTable && op.item === plan.target ? () => {
    if (ctx.craftany === st) clearRun(ctx)
  } : undefined
  gearMod.runOp(bot, ctx, op, onDone)
  return 'running'
}

module.exports = craftItem
module.exports.planCraft = planCraft
module.exports.missingLine = missingLine
module.exports.standingTable = standingTable
module.exports.tableWood = tableWood
module.exports.packCounts = packCounts
module.exports.mixPlanks = mixPlanks
module.exports.poolsPlanks = poolsPlanks
module.exports.withOrderRungs = withOrderRungs
