'use strict'

// farmbuild: build the farm (idkcraft-qphv.1) — barn, fenced pen, crop
// plot (src/farm-blueprint.js). No builder of its own: the house builder
// (build.js) lays the plan on a home of kind 'farm'. build() reads ctx.home
// and its ctx.build* bookkeeping, so it runs on a view of ctx whose home is
// ctx.farmBuild and whose build* keys live in ctx.farmBuild.state — the
// house keeps its own (async flights capture the view, so late verdicts
// land on the farm too). Everything else (placeInFlight, stepStatus,
// stepFail...) is the real ctx.
//
// Materials: the next cell's item missing -> acquire() (pack -> craft ->
// recurse -> world source), the castlefetch item names for the shared kinds.
// Site: near the castle, else the house, else the body; logged once
// 'farm site=x,y,z'. Progress: 'farm progress built=N/M phase=…' per 30 s.

const fleetFarm = require('../fleet-farm')
const { farmDeferred } = require('../farm-order')
const blueprint = require('../farm-blueprint')
const build = require('./build')
const { acquire, acquireCellMaterial, fromChest } = require('./acquire')
const { stepDone, stepFailed, failReason, isFinished } = require('../step')
const { countItems } = require('../perception')
const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')

const PROGRESS_LOG_MS = 30000
const SUPPLY_MS = 120000
// Crop cycle (qphv.2) on the built field.
const CROP_EVERY_MS = 10 * 60 * 1000 // a far bot still revisits the field
const CROP_LOG_MS = 10 * 60 * 1000
const HAY = 9 // wheat per hay_block
const FIELD_NEAR = 10
const CHEST_REACH = 3.5
const FIELD_STEP_COST = 10 // dearer, never banned: a path over the field stays possible
const CROP_NAMES = new Set(['wheat', 'carrots', 'potatoes', 'beetroots'])
const SEED_NAMES = ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds']
const guarded = new WeakSet()
const pen = require('./pen')
const { BREAD_KEEP } = pen // food recovery eats from the pack (pen breeding reads it too)

function viewOf(ctx, fb) {
  if (!fb.state) fb.state = {}
  const mine = (k) => k === 'home' || (typeof k === 'string' && k.startsWith('build'))
  return new Proxy(ctx, {
    get(t, k) { return k === 'home' ? fb : mine(k) ? fb.state[k] : t[k] },
    set(t, k, v) {
      if (k === 'home') return true
      // The physical batch can outlive this farm object if an owner picks another plot.
      if (k === 'buildCellsInFlight') t.farmBuilderFlight = v ? { stopping: false } : null
      if (mine(k)) fb.state[k] = v
      else t[k] = v
      return true
    },
  })
}

function anchorOf(bot, ctx) {
  const avoid = []
  let at = null
  try {
    const c = ctx.castle
    if (c && c.site) {
      const { w, d } = require('../castle').siteDimensions(c.rot | 0, c.blueprintVersion)
      avoid.push({ x0: c.site.x, z0: c.site.z, x1: c.site.x + w - 1, z1: c.site.z + d - 1 })
      at = { x: c.site.x + w / 2, y: c.site.y, z: c.site.z + d / 2 }
    }
  } catch (_) { /* no castle box */ }
  const h = ctx.home
  if (h && h.site && h.kind !== 'castle') {
    avoid.push({ x0: h.site.x, z0: h.site.z, x1: h.site.x + 6, z1: h.site.z + 5 })
    // a castle far from where the bot lives (left behind) does not anchor the
    // farm: it lands next to the home instead (prod bot5: farm sites ~450 blocks
    // away, unloaded, walked toward and dropped for hours)
    if (!at || Math.hypot(at.x - h.site.x, at.z - h.site.z) > FAR_CASTLE) at = h.site
  }
  if (!at) at = bot.entity && bot.entity.position
  const fb = ctx.farmBuild
  if (fb && Array.isArray(fb.avoid)) avoid.push(...fb.avoid)
  if (fb && fb.at) at = { ...fb.at, exact: true } // ordered 'build farm': where the owner stood
  return { at, avoid }
}

// No-site walk (qphv): candidates read unloaded — walk toward the nearest
// one so its chunk loads, then re-pick. A target the pathfinder sat idle on
// SITE_WALK_IDLE ticks is skipped (its chunk) and the next one tried; after
// SITE_WALK_FAILS skips the step fails no-site and holds SITE_COOLDOWN_MS,
// then the episode starts fresh (prod bot5: a kept dead target failed at once forever).
const FAR_CASTLE = 128
const SITE_WALK_IDLE = 30
const SITE_WALK_FAILS = 3
const STALL_MS = 30 * 60 * 1000
const UNREACH_KEEP = 2
const SITE_COOLDOWN_MS = 5 * 60 * 1000
const chunkKey = (x, z) => `${x >> 4},${z >> 4}`
// h0lo.55: a cell that reverts this often, or that the bot stands next to this
// long without it landing, is left as a gap (the farm completes with gaps).
const REVERT_GAP = 3
const DWELL_GAP_MS = 2 * 60 * 1000
const DWELL_NEAR = 6
const DRY_RETRY_MS = 60 * 60 * 1000 // h0lo.61: a given-up water cell is retried hourly
const RING_RETRY_MS = 60 * 60 * 1000 // qphv.4: ring gaps and a full barn chest, hourly

const cellAt = (fb, c) => `${fb.site.x + c.dx},${fb.site.y + c.dy},${fb.site.z + c.dz}`
// with the kind: the pit's clear and water entries share one block
const cellKey = (fb, c) => `${cellAt(fb, c)}/${c.kind}`

// Gaps are kept by world cell (fb.gapKeys, persisted) and mirrored into the
// builder's skip list as unstamped skips, which build never prunes nor retries.
function syncGaps(view, fb, plan) {
  if (!Array.isArray(fb.gapKeys) || !fb.gapKeys.length) return []
  const keys = new Set(fb.gapKeys)
  if (fb.soilRetry) keys.delete(fb.soilRetry.key) // keep the persisted gap until verified
  const idx = []
  plan.forEach((c, i) => { if (keys.has(cellKey(fb, c))) idx.push(i) })
  // A stale builder stamp would bypass the hourly hydration check.
  if (view.buildSkipAt) for (const i of idx) if (plan[i].kind === 'farmland') delete view.buildSkipAt[i]
  const skip = Array.isArray(view.buildSkip) ? view.buildSkip : []
  if (idx.some((i) => !skip.includes(i))) view.buildSkip = [...new Set([...skip, ...idx])]
  return idx
}

function gapCell(view, fb, idx, why, quiet) {
  if (idx < 0) return
  const plan = blueprint.planFor(fb)
  const key = cellKey(fb, plan[idx])
  if (!Array.isArray(fb.gapKeys)) fb.gapKeys = []
  if (fb.gapKeys.includes(key)) return
  fb.gapKeys.push(key)
  syncGaps(view, fb, plan)
  if (!quiet) console.log(`farm gap cell=${cellAt(fb, plan[idx])} kind=${plan[idx].kind} why=${why} gaps=${fb.gapKeys.length}`)
}

const dry = (fb) => !!(fb && Array.isArray(fb.dryKeys) && fb.dryKeys.length)

// h0lo.61: while the builder has given up the water cell (prod: water-pit-occluded) and no
// source stands there, tilled cells out of hydration reach only dry back to dirt (prod: 45
// dry reverts, re-tilled forever): each loaded unhydrated farmland cell becomes a gap
// (fb.dryKeys), reported once. The water skip stays the builder's (retried on its clock);
// once a source stands, the dry gaps are owed again.
// shortcut: a hydrating water block in an unread chunk reads dry; fine for one 9x9 field.
function unhydrated(bot, view, fb, plan) {
  const wi = plan.findIndex((c) => c.kind === 'water')
  if (wi < 0 || !build.cellLoaded(bot, fb, plan[wi])) return
  if (build.cellDone(bot, fb, plan[wi])) {
    if (!dry(fb)) return
    const back = new Set(fb.dryKeys)
    fb.gapKeys = (fb.gapKeys || []).filter((k) => !back.has(k))
    const idx = plan.map((c, i) => back.has(cellKey(fb, c)) ? i : -1).filter((i) => i >= 0)
    view.buildSkip = (view.buildSkip || []).filter((i) => !idx.includes(i))
    console.log(`farm hydrated water=${cellAt(fb, plan[wi])} farmland owed=${fb.dryKeys.length}`)
    fb.dryKeys = []
    return
  }
  if (!(view.buildSkip || []).includes(wi)) return
  const first = !dry(fb)
  const keys = fb.dryKeys || (fb.dryKeys = [])
  let n = 0
  plan.forEach((c, i) => {
    // a cell already a gap for another reason (trample, dwell) stays that gap
    if (c.kind !== 'farmland' || (fb.gapKeys || []).includes(cellKey(fb, c)) || !build.cellLoaded(bot, fb, c)) return
    if (build.waterNear(bot, abs(fb, c.dx, c.dy, c.dz))) return
    keys.push(cellKey(fb, c))
    gapCell(view, fb, i, 'unhydrated', true)
    n++
  })
  if (first && n) fb.dryRetryAt = Date.now() + DRY_RETRY_MS
  if (first && n) console.log(`farm unhydrated water=${cellAt(fb, plan[wi])} farmland gaps=${n} total gaps=${fb.gapKeys.length}`)
}

// Time the bot spends within DWELL_NEAR of a cell while it is the next one,
// summed per cell (a builder skip-and-retry does not reset it); past
// DWELL_GAP_MS that cell is a gap and the next one is returned.
function dwellGap(bot, view, fb, plan, idx) {
  const now = Date.now()
  const dt = fb.dwellTick ? Math.max(0, Math.min(now - fb.dwellTick, 5000)) : 0
  fb.dwellTick = now
  // A later repair of a placed fence gets its own budget. A skipped
  // fence still accumulates dwell across attempts.
  const prev = fb.dwellFence
  if (prev && build.cellDone(bot, fb, prev)) delete fb.dwell[cellKey(fb, prev)]
  if (prev) delete fb.dwellFence
  if (idx < 0) return idx
  const c = plan[idx]
  const me = bot.entity && bot.entity.position
  const want = c.kind === 'clear' ? null : build.wantItem(c)
  if (want && countItems(bot, want) <= 0) return idx // still fetching material, not stuck at the cell
  if (!build.cellLoaded(bot, fb, c)) return idx // unread, not stuck
  if (!me || me.distanceTo(new Vec3(fb.site.x + c.dx, fb.site.y + c.dy, fb.site.z + c.dz)) > DWELL_NEAR) return idx
  const dwell = fb.dwell || (fb.dwell = {})
  const key = cellKey(fb, c)
  // Baritone can report a reached goal every tick while the same fence stays
  // unplaced. Move to the next cell sooner; ringRetry revisits these gaps.
  if (process.env.BOT_BODY === 'baritone' && c.kind === 'fence') fb.dwellFence = c
  const limit = fb.dwellFence ? 20000 : DWELL_GAP_MS
  if ((dwell[key] = (dwell[key] || 0) + dt) <= limit) return idx
  delete dwell[key]
  gapCell(view, fb, idx, 'dwell')
  return build.nextCellIdx(bot, fb, view.buildSkip, view)
}
function walkToUnloaded(bot, fb, r) {
  const t = r.walk
  const w = fb.siteWalk
  if (!w || w.x !== t.x || w.z !== t.z) {
    fb.siteWalk = { x: t.x, z: t.z, idle: 0 }
    console.log(`farm no-site: walking to unloaded ${t.x},${t.z} tried=${r.tried} unloaded=${r.why.unloaded} built=${r.why.built}`)
  } else {
    let moving = false
    try { moving = bot.pathfinder.isMoving() } catch (_) { /* idle */ }
    if (moving) return true
    if (++w.idle > SITE_WALK_IDLE) {
      fb.siteWalk = null
      fb.siteSkip.add(chunkKey(t.x, t.z))
      console.log(`farm no-site: unreachable ${t.x},${t.z} skipped=${fb.siteSkip.size}`)
      return fb.siteSkip.size < SITE_WALK_FAILS
    }
  }
  try { bot.pathfinder.setGoal(new goals.GoalNearXZ(t.x, t.z, 4)) } catch (_) { /* retry next tick */ }
  return true
}

// h0lo.57: the first owed cell that is loaded (unread cells may be laid), or -1.
function loadedOwed(bot, fb) {
  const skip = (fb.state && fb.state.buildSkip) || []
  return blueprint.planFor(fb).findIndex((c, i) => !skip.includes(i) && build.cellLoaded(bot, fb, c) && !build.cellDone(bot, fb, c))
}

function progressLine(bot, ctx, fb, idx, now) {
  if (now - (fb.loggedAt || 0) < PROGRESS_LOG_MS) return
  fb.loggedAt = now
  const p = build.houseProgress(bot, fb)
  const c = idx < 0 ? null : blueprint.planFor(fb)[idx]
  const at = c ? ` cell=${fb.site.x + c.dx},${fb.site.y + c.dy},${fb.site.z + c.dz} kind=${c.kind} loaded=${build.cellLoaded(bot, fb, c) ? 1 : 0}` : ''
  console.log(`farm progress built=${p.done}/${p.total} phase=${c ? c.phase : 'complete'}${at}`)
}

// Only an explicit order starts construction. Existing farms may requeue
// damaged cells for upkeep, but that permission stays with the same site.
function authorized(fb) {
  return fb?.ordered === true || !!(fb?.site && (fb.built || fb.repairing))
}

// A remote pen has no visible animals until someone gets close enough.
// Rotate the inspection through the fleet. Only the visitor travels from
// home, while everyone already at the site can work on the ring.
function visitDue(bot, fb) {
  if (!fb?.pasture || !fb.built || !fb.site || Date.now() < (fb.visitAt || 0)) return false
  if (fb.walkKey === 'pasture' || !fb.fleetFarm) return true
  const names = require('../fleet-castle').roster()
  return !names.length || names[Math.floor(Date.now() / CROP_EVERY_MS) % names.length] === bot.username
}

function approachPasture(bot, ctx, fb) {
  const pos = new Vec3(fb.site.x + 4, fb.site.y, fb.site.z - 2)
  const w = pen.walk(bot, fb, 'pasture', pos, 12)
  if (w === true) return true
  fb.visitAt = Date.now() + CROP_EVERY_MS
  if (w === 'stuck') {
    stepFailed(ctx, 'cannot-reach-site')
    return true
  }
  return false
}

function run(bot, ctx) {
  if (farmDeferred(ctx) || ctx.buildCellsInFlight || ctx.farmBuilderFlight) return
  const fb = ctx.farmBuild
  if (!authorized(fb)) return stepDone(ctx)
  fb.kind = 'farm'
  if (fb.pasture && ((fb.built && !fb.pen?.supply && visitDue(bot, fb)) ||
      (!fb.built && !Array.isArray(fb.site.prep))) && approachPasture(bot, ctx, fb)) return
  if (fb.pasture && process.env.BOT_BODY === 'baritone' && !fb.pen?.ep && !fb.pen?.breed &&
      !ctx.digInFlight && !ctx.placeInFlight && !ctx.deforest && !bot.currentWindow) {
    const tree = require('./tree-plan').gateTree(bot, fb)
    if (tree && require('./deforest').startTree(bot, ctx, tree)) return
  }
  if (!fb.site) {
    if (Date.now() < (fb.noSiteUntil || 0)) { stepFailed(ctx, 'no-site'); return }
    if (!fb.siteSkip) fb.siteSkip = new Set()
    const { at, avoid } = anchorOf(bot, ctx)
    let site, r
    try {
      if (fb.fleetFarm) site = fleetFarm.plot(bot, fb.at)
      if (!site) {
        r = at ? blueprint.pickSite(bot, at, avoid, fb.siteSkip) : { site: null, tried: 0, reason: 'no-anchor' }
        site = r.site
        if (fb.fleetFarm && site) {
          const winner = fleetFarm.plot(bot, fb.at, site)
          if (!fleetFarm.same(winner, site)) site = winner
        }
      }
    } catch (e) {
      if (!fb.fleetFarm) throw e
      console.log('fleet farm plot unavailable')
      return stepFailed(ctx, 'no-site')
    }
    if (!site && r.walk && walkToUnloaded(bot, fb, r)) return
    if (!site) {
      const w = r.why || {}
      console.log(`farm failed:no-site tried=${r.tried} best=none reason=${r.reason} unloaded=${w.unloaded | 0} built=${w.built | 0} castle=${w.castle | 0} lava=${w.lava | 0} deep=${w.deep | 0} skipped=${fb.siteSkip.size}`)
      fb.noSiteUntil = Date.now() + SITE_COOLDOWN_MS
      fb.siteSkip = null
      fb.siteWalk = null
      stepFailed(ctx, 'no-site')
      return
    }
    fb.siteSkip = null
    fb.site = site
    fb.built = false
    console.log(`farm site=${site.x},${site.y},${site.z} cost=${site.cost} cut=${site.cut} fill=${site.fill} tried=${r?.tried || 0}`)
  }
  // A restart keeps only the site corner: re-plan its prep (cut/fill) before any cell is laid.
  if (!fb.built && !Array.isArray(fb.site.prep)) {
    const prep = blueprint.prepAt(bot, fb.site, fb.pasture)
    if (!prep && fb.pasture) return stepFailed(ctx, 'site-unloaded')
    if (prep) {
      fb.site.prep = prep
      console.log(`farm prep restored cells=${prep.length}`)
    } // unloaded: the builder walks to the site; the next tick re-reads it
  }
  // A self-picked site (not the owner's spot) with no new cell for STALL_MS is
  // dropped and re-picked (owner 2026-11-19: bot2's farm stalled over a lake).
  if (!fb.built && !fb.at && !fb.repairing) {
    const done = build.houseProgress(bot, fb, { includeClear: true }).done
    const now = Date.now()
    // Cap elapsed time so a long interruption contributes at most five seconds.
    const dt = fb.stallTick ? Math.max(0, Math.min(now - fb.stallTick, 5000)) : 0
    fb.stallTick = now
    // a far bot reads an unloaded site as 0 done: only time spent with the site loaded counts
    const loaded = !!bot.blockAt(new Vec3(fb.site.x, fb.site.y, fb.site.z))
    if (fb.stallDone == null || done > fb.stallDone) {
      fb.stallDone = done; fb.stallRun = 0; fb.unreachN = 0
      // h0lo.49: real (non-clear) cells, kept for the unloaded half-raised check below
      if (loaded) fb.ownDone = Math.max(fb.ownDone || 0, build.houseProgress(bot, fb).done)
    }
    else if (loaded && (fb.stallRun = (fb.stallRun || 0) + dt) > STALL_MS) {
      // a farm at least half raised is kept (its last stuck cells are left), never
      // relocated (prod bot2 2026-11-20: 198/199 dropped for a new 0/279 plot)
      const own = build.houseProgress(bot, fb)
      if (own.total > 0 && own.done >= own.total * 0.5) {
        console.log(`farm site stalled built=${own.done}/${own.total} for=${Math.round(fb.stallRun / 60000)}min -> keeping it as built`)
        // h0lo.55: its missing cells become gaps, else own-dug requeues them on the next tick
        const v = viewOf(ctx, fb)
        const plan = blueprint.planFor(fb)
        const seen = []
        for (let i; (i = build.nextCellIdx(bot, fb, seen)) >= 0;) {
          seen.push(i)
          if (build.cellLoaded(bot, fb, plan[i])) gapCell(v, fb, i, 'stalled') // unreadable cells stay owed
        }
        fb.built = true
        fb.stallRun = 0
        return
      }
      console.log(`farm site stalled completed=${done} for=${Math.round(fb.stallRun / 60000)}min -> re-picking`)
      // the stalled plot is not picked again (its box joins anchorOf's avoid)
      ctx.farmBuild = { ordered: fb.ordered, deferredForCastle: fb.deferredForCastle, avoid: [...(fb.avoid || []), { x0: fb.site.x, z0: fb.site.z, x1: fb.site.x + blueprint.W - 1, z1: fb.site.z + blueprint.D - 1 }] }
      stepFailed(ctx, 'site-stalled')
      return
    }
  }
  const view = viewOf(ctx, fb)
  guardField(bot, ctx)
  const plan0 = blueprint.planFor(fb)
  for (const r of build.revertedCells(bot, fb, fb.derivedSeen || (fb.derivedSeen = new Set()))) {
    console.log(`farm cell reverted ${r.key} ${r.from}->${r.to} why=${r.why}`)
    const reverts = fb.reverts || (fb.reverts = {})
    if ((reverts[r.key] = (reverts[r.key] | 0) + 1) >= REVERT_GAP) gapCell(view, fb, plan0.indexOf(r.cell), `reverted-${reverts[r.key]}`)
  }
  const retry = fb.soilRetry
  const tilled = retry && build.cellDone(bot, fb, retry.cell)
  if (retry && (tilled || !retry.safe() || view.buildSkip?.includes(plan0.indexOf(retry.cell)))) {
    if (tilled) fb.gapKeys = fb.gapKeys.filter(k => k !== retry.key)
    console.log(`farm upkeep soil cell=${retry.key} result=${tilled ? 'tilled' : 'held'} soil=${blockAt(bot, retry.p)?.name} above=${blockAt(bot, retry.p.offset(0, 1, 0))?.name} feet=${bot.entity.position}`)
    delete fb.soilRetry
  }
  syncGaps(view, fb, plan0) // a restored farm re-skips its persisted gaps
  unhydrated(bot, view, fb, plan0)
  let idx = build.nextCellIdx(bot, fb, view.buildSkip, view)
  // h0lo.55: a cell the bot stands at for DWELL_GAP_MS without it landing is a gap
  idx = dwellGap(bot, view, fb, plan0, idx)
  // Only gaps left (retryable builder skips still go through build's retry first).
  const gapIdx = syncGaps(view, fb, plan0)
  if (idx < 0 && !fb.built && gapIdx.length && (view.buildSkip || []).every((i) => gapIdx.includes(i) || build.cellDone(bot, fb, plan0[i]))) {
    console.log(`farm done with gaps=${fb.gapKeys.length} site=${fb.site.x},${fb.site.y},${fb.site.z}`)
    fb.built = true
    stepDone(ctx)
    return
  }
  if (fb.built) {
    ringRetry(view, fb, plan0, Date.now())
    retrySoil(bot, view, fb, plan0)
    if (dry(fb) && Date.now() >= (fb.dryRetryAt || 0)) {
      // h0lo.61: the water cell goes back to the builder (it was skipped; built farms never retry skips)
      fb.dryRetryAt = Date.now() + DRY_RETRY_MS
      const wi = plan0.findIndex((c) => c.kind === 'water')
      const wk = cellKey(fb, plan0[wi])
      if (Array.isArray(fb.gapKeys)) fb.gapKeys = fb.gapKeys.filter((k) => k !== wk) // else syncGaps re-skips it
      view.buildSkip = (view.buildSkip || []).filter((i) => i !== wi)
      view.buildWaterStand = 0 // every rim stand again
      view.buildWaterBlockerDug = false
    }
    // h0lo.57: an unloaded cell is unread, not dug (prod: a far bot requeued its done farm at 0/199)
    const dug = loadedOwed(bot, fb, view)
    // qphv.3: pen animals work on a dry field too; h0lo.61: no crop cycle on a dry field
    if (dug < 0) {
      upkeepLine(bot, fb, Date.now())
      if (fb.pasture) return pen.tick(bot, ctx, fb) || stepDone(ctx)
      return fenceSweep(bot, ctx, fb) || pen.tick(bot, ctx, fb) || fieldGate(bot, ctx, fb) || (dry(fb) ? stepDone(ctx) : cropTick(bot, ctx, fb))
    }
    // Own-dug (castle shape): a laid cell went missing (a trampled field
    // cell reads dirt) — back to the builder, which lays it again.
    const c = plan0[dug]
    console.log(`farm own-dug cell=${fb.site.x + c.dx},${fb.site.y + c.dy},${fb.site.z + c.dz} kind=${c.kind} requeued`)
    if (!fb.ordered) fb.repairing = true
    fb.built = false
  }
  progressLine(bot, ctx, fb, idx, Date.now())
  if (idx >= 0 && !ctx.placeInFlight && !view.buildCellsInFlight) {
    // A chest trip can unload the barn first. Its unread clear cell must
    // not reverse a trip earned by a real shortage at the loaded field.
    const now = Date.now()
    let trip = fb.state.supply
    if (trip && now >= trip.until) {
      console.log(`farm supply hold expired cell=${cellKey(fb, trip.cell)}`)
      trip = null
    }
    const next = plan0[idx]
    const loaded = build.cellLoaded(bot, fb, next)
    const resume = !loaded && trip && trip.site === fb.site &&
      !build.cellDone(bot, fb, trip.cell) && !fb.gapKeys?.includes(cellKey(fb, trip.cell))
    const cell = resume ? trip.cell : next
    // Recover a sideways gate in place before looking for a spare.
    const rotate = cell.kind === 'gate' && require('../farm-plan').sidewaysGate(fb, blockAt(bot, abs(fb, cell.dx, cell.dy, cell.dz)))
    const want = cell.kind === 'clear' || rotate ? null : build.wantItem(cell)
    fb.state.supply = null
    if (want && (loaded || resume) && countItems(bot, want) <= 0 && !build.tableObstruction(bot, fb, cell)) {
      view.buildGoalIdx = -1
      if (trip?.site !== fb.site || cellKey(fb, trip.cell) !== cellKey(fb, cell)) {
        trip = { site: fb.site, cell, until: now + SUPPLY_MS }
      }
      const r = acquireCellMaterial(bot, ctx, fb, cell, null, trip)
      if (r === 'running') {
        fb.state.supply = trip
        if (resume && !trip.logged) {
          trip.logged = true
          console.log(`farm supply continuing cell=${cellKey(fb, cell)} why=site-unloaded`)
        }
        return
      }
      const why = failReason(r)
      if (why != null) {
        if (ctx.stepStatus !== r) console.log(`farm failed:${why} cell=${cell.kind}`)
        stepFailed(ctx, why)
        return
      }
    }
  }
  // h0lo.58: a cell reached after a skip mid-tick fetches/crafts its item (logs in pack), not no-planks
  build(bot, view, null, null, (body, _view, home, cell) => acquireCellMaterial(body, ctx, home, cell),
    require('../loot').noteDig)
  // h0lo.55: the builder retried its skips and still holds holes: they become gaps
  if (failReason(ctx.stepStatus) === 'skipped-cells') {
    for (const i of [...(view.buildSkip || [])]) {
      if (build.cellLoaded(bot, fb, plan0[i]) && !build.cellDone(bot, fb, plan0[i])) gapCell(view, fb, i, 'skipped')
    }
    const gaps = syncGaps(view, fb, plan0)
    if (gaps.length && view.buildSkip.every((i) => gaps.includes(i) || build.cellDone(bot, fb, plan0[i]))) {
      console.log(`farm done with gaps=${fb.gapKeys.length} site=${fb.site.x},${fb.site.y},${fb.site.z}`)
      fb.built = true
      stepDone(ctx)
      return
    }
  }
  // An unreachable self-picked site is dropped like a stalled one (the owner's spot is kept).
  // A started site (any cell ever done) is kept: the step fails, the farm is not dropped
  // (prod bot4 2026-11-20: 125/199 dropped from 423 blocks away after exploring).
  // h0lo.49: a started site under half raised is kept for UNREACH_KEEP tries, then re-picked.
  if (!fb.at && failReason(ctx.stepStatus) === 'cannot-reach-site' && fb.stallDone > 0) {
    fb.unreachN = (fb.unreachN || 0) + 1
    const total = build.houseProgress(bot, fb).total
    if (fb.unreachN < UNREACH_KEEP || (total > 0 && (fb.ownDone || 0) >= total * 0.5)) {
      console.log(`farm site unreachable ${fb.site.x},${fb.site.y},${fb.site.z} started=${fb.stallDone} n=${fb.unreachN} -> keeping it for the next try`)
      return
    }
  }
  if (!fb.at && !fb.repairing && failReason(ctx.stepStatus) === 'cannot-reach-site') {
    console.log(`farm site unreachable ${fb.site.x},${fb.site.y},${fb.site.z} -> re-picking`)
    const avoid = [...(fb.avoid || []), { x0: fb.site.x, z0: fb.site.z, x1: fb.site.x + blueprint.W - 1, z1: fb.site.z + blueprint.D - 1 }]
    // Same object: the owner order is keyed on it, so its failure backoff carries over (h0lo.49).
    for (const k of Object.keys(fb)) if (k !== 'ordered' && k !== 'deferredForCastle') delete fb[k]
    fb.avoid = avoid
    return
  }
  if (fb.built && isFinished(ctx.stepStatus) && failReason(ctx.stepStatus) == null) console.log(`farm done site=${fb.site.x},${fb.site.y},${fb.site.z}`)
}

// Pathfinder step cost over the field (qphv.2): walks go round the crops
// where a path exists. One closure per movements object.
// v2 (h0lo.56): the bridge reads fieldGuard() per goal and keeps Baritone off
// the crops while the body is outside the field (inside, it must walk out)
// (any step, farmbuild included). Farm work's own goals are stands outside the
// fence ring (farm-plan fieldStance), so it never targets tilled ground.
// shortcut: Baritone may still cut across bare farmland en route to a stand; add walkway cells if prod still shows tramples.
function guardField(bot, ctx) {
  const mov = bot && bot.pathfinder && bot.pathfinder.movements
  if (!mov || !Array.isArray(mov.exclusionAreasStep) || guarded.has(mov)) return
  guarded.add(mov)
  const fn = (b) => {
    try { return b && b.position && blueprint.inFieldAt(ctx.farmBuild, b.position) ? FIELD_STEP_COST : 0 } catch (_) { return 0 }
  }
  fn.fieldGuard = () => {
    const fb = ctx.farmBuild
    const p = bot.entity && bot.entity.position
    // h0lo.61: farmbuild too (prod: its walks between field stands trampled planted cells)
    if (!(fb && fb.site && p) || blueprint.inFieldAt(fb, p)) return false
    // the pit sits mid-field: its pour walk may cross the crops (the only farm goal inside the ring)
    const gi = ctx.step === 'farmbuild' && fb.state ? fb.state.buildGoalIdx : -1
    return !(gi >= 0 && (blueprint.planFor(fb)[gi] || {}).kind === 'water')
  }
  mov.exclusionAreasStep.push(fn)
}

const abs = (fb, dx, dy, dz) => new Vec3(fb.site.x + dx, fb.site.y + dy, fb.site.z + dz)
const blockAt = (bot, p) => { try { return bot.blockAt(p) } catch (_) { return null } }

// The field's crop cells: planted / mature / empty farmland (loaded only).
function fieldScan(bot, fb) {
  const farm = require('./farm')
  const out = { planted: 0, mature: 0, empty: 0, loaded: false }
  for (const c of blueprint.PLAN) {
    if (c.kind !== 'farmland') continue
    const soil = blockAt(bot, abs(fb, c.dx, c.dy, c.dz))
    const up = blockAt(bot, abs(fb, c.dx, c.dy + 1, c.dz))
    if (!soil || !up) continue
    out.loaded = true
    if (CROP_NAMES.has(up.name)) { out.planted++; if (farm.isMatureCrop(up)) out.mature++ } else if (soil.name === 'farmland' && (up.name === 'air' || up.name === 'cave_air')) out.empty++
  }
  return out
}

function cropLine(bot, fb, now) {
  if (now - (fb.cropLoggedAt || 0) < CROP_LOG_MS) return
  fb.cropLoggedAt = now
  const s = fieldScan(bot, fb)
  console.log(`farm crop planted=${s.planted} mature=${s.mature} harvested=${fb.harvested | 0} hay=${fb.hay | 0}`)
}

const walk = pen.walk // lives in pen.js (no require cycle)

// qphv.4 upkeep. Gate state: 'open' | 'shut' | '?' (unloaded / not a gate).
const { GATE, FIELD_GATE, fieldStance, standable, penX } = require('../farm-plan')
function gateState(bot, fb, g) {
  const b = blockAt(bot, abs(fb, penX(fb, g.dx), 0, g.dz))
  if (!b || !require('../doors').isHandGate(b.name)) return '?'
  return require('./util').doorOpen(b) ? 'open' : 'shut'
}
const CENSUS_NEAR = 32 // within animal tracking range of the whole pen
const ringDue = (fb) => !!fb.ringRetryAt && Date.now() >= fb.ringRetryAt && (fb.gapKeys || []).some((k) => /\/(fence|gate)$/.test(k))
const fieldGateDue =(bot, fb) => gateState(bot, fb, FIELD_GATE) === 'open' && Date.now() >= ((fb.fieldGate && fb.fieldGate.shutRetryAt) || 0)

// The field gate left open (a player, a preempted step): shut it with pen.js's routine.
function fieldGate(bot, ctx, fb) {
  const s = fb.fieldGate || (fb.fieldGate = {})
  const now = Date.now()
  if (!s.shut && fieldGateDue(bot, fb)) s.shut = { tries: 0, at: 0 }
  if (!s.shut) return false
  const gate = { pos: abs(fb, FIELD_GATE.dx, 0, FIELD_GATE.dz), out: abs(fb, FIELD_GATE.dx, 0, FIELD_GATE.dz - 2), name: 'field' }
  return pen.shutStep(bot, ctx, fb, s, now, gate) // a failed pass holds the gate SHUT_RETRY_MS (pen.js)
}

// A remote upkeep pass cannot spend the hourly retry. Only a readable
// repair (or a peer's completed cell) wakes this step when we get close.
function dueSoil(bot, fb, plan) {
  if (!fb.soilRetryAt || Date.now() < fb.soilRetryAt || dry(fb) || fb.soilRetry) return
  const water = plan.find(c => c.kind === 'water')
  for (const key of fb.gapKeys || []) {
    if (!key.endsWith('/farmland')) continue
    const i = plan.findIndex(c => cellKey(fb, c) === key)
    if (i < 0) continue
    const cell = plan[i]
    if (build.cellDone(bot, fb, cell)) return { i, key, done: true }
    const p = abs(fb, cell.dx, cell.dy, cell.dz)
    // A persisted farmland skip also suppresses the builder's missing soil pass.
    // Only reopen an empty cell with dirt on hand, never start a supply trip.
    const empty = () => ['air', 'cave_air'].includes(blockAt(bot, p)?.name)
    const cap = empty()
    const canCap = () => cap && empty() && countItems(bot, n => n === 'dirt') > 0 &&
      countItems(bot, n => n.endsWith('_hoe')) > 0 && build.findRef(bot, p, { excludeTop: true }) &&
      fieldStance(fb, p, s => standable(bot, s))
    const ready = () => (['dirt', 'grass_block'].includes(blockAt(bot, p)?.name) ||
      canCap()) &&
      ['air', 'cave_air'].includes(blockAt(bot, p.offset(0, 1, 0))?.name) && water && build.cellDone(bot, fb, water)
    if (ready()) return { i, cell, key, p, ready }
  }
}

function retrySoil(bot, view, fb, plan) {
  const now = Date.now()
  if (!fb.soilRetryAt) fb.soilRetryAt = now + RING_RETRY_MS
  const due = dueSoil(bot, fb, plan)
  if (!due) return
  const { i, cell, key, p, ready } = due
  view.buildSkip = (view.buildSkip || []).filter(j => j !== i)
  fb.gapKeys = fb.gapKeys.filter(k => k !== key)
  if (due.done) return
  // Keep the persisted gap until verified. A miss goes to the back.
  fb.gapKeys.push(key)
  fb.soilRetryAt = now + RING_RETRY_MS
  const safe = () => view.farmBuild === fb && !view.paused && Date.now() < now + DWELL_GAP_MS && ready()
  fb.soilRetry = { cell, key, p, safe }
  if (fb.dwell) delete fb.dwell[key]
  view.buildGoalIdx = -1
  console.log(`farm upkeep soil retry cell=${key}`)
}

// Fence/gate gaps go back to the builder hourly (the h0lo.61 water mechanism: drop the
// key and the skip, loadedOwed requeues it); a full barn chest is tried again too.
function ringRetry(view, fb, plan, now) {
  if (!fb.ringRetryAt) { fb.ringRetryAt = now + RING_RETRY_MS; return }
  if (now < fb.ringRetryAt) return
  fb.ringRetryAt = now + RING_RETRY_MS
  fb.storeFull = false
  const ring = new Set()
  plan.forEach((c, i) => { if ((c.kind === 'fence' || c.kind === 'gate') && (fb.gapKeys || []).includes(cellKey(fb, c))) ring.add(i) })
  if (!ring.size) return
  const keys = new Set([...ring].map((i) => cellKey(fb, plan[i])))
  fb.gapKeys = fb.gapKeys.filter((k) => !keys.has(k))
  view.buildSkip = (view.buildSkip || []).filter((i) => !ring.has(i))
  console.log(`farm upkeep ring retry cells=${ring.size} gaps=${fb.gapKeys.length}`)
}

// One upkeep line on the crop-line cadence; a census drop behind a shut pen gate is logged once.
function upkeepLine(bot, fb, now) {
  if (now - (fb.upkeepLoggedAt || 0) < CROP_LOG_MS) return
  fb.upkeepLoggedAt = now
  // animals far off are untracked while the pen blocks still read: only a near census counts
  const me = bot.entity && bot.entity.position
  const near = me && Math.hypot(me.x - fb.site.x - penX(fb, GATE.dx), me.z - fb.site.z - 4) <= CENSUS_NEAR
  const c = near ? pen.census(bot, fb) : null
  const gp = gateState(bot, fb, GATE)
  const gaps = (fb.gapKeys || []).length
  const by = c ? Object.entries(c.by).map(([k, v]) => ` ${k}=${v}`).join('') : ''
  console.log(`farm upkeep animals=${c ? c.in : '?'}${by} gatePen=${gp} gateField=${fb.pasture ? '-' : gateState(bot, fb, FIELD_GATE)} gaps=${gaps} hay=${fb.hay | 0}`)
  if (!c) return
  if (fb.animals != null && c.in < fb.animals && gp === 'shut') console.log(`farm upkeep animals lost was=${fb.animals} now=${c.in} gaps=${gaps}`)
  fb.animals = c.in
}

// Owner view (chat 'build farm' on a built farm): last census, open gates, gaps.
function upkeepStatus(bot, fb) {
  const st = (fb.pasture ? [GATE] : [GATE, FIELD_GATE]).map((g) => gateState(bot, fb, g))
  const open = st.includes('?') ? '?' : st.filter((x) => x === 'open').length
  return `${fb.animals != null ? `, animals ${fb.animals}` : ''}, open gates ${open}, gaps ${(fb.gapKeys || []).length}`
}

// h0lo.63: one sweep per built farm (per process) of stray throwaway blocks
// within 2 of the fence ring — v2 scaffold left from stepping over the fence
// before h0lo.62. Only bare tops (air above) at or above the farm floor and
// off the plan: natural surface is grass, so a hill is never cut. Returns
// true while it works (walks or digs), false once done.
const SWEEP_NAMES = new Set(['dirt', 'cobblestone', 'netherrack', 'cobbled_deepslate', 'stone'])
function fenceStrays(bot, fb) {
  const ring = blueprint.PLAN.filter((c) => c.kind === 'fence' || c.kind === 'gate')
  const plan = new Set(blueprint.PLAN.map((c) => `${c.dx},${c.dy},${c.dz}`))
  const out = new Map()
  for (const r of ring) {
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = 0; dy <= 1; dy++) {
      const x = r.dx + dx, z = r.dz + dz, k = `${x},${dy},${z}`
      if (out.has(k) || plan.has(k)) continue
      const b = blockAt(bot, abs(fb, x, dy, z))
      const up = blockAt(bot, abs(fb, x, dy + 1, z))
      if (b && up && SWEEP_NAMES.has(b.name) && (up.name === 'air' || up.name === 'cave_air')) out.set(k, { x, y: dy, z, name: b.name })
    }
  }
  return [...out.values()]
}
function fenceSweep(bot, ctx, fb) {
  // the whole ring (box +2) must be read: a partial scan would mark unread strays swept
  const corners = [[-2, -2], [blueprint.W + 1, -2], [-2, blueprint.D + 1], [blueprint.W + 1, blueprint.D + 1]]
  if (fb.fenceSwept || corners.some(([x, z]) => !blockAt(bot, abs(fb, x, 0, z)))) return false
  if (fb.sweepDig) return true
  if (!fb.sweepList) {
    fb.sweepList = fenceStrays(bot, fb)
    console.log(`farm fence sweep strays=${fb.sweepList.length}`)
  }
  const c = fb.sweepList[0]
  if (!c) { fb.fenceSwept = true; fb.sweepList = null; return false }
  const p = abs(fb, c.x, c.y, c.z)
  const b = blockAt(bot, p)
  // a player's cobble path is default-denied (only natural dirt or our own placements pass)
  if (!b || b.name !== c.name || require('./util').denyReason(bot, b, ctx)) { fb.sweepList.shift(); return true }
  const w = walk(bot, fb, `farm-sweep-${c.x},${c.y},${c.z}`, p, 4)
  if (w === 'stuck') { console.log(`farm fence sweep skip ${p.x},${p.y},${p.z} unreachable`); fb.sweepList.shift(); return true }
  if (w) return true
  fb.sweepDig = true
  Promise.resolve().then(() => bot.dig(b)).then(
    () => console.log(`farm fence sweep dug ${c.name} at ${p.x},${p.y},${p.z}`),
    (e) => console.log(`farm fence sweep dig failed ${c.name} at ${p.x},${p.y},${p.z}: ${(e && e.message) || e}`),
  ).finally(() => { fb.sweepDig = false; if (fb.sweepList && fb.sweepList[0] === c) fb.sweepList.shift() })
  return true
}

// Keep the built farm. After a failed approach, let other work run until
// the next crop cycle or until another trip brings us back to the field.
function fieldHeld(bot, fb, now) {
  const miss = fb.fieldMiss
  if (!miss || now >= miss.until) return false
  const p = bot.entity?.position
  const w = abs(fb, blueprint.WATER.dx, 0, blueprint.WATER.dz)
  return !p || Math.hypot(p.x - w.x, p.y - w.y, p.z - w.z) > FIELD_NEAR
}

// One crop tick on the built farm: bread for food recovery, the wheat
// surplus as hay_block into the barn chest, seeds (chest, else farm's tuft
// leg), then the wheat 'farm' step on the field — harvest ripe crops,
// replant, plant empty farmland (trampled cells came back via own-dug).
function cropTick(bot, ctx, fb) {
  const now = Date.now()
  if (fieldHeld(bot, fb, now)) return stepDone(ctx) // an upkeep leg just finished
  cropLine(bot, fb, now)
  const n = (i) => countItems(bot, (x) => x === i)
  // The harvest itself can fund bread. Keep the two settle ticks and
  // seeded replant ahead of a chest walk during the farm's short grace.
  const f = ctx.farm
  if (f?.replantUntil > now && (f.busy || f.pendingPlant?.replant || (f.replant && n(f.replant.seed) > 0))) {
    return require('./farm')(bot, ctx)
  }
  const wheat = n('wheat')
  const bread = n('bread')
  if (bread < BREAD_KEEP && wheat >= 3) {
    const r = acquire(bot, ctx, 'bread', bread + Math.min(BREAD_KEEP - bread, Math.floor(wheat / 3)))
    if (r === 'running') return
  } else if (wheat >= HAY) {
    const r = acquire(bot, ctx, 'hay_block', n('hay_block') + Math.floor(wheat / HAY), [], ['hay_block'], false, false)
    if (r === 'running') return
  }
  if (n('hay_block') > 0 && !fb.storeFull && now >= (fb.storeRetryAt || 0)) {
    const at = abs(fb, 5, 0, 4) // the barn chest cell
    if (fb.storing) return
    const wb = walk(bot, fb, 'farm-barn', at, CHEST_REACH)
    if (wb === 'stuck') { fb.storeRetryAt = now + CROP_EVERY_MS; return } // crops go on; the chest is retried later
    if (wb) return
    fb.storing = true
    const stock = require('./stockpile')
    stock.rememberChests(ctx, [at])
    stock.depositToChest(bot, ctx, ['hay_block'], at).then(({ put }) => {
      fb.hay = (fb.hay | 0) + put
      if (put) console.log(`farm store hay_block=${put} chest=${at.x},${at.y},${at.z}`)
      else fb.storeFull = true // full or gone: hay stays in the pack until the next build pass
    }).catch(() => {}).finally(() => { fb.storing = false; fb.walkKey = null })
    return
  }
  if (!SEED_NAMES.some((s) => n(s) > 0) && fromChest(bot, ctx, SEED_NAMES, 16) === 'running') return
  const w = abs(fb, blueprint.WATER.dx, 0, blueprint.WATER.dz)
  const fpl = require('../farm-plan')
  // Try each stand outside the fence before revisiting the oldest miss.
  const missed = fb.fieldMiss?.stands || []
  const fresh = (s) => !missed.some((m) => m.x === s.x && m.z === s.z) && fpl.standable(bot, s)
  const st = fpl.fieldStance(fb, w, fresh, 5) || missed.find((s) => fpl.standable(bot, s))
  const center = st ? new Vec3(st.x, st.y, st.z) : w
  // h0lo.33: a farm leg mid-walk (a tuft off the field) or a drop pickup finishes before the field pull
  const away = (ctx.farm?.walkKey || require('../loot').active(ctx)) && now - (fb.cropAt || 0) < 60000
  const wf = away ? false : walk(bot, fb, 'farm-field', center, FIELD_NEAR, st ? 1 : 2)
  if (wf === true) return
  // 'stuck' close by: the farm step works the field from where the walk ended (its legs walk per
  // cell); far off it would farm elsewhere, so the step fails and the stall chooser re-picks
  const bp = bot.entity.position
  if (wf === 'stuck' && Math.hypot(bp.x - center.x, bp.z - center.z) > 2 * FIELD_NEAR) {
    console.log(`farm crop walk stuck dist=${Math.round(Math.hypot(bp.x - center.x, bp.z - center.z))}`)
    if (process.env.BOT_BODY === 'baritone') {
      const stands = st ? [...missed.filter((s) => s !== st), st] : missed
      // Four failed trips (one per side, or unread terrain): retry on
      // the hourly upkeep cadence unless another job brings us close.
      const trips = (fb.fieldMiss?.trips || 0) + 1
      fb.fieldMiss = { stands, trips, until: now + (trips >= 4 ? RING_RETRY_MS : CROP_EVERY_MS) }
    }
    stepFailed(ctx, 'cannot-reach-field')
    return
  }
  fb.walkKey = null
  if (!away) delete fb.fieldMiss
  fb.cropAt = now
  return require('./farm')(bot, ctx)
}

// Construction follows a 'build farm' order by day. Once built: the crop cycle when the field
// has work in sight (a missing cell, a ripe crop, empty farmland and
// seeds) or every CROP_EVERY_MS.
function feasible(facts, bot, ctx) {
  if (!facts || facts.time !== 'day' || !ctx || farmDeferred(ctx)) return false
  // An accepted house order suspends farm work until the house stands or
  // the owner explicitly orders a farm again. Keep the farm site intact.
  if (ctx.home?.ownerRequestedBuild && !ctx.home.built) return false
  const fb = ctx.farmBuild
  if (fb && fb.built) {
    if (!bot || !fb.site) return false
    guardField(bot, ctx)
    if (fb.pasture) return visitDue(bot, fb) || pen.ready(bot, fb) || ringDue(fb) || loadedOwed(bot, fb) >= 0
    if (pen.ready(bot, fb)) return true // qphv.3: an animal to bring in, or the pen gate to shut
    try { if ((fb.fieldGate && fb.fieldGate.shut) || fieldGateDue(bot, fb) || ringDue(fb) || dueSoil(bot, fb, blueprint.planFor(fb))) return true } catch (_) { /* unread */ }
    // h0lo.61: an unhydrated field has no crop cycle: only repairs and the hourly water retry
    if (dry(fb)) { try { return Date.now() >= (fb.dryRetryAt || 0) || loadedOwed(bot, fb) >= 0 } catch (_) { return false } }
    const now = Date.now()
    const held = fieldHeld(bot, fb, now)
    if (!held && now - (fb.cropAt || 0) >= CROP_EVERY_MS) return true
    try {
      if (loadedOwed(bot, fb) >= 0) return true
      if (held) return false
      const s = fieldScan(bot, fb)
      if (s.mature > 0) return true
      if (s.empty <= 0) return false
      // h0lo.33: no seeds -> grass in reach is the seed source (farm's tuft leg), not 'not feasible'
      return SEED_NAMES.some((i) => countItems(bot, (x) => x === i) > 0) || !!require('./farm').seedTuft(bot, ctx)
    } catch (_) { return false }
  }
  return authorized(fb)
}

// Planks per wood cell, sticks included (fence 4+1 per 3 -> 2, gate 2+2 -> 4, door 6 per 3 -> 2).
const WOOD_COST = { planks: 1, fence: 2, gate: 4, door: 2, chest: 8, table: 4 }
const WOOD_LOOK = 8 // h0lo.57: the next cells, not the whole farm
// h0lo.52/57: the unbuilt farm's next cells need more planks than the pack
// holds (planks + 4 per log, ready-made items first): it would only fail
// no-planks, so gather runs first (goal.js: farmbuild yields unless a held
// gather leaves the chest fallback).
function woodShort(facts, bot, ctx) {
  const fb = ctx && ctx.farmBuild
  if (!facts || fb?.pasture || (fb && fb.built) || !feasible(facts, bot, ctx)) return false
  try {
    const plan = build.blueprintFor(fb)
    const view = viewOf(ctx, fb)
    const seen = [...((fb.state && fb.state.buildSkip) || [])]
    const used = new Map()
    let need = 0
    for (let k = 0, i; k < WOOD_LOOK && (i = build.nextCellIdx(bot, fb, seen, view)) >= 0; k++) {
      seen.push(i)
      const c = plan[i]
      if (!build.cellLoaded(bot, fb, c)) break // unread may be laid: the builder walks there first
      if (!WOOD_COST[c.kind]) continue
      const u = used.get(c.kind) || 0
      if (c.kind !== 'planks' && countItems(bot, build.wantItem(c)) > u) used.set(c.kind, u + 1)
      else need += WOOD_COST[c.kind]
    }
    // sticks in the pack stand in for half a plank each (the stick share of fence/gate)
    const have = countItems(bot, (n) => n.endsWith('_planks')) + 4 * countItems(bot, (n) => /_(log|stem)$/.test(n)) + Math.floor(countItems(bot, (n) => n === 'stick') / 2)
    return need > have
  } catch (_) { return facts.planks === 0 && facts.logs === 0 } // no site yet: the barn is planks
}

// Gauge for the goal rate line: placed farm cells, or null with no farm.
function progressDone(bot, ctx) {
  const fb = ctx && ctx.farmBuild
  if (!fb || !fb.site || fb.built) return null
  try { return build.houseProgress(bot, { ...fb, kind: 'farm' }).done } catch (_) { return null }
}

module.exports = run
module.exports.run = run
module.exports.feasible = feasible
module.exports.flockReady = (bot, ctx) => visitDue(bot, ctx?.farmBuild) || pen.flockReady(bot, ctx?.farmBuild)
module.exports.woodShort = woodShort
module.exports.progressDone = progressDone
module.exports.viewOf = viewOf
module.exports.anchorOf = anchorOf
module.exports.fenceSweep = fenceSweep
module.exports.walk = walk
module.exports.upkeepStatus = upkeepStatus
module.exports.RING_RETRY_MS = RING_RETRY_MS
module.exports.visitDue = visitDue
