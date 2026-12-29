'use strict'

// stockpile: the home chest (idkcraft-atl.14). While the owner is away the
// bot banks its surplus in a chest by the house instead of hauling it to a
// player: adopt-or-place the chest at table+1 east, then deposit everything
// the body still needs on hand (tools, light fuel, food, pillar reserve).
//
// Chest contract (shared with rw4.13 torches): ctx.home.chest is a plain
// { x, y, z } like ctx.home.table, claimed only once the chest block is
// really there. Placement scans CHEST_SPOTS in order — table+1 east first,
// then the neighbouring cells — for solid ground below and air at the cell.
// Adopt-on-sight: a chest an earlier run left at a candidate spot is
// adopted, never rebuilt.

const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const { countItems } = require('../perception')
const metrics = require('../metrics')
const residence = require('../residence')
const foodStock = require('../food-chest-stock')
const { worldDimensionKey } = require('../memory-location')
const { failReason, stepDone, stepFailed, stepGen } = require('../step')
const { CHEST_SPOTS, CHEST_SPOTS_V2 } = residence
// Pack room reads and the adopted-chest window live in packroom.js
// (idkcraft-oqul.14); the exports below re-export them unchanged.
const {
  PLANK_KEEP, LOG_KEEP, PACK_RESERVE, INTERACT_REACH, castleWoodOpen, woodCapped,
  packStacks, reserveCorner, slotReserved, invItems, surplusWood, withChest, withdrawFromChest,
  ordinaryStorageWork, capacitySlots, roomForDrop,
  acquireCapacity, acquireBodyBusy, acquireCanResume, capacityRoom,
} = require('./packroom')
const {
  chestCapacity, restoreStorageCursor, storageChests, fieldOptions, fieldChestUsable, provisionFieldChest, pendingFieldBuffer, restoreBankBuffer,
  chestPlanks, carriedFieldChest, fieldChestFunding, fieldSpace, fundedFieldStation, fundedStationOpen, fundedStandOpen,
} = require('./field-storage')
require('./flat').setFieldStorage(require('./field-storage')) // 1b1a.2.3: flat's full-pack field bank
const { prepareComposting, compostReserve, plain, EXTRA_SEEDS } = require('./compost')
const { prepareSharedCompost, bankWithLeaves } = require('./compost-station')

// Candidate chest cells, site-relative. v1 (frozen): table is BLUEPRINT[0]
// at (4,0,1), so (5,0,1) is table+1 east; all sit beside the east wall,
// clear of the door walk cell (1,0,-1) and the interior. v2 (jr2.1): inside
// the common room — (5,0,2) first, then fallbacks clear of the door path
// (3,1)-(3,2) and the bedroom approaches (2,2),(4,2). The day steps use the
// indoor chest from outside through the wall (live-verified on the rig:
// open, deposit and withdraw all work within reach).
// Both lists live in residence.js (g0z.28) — the hut/house descriptors.

// Candidate cells by home version: v2 homes bank inside the common room,
// anything else (v1, or a home that predates the version mark) beside the
// east wall as before.
function spotsFor(home) {
  return residence.of(home).chest(home)
}

// Stone ceiling (vmzq.39): the wood-ceiling precedent for quarry yield —
// one fetch load (castlefetch FETCH stone 64) above the laying reserve
// (castle reserveOf stone 24), keep-first across variants, the rest banks
// as surplus stone beyond castle need. No shared import (stockpile must
// not require castlefetch — the demand cycle); the numbers mirror.
// owner 2026-11-13 haul: five stacks (castlefetch LOAD.stone 296 + reserve
// 24) so one trip feeds several layers and is never banked straight back.
const STONE_KEEP = 320
// Pane ladder (g0z.37): 18 sand -> 18 glass -> 3 crafts x 16 panes >= 44.
const PANE_SAND_KEEP = 18
const PANE_GLASS_KEEP = 18
// Attic shelves (g0z.49): books per open shelf cell (the table recipe;
// mirrors castlefetch BOOKS_PER_SHELF).
const SHELF_BOOK_KEEP = 3
// Replant reserve (idkcraft-gc3j): gather replants a pack sapling on each
// felled home stump — banking every sapling would starve the loop, so the
// first SAPLING_KEEP stay packed (any type) and only the surplus banks.
const SAPLING_KEEP = 8
// Farm reserve (idkcraft-1z1m, idkcraft-8ytm): wheat stays packed
// to feed/breed sheep; seeds stay packed for farm replant.
const WHEAT_KEEP = 2
const SEED_KEEP = 8
// Blast ladder (g0z.51): the recipe stock stays packed only while a blast
// decor cell is open, capped (5 iron + the 3 smooth chain + the recipe
// furnace); the rest banks like junk. Cobble keeps the rung gate's 35 =
// 24 scaffold/shelter reserve + 3 chain + 8 recipe (the STONE_KEEP mirror
// precedent: no shared import, the numbers mirror castlefetch), ahead of
// the dirt-shared scaffold pool — else a dug 35 banks between legs and
// the next leg re-digs it. The far-cell read matches paneKeep.
const BLAST_COBBLE_KEEP = 35
const BLAST_KEEP = { raw_iron: 5, iron_ingot: 5, stone: 3, smooth_stone: 3, furnace: 1, cobblestone: BLAST_COBBLE_KEEP }
// Attic table (idkcraft-0dbg): the vanilla recipe stock stays packed only
// while the enchanting_table decor cell is open, capped (4 obsidian +
// 2 diamonds + 1 book; the numbers mirror castlefetch TABLE_OBSIDIAN /
// TABLE_DIAMOND / TABLE_BOOK) — else a failed leg's mats bank between legs
// and the next leg re-draws them, and after 3 same-day fails the kind parks
// for the date naming missing mats the chest already holds.
const TABLE_KEEP = { obsidian: 4, diamond: 2, book: 1 }
// Pack-full pierce (vmzq.19 R3, round-2 major A; moved from vetoes,
// oqul.12): stockpile is the only pack drain. The dig has no room exactly
// when roomForDrop says so (36 stacks with no cobble/dirt room, or the
// chestless reserve corner) — then the banking trip is the unblock, not
// drift.
function packFull(bot, ctx) {
  try {
    return !roomForDrop(bot, ctx)
  } catch (_) {
    return false
  }
}
// Junk toss (owner 2026-11-13): far from any bank chest a pack of site-prep
// junk stalled castlefetch on pack-full. Plain junk is tossed, keeping a
// small reserve; castle materials are never junk. One pass tosses every
// junk kind (prod 2026-11-14: one stack per tick re-failed the leg on
// pack-full while the toss was in flight); true while a pass runs, so the
// caller waits instead of failing. The bot faces away from the castle
// site and up first: a toss at its feet was re-picked 2 s later.
const JUNK_KEEP = { dirt: 32, wheat_seeds: SEED_KEEP, gravel: 0, flint: 0, rotten_flesh: 0, spider_eye: 0, poisonous_potato: 0 }
// Mining byproducts are junk only while a castle runs (prod 2026-11-14: a
// pack of them stalled castlefetch on pack-full); isMaterial still keeps
// any the blueprint uses (stone variants count as castle stone).
const CASTLE_JUNK = new Set(['granite', 'diorite', 'andesite', 'tuff', 'deepslate', 'cobbled_deepslate', 'calcite', 'dripstone_block', 'sand', 'red_sand', 'clay_ball', 'beetroot_seeds', 'pumpkin_seeds', 'melon_seeds', 'bone', 'string', 'feather', 'egg'])
function junkKeep(name, ctx) {
  if (typeof name !== 'string') return null
  if (name in JUNK_KEEP) return JUNK_KEEP[name]
  if (ctx && ctx.castle && CASTLE_JUNK.has(name)) return 0
  if (name.endsWith('_leaves')) return 0
  if (name.endsWith('_sapling')) return SAPLING_KEEP
  return null
}
const TOSS_PITCH = 0.6 // radians up: the throw lands a few blocks out
const tossing = new WeakSet()
function tossJunk(bot, ctx, keep = []) {
  if (!bot || typeof bot.toss !== 'function') return false
  if (tossing.has(bot)) return true
  const have = {}
  for (const i of invItems(bot)) if (i && junkKeep(i.name, ctx) !== null) have[i.name] = (have[i.name] || 0) + (typeof i.count === 'number' ? i.count : 1)
  const plan = []
  for (const [name, n] of Object.entries(have)) {
    let need = false
    try { need = require('./castle').isMaterial(name, ctx && ctx.castle) } catch (_) { need = false }
    if (need || keep.includes(name)) continue
    const extra = n - junkKeep(name, ctx)
    if (extra > 0) plan.push([name, extra])
  }
  if (!plan.length) return false
  tossing.add(bot)
  ;(async () => {
    try {
      const site = ctx && ctx.castle && ctx.castle.site
      const p = bot.entity && bot.entity.position
      let yaw = bot.entity && typeof bot.entity.yaw === 'number' ? bot.entity.yaw : 0
      if (site && p) yaw = Math.atan2(-(p.x - site.x), -(p.z - site.z))
      if (typeof bot.look === 'function') await bot.look(yaw, TOSS_PITCH, true)
    } catch (_) { /* toss anyway */ }
    for (const [name, extra] of plan) {
      let left = extra
      while (left > 0) {
        const stack = invItems(bot).find((i) => i && i.name === name)
        if (!stack) break
        const n = Math.min(left, typeof stack.count === 'number' ? stack.count : 1)
        try { await bot.toss(stack.type, null, n) } catch (_) { break }
        left -= n
      }
      if (left < extra) try { console.log(`stockpile: tossed ${extra - left} ${name} (junk)`) } catch (_) { /* log best-effort */ }
    }
  })().finally(() => tossing.delete(bot))
  return true
}
// Kept kit (same shape as bring share keeps): tools/armor keep one per
// name (vmzq.39: duplicates are valuables and bank), the light fuel
// rw4.13 counts from the inventory keeps one stack (torch keeps all —
// placed soon), plus a food and scaffold reserve below.
const TOOL_KEEP = /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/
const EXACT_KEEP = new Set([
  'shears', 'flint_and_steel', 'bow', 'crossbow', 'trident', 'arrow', 'shield',
  'torch', 'coal', 'charcoal', 'stick',
  // Escape kit (jsf.5): the filled buckets stay for the pit climb, one
  // empty stays for the gear fill sub-step (a banked empty would reforge
  // instead of refill). Owner spares bank through the finished-goods
  // allowance below, like the forged swords and picks.
  'bucket', 'water_bucket',
])
// Per-name keep for bankable keeps (vmzq.39): tools and singles keep one
// (water_bucket two — the jsf.5 escape pair), light fuel and arrows one
// stack. Torch keeps all (Infinity): placed, never stored.
const STACK_KEEP = 64
function keepFor(name) {
  if (name === 'torch') return Infinity
  if (name === 'water_bucket') return 2
  if (name === 'coal' || name === 'charcoal' || name === 'stick' || name === 'arrow') return STACK_KEEP
  return 1
}
const FOOD_KEEP = 10
const SCAFFOLD_KEEP = 32
// Surplus batch gate (craft NEED_LOGS precedent): banking preempts forage,
// so a single dug block must not flip it — the leg would shrink to one
// block per round trip home. The menu sees surplus only past a full batch.
const SURPLUS_BATCH = 16
// Park re-probe radius: an expired full park re-arms only near home, so a
// probably-still-full chest never costs a cross-map trip (revmux 02-review).
const REPROBE_RADIUS = 32
// No-spot retry window: all six spots decidably unusable (solid cells,
// floats) stamps a park so far legs don't each cost a walk home to
// rediscover it; a freed spot retries within the hour (revmux 03-review).
const NO_SPOT_RETRY_MS = 60 * 60 * 1000
const { canBreak, CLEAR_FLORA, protectedReason, isInteractRef, clearGoal } = require('./util')
// A full chest parks the step, but only for this long: the owner empties
// the chest by hand (no ctx write), so the park must expire and re-probe
// instead of holding until a bring fetch or a restart (revmux 01-review).
const CHEST_FULL_RETRY_MS = 10 * 60 * 1000
// Place reach: GoalPlaceBlock(range 4) ends on head-to-face-centre <= 4,
// so the gate must accept every valid end node (02-review geometry).
const PLACE_REACH = 4.5

function nearPos(bot, p, reach) {
  // Measured to the block CENTRE: GoalPlaceBlock ends on head-to-face
  // distance, and feet-to-corner over-measures by ~1 on +x/+z approaches,
  // failing 'far' on a valid end node (revmux 02-review).
  try {
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return false
    return Math.hypot(bp.x - (p.x + 0.5), bp.y - (p.y + 0.5), bp.z - (p.z + 0.5)) <= reach
  } catch (_) {
    return false
  }
}

function edibles() {
  try {
    const set = require('../reflexes').EDIBLE_FOODS
    if (set && typeof set.has === 'function') return set
  } catch (_) { /* reflexes not loaded: fall back below */ }
  return new Set(['bread', 'apple', 'carrot', 'cooked_beef', 'cooked_porkchop', 'cooked_chicken'])
}

// Raw fallback meats (vmzq.34): the keep fills preferred food first so hunt
// drops never push cooked food into the chest. Same deferred shape as
// edibles(); the inline set mirrors reflexes.js RAW_FALLBACK.
function rawFallback() {
  try {
    const set = require('../reflexes').RAW_FALLBACK
    if (set && typeof set.has === 'function') return set
  } catch (_) { /* reflexes not loaded: mirror below */ }
  return new Set(['beef', 'porkchop', 'mutton', 'rabbit'])
}

function isKeep(name) {
  if (typeof name !== 'string') return true
  if (EXACT_KEEP.has(name)) return true
  return TOOL_KEEP.test(name)
}

// Inventory -> deposit list in inventory order, keeps skipped. Food keeps
// the first FOOD_KEEP edibles (the eat reflex feeds from the inventory),
// dirt+cobble keep the first SCAFFOLD_KEEP (the pillar reserve share keeps).
// Self reserve, mirror of gear.js SELF_RESERVE (round-2): owner pickaxes
// share the self pick's item name, so the allowance counts the pack minus
// the hands — a toss plus a bank can never spend the bot's own pick.
const GEAR_SELF_RESERVE = { iron_pickaxe: 1, diamond_pickaxe: 1, water_bucket: 2 }
// Gear reserve (ipn.8): while the ladder is unfinished the pack keeps sticks
// material (planks, else a log), a crafting table, and furnace cobble.
// Prod 2026-09-28 banked 106 planks + the table right before gear, which then
// idled on 'need logs for sticks', and banked 7 cobble while the furnace
// needs 8. Coal/charcoal/sticks already keep via EXACT_KEEP. Mirror of
// gear.js OWNER_WANT (no shared import: this module must not require gear —
// craft/goal cycle); the reserve only feeds stick/cobble/table rungs, so the
// done check covers the owner ledger plus the self pick rungs — a ladder past
// the last pick/sword rung needs nothing kept. Anything unreadable reads
// unfinished: a kept reserve is harmless, a banked one strands gear.
const GEAR_OWNER_WANT = {
  iron_sword: 1, iron_pickaxe: 1, diamond_sword: 1, diamond_pickaxe: 1, water_bucket: 2,
  iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1,
  diamond_helmet: 1, diamond_chestplate: 1, diamond_leggings: 1, diamond_boots: 1,
}
const GEAR_RESERVE_PLANKS = 4
const GEAR_RESERVE_COBBLE = 8
function gearLadderDone(bot, ctx) {
  try {
    const given = (ctx && ctx.gearGiven) || {}
    let noWater = false
    try {
      noWater = !!(ctx && ctx.gear && ctx.gear.noWater)
    } catch (_) { /* water unknown: rungs flow */ }
    for (const name of Object.keys(GEAR_OWNER_WANT)) {
      if (noWater && name === 'water_bucket') continue // dry home skips the bucket rung (jsf.5)
      if ((given[name] || 0) < GEAR_OWNER_WANT[name]) return false
    }
    // Self pick rungs read the pack (gear.js deriveNext selfHave shape).
    let ironPick = 0
    let diaPick = 0
    for (const i of invItems(bot)) {
      if (!i || typeof i.name !== 'string') continue
      const n = typeof i.count === 'number' ? i.count : 1
      if (i.name === 'iron_pickaxe') ironPick += n
      else if (i.name === 'diamond_pickaxe') diaPick += n
    }
    return ironPick >= 1 && diaPick >= 1
  } catch (_) {
    return false
  }
}
// Finished-goods exception (ipn.3): forged owner tools bank up to the gear
// ledger count (ctx.gearFinished); the rest of the kit stays. Without ctx
// the behaviour is exactly the old one.
function depositPlan(bot, ctx, keepKit = !!currentCapacityBank(ctx)) {
  const remodel = keepKit && ctx?.castle?.fleetProject && ctx.castle.phase === 'prep' && ctx.castle.remodelFrom
  // Allocate the working reserve from large stacks first. Keeping every
  // variant of stone and finishing block filled every slot on a remodel.
  const items = invItems(bot)
  const list = remodel ? items.slice().sort((a, b) => (b?.count || 0) - (a?.count || 0)) : items
  const edible = edibles()
  const raw = rawFallback()
  // Food keep, preferred-first (vmzq.34 R2, revmux 01 minor): the keep is
  // what the eater feeds from, so cooked/bread fills it before raw — an
  // early raw stack must not push later cooked food into the chest. Two
  // passes over inventory order; without raw this assigns exactly the old
  // first-10-in-order keeps.
  const foodKeep = new Map()
  {
    let left = FOOD_KEEP
    for (let pass = 0; pass < 2 && left > 0; pass++) {
      for (let idx = 0; idx < list.length && left > 0; idx++) {
        const j = list[idx]
        if (!j || typeof j.name !== 'string' || !edible.has(j.name)) continue
        if ((pass === 1) !== raw.has(j.name)) continue
        const k = Math.min(left, typeof j.count === 'number' ? j.count : 1)
        left -= k
        foodKeep.set(idx, (foodKeep.get(idx) || 0) + k)
      }
    }
  }
  // The tower lift needs dirt specifically. Earlier cobble slots must
  // leave space in the shared reserve for the shelter plus eight lifts.
  let liftDirt = require('../house-priority').towerCleanup(ctx)
    ? Math.min(64, list.reduce((n, i) => n + (i?.name === 'dirt' ? i.count : 0), 0)) : 0
  let keepScaffold = Math.max(0, SCAFFOLD_KEEP - liftDirt)
  // Bed reserve (jr2.2): while bedroom beds are owed, the work-in-progress
  // stays packed — banking it starves the beds craft/place between picks
  // (rig-proven bank/craft cycle: the finished bed itself got banked).
  // Deferred require (bring<->stockpile cycle). Once both beds are in, the
  // leftovers bank normally.
  let bedOwed = false
  try {
    const fact = require('./bedfacts').bedsFact(bot, ctx && ctx.home)
    bedOwed = fact === 'none' || fact === 'one'
  } catch (_) { bedOwed = false }
  // Partial wool banks (9qt0): only a craft-ready colour (3+ of one) keeps;
  // prod lost every partial to death, so 3 wool never accumulated. The beds
  // hunt is chest-first, so banked partials come back on the next hunt.
  let woolReady = false
  if (bedOwed) {
    const wool = {}
    for (const j of list) {
      if (j && typeof j.name === 'string' && j.name.endsWith('_wool')) wool[j.name] = (wool[j.name] || 0) + (typeof j.count === 'number' ? j.count : 1)
    }
    woolReady = Object.values(wool).some((n) => n >= 3) // bed.js BED_WOOL (no import: require cycle)
  }
  // + ground patches under unplaced beds (floorless-house terrain dips eat
  // a plank each — banking them strands the place between picks).
  let keepBedPlanks = 6
  try { keepBedPlanks += require('./bedfacts').fillNeed(bot, ctx && ctx.home) || 0 } catch (_) { /* no patches */ }
  // The keep fills the top single wood first (gather-gate mirror, revmux
  // 01-review): the bed top-up measures maxPlanks of ONE wood, so keeping
  // 6 mixed in inventory order would farm logs forever while beds are held
  // (2 birch kept + 50 oak banked still reads maxPlanks=2).
  const woodKeep = {}
  if (bedOwed) {
    const totals = {}
    for (const j of list) {
      if (!j || typeof j.name !== 'string' || !j.name.endsWith('_planks')) continue
      totals[j.name] = (totals[j.name] || 0) + (typeof j.count === 'number' ? j.count : 1)
    }
    let left = keepBedPlanks
    for (const w of Object.keys(totals).sort((a, b) => totals[b] - totals[a])) {
      const k = Math.min(left, totals[w])
      woodKeep[w] = k
      left -= k
    }
  }
  // Gear reserve (ipn.8): arms while the ladder is unfinished. Without ctx
  // the behaviour is exactly the old one (finished-goods precedent).
  const gearOpen = !!ctx && !gearLadderDone(bot, ctx)
  const gearPlankKeep = {}
  let keepGearLogs = 0
  let keepGearTable = 0
  let keepGearCobble = 0
  if (gearOpen) {
    const totals = {}
    for (const j of list) {
      if (!j || typeof j.name !== 'string' || !j.name.endsWith('_planks')) continue
      totals[j.name] = (totals[j.name] || 0) + (typeof j.count === 'number' ? j.count : 1)
    }
    let totalPlanks = 0
    for (const v of Object.values(totals)) totalPlanks += v
    // Top-wood-first like the bed keep above: gear's maxPlanks reads ONE
    // wood, so the reserve must not split across woods.
    let left = GEAR_RESERVE_PLANKS
    for (const w of Object.keys(totals).sort((a, b) => totals[b] - totals[a])) {
      const k = Math.min(left, totals[w])
      gearPlankKeep[w] = k
      left -= k
    }
    if (totalPlanks < 2) keepGearLogs = 1 // no sticks material: one log crafts 4 planks
    keepGearTable = 1
    keepGearCobble = GEAR_RESERVE_COBBLE
  }
  let finished = null
  try {
    finished = keepKit ? null : ctx?.gearFinished || null
  } catch (_) { /* no allowance */ }
  const totals = {}
  for (const j of list) {
    if (!j || typeof j.name !== 'string') continue
    totals[j.name] = (totals[j.name] || 0) + (typeof j.count === 'number' ? j.count : 1)
  }
  const plan = []
  const castleOpen = !!(ctx && ctx.castle && ctx.castle.phase !== 'complete')
  // Deferred require (castle -> build -> ... chain).
  const castleMaterial = (name) => { try { return require('./castle').isMaterial(name, ctx.castle) } catch (_) { return false } }
  let isStoneFn = null
  try { isStoneFn = require('../castle').isStone } catch (_) { isStoneFn = null }
  const isStoneName = (name) => { try { return !!isStoneFn && isStoneFn(name) } catch (_) { return false } }
  // Wood ceiling counters (g0z.26): keep-first-N per call, in inventory
  // order — the same rule surplusWood applies for ensureRoom. Null on an
  // unbuilt home: the house budget needs every plank packed (the old rule).
  const capped = castleWoodOpen(ctx) || remodel
  const castleWoodKeep = capped ? { planks: PLANK_KEEP, logs: LOG_KEEP } : null
  // Stone ceiling pool (vmzq.39): one counter across variants, same gate.
  let castleStoneKeep = capped ? STONE_KEEP : null
  if (remodel) {
    // One substantial stack is enough between cuts. Don't keep an extra
    // stack just for the four planks also reserved by the gear ladder.
    castleStoneKeep = Math.max(32, list.find(i => i && isStoneName(i.name))?.count || 0)
  }
  // Pane-ladder keep (g0z.37): sand + glass stay packed only while a pane
  // decor cell is open, capped (3 crafts x 6 glass covers the 44 panes);
  // the rest banks like junk (vmzq.38 must not come back). Read from afar
  // too (revmux 01): an unloaded cell reads open and a backing-off cell
  // counts (now=Infinity) — else a far fetch leg banks the ladder's sand.
  let paneKeep = null
  let shelfBookKeep = 0
  let blastKeep = null
  let tableKeep = null
  let saplingKeep = SAPLING_KEEP // gc3j: unconditional, no castle read
  let wheatKeep = WHEAT_KEEP // 1z1m / 8ytm: keep 2 wheat to feed/breed sheep
  let seedKeep = SEED_KEEP // 1z1m: keep 8 seeds for farm replanting
  const plantKeep = process.env.BOT_BODY === 'baritone' ? new Map([['bone_meal', 8]]) : null
  let decorKeep = null // g0z.45: open decor demand per kind (pane/banner/fence), the pack keep bound
  try {
    const far = { blockAt: (p) => bot.blockAt(p) || { name: 'air' } }
    if (ctx && ctx.castle && ctx.castle.site) {
      const open = require('./castle').decorOpen(far, ctx.castle, Infinity)
      if (open.some((c) => c.kind === 'pane')) {
        paneKeep = { sand: PANE_SAND_KEEP, glass: PANE_GLASS_KEEP }
      }
      // Shelf-books keep (g0z.49): books stay packed while a shelf cell
      // is open, 3 per open shelf — else they shuttle chest<->pack
      // across failed legs (the paneKeep shape).
      shelfBookKeep = SHELF_BOOK_KEEP * open.filter((c) => c.kind === 'bookshelf').length
      // Blast-ladder keep (g0z.51): the recipe stock stays packed while
      // a blast cell is open — else it shuttles chest<->pack across
      // failed legs (the paneKeep shape).
      if (open.some((c) => c.kind === 'blast_furnace')) blastKeep = { ...BLAST_KEEP }
      // Table-mats keep (idkcraft-0dbg): the recipe stock stays packed
      // while the attic table cell is open — else it shuttles chest<->pack
      // across failed legs (the blastKeep shape).
      if (open.some((c) => c.kind === 'enchanting_table')) tableKeep = { ...TABLE_KEEP }
      decorKeep = {}
      for (const c of open) decorKeep[c.kind] = (decorKeep[c.kind] || 0) + 1
    }
  } catch (_) { paneKeep = null; decorKeep = null; shelfBookKeep = 0; blastKeep = null; tableKeep = null }
  // Keep-first counters for bankable keeps (vmzq.39): name -> kept so far.
  const kept = {}
  let li = 0
  for (const i of list) {
    const lidx = li++
    if (!i || typeof i.name !== 'string') continue
    if (isKeep(i.name)) {
      // Forced recovery keeps each carried tool. Container transfer starts
      // at the first matching type, which can be the tool the job uses.
      if (keepKit && keepFor(i.name) < STACK_KEEP) continue
      // Bankable keeps (vmzq.39): the first keepFor(name) stay (self kit),
      // the rest bank as valuables. The finished-goods allowance rides
      // along: owner goods bank even from the keep (F >= T keeps only the
      // self reserve — a lone owner sword banks, the pack's other sword is
      // the self one). Without finished the rule is exactly keep-first.
      const n0 = typeof i.count === 'number' ? i.count : 1
      if (n0 <= 0) continue
      const T = totals[i.name] || 0
      const F = (finished && finished[i.name]) || 0
      const S = GEAR_SELF_RESERVE[i.name] || 0
      const K = keepFor(i.name)
      if (!Number.isFinite(K)) continue // torch: placed, never stored
      const keepSelf = F >= T ? S : Math.max(S, K)
      const have = kept[i.name] || 0
      const k = Math.min(Math.max(0, keepSelf - have), n0)
      kept[i.name] = have + k
      const take = n0 - k
      if (take > 0) plan.push({ name: i.name, count: take })
      continue
    }
    let n = typeof i.count === 'number' ? i.count : 1
    if (n <= 0) continue
    // Castle reserve (g0z.3): an unfinished castle keeps every castle
    // material packed — banking it would starve the next castle batch.
    // Wood is capped (g0z.26) and stone is capped (vmzq.39): the first KEEP
    // stays, the rest banks through the keeps below (bed/gear only keep
    // more, never less — bounded).
    // Decor stock (g0z.31 panes, g0z.32 banners, g0z.45 second fence row)
    // is castle stock even past 'complete': banking it into the castle
    // chest would loop with castlefetch's withdraw. Bounded by the open
    // decor demand per kind — the surplus banks like the g0z.27 BOM.
    if (remodel && (i.name === 'sand' || /_(fence|fence_gate|door|stairs|banner)$/.test(i.name))) {
      plan.push({ name: i.name, count: n })
      continue
    }
    if (decorKeep && ctx && ctx.castle && castleMaterial(i.name)) {
      let kind = null
      try { kind = require('./castle').kindOf(i.name) } catch (_) { kind = null }
      if (kind && (decorKeep[kind] || 0) > 0) {
        const k = Math.min(decorKeep[kind], n)
        decorKeep[kind] -= k
        n -= k
        if (n <= 0) continue
      }
    }
    if (paneKeep && (i.name === 'sand' || i.name === 'red_sand' || i.name === 'glass')) {
      const key = i.name === 'glass' ? 'glass' : 'sand'
      const k = Math.min(paneKeep[key], n)
      paneKeep[key] -= k
      n -= k
      if (n <= 0) continue
    }
    if (shelfBookKeep > 0 && i.name === 'book') {
      const k = Math.min(shelfBookKeep, n)
      shelfBookKeep -= k
      n -= k
      if (n <= 0) continue
    }
    if (blastKeep && blastKeep[i.name] > 0) {
      const k = Math.min(blastKeep[i.name], n)
      blastKeep[i.name] -= k
      n -= k
      if (n <= 0) continue
    }
    if (tableKeep && tableKeep[i.name] > 0) {
      const k = Math.min(tableKeep[i.name], n)
      tableKeep[i.name] -= k
      n -= k
      if (n <= 0) continue
    }
    if (plantKeep && (EXTRA_SEEDS.has(i.name) || (i.name === 'bone_meal' && plain(i)))) {
      const keep = plantKeep.get(i.name) ?? SEED_KEEP
      const k = Math.min(keep, n)
      plantKeep.set(i.name, keep - k)
      n -= k
      if (n <= 0) continue
    }
    // Replant reserve (gc3j): the first SAPLING_KEEP saplings (any type)
    // stay packed for gather's stump replant; the surplus banks as before.
    if (saplingKeep > 0 && (i.name.endsWith('_sapling') || i.name === 'mangrove_propagule')) {
      const k = Math.min(saplingKeep, n)
      saplingKeep -= k
      n -= k
      if (n <= 0) continue
    }
    // Farm reserve (idkcraft-1z1m, idkcraft-8ytm): wheat stays packed
    // to feed/breed sheep; seeds stay packed for farm replant.
    if (wheatKeep > 0 && i.name === 'wheat') {
      const k = Math.min(wheatKeep, n)
      wheatKeep -= k
      n -= k
      if (n <= 0) continue
    }
    if (seedKeep > 0 && i.name === 'wheat_seeds') {
      const k = Math.min(seedKeep, n)
      seedKeep -= k
      n -= k
      if (n <= 0) continue
    }
    if (castleOpen && castleMaterial(i.name)) {
      if (!castleWoodKeep) continue
      if (i.name.endsWith('_planks') || i.name.endsWith('_log')) {
        const key = i.name.endsWith('_planks') ? 'planks' : 'logs'
        const k = Math.min(castleWoodKeep[key], n)
        castleWoodKeep[key] -= k
        n -= k
        if (n <= 0) continue
      } else if (castleStoneKeep != null && isStoneName(i.name)) {
        const k = Math.min(castleStoneKeep, n)
        castleStoneKeep -= k
        n -= k
        if (n <= 0) continue
      } else continue
    }
    if (bedOwed && (i.name.endsWith('_bed') || i.name === 'string' || (woolReady && i.name.endsWith('_wool')))) continue
    if (bedOwed && i.name.endsWith('_planks')) {
      const k = Math.min(woodKeep[i.name] || 0, n)
      woodKeep[i.name] = (woodKeep[i.name] || 0) - k
      n -= k
      if (n <= 0) continue
    }
    if (gearOpen && !remodel && i.name.endsWith('_planks')) {
      const k = Math.min(gearPlankKeep[i.name] || 0, n)
      gearPlankKeep[i.name] = (gearPlankKeep[i.name] || 0) - k
      n -= k
      if (n <= 0) continue
    }
    if (gearOpen && keepGearLogs > 0 && i.name.endsWith('_log')) {
      const k = Math.min(keepGearLogs, n)
      keepGearLogs -= k
      n -= k
      if (n <= 0) continue
    }
    if (gearOpen && keepGearTable > 0 && i.name === 'crafting_table') {
      const k = Math.min(keepGearTable, n)
      keepGearTable -= k
      n -= k
      if (n <= 0) continue
    }
    if (edible.has(i.name)) {
      if (keepKit && ctx?.castle?.fleetProject && ctx.castle.phase === 'prep') continue
      n -= Math.min(foodKeep.get(lidx) || 0, n)
    } else if (i.name === 'cobblestone') {
      // Furnace cobble first (ipn.8): the shared scaffold pool below is
      // dirt-first, so without this a dirt-heavy pack banks the 7 cobble a
      // furnace still needs. The remainder joins the scaffold pool as before.
      const g = Math.min(keepGearCobble, n)
      keepGearCobble -= g
      n -= g
      const k = Math.min(keepScaffold, n)
      keepScaffold -= k
      n -= k
    } else if (i.name === 'dirt') {
      const reserved = Math.min(liftDirt, n)
      liftDirt -= reserved
      n -= reserved
      const k = Math.min(keepScaffold, n)
      keepScaffold -= k
      n -= k
    }
    if (n > 0) plan.push({ name: i.name, count: n })
  }
  // A blocked stripe still triggers castlefetch. Limit deposits across all
  // matching stacks, counting stone already kept for the scaffold kit.
  const kind = ctx?.castleWord?.kind
  if (ctx?.castle?.fleetProject && ctx.castle.phase === 'complete' && !ctx.castle.parked &&
      (kind === 'white_stripe' || kind === 'red_stripe') && require('../castle').isLighthouse(ctx.castle.blueprintVersion)) {
    const castle = require('./castle')
    const cap = 16 // Both stripe FETCH and LOAD caps, mirrored like STONE_KEEP.
    const target = Math.min(cap, ctx.castleWord.left ?? cap) + castle.reserveOf(kind)
    let spare = Math.max(0, castle.held(bot, kind) - target)
    for (const item of plan) {
      if (!require('../castle').matches(kind, item.name)) continue
      item.count = Math.min(item.count, spare)
      spare -= item.count
    }
    for (let i = plan.length - 1; i >= 0; i--) {
      if (!plan[i].count) plan.splice(i, 1)
    }
  }
  // Free whole slots first instead of fragmenting the working reserve.
  if (ctx?.capacityBank?.hold?.prepFull) plan.sort((a, b) => b.count - a.count)
  const reserve = !keepKit && compostReserve(ctx)
  return reserve ? plan.filter(item => item.name !== reserve) : plan
}

function surplusCount(bot, ctx) {
  let n = 0
  for (const p of depositPlan(bot, ctx)) n += p.count
  return n
}

function blockNameAt(bot, x, y, z) {
  try {
    const b = bot && typeof bot.blockAt === 'function' ? bot.blockAt(new Vec3(x, y, z)) : null
    return (b && b.name) || null
  } catch (_) {
    return null
  }
}

// First candidate that can hold the chest: a standing chest to adopt, else
// air (or clearable flora, dug before the place) with solid ground below.
// Adopt scans FIRST across all spots: a chest at a later spot must win
// over an air cell at an earlier one (revmux 03-review). Returns
// { x, y, z, adopt }, 'unknown' when nothing is decidable (chunks dark:
// walk in, don't fail), else null.
function chestSpotFor(bot, ctx) {
  const site = ctx && ctx.home && ctx.home.site
  if (!site || typeof site.x !== 'number') return null
  const spots = spotsFor(ctx.home)
  let sawUnknown = false
  const cell = (s) => {
    const x = site.x + s.dx
    const y = site.y + s.dy
    const z = site.z + s.dz
    const at = blockNameAt(bot, x, y, z)
    if (at === null) { sawUnknown = true; return null }
    return { x, y, z, at }
  }
  for (const s of spots) {
    const c = cell(s)
    if (c && c.at === 'chest') return { x: c.x, y: c.y, z: c.z, adopt: true }
  }
  for (const s of spots) {
    const c = cell(s)
    if (!c) continue
    if (c.at !== 'air' && !CLEAR_FLORA.has(c.at)) continue
    // Bedroom cells never take a new chest (idkcraft-4nx, the equip roadside
    // precedent): the bed step fails loud on blocked cells by design, so the
    // placer avoids them. The adopt scan above still claims a standing chest
    // wherever it is. Reads the bedfacts leaf (oqul.13), not the beds step.
    try {
      if (require('./bedfacts').isBedroomCell(ctx.home, c.x, c.y, c.z)) continue
    } catch (_) { /* untestable home: place as before */ }
    const below = blockNameAt(bot, c.x, c.y - 1, c.z)
    if (below === null) { sawUnknown = true; continue }
    if (below === 'air') continue
    return { x: c.x, y: c.y, z: c.z, adopt: false }
  }
  return sawUnknown ? 'unknown' : null
}

// What the no-chest branch can do: 'adopt' a standing chest on sight,
// 'place' one when the pack holds a chest item or 8 same-wood planks,
// 'shed' one junk stack when the unfunded quest corner overflows (R4),
// 'none' otherwise. The no-spot stamp gates placing only: a chest the
// owner puts down by hand adopts immediately, never after the hour
// (revmux 04-review). The menu gates on this so an unready bot never
// preempts a forage leg to fail at once.
function chestTodo(bot, ctx, maxPlanks) {
  try {
    const site = ctx && ctx.home && ctx.home.site
    if (site && typeof site.x === 'number') {
      for (const s of spotsFor(ctx.home)) {
        if (blockNameAt(bot, site.x + s.dx, site.y + s.dy, site.z + s.dz) === 'chest') return 'adopt'
      }
    }
  } catch (_) { /* no adopt */ }
  try {
    const stamped = ctx && ctx.chestNoSpotAt
    if (stamped != null && Date.now() - stamped < NO_SPOT_RETRY_MS) return 'none'
  } catch (_) { /* unstamped */ }
  try {
    if (countItems(bot, (n) => n === 'chest') > 0) return 'place'
    if ((maxPlanks || 0) >= 8) return 'place'
    if (questShedDue(bot, ctx)) return 'shed'
  } catch (_) { /* undecidable: none */ }
  return 'none'
}
// Quest-shed predicate (g0z.26 R4, revmux 03 major): the unfunded quest
// corner at 34+ stacks — the quest cannot chop (no free slots), so the
// stockpile step sheds one junk stack per run until the quest fits (33).
// Shared by chestTodo (menu) and the no-chest branch (behaviour): one rule,
// so feasible always runs and running was feasible. Unfunded reads
// maxPlanks<8, questPlankWoods' own rule; a chest item aboard places. Fit
// is decided at shed time, not here: the step-aside changes the ground the
// survey reads, so an unfit survey fails held (bounded) instead of gating
// the menu.
const QUEST_SHED_WIDTH = 34
function questShedDue(bot, ctx) {
  try {
    if (!reserveCorner(bot, ctx)) return false
    if (countItems(bot, (n) => n === 'chest') > 0) return false
    if (packStacks(bot) < QUEST_SHED_WIDTH) return false
    let max = 0
    try {
      const items = bot.inventory.items()
      if (!Array.isArray(items)) return false
      const perWood = {}
      for (const i of items) {
        if (!i || typeof i.name !== 'string' || !i.name.endsWith('_planks')) continue
        perWood[i.name] = (perWood[i.name] || 0) + (typeof i.count === 'number' ? i.count : 1)
      }
      for (const n of Object.values(perWood)) if (n > max) max = n
    } catch (_) { return false }
    return max < 8
  } catch (_) {
    return false
  }
}
// 6-away solid ground with headroom for the shed step-aside (below): the
// first of 8 directions that stands. Null when none reads safe.
const SHED_ASIDE_DIST = 6
function asideDest(bot, bp) {
  try {
    if (!bp || typeof bp.x !== 'number') return null
    const air = (x, y, z) => {
      const n = blockNameAt(bot, x, y, z)
      return n === 'air' || n === 'cave_air'
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const px = Math.floor(bp.x) + dx * SHED_ASIDE_DIST
      const pz = Math.floor(bp.z) + dz * SHED_ASIDE_DIST
      const py = Math.floor(bp.y)
      const g = blockNameAt(bot, px, py - 1, pz)
      if (!g || g === 'air' || g === 'cave_air' || g === 'water' || g === 'lava') continue
      if (!air(px, py, pz) || !air(px, py + 1, pz)) continue
      return { x: px, y: py, z: pz }
    }
    return null
  } catch (_) {
    return null
  }
}
// Quest-shed branch (g0z.26 R4): shed one junk stack where the survey fits.
// Pillars eat their own ground's capacity (a second shed on the same survey
// may not fit), so a run within SHED_ASIDE_NEAR of the last shed site steps
// aside first, then sheds on fresh columns. Done re-picks (34 sheds again,
// 33 quests); a refused shed holds until the situation moves.
const SHED_ASIDE_NEAR = 8
function questShed(bot, ctx, bp) {
  // A remembered aside-dest already reached sheds here (without this the
  // arrival run asides again, an extra walk every run).
  let dest = null
  try { dest = ctx.shedAsideDest } catch (_) { dest = null }
  if (!(dest && typeof dest.x === 'number' && nearPos(bot, dest, 2.5))) dest = null
  if (!dest) {
    let aside = null
    try { aside = ctx.shedAt } catch (_) { aside = null }
    if (aside && typeof aside.x === 'number' && nearPos(bot, aside, SHED_ASIDE_NEAR)) {
      dest = asideDest(bot, bp)
      if (dest) {
        const key = `stockpile-aside:${dest.x},${dest.y},${dest.z}`
        if (key !== ctx.lastGoalKey) {
          try {
            bot.pathfinder.setGoal(new goals.GoalNear(dest.x, dest.y, dest.z, 2), false)
          } catch (_) { /* retry next tick */ }
          try { ctx.shedAsideDest = dest } catch (_) { /* dest best-effort */ }
          ctx.lastGoalKey = key
          return
        }
        let moving = false
        try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
        if (moving) return
        if (!nearPos(bot, dest, 2.5) && !farStalled(ctx, key)) return
        // Arrived, or no path to fresh ground: shed in place (best-effort —
        // the survey may still fit).
      }
    }
  }
  ctx.stockpileInFlight = true
  void (async () => {
    let craftMod = null
    try { craftMod = require('./craft') } catch (_) { craftMod = null }
    let freed = false
    try {
      freed = craftMod && typeof craftMod.shedForQuest === 'function' ? await craftMod.shedForQuest(bot, ctx) : false
    } catch (_) { freed = false }
    ctx.stockpileInFlight = false
    if (freed) {
      try {
        ctx.shedAt = { x: Math.floor(bp.x), y: Math.floor(bp.y), z: Math.floor(bp.z) }
        ctx.shedAsideDest = null // shed here: the next run asides past these pillars
      } catch (_) { /* last-site best-effort */ }
      ctx.lastGoalKey = null
      ctx.stockpileHomeLatch = null // trip over
      stepDone(ctx)
    } else {
      fail(ctx, 'shed')
    }
  })()
}

function say(bot, line) {
  try { bot.chat(line) } catch (_) { /* chat best-effort */ }
}

// Owner handover (g0z.26): when no chest can take the surplus (no spot, no
// table to craft one, or a full chest) and a player is online, the bankables
// ride the haul — deliver hands them to the owner. The bot never throws
// anything away (owner 2026-10-06). Exact-set to the bankable sum per name
// (the gear forged() shape — a repeat call cannot stack claims, and the
// keeps never ride along); deliver clamps to live anyway, so a stale claim
// can never overspend. Deferred require (deliver -> bring -> goal chain).
function offerHaul(bot, ctx) {
  if (currentCapacityBank(ctx)) return false
  let level = 'none'
  try {
    level = require('./deliver').playerStatus(bot).level
  } catch (_) {
    return false
  }
  if (level === 'none') return false
  let plan = null
  try {
    plan = depositPlan(bot, ctx)
  } catch (_) {
    return false
  }
  if (!plan || plan.length === 0) return false
  try {
    if (!ctx.haul || typeof ctx.haul !== 'object') ctx.haul = {}
    const bankable = {}
    for (const p of plan) {
      if (!p || typeof p.name !== 'string' || !(p.count > 0)) continue
      bankable[p.name] = (bankable[p.name] || 0) + p.count
    }
    for (const name of Object.keys(bankable)) ctx.haul[name] = bankable[name]
    return true
  } catch (_) {
    return false
  }
}

function fail(ctx, reason) {
  stepFailed(ctx, reason)
  try { ctx.stockpileHomeLatch = null } catch (_) { /* trip over */ }
}

// Far patience: consecutive far+standing ticks on one goal key before the
// 'far' verdict. A single far reading is often a recovering pathfinder,
// never a verdict (live assay); movement or a fresh goal resets. Wedge
// recovery bounds the truly stuck case (it tears the goal, ticks accrue).
const FAR_STALL_TICKS = 5
function farStalled(ctx, key) {
  const f = (ctx.stockpileFar && ctx.stockpileFar.key === key) ? ctx.stockpileFar : { key, n: 0 }
  f.n++
  ctx.stockpileFar = f
  return f.n >= FAR_STALL_TICKS
}

// Claim the chest coords only once the chest block is really there (same
// placed-station contract as the table: a ghost claim would walk bring to
// an empty cell).
function adopted(ctx, spot) {
  ctx.home.chest = new Vec3(spot.x, spot.y, spot.z) // Vec3, not plain (h9z): withChest blockAt()s it
  ctx.chestFull = false
  ctx.chestFullAt = null
  ctx.chestErrorAt = null
  ctx.chestNoSpotAt = null
  ctx.homeExpanded = false
  ctx.homeDouble = null
}

// A castle's storeroom is usable before the first surplus deposit. Home
// chest coordinates are transient, so retry after restore or chunk load.
function bindCastleChest(bot, ctx) {
  const home = ctx.home
  if (home?.kind !== 'castle') return
  if (home.chest) {
    const { x, y, z } = home.chest
    const name = blockNameAt(bot, x, y, z)
    if (name === null || name === 'chest') return
    home.chest = null
    ctx.homeDouble = null
  }
  const spot = chestSpotFor(bot, ctx)
  if (spot?.adopt) adopted(ctx, spot)
}

// Site adoption (vmzq.39): the home adopted() mirror for ctx.castle.siteChest.
function siteAdopted(ctx, spot) {
  ctx.castle.siteChest = new Vec3(spot.x, spot.y, spot.z)
  ctx.siteChestFullAt = null
  ctx.siteExpanded = false
  ctx.siteDouble = null
}

// Withdraw up to count across several names in one window (did.1: a whole
// item family without one open per name). { got, name } — name is the first
// withdrawn concrete name, null when nothing came out. `at`: see withChest.
async function withdrawAnyFromChest(bot, ctx, names, count, at = null) {
  const want = new Set(Array.isArray(names) ? names : [])
  try {
    const res = await withChest(bot, ctx, async (window) => {
      const stacks = typeof window.containerItems === 'function' ? window.containerItems() : []
      let need = count
      let got = 0
      let first = null
      let why = null
      if (Array.isArray(stacks)) {
        for (const s of stacks) {
          if (need <= 0) break
          if (!s || typeof s.name !== 'string' || !want.has(s.name)) continue
          const take = Math.min(typeof s.count === 'number' ? s.count : 1, need)
          if (take <= 0) continue
          // A confirmed pack increase supplies provenance for the tool chain's
          // non-home chest lookup without treating a successful call as proof.
          const trace = at && ctx && ctx.bring && ctx.bring.toolName
          const countInPack = () => {
            try { return invItems(bot).filter((i) => i.name === s.name).reduce((n, i) => n + i.count, 0) } catch (_) { return null }
          }
          const before = trace ? countInPack() : null
          try {
            await window.withdraw(s.type, s.metadata, take)
          } catch (error) {
            why = /inventory is full|destination full/i.test(error?.message || '') ? 'pack-full' : 'transfer-failed'
            break
          }
          if (trace && before !== null) {
            const after = countInPack()
            const gained = after === null ? 0 : Math.min(take, Math.max(0, after - before))
            if (gained > 0) {
              try { console.log(`tool chest withdrawal at=${at.x},${at.y},${at.z} item=${s.name} count=${gained} tool=${trace}`) } catch (_) { /* logging must not affect withdrawal */ }
            }
          }
          if (first === null) first = s.name
          need -= take
          got += take
        }
      }
      // qwyl: post-draw window contents for the caller's snapshot (one open
      // answers every kind — no extra peek). Re-read live: earlier stacks
      // predate this call's withdrawals.
      const counts = {}
      try {
        const after = typeof window.containerItems === 'function' ? window.containerItems() : []
        if (Array.isArray(after)) {
          for (const s of after) {
            if (!s || typeof s.name !== 'string') continue
            counts[s.name] = (counts[s.name] || 0) + (typeof s.count === 'number' ? s.count : 1)
          }
        }
      } catch (_) { /* post-read best-effort */ }
      return { got, name: first, counts, ...(why && { why }) }
    }, at)
    return res && res.status === 'ok' ? res.value : { got: 0, name: null, why: 'chest-unavailable' }
  } catch (_) {
    return { got: 0, name: null, why: 'chest-unavailable' }
  }
}

// Deposit every pack stack named in names (9qt0: beds banks partial wool
// before yielding). { put } — 0 when the chest is gone, full or unopenable.
async function depositToChest(bot, ctx, names, at = null) {
  const want = new Set(Array.isArray(names) ? names : [])
  try {
    const res = await withChest(bot, ctx, async (window) => {
      let put = 0
      for (const i of invItems(bot)) {
        if (!i || !want.has(i.name) || !(i.count > 0)) continue
        try {
          await window.deposit(i.type, null, i.count)
          put += i.count
        } catch (_) { /* full or unmovable: keep the rest */ }
      }
      return put
    }, at)
    return { put: res && res.status === 'ok' ? res.value : 0 }
  } catch (_) {
    return { put: 0 }
  }
}

// Count stacks in the adopted chest without withdrawing (did.4: the bed
// colour/wood argmax needs chest counts before it draws). One window;
// {name: count} over names (all stacks when names is null), or null when
// the chest cannot be opened (szr1 core-2: castlefetch must tell an
// unreadable chest from an empty one — an empty peek skips the withdraws,
// an unreadable one keeps the legacy full loop). A vanished chest reads
// null — the caller falls back to the pack. `at` pins the chest (szr1:
// castlefetch peeks a footprint/bank chest, not the home one).
async function chestCounts(bot, ctx, names, at = null) {
  const want = Array.isArray(names) ? new Set(names) : null
  try {
    const res = await withChest(bot, ctx, async (window) => {
      const stacks = typeof window.containerItems === 'function' ? window.containerItems() : []
      const out = {}
      if (Array.isArray(stacks)) {
        for (const s of stacks) {
          if (!s || typeof s.name !== 'string') continue
          if (want && !want.has(s.name)) continue
          out[s.name] = (out[s.name] || 0) + (typeof s.count === 'number' ? s.count : 1)
        }
      }
      return out
    }, at)
    return res && res.status === 'ok' ? res.value : null
  } catch (_) {
    return null
  }
}

// Remembered sightings (idkcraft-0jvh follow-up): every chest on the map,
// not only the adopted home chest. The scout tick records chest blocks it
// sees into ctx.chests (persisted by memory.js); the chest-first lookup
// (bring.js chestFetch) checks remembered sightings near the bot after the
// home chest comes up short. Read-only: deposits and banking always use
// the adopted home chest, never a sighting.
// Radius (REPROBE_RADIUS precedent): an expired full park re-arms only near
// home, so a probably-still-full chest never costs a cross-map trip — 32
// blocks is the codebase's "near" for a chest trip (bring.js FILL_SEARCH
// is the same distance for the same reason).
const NEARBY_CHEST_RADIUS = 32
const { CHESTS_MAX: CHEST_SIGHT_MAX, trimChests } = require('../chest-memory')

const { chestKeyOf, chestHope, CHEST_STALE_MS } = require('../supply-chests')

// Stamp a fetched chest tried (o.chestSeen), so the all-chests chain never
// re-opens it. Null-safe: an unreadable position simply stamps nothing.
function markChestSeen(o, pos) {
  try {
    const k = chestKeyOf(pos)
    if (k === null) return
    if (!o || typeof o !== 'object') return
    if (!Array.isArray(o.chestSeen)) o.chestSeen = []
    if (!o.chestSeen.includes(k)) o.chestSeen.push(k)
  } catch (_) { /* seen best-effort */ }
}

// h0lo.26 (prod bot4): a chest opened for food and found without any re-toured
// itself once the 10-min read went stale. Its food-dry mark holds FOOD_DRY_MS
// for every food fetch (survival or order) unless a newer read shows food.
const FOOD_DRY_MS = 30 * 60 * 1000
function markFoodDry(ctx, pos) {
  const k = chestKeyOf(pos)
  if (k === null || !ctx) return
  if (!ctx.foodDryChests || typeof ctx.foodDryChests !== 'object') ctx.foodDryChests = {}
  ctx.foodDryChests[k] = Date.now()
}
function foodDry(ctx, pos) {
  const k = chestKeyOf(pos)
  const at = k !== null && ctx && ctx.foodDryChests ? ctx.foodDryChests[k] : 0
  if (!at || Date.now() - at >= FOOD_DRY_MS) return false
  const edible = require('../reflexes').EDIBLE_FOODS
  const e = Array.isArray(ctx.chests) ? ctx.chests.find((c) => chestKeyOf(c) === k) : null
  return !(e && e.at > at && e.contents && Object.entries(e.contents).some(([n, v]) => v > 0 && edible.has(n)))
}
const anyFoodDry = (ctx) => !!(ctx && ctx.foodDryChests && Object.values(ctx.foodDryChests).some((at) => Date.now() - at < FOOD_DRY_MS))

// Stamp a chest whose walk or open failed (no read): chestHope skips it for
// CHEST_STALE_MS across episodes, so an unreachable chest is not re-toured.
function markChestFailed(ctx, pos) {
  try {
    const k = chestKeyOf(pos)
    if (k === null) return
    if (!Array.isArray(ctx.chests)) ctx.chests = []
    const e = ctx.chests.find((c) => chestKeyOf(c) === k)
    if (e) e.failAt = Date.now()
    else {
      ctx.chests.push({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z), failAt: Date.now() })
      trimChests(ctx.chests)
    }
  } catch (_) { /* best-effort */ }
}

// Record sighted chest blocks (dedupe by block position, sightings dropped first
// past the cap). Session state on ctx.chests; memory.js persists it.
function rememberChests(ctx, positions) {
  try {
    if (!ctx || typeof ctx !== 'object') return []
    const list = Array.isArray(positions) ? positions : [positions]
    if (!Array.isArray(ctx.chests)) ctx.chests = []
    for (const p of list) {
      const key = chestKeyOf(p)
      if (key === null) continue
      if (ctx.chests.some((c) => chestKeyOf(c) === key)) continue
      ctx.chests.push({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
      trimChests(ctx.chests)
    }
    return ctx.chests
  } catch (_) {
    return []
  }
}

// Remembered sightings near the bot, nearest first, within radius. The
// adopted home chest is excluded (the fetch checks it first); tried keys
// (the order's chestSeen) stay skipped so a leg never re-opens a chest.
// Every chest is shared (owner 2026-11-18): peer bots' sightings count too.
function nearbyChests(bot, ctx, seen, radius) {
  return nearbyChestsAll(bot, ctx, seen, radius)
}

// Shared near-first filter over an explicit sighting list (qwyl): the home
// chest is excluded, tried keys stay skipped, radius 32 by default.
function filterChests(bot, list, home, seen, radius) {
  try {
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return []
    const r = typeof radius === 'number' && radius > 0 ? radius : NEARBY_CHEST_RADIUS
    const skip = new Set(Array.isArray(seen) ? seen : [])
    const homeKey = home ? chestKeyOf(home) : null
    const out = []
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c.x !== 'number') continue
      const key = chestKeyOf(c)
      if (key === null || skip.has(key)) continue
      if (homeKey !== null && key === homeKey) continue
      const d = Math.hypot(bp.x - c.x, bp.y - c.y, bp.z - c.z)
      if (!(d <= r)) continue
      out.push({ c, d })
    }
    out.sort((a, b) => a.d - b.d)
    return out.map((e) => e.c)
  } catch (_) {
    return []
  }
}

// Cross-bot reuse (idkcraft-qwyl): every other bot's memory file on the
// shared volume is READ, never written (the refreshKnownCastles precedent
// in memory.js — same dir, same world, best-effort). Their remembered
// chest sightings land in ctx.peerChests (deduped across files, each file
// already capped by chestSpotsOf), so any remembered chest regardless of
// owner is a withdrawal source; deposits stay home-only (the chest-map
// rule: only withdraw paths take `at`). No combined cap: the radius +
// nearest-first ordering in filterChests picks, so one full peer file can
// never hide another peer's nearby chest (revmux 01 core-2).
// Re-read at most once per SAVE_MIN_MS, like the castles precedent.
// Deferred require (memory -> resources -> castle; never the reverse).
const legacyFoodReads = new WeakMap()
function refreshPeerChests(bot, ctx, now) {
  try {
    if (!ctx || typeof ctx !== 'object') return []
    const t = typeof now === 'number' ? now : Date.now()
    let mem = null
    try { mem = require('../memory') } catch (_) { mem = null }
    const window = (mem && mem.SAVE_MIN_MS) || 45000
    const scope = bot && worldDimensionKey(bot)
    const world = bot && mem && mem.worldKey(bot)
    const cached = legacyFoodReads.get(ctx)
    if ((!cached || (cached.scope === scope && cached.world === world)) &&
        Array.isArray(ctx.peerChests) && typeof ctx.peerChestsAt === 'number' && t - ctx.peerChestsAt < window) return ctx.peerChests
    const sightings = new Map()
    const stock = new Map()
    if (mem && bot) {
      try {
        const own = mem.fileFor(process.env, bot && bot.username)
        const dir = require('node:path').dirname(own)
        let names = []
        try { names = require('node:fs').readdirSync(dir).filter((n) => n.endsWith('.json')).sort() } catch (_) { names = [] }
        for (const n of names) {
          const f = require('node:path').join(dir, n)
          if (f === own) continue
          try {
            const doc = JSON.parse(require('node:fs').readFileSync(f, 'utf8'))
            if (!doc || typeof doc !== 'object') continue
            if (!world || doc.world !== world) continue
            if (scope && doc.v === 1 && Array.isArray(doc.chests)) {
              for (const row of doc.chests.slice(0, CHEST_SIGHT_MAX)) {
                if (row?.foodScope === scope) foodStock.addRead(stock, row, t)
              }
            }
            for (const c of mem.chestSpotsOf(doc.chests)) {
              if (c.foodScope && scope && c.foodScope !== scope) continue
              const k = chestKeyOf(c)
              if (k === null) continue
              // A sighting carries no stock evidence. A newer read,
              // including an empty one, wins regardless of filename.
              const prior = sightings.get(k)
              if (c.at > 0 && c.at <= t && c.at > (prior?.at || 0)) sightings.set(k, c)
              else if (!prior) sightings.set(k, c.at == null ? c : { x: c.x, y: c.y, z: c.z })
            }
          } catch (_) { /* half-written or foreign file: skip */ }
        }
      } catch (_) { /* volume unreadable: no peers */ }
    }
    const out = [...sightings.values()]
    ctx.peerChests = out
    ctx.peerChestsAt = t
    legacyFoodReads.set(ctx, { scope, world, stock })
    return out
  } catch (_) {
    return []
  }
}

// Only survival uses the shared food ledger. Sightings and local path stamps
// keep their original meaning for bring orders and other stockpile clients.
function foodChestView(bot, ctx) {
  const now = Date.now()
  const peers = refreshPeerChests(bot, ctx, now)
  const scope = worldDimensionKey(bot)
  const own = new Map(), reads = new Map(), local = new Map(), positions = new Map()
  for (const p of ctx.chests || []) {
    const key = chestKeyOf(p)
    if (key === null) continue
    local.set(key, p)
    positions.set(key, p)
    if (p.foodScope === undefined || (scope && p.foodScope === scope)) {
      foodStock.addRead(own, p, now)
      foodStock.addRead(reads, p, now)
    }
  }
  for (const p of foodStock.read(bot, now).values()) foodStock.addRead(reads, p, now)
  const legacy = legacyFoodReads.get(ctx)
  if (legacy?.scope === scope) for (const p of legacy.stock.values()) foodStock.addRead(reads, p, now)
  for (const p of [...peers, ...reads.values()]) {
    const key = chestKeyOf(p)
    if (!positions.has(key)) positions.set(key, p)
  }
  const hope = (pos, wants) => {
    const key = chestKeyOf(pos)
    const failAt = local.get(key)?.failAt
    if (foodStock.recent(failAt, now) && !(own.get(key)?.at > failAt)) return 0
    try {
      const b = bot.blockAt(new Vec3(pos.x, pos.y, pos.z))
      if (typeof b?.name === 'string' && !['chest', 'trapped_chest', 'barrel'].includes(b.name)) return 0
    } catch (_) { /* no loaded observation */ }
    const observation = reads.get(key)
    return observation ? (Object.keys(observation.contents).some(wants) ? 2 : 0) : 1
  }
  const nearby = (seen, radius) => filterChests(bot, [...positions.values()], ctx.home?.chest, seen, radius)
  return { reads, own, hope, nearby }
}

// Own sightings plus peer sightings (qwyl), deduped, same near-first
// filter; nearbyChests is this one too (all chests are shared).
function nearbyChestsAll(bot, ctx, seen, radius, supplies = false) {
  try { refreshPeerChests(bot, ctx) } catch (_) { /* peers best-effort */ }
  try {
    const home = ctx?.home?.chest
    if (supplies) {
      const supply = require('../supply-chests')
      const view = supply.supplyView(ctx, [ctx?.castle?.siteChest, ...supply.localContainers(bot)], bot)
      const rows = new Set(view.values())
      rows.delete(view.get(chestKeyOf(home)))
      for (const k of seen || []) rows.delete(view.get(k))
      return filterChests(bot, [...rows], home, seen, radius)
    }
    const merged = new Map()
    for (const c of [...(ctx?.chests || []), ...(ctx?.peerChests || [])]) {
      const k = chestKeyOf(c)
      if (k && !merged.has(k)) merged.set(k, c)
    }
    return filterChests(bot, [...merged.values()], home, seen, radius)
  } catch (_) {
    return []
  }
}

// One log line per distinct decision (a trip re-runs every tick).
function logOnce(ctx, key, line) {
  try {
    if (ctx.storageLogKey === key) return
    ctx.storageLogKey = key
    console.log(line)
  } catch (_) { /* log best-effort */ }
}

// Deposit target (prod bot3: 20-min water walks to a far home chest with
// free chests beside the castle): the nearest remembered own chest that is
// nearer than the adopted home chest, not stamped full/failed lately, and
// not on an active castle site (castlefetch draws from those). Null = the
// home chest stays the target.
function storagePick(bot, ctx, prep = false) {
  try {
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return null
    const h = ctx.home && ctx.home.chest
    const hd = h ? Math.hypot(bp.x - h.x, bp.y - h.y, bp.z - h.z) : Infinity
    const hk = h ? chestKeyOf(h) : null
    const now = Date.now()
    const st = ctx.castle
    const active = siteCastleActive(ctx)
    let best = null
    for (const c of Array.isArray(ctx.chests) ? ctx.chests : []) {
      const k = chestKeyOf(c)
      if (k === null || (!prep && k === hk)) continue
      if (Number.isFinite(c.fullAt) && now - c.fullAt < CHEST_STALE_MS) continue
      if (Number.isFinite(c.failAt) && now - c.failAt < CHEST_STALE_MS) continue
      if (active && require('../castle').onSite(st, c, 0, 0)) continue
      const d = Math.hypot(bp.x - c.x, bp.y - c.y, bp.z - c.z)
      if (prep ? d > SITE_STORE_RADIUS : (!(d < hd) || (!h && d > SITE_STORE_RADIUS))) continue
      if (prep) {
        const name = blockNameAt(bot, c.x, c.y, c.z)
        if (name && !['chest', 'trapped_chest', 'barrel'].includes(name)) continue
      }
      if (!best || d < best.d) best = { c, d }
    }
    if (!best) return null
    logOnce(ctx, `deposit@${chestKeyOf(best.c)}`, `storage pick kind=deposit chest=${chestKeyOf(best.c)} dist=${Math.round(best.d)} (home dist=${Number.isFinite(hd) ? Math.round(hd) : 'none'})`)
    return best.c
  } catch (_) {
    return null
  }
}

function homeChestParked(bot, ctx) {
  const chest = ctx?.home?.chest
  if (!chest) return false
  const fullAt = ctx.chestFull ? (ctx.chestFullAt ?? 0) : -Infinity
  const sealedAt = Math.max(fullAt, ctx.chestErrorAt ?? -Infinity)
  if (sealedAt === -Infinity) return false
  if (Date.now() - sealedAt < CHEST_FULL_RETRY_MS) return true
  const p = bot?.entity?.position
  return !(p && typeof p.x === 'number' && Math.hypot(p.x - chest.x, p.y - chest.y, p.z - chest.z) <= REPROBE_RADIUS)
}

const CAPACITY_FAILURE = {
  gather: 'pack-full', forage: 'pack-full', reforest: 'pack-full',
  equip: 'equip-pack-full', castlefetch: 'castlefetch-pack-full',
}
const CAPACITY_BANK_MS = 90000
const CAPACITY_BANK_RETRY_MS = 120000

function hasSiteCapacityBank(bot, ctx) {
  if (siteMode(bot, ctx) && siteChestTodo(bot, ctx) !== 'none') return true
  if (!ctx.home?.built || !ctx.home.site) return false
  if (storagePick(bot, ctx) || (ctx.home.chest && !homeChestParked(bot, ctx))) return true
  if (ctx.home.chest) return false
  return chestTodo(bot, ctx, 0) === 'adopt' ||
    (fundedForChest(bot) && (countItems(bot, n => n === 'chest') > 0 || !!standingTable(bot, ctx)) &&
      chestTodo(bot, ctx, 8) === 'place')
}

function fieldSupplies(bot, ctx, step) {
  const output = step === 'gather' ? ctx.gather?.block?.name :
    step === 'forage' ? ctx.forage?.target?.drop : null
  return depositPlan(bot, ctx, true).filter(item => item.name !== output)
}

function fieldCapacityOptions(bot, ctx, step, skipChests, guarded) {
  try {
    return fieldOptions(bot, ctx, fieldSupplies(bot, ctx, step), skipChests, guarded)
  } catch (_) { return null }
}

function fundedPrepBank(bot, ctx, hold) {
  if (!prepBankHold(ctx, hold) || bot.inventory?.selectedItem) return null
  const carried = hold.prepFull && typeof bot.equip === 'function' && typeof bot.placeBlock === 'function' && carriedFieldChest(bot)
  const funding = carried ? null : fieldChestFunding(bot, fieldSupplies(bot, ctx, 'castlefetch'))
  if (!carried && !funding) return null
  const space = fieldSpace(bot, ctx)
  let field
  const approach = require('../castle-quarry').capacityBankApproach(bot, ctx, p => {
    field = fundedFieldStation(bot, ctx, p, funding, space)
    return !!field
  })
  if (!approach) return null
  field.stand = approach.approach.at(-1)
  field.world = approach.world
  return { field, offer: { ...approach, project: ctx.castle } }
}

function capacityBankRoute(bot, ctx, hold = acquireCapacity(ctx, 'stone')) {
  if (!ordinaryStorageWork(ctx) || Date.now() < (ctx.capacityBankRetryAt || 0)) return null
  if (!depositPlan(bot, ctx, true).length) return null
  // Reuse a nearby store before provisioning a new one or walking home.
  if (hold?.prepFull) {
    try {
      rememberChests(ctx, storageChests(bot, bot.entity.position, 16, 16))
    } catch (_) { /* use remembered chests when a local scan is unavailable */ }
  }
  const nearby = hold?.prepFull && storagePick(bot, ctx, true)
  if (nearby) return { site: true, nearby }
  if (hasSiteCapacityBank(bot, ctx)) return { site: true }
  // A full-pack bank skips chests an earlier trip found full, so it can provision a fresh one.
  const field = fieldCapacityOptions(bot, ctx, hold?.prepFull ? 'castle' : ctx.step, hold?.prepFull ? ctx.prepFullChestsFull : undefined, hold?.prepFull)
  return field ? { field } : fundedPrepBank(bot, ctx, hold)
}

function fallbackCapacityBank(bot, ctx, trip) {
  if (trip.field || trip.ready || !trip.site || bot.inventory?.selectedItem) return false
  const field = fieldCapacityOptions(bot, ctx, trip.step, trip.chests, trip.hold?.prepFull)
  const route = field ? { field } : fundedPrepBank(bot, ctx, trip.hold)
  if (!route) return false
  Object.assign(trip, route)
  trip.until = Date.now() + CAPACITY_BANK_MS
  ctx.capacityBankRetryAt = trip.until + CAPACITY_BANK_RETRY_MS
  ctx.stockpileHomeLatch = null
  ctx.stockpilePierced = false
  if (trip.goal && bot.pathfinder?.goal === trip.goal) clearGoal(bot, ctx)
  return true
}

function canBankCapacity(bot, ctx) { return !!capacityBankRoute(bot, ctx) }

// Either a direct quarry or a held material's acquire leg can fill its pack.
// The inventory wait is independent of the quarry's per-kind/site record.
function holdAcquireCapacity(ctx, kind, prepDrop, chest = false, prepSlots = 0) {
  if (!ctx.castleAcquirePack || ctx.castleAcquirePack.project !== ctx.castle) ctx.castleAcquirePack = { project: ctx.castle, kinds: {} }
  ctx.castleAcquirePack.kinds[kind] = { kind, project: ctx.castle, status: 'failed:castlefetch-pack-full',
    ...(prepDrop && { prepDrop }), ...(chest && { chest }), ...(prepSlots && { prepSlots }) }
}

function releaseAcquireCapacity(ctx, hold) {
  if (acquireCapacity(ctx, hold.kind) !== hold) return false
  delete ctx.castleAcquirePack.kinds[hold.kind]
  return true
}

function capacityFailure(step, status) {
  return Object.hasOwn(CAPACITY_FAILURE, step) && failReason(status) === CAPACITY_FAILURE[step]
}

function prepCapacityDemand(ctx) {
  const st = ctx?.castle
  return st?.fleetProject && st.phase === 'prep' && !st.parked &&
    ctx.castleWord?.word === 'blocked' && ctx.castleWord.prepSupply
}

function prepBankHold(ctx, hold) {
  if (hold?.prepFull) return hold.project === ctx.castle && ctx.castle.phase === 'prep' && !ctx.castle.parked
  return !!hold?.prepDrop && prepCapacityDemand(ctx) && hold === acquireCapacity(ctx, 'stone')
}

function currentCapacityBank(ctx) {
  const trip = ctx?.capacityBank
  if (!trip || ctx.step !== 'stockpile' || stepGen(ctx) !== trip.gen || !ordinaryStorageWork(ctx)) return null
  const { hold } = trip
  if (hold?.prepFull) {
    if (!prepBankHold(ctx, hold)) return null
  } else {
    if (hold?.project && (hold.project !== ctx.castle || ctx.castle.parked || (hold.prepDrop ? !prepCapacityDemand(ctx) : ctx.castleWord?.kind !== hold.kind))) return null
    if (trip.field?.funding && !trip.ready && hold !== acquireCapacity(ctx, 'stone')) return null
  }
  return trip
}

function capacityBankWalk(bot, ctx) {
  const goal = currentCapacityBank(ctx)?.goal
  return !!goal && bot.pathfinder?.goal === goal
}

function startCapacityBank(bot, ctx, step, hold, route) {
  ctx.capacityBank = { ...route, step, hold, gen: stepGen(ctx), until: Date.now() + CAPACITY_BANK_MS,
    slots: capacitySlots(bot), chests: new Set() }
  ctx.capacityBankRetryAt = Date.now() + CAPACITY_BANK_RETRY_MS
}

function cancelCapacityBank(bot, ctx, reason = 'capacity-banking-interrupted') {
  const trip = ctx?.capacityBank
  if (!trip) return
  if (ctx.stepStatus === 'running' && ctx.step === 'stockpile') stepFailed(ctx, reason, trip.gen)
  ctx.capacityBank = null
  ctx.stockpileHomeLatch = null
  ctx.stockpilePierced = false
  if (trip.goal && bot.pathfinder?.goal === trip.goal) clearGoal(bot, ctx)
}

function rearmCapacityWork(ctx, trip) {
  const { step, hold } = trip
  if (hold?.prepFull) return prepBankHold(ctx, hold)
  if (hold?.project) return releaseAcquireCapacity(ctx, hold)
  if (ctx.stepFail?.[step] !== hold) return false
  if (step === 'castlefetch' && hold.kind && hold.kinds) {
    delete hold.kinds[hold.kind]
    if (Object.keys(hold.kinds).length || hold.counts || hold.parked) {
      // Keep any unrelated per-kind cooldowns and day-park entries. The
      // headline belongs to the capacity failure we are retiring.
      delete hold.kind
      delete hold.status
    } else delete ctx.stepFail[step]
  } else delete ctx.stepFail[step]
  if (step === 'gather' && capacityFailure(step, ctx.gather?.final)) ctx.gather.final = null
  return true
}

function observeCapacityDeposit(bot, ctx, trip, banked) {
  if (!trip || currentCapacityBank(ctx) !== trip || banked <= 0) return
  const slots = capacitySlots(bot)
  // A smaller verified haul is useful too if there is no more surplus or space.
  if (!capacityRoom(bot, ctx, trip) && !(trip.hold.prepFull && slots > 2 && slots > trip.slots)) return
  trip.ready = rearmCapacityWork(ctx, trip)
  if (trip.ready) {
    ctx.capacityBankRetryAt = 0
    console.log(`stockpile capacity resumed step=${trip.step} slots=${trip.slots}->${slots}`)
  }
}

async function withBankChest(bot, ctx, fn, at, valid, planOf) {
  if (!valid) return bankWithLeaves(bot, ctx, fn, at, planOf)
  ctx.capacityBankWindow = true
  try {
    return await withChest(bot, ctx, fn, at, valid)
  } finally {
    ctx.capacityBankWindow = false
  }
}

async function capacityDeposit(bot, window, type, requested, verify = false) {
  if (window.selectedItem) throw new Error('occupied chest cursor')
  const { slots, inventoryStart, inventoryEnd } = window
  if (!Array.isArray(slots) || !Number.isInteger(inventoryStart) || !Number.isInteger(inventoryEnd)) return 0
  const source = slots.findIndex((item, i) => i >= inventoryStart && i < inventoryEnd && item?.type === type)
  const item = slots[source]
  if (!item || !(item.count > 0) || !(item.stackSize > 0)) return 0
  const capacity = chestCapacity(window, item, item.stackSize)
  const amount = Math.min(requested, item.count, capacity)
  if (amount <= 0) return 0
  const count = (rows, start, end) => rows.slice(start, end).reduce((n, stack) =>
    n + (stack?.type === type ? stack.count : 0), 0)
  const inChest = verify && count(slots, 0, inventoryStart)
  const inPack = verify && count(slots, inventoryStart, inventoryEnd)
  try {
    await window.deposit(type, item.metadata, amount, item.nbt)
    if (verify) {
      const observed = window.slots
      return Math.max(0, Math.min(amount, count(observed, 0, inventoryStart) - inChest,
        inPack - count(observed, inventoryStart, inventoryEnd)))
    }
    return amount
  } catch (error) {
    // The bridge picks up the source before noticing a refused destination.
    // Return the cursor to a player slot without its outside-drop fallback.
    await restoreStorageCursor(bot, window, source)
    if (window.selectedItem) throw error
    return 0
  }
}

function fieldBank(bot, ctx, trip) {
  if (ctx.stockpileInFlight) return
  if (bot.currentWindow) { stepFailed(ctx, 'capacity-field-window', trip.gen); return }
  const field = trip.field
  field.buffered = pendingFieldBuffer(bot)
  const guarded = Number.isSafeInteger(field.floor)
  const owned = () => currentCapacityBank(ctx) === trip && Date.now() < trip.until
  const active = () => owned() && (!guarded || (ctx.body?.owner === 'work' && fundedStandOpen(bot, ctx, field)))
  const supplies = () => fieldSupplies(bot, ctx, trip.step)
  const rememberChest = at => rememberChests(ctx, [at])
  if (!active()) { stepFailed(ctx, 'capacity-field-route', trip.gen); return }
  let banked = 0
  const deposit = async at => {
    const usable = () => active() && fieldChestUsable(bot, ctx, at) &&
      (!trip.hold?.prepFull || fieldSpace(bot, ctx)(bot, at, [-1, 0, 1]))
    if (!usable()) return
    let unresolved = false, full = false
    await withChest(bot, ctx, async window => {
      try {
        // Only an opened window with no room for any surplus marks the chest full.
        full = !!trip.hold?.prepFull && Array.isArray(window.slots) &&
          supplies().every(item => chestCapacity(window, item, item.stackSize || 64) === 0)
        for (const item of supplies()) {
          if (!usable() || (banked && capacityRoom(bot, ctx, trip, Number(!!field.buffered)))) break
          const type = bot.registry.itemsByName?.[item.name]?.id
          if (Number.isInteger(type)) banked += await capacityDeposit(bot, window, type, item.count, true)
        }
      } finally {
        unresolved = !!window.selectedItem
      }
    }, at, usable)
    if (unresolved) throw new Error('occupied chest cursor')
    if (full) (ctx.prepFullChestsFull ||= new Set()).add(String(at))
    if (banked && active()) await require('./craft').syncInventory(bot)
  }
  ctx.stockpileInFlight = ctx.capacityBankWindow = true
  void (async () => {
    try {
      for (const at of field.chests) {
        if (!active() || capacityRoom(bot, ctx, trip)) break
        await deposit(at)
      }
      if (active() && !capacityRoom(bot, ctx, trip) && field.spot &&
          await provisionFieldChest(bot, ctx, field.spot, supplies, active, field, rememberChest)) {
        if (!guarded) rememberChest(field.spot)
        // The buffered stack may be the only depositable surplus.
        if (active() && field.buffered && await restoreBankBuffer(bot, field.buffered)) field.buffered = null
        if (active()) await deposit(field.spot)
      }
    } finally {
      if (!await restoreBankBuffer(bot, field.buffered)) throw new Error('field storage buffer remains in off-hand')
    }
  })().then(() => {
    if (!owned()) return
    observeCapacityDeposit(bot, ctx, trip, banked)
    if (trip.ready) stepDone(ctx, trip.gen)
    else stepFailed(ctx, 'capacity-field-insufficient', trip.gen)
  }).catch(error => {
    if (owned()) {
      console.log(`stockpile field storage failed step=${trip.step} reason=${error?.message || 'unknown'}`)
      stepFailed(ctx, 'capacity-field-storage', trip.gen)
    }
  }).finally(() => { ctx.stockpileInFlight = ctx.capacityBankWindow = false })
}

// Stock lookup: the nearest known chest (home, own or peer sightings,
// radius) whose last read holds an item wants(name) accepts. Own reads
// shadow peer snapshots (nearbyChestsAll order). Logs the hit once.
function stockHit(bot, ctx, wants, radius = NEARBY_CHEST_RADIUS) {
  try {
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return null
    const h = ctx.home && ctx.home.chest
    const hk = h ? chestKeyOf(h) : null
    const he = hk && Array.isArray(ctx.chests) ? ctx.chests.find((c) => chestKeyOf(c) === hk) : null
    const list = nearbyChestsAll(bot, ctx, [], radius)
    if (he && Math.hypot(bp.x - he.x, bp.y - he.y, bp.z - he.z) <= radius) list.push(he)
    let best = null
    for (const c of list) {
      if (!c || !c.contents) continue
      let n = 0
      let item = null
      for (const [k, v] of Object.entries(c.contents)) if (typeof v === 'number' && v > 0 && wants(k)) { n += v; item = item || k }
      if (n <= 0) continue
      const d = Math.hypot(bp.x - c.x, bp.y - c.y, bp.z - c.z)
      if (!best || d < best.d) best = { c, d, n, item }
    }
    if (!best) return null
    logOnce(ctx, `stock@${best.item}@${chestKeyOf(best.c)}`, `stock hit item=${best.item} chest=${chestKeyOf(best.c)} n=${best.n}`)
    return best.c
  } catch (_) {
    return null
  }
}

// Withdraw up to count of the first edible in the adopted chest (or the
// explicit chest at `at` — the all-chests lookup).
// { got, name } — name null when nothing edible came out.
// wants (name => bool, food-recovery's run predicate): a last-resort item
// (rotten flesh) is taken only when no EDIBLE_FOODS stack is in the window.
async function withdrawEdible(bot, ctx, count, at = null, valid = null, wants = null) {
  const edible = edibles()
  try {
    const res = await withChest(bot, ctx, async (window) => {
      const stacks = typeof window.containerItems === 'function' ? window.containerItems() : null
      if (!Array.isArray(stacks)) return { got: 0, name: null, status: valid ? 'unknown' : 'ok' }
      const find = (f) => stacks.find((s) => s && typeof s.name === 'string' && f(s.name))
      const wanted = (n) => typeof wants === 'function' && wants(n)
      // good food, then wheat (bread), then whatever else wants allows (rotten flesh)
      const first = find((n) => edible.has(n)) || find((n) => n === 'wheat' && wanted(n)) || find(wanted)
      // A bridge withdrawal requires a free slot even for one meal. Bank
      // one surplus mining stack for food or a blocked bread craft.
      const recovery = ctx?.foodRecovery
      const bake = !first && recovery?.bread?.item === 'bread' && !recovery.breadBanked &&
        bot.inventory.items().some(s => s.name === 'wheat' && s.count >= 3)
      if (valid && valid() && ctx.step === 'foodRecovery' && process.env.BOT_BODY === 'baritone' &&
          (edible.has(first?.name) || first?.name === 'wheat' || bake) && count > 0 && bot.inventory.emptySlotCount?.() === 0 &&
          [27, 54].includes(window.inventoryStart) && stacks.length < window.inventoryStart &&
          !ctx.gearFinished?.cobblestone && Array.isArray(window.slots)) {
        const stone = window.slots.slice(window.inventoryStart, window.inventoryEnd)
          .filter(s => s?.name === 'cobblestone')
        if (stone.length >= 3 && stone.every(s => !s.nbt) && stone.slice(1).reduce((n, s) => n + s.count, 0) >= 128) {
          const moved = await capacityDeposit(bot, window, stone[0].type, stone[0].count, true)
          if (moved && bake && valid() && ctx.foodRecovery === recovery) recovery.breadBanked = true
          if (moved) console.log(`food recovery bank cobblestone=${moved}`)
        }
      }
      // dry (h0lo.26): a verified read with nothing any diet could eat or bake (food, wheat, last-resort flesh)
      if (!first) return { got: 0, name: null, ...(window.inventoryStart === 54 ? { double: true } : {}), dry: !find((n) => edible.has(n) || n === 'wheat' || n === require('../reflexes').LAST_RESORT) }
      let want = first.name === 'wheat' ? Math.max(3, count * 3) : count // 3 wheat per bread
      let got = 0
      for (const s of stacks) {
        if (valid && !valid()) break
        if (want <= 0) break
        if (!s || s.name !== first.name) continue
        const take = Math.min(typeof s.count === 'number' ? s.count : 1, want)
        if (take <= 0) continue
        // a failed withdraw (full pack, window desync) keeps what already came out
        try { await window.withdraw(s.type, s.metadata, take) } catch (e) { return { got, name: first.name, why: (e && e.message) || 'withdraw' } }
        want -= take
        got += take
      }
      return { got, name: first.name }
    }, at, valid)
    if (valid) {
      if (res && res.status === 'ok') return { ...res.value, outcome: res.value && res.value.status === 'unknown' ? 'unknown' : res.value && res.value.got > 0 ? 'withdrawn' : res.value && res.value.why ? 'error' : 'empty' }
      return { got: 0, name: null, outcome: (res && res.status) || 'error', why: res && res.why }
    }
    return res && res.status === 'ok' ? res.value : { got: 0, name: null }
  } catch (_) {
    return valid ? { got: 0, name: null, outcome: 'error' } : { got: 0, name: null }
  }
}

// Castle-site storage (vmzq.39): when the castle stands far from home the
// pack banks at the site, not across the map. Adopt-on-sight like the home
// chest (any chest outside the footprint and off the door path), else place
// new (a single, doubled when full) in the stow ring. Placement never sits
// in the footprint (blueprint.inFootprint) or on the door path, and never
// on protected blocks.
const SITE_STORE_RADIUS = 64 // near-site banking range (the task radius)
const SITE_CHEST_RADIUS = 16 // adopt-on-sight range around the site centre
function siteCastleActive(ctx) {
  try {
    const st = ctx && ctx.castle
    return !!(st && st.site && typeof st.site.x === 'number' && !st.parked && st.phase !== 'complete')
  } catch (_) {
    return false
  }
}
// Castle bank (g0z.27): a complete castle banks the leftover BOM into its
// plan chest cell (prod: a 36/36 pack of planks/cobble after 'castle done'
// failed every side step). Live on every tick, so a restart with a
// complete castle banks too. The plan cell, not any footprint chest; a
// standing chest only (unloaded or a hole reads null); full parks it for
// the session (no second chest in v1). ponytail: the park lifts on restart
// only — re-arm on an emptied chest when the owner asks for it.
// Kept as a function of the chest cell so g0z.9b can point home at it.
function castleBankAt(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    if (!st || !st.site || typeof st.site.x !== 'number' || st.parked || st.phase !== 'complete') return null
    if (ctx.castleBankFull) return null
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number' || distXZ(bp, siteCentre(st)) > SITE_STORE_RADIUS) return null
    const c = require('../castle').absPlan(st.site, st.rot, st.blueprintVersion).cells.find((o) => o.kind === 'chest')
    if (!c || blockNameAt(bot, c.x, c.y, c.z) !== 'chest') return null
    return new Vec3(c.x, c.y, c.z)
  } catch (_) {
    return null
  }
}
// The bank keeps one bed (the spawn bed sitebed re-places) on top of the
// depositPlan kit — the stockpile keep banks beds once none are owed.
function bankPlan(bot, ctx) {
  const plan = depositPlan(bot, ctx)
  let beds = 0
  for (const i of invItems(bot)) if (i && typeof i.name === 'string' && i.name.endsWith('_bed')) beds += typeof i.count === 'number' ? i.count : 1
  let planned = 0
  for (const p of plan) if (p.name.endsWith('_bed')) planned += p.count
  if (beds === 0 || planned < beds) return plan
  const out = []
  let kept = false
  for (const p of plan) {
    if (!kept && p.name.endsWith('_bed')) {
      kept = true
      if (p.count > 1) out.push({ name: p.name, count: p.count - 1 })
      continue
    }
    out.push(p)
  }
  return out
}
function siteCentre(st) {
  try {
    const dims = require('../castle').siteDimensions(st.rot | 0, st.blueprintVersion)
    return { x: st.site.x + dims.w / 2, z: st.site.z + dims.d / 2 }
  } catch (_) {
    return { x: st.site.x, z: st.site.z }
  }
}
function distXZ(a, b) {
  try {
    return Math.hypot(a.x - b.x, a.z - b.z)
  } catch (_) {
    return Infinity
  }
}
// g0z.60: a bank of castle material ("<n> <name>" lines) re-arms the
// castlefetch bank draw (its dry marks); coal or dirt leave them alone.
// qwyl 02-after-fix major: the bank also drops the post-draw snapshots —
// the chest now holds a kind the last open did not see, so pickChest must
// re-walk it instead of skipping it on the stale snapshot until the TTL.
function rearmCastleDraw(ctx, names) {
  try {
    const castle = require('./castle')
    if (names.some((s) => castle.isMaterial(String(s).split(' ').pop(), ctx.castle))) {
      // qwyl 03-after-fix major: only the home/site chests ever receive
      // this bot's deposits — drop just their keys, remembered and peer
      // sightings keep their entries to the 10-min TTL.
      const own = new Set()
      for (const c of [ctx && ctx.home && ctx.home.chest, ctx && ctx.castle && ctx.castle.siteChest]) {
        if (c && typeof c.x === 'number' && typeof c.y === 'number' && typeof c.z === 'number') {
          own.add(`${c.x},${c.y},${c.z}`)
          const floored = chestKeyOf(c)
          if (floored) own.add(floored)
        }
      }
      if (ctx.castleChestState) {
        for (const k of own) delete ctx.castleChestState[k]
        if (Object.keys(ctx.castleChestState).length === 0) ctx.castleChestState = null
      }
      if (ctx.castleChestDry) {
        for (const key of Object.keys(ctx.castleChestDry)) {
          const at = key.slice(key.lastIndexOf('@') + 1)
          if (own.has(at)) delete ctx.castleChestDry[key]
        }
        if (Object.keys(ctx.castleChestDry).length === 0) ctx.castleChestDry = null
      }
      // A deposit restocks our own chests: their barren marks lapse at once.
      for (const key of Object.keys(ctx.castleChestBarren || {})) if (own.has(key.slice(key.lastIndexOf('@') + 1))) delete ctx.castleChestBarren[key]
    }
  } catch (_) { /* marks lapse on their own (CHEST_DRY_MS) */ }
}
// True when site banking owns the tick: an active castle, the body near
// the site, and home unavailable (unbuilt) or far (the home leash would
// veto). Near home the home chest wins (existing storage, tested).
function siteMode(bot, ctx) {
  try {
    if (!siteCastleActive(ctx)) {
      if (!castleBankAt(bot, ctx)) return false
    } else if (siteParked(bot, ctx)) return false
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return false
    if (distXZ(bp, siteCentre(ctx.castle)) > SITE_STORE_RADIUS) return false
    const h = ctx && ctx.home && ctx.home.site
    if (!ctx || !ctx.home || ctx.home.built !== true) return true
    if (!h || typeof h.x !== 'number') return true
    return distXZ(bp, h) > SITE_STORE_RADIUS
  } catch (_) {
    return false
  }
}
// Standing site chest: any chest within adopt range, outside the footprint
// and off the door path, nearest first. The owner's in-footprint castle
// chest is never storage (castlefetch withdraws from it, never deposits).
function findSiteChest(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    if (!st || !st.site) return null
    const blueprint = require('../castle')
    const castleMod = require('./castle')
    const e = bot.registry && bot.registry.blocksByName && bot.registry.blocksByName.chest
    if (!e || typeof bot.findBlocks !== 'function') return null
    const c = siteCentre(st)
    const cy = typeof st.site.y === 'number' ? st.site.y : 64
    let hits = []
    try {
      hits = bot.findBlocks({ point: new Vec3(c.x, cy, c.z), matching: e.id, maxDistance: SITE_CHEST_RADIUS, count: 16 }) || []
    } catch (_) { hits = [] }
    let best = null
    for (const h of hits) {
      if (!h || typeof h.x !== 'number') continue
      try {
        if (blueprint.inFootprint(st, h)) continue
        if (castleMod.onDoorPath(st, h.x, h.z)) continue
      } catch (_) { continue }
      const d = Math.hypot(h.x - c.x, h.z - c.z)
      if (!best || d < best.d) best = { x: h.x, y: h.y, z: h.z, d }
    }
    return best ? { x: best.x, y: best.y, z: best.z } : null
  } catch (_) {
    return null
  }
}
// What the site branch can do: 'store' into the adopted chest, 'adopt' a
// standing one, 'place' a new single when funded (a chest item or 8
// same-wood planks) and the stow ring has room, else 'none'. The menu
// gates on this so an unready bot never preempts a castle leg to fail.
function siteChestTodo(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    if (!st) return 'none'
    if (castleBankAt(bot, ctx)) return 'store'
    if (st.siteChest && typeof st.siteChest.x === 'number') return 'store'
    if (findSiteChest(bot, ctx)) return 'adopt'
    if (countItems(bot, (n) => n === 'chest') <= 0) {
      if (!chestPlanks(invItems(bot))) return 'none'
      // The site craft needs a table within reach: placeChest's noFarTable
      // fails past 32, so planks alone must not read 'place' — the menu
      // would preempt a castle leg to fail at once (revmux 01-review-b).
      try {
        if (!tableWithin(bot, ctx, 32)) return 'none'
      } catch (_) { return 'none' }
    }
    try {
      if (!require('./castle').stowSpot(bot, st, null)) return 'none'
    } catch (_) { return 'none' }
    return 'place'
  } catch (_) {
    return 'none'
  }
}
// Adjacent double cell for a chest (vmzq.39): the 4 side neighbours in
// fixed order, first air (or clearable flora) with solid non-protected
// ground below, air above for the lid, outside the footprint and off the
// door path when a castle stands. Null when the chest is already doubled
// on every side or nothing qualifies. Pure scan (blockAt reads only).
function doubleSpot(bot, ctx, chestPos) {
  try {
    if (!chestPos || typeof chestPos.x !== 'number') return null
    const st = ctx && ctx.castle && ctx.castle.site ? ctx.castle : null
    let blueprint = null
    let castleMod = null
    try { blueprint = require('../castle') } catch (_) { blueprint = null }
    try { castleMod = require('./castle') } catch (_) { castleMod = null }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = chestPos.x + dx
      const y = chestPos.y
      const z = chestPos.z + dz
      const at = blockNameAt(bot, x, y, z)
      if (at === null) continue // unknown: not decidable, try the next side
      if (at === 'chest') continue // already doubled here
      if (at !== 'air' && at !== 'cave_air' && !CLEAR_FLORA.has(at)) continue
      if (st && blueprint && castleMod) {
        try {
          if (blueprint.inFootprint(st, { x, y, z })) continue
          if (castleMod.onDoorPath(st, x, z)) continue
        } catch (_) { continue }
      }
      const above = blockNameAt(bot, x, y + 1, z)
      if (above !== 'air' && above !== 'cave_air') continue
      if (require('./placesafe').blocksAccess(bot, x, y, z)) continue
      let below = null
      try { below = bot.blockAt(new Vec3(x, y - 1, z)) } catch (_) { below = null }
      if (!below || below.boundingBox !== 'block') continue
      try {
        const { isLiquidName } = require('./flat')
        if (isLiquidName(below.name)) continue
      } catch (_) { /* not liquid */ }
      try {
        if (isInteractRef(below.name)) continue
      } catch (_) { /* not interactive */ }
      try {
        if (protectedReason(bot, below, ctx || {})) continue
      } catch (_) { continue }
      if (at !== 'air' && at !== 'cave_air') {
        // Clearable flora: the placer digs it first — must be breakable.
        let cell = null
        try { cell = bot.blockAt(new Vec3(x, y, z)) } catch (_) { cell = null }
        try {
          if (!cell || !canBreak(bot, cell, ctx || {})) continue
        } catch (_) { continue }
      }
      return { x, y, z }
    }
    return null
  } catch (_) {
    return null
  }
}
// Site full park (the home chestParked mirror): a site chest that took
// nothing parks for CHEST_FULL_RETRY_MS; expired parks re-arm only near
// the site, never from across the map.
function siteParked(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    const c = st && st.siteChest
    if (!c || typeof c.x !== 'number') return false
    const at = ctx ? ctx.siteChestFullAt : null
    if (at == null) return false
    if (Date.now() - at < CHEST_FULL_RETRY_MS) return true
    const bp = bot && bot.entity && bot.entity.position
    return !(bp && typeof bp.x === 'number' &&
      Math.hypot(bp.x - c.x, bp.y - c.y, bp.z - c.z) <= REPROBE_RADIUS)
  } catch (_) {
    return false
  }
}

// Pending-double state (revmux 01-review-b major 1): the full branch
// issued a multi-tick place, so the next tick must resume it instead of
// re-issuing the deposit goal over it. 'landed' (a chest now) and 'shut'
// (no longer air/flora — something else took the cell) drop the pending
// and the deposit proceeds; a double that still takes nothing parks via
// the expanded flag, never loops. Unknown (dark chunk) reads open:
// placeChest walks in, or fails bounded like any far leg.
function doublePending(bot, pending) {
  let at = null
  try { at = blockNameAt(bot, pending.x, pending.y, pending.z) } catch (_) { at = null }
  if (at === 'chest') return 'landed'
  if (at === null || at === 'air' || at === 'cave_air') return 'open'
  try { if (CLEAR_FLORA.has(at)) return 'open' } catch (_) { /* not flora */ }
  return 'shut'
}

// A banked pack re-arms a pack-full fetch leg (vmzq.39): the hold exists
// because the dig had no room, and room is what banking just made —
// retrying now resumes in seconds, not after the 5-min bound. Only the
// pack-full fail clears; any other failure keeps its hold.
function clearPackFullHold(ctx) {
  try {
    const sf = ctx && ctx.stepFail && ctx.stepFail.castlefetch
    if (!capacityFailure('castlefetch', sf?.status)) return
    if (process.env.BOT_BODY === 'baritone') rearmCapacityWork(ctx, { step: 'castlefetch', hold: sf })
    else delete ctx.stepFail.castlefetch
  } catch (_) { /* hold best-effort */ }
}

// First verified-standing table (h9z): a ghost home claim must not shadow
// the standing roadside table (craft.js pattern). Shared by placeChest and
// siteChestTodo — one scan, so the menu never promises a craft the step
// cannot start (revmux 01-review-b major 3).
function standingTable(bot, ctx) {
  const cands = [ctx && ctx.home && ctx.home.table, ctx && ctx.claimedTable]
  for (const cand of cands) {
    if (!cand || typeof cand.x !== 'number') continue
    try {
      const b = bot.blockAt && bot.blockAt(new Vec3(cand.x, cand.y, cand.z))
      if (b && b.name === 'crafting_table') return cand
    } catch (_) { /* unreadable: try the next claim */ }
  }
  return null
}

// A verified-standing table within maxD (XZ) of the body.
function tableWithin(bot, ctx, maxD) {
  try {
    const t = standingTable(bot, ctx)
    if (!t) return false
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return false
    return Math.hypot(bp.x - t.x, bp.z - t.z) <= maxD
  } catch (_) {
    return false
  }
}

// A double is armed only when placeChest can plausibly start it (revmux
// 02-after-fix major 2): a chest item places anywhere, while the planks
// craft needs a table — within 32 at the site (noFarTable fails past it),
// merely standing at home (the walk is the home branch's own leg).
function doubleArmed(bot, ctx, site) {
  try {
    if (!fundedForChest(bot)) return false
    if (countItems(bot, (n) => n === 'chest') > 0) return true
    return site ? tableWithin(bot, ctx, 32) : !!standingTable(bot, ctx)
  } catch (_) {
    return false
  }
}

// Funded for a new chest: a chest item, or 8 same-wood planks to craft one
// (the table check rides with placeChest — site passes noFarTable).
function fundedForChest(bot) {
  try {
    if (countItems(bot, (n) => n === 'chest') > 0) return true
    const perWood = {}
    for (const i of invItems(bot)) {
      if (!i || typeof i.name !== 'string' || !i.name.endsWith('_planks')) continue
      perWood[i.name] = (perWood[i.name] || 0) + (typeof i.count === 'number' ? i.count : 1)
    }
    for (const n of Object.values(perWood)) if (n >= 8) return true
    return false
  } catch (_) {
    return false
  }
}

// Site banking (vmzq.39): the home branch mirror for ctx.castle.siteChest.
// Adopt-on-sight, else place a single in the stow ring; a full chest
// doubles (adjacent, one expansion per fill), else a new single nearby,
// else the site parks and the haul rides to the owner when one is online.
function stockpileSite(bot, ctx, bp) {
  const st = ctx && ctx.castle
  if (!st || !st.site) {
    fail(ctx, 'no-home')
    return
  }
  // Castle bank (g0z.27): the plan chest is the target — no adopt, no
  // place, no double; the deposit below is shared.
  const bankAt = castleBankAt(bot, ctx)
  if (!bankAt && !st.siteChest) {
    let found = null
    try { found = findSiteChest(bot, ctx) } catch (_) { found = null }
    if (found) {
      siteAdopted(ctx, found)
    } else {
      let spot = null
      try {
        if (siteChestTodo(bot, ctx) === 'place') spot = require('./castle').stowSpot(bot, st, null)
      } catch (_) { spot = null }
      if (spot) {
        placeChest(bot, ctx, spot, bp, { adopt: 'site', goalPrefix: 'stockpile-site-place', sayPlaced: 'placed the site chest', noFarTable: true })
        return
      }
      if (offerHaul(bot, ctx)) say(bot, 'no room for a site chest — bringing the surplus to you')
      fail(ctx, 'no-spot')
      return
    }
  }
  let c = bankAt || st.siteChest
  let at = null
  try { at = blockNameAt(bot, c.x, c.y, c.z) } catch (_) { at = null }
  if (at === null) {
    const key = `stockpile-site:${c.x},${c.y},${c.z}`
    if (key !== ctx.lastGoalKey) {
      try { bot.pathfinder.setGoal(new goals.GoalNear(c.x, c.y, c.z, 2), false) } catch (_) { /* retry next tick */ }
      ctx.lastGoalKey = key
      return
    }
    let moving = false
    try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
    if (moving) return
    if (!nearPos(bot, c, INTERACT_REACH)) {
      if (!farStalled(ctx, key)) return
      fail(ctx, 'far')
      return
    }
    return
  }
  if (at !== 'chest') {
    st.siteChest = null
    ctx.siteDouble = null // the double's neighbour is gone too
    ctx.stepStatus = 'running'
    stockpileSite(bot, ctx, bp)
    return
  }
  const planOf = bankAt ? bankPlan : depositPlan
  const plan = planOf(bot, ctx)
  if (plan.length === 0) {
    ctx.siteDouble = null
    ctx.stockpileHomeLatch = null // trip over
    stepDone(ctx)
    return
  }
  // Pending double first: resume the multi-tick place, never the deposit
  // goal over it (doublePending above).
  if (!bankAt && ctx.siteDouble && typeof ctx.siteDouble.x === 'number') {
    const st8 = doublePending(bot, ctx.siteDouble)
    if (st8 === 'open') {
      placeChest(bot, ctx, ctx.siteDouble, bp, { adopt: 'none', goalPrefix: 'stockpile-site-double', sayPlaced: 'doubled the site chest', noFarTable: true, pendingKey: 'siteDouble' })
      return
    }
    if (st8 === 'landed') {
      // The fresh half becomes the chest (revmux 02-after-fix major 4):
      // merged or a lone single, it holds the new room — the facing the
      // place landed with no longer matters. This fill's expansion is
      // spent, so a still-full double parks instead of fielding chests.
      siteAdopted(ctx, ctx.siteDouble)
      ctx.siteExpanded = true
      c = st.siteChest
    }
    ctx.siteDouble = null // shut: the deposit below decides
  }
  const key = `stockpile-site:${c.x},${c.y},${c.z}`
  if (key !== ctx.lastGoalKey) {
    try { bot.pathfinder.setGoal(new goals.GoalNear(c.x, c.y, c.z, 2), false) } catch (_) { /* retry next tick */ }
    ctx.lastGoalKey = key
    return
  }
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (moving) return
  if (!nearPos(bot, c, INTERACT_REACH)) {
    if (!farStalled(ctx, key)) return
    fail(ctx, 'far')
    return
  }
  const trip = currentCapacityBank(ctx)
  if (!trip && sharedCompostBeforeBank(bot, ctx, c, planOf)) return
  const valid = trip && (() => currentCapacityBank(ctx) === trip && Date.now() < trip.until)
  if (trip) trip.chests.add(String(new Vec3(c.x, c.y, c.z)))
  ctx.stockpileInFlight = true
  void (async () => {
    try {
      let before = 0
      const names = []
      let banked = 0
      const res = await withBankChest(bot, ctx, async (window) => {
        for (const p of planOf(bot, ctx)) {
          before += p.count
          if (valid && (!valid() || (trip.hold.prepFull && banked && capacityRoom(bot, ctx, trip)))) break
          const entry = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[p.name]
          const type = entry && typeof entry.id === 'number' ? entry.id : null
          if (type == null) continue
          try {
            const moved = trip ? await capacityDeposit(bot, window, type, p.count, trip.hold?.prepFull) : p.count
            if (!trip) await window.deposit(type, null, moved)
            if (moved > 0) { banked += moved; names.push(`${moved} ${p.name}`) }
          } catch (error) {
            if (trip) throw error
            // Legacy stockpile tries the remaining kinds.
          }
        }
        return true
      }, c, valid, planOf)
      if (valid && valid() && banked > 0) await require('./craft').syncInventory(bot)
      if (banked && pendingFieldBuffer(bot)) await restoreBankBuffer(bot)
      ctx.stockpileInFlight = false
      if (res?.status === 'cancelled' || (valid && !valid())) return
      if (!res || res.status === 'gone') {
        if (!bankAt) st.siteChest = null // a gone castle chest: castleBankAt reads null next tick
        ctx.siteDouble = null
        ctx.stepStatus = 'running'
        ctx.lastGoalKey = null
        return
      }
      if (res.status === 'unknown') {
        ctx.stepStatus = 'running'
        ctx.lastGoalKey = null
        return
      }
      if (res.status === 'error') {
        // A lid that will not open says nothing about fullness: the bank
        // stays armed, failHolds parks the step (revmux 01 major).
        if (!bankAt) ctx.siteChestFullAt = Date.now()
        fail(ctx, 'deposit')
        return
      }
      if (banked > 0) {
        ctx.siteChestFullAt = null
        rearmCastleDraw(ctx, names)
        ctx.siteExpanded = false
        if (trip) observeCapacityDeposit(bot, ctx, trip, banked)
        else if (process.env.BOT_BODY !== 'baritone' || !packFull(bot, ctx)) clearPackFullHold(ctx)
        // The summary once per session (revmux 01 minor): later banks are
        // plain stockpile lines, not a fresh completion event.
        if (bankAt && !ctx.castleBankSaid) {
          ctx.castleBankSaid = true
          say(bot, `castle done at ${st.site.x} ${st.site.y} ${st.site.z}, ${banked} items banked in the castle chest`)
        } else say(bot, `stockpiled ${names.join(', ')}`)
      }
      if (bankAt && before > 0 && banked === 0) {
        ctx.castleBankFull = true
        say(bot, 'the castle chest is full')
        if (offerHaul(bot, ctx)) say(bot, 'bringing the surplus to you instead')
      } else if (before > 0 && banked === 0) {
        // Full: double once per fill (adjacent halves share one window),
        // then the site parks. The next run retries after the owner
        // empties it; a doubled chest that still takes nothing is parked,
        // never expanded into a chest field.
        if (!ctx.siteExpanded && doubleArmed(bot, ctx, true)) {
          let dbl = null
          try { dbl = doubleSpot(bot, ctx, c) } catch (_) { dbl = null }
          if (dbl) {
            ctx.siteExpanded = true
            ctx.siteDouble = dbl // pending: the deposit path resumes it (below)
            ctx.lastGoalKey = null
            ctx.stepStatus = 'running'
            placeChest(bot, ctx, dbl, bp, { adopt: 'none', goalPrefix: 'stockpile-site-double', sayPlaced: 'doubled the site chest', noFarTable: true, pendingKey: 'siteDouble' })
            return
          }
        }
        ctx.siteChestFullAt = Date.now()
        say(bot, 'the site chest is full')
        if (offerHaul(bot, ctx)) say(bot, 'bringing the surplus to you instead')
      }
      ctx.stockpileHomeLatch = null // trip over
      stepDone(ctx)
    } catch (_) {
      ctx.stockpileInFlight = false
      if (!valid || valid()) fail(ctx, 'deposit')
    }
  })()
}

// A synchronous site failure (no-spot, no-chest, far): async paths leave
// 'running' and must never fall through to home mid-window.
function failedSync(ctx) {
  try {
    return failReason(ctx.stepStatus) !== null
  } catch (_) {
    return false
  }
}

// Home fallback (revmux 01-review-b major 2): the home branch the
// stockpile feasible approved — a standing or fundable home chest plus the
// vmzq.19 shape (pack-full pierce, pierce latch, or no leash veto).
// Without the leash shape the fallback would march across a vetoed leash
// feasible never allowed.
function homeFallbackViable(bot, ctx) {
  try {
    const home = ctx && ctx.home
    if (!home || !home.site || typeof home.site.x !== 'number') return false
    if (!home.chest && !fundedForChest(bot)) {
      try { if (!questShedDue(bot, ctx)) return false } catch (_) { return false }
    }
    const vetoes = require('../vetoes') // oqul.11: the veto helpers left goal.js
    try { if (packFull(bot, ctx)) return true } catch (_) { /* leash below */ }
    if (ctx && ctx.stockpilePierced) return true
    try { return !vetoes.homeLegVetoed(bot, ctx, 'stockpile') } catch (_) { return false }
  } catch (_) {
    return false
  }
}

function stockpile(bot, ctx) {
  const trip = currentCapacityBank(ctx)
  if (ctx?.capacityBank && !trip) { cancelCapacityBank(bot, ctx); return }
  if (trip && Date.now() >= trip.until && !ctx.stockpileInFlight) {
    if (trip.goal && bot.pathfinder?.goal === trip.goal) clearGoal(bot, ctx)
    stepFailed(ctx, 'capacity-banking-timeout', trip.gen)
    return
  }
  if (trip && bot.inventory?.selectedItem) {
    cancelCapacityBank(bot, ctx, 'capacity-banking-cursor')
    return
  }
  if (trip?.field) {
    if (trip.offer) {
      const status = require('../castle-quarry').walkSupplyApproach(bot, ctx, trip, Date.now(), p =>
        fundedStationOpen(bot, ctx, trip.field, p, fieldSupplies(bot, ctx, trip.step)))
      if (status === 'blocked') {
        if (trip.goal && bot.pathfinder?.goal === trip.goal) clearGoal(bot, ctx)
        stepFailed(ctx, 'capacity-field-route', trip.gen)
      }
      if (status !== 'arrived') return
      trip.offer = null
    }
    fieldBank(bot, ctx, trip)
    return
  }
  const before = trip && bot.pathfinder?.goal
  stockpileStep(bot, ctx)
  if (trip && bot.pathfinder?.goal !== before) trip.goal = bot.pathfinder?.goal
}

function runComposting(ctx, operation) {
  if (!operation) return false
  ctx.stockpileInFlight = true
  void operation().catch(() => { /* ordinary banking resumes next tick */ }).finally(() => { ctx.stockpileInFlight = false })
  return true
}

function sharedCompostBeforeBank(bot, ctx, at, planOf) {
  try {
    const operation = prepareSharedCompost(bot, ctx, at, planOf)
    if (!operation) return false
    const gen = stepGen(ctx), arrived = ctx.lastGoalKey
    return runComposting(ctx, async () => {
      try { await operation() } finally {
        // The guarded table craft clears steering. Retain the already
        // verified arrival so the next stockpile tick can use the station.
        if (ctx.step === 'stockpile' && stepGen(ctx) === gen && ctx.body?.owner === 'work' &&
            !ctx.lastGoalKey && !bot.pathfinder?.goal) ctx.lastGoalKey = arrived
      }
    })
  } catch (_) { return false }
}

function stockpileStep(bot, ctx) {
  if (!ctx) return
  if (ctx.stockpileInFlight) return // exactly one window op at a time (craft.js rule)
  const bp = bot && bot.entity && bot.entity.position
  if (!bp) return
  let compost
  try { compost = prepareComposting(bot, ctx, depositPlan) } catch (_) { /* unreadable composter: bank normally */ }
  if (runComposting(ctx, compost)) return
  // Latched fallback (trip latch): while the site situation reads the
  // same, later ticks — including facts-changed re-picks, which re-stamp
  // stepPick every 1-3 s near the site — skip the failing site instead of
  // swapping goals every flip (revmux 03-after-fix major 1). A changed
  // site retries below; terminal outcomes clear the latch at their own
  // exits (fail + dones), ending the trip.
  try {
    if (ctx.stockpileHomeLatch) {
      let todo = null
      try { todo = siteChestTodo(bot, ctx) } catch (_) { todo = null }
      if (todo !== null && todo !== ctx.stockpileHomeLatch) ctx.stockpileHomeLatch = null
    }
  } catch (_) { /* keep */ }
  // Site banking (vmzq.39): an active far castle banks at the site, never
  // across the map. Falls back to home below when the site fails
  // synchronously and the home leg is the feasible-approved unblock.
  try {
    if (!ctx.capacityBank?.nearby && siteMode(bot, ctx) && !ctx.stockpileHomeLatch) {
      stockpileSite(bot, ctx, bp)
      if (!failedSync(ctx) || !homeFallbackViable(bot, ctx)) return
      // The site cannot take it: the home walk is the unblock feasible
      // approved (vmzq.19 R3 pierce), so clear the site failure and run
      // the home branch below. Latched for the trip on the failing site
      // todo: without it the next tick re-runs the failing site first and
      // the two goals swap every tick (revmux 02-after-fix major 1). The
      // pierce latches too — the trip must survive a partial bank like a
      // home-branch pick (R4).
      ctx.stepStatus = 'running'
      ctx.lastGoalKey = null
      try {
        ctx.stockpileHomeLatch = siteChestTodo(bot, ctx)
        ctx.stockpilePierced = true
      } catch (_) { ctx.stockpileHomeLatch = 'none' }
    }
  } catch (_) { /* undecidable: home below */ }
  const home = ctx.home
  const nearby = ctx.capacityBank?.nearby
  if (!nearby && !home?.site) {
    fail(ctx, 'no-home')
    return
  }

  // Nearest free known chest beats a farther home chest (storagePick).
  const alt = nearby || storagePick(bot, ctx)
  // Adopt-on-sight: a chest an earlier run left at a candidate spot is
  // claimed, never rebuilt. A ghost claim (mined chest) unadopts.
  if (!alt && !home.chest) {
    let spot = null
    try {
      spot = chestSpotFor(bot, ctx)
    } catch (_) { spot = null }
    if (spot === 'unknown') {
      // Home chunk dark (returning from a far leg): walk in so the scan
      // can decide. Failing here would preempt every leg to fail at once.
      const site = home.site
      const key = `stockpile-site:${site.x},${site.y},${site.z}`
      if (key !== ctx.lastGoalKey) {
        try {
          bot.pathfinder.setGoal(new goals.GoalNear(site.x + 2, site.y, site.z + 2, 3), false)
        } catch (_) { /* retry next tick */ }
        ctx.lastGoalKey = key
        return
      }
      let moving = false
      try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
      if (moving) return
      if (!nearPos(bot, { x: site.x + 2, y: site.y, z: site.z + 2 }, REPROBE_RADIUS)) {
        if (!farStalled(ctx, key)) return
        fail(ctx, 'far') // issued, standing, still far: no path home
        return
      }
      return // arrived but the scan is still dark: retry next tick
    }
    if (spot && spot.adopt) {
      adopted(ctx, spot)
    } else if (spot && !currentCapacityBank(ctx) && questShedDue(bot, ctx)) {
      questShed(bot, ctx, bp)
      return
    } else if (spot) {
      placeChest(bot, ctx, spot, bp)
      return
    } else {
      ctx.chestNoSpotAt = Date.now()
      if (offerHaul(bot, ctx)) say(bot, 'no room for a chest — bringing the surplus to you')
      fail(ctx, 'no-spot')
      return
    }
  }

  const c = alt || home.chest
  // A remembered chest that failed: stamp it and re-pick next tick.
  const altFailed = (stamp, far = false) => {
    try { if (stamp === 'fullAt') alt.fullAt = Date.now(); else markChestFailed(ctx, alt) } catch (_) { /* best-effort */ }
    if (nearby) {
      const bank = ctx.capacityBank
      // Give the guarded field bank a turn after three distinct attempts.
      // Exhausting local stores must not send prep across the map to home.
      if (far) bank.chests.add(String(new Vec3(c.x, c.y, c.z)))
      if (far && bank.chests.size >= 3 && fallbackCapacityBank(bot, ctx, bank)) return
      bank.nearby = storagePick(bot, ctx, true)
      if (!bank.nearby) return fail(ctx, 'far')
    }
    ctx.stepStatus = 'running'
    ctx.lastGoalKey = null
  }
  let at = null
  try {
    at = blockNameAt(bot, c.x, c.y, c.z)
  } catch (_) { at = null }
  if (at === null) {
    // Chunk unknown (bot far from home): walk in so it loads. Never
    // unadopt on unknown — that deletes a good claim from 200 blocks out.
    const key = `stockpile:${c.x},${c.y},${c.z}`
    if (key !== ctx.lastGoalKey) {
      try {
        bot.pathfinder.setGoal(new goals.GoalNear(c.x, c.y, c.z, 2), false)
      } catch (_) { /* retry next tick */ }
      ctx.lastGoalKey = key
      return
    }
    let moving = false
    try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
    if (moving) return
    if (!nearPos(bot, c, INTERACT_REACH)) {
      if (!farStalled(ctx, key)) return
      if (alt) { altFailed('failAt', true); return }
      fail(ctx, 'far') // issued, standing, still far: no path
      return
    }
    return // arrived but the chunk is still dark: retry next tick
  }
  if (alt && !['chest', 'trapped_chest', 'barrel'].includes(at)) { altFailed('failAt'); return }
  if (!alt && at !== 'chest') {
    home.chest = null // mined or never there: re-place, same step
    ctx.homeDouble = null // the double's neighbour is gone too
    ctx.stepStatus = 'running'
    stockpile(bot, ctx)
    return
  }

  const plan = depositPlan(bot, ctx)
  if (plan.length === 0) {
    ctx.homeDouble = null
    ctx.stockpileHomeLatch = null // trip over
    stepDone(ctx)
    return
  }
  // Pending double first: resume the multi-tick place, never the deposit
  // goal over it (doublePending above).
  if (!alt && ctx.homeDouble && typeof ctx.homeDouble.x === 'number') {
    if (doublePending(bot, ctx.homeDouble) === 'open') {
      placeChest(bot, ctx, ctx.homeDouble, bp, { adopt: 'none', goalPrefix: 'stockpile-double', sayPlaced: 'doubled the home chest', pendingKey: 'homeDouble' })
      return
    }
    // Landed or shut: the old chest stays adopted. Every withdraw path
    // opens only ctx.home.chest, so adopting the fresh half would orphan
    // the stored valuables when the halves do not merge (revmux
    // 03-after-fix major 2); an unmerged home double parks like a full
    // chest, its contents kept. (The site adopts the fresh half — nothing
    // withdraws from a site chest.)
    ctx.homeDouble = null
  }

  const key = `stockpile:${c.x},${c.y},${c.z}`
  if (key !== ctx.lastGoalKey) {
    try {
      bot.pathfinder.setGoal(new goals.GoalNear(c.x, c.y, c.z, 2), false)
    } catch (_) { /* retry next tick */ }
    ctx.lastGoalKey = key
    return
  }
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (moving) return
  if (!nearPos(bot, c, INTERACT_REACH)) {
    // No path reads as !moving too: fail instead of eating the 20 s
    // windowOpen timeout on an out-of-range open (revmux 01-review).
    // Five consecutive far ticks: one is often a recovering pathfinder.
    if (!farStalled(ctx, key)) return
    if (alt) { altFailed('failAt', true); return }
    fail(ctx, 'far')
    return
  }

  const trip = currentCapacityBank(ctx)
  if (!trip && sharedCompostBeforeBank(bot, ctx, c, depositPlan)) return
  const valid = trip && (() => currentCapacityBank(ctx) === trip && Date.now() < trip.until)
  if (trip) trip.chests.add(String(new Vec3(c.x, c.y, c.z)))
  ctx.stockpileInFlight = true
  void (async () => {
    try {
      let before = 0
      const names = []
      const bankedByName = {}
      let banked = 0
      const res = await withBankChest(bot, ctx, async (window) => {
        for (const p of depositPlan(bot, ctx)) {
          before += p.count
          if (valid && (!valid() || (trip.hold.prepFull && banked && capacityRoom(bot, ctx, trip)))) break
          const entry = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[p.name]
          const type = entry && typeof entry.id === 'number' ? entry.id : null
          if (type == null) continue
          try {
            const moved = trip ? await capacityDeposit(bot, window, type, p.count, trip.hold?.prepFull) : p.count
            if (!trip) await window.deposit(type, null, moved)
            if (moved > 0) {
              banked += moved
              bankedByName[p.name] = (bankedByName[p.name] || 0) + moved
              names.push(`${moved} ${p.name}`)
            }
          } catch (error) {
            if (trip) throw error
            // Legacy stockpile tries the remaining kinds.
          }
        }
        return true
      }, alt ? c : null, valid, depositPlan)
      if (valid && valid() && banked > 0) await require('./craft').syncInventory(bot)
      if (banked && pendingFieldBuffer(bot)) await restoreBankBuffer(bot)
      ctx.stockpileInFlight = false
      if (res?.status === 'cancelled' || (valid && !valid())) return
      if (alt && (!res || res.status === 'gone' || res.status === 'error')) { altFailed('failAt'); return }
      if (!res || res.status === 'gone') {
        home.chest = null // vanished mid-step: re-place, same step
        ctx.homeDouble = null
        ctx.stepStatus = 'running'
        ctx.lastGoalKey = null
        return
      }
      if (res.status === 'unknown') {
        // Chunk unloaded mid-open: walk back in, keep the claim.
        ctx.stepStatus = 'running'
        ctx.lastGoalKey = null
        return
      }
      if (res.status === 'error') {
        // Lid blocked or open timed out: seal like a full chest (time +
        // near-home re-probe) so far legs don't each cost a walk + 20 s.
        ctx.chestErrorAt = Date.now()
        fail(ctx, 'deposit')
        return
      }
      if (banked > 0) {
        let handed = []
        try {
          const fin = ctx.gearFinished && typeof ctx.gearFinished === 'object' ? ctx.gearFinished : null
          if (fin) {
            if (!ctx.gearGiven || typeof ctx.gearGiven !== 'object') ctx.gearGiven = {}
            for (const name of Object.keys(bankedByName)) {
              if ((fin[name] || 0) <= 0) continue
              const c = Math.min(fin[name], bankedByName[name])
              fin[name] -= c
              ctx.gearGiven[name] = (ctx.gearGiven[name] || 0) + c
              try {
                if (c > 0) metrics.gearGiven.inc({ piece: name, channel: 'bank' }, c)
              } catch (_) { /* metrics best-effort */ }
              try {
                if (ctx.haul && typeof ctx.haul === 'object') ctx.haul[name] = Math.max(0, (ctx.haul[name] || 0) - c)
              } catch (_) { /* haul best-effort */ }
              handed.push(`${c} ${name}`)
            }
          }
        } catch (_) { /* ledger best-effort */ }
        // Pantry signal (ipn.6): ladder mats banked mid-rung re-arm gear's
        // chest withdraw. Names mirror gear's RUNGS mats + smeltable ore
        // (no shared import: this module must not require gear — cycle).
        try {
          if ((bankedByName.raw_iron || 0) > 0 || (bankedByName.iron_ingot || 0) > 0 || (bankedByName.diamond || 0) > 0) {
            ctx.gearPantryBanked = (ctx.gearPantryBanked || 0) + 1
          }
        } catch (_) { /* signal best-effort */ }
        ctx.chestFull = false
        ctx.chestFullAt = null
        ctx.chestErrorAt = null
        ctx.homeExpanded = false
        rearmCastleDraw(ctx, names)
        if (trip) observeCapacityDeposit(bot, ctx, trip, banked)
        else if (process.env.BOT_BODY !== 'baritone' || !packFull(bot, ctx)) clearPackFullHold(ctx)
        say(bot, `stockpiled ${names.join(', ')}`)
        if (handed.length > 0) {
          say(bot, `handed ${handed.join(', ')} to the home chest`)
          try {
            console.log(`gear handed ${handed.join(', ')} to chest`)
          } catch (_) { /* logging best-effort */ }
        }
      }
      if (nearby && banked && capacitySlots(bot) < 10 && depositPlan(bot, ctx).length) {
        altFailed('fullAt')
        if (trip.nearby || !trip.ready) {
          trip.ready = false
          return
        }
      }
      if (alt && before > 0 && banked === 0) { altFailed('fullAt'); return } // full: next nearest
      if (before > 0 && banked === 0) {
        // Full: double once per fill (vmzq.39), then park. Done, not
        // failed — failing would hold and spam; the stamped flag parks the
        // step until the retry window expires or a bring fetch re-arms it.
        if (!ctx.homeExpanded && doubleArmed(bot, ctx, false)) {
          let dbl = null
          try { dbl = doubleSpot(bot, ctx, c) } catch (_) { dbl = null }
          if (dbl) {
            ctx.homeExpanded = true
            ctx.homeDouble = dbl // pending: the deposit path resumes it (below)
            ctx.lastGoalKey = null
            ctx.stepStatus = 'running'
            placeChest(bot, ctx, dbl, bp, { adopt: 'none', goalPrefix: 'stockpile-double', sayPlaced: 'doubled the home chest', pendingKey: 'homeDouble' })
            return
          }
        }
        ctx.chestFull = true
        ctx.chestFullAt = Date.now()
        say(bot, 'the home chest is full')
        if (offerHaul(bot, ctx)) say(bot, 'bringing the surplus to you instead')
      }
      ctx.stockpileHomeLatch = null // trip over
      stepDone(ctx)
    } catch (_) {
      ctx.stockpileInFlight = false
      if (!valid || valid()) fail(ctx, 'deposit')
    }
  })()
}

// Ensure a chest item (craft one at the placed table when needed) and place
// it at the spot. One in-flight op; ticks re-enter until adopted.
// opts.adopt: 'home' (default) adopts ctx.home.chest, 'site' adopts
// ctx.castle.siteChest, 'none' keeps the adoption (a double). opts.noFarTable
// (site mode): a table past 32 fails instead of walking across the map.
// opts.pendingKey (a double): the ctx key to clear when the place fails.
function placeChest(bot, ctx, spot, bp, opts = {}) {
  const trip = currentCapacityBank(ctx)
  const active = trip ? () => currentCapacityBank(ctx) === trip && Date.now() < trip.until : null
  const adoptMode = opts.adopt || 'home'
  const goalPrefix = opts.goalPrefix || 'stockpile-place'
  const sayPlaced = opts.sayPlaced || 'placed the home chest'
  // A failed double clears its pending (revmux 02-after-fix major 2):
  // without this every later pick retries the same hopeless place and
  // the full chest never parks. opts.pendingKey names ctx.siteDouble or
  // ctx.homeDouble; the initial place passes none.
  // The craftany chest run (ipn.16) is dropped the moment this step stops
  // polling it (chest packed, table standing, failed): a lingering run reads
  // as an open craft to beds' gate and a later pick would reuse stale state.
  const dropRun = () => {
    try { if (ctx.craftany && ctx.craftany.key === 'chestx1') ctx.craftany = null } catch (_) { /* best-effort */ }
  }
  const failHere = (reason) => {
    try { if (opts.pendingKey) ctx[opts.pendingKey] = null } catch (_) { /* clear best-effort */ }
    dropRun()
    fail(ctx, reason)
  }
  const have = countItems(bot, (n) => n === 'chest')
  if (have > 0) dropRun()
  if (have <= 0) {
    // Deferred require: stockpile loads during goal's load (goal requires
    // this module), while craft destructures NEED_LOGS off goal at load —
    // a top-level require here would hand craft a half-loaded goal.
    let craftMod = null
    try { craftMod = require('./craft') } catch (_) { craftMod = null }
    let tableBlock = null
    let tablePos = null
    if (craftMod) {
      tablePos = standingTable(bot, ctx)
      if (tablePos) {
        try {
          tableBlock = bot.blockAt && bot.blockAt(new Vec3(tablePos.x, tablePos.y, tablePos.z))
          if (!tableBlock || tableBlock.name !== 'crafting_table') tableBlock = null
        } catch (_) { tableBlock = null }
      }
      if (!tableBlock) tablePos = null
    }
    // No standing table (ipn.16): craftany places one (pack item or 4
    // planks/logs, TABLE_TRIES) and crafts the chest at it — the home chest
    // never came because nothing else ever placed a table for it. Site mode
    // (noFarTable) keeps the old fail: craftany may walk to a far home
    // table. Deferred require (stockpile->craftany->gear->craft->goal).
    // The table lands beside the body, so walk to the chest spot first: a
    // table out in the field would leave home tableless again.
    if (tableBlock) dropRun()
    if (!tableBlock && !opts.noFarTable && !trip) {
      let craftany = null
      let plan = null
      try {
        craftany = require('./craftany')
        plan = (ctx.craftany && ctx.craftany.key === 'chestx1') ? { ok: true } : craftany.planCraft(bot, ctx, 'chest', 1)
      } catch (err) { plan = { ok: false, line: String(err && err.message) } }
      // Unplannable: the honest fail at once, no walk first.
      if (plan && plan.ok && !nearPos(bot, spot, INTERACT_REACH)) {
        const key = `${goalPrefix}-table:${spot.x},${spot.y},${spot.z}`
        if (key !== ctx.lastGoalKey) {
          try { bot.pathfinder.setGoal(new goals.GoalNear(spot.x, spot.y, spot.z, 2), false) } catch (_) { /* retry next tick */ }
          ctx.lastGoalKey = key
          return
        }
        let moving = false
        try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
        if (moving) return
        if (!farStalled(ctx, key)) return
        failHere('far')
        return
      }
      let res = plan
      if (plan && plan.ok) {
        try { res = craftany(bot, ctx, 'chest', 1) } catch (err) { res = { done: false, line: String(err && err.message) } }
      }
      if (res === 'running' || (res && res.done)) return // next tick holds the chest and places it
      // The tag names the branch (no standing table), the line craftany's reason.
      console.log(`stockpile failed no-chest no-table: ${(res && res.line) || 'craftany refused'}`)
    }
    if (!tableBlock) {
      if (offerHaul(bot, ctx)) say(bot, 'no table to craft a chest — bringing the surplus to you')
      failHere( 'no-chest')
      return
    }
    const found = craftMod ? craftMod.recipes(bot, 'chest', tableBlock) : []
    if (found.length === 0) { // no ingredients for the recipe
      if (offerHaul(bot, ctx)) say(bot, 'no table to craft a chest — bringing the surplus to you')
      failHere( 'no-chest')
      return
    }
    // The table craft opens a window: walk into reach first (craft.js door
    // rule). Crafting from across the map eats the 20 s windowOpen timeout
    // and — with the error swallowed — livelocks the step (revmux 01-review).
    const reach = (craftMod && craftMod.TABLE_REACH) || INTERACT_REACH
    if (!nearPos(bot, tablePos, reach)) {
      if (opts.noFarTable) {
        try {
          const dx = bp.x - tablePos.x
          const dz = bp.z - tablePos.z
          if (Math.hypot(dx, dz) > 32) {
            if (offerHaul(bot, ctx)) say(bot, 'no table nearby to craft a chest — bringing the surplus to you')
            failHere( 'no-chest')
            return
          }
        } catch (_) { /* distance unreadable: walk as before */ }
      }
      const key = `stockpile-table:${tablePos.x},${tablePos.y},${tablePos.z}`
      if (key !== ctx.lastGoalKey) {
        try {
          bot.pathfinder.setGoal(new goals.GoalNear(tablePos.x, tablePos.y, tablePos.z, 2), false)
        } catch (_) { /* retry next tick */ }
        ctx.lastGoalKey = key
        return
      }
      let moving = false
      try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
      if (moving) return
      if (!farStalled(ctx, key)) return
      failHere( 'far') // issued, standing, still far: no path to the table
      return
    }
    ctx.stockpileInFlight = true
    if (trip) ctx.capacityBankWindow = true
    void (async () => {
      try {
        await craftMod.safeCraft(bot, found[0], 1, tableBlock, {
          ctx, item: 'chest', avoid: spot, active, keepInventory: !!trip,
        })
      } catch (_) {
        ctx.stockpileInFlight = false
        if (active && !active()) return
        // A room failure still hands the surplus over when a player is
        // online (revmux 01 major): without the haul the pack never drains.
        if (offerHaul(bot, ctx)) say(bot, 'no room to craft a chest — bringing the surplus to you')
        failHere( 'craft') // loud: failHolds parks until the situation moves
        return
      } finally {
        if (trip) ctx.capacityBankWindow = false
      }
      ctx.stockpileInFlight = false
    })()
    return
  }

  const p = new Vec3(spot.x, spot.y, spot.z)
  const gkey = `${goalPrefix}:${spot.x},${spot.y},${spot.z}`
  if (ctx.lastGoalKey !== gkey) {
    try {
      bot.pathfinder.setGoal(new goals.GoalPlaceBlock(p, bot.world, { range: 4 }), false)
    } catch (_) { /* retry next tick */ }
    ctx.lastGoalKey = gkey
    return
  }
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (moving) return
  if (!nearPos(bot, p, PLACE_REACH)) {
    if (!farStalled(ctx, gkey)) return
    failHere( 'far') // issued, standing, still far: no path to the spot
    return
  }

  ctx.stockpileInFlight = true
  void (async () => {
    try {
      const below = bot.blockAt(new Vec3(spot.x, spot.y - 1, spot.z))
      if (!below || !below.name || below.name === 'air') {
        ctx.stockpileInFlight = false
        failHere( 'no-ground')
        return
      }
      // The scan admits clearable flora: break it first, the server
      // refuses to place into a non-replaceable cell (revmux 04-review).
      // Anything else non-air here fails below at the landed check.
      try {
        const cell = bot.blockAt(new Vec3(spot.x, spot.y, spot.z))
        if (cell && cell.name && cell.name !== 'air' && cell.name !== 'chest' &&
          CLEAR_FLORA.has(cell.name) && typeof bot.dig === 'function' &&
          canBreak(bot, cell, ctx)) {
          await bot.dig(cell)
        }
      } catch (_) {
        ctx.stockpileInFlight = false
        if (!active || active()) failHere( 'dig')
        return
      }
      if (active && !active()) { ctx.stockpileInFlight = false; return }
      const items = bot.inventory.items()
      const item = Array.isArray(items) ? items.find((i) => i && i.name === 'chest') : null
      if (!item) {
        ctx.stockpileInFlight = false
        failHere( 'no-chest')
        return
      }
      if (typeof bot.equip === 'function') await bot.equip(item, 'hand')
      if (active && !active()) { ctx.stockpileInFlight = false; return }
      await bot.placeBlock(below, new Vec3(0, 1, 0))
      const landed = blockNameAt(bot, spot.x, spot.y, spot.z)
      ctx.stockpileInFlight = false
      if (active && !active()) return
      if (landed === 'chest') {
        if (adoptMode === 'site') siteAdopted(ctx, spot)
        else if (adoptMode === 'home') adopted(ctx, spot)
        // 'none' (a double) keeps the adoption: the halves share one window.
        ctx.lastGoalKey = null
        say(bot, sayPlaced)
      } else {
        failHere( 'place')
      }
    } catch (_) {
      ctx.stockpileInFlight = false
      if (!active || active()) failHere( 'place')
    }
  })()
}

module.exports = stockpile
module.exports.depositPlan = depositPlan
module.exports.surplusCount = surplusCount
module.exports.woodCapped = woodCapped
module.exports.surplusWood = surplusWood
module.exports.offerHaul = offerHaul
module.exports.slotReserved = slotReserved
module.exports.roomForDrop = roomForDrop
module.exports.packFull = packFull
module.exports.reserveCorner = reserveCorner
module.exports.packStacks = packStacks
module.exports.PLANK_KEEP = PLANK_KEEP
module.exports.LOG_KEEP = LOG_KEEP
module.exports.STONE_KEEP = STONE_KEEP
module.exports.STACK_KEEP = STACK_KEEP
module.exports.keepFor = keepFor
module.exports.TABLE_KEEP = TABLE_KEEP // 0dbg: the test pins it to castlefetch's recipe trio
module.exports.PACK_RESERVE = PACK_RESERVE
module.exports.chestSpotFor = chestSpotFor
module.exports.bindCastleChest = bindCastleChest
module.exports.withdrawFromChest = withdrawFromChest
module.exports.withdrawAnyFromChest = withdrawAnyFromChest
module.exports.chestCounts = chestCounts
module.exports.depositToChest = depositToChest
module.exports.withChest = withChest // craft.js room bank (rwuu): partial junk deposit with spare keeps
module.exports.withdrawEdible = withdrawEdible
module.exports.rememberChests = rememberChests
module.exports.nearbyChests = nearbyChests
module.exports.nearbyChestsAll = nearbyChestsAll
module.exports.refreshPeerChests = refreshPeerChests
module.exports.chestKeyOf = chestKeyOf
module.exports.markChestSeen = markChestSeen
module.exports.chestHope = chestHope
module.exports.foodChestView = foodChestView
module.exports.markChestFailed = markChestFailed
module.exports.markFoodDry = markFoodDry
module.exports.foodDry = foodDry
module.exports.anyFoodDry = anyFoodDry
module.exports.FOOD_DRY_MS = FOOD_DRY_MS
module.exports.CHEST_STALE_MS = CHEST_STALE_MS
module.exports.NEARBY_CHEST_RADIUS = NEARBY_CHEST_RADIUS
module.exports.CHEST_SIGHT_MAX = CHEST_SIGHT_MAX
module.exports.CHEST_SPOTS = CHEST_SPOTS
module.exports.CHEST_SPOTS_V2 = CHEST_SPOTS_V2
module.exports.spotsFor = spotsFor
module.exports.FOOD_KEEP = FOOD_KEEP
module.exports.edibles = edibles
module.exports.SCAFFOLD_KEEP = SCAFFOLD_KEEP
module.exports.SAPLING_KEEP = SAPLING_KEEP
module.exports.WHEAT_KEEP = WHEAT_KEEP
module.exports.SEED_KEEP = SEED_KEEP
module.exports.BLAST_COBBLE_KEEP = BLAST_COBBLE_KEEP
module.exports.GEAR_RESERVE_PLANKS = GEAR_RESERVE_PLANKS
module.exports.GEAR_RESERVE_COBBLE = GEAR_RESERVE_COBBLE
module.exports.GEAR_OWNER_WANT = GEAR_OWNER_WANT
module.exports.gearLadderDone = gearLadderDone
module.exports.CHEST_FULL_RETRY_MS = CHEST_FULL_RETRY_MS
module.exports.INTERACT_REACH = INTERACT_REACH
module.exports.PLACE_REACH = PLACE_REACH
module.exports.SURPLUS_BATCH = SURPLUS_BATCH
module.exports.REPROBE_RADIUS = REPROBE_RADIUS
module.exports.NO_SPOT_RETRY_MS = NO_SPOT_RETRY_MS
module.exports.chestTodo = chestTodo
module.exports.siteMode = siteMode
module.exports.castleBankAt = castleBankAt
module.exports.bankPlan = bankPlan
module.exports.findSiteChest = findSiteChest
module.exports.siteChestTodo = siteChestTodo
module.exports.tossJunk = tossJunk
module.exports.junkKeep = junkKeep
module.exports.doubleSpot = doubleSpot
module.exports.doublePending = doublePending
module.exports.doubleArmed = doubleArmed
module.exports.homeFallbackViable = homeFallbackViable
module.exports.siteParked = siteParked
module.exports.SITE_STORE_RADIUS = SITE_STORE_RADIUS
module.exports.rearmCastleDraw = rearmCastleDraw
module.exports.SITE_CHEST_RADIUS = SITE_CHEST_RADIUS
module.exports.storagePick = storagePick
module.exports.stockHit = stockHit
module.exports.homeChestParked = homeChestParked
module.exports.canBankCapacity = canBankCapacity
module.exports.holdAcquireCapacity = holdAcquireCapacity
module.exports.acquireCapacity = acquireCapacity
module.exports.acquireBodyBusy = acquireBodyBusy
module.exports.acquireCanResume = acquireCanResume
module.exports.releaseAcquireCapacity = releaseAcquireCapacity
module.exports.capacityBankRoute = capacityBankRoute
module.exports.fallbackCapacityBank = fallbackCapacityBank
module.exports.capacityFailure = capacityFailure
module.exports.currentCapacityBank = currentCapacityBank
module.exports.startCapacityBank = startCapacityBank
module.exports.cancelCapacityBank = cancelCapacityBank
module.exports.capacityBankWalk = capacityBankWalk

module.exports.prepCapacityDemand = prepCapacityDemand
