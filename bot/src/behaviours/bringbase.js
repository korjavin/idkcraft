'use strict'
// Bring order ends and shared amounts, moved verbatim out of bring.js
// (idkcraft-oqul.11): bring.js and bringitem.js both read them, and
// bringitem no longer needs a deferred require back into bring (the
// bring<->bringitem cycle). Leaf: perception/metrics/util only.
// idkcraft-oqul.14: the pickaxe tiers, the block->drop map, the prey hunt
// and the progress rule moved here too — bringitem, deep and forage read
// them without an edge back into bring.js (the last require cycles). Leaf:
// perception/metrics/util/wool/stuck.

const { countItems } = require('../perception')
const harvest = require('./harvest') // qfus: woody/deficit predicates live in the leaf
const metrics = require('../metrics')
const { say, clearGoal } = require('./util')
const woolMod = require('./wool')
const stuck = require('../stuck')
const worker = require('../worker')

const WANT_ORE = 3
const WANT_MAX = 16

function countDrop(bot, drop) {
  try {
    return countItems(bot, (n) => n === drop)
  } catch (_) {
    return 0
  }
}

function bringKind(ctx) {
  return (ctx.bring && ctx.bring.kind) || 'block'
}

// A bring smelt (ipn.20) never outlives its order: the job drops and a
// settled outcome is consumed, so goal.js gearOutcome never translates it
// into gear's status (castlefetch finish() shape). Called from every end:
// refuse/done here, bring.clearSearchLeg for stop/park/new-owner cancels.
// ponytail: a window cycle still in flight settles after this unread.
function releaseSmelt(ctx) {
  // idkcraft-aq17: a bring field-furnace adoption ends with the order —
  // restore the home claim so the station never moves (covers done, every
  // smelt/material refuse, and stop/park cancels, which all funnel here).
  // Runs before the bring-flag gate: the claim must restore even when the
  // job already dropped.
  try {
    const ad = ctx && ctx.fieldFurAdopt
    if (ad && ad.adopted) {
      ad.adopted = false
      if (ctx.home) {
        if (ad.saved === undefined) { try { delete ctx.home.furnace } catch (_) { /* clear best-effort */ } }
        else ctx.home.furnace = ad.saved
      }
    }
    // aq17 r1.2 backstop: a craftanyLocal flag the field fallback set must
    // not outlive the order (stop mid-craft) — later runs plan against the
    // standing home table again.
    if (ad && ad.localSet) {
      ad.localSet = false
      if (ctx) ctx.craftanyLocal = !!(ad.localPrev)
    }
  } catch (_) { /* restore best-effort */ }
  const f = ctx && ctx.furnace
  if (!f || !f.bring) return
  ctx.furnaceJob = null
  f.bring = false
  if (f.settled) f.result = null
}

// Guided dig-in (idkcraft-jlda.4): park the worker when its order ends
// anywhere but the guided paths (dig refusal after a guided arrival,
// done). True when a #stop went out. No metric: done/fallback counted at
// the guided outcome, cancelled at the dusk drop. stop/new-order drops
// (orders.js/index.js) null ctx.bring before any hook could see the job —
// the worker finishes its current leg, idles, and the next delegation's
// resume+goto re-tasks it (bounded, self-healing); death never drops the
// order (it resumes, and the worker boring on is what the job wants).
function stopGuidedWork(ctx) {
  const g = ctx && ctx.bring && ctx.bring.guided
  if (!g || g.stopSent) return false
  g.stopSent = true
  try { void worker.send('msg #stop') } catch (_) { /* bridge best-effort */ }
  return true
}

// qfus R1: a harvest that felled more than it replanted speaks the
// shortfall once, on the terminal line — never silent, never a spin. The
// counters ride the one order object across sub-order morphs (openSubOrder
// reuses o, resumeSub restores the parent rung on it), so the report reads
// the accumulated harvest: a craft sub that felled without saplings is
// confessed by the parent's terminal even though o.block is long cleared.
// felled>0 implies wood — only woody bottoms ever increment it.
function sayHarvestDeficit(bot, o) {
  try {
    if (!o || o.deficitSaid) return
    const line = harvest.harvestDeficitLine(bot, o.felled | 0, o.replanted | 0)
    if (!line) return
    o.deficitSaid = true
    say(bot, line)
  } catch (_) { /* deficit best-effort */ }
}

// h0lo.75: bringitem installs the acquire fallback (no require cycle): an item
// order that would refuse hands its root item to the generic resolver once.
let acquireHook = null
function setAcquireHook(fn) { acquireHook = fn }

function refuse(bot, ctx, line, clearMovement = true) {
  try { if (acquireHook && acquireHook(bot, ctx, line)) return } catch (_) { /* fall through to the line */ }
  // A recipe order that already gathered or held part of its target delivers
  // partial on sub-failure or budget exhaustion instead of keeping the stock.
  const o = ctx && ctx.bring
  if (o && o.recipe && o.recipe.executing && !o.recipe.done) {
    const target = o.recipe.target
    const have = countDrop(bot, target)
    if (have > 0) {
      stopGuidedWork(ctx)
      releaseSmelt(ctx)
      clearGoal(bot, ctx)
      o.recipe.done = true
      o.recipe.executing = false
      o.recipe.active = null
      o.kind = 'item'
      o.name = target
      o.names = [target]
      o.want = o.recipe.want > 0 ? o.recipe.want : 1
      o.subFor = null
      o.subWant = null
      o.subWord = null
      o.search = null
      o.searchLegs = null
      o.block = null
      o.pos = null
      o.items = [{ name: target, count: have }]
      o.have = have
      o.drop = target
      o.phase = 'return'
      o.saidWaiting = false
      say(bot, `only ${have} ${target}, coming`)
      return
    }
  }
  // h0lo.38: a cobble top-up mine that fails hands over the partial chest haul it holds.
  const cf = o && o.cobbleFetched
  if (cf && o.phase !== 'return') {
    o.cobbleFetched = null
    const items = cf.items.map((i) => ({ name: i.name, count: Math.min(i.count || 0, countDrop(bot, i.name)) })).filter((i) => i.count > 0)
    const have = items.reduce((s, i) => s + i.count, 0)
    if (have > 0) {
      stopGuidedWork(ctx)
      clearGoal(bot, ctx)
      Object.assign(o, {
        kind: 'item', name: cf.name, names: cf.names, want: cf.want, items, have, drop: items[0].name,
        giveWant: null, fixedDrop: null, cobbleReturn: null, toolName: null, subFor: null, subWant: null, subWord: null,
        parent: null, search: null, block: null, pos: null, phase: 'return', saidWaiting: false,
      })
      say(bot, `only ${items.map((i) => `${i.count} ${i.name}`).join(', ')}, coming (${Math.max(0, cf.want - have)} short)`)
      return
    }
  }
  // A failed sub-order (did.4) reads as the parent's honest line: the gap
  // that never filled, not the leg that failed it.
  const sub = o && o.subFor && o.subWant && o.subWord
    ? `could not get ${o.subWant} ${o.subWord} for the ${o.subFor} in time`
    : null
  say(bot, sub || line)
  sayHarvestDeficit(bot, o)
  metrics.bring.inc({ outcome: 'refused', kind: bringKind(ctx) })
  stopGuidedWork(ctx)
  ctx.bringEnd = { outcome: 'refused', at: Date.now() }
  if (process.env.BOT_BODY === 'baritone') ctx.bringEnd.reason = String(sub || line || 'refused').slice(0, 120)
  ctx.bring = null
  releaseSmelt(ctx)
  if (clearMovement) clearGoal(bot, ctx)
}

function done(bot, ctx, evidence, clearMovement = true) {
  sayHarvestDeficit(bot, ctx && ctx.bring)
  metrics.bring.inc({ outcome: evidence?.outcome || 'done', kind: bringKind(ctx) })
  stopGuidedWork(ctx)
  ctx.bringEnd = { outcome: 'done', at: Date.now(), ...(evidence || {}) }
  ctx.bring = null
  releaseSmelt(ctx)
  if (clearMovement) clearGoal(bot, ctx)
}

function dropFor(blockName) {
  if (blockName.endsWith('_log')) return blockName
  if (blockName === 'stone') return 'cobblestone' // ipn.20: the smelt rung's furnace stone sub
  if (blockName.endsWith('_leaves')) {
    if (blockName === 'mangrove_leaves') return 'mangrove_propagule'
    if (blockName === 'azalea_leaves') return 'azalea'
    if (blockName === 'flowering_azalea_leaves') return 'flowering_azalea'
    return blockName.slice(0, -'_leaves'.length) + '_sapling'
  }
  const base = blockName.endsWith('_ore') ? blockName.slice(0, -'_ore'.length) : blockName
  const raw = base.match(/(iron|copper|gold)$/)
  if (raw) return `raw_${raw[1]}`
  if (base === 'lapis' || base.endsWith('_lapis')) return 'lapis_lazuli'
  return base // coal, diamond, emerald, redstone, quartz, dirt, ...
}

// Harvest tiers (vanilla): coal/iron/copper/lapis/quartz need stone or
// better; gold/diamond/redstone/emerald need iron or better. Wooden and
// golden are refused for everything. The refusal names the required tier.
const PICKAXE_RANK = { wooden: 0, golden: 0, stone: 1, iron: 2, diamond: 3, netherite: 4 }
function requiredTier(blockName) {
  if (blockName === 'obsidian') return 'diamond' // 6ci5.1: the only non-ore with a tier gate
  const base = blockName.endsWith('_ore') ? blockName.slice(0, -'_ore'.length) : blockName
  if (/(gold|diamond|redstone|emerald)$/.test(base)) return 'iron'
  return 'stone'
}
function bestPickRank(bot) {
  let best = -1
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    for (const i of items) {
      const m = typeof i.name === 'string' && i.name.match(/^(wooden|golden|stone|iron|diamond|netherite)_pickaxe$/)
      if (m) best = Math.max(best, PICKAXE_RANK[m[1]])
    }
  } catch (_) { return -1 }
  return best
}
function hasPickaxe(bot, blockName) {
  // 6ci5.1: obsidian needs a diamond pick (rank 3) — without it the dig
  // drops nothing, so the tier gates refuse instead of walking there.
  const need = blockName === 'obsidian' ? 3
    : blockName && blockName.endsWith('_ore') ? (requiredTier(blockName) === 'iron' ? 2 : 1) : 0
  return bestPickRank(bot) >= need
}
function tierArticle(tier) {
  return tier === 'iron' ? 'an' : 'a'
}

// Honest tier refusal (idkcraft-x15): the legacy line names the required
// tier; when the bot HOLDS a weaker pickaxe it says so — prod refused 'need
// a stone pickaxe' with kit pickaxe=yes and read as a contradiction (the
// held one was wooden). No pickaxe at all keeps the bare line.
function tierRefusal(bot, blockName) {
  const tier = requiredTier(blockName)
  const base = `need ${tierArticle(tier)} ${tier} pickaxe for ${blockName}`
  let held = null
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    let rank = -1
    for (const i of items) {
      const m = typeof i.name === 'string' && i.name.match(/^(wooden|golden|stone|iron|diamond|netherite)_pickaxe$/)
      if (m && PICKAXE_RANK[m[1]] > rank) { rank = PICKAXE_RANK[m[1]]; held = i.name }
    }
  } catch (_) { held = null }
  if (!held) return base
  return `${base} (my ${held} can't break it)`
}

// Food hunt prey (idkcraft-n7k): the order seed (isFoodRequest/findEdible)
// lives in bringitem.js with the other order-creation rungs; here is only
// what the shared prey phases read.
const PREY_NAMES = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit'])
const PREY_DROPS = { cow: 'beef', pig: 'porkchop', sheep: 'mutton', chicken: 'chicken', rabbit: 'rabbit' }

function animalDist(bp, epos) {
  try {
    return typeof bp.distanceTo === 'function'
      ? bp.distanceTo(epos)
      : Math.hypot(bp.x - epos.x, bp.y - epos.y, bp.z - epos.z)
  } catch (_) { return null }
}

const FIND_RADIUS = 48

// Nearest passive animal within 48; when drop is set (second+ kill of one
// order) only animals dropping it, so one order tosses one food kind.
// opts (did.3 wool) narrows the hunt: { prey, skipSheared, color,
// skipIds, skipColors, radius }. radius widens the ring (aoql.1 wool);
// without opts the food shape is byte-identical (forage.js relies on it).
// A color filter is strict — it only ever carries an explicitly ordered
// color, which is a promise (bare families pass none and hunt any sheep).
// skipIds (8gc stall skips) applies to every prey kind, sheep filters
// only to sheep.
function findAnimal(bot, drop, opts) {
  const bp = bot && bot.entity && bot.entity.position
  if (!bp) return null
  const o = opts && typeof opts === 'object' ? opts : null
  const prey = o && o.prey ? new Set(o.prey) : PREY_NAMES
  const radius = o && typeof o.radius === 'number' && o.radius > 0 ? o.radius : FIND_RADIUS
  let best = null
  let bestDist = Infinity
  for (const e of Object.values(bot.entities || {})) {
    if (!e || !e.position || e.isValid === false) continue
    if (!prey.has(e.name)) continue
    if (process.env.BOT_BODY === 'baritone' && e.name === 'sheep' && !o?.skipSheared) continue
    if (drop && PREY_DROPS[e.name] !== drop) continue
    if (o && o.skipIds && typeof o.skipIds.has === 'function' && o.skipIds.has(e.id)) continue
    if (o && e.name === 'sheep') {
      // A cave sheep can be closer than the next surface flock. Don't
      // path down into water for wool, but allow shearing within reach.
      if (process.env.BOT_BODY === 'baritone' && bp.y - e.position.y > 3 &&
          bot.blockAt?.(e.position)?.name === 'water') continue
      const skipColors = o.skipColors && typeof o.skipColors.has === 'function' && o.skipColors.size ? o.skipColors : null
      if (o.skipSheared || o.color || skipColors) {
        const w = woolMod.sheepWool(bot, e)
        if (o.skipSheared && w.sheared) continue
        // Baritone can omit sheep metadata. Check the actual wool colour
        // in pickupFood before accepting it for a colour-specific order.
        if (o.color && w.color !== o.color && (w.color || process.env.BOT_BODY !== 'baritone')) continue
        // Dead colours (did.4 lock release): stranded, never hunted again
        // this sub-order. Unreadable metadata hunts fail-open.
        if (skipColors && w.color && skipColors.has(w.color)) continue
      }
    }
    const d = animalDist(bp, e.position)
    if (typeof d !== 'number' || d > radius) continue
    if (d < bestDist) { bestDist = d; best = e }
  }
  if (!best) return null
  return { name: best.name, id: best.id, position: best.position, distance: Math.round(bestDist) }
}

function entityById(bot, id) {
  for (const e of Object.values(bot.entities || {})) {
    if (e && e.id === id && e.isValid !== false && e.position) return e
  }
  return null
}

const MOVE_TOLERANCE = stuck.MOVE_TOLERANCE

// Progress is horizontal displacement or a new standing level — the same
// rule as gather.js: tower jumps in place are standing still.
function progressed(bp, last, grounded) {
  if (!last) return true
  if (Math.hypot(bp.x - last.x, bp.z - last.z) > MOVE_TOLERANCE) return true
  return !!grounded && Math.floor(bp.y) !== Math.floor(last.y)
}

function hasEmptyBucket(bot) {
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    if (Array.isArray(items)) return items.some((i) => i && i.name === 'bucket' && (typeof i.count !== 'number' || i.count > 0))
  } catch (_) { /* unscannable */ }
  return false
}

// The water-bucket fill opener (idkcraft-k2ze): an item order that fills an
// empty from nearby source water instead of digging. Lives here (not
// bring.js) so bringitem.js can reach it without a require cycle back into
// bring.js (the did.4 load direction).
function toWaterFill(bot, o) {
  o.kind = 'item'
  o.phase = 'fill'
  o.items = []
  o.drop = 'water_bucket'
  o.have = 0
  o.fillTried = {}
  o.fillTarget = null
  o.fillTicks = 0
  o.fillStartedAt = Date.now()
  return o
}

module.exports = {
  WANT_ORE, WANT_MAX, countDrop, bringKind, refuse, done, releaseSmelt, stopGuidedWork,
  dropFor, PICKAXE_RANK, requiredTier, bestPickRank, hasPickaxe, tierArticle, tierRefusal,
  PREY_NAMES, PREY_DROPS, animalDist, findAnimal, entityById, progressed,
  hasEmptyBucket, toWaterFill, setAcquireHook,
}
