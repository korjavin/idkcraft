'use strict'

const { goals } = require('mineflayer-pathfinder')
const stuck = require('../stuck')
const bring = require('./bring')
const toolPrep = require('./toolprep')
const resources = require('../resources')
const danger = require('../danger')
const blueprint = require('../castle')
const exploreMod = require('./explore')
const { startFarSearch, stepFarSearch, keyOf } = require('./scout')
const { NEED_LOGS } = require('../budget')
const { gatherFailedHolds, farStartOk, LATE_DAY_TICKS } = require('../holds')
const { stepDone, stepFailed, failReason, stepGen } = require('../step')
const { countItems } = require('../perception')
const { say, clearGoal, issueGoal, denyReason, logDeny, protectedReason } = require('./util')
const Vec3 = require('vec3')

// gather: chop the nearest trees until NEED_LOGS logs are on hand. One
// function, same shape as lead.js/roam.js; registered in BEHAVIOURS under
// 'gather' so the goal arbiter can pick it. Reports via ctx.stepStatus.
// No mineflayer-collectblock: GoalNear walks the bot next to the log and
// bot.dig does the rest. NOT GoalBreakBlock: in the pinned pathfinder 2.4.5
// its isEnd() calls the inner goal without the node and builds it with the
// bot as the world, so the first executor tick throws and kills the process
// (reproduced); GoalNear range 2 stops inside dig reach with pure math.
// Upper logs: the executor pillars on its own — movements.scafoldingBlocks
// already defaults to the kit dirt/cobblestone, the only kit use allowed.
// Foliage is never a target (matching is *_log only).
// ponytail: if the pathfinder ever starts chewing through its own future
// house, gate the blueprint blocks via movements.blocksCantBreak (bead .4).
const FIND_RADIUS = 48
const FIND_COUNT = 256 // g0z.12: 70 castle beams must not crowd out the nearest real trees
// idkcraft-p9lx: far walk-out dusk guard. A >64-block walk-out started near
// dusk or at night cannot work a load and return before dark: dusk catches
// the bot mid-map and the night is sheltered in the open (rig: a day
// creeper kill 127 blocks out and a night shelter kill 134 out, 8 deaths,
// never 14 logs — each death wipes the partial load, so beds:no-planks
// never clears). Distance is anchor-measured (home): far/memory targets
// past 64 commit only in open daylight, and any walk with body or target
// past 64 fails out at dusk/night (failFinal clears the goal and holds
// gather) so the arbiter's gohome/shelter takes over. Morning retries resume
// from the nearer stance (sync-48 or a nearer memory point).
const FAR_START_BLOCKS = 64 // the bead's number: past it is a walk-out
// Daylight rule (LATE_DAY_TICKS, farStartOk) lives in holds.js: the dusk
// hold release reads the same rule with no import cycle.
// Anchor distance (revmux 01 core-2): a >64-block walk-out is measured from
// the task anchor (home), not from the body — chained <=64 hops from a far
// stand and stand-side chops still leave the bot 130+ out at dusk, which is
// what killed it in the rig. No anchor (and no body) reads near: allow.
function anchorDist(bot, ctx, bp, p) {
  try {
    if (!p || typeof p.x !== 'number' || typeof p.z !== 'number') return 0
    let ref = bp
    try {
      // Revmux 02 core-2: a world-spawn anchor is no shelter — a homeless
      // bot measures from the body (round-1 semantics), not from spawn.
      const a = exploreMod.anchorOf(bot, ctx)
      if (a && typeof a.x === 'number' && typeof a.z === 'number' &&
        (a.label === 'home' || a.label === 'castle')) ref = a
    } catch (_) { /* body fallback */ }
    if (!ref || typeof ref.x !== 'number' || typeof ref.z !== 'number') return 0
    return Math.hypot(p.x - ref.x, p.z - ref.z)
  } catch (_) { return 0 }
}
// A >64-block (horizontal, anchor-measured) walk-out that would run in the
// dark.
function farLate(bot, ctx, bp, target) {
  try {
    if (!target || typeof target.x !== 'number' || typeof target.z !== 'number') return false
    return anchorDist(bot, ctx, bp, target) > FAR_START_BLOCKS && !farStartOk(bot)
  } catch (_) { return false }
}
const STALL_TICKS = 10 // no-displacement walk ticks before a tree is skipped
const REISSUE_TICKS = 2 // idle-executor no-displacement ticks before the walk
// goal is refreshed (idkcraft-6x7.14): the executor stands with ZERO
// controls when its walk simulation fails the near path (a drop it cannot
// straight-line at a tree ledge/canopy) and its only recourse is the 3.5 s
// futility timer — reset=stuck, rig-counted — followed by a replan that
// walks free. A refresh from the live stance/world within the timer's
// window delivers that replan uncounted. 1 would false-fire on plan
// latency (the first step lands after the issue tick); 3 risks losing the
// race to the 3.5 s timer. One credit per stall episode (progress
// re-arms): a fall or dig restales the plan suffix mid-walk, so the same
// tree can wedge twice. A true wedge still grinds into the legacy budget
// below (fewer counted resets, same skip); a hobble gets replans that may
// fix it.
const UNREACHABLE_FAILS = 6 // enough retries to try another stand after three blocked trees
const CASTLE_FETCH_WALK_FAILS = 3 // keep the castle material leg's existing bound
const CROWN_SKIP_RADIUS = 3 // horizontal blocks, strict: one strike per tree,
// not per column — acacia crowns branch into neighbouring x,z-columns, while
// trunks a full 3 blocks apart still count as different trees
const PROGRESS_INTERVAL_MS = 10_000 // same cadence as lead.js progress lines
const PICKUP_MS = 5000
// idkcraft-m7ke: a log this far above the feet needs a climb; with no
// scaffold a terminal planner verdict (noPath/timeout) on it is a cliff,
// not a long walk — strike the tree at once instead of stalling into a
// recover episode (sidestep/wait cannot raise the body).
// ponytail: a +3 tree up a long walkable slope that times out is dropped
// too; it only costs that tree (scaffold=0 only), the next one is tried.
const CLIFF_DY = 3
// idkcraft-gc3j: replant + far-wood memory. A felled tree near home gets a
// sapling on the stump cell (pack stock, fed by leaf drops); far-search log
// hits are noted into resource memory (persisted to the memory file like
// finds) so gather routes there when the near search is empty. The
// protected-log rule is untouched — denyReason still refuses non-tree logs
// before any dig, replant only ever places.
// idkcraft-qfus: every felled tree counts wherever it falls (no home,
// no radius — the step counts all its stumps), the recorded base plants
// through reforest's vetted-spot rule once the trunk above it is clear
// (one attempt, day-only, bounded by the step), and the step speaks the
// shortfall once on its terminal line.
const FAR_NOTE_MAX = 16 // one stand, not the forest: memory stays mixed-use

function scaffoldCount(bot) {
  return countItems(bot, (n) => n === 'dirt' || n === 'cobblestone')
}


function dist(a, b) {
  if (a && typeof a.distanceTo === 'function') return a.distanceTo(b)
  if (b && typeof b.distanceTo === 'function') return b.distanceTo(a)
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function logNames(bot) {
  const byName = (bot.registry && bot.registry.blocksByName) || {}
  return Object.keys(byName).filter((n) => n.endsWith('_log'))
}

function logIds(bot) {
  const byName = (bot.registry && bot.registry.blocksByName) || {}
  const ids = []
  for (const name of Object.keys(byName)) {
    if (!name.endsWith('_log')) continue
    const entry = byName[name]
    if (entry && typeof entry.id === 'number' && !ids.includes(entry.id)) ids.push(entry.id)
  }
  return ids
}



// Walk/dig reads need a real Vec3: real mineflayer blockAt throws on a
// plain object (WorldSync.getBlock calls pos.floored()), which reads as
// an unloaded chunk and stalls a memory hike into 'failed:unreachable'
// at the trees (idkcraft-t9u, the same flaw as bring's t9k). Every
// gather target routes through here, so normalize once; live hits pass
// through untouched.
function asVec3(p) {
  if (!p || typeof p.floored === 'function') return p
  return new Vec3(p.x, p.y, p.z)
}

function isWoodyName(name) {
  return typeof name === 'string' &&
    ((name.endsWith('_log') && !name.startsWith('stripped_')) || name.endsWith('_stem') || name.endsWith('_hyphae'))
}

function cellNameAt(bot, x, y, z) {
  try {
    const b = bot.blockAt && bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))
    return b && b.name
  } catch (_) { return null }
}

// Harvest accounting (gc3j, qfus R1): the dig landing records every felled
// tree bottom wherever it falls — the count never depends on planting
// eligibility — and replants at once beside the stump (one flight through
// the shared vetted rule, awaited, so pickup and the terminal summary
// never race it). Never under standing wood, never into the body's cell.
// Never writes stepStatus, never throws, never retries.
async function harvestLanding(bot, ctx, g, block, banned, digKey) {
  if (!block || !g) return
  try {
    const dp = block.position
    if (!dp || typeof dp.x !== 'number') return
    const x = Math.floor(dp.x), y = Math.floor(dp.y), z = Math.floor(dp.z)
    if (!isWoodyName(block.name)) return
    if (cellNameAt(bot, x, y, z) !== 'air') return // interrupted dig: nothing felled
    const { isSaplingName } = require('./harvest')
    // Bottom landing: solid non-woody ground under the dug log (soil,
    // never air, never a sapling just planted) — a tree base, not an
    // upper log. Counts wherever it falls: planting eligibility gates the
    // plant, never the count.
    const below = cellNameAt(bot, x, y - 1, z)
    if (!below || below === 'air' || isWoodyName(below) || isSaplingName(below)) return
    g.felled = (g.felled | 0) + 1
    const stump = { x, y, z }
    if (typeof banned === 'function' && banned(stump)) return
    g.plantInFlight = true
    try {
      const { firstSapling } = require('./harvest')
      const { replantStump } = require('./reforest')
      if (await replantStump(bot, ctx, stump, digKey)) {
        g.replanted = (g.replanted | 0) + 1
      } else {
        // Honest console breadcrumb for the prod log review: which stump
        // stayed bare, and whether the pack is out of plantable saplings.
        try {
          const why = firstSapling(bot) ? 'refused' : 'out of saplings'
          console.log(`gather: stump at ${stump.x} ${stump.y} ${stump.z} not replanted (${why})`)
        } catch (_) { /* log best-effort */ }
      }
    } catch (_) { /* one attempt: the stump stays bare */ }
    g.plantInFlight = false
  } catch (_) { /* replant best-effort */ }
}

// qfus: the harvest speaks its replant shortfall once, on the terminal
// line — never silent, never a spin. Null-safe: a leg that felled nothing
// (chest logs, pre-held pack) stays single-line.
function sayDeficit(bot, g) {
  try {
    const { harvestDeficitLine } = require('./harvest')
    const line = harvestDeficitLine(bot, (g && g.felled) | 0, (g && g.replanted) | 0)
    if (line) say(bot, line)
  } catch (_) { /* deficit best-effort */ }
}

// Far-search hits into resource memory (gc3j): the staged search read
// these trunks but only one becomes the walk target — the rest would be
// re-scanned (or forgotten over a restart) otherwise. Nearest
// FAR_NOTE_MAX live logs only, never skipped/protected/banned cells, so a
// deforested home range accumulates the stands its searches have seen and
// the memory leg routes there when the near search is empty. Returns the
// noted count. Pure enough to unit-test through module.exports.
function noteFarWood(bot, ctx, bp, search, exclude) {
  try {
    const hits = search && search.hits instanceof Map ? [...search.hits.values()] : []
    if (hits.length === 0) return 0
    const spots = []
    for (const q of hits) {
      if (!q || typeof q.x !== 'number' || typeof q.y !== 'number' || typeof q.z !== 'number') continue
      if (exclude && exclude(q)) continue
      const name = cellNameAt(bot, q.x, q.y, q.z)
      if (typeof name !== 'string' || !name.endsWith('_log')) continue
      spots.push({ x: Math.floor(q.x), y: Math.floor(q.y), z: Math.floor(q.z), name })
    }
    if (spots.length === 0) return 0
    spots.sort((a, b) => dist(a, bp) - dist(b, bp))
    return resources.noteSpots(ctx, spots.slice(0, FAR_NOTE_MAX), Date.now())
  } catch (_) { return 0 }
}

// Commit a walk target: shared init for the sync-48 hit, a resource-memory
// point and a far-search hit. far marks a fallback origin: if it reads back
// as gone, the point joins skip so the next fallback takes another, not it.
function commitTarget(g, bp, p, name, far) {
  g.pos = asVec3(p)
  g.name = name || 'log'
  g.far = !!far
  g.lastFound = [p]
  g.phase = 'walk'
  g.stalls = 0
  g.restalls = 0 // 6x7.14: the re-issue counter, per tree like the budget
  g.reissued = false
  g.issuedKey = null // fresh search, fresh budget (see walk re-issue below)
  g.lastPos = { x: bp.x, y: bp.y, z: bp.z }
}


// The executor making progress (a dig or place in flight) is never a
// stall, even with no displacement: the re-issue below must not interrupt
// real work. Defensive: older mocks and the e2e fake carry no isMining.
// (6x7.14: the legacy STALL_TICKS budget intentionally still counts these —
// only the re-issue trigger is gated, so the yvi/68p pins hold.)
function execBusy(bot) {
  try {
    const pf = bot && bot.pathfinder
    if (!pf) return false
    return (typeof pf.isMining === 'function' && pf.isMining()) ||
      (typeof pf.isBuilding === 'function' && pf.isBuilding())
  } catch (_) { return false }
}

function bodyPos(bot) {
  try {
    const p = bot && bot.entity && bot.entity.position
    if (p && typeof p.x === 'number' && typeof p.z === 'number') return { x: p.x, y: p.y, z: p.z }
  } catch (_) { /* unknown body: no point */ }
  return null
}

// Own-work bound (idkcraft-vmzq.19): while a build task is active (castle
// ordered, or a house sited but unbuilt) a remembered tree past the task
// radius is not walked to — prod hiked 500 blocks to home-ground memory.
// Live and far search stay bot-centered (a march kits up where it stands);
// only memory crosses the map. This step is always own work (there is no
// owner gather order), so no owner exemption applies.
// (.22) a gather-far unlock lifts the radius for the window only (clamped
// to the outer disk around the stable anchor).
// (atl.24) idle alone (nobody online, no owner bring) takes the same
// bound, as explore's spiral does (vmzq.59); farReject applies it to the
// far search too: prod walked the 96/160 shells 190 blocks into caves.
function taskFar(ctx, it, bot) {
  try {
    if (!exploreMod.taskActive(ctx) && !exploreMod.aloneIdle(bot, ctx)) return false
    const a = exploreMod.anchorOf(bot, ctx)
    if (!a || typeof a.x !== 'number' || !it || typeof it.x !== 'number') return false
    let radius = exploreMod.TASK_SEARCH_RADIUS || 64
    // Stranded-wood walk-out (vmzq.65): the same lift as explore's cap —
    // while the staged far search reads empty the task leash is the outer
    // disk, no unlock window needed. The alone leash (vmzq.59) stays.
    try {
      const { OUTER_DISK } = require('../goal-unlock')
      if (OUTER_DISK > radius && exploreMod.woodStranded(ctx) && exploreMod.taskActive(ctx) && !exploreMod.aloneIdle(bot, ctx)) radius = OUTER_DISK
    } catch (_) { /* default radius */ }
    try {
      const { goalUnlock } = require('../goal-unlock')
      const r = goalUnlock(ctx, 'radius')
      if (typeof r === 'number' && r > radius) radius = r
    } catch (_) { /* default radius */ }
    return Math.hypot(it.x - a.x, it.z - a.z) > radius
  } catch (_) {
    return false
  }
}

// Far/memory candidate gate (atl.24): a hit under the surface floor (only
// with a home: no home, no floor), past the task/alone leash, or a log
// the dig guard refuses is never walked to. A protected hit joins the
// sticky gskip like the sync-48 path, so it is checked once and the far
// search moves on to the next ring hit. Unloaded (blockAt null) passes.
// h0lo.18: under a tier-3 window (stock-ahead) every target, tree or chest,
// stays within the scout cap of the castle site — the trip never leaves it.
function scoutFar(ctx, p) {
  try {
    const cap = require('../goal-unlock').goalUnlock(ctx, 'scout')
    // From the site centre, the point goal displacedFromCastle measures (h0lo.21).
    const st = ctx && ctx.castle
    if (!(cap && st && st.site && p)) return false
    const { w, d } = require('../castle').siteDimensions(st.rot | 0, st.blueprintVersion)
    return Math.hypot(p.x - st.site.x - w / 2, p.z - st.site.z - d / 2) > cap
  } catch (_) { return false }
}

function farReject(bot, ctx, g, bp, q) {
  if (g.gskip && g.gskip.has(keyOf(q))) return true
  if (ctx.home && q.y < resources.surfaceFloor(ctx, bp)) return true
  if (taskFar(ctx, q, bot)) return true
  let b = null
  try { b = bot.blockAt(asVec3(q)) } catch (_) { b = null }
  // Logs only: a stale memory cell (air) keeps its walk-and-skip path.
  if (b && typeof b.name === 'string' && b.name.endsWith('_log') && protectedReason(bot, b, ctx) === 'protected') {
    logDeny(b, 'protected')
    if (!g.gskip) g.gskip = new Set()
    g.gskip.add(keyOf(q))
    return true
  }
  return false
}

function failFinal(bot, ctx, g, logs, final, search = null) {
  g.final = final
  g.atLogs = logs
  // Stranded-wood record (vmzq.65): no-trees means the staged far search
  // came back with nothing walkable — the task leash lifts until the log
  // count moves. Any other final is not an empty search.
  g.farEmpty = (final === 'failed:no-trees')
  g.farEmptyAt = logs
  // The radius the give-up line names, for the watchdog narration to echo.
  if (final === 'failed:no-trees') g.farRadius = searchRadius(search)
  g.failPos = bodyPos(bot)
  stepFailed(ctx, failReason(g.final)) // same string, via step.js (house convention)
  say(bot, finalLine(g, final, search, logs, haulNeed(bot, ctx)))
  sayDeficit(bot, g) // qfus: the felled-but-bare count rides the terminal line
  clearGoal(bot, ctx)
  // Give the remaining nearby, remembered and far trees their turn before
  // asking recovery to get the body out of a wedge.
  if (final === 'failed:unreachable' && g.blockedWalk) {
    stuck.request(bot, ctx, 'gather', g.blockedWalk.pos, g.blockedWalk.key)
  }
}

// Radius actually searched by a completed far cursor: ring 70 covers
// 48..96, rings 110/150 cover 96..160; no rings, no far search ran.
function searchRadius(search) {
  try {
    const queue = search && Array.isArray(search.queue) ? search.queue : []
    const max = queue.reduce((m, c) => Math.max(m, (c && c.ring) || 0), 0)
    if (max > 70) return 160
    if (max === 70) return 96
  } catch (_) { /* sync radius */ }
  return 48
}

// Give-up wording (vmzq.66): the radius actually searched — the far
// shells reached, or the sync 48 when no far search ran — plus the near
// logs seen but unusable (banned, protected, skipped).
function finalLine(g, final, search, logs, need) {
  if (final === 'failed:pack-full') return 'pack full, banking first'
  // Revmux 02 core-3: the time guard fails out as dusk, not no-trees —
  // castlefetch marks NO_WOOD on an exact no-trees and the owner would be
  // told there is no wood. Holds, menus and narration read any failed:
  // reason generically, so the distinct reason changes nothing but the
  // wording and the NO_WOOD mark.
  if (final === 'failed:dusk') return 'too late to walk out for wood'
  if (final !== 'failed:no-trees') return `wood: ${logs}/${need} logs, ${g.streak} blocked trees`
  const radius = searchRadius(search)
  if (radius === 48) return 'no trees within 48 blocks'
  const n = g && g.nearMiss ? g.nearMiss.size : 0
  const excl = n > 0 ? ` (${n} near one${n === 1 ? '' : 's'} unusable)` : ''
  return `no trees within ${radius} of here${excl}`
}

// Check shared supplies nearest first. An empty or unreachable chest
// goes dry while the rest of the stores remain available.
// Woodstarve: a built home's chop cap counts the remembered home-chest wood.
// A stale read is re-opened READ-ONLY (withChest snapshots it, nothing is
// drawn) once per attempt; when the refreshed stock reaches the cap the step
// ends before any chop. True while the read is walking/in flight.
function homeReadTick(bot, ctx, g) {
  if (process.env.BOT_BODY === 'baritone' && !stockWood(ctx, g)) return false
  if (g.homeRead || scoutFar(ctx, ctx.home && ctx.home.chest)) return false
  const stock = require('../cheststock')
  try {
    if (!(ctx.home && ctx.home.built && ctx.home.chest) || require('./packroom').castleWoodOpen(ctx) || (!g.homeReadAt && !stock.homeChestStale(ctx))) return false
  } catch (_) { return false }
  if (!g.homeReadAt) g.homeReadAt = Date.now()
  let busy = false
  try {
    busy = require('./beds').chestTick(bot, ctx, g, 'gather-home-read', async () => {
      await require('./packroom').withChest(bot, ctx, async () => null, ctx.home.chest)
    }, ctx.home.chest)
  } catch (_) { busy = false }
  if (busy && stock.homeChestStale(ctx) && Date.now() - g.homeReadAt < 60000) return true
  g.homeRead = true // one read per attempt (walked/read, unreachable, or a minute)
  if (!stock.homeChestStale(ctx) && carriedWood(bot) + stock.homeChestWood(ctx) >= NEED_LOGS * 4) {
    clearGoal(bot, ctx)
    stepDone(ctx)
    return true
  }
  return false
}

function carriedWood(bot) {
  return countItems(bot, (n) => n.endsWith('_planks')) + 4 * countItems(bot, (n) => n.endsWith('_log') || n.endsWith('_stem'))
}

const CHEST_DRY_MS = 10 * 60 * 1000
const isWood = (n) => n.endsWith('_log') || n.endsWith('_stem') || n.endsWith('_planks')

// Only routine built-home stock uses plank equivalents. House craft needs
// a full log batch, and castle frames and explicit orders may need raw logs.
function stockWood(ctx, g) {
  const pack = require('./packroom')
  return ctx.step === 'gather' && ctx.home?.built && !g.stockLeg &&
    pack.ordinaryStorageWork(ctx) && !pack.castleWoodOpen(ctx) && !ctx.castleWord?.kind
}

async function drawWood(bot, ctx, g, at) {
  const pack = require('./packroom')
  const stock = stockWood(ctx, g)
  const target = haulNeed(bot, ctx) * (stock ? 4 : 1)
  const held = () => stock ? carriedWood(bot) : countItems(bot, n => n.endsWith('_log'))
  const start = held()
  const result = await pack.withChest(bot, ctx, async window => {
    // bridge/windows.js applies each click to bot.inventory and requires
    // an empty slot even when a partial stack could take the item.
    for (const stack of window.containerItems()) {
      const before = held()
      if (before >= target || pack.capacitySlots(bot) === 0) break
      if (!(stock ? isWood(stack.name) : stack.name.endsWith('_log'))) continue
      const units = stock && !stack.name.endsWith('_planks') ? 4 : 1
      await window.withdraw(stack.type, stack.metadata, Math.min(stack.count, Math.ceil((target - before) / units)))
      if (held() <= before) break
    }
  }, at)
  console.log(`gather: chest gain=${held() - start} unit=${stock ? 'planks' : 'logs'}`)
  return result.status !== 'unknown' && held() < target && pack.capacitySlots(bot) !== 0
}

function chestLogsTick(bot, ctx, g, logs, bp) {
  let pick = g.chestLogs
  if (!pick) {
    if (g.chestTried) return false
    const dry = ctx.chestLogsDry || {}
    const now = Date.now()
    const wants = stockWood(ctx, g) ? isWood : name => name.endsWith('_log')
    pick = require('../supply-chests').nearest(bot, ctx, wants, exploreMod.TASK_SEARCH_RADIUS,
      (c, k) => scoutFar(ctx, c) || g.triedWoodChests?.has(k) || now - dry[k] < CHEST_DRY_MS, bp)
    // Refresh the home wood budget before chopping or using the home
    // chest, without walking past a nearer store just for a snapshot.
    if ((!pick || pick.c === ctx.home?.chest) && homeReadTick(bot, ctx, g)) return true
    if (!pick) return false
    g.chestLogs = pick
    if (ctx.lastGoalKey === `gather-chest:${pick.k}`) ctx.lastGoalKey = null // a stale key never issues the walk
  }
  const markDry = () => {
    (ctx.chestLogsDry || (ctx.chestLogsDry = {}))[pick.k] = Date.now()
    g.chestLogs = null
    g.triedWoodChests ??= new Set()
    g.triedWoodChests.add(pick.k)
  }
  let busy = false
  try {
    busy = require('./beds').chestTick(bot, ctx, g, `gather-chest:${pick.k}`, async () => {
      if (process.env.BOT_BODY === 'baritone') {
        const dry = await drawWood(bot, ctx, g, pick.c)
        g.chestLogs = null
        if (dry) markDry()
        else g.chestTried = true
        return
      }
      const want = NEED_LOGS - logs
      let got = 0
      try {
        const r = await require('./stockpile').withdrawAnyFromChest(bot, ctx, [...logNames(bot), ...Object.keys((bot.registry && bot.registry.itemsByName) || {}).filter((n) => n.endsWith('_planks'))], want, pick.c)
        got = (r && r.got) || 0
      } catch (_) { got = 0 }
      if (got < want) markDry()
      else g.chestLogs = null
      try { console.log(`gather: ${got} logs from the chest at ${pick.k}`) } catch (_) { /* log best-effort */ }
    }, pick.c)
  } catch (_) { busy = false }
  if (!busy) markDry() // try the next chest before chopping
  return true
}

// Castle wood expedition (prod 2026-11-15 bot3): a gather past 64 for a
// castle wood word chops a full haul before the long walk home.
const FAR_HAUL_LOGS = 64
const CASTLE_WOOD_KINDS = ['planks', 'door', 'fence', 'chest', 'frame'] // goal-options WOOD_FETCH_KINDS
function haulNeed(bot, ctx) {
  try {
    const cw = ctx && ctx.castleWord
    const bp = bot.entity && bot.entity.position
    if (cw && CASTLE_WOOD_KINDS.indexOf(cw.kind) !== -1 && bp && anchorDist(bot, ctx, bp, bp) > FAR_START_BLOCKS) return FAR_HAUL_LOGS
  } catch (_) { /* default need */ }
  return NEED_LOGS
}

function releaseTarget(bot, ctx, g) {
  if (g.pickup?.goal && bot.pathfinder?.goal === g.pickup.goal) clearGoal(bot, ctx)
  g.pickup = null
  g.pos = null
  g.block = null
  g.phase = 'walk'
}

function gatherPickup(bot, ctx, g, bp) {
  const p = g.pickup
  if (!p || p.gen !== stepGen(ctx) || ctx.paused || countItems(bot, n => n === p.name) > p.before ||
      Date.now() >= p.until || (p.goal && bot.pathfinder?.goal === p.goal && ['noPath', 'timeout'].includes(ctx.lastPathStatus))) {
    releaseTarget(bot, ctx, g)
    return
  }
  const T = require('../temporary-egress').terrain
  const matching = Object.values(bot.entities || {}).filter(e => e?.isValid !== false && e?.position &&
    e.getDroppedItem?.()?.name?.replace(/^minecraft:/, '') === p.name &&
    Math.hypot(e.position.x - p.pos.x - 0.5, e.position.z - p.pos.z - 0.5) <= 2 &&
    e.position.y >= p.pos.y - 7 && e.position.y <= p.pos.y + 1)
  // Falling items are not a path target. Only a seen resting item or the
  // former ground-level log cell can supply a supported pickup destination.
  const drop = matching.find(e => e.onGround === true)
  const at = drop ? T.feet({ entity: drop }) : matching.length ? null : p.pos
  const distance = (pos, to) => Math.hypot(pos.x + 0.5 - to.x, pos.z + 0.5 - to.z)
  const safe = pos => pos && bot.entity?.onGround !== false && Math.abs(pos.y - Math.floor(bp.y)) <= 1 &&
    distance(pos, bp) <= 4 && T.stance(bot, pos)
  let target = safe(at) ? at : null
  // A replanted stump can hold a resting item. Approach it from a clear
  // cardinal neighbor within pickup range of that observed item.
  if (!target && drop && at) {
    const approaches = [[-1, 0], [1, 0], [0, -1], [0, 1]]
      .map(([dx, dz]) => T.shift(at, dx, 0, dz))
      .filter(pos => distance(pos, drop.position) <= 1 && safe(pos))
    target = approaches.sort((a, b) => distance(a, bp) - distance(b, bp))[0]
  }
  if (!target || T.same(T.feet(bot), target)) {
    if (p.goal && bot.pathfinder?.goal === p.goal) clearGoal(bot, ctx)
    return
  }
  const key = `gather-pickup:${target.x},${target.y},${target.z}`
  if (ctx.lastGoalKey === key && bot.pathfinder?.goal === p.goal) return
  const goal = new goals.GoalBlock(target.x, target.y, target.z)
  p.goal = goal
  try {
    require('../body').claimBody(bot, ctx, ctx.body?.owner || 'work', { noEditWalk: true })
    issueGoal(bot, ctx, goal, key, false)
    ctx.lastPathStatus = 'none'
  } catch (_) { releaseTarget(bot, ctx, g) }
}

function gather(bot, ctx, target, state) {
  const logs = countItems(bot, (n) => n.endsWith('_log'))
  if (!ctx.gather) ctx.gather = { pos: null, name: 'log', phase: 'walk', skip: new Set(), gskip: new Set(), streak: 0, final: null, atLogs: -1, lastProgressAt: Date.now(), felled: 0, replanted: 0 }
  const g = ctx.gather
  if (ctx.stepPick?.why === 'castle-grounds' && ctx.stepPick.grounds) {
    const grounds = ctx.stepPick.grounds
    ctx.stepPick.grounds = null
    require('./castle-grounds').start(bot, ctx, grounds, require('./deforest'))
    return
  }
  if (ctx.stepPick?.why === 'whole-tree' && ctx.stepPick.tree) {
    const tree = ctx.stepPick.tree
    ctx.stepPick.tree = null
    if (require('./deforest').startTree(bot, ctx, tree)) ctx.deforest.treeStep = stepGen(ctx)
    else stepFailed(ctx, 'tree-busy')
    return
  }
  // h0lo.18 stock-ahead: an expired window ends the leg (the menu re-picks),
  // and a target cached from an earlier uncapped attempt is dropped.
  if (require('../goal-unlock').goalUnlock(ctx, 'stock')) g.stockLeg = true
  else if (g.stockLeg) {
    g.stockLeg = false
    releaseTarget(bot, ctx, g)
    clearGoal(bot, ctx)
    stepDone(ctx)
    return
  }
  if (g.stockLeg && ((g.pos && scoutFar(ctx, g.pos)) || (g.chestLogs && scoutFar(ctx, g.chestLogs.c)))) {
    releaseTarget(bot, ctx, g)
    g.chestLogs = null
    clearGoal(bot, ctx)
  }
  if (toolPrep.hold(bot, ctx, g)) return
  if (ctx.stepPick?.why === 'inventory-banked' && failReason(g.final) === 'pack-full') {
    g.final = null
    g.triedWoodChests = null
    g.chestTried = false
  }
  // (vmzq.66) the stranded record holds only at the log count that
  // produced it — wood landing (a retry's chop, a walk-out gain) clears
  // it even with no final on the books (the gyw release keeps none).
  const strandedAt = typeof g.farEmptyAt === 'number' ? g.farEmptyAt : g.atLogs
  if (g.farEmpty && logs !== strandedAt) g.farEmpty = false
  // A finished attempt stays finished until the world changes (log count):
  // decide() re-picks the step with status 'running', so re-assert here
  // instead of rescanning and re-chatting every tick.
  if (g.final) {
    let keepSkip = false
    if (g.atLogs === logs && typeof g.final === 'string' && g.final.startsWith('failed:') && !gatherFailedHolds(g, logs, bot)) {
      // Relocated past the failure point (idkcraft-gyw): the menu hold
      // already releases there, and new ground may hold nearer trees or
      // other wood — retry fresh instead of replaying the far failure
      // until a log count that only gather can change. (The release latch
      // re-arms on relocation inside stuck.js; per-tree keys scope it.)
      // atLogs=-1 rides the world-changed reset below (final, streak);
      // the searchfar phase resets so the fresh sync-48 scan runs before
      // any new far search. Struck skips SURVIVE the release (revmux
      // core-2): the retry scans for untried trees, never re-walks the
      // same unreachable crown — drops-landed still clears once anything
      // is chopped.
      g.atLogs = -1
      g.failPos = null
      g.phase = 'walk'
      g.search = null
      keepSkip = true
    }
    if (g.atLogs === logs) {
      // oqul.4 twin: terminal status re-asserts through step.js.
      if (g.final === 'done') stepDone(ctx)
      else stepFailed(ctx, failReason(g.final))
      clearGoal(bot, ctx) // no-op once null (acceptance: no setGoal past final)
      return
    }
    g.final = null
    // qfus: a fresh attempt recounts its own harvest — the felled/replanted
    // counters ride the attempt, never the step, so a regrown stand
    // recounts on the next step.
    g.felled = 0
    g.replanted = 0
    g.triedWoodChests = null
    g.chestTried = false // a fresh attempt may draw the chest again (ht8l)
    // A fresh attempt re-counts its own near misses (stale ground's
    // misses never ride a relocation retry's give-up line).
    if (g.nearMiss) g.nearMiss.clear()
    if (!keepSkip) g.skip.clear()
    // The stranded record clears with the world change (vmzq.65) — but
    // survives the gyw relocation release (keepSkip): the retry at new
    // ground still needs the lifted leash until wood actually lands.
    if (!keepSkip) g.farEmpty = false
    g.streak = 0
    g.blockedWalk = null
  }
  // qfus R1: a planting flight in the air holds the step — no new dig on
  // the stale block, no pickup past it, no terminal summary before its
  // counts settle. Flights always settle (promise-bound, never retried).
  if (g.plantInFlight) return
  if (g.chestLogs && ctx.bedsWithdrawInFlight && process.env.BOT_BODY === 'baritone') return
  const need = haulNeed(bot, ctx)
  if (stockWood(ctx, g) && logs < need && carriedWood(bot) >= need * 4) {
    // Planks can be spent without a log-count change. Reset the attempt
    // on the next gather instead of latching done against unchanged logs.
    g.final = 'done'
    g.atLogs = -1
    releaseTarget(bot, ctx, g)
    clearGoal(bot, ctx)
    stepDone(ctx)
    return
  }
  if (logs >= need) {
    if (g.phase === 'pickup') releaseTarget(bot, ctx, g)
    g.final = 'done'
    g.atLogs = logs
    stepDone(ctx)
    say(bot, `got ${need} logs`)
    sayDeficit(bot, g) // qfus: one honest line when stumps outnumber plantings
    clearGoal(bot, ctx)
    return
  }
  const bp = bot.entity && bot.entity.position
  if (!bp) return
  const castleFetch = ctx.step === 'castlefetch'
  if (g.phase === 'pickup') { gatherPickup(bot, ctx, g, bp); return }
  const pack = require('./packroom')
  if (!g.pos) {
    if (pack.workCapacityBlocked(bot, ctx, name => name.endsWith('_log'))) {
      failFinal(bot, ctx, g, logs, 'failed:pack-full')
      return
    }
    // A partial log stack can accept a tree drop even when the bridge
    // cannot withdraw. Leave the exact species check to the dig below.
    if (process.env.BOT_BODY !== 'baritone' || pack.capacitySlots(bot) !== 0) {
      if (chestLogsTick(bot, ctx, g, logs, bp)) return
    }
  }
  // mnx pit memory: no target within a gave-up spot's radius.
  // g0z.12: laid castle beams (v2 frame cells) are logs the castle owns —
  // never a tree target (dig-time protection would refuse them only after
  // the walk, and a castle frame fetch starts right next to them).
  const castleBeam = (p) => {
    if (!ctx.castle) return false
    try {
      const b = bot.blockAt(new Vec3(p.x, p.y, p.z))
      return blueprint.protects(ctx.castle, p, b && b.name)
    } catch (_) { return false }
  }
  const banned = (p) => scoutFar(ctx, p) || danger.near(ctx, p) || danger.deathZone(ctx, p) || castleBeam(p) || require('../unreachable').near(ctx, p)
  if (!g.pos) {
    // A running staged search resolves before any new sync scan: the 48
    // below stays empty while the 96/160 shells stream in across ticks.
    if (g.phase === 'searchfar') {
      // Skipped trunks and the sync-48 shell must neither stop the search
      // nor win it: the point of going far is trees the sync scan rejected.
      const exclude = (q) => g.skip.has(keyOf(q)) || dist(q, bp) <= FIND_RADIUS || banned(q) || farReject(bot, ctx, g, bp, q)
      const r = stepFarSearch(bot, g.search, { exclude })
      if (!r.done) return
      const search = g.search
      g.search = null
      // gc3j: the shells saw more trunks than the one walk target — note
      // them into resource memory (persisted like finds) before picking.
      noteFarWood(bot, ctx, bp, search, exclude)
      const hit = r.result && r.result !== 'unknown' ? r.result : null
      if (hit && hit.position && !exclude(hit.position) && !farLate(bot, ctx, bp, hit.position)) {
        commitTarget(g, bp, hit.position, hit.name, true)
        say(bot, `going for ${g.name}, ${Math.round(dist(g.pos, bp))} blocks away`)
      } else if (hit && hit.position && !exclude(hit.position)) {
        // p9lx: far stand refused for time — same handoff as an empty
        // search (the hold parks gather near home till dawn) under its own
        // reason, so no stranded record and no castlefetch NO_WOOD mark.
        failFinal(bot, ctx, g, logs, 'failed:dusk')
      } else {
        // Honest word (vmzq.65): unreachable only when a trunk was walked
        // to and struck — the streak counts stall strikes (banned sync
        // hits and stale read-backs never strike, so they read no-trees).
        failFinal(bot, ctx, g, logs, g.streak > 0 ? 'failed:unreachable' : 'failed:no-trees', search)
      }
      return
    }
    let found = []
    try {
      found = bot.findBlocks({
        matching: logIds(bot), maxDistance: FIND_RADIUS,
        count: FIND_COUNT + (castleFetch ? 0 : Math.min(FIND_COUNT, g.skip.size)),
      }) || []
    } catch (_) { found = [] }
    // (vmzq.66) near logs seen but unusable ride the give-up line.
    const open = found.filter((p) => {
      const k = keyOf(p)
      if (g.skip.has(k) || (g.gskip && g.gskip.has(k)) || banned(p)) {
        if (!g.nearMiss) g.nearMiss = new Set()
        g.nearMiss.add(k)
        return false
      }
      return true
    })
    // Nearest log the guard allows (idkcraft-m7ke): a protected log (decor,
    // an acacia branch with no column) is never walked to — it joins the
    // sticky gskip here instead of after the trip, when the dig refuses it.
    // ponytail: protectedReason per candidate nearest-first, stopping at the
    // first allowed one; each decor log costs one check, once (gskip).
    open.sort((a, b) => dist(a, bp) - dist(b, bp))
    let best = null
    let name = 'log'
    for (const p of open) {
      let b = null
      try { b = bot.blockAt && bot.blockAt(p) } catch (_) { b = null }
      if (b && protectedReason(bot, b, ctx) === 'protected') {
        logDeny(b, 'protected')
        if (!g.gskip) g.gskip = new Set()
        g.gskip.add(keyOf(p))
        continue
      }
      best = p
      name = (b && b.name) || 'log'
      break
    }
    if (best) {
      commitTarget(g, bp, best, name, false)
      g.lastFound = open.filter((p) => !(g.gskip && g.gskip.has(keyOf(p))))
    } else if (open.length > 0) {
      return // all protected, now in gskip: the next tick takes memory/far
    } else {
      // atl.5: the sync 48 is empty — next tree from resource memory
      // (atl.1) or the amb staged far search, before any final.
      const names = logNames(bot)
      // Nearest unskipped log: one skipped memory point must not hide the
      // rest (the bead's unreachable case: trunk at 40 skipped, log at 200
      // remembered).
      const mem = names.length > 0
        ? resources.nearest(ctx, bp, names, (it) => g.skip.has(keyOf(it)) || banned(it) || farReject(bot, ctx, g, bp, it))
        : null
      if (mem && farLate(bot, ctx, bp, mem)) {
        // p9lx: remembered stand refused for time — same handoff as an
        // empty search under its own reason (see the far-search twin).
        failFinal(bot, ctx, g, logs, 'failed:dusk')
        return
      } else if (mem) {
        commitTarget(g, bp, { x: mem.x, y: mem.y, z: mem.z }, mem.name, true)
        say(bot, `going for ${g.name}, ${Math.round(dist(g.pos, bp))} blocks away`)
      } else {
        let search = null
        try { search = startFarSearch(bot, 'logs') } catch (_) { search = null }
        if (search && search !== 'unknown') {
          g.search = search
          g.phase = 'searchfar'
          return
        }
        failFinal(bot, ctx, g, logs, g.streak > 0 ? 'failed:unreachable' : 'failed:no-trees')
        return
      }
    }
  }
  if (logs > 0 && g.skip.size > 0 && logs !== g.seenLogs) {
    // Drops landed: the world changed, old skips may be stale.
    g.skip.clear()
    g.streak = 0
    g.blockedWalk = null
  }
  g.seenLogs = logs
  // Progress line only when the count grew (68p): repeating 'chopping
  // 6/14' every 10 s with no new log reads as a hang.
  if (logs > 0 && logs !== g.progressLogs && Date.now() - (g.lastProgressAt || 0) >= PROGRESS_INTERVAL_MS) {
    g.lastProgressAt = Date.now()
    g.progressLogs = logs
    say(bot, `chopping ${g.name} ${logs}/${need}`)
  }
  if (g.phase === 'walk') {
    // p9lx: a walk-out caught by dusk/night fails out — body or target over
    // 64 from the anchor in the dark is the death march, not the trip
    // (revmux 01 core-2: chained hops and stand-side chops, core-3: the
    // failFinal clears the far goal, so the body stops now instead of
    // marching on till a later tick). The hold parks gather near the abort
    // point; the arbiter's gohome/shelter takes over, dawn retries from
    // the nearer stance. Anchor-near (64 or less both ends) finishes.
    if (g.pos && !farStartOk(bot) &&
      (anchorDist(bot, ctx, bp, g.pos) > FAR_START_BLOCKS || anchorDist(bot, ctx, bp, bp) > FAR_START_BLOCKS)) {
      g.pos = null
      g.far = false
      failFinal(bot, ctx, g, logs, 'failed:dusk')
      return
    }
    const key = `gather:${g.pos.x},${g.pos.y},${g.pos.z}`
    if (key !== ctx.lastGoalKey) {
      bot.pathfinder.setGoal(new goals.GoalNear(g.pos.x, g.pos.y, g.pos.z, 2), false)
      // Only a verdict that arrives AFTER this issue judges this target
      // (forage.js attribution).
      ctx.lastPathStatus = 'none'
      const prevKey = ctx.lastGoalKey
      ctx.lastGoalKey = key
      if (key !== g.issuedKey || prevKey === '' || prevKey === 'idle') {
        // Another trunk (or an explicit fresh start): fresh stall budget.
        // The SAME trunk retaken after a fight/bring tick stole the body
        // (68p) only re-issues the stolen goal above — stalls and lastPos
        // survive, and the walk continues below this same tick.
        g.issuedKey = key
        g.stalls = 0
        g.lastPos = { x: bp.x, y: bp.y, z: bp.z }
        return
      }
    }
    let block = null
    try { block = bot.blockAt && bot.blockAt(g.pos) } catch (_) { block = null }
    // Unloaded (blockAt null) is not gone: a memory/far point past view
    // keeps its walk while chunks stream in, with stall counting below as
    // the backstop. Only a loaded non-log is stale — it joins skip so the
    // next fallback takes another, not it.
    const unloadedFar = !block && g.far && g.pos
    if (!unloadedFar && (!block || !block.name || !block.name.endsWith('_log'))) {
      if (g.far && g.pos) {
        g.skip.add(keyOf(g.pos))
        // revmux 01 core-5: a far/memory point that reads back as non-log
        // is gone from the world — forget it, not just this trip's skip.
        try {
          if (typeof g.pos.x === 'number') resources.forget(ctx, Math.floor(g.pos.x), Math.floor(g.pos.y), Math.floor(g.pos.z))
        } catch (_) { /* forget best-effort */ }
      }
      g.pos = null // chopped by someone else (reads back as air): search again
      g.far = false
      return
    }
    if (!bot.pathfinder.isMoving()) {
      let diggable = true
      try { diggable = typeof bot.canDigBlock === 'function' ? bot.canDigBlock(block) : true } catch (_) { diggable = false }
      if (diggable) {
        // revmux 01 core-1: arrived at a far/memory stand — scan it into
        // resource memory (persisted like finds). The hike out past 160 is
        // what teaches the bot stands the far search cannot see; the dug
        // cells leave memory again when each dig lands (core-5).
        if (g.far) {
          try { resources.scan(bot, ctx) } catch (_) { /* scan best-effort */ }
        }
        g.phase = 'dig'
        g.block = block
      }
    }
    if (g.phase === 'walk') {
      // Stall by displacement, not isMoving (follow.js wedge lesson: a
      // wedged executor keeps reporting moving while the body stands still).
      const grounded = !bot.entity || bot.entity.onGround !== false
      // A place_error streak with no displacement counts as a stall too
      // (yvi): the streak is the central detector's, read via the verdict.
      const verdict = ctx.lastPathStatus
      // An unloaded memory/far point times out by construction (A* sees no
      // cells there): the stall backstop judges it, not the verdict.
      const cliff = !unloadedFar && (verdict === 'noPath' || verdict === 'timeout') &&
        g.pos.y - bp.y >= CLIFF_DY && scaffoldCount(bot) === 0
      if (!cliff && bring.progressed(bp, g.lastPos, grounded)) {
        g.stalls = 0
        g.restalls = 0
        g.reissued = false // progress re-arms the refresh credit
        g.lastPos = { x: bp.x, y: bp.y, z: bp.z }
      } else if (cliff || ++g.stalls >= STALL_TICKS || stuck.verdict(ctx).placeErrors >= stuck.PLACE_ERRORS_ENTRY) {
        if (cliff) console.log(`gather: ${g.name} at ${g.pos.x} ${g.pos.y} ${g.pos.z} is ${Math.round(g.pos.y - bp.y)} up, no scaffold (${verdict}): next tree`)
        // One strike per tree, not per log or column: a stalled trunk's
        // mates would each burn 10 ticks and a strike, failing the step with
        // reachable trees nearby — and an acacia crown branches into
        // neighbouring x,z-columns, so skip the whole crown at once.
        // Crown-only on purpose (6x7.13 reverts kl19's steep-everywhere
        // strike): skipping N crowns on one verdict clears the area below
        // the UNREACHABLE_FAILS tripwire, so gather roams far instead of
        // refusing (GATHER-CLIFF stuck 21, TIMEOUT).
        for (const q of g.lastFound || []) {
          if (Math.hypot(q.x - g.pos.x, q.z - g.pos.z) < CROWN_SKIP_RADIUS) g.skip.add(keyOf(q))
        }
        g.skip.add(keyOf(g.pos))
        g.streak = (g.streak || 0) + 1
        // A cliff strike is no wedge: the bot is free and the tree is up.
        g.blockedWalk = !cliff && !unloadedFar && dist(g.pos, bp) <= FIND_RADIUS ? { pos: g.pos, key } : null
        g.pos = null
        clearGoal(bot, ctx)
        if (g.streak >= (castleFetch ? CASTLE_FETCH_WALK_FAILS : UNREACHABLE_FAILS)) {
          failFinal(bot, ctx, g, logs, 'failed:unreachable')
        }
      } else if (!unloadedFar && !execBusy(bot) && !g.reissued && stuck.verdict(ctx).placeErrors === 0 &&
          (g.restalls = (g.restalls | 0) + 1) >= REISSUE_TICKS) {
        // 6x7.14: one refresh per stall episode, same target (see
        // REISSUE_TICKS). The legacy budget above counts through it (68p
        // pin: the skip still lands on tick 10), so this only ever
        // advances the replan, never the give-up. Same key (issuedKey
        // untouched): the next tick keeps counting instead of taking a
        // fresh budget. No refresh inside a place_error streak (revmux 01
        // minor): the setGoal would emit goal_updated and zero the yvi
        // streak the fast skip is judging — that detector owns the storm.
        g.reissued = true
        g.restalls = 0
        bot.pathfinder.setGoal(new goals.GoalNear(g.pos.x, g.pos.y, g.pos.z, 2), false)
        ctx.lastPathStatus = 'none' // the next verdict judges the fresh plan
      }
      return
    }
  }
  if (g.phase === 'dig') {
    // Exactly one dig at a time: while it is in flight, wait (mutation:
    // digging every tick breaks the executor and the count).
    if (ctx.digInFlight) return
    if (typeof bot.dig !== 'function') {
      g.skip.add(keyOf(g.pos))
      g.pos = null
      return
    }
    // Reserved slot (g0z.26 R2): the pack stops growing at PACK_RESERVE
    // with no adopted chest and nobody online — the last slot is the
    // bootstrap chest craft's room. No quest exemption (forage runs it);
    // the log-count hold below releases when the stockpile banks.
    let reserved = false
    try {
      const pack = require('./packroom')
      reserved = pack.slotReserved(bot, ctx) ||
        pack.workCapacityBlocked(bot, ctx, name => name === g.block?.name)
    } catch (_) { reserved = false }
    if (reserved) {
      failFinal(bot, ctx, g, logs, 'failed:pack-full')
      return
    }
    const gDeny = denyReason(bot, g.block, ctx) // idkcraft-drq: placed logs are not trees
    if (gDeny) {
      logDeny(g.block, gDeny)
      // revmux 02 core-2: a protected cell is gone for every future run
      // too (forage.js precedent) — trap denials stay trip-scoped.
      try {
        if (gDeny === 'protected' && g.pos && typeof g.pos.x === 'number') {
          resources.forget(ctx, Math.floor(g.pos.x), Math.floor(g.pos.y), Math.floor(g.pos.z))
        }
      } catch (_) { /* forget best-effort */ }
      g.skip.add(keyOf(g.pos))
      // 'protected' is a property of the block, not of the trip: it
      // survives the drop-landed clear below, or the bot re-walks to the
      // same owner log after every chopped log. Trap denials
      // (below-feet/gravity) depend on the stance and stay in g.skip.
      if (gDeny === 'protected') {
        if (!g.gskip) g.gskip = new Set()
        g.gskip.add(keyOf(g.pos))
      }
      g.pos = null
      return
    }
    if (!toolPrep.ready(bot, ctx, g, g.block)) return
    // Capture the complete crown before the first log falls. The existing
    // reach ladder now owns this one tree even after the wood quota lands.
    if (process.env.BOT_BODY === 'baritone' && bot.registry?.itemsByName && bot.canDigBlock && ctx.step) {
      const plan = require('./tree-plan').planTree(bot, g.block.position)
      const forest = require('./deforest')
      if (forest.startTree(bot, ctx, plan)) forest.tick(bot, ctx, Date.now())
      else g.skip.add(keyOf(g.pos))
      releaseTarget(bot, ctx, g)
      return
    }
    ctx.digInFlight = true
    const block = g.block
    const digKey = ctx.lastGoalKey // revmux 01 core-4: the replant only fires under this goal
    const gen = stepGen(ctx)
    const before = countItems(bot, n => n === block.name)
    const active = () => ctx.gather === g && stepGen(ctx) === gen && !ctx.paused && ctx.lastGoalKey === digKey
    const run = async () => {
      let dug = false
      try {
        await bot.dig(block)
        dug = true
      } catch (_) { /* another worker can clear a refused target */ }
      ctx.digInFlight = false
      if (!active()) { releaseTarget(bot, ctx, g); return }
      const dp = block.position
      const air = dp && ['air', 'cave_air', 'void_air'].includes(cellNameAt(bot, dp.x, dp.y, dp.z))
      if (!dug || !air) {
        g.skip.add(keyOf(g.pos))
        clearGoal(bot, ctx)
        releaseTarget(bot, ctx, g)
        return
      }
      // qfus R1: the landing records the fell and plants the recorded base
      // once its trunk is clear — awaited, so pickup and the terminal
      // summary never race the flight.
      await harvestLanding(bot, ctx, g, block, banned, digKey)
      if (!active()) { releaseTarget(bot, ctx, g); return }
      clearGoal(bot, ctx)
      g.phase = 'pickup'
      g.pickup = { pos: dp, name: block.name, before, gen, until: Date.now() + PICKUP_MS }
      // revmux 01 core-5: the dug cell leaves resource memory — a later
      // empty-search run must not re-walk a chopped stand.
      try {
        if (dp && typeof dp.x === 'number') resources.forget(ctx, Math.floor(dp.x), Math.floor(dp.y), Math.floor(dp.z))
      } catch (_) { /* forget best-effort */ }
    }
    void run()
    return
  }
}

module.exports = gather
module.exports.taskFar = taskFar
module.exports.chestLogsTick = chestLogsTick
module.exports.homeReadTick = homeReadTick
module.exports.noteFarWood = noteFarWood
module.exports.harvestLanding = harvestLanding
// h0lo.4: a known log source (carried/chest wood aside): resource memory, else the loaded sync-48 read.
module.exports.sourceKnown = (bot, ctx) => {
  const bp = bodyPos(bot)
  if (!bp) return false
  if (resources.nearest(ctx, bp, logNames(bot))) return true
  try { if (require('../cheststock').homeChestWood(ctx) > 0) return true } catch (_) { /* no chest wood */ }
  try { return (bot.findBlocks({ matching: logIds(bot), maxDistance: FIND_RADIUS, count: 1 }) || []).length > 0 } catch (_) { return false }
}
