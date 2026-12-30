'use strict'

const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const { isFightTarget } = require('../perception')
const { WATER_BLOCKS } = require('../danger')
const follow = require('./follow')
const { issueGoal, clearGoal } = require('./util')
const loot = require('../loot')
const { fullBlock } = require('../block-shape')

const SWING_RANGE = 3
// ponytail: spaced retries + give-up. Re-issuing setGoal every brain tick
// calls resetPath, which clears the pathfinder's search latch (pathUpdated)
// and its in-progress search — a search needing more than ~1 s of the 5 s
// allowance would be torn down and restarted forever. So retries are spaced
// wider than the search allowance, and pursuit is abandoned after
// GIVE_UP_TICKS stationary ticks: an unreachable mob (cave, glass, ravine)
// must not pin the tick. The give-up latch (ctx.fightGivenUpId) is fed back
// to the brain as hostile_reachable=false, so fight-vs-follow arbitration
// stays with the brain; the ticker re-probes the pursuit after 30 ticks.
// After give-up the bot shadows the player instead of freezing, and still
// swings if the mob walks into range.
const RETRY_EVERY_TICKS = 6
const GIVE_UP_TICKS = 18
// Ignore snapshot jitter, but allow a real detour to replenish the budget:
// getting around an obstacle need not reduce straight-line target distance.
const PROGRESS_BLOCKS = 0.5
// ponytail: hysteresis margin (blocks). A newcomer this much nearer than
// the incumbent wins immediately.
const STICKY_MARGIN_BLOCKS = 2
const RANGED_CAP_MS = 5000
const RANGED_HURT_MS = 3000

// ponytail: one function, no base class or activate/deactivate hooks —
// same shape as follow.js. One swing per tick (1/s); a 600 ms swing timer
// would need a deactivate hook, which we deliberately do not have.
function fight(bot, ctx, target, state) {
  let hostile = stickyTarget(bot, ctx, target, state && state.hostile)
  if (!hostile || hostile.isValid === false) {
    ctx.fightId = null
    ctx.fightGivenUpId = null
    ctx.fightProgress = null
    ctx.fightPursuit = 0
    // No visible mob but the brain said fight (e.g. a remote model answering
    // fight on hostile_distance=none): delegate to follow.js — one follow
    // implementation. Never call bot.pathfinder.stop() in the same tick as
    // setGoal(): stop() latches stopPathing and resetPath nulls the new goal.
    follow(bot, ctx, target, state)
    return
  }
  ctx.fightId = hostile.id
  trackFight(bot, ctx, hostile)
  const key = `fight:${hostile.id}`
  const inRange = bot.entity.position.distanceTo(hostile.position) <= SWING_RANGE
  // A pacing spider can reset both melee and pursuit on each range crossing.
  if (!target && ctx.work && hostile.name === 'spider') {
    const now = Date.now()
    const watch = ctx.fightRec.spider
    if (!watch || (!watch.until && now - watch.last > 5000) || now - ctx.lastHurtAt < 5000 ||
        watch.pos.distanceTo(bot.entity.position) >= 2) {
      ctx.fightRec.spider = { pos: bot.entity.position.clone(), at: now, last: now }
    } else {
      watch.last = now
      if (!inRange && now - watch.at >= 45000) {
        watch.until = now + 30000
        ctx.fightId = null
        if (ctx.lastGoalKey === key) clearGoal(bot, ctx)
        console.log(`fight pursuit=give-up branch=pacing-spider target=${hostile.id}`)
        return
      }
    }
  }
  // A hungry worker can pace above an unreachable mob indefinitely.
  // Stop only our own failed chase. Keep the mob in the danger snapshot.
  if (!target && ctx.work && ctx.lastGoalKey === key && ctx.lastPathStatus === 'noPath' &&
      bot.pathfinder?.goal instanceof goals.GoalFollow && bot.pathfinder.goal.entity?.id === hostile.id &&
      coveredBelow(bot, ctx, hostile)) {
    ctx.coveredChase = { id: hostile.id, until: Date.now() + 15000 }
    ctx.fightId = null
    clearGoal(bot, ctx)
    console.log(`fight pursuit=covered target=${hostile.id}:${hostile.name}`)
    return
  }
  // A reached GoalFollow and repeated swing requests do not prove a hit.
  // Only release a stationary work bot when BOTH positions have stayed put.
  if (!target && ctx.work && inRange) {
    const rec = ctx.fightRec
    const now = Date.now()
    const m = rec.melee
    if (!m || now - m.last > 5000 || now - ctx.lastHurtAt < 5000 ||
        m.bot.distanceTo(bot.entity.position) >= PROGRESS_BLOCKS ||
        m.mob.distanceTo(hostile.position) >= PROGRESS_BLOCKS) {
      rec.melee = { bot: bot.entity.position.clone(), mob: hostile.position.clone(), at: now, last: now }
    } else {
      m.last = now
      if (now - m.at >= 20000) {
        m.until = now + 30000
        ctx.fightId = null
        console.log(`fight pursuit=give-up branch=stationary-melee target=${hostile.id}:${hostile.name} hp=${bot.health} food=${bot.food} distance=${bot.entity.position.distanceTo(hostile.position).toFixed(2)}`)
        if (ctx.lastGoalKey === key) clearGoal(bot, ctx)
        return
      }
    }
  } else ctx.fightRec.melee = null
  const wet = inWater(bot, hostile)
  const aboveGround = !wet && airborne(bot, hostile)
  // A climbing spider can stay above reach indefinitely. Count stationary
  // work ticks like grounded pursuit, but never issue a path up to it.
  const climbing = aboveGround && !inRange && !target && ctx.work && !FLYERS.has(hostile.name)
  if (climbing && ctx.lastGoalKey === key) clearGoal(bot, ctx)
  if (wet || (aboveGround && !climbing)) {
    // idkcraft-2pkm: never pursue a flying mob (phantom, bat, a rising
    // blaze). GoalFollow's isEnd is 3D, so the only path to a mob in open
    // air is up: v1 1x1 towers / placed jump-up stairs, v2 Baritone
    // allowPlace pillars — and the column stays in the landscape. No
    // pursuit goal ever (in reach too: a dynamic follow of a swooping
    // phantom chases it back up); drop our own one, since follow(null) in
    // work mode leaves it driving. In reach: swing. Out of reach: a flying
    // kind is written off like an unreachable mob (brain sees
    // hostile_reachable=false); a walker momentarily over air (falling off
    // a ledge) only gets no goal this tick and is re-checked next tick.
    if (ctx.lastGoalKey === key) clearGoal(bot, ctx)
    ctx.fightPursuit = 0
    if (inRange) {
      if (!ctx.reflexSwung) swing(bot, hostile)
      return
    }
    if (wet || FLYERS.has(hostile.name)) giveUp(bot, ctx, hostile, wet ? 'wet' : 'airborne')
    follow(bot, ctx, target, state)
    return
  }
  // Engagement cap (prod 2026-11-20: 22 s chasing a skeleton, 20 -> 3 hp):
  // hurt while the mob stayed out of swing reach this long = it is shooting
  // from where we cannot hit it. Write it off; the taking-fire leg takes cover.
  const rec = ctx.fightRec
  if (rec && rec.id === hostile.id) {
    const now = Date.now()
    if (inRange) rec.reachAt = now
    const since = rec.reachAt || rec.at
    if (!inRange && ctx.fightGivenUpId !== hostile.id && typeof ctx.lastHurtAt === 'number' &&
        ctx.lastHurtAt > since && now - ctx.lastHurtAt < RANGED_HURT_MS && now - since >= RANGED_CAP_MS) {
      console.log(`fight pursuit=give-up branch=ranged target=${hostile.id}:${hostile.name} secs=${Math.round((now - since) / 1000)} hp=${bot.health}`)
      giveUp(bot, ctx, hostile, 'ranged')
      if (ctx.lastGoalKey === key) clearGoal(bot, ctx)
      follow(bot, ctx, target, state)
      return
    }
  }
  if (ctx.fightGivenUpId === hostile.id) {
    // Pursuit abandoned (the brain sees hostile_reachable=false and yields
    // to follow): shadow the player as the local safety net, swing if the
    // mob wandered into range (unless the melee reflex already swung this
    // tick — one swing per tick).
    if (inRange) {
      ctx.fightGivenUpId = null
      ctx.fightPursuit = 0
      ctx.fightProgress = { id: hostile.id, pos: bot.entity.position.clone() }
      if (!ctx.reflexSwung) swing(bot, hostile)
    } else {
      follow(bot, ctx, target, state)
    }
    return
  }
  // A goal request (including the bridge's optimistic isMoving=true) is
  // not body progress. Keep the anchor across retries and recovery release,
  // which clears lastGoalKey even when the actor returns to the same spot.
  // Only the ticker clears an exhausted target's latch for a timed reprobe;
  // passing the latch branch above with a spent counter starts that budget.
  const progress = ctx.fightProgress
  const here = bot.entity.position
  const moved = progress && (Math.hypot(here.x - progress.pos.x, here.z - progress.pos.z) >= PROGRESS_BLOCKS ||
    (bot.entity.onGround !== false && Math.floor(here.y) !== Math.floor(progress.pos.y)))
  if (!progress || progress.id !== hostile.id || ctx.fightPursuit > GIVE_UP_TICKS ||
      inRange || moved) {
    ctx.fightProgress = { id: hostile.id, pos: bot.entity.position.clone() }
    ctx.fightPursuit = 0
    ctx.fightGivenUpId = null
  } else {
    ctx.fightPursuit = (ctx.fightPursuit || 0) + 1
    if (ctx.fightPursuit > GIVE_UP_TICKS) {
      giveUp(bot, ctx, hostile, 'stationary')
      // follow(null) does nothing in work mode: retire our own live goal
      // here so the abandoned pursuit cannot keep driving the body.
      if (ctx.lastGoalKey === key) clearGoal(bot, ctx)
      follow(bot, ctx, target, state)
      return
    }
  }
  if (climbing) return
  if (key !== ctx.lastGoalKey) {
    issueGoal(bot, ctx, new goals.GoalFollow(hostile, 2), key, true)
    ctx.fightProgress.issuedAt = ctx.fightPursuit
    equipGear(bot)
  } else if (!inRange && ctx.fightPursuit > 0 &&
      ctx.fightPursuit - (ctx.fightProgress.issuedAt || 0) >= RETRY_EVERY_TICKS && !bot.pathfinder.isMoving()) {
    bot.pathfinder.setGoal(new goals.GoalFollow(hostile, 2), true)
    ctx.fightProgress.issuedAt = ctx.fightPursuit
  }
  // Same-tick reflex guard: the reflex already swung (at any mob — it hits
  // the nearest while fight may hold a sticky incumbent), so a second
  // bot.attack here would double the swing rate.
  if (inRange && !ctx.reflexSwung) {
    swing(bot, hostile)
  }
}

function coveredBelow(bot, ctx, mob) {
  if (process.env.BOT_BODY !== 'baritone' || !mob?.position || mob.isValid === false ||
      !['zombie', 'husk', 'zombie_villager', 'skeleton', 'stray', 'drowned'].includes(mob.name) ||
      !((bot.food <= 10 || mob.name === 'drowned') && bot.health >= 12 && bot.entity.onGround && !bot.entity.isInWater) ||
      Date.now() - ctx.lastHurtAt < 5000) return false
  try {
    const feet = bot.entity.position
    if (feet.y - mob.position.y < 5) return false
    const solid = b => b?.boundingBox === 'block' && fullBlock(b)
    if (!solid(bot.blockAt(feet.floored().offset(0, -1, 0)))) return false
    const eye = feet.offset(0, 1.62, 0)
    const head = mob.position.offset(0, mob.height || 2, 0)
    const ray = head.minus(eye)
    const hit = bot.world.raycast(eye, ray.normalize(), ray.norm())
    return !!solid(hit) && hit.position.y > head.y && hit.position.y < feet.y
  } catch (_) { return false }
}

// Keep the hostile in the danger snapshot. Only its fight candidacy
// cools down, and a fresh hit or movement immediately restores it.
function spentMelee(bot, ctx) {
  const chase = ctx.coveredChase
  if (chase) {
    if (Date.now() < chase.until && coveredBelow(bot, ctx, bot.entities?.[chase.id])) return chase.id
    ctx.coveredChase = null
  }
  const rec = ctx.fightRec
  if (rec?.spider?.until) {
    const mob = bot.entities?.[rec.id]
    const now = Date.now()
    if (now >= rec.spider.until || now - ctx.lastHurtAt < 5000 || !mob?.position) {
      rec.spider = null
    } else if (mob.position.distanceTo(bot.entity.position) > SWING_RANGE) return rec.id
  }
  const m = rec?.melee
  if (!m?.until) return null
  const mob = bot.entities?.[rec.id]
  const now = Date.now()
  if (now >= m.until || now - ctx.lastHurtAt < 5000 || !mob?.position ||
      m.bot.distanceTo(bot.entity.position) >= PROGRESS_BLOCKS ||
      m.mob.distanceTo(mob.position) >= PROGRESS_BLOCKS) {
    rec.melee = null
    return null
  }
  return rec.id
}

// One attribution per terminal transition, never per tick while latched.
function giveUp(bot, ctx, hostile, branch) {
  if (branch === 'stationary' && ctx.fightGivenUpId !== hostile.id) {
    const at = (p) => p ? `${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}` : 'none'
    const progress = ctx.fightProgress
    console.log(`fight pursuit=give-up branch=${branch} target=${hostile.id}:${hostile.name} targetPos=${at(hostile.position)} ticks=${ctx.fightPursuit || 0} anchor=${at(progress && progress.id === hostile.id ? progress.pos : null)} pos=${at(bot.entity.position)}`)
  }
  ctx.fightGivenUpId = hostile.id
}

// Stay on the current target while it is still a fight candidate: perception
// re-ranks nearest every tick, and flip-flopping between two mobs would reset
// the retry spacing and the give-up budget (and re-equip) on every crossover.
// Two escapes: a written-off incumbent never wins (a newly picked target may
// be the reachable fight the give-up was blinding us to), and a newcomer
// nearer by STICKY_MARGIN_BLOCKS wins immediately.
function stickyTarget(bot, ctx, target, fresh) {
  if (ctx.fightId == null) return fresh
  if (fresh && fresh.id === ctx.fightId) return fresh
  if (ctx.fightGivenUpId === ctx.fightId) return fresh
  const prev = bot.entities ? bot.entities[ctx.fightId] : null
  if (!isFightTarget(prev, bot.entity.position, target && target.position)) return fresh
  if (fresh) {
    const dPrev = prev.position.distanceTo(bot.entity.position)
    const dFresh = fresh.position.distanceTo(bot.entity.position)
    if (dFresh + STICKY_MARGIN_BLOCKS < dPrev) return fresh
  }
  return prev
}

// Flying = an always-flying kind (FLYERS: a phantom swooping low is still
// one tick from climbing away), or no floor (any non-air block: ground,
// leaves, water) in the mob's own cell (slab, carpet, snow layer) or the
// FLOOR_CELLS cells under its feet, i.e. not standing where a bot on foot
// can stand within melee height of it. Unknown cells (no blockAt,
// unloaded chunk) read as grounded: the old pursuit stands.
// ponytail: a grounded mob on a tall ledge can still be towered to (old
// behaviour, not this bead).
const FLOOR_CELLS = 2
const FLYERS = new Set(['phantom', 'ghast', 'vex', 'bat'])
function airborne(bot, hostile) {
  if (FLYERS.has(hostile.name)) return true
  if (typeof bot.blockAt !== 'function') return false
  const p = hostile.position
  try {
    for (let k = 0; k <= FLOOR_CELLS; k++) {
      const b = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) - k, Math.floor(p.z)))
      if (!b || !/(^|_)air$/.test(b.name || '')) return false
    }
  } catch (_) { return false }
  return true
}

// In water = the mob's feet cell or head cell is a danger.js WATER_BLOCKS
// block. A zombie wading at the shore (feet water, head air) counts too: it
// is one step from deep water. Unknown cells read as dry (old pursuit).
function inWater(bot, hostile) {
  if (typeof bot.blockAt !== 'function') return false
  const p = hostile.position
  try {
    for (let k = 0; k <= 1; k++) {
      const b = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) + k, Math.floor(p.z)))
      if (b && WATER_BLOCKS.has(b.name)) return true
    }
  } catch (_) { return false }
  return false
}

function swing(bot, hostile) {
  // Steps leave food/blocks/pickaxe in hand: a swing is only worth it with the sword.
  const held = bot.heldItem && bot.heldItem.name
  if (!gearPending && !(typeof held === 'string' && held.endsWith('_sword'))) equipGear(bot)
  // The bridge aims asynchronously. Report a failed aim without blocking
  // this swing or letting the rejected request end the fight reflex.
  void Promise.resolve(bot.lookAt(hostile.position.offset(0, hostile.height * 0.8, 0), true))
    .catch((e) => console.log(`fight aim failed: ${(e && e.message) || e}`))
  bot.attack(hostile)
  loot.noteSwing(bot, hostile)
}

// ponytail: first sword in inventory wins (no attackDamage ranking) —
// an op can /give IdkBot iron_sword; fists are fine for the demo.
// Armor is the same idea: first *_helmet/_chestplate/_leggings/_boots
// to head/torso/legs/feet, skipping a slot that already holds armor
// (mineflayer armor slots: head=5, torso=6, legs=7, feet=8).
// No mineflayer-armor-manager: four suffix matches via bot.equip is enough.
const ARMOR_SLOTS = [
  { suffix: '_helmet', dest: 'head', slot: 5 },
  { suffix: '_chestplate', dest: 'torso', slot: 6 },
  { suffix: '_leggings', dest: 'legs', slot: 7 },
  { suffix: '_boots', dest: 'feet', slot: 8 },
]

async function equipOne(bot, item, dest) {
  try {
    await bot.equip(item, dest)
  } catch {
    // best-effort: fists are fine.
  }
}

async function gearBatch(bot) {
  if (!bot.inventory || typeof bot.inventory.items !== 'function') return
  if (typeof bot.equip !== 'function') return
  let items
  try {
    items = bot.inventory.items()
  } catch {
    return // best-effort: inventory not ready at spawn
  }
  if (!Array.isArray(items)) return
  const sword = items.find((i) => i && typeof i.name === 'string' && i.name.endsWith('_sword'))
  if (sword) await equipOne(bot, sword, 'hand')
  for (const { dest, slot, piece } of armorUpgrades(bot, items)) {
    if (piece) await equipOne(bot, piece, dest)
  }
}

// Armor rank = the item's max durability from the registry (leather < gold <
// iron < diamond < netherite), so no tier list lives here.
function armorRank(bot, name) {
  try { return (bot.registry.itemsByName[name].maxDurability) || 1 } catch (_) { return 1 }
}
// Per slot: the best pack piece when it beats what is worn (or the slot is empty).
function armorUpgrades(bot, items) {
  const out = []
  for (const { suffix, dest, slot } of ARMOR_SLOTS) {
    let best = null
    for (const i of items) {
      if (i && typeof i.name === 'string' && i.name.endsWith(suffix) && (!best || armorRank(bot, i.name) > armorRank(bot, best.name))) best = i
    }
    const worn = bot.inventory.slots && bot.inventory.slots[slot]
    if (best && (!worn || armorRank(bot, best.name) > armorRank(bot, worn.name))) out.push({ dest, slot, piece: best })
  }
  return out
}
// Every-tick check (reflexGuards): a better piece in the pack goes on now.
function wearArmor(bot) {
  if (gearPending) return false
  let items
  try { items = bot.inventory.items() } catch (_) { return false }
  if (!Array.isArray(items) || armorUpgrades(bot, items).length === 0) return false
  equipGear(bot)
  return true
}
// The best armor piece craftable from the pack (recipe tables via
// bot.recipesFor, assuming a table) for a slot with nothing worn or packed.
function armorCraftable(bot) {
  try {
    const items = bot.inventory.items()
    let best = null
    for (const { suffix, slot } of ARMOR_SLOTS) {
      if (bot.inventory.slots && bot.inventory.slots[slot]) continue
      if (items.some((i) => i && typeof i.name === 'string' && i.name.endsWith(suffix))) continue
      for (const it of bot.registry.itemsArray) {
        if (!it.name.endsWith(suffix) || (best && armorRank(bot, it.name) <= armorRank(bot, best))) continue
        if ((bot.recipesFor(it.id, null, 1, true) || []).length > 0) best = it.name
      }
    }
    return best
  } catch (_) { return null }
}

// Serialised across calls: one mineflayer equip is two window clicks
// sharing a single cursor, so overlapping batches would swap pieces down
// the hotbar instead of wearing them. Callers stay fire-and-forget —
// the chain never rejects.
let gearChain = Promise.resolve()
let gearPending = 0 // queued batches: swing() does not stack another on top

function equipGear(bot) {
  gearPending++
  gearChain = gearChain.then(() => gearBatch(bot)).catch(() => {}).finally(() => { gearPending-- })
  return gearChain
}

// Engage (prod bot3 2026-11-17: armed, one skeleton 1.6 / zombie 2.0,
// died in foodRecovery and on a shelter perch): a single hostile within
// ENGAGE_RANGE while armed is fought at any hp and during any step —
// running or working with it on our back is how those deaths happened.
// Sealed shelter (dug-in pit, inside the home box) keeps its hold.
const ENGAGE_RANGE = SWING_RANGE + 1
const LOW_HP = 6 // = the brain's low-health-hostile line
const ADJACENT = 2
function engageNow(bot, ctx, state) {
  const h = state && state.hostile
  const d = state && state.hostile_distance
  if (!h || h.isValid === false || typeof d !== 'number' || d > ENGAGE_RANGE) return false
  if ((state.nearby_hostiles || 0) > 1) return false
  // Low health disengages (prod 2026-11-20: won at 5.8, re-engaged at 3.3, died):
  // only a mob already adjacent is fought; anything further is retreated from.
  if (typeof bot.health === 'number' && bot.health < LOW_HP && d > ADJACENT) return false
  if (d > SWING_RANGE && state.hostile_reachable === false) return false
  if (wetOrAir(bot, h)) return false
  const sh = ctx.shelter
  if (ctx.inShelter && sh && (sh.dugIn || (sh.dig && sh.dig.digs > 0))) return false
  if (ctx.inShelter) {
    try {
      const nh = require('../residence').nightHome(ctx, bot.entity.position)
      if (nh && require('./util').isInside(bot, nh)) return false
    } catch (_) { /* no home: engage */ }
  }
  try { return bot.inventory.items().some((i) => i && typeof i.name === 'string' && i.name.endsWith('_sword')) } catch (_) { return false }
}
function wetOrAir(bot, h) {
  try { return inWater(bot, h) || airborne(bot, h) } catch (_) { return false }
}

// Per-fight outcome: one 'fight end mob=… result=won|fled|died hp=…' line
// per engaged mob. shortcut: a despawned/unloaded mob reads as won; upgrade
// with entityDead if the split matters.
const FLED_DIST = 16
function trackFight(bot, ctx, hostile) {
  const rec = ctx.fightRec
  if (rec && rec.id === hostile.id) return
  if (rec) checkFight(bot, ctx, true)
  ctx.fightRec = { id: hostile.id, name: hostile.name || 'mob', at: Date.now(), hp0: bot.health }
}
function checkFight(bot, ctx, switched = false) {
  const rec = ctx.fightRec
  if (!rec) return null
  const e = bot.entities ? bot.entities[rec.id] : null
  let result = null
  if (!e || e.isValid === false) result = 'won'
  else {
    let d = Infinity
    try { d = e.position.distanceTo(bot.entity.position) } catch (_) {}
    if (switched || d > FLED_DIST) result = 'fled'
  }
  return result ? endFight(bot, ctx, result) : null
}
function endFight(bot, ctx, result) {
  const rec = ctx.fightRec
  if (!rec) return null
  ctx.fightRec = null
  const hp = typeof bot.health === 'number' ? bot.health.toFixed(1) : '?'
  const hp0 = typeof rec.hp0 === 'number' ? rec.hp0.toFixed(1) : '?'
  const held = (bot.heldItem && bot.heldItem.name) || 'none'
  console.log(`fight end mob=${rec.name} result=${result} hp=${hp} hp0=${hp0} secs=${Math.round((Date.now() - rec.at) / 1000)} held=${held}`)
  return result
}

module.exports = fight
module.exports.spentMelee = spentMelee
module.exports.engageNow = engageNow
module.exports.ENGAGE_RANGE = ENGAGE_RANGE
module.exports.trackFight = trackFight
module.exports.checkFight = checkFight
module.exports.endFight = endFight
module.exports.SWING_RANGE = SWING_RANGE
module.exports.swing = swing
module.exports.airborne = airborne
module.exports.inWater = inWater
module.exports.equipGear = equipGear
module.exports.wearArmor = wearArmor
module.exports.armorCraftable = armorCraftable
