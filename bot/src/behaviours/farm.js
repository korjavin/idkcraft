'use strict'
const useBucket = require('./use-bucket')

// Wheat autonomy (idkcraft-1z1m): grow wheat and carry it to sheep on the
// V2 Baritone body, closing the loop to wool (aoql) from the field side.
// One goal step, six legs in bead order: hoe (craft a wooden hoe through
// craftany, the beds precedent) -> till (hoe + activateBlock on soil) ->
// water (a bucket trench next to dry farmland, or till near standing
// water so hydration is free) -> plant (seeds + activateBlock on
// farmland) -> harvest (dig mature wheat, age 7, and replant from the
// drops) -> feed (approach each sheep, use wheat, then confirm the
// inventory decrease delivered by the server before counting a feed).
//
// Body ops only (dig / activateBlock / equip / craft / walk goals), all
// served by the bridge, so the same code runs on v1 mineflayer too. The
// only body sniff is the feed attempt: bot.activateEntity when the body
// serves it, an honest skip otherwise. Step completion goes through step.js;
// an explicit farm order also reports unfinished replanting.

const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const { countItems } = require('../perception')
const { stepDone, stepFailed, stepGen, resetIdleRun, isFinished, chatStep } = require('../step')
const { say, clearGoal, issueGoal, botPos, denyReason } = require('./util')
const bring = require('./bringbase')
const { plantAndFeed } = require('./fertilize')

const FARM_RADIUS = 24 // body-anchored work radius, like reforest's 32
const ORDER_RADIUS = 64 // an owner's farm order looks as far as workReady does
function tillSite(bot, ctx, radius) {
  return soilSite(bot, ctx, ['grass_block', 'dirt'], radius)
}

// A failed walk to the shared farm must not start a second field underfoot.
function soilSite(bot, ctx, names, radius) {
  const site = ctx.farmBuild?.pasture ? ctx.farmBuild.previousFarm?.site : ctx.farmBuild?.site
  if (!site) return nearestCell(bot, ctx, names, radius)
  const { PLAN, inField } = require('../farm-plan')
  const ordered = require('../vetoes').orderOwnsStep(ctx, 'farm')
  return nearestCell(bot, ctx, names, radius, { ok: ({ position: p }) => {
    const dx = p.x - site.x, dz = p.z - site.z
    // Even on an order, leave exposed field subsoil intact for the builder.
    if (ordered) return names.includes('farmland') || p.y >= site.y - 1 || !inField(dx, dz)
    return p.y === site.y - 1 && PLAN.some(c => c.kind === 'farmland' && c.dx === dx && c.dz === dz)
  } })
}

function farmRadius(ctx) {
  try { return require('../vetoes').orderOwnsStep(ctx, 'farm') ? ORDER_RADIUS : FARM_RADIUS } catch (_) { return FARM_RADIUS }
}
const WALK_RANGE = 3 // GoalNear arrival range for till/plant/water/harvest/feed
const SOIL_LEGS = new Set(['farm-harvest', 'food-harvest', 'farm-replant', 'farm-plant', 'farm-till']) // h0lo.56: crop/soil work only
const REACH = 4.5 // interact reach: arrival this close works the block without another goal
const WALK_STALL_TICKS = 10 // no-displacement ticks before a target is struck
const UNREACHABLE_STRIKES = 3 // struck targets before failed:unreachable
const TILL_CAP = 4 // tilled cells per step, then done
const PLANT_CAP = 8 // plantings per step, then done
const HARVEST_CAP = 8 // harvested crops per step, then done
const WATER_CAP = 2 // trench placements per step, then done
const SEED_DIG_CAP = 4 // grass-tuft digs per step for first seeds
const MAX_MS = 180000 // wall-time cap per step (3 min), then done
const POUR_SETTLE_TICKS = 2 // ticks for the bucket water to land before verifying
const POUR_ARRIVE = 2 // pour only this close: past ~2.1 blocks the view ray
// hits the pit rim and the water lands on the field, flooding the crops
const FEED_RADIUS = 48 // existing loaded-animal search bound (bringbase)
const FEED_REACH = 2.5 // entity use needs a closer approach than block work
const FEED_SETTLE_TICKS = 3 // inventory.update may follow the entity RPC
const FEED_SETTLE_MS = 5000
const FEED_COOLDOWN_MS = 600000 // only an observed feed cools down the flock
const STRUCK_TTL_MS = 600000 // struck cells stay struck across picks for
// 10 min: a dry untrenchable farmland must not re-pull the step every other
// tick, and stale strikes heal when the world changes

// Hoeable soil (minimal: one hoe use -> farmland, no two-step kinds).
function isTillable(name) {
  return name === 'grass_block' || name === 'dirt'
}

// Seed-source tufts, broken for first seeds until harvest drops sustain.
function isSeedTuft(name) {
  return name === 'short_grass' || name === 'grass' || name === 'tall_grass' || name === 'fern' || name === 'large_fern'
}

function propsOf(block) {
  try {
    if (block && typeof block.getProperties === 'function') return block.getProperties() || {}
  } catch (_) { /* unreadable: fail closed below */ }
  return null
}

// Crop block -> ripe age and the item that plants it. Gourds (pumpkin,
// melon) are the ripe fruit block itself; their stem stays and regrows.
const CROPS = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3 }
const REPLANT = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds' }
const GOURDS = new Set(['pumpkin', 'melon'])
const CROP_BLOCKS = [...Object.keys(CROPS), ...GOURDS]
const SEEDS = [...Object.values(REPLANT), 'pumpkin_seeds', 'melon_seeds']

// Mature crops only: fail-closed on unreadable age, so young
// crops are never griefed on a body whose blocks carry no properties.
function isMatureCrop(block) {
  try {
    if (!block) return false
    if (GOURDS.has(block.name)) return true
    if (!(block.name in CROPS)) return false
    const p = propsOf(block)
    return !!p && Number(p.age) === CROPS[block.name]
  } catch (_) { return false }
}
const isMatureWheat = isMatureCrop

// The seed to plant next: the one the pack holds least of rotates the field
// through every crop the bot has found.
function seedName(bot) {
  let best = null
  let bestN = Infinity
  for (const s of SEEDS) {
    const n = countItems(bot, (x) => x === s)
    if (n > 0 && n < bestN) { best = s; bestN = n }
  }
  return best
}

function isFarmland(block) {
  try { return !!block && block.name === 'farmland' } catch (_) { return false }
}

// Dry farmland (moisture 0) wants the trench. Unreadable moisture reads
// wet — no trench is dug on a guess.
function needsWater(block) {
  try {
    if (!isFarmland(block)) return false
    const p = propsOf(block)
    if (!p || p.moisture == null) return false
    return Number(p.moisture) === 0
  } catch (_) { return false }
}

function isWaterName(name) {
  return typeof name === 'string' && (name === 'water' || name === 'flowing_water')
}

function keyOf(p) {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
}

function packOf(bot) {
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    return Array.isArray(items) ? items : []
  } catch (_) { return [] }
}

function findInPack(bot, pred) {
  for (const i of packOf(bot)) {
    try { if (i && pred(i)) return i } catch (_) { /* next */ }
  }
  return null
}

function hasHoe(bot) {
  return !!findInPack(bot, (i) => typeof i.name === 'string' && i.name.endsWith('_hoe'))
}

function countSeeds(bot) {
  return countItems(bot, (n) => SEEDS.includes(n))
}

// Drops can land below the worker. Keep a seed in hand before clearing
// another planted cell. Gourds leave their stems intact.
function harvestable(bot, ctx) {
  return process.env.BOT_BODY === 'baritone' && !orderedPass(ctx) && !countSeeds(bot) ? GOURDS : CROP_BLOCKS
}

function countWheat(bot) {
  return countItems(bot, (n) => n === 'wheat')
}

function hasBucket(bot) {
  return countItems(bot, (n) => n === 'water_bucket') > 0
}

// Registry ids for a name list (reforest leafIds pattern); empty when the
// registry does not know the names, so scans stay silent on mocks without
// a registry instead of voxel-walking the world every tick.
function idsFor(bot, names) {
  try {
    const byName = (bot && bot.registry && bot.registry.blocksByName) || {}
    const ids = []
    for (const n of names) {
      const e = byName[n]
      if (e && typeof e.id === 'number' && !ids.includes(e.id)) ids.push(e.id)
    }
    return ids
  } catch (_) { return [] }
}

// Nearest block by name-set within radius: findBlocks scan (cheap like
// reforest's), then the vetting findBlocks cannot do — struck cells, the
// house footprint (no lawn-tearing), the break guard (dig legs), and air
// above (till/plant legs). Deterministic distance sort.
// Reuse only the wide scan's candidate coordinates. A peer can harvest
// any of them mid-walk, so check the live block, age and reach rules below.
const mealScans = new WeakMap()

function nearestCell(bot, ctx, names, radius, { forDig = false, ripe = false, ok = null, meal = false } = {}) {
  const bp = botPos(bot)
  if (!bp) return null
  const set = names instanceof Set ? names : new Set(names)
  let found = []
  try {
    const ids = idsFor(bot, [...set])
    if (ids.length === 0 || typeof bot.findBlocks !== 'function') return null
    const recent = meal && mealScans.get(bot)
    if (recent && recent.until > Date.now() && recent.dim === bot.game?.dimension &&
        Math.hypot(bp.x - recent.x, bp.y - recent.y, bp.z - recent.z) < 8) found = recent.found
    else {
      found = bot.findBlocks({ matching: ids, maxDistance: radius, count: meal ? 384 : 32 }) || []
      if (meal && found.length) mealScans.set(bot, { x: bp.x, y: bp.y, z: bp.z, dim: bot.game?.dimension, found, until: Date.now() + 3000 })
    }
  } catch (_) { return null }
  const cands = []
  for (const p of found) {
    if (!p || typeof p.x !== 'number') continue
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
    if (Math.abs(y - bp.y) > (meal ? 16 : 6)) continue
    const k = `${x},${y},${z}`
    const struck = struckSet(ctx)
    if (struck && struck.has(k)) continue
    let b = null
    try { b = bot.blockAt(new Vec3(x, y, z)) } catch (_) { b = null }
    if (!b || !set.has(b.name)) continue
    if (ripe && !isMatureCrop(b)) continue
    if (ok && !ok(b)) continue
    try {
      const home = ctx && ctx.home
      if (home && require('./util').inHouseFootprint(home, b.position)) continue
    } catch (_) { /* unguarded: keep */ }
    if (forDig) {
      try { if (denyReason(bot, b, ctx)) continue } catch (_) { continue }
    } else {
      let above = null
      try { above = bot.blockAt(new Vec3(x, y + 1, z)) } catch (_) { above = null }
      if (!above || (above.name !== 'air' && above.name !== 'cave_air')) continue
    }
    const d = Math.hypot(x + 0.5 - bp.x, y - bp.y, z + 0.5 - bp.z)
    if (meal && d > radius) continue
    // Do not chain distant fields for a small top-up during fleet grading.
    // Keep the full scan cached for an injury or a drop in hunger.
    if (meal && d > 32 && ctx.castle?.fleetId && ctx.castle.phase === 'prep' &&
        bot.food >= 16 && bot.health >= 12) continue
    cands.push({ x, y, z, d, ...(meal && { wheat: b.name === 'wheat' }) })
  }
  // One ripe vegetable feeds immediately. Wheat takes three pickups and a bench.
  // The expanded meal scan can see a plot fifteen blocks overhead.
  // Prefer the ordinary field height range, retaining high plots as fallback.
  const steep = c => Math.abs(c.y - bp.y) > 6
  cands.sort((a, b) => (meal && (a.wheat - b.wheat || steep(a) - steep(b))) || a.d - b.d)
  if (meal && cands[0]?.d > 20 && countWheat(bot) >= 2 && !(ctx.foodBreadRetryAt > Date.now())) {
    const lastPiece = cands.find(c => c.wheat && c.d <= REACH)
    if (lastPiece) return lastPiece
  }
  return cands[0] || null
}

// Standing water within hydration reach of a cell: the vanilla 9x2x9 box
// (4 XZ, water at the same level or one above — water a level below never
// hydrates, so riverbank soil above the surface reads dry and wants the
// trench only with a bucket in hand).
function waterNear(bot, p) {
  try {
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        if (Math.hypot(dx, dz) > 4) continue
        for (let dy = 0; dy <= 1; dy++) {
          let b = null
          try { b = bot.blockAt(new Vec3(Math.floor(p.x) + dx, Math.floor(p.y) + dy, Math.floor(p.z) + dz)) } catch (_) { b = null }
          if (b && isWaterName(b.name)) return true
        }
      }
    }
  } catch (_) { /* no water: dry */ }
  return false
}

// A trench candidate for dry farmland F: adjacent ground at field level
// whose dig leaves a 1-deep pit the bucket fills at the same level (only
// same-level-or-above water hydrates). Solid floor below keeps the water
// put; denyReason vets traps and builds. Returns the cell to dig.
function trenchFor(bot, ctx, f) {
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  for (const [dx, dz] of dirs) {
    const x = Math.floor(f.x) + dx, y = Math.floor(f.y), z = Math.floor(f.z) + dz
    const k = `${x},${y},${z}`
    const struck = struckSet(ctx)
    if (struck && struck.has(k)) continue
    let b = null
    try { b = bot.blockAt(new Vec3(x, y, z)) } catch (_) { b = null }
    if (!b || (!isTillable(b.name) && b.name !== 'sand' && b.name !== 'gravel')) continue
    try { if (denyReason(bot, b, ctx)) continue } catch (_) { continue }
    let floor = null
    try { floor = bot.blockAt(new Vec3(x, y - 1, z)) } catch (_) { floor = null }
    if (!floor || floor.name === 'air' || isWaterName(floor.name)) continue
    return { x, y, z }
  }
  return null
}

function strike(ctx, p) {
  try {
    const f = ctx.farm || (ctx.farm = {})
    if (!(f.struck instanceof Set)) f.struck = new Set()
    f.struck.add(typeof p === 'string' ? p : keyOf(p))
    f.strikes = (f.strikes | 0) + 1
  } catch (_) { /* strike best-effort */ }
}

// Struck cells visible to both the menu probe and the step: the live run
// set, else the fresh cross-pick parked set. The menu must skip the same
// cells run() skips, or a struck farmland re-picks the step every tick.
function struckSet(ctx) {
  try {
    if (ctx && ctx.farm && ctx.farm.struck instanceof Set && ctx.farm.struck.size > 0) return ctx.farm.struck
  } catch (_) { /* fall through to parked */ }
  try {
    if (ctx && ctx.farmStruck instanceof Set && typeof ctx.farmStruckAt === 'number' &&
        Date.now() - ctx.farmStruckAt < STRUCK_TTL_MS) return ctx.farmStruck
  } catch (_) { /* no parked strikes */ }
  return null
}

// A lighting or survival interruption resets ctx.farm. Keep the pending
// crop and harvest cap on this one ordered pass until it finishes.
function orderedPass(ctx) {
  if (process.env.BOT_BODY === 'baritone' && require('../vetoes').orderOwnsStep(ctx, 'farm')) return ctx.llmOrder.cur
}

function farmState(ctx) {
  const pass = ctx.step === 'farm' && orderedPass(ctx)
  if (pass) {
    const run = pass.farm ||= { ordered: true }
    const now = Date.now()
    // A fresh pick after shelter restores the same unfinished crop. Exclude
    // the interruption from this pass only, keeping the order deadline.
    if (ctx.farm !== run && run.replant && Number.isFinite(run.lastFarmAt)) {
      run.t0 += Math.max(0, now - run.lastFarmAt)
    }
    run.lastFarmAt = now
    ctx.farm = run
  } else if (ctx.farm?.ordered) ctx.farm = null
  let f = null
  try { f = ctx.farm } catch (_) { f = null }
  if (!f || typeof f !== 'object') {
    f = {}
    try { ctx.farm = f } catch (_) { /* stateless */ }
  }
  if (!(f.struck instanceof Set)) f.struck = new Set()
  // Re-adopt fresh cross-pick strikes (finish() parks them on the ctx):
  // the per-pick reset must drop the caps but not the memory of cells that
  // struck out, or an untrenchable farmland re-pulls the step every tick.
  try {
    if (f.struck.size === 0 && ctx && ctx.farmStruck instanceof Set &&
        typeof ctx.farmStruckAt === 'number' && Date.now() - ctx.farmStruckAt < STRUCK_TTL_MS) {
      f.struck = ctx.farmStruck
    }
  } catch (_) { /* strikes best-effort */ }
  // Strike watermark: finish() re-stamps the TTL only when this pick added
  // strikes, so passing blocks (a mob stall, a missed pour) heal on schedule
  // instead of refreshing forever.
  try { f.struckBase = f.struck.size } catch (_) { /* watermark best-effort */ }
  if (typeof f.t0 !== 'number') f.t0 = Date.now()
  return f
}

// Walk-or-arrived (reforest 6p4l shape): issue the goal once per target,
// never re-issue an unchanged target every tick (Baritone restarts A* on
// every fresh goto). Returns true while walking (caller returns), false
// on arrival. Arrival is judged on the goal's own cell within `range`
// (default REACH), so a satisfied goal always reads arrived. The issued
// goal range defaults to WALK_RANGE; the pour passes 1 so the bot stands
// close enough for the view ray to enter the pit.
function walkTo(bot, ctx, f, leg, p, range, goalRange, requireSoil = false) {
  const bp = botPos(bot)
  if (!bp) return true // no position: stay put this tick, rescan next
  const cell = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  const gr = goalRange || WALK_RANGE
  const gk = `${leg}:${gr}:${cell.x},${cell.y},${cell.z}`
  // From above, the crop can be reachable while its soil is not.
  // Keep the walk aimed at the crop and check the farther of the two.
  const dy = cell.y - bp.y
  const height = requireSoil ? Math.max(Math.abs(dy), Math.abs(dy - 1)) : dy
  if (Math.hypot(cell.x + 0.5 - bp.x, height, cell.z + 0.5 - bp.z) <= (range || REACH)) {
    // Reach can precede path arrival. A late noPath would abort the replant settle ticks.
    // The nearest ripe crop can change during the walk. Retire only this leg's path.
    if ((leg === 'farm-harvest' || leg === 'food-harvest') && ctx?.lastGoalKey?.startsWith(`${leg}:`)) clearGoal(bot, ctx)
    f.walkKey = null
    return false
  }
  if (!ctx || ctx.lastGoalKey !== gk) {
    // h0lo.56: a farm-field cell is worked from outside its fence ring, never from tilled ground
    // (exact stand: <=4 from the cell, so the REACH arrival above holds; the pour keeps its own goal)
    const fpl = require('../farm-plan')
    const st = ctx && SOIL_LEGS.has(leg) && fpl.fieldStance(ctx.farmBuild, cell, (s) => fpl.standable(bot, s))
    issueGoal(bot, ctx, st ? new goals.GoalBlock(st.x, st.y, st.z) : new goals.GoalNear(cell.x, cell.y, cell.z, gr), gk, false)
    f.walkKey = keyOf(cell)
    // Stall patience survives nearby re-targets within one leg (a strolling
    // sheep changes cells every few seconds): a leg switch or a far move
    // restarts the clock, so an unreachable target still strikes instead of
    // resetting forever.
    const prev = f.walkLeg === leg ? f.walkCell : null
    f.walkLeg = leg
    f.walkCell = cell
    if (!prev || Math.hypot(cell.x - prev.x, cell.y - prev.y, cell.z - prev.z) > WALK_RANGE) f.still = 0
  }
  return true
}

// Feed preconditions shared by the menu gate and the leg: wheat in the
// pack, a sheep in the loaded-animal radius, and no fresh feed on record.
function feedReady(bot, ctx) {
  try {
    if (countWheat(bot) <= 0) return null
    try {
      const fedAt = ctx && ctx.farmFedAt
      if (typeof fedAt === 'number' && Date.now() - fedAt < FEED_COOLDOWN_MS &&
          !(ctx.farm && ctx.farm.fedSheep > 0 && !ctx.farm.feedDone)) return null
    } catch (_) { /* cooldown unreadable: feed */ }
    const bp = botPos(bot)
    if (!bp) return null
    const skipIds = new Set(ctx && ctx.farm && ctx.farm.bredIds)
    const struck = struckSet(ctx)
    if (struck && struck.has('feed-uncertain')) return null
    // The pen owns feed batches, stock limits and the sheep cooldown.
    const fb = process.env.BOT_BODY === 'baritone' && ctx?.farmBuild
    for (const e of Object.values(bot.entities || {})) {
      if (e && (struck?.has(`sheep:${e.id}`) || (fb?.built && fb.site && require('../farm-plan').inPen(fb, e.position)))) skipIds.add(e.id)
    }
    let found = null
    try { found = bring.findAnimal(bot, null, { prey: ['sheep'], skipIds, radius: FEED_RADIUS }) } catch (_) { found = null }
    if (!found || !found.position) return null
    const sp = found.position
    if (Math.hypot(sp.x - bp.x, sp.y - bp.y, sp.z - bp.z) > FEED_RADIUS) return null
    return found
  } catch (_) { return null }
}

// Feasibility probe (goal.js MENU.farm): day, no active castle, pack room,
// and at least one leg actionable now — a mature crop, seeds on tilled
// soil, a bucket for dry soil, tillable soil near water (or a bucket for
// the trench), or wheat carried to sheep. Deterministic scans, no ctx
// writes — the menu must not flicker between ticks.
function farmFeasible(facts, bot, ctx) {
  try {
    if (!facts || facts.time !== 'day') return false
    if (orderedPass(ctx)?.farm?.replant) return true
    try {
      if (require('./explore').castleActive(ctx) && !require('../vetoes').orderOwnsStep(ctx, 'farm')) return false
    } catch (_) { /* no castle: farm */ }
    try {
      if (require('./stockpile').packFull(bot, ctx) && !require('../vetoes').orderOwnsStep(ctx, 'farm')) return false
    } catch (_) { /* room unreadable: farm */ }
    // Need gate (owner 2026-11-18): wheat stock met -> no farm pick.
    if (require('../cheststock').needMet(bot, ctx, 'wheat') && require('../cheststock').needMet(bot, ctx, 'bread') && !require('../vetoes').orderOwnsStep(ctx, 'farm')) return false
    const bp = botPos(bot)
    if (!bp) return false
    const farmland = soilSite(bot, ctx, ['farmland'], farmRadius(ctx))
    // Mature wheat anywhere in range — confirm maturity on the nearest
    // head before claiming feasibility (young crops never pull the step).
    const crops = harvestable(bot, ctx)
    if (nearestCell(bot, ctx, crops, farmRadius(ctx), { forDig: true, ripe: true })) return true
    const ripeNeedsSeed = crops === GOURDS && nearestCell(bot, ctx, Object.keys(CROPS), farmRadius(ctx), { forDig: true, ripe: true })
    if ((farmland || ripeNeedsSeed) && (countSeeds(bot) > 0 || (bot.openChest &&
      require('../supply-chests').nearest(bot, ctx, name => SEEDS.includes(name), FARM_RADIUS)))) {
      if (ripeNeedsSeed) return true
      try {
        const above = bot.blockAt(new Vec3(farmland.x, farmland.y + 1, farmland.z))
        if (above && (above.name === 'air' || above.name === 'cave_air')) return true
      } catch (_) { /* unplantable */ }
    }
    if (farmland && hasBucket(bot)) {
      try {
        const b = bot.blockAt(new Vec3(farmland.x, farmland.y, farmland.z))
        if (needsWater(b) && !waterNear(bot, farmland)) return true
      } catch (_) { /* no trench leg */ }
    }
    // First seeds: tufts to break while nothing is planted yet.
    if (countSeeds(bot) <= 0 && nearestCell(bot, ctx, ['short_grass', 'grass', 'tall_grass', 'fern', 'large_fern'], farmRadius(ctx), { forDig: true })) return true
    // Tilling needs seeds in the pack (the tuft leg above makes the first
    // ones): seedless tilling would pave the whole bank 4 cells per pick.
    if (countSeeds(bot) <= 0) return false
    const soil = tillSite(bot, ctx, farmRadius(ctx))
    if (soil && (waterNear(bot, soil) || hasBucket(bot))) {
      if (hasHoe(bot)) return true
      try {
        const plan = require('./craftany').planCraft
        if (typeof plan === 'function') {
          const r = plan(bot, ctx, ['wooden_hoe'], 1)
          if (r && r.ok) return true
        }
      } catch (_) { /* uncraftable: fall through */ }
    }
    if (feedReady(bot, ctx)) return true
    return false
  } catch (_) { return false }
}

// One prod line per step + one per harvest/plant (reforest precedent).
function prodLine(f) {
  return `farm tilled=${f.tilled | 0} planted=${f.planted | 0} harvested=${f.harvested | 0} watered=${f.watered | 0} fed=${f.fedSheep | 0} fail=${f.fail || '-'}`
}

function finish(bot, ctx, f, ok, reason, gen) {
  const pass = orderedPass(ctx)
  if (pass?.farm === f && f.replant) {
    ok = false
    f.fail = reason || 'replant timed out'
    pass.farmPartial = `${f.harvested | 0} harvested, ${f.replanted | 0} replanted, ${f.fail}`
    reason = 'replant-incomplete'
  }
  try { clearGoal(bot, ctx) } catch (_) { /* goal best-effort */ }
  try { console.log(prodLine(f)) } catch (_) { /* log best-effort */ }
  // Drop the run state with the step (reforest precedent): a re-picked
  // farm must rescan, or stale caps finish it done on the first tick. The
  // struck set parks on the ctx instead — but the TTL re-stamps only when
  // this pick added strikes (struckBase watermark), so passing blocks heal
  // on schedule instead of refreshing forever.
  try {
    if (ctx) {
      if (f.struck instanceof Set && f.struck.size > (f.struckBase | 0)) {
        ctx.farmStruck = f.struck
        ctx.farmStruckAt = Date.now()
      } else if (f.struck instanceof Set && f.struck.size > 0 && !(typeof ctx.farmStruckAt === 'number')) {
        ctx.farmStruck = f.struck
        ctx.farmStruckAt = Date.now()
      }
      ctx.farm = null
    }
  } catch (_) { /* state best-effort */ }
  if (ok) return stepDone(ctx, gen)
  return stepFailed(ctx, reason || 'unreachable', gen)
}

async function equipHeld(bot, name) {
  const item = findInPack(bot, (i) => i.name === name)
  if (!item) return false
  if (bot.heldItem && bot.heldItem.name === name) return true
  await bot.equip(item, 'hand')
  return true
}

function feedControl(ctx, f, gen) {
  return ctx.farm === f && stepGen(ctx) === gen && (ctx.step === 'farm' || ctx.step === 'farmbuild') &&
    !isFinished(ctx.stepStatus) && !ctx.paused && ctx.work !== false &&
    (!ctx.body || ctx.body.owner === 'work') &&
    !(ctx.lastDecision && ['fight', 'follow'].includes(ctx.lastDecision.action))
}

function deferFeed(ctx, f, id, uncertain = false) {
  if (id != null) f.struck.add(`sheep:${id}`)
  if (uncertain) f.struck.add('feed-uncertain')
  ctx.farmStruck = f.struck
  ctx.farmStruckAt = Date.now()
  f.feedDone = true
}

// One entity-use is in flight at a time. A resolved RPC can be PASS, so
// count only the later inventory snapshot, without doing other farm work
// between the before/after reads. Rejected sheep stay skipped across picks
// using the same finite TTL as other ineffective farm targets.
// Shared feed confirmation (qphv.9, pen breeding too): p = { food, before,
// at, ticks, done }. 'consumed' once the use resolved and the food count
// dropped, 'miss' past FEED_SETTLE bounds, else 'wait'.
function feedSettled(bot, p) {
  if (p.done && countItems(bot, (n) => n === (p.food || 'wheat')) < p.before) return 'consumed'
  p.ticks++
  return p.ticks >= FEED_SETTLE_TICKS || Date.now() - p.at >= FEED_SETTLE_MS ? 'miss' : 'wait'
}

function settleFeed(bot, ctx, f) {
  const p = f.feedPending
  if (!p) return false
  if (!feedControl(ctx, f, p.gen)) { f.feedPending = null; return true }
  const r = feedSettled(bot, p)
  const after = countWheat(bot)
  if (r === 'consumed') {
    if (!(f.bredIds instanceof Set)) f.bredIds = new Set()
    f.bredIds.add(p.id)
    f.fedSheep = (f.fedSheep | 0) + 1
    ctx.farmFedAt = Date.now()
    f.feedPending = null
    console.log(`farm feed sheep=${p.id} outcome=consumed wheat=${p.before}->${after} fed=${f.fedSheep}`)
    return true
  }
  if (r === 'miss') {
    // The first RPC or its inventory update may still arrive late. End
    // this sequence and fence subsequent picks with the existing TTL,
    // rather than attributing that update to a second sheep. Bridge RPCs
    // time out after 5s each (transport.js); this 10min backoff outlasts
    // both the aim and use calls without pretending feeding succeeded.
    deferFeed(ctx, f, p.id, true)
    f.feedPending = null
    console.log(`farm feed sheep=${p.id} outcome=${p.error ? 'error' : 'no-effect'} wheat=${p.before}->${after} fed=${f.fedSheep | 0}`)
  }
  return true
}

// Stay near a pending crop. A normal seed run can search the whole field.
function fetchSeeds(bot, ctx, replant) {
  if (!bot.openChest || require('./packroom').slotReserved(bot, ctx) || bot.inventory?.emptySlotCount?.() === 0) return false
  const names = replant ? [replant.seed, ...Object.values(REPLANT).filter(n => n !== replant.seed)] : SEEDS
  const anchor = replant || (ctx.farm.seedOrigin ||= { ...botPos(bot) })
  return require('./acquire').fromChest(bot, ctx, names, replant ? 1 : PLANT_CAP, { radius: replant ? 8 : FARM_RADIUS, anchor }) === 'running'
}

// Do not accept the interaction acknowledgement as proof of a seedling.
// Blocks and inventory reach the bridge on different ticks.
async function replantOrder(bot, ctx, f, gen) {
  const r = f.replant
  if (r.ticks-- > 0) return
  const stop = why => finish(bot, ctx, f, false, why, gen)
  const at = new Vec3(r.x, r.y, r.z)
  const above = at.offset(0, 1, 0)
  const crop = bot.blockAt(above)
  if (crop && Object.hasOwn(CROPS, crop.name) && Number(propsOf(crop)?.age) < CROPS[crop.name]) {
    f.replant = null
    f.replanted = (f.replanted | 0) + 1
    f.planted = (f.planted | 0) + 1
    console.log(`farm replant confirmed ${crop.name} at ${above.x},${above.y},${above.z}`)
    return
  }
  if (r.sent) {
    if (++r.wait >= 3) stop('plant not confirmed')
    return
  }
  if (fetchSeeds(bot, ctx, r)) return
  if (walkTo(bot, ctx, f, 'farm-replant', r)) return
  const seed = [r.seed, ...Object.values(REPLANT)].find(name => findInPack(bot, item => item.name === name))
  const ready = seed && await equipHeld(bot, seed)
  if (!feedControl(ctx, f, gen) || orderedPass(ctx)?.farm !== f) return
  if (!ready) return stop('no seeds')
  const soil = bot.blockAt(at)
  if (!isFarmland(soil) || bot.blockAt(above)?.name !== 'air') return stop('soil blocked')
  r.sent = true
  r.wait = 0
  await plantAndFeed(bot, ctx, gen, soil, seed, () => bot.activateBlock(soil))
}

const PLANTED_SEEDS = { ...REPLANT, pumpkin_stem: 'pumpkin_seeds', melon_stem: 'melon_seeds' }

function planted(bot, { x, y, z, seed }) {
  const crop = bot.blockAt(new Vec3(x, y + 1, z))
  return PLANTED_SEEDS[crop?.name] === seed && !isMatureCrop(crop)
}

function creditPlant(ctx, f, gen, { x, y, z, seed }) {
  // Adjacent crops can keep a productive worker stationary past the idle limit.
  if (process.env.BOT_BODY === 'baritone' && ctx.farm === f && stepGen(ctx) === gen) resetIdleRun(ctx)
  f.planted = (f.planted | 0) + 1
  console.log(`farm plant ${seed} at ${x},${y},${z}`)
}

async function plantSoil(bot, ctx, f, gen, soil, seed, { x, y, z }, replant = false) {
  await plantAndFeed(bot, ctx, gen, soil, seed, () => bot.activateBlock(soil))
  if (process.env.BOT_BODY === 'baritone' && !planted(bot, { x, y, z, seed })) f.pendingPlant = { x, y, z, seed, replant, wait: 0 }
  else creditPlant(ctx, f, gen, { x, y, z, seed })
}

async function run(bot, ctx) {
  const gen = stepGen(ctx)
  const f = farmState(ctx)
  if (f.busy) return
  f.busy = true
  try {
    if (Date.now() - (f.t0 || Date.now()) > MAX_MS) {
      if (f.feedPending) deferFeed(ctx, f, f.feedPending.id, true)
      else if (f.walkLeg === 'farm-feed' && !(f.fedSheep | 0)) deferFeed(ctx, f, f.feedTargetId)
      return void finish(bot, ctx, f, true, null, gen)
    }
    const bp = botPos(bot)
    if (!bp) return
    if (settleFeed(bot, ctx, f)) return

    // Bridge acknowledgements can precede the block update or leave bare soil.
    const pending = f.pendingPlant
    if (pending) {
      const { x, y, z, seed } = pending
      if (planted(bot, pending)) creditPlant(ctx, f, gen, pending)
      else if (++pending.wait < 3) return
      else {
        strike(ctx, pending)
        console.log(`farm unconfirmed ${seed} at ${x},${y},${z}`)
        if (pending.replant) return void finish(bot, ctx, f, false, 'plant not confirmed', gen)
      }
      f.pendingPlant = null
      return
    }

    // Displacement stall: a walk that goes nowhere strikes its target.
    const here = `${Math.floor(bp.x)},${Math.floor(bp.y)},${Math.floor(bp.z)}`
    if (f.walkKey) {
      if (here === f.lastPos) {
        f.still = (f.still | 0) + 1
        if (f.still >= WALK_STALL_TICKS) {
          strike(ctx, f.walkKey)
          f.walkKey = null
          f.still = 0
          try { clearGoal(bot, ctx) } catch (_) { /* next tick replans */ }
          if ((f.strikes | 0) >= UNREACHABLE_STRIKES) return void finish(bot, ctx, f, false, 'unreachable', gen)
          return
        }
      } else {
        f.still = 0
      }
    }
    f.lastPos = here

    if (f.ordered && f.replant) return await replantOrder(bot, ctx, f, gen)
    // Let drops arrive before choosing another ripe crop. A second harvest
    // would overwrite the only pending soil position.
    if (f.replant && f.replant.ticks > 0) { f.replant.ticks--; return }
    if (f.replant && !countSeeds(bot)) {
      if (fetchSeeds(bot, ctx, f.replant)) return
      f.replant = null
    }

    // Leg 1 — harvest mature wheat (drops reseed the plant leg).
    if (!f.replant && (f.harvested | 0) < HARVEST_CAP) {
      const w = nearestCell(bot, ctx, harvestable(bot, ctx), farmRadius(ctx), { forDig: true, ripe: true })
      if (w) {
        let b = null
        try { b = bot.blockAt(new Vec3(w.x, w.y, w.z)) } catch (_) { b = null }
        if (b && isMatureCrop(b)) {
          const requireSoil = !f.ordered && process.env.BOT_BODY === 'baritone' && !!REPLANT[b.name]
          // Leave five seconds for drops and replant before dayReturn
          // takes a distant worker home at 10800. Never delay survival.
          if (requireSoil && bot.time?.timeOfDay >= 10700 && bot.time.timeOfDay < 10800) {
            const home = require('../residence').nightHome(ctx, bp)
            if (home?.built && home.site && Math.hypot(bp.x - home.site.x, bp.z - home.site.z) >
                require('./retreat').HOME_WALK_RANGE) return
          }
          if (walkTo(bot, ctx, f, 'farm-harvest', w, REACH, requireSoil ? 2 : WALK_RANGE, requireSoil)) return
          if (requireSoil && f.deferHarvest) {
            delete f.deferHarvest
            return
          }
          // Allow five seconds for drops and planting before the breath reflex at 10.
          if (requireSoil && bot.entity.isInWater && Number.isFinite(bot.oxygenLevel) && bot.oxygenLevel <= 15) return
          try { if (denyReason(bot, b, ctx)) { strike(ctx, w); return } } catch (_) { strike(ctx, w); return }
          const seed = REPLANT[b.name]
          await bot.dig(b)
          // Settle tick for the drops, then replant the soil below (the
          // wheat cell itself is air after the dig).
          if (seed && !f.ordered && process.env.BOT_BODY === 'baritone') f.replantUntil = Date.now() + 5000
          if (seed) f.replant = { x: w.x, y: w.y - 1, z: w.z, ticks: 2, seed }
          f.harvested = (f.harvested | 0) + 1
          if (ctx.farmBuild && ctx.farmBuild.built) ctx.farmBuild.harvested = (ctx.farmBuild.harvested | 0) + 1 // qphv.2 crop line
          try { console.log(`farm harvest ${b.name} at ${w.x},${w.y},${w.z}`) } catch (_) { /* log best-effort */ }
          return
        }
      }
    }

    // Replant tail: the harvested cell turns to farmland-or-air; plant it.
    if (f.replant) {
      const r = f.replant
      f.replant = null
      if (countSeeds(bot) > 0) {
        let b = null
        try { b = bot.blockAt(new Vec3(r.x, r.y, r.z)) } catch (_) { b = null }
        if (b && (isFarmland(b) || b.name === 'dirt' || b.name === 'grass_block')) {
          if (walkTo(bot, ctx, f, 'farm-replant', r)) {
            // Still walking: keep the tail so the plant lands on arrival.
            f.replant = r
            return
          }
          const seed = findInPack(bot, item => item.name === r.seed) ? r.seed : seedName(bot)
          // A meal can take the hand between harvest and planting. Retry
          // only before activation, while the original soil is still known.
          const equipSeed = async () => {
            if (process.env.BOT_BODY !== 'baritone') return equipHeld(bot, seed)
            if (ctx.eatInFlight) {
              f.replant = r
              return false
            }
            try {
              return await equipHeld(bot, seed)
            } catch (err) {
              if (ctx.farm !== f || stepGen(ctx) !== gen) return false
              r.equipFailures = (r.equipFailures || 0) + 1
              if (r.equipFailures >= 3) {
                finish(bot, ctx, f, false, 'plant not confirmed', gen)
                return false
              }
              f.replant = r
              throw err
            }
          }
          if (seed && await equipSeed()) {
            let soil = null
            try { soil = bot.blockAt(new Vec3(r.x, r.y, r.z)) } catch (_) { soil = null }
            if (soil && (isFarmland(soil) || isTillable(soil.name))) {
              // A dug cell needs the hoe pass first.
              if (!isFarmland(soil)) {
                if (await equipHeld(bot, (findInPack(bot, (i) => typeof i.name === 'string' && i.name.endsWith('_hoe')) || {}).name)) {
                  await bot.activateBlock(soil)
                  try { soil = bot.blockAt(new Vec3(r.x, r.y, r.z)) } catch (_) { /* reread best-effort */ }
                }
              }
              if (soil && isFarmland(soil)) {
                if (process.env.BOT_BODY === 'baritone' && !await equipSeed()) return
                await plantSoil(bot, ctx, f, gen, soil, seed, r, true)
              }
            }
          }
          return
        }
      }
    }

    // Leg 2 — plant seeds on empty farmland.
    if (countSeeds(bot) > 0 && (f.planted | 0) < PLANT_CAP) {
      const fl = soilSite(bot, ctx, ['farmland'], farmRadius(ctx))
      if (fl) {
        let aboveEmpty = false
        try {
          const above = bot.blockAt(new Vec3(fl.x, fl.y + 1, fl.z))
          aboveEmpty = !!above && (above.name === 'air' || above.name === 'cave_air')
        } catch (_) { aboveEmpty = false }
        if (aboveEmpty) {
          if (walkTo(bot, ctx, f, 'farm-plant', fl)) return
          const seed = seedName(bot)
          if (seed && await equipHeld(bot, seed)) {
            let soil = null
            try { soil = bot.blockAt(new Vec3(fl.x, fl.y, fl.z)) } catch (_) { soil = null }
            if (soil && isFarmland(soil)) {
              await plantSoil(bot, ctx, f, gen, soil, seed, fl)
              return
            }
          }
          strike(ctx, fl)
          return
        }
      }
    }

    // Leg 3 — first seeds: break grass tufts until the plant leg runs.
    if (countSeeds(bot) <= 0 && (f.seedDigs | 0) < SEED_DIG_CAP) {
      if (fetchSeeds(bot, ctx)) return
      const t = nearestCell(bot, ctx, ['short_grass', 'grass', 'tall_grass', 'fern', 'large_fern'], farmRadius(ctx), { forDig: true })
      if (t) {
        let b = null
        try { b = bot.blockAt(new Vec3(t.x, t.y, t.z)) } catch (_) { b = null }
        if (b && isSeedTuft(b.name)) {
          if (walkTo(bot, ctx, f, 'farm-seeds', t)) return
          await bot.dig(b)
          try { require('../loot').noteDig(bot, ctx, t) } catch (_) { /* pickup best-effort */ } // seeds drop ~1 in 8: walk onto them
          f.seedDigs = (f.seedDigs | 0) + 1
          return
        }
      }
    }

    // Leg 4 — water dry farmland (bucket trench), capped per step.
    if (hasBucket(bot) && (f.watered | 0) < WATER_CAP) {
      // A trench opened on an earlier tick: pour the bucket now. The cell
      // is remembered (f.trench) because trenchFor only vets diggable
      // ground and would walk past the open pit to the next cell.
      if (f.trench) {
        const t = f.trench
        // Walk to pit-side (goal range 1) before pouring: from REACH the
        // view ray clears the rim only by luck.
        if (walkTo(bot, ctx, f, 'farm-water', t, POUR_ARRIVE, 2)) return // range 1 on a water cell left only its swim cell (prod noPath goalBlock=water) // f.trench kept: pour on arrival
        let cell = null
        try { cell = bot.blockAt(new Vec3(t.x, t.y, t.z)) } catch (_) { cell = null }
        if (cell && isWaterName(cell.name)) { f.watered = (f.watered | 0) + 1; f.trench = null; f.pourWait = 0; return }
        if ((f.pourWait | 0) > 0) {
          // Pour sent, water still landing: wait it out (replant settle
          // shape), then verify below. The walk key stays down — the body
          // stands at the pit, no displacement strike while waiting.
          f.pourWait--
          f.walkKey = null
          if ((f.pourWait | 0) <= 0) {
            let landed = null
            try { landed = bot.blockAt(new Vec3(t.x, t.y, t.z)) } catch (_) { landed = null }
            if (landed && isWaterName(landed.name)) {
              f.watered = (f.watered | 0) + 1
              try { console.log(`farm water trench at ${t.x},${t.y},${t.z}`) } catch (_) { /* log best-effort */ }
            } else {
              strike(ctx, t) // honest: the pour missed, the pit is struck
            }
            f.trench = null
          }
          return
        }
        // Buckets pour through use, not useOn (activateBlock is a no-op
        // for them on both bodies): look at the pit, use the bucket, and
        // count the watering only when the water reads back.
        if (await equipHeld(bot, 'water_bucket')) {
          try { await bot.lookAt(new Vec3(t.x + 0.5, t.y + 0.5, t.z + 0.5)) } catch (_) { /* aim best-effort */ }
          try { await useBucket(bot, 'water_bucket') } catch (_) { strike(ctx, t); f.trench = null; return }
          f.pourWait = POUR_SETTLE_TICKS
          f.walkKey = null
        } else {
          f.trench = null // bucket gone mid-step: release the pit
        }
        return
      }
      const fl = soilSite(bot, ctx, ['farmland'], farmRadius(ctx))
      if (fl) {
        let b = null
        try { b = bot.blockAt(new Vec3(fl.x, fl.y, fl.z)) } catch (_) { b = null }
        if (b && needsWater(b) && !waterNear(bot, fl)) {
          const t = trenchFor(bot, ctx, fl)
          if (!t) { strike(ctx, fl); return }
          if (walkTo(bot, ctx, f, 'farm-water', t)) return
          let tb = null
          try { tb = bot.blockAt(new Vec3(t.x, t.y, t.z)) } catch (_) { tb = null }
          if (tb && !isWaterName(tb.name)) {
            if (!isTillable(tb.name) && tb.name !== 'sand' && tb.name !== 'gravel') { strike(ctx, t); return }
            try { if (denyReason(bot, tb, ctx)) { strike(ctx, t); return } } catch (_) { strike(ctx, t); return }
            await bot.dig(tb)
            f.trench = { x: t.x, y: t.y, z: t.z }
            f.pourWait = 0
            return // pour the water next tick, on the settled cell
          }
          // trenchFor only returns diggable ground, so an open pit here is
          // unreachable — the pour lives in the f.trench block above.
          strike(ctx, t)
          return
        }
      }
    }

    // Leg 5 — till soil near water (free hydration) or with a bucket.
    // Seeds first (menu gate mirrors this): seedless tilling paves the bank
    // 4 cells per pick with nothing to plant.
    if ((f.tilled | 0) < TILL_CAP && countSeeds(bot) > 0) {
      // A hoe first: craft one (craftany, the beds precedent) or skip the
      // leg this step — never fail the step for missing tool mats.
      if (!hasHoe(bot)) {
        let res = null
        try { res = require('./craftany')(bot, ctx, 'wooden_hoe', 1) } catch (e) { res = { done: false, line: String((e && e.message) || e) } }
        if (res === 'running') return
        if (!res || res.done !== true) {
          f.noHoe = true
        } else {
          f.noHoe = false
        }
      }
      if (hasHoe(bot) && !f.hoedLine) {
        f.hoedLine = true
        try { console.log('farm hoe ready') } catch (_) { /* log best-effort */ }
      }
      if (hasHoe(bot)) {
        const s = tillSite(bot, ctx, farmRadius(ctx))
        if (s && (waterNear(bot, s) || hasBucket(bot))) {
          if (walkTo(bot, ctx, f, 'farm-till', s)) return
          let sb = null
          try { sb = bot.blockAt(new Vec3(s.x, s.y, s.z)) } catch (_) { sb = null }
          if (!sb || !isTillable(sb.name)) { strike(ctx, s); return }
          const hoe = findInPack(bot, (i) => typeof i.name === 'string' && i.name.endsWith('_hoe'))
          if (hoe && await equipHeld(bot, hoe.name)) {
            await bot.activateBlock(sb)
            f.tilled = (f.tilled | 0) + 1
            try { console.log(`farm till ${sb.name} at ${s.x},${s.y},${s.z}`) } catch (_) { /* log best-effort */ }
          }
          return
        }
      }
    }

    // Leg 6 — approach each sheep separately, then verify consumption.
    // Holding wheat can lure it closer, but does not count as feeding.
    if (!f.feedDone) {
      const found = (f.fedSheep | 0) < 2 ? feedReady(bot, ctx) : null
      if (found) {
        f.feedTargetId = found.id
        const sp = { x: found.position.x, y: found.position.y, z: found.position.z }
        if (Math.hypot(sp.x - bp.x, sp.y - bp.y, sp.z - bp.z) > FEED_REACH &&
            walkTo(bot, ctx, f, 'farm-feed', sp, 1, 1)) {
          // Hold the wheat out while walking: sheep follow a holder.
          try {
            if (!(bot.heldItem && bot.heldItem.name === 'wheat')) await equipHeld(bot, 'wheat')
          } catch (_) { /* hold best-effort */ }
          return
        }
        if (!await equipHeld(bot, 'wheat') || !feedControl(ctx, f, gen)) return
        const one = bot.entities && bot.entities[found.id]
        const here = botPos(bot)
        if (!one || one.isValid === false || !one.position || !here ||
            Math.hypot(one.position.x - here.x, one.position.y - here.y, one.position.z - here.z) > FEED_REACH) return
        clearGoal(bot, ctx)
        if (typeof bot.activateEntity !== 'function') {
          f.struck.add(`sheep:${one.id}`)
          return
        }
        const pending = { id: one.id, before: countWheat(bot), gen, at: Date.now(), ticks: 0 }
        f.feedPending = pending
        // Control was rechecked after equip. Do not hold f.busy while the
        // RPC awaits its own timeout; confirmation also waits for it.
        try {
          Promise.resolve(bot.activateEntity(one)).then(() => {
            if (feedControl(ctx, f, gen)) pending.done = true
          }, () => {
            if (feedControl(ctx, f, gen)) { pending.done = true; pending.error = true }
          })
        } catch (_) { pending.done = true; pending.error = true }
        return
      }
      f.feedDone = true
      if ((f.fedSheep | 0) > 0 && feedControl(ctx, f, gen)) {
        ctx.farmFedAt = Date.now()
        say(bot, f.fedSheep > 1 ? 'fed wheat to two sheep' : 'fed the sheep wheat')
        return
      }
    }

    // Nothing actionable: done with the honest line.
    f.fail = f.noHoe ? 'no-hoe-mats' : '-'
    try { chatStep(bot, ctx, 'on my own: tending the wheat field') } catch (_) { /* chat best-effort */ }
    return void finish(bot, ctx, f, true, null, gen)
  } catch (e) {
    try { console.log(`farm error ${(e && e.message) || e}`) } catch (_) { /* log best-effort */ }
    strike(ctx, (f && f.walkKey) || 'error')
    if ((f.strikes | 0) >= UNREACHABLE_STRIKES) return void finish(bot, ctx, f, false, 'unreachable', gen)
  } finally {
    try { f.busy = false } catch (_) { /* flag best-effort */ }
  }
}

// Manual-order probe (orders.js setFarm): anything to do right now.
function workReady(bot, ctx) {
  try {
    const bp = botPos(bot)
    if (!bp) return false
    if (nearestCell(bot, ctx, CROP_BLOCKS, 64, { forDig: true, ripe: true })) return true
    if (nearestCell(bot, ctx, ['farmland'], 64)) return true
    if (tillSite(bot, ctx, 64)) return true
    try {
      if (countWheat(bot) > 0 && bring.findAnimal(bot, null, { prey: ['sheep'] })) return true
    } catch (_) { /* no sheep */ }
    return false
  } catch (_) { return false }
}

module.exports = run
module.exports.run = run
module.exports.farmFeasible = farmFeasible
// Food recovery's harvest rung: the nearest ripe crop that turns into a meal (carrot eaten, wheat -> bread).
// h0lo.83: a running farmbuild step on a built, watered farm owns its ripe crops (its cropTick
// makes bread), so food recovery/chest search do not preempt it. Dry field: no cropTick (farmbuild.dry).
module.exports.worksField = (ctx) => {
  const fb = ctx && ctx.farmBuild
  return !!(fb && !fb.pasture && fb.built && ctx.step === 'farmbuild' && !isFinished(ctx.stepStatus) && !(Array.isArray(fb.dryKeys) && fb.dryKeys.length))
}
// Surface vegetable plots can be several chunks beyond the nearest wheat.
// Only emergency meals use this larger search of already loaded chunks.
module.exports.mealCrop = (bot, ctx, ok) => nearestCell(bot, ctx, Object.keys(CROPS), 112, { forDig: true, ripe: true, ok, meal: true })
module.exports.ripeCrop =(bot, ctx, ok = null) => nearestCell(bot, ctx, Object.keys(CROPS), farmRadius(ctx), { forDig: true, ripe: true, ok })
// Food recovery's plant rung (h0lo.32): the nearest diggable block of these names (leaves, mushrooms).
module.exports.nearestBlock = (bot, ctx, names, ok) => nearestCell(bot, ctx, names, farmRadius(ctx), { forDig: true, ok })
// h0lo.33: a grass tuft to break for first seeds (the castle farm's empty field).
module.exports.seedTuft = (bot, ctx) => nearestCell(bot, ctx, ['short_grass', 'grass', 'tall_grass', 'fern', 'large_fern'], farmRadius(ctx), { forDig: true })
module.exports.workReady = workReady
module.exports.walkTo = walkTo
module.exports.feedReady = feedReady
module.exports.farmState = farmState
module.exports.FEED_RADIUS = FEED_RADIUS
module.exports.FEED_COOLDOWN_MS = FEED_COOLDOWN_MS
module.exports.feedSettled = feedSettled
module.exports.FEED_SETTLE_TICKS = FEED_SETTLE_TICKS
module.exports.FEED_SETTLE_MS = FEED_SETTLE_MS
module.exports.POUR_SETTLE_TICKS = POUR_SETTLE_TICKS
module.exports.POUR_ARRIVE = POUR_ARRIVE
module.exports.STRUCK_TTL_MS = STRUCK_TTL_MS
module.exports.isTillable = isTillable
module.exports.isSeedTuft = isSeedTuft
module.exports.isMatureWheat = isMatureWheat
module.exports.isMatureCrop = isMatureCrop
module.exports.seedName = seedName
module.exports.isFarmland = isFarmland
module.exports.needsWater = needsWater
module.exports.FARM_RADIUS = FARM_RADIUS
module.exports.WALK_RANGE = WALK_RANGE
module.exports.TILL_CAP = TILL_CAP
module.exports.PLANT_CAP = PLANT_CAP
module.exports.HARVEST_CAP = HARVEST_CAP
module.exports.WATER_CAP = WATER_CAP
