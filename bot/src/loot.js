'use strict'
// Post-kill loot: fight.swing() notes its last target; when that entity is
// gone a few seconds later it died, and the tick walks onto each item drop
// near the death spot (bounded radius and time) before any step resumes.
// Every kill path (fight, reflex, forage, bring) swings through fight.swing.

const { goals } = require('mineflayer-pathfinder')
const { clearGoal, issueGoal } = require('./behaviours/util')

const LOOT_R = 5 // drops within this of the death spot
const LOOT_MS = 8000 // whole pickup budget
const TOSS_SPAWN_MS = 2500 // allow two bridge snapshots to identify the thrown item
const SWING_FRESH_MS = 3000 // a target gone this long after the swing died, not walked off

function noteSwing(bot, ent) {
  if (!bot || !ent || !ent.position) return
  bot._lootSwung = { id: ent.id, pos: ent.position.clone ? ent.position.clone() : { ...ent.position }, at: Date.now() }
}

function dropsNear(bot, c) {
  return Object.values(bot.entities || {}).filter((e) => e && e.name === 'item' && e.isValid !== false && e.position &&
    Math.abs(e.position.x - c.x) <= LOOT_R && Math.abs(e.position.z - c.z) <= LOOT_R && Math.abs(e.position.y - c.y) <= 3)
}

const REISSUE_MS = 2000 // a "reached" goal with the drop still out of pickup range walks again

// Dig drops can still be falling. The bridge sends GoalBlock to the exact
// floored item cell, so check the block underneath it on every snapshot.
function supported(bot, episode, drop) {
  if (!episode.wait) return true // kill
  try {
    const floor = bot.blockAt(drop.position.floored().offset(0, -1, 0))
    // An open trapdoor is a block, but misses the centered player's 0.6-wide footprint.
    return floor?.boundingBox === 'block' && (!floor.shapes ||
      floor.shapes.some(s => s[0] < 0.8 && s[3] > 0.2 && s[2] < 0.8 && s[5] > 0.2))
  } catch (_) { return false }
}

function releaseDig(bot, ctx) {
  if (ctx.loot?.goal && bot.pathfinder?.goal === ctx.loot.goal) clearGoal(bot, ctx)
  return false
}

function freeSlots(bot) {
  try { const it = bot.inventory.items(); return Array.isArray(it) ? 36 - it.length : -1 } catch (_) { return -1 }
}

// A full pack picks up nothing that does not stack (prod bot4: n=0 x12, pigs
// hunted again and again): toss one junk stack via craft's junk policy.
// Fire-and-forget; one in flight per bot.
function makeRoom(bot, ctx) {
  if (freeSlots(bot) !== 0 || bot._lootRoomInFlight) return false
  bot._lootRoomInFlight = true
  const craft = require('./behaviours/craft') // lazy: craft loads half the tree
  const episode = ctx?.loot
  if (episode) episode.room = 'pending'
  Promise.resolve().then(() => {
    if (!episode) return craft.freeSlot(bot, { item: 'loot' })
    if (ctx.loot !== episode || freeSlots(bot) !== 0) return
    return craft.freeSlot(bot, { item: 'loot', ctx, beforeLootToss(victim) {
      // Recheck after look and any queued equip, immediately before dispatch.
      if (ctx.loot !== episode || Date.now() - episode.at > LOOT_MS - TOSS_SPAWN_MS || freeSlots(bot) !== 0 ||
        !dropsNear(bot, episode.c).some(d => episode.seen.has(d.id) && supported(bot, episode, d)) ||
        craft.dropRank(victim.name) < 0 || victim.name.startsWith('music_disc_') ||
        !bot.inventory.items().some(s => s.slot === victim.slot && s.name === victim.name && s.count === victim.count)) return false
      bot._lootToss = { name: victim.name, from: bot.entity.position.clone(), at: Date.now(),
        existing: new Set(Object.values(bot.entities).map(e => e.id)) }
      return true
    } })
  }).catch(() => {}).finally(() => {
    if (episode) episode.room = 'spent'
    bot._lootRoomInFlight = false
  })
  return true
}

// Bridge entities have a stable identity and item name, but no thrower.
// Match only one new stack near the throw, even across consecutive digs.
function observeDiscard(bot, now) {
  const toss = bot._lootToss
  if (toss) {
    const discarded = now - toss.at <= TOSS_SPAWN_MS && dropsNear(bot, toss.from).find(d => !toss.existing.has(d.id) &&
      d.item === toss.name && d.position.distanceTo(toss.from) <= LOOT_R)
    if (discarded) (bot._lootDiscards ??= new WeakSet()).add(discarded)
    if (discarded || now - toss.at > TOSS_SPAWN_MS) bot._lootToss = null
  }
}

function end(ctx, left, bot) {
  const L = ctx.loot
  releaseDig(bot, ctx)
  ctx.loot = null
  console.log(`loot picked n=${L.picked.size} left=${left} free=${freeSlots(bot)}`)
  return false
}

// A removed ceiling drops material onto the floor below. Sweep a nearby
// cluster on return from storage and periodically between cuts.
const nextSweep = new WeakMap()
// Bridge drop objects persist across snapshots. Back off only missed salvage,
// leaving fresh drops and direct dig or combat pickups eligible.
const retrySweep = new WeakMap()
// Optional salvage must not pull a builder down into a walled shaft.
// Recheck moving drops before walking, without counting deferred items as picked.
function sweepReachable(bot, drop) {
  return Math.floor(drop.position.y) >= Math.floor(bot.entity.position.y) - 1
}

function sweepPrep(bot, ctx, now) {
  const st = ctx.castle
  if (ctx.step !== 'castle' || !st?.fleetProject || st.phase !== 'prep' || st.parked || !st.site ||
      ctx.castleCarry || ctx.castlePickup || ctx.digInFlight || ctx.placeInFlight || ctx.castleBuildFlight ||
      ctx.body?.owner !== 'work' || now < (nextSweep.get(st) || 0) || freeSlots(bot) <= 2 ||
      !require('./behaviours/packroom').ordinaryStorageWork(ctx)) return
  const castle = require('./castle')
  let best = 12, target
  for (const e of Object.values(bot.entities || {})) {
    if (e?.name !== 'item' || e.isValid === false || !e.position || !e.item || bot._lootDiscards?.has(e)) continue
    if (!sweepReachable(bot, e) || now < retrySweep.get(e)) continue
    const d = e.position.distanceTo(bot.entity.position)
    if (d > best || Math.abs(e.position.y - bot.entity.position.y) > 4 ||
        !(castle.isStone(e.item) || e.item === 'dirt' || /_(planks|log|fence)$/.test(e.item)) ||
        !castle.onSite(st, e.position) || !supported(bot, { wait: true }, e)) continue
    best = d
    target = e
  }
  if (!target) return
  nextSweep.set(st, now + 25000)
  noteDig(bot, ctx, target.position.floored())
  ctx.loot.project = st
  console.log(`castle prep pickup item=${target.item} dist=${Math.round(best)} free=${freeSlots(bot)}`)
}

// true = loot owns this tick's body. danger: hostile close / fleeing.
function tick(bot, ctx, danger, defer) {
  const now = Date.now()
  const s = bot._lootSwung
  if (s && now - s.at > SWING_FRESH_MS) bot._lootSwung = null
  else if (s) {
    const e = bot.entities ? bot.entities[s.id] : null
    if (!e || e.isValid === false) {
      bot._lootSwung = null
      releaseDig(bot, ctx)
      ctx.loot = { c: s.pos, at: now, seen: new Set(), picked: new Set() }
    }
  }
  const v2 = process.env.BOT_BODY === 'baritone'
  if (v2) observeDiscard(bot, now)
  // The lift owns the route from approach through removal of its last support.
  if (v2 && ctx.step === 'castle' && require('./behaviours/castle').liftActive(ctx.castle)) return releaseDig(bot, ctx)
  if (v2 && !danger && !ctx.loot && ctx.step === 'castle' && !defer?.()) sweepPrep(bot, ctx, now)
  const L = ctx.loot
  if (!L) return false
  if (L.project && (ctx.step !== 'castle' || ctx.castle !== L.project || L.project.phase !== 'prep' ||
      L.project.parked || !require('./behaviours/packroom').ordinaryStorageWork(ctx) || freeSlots(bot) <= 2)) return end(ctx, 0, bot)
  let drops = dropsNear(bot, L.c)
  if (v2 && bot._lootDiscards) drops = drops.filter(d => !bot._lootDiscards.has(d))
  if (L.project) drops = drops.filter(d => !(now < retrySweep.get(d)))
  const ids = new Set(drops.map((d) => d.id))
  for (const id of L.seen) if (!ids.has(id)) L.picked.add(id)
  for (const id of ids) L.seen.add(id)
  if (L.project) {
    drops = drops.filter(d => sweepReachable(bot, d))
    if (!drops.length) return end(ctx, ids.size, bot)
  }
  if (danger || now - L.at > LOOT_MS) {
    if (L.project && !danger && !L.picked.size) {
      for (const d of drops) if (supported(bot, L, d)) retrySweep.set(d, now + 90000)
    }
    return end(ctx, drops.length, bot)
  }
  // Drops spawn at the death, before the corpse entity is removed: none now means none.
  if (!drops.length) {
    if (!L.seen.size && L.wait && now - L.at < L.wait) return false // a dug block's drop may not have spawned yet
    if (!L.seen.size) { ctx.loot = null; return false }
    return end(ctx, 0, bot)
  }
  if (v2 && L.wait) {
    drops = drops.filter(d => supported(bot, L, d))
    if (!drops.length) return releaseDig(bot, ctx) // work runs while the drop settles
  }
  if (defer?.()) return releaseDig(bot, ctx)
  if (v2 && freeSlots(bot) === 0) {
    const partial = new Set(bot.inventory.items().filter(s => s.count < s.stackSize).map(s => s.name))
    const stacking = drops.filter(d => partial.has(d.item))
    if (stacking.length) drops = stacking
    else if (L.room === 'spent') return end(ctx, drops.length, bot)
    else if (!L.room && (bot._lootToss || !makeRoom(bot, ctx))) return releaseDig(bot, ctx) // previous toss in flight
  }
  const bp = bot.entity.position
  drops.sort((a, b) => a.position.distanceTo(bp) - b.position.distanceTo(bp))
  let d = drops[0].position
  // The closest item to the body can be an older drop inside a standing
  // crop. Approach this harvest from the freshly cleared cell instead.
  const crop = v2 && L.wait && ctx.step === 'foodRecovery' && ctx.foodRecovery?.valid && ctx.foodRecovery.harvest?.replant
  if (crop && crop.x + 0.5 === L.c.x && crop.z + 0.5 === L.c.z && crop.dim === bot.game?.dimension) {
    const fresh = drops.find(e => e.item === crop.seed && Math.abs(e.position.y - crop.y - 1) < 1 &&
      Math.hypot(e.position.x - L.c.x, e.position.z - L.c.z) <= 1)
    if (!fresh && L.cropDrop != null && L.picked.has(L.cropDrop)) return end(ctx, drops.length, bot)
    if (!fresh && now - L.at < L.wait) return releaseDig(bot, ctx)
    if (fresh) {
      L.cropDrop = fresh.id
      const feet = fresh.position.floored().set(crop.x, crop.y + 1, crop.z)
      if (bot.blockAt(feet.offset(0, -1, 0))?.name !== 'farmland' || bot.blockAt(feet)?.name !== 'air' ||
          bot.blockAt(feet.offset(0, 1, 0))?.name !== 'air') return releaseDig(bot, ctx)
      d = feet.offset(0.5, 0, 0.5)
    }
  }
  const x = Math.floor(d.x), z = Math.floor(d.z)
  let y = Math.floor(d.y)
  // Farmland is 15/16 high. A settled crop drop floors into the soil
  // itself, which a digging walker can remove to reach its exact goal.
  if (v2 && L.wait) {
    const cell = d.floored()
    const block = bot.blockAt(cell)
    if (block?.name === 'farmland') {
      if (bot.blockAt(cell.offset(0, 1, 0))?.boundingBox !== 'empty' ||
          bot.blockAt(cell.offset(0, 2, 0))?.boundingBox !== 'empty') return releaseDig(bot, ctx)
      y++
    }
  }
  const key = `loot:${x},${y},${z}`
  // Unreachable optional salvage repeatedly diverted prep until despawn.
  // Match the exact failed goal and drop, leaving fresh material eligible.
  if (L.project && L.targetDrop === drops[0] && L.goal && L.goal === bot.pathfinder.goal && ctx.lastGoalKey === key &&
      ctx.lastPathStatus === 'noPath') {
    retrySweep.set(drops[0], now + 300000)
    return end(ctx, drops.length, bot)
  }
  if (!v2) makeRoom(bot)
  // Same key but still out of pickup range after a "reached" (v2 Baritone stops
  // beside a hole/water cell): walk onto the drop's current cell again.
  if (key !== ctx.lastGoalKey || (bp.distanceTo(d) > 1.2 && now - (L.goalAt || 0) > REISSUE_MS)) {
    L.goalAt = now
    try {
      const goal = new goals.GoalBlock(x, y, z)
      issueGoal(bot, ctx, goal, key, false)
      if (v2 && L.wait) L.goal = goal
      if (L.project) L.targetDrop = drops[0]
    } catch (_) { /* walk best-effort */ }
  }
  return true
}

function active(ctx) { return !!(ctx && ctx.loot) }

// A broken block's drop (food recovery plant digs, h0lo.32): the same bounded walk-onto-drops as a kill.
function noteDig(bot, ctx, pos) {
  if (ctx) releaseDig(bot, ctx)
  // y at the feet: a leaf drop falls to the ground the body stands on
  const y = Math.min(pos.y, bot?.entity?.position?.y ?? pos.y)
  if (ctx) ctx.loot = { c: { x: pos.x + 0.5, y, z: pos.z + 0.5 }, at: Date.now(), wait: 1500, seen: new Set(), picked: new Set() }
}

module.exports = { noteSwing, noteDig, tick, active, makeRoom, freeSlots, LOOT_R, LOOT_MS }
