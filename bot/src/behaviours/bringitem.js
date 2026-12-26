'use strict'

// Item/craft/sub rungs of the bring ladder (idkcraft-did.4 split: bring.js
// passed ~1100 lines, so it stays the phase dispatcher and this module owns
// the item phases). Moved verbatim from bring.js: the share keep-list and
// plan, the food order seed, chat normalisation and the item resolver, the
// pack plan, the craft rung, the item chest fetch, and the share/item toss.
// New here: the sub-order — a craft rung whose recipe gap rides the ladder
// (wool/planks/logs/sticks) morphs the order into a gather order in place
// and resumes the craft when the gap is filled.
//
// Load direction is one-way: bring.js requires this module at the top, and
// the terminal actions (refuse/done/countDrop), the WANT amounts and the
// pickaxe tier gate (oqul.14) live in bringbase.js — no require back into
// bring.js.

const stockpileMod = require('./stockpile')
const woolMod = require('./wool')
const bedMod = require('./bed')
const obsidianMod = require('./obsidian') // 6ci5.1 (merged): the mine-runnable check, a require-free leaf
const toolPrep = require('./toolprep')
const { Vec3 } = require('vec3')
const { countItems } = require('../perception')
const { say, clearGoal } = require('./util')
const { WANT_ORE, WANT_MAX, refuse, done, countDrop, hasPickaxe, tierRefusal, requiredTier, hasEmptyBucket, toWaterFill, setAcquireHook } = require('./bringbase')
const shareRetreat = require('./share-retreat')

// Deferred require, same cycle as bring.js had: craftany->craft->goal
// closes the loop back through forage/deliver->bring, so a top-level
// require here would hand goal a half-loaded bring.
let craftanyMod = null
function craftany() {
  if (!craftanyMod) craftanyMod = require('./craftany')
  return craftanyMod
}

// Deferred for the same cycle (gear->craft->goal loops back through
// forage/deliver->bring): call-time only, for the table check below.
let gearMod = null
function gear() {
  if (!gearMod) gearMod = require('./gear')
  return gearMod
}

// Seams for unit tests (castlefetch deps shape): one furnace tick through
// gear's driveLeg wrapper, and craftany for the fuel planks / wooden pick.
const deps = {
  driveFurnace: (bot, ctx) => gear().driveFurnace(bot, ctx, require('./furnace')),
  craftItem: (...a) => craftany()(...a),
}

// Injected model-call side (idkcraft-6ci5.2): bringitem cannot require
// llm-orders (require-graph cycle — lazy requires count the same), so the
// edge lives in orders.js, which already sees both modules: it calls
// setRecipeSource once at load. Null until wired — the gate below then reads
// exactly as before. { plan, timeoutMs, enabled }.
let recipeSource = null
function setRecipeSource(s) {
  recipeSource = (s && typeof s.plan === 'function' && typeof s.enabled === 'function') ? s : null
}

function isSapling(name) {
  return typeof name === 'string' && (name.endsWith('_sapling') || name === 'mangrove_propagule' || name === 'azalea' || name === 'flowering_azalea')
}

function leavesForSapling(name) {
  if (typeof name !== 'string') return null
  if (name === 'mangrove_propagule') return 'mangrove_leaves'
  if (name === 'azalea') return 'azalea_leaves'
  if (name === 'flowering_azalea') return 'flowering_azalea_leaves'
  if (name.endsWith('_sapling')) return name.slice(0, -'_sapling'.length) + '_leaves'
  return null
}

// Recipe capability table (idkcraft-6ci5.2): the ladder rungs a validated
// recipe step may use — each reads the LIVE ladder, so a capability the
// sibling adds (the mine leg above) validates the moment it lands and the
// recipe degrades to an honest abort while absent. 'ok' or { impossible }.
// Exported (the deps precedent): unit tests patch + restore fields.
const recipeCaps = {
  held: (bot, name) => {
    try { return (packCounts(bot)[name] || 0) > 0 } catch (_) { return false }
  },
  craft: (bot, ctx, name, made) => {
    let p = null
    try { p = craftany().planCraft(bot, ctx, [name], 1) } catch (_) { return { impossible: 'craft threw' } }
    if (p && p.ok) return 'ok'
    // Funded by earlier validated steps (sub-recipe outputs, then each step
    // in order, counted — a rung yields one unit): the pack check above
    // cannot see what the queue makes first.
    if (p && p.fail === 'missing' && Array.isArray(p.missing) && p.missing.length > 0 &&
        p.missing.every((e) => e && made instanceof Map && (made.get(e.name) || 0) >= (e.need || 1))) return 'ok'
    return { impossible: (p && (p.line || p.fail)) || 'no recipe' }
  },
  smelt: (bot, ctx, name) => {
    const m = SMELT[name]
    if (!m) return { impossible: 'not smeltable' }
    // The input rides free when held; else the ore must be diggable (the
    // smeltRung tier gate) — a pick-less pack fails here, not mid-recipe.
    if (m.raw) {
      let have = 0
      try { have = packCounts(bot)[m.raw] || 0 } catch (_) { have = 0 }
      if (have <= 0 && m.ore.endsWith('_ore') && !hasPickaxe(bot, m.ore)) return { impossible: tierRefusal(bot, m.ore) }
    }
    return 'ok'
  },
  gather: (bot, ctx, name) => {
    // Only names the sub actually puts in the pack: planks/stick subs dig
    // logs and bare wool hunts a concrete color, so those never validate —
    // the queue would spend the dig, then abort on a false 'lost' line.
    if (typeof name === 'string' && name.endsWith('_log')) return 'ok'
    try { if (woolMod.isWoolFamily({ names: [name] })) return 'ok' } catch (_) { /* fall through */ }
    if (isSapling(name)) return 'ok'
    return { impossible: 'nothing to gather' }
  },
  fill: (bot, ctx, name) => {
    if (name !== 'water_bucket') return { impossible: 'not fillable' }
    return hasEmptyBucket(bot) ? 'ok' : { impossible: 'no empty bucket' }
  },
  // Mine execution (idkcraft-6ci5.2 over merged 6ci5.1): the obsidian block
  // order — A's ladder mines exposed obsidian with a diamond pick and
  // delivers it, so the step morphs the recipe order onto the kind-'block'
  // find legs instead of adding a leg. B never adds mine legs or ladder
  // dispatch: `mine` stays narrowed to the names that rung serves (obsidian
  // today), and the queue-end delivery below owns the terminal. Patchable
  // like every other cap (unit tests restore it).
  mineLeg: (bot, ctx, o) => openObsidianMine(bot, ctx, o),
  mine: (bot, ctx, name) => {
    if (!obsidianMod.isObsidianName(name)) return { impossible: 'no mine leg' }
    // A's dig needs the diamond tier (bringbase gate) — without it the dig
    // drops nothing, so the step fails here, not mid-recipe.
    return hasPickaxe(bot, 'obsidian') ? 'ok' : { impossible: tierRefusal(bot, 'obsidian') }
  },
}

// Share keep-list (idkcraft-ah9): tools, weapons, armour, plus a 32-block
// dirt/cobblestone reserve — without it the bot cannot pillar out (ef3
// pillar_up). Dirt fills the reserve first, cobblestone the remainder.
const SHARE_RESERVE = 32
const SHARE_EXACT_KEEP = new Set(['shears', 'flint_and_steel', 'bow', 'crossbow', 'trident', 'arrow', 'shield'])
function isShareKeep(name) {
  if (typeof name !== 'string') return true
  if (SHARE_EXACT_KEEP.has(name)) return true
  return /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/.test(name)
}

// Inventory items -> toss list in inventory order, keep-list skipped.
function sharePlan(items) {
  const list = Array.isArray(items) ? items : []
  let dirt = 0
  let cobble = 0
  for (const i of list) {
    if (!i || typeof i.name !== 'string') continue
    if (i.name === 'dirt') dirt += i.count || 0
    if (i.name === 'cobblestone') cobble += i.count || 0
  }
  let keepDirt = Math.min(SHARE_RESERVE, dirt)
  let keepCobble = Math.min(SHARE_RESERVE - keepDirt, cobble)
  const toss = []
  const at = new Map()
  const add = (name, count) => {
    if (count <= 0) return
    if (at.has(name)) toss[at.get(name)].count += count
    else { at.set(name, toss.length); toss.push({ name, count }) }
  }
  for (const i of list) {
    if (!i || typeof i.name !== 'string') continue
    if (isShareKeep(i.name)) continue
    const n = i.count || 0
    if (i.name === 'dirt') {
      const k = Math.min(keepDirt, n)
      keepDirt -= k
      add(i.name, n - k)
    } else if (i.name === 'cobblestone') {
      const k = Math.min(keepCobble, n)
      keepCobble -= k
      add(i.name, n - k)
    } else {
      add(i.name, n)
    }
  }
  return toss
}

// Food (idkcraft-n7k): 'bring me food [N]' + 'meat' / 'something to eat'.
// Inventory first (any edible incl. raw meat), else hunt the nearest passive
// animal with the fight swing. No cooking, no rescue branches — refusals.
const FOOD_NAMES = new Set([
  'bread', 'baked_potato', 'apple', 'carrot',
  'cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton', 'cooked_rabbit',
  'beef', 'porkchop', 'mutton', 'chicken', 'rabbit',
])

function isFoodRequest(name) {
  const n = String(name || '').toLowerCase().trim().replace(/_/g, ' ').replace(/\s+/g, ' ')
  return n === 'food' || n === 'meat' || n === 'something to eat'
}

function findEdible(bot) {
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    if (Array.isArray(items)) {
      for (const i of items) {
        if (i && typeof i.name === 'string' && FOOD_NAMES.has(i.name)) {
          return { name: i.name, count: typeof i.count === 'number' ? i.count : 1 }
        }
      }
    }
  } catch (_) { /* no inventory: hunt */ }
  return null
}

// Item orders (idkcraft-did.1): 'bring me <item>' looks in the pack and the
// home chest before the world. Chat normalisation: articles dropped, words
// joined with _ ('a white bed' -> white_bed, 'water bucket' -> water_bucket).
function normalizeBringName(raw) {
  let s = String(raw || '').toLowerCase().trim().replace(/\s+/g, ' ')
  for (;;) {
    const m = s.match(/^(a|an|the|some) (.+)$/)
    if (!m) break
    s = m[2]
  }
  return s.replace(/ /g, '_')
}

// Trim structure hints (idkcraft-3dkc): where each armor trim naturally generates in vanilla.
const TRIM_STRUCTURES = {
  coast: 'shipwrecks',
  dune: 'desert pyramids',
  eye: 'strongholds',
  host: 'trail ruins',
  raiser: 'trail ruins',
  rib: 'nether fortresses',
  sentry: 'pillager outposts',
  shaper: 'trail ruins',
  silence: 'ancient cities',
  snout: 'bastion remnants',
  spire: 'end cities',
  tide: 'ocean monuments',
  vex: 'woodland mansions',
  ward: 'ancient cities',
  wayfinder: 'trail ruins',
  wild: 'jungle pyramids',
  bolt: 'trial chambers',
  flow: 'trial chambers',
}

function resolveArmorTrim(byName, rawNorm) {
  const norm = String(rawNorm || '').toLowerCase().trim().replace(/ /g, '_')
  const allTrims = Object.keys(byName).filter((n) => n.endsWith('_armor_trim_smithing_template')).sort()
  if (allTrims.length === 0) return null
  if (norm === 'armor_trim' || norm === 'armor_trims' || norm === 'trim' || norm === 'trims' ||
      norm === 'armor_trim_smithing_template' || norm === 'armor_trim_smithing_templates') {
    return { names: allTrims, family: 'armor_trim', isTrim: true }
  }
  const m = norm.match(/^(\w+?)_(?:(?:armor_)?trims?|armor_trim_smithing_templates?)$/)
  if (m) {
    const prefix = m[1]
    const trimName = `${prefix}_armor_trim_smithing_template`
    if (byName[trimName]) return { names: [trimName], family: `${prefix}_armor_trim`, isTrim: true, trimType: prefix }
  }
  return null
}

function scanTrimChests(bot, ctx, o) {
  if (!o || !o.isTrim || o.chestScanned || !bot || typeof bot.findBlocks !== 'function') return
  o.chestScanned = true
  try {
    const chestIds = (bot.registry && bot.registry.blocksByName)
      ? ['chest', 'trapped_chest', 'barrel'].map((n) => bot.registry.blocksByName[n]?.id).filter(Number.isFinite)
      : []
    if (chestIds.length > 0) {
      const sighted = bot.findBlocks({ matching: chestIds, maxDistance: stockpileMod.NEARBY_CHEST_RADIUS, count: 16 })
      if (sighted && sighted.length > 0) {
        stockpileMod.rememberChests(ctx, sighted)
      }
    }
  } catch (_) { /* scan best-effort */ }
}

// Item name -> concrete registry items: the exact name, else the *_<name>
// family (wool -> 16 *_wool, bed -> *_bed, axe -> *_axe), else the singular
// (beds -> bed, torches -> torch). Nothing fuzzy: no match is null and the
// caller answers 'unknown item'. The block resolver (scout.js) is untouched.
function resolveItem(bot, name) {
  const norm = String(name || '').toLowerCase().trim()
  if (!norm) return null
  const byName = (bot && bot.registry && bot.registry.itemsByName) || {}
  const trim = resolveArmorTrim(byName, norm)
  if (trim) return trim
  if (byName[norm]) return { names: [norm], family: norm }
  const family = (base) => Object.keys(byName).filter((n) => n.endsWith('_' + base)).sort()
  let names = family(norm)
  if (names.length > 0) return { names, family: norm }
  if (norm.length > 1 && norm.endsWith('s')) {
    const sing = norm.slice(0, -1)
    if (byName[sing]) return { names: [sing], family: sing }
    names = family(sing)
    if (names.length > 0) return { names, family: sing }
    if (norm.endsWith('es')) {
      const cut = norm.slice(0, -2)
      if (byName[cut]) return { names: [cut], family: cut }
      names = family(cut)
      if (names.length > 0) return { names, family: cut }
    }
  }
  return null
}

// Tool orders (idkcraft-0jvh, english only, owner-only at the chat gate):
// 'make me a stone hoe' / 'craft iron axe' / 'make me a sharp sword'.
// Verbs make|craft, fillers (me/a/an/please/for) dropped, tier wood|wooden|
// stone|iron (default stone — the owner's standing rule, iron only when
// asked), an optional 'sharp' flavour adjective, tool pickaxe|axe|shovel|
// hoe|sword (plural -s stripped: 'axes' -> 'axe'). Gold/diamond tools are
// not in the set: null, the line stays chatter for the model to read.
const TOOL_TIER_OF = { wood: 'wooden', wooden: 'wooden', stone: 'stone', iron: 'iron' }
const TOOL_KINDS = new Set(['pickaxe', 'axe', 'shovel', 'hoe', 'sword'])
function isToolName(name) {
  return typeof name === 'string' && /^(wooden|stone|iron)_(pickaxe|axe|shovel|hoe|sword)$/.test(name)
}
function parseToolRequest(text) {
  const words = String(text || '').toLowerCase().trim().split(/\s+/).filter(Boolean)
  if (words.length === 0 || (words[0] !== 'make' && words[0] !== 'craft')) return null
  const rest = words.slice(1).filter((w) => w !== 'me' && w !== 'a' && w !== 'an' && w !== 'please' && w !== 'for')
  if (rest.length === 0) return null
  const toolWord = rest[rest.length - 1].replace(/s$/, '')
  if (!TOOL_KINDS.has(toolWord)) return null
  const mods = rest.slice(0, -1).filter((w) => w !== 'sharp')
  let tier = 'stone'
  if (mods.length === 1 && TOOL_TIER_OF[mods[0]]) tier = TOOL_TIER_OF[mods[0]]
  else if (mods.length > 0) return null
  return { tool: `${tier}_${toolWord}` }
}

// Pack contents as a plain {name: count} map; unreadable reads as empty.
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

// Material tier for the family keep rule: tools use the pickaxe ladder,
// armour its own. Unlisted keep items (shears, shield, bow, …) rank 0; an
// unknown material on a known suffix ranks below all (give the mystery
// piece first, keep the known-good one). TOOL_RANK mirrors bring.js
// PICKAXE_RANK (the craftany.js MAT_RANK precedent) so this edge never
// reads bring at load.
const ARMOR_RANK = { leather: 0, golden: 0, turtle: 1, chainmail: 1, iron: 2, diamond: 3, netherite: 4 }
const TOOL_RANK = { wooden: 0, golden: 0, stone: 1, iron: 2, diamond: 3, netherite: 4 }
function tierOf(name) {
  const m = typeof name === 'string' && name.match(/^(\w+?)_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/)
  if (!m) return 0
  const rank = /^(helmet|chestplate|leggings|boots)$/.test(m[2]) ? ARMOR_RANK : TOOL_RANK
  return m[1] in rank ? rank[m[1]] : -1
}

// Pack plan for a resolved item: concrete [{name,count}] up to want, honouring
// the share keep-list — the last tool stays (axe/pickaxe/sword/shears, the
// owner's standing rule), dirt/cobblestone keep the 32-block pillar reserve.
// The tool keep spans the whole family (tools don't stack): wooden_axe +
// stone_axe gives one, keeping the best tier. keptOnly is true when the pack
// holds the family but every piece is kept: the ladder falls through to the
// chest, and the refusal names it.
// base (optional): per-name pack counts from before the order opened — the
// keep-list and the reserve deduct from base while availability reads live.
// Chest top-ups are the player's stock, not the bot's gear: a pack that held
// no axe gives the fetched one instead of keeping it.
function planItemGive(bot, resolved, want, base) {
  const names = (resolved && resolved.names) || []
  const target = want > 0 ? Math.min(want, WANT_MAX) : WANT_ORE
  const live = packCounts(bot)
  const bc = (base && typeof base === 'object') ? base : live
  const dirt = bc.dirt || 0
  const cobble = bc.cobblestone || 0
  const keepDirt = Math.min(SHARE_RESERVE, dirt)
  const keepCobble = Math.min(SHARE_RESERVE - keepDirt, cobble)
  let baseTools = 0
  for (const n of names) {
    if (isShareKeep(n)) baseTools += bc[n] || 0
  }
  let keepName = null
  if (baseTools > 0) {
    // The keep pins the base's best piece (the bot's own gear), not the
    // live best: fetched or freshly crafted stock gives while the original
    // tool stays — otherwise a forged iron axe would strand on the keep
    // while the bot hands over its old stone one (revmux 01). Pack orders
    // pass no base (bc is live), so their rule is unchanged.
    const held = names.filter((n) => isShareKeep(n) && (bc[n] || 0) > 0 && (live[n] || 0) > 0)
    if (held.length > 0) keepName = held.slice().sort((a, b) => tierOf(b) - tierOf(a))[0]
  }
  const giveable = (n, c) => {
    if (n === keepName) return Math.max(0, c - 1)
    if (isShareKeep(n)) return c
    if (n === 'dirt') return Math.max(0, c - keepDirt)
    if (n === 'cobblestone') return Math.max(0, c - keepCobble)
    return c
  }
  const items = []
  let have = 0
  let raw = 0
  let left = target
  for (const n of names) {
    const c = live[n] || 0
    raw += c
    if (left <= 0) continue
    const take = Math.min(giveable(n, c), left)
    if (take > 0) {
      items.push({ name: n, count: take })
      have += take
      left -= take
    }
  }
  return { items, have, want: target, keptOnly: have === 0 && raw > 0 }
}

// Recipe probe for the honest stub (did.2 replaces it with crafting): true
// when any family member has a recipe. Mock bots lack recipesAll — false.
function hasRecipe(bot, resolved) {
  if (!resolved || !Array.isArray(resolved.names)) return false
  try {
    if (!bot || typeof bot.recipesAll !== 'function') return false
    const byName = (bot.registry && bot.registry.itemsByName) || {}
    for (const n of resolved.names) {
      const e = byName[n]
      if (!e || typeof e.id !== 'number') continue
      const rs = bot.recipesAll(e.id, null)
      if (Array.isArray(rs) && rs.length > 0) return true
    }
  } catch (_) { return false }
  return false
}

// Honest stub refusal for item orders (did.2/did.4 replace the branches):
// the kept last tool, a future craft, or nothing at all. Wool never
// reaches it: the mob rung hunts sheep first (refuseItemOrHunt).
function itemRefusal(bot, name, resolved, keptName) {
  if (resolved && resolved.isTrim) {
    if (resolved.trimType && TRIM_STRUCTURES[resolved.trimType]) {
      return `no ${name} in chests (found in ${TRIM_STRUCTURES[resolved.trimType]})`
    }
    return `no armor trim in chests (found in structure chests like outposts, pyramids, ruins)`
  }
  // h0lo.75: reached only after the acquire resolver had its turn (or found no item at all).
  return `${name}: no source I know`
}

// Acquisition-recipe fallback (idkcraft-6ci5.2): the refusal branch below no
// longer refuses outright for a plain unknown — it opens phase 'recipe' and
// asks the model once per level for a ladder-runnable recipe (llm-orders.js
// planRecipe: validate-before-start over recipeCaps, unknown materials
// recursing to depth 5). Either refusal site funnels here: the chat-time one
// (orders.js, no order open yet) and the tick-time one (enterCraftOrRefuse).
// Stop / a new order clears ctx.bring, so a late answer drops silently.
function canRecipeFallback(bot, o) {
  if (!o || typeof o !== 'object') return false
  if (!recipeSource) return false
  if (o.recipe || o.subFor || o.toolName) return false
  if (o.keptName) return false
  try { if (hasRecipe(bot, { names: o.names || [] })) return false } catch (_) { return false }
  try { return !!recipeSource.enabled() } catch (_) { return false }
}

function expandRecipeQueue(queue, target, want, have = 0) {
  if (!Array.isArray(queue) || queue.length === 0 || !(want > 1)) return queue
  const needed = Math.max(1, want - (have > 0 ? have : 0))
  const produces = queue.filter((s) => s.item === target).length || 1
  const repeat = Math.min(WANT_MAX, Math.ceil(needed / produces))
  if (repeat <= 1) return queue
  const out = []
  for (let i = 0; i < repeat; i++) {
    for (const s of queue) out.push({ ...s })
  }
  return out
}

function startRecipeFallback(bot, ctx, o) {
  if (!ctx || !canRecipeFallback(bot, o)) return false
  const target = o.name
  let original = null
  try { original = itemRefusal(bot, target, { names: o.names || [] }, o.keptName) } catch (_) { original = `${target}: no source I know` }
  o.phase = 'recipe'
  o.recipe = { target, pending: true, at: Date.now(), original, i: 0, queue: null, executing: false, done: false, active: null, activeHave: 0, want: o.want }
  const alive = () => { try { return ctx.bring === o && !!o.recipe } catch (_) { return false } }
  void recipeSource.plan(bot, ctx, target, { caps: recipeCaps, alive }).then((res) => {
    try {
      if (!ctx || ctx.bring !== o || !o.recipe || !o.recipe.pending) return // stop / replaced: drop silently
      o.recipe.pending = false
      if (!res || !res.ok || !Array.isArray(res.queue) || res.queue.length === 0) { abortRecipe(bot, ctx, o, res && res.ok ? { fail: 'empty' } : res); return }
      let have = 0
      try { have = packCounts(bot)[target] || 0 } catch (_) { have = 0 }
      o.recipe.queue = expandRecipeQueue(res.queue, target, o.want, have)
      o.recipe.tokens = res.tokens
      o.recipe.executing = true
      try { console.log(`llm recipe target=${target} outcome=attempt steps=${o.recipe.queue.map((s) => `${s.do} ${s.item}`).join(',')} tokens=${res.tokens || '0/0'}`) } catch (_) { /* log best-effort */ }
      recipeNext(bot, ctx, o)
    } catch (_) {
      try {
        const T = (o.recipe && o.recipe.target) || o.name
        const orig = (o.recipe && o.recipe.original) || null
        if (o.recipe) { o.recipe.done = true; o.recipe.executing = false }
        o.names = [T]
        o.want = (o.recipe && o.recipe.want > 0) ? o.recipe.want : (o.want > 0 ? o.want : 1)
        giveOrRefuse(bot, ctx, o, orig)
      } catch (_) { /* refuse best-effort */ }
    }
  })
  return true
}

// A level that resolved badly: the original refusal for dead calls (timeout,
// budget, unreadable or empty answers — clean degrade, no new strings), a
// step-naming line for an impossible step or a depth/cycle chain otherwise.
function abortRecipe(bot, ctx, o, res) {
  const R = o && o.recipe
  const T = (R && R.target) || (o && o.name)
  let line = (R && R.original) || itemRefusal(bot, T, { names: (o && o.names) || [] }, o && o.keptName)
  const fail = res && res.fail
  if (fail === 'impossible' && res.step) line = `can't get ${T}: recipe needs ${res.step.do} ${res.step.item} (${res.reason || 'not possible'})`
  else if (fail === 'depth' && Array.isArray(res.chain)) line = `can't get ${T}: recipe too deep (${res.chain.join('>')})`
  else if (fail === 'cycle' && Array.isArray(res.chain)) line = `can't get ${T}: recipe loops (${res.chain.join('>')})`
  else if (fail === 'mismatch') line = `can't get ${T}: ${res.reason || 'wrong item'}`
  try { console.log(`llm recipe target=${T} outcome=abort fail=${fail || '?'} line=${line}`) } catch (_) { /* log best-effort */ }
  if (R) { R.done = true; R.executing = false }
  o.names = [T]
  o.want = (R && R.want > 0) ? R.want : (o.want > 0 ? o.want : 1)
  giveOrRefuse(bot, ctx, o, line)
}

// Morph the recipe order onto 6ci5.1's obsidian block order: exposed
// obsidian the ladder can see, mined with the validated diamond tier. The
// fresh find legs re-derive everything (memory, chests, search legs); the
// return walk lands back in the recipe via the return branch, and the
// queue-end delivery below owns the terminal.
function openObsidianMine(bot, ctx, o) {
  const R = o && o.recipe
  const want = (R && R.want > 0) ? R.want : 1
  o.kind = 'block'
  o.name = 'obsidian'
  o.names = ['obsidian']
  o.block = null
  o.pos = null
  o.drop = 'obsidian'
  o.have = 0
  o.want = want
  o.phase = 'find'
  o.announced = false
  o.skip = null
  o.search = null
  o.memKnown = null
  o.buried = null
  o.farCache = null
  o.deepVein = null
  o.sawSubmerged = false
}

function isSilk(it) {
  try { return !!(it && Array.isArray(it.enchants) && it.enchants.some((e) => e && e.name === 'silk_touch')) } catch (_) { return false }
}
// The best pickaxe without silk touch, or null.
function plainPick(bot) {
  let best = null
  try {
    for (const it of bot.inventory.items() || []) {
      if (!it || typeof it.name !== 'string' || !it.name.endsWith('_pickaxe') || isSilk(it)) continue
      if (!best || tierOf(it.name) > tierOf(best.name)) best = it
    }
  } catch (_) { return null }
  return best
}

// h0lo.37: cobblestone/stone have no craft recipe but are mined — any stone
// dug with a pickaxe drops cobble. The block rung mines before the model is
// ever asked; no pickaxe crafts a wooden one first (the shared tool rung,
// o.cobbleReturn resumes here). Player orders mine on top of the pack, so
// the pillar reserve stays out of the toss. A silk-only kit takes stone.
// h0lo.38: `fetched` = the partial chest yield's items ({name,count}):
// only the rest is mined, the whole want is given.
function openCobbleMine(bot, ctx, o, fetched = []) {
  if (!o || !Array.isArray(o.names) || o.recipe || o.subFor || o.toolName) return false
  if (!o.names.some((n) => n === 'cobblestone' || n === 'stone')) return false
  const want = o.want > 0 ? o.want : 1
  // a failed mine still hands this haul over (bringbase.refuse)
  if (Array.isArray(fetched) && fetched.length > 0) o.cobbleFetched = { name: o.name, names: o.names, want, items: fetched.map((i) => ({ name: i.name, count: i.count })) }
  if (!hasPickaxe(bot, 'stone')) {
    if (o.cobbleTried) return false // the pickaxe rung already ran: honest line
    o.cobbleReturn = { name: o.name, names: o.names, want, fetched, self: !!o.self }
    o.cobbleTried = true
    // 'refused': the tool rung already said why and closed the order
    return ensureTool(bot, ctx, o, 'wooden_pickaxe') === 'refused' ? 'refused' : true
  }
  const drop = plainPick(bot) ? 'cobblestone' : 'stone' // what the held pick actually drops
  const base = o.self ? 0 : countDrop(bot, drop)
  // only fetched stock of the mined drop counts (chest stone is no cobble)
  const got = (Array.isArray(fetched) ? fetched : []).reduce((s, i) => s + (i && i.name === drop ? i.count || 0 : 0), 0)
  const rest = Math.max(1, want - Math.min(got, want))
  const seen = o.chestSeen
  toBlockSub(bot, o, 'stone', drop, o.self ? want : base + rest, null, null, null)
  if (got > 0) { o.chestTried = true; o.chestSeen = seen } // the chests are already drained
  o.parent = null
  o.giveWant = want
  o.fixedDrop = drop === 'stone' ? 'stone' : null
  return `mining stone for ${rest} ${drop}`
}

// Open the mine and chat its line; truthy when the order took the mine.
function openCobbleMineLine(bot, ctx, o, fetched = []) {
  const line = openCobbleMine(bot, ctx, o, fetched)
  if (typeof line === 'string' && line !== 'refused') say(bot, line)
  return !!line
}

// The wooden pickaxe landed: restore the cobble order and mine.
function resumeCobble(bot, ctx, o) {
  const r = o.cobbleReturn
  o.cobbleReturn = null
  o.kind = 'item'
  o.name = r.name
  o.names = r.names
  o.want = r.want
  o.toolName = null
  o.craftTarget = null
  o.items = []
  o.have = 0
  const line = openCobbleMine(bot, ctx, o, r.fetched)
  if (!line) refuse(bot, ctx, `can't get ${r.name}: no pickaxe`)
  else if (typeof line === 'string' && line !== 'refused') say(bot, line)
}

// Run the next validated recipe step through the ladder rung it names —
// craft/smelt/gather/fill morphs the open order, mine calls the sibling rung
// (validated present). Completions land back in enterCraftOrRefuse (or
// craftTick / the return branch), which re-enters here while executing.
// The previous step's item must be held first: mats that wandered off
// mid-recipe abort honestly instead of advancing silently.
function recipeNext(bot, ctx, o) {
  const R = o && o.recipe
  if (!R || !R.executing || R.done) return
  let currentHave = 0
  try { currentHave = packCounts(bot)[R.target] || 0 } catch (_) { currentHave = 0 }
  if (currentHave >= R.want) {
    R.done = true
    R.executing = false
    R.active = null
    o.names = [R.target]
    o.want = R.want > 0 ? R.want : 1
    giveOrRefuse(bot, ctx, o, `could not get ${R.target} with the recipe`)
    return
  }
  const q = Array.isArray(R.queue) ? R.queue : []
  if (R.i > 0) {
    const prev = q[R.i - 1]
    if (prev && !recipeCaps.held(bot, prev.item)) {
      R.done = true
      R.executing = false
      R.active = null
      o.names = [R.target]
      o.want = R.want > 0 ? R.want : 1
      giveOrRefuse(bot, ctx, o, `lost ${prev.item} before the ${R.target} was done`)
      return
    }
  }
  const step = q[R.i]
  if (!step) {
    // Queue exhausted: deliver what the recipe made, like any other item
    // order (full, partial, or the honest line). Without this the order
    // sits in the last step's phase and re-runs its rung.
    R.done = true
    R.executing = false
    R.active = null
    o.names = [R.target]
    o.want = R.want > 0 ? R.want : 1
    giveOrRefuse(bot, ctx, o, `could not get ${R.target} with the recipe`)
    return
  }
  R.i++
  R.active = step
  // Count snapshot: every rung only ADDS its item, so the completion gate
  // below advances on growth past this count — never on stock an earlier
  // step (or the pack) already held.
  try { R.activeHave = packCounts(bot)[step.item] || 0 } catch (_) { R.activeHave = 0 }
  const tag = `recipe for ${R.target} ${R.i}/${q.length}`
  if (step.do === 'craft') {
    o.phase = 'craft'
    o.craftTarget = step.item
    o.names = [step.item]
    o.want = 1
    try { ctx.craftany = null } catch (_) { /* state best-effort */ }
    say(bot, `${tag}: making ${step.item}`)
    return
  }
  if (step.do === 'smelt') {
    const pack = packCounts(bot)
    // The step owns the names while it runs: an ore sub that fills resumes
    // through the normal ladder, which keys the smelt rung off o.names.
    // Each validated step gets its own furnace budget (SMELT_RUNS caps one
    // job's retries, not a queue of independently validated smelts).
    o.names = [step.item]
    o.want = 1
    o.smeltRuns = 0
    const g = smeltRung(bot, ctx, o, { out: step.item, need: 1, have: pack[step.item] || 0 }, R.target)
    if (g && g.open) { say(bot, `${tag}: ${g.line}`); return }
    R.done = true
    R.executing = false
    o.names = [R.target]
    o.want = R.want > 0 ? R.want : 1
    giveOrRefuse(bot, ctx, o, (g && g.line) || `could not smelt ${step.item} for the ${R.target}`)
    return
  }
  if (step.do === 'gather') {
    const pack = packCounts(bot)
    let color = null
    try { color = woolMod.dropColor(step.item) } catch (_) { color = null }
    o.names = [step.item]
    o.want = 1
    const line = openSubOrder(bot, ctx, o, { name: step.item, need: 1, have: pack[step.item] || 0 }, R.target, color)
    if (line) { say(bot, `${tag}: ${line}`); return }
    R.done = true
    R.executing = false
    o.names = [R.target]
    o.want = R.want > 0 ? R.want : 1
    giveOrRefuse(bot, ctx, o, `could not start gather ${step.item} for the ${R.target}`)
    return
  }
  if (step.do === 'fill') {
    toWaterFill(bot, o)
    o.want = 1
    say(bot, `${tag}: filling a bucket for you`)
    return
  }
  if (step.do === 'mine') {
    // Validated present: the rung morphs onto the block legs, which own the
    // middle (find/walk/dig/pickup/return); the queue-end delivery below
    // owns the terminal when the return branch re-enters. R stays executing.
    const leg = recipeCaps.mineLeg
    if (typeof leg !== 'function') {
      R.done = true
      R.executing = false
      o.names = [R.target]
      o.want = R.want > 0 ? R.want : 1
      giveOrRefuse(bot, ctx, o, `can't get ${R.target}: recipe needs mine ${step.item} (no mine leg)`)
      return
    }
    say(bot, `${tag}: mining ${step.item}`)
    try { leg(bot, ctx, o) } catch (_) {
      R.done = true
      R.executing = false
      o.names = [R.target]
      o.want = R.want > 0 ? R.want : 1
      giveOrRefuse(bot, ctx, o, `could not mine ${step.item} for the ${R.target}`)
    }
    return
  }
  R.done = true
  R.executing = false
  o.names = [R.target]
  o.want = R.want > 0 ? R.want : 1
  giveOrRefuse(bot, ctx, o, `can't get ${R.target}: unknown recipe step ${String(step.do).slice(0, 20)}`)
}

// Phase 'recipe' tick (bring.js routes here): the model call is still in
// flight — wait, with the original refusal as the timeout backstop.
function recipeTick(bot, ctx, o) {
  const R = o && o.recipe
  if (!R || !R.pending) return
  let limit = 20000
  try { limit = (recipeSource && recipeSource.timeoutMs) || limit } catch (_) { /* default stands */ }
  if (Date.now() - (R.at || 0) > limit) {
    const T = R.target || o.name
    const orig = R.original
    o.recipe = null
    o.names = [T]
    o.want = (R && R.want > 0) ? R.want : (o.want > 0 ? o.want : 1)
    giveOrRefuse(bot, ctx, o, orig)
  }
}

// Furnace-gated ingredients (did.4). ipn.20: the SMELT ones ride a smelt
// rung (ore sub -> furnace job -> craft); raw is the furnace input, ore the
// block the sub digs (charcoal: any log — raw null means the pack's wood).
// Other furnace outputs (brick, cooked meat) go to the acquire resolver (h0lo.75).
const SMELT = require('../sources').SMELT
const SMELT_RUNS = 2 // furnace runs per order before a short smelt refuses
function smeltingGap(missing) {
  const list = Array.isArray(missing) ? missing : []
  for (const e of list) {
    if (e && typeof e.name === 'string' && (SMELT[e.name])) return e.name
  }
  return null
}

// A direct order for a furnace output ('bring me iron ingot'): the single
// resolved name, else null. Families never are (no *_iron_ingot).
function smeltDirect(o) {
  const names = (o && Array.isArray(o.names)) ? o.names : []
  return names.length === 1 && (SMELT[names[0]]) ? names[0] : null
}

// The most-held log in the pack (charcoal's input), null when woodless.
function topLog(pack) {
  let best = null
  for (const [n, c] of Object.entries(pack || {})) {
    if (n.endsWith('_log') && c > 0 && (!best || c > pack[best])) best = n
  }
  return best
}

// The smelt gap this order faces: a direct order's own output (want vs the
// pack), else the first SMELT name in the failed plan. Null when none.
function smeltGapOf(bot, o, plan) {
  const pack = packCounts(bot)
  const direct = smeltDirect(o)
  if (direct && SMELT[direct]) return { out: direct, need: o.want || WANT_ORE, have: pack[direct] || 0 }
  if (direct) return null
  const miss = plan && plan.fail === 'missing' && Array.isArray(plan.missing) ? plan.missing : []
  // Body-4: every gap must land (smelt or ladder) or the dig is wasted —
  // compass (iron + redstone) refuses up front with the plan line.
  if (!miss.every((e) => e && (SMELT[e.name] || pickSubGap([e])))) return null
  for (const e of miss) {
    if (e && SMELT[e.name]) return { out: e.name, need: e.need || 0, have: pack[e.name] || 0 }
  }
  return null
}

// Smelt rung (ipn.20): the pack holds the raw -> phase 'smelt'; else a
// kind 'block' sub digs it (tier gated HERE: bringbase.refuse would mask a
// tier refusal as 'could not get N raw_iron ... in time'). Returns
// { open, line }: open = the order is morphed and line announces it.
function smeltRung(bot, ctx, o, sg, target) {
  const m = SMELT[sg.out]
  const n = Math.max(1, sg.need - sg.have)
  const pack = packCounts(bot)
  const raw = m.raw || topLog(pack)
  if ((o.smeltRuns || 0) >= SMELT_RUNS) return { open: false, line: `could not smelt enough ${raw || 'logs'} for the ${target}` }
  if (raw && (pack[raw] || 0) >= n) {
    o.phase = 'smelt'
    o.smelt = { input: raw, output: sg.out, n, target, started: false }
    o.drop = sg.out
    o.have = pack[sg.out] || 0
    return { open: true, line: `smelting ${n} ${raw} for your ${target}` }
  }
  if (o.subFor) return { open: false, line: `need ${n} ${sg.out}` }
  if (m.ore.endsWith('_ore') && !hasPickaxe(bot, m.ore)) {
    const tool = `${requiredTier(m.ore)}_pickaxe`
    // wool hunts keep the kill fallback (h1nl) instead of a pickaxe detour
    if (woolMod.isWoolFamily(o) || !needTool(o, tool)) return { open: false, line: tierRefusal(bot, m.ore) }
    return { open: true, line: `getting a ${tool} for ${m.ore} first` }
  }
  // Charcoal digs the pack wood, or any log when woodless (the find
  // re-points the drop at the concrete species).
  const fetch = m.ore === 'logs' ? (raw || 'logs') : m.ore
  const drop = m.raw || raw
  toBlockSub(bot, o, fetch, drop, n, target, n, m.raw || 'logs')
  return { open: true, line: subLine(o, `${n} ${o.subWord}`, m.ore === 'logs' ? 'logs' : m.ore) }
}

// Gap resolution shared by the chat preflight (orders.js) and the tick
// (enterCraftOrRefuse), so the two did.4 copies cannot diverge: smelt gaps
// first (body-4), then a ladder sub (beds: the fresh recipe). Returns
// { open, line } — open: o is morphed (sub or smelt), line announces it;
// else line is the refusal. Null when the plan is neither missing nor a
// furnace output (the caller keeps its own line).
function planGap(bot, ctx, o, plan) {
  const sg = smeltGapOf(bot, o, plan)
  if (sg) return smeltRung(bot, ctx, o, sg, (plan && plan.fail === 'missing' && plan.target) || sg.out)
  if (!plan || plan.fail !== 'missing') return null
  const miss = Array.isArray(plan.missing) ? plan.missing : []
  if (!o.subFor && !smeltingGap(miss)) {
    if (bedMod.isBedFamily(o)) {
      // Beds are immune to the mixed-gap trap below: the fresh recipe is
      // wool plus planks only, and the gap comes from it directly.
      const b = bedGap(bot, o)
      const line = b && openSubOrder(bot, ctx, o, b.gap, b.target, b.color)
      if (line) return { open: true, line }
    } else if (miss.every((e) => e && pickSubGap([e]))) {
      // Every gap rides the ladder, or the gather is wasted (body-4).
      const gap = pickSubGap(miss)
      const line = gap && openSubOrder(bot, ctx, o, gap, plan.target, woolMod.dropColor(gap.name))
      if (line) return { open: true, line }
    }
  }
  return { open: false, line: plan.line }
}

// Gap word for the sub chat lines ('3 wool', '3 planks'): the bead's words,
// not the registry names.
function subWordFor(name) {
  if (name === 'stick') return 'sticks'
  if (name === 'wool' || (typeof name === 'string' && name.endsWith('_wool'))) return 'wool'
  if (typeof name === 'string' && name.endsWith('_planks')) return 'planks'
  if (typeof name === 'string' && name.endsWith('_log')) return 'logs'
  return name
}

// Ladder-bringable gap precedence for generic (non-bed) orders: wool first,
// then planks, then logs, then sticks. Null when no gap rides the ladder.
function pickSubGap(missing) {
  const list = Array.isArray(missing) ? missing : []
  const rank = (n) => {
    if (typeof n !== 'string') return 9
    if (n.endsWith('_wool')) return 0
    if (n.endsWith('_planks')) return 1
    if (n.endsWith('_log')) return 2
    if (n === 'stick') return 3
    return 9
  }
  let best = null
  for (const e of list) {
    if (!e || typeof e.name !== 'string' || rank(e.name) >= 9) continue
    if (!best || rank(e.name) < rank(best.name)) best = e
  }
  return best
}

// Bed gap (did.4 colour rule): an exact bed order locks its own colour; a
// bare 'bed' family takes the pack argmax, or hunts any sheep when the pack
// holds no wool (the first pickup locks the colour through lockColor).
// Always returns { gap, target, color } (color null for the bare hunt);
// the caller's null check is dead defense. The gap comes from
// the fresh recipe directly, never from the planner's winning refusal:
// dyeing recipes (bed + dye, 2 units) always beat the fresh 3+ unit gap in
// fewest-units competition and would hide the wool and planks the
// sub-order must fetch (did.4 rig: 'need 1 yellow_dye, 1 black_bed'
// instead of a log sub). Every bed crafts fresh from 3 wool of its colour
// plus 3 planks of any one wood (vanilla); the wood is the best-stocked
// one, oak when the pack holds no wood at all.
function bedGap(bot, o) {
  const names = (o && Array.isArray(o.names)) ? o.names : []
  const pack = packCounts(bot)
  const color = names.length === 1 ? bedMod.bedColor(names[0]) : bedMod.pickBedColor(pack)
  if (!color) {
    return { gap: { name: 'wool', need: bedMod.BED_WOOL, have: 0 }, target: 'bed', color: null }
  }
  const target = bedMod.bedTarget(color)
  const woolHave = pack[`${color}_wool`] || 0
  if (woolHave < bedMod.BED_WOOL) {
    // Exact orders lock their colour (never released: the order is the
    // promise). Bare orders open the bare gap even when the pack holds
    // wool (revmux 02 core-2): the argmax colour is bot-picked, so the
    // sub seeds it provisional and stays releasable — otherwise stranded
    // surplus poisons the next bare order into an exact gap that hunts a
    // colour with no sheep left. The target still names the argmax bed.
    if (names.length === 1) {
      return { gap: { name: `${color}_wool`, need: bedMod.BED_WOOL, have: woolHave }, target, color }
    }
    return { gap: { name: 'wool', need: bedMod.BED_WOOL, have: woolHave }, target, color: null }
  }
  const wood = topPlankWood(pack)
  const planksHave = pack[`${wood}_planks`] || 0
  const avail = planksHave + 4 * (pack[`${wood}_log`] || 0)
  if (avail < bedMod.BED_PLANKS) {
    return { gap: { name: `${wood}_planks`, need: bedMod.BED_PLANKS, have: planksHave }, target, color }
  }
  // Fresh mats cover but the outer plan still failed missing (the only
  // caller shape): the 'make' table fund eats this wood, so the recipe
  // goes short — fetch past the 4 the table takes.
  return { gap: { name: `${wood}_planks`, need: bedMod.BED_PLANKS, have: Math.max(0, avail - 4) }, target, color }
}

// A table the craft can actually reach: the verified standing claim or a
// pack table. Wood sub-orders size against this (core-1): without one the
// same logs must also fund the 4-plank made table.
function tableReachable(bot, ctx) {
  try {
    if (gear().tableBlock(bot, ctx)) return true
  } catch (_) { /* fall through to the pack */ }
  try {
    return (packCounts(bot).crafting_table || 0) > 0
  } catch (_) { return false }
}

// Best-stocked plank wood in the pack (planks plus four per log): the
// fresh bed recipe burns one wood, so the gap and the chest draw both aim
// at this one. Oak when the pack holds no wood at all.
function topPlankWood(pack) {
  const p = (pack && typeof pack === 'object') ? pack : {}
  const woods = new Set()
  for (const name of Object.keys(p)) {
    if (typeof name !== 'string') continue
    if (name.endsWith('_planks')) woods.add(name.slice(0, -'_planks'.length))
    else if (name.endsWith('_log')) woods.add(name.slice(0, -'_log'.length))
  }
  let wood = 'oak'
  let woodBest = -1
  for (const w of woods) {
    const avail = (p[`${w}_planks`] || 0) + 4 * (p[`${w}_log`] || 0)
    if (avail > woodBest) {
      woodBest = avail
      wood = w
    }
  }
  return wood
}

// Sub-order open (did.4): morph the item order into a gather order in
// place — the wool hunt or the log dig — saving the parent rung in o.parent
// for resumeSub. A wool gap hunts its exact colour (or the pack top,
// provisional and releasable, for the bare gap — any sheep when the pack
// holds no wool); a planks gap digs the same wood's
// logs (one log covers four planks); a stick gap digs the pack wood, or
// any log when the pack holds no wood at all (the find re-points the drop
// at the concrete species, the 'bring me logs' shape). Without a reachable
// table the same logs must also fund the 4-plank made table, so the want
// inflates once and one trip covers both (core-1). The chest rung re-arms
// (body-5): a fetchItem-originated sub would otherwise skip the chest the
// parent just stood at, while its logs sit inside. The search legs and
// their budget stay on the same object, so the whole order shares one
// SEARCH_BUDGET. Depth ≤ 2 by construction: gather kinds never reach the
// craft rung, and a nested open returns null instead of looping. Returns
// the one announce line; the caller chats it (setBring returns it, the
// tick says it).
function openSubOrder(bot, ctx, o, gap, target, color) {
  if (!o || !gap || typeof gap.name !== 'string' || o.subFor) return null
  const pack = packCounts(bot)
  const word = subWordFor(gap.name)
  const name = gap.name
  if (name === 'wool' || name.endsWith('_wool')) {
    o.parent = { kind: o.kind, name: o.name, names: o.names, want: o.want }
    o.kind = 'wool'
    o.name = name
    o.color = color || null
    o.lockColor = name === 'wool'
    if (name === 'wool') {
      const t = woolMod.topWoolColor(bot)
      o.drop = t ? t.name : null
      // Provisional seed (revmux 02 core-2): hunt the pack top first, but
      // releasably — a top-up keeps its colour, a stranded surplus
      // releases to a live one instead of stranding again.
      if (!o.color && o.drop) o.color = woolMod.dropColor(o.drop)
    } else {
      o.drop = name
    }
    o.have = o.drop ? countDrop(bot, o.drop) : 0
    o.want = gap.need > 0 ? gap.need : bedMod.BED_WOOL
    o.phase = 'find'
    o.announced = false
    o.animal = null
    o.shearedIds = null
    o.unreachIds = null
    o.deadColors = null
    o.chestTried = false
    o.chestSeen = null // the sub re-checks every chest (the body-5 re-arm)
    o.subFor = target
    o.subWant = gap.need
    o.subWord = word
  } else if (name.endsWith('_planks') || name.endsWith('_log') || name === 'stick') {
    const woodless = !Object.keys(pack).some((n) => typeof n === 'string' && (n.endsWith('_planks') || n.endsWith('_log')))
    const infl = tableReachable(bot, ctx) ? 0 : 4 // planks-worth for the made table
    let fetch = name
    let want = 1
    if (name.endsWith('_planks')) {
      const wood = name.slice(0, -'_planks'.length)
      fetch = woodless ? 'logs' : `${wood}_log`
      // Total-based want against the pack planks (logs already held count
      // toward it at pickup): the floor of 1 may over-dig a covered gap by
      // one log, but the pack grows every cycle while the need is fixed,
      // so the legs either cover or refuse — never loop.
      want = Math.max(1, Math.ceil((gap.need + infl - (pack[name] || 0)) / 4))
    } else if (name.endsWith('_log')) {
      want = Math.max(1, gap.need - (pack[name] || 0) + (infl > 0 ? 1 : 0))
    } else {
      // Any wood burns into sticks: the pack wood when there is one, else
      // a generic log hunt (core-3: no oak-only digging in a birch forest).
      fetch = woodless ? 'logs' : `${topPlankWood(pack)}_log`
      const short = Math.max(1, gap.need - (pack.stick || 0))
      want = Math.max(1, Math.ceil((2 * Math.ceil(short / 4) + infl) / 4))
    }
    toBlockSub(bot, o, fetch, fetch === 'logs' ? null : fetch, want, target, gap.need, word)
  } else if (isSapling(name)) {
    const leaves = leavesForSapling(name)
    if (!leaves) return null
    const want = Math.max((gap && gap.need) || 1, (pack[name] || 0) + 1)
    toBlockSub(bot, o, leaves, name, want, target, gap.need, word)
    return subLine(o, `${gap.need} ${word}`, leaves)
  } else {
    return null
  }
  return subLine(o, `${gap.need} ${word}`, (o.kind === 'wool') ? 'sheep' : 'logs')
}

// Morph into a kind 'block' gather sub (the log dig; ipn.20: ore, sand,
// stone too). drop null: the find re-points a generic hunt ('logs').
function toBlockSub(bot, o, fetch, drop, want, target, subWant, word) {
  o.parent = { kind: o.kind, name: o.name, names: o.names, want: o.want }
  o.kind = 'block'
  o.name = fetch
  o.block = null
  o.pos = null
  o.exposed = null
  o.drop = drop
  o.have = o.drop ? countDrop(bot, o.drop) : 0
  o.want = want
  o.phase = 'find'
  o.announced = false
  o.skip = null
  o.search = null
  o.searchSkipFar = false
  o.chestTried = false
  o.chestSeen = null // the sub re-checks every chest (the body-5 re-arm)
  o.subFor = target
  o.subWant = subWant
  o.subWord = word
}

// The sub announce: the first names the target, later ones just the gap.
function subLine(o, need, where) {
  const first = !(o.subCount > 0)
  o.subCount = (o.subCount || 0) + 1
  return first ? `making you a ${o.subFor}: need ${need}, going for ${where}` : `need ${need}, going for ${where}`
}

// Sub-order complete (did.4): the gather leg hit its want — restore the
// parent item rung and re-enter the craft step, which crafts or opens the
// next sub (wool first, then planks). searchLegs stay: one budget for the
// whole order. packBase stays: the keep-list still deducts from the opening
// pack, so fetched and hunted stock gives.
function resumeSub(bot, ctx, o) {
  const p = (o && o.parent) || {}
  o.kind = 'item'
  o.name = p.name || o.name
  o.names = Array.isArray(p.names) ? p.names : o.names
  o.want = typeof p.want === 'number' ? p.want : o.want
  o.drop = null
  o.have = 0
  o.parent = null
  o.subFor = null
  o.subWant = null
  o.subWord = null
  o.color = null
  o.lockColor = false
  o.animal = null
  o.pos = null
  o.block = null
  o.skip = null
  o.search = null
  o.searchSkipFar = false
  o.shearedIds = null
  o.unreachIds = null
  o.deadColors = null
  o.craftTarget = null
  enterCraftOrRefuse(bot, ctx, o)
}

// Mob rung (did.3): wool the pack and chest could not fill comes from
// sheep. Morphs an item order into a wool hunt in place — the shared prey
// phases + search legs take it from here. A single-name family locks the
// color; a bare family tosses the best color in the pack (re-derived each
// pickup). Partial pack/chest stock counts toward the want (recounted
// against the concrete drop, the toss truth).
// idkcraft-h1nl: with no shears in the pack but a covered shears recipe
// (2 iron, no table) the hunt opens with a 'shears' craft phase instead —
// shearing beats killing. ctx is optional: callers without one (beds,
// castlefetch) keep the old find-first shape.
// Chain (owner): shears known but iron short opens the iron gap through
// the shared planGap/smelt rungs (smelt, dig, or honest refusal) — wool ->
// shears -> iron, each link fetched before the hunt. Only a refused gap
// can fall back to hunting on v1. V2 checks storage before this chain.
function toWoolHunt(bot, o, ctx, checkedStorage = false) {
  const names = o.names || []
  const color = names.length === 1 ? woolMod.dropColor(names[0]) : null
  o.kind = 'wool'
  if (!o.color) o.color = color
  if (!o.drop) {
    if (o.color) o.drop = `${o.color}_wool`
    else {
      const t = woolMod.topWoolColor(bot)
      if (t) o.drop = t.name
    }
  }
  o.have = o.drop ? countDrop(bot, o.drop) : 0
  o.phase = 'find'
  if (ctx && (checkedStorage || process.env.BOT_BODY !== 'baritone') && !woolMod.hasShears(bot)) {
    let plan = null
    try {
      plan = craftany().planCraft(bot, ctx, ['shears'], 1)
    } catch (_) { plan = null }
    if (plan && plan.ok) {
      o.phase = 'shears'
    } else if (plan && plan.fail === 'missing') {
      let g = null
      try {
        g = planGap(bot, ctx, o, plan)
      } catch (_) { g = null }
      if (g && g.open) {
        // Chain marker: the gap (smelt/dig) resumes through
        // enterCraftOrRefuse, which must re-enter the hunt (now covered)
        // instead of refusing uncraftable wool.
        o.woolChain = true
        try { say(bot, g.line) } catch (_) { /* announce best-effort */ }
      }
    }
  }
  o.announced = false
  o.animal = null
  return o
}

// Item rung exhaustion: wool falls through to the sheep hunt; anything
// else falls through to the craft rung, then the honest refusal.
// (6ci5.1: obsidian needs no rung here — isBringable routes it to a kind
// 'block' order at creation, and the consent + tier gates live on the
// block path.)
function refuseItemOrHunt(bot, ctx, o) {
  if (woolMod.isWoolFamily(o)) {
    toWoolHunt(bot, o, ctx)
    return
  }
  enterCraftOrRefuse(bot, ctx, o)
}

// Craft candidates best-tier-first (iron > stone > wooden, the keep-list
// rank); non-tools keep resolver order (stable sort). The planner tries in
// order and crafts the first covered, so 'bring me axe' forges the best
// axe the pack can feed while 'bring me iron axe' stays exact.
function orderCraftNames(names) {
  const list = Array.isArray(names) ? names.slice() : []
  list.sort((a, b) => tierOf(b) - tierOf(a))
  return list
}

// Craft rung (did.2): after the chest (and the wool hunt), before the
// honest refusal. One batch per order — tools land one piece, torch lands
// four — then the pack plan gives full or partial, as after a chest fetch.
// did.4 routes bed-ingredient gaps back through here: a ladder-bringable
// gap opens a sub-order (beds pick their colour first), a furnace-gated
// gap refuses with the smelting line, anything else keeps planCraft's line.
function enterCraftOrRefuse(bot, ctx, o) {
  // Recipe execution (idkcraft-6ci5.2): a finished step's rung lands back
  // here — advance the queue when its item grew past the morph snapshot. An
  // unfinished active step (an ore sub still filling, a furnace running,
  // fuel/cobble legs mid-flight) falls through to the normal ladder
  // instead: presence alone would re-count an earlier step's stock and skip
  // the furnace. o.recipe is set, so the fall-through never re-asks.
  if (o && o.recipe && o.recipe.executing && !o.recipe.done && o.recipe.active) {
    let now = 0
    try { now = packCounts(bot)[o.recipe.active.item] || 0 } catch (_) { now = 0 }
    if (now > (o.recipe.activeHave || 0)) { recipeNext(bot, ctx, o); return }
  }
  // Tool rung (idkcraft-0jvh): every resume path (chest fetch, sub resume,
  // smelt done) funnels through here, so tool orders re-enter the shared
  // rung instead of the generic refusal. Gated on o.toolName, which only
  // tool orders set — all other orders read not one line changed.
  if (o && o.toolName) { ensureTool(bot, ctx, o, o.toolName); return }
  // Wool chain (h1nl follow-up): a hunt that opened an iron gap resumes
  // here when the gap fills — re-enter the hunt (plan now covered) instead
  // of refusing uncraftable wool. Normal wool orders never reach this rung.
  // aoql.1: the gap legs stamped the order with the gap output (smeltRung:
  // drop=iron_ingot) — clear it first, or the hunt counts and fetches iron
  // instead of wool.
  if (o && o.woolChain && woolMod.isWoolFamily(o)) {
    o.drop = null
    o.have = 0
    refuseItemOrHunt(bot, ctx, o)
    return
  }
  // Bucket fill (idkcraft-k2ze, revmux 01 core-1): a water-bucket order that
  // fell through the home chest (empty, or the chest was lost mid-order)
  // fills from nearby water when the pack holds an empty — before the craft
  // ladder refuses with no recipe. The chest keeps priority: this only runs
  // after the chest came up short.
  if (o && Array.isArray(o.names) && o.names.length === 1 && o.names[0] === 'water_bucket' && hasEmptyBucket(bot)) {
    toWaterFill(bot, o)
    say(bot, 'filling a bucket for you')
    return
  }
  const direct = smeltDirect(o)
  // A direct smelt order gives what the furnace landed: no second lap.
  if (direct && (o.smeltRuns || 0) > 0) { giveOrRefuse(bot, ctx, o, `could not smelt ${direct}`); return }
  const plan = craftany().planCraft(bot, ctx, orderCraftNames(o.names || []), 1)
  if (plan.ok && !direct) {
    o.phase = 'craft'
    o.craftTarget = plan.target
    try {
      ctx.craftany = null // a cancelled run must not resume under the new one
    } catch (_) { /* state best-effort */ }
    say(bot, `making you a ${plan.target}`)
    return
  }
  if (plan.fail === 'no-table' && !direct) {
    // h0lo.72: the mats cover the item but not its table — get the table's wood (ensureTool's shape).
    const tline = openTableSub(bot, ctx, o, plan.target)
    if (tline) { say(bot, tline); return }
    refuse(bot, ctx, plan.line)
    return
  }
  const g = planGap(bot, ctx, o, plan)
  if (g && g.open) { say(bot, g.line); return }
  if (g) { refuse(bot, ctx, g.line); return }
  // h0lo.37: cobblestone has no recipe but is mined — any stone dug with a
  // pickaxe drops it. The block rung mines before the model is ever asked.
  if (openCobbleMineLine(bot, ctx, o)) return
  // Recipe fallback (idkcraft-6ci5.2): one model call for a ladder-runnable
  // acquisition recipe instead of the instant refusal; gated (flag/key, no
  // kept tool, no known recipe), so tool and sub orders read unchanged.
  if (startRecipeFallback(bot, ctx, o)) { say(bot, `no recipe for ${o.name} — asking how to get it…`); return }
  refuse(bot, ctx, itemRefusal(bot, o.name, { names: o.names || [], isTrim: o.isTrim, trimType: o.trimType }, o.keptName))
}

// Equip best-effort: the tool in hand, no refusal when the arm fails (the
// pack holds it — the order still lands).
function equipTool(bot, tool) {
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    const it = (Array.isArray(items) ? items : []).find((i) => i && i.name === tool) || null
    if (it && typeof bot.equip === 'function') void Promise.resolve(bot.equip(it, 'hand')).catch(() => {})
  } catch (_) { /* equip best-effort */ }
}

// Shared tool rung (idkcraft-0jvh): the bot produces one concrete tool from
// empty hands as a building block other chains call. The caller owns o (a
// bring-family order — usually already ctx.bring) and names the concrete
// '<tier>_<tool>'. Returns 'done' | 'craft' | 'gap' | 'refused':
// - held or in the pack: equip it, done.
// - planCraft covered: the existing craft phase (craftTick lands it, the
//   giveOrRefuse tool branch equips instead of tossing).
// - gaps: the existing planGap (sticks/planks/logs ladder subs via
//   openSubOrder, iron via smeltRung) plus the stone-tier cobble dig below.
// - refusal only when truly unobtainable (no recipe, no table, no source).
// The shears phase does NOT ride this rung: it must preserve the wool-hunt
// order (kind/color/drop/woolChain). Morphing it into an equip-terminal tool order
// would strand the wool want, so it stays bespoke in shearsTick.
function ensureTool(bot, ctx, o, toolName) {
  let tool = String(toolName || '')
  // Internal bulk prerequisites may use a better chest tool as well.
  if (o && o.internalTool && !o.toolReturn && !o.toolUpgrade && Array.isArray(o.toolChoices)) {
    const pack = packCounts(bot)
    tool = o.toolChoices.find((n) => pack[n] > 0 && bot.inventory.items().some((it) => it.name === n && toolPrep.usable(bot, it))) || tool
  }
  if (o && typeof o === 'object') {
    o.kind = 'item'
    o.name = tool
    o.names = [tool]
    o.want = 1
    o.toolName = tool
    o.items = []
    o.have = 0
  }
  const pack = packCounts(bot)
  // The keep-list deducts from the opening pack, so a freshly crafted tool
  // gives instead of stranding as kept gear (chain callers pass a bare o).
  if (o && typeof o === 'object' && (!o.packBase || typeof o.packBase !== 'object')) o.packBase = { ...pack }
  const usable = !o.internalTool || bot.inventory.items().some((it) => it.name === tool && toolPrep.usable(bot, it))
  if ((pack[tool] || 0) > 0 && usable) {
    if (o.toolReturn) {
      const target = o.toolReturn
      o.toolReturn = null
      o.toolUpgrade = true
      o.chestTried = false
      o.chestSeen = null
      return ensureTool(bot, ctx, o, target)
    }
    if (o.cobbleReturn) { resumeCobble(bot, ctx, o); return 'done' }
    equipTool(bot, tool)
    if (popTool(bot, ctx, o)) return 'done'
    say(bot, `equipped ${tool}`)
    done(bot, ctx)
    return 'done'
  }
  const plan = craftany().planCraft(bot, ctx, [tool], 1)
  if (plan.ok) {
    o.phase = 'craft'
    o.craftTarget = plan.target
    try {
      ctx.craftany = null // a cancelled run must not resume under the new one
    } catch (_) { /* state best-effort */ }
    say(bot, `making you a ${plan.target}`)
    return 'craft'
  }
  if (plan.fail === 'no-table') {
    // Mats cover the tool, not its table: go for the table's wood instead of
    // refusing (a fetch leg retried no-pickaxe every few minutes on this).
    const tline = openSubOrder(bot, ctx, o, { name: `${topPlankWood(pack)}_planks`, need: 4 }, plan.target, null)
    if (tline) { say(bot, tline); return 'gap' }
    refuse(bot, ctx, plan.line); return 'refused'
  }
  const g = planGap(bot, ctx, o, plan)
  if (g && g.open) { say(bot, g.line); return 'gap' }
  // Stone-tier cobble (0jvh): the shared ladder stays wool/planks/logs/
  // sticks (bring-bed pins cobblestone null in pickSubGap/openSubOrder), so
  // the stone dig opens here, tool-scoped. Ladder leftovers first (sticks),
  // then cobble. No pickaxe at all means the stone is undiggable — the
  // honest line, not a bare-handed dig that drops nothing (a forged wooden
  // pickaxe prerequisite is follow-up work, not this rung).
  if (plan && plan.fail === 'missing' && o && !o.subFor) {
    const miss = Array.isArray(plan.missing) ? plan.missing : []
    const lad = pickSubGap(miss)
    const lline = lad && openSubOrder(bot, ctx, o, lad, plan.target, woolMod.dropColor(lad.name))
    if (lline) { say(bot, lline); return 'gap' }
    const cob = miss.find((e) => e && e.name === 'cobblestone')
    if (cob) {
      const need = cob.need || 0
      if (!Object.keys(pack).some((n) => typeof n === 'string' && n.endsWith('_pickaxe') && pack[n] > 0)) {
        if (o.internalTool && tool.startsWith('stone_')) {
          o.toolReturn = tool
          return ensureTool(bot, ctx, o, 'wooden_pickaxe')
        }
        if (needTool(o, 'wooden_pickaxe')) return ensureTool(bot, ctx, o, 'wooden_pickaxe') // h0lo.72
        refuse(bot, ctx, `need a pickaxe to dig stone for the ${tool}`)
        return 'refused'
      }
      const want = Math.max(1, need - (pack.cobblestone || 0))
      toBlockSub(bot, o, 'stone', 'cobblestone', want, plan.target, need, 'cobblestone')
      say(bot, subLine(o, `${need} cobblestone`, 'stone'))
      return 'gap'
    }
  }
  if (g) { refuse(bot, ctx, g.line); return 'refused' }
  refuse(bot, ctx, itemRefusal(bot, tool, { names: [tool] }, null))
  return 'refused'
}

// h0lo.72: a missing tool is acquired, not refused. The order parks on
// o.toolStack and morphs into the tool order; phase 'smelt' with no smelt
// re-enters enterCraftOrRefuse on the next tick (the ensureTool rung), so
// this is safe off-ctx (the orders.js preflight). The tool terminals pop
// the parent back. Depth-bounded: false = too deep, the caller refuses.
const TOOL_DEPTH = 4
const FRAME_FLAGS = ['smeltRuns', 'fuelTried', 'cobbleTried', 'fuelSub', 'needFuel', 'needCobble', 'tableSubs']
function needTool(o, tool) {
  if (!o || typeof o !== 'object' || (o.recipe && o.recipe.executing)) return false // the recipe queue owns its terminals
  const stack = Array.isArray(o.toolStack) ? o.toolStack : []
  if (stack.length >= TOOL_DEPTH || stack.some((p) => p.toolName === tool) || o.toolName === tool) return false
  const frame = { kind: o.kind, name: o.name, names: o.names, want: o.want, toolName: o.toolName || null, toolReturn: o.toolReturn || null }
  for (const k of FRAME_FLAGS) frame[k] = o[k]
  stack.push(frame)
  for (const k of FRAME_FLAGS) o[k] = undefined // the tool's smelt/fuel/cobble runs are its own
  Object.assign(o, { toolStack: stack, kind: 'item', name: tool, names: [tool], want: 1, toolName: tool, toolReturn: null,
    items: [], have: 0, drop: null, craftTarget: null, smelt: null, phase: 'smelt', chestTried: false, chestSeen: null })
  return true
}
// h0lo.72: no reachable crafting table — dig the wood for a fresh one
// (openSubOrder inflates the want by the table's planks). Two tries per order.
function openTableSub(bot, ctx, o, target) {
  if (!o || (o.tableSubs || 0) >= 2) return null
  const line = openSubOrder(bot, ctx, o, { name: `${topPlankWood(packCounts(bot))}_planks`, need: 4 }, target, null)
  if (line) o.tableSubs = (o.tableSubs || 0) + 1
  return line
}
// The tool landed (held): restore the parked order and re-plan it.
function popTool(bot, ctx, o) {
  const p = o && Array.isArray(o.toolStack) && o.toolStack.pop()
  if (!p) return false
  for (const k of FRAME_FLAGS) o[k] = p[k]
  Object.assign(o, { kind: p.kind, name: p.name, names: p.names, want: p.want, toolName: p.toolName, toolReturn: p.toolReturn,
    items: [], have: 0, drop: null, craftTarget: null, smelt: null })
  enterCraftOrRefuse(bot, ctx, o)
  return true
}

// h0lo.75: never refuse — acquire. An item order (or a sub/tool frame of
// one) that would refuse or give short re-targets its ROOT item at the
// generic resolver (acquire.js: chest/craft/recurse/mine/smelt), once per
// order, bounded by ACQ_MS; only then the numbers line. The recipe queue
// owns its own terminals; wool roots keep their hunt.
const ACQ_MS = 30 * 60 * 1000
function acquireRoot(bot, o) {
  const base = (Array.isArray(o.toolStack) && o.toolStack[0]) || o.parent || o
  if (!base || (base.kind || 'block') !== 'item') return null
  const names = Array.isArray(base.names) && base.names.length ? base.names : [base.name]
  const byName = require('../sources').regOf(bot).itemsByName
  const tier = (n) => { const i = ACQ_TIERS.findIndex((t) => n.startsWith(t)); return i < 0 ? 0 : i } // a family takes its cheapest tier
  const pref = [o.subFor, o.craftTarget, base.craftTarget].find((n) => names.includes(n) && byName[n]) // the variant already being made
  const item = pref || names.filter((n) => typeof n === 'string' && byName[n]).sort((a, b) => tier(a) - tier(b))[0]
  if (!item || woolMod.isWoolFamily(base) || base.isTrim) return null // trims keep their structure hint
  return { base, item, names, single: ((require('../sources').DEFAULT_REG.itemsByName[item] || byName[item]).stackSize) === 1 }
}
const ACQ_TIERS = ['wooden_', 'stone_', 'golden_', 'iron_', 'diamond_', 'netherite_']
function startAcquire(bot, ctx, o, quiet = false) {
  // self/internal orders belong to work steps that run their own acquire and fallback
  if (!o || typeof o !== 'object' || o.acqTried || o.self || o.internalTool || o.phase === 'fill' || o.cobbleReturn || (o.recipe && o.recipe.executing)) return false
  if (o.kind === 'wool' || (ctx && ctx.llmOrder)) return false // the sheep hunt was the source; the plan runner replans its own refusals
  const r = acquireRoot(bot, o)
  if (!r) return false
  const { base, item, names, single } = r
  const want = base.want > 0 ? base.want : 1
  const get = single ? 1 : want // one more tool/bed, not the default stack; the order keeps its want and gives all held
  const toolName = base === o ? o.toolName || null : base.toolName || null
  const pb = o.packBase && typeof o.packBase === 'object' ? o.packBase : packCounts(bot)
  o.acqTried = true
  Object.assign(o, { kind: 'item', name: base.name || item, names, want, toolName, toolReturn: null, toolStack: null, parent: null,
    subFor: null, subWant: null, subWord: null, cobbleReturn: null, cobbleFetched: null, block: null, pos: null, search: null,
    searchLegs: null, items: [], have: 0, drop: null, smelt: null, craftTarget: null, packBase: pb, phase: 'acquire',
    acq: { item, n: (pb[item] || 0) + get, until: Date.now() + ACQ_MS } })
  try { ctx.acquire = null; ctx.craftany = null } catch (_) { /* state best-effort */ }
  o.acqLine = `getting ${get} ${item} myself`
  if (!quiet) say(bot, o.acqLine)
  return true
}
setAcquireHook((bot, ctx, line) => startAcquire(bot, ctx, ctx && ctx.bring))
// acquire.js reaches back into bring, so behaviours/index.js injects it (no require cycle).
let acquireSource = null
function setAcquireSource(mod) { acquireSource = mod }

function acquireTick(bot, ctx, o) {
  const a = o.acq
  const r = Date.now() > a.until ? 'failed:time' : (acquireSource ? acquireSource.acquire(bot, ctx, a.item, a.n) : 'failed:no-resolver')
  if (ctx.bring !== o) return // shortcut: a mob source replaces ctx.bring with its hunt; the order ends there
  if (r === 'running') return
  ctx.acquire = null
  const got = countDrop(bot, a.item) - ((o.packBase && o.packBase[a.item]) || 0)
  const short = `${Math.max(0, got)}/${o.want} ${a.item}, still short: ${require('../step').failReason(r) || r}` // the one bounded terminal line
  giveOrRefuse(bot, ctx, o, short)
}

// Chat-time entry (chat.js/orders.js): a name the dig/craft rungs do not
// serve opens straight onto the resolver. Returns the order (not
// installed) or null when the name is no item at all.
function openAcquireOrder(bot, ctx, { name, names, want, by, self }) {
  const o = { kind: 'item', name, names: Array.isArray(names) && names.length ? names : [name], want: want > 0 ? want : 1, by, items: [], drop: null, have: 0, announced: true,
    packBase: packCounts(bot), ...(self ? { self: true } : {}) }
  return startAcquire(bot, ctx, o, true) ? o : null
}

// Pack plan after a craft or a direct smelt: full or partial give, else
// the honest line.
function giveOrRefuse(bot, ctx, o, failLine) {
  const plan = planItemGive(bot, { names: o.names || [] }, o.want, o.packBase)
  // Tool terminal (idkcraft-0jvh): a made tool is equipped, never tossed —
  // 'make me a stone hoe' ends in hand, not in the return walk. Gated on
  // o.toolName: every other order reads the path below unchanged.
  if (o.toolName) {
    if (plan.have > 0) {
      if (o.toolReturn) {
        const target = o.toolReturn
        o.toolReturn = null
        o.toolUpgrade = true
        ensureTool(bot, ctx, o, target)
        return
      }
      if (o.cobbleReturn) { resumeCobble(bot, ctx, o); return }
      const got = plan.items.length > 0 ? plan.items[0].name : o.toolName
      equipTool(bot, got)
      if (popTool(bot, ctx, o)) return
      say(bot, `equipped ${got}`)
      done(bot, ctx)
    } else {
      refuse(bot, ctx, failLine)
    }
    return
  }
  o.items = plan.items
  o.have = plan.have
  o.drop = plan.items.length > 0 ? plan.items[0].name : null
  if (plan.have >= o.want) {
    o.phase = 'return'
    o.saidWaiting = false
  } else if (plan.have > 0) {
    const root = acquireRoot(bot, o)
    if (!(root && root.single) && startAcquire(bot, ctx, o)) return // h0lo.75: keep going for the rest; one tool/bed in hand is enough
    say(bot, `only ${plan.items.map((i) => `${i.count} ${i.name}`).join(', ')}, coming`)
    o.phase = 'return'
    o.saidWaiting = false
  } else {
    refuse(bot, ctx, failLine)
  }
}

function craftProblem(bot, ctx, o, res) {
  refuse(bot, ctx, (res && res.line) || `can't make ${o.name}: crafting failed`)
}

function craftTick(bot, ctx, o) {
  const res = craftany()(bot, ctx, orderCraftNames(o.names || []), o.craftCount || 1)
  if (res === 'running') return
  if (res && res.done) {
    // Recipe execution (idkcraft-6ci5.2): the crafted step stays packed —
    // advance the queue instead of giving (tossing ends the order).
    if (o && o.recipe && o.recipe.executing && !o.recipe.done) { recipeNext(bot, ctx, o); return }
    giveOrRefuse(bot, ctx, o, `could not craft ${res.target || o.name}`)
    return
  }
  craftProblem(bot, ctx, o, res)
}

// Shared by direct wool orders, beds, banners and a broken pair mid-order.
// Keep the original wool order alive while walking to storage.
function prepareShears(bot, ctx, o) {
  const draw = (name, n) => acquireSource?.fromChest?.(bot, ctx, [name], n, { stockedOnly: true, radius: 96 }) === 'running'
  if (draw('shears', 1) || draw('iron_ingot', 2)) return
  toWoolHunt(bot, o, ctx, true)
  if (o.kind !== 'wool' || o.phase !== 'find') return
  const have = countDrop(bot, 'iron_ingot')
  if (have < 2) {
    const gap = craftany().missingLine('shears', [{ name: 'iron_ingot', need: 2, have }])
    refuse(bot, ctx, gap)
  } else craftProblem(bot, ctx, { name: 'shears' })
}

// Shears rung (idkcraft-h1nl): craft one pair through the shared craft tick.
function shearsTick(bot, ctx, o) {
  if (!o.shearsSaid) {
    o.shearsSaid = true
    say(bot, 'making shears first')
  }
  let res = null
  try {
    res = deps.craftItem(bot, ctx, ['shears'], 1)
  } catch (_) {
    res = { done: false, line: 'craft threw' }
  }
  if (res === 'running') return
  if (process.env.BOT_BODY === 'baritone' && !woolMod.hasShears(bot)) {
    if (!o.shearsRetried && countDrop(bot, 'iron_ingot') < 2) {
      o.shearsRetried = true
      prepareShears(bot, ctx, o)
    } else craftProblem(bot, ctx, { name: 'shears' }, res)
    return
  }
  o.phase = 'find'
  o.announced = false
}

// Phase 'smelt' (ipn.20), castlefetch smeltTick's shape: a settled result
// for our job is read back first (the window cycle settles async), else
// the job is set before EVERY driveFurnace call (the furnace consumes it
// each tick). o.have tracks the output so the goal watchdog's bring metric
// sees each piece land. Fuel and cobble each get one rung per order, then
// the honest line — no loop.
function smeltTick(bot, ctx, o) {
  const s = o.smelt
  if (!s) { enterCraftOrRefuse(bot, ctx, o); return }
  if (o.needFuel || o.needCobble) { materialTick(bot, ctx, o, s); return }
  o.drop = s.output
  o.have = countDrop(bot, s.output)
  let out = null
  const fr = ctx.furnace
  if (s.started && fr && fr.settled && fr.result && fr.job && fr.job.input === s.input && fr.job.output === s.output) {
    out = fr.result
    fr.result = null
  } else if (o.fieldFur && !o.fieldFurDone && !o.fieldFur.adopted) {
    // aq17 r1.1: while the field fallback is mid-flight it owns the tick —
    // the home-furnace drive would otherwise re-issue the far walk every
    // tick and steal the goal crafting or placing needs.
    fieldFurnaceTick(bot, ctx, o, s)
    return
  } else {
    if (!s.started && fr && fr.settled) fr.result = null // a stale outcome never ends the new run
    s.started = true
    ctx.furnaceJob = { input: s.input, output: s.output }
    try { out = deps.driveFurnace(bot, ctx) } catch (_) { out = 'failed:leg-threw' }
    if (ctx.furnace) ctx.furnace.bring = true // ours: the order's end consumes its outcome
  }
  if (!out) return // running; the furnace walks itself
  ctx.furnaceJob = null
  s.started = false
  if (out === 'done') {
    o.smelt = null
    o.smeltRuns = (o.smeltRuns || 0) + 1
    enterCraftOrRefuse(bot, ctx, o)
    return
  }
  if (out === 'failed:no-fuel' && !o.fuelTried) { o.fuelTried = true; o.needFuel = true; return }
  if (out === 'failed:no-cobble' && !o.cobbleTried) { o.cobbleTried = true; o.needCobble = true; return }
  if (out === 'failed:no-cobble') {
    refuse(bot, ctx, `need a furnace: 8 cobblestone (have ${countDrop(bot, 'cobblestone')})`)
    return
  }
  if (out === 'failed:no-table') { refuse(bot, ctx, 'need a crafting table'); return }
  // idkcraft-aq17: the home furnace stands but its walk stalled (a field
  // smelt far from home) — craft a furnace (8 cobble) and place it nearby
  // instead of refusing. One attempt: the fallback's own failure, or a
  // second unreachable, refuses the honest line below.
  if (out === 'failed:furnace-unreachable' && !o.fieldFurDone) { fieldFurnaceTick(bot, ctx, o, s); return }
  refuse(bot, ctx, `could not smelt ${s.input}: ${String(out).replace(/^failed:/, '')}`)
}

// The fuel / cobble rungs (one each per order). Fuel: pack logs become
// planks (2x2, no table; furnace.js burns planks after coal), else a logs
// sub sized for the load. Cobble (g0z.39 shape, owner: the bot gets its
// own materials): a wooden pickaxe from the pack if none, then a stone
// sub for the furnace's 8. A sub resumes through enterCraftOrRefuse, which
// re-enters phase 'smelt'.
// ponytail: charcoal's fuel planks burn the same logs it smelts — the
// shortfall gives partial (direct orders never lap).
function materialTick(bot, ctx, o, s) {
  const furnaceMod = require('./furnace')
  const pack = packCounts(bot)
  if (o.needFuel) {
    const log = topLog(pack)
    if (log) {
      const planks = Math.min(4 * pack[log], Math.ceil(s.n / furnaceMod.ORE_PER_PLANK))
      let r = null
      try { r = deps.craftItem(bot, ctx, [`${log.slice(0, -'_log'.length)}_planks`], planks) } catch (_) { r = { done: false } }
      if (r === 'running') return
      o.needFuel = false
      if (!(r && r.done)) refuse(bot, ctx, `could not smelt ${s.input}: no fuel`)
      return
    }
    if (o.fuelSub) { refuse(bot, ctx, `could not smelt ${s.input}: no fuel`); return }
    o.fuelSub = true
    const want = Math.ceil(Math.ceil(s.n / furnaceMod.ORE_PER_PLANK) / 4)
    o.smelt = null
    toBlockSub(bot, o, 'logs', null, want, s.target, want, 'logs')
    say(bot, subLine(o, `${want} logs for fuel`, 'logs'))
    return
  }
  const cobble = pack.cobblestone || 0
  if (cobble >= 8) { o.needCobble = false; return }
  const pick = Object.keys(pack).some((n) => n.endsWith('_pickaxe'))
  if (!pick) {
    let r = null
    try { r = deps.craftItem(bot, ctx, ['wooden_pickaxe'], 1) } catch (_) { r = { done: false } }
    if (r === 'running' || (r && r.done)) return // done: next tick sees the pick
    // h0lo.72: no mats for the pick — get them (planks/sticks subs), then re-plan the smelt.
    if (needTool(o, 'wooden_pickaxe')) { say(bot, `getting a wooden_pickaxe for the furnace cobblestone first`); return }
    refuse(bot, ctx, `need a furnace: 8 cobblestone (have ${cobble})`)
    return
  }
  // ponytail: a pick that breaks mid-dig stalls the sub (stone drops
  // nothing bare-handed); the goal watchdog parks a flat bring.
  o.needCobble = false
  o.smelt = null
  toBlockSub(bot, o, 'stone', 'cobblestone', 8, s.target, 8, 'cobblestone')
  say(bot, subLine(o, '8 cobblestone for a furnace', 'stone'))
}

// Field furnace fallback (idkcraft-aq17): the home furnace stands but the
// walk stalled, so the smelt happens here, not home. One attempt per order:
// a carried furnace places at once (r1.4); else 8 cobble (a stone sub when
// short, the no-cobble shape) funds a crafted furnace, which is placed
// beside the body and adopted as the station for this run only —
// releaseSmelt (bringbase) restores the home claim when the order ends, so
// the station never moves. While mid-flight the fallback owns every tick
// (r1.1: no home-furnace drive steals the goal); the furnace craft runs
// under a local-table flag (r1.2: craftany must not walk to the far home
// table — pack table placed nearby or one made, restored after), and the
// adoption rechecks order ownership (r1.3: a mid-place stop never claims).
// Any step that cannot run (no pick, no craft, no spot, no place) marks
// the fallback done and refuses the honest unreachable line; so does a
// second unreachable after an adoption (the placed furnace should have
// been in reach).
// Support a field furnace can stand on (aq17 r2.2): anything that is not
// air and not a fluid. A fluid support rejects the placement, so the scan
// must not offer it — and a spot that failed for any other reason loses
// to the next candidate instead of being retried to the give-up.
const BAD_SUPPORT = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bubble_column'])
function solidSupport(name) {
  return typeof name === 'string' && !BAD_SUPPORT.has(name)
}

// Restore a craftanyLocal flag the field fallback set (r1.2): the
// furnace craft must not outlive the fallback — later craftany runs plan
// against the standing home table again.
function restoreLocalTable(ctx, o) {
  const f = o && o.fieldFur
  try {
    if (f && f.owned) {
      f.owned = false
      const m = ctx && ctx.fieldFurAdopt
      if (m && m.localSet) {
        m.localSet = false
        if (ctx) ctx.craftanyLocal = !!(m.localPrev)
      }
    }
  } catch (_) { /* restore best-effort */ }
}

function fieldFurnaceTick(bot, ctx, o, s) {
  const fail = () => {
    o.fieldFurDone = true
    restoreLocalTable(ctx, o)
    refuse(bot, ctx, `could not smelt ${s.input}: furnace-unreachable`)
  }
  const f = o.fieldFur || (o.fieldFur = { phase: 'cobble', tries: 0 })
  if (!f.owned) {
    f.owned = true
    try { clearGoal(bot, ctx) } catch (_) { /* the stale far-furnace walk drops: the fallback owns the body now */ }
    // aq17 r1.2: craftany prefers the standing home table even when it is
    // a field away and walks to it. Force the local path (pack table placed
    // nearby, or one made from the pack) while the fallback crafts.
    try {
      const m = ctx.fieldFurAdopt || (ctx.fieldFurAdopt = {})
      if (!m.localSet) { m.localSet = true; m.localPrev = ctx.craftanyLocal === true; ctx.craftanyLocal = true }
    } catch (_) { /* flag best-effort */ }
  }
  if (f.flight) return
  if (f.adopted) { fail(); return } // placed but still unreachable: no second furnace
  if (!f.said) { f.said = true; say(bot, 'the furnace is out of reach, placing one here') }
  const pack = packCounts(bot)
  // aq17 r1.4: a carried furnace needs no materials and no craft — place
  // it, unless a furnace craft is still verifying (r2.1: the exposed item
  // may be mid-verification, not placeable yet).
  if (pack.furnace > 0 && !f.craftPending && !ctx.gearInFlight) f.phase = 'place'
  if (f.phase === 'cobble') {
    if ((pack.cobblestone || 0) < 8) {
      const pick = Object.keys(pack).some((n) => n.endsWith('_pickaxe'))
      if (!pick) {
        let r = null
        try { r = deps.craftItem(bot, ctx, ['wooden_pickaxe'], 1) } catch (_) { r = { done: false } }
        if (r === 'running' || (r && r.done)) return // done: next tick sees the pick
        fail()
        return
      }
      o.smelt = null
      toBlockSub(bot, o, 'stone', 'cobblestone', 8, s.target, 8, 'cobblestone')
      say(bot, subLine(o, '8 cobblestone for a furnace', 'stone'))
      return
    }
    f.phase = 'craft'
  }
  if (f.phase === 'craft') {
    // aq17 r2.1: a furnace showing in the pack while its craft is still
    // verifying (our pending craft, or gear's flight) is not placeable
    // yet — an early place races the craft's verification (phantom craft,
    // stale run state) or places a ghost the revert then strands. Keep
    // driving the craft to its settle; only a settled craft (or a furnace
    // that was never crafted this order) moves to place.
    if (!(pack.furnace > 0) || f.craftPending || ctx.gearInFlight) {
      let r = null
      try { r = deps.craftItem(bot, ctx, ['furnace'], 1) } catch (_) { r = { done: false } }
      if (r === 'running') { f.craftPending = true; return }
      f.craftPending = false
      if (!(packCounts(bot).furnace > 0)) { fail(); return }
    }
    f.phase = 'place'
  }
  if (!ctx.home) { fail(); return }
  if (typeof bot.placeBlock !== 'function' || !bot.blockAt) { fail(); return }
  let item = null
  try { item = (bot.inventory.items() || []).find((i) => i && i.name === 'furnace') || null } catch (_) { item = null }
  if (!item) { fail(); return } // crafted but gone: no second attempt
  const bp = bot.entity && bot.entity.position
  if (!bp || typeof bp.x !== 'number') return
  const bx = Math.floor(bp.x)
  const by = Math.floor(bp.y)
  const bz = Math.floor(bp.z)
  let ref = null
  let at = null
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    let below = null
    let cell = null
    try {
      below = bot.blockAt(new Vec3(bx + dx, by - 1, bz + dz))
      cell = bot.blockAt(new Vec3(bx + dx, by, bz + dz))
    } catch (_) { below = null; cell = null }
    if (!below || !below.position || !below.name || !solidSupport(below.name)) continue
    if (cell && cell.name && cell.name !== 'air') continue
    const key = `${Math.floor(below.position.x)},${Math.floor(below.position.y) + 1},${Math.floor(below.position.z)}`
    if (f.badSpots && f.badSpots.has(key)) continue // r2.2: a rejected candidate loses, the next wins
    ref = below
    at = { x: below.position.x, y: below.position.y + 1, z: below.position.z }
    break
  }
  if (!ref) { fail(); return }
  f.flight = true
  void (async () => {
    try {
      if (ctx.bring !== o) return // the order moved on mid-place: leave the furnace standing
      if (typeof bot.equip === 'function') {
        try { await bot.equip(item, 'hand') } catch (_) { /* held already: placement decides */ }
      }
      await bot.placeBlock(ref, new Vec3(0, 1, 0))
      let stood = null
      try { stood = bot.blockAt(new Vec3(at.x, at.y, at.z)) } catch (_) { stood = null }
      if (!stood || stood.name !== 'furnace') throw new Error('furnace-place')
      // aq17 r1.3: a stop (or new order) may have landed mid-place, after
      // the flight-start guard ran — recheck ownership immediately before
      // adopting, never claim into a dead order.
      if (ctx.bring !== o) return
      try {
        const m = ctx.fieldFurAdopt || (ctx.fieldFurAdopt = {})
        m.adopted = true
        m.saved = ctx.home.furnace
      } catch (_) { /* adopt best-effort */ }
      try { ctx.home.furnace = new Vec3(at.x, at.y, at.z) } catch (_) { /* adopt best-effort */ }
      f.adopted = true
      restoreLocalTable(ctx, o) // the furnace craft is done: plan against the home table again
      s.started = false // retry the run through the field furnace next tick
      try { console.log(`bring field furnace placed at ${at.x},${at.y},${at.z} (aq17)`) } catch (_) { /* logging never breaks a smelt */ }
    } catch (err) {
      if (ctx.bring !== o) return // ended mid-place: no honest line for a dead order
      // aq17 r2.2: this candidate failed — skip it on the retry so the next
      // spot wins instead of re-placing onto the same rejection.
      try {
        if (at && typeof at.x === 'number') {
          if (!f.badSpots) f.badSpots = new Set()
          f.badSpots.add(`${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)}`)
        }
      } catch (_) { /* skip best-effort */ }
      f.tries = (f.tries || 0) + 1
      if (f.tries >= 3) fail()
    } finally {
      f.flight = false
    }
  })()
}

// Chest mats for the craft rung (did.4 colour rule): the product withdraw
// only fetches finished items, but the chest may hold the mats — wool
// (which also picks the bed colour) and other 1:1 units. One window per gap
// name with its exact shortfall; logs stay for the dig leg (the plank gap
// names exact wood, the sub digs the same wood). A bare bed family draws
// wool of any colour first (up to one bed's worth past the pack): the bed
// gap then argmaxes over the topped-up pack, which is the chest+pack
// max-count rule. Exact orders keep their colour and draw it exactly.
async function withdrawCraftMats(bot, ctx, o, at = null) {
  // `at` pins the chest (the all-chests lookup walks to it first);
  // null is the adopted home chest, as before.
  let plan = null
  try {
    plan = craftany().planCraft(bot, ctx, o.internalTool ? [o.toolName] : orderCraftNames(o.names || []), 1)
  } catch (_) { plan = null }
  // Smelt gap (ipn.20, gear runWithdraw order): the output first, then its
  // raw for the rest. A direct order's own output was the product withdraw.
  // Charcoal's logs stay for the dig leg, like the ladder's.
  const sg = smeltGapOf(bot, o, plan)
  if (sg) {
    let short = sg.need - sg.have
    const draws = smeltDirect(o) ? [SMELT[sg.out].raw] : [sg.out, SMELT[sg.out].raw]
    for (const name of draws) {
      if (!name || short <= 0) continue
      try {
        const res = await stockpileMod.withdrawAnyFromChest(bot, ctx, [name], short, at)
        if (res && res.got > 0) short -= res.got
      } catch (_) { /* next draw */ }
    }
  }
  if (!plan || plan.fail !== 'missing' || !Array.isArray(plan.missing)) return
  const pack = packCounts(bot)
  if (bedMod.isBedFamily(o)) {
    // Beds draw from the fresh recipe directly: the planner's winning
    // refusal may be a dyeing recipe (bed + dye), which names neither the
    // wool nor the planks the chest should release. Both draws argmax over
    // pack plus chest (core-2/body-2): slot order would split colours and
    // hunt sheep the chest could have funded.
    let chest = {}
    try {
      chest = await stockpileMod.chestCounts(bot, ctx, undefined, at) || {}
    } catch (_) { chest = {} }
    const single = (o.names || []).length === 1 ? bedMod.bedColor(o.names[0]) : null
    if (single) {
      const wname = `${single}_wool`
      const short = Math.max(0, bedMod.BED_WOOL - (pack[wname] || 0))
      if (short > 0) {
        try {
          const res = await stockpileMod.withdrawAnyFromChest(bot, ctx, [wname], short, at)
          if (res && res.got > 0) pack[wname] = (pack[wname] || 0) + res.got
        } catch (_) { /* planks draw below still runs */ }
      }
    } else {
      let color = bedMod.BED_COLORS[0]
      let best = -1
      for (const c of bedMod.BED_COLORS) {
        const n = (pack[`${c}_wool`] || 0) + (chest[`${c}_wool`] || 0)
        if (n > best) {
          best = n
          color = c
        }
      }
      const wname = `${color}_wool`
      const short = Math.max(0, bedMod.BED_WOOL - (pack[wname] || 0))
      if (short > 0) {
        try {
          const res = await stockpileMod.withdrawAnyFromChest(bot, ctx, [wname], short, at)
          if (res && res.got > 0) pack[wname] = (pack[wname] || 0) + res.got
        } catch (_) { /* planks draw below still runs */ }
      }
    }
    const woods = new Set()
    for (const src of [pack, chest]) {
      for (const name of Object.keys(src)) {
        if (typeof name !== 'string') continue
        if (name.endsWith('_planks')) woods.add(name.slice(0, -'_planks'.length))
        else if (name.endsWith('_log')) woods.add(name.slice(0, -'_log'.length))
      }
    }
    let wood = 'oak'
    let woodBest = -1
    for (const w of woods) {
      const avail = (pack[`${w}_planks`] || 0) + 4 * (pack[`${w}_log`] || 0) +
        (chest[`${w}_planks`] || 0) + 4 * (chest[`${w}_log`] || 0)
      if (avail > woodBest) {
        woodBest = avail
        wood = w
      }
    }
    const pname = `${wood}_planks`
    const lname = `${wood}_log`
    // The made table eats 4 planks-worth first (revmux 02 core-3/body-2):
    // without one reachable the draw funds the table too, or the plan
    // refuses 'need a crafting table' while the stock sits in the chest.
    const infl = tableReachable(bot, ctx) ? 0 : 4
    const have = (pack[pname] || 0) + 4 * (pack[lname] || 0)
    const pshort = Math.max(0, bedMod.BED_PLANKS + infl - have)
    if (pshort > 0) {
      try {
        const res = await stockpileMod.withdrawAnyFromChest(bot, ctx, [pname], pshort, at)
        if (res && res.got > 0) pack[pname] = (pack[pname] || 0) + res.got
      } catch (_) { /* log draw below still runs */ }
    }
    // Logs cover the remaining planks-worth (body-5): without this a chest
    // holding only logs sends the bot chopping while the stock sits inside.
    const have2 = (pack[pname] || 0) + 4 * (pack[lname] || 0)
    const lshort = Math.max(0, bedMod.BED_PLANKS + infl - have2)
    if (lshort > 0) {
      try {
        const res = await stockpileMod.withdrawAnyFromChest(bot, ctx, [lname], Math.ceil(lshort / 4), at)
        if (res && res.got > 0) pack[lname] = (pack[lname] || 0) + res.got
      } catch (_) { /* hunt/craft legs run on the pack as-is */ }
    }
    return
  }
  for (const e of plan.missing) {
    if (!e || typeof e.name !== 'string') continue
    // Tool orders draw their cobble chest-first too (0jvh): gated on
    // o.toolName, every other order's draw set is unchanged.
    const ladder = e.name.endsWith('_wool') || e.name.endsWith('_planks') || e.name === 'stick' ||
      (o.toolName && e.name === 'cobblestone')
    if (!ladder) continue
    const short = Math.max(0, (e.need || 0) - (pack[e.name] || 0))
    if (short <= 0) continue
    try {
      const res = await stockpileMod.withdrawAnyFromChest(bot, ctx, [e.name], short, at)
      if (res && res.got > 0) pack[e.name] = (pack[e.name] || 0) + res.got
    } catch (_) { /* next gap */ }
  }
}

// Item chest fetch (did.1): one window across the family names until the want
// is met, then return with what the pack holds — or refuse honestly when the
// chest adds nothing. No world fallback: item orders only open for names with
// no diggable world form. The keep-list deducts from the opening pack counts,
// so fetched stock gives instead of stranding on the keep rule.
// `at` pins the chest (the all-chests lookup walks to it first); null is
// the adopted home chest, as before.
async function fetchItem(bot, ctx, o, at = null) {
  try {
    const need = Math.max(o.want - o.have, 0)
    const res = need > 0 ? await stockpileMod.withdrawAnyFromChest(bot, ctx, o.names || [], need, at) : null
    if (!ctx || ctx.bring !== o) return // stop or a new order landed mid-fetch: touch nothing
    if (res && res.why === 'pack-full' && await bankForBring(bot, ctx, o, at)) {
      if (!ctx || ctx.bring !== o) return // stop or replacement during the deposit
      const left = Math.max(o.want - planItemGive(bot, { names: o.names || [] }, o.want, o.packBase).have, 0)
      if (left > 0) await stockpileMod.withdrawAnyFromChest(bot, ctx, o.names || [], left, at)
      if (!ctx || ctx.bring !== o) return
    }
    markChestSeen(o, at || (ctx.home && ctx.home.chest))
    ctx.chestFull = false // a fetch may have made room: re-arm the step
    const plan = planItemGive(bot, { names: o.names || [] }, o.want, o.packBase) // inventory count is the truth
    o.items = plan.items
    o.have = plan.have
    o.drop = plan.items.length > 0 ? plan.items[0].name : null
    // Internal prerequisites collect materials from EACH chest, before
    // the existing all-chest walk advances to the next one.
    if (o.internalTool && !fetchSatisfied(plan, o)) {
      await withdrawCraftMats(bot, ctx, o, at)
      if (!ctx || ctx.bring !== o) return
    }
    // All-chests chain (0jvh follow-up): a short fetch walks to the next
    // remembered chest instead of branching — the terminal legs below run
    // only once every chest is tried. A satisfied order never chains: a
    // fetched tool equips and a full pack returns, as before.
    if (!fetchSatisfied(plan, o)) {
      if (o.isTrim && !o.chestScanned) scanTrimChests(bot, ctx, o)
      if (stockpileMod.nearbyChests(bot, ctx, o.chestSeen).length > 0) {
        o.chestInFlight = false
        o.phase = 'chestfetch'
        return
      }
    }
    o.chestTried = true
    // Tool orders never take the return path (0jvh, the chestFetch gate's
    // mirror): a fetched tool is equipped via enterCraftOrRefuse/ensureTool,
    // never tossed. Gated: all other items read on unchanged.
    if (plan.have >= o.want && !o.toolName) {
      o.chestInFlight = false
      o.phase = 'return'
      o.saidWaiting = false
    } else if (woolMod.isWoolFamily(o)) {
      o.chestInFlight = false
      toWoolHunt(bot, o, ctx) // short or empty chest: the mob rung hunts the rest
    } else if (plan.have > 0 && !o.toolName && openCobbleMineLine(bot, ctx, o, plan.items)) {
      o.chestInFlight = false // h0lo.38: a short cobble chest mines the rest
    } else if (plan.have > 0 && !o.toolName) {
      o.chestInFlight = false
      say(bot, `only ${plan.items.map((i) => `${i.count} ${i.name}`).join(', ')}, coming`)
      o.phase = 'return'
      o.saidWaiting = false
    } else {
      // chestInFlight stays up across the mat draws (body-1): clearing it
      // here would let the next tick open a second concurrent fetch on the
      // same order. Wool families never run the draws (body-6): a dyeing
      // plan could pull a colour the hunt does not count.
      await withdrawCraftMats(bot, ctx, o, at)
      if (!ctx || ctx.bring !== o) return
      o.chestInFlight = false
      enterCraftOrRefuse(bot, ctx, o)
    }
  } catch (_) {
    o.chestInFlight = false
    o.chestTried = true
    if (!ctx || ctx.bring !== o) return
    refuseItemOrHunt(bot, ctx, o)
  }
}

// Pack-full withdraw on V2 (1b1a.2.2): bank the incidental surplus (the
// stockpile deposit plan, keeps and kit intact) into the source chest when it
// is the adopted home chest (peer/remembered chests are withdraw-only), never
// the order's own names or its craft inputs. True only when a pack slot is
// verified free, so the caller retries once; else today's partial/refuse.
async function bankForBring(bot, ctx, o, at) {
  if (process.env.BOT_BODY !== 'baritone') return false
  const home = ctx.home && ctx.home.chest
  if (!home || (at && stockpileMod.chestKeyOf(at) !== stockpileMod.chestKeyOf(home))) return false
  const keep = new Set([...(o.names || []), o.toolName].filter(Boolean))
  const craftInput = (n) => (o.toolName || o.internalTool) &&
    (n.endsWith('_planks') || n.endsWith('_log') || n.endsWith('_wool') || n === 'stick' || n === 'cobblestone')
  let plan = []
  try {
    plan = stockpileMod.depositPlan(bot, ctx, true).filter((i) => i && !keep.has(i.name) && !craftInput(i.name) && i.count > 0)
  } catch (_) { plan = [] }
  if (!plan.length) return false
  let put = 0
  try {
    await stockpileMod.withChest(bot, ctx, async (window) => {
      for (const i of plan) {
        if (ctx.bring !== o) break // stop or replacement mid-deposit
        const type = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[i.name] && bot.registry.itemsByName[i.name].id
        if (!Number.isInteger(type)) continue
        try {
          await window.deposit(type, null, i.count)
          put += i.count
        } catch (_) {
          // A refused partial deposit can leave the rest on the cursor: put it back, never drop it.
          await fieldStorage().restoreStorageCursor(bot, window, -1)
          if (window.selectedItem) break
        }
      }
    }, at)
  } catch (_) { /* unopenable: nothing banked */ }
  const free = require('./packroom').capacitySlots(bot)
  try { console.log(`bring capacity bank put=${put} free=${free} items=${plan.map((i) => i.name).join(',')}`) } catch (_) { /* logging only */ }
  return put > 0 && free !== 0
}
const fieldStorage = () => require('./field-storage')

// Satisfied without another chest: a full pack (non-tools), or a tool in
// hand — a fetched tool equips via the rung below, never chains on.
function fetchSatisfied(plan, o) {
  if (!plan || typeof plan.have !== 'number') return false
  if (o && o.toolName) return plan.have > 0
  return plan.have >= o.want
}

// Stamp a fetched chest tried (o.chestSeen): the stockpile helper, so the
// all-chests chain never re-opens it.
const markChestSeen = stockpileMod.markChestSeen

// Item toss cap (did.1): the order's list, limited by the live inventory (it
// may have shifted since the order opened). Zero-count entries drop out.
function capByLive(items, live) {
  const counts = new Map()
  for (const i of live || []) {
    if (!i || typeof i.name !== 'string') continue
    counts.set(i.name, (counts.get(i.name) || 0) + (i.count || 0))
  }
  const out = []
  for (const e of items) {
    if (!e || typeof e.name !== 'string') continue
    const n = Math.min(counts.get(e.name) || 0, e.count || 0)
    if (n > 0) {
      out.push({ name: e.name, count: n })
      counts.set(e.name, counts.get(e.name) - n)
    }
  }
  return out
}

// Share toss (idkcraft-ah9): one stack per item in plan order, counted
// against the live inventory (it may have shifted since the order). Reports
// what actually left; an empty toss refuses like the single-drop path.
// Item orders (did.1) toss their own list, capped the same way. A single
// piece reads singular ('here is 1 white_bed', did.4).
// Existing bodies face the recipient before tossing. An updated bridge also
// sends the live aim on the same tick as its throw.
async function faceRecipient(bot, o) {
  try {
    const v2 = process.env.BOT_BODY === 'baritone'
    const p = require('../worker').players(bot)[o && o.by]
    const e = p && p.entity
    if (e && e.position && typeof bot.lookAt === 'function') {
      // Match the bridge's feet aim from the vanilla drop point, 0.3 below the eyes.
      const height = v2 ? 0.3 : (e.height || 1.8) * 0.9
      await bot.lookAt(e.position.offset(0, height, 0), true)
    } else if (v2) return
    // Give the normal movement update time to send the new rotation before the toss.
    if (typeof bot.waitForTicks === 'function') await bot.waitForTicks(v2 ? 2 : 1)
  } catch (_) { /* aim best-effort */ }
}

function tossToRecipient(bot, ctx, o, id, count, allow, deliveryItem) {
  if (process.env.BOT_BODY !== 'baritone') return bot.toss(id, null, count)
  return bot.toss(id, null, count, () => {
    if (ctx.bring !== o) return null
    const recipient = require('../worker').players(bot)[o.by]?.entity
    if (!Number.isInteger(recipient?.id)) throw new Error('toss recipient unavailable')
    if (allow && !allow(recipient)) return null
    return recipient.id
  }, deliveryItem)
}

// A failed RPC may already have thrown the items. Never retry that order.
async function deliver(bot, ctx, o, items, requested) {
  let received = 0
  let tossed = 0
  let unknown = false
  const until = Date.now() + 7000
  for (const item of items) {
    if (ctx.bring !== o) return
    const name = item.name
    const count = Math.min(item.count, requested - tossed)
    if (count <= 0) break
    if (Date.now() >= until) { unknown = true; break }
    let timer
    try {
      const id = bot.registry.itemsByName[name].id
      const sent = tossToRecipient(bot, ctx, o, id, count, () => Date.now() < until, name)
      const n = await Promise.race([
        sent.then(batch => batch?.receipt),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, until - Date.now())) })
      ])
      if (!Number.isInteger(n) || n < 0 || n > count) { unknown = true; break }
      tossed += count
      received += n
      if (n !== count) break
    } catch (_) { unknown = true; break } finally { clearTimeout(timer) }
  }
  if (ctx.bring !== o) return
  const outcome = !unknown && received === requested ? 'done' : 'unverified'
  say(bot, 'confirmed pickup ' + received + '/' + requested + ' by ' + o.by + (unknown ? ' (remaining unverified)' : ''))
  done(bot, ctx, { outcome, received, tossed, by: o.by, requested })
}

function shareToss(bot, ctx, o, retreat) {
  if (o.tossInFlight || o.shareRetreat || (process.env.BOT_BODY === 'baritone' && o.kind === 'share' && !retreat)) return
  let live = []
  try {
    live = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
  } catch (_) { live = [] }
  const isItem = o && o.kind === 'item' && Array.isArray(o.items)
  const items = isItem ? capByLive(o.items, live) : sharePlan(live)
  if (items.length === 0) {
    refuse(bot, ctx, isItem ? `could not toss ${(o.items[0] && o.items[0].name) || o.name || 'items'}` : 'nothing to share')
    return
  }
  o.tossInFlight = true
  void (async () => {
    const got = []
    let tossed = 0
    let batchUntil = Infinity
    let sent = false
    const v2 = process.env.BOT_BODY === 'baritone'
    try {
      await faceRecipient(bot, o)
      if (isItem && require('../bridge/receipt').enabled()) {
        return await deliver(bot, ctx, o, items, o.want || o.items.reduce((n, it) => n + it.count, 0))
      }
      for (const item of items) {
        if ((v2 && ctx.bring !== o) || Date.now() >= batchUntil) break
        let id = null
        try {
          const entry = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[item.name]
          id = entry && entry.id
        } catch (_) { id = null }
        if (typeof id !== 'number' || typeof bot.toss !== 'function') continue
        let have = 0
        try { have = countItems(bot, (n) => n === item.name) } catch (_) { have = 0 }
        const n = Math.min(have, item.count)
        if (n <= 0) continue
        let attempted = false
        let sentItem = false
        try {
          const toss = tossToRecipient(bot, ctx, o, id, n, retreat && (recipient => {
            if (Date.now() >= batchUntil || !shareRetreat.canToss(bot, ctx, o, retreat, recipient)) return false
            // Native throws acquire a pickup delay, so bound the batch
            // from the first slot dispatch and leave time to step clear.
            if (!sent) batchUntil = Date.now() + 750
            sentItem = sent = true
            return true
          }))
          // A slow bridge reply must not hold us on the drop past the batch window.
          await (retreat ? new Promise((resolve, reject) => {
            const iv = setInterval(() => { if (Date.now() >= batchUntil) { clearInterval(iv); resolve() } }, 50)
            Promise.resolve(toss).then(v => { clearInterval(iv); resolve(v) }, e => { clearInterval(iv); reject(e) })
          }) : toss)
          attempted = !retreat || sentItem
        } catch (_) { /* an earlier stack may have been tossed before this refusal */ }
        if (v2 && ctx.bring !== o) break
        const decrease = v2 ? Math.min(n, Math.max(0, have - countItems(bot, (name) => name === item.name))) : 0
        tossed += decrease
        if (attempted || sentItem || decrease > 0) {
          const count = retreat ? decrease || n : attempted ? n : decrease
          got.push(`${count} ${item.name}`)
        }
      }
    } finally {
      o.tossInFlight = false
    }
    if (v2 && ctx.bring !== o) return
    if (got.length === 0) {
      // A refused retreat toss never moved us; a goal now belongs to a reflex (flee).
      refuse(bot, ctx, `could not toss ${(items[0] && items[0].name) || 'items'}`, !retreat)
      return
    }
    const one = got.length === 1 && /^1 \S/.test(got[0])
    say(bot, `${v2 ? 'attempted to toss' : isItem ? (one ? 'here is' : 'here are') : 'shared:'} ${got.join(', ')}`)
    if (retreat) {
      shareRetreat.start(bot, ctx, o, retreat, { tossed, by: o.by })
      if (Date.now() >= batchUntil) {
        try {
          if (sharePlan(bot.inventory.items()).length) say(bot, 'Some share items are still in my pack')
        } catch (_) { /* inventory unavailable for the partial report */ }
      }
    }
    else done(bot, ctx, v2 ? { tossed, by: o.by } : null)
  })()
}

module.exports.faceRecipient = faceRecipient
module.exports.isSilk = isSilk
module.exports.plainPick = plainPick
module.exports.openCobbleMine = openCobbleMine
module.exports.tossToRecipient = tossToRecipient
module.exports.parseToolRequest = parseToolRequest
module.exports.isToolName = isToolName
module.exports.ensureTool = ensureTool
module.exports.startAcquire = startAcquire
module.exports.acquireTick = acquireTick
module.exports.setAcquireSource = setAcquireSource
module.exports.openAcquireOrder = openAcquireOrder
module.exports.sharePlan = sharePlan
module.exports.isFoodRequest = isFoodRequest
module.exports.findEdible = findEdible
module.exports.FOOD_NAMES = FOOD_NAMES
module.exports.normalizeBringName = normalizeBringName
module.exports.resolveItem = resolveItem
module.exports.resolveArmorTrim = resolveArmorTrim
module.exports.scanTrimChests = scanTrimChests
module.exports.TRIM_STRUCTURES = TRIM_STRUCTURES
module.exports.packCounts = packCounts
module.exports.planItemGive = planItemGive
module.exports.orderCraftNames = orderCraftNames
module.exports.itemRefusal = itemRefusal
module.exports.toWoolHunt = toWoolHunt
module.exports.refuseItemOrHunt = refuseItemOrHunt
module.exports.enterCraftOrRefuse = enterCraftOrRefuse
module.exports.craftTick = craftTick
module.exports.shearsTick = shearsTick
module.exports.prepareShears = prepareShears
module.exports.fetchItem = fetchItem
module.exports.shareToss = shareToss
module.exports.openSubOrder = openSubOrder
module.exports.resumeSub = resumeSub
module.exports.bedGap = bedGap
module.exports.pickSubGap = pickSubGap
module.exports.subWordFor = subWordFor
module.exports.isSapling = isSapling
module.exports.leavesForSapling = leavesForSapling
module.exports.smeltingGap = smeltingGap
module.exports.planGap = planGap
module.exports.openTableSub = openTableSub
module.exports.smeltTick = smeltTick
module.exports.deps = deps
module.exports.recipeCaps = recipeCaps
module.exports.setRecipeSource = setRecipeSource
module.exports.canRecipeFallback = canRecipeFallback
module.exports.startRecipeFallback = startRecipeFallback
module.exports.expandRecipeQueue = expandRecipeQueue
module.exports.abortRecipe = abortRecipe
module.exports.recipeNext = recipeNext
module.exports.recipeTick = recipeTick

module.exports.deliver = deliver
