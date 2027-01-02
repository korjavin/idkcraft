'use strict'

// Survival acquisition has its own state: a material forage failure and its
// cooldown must survive this leg. Window flights also outlive cancellation.
const bring = require('./bring')
const forage = require('./forage')
const { stepDone, stepFailed } = require('../step')
const { LOW_HP_FOOD, LOW_HP_GATE_MS, lowHpNoFood, needsFood } = require('../health-gate')
const craftany = require('./craftany')
const { foodChestView, chestKeyOf, CHEST_SIGHT_MAX } = require('./stockpile')
const { Vec3 } = require('vec3')
const { lidBlocked } = require('../supply-chests')
const foodRoutes = require('../food-route-memory')

const RETRY_MS = 60000
const RETRY_MAX_MS = 900000 // repeated empty runs: 1, 2, 4, 8, 15 min
const WINDOW_TIMEOUT_MS = 30000
const BREAD_TIMEOUT_MS = 120000 // walk + table make/place + craft, then the RETRY_MS cooldown
// prod 2026-12-10 bot4 (h0lo.26): empty chests, then 219 s idle inside one run.
// Whole-run bound: a run that has not eaten by then strikes its cooldown and the body goes back to work.
const RUN_MS = 180000
const EPISODE_MS = 600000 // one hunger episode tours chests at most this long, across runs
const stockpile = require('./stockpile')
// Chest loop: a healthy but hungry body with no meal also draws from a chest
// whose read holds food, or one never/long ago read (stockpile.chestHope).
// prod 2026-11-19: every death in the hour was in foodRecovery — food sat at
// 9-16 with an empty pack, so health never regenerated (needs food >= 18) and
// the fetch began only once fights had already worn it down. Fetch at the
// regen line, while healthy, and carry a reserve.
const HUNGRY_FOOD = 18
const HUNGRY_FULL_HP = 19
const HUNGRY_FULL_FOOD = 14
const HUNGRY_WANT = 8// bounded draw: a reserve, the rest stays for others
// Owner 2026-11-12: food anywhere, castle or not. Remembered chests up to the
// explore spiral cap when critical (food<=2 or health<6), else a shorter walk;
// failAt TTL (markChestFailed) bounds the retries.
const FOOD_CHEST_RADIUS = 256 // = explore MAX_RADIUS
const HUNGRY_CHEST_RADIUS = 64
const CHEST_DANGER_MS = 60000

// Night is shelter time, except a starving body (health<LOW_HP_FOOD or food 0) eats first.
const foodTime = (bot, facts) => facts.time === 'day' || facts.health < LOW_HP_FOOD || bot.food === 0

const isEdible = (n) => require('../reflexes').EDIBLE_FOODS.has(n)
// Rotten flesh: a chest target only when starving and no chest hopes for real food;
// an opened chest with no real food can supply a single emergency reserve.
const orRotten = (n) => isEdible(n) || n === require('../reflexes').LAST_RESORT
// Wheat feeds the bread rung: wanted from chests until the pack holds one loaf's worth.
const withWheat = (bot, f) => (n) => f(n) || (n === 'wheat' && wheatCount(bot) < 3)
// All known chests read dry of food: skip the chest rung this long (= a chest
// snapshot's freshness) and produce food instead (hunt, harvest, bread).
const DRY_MS = require('../cheststock').REMEMBERED_DRY_MS
const chestsDry = (ctx) => !!(ctx && ctx.foodChestDryUntil && Date.now() < ctx.foodChestDryUntil)
const HARVEST_CAP = 8
const HARVEST_WALK_TICKS = 40
// h0lo.59: a crop/plant cell the body could not reach stays out of every pick
// this long, whatever lifts the cooldown (prod: one leaf 157x in 30 min).
const UNREACHABLE_MS = 600000
const cellKey = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
const unreachable = (ctx, p) => !!(ctx && ctx.foodUnreachable && ctx.foodUnreachable[cellKey(p)] > Date.now())
function markUnreachable(ctx, p) {
  if (!ctx || !p) return
  const now = Date.now()
  const m = {}
  for (const [k, t] of Object.entries(ctx.foodUnreachable || {})) if (t > now) m[k] = t
  m[cellKey(p)] = now + UNREACHABLE_MS
  ctx.foodUnreachable = m
  console.log(`food recovery unreachable at=${cellKey(p)} retry_in=${UNREACHABLE_MS / 1000}s`)
}
// Seen as the foodRecovery step whatever step asks (available() runs under another
// step): the dig guard opens ripe crops to that step, so offer and dig agree.
const ripeCrop = (bot, ctx) => {
  const now = Date.now()
  const patches = (ctx.foodFailedPatches || []).filter(p => p.until > now)
  const reachable = b => !unreachable(ctx, b.position) &&
    !patches.some(p => Math.hypot(p.x - b.position.x, p.y - b.position.y, p.z - b.position.z) <= 6)
  try { return require('./farm').mealCrop(bot, Object.create(ctx, { step: { value: 'foodRecovery' } }), reachable) } catch (_) { return null }
}
// h0lo.83 shared predicate: the running farm step will feed the body from a ripe crop.
// Hungry only: an emergency (needsFood: low food/hp) never waits on pen work or the walk to the field.
const farmFeeds = (bot, ctx, crop) => {
  try { return !needsFood({ health: bot.health, food: bot.food }) && require('./farm').worksField(ctx) && !!(crop || ripeCrop(bot, ctx)) } catch (_) { return false }
}
const source = (kind, result, extra = '') => console.log(`food source=${kind} result=${result}${extra}`)

function noMeal(bot, ctx) {
  try { const items = bot.inventory.items(); return Array.isArray(items) && !require('../reflexes').mealFor(bot, ctx || {}, items) } catch (_) { return false }
}

function hasMeal(bot, ctx) {
  try { const items = bot.inventory.items(); return Array.isArray(items) && !!require('../reflexes').mealFor(bot, ctx || {}, items) } catch (_) { return false }
}

function hungry(bot, ctx, facts, sources = () => foodSources(bot, ctx)) {
  if (!bot || !facts || process.env.BOT_BODY !== 'baritone' || !foodTime(bot, facts) || !(bot.food < HUNGRY_FOOD) || facts.health < LOW_HP_FOOD) return false
  if (ctx && (ctx.llmOrder || ctx.taskPlanArgs)) return false
  // h0lo.90 (prod bot3: 9 runs at health 19 food 16-17): a full-health body with food to spare keeps working
  if (facts.health >= HUNGRY_FULL_HP && bot.food >= HUNGRY_FULL_FOOD) { if (ctx) ctx.foodNoSource = false; return false }
  // Source ladder (src/source-ladder.js): pack bread, a near chest, then a
  // hunt; chestSearch (the long-trip rung) only once none of these serves.
  if (!noMeal(bot, ctx)) return false
  const src = sources().length > 0
  if (ctx) ctx.foodNoSource = !src // stall/JEV context: hungry with nothing to fetch, hunt or harvest
  return src
}

// A loot walk on mixed rows can pick up only the preceding crop.
// Allow that adjacent seed for the current pickup window, without waiting.
function previousSeed(bot, hv) {
  const r = hv.replant, prev = hv.missed
  if (!prev || r.retry || prev.seed === r.seed || prev.dim !== r.dim || prev.y !== r.y ||
      Math.abs(prev.x - r.x) + Math.abs(prev.z - r.z) !== 1 ||
      r.until - prev.until > require('../loot').LOOT_MS + 2000 ||
      countOf(bot, r.seed) || !countOf(bot, prev.seed)) return null
  return prev
}

function pendingPlant(ctx, bot) {
  const r = ctx?.foodRecovery
  const plant = r?.harvest?.replant
  if (!plant) return false
  // Pickup owns the body for up to LOOT_MS. Keep a seed picked up
  // during that walk without extending the wait for a missing drop.
  const left = plant.until - Date.now()
  const ready = left > 0 || (left > -require('../loot').LOOT_MS && (countOf(bot, plant.seed) > 0 || !!previousSeed(bot, r.harvest)))
  return ctx?.step === 'foodRecovery' && r?.valid && ready &&
    !ctx.llmOrder && !ctx.taskPlanArgs && ctx.work !== false && !ctx.paused && !ctx.bring && !ctx.lead && !ctx.followName && !(ctx.flat && !ctx.flat.parked)
}

function needed(bot, ctx, facts, sources) {
  // A picked-up carrot is already a meal. Give its seed a turn before
  // the food arbiter drops the step, even when the eat reflex just ran.
  if (pendingPlant(ctx, bot)) return true
  if (hungry(bot, ctx, facts, sources)) return true
  if (!bot || !facts || process.env.BOT_BODY !== 'baritone' || !foodTime(bot, facts) || !(bot.food < 18) || !needsFood(facts)) return false
  let items
  try {
    items = bot.inventory.items()
    if (!Array.isArray(items)) throw new Error('inventory unavailable')
  } catch (_) {
    if (ctx && (!ctx.foodInventoryLogAt || Date.now() - ctx.foodInventoryLogAt >= 60000)) {
      ctx.foodInventoryLogAt = Date.now()
      console.log(`food recovery inventory=unknown health=${bot.health} food=${bot.food}`)
    }
    return false
  }
  try {
    return !(ctx && (ctx.llmOrder || ctx.taskPlanArgs)) &&
      lowHpNoFood(bot, facts, false, ctx)
  } catch (_) { return false }
}

function normalFoodChest(bot, ctx) {
  return bring.pickChest(bot, ctx, { ...chestState(ctx, 1, bot, true), maxChestDistance: FOOD_CHEST_RADIUS })
}

// Only a directly visible, in-range container proves a previously failed walk unnecessary.
function directChest(bot, p) {
  const b = bot?.entity?.position
  if (!b || Math.hypot(b.x - p.x, b.y - p.y, b.z - p.z) > 4) return false
  try {
    const block = bot.blockAt(new Vec3(p.x, p.y, p.z))
    return ['chest', 'trapped_chest', 'barrel'].includes(block?.name) && bot.canSeeBlock(block)
  } catch (_) { return false }
}

function chestState(ctx, want, bot, normalOnly = false) {
  if (!Array.isArray(ctx.foodRecoveryChestSeen)) ctx.foodRecoveryChestSeen = []
  const rotten = !normalOnly && require('../reflexes').lastResortOk(bot, ctx)
  const w = (f) => normalOnly ? f : withWheat(bot, f)
  const wants = w(rotten ? orRotten : isEdible)
  const since = Math.max(ctx.foodRecovery?.endedAt || 0, (ctx.foodChestDryUntil || 0) - DRY_MS)
  const held = ctx.foodChestFailures?.until > Date.now() ? ctx.foodChestFailures.endpoints : null
  const freshStock = new Map()
  const checkRefills = !normalOnly && since > 0
  const failedRoutes = new Map()
  const reachable = new Set()
  const now = Date.now()
  for (const route of ctx.foodChestRoutes || []) {
    if (!foodRoutes.recent(route.foodNoPathAt, now)) continue
    const key = chestKeyOf(route)
    failedRoutes.set(key, route.foodNoPathAt)
    if (directChest(bot, route)) reachable.add(key)
  }
  const stock = foodChestView(bot, ctx)
  for (const [key, c] of stock.reads) {
    const lastFailure = Math.max(held?.get(key) || 0, failedRoutes.get(key) || 0)
    // A peer can report a refill, but cannot prove this body's walk reopened.
    const witness = lastFailure ? stock.own.get(key) : c
    if ((lastFailure || checkRefills) && witness?.at > (lastFailure || since) && stock.hope(c, wants) === 2) freshStock.set(key, witness.at)
  }
  // Neither losing sight nor ageing a stock read is evidence of a new source.
  const reopened = (key) => freshStock.has(key) || reachable.has(key)
  const dryExpired = !ctx.foodRecovery?.valid && ctx.foodChestDryUntil > 0 && ctx.foodChestDryUntil <= now
  const seen = dryExpired ? [] : ctx.foodRecoveryChestSeen
  const chestSeen = freshStock.size || reachable.size ? seen.filter((k) => !reopened(k)) : seen
  const takeReserve = !normalOnly && require('../reflexes').starving(bot) &&
    !countOf(bot, require('../reflexes').LAST_RESORT)
  // A creeper at the destination can be outside the body’s flee radius.
  const creepers = process.env.BOT_BODY === 'baritone' && bot?.health < 6
    ? Object.values(bot.entities || {}).filter(e => e?.name === 'creeper' && e.position && e.isValid !== false)
    : []
  let skippedDanger = false
  return {
    kind: 'food', survivalFood: true, phase: 'chestfetch', want, wants, drawWants: w(takeReserve ? orRotten : isEdible),
    have: 0, drop: null, chestSeen, freshStock,
    stocked: p => stock.hope(p, wants) === 2,
    skippedDanger: () => skippedDanger,
    chestAllowed: (p) => {
      if (process.env.BOT_BODY === 'baritone' && p && lidBlocked(bot, new Vec3(p.x, p.y, p.z))) return false
      const key = chestKeyOf(p)
      if (creepers.some(({ position: q }) => Math.abs(q.y - p.y) <= 3 && Math.hypot(q.x - p.x, q.z - p.z) <= 8) &&
          !directChest(bot, p)) {
        skippedDanger = true
        return false
      }
      const danger = ctx.foodChestDanger?.get(key)
      if (danger?.repeated && danger.until > Date.now() && process.env.BOT_BODY === 'baritone' &&
          !needsFood(bot) && !directChest(bot, p)) {
        skippedDanger = true
        return false
      }
      return reopened(key) || (!failedRoutes.has(key) && !held?.has(key) && (normalOnly || !chestsDry(ctx)))
    },
    maxChestDistance: !normalOnly && require('../reflexes').starving(bot) ? FOOD_CHEST_RADIUS : HUNGRY_CHEST_RADIUS,
  }
}

function countOf(bot, name) {
  try { return bot.inventory.items().reduce((n, i) => n + (i && i.name === name ? i.count || 0 : 0), 0) } catch (_) { return 0 }
}
const wheatCount = (bot) => countOf(bot, 'wheat')

function hasTable(bot, ctx) {
  try { return !!craftany.standingTable(bot, ctx) } catch (_) { return false }
}

// idkcraft-qxql33(b): pack wheat -> bread at a known table, or at one craftany
// makes/places (tableFor: castle cell, placement guards) from carried wood.
// craftany's own planner is the gate, so offer and execution agree. A failed
// bread leg pauses only bread (foodBreadRetryAt), not chest/forage.
function breadReady(bot, ctx) {
  if (wheatCount(bot) < 3 || (ctx && ctx.foodBreadRetryAt && Date.now() < ctx.foodBreadRetryAt)) return false
  try { return !!craftany.planCraft(bot, ctx, ['bread'], 1).ok } catch (_) { return false }
}

const planOk = (bot, ctx, item) => { try { return !!craftany.planCraft(bot, ctx, [item], 1).ok } catch (_) { return false } }

// The craft leg's next item: bread from wheat, else mushroom stew (a bowl first).
// A failed craft leg pauses every craft (foodBreadRetryAt), not chest/forage.
function craftFood(bot, ctx) {
  if (breadReady(bot, ctx)) return 'bread'
  if (!(countOf(bot, 'brown_mushroom') && countOf(bot, 'red_mushroom')) || (ctx && ctx.foodBreadRetryAt && Date.now() < ctx.foodBreadRetryAt)) return null
  const item = countOf(bot, 'bowl') > 0 ? 'mushroom_stew' : 'bowl'
  return planOk(bot, ctx, item) ? item : null
}

// h0lo.32 plant sources, tried after ripe crops: blocks to break, a per-run cap,
// and when breaking is worth it. Owner: food not only from animals.
const PLANT_SOURCES = [
  // Both mushrooms + a bowl make a stew; only worth it if a bowl is in reach.
  { kind: 'mushroom', blocks: ['brown_mushroom', 'red_mushroom'], cap: 1, // caps count per block name
    worth: (bot, ctx) => countOf(bot, 'bowl') > 0 || planOk(bot, ctx, 'bowl'), want: (bot, n) => countOf(bot, n) === 0 },
  // Apples are rare. Share three attempts across both trees and interrupted runs.
  { kind: 'apple', blocks: ['oak_leaves', 'dark_oak_leaves'], cap: 3,
    worth: (bot, ctx) => !(ctx.foodLeaves?.until > Date.now() && ctx.foodLeaves.tries >= 3), want: () => true },
]
// Player-placed leaves are persistent: a build, never food.
const wildBlock = (b) => { try { const p = b.getProperties ? b.getProperties() : null; return !p || String(p.persistent) !== 'true' } catch (_) { return true } }

function plantTarget(bot, ctx, dug = {}) {
  for (const s of PLANT_SOURCES) {
    const names = s.blocks.filter((n) => (dug[n] || 0) < s.cap && s.want(bot, n))
    if (names.length === 0 || !s.worth(bot, ctx)) continue
    let p = null
    // shortcut: "from the ground" = at most 3 above the feet (dig reach from a standing eye), no pillar or tree climb.
    const feet = bot?.entity?.position ? Math.floor(bot.entity.position.y) : Infinity
    const nearLeaf = (p) => {
      const bp = bot.entity.position
      const home = ctx.home?.site
      return Math.hypot(p.x + 0.5 - bp.x, p.y - bp.y, p.z + 0.5 - bp.z) <= 6 &&
        (!home || Math.hypot(p.x - home.x, p.z - home.z) <= HUNGRY_CHEST_RADIUS)
    }
    const ok = (b) => wildBlock(b) && !unreachable(ctx, b.position) && b.position.y <= feet + 3 &&
      (s.kind !== 'apple' || nearLeaf(b.position))
    try { p = require('./farm').nearestBlock(bot, ctx, names, ok) } catch (_) { p = null }
    if (p) return { ...p, kind: s.kind, names }
  }
  return null
}

const huntSource = (bot, ctx) => safeHunt(bot, forage.foodTarget(bot, ctx, true))
const chestSourceKey = (key) => `chest:${key}`

function foodSources(bot, ctx, order = null) {
  const active = ctx.foodRecovery?.valid && ctx.foodRecovery.chest
  const chest = order || active || chestState(ctx, 1, bot)
  const sources = []
  const craft = craftFood(bot, ctx)
  if (craft) sources.push(craft === 'bread' ? 'bread' : 'stew')
  const pos = bring.pickChest(bot, ctx, chest)?.pos
  const key = chestKeyOf(pos)
  if (order && pos) order.first = directChest(bot, pos) || chest.stocked(pos)
  if (key !== null) {
    sources.push(chestSourceKey(key))
    if (chest.freshStock?.has(key)) sources.push(`stocked:${key}:${chest.freshStock.get(key)}`)
  }
  const hunt = huntSource(bot, ctx)
  if (hunt) sources.push(`hunt:${hunt.id}`)
  const crop = ripeCrop(bot, ctx)
  // h0lo.83 (prod bot5: 334 farmbuild->foodRecovery pairs <5 s): the running farm step harvests
  // these crops into bread itself; offering them preempted it every time a cell ripened.
  if (crop && farmFeeds(bot, ctx, crop)) return sources
  // kind only: the field ripening cell after cell is no new source (prod h0lo.59: 57 lifts/30 min)
  if (crop) sources.push('crop')
  else {
    const plant = plantTarget(bot, ctx)
    // kind only: another leaf nearby is no new source to lift a cooldown
    if (plant) sources.push(`plant:${plant.kind}`)
  }
  return sources
}

function available(bot, ctx, facts) {
  if (!ctx || ctx.foodRecoveryFlight) return false
  let cachedSources
  const currentSources = () => (cachedSources ??= foodSources(bot, ctx))
  if (!needed(bot, ctx, facts, currentSources)) {
    if (!(bot && bot.food < HUNGRY_FOOD) || hasMeal(bot, ctx)) { ctx.foodEpisodeAt = 0; ctx.foodRecoverySig = null } // hunger over, not a source gap
    return false
  }
  const sources = currentSources()
  // h0lo.26: once a chest proved food-dry, an unread chest is a guess, not a
  // new source: only food seen (stocked), prey, a crop or bread lift the cooldown,
  // and past EPISODE_MS a hunger episode stops touring chests altogether.
  const chestsProvenDry = stockpile.anyFoodDry(ctx)
  // a chest whose read still shows food is known stock, not a guess
  const stockedChest = (key) => { const [x, y, z] = key.slice(6).split(',').map(Number); return stockpile.chestHope(ctx, { x, y, z }, isEdible) === 2 }
  const known = (key) => !key.startsWith('chest:') || stockedChest(key)
  const productive = (key) => !chestsProvenDry || known(key)
  // A new episode once the dry marks lapse: chests may have been restocked by then.
  if (!ctx.foodEpisodeAt || Date.now() - ctx.foodEpisodeAt >= stockpile.FOOD_DRY_MS) ctx.foodEpisodeAt = Date.now()
  if (chestsProvenDry && Date.now() - ctx.foodEpisodeAt > EPISODE_MS && !sources.some(known)) {
    if (!ctx.foodEpisodeLogAt || Date.now() - ctx.foodEpisodeLogAt >= 60000) {
      ctx.foodEpisodeLogAt = Date.now()
      console.log(`food recovery episode=over age=${Math.round((Date.now() - ctx.foodEpisodeAt) / 1000)}s sources=chest-only`)
    }
    return false
  }
  if (ctx.foodRecoveryRetryAt && Date.now() < ctx.foodRecoveryRetryAt) {
    if (ctx.foodRecoverySig == null) ctx.foodRecoverySig = sources
    // Losing a candidate supplies no reason to retry any earlier source.
    const added = sources.find((key) => !ctx.foodRecoverySig.includes(key) && productive(key))
    if (!added) return false
    console.log(`food recovery cooldown lifted: sources changed kind=${added.split(':')[0]}`)
    ctx.foodRecoveryRetryAt = 0
  }
  const wheat = wheatCount(bot)
  if (sources.length === 0 && wheat >= 3 && !(ctx.foodBreadRetryAt && Date.now() < ctx.foodBreadRetryAt) && (!ctx.foodBreadLogAt || Date.now() - ctx.foodBreadLogAt >= 60000)) {
    ctx.foodBreadLogAt = Date.now()
    console.log(`food recovery source=bread table=none why=no-table-no-wood wheat=${wheat}`)
  }
  return sources.length > 0
}

// safety = preempted by a fight/retreat/flee: not the source's fault, no strike
// (prod 2026-11-20: every retreat tick struck a bread run, strikes=11, 15 min idle).
function invalidate(ctx, safety = false, interruptedGoal = null, interruptedKey = ctx?.lastGoalKey, returningHome = false) {
  const r = ctx?.foodRecovery
  if (!r) return
  const key = safety && interruptedGoal && process.env.BOT_BODY === 'baritone' && activeChestKey(ctx, interruptedGoal)
  if (key && !ctx.foodRecoveryFlight && !directChest(r.bot, interruptedGoal)) {
    const danger = ctx.foodChestDanger ??= new Map()
    const now = Date.now()
    const repeated = danger.get(key)?.until > now
    danger.delete(key)
    // Gothic gate round trips take 63–67s. Remember the first interruption
    // across the return walk, keeping the actual diversion at one minute.
    danger.set(key, { repeated, until: now + (returningHome && !repeated ? 2 * CHEST_DANGER_MS : CHEST_DANGER_MS) })
    if (danger.size > CHEST_SIGHT_MAX + 1) danger.delete(danger.keys().next().value)
  }
  // A combat preemption resets the craft walk budget. Remember just the
  // last interrupted bench, without charging the hunger or gear cooldown.
  const tableKey = interruptedGoal && ctx.craftany?.foodTableKey?.(interruptedGoal)
  if (safety && tableKey && process.env.BOT_BODY === 'baritone' && r.valid && r.phase === 'bread' &&
      !ctx.gearInFlight && interruptedKey === 'craftany-table:' + tableKey) {
    const prior = ctx.foodTableDanger
    const now = Date.now()
    const repeated = prior?.key === tableKey && prior.until > now
    ctx.foodTableDanger = { key: tableKey, repeated, until: now + CHEST_DANGER_MS }
  }
  if (safety) r.noStrike = true
  cancel(ctx, r)
}

// prod 2026-11-19 bot4: the shared noPath reaction (unreachable.js) failed the
// step on an unreachable table, done() never ran, and the arbiter restarted the
// same bread leg every few ticks (55 restarts/10 min). A step failed from outside
// strikes the source it was on: bread pauses (next run takes chest/hunt at once),
// any other rung takes the RETRY_MS cooldown.
function failed(ctx) {
  const r = ctx && ctx.foodRecovery
  if (!r || !r.valid) return
  if (r.phase === 'bread') { ctx.foodBreadRetryAt = Date.now() + LOW_HP_GATE_MS; r.noStrike = true }
  if (r.phase === 'harvest' && r.harvest?.w) {
    if (failedApproach(ctx, r, r.harvest.w)) r.noStrike = true
  }
  console.log(`food recovery result=failed phase=${r.phase} status=${ctx.stepStatus}`)
  cancel(ctx, r)
}

// A flooded path often rules out a whole row. Try a different plot
// immediately instead of sleeping for minutes between adjacent crops.
function failedApproach(ctx, r, w) {
  markUnreachable(ctx, w)
  // A wounded, hungry worker just above the emergency threshold cannot heal either.
  const wounded = r.bot?.health <= 10 && r.bot.food < HUNGRY_FOOD
  if (w.kind || (!needsFood(r.bot) && !wounded)) return false
  const now = Date.now()
  const patches = (ctx.foodFailedPatches || []).filter(p => p.until > now)
  ctx.foodFailedPatches = [...patches, { x: w.x, y: w.y, z: w.z, until: now + RETRY_MS }]
  if (!ripeCrop(r.bot, ctx)) return false
  console.log('food recovery switching field after failed approach')
  return true
}

// The native goal must belong to this walk, even if a replacement has the same endpoint.
function activeChestKey(ctx, goal) {
  const r = ctx.foodRecovery
  if (!r?.valid || r.phase !== 'chest' || r.chest?.phase !== 'chestfetch' || ctx.foodChestGoal !== goal) return
  const key = chestKeyOf(goal)
  if (key === r.chest.foodChestTarget) return key
}

function noteChestNoPath(bot, ctx, goal, now) {
  const key = activeChestKey(ctx, goal)
  if (!key) return
  const others = (ctx.foodChestRoutes || []).filter((p) => chestKeyOf(p) !== key)
  // A failed attempt already in open range uses the usual episode backoff.
  if (!directChest(bot, goal)) {
    others.push({ x: goal.x, y: goal.y, z: goal.z, foodNoPathAt: now })
    console.log(`food recovery chest-route=noPath at=${key} retry_in=${foodRoutes.HOLD_MS / 1000}s`)
  }
  ctx.foodChestRoutes = foodRoutes.routesOf(others, now)
}

// Any end of a run that ate nothing (fail, idle no-target, preempt, retry,
// done with nothing eaten) is a strike: the cooldown doubles on repeats, so a
// trigger with no workable source cannot restart every tick. Eating resets it.
function strike(ctx, r) {
  const n = ctx.foodRecoveryFails = (ctx.foodRecoveryFails || 0) + 1
  const ms = Math.min(RETRY_MS * 2 ** (n - 1), RETRY_MAX_MS)
  ctx.foodRecoveryRetryAt = Date.now() + ms
  const current = r.bot ? foodSources(r.bot, ctx) : []
  const tried = (r.chest?.chestSeen || []).map(chestSourceKey)
  if (r.hunt?.target) tried.push(`hunt:${r.hunt.target.id}`)
  // h0lo.90: union with the earlier strikes' sources, else crop<->plant alternate and lift every cooldown (prod bot3 9x)
  // (field kinds only: bread/chest/hunt keep their own gates and may reopen)
  const fieldKinds = (ctx.foodRecoverySig || []).filter((s) => s === 'crop' || s.startsWith('plant:'))
  ctx.foodRecoverySig = [...new Set([...fieldKinds, ...(r.sources || []), ...current, ...tried])]
  // An external path failure can end chestFetch before its usual stall marks
  // the chest tried. Keep the actual endpoint across changes of nearest chest.
  const key = r.phase === 'chest' && r.chest?.phase === 'chestfetch' && r.chest.foodChestTarget
  if (key) {
    const now = Date.now()
    const previous = ctx.foodChestFailures
    const endpoints = previous?.until > now ? previous.endpoints : new Map()
    endpoints.delete(key)
    endpoints.set(key, now)
    if (endpoints.size > CHEST_SIGHT_MAX + 1) endpoints.delete(endpoints.keys().next().value) // plus the home chest
    ctx.foodChestFailures = { endpoints, until: Math.max(previous?.until || 0, ctx.foodRecoveryRetryAt) }
    // A changed pose may expose another chest while this walk is failing.
    // A source observed but never attempted is still a valid alternative.
    ctx.foodRecoverySig = ctx.foodRecoverySig.filter((s) => !s.startsWith('chest:') && !s.startsWith('stocked:'))
  }
  console.log(`food recovery cooldown strikes=${n} retry_in=${Math.round(ms / 1000)}s`)
}

// A cancelled bread run must not leave its craftany run for the next start.
function cancel(ctx, r) {
  if (r.valid) r.endedAt = Date.now()
  if (r.valid && !r.noStrike) {
    const b = r.bot
    if (b && (b.food > r.startFood || hasMeal(b, ctx))) { ctx.foodRecoveryFails = 0; ctx.foodEpisodeAt = 0; ctx.foodRecoverySig = null }
    else strike(ctx, r)
  }
  r.valid = false
  if (r.bread && ctx.craftany && ctx.craftany.key === `${r.bread.item}x1`) ctx.craftany = null
}

function run(bot, ctx) {
  let r = ctx.foodRecovery
  if (!r || !r.valid) {
    // prod 2026-11-19 bot3/bot4: the goal fsm keeps a live foodRecovery step while needed(),
    // so a struck run restarted (and struck) every tick; a cooldown ends the step instead.
    if (ctx.foodRecoveryRetryAt && Date.now() < ctx.foodRecoveryRetryAt) { stepFailed(ctx, 'cooldown'); return }
    // food<6 is an emergency like low hp: chest, then hunt (prod: Easy holds hp at 10)
    const hungryRun = !needsFood({ health: bot.health, food: bot.food })
    const chest = chestState(ctx, bot.health < 6 ? 1 : HUNGRY_WANT, bot)
    const sources = foodSources(bot, ctx, chest)
    ctx.foodRecoveryChestSeen = chest.chestSeen
    const hasChest = sources.some((key) => key.startsWith('chest:'))
    // A stocked or directly accessible chest beats harvest. A distant
    // unread chest can wait until the local field has been checked.
    const cropFirst = sources.includes('crop') && !chest.first
    // A field source can reopen an expired tour. Use it before another blind walk.
    const fieldFirst = hungryRun && !chest.first && ctx.foodEpisodeAt && Date.now() - ctx.foodEpisodeAt > EPISODE_MS &&
      stockpile.anyFoodDry(ctx) && sources.some(key => /^(hunt|plant):/.test(key))
    const skipChest = fieldFirst || (!hasChest && (chestsDry(ctx) || chest.skippedDanger()))
    const phase = sources.includes('bread') || sources.includes('stew') ? 'bread' : cropFirst ? 'harvest' : skipChest ? 'hunt' : 'chest'
    // A brief fight can interrupt pickup. Resume just the nearby seed
    // action, never a cancelled walk or any previous break target.
    const seed = r?.noStrike && r.harvest?.replant
    r = ctx.foodRecovery = { valid: true, hungry: hungryRun, sources, chest, phase, cropFirst, startFood: bot.food, at: Date.now() }
    if (seed?.until > Date.now() && seed.dim === bot.game?.dimension && bot.entity?.position &&
        Math.hypot(seed.x + 0.5 - bot.entity.position.x, seed.y + 1 - bot.entity.position.y, seed.z + 0.5 - bot.entity.position.z) <= 4.5) {
      r.harvest = { f: {}, digs: 0, dug: {}, ticks: 0, busy: false, replant: seed }
    }
    r.onNoPath = (goal, now) => noteChestNoPath(bot, ctx, goal, now)
    Object.defineProperty(r, 'bot', { value: bot }) // for cancel()'s ate-check; kept out of JSON logs
    ctx.lastPathStatus = 'none'
    require('../food-rate').note(ctx, 'recoveries')
    console.log(`food recovery start health=${bot.health} food=${bot.food} edible=0${hungryRun ? ' why=hungry' : ''}`)
  }
  const valid = () => r.valid && ctx.foodRecovery === r && ctx.step === 'foodRecovery' &&
    ctx.work !== false && !ctx.paused && !ctx.bring && !ctx.lead && !ctx.followName && !(ctx.flat && !ctx.flat.parked) &&
    bot.food < 18 && (r.hungry || needsFood({ health: bot.health, food: bot.food }))
  const done = (retry) => {
    if (!valid()) return
    console.log(`food recovery result=${retry ? 'retry' : 'acquired'} health=${bot.health} food=${bot.food}`)
    cancel(ctx, r) // strikes unless food rose or a meal is in the pack
    stepDone(ctx)
  }
  if (pendingPlant(ctx, bot)) {
    if (!r.harvest.busy && !ctx.eatInFlight) replant(bot, ctx, r.harvest)
    return
  }
  if (!valid()) { cancel(ctx, r); return }
  if (bot.food > r.startFood) { done(false); return }
  // An in-flight craft or chest window settles first (it would write into the next step).
  if (r.at && Date.now() - r.at > RUN_MS && !ctx.gearInFlight && !ctx.foodRecoveryFlight) {
    console.log(`food recovery result=timeout phase=${r.phase} health=${bot.health} food=${bot.food}`)
    cancel(ctx, r) // strikes: the growing cooldown keeps the next run from restarting at once
    stepFailed(ctx, 'timeout')
    return
  }
  const bp = bot.entity && bot.entity.position
  if (!bp) return
  // The craft leg (phase name kept): bread, or a bowl then mushroom stew.
  if (r.phase === 'bread') {
    if (!r.bread) {
      const item = craftFood(bot, ctx) || 'bread'
      r.bread = { item, wheat0: wheatCount(bot), bread0: countOf(bot, item), table: hasTable(bot, ctx) ? 'reached' : 'placed', at: Date.now() }
      const danger = ctx.foodTableDanger
      if (item === 'bread' && danger?.repeated && danger.until > Date.now() && process.env.BOT_BODY === 'baritone') {
        const skipTables = new Set([danger.key])
        // Keep the only available table if there is no other funded route.
        if (craftany.planCraft(bot, ctx, [item], 1, { skipTables }).ok) {
          r.bread.craftBlockedTables = skipTables
          console.log(`food recovery source=bread avoiding interrupted table=${danger.key}`)
        }
      }
      ctx.craftany = null
      console.log(`food recovery source=${item} start wheat=${r.bread.wheat0}`)
    }
    const item = r.bread.item
    // Success is the item in the pack (the craft may spend the last 3 wheat).
    // craftany bounds the table walk/make/place itself; the deadline caps the leg.
    const crafted = countOf(bot, item) > r.bread.bread0
    const res = crafted ? { done: true }
      : Date.now() - r.bread.at > BREAD_TIMEOUT_MS && !ctx.gearInFlight ? { done: false, line: 'timeout' }
        : craftany(bot, ctx, item, 1)
    if (res === 'running') return
    ctx.craftany = null
    if (crafted || countOf(bot, item) > r.bread.bread0 || (res && res.done)) {
      source(item, 'crafted')
      console.log(`food recovery source=${item} table=${r.bread.table} why=crafted wheat=${wheatCount(bot)}`)
      if (item === 'bowl') { r.bread = null; return } // the stew next tick
      done(false) // edible now: the eat reflex eats it, needed() goes false
      return
    }
    console.log(`food recovery source=${item} table=none why=${JSON.stringify((res && res.line) || 'unknown')} wheat=${wheatCount(bot)}`)
    ctx.foodBreadRetryAt = Date.now() + LOW_HP_GATE_MS // the rest of the low-HP episode
    source(item, 'failed')
    r.phase = chestsDry(ctx) && !bring.pickChest(bot, ctx, r.chest) ? 'hunt' : 'chest'; ctx.lastGoalKey = '' // same episode: chest, then hunt
    return
  }
  if (r.phase === 'chest') {
    if (ctx.foodRecoveryFlight) {
      if (ctx.foodRecoveryFlight.owner === r && Date.now() - ctx.foodRecoveryFlight.at >= WINDOW_TIMEOUT_MS) {
        cancel(ctx, r)
        stepDone(ctx)
      }
      return
    }
    // Retry once after a confirmed deposit and a fresh pack read.
    if (r.breadBanked && !r.breadRetried && bot.inventory.emptySlotCount?.() > 0 && noMeal(bot, ctx)) {
      r.breadRetried = true
      const retryAt = ctx.foodBreadRetryAt
      ctx.foodBreadRetryAt = 0
      if (breadReady(bot, ctx)) {
        r.phase = 'bread'
        r.bread = null
        ctx.lastGoalKey = ''
        return
      }
      ctx.foodBreadRetryAt = retryAt
    }
    // Drawn food counts once eaten (bot.food > startFood ends the run above):
    // wait for the eat reflex, bounded, instead of "acquired" with food uneaten.
    // Prefer real food until the emergency chest search times out
    // (reflexes.mealFor): until then the same run tours the next chest.
    if (r.chest.phase === 'return') {
      // An eatable meal in the pack: needed() goes false with it, so no restart.
      if (!noMeal(bot, ctx)) { source('chest', 'acquired'); done(false) } else if (craftFood(bot, ctx)) { source('chest', 'wheat'); r.phase = 'bread'; r.bread = null; ctx.lastGoalKey = '' } else {
        const { want, chestAllowed } = r.chest
        r.chest = { ...chestState(ctx, want, bot), chestAllowed }
      }
      return
    }
    // near chests out: the obtain rung (hunt) in the same leg, never a fail
    if (r.chest.phase === 'find') {
      // Skipping a contested route says nothing about the stock behind it.
      if (!r.chest.skippedDanger()) {
        ctx.foodChestDryUntil = Date.now() + DRY_MS
        source('chest', 'dry', ` retry_in=${Math.round(DRY_MS / 1000)}s`)
      }
      r.phase = ripeCrop(bot, ctx) ? 'harvest' : 'hunt'; ctx.lastGoalKey = ''; return
    }
    const { wants, drawWants, chestAllowed, chestSeen, freshStock, skippedDanger, stocked } = chestState(ctx, r.chest.want, bot)
    Object.assign(r.chest, { wants, drawWants, chestAllowed, chestSeen, freshStock, skippedDanger })
    ctx.foodRecoveryChestSeen = chestSeen
    // A long chest tour can load a field that was invisible at the start.
    // Probe once per new miss and keep confirmed food and openable chests first.
    if (!r.harvest && chestSeen.length >= 3 && r.cropProbe !== chestSeen.length) {
      r.cropProbe = chestSeen.length
      const next = bring.pickChest(bot, ctx, r.chest)?.pos
      if (next && !directChest(bot, next) && !stocked(next) && ripeCrop(bot, ctx)) {
        if (ctx.foodChestGoal && ctx.foodChestGoal === bot.pathfinder?.goal) bot.pathfinder.setGoal(null)
        ctx.foodChestGoal = null
        r.chest.foodChestTarget = null
        r.cropFirst = true
        r.phase = 'harvest'
        ctx.lastGoalKey = ''
        source('chest', 'field', ` seen=${chestSeen.length}`)
        return
      }
    }
    // A full bridge pack refuses even a one-item withdrawal. Two singletons
    // leave room for both the 2x2 result and a meal, without a drop or deposit.
    if (r.chest.phase === 'chestfetch' && !r.roomTried && bot.health < 6 && process.env.BOT_BODY === 'baritone' &&
        !bot.currentWindow && !ctx.gearInFlight && !ctx.furnaceInFlight &&
        bot.inventory?.emptySlotCount?.() === 0 && countOf(bot, 'coal') === 1 && countOf(bot, 'stick') === 1 &&
        noMeal(bot, ctx) && bring.pickChest(bot, ctx, r.chest)) {
      r.roomTried = true
      const items = bot.registry.itemsByName
      const recipe = bot.recipesFor(items.torch.id, null, 1, null)
        .find(rec => rec.delta.some(d => d.id === items.coal.id && d.count === -1))
      if (recipe) {
        const flight = ctx.foodRecoveryFlight = { owner: r, at: Date.now() }
        const canCraft = (_, started) => valid() && !bot.currentWindow && ctx.foodRecoveryFlight === flight &&
          (started || (countOf(bot, 'coal') === 1 && countOf(bot, 'stick') === 1))
        flight.craft = bot.craft(recipe, 1, null, { canCraft })
          .catch(() => console.log('food recovery make-room craft failed'))
          .finally(() => {
            if (ctx.foodRecoveryFlight === flight) ctx.foodRecoveryFlight = null
            console.log(`food recovery make-room free=${bot.inventory.emptySlotCount()}`)
          })
        return
      }
    }
    const flight = { owner: r, at: Date.now() }
    ctx.foodRecoveryFlight = flight
    bring.chestFetch(bot, ctx, r.chest, bp, valid, () => {
      if (ctx.foodRecoveryFlight === flight) ctx.foodRecoveryFlight = null
    })
    if (!r.chest.chestInFlight && ctx.foodRecoveryFlight === flight) ctx.foodRecoveryFlight = null
    return
  }
  if (r.phase === 'harvest') { harvestTick(bot, ctx, r, done); return }
  const toHarvest = () => { source('hunt', 'none'); r.phase = 'harvest'; ctx.lastGoalKey = ''; return false }
  if (!r.hunt) {
    const target = huntSource(bot, ctx)
    if (!target) { toHarvest(); return }
    console.log(`food recovery hunt=${target.name}`)
    require('../loot').makeRoom(bot) // the kill's drop needs a free slot
    target.want = 1
    r.hunt = { target, phase: 'find', startInv: {}, stalls: 0, foodStreak: 0 }
  }
  const h = r.hunt
  const replanTarget = () => {
    const target = huntSource(bot, ctx)
    if (!target) return toHarvest()
    target.want = 1
    h.target = target; h.phase = 'find'; h.stalls = 0
    return true
  }
  const stall = () => {
    h.foodStreak++
    if (h.foodStreak >= 3) return toHarvest()
    return replanTarget()
  }
  forage.huntTick(bot, ctx, h, bp, !bot.entity || bot.entity.onGround !== false, {
    replanTarget, stall, finishTarget: () => { source('hunt', 'acquired'); done(false) },
  })
}

// Low hp (prod 2026-11-20 bot4: foodRecovery at 0.15 hp, killed by a
// skeleton at y=-30): the hunt never follows prey down or into the dark,
// where the mobs spawn; the run falls through to harvest, then its cooldown.
function safeHunt(bot, target) {
  if (!target || !(bot.health < 6)) return target
  try {
    const e = bot.entities && bot.entities[target.id]
    const bp = bot.entity.position
    if (!e || !e.position) return target
    if (e.position.y < bp.y - 2) return null
    const b = bot.blockAt(e.position.offset(0, 1, 0))
    if (b && b.skyLight === 0) return null
  } catch (_) { /* unreadable: keep the target */ }
  return target
}

const SEED_OF = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds' }

// One try, then the harvest goes on: the farm step's own plant leg covers a miss.
function replant(bot, ctx, hv) {
  const prevSeed = previousSeed(bot, hv)
  if (prevSeed && hv.replant.until <= Date.now()) {
    hv.replant = { ...prevSeed, retry: true, until: hv.replant.until }
    hv.missed = null
  }
  const r = hv.replant
  let soil = null
  let item = null
  try {
    soil = bot.blockAt(new Vec3(r.x, r.y, r.z))
    item = bot.inventory.items().find((i) => i && i.name === r.seed)
  } catch (_) { return }
  if (!item && r.until > Date.now()) return // allow late pickup
  hv.replant = null
  if (!item || !soil || soil.name !== 'farmland' || r.dim !== bot.game?.dimension) return
  // Preserve the last edible drop for a hungry body.
  const lastMeal = () => isEdible(r.seed) && countOf(bot, r.seed) <= 1 && bot.food < 18
  if (lastMeal()) return
  // The arbiter checks pendingPlant again while equip or use is in flight.
  // Leave the seed visible until settlement, within its original deadline.
  hv.replant = r
  hv.busy = true
  Promise.resolve().then(() => bot.equip(item, 'hand')).then(async () => {
    if (!pendingPlant(ctx, bot) || ctx.foodRecovery.harvest !== hv || hv.replant !== r ||
        r.dim !== bot.game?.dimension || bot.blockAt(new Vec3(r.x, r.y, r.z))?.name !== 'farmland') return
    if (ctx.eatInFlight) {
      if (!r.afterMeal) hv.replant = { ...r, afterMeal: true }
      return
    }
    if (lastMeal()) return
    if (r.retry) {
      const p = bot.entity?.position
      if (!p || Math.hypot(r.x + 0.5 - p.x, r.y + 1 - p.y, r.z + 0.5 - p.z) > 4.5 ||
          bot.blockAt(new Vec3(r.x, r.y + 1, r.z))?.name !== 'air') return
    }
    await bot.activateBlock(soil)
    // A second pickup can supply both adjacent rows. Never walk back or
    // extend the hunger wait for a missed drop.
    const prev = hv.missed
    if (prev && prev.seed === r.seed && prev.dim === r.dim && prev.y === r.y &&
        Math.abs(prev.x - r.x) + Math.abs(prev.z - r.z) === 1 && prev.until + require('../loot').LOOT_MS > Date.now()) {
      hv.replant = { ...prev, retry: true, until: Date.now() }
      hv.missed = null
    }
    console.log(`food recovery plant ${r.seed} at ${r.x},${r.y},${r.z}`)
  }).catch(() => {}).finally(() => {
    if (hv.replant === r) hv.replant = null
    hv.busy = false
  })
}

// Harvest rung: dig ripe wheat/carrots nearby (the farm step replants the
// farmland). Carrots are eaten by the eat reflex (food rises: the run ends);
// 3 wheat flips the run to bread.
function harvestTick(bot, ctx, r, done) {
  const farm = require('./farm')
  if (!r.harvest) r.harvest = { f: {}, digs: 0, dug: {}, ticks: 0, busy: false }
  const hv = r.harvest
  if (hv.busy) return
  if (hv.replant) {
    if (!hv.replant.retry) hv.missed = hv.replant
    hv.replant = null
  }
  if (craftFood(bot, ctx)) { source('harvest', 'craft'); r.phase = 'bread'; r.bread = null; ctx.lastGoalKey = ''; return }
  // ripe crops first, then the plant sources (leaves, mushrooms), each with its own cap
  const crop = hv.digs < HARVEST_CAP && ripeCrop(bot, ctx)
  if (!crop && r.cropFirst) {
    // crops done or gone: the rest of the ladder (chest, hunt, then plants)
    r.cropFirst = false
    r.phase = chestsDry(ctx) && !bring.pickChest(bot, ctx, r.chest) ? 'hunt' : 'chest'; ctx.lastGoalKey = ''
    return
  }
  const w = crop || plantTarget(bot, ctx, hv.dug)
  if (!w) { source('harvest', hv.digs > 0 ? 'short' : 'none'); done(true); return }
  hv.w = w
  if (farm.walkTo(bot, ctx, hv.f, 'food-harvest', w)) {
    // A long walk to a field is productive while closing the distance.
    // Keep the run deadline, and never reset patience for side-to-side motion.
    if (crop && Number.isFinite(crop.d) && (hv.best == null || crop.d <= hv.best - 3)) {
      hv.best = crop.d
      hv.ticks = 0
    }
    if (++hv.ticks > HARVEST_WALK_TICKS) {
      source(w.kind || 'harvest', 'unreachable')
      if (failedApproach(ctx, r, w) || r.cropFirst) { hv.ticks = 0; hv.best = null; hv.w = null; return } // next ripe cell, else the chest/hunt rungs
      done(true)
    }
    return
  }
  hv.ticks = 0
  hv.best = null
  let b = null
  try { b = bot.blockAt(new Vec3(w.x, w.y, w.z)) } catch (_) { b = null }
  if (!b || !(w.kind ? w.names.includes(b.name) : farm.isMatureCrop(b))) return
  hv.busy = true
  if (w.kind === 'apple') {
    if (!(ctx.foodLeaves?.until > Date.now())) ctx.foodLeaves = { tries: 0, until: Date.now() + EPISODE_MS }
    ctx.foodLeaves.tries++
  }
  const fail = () => { if (w.kind) hv.dug[b.name] = Infinity; else hv.digs = HARVEST_CAP }
  Promise.resolve().then(() => bot.dig(b)).then(() => {
    hv.w = null // reached and dug: a later loot-walk noPath is not this cell's fault
    if (w.kind) hv.dug[b.name] = (hv.dug[b.name] || 0) + 1
    else {
      hv.digs++
      // the field stays a field (any owner's): replant once the loot walk has the drop
      if (SEED_OF[b.name]) hv.replant = { x: w.x, y: w.y - 1, z: w.z, seed: SEED_OF[b.name], dim: bot.game?.dimension, until: Date.now() + 5000 }
    }
    require('../loot').noteDig(bot, ctx, w) // walk onto the drop: pickup range is ~1 block, dig reach is 4.5
    console.log(`food recovery harvest ${b.name} at ${w.x},${w.y},${w.z}`)
  }, fail).finally(() => { hv.busy = false })
}

require('../reflexes').setFoodChestProbe(normalFoodChest, (ctx) => {
  // The meal ends this survival episode. It says nothing about whether an
  // unproductive chest walk can succeed the next time the body is hungry.
  if (!(ctx.foodChestFailures?.until > Date.now())) return
  ctx.foodRecoveryFails = 0
  ctx.foodRecoveryRetryAt = 0
})

module.exports = { run, needed, available, invalidate, failed, normalFoodChest, farmFeeds, safeHunt, chestState, RETRY_MS, RUN_MS, EPISODE_MS, HUNGRY_FOOD, HUNGRY_WANT }
