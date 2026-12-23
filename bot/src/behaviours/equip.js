'use strict'

const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const { countItems, wornItems } = require('../perception')
const ARMOR_RE = /_(helmet|chestplate|leggings|boots)$/
const craftMod = require('./craft')
const { isStone, STONE_ITEMS, onSite } = require('../castle')
const { stepDone, stepFailed, stepGen, stale } = require('../step')
const fightMod = require('./fight')
const { canBreak, issueGoal, denyReason, logDeny, protectedReason, isOwnPlaced, inHouseFootprint } = require('./util')
// Table placing and the small shared reads live in tablespot.js
// (idkcraft-oqul.14); the tableFor export below re-exports it.
const { tableFor, tableStation, tableFar, itemsOf, dayOf } = require('./tablespot')

// equip: rebuild the starter kit after death (idkcraft-atl.6, owner
// 2026-09-24: stone_pickaxe, stone_sword, ~32 scaffold blocks). Order is
// pickaxe -> sword -> blocks: the pickaxe is ef3's hands (dig_up needs it),
// the sword goes to the hand for fight/meleeReflex via equipGear, blocks
// dig by hand when poor and from stone once the pickaxe lands.
// Registered in BEHAVIOURS under 'equip' so the goal arbiter can pick it.
// Reports via ctx.stepStatus, one op per tick with ctx.equipInFlight (same
// shape as craft). Recipes come from bot.recipesFor/bot.craft through the
// shared craft.js helpers; a table from the inventory is placed beside the
// body, a placed station is walked to like the craft step does.

const DIG_REACH = 4
// Drops land where the block stood: digging past pickup reach (~2) leaves
// every drop on the ground and the kit never fills (live lesson — the stall
// below fired with a full field of uncollected dirt). Walk closer first.
const PICKUP_REACH = 2
// Below this the bot digs more scaffold nearby; digging stops here (budget.js, oqul.11).
const { SCAFFOLD_LOW } = require('../budget')
const SCAFFOLD_FULL = 32
// Same craft succeeding this often without the item landing means the result
// never reaches the inventory (lag/full): fail loudly, the atl.4 hold keeps
// the menu from re-picking us at the same facts (no eternal loop).
const CRAFT_STALL_STRIKES = 3
// Dig attempts before giving up (drops lost, no dirt near): fail, hold, rest.
const DIG_STALL_STRIKES = 64
// Consecutive digs without the kit growing (drops lost, ghost blocks):
// fail dig-stall so the goal menu moves on (dj3: the prod lakebed grind).
const DIG_NOGAIN_STRIKES = 5
// One dig that never settles (hung driver): fail dig-stall on the
// deadline instead of wedging the step (craft-timeout precedent).
const DIG_TIMEOUT_MS = 10000

function scaffoldCount(bot) {
  return countItems(bot, (n) => n === 'dirt' || isStone(n)) // vmzq.38: castle stone scaffolds too
}

function hasSword(bot) {
  return countItems(bot, (n) => n.endsWith('_sword')) > 0
}

function hasPickaxe(bot) {
  return countItems(bot, (n) => n.endsWith('_pickaxe')) > 0
}

// Harvest ladder mirror (bring.js PICKAXE_RANK has the original; a require
// would close the bring->bringitem->craftany->equip cycle): wooden and
// golden mine no ore, so a rank-0 pickaxe upgrades itself to stone (x15)
// instead of refusing every iron order while reading 'pickaxe=yes'.
const PICKAXE_RANK = { wooden: 0, golden: 0, stone: 1, iron: 2, diamond: 3, netherite: 4 }
function bestPickRank(bot) {
  let best = -1
  try {
    for (const i of itemsOf(bot)) {
      const m = i && typeof i.name === 'string' && i.name.match(/^(wooden|golden|stone|iron|diamond|netherite)_pickaxe$/)
      if (m) best = Math.max(best, PICKAXE_RANK[m[1]])
    }
  } catch (_) { return -1 }
  return best
}
function pickRank(name) {
  const m = typeof name === 'string' && name.match(/^(wooden|golden|stone|iron|diamond|netherite)_pickaxe$/)
  return m ? PICKAXE_RANK[m[1]] : 0
}
// Pick budget (idkcraft-neuc.59): on the v2 body with an active castle the
// haul bead caps a stone leg at the uses left on the held picks, and one
// stone pick is 131 uses against a ~1100-cobble castle bill — every pick
// death is a kit-flip cycle boundary (goal.js force=kit, castleFetchGo
// needsDigNoPick). So the pickaxe want is a BUDGET, topped up
// opportunistically inside equip's run: the kit word stays 'pickaxe=yes'
// while one pick is held (goal.js frozen, never a new force), and the
// fetch leg just gets a smaller pick-capped target until the next equip
// run refills. PICK_BUDGET is 4 stone picks' worth (12 cobble + 8 sticks =
// 4 planks = 1 log); a full 17-stack haul wants ~9, hence the ceiling.
// v1 (no bot.mine, BOT_BODY unset) never sees it: byte-identical.
const PICK_BUDGET = 4 * 131
// Uses per pick rank when the item carries no durability fields (the
// castlefetch PICK_USES mirror; a require would close the
// castlefetch->craftany->equip cycle — the PICKAXE_RANK precedent above).
const PICK_USES = { wooden_pickaxe: 59, golden_pickaxe: 32, stone_pickaxe: 131, iron_pickaxe: 250, diamond_pickaxe: 1561, netherite_pickaxe: 2031 }
function isV2(bot) {
  try {
    if (bot && typeof bot.mine === 'function') return true
  } catch (_) { /* probe best-effort */ }
  try { return process.env.BOT_BODY === 'baritone' } catch (_) { return false }
}
function pickCount(bot) {
  return countItems(bot, (n) => n.endsWith('_pickaxe'))
}
// Uses left on the held pickaxes (bridge items carry
// maxDurability/durabilityUsed; missing fields read as a fresh pick).
function pickUsesLeft(bot) {
  let n = 0
  try {
    for (const i of itemsOf(bot)) {
      if (!i || typeof i.name !== 'string' || !i.name.endsWith('_pickaxe')) continue
      const max = typeof i.maxDurability === 'number' && i.maxDurability > 0
        ? i.maxDurability
        : (PICK_USES[i.name] || 59)
      n += Math.max(0, max - (typeof i.durabilityUsed === 'number' ? i.durabilityUsed : 0))
    }
  } catch (_) { /* unreadable: no budget */ }
  return n
}
// The budget want: PICK_BUDGET capped at the castle's stone remainder
// (castleWord.left counts open stone cells) so a nearly-done castle does
// not over-craft.
function pickBudgetNeed(ctx) {
  try {
    const cw = ctx && ctx.castleWord
    if (cw && cw.kind === 'stone' && typeof cw.left === 'number') return Math.max(0, Math.min(PICK_BUDGET, cw.left))
  } catch (_) { /* no cap */ }
  return PICK_BUDGET
}
// True when equip should craft another stone pick on top of the held ones:
// v2 with an active castle, the budget below want, the 3-cobble head above
// the scaffold reserve, the chain able to move now (toolOp's own verdict —
// else the normal sword/blocks flow runs instead of a loud no-materials
// fail), and a station to craft on right now (the upgrade probe: without
// one the step digs scaffold exactly as before instead of failing
// no-table). One craft per tick as today, k ticks for k picks.
function pickBudgetDue(bot, ctx) {
  try {
    if (!isV2(bot)) return false
    if (!require('./explore').castleActive(ctx)) return false // deferred: explore requires equip
    if (!(pickUsesLeft(bot) < pickBudgetNeed(ctx) - 131)) return false
    if (countItems(bot, (n) => n === 'cobblestone') < SCAFFOLD_LOW + 3) return false
    if (toolOp(bot, 'pickaxe').fail) return false
    if (!tableReady(bot, ctx)) return false
    if (tableUnreachableToday(bot, ctx)) return false
    return true
  } catch (_) { return false }
}
// Day-unreachable table mark (idkcraft-zk7e): tableFor latches
// ctx.equipTableUnreachable when the walk fails, and ajoe's contract says
// the next pick places its own table instead of re-walking — but the spare
// paths carry no table, so they would walk up to 40 ticks per leg. Skip
// while the fallback would walk to the marked table, mirroring tableFor's
// own selection order (a second unreadable or far claim must not mask the
// marked station it still walks to). A carried table still proceeds
// (tableFor places it beside the body, never a walk).
function tableUnreachableToday(bot, ctx) {
  try {
    const u = ctx && ctx.equipTableUnreachable
    if (!u || typeof u.x !== 'number') return false
    if (u.day !== dayOf(bot)) return false
    if (itemsOf(bot).some((i) => i && i.name === 'crafting_table')) return false
    const bp = bot.entity && bot.entity.position
    if (!bp || typeof bot.blockAt !== 'function') return false
    if (tableStation(bot, ctx, { far: false })) return false
    const st = ctx && ctx.equip
    const claims = [ctx && ctx.home && ctx.home.table, st && st.tablePos]
    if (ctx && ctx.claimedTable && ctx.claimedTable !== (st && st.tablePos)) claims.push(ctx.claimedTable)
    let far = null
    for (const t of claims) {
      if (!t || typeof t.x !== 'number') continue
      let block = null
      try { block = bot.blockAt(new Vec3(t.x, t.y, t.z)) } catch (_) { block = null }
      if (!block || block.name !== 'crafting_table') continue // ghost/unreadable: tableFor skips
      if (!tableFar(bot, ctx, bp, t)) return false // usable nearby: proceed
      if (!far) far = t
    }
    return !!far && far.x === u.x && far.y === u.y && far.z === u.z
  } catch (_) { return false }
}
// The stone chain behind toolOp's pickaxe branch: 3 cobble plus 2 sticks
// on hand or one stick-op away (2 same planks or any log — toolOp's own
// conditions, so a due upgrade always yields stone, never a second wooden).
function stoneUpgradeDue(bot) {
  try {
    if (bestPickRank(bot) !== 0) return false
    if (countItems(bot, (n) => n === 'cobblestone') < 3) return false
    if (countItems(bot, (n) => n === 'stick') >= 2) return true
    if (craftMod.tally(bot, '_log').size > 0) return true
    const planks = craftMod.sortedWoods(craftMod.tally(bot, '_planks'))
    return planks.length > 0 && planks[0][1] >= 2
  } catch (_) { return false }
}
// A table the upgrade can craft on right now: the inventory item or a claim
// the world still shows. Unreadable (unloaded chunk) reads as NO — the
// upgrade is opportunistic, so an uncertain table digs scaffold exactly as
// before instead of failing the step (unlike a fresh craft, which fails
// loud through tableFor and holds).
function tableReady(bot, ctx) {
  try {
    if (itemsOf(bot).some((i) => i && i.name === 'crafting_table')) return true
    return !!tableStation(bot, ctx)
  } catch (_) { /* probe best-effort */ }
  return false
}

// Per-run counters (stall patience, not station claims): a finished run —
 // done or failed — spends them, so the next pick starts fresh instead of
// failing on the previous run's budget (revmux round-1: every blocks pick
// failed dig-stall on its first tick after 2–3 rebuilds).
function resetRunCounters(ctx) {
  try {
    const st = ctx && ctx.equip
    if (st && typeof st === 'object') {
      delete st.digs
      delete st.walkWaits
      delete st.approachWaits
      delete st.made
      delete st.noGain
      delete st.lastScaffold
      delete st.guardWaits
      delete st.guardExit
    }
  } catch (_) { /* reset best-effort */ }
}

// Same-reason day latch (idkcraft-ipn.11): the atl.4 stepFail hold releases
// on relocation — and a death-respawn IS a relocation — so one failing
// table re-armed after every death (prod: 'wooden_sword table-unreachable'
// at 14:04, 14:23, 14:25, 'equip failed' 30x a day, gear starved). The
// second same-reason failure of one MC day latches equip infeasible until
// tomorrow; the menu feasible gate reads it (beds no-wool mirror). Lives on
// ctx, NOT on ctx.equip: decide resets ctx.equip on every fresh pick,
// which would wipe the latch.
const EQUIP_LATCH = 2
function noteEquipFail(ctx, day, key) {
  try {
    if (!ctx || typeof ctx !== 'object') return 0
    const cur = ctx.equipLatch && typeof ctx.equipLatch === 'object' ? ctx.equipLatch : null
    const fails = cur && cur.day === day && cur.key === key ? (cur.fails || 0) + 1 : 1
    ctx.equipLatch = { day, key, fails }
    return fails
  } catch (_) { return 0 }
}
function equipLatched(ctx, bot) {
  try {
    const cur = ctx && ctx.equipLatch
    if (!cur || typeof cur !== 'object') return false
    if (!(cur.day === dayOf(bot) && (cur.fails || 0) >= EQUIP_LATCH)) return false
    // Lost pickaxe (idkcraft-qea9): a latch from another plan (scaffold
    // blocks, a sword) does not bar the pickaxe that equip picks first —
    // batch-2 castle: 'blocks:mine-leash' x2 at t=12, the stone pick wore
    // out at t=48, equip read 'same failure again today' and the castle
    // parked 33 min (day-locked rig: forever). Bounded: a failing pickaxe
    // run re-keys the latch to its own item and latches after two.
    // Shared chain items (stick/planks/table) stay latched: the pickaxe
    // chain would hit the same failure.
    const item = typeof cur.key === 'string' ? cur.key.split(':')[0] : ''
    if ((item === 'blocks' || item.endsWith('sword')) && !hasPickaxe(bot)) return false
    return true
  } catch (_) { return false }
}

function fail(bot, ctx, item, err, gen) {
  // Stale async settlement (revmux dj3 round-1): equipDigInFlight is not in
  // decide's preemption guard, so a facts-changed re-decide can switch
  // steps mid-dig — a late fail must not mark the NEW step failed (the
  // hold would poison it). Drop the report, but still spend the run
  // counters so a later re-pick starts fresh. An unset step (unit tests,
  // direct dispatch) fails loudly as before. A captured gen (oqul.7) also
  // drops a same-name re-pick's stale report (stop/order/death, then equip).
  if (stale(ctx, gen) || (ctx.step && ctx.step !== 'equip')) {
    resetRunCounters(ctx)
    return
  }
  // Same-reason day latch (ipn.11): keyed on item + error — a repeating
  // identical failure yields the day to gear instead of re-arming forever.
  // pack-full never latches (g0z.26 R2): transient capacity, cleared by the
  // next banking — not a broken plan.
  if (item === 'pack-full') {
    stepFailed(ctx, 'equip-pack-full')
    resetRunCounters(ctx)
    try {
      console.error(`equip failed item=${item} error=${err && err.message ? err.message : err}`)
    } catch (_) { /* logging best-effort */ }
    return
  }
  // Transient table geometry (idkcraft-u07s): a carried table with no
  // viable neighbour cell (or no body position to scan from) is a spot
  // verdict, not a broken plan — the failHolds spot hold paces retries at
  // new ground, so the day latch must not eat it (rig cycle: two woods
  // no-tables held equip all day, no pickaxe, castle chain never started).
  // Only no-table-item (no table anywhere) latches.
  try {
    const tmsg = err && err.message ? String(err.message) : ''
    if (tmsg === 'no-table-ref' || tmsg === 'no-table-pos') {
      stepFailed(ctx, `equip-${item}`)
      resetRunCounters(ctx)
      try {
        console.error(`equip failed item=${item} error=${tmsg}`)
      } catch (_) { /* logging best-effort */ }
      return
    }
  } catch (_) { /* transient check best-effort: fall through to latch */ }
  try {
    const msg = err && err.message ? String(err.message) : String(err)
    noteEquipFail(ctx, dayOf(bot), `${item}:${msg}`)
  } catch (_) { /* latch best-effort */ }
  stepFailed(ctx, `equip-${item}`)
  resetRunCounters(ctx)
  try {
    console.error(`equip failed item=${item} error=${err && err.message ? err.message : err}`)
  } catch (_) { /* logging best-effort */ }
}

// The own-table op for a tabled tool: planks (from a log) then the table
// itself, both 2x2. Null keeps tableFor's old route: a table in the pack
// already, today's table already made, a near station standing, no
// standing station at all (the craft step owns that case), or too little
// wood for table + tool (4 planks + 3 for a wooden head) — a table that
// eats the tool's planks would only trade table-unreachable for no-materials.
function ownTableOp(bot, ctx, op) {
  try {
    if (itemsOf(bot).some((i) => i && i.name === 'crafting_table')) return null
    if (ctx.equipTableDay === dayOf(bot)) return null
    if (tableStation(bot, ctx, { far: false })) return null
    const bp = bot.entity && bot.entity.position
    const st = ctx.equip || {}
    let far = false
    for (const t of [ctx.home && ctx.home.table, st.tablePos, ctx.claimedTable]) {
      if (!t || typeof t.x !== 'number' || typeof bot.blockAt !== 'function') continue
      let block = null
      try { block = bot.blockAt(new Vec3(t.x, t.y, t.z)) } catch (_) { block = null }
      // Unreadable (unloaded chunk) is standing for the menu (goal.js
      // stationStanding), so craft never rebuilds: a far one counts here
      // too, else tableFor drops it and fails no-table daily (revmux 01).
      // A verified other block is a ghost: skipped.
      if (block && block.name !== 'crafting_table') continue
      if (!tableFar(bot, ctx, bp, t)) {
        if (block) return null
        continue
      }
      far = true
    }
    if (!far) return null
    // ponytail: biggest planks stack + every log, mixed woods can overcount
    // by a few planks; the next tick's toolOp re-plans on the real pack.
    const planks = craftMod.sortedWoods(craftMod.tally(bot, '_planks'))
    const have = (planks.length > 0 ? planks[0][1] : 0) + 4 * countItems(bot, (n) => n.endsWith('_log'))
    if (have < 4 + (op.stone ? 0 : 3)) return null
    if (planks.length > 0 && planks[0][1] >= 4) {
      const found = craftMod.recipes(bot, 'crafting_table', null)
      return found.length > 0 ? { item: 'crafting_table', recipe: found[0], count: 1, table: null } : null
    }
    const logs = craftMod.sortedWoods(craftMod.tally(bot, '_log'))
    if (logs.length === 0) return null
    const found = craftMod.recipes(bot, `${logs[0][0]}_planks`, null)
    return found.length > 0 ? { item: `${logs[0][0]}_planks`, recipe: found[0], count: 1, table: null } : null
  } catch (_) { return null }
}

// One craft op (sticks, planks or the tool itself). Returns the op, null
// when the tool is complete, or { fail: reason } when stuck.
function toolOp(bot, kind) {
  const logs = craftMod.tally(bot, '_log')
  const planks = craftMod.sortedWoods(craftMod.tally(bot, '_planks'))
  const sticks = countItems(bot, (n) => n === 'stick')
  const cobble = countItems(bot, (n) => n === 'cobblestone')
  const needSticks = kind === 'pickaxe' ? 2 : 1
  const needRock = kind === 'pickaxe' ? 3 : 2
  if (sticks < needSticks) {
    if (planks.length > 0 && planks[0][1] >= 2) {
      const found = craftMod.recipes(bot, 'stick', null)
      if (found.length > 0) return { item: 'stick', recipe: found[0], count: 1, table: null }
      return { fail: 'no-stick-recipe' }
    }
    if (logs.size > 0) {
      const [wood] = craftMod.sortedWoods(logs)[0]
      const found = craftMod.recipes(bot, `${wood}_planks`, null)
      if (found.length > 0) return { item: `${wood}_planks`, recipe: found[0], count: 1, table: null }
      return { fail: 'no-planks-recipe' }
    }
    return { fail: 'no-materials' }
  }
  const stone = cobble >= needRock
  // Any planks do: wooden tools share one name whatever the wood (there is
  // no oak_pickaxe — the recipe lookup would miss it).
  const wood = planks.length > 0 && planks[0][1] >= needRock
  if (!stone && !wood) {
    // Sticks are satisfied but the rock is short: keep converting the
    // remaining logs instead of failing with material still on hand
    // (revmux round-1: 2 logs stalled after one planks op).
    if (logs.size > 0) {
      const [wood2] = craftMod.sortedWoods(logs)[0]
      const found = craftMod.recipes(bot, `${wood2}_planks`, null)
      if (found.length > 0) return { item: `${wood2}_planks`, recipe: found[0], count: 1, table: null }
      return { fail: 'no-planks-recipe' }
    }
    return { fail: 'no-materials' }
  }
  const tool = kind === 'pickaxe' ? 'pickaxe' : 'sword'
  return { item: stone ? `stone_${tool}` : `wooden_${tool}`, stone, tabled: true }
}

function digTargets(bot) {
  const names = ['dirt', 'grass_block']
  if (hasPickaxe(bot)) names.push('stone') // never cobblestone: castle walls are cobble (owner 2026-11-13)
  return names
}

// Mod guard box for the v2 scaffold mine (round-2 core-4): the house
// footprint box plus the apron, mirroring inHouseFootprint (box ±1,
// apron ±3 past the walls, 3 past the door side, up to the doorstep).
// Below the floor the box runs 6 deep — under-floor support digs near the
// surface. Null without a readable home — the mine then runs on the body
// leash alone.
function equipGuardBox(home) {
  try {
    const s = home && home.site
    const b = home && home.interior
    if (!s || !b || !b.min || !b.max) return null
    return {
      x0: b.min.x - 3, y0: s.y - 6, z0: Math.min(b.min.z - 3, s.z - 3),
      x1: b.max.x + 3, y1: Math.max(b.max.y + 1, s.y + 1), z1: b.max.z + 3,
    }
  } catch (_) { return null }
}

// Inside the guard box (floored cells)? Mirror of castlefetch's
// insideGuard (kept local: castlefetch requires equip, so an import
// would cycle).
function insideGuardBox(guard, bp) {
  try {
    if (!guard || !bp) return false
    const x = Math.floor(bp.x), y = Math.floor(bp.y), z = Math.floor(bp.z)
    return x >= guard.x0 && x <= guard.x1 && y >= guard.y0 && y <= guard.y1 && z >= guard.z0 && z <= guard.z1
  } catch (_) { return false }
}

// Shortest horizontal push out of the box, one cell past the edge.
function guardExitBox(guard, bp) {
  const dx0 = bp.x - guard.x0, dx1 = guard.x1 + 1 - bp.x
  const dz0 = bp.z - guard.z0, dz1 = guard.z1 + 1 - bp.z
  const m = Math.min(dx0, dx1, dz0, dz1)
  if (m === dx0) return { x: guard.x0 - 1, y: Math.floor(bp.y), z: Math.floor(bp.z) }
  if (m === dx1) return { x: guard.x1 + 1, y: Math.floor(bp.y), z: Math.floor(bp.z) }
  if (m === dz0) return { x: Math.floor(bp.x), y: Math.floor(bp.y), z: guard.z0 - 1 }
  return { x: Math.floor(bp.x), y: Math.floor(bp.y), z: guard.z1 + 1 }
}

// Cells that make a dig wet (swim.js executor-water minus lava): mining
// through them is ~5x slower without aqua affinity, the bot must stand in
// water, and the drop floats off — the prod 22:04 stall (dj3: lakebed
// dirt, minutes of silent digging).
const WET = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])
// True when digging (x, y, z) means digging wet: water in the cell above
// (a submerged target) or around it at target/head level (the hole
// floods, or the bot stands in water to reach it). Null reads are dry
// (unloaded chunk, unknown — the deep.js precedent: only confirmed
// blocks decide).
function wetDig(bot, x, y, z) {
  if (!bot || typeof bot.blockAt !== 'function') return false
  const ring = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1]]
  const fx = Math.floor(x)
  const fy = Math.floor(y)
  const fz = Math.floor(z)
  for (const [dx, dy, dz] of ring) {
    let n = null
    try {
      const b = bot.blockAt(new Vec3(fx + dx, fy + dy, fz + dz))
      n = b && b.name
    } catch (_) { n = null }
    if (typeof n === 'string' && WET.has(n)) return true
  }
  return false
}

// A submerged body digs ~5x slower and every drop floats off, so no
// candidate near it is worth starting (dj3 rig: a sunk body dug buried
// lakebed stone the ring reads as dry, and only the deadline saved it).
// Feet AND head both water: wading (feet only) still digs a dry bank
// fine. Nulls read dry (unloaded chunk — the wetDig precedent).
function bodyUnderwater(bot, bp) {
  if (!bot || typeof bot.blockAt !== 'function' || !bp) return false
  try {
    const feet = bot.blockAt(new Vec3(Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)))
    const head = bot.blockAt(new Vec3(Math.floor(bp.x), Math.floor(bp.y) + 1, Math.floor(bp.z)))
    const fn = feet && feet.name
    const hn = head && head.name
    return (typeof fn === 'string' && WET.has(fn)) && (typeof hn === 'string' && WET.has(hn))
  } catch (_) { return false }
}

function quarryPick(bot, ctx, job) {
  const work = require('./quarry-pick')
  const gen = stepGen(ctx)
  const active = (window, started) => ctx.step === 'equip' && ctx.equip?.quarryPick === job && stepGen(ctx) === gen && job.safe(window, started)
  if (work.hasPick(bot)) { stepDone(ctx, gen); return }
  const op = active() && work.plan(bot, ctx, job.source)
  if (!op) { stepFailed(ctx, 'equip-quarry-pick', gen); return }
  ctx.equipInFlight = true
  void work.perform(bot, ctx, op, job.source, active).then(landed => {
    if (!active()) return
    if (work.hasPick(bot)) stepDone(ctx, gen)
    else if (!landed) stepFailed(ctx, 'equip-quarry-pick', gen)
  }).catch(() => {
    if (active()) stepFailed(ctx, 'equip-quarry-pick', gen)
  }).finally(() => { ctx.equipInFlight = false })
}

// A raw scaffold mine has no return trail. Leave fleet prep stone demand
// to castlefetch even outside the site wait, including stale equip pins.
function deferScaffold(ctx) {
  const st = ctx?.castle
  return st?.fleetProject && st.phase === 'prep' && !st.parked &&
    !(ctx.home?.ownerRequestedBuild && !ctx.home.built) && require('./packroom').ordinaryStorageWork(ctx)
}

function equip(bot, ctx) {
  if (ctx.equipInFlight) return // exactly one op at a time
  if (ctx.stepPick?.source === 'fleet-prep-pick' && ctx.equip?.quarryPick) { quarryPick(bot, ctx, ctx.equip.quarryPick); return }
  const bp = bot.entity && bot.entity.position
  if (!bp) return
  const st = (ctx.equip && typeof ctx.equip === 'object') ? ctx.equip : (ctx.equip = {})
  // A wooden/golden pickaxe upgrades to stone while the chain can land
  // (x15): rank-0 mines no ore, and the kit header promises stone. The
  // table probe keeps it opportunistic — without a verified station the
  // step digs scaffold exactly as before instead of failing no-table.
  const upgradePick = stoneUpgradeDue(bot) && tableReady(bot, ctx)
  // neuc.59: on v2 with an active castle a held pick is not enough — the
  // budget tops up inside this run (goal.js frozen: no new force, the kit
  // word stays 'pickaxe=yes' while one pick is held). isV2 first: v1 never
  // takes an extra inventory read (the flaky-inventory tests pin the count).
  const budgetPick = isV2(bot) && hasPickaxe(bot) && hasSword(bot) && !upgradePick && pickBudgetDue(bot, ctx)
  const kind = !hasPickaxe(bot) || upgradePick || budgetPick ? 'pickaxe' : !hasSword(bot) ? 'sword' : null
  if (!kind) {
    // Armor (prod 2026-11-20: unarmored deaths to day mobs): any piece the
    // pack's materials make goes through the same table craft path.
    const armor = isV2(bot) && fightMod.armorCraftable(bot) // v2 only: v1 tests pin the inventory reads
    if (armor) {
      issueToolOp(bot, ctx, { item: armor, tabled: true })
      return
    }
    if (deferScaffold(ctx) || scaffoldCount(bot) >= SCAFFOLD_FULL) {
      stepDone(ctx)
      resetRunCounters(ctx)
      return
    }
    digTick(bot, ctx, st, bp)
    return
  }
  if (kind === 'pickaxe' && pickRearm(bot, ctx)) return
  const op = toolOp(bot, kind)
  if (!op) return
  if (op.fail) {
    fail(bot, ctx, kind, new Error(op.fail))
    return
  }
  issueToolOp(bot, ctx, op)
}

// One tool craft op through the table path (shared by equip's run and the
// castlefetch spare-pick fallback below).
function issueToolOp(bot, ctx, op) {
  if (op.tabled) {
    const make = ownTableOp(bot, ctx, op)
    if (make) {
      craftOne(bot, ctx, make)
      return
    }
    ctx.equipInFlight = true
    const gen = stepGen(ctx)
    void tableFor(bot, ctx).then(
      (t) => {
        ctx.equipInFlight = false
        if (!t) return // walking into reach: stay silent, retry next tick
        const found = craftMod.recipes(bot, op.item, t.block)
        if (found.length === 0) {
          fail(bot, ctx, op.item, new Error('no-recipe'), gen)
          return
        }
        craftOne(bot, ctx, { item: op.item, recipe: found[0], count: 1, table: t.block, onSettle: op.onSettle }, gen)
      },
      (err) => {
        ctx.equipInFlight = false
        fail(bot, ctx, op.item, err, gen)
      },
    )
    return
  }
  craftOne(bot, ctx, op)
}

// Spare-pick top-up for the castlefetch fallback (neuc.59): a v2 stone leg
// tops up the budget at its start, one craft per tick, because the refill
// rarely gets an equip run in castle mode (goal.js only dispatches equip
// with a whole kit while scaffold < SCAFFOLD_LOW, and the castle's stone
// reserve keeps it above). True when the tick is consumed (due and crafting,
// or a craft already in flight), false when the budget is not due — the
// caller then digs as before. Async failures settle through the shared
// fail path (stale-dropped outside the equip step, never poisoning it).
// Consecutive topped-up ticks with no pick landing before the slow give-up
// fires (round-3 review): table walks settle nothing, so dry SETTLES alone
// cannot bound a walk loop (tableFor gives up at 20 walkWaits, then the
// next tick walks again). 40 is well above a healthy top-up — a landed pick
// resets — and far below a wedged leg.
const SPARE_TICK_CAP = 40
function craftSparePick(bot, ctx) {
  try {
    if (ctx.equipInFlight) return true
    if (!pickBudgetDue(bot, ctx)) return false
    // Give-up (round-2 review): async failures settle stale-dropped outside
    // the equip step (fail() early-returns when step !== 'equip'), so a
    // broken table path would retry every tick and the leg would never dig.
    // Two caps per leg. Fast: consecutive settled dry crafts (the
    // craft-stall 3) — walks and precursors settle nothing and never
    // increment (round-3 review). Slow: SPARE_TICK_CAP true ticks with no
    // pick landing, bounding the walk loop. A landed pick resets both.
    const f = ctx.castleFetch
    if (f && f.spareGiveUp) return false
    if (f) {
      const picks = pickCount(bot)
      if (typeof f.spareTickPicks !== 'number' || picks > f.spareTickPicks) {
        f.spareTicks = 0
        f.spareTickPicks = picks
      } else if ((f.spareTicks = (f.spareTicks | 0) + 1) >= SPARE_TICK_CAP) {
        f.spareGiveUp = true
        return false
      }
    }
    const op = toolOp(bot, 'pickaxe')
    if (!op || op.fail) return false
    if (op.item.endsWith('_pickaxe')) {
      const leg = f || null
      try {
        op.onSettle = (landed) => {
          try {
            if (!leg || ctx.castleFetch !== leg || leg.spareGiveUp) return
            if (landed) {
              leg.spareTries = 0
              leg.spareTickPicks = pickCount(bot)
              leg.spareTicks = 0
            } else if ((leg.spareTries = (leg.spareTries | 0) + 1) >= CRAFT_STALL_STRIKES) {
              leg.spareGiveUp = true
            }
          } catch (_) { /* accounting best-effort */ }
        }
      } catch (_) { /* accounting best-effort */ }
    }
    issueToolOp(bot, ctx, op)
    return true
  } catch (_) { return false }
}

// Pickless castle (idkcraft-vmzq.37, prod: the pick wore out in a forage
// tunnel at y~40 and the castle walk wedged a no-dig body there for 17
// min). With no pickaxe at all, an active castle and the body underground
// (REARM_BELOW under the site floor) the pick goes through craftany, which
// also makes and places the table beside the body — the tool path below
// waits for a station a far site never has. At the site a ready batch
// still lays first (vmzq.19: castle outranks equip). goal.js reads the
// same probe (facts.rearm); a pack that cannot fund it keeps the old path.
const PICK_REARM = ['stone_pickaxe', 'wooden_pickaxe']
const PICK_REARM_KEY = `${PICK_REARM.join(',')}x1`
const REARM_BELOW = 4
function pickRearmDue(bot, ctx) {
  try {
    if (!require('./explore').castleActive(ctx) || hasPickaxe(bot)) return false // castle first: no inventory read off-castle
    const p = bot.entity.position
    if (!(p.y < ctx.castle.site.y - REARM_BELOW)) return false
    if (ctx.craftany && ctx.craftany.key === PICK_REARM_KEY) return true
    ctx.craftanyLocal = true
    try {
      return !!require('./craftany').planCraft(bot, ctx, PICK_REARM, 1).ok // deferred: craftany requires equip
    } finally { ctx.craftanyLocal = false }
  } catch (_) { return false }
}
// Local only (revmux 01): ctx.craftanyLocal makes craftany/tableFor skip a
// known table out of reach — a buried body cannot walk to the surface
// one, it places its own beside it. A failed rearm is a spot verdict
// (sealed pocket, no table cell), never the day latch: the hand staircase
// moves the body and the next equip retries.
function pickRearm(bot, ctx) {
  if (!pickRearmDue(bot, ctx)) return false
  const fresh = !(ctx.craftany && ctx.craftany.key === PICK_REARM_KEY)
  let r = null
  try {
    ctx.craftanyLocal = true
    r = require('./craftany')(bot, ctx, PICK_REARM, 1)
  } finally { ctx.craftanyLocal = false }
  if (fresh && r === 'running') {
    try { console.log('equip rearm: pickless underground castle, crafting a pick here') } catch (_) { /* log best-effort */ }
  }
  if (r === 'running' || (r && r.done)) return true
  stepFailed(ctx, 'equip-pickaxe')
  resetRunCounters(ctx)
  try { console.error(`equip rearm failed: ${(r && r.line) || 'craft-failed'}`) } catch (_) { /* log best-effort */ }
  return true
}

// g0z.25 slow-path settle (gear PHANTOM_SETTLE_MS parity): the fast-path
// resync below already shows final truth for table crafts (assayed 5/5 on
// Paper 26.1.2); the settle is for 2x2 flicker (server-side application
// lags the op there) and lag-stretched heals.
const VERIFY_SETTLE_MS = 500

function craftOne(bot, ctx, op, gen = stepGen(ctx)) {
  if (typeof bot.craft !== 'function') {
    fail(bot, ctx, op.item, new Error('bot.craft missing'), gen)
    return
  }
  const st = (ctx.equip && typeof ctx.equip === 'object') ? ctx.equip : (ctx.equip = {})
  // Count base for the pickaxe landing check below (neuc.59).
  const pickBase = op.item.endsWith('_pickaxe') ? pickCount(bot) : 0
  // Settle reporting (neuc.59): the castlefetch spare-pick fallback counts
  // settled dry crafts per leg. Absent for every other caller: zero change.
  let reported = false
  const report = (landed) => {
    if (reported) return
    reported = true
    try { if (op && typeof op.onSettle === 'function') op.onSettle(!!landed) } catch (_) { /* accounting best-effort */ }
  }
  ctx.equipInFlight = true
  // Exactly-once settlement: a hung window (live ghost reads) must fail
  // loudly on a deadline, never freeze the menu with the flag stuck.
  let settled = false
  let timedOut = false
  const finish = (fn) => {
    if (settled) return
    settled = true
    ctx.equipInFlight = false
    if (typeof fn === 'function') fn()
  }
  const landedNow = () => op.item === 'stick' ? countItems(bot, (n) => n === 'stick') > 0
    : op.item.endsWith('_planks') ? true // planks feed the next op, not the kit
    : op.item === 'crafting_table' ? countItems(bot, (n) => n === 'crafting_table') > 0
    // Rank-aware (x15): a ghost upgrade must strike — any-pickaxe reads
    // the old wooden as landed and burns the cobble retrying. Fresh
    // wooden crafts are unchanged (rank 0 landed == hasPickaxe).
    // Count-aware too (neuc.59): a spare-pick craft lands exactly one more
    // pick — rank alone reads a held stone as landed and would chat fakes
    // on a ghost (rwuu). The rank half still refuses a ground pickup of a
    // lesser pick as a landing.
    : op.item.endsWith('_pickaxe') ? pickCount(bot) > pickBase && bestPickRank(bot) >= pickRank(op.item)
    : ARMOR_RE.test(op.item) ? countItems(bot, (n) => n === op.item) > 0 || wornItems(bot, op.item) > 0
    : hasSword(bot)
  const run = async () => {
    try {
      await craftMod.safeCraft(bot, op.recipe, op.count, op.table, { ctx, item: op.item })
    } catch (err) {
      finish(() => fail(bot, ctx, op.item, err, gen))
      report(false)
      return
    }
    // g0z.25 escalating verify: the immediate post-craft model lies
    // (assayed 11/11 landed products invisible at once on Paper 26.1.2),
    // so the strike judge reads post-resync truth, never the raw model. A
    // miss escalates to settle+resync (2x2 server-side flicker, lag) —
    // inFlight stays up through the verify, like gear's settle.
    if (timedOut) return
    try { await craftMod.syncInventory(bot) } catch (_) { /* unverified: the recount below still decides */ }
    if (timedOut) return
    let landed = landedNow()
    if (!landed) {
      await new Promise((resolve) => setTimeout(resolve, VERIFY_SETTLE_MS))
      if (timedOut) return
      try { await craftMod.syncInventory(bot) } catch (_) { /* unverified: the recount below still decides */ }
      if (timedOut) return
      landed = landedNow()
    }
    report(landed)
    finish()
    const strikes = (st.made && st.made[op.item]) || 0
    if (!landed) {
      // A strike is silent: the 'equipped' chat below is only for a landed
      // craft (rwuu — prod chatted two fakes per stall and lied to the owner).
      st.made = st.made || {}
      st.made[op.item] = strikes + 1
      if (st.made[op.item] >= CRAFT_STALL_STRIKES) {
        try { console.error(`equip craft-stall item=${op.item} slots: ${craftMod.slotSummary(bot)}`) } catch (_) { /* logging best-effort */ }
        fail(bot, ctx, op.item, new Error('craft-stall'), gen)
      }
      return
    }
    if (st.made) {
      try { delete st.made[op.item] } catch (_) { /* guard best-effort */ }
    }
    if (op.item === 'crafting_table') {
      // ajoe day cap: the next tick's tableFor places it beside us.
      if (landed) ctx.equipTableDay = dayOf(bot)
      return
    }
    if (op.item.endsWith('_sword') || ARMOR_RE.test(op.item)) {
      try { fightMod.equipGear(bot) } catch (_) { /* best-effort: fight equips anyway */ }
    }
    try { bot.chat(`equipped ${op.item}`) } catch (_) { /* chat best-effort */ }
  }
  const timeout = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('craft-timeout')), 30000)
    if (t && typeof t.unref === 'function') t.unref()
  })
  void Promise.race([run(), timeout]).catch((err) => {
    timedOut = true
    report(false)
    finish(() => fail(bot, ctx, op.item, err, gen))
  })
}

// Our own placement inside the house footprint (box + apron): the recycle
// equip must not dig (idkcraft-6x7.12). Outside the footprint our pillars
// stay diggable pre-dahd refills (see the scan filter above).
function ownInFootprint(ctx, block) {
  try {
    const pos = block && block.position
    if (!pos || !ctx || !ctx.home) return false
    return isOwnPlaced(ctx, block) && !!inHouseFootprint(ctx.home, pos)
  } catch (_) { return false }
}

function digTick(bot, ctx, st, bp) {
  if (st.digs == null) st.digs = 0
  // Reserved slot (g0z.26 R2): the pack stops growing at PACK_RESERVE with
  // no adopted chest and nobody online — the last slot is the bootstrap
  // chest craft's room. Fails (held, never day-latched) so stockpile banks.
  let reserved = false
  try {
    const pack = require('./packroom')
    reserved = pack.slotReserved(bot, ctx) ||
      pack.workCapacityBlocked(bot, ctx, name => name === 'cobblestone')
  } catch (_) { reserved = false }
  if (reserved) {
    fail(bot, ctx, 'pack-full', new Error('pack full, banking first'))
    return
  }
  // v2 Baritone body (idkcraft-neuc.53): one MineProcess does the whole
  // scaffold loop — Baritone scans, paths, digs and walks over the drops
  // until the kit is full. The pack-reserve guard above still runs (a pack
  // invariant, not the dig loop); the v1 scan/approach/dig below is
  // unreached on v2. Rejects fail 'blocks' so the atl.4 hold and the
  // equipLatched wording keep working.
  if (typeof bot.mine === 'function') {
    const need = SCAFFOLD_FULL - scaffoldCount(bot)
    if (need <= 0) return
    if (ctx.equipDigInFlight) return
    if (bot.openChest && require('./acquire').fromChest(bot, ctx, ['dirt', ...STONE_ITEMS], SCAFFOLD_FULL) === 'running') return
    const gen = stepGen(ctx)
    let settled = false
    const done = (fn) => {
      if (settled) return
      settled = true
      ctx.equipDigInFlight = false
      if (typeof fn === 'function') fn()
    }
    // Forbid real no-go zones for the body only: the castle site and the
    // house footprint (box + apron) plus our own placements in it. Never
    // the block underfoot through protectedReason — that is a dig
    // allow-list and fires for water, air, paths and farmland, which would
    // trip the leash on every swim, jump apex and village crossing
    // (round-1 core-4). Block-level protection rides the #set avoid lists
    // from Movements; this leashes the body.
    const forbid = (pos) => {
      try {
        if (!pos || typeof pos.x !== 'number') return false
        if (ctx && ctx.castle && ctx.castle.site && onSite(ctx.castle, pos)) return true
        if (ctx && ctx.home && inHouseFootprint(ctx.home, pos)) return true
        if (typeof bot.blockAt !== 'function') return false
        const b = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y) - 1, Math.floor(pos.z)))
        if (!b) return false
        return ownInFootprint(ctx, b)
      } catch (_) { return false }
    }
    // Cell-level home guard (round-2 core-4): Baritone picks the nearest
    // dirt, which from the porch is porch dirt — the body leash cannot
    // stop a break made from reach. The mod snapshots the footprint +
    // apron box at begin and stops on the first break inside.
    const guard = equipGuardBox(ctx && ctx.home)
    // Start outside the box (round-3 core-2): from the porch the nearest
    // dirt is guarded — one break, one failed leg, every leg, then the day
    // latch. Walk out first (latched per run, bounded); a wedged walk
    // mines anyway and trips end it loudly. No in-flight flag on walk
    // ticks — the next tick must reach digTick again.
    if (guard && insideGuardBox(guard, bp)) {
      const exit = st.guardExit || (st.guardExit = guardExitBox(guard, bp))
      issueGoal(bot, ctx, new goals.GoalNear(exit.x, exit.y, exit.z, 0), `equip-guard:${exit.x},${exit.z}`, false)
      st.guardWaits = (st.guardWaits || 0) + 1
      if (st.guardWaits <= 30) return
    }
    // A goal key while the mine owns the body (round-3 core-3): stopOnce
    // gates on lastGoalKey !== 'idle' before it ever reads the goal.
    // The in-flight flag lands here too — walk ticks above must not hold
    // it, or the next tick returns early and the walk-out wedges.
    ctx.lastGoalKey = 'mine:equip'
    ctx.equipDigInFlight = true
    bot.mine(digTargets(bot), need, { radius: 12, forbid, guard }).then(
      () => done(),
      (err) => {
        // mine-stopped settles quietly (round-2 core-2): same step/gen as
        // a borrowing fight — the next tick re-issues instead of failing
        // the step out from under it.
        if (err && err.message === 'mine-stopped') { done(); return }
        done(() => fail(bot, ctx, 'blocks', err instanceof Error ? err : new Error(String(err)), gen))
      },
    )
    return
  }
  if (st.digs >= DIG_STALL_STRIKES) {
    fail(bot, ctx, 'blocks', new Error('dig-stall'))
    return
  }
  const names = digTargets(bot)
  let found = null
  try {
    found = bot.findBlocks && bot.findBlocks({
      matching: (b) => !!b && typeof b.name === 'string' && names.includes(b.name),
      maxDistance: 12,
      count: 16, // the wet filter below shrinks the pool: scan wider
      // idkcraft-0mlh: skip protected ground (house apron) in the scan, so
      // 16 porch cells near the door never starve the pool into no-dirt.
      // idkcraft-6x7.12: skip our own placements in the footprint — since
      // dahd filled placedByBot in prod, the scan offered our own approach
      // pillars in the footprint (nearest dirt around) and the refill dug
      // them, so the next approach re-pillared: net-zero dirt, extra
      // wedged walks. Footprint-only: outside pillars stay pre-dahd
      // refills (rig runs 7/9: skipping them lengthened mid-build refill
      // walks into dig-unreachable starvation, scaffold 0, then build
      // wedges) — they are also the short doorway exits, not churn.
      useExtraInfo: (b) => protectedReason(bot, b, ctx) === null && !ownInFootprint(ctx, b),
    })
  } catch (_) { found = null }
  if (!found || !found.length) {
    fail(bot, ctx, 'blocks', new Error('no-dirt'))
    return
  }
  // Never dig the ground under our own feet: dig around, not down.
  // Hand-diggable dirt first: stone needs the pickaxe in hand, so it is the
  // fallback when no dirt is near. findBlocks yields positions, so resolve
  // names through blockAt (unit mocks may carry the name already).
  const feetX = Math.floor(bp.x)
  const feetY = Math.floor(bp.y) - 1
  const feetZ = Math.floor(bp.z)
  const cands = []
  let wetSkipped = 0
  const sunk = bodyUnderwater(bot, bp)
  for (const v of found) {
    if (!v || typeof v.x !== 'number') continue
    if (Math.floor(v.x) === feetX && Math.floor(v.y) === feetY && Math.floor(v.z) === feetZ) continue
    // Never the castle's ground (g0z.4 rig: scaffold dirt dug out of the
    // castle floor). Deferred require: castlefetch -> castle -> build chain.
    if (ctx && ctx.castle && ctx.castle.site && onSite(ctx.castle, v)) continue // oqul.11: was castlefetch.onSite
    let name = typeof v.name === 'string' ? v.name : null
    let blk = null
    if (!name && bot.blockAt) {
      try { blk = bot.blockAt(new Vec3(v.x, v.y, v.z)) } catch (_) { blk = null }
      if (blk && typeof blk.name === 'string') name = blk.name
    }
    if (!name || !names.includes(name)) continue
    if (sunk || wetDig(bot, v.x, v.y, v.z)) { wetSkipped++; continue } // dj3: never dig wet
    const hard = name === 'stone' || name === 'cobblestone'
    cands.push({ v, blk, name, hard, d: Math.hypot(v.x - bp.x, v.y - bp.y, v.z - bp.z) })
  }
  cands.sort((a, b) => ((a.hard ? 1 : 0) - (b.hard ? 1 : 0)) || (a.d - b.d))
  const blockOf = (c) => c.blk || { name: c.name, position: c.v }
  const pick = cands.find((c) => !ownInFootprint(ctx, blockOf(c)) && canBreak(bot, blockOf(c), ctx))
  if (!pick) {
    if (cands[0]) { const d0 = denyReason(bot, blockOf(cands[0]), ctx); logDeny(blockOf(cands[0]), d0) } // idkcraft-drq: scaffold, not the hut
    if (wetSkipped > 0) {
      try { console.log(sunk ? `equip: body underwater, skipped ${wetSkipped} dig target(s)` : `equip: skipped ${wetSkipped} wet dig target(s)`) } catch (_) { /* logging best-effort */ }
    }
    fail(bot, ctx, 'blocks', new Error('no-dirt'))
    return
  }
  const block = pick.v
  // Approach walks share one patience budget with the table walk above: a
  // goal the body never reaches is a stall, failed loudly for the atl.4
  // hold instead of idled on forever. A dig attempt resets it.
  const approach = (key, range) => {
    if (key !== ctx.lastGoalKey && bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') {
      issueGoal(bot, ctx, new goals.GoalNear(block.x, block.y, block.z, range), key, false)
    }
    st.approachWaits = (st.approachWaits || 0) + 1
    if (st.approachWaits > 30) fail(bot, ctx, 'blocks', new Error('dig-unreachable'))
  }
  if (pick.d > DIG_REACH) {
    // Walk into reach, then dig on a later tick.
    approach(`equip-dig:${Math.floor(block.x)},${Math.floor(block.y)},${Math.floor(block.z)}`, 3)
    return
  }
  if (pick.d > PICKUP_REACH) {
    // Close enough to dig, too far to collect: step in so the drops land
    // at the feet (see PICKUP_REACH above).
    approach(`equip-pickup:${Math.floor(block.x)},${Math.floor(block.y)},${Math.floor(block.z)}`, 1)
    return
  }
  st.approachWaits = 0
  if (ctx.equipDigInFlight || typeof bot.dig !== 'function') return
  // No-gain limit (dj3): consecutive digs that never grow the kit (drops
  // lost, ghost digs) fail dig-stall so the menu moves on. The snapshot
  // is taken at dig start and compared at the NEXT dig start, so pickups
  // have a full dig cycle to land before a strike counts.
  const kit = scaffoldCount(bot)
  if (st.lastScaffold != null && kit <= st.lastScaffold) {
    st.noGain = (st.noGain || 0) + 1
    if (st.noGain >= DIG_NOGAIN_STRIKES) {
      fail(bot, ctx, 'blocks', new Error('dig-stall'))
      return
    }
  } else {
    st.noGain = 0
  }
  st.lastScaffold = kit
  ctx.equipDigInFlight = true
  const gen = stepGen(ctx)
  st.digs++
  try {
    console.log(`equip digging ${pick.name} at ${Math.floor(block.x)} ${Math.floor(block.y)} ${Math.floor(block.z)} scaffold=${kit}`)
  } catch (_) { /* logging best-effort */ }
  // Exactly-once settlement (craftOne shape): a hung driver (ghost block,
  // unloaded chunk) fails dig-stall on the deadline instead of wedging
  // the step with the flag stuck — the menu moves on, the next pick
  // retries with a fresh budget.
  let settled = false
  const finish = (fn) => {
    if (settled) return
    settled = true
    ctx.equipDigInFlight = false
    if (typeof fn === 'function') fn()
  }
  const run = async () => {
    try {
      const target = pick.blk || block
      // Stone dug by hand drops nothing: hold the pickaxe first.
      if (pick.hard && typeof bot.equip === 'function') {
        const held = itemsOf(bot).find((i) => i && typeof i.name === 'string' && i.name.endsWith('_pickaxe'))
        if (held) await bot.equip(held, 'hand')
      }
      await bot.dig(target)
    } catch (err) {
      finish(() => fail(bot, ctx, 'blocks', err, gen))
      return
    }
    finish()
  }
  const timeout = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('dig-stall')), DIG_TIMEOUT_MS)
    if (t && typeof t.unref === 'function') t.unref()
  })
  void Promise.race([run(), timeout]).catch((err) => {
    finish(() => fail(bot, ctx, 'blocks', err, gen))
  })
}

module.exports = equip
module.exports.SCAFFOLD_LOW = SCAFFOLD_LOW
module.exports.SCAFFOLD_FULL = SCAFFOLD_FULL
module.exports.deferScaffold = deferScaffold
module.exports.equipGuardBox = equipGuardBox
module.exports.insideGuardBox = insideGuardBox
module.exports.guardExitBox = guardExitBox
// Craft-any reuse (idkcraft-did.2): the h9z place-and-verify table contract.
module.exports.tableFor = tableFor
// Goal-gate reuse (idkcraft-x15): a rank-0 pickaxe with the stone chain,
// plus the table probe — the gate and the behaviour must agree on the
// station, or an unloaded claim diverts into an instant-done loop.
module.exports.stoneUpgradeDue = stoneUpgradeDue
module.exports.tableReady = tableReady
// Goal-gate reuse (idkcraft-ipn.11): the same-reason day latch — the menu
// reads it, the behaviour counts it (beds sheepLatched mirror).
module.exports.equipLatched = equipLatched
module.exports.EQUIP_LATCH = EQUIP_LATCH
module.exports.pickRearmDue = pickRearmDue
// Pick-budget reuse (idkcraft-neuc.59): the castlefetch fallback crafts
// through this helper when the refill never gets an equip run.
module.exports.PICK_BUDGET = PICK_BUDGET
module.exports.pickUsesLeft = pickUsesLeft
module.exports.pickBudgetNeed = pickBudgetNeed
module.exports.pickBudgetDue = pickBudgetDue
module.exports.tableUnreachableToday = tableUnreachableToday
module.exports.craftSparePick = craftSparePick
