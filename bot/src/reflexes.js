'use strict'

// Per-tick reflexes (idkcraft-6x7.1 round 2): mechanically moved from
// index.js — eat, breath, melee swing, creeper flee. Same call signatures;
// runTick calls them unchanged.
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { findCreeper, snapHostiles } = require('./perception')
const body = require('./body')
const metrics = require('./metrics')
const fightMod = require('./behaviours/fight')
const { fullBlock } = require('./block-shape')
const { hiddenFarmThreat, coveredDayThreat } = require('./farm-order')
const { issueGoal, clearGoal, isInside } = require('./behaviours/util')

const origEquipGear = fightMod.equipGear
fightMod.equipGear = function(bot) {
  if (bot && bot._tickerCtx && bot._tickerCtx.eatInFlight) return Promise.resolve()
  return origEquipGear(bot)
}

// Eat reflex (3nt.22): natural regen needs food >= 18. Consumes the best
// edible item from inventory on the every-tick seam when food < 18 and no
// hostile is within swing reach. Equips food to hand, consumes, then
// restores gear via fightMod.equipGear.
const EDIBLE_FOODS = new Set([
  'bread',
  'cooked_beef',
  'cooked_porkchop',
  'cooked_chicken',
  'cooked_mutton',
  'cooked_rabbit',
  'apple',
  'carrot',
  'baked_potato',
  // Safe raw fallback (idkcraft-vmzq.34): hunts drop raw meat and no cooking
  // loop feeds the pack yet, so the eater takes safe raw when nothing better
  // is on hand. Raw chicken stays out (30% hunger), like rotten flesh and
  // the poisonous foods.
  'beef',
  'porkchop',
  'mutton',
  'rabbit',
  // idkcraft-h0lo.29 (prod bot4: health 7, food 17, a potato in the pack, no
  // regen): every other safe food counts too; the small ones as fallback.
  'cooked_cod', 'cooked_salmon', 'golden_carrot', 'pumpkin_pie', 'cookie',
  'mushroom_stew', 'beetroot_soup', 'rabbit_stew',
  'potato', 'beetroot', 'sweet_berries', 'glow_berries', 'melon_slice', 'dried_kelp', 'cod', 'salmon',
])

// Raw/small foods eatReflex only touches as a fallback (vmzq.34 above): safe to
// eat, but less hunger per slot than cooked, so anything else wins.
const RAW_FALLBACK = new Set(['beef', 'porkchop', 'mutton', 'rabbit',
  'potato', 'beetroot', 'sweet_berries', 'glow_berries', 'melon_slice', 'dried_kelp', 'cod', 'salmon'])

// Last resort (prod 2026-11-12: a home chest held only rotten flesh): eaten
// only at critical hunger/health, nothing else on hand and no accessible
// recovery trip for real food. Its Hunger effect drains ~1 food/40 s, still a net gain.
const LAST_RESORT = 'rotten_flesh'
const starving = (bot) => !!bot && (bot.food <= 2 || bot.health < 6)
// food-recovery registers its chest probe (no reflexes -> behaviours require: cycle).
let foodChestProbe = null
let mealConfirmed = null
const setFoodChestProbe = (probe, onMeal) => { foodChestProbe = probe; mealConfirmed = onMeal }
// ONE predicate for the chest draw, the edible count and the eater (prod
// 2026-11-12 bot5: draw and eat disagreed, the run "acquired" flesh forever).
function lastResortOk(bot, ctx) {
  if (!starving(bot)) return false
  try { return !(foodChestProbe && foodChestProbe(bot, ctx)) } catch (_) { return true }
}
// Only carried emergency food can bypass the chest probe. A hostile cluster
// holds work indefinitely, and repeated failed runs can block it for 15 min.
// Keep the first retry available for a different chest.
function mealFor(bot, ctx, items) {
  const real = pickEdible(items)
  if (real || !Array.isArray(items) || !items.some((i) => i && i.name === LAST_RESORT)) return real
  const stalled = ctx?.foodRecoveryFails >= 2 && ctx.foodRecoveryRetryAt > Date.now() && !ctx.foodRecoveryFlight
  // Unread chests can keep a critically hurt worker walking for minutes.
  const run = ctx?.foodRecovery
  // Hostile retreats restart the chest run without ending the hunger episode.
  const since = ctx?.foodEpisodeAt || run?.at
  const touring = run?.valid && run.phase === 'chest' && Date.now() - since >= 60000 && !ctx.foodRecoveryFlight
  if (starving(bot) && (touring || stalled || require('./danger').clusterHoldsWork(bot, ctx))) return pickEdible(items, true)
  return lastResortOk(bot, ctx) ? pickEdible(items, true) : null
}

// Best edible: the first preferred item in inventory order, else the first
// raw fallback, else (lastResort) rotten flesh. Pure, so the preference mutant dies here.
function pickEdible(items, lastResort) {
  let raw = null
  let rotten = null
  for (const i of items || []) {
    if (lastResort && i && i.name === LAST_RESORT && !rotten) rotten = i
    if (!i || typeof i.name !== 'string' || !EDIBLE_FOODS.has(i.name)) continue
    if (RAW_FALLBACK.has(i.name)) {
      if (!raw) raw = i
      continue
    }
    return i
  }
  return raw || rotten
}

function installEquipGuard(bot, ctx) {
  if (!bot || bot._equipGuardInstalled) return
  const origEquip = bot.equip
  if (typeof origEquip !== 'function') return
  bot._equipGuardInstalled = true
  bot.equip = function(item, dest, ...args) {
    if (dest === 'hand' && ctx.eatInFlight && item && typeof item.name === 'string' && item.name.endsWith('_sword')) {
      return Promise.resolve()
    }
    // The meal owns the hand: another step's hand equip waits for it (<= 3 s)
    // instead of swapping mid-use, which cancels the bite (prod 2026-11-11 bot2).
    if (dest === 'hand' && ctx.eatInFlight && !(item && item.name === ctx.eatItem)) {
      const lease = leaseOf(ctx)
      return waitMeal(ctx).then(() => (leaseOf(ctx) === lease ? origEquip.call(this, item, dest, ...args) : undefined))
    }
    return origEquip.call(this, item, dest, ...args)
  }
  const origSelect = bot.setQuickBarSlot
  if (typeof origSelect === 'function') {
    bot.setQuickBarSlot = function(...args) {
      // ctx.eatEquipping: the meal's own equip (mineflayer equip selects the hotbar slot itself).
      if (!ctx.eatInFlight || ctx.eatEquipping) return origSelect.apply(this, args)
      const lease = leaseOf(ctx)
      waitMeal(ctx).then(() => { if (leaseOf(ctx) === lease) origSelect.apply(this, args) })
    }
  }
}

// A deferred hand change runs only for the body owner and step that asked:
// after a switch the new step equips for itself (no stale late swap).
function leaseOf(ctx) {
  return `${(ctx.body && ctx.body.owner) || ''}|${ctx.step || ''}`
}

async function waitMeal(ctx) {
  for (let i = 0; i < 60 && ctx.eatInFlight; i++) await new Promise((r) => setTimeout(r, 50))
}

function eatReflex(bot, ctx, state) {
  installEquipGuard(bot, ctx)
  require('./food-rate').tick(bot, ctx)
  if (ctx.eatInFlight) return false
  if (typeof bot.food !== 'number' || bot.food >= 18) return false
  // Let one lift action settle before switching hands. Never delay healing,
  // low hunger or a meal behind a hung bridge call.
  if (ctx.castleFlight?.lift && bot.health >= 20 && bot.food > 6 && Date.now() - ctx.castleFlight.since < 3000) return false
  if (ctx.reflexSwung) return false
  const hostile = state && state.hostile
  if (hostile && hostile.isValid !== false) {
    let d = typeof state.hostile_distance === 'number' ? state.hostile_distance : null
    if (d === null) {
      try { d = bot.entity.position.distanceTo(hostile.position) } catch (_) {}
    }
    if (typeof d === 'number' && d <= fightMod.SWING_RANGE) return false
  }
  if (!bot.inventory || typeof bot.inventory.items !== 'function') return false
  let items
  try { items = bot.inventory.items() } catch (_) { return false }
  if (!Array.isArray(items)) return false
  const foodItem = mealFor(bot, ctx, items)
  if (!foodItem) return false
  if (typeof bot.consume !== 'function') return false

  ctx.eatInFlight = true
  ctx.eatItem = foodItem.name
  const prevFood = bot.food
  const doEat = async () => {
    try {
      if (typeof bot.equip === 'function') {
        ctx.eatEquipping = true
        try { await bot.equip(foodItem, 'hand') } catch (_) {} finally { ctx.eatEquipping = false }
      }
      await bot.consume()
      mealConfirmed?.(ctx)
      console.log(`eat ${foodItem.name} food=${prevFood}`)
      require('./food-rate').note(ctx, 'eaten')
    } catch (_) {
      const now = Date.now()
      if (process.env.BOT_BODY === 'baritone' && (!ctx.eatFailureLoggedAt || now - ctx.eatFailureLoggedAt >= 60000)) {
        ctx.eatFailureLoggedAt = now
        console.log(`eat failed item=${foodItem.name} food=${bot.food}`)
      }
    } finally {
      ctx.eatInFlight = false
      try { fightMod.equipGear(bot) } catch (_) {}
    }
  }
  void doEat()
  return true
}

// Breath reflex (idkcraft-0u9): prod 2026-09-28 drowned mid-dig on an
// underwater iron vein (bring dig_buried, 55 s under) — nothing read
// bot.oxygenLevel (0-20, drains ~1/s with the head under water). At <= 10
// with the body in water the tick preempts like flee: stop the dig, drop
// the path, swim up; the order resumes when the lungs are full. The swim
// is always diagonal (jump + forward toward open water): a vertical hold
// pins forever against a wall or under a slope on Paper 26.1.2 (rig: 60
// ticks treading, drowned) — the same wall-rise rejection swim.js
// documents for the planner. A 1-cell lane scan cannot see a dead end, so
// a displacement watch rotates stalled lanes (opposite-first unstick,
// then the remaining lanes, the stalled one forgiven last): pushing one
// face-touch forever is what drowned the first diagonal swimmer too.
// Breathing eases off but never releases early: a head poking out
// mid-rise floats (no input) while the episode keeps the body —
// releasing there flap-cycles with the re-trigger every other tick,
// resets the lane machinery, and lets the order re-dive between swims
// (rig). Release needs full lungs, dry land, or sustained air (the last
// is the stale-readout backstop: 5 ticks of head-out means breathing
// even if the oxygen number never moves).
const BREATH_OXYGEN_LOW = 10
const BREATH_OXYGEN_FULL = 20
const BREATH_SWIM_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const BREATH_STILL_TICKS = 2 // no displacement this many breath ticks: the lane is a wall
const BREATH_STILL_BLOCKS = 0.2 // swimming clears 2+ blocks/s; tread-bob stays under this
const BREATH_UNSTICK_TICKS = 2 // blind opposite-lane ticks to break a face-touch
const BREATH_AIR_TICKS = 5 // consecutive head-out ticks that prove breathing past a stale readout
const BREATH_COOLDOWN_MS = 4000 // post-release calm: a breaching body lands back under within a tick, and re-triggering at once flap-cycles release/swim forever (rig) — 4 s lets it settle or float while the order gets a window (a re-dive still re-triggers)
function breathReflex(bot, ctx, nowMs = Date.now()) {
  let inWater = false
  try { inWater = !!(bot && bot.entity && bot.entity.isInWater === true) } catch (_) { inWater = false }
  const oxy = (bot && typeof bot.oxygenLevel === 'number') ? bot.oxygenLevel : null
  if (!ctx.breath) {
    if (typeof ctx.breathCoolUntil === 'number' && nowMs < ctx.breathCoolUntil) return false
    if (oxy === null || oxy > BREATH_OXYGEN_LOW || !inWater) return false
    try { if (typeof bot.stopDigging === 'function') bot.stopDigging() } catch (_) { /* nothing in flight */ }
    dropBreathGoal(bot, ctx)
    // Lease: the reflex owns from the trigger tick (pre-drive), so the
    // switch lands before the swim, not mid-episode at tick start.
    try { body.claimBody(bot, ctx, 'breath') } catch (_) { /* lease best-effort */ }
    ctx.breathStill = 0
    ctx.breathUnstick = 0
    ctx.breathDead = null
    ctx.breathLane = -1
    ctx.breathPrevLane = -1
    ctx.breathBlind = false
    ctx.breathPrev = null
    ctx.breathPrev2 = null
    ctx.breathAir = 0
    ctx.breathLastPos = null // baselined on the first drive, not the trigger
    driveBreathSwim(bot, ctx)
    ctx.breath = true
    console.log(`reflex breath oxygen=${oxy}`)
    try { metrics.events.inc({ event: 'reflex_breath' }) } catch (_) { /* metrics best-effort */ }
    return true
  }
  if (oxy === null || oxy >= BREATH_OXYGEN_FULL || !inWater) {
    releaseBreath(bot, ctx, nowMs)
    return false
  }
  if (headInAir(bot)) {
    // Breathing: ease off and float while the episode keeps the body.
    // Floating never stalls, oscillates, or dies — freeze the swim
    // machinery instead of feeding it surface bob.
    ctx.breathAir = (ctx.breathAir || 0) + 1
    freezeBreathSwim(bot, ctx)
    setBreathControl(bot, 'jump', false)
    setBreathControl(bot, 'forward', false)
    if (ctx.breathAir >= BREATH_AIR_TICKS) {
      releaseBreath(bot, ctx, nowMs)
      return false
    }
    dropBreathGoal(bot, ctx)
    return true
  }
  ctx.breathAir = 0
  // Still down: keep the goal dropped (a re-issued dive would fight the
  // rise) and keep swimming, rotating stalled lanes — but coast while
  // rising with air just above the head: full thrust there breaches clean
  // out of the water (!inWater release), lands back under, and re-triggers
  // every other tick, resetting the lane machinery each time (rig).
  // Coasting needs upward momentum: with no input the body sinks, so on
  // the ground (or falling) inside the band the swim keeps thrusting —
  // coasting there would pin the body on a 2-deep floor forever (revmux
  // 01 body-1).
  dropBreathGoal(bot, ctx)
  if (breathSurfaceNear(bot) && breathRising(bot)) {
    freezeBreathSwim(bot, ctx)
    setBreathControl(bot, 'jump', false)
    setBreathControl(bot, 'forward', false)
    return true
  }
  driveBreathSwim(bot, ctx)
  return true
}

// Upward momentum off the ground: physics velocity, fail-safe toward
// thrust when the readout is missing (fake bots swim, never coast).
function breathRising(bot) {
  try {
    const e = bot && bot.entity
    if (!e || e.onGround === true) return false
    const v = e.velocity
    return !!v && typeof v.y === 'number' && v.y > 0
  } catch (_) { return false }
}

// Air two above the feet (= above the head): the surface or a pocket.
function breathSurfaceNear(bot) {
  try {
    const p = bot && bot.entity && bot.entity.position
    if (!p || typeof p.x !== 'number' || typeof bot.blockAt !== 'function') return false
    return breathIsAir(breathCellName(bot, Math.floor(p.x), Math.floor(p.y) + 2, Math.floor(p.z)))
  } catch (_) { return false }
}

// Freeze the swim machinery on drift/float ticks: bobbing is neither
// progress nor a stall, and must not rotate lanes or trip oscillation.
function freezeBreathSwim(bot, ctx) {
  ctx.breathStill = 0
  ctx.breathLastPos = breathPos(bot)
  ctx.breathPrev2 = null
  ctx.breathPrev = ctx.breathLastPos
}

function releaseBreath(bot, ctx, nowMs = Date.now()) {
  ctx.breath = false
  ctx.breathCoolUntil = nowMs + BREATH_COOLDOWN_MS
  ctx.breathStill = 0
  ctx.breathUnstick = 0
  ctx.breathDead = null
  ctx.breathLane = -1
  ctx.breathPrevLane = -1
  ctx.breathBlind = false
  ctx.breathPrev = null
  ctx.breathPrev2 = null
  ctx.breathAir = 0
  ctx.breathLastPos = null
  setBreathControl(bot, 'jump', false)
  setBreathControl(bot, 'forward', false)
}

function breathPos(bot) {
  try {
    const p = bot && bot.entity && bot.entity.position
    if (!p || typeof p.x !== 'number') return null
    return { x: p.x, y: p.y, z: p.z }
  } catch (_) { return null }
}

function breathMoved(a, b) {
  if (!a || !b) return true // no baseline: not a stall
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) >= BREATH_STILL_BLOCKS
}

function breathSamePos(a, b) {
  if (!a || !b) return false
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) < BREATH_STILL_BLOCKS
}

// Lane switch with history: the oscillation kill needs the previous lane.
function setBreathLane(ctx, idx) {
  if (idx !== ctx.breathLane) {
    ctx.breathPrevLane = ctx.breathLane
    ctx.breathLane = idx
  }
}

function setBreathControl(bot, name, val) {
  try { if (typeof bot.setControlState === 'function') bot.setControlState(name, val) } catch (_) { /* body best-effort */ }
}

function breathCellName(bot, x, y, z) {
  try {
    if (!bot || typeof bot.blockAt !== 'function') return null
    const b = bot.blockAt(new Vec3(x, y, z))
    return (b && typeof b.name === 'string') ? b.name : null
  } catch (_) { return null }
}

function breathIsWater(name) {
  return name === 'water' || name === 'bubble_column' ||
    name === 'kelp' || name === 'kelp_plant' || name === 'seagrass' || name === 'tall_seagrass'
}

function breathIsAir(name) {
  return name === 'air' || name === 'cave_air' || name === 'void_air'
}

// Open diagonal-rise lane: head-side water with water or air above it
// (air-above first: that lane breaks the surface). Last resort is any
// head-side water even under a ceiling — swimming out from under an
// overhang beats treading under it. Null when walled in at head level.
// dead skips lanes that already stalled this episode.
function breathSwimDir(bot, dead) {
  try {
    const p = bot && bot.entity && bot.entity.position
    if (!p || typeof p.x !== 'number') return null
    const fx = Math.floor(p.x)
    const fy = Math.floor(p.y)
    const fz = Math.floor(p.z)
    let wetLane = null
    let flatLane = null
    for (let i = 0; i < BREATH_SWIM_DIRS.length; i++) {
      if (dead instanceof Set && dead.has(i)) continue
      const [dx, dz] = BREATH_SWIM_DIRS[i]
      if (!breathIsWater(breathCellName(bot, fx + dx, fy + 1, fz + dz))) continue
      if (!flatLane) flatLane = { dx, dz, idx: i }
      const above = breathCellName(bot, fx + dx, fy + 2, fz + dz)
      if (breathIsAir(above)) return { dx, dz, idx: i }
      if (!wetLane && breathIsWater(above)) wetLane = { dx, dz, idx: i }
    }
    return wetLane || flatLane
  } catch (_) { return null }
}

// DIRS pairs opposites adjacently (E/W, N/S): idx^1 is the way back out.
function breathOpposite(idx) {
  return breathLaneByIdx(idx ^ 1)
}

function breathLaneByIdx(idx) {
  const d = BREATH_SWIM_DIRS[idx]
  return d ? { dx: d[0], dz: d[1], idx } : null
}

function driveBreathLane(bot, lane) {
  if (lane) {
    try {
      if (typeof bot.look === 'function') bot.look(Math.atan2(-lane.dx, -lane.dz), 0)
    } catch (_) { /* facing best-effort */ }
    setBreathControl(bot, 'forward', true)
  } else {
    setBreathControl(bot, 'forward', false)
  }
  setBreathControl(bot, 'jump', true)
}

function driveBreathSwim(bot, ctx) {
  const now = breathPos(bot)
  const moved = breathMoved(ctx.breathLastPos, now)
  if (moved) {
    ctx.breathStill = 0
    ctx.breathLastPos = now
  } else {
    ctx.breathStill = (ctx.breathStill || 0) + 1
  }
  // Oscillation: moved last tick but back at the spot of two ticks ago —
  // two lanes pointing at each other (rig: ±z ping-pong in a 2-cell
  // channel, net zero while "moving"). Kill the pair and scan the rest;
  // no blind unstick — the body is moving freely, not face-touching.
  // Static bots skip this (the stall branch below owns face-touches).
  if (moved && breathSamePos(now, ctx.breathPrev2) && ctx.breathLane >= 0) {
    if (!(ctx.breathDead instanceof Set)) ctx.breathDead = new Set()
    ctx.breathDead.add(ctx.breathLane)
    if (ctx.breathPrevLane >= 0) ctx.breathDead.add(ctx.breathPrevLane)
    ctx.breathStill = 0
    ctx.breathLastPos = now
    ctx.breathUnstick = 0
    ctx.breathBlind = false
    ctx.breathPrev2 = null
    ctx.breathPrev = now
    let lane = breathSwimDir(bot, ctx.breathDead)
    if (!lane && ctx.breathDead.size > 0) {
      ctx.breathDead = null // every lane dead: forgive and re-scan
      lane = breathSwimDir(bot, null)
    }
    setBreathLane(ctx, lane ? lane.idx : -1)
    driveBreathLane(bot, lane)
    return
  }
  ctx.breathPrev2 = ctx.breathPrev
  ctx.breathPrev = now
  // Blind unstick ticks: keep driving the away lane without scanning
  // (the scan still reads the wall lane open — that is why we stalled).
  if ((ctx.breathUnstick || 0) > 0) {
    ctx.breathUnstick--
    const away = breathLaneByIdx(ctx.breathLane)
    driveBreathLane(bot, away)
    return
  }
  if ((ctx.breathStill || 0) >= BREATH_STILL_TICKS && ctx.breathLane >= 0) {
    if (!(ctx.breathDead instanceof Set)) ctx.breathDead = new Set()
    ctx.breathDead.add(ctx.breathLane)
    ctx.breathStill = 0
    ctx.breathLastPos = now
    if (!ctx.breathBlind) {
      // Stalled pushing a scanned lane: break the face-touch with a blind
      // opposite run before re-scanning without the dead lane.
      const away = breathOpposite(ctx.breathLane)
      if (away) {
        setBreathLane(ctx, away.idx)
        ctx.breathBlind = true
        ctx.breathUnstick = BREATH_UNSTICK_TICKS - 1 // this tick drives the first one
            driveBreathLane(bot, away)
        return
      }
    }
    // The blind run stalled too (walled behind as well): give up on the
    // unstick and scan the remaining lanes instead of ping-ponging.
    ctx.breathBlind = false
  }
  // Sticky lane: keep driving the current lane while it stays open.
  // Re-scanning every tick flip-flops between adjacent cells that point
  // at each other (rig: ±z ping-pong under a ceiling, net zero, drowning
  // while "moving"). The stall watch still rotates dead lanes.
  let lane = null
  const cur = ctx.breathLane
  if (cur >= 0 && !(ctx.breathDead instanceof Set && ctx.breathDead.has(cur)) && breathLaneOpen(bot, cur)) {
    lane = breathLaneByIdx(cur)
  } else {
    lane = breathSwimDir(bot, ctx.breathDead)
    if (!lane && ctx.breathDead instanceof Set && ctx.breathDead.size > 0) {
      ctx.breathDead = null // every lane dead: forgive and re-scan
      lane = breathSwimDir(bot, null)
    }
  }
  setBreathLane(ctx, lane ? lane.idx : -1)
  ctx.breathBlind = false
  driveBreathLane(bot, lane)
}

// Head-side water on lane idx (above ignored: a lane stays sticky even
// flat — swimming out from under a ceiling beats re-scanning).
function breathLaneOpen(bot, idx) {
  try {
    const d = BREATH_SWIM_DIRS[idx]
    const p = bot && bot.entity && bot.entity.position
    if (!d || !p || typeof p.x !== 'number') return false
    return breathIsWater(breathCellName(bot, Math.floor(p.x) + d[0], Math.floor(p.y) + 1, Math.floor(p.z) + d[1]))
  } catch (_) { return false }
}


// Drop the live path without pathfinder.stop(): its latch would swallow
// the resume goal issued on the release tick (gather pattern, util.js).
function dropBreathGoal(bot, ctx) {
  try {
    if (bot.pathfinder && bot.pathfinder.goal && typeof bot.pathfinder.setGoal === 'function') bot.pathfinder.setGoal(null)
  } catch (_) { /* body best-effort */ }
  ctx.lastGoalKey = ''
}

function headInAir(bot) {
  try {
    const p = bot && bot.entity && bot.entity.position
    if (!p || typeof bot.blockAt !== 'function') return false
    const b = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) + 1, Math.floor(p.z)))
    return !!b && (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air')
  } catch (_) { return false }
}

// Melee reflex (3nt.13): the arm is not the body. A hostile already
// within swing reach is hit every tick regardless of the brain answer —
// the same every-tick seam as scout. Runs on every tick path that has (or
// can cheaply build) hostile facts, including parked and nobody-online
// ticks. Logs at most one line per target; fight.js skips its own swing
// via ctx.reflexSwung so the rate stays one swing per tick.
function meleeReflex(bot, ctx, state) {
  // Every tick path that has facts passes here, so vitals are exported here too.
  metrics.setVitals(state)
  // Same seam for the death line's hostile snapshot (see deathLine): the
  // killer is often gone at the death tick (exploded creeper), so the last
  // tick's scan is the truthful one. idkcraft-e4p4: reuse the buildState
  // snapshot when present (same shape) instead of rescanning the map.
  try { ctx.lastHostileSnap = (state && state._snap) || snapHostiles(bot) } catch (_) { /* snapshot best-effort */ }
  const hostile = state && state.hostile
  if (!hostile || hostile.isValid === false) return false
  let d
  try {
    d = bot.entity.position.distanceTo(hostile.position)
  } catch (_) { return false }
  if (typeof d !== 'number' || d > fightMod.SWING_RANGE) return false
  if (ctx.reflexTargetId !== hostile.id) {
    ctx.reflexTargetId = hostile.id
    try { fightMod.equipGear(bot) } catch (_) { /* fists are fine */ }
    console.log(`reflex swing ${hostile.name || 'mob'}`)
  }
  try { fightMod.trackFight(bot, ctx, hostile) } catch (_) { /* log best-effort */ }
  try { fightMod.swing(bot, hostile) } catch (_) { /* mock bots may lack lookAt/attack */ }
  metrics.events.inc({ event: 'reflex_swing' })
  ctx.reflexSwung = true // any target: the arm swung once this tick
  return true
}

// Creeper flee reflex (c2u): creepers are the one hostile the brain never
// sees (isFightTarget excludes them, so no hostile fact and no hard route),
// yet they kill. Within CREEPER_FLEE_RANGE the body walks away from the
// nearest creeper, hitting it once in swing reach (knockback). Returns the creeper distance, or
// false when none is close.
// ponytail: no isHard 'creeper-near' case — the reflex already moves the
// body, so asking the model follow-vs-flee would add a wire case for zero gain.
const CREEPER_FLEE_RANGE = 6
const CREEPER_FLEE_DIST = 6
const CASTLE_GUARD_MARGIN = 8
// prod bot3 2026-11-16: creeper at 8.4 still cost castle cells.
const CASTLE_CREEPER_RANGE = 10
// Own castle site centre when the body stands within the site box + margin, else null.
function castleGuardCentre(ctx, bp) {
  try {
    const st = ctx && ctx.castle
    const site = st && st.site
    if (!site || typeof site.x !== 'number') return null
    const { w, d } = require('./castle').siteDimensions(st.rot | 0, st.blueprintVersion)
    const m = CASTLE_GUARD_MARGIN
    if (bp.x < site.x - m || bp.x > site.x + w + m || bp.z < site.z - m || bp.z > site.z + d + m) return null
    return { x: site.x + w / 2, z: site.z + d / 2 }
  } catch (_) { return null }
}
// Any moving reflex: a reflex goal that answers noPath REFLEX_NOPATH_TICKS
// ticks in a row, or a threat no closer than its best distance for
// REFLEX_STALE_MS, gives the body back (prod bot3 2026-11-16: creeper flee
// noPath every second for 55 min, goal work frozen). The dropped threat is
// ignored until it comes REFLEX_REARM blocks closer than where it was dropped.
const REFLEX_NOPATH_TICKS = 5
const REFLEX_STALE_MS = 15000
const REFLEX_REARM = 1.5
// Returns 'go' (keep moving), or 'stuck' / 'stale' once it gives up.
function reflexGuard(ctx, key, d, now = Date.now(), away = false, owns = true) {
  const dropped = ctx.reflexDropped && ctx.reflexDropped[key]
  if (dropped != null) {
    if (d > dropped - REFLEX_REARM) return 'dropped'
    delete ctx.reflexDropped[key]
  }
  let g = ctx.reflexMove
  if (!g || g.key !== key) g = ctx.reflexMove = { key, noPath: 0, bestD: d, bestAt: now }
  if (away ? d > g.bestD + 0.5 : d < g.bestD - 0.5) { g.bestD = d; g.bestAt = now }
  g.noPath = owns && (away || key === ctx.lastGoalKey) && ctx.lastPathStatus === 'noPath' ? g.noPath + 1 : 0
  const why = g.noPath >= REFLEX_NOPATH_TICKS ? 'stuck' : now - g.bestAt >= REFLEX_STALE_MS ? 'stale' : null
  if (!why) return 'go'
  ;(ctx.reflexDropped = ctx.reflexDropped || {})[key] = d
  ctx.reflexMove = null
  return why
}
// Line-of-sight from the eyes to the entity (true/false), '?' when unknown.
function entityVisible(bot, e) {
  try {
    const eye = bot.entity.position.offset(0, bot.entity.height || 1.62, 0)
    const to = e.position.offset(0, (e.height || 1.7) / 2, 0)
    const dir = to.minus(eye)
    const len = dir.norm()
    const hit = bot.world.raycast(eye, dir.scaled(1 / len), len)
    return !hit
  } catch (_) { return '?' }
}
function endFleetFlee(ctx) {
  const prior = ctx.fleetFlee
  if (!prior) return
  if (ctx.reflexMove?.key === prior.key) ctx.reflexMove = null
  if (ctx.reflexDropped) delete ctx.reflexDropped[prior.key]
  ctx.fleetFlee = null
}

// Relax only the expanded guard band under a courtyard floor or in a sealed pocket.
// A two-block ceiling prevents stepping onto a one-block wall. Any higher
// ceiling, open shaft, partial block or unloaded boundary keeps the escape.
function sealedBelow(bot, creeper, distance, ctx) {
  const feet = bot.entity.position
  const p = creeper.position
  if (!(distance > CREEPER_FLEE_RANGE && distance <= CASTLE_CREEPER_RANGE &&
        feet.y - p.y >= 3 && bot.entity.onGround === true) || entityVisible(bot, creeper) !== false) return false
  try {
    const start = p.floored()
    const air = b => b?.name === 'air' || b?.name === 'cave_air'
    const solid = b => b?.boundingBox === 'block' && fullBlock(b) && String(b.getProperties?.()?.waterlogged) !== 'true'
    if (!solid(bot.blockAt(feet.floored().offset(0, -1, 0)))) return false
    // A broad cave under the finished courtyard can pin several workers
    // at once. Recheck the entire 3x3 ceiling on each outer-band pass.
    if (feet.y - p.y < 6) {
      if (ctx.castle.phase !== 'complete' || !['castle', 'gather', 'foodRecovery'].includes(ctx.step) || ctx.farmBuild?.ordered ||
          start.y + 2 !== ctx.castle.site.y - 1) return false
      for (let x = -1; x <= 1; x++) {
        for (let z = -1; z <= 1; z++) {
          if (!solid(bot.blockAt(start.offset(x, 2, z)))) return false
        }
      }
      return true
    }
    const queue = [start]
    for (const q of queue) {
      if (!solid(bot.blockAt(q.offset(0, -1, 0))) || !air(bot.blockAt(q)) ||
          !air(bot.blockAt(q.offset(0, 1, 0))) || !solid(bot.blockAt(q.offset(0, 2, 0)))) return false
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const next = q.offset(dx, 0, dz)
        if (queue.some(cell => cell.equals(next))) continue
        const wall = bot.blockAt(next)
        if (solid(wall)) continue
        if (!air(wall) || queue.length >= 8) return false
        queue.push(next)
      }
    }
    return true
  } catch (_) { return false }
}

function fleeReflex(bot, ctx, state) {
  // rqdj: a creeper outside a closed house cannot reach us; running out is the danger.
  // inShelter alone is not enough (home.js sets it on the open-air night pillar
  // too), so require the body to be inside the home box.
  // g0z.59: the night home (the castle covering an unbuilt house).
  const nh = ctx.inShelter ? require('./residence').nightHome(ctx, bot.entity && bot.entity.position) : null
  if (nh && isInside(bot, nh)) return false // util.isInside (oqul.11: was a deferred home.js require)
  // vmzq.30: a capped pit or a pillar top is shelter too — fleeing
  // pathfinds out through the cap (canDig) or off the top and abandons
  // it (rig: dug in, fled a creeper, zombie kill 2 min later). A creeper
  // outside the cap cannot reach in; the melee reflex still swings at
  // anything adjacent. Same once the descent starts (digs > 0): the
  // half-dug pit is committed. An unmarked hold (failed pillar and dig)
  // keeps fleeing — exposure is the worse risk there.
  try {
    const sh = ctx && ctx.shelter
    if (ctx && ctx.inShelter && sh && (sh.dugIn || sh.perched || (sh.dig && sh.dig.digs > 0))) return false
  } catch (_) { /* scan best-effort: flee */ }
  // idkcraft-e4p4: reuse the buildState snapshot when present (nearest
  // creeper at any distance — the flee band is enforced below) instead of
  // rescanning; states built elsewhere fall back to the ranged scan.
  const bp = bot.entity && bot.entity.position
  if (!bp) return false
  // Castle guard (prod bot3: fled creepers blew craters in its own castle):
  // near the own castle the band widens so the creeper is lured off early,
  // hit when it closes (knockback resets the fuse), and the retreat leads
  // away from the castle centre too, so a blast lands outside the walls.
  const cc = castleGuardCentre(ctx, bp)
  const range = cc ? CASTLE_CREEPER_RANGE : CREEPER_FLEE_RANGE
  let creeper = null
  try { creeper = (state && state._snap) ? state._creeper : findCreeper(bot, range) } catch (_) { return false }
  let d
  try { d = creeper && bp.distanceTo(creeper.position) } catch (_) { return false }
  const fleet = cc && ctx.work && !ctx.paused && !ctx.castle.parked && ctx.castle.fleetProject && process.env.BOT_BODY === 'baritone'
  // Three separate retreats in one minute can pin maintenance at the
  // guard boundary. Yield only the outer two blocks on a hidden re-entry.
  const returns = ctx.guardReturns
  // An individually adopted castle has no fleet ticket. Its delivery
  // still gets the same strict daylight cover check as a farm order.
  const delivery = cc && ctx.bring && (fleet || ctx.castle.adopted)
  // Prep waits switch to rest between walks. Keep counting hidden outer
  // guard returns there, but retain the full inner guard during rest.
  const resting = ctx.step === 'rest' || ctx.step === 'shelter'
  const prep = fleet && ctx.castle.phase === 'prep' && (ctx.step === 'castle' || ctx.step === 'gocastle' || resting) && bot.entity.onGround === true
  const building = fleet && ctx.castle.phase === 'body' && ctx.step === 'castle' && bot.entity.onGround === true
  // B3 fled off a 30-block roof for an unseen creeper 9.7 blocks away.
  // Keep the inner guard and rescan for other visible threats on the deck.
  const highDeck = (prep || building) && bp.y >= ctx.castle.site.y + CASTLE_CREEPER_RANGE
  const guardCandidate = e => ctx.castle.phase === 'complete' || ((prep || building) && bp.y - e.position.y >= 3)
  // Only the approach uses the construction cover check. The lift clears
  // its walk goal before jumping, and a surface threat still wins.
  const liftWalk = fleet && ctx.castle.phase === 'complete' && ctx.step === 'castle' &&
    bot.entity.onGround === true && bot.pathfinder?.goal?.cleanupLiftWalk
  const covered = (e, dist) => {
    const cave = liftWalk && dist > CREEPER_FLEE_RANGE && bp.y - e.position.y >= 3
    if (prep || building || cave) {
      if (highDeck && dist > 8 && entityVisible(bot, e) === false) return true
      // A worker can cross directly over a cave during grading. Verify
      // both the roof and the worker's floor on every tick, since either
      // can be the next cut. Keep checking for a second surface threat.
      if ((!(resting || building) || dist > CREEPER_FLEE_RANGE) && guardCandidate(e) && dist <= range && entityVisible(bot, e) === false) {
        try {
          const feet = e.position.floored()
          if (fullBlock(bot.blockAt(bp.floored().offset(0, -1, 0))) &&
              (fullBlock(bot.blockAt(feet.offset(0, 2, 0))) ||
              (bp.y - feet.y >= 4 && fullBlock(bot.blockAt(feet.offset(0, 3, 0)))) ||
              (bp.y - feet.y >= 5 && fullBlock(bot.blockAt(feet.offset(0, 4, 0)))) ||
              (bp.y - feet.y >= 6 && fullBlock(bot.blockAt(feet.offset(0, 5, 0)))))) return true
        } catch (_) { /* unknown cover: keep guarding */ }
      }
      // Only yield the outer band after three distinct retreats above a hidden shelf.
      return !cave && !building && ctx.step !== 'shelter' && guardCandidate(e) && dist > 8 && returns?.threat === e && returns.count >= 3 &&
        Date.now() < returns.until && ctx.fleetFlee?.key !== `flee:${e.id}` && entityVisible(bot, e) === false
    }
    // After handover the extra castle perimeter repeatedly drove repair
    // crews off the attic for creepers behind the pitched roof.
    if (fleet && ctx.castle.phase === 'complete' && ctx.step === 'castle' &&
        bp.y >= ctx.castle.site.y + CASTLE_CREEPER_RANGE &&
        dist > CREEPER_FLEE_RANGE && entityVisible(bot, e) === false) return true
    if (delivery && coveredDayThreat(bot, ctx, e, dist)) return true
    if (!fleet) return false
    // A hidden outer guard held B3 underwater until it drowned (n84z).
    // Only yield when breath can actually take the next tick.
    if (dist > CREEPER_FLEE_RANGE && dist <= CASTLE_CREEPER_RANGE &&
        bot.entity.isInWater === true && Number.isFinite(bot.oxygenLevel) &&
        bot.oxygenLevel <= BREATH_OXYGEN_LOW && (ctx.breath || !(Date.now() < ctx.breathCoolUntil)) &&
        entityVisible(bot, e) === false) return true
    // Deep under the castle the extra guard radius can trap a returning
    // worker between tunnel walls. Keep normal defense and visible threats.
    const ground = ctx.castle.site.y
    const tunnelTrip = ['gohome', 'explore', 'foodRecovery', 'farmbuild', 'stockpile', 'rest', 'heal'].includes(ctx.step)
    // B4's rest route crosses a shelf above the tunnel. Fleeing from
    // the outer band there repeatedly sent it into the sand wall.
    const shelf = ctx.step === 'rest' && bp.y <= ground - 6 && dist > 8 &&
      bp.y - e.position.y >= 3 && bot.entity.onGround === true
    if (tunnelTrip && dist > CREEPER_FLEE_RANGE && dist <= CASTLE_CREEPER_RANGE &&
        (bp.y <= ground - CASTLE_CREEPER_RANGE || shelf) && e.position.y <= ground - CASTLE_CREEPER_RANGE &&
        entityVisible(bot, e) === false) return true
    return hiddenFarmThreat(bot, ctx, e, dist) || sealedBelow(bot, e, dist, ctx) ||
      (dist > 8 && returns?.threat === e && returns.count >= 3 && Date.now() < returns.until &&
        ctx.fleetFlee?.key !== `flee:${e.id}` && entityVisible(bot, e) === false)
  }
  if ((fleet || delivery) && creeper && (highDeck || guardCandidate(creeper)) && covered(creeper, d)) {
    // The snapshot only carries the nearest creeper. A second one in the
    // widened guard band can still be on the surface.
    const buried = creeper
    creeper = findCreeper(bot, range, (e, dist) => e !== buried && !covered(e, dist))
    if (creeper) d = bp.distanceTo(creeper.position)
    else if (ctx.fleetFlee?.goal && ctx.fleetFlee.goal === bot.pathfinder?.goal) clearGoal(bot, ctx)
  }
  if (!creeper || d > range) {
    if (ctx.fleetFlee) endFleetFlee(ctx)
    ctx.fleeTargetId = null
    return false
  }
  if (!Number.isFinite(d)) return false
  // Keep the next return route from immediately crossing the guard band again.
  if (fleet) ctx.fleetCreeper = { x: creeper.position.x, z: creeper.position.z, radius: range, until: Date.now() + 30000 }
  let dx = bp.x - creeper.position.x
  let dz = bp.z - creeper.position.z
  if (dx === 0 && dz === 0) dx = 1
  let len = Math.hypot(dx, dz)
  // Any step (prod: creeper 2.4 in farmbuild, 3.1 in castlefetch, both deaths):
  // a creeper in reach is hit while backing off; knockback buys the fuse time a 1 s tick cannot outrun.
  if (d <= fightMod.SWING_RANGE) {
    if (ctx.fleeTargetId !== creeper.id) { try { fightMod.equipGear(bot) } catch (_) { /* fists knock back too */ } }
    try { fightMod.swing(bot, creeper) } catch (_) { /* mock bots may lack lookAt/attack */ }
    console.log(`reflex hit creeper dist=${d.toFixed(1)}${cc ? ' castle' : ''}`)
  }
  if (cc) {
    const ox = bp.x - cc.x
    const oz = bp.z - cc.z
    const ol = Math.hypot(ox, oz) || 1
    const sx = dx / len + ox / ol
    const sz = dz / len + oz / ol
    // creeper straight outward: the sum cancels, go outward anyway (the hit keeps it off)
    if (Math.hypot(sx, sz) < 0.3) { dx = ox / ol; dz = oz / ol } else { dx = sx; dz = sz }
    len = Math.hypot(dx, dz)
  }
  const key = `flee:${creeper.id}`
  const p = creeper.position
  ctx.reflexTrigger = `threat=creeper tpos=${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)} tdist=${d.toFixed(1)} visible=${entityVisible(bot, creeper)}`
  if (ctx.fleetFlee && (!fleet || ctx.fleetFlee.key !== key)) endFleetFlee(ctx)
  if (fleet && !building && guardCandidate(creeper) && !ctx.fleetFlee && d > 8 && entityVisible(bot, creeper) === false) {
    if (returns?.threat === creeper && Date.now() < returns.until) returns.count++
    else ctx.guardReturns = { threat: creeper, count: 1, until: Date.now() + 60000 }
  }
  const episode = fleet && (ctx.fleetFlee ||= { key })
  const owns = !!episode?.goal && episode.goal === bot.pathfinder?.goal
  if (episode && !owns && ctx.reflexMove?.key === key) {
    ctx.reflexMove = null
    episode.retryAt = 0
  }
  const verdict = reflexGuard(ctx, key, d, Date.now(), !!episode, !episode || owns)
  if (verdict !== 'go') {
    // Fleeing does not work here: hit it when it is in reach (knockback
    // resets the fuse), else hold still and let goal work have the body.
    if (verdict !== 'dropped') console.log(`reflex flee gave-up why=${verdict} ${ctx.reflexTrigger}`)
    if (d <= fightMod.SWING_RANGE) return d // already hit above
    ctx.fleeTargetId = null
    return false
  }
  const nx = bp.x + (dx / len) * CREEPER_FLEE_DIST
  const nz = bp.z + (dz / len) * CREEPER_FLEE_DIST
  let moving = false
  try { moving = !!(bot.pathfinder && typeof bot.pathfinder.isMoving === 'function' && bot.pathfinder.isMoving()) } catch (_) { /* stationary default */ }
  // Re-issue on a new creeper or a stalled executor (the creeper chases, so a
  // finished away-goal is stale); never tear down a running climb-out.
  if (!moving || (episode ? !owns : key !== ctx.lastGoalKey)) {
    let goal = new goals.GoalNear(nx, bp.y, nz, 1)
    if (episode) {
      const escape = require('./fleet-flee')
      const failed = owns && ctx.lastPathStatus === 'noPath'
      const failedLeg = failed && ctx.fleetFleeWalk === episode.goal ? episode.goal : null
      if ((!episode.retryAt || Date.now() >= episode.retryAt) && (failed || !escape.hasLanding(bot, goal))) {
        const leg = escape.escapeLeg(bot, p, failedLeg)
        if (leg) {
          goal = leg
          ctx.fleetFleeWalk = leg
          body.claimBody(bot, ctx, ctx.body?.owner || 'work', { egressWalk: true })
        }
        // Unloaded or enclosed terrain must not trigger a scan every fast tick.
        episode.retryAt = leg ? 0 : Date.now() + 2000
      }
      episode.goal = goal
      ctx.lastPathStatus = 'none' // the next terminal verdict belongs to this new native walk
    }
    issueGoal(bot, ctx, goal, key, false)
  }
  if (ctx.fleeTargetId !== creeper.id) {
    // Count distinct interruptions of the return trip, never ticks spent fleeing.
    if (ctx.step === 'gohome' && ctx.gohome?.phase === 'walk' && ctx.work && !ctx.paused && process.env.BOT_BODY === 'baritone') {
      const prior = ctx.homeFlee
      const now = Date.now()
      // Nearest can alternate between two creepers guarding the same entrance.
      // Home still verifies the current mob is alive and close to the door.
      const sameSpot = prior && Math.hypot(p.x - prior.x, p.y - prior.y, p.z - prior.z) <= 2
      const repeated = prior?.until > now && (prior.id === creeper.id || sameSpot)
      const interruptions = repeated && sameSpot ? prior.interruptions + (ctx.fleeTargetId == null ? 1 : 0) : 1
      ctx.homeFlee = { interruptions, id: creeper.id, x: p.x, y: p.y, z: p.z, repeated, until: now + 30000 }
    }
    ctx.fleeTargetId = creeper.id
    console.log(`reflex flee creeper dist=${d.toFixed(1)}`)
  }
  return d
}

module.exports = { eatReflex, EDIBLE_FOODS, RAW_FALLBACK, LAST_RESORT, starving, lastResortOk, mealFor, setFoodChestProbe, pickEdible, breathReflex, BREATH_OXYGEN_LOW, BREATH_OXYGEN_FULL, meleeReflex, fleeReflex, reflexGuard, installEquipGuard }
