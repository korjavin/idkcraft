'use strict'

// castle: lay the castle blueprint (src/castle.js) cell by cell
// (idkcraft-g0z.2, design revision 2026-10-02).
//
// Input: ctx.castle = { site:{x,y,z}, rot, phase?, blocked? } — set by the
// order (g0z.3); tests set it directly. Progress is read from the WORLD in
// plan order (like build.js nextCellIdx), so only the site, rotation and
// the blocked map persist and a restart resumes for free.
//
// One tick = at most one async flight (ctx.placeInFlight / ctx.digInFlight,
// the seams build/flat/beds share). Castle-only executor: build.js keeps
// its own skip/refusal semantics; we reuse only its pure geometry
// (findRef, isReplaceable, PLACE_RANGE/PLACE_REACH, the cell budgets).
//
// Skip-and-continue (idkcraft-vmzq.27): a cell that refuses three times
// (or blows its tick budget, or hangs a flight) is BLOCKED with bounded
// exponential backoff in ctx.castle.blocked["<blueprintVersion>:<idx>"] =
// {tries, until}, and the build goes on past it — the rest lays at the
// normal rate while the hole waits out its backoff, then retries. Holes
// are reported in one chat line (sayHoles); retries are rare (BACKOFF_MAX_MS)
// and bounded (MAX_HOLE_TRIES, then the hole retires: still reported, no
// longer waited on, so the moat digs and the castle completes). Planned
// air/dig cells are enforced only before phase 'complete': afterwards the
// bot never clears what the owner puts inside. Laid castle blocks are
// protected for every executor (util.protectedReason + guardCastle below).

const Vec3 = require('vec3')
const crown = require('./castle-crown')
const grounds = require('./castle-yard')
const danger = require('../danger')
const { goals } = require('mineflayer-pathfinder')
const blueprint = require('../castle')
const animalExit = require('../castle-animal-exit')
const retry = require('../bridge/placement-retry')
const fleetCastle = require('../fleet-castle')
const capPermit = require('../fleet-cap-permit')
const buildOptions = require('../fleet-build-options')
const stoneStance = require('../fleet-stone-stance')
const accessRecord = require('../fleet-access-record')
const wallAccess = require('../fleet-wall-access')
const memory = require('../memory')
const farmPlan = require('../farm-plan')
const access = require('../reach')
const park = require('../castle-park') // dlpo: same-day park state (a leaf — no cycle)
const { SCAFFOLD_LOW, CASTLEFETCH_RETRY_MS } = require('../budget') // oqul.11: was a deferred equip.js read
const build = require('./build')
const flat = require('./flat')
const { playerAbove } = require('../cell-occupancy')
const postLift = require('./castle-post-lift')
const toolPrep = require('./toolprep')
const cellRecovery = require('./castlerecovery')
const { stuckDeny, relay, structureOwner, protectedReason, denyReason, logDeny, CLEAR_FLORA, NATURAL_SOLID, castleProtects, castleClears, RELOCATE, isInteractRef, yardDigBan, isOwnPlaced } = require('./util')
const { stepDone, stepFailed, stepGen, failReason, isFinished } = require('../step')
const body = require('../body')
const worker = require('../worker')
const enclosed = require('../enclosed')

const STRIKES = 3
const BACKOFF_BASE_MS = 30000
const BACKOFF_MAX_MS = 600000
// ponytail: the scan resumes from a cursor (the first undone cell); a full
// rescan from 0 every 30 s repairs cells mobs/players broke below it.
const FULL_RESCAN_MS = 30000
const PEND_MS = 3000
// Site danger (prod 2026-11-15 bot3: ~90 cells blown in 3 min, deaths at
// the site by day): a lost cell or a hostile in the site box stamps
// ctx.castleDangerAt; while fresh, layable torch cells go first.
const DANGER_MS = 10 * 60 * 1000
const DANGER_R = 24
const CASTLE_AWAY_MS = 5 * 60 * 1000 // idkcraft-akze: no scan for this long = the bot was away (unloaded); the high-water re-baselines on return instead of logging the away knock as regress
const DIG_APPROACH = 2 // GoalNear range: stops inside REACH_DIG (flat round-2 lesson)
const SIDESTEPS = [[1, 0], [0, 1], [-1, 0], [0, -1]]
const AIR = new Set(['air', 'cave_air', 'void_air'])
const FLEET_TOP_WOOD = new Set(['planks', 'frame'])

const ITEM = {
  stone: blueprint.isStone, // vmzq.38: the one castle-stone set (variants too)
  planks: (n) => n.endsWith('_planks'),
  door: (n) => n.endsWith('_door') && n !== 'iron_door', // iron needs redstone
  torch: (n) => n === 'torch',
  fence: (n) => n.endsWith('_fence') && n !== 'nether_brick_fence', // g0z.4 sourcing; g0z.11 plans it
  frame: (n) => n.endsWith('_log'), // v2 Fachwerk beams (castle.matches)
  chest: (n) => n === 'chest', // v2 storeroom chest
  stairs: (n) => n.endsWith('_stairs'), // v3 steps (g0z.47): one material, cobble stairs
  pane: (n) => blueprint.matches('pane', n), // g0z.31 decor: window panes (chest-supplied)
  banner: (n) => blueprint.matches('banner', n), // g0z.32 decor: gate banners (chest-only, never crafted)
  bookshelf: (n) => blueprint.matches('bookshelf', n), // g0z.49 decor: attic shelves (chest books, crafted)
  enchanting_table: (n) => blueprint.matches('enchanting_table', n), // 0dbg decor: attic table (finished or chest mats + table craft)
  blast_furnace: (n) => blueprint.matches('blast_furnace', n), // g0z.50 decor: kitchen blast furnace (chest, else crafted)
  gate: (n) => blueprint.matches('gate', n), // g0z.46 decor: the fence-ring gate (chest, else crafted from wood)
  ...Object.fromEntries(Object.keys(blueprint.LIGHTHOUSE_MATERIALS).map((kind) =>
    [kind, (name) => blueprint.matches(kind, name) && name !== 'wall_torch'])),
}

// Project-material reservation (g0z.3 design): the castle never lays the
// bot's scaffold/tool stone (equip's SCAFFOLD_LOW mark — below it equip
// would dig the same blocks back) nor the last planks a stick craft needs.
// Walk buffer (idkcraft-vmzq.31, revmux 02 core-1): the stone reserve is
// one shelter pillar over the equip trigger — past the dirt shield (dirt
// at zero) the walks spend the buffer before the kit reads empty, and
// below-16 equip refills. SCAFFOLD_LOW comes from budget.js (oqul.11)
// (SHELTER_RESERVE below is module-local, read at call
// time, so the forward reference is safe).
function reserveOf(kind) {
  kind = blueprint.LIGHTHOUSE_MATERIALS[kind]?.fallback || kind
  if (kind === 'stone') {
    try { return SCAFFOLD_LOW + SHELTER_RESERVE } catch (_) { return 24 }
  }
  return kind === 'planks' ? 2 : 0
}

// Items of the kind above the reserve (what the castle may spend).
function held(bot, kind) {
  const want = ITEM[kind]
  if (!want) return 0
  let n = 0
  try {
    for (const it of bot.inventory.items() || []) {
      if (it && typeof it.name === 'string' && want(it.name)) n += typeof it.count === 'number' ? it.count : 1
    }
  } catch (_) { /* no inventory: none */ }
  return n
}
// Relocated box contents (vmzq.40) are the owner's, not castle material:
// with ctx, the carried stacks never count as usable.
function carried(ctx, kind) {
  const want = ITEM[kind]
  let n = 0
  for (const it of (ctx && ctx.castleCarry && ctx.castleCarry.items) || []) if (want(it.name)) n += it.count
  return n
}
// need: the kind's remaining open cells. A reserve never blocks the last
// cells: when the stock covers them, up to need of it is spendable.
function usable(bot, kind, ctx, need = 0) {
  const base = held(bot, kind) - carried(ctx, kind)
  const fallback = blueprint.LIGHTHOUSE_MATERIALS[kind]?.fallback
  // h0lo.37: a failing castlefetch cannot refill the walk buffer, so the
  // castle lays carried stone down to the shelter pillar instead of idling no-stone.
  const sf = (kind === 'stone' || fallback === 'stone') && ctx?.stepFail?.castlefetch
  const fetchDown = !!sf?.kinds?.[kind] && /unreachable|no-stance/.test(failReason(sf.status) || '')
  const reserve = fetchDown ? SHELTER_RESERVE : reserveOf(kind)
  const shared = fallback && reserve > 0 ? Math.max(0, held(bot, fallback) - carried(ctx, fallback)) : base
  const spare = Math.max(0, base - Math.min(reserve, shared))
  return need > 0 && base >= need ? Math.max(spare, need) : spare
}

// Item -> material kind (g0z.45: the stockpile's generic decor keep): the
// first ITEM matcher that takes the name, or null.
function kindOf(name) {
  if (typeof name !== 'string') return null
  for (const kind of Object.keys(ITEM)) {
    if (blueprint.LIGHTHOUSE_MATERIALS[kind]) continue
    try { if (ITEM[kind](name)) return kind } catch (_) { /* next */ }
  }
  return null
}

// Birch first (g0z.4: the Fachwerk infill prefers light wood), else any.
function materialPreference(kind, name) {
  const choices = blueprint.LIGHTHOUSE_MATERIALS[kind]?.preferred ||
    (kind === 'stone' ? blueprint.LIGHTHOUSE_MATERIALS.white_stripe.preferred : blueprint.LIGHTHOUSE_MATERIALS.red_stripe.preferred)
  const i = choices.indexOf(name)
  return i < 0 ? 0 : choices.length - i
}

function findItem(bot, kind, ctx) {
  const want = ITEM[kind]
  const tower = !!ctx?.castle && blueprint.isLighthouse(ctx.castle.blueprintVersion)
  const cw = ctx && ctx.castleWord
  const need = cw && cw.kind === kind && typeof cw.left === 'number' ? cw.left : 0
  if (!want || usable(bot, kind, ctx, need) <= 0) return null
  let any = null
  let best = -1
  try {
    for (const it of bot.inventory.items() || []) {
      if (!it || typeof it.name !== 'string' || !want(it.name)) continue
      if (!tower && it.name.startsWith('birch_')) return it
      const score = tower || (kind === 'lamp' && typeof bot.buildCells === 'function') ? materialPreference(kind, it.name) : 0
      if (score > best) { any = it; best = score }
    }
  } catch (_) { /* no inventory: no item */ }
  return any
}

// Night-shelter dirt floor (idkcraft-vmzq.31): the castle never spends the
// last SHELTER_RESERVE dirt. Dirt is the shield for the cobble store:
// body.js keeps cobble walk-proof while any dirt is held, so the cobble
// (the laying reserve plus the night pillar fuel) survives the walks, and
// fetch-leg spoil refills the dirt the walks do spend (below-16 equip
// refills it too; at zero dirt past the topsoil the buffer above is what
// stands between the walks and an empty kit). Prod
// run6 laid to the stone reserve, pillared the rest away walking, and the
// night shelter pillar failed with an empty kit. Counting cobble toward
// the floor would not hold it: cobble at the reserve reads as savings
// while the dirt drains to zero, and zero dirt unlocks cobble walking
// (revmux 01 core-1) — so the floor counts dirt only. Shelter and recover
// spend the floor freely.
const SHELTER_RESERVE = 8
function dirtOnHand(bot) {
  let n = 0
  try {
    for (const it of bot.inventory.items() || []) {
      if (it && it.name === 'dirt') n += typeof it.count === 'number' ? it.count : 1
    }
  } catch (_) { /* no inventory: none */ }
  return n
}

// Prep fill (g0z.16): castle stone above the reserve, else dirt (the cut
// spoil of a grass hill) — but never the dirt floor above.
function fillItem(bot, ctx) {
  const s = findItem(bot, 'stone', ctx)
  if (s) return s
  if (dirtOnHand(bot) <= SHELTER_RESERVE) return null
  try { return (bot.inventory.items() || []).find((it) => it && it.name === 'dirt') || null } catch (_) { return null }
}

function nameAt(bot, c) {
  try {
    const b = bot.blockAt(new Vec3(c.x, c.y, c.z))
    return b && typeof b.name === 'string' ? b.name : null
  } catch (_) { return null }
}

// Block state sibling of nameAt (g0z.47 stairs): name plus the facing/half
// the stair verification needs. Null when the cell is unreadable.
function stateAt(bot, c) {
  try {
    const b = bot.blockAt(new Vec3(c.x, c.y, c.z))
    if (!b || typeof b.name !== 'string') return null
    let props = null
    try { props = typeof b.getProperties === 'function' ? b.getProperties() : null } catch (_) { props = null }
    return { name: b.name, facing: props && props.facing, half: props && props.half }
  } catch (_) { return null }
}

// Entrance apron stance (blueprint ENTRANCE) in world coords for the site.
function entrance(st) {
  const bp = blueprint.blueprintOf(st.blueprintVersion)
  const e = blueprint.rotatePlan([{ ...bp.ENTRANCE, kind: 'air' }], st.rot | 0, bp.version)[0]
  return { x: st.site.x + e.dx, y: st.site.y + e.dy, z: st.site.z + e.dz }
}

// The Gothic apron is six blocks outside the door. Keep the usual
// two-block working distance without moving the shared entrance.
function doorStance(st, c) {
  const e = entrance(st)
  if (st.blueprintVersion !== 200006) return e
  return { x: c.x + 2 * Math.sign(e.x - c.x), y: e.y, z: c.z + 2 * Math.sign(e.z - c.z) }
}

// Door sill (idkcraft-lqgo, the house z591 rule): on the v2 body the block
// under the gate door is never natural ground. groundCell guards that dirt
// from the v1 pathfinder only — Baritone break bans are names (body.js
// castle guard), and a v2 mining leg broke it from below: the door popped.
// Off-plan (the PLAN stays frozen), idx SILL_IDX: a natural sill (laid rock
// excepted, build.SILL_KEEP — it is banned too) or a hole is swapped for
// planks, which v2 hard-bans; the door pops once and is re-laid. It goes
// ahead of the picked plan cell once planks are on hand, the door is next
// or the castle is complete (sillFirst), so a fresh build never fetches
// planks ahead of its stone. Per-cell path only (never the builder batch).
const SILL_IDX = 4000000
function sillOf(st) {
  const bp = blueprint.blueprintOf(st.blueprintVersion)
  const d = blueprint.rotatePlan([{ ...bp.DOOR, kind: 'door' }], st.rot | 0, bp.version)[0]
  return { x: st.site.x + d.dx, y: st.site.y + d.dy - 1, z: st.site.z + d.dz, kind: 'planks', dy: d.dy - 1, idx: SILL_IDX, sill: true }
}
function sillFirst(bot, ctx, st, next, now) {
  if (process.env.BOT_BODY !== 'baritone' || st.phase === 'prep') return null
  const c = sillOf(st)
  const n = nameAt(bot, c)
  if (n == null || done(bot, c) || placementDeferred(bot, c)) return null // unreadable: never owed off site
  const b = (st.blocked || {})[bkey(st, c.idx)]
  if (b && (b.retired || b.until > now)) return null
  return st.phase === 'complete' || !next || next.kind === 'door' || usable(bot, 'planks', ctx) > 0 ? c : null
}

function done(bot, c) {
  if (c.prep) return prepDone(bot, c)
  if (c.sill) {
    const n = nameAt(bot, c)
    return n != null && !AIR.has(n) && n !== 'water' && !build.isReplaceable(n) && !(NATURAL_SOLID.has(n) && !build.SILL_KEEP.has(n))
  }
  if (c.kind === 'gate' && c.face) {
    const st = stateAt(bot, c)
    return blueprint.matches('gate', st?.name) && !blueprint.sidewaysGate(c.face, st.facing)
  }
  if (c.kind === 'stairs' && c.face) {
    const st = stateAt(bot, c)
    if (!st || !blueprint.matches('stairs', st.name)) return false
    return st.facing === blueprint.faceName(c.face) && st.half === 'bottom'
  }
  const name = nameAt(bot, c)
  if (c.kind === 'torch' && name?.endsWith('_carpet')) return !!require('../wall-light').wallLight(bot, c)
  return blueprint.matches(c.kind, name) || (c.windowPane === true && blueprint.matches('pane', name))
}

// h0lo.21: open wood cells left in the whole blueprint (cached 30 s on ctx),
// so a stone phase can stock wood ahead (goal-options stock-ahead gate).
// n: plank-equivalents (a frame cell needs a whole log = 4); logs: frame cells.
// shortcut: other wood cells count one plank (doors/chests cost more), upgrade if stocking runs short.
const WOOD_AHEAD_KINDS = ['planks', 'door', 'fence', 'chest', 'frame'] // goal-options WOOD_FETCH_KINDS
function woodAhead(bot, ctx, st, now) {
  const c = ctx.castleWoodAhead
  if (c && c.st === st && now - c.at < 30000) return
  let n = 0
  let logs = 0
  try {
    for (const o of blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells) {
      if (!WOOD_AHEAD_KINDS.includes(o.kind) || done(bot, o)) continue
      if (o.kind === 'frame') { logs++; n += 4 } else n++
    }
  } catch (_) { n = 0; logs = 0 }
  ctx.castleWoodAhead = { st, at: now, n, logs }
}

function fleetWorking(bot, ctx, st) {
  return ctx.castle === st && !ctx.paused && !st.parked && fleetCastle.isCurrent(bot, st)
}

function activeFlight(bot, ctx, st, token) {
  return live(ctx, token) && (!st.fleetProject || fleetWorking(bot, ctx, st))
}

function placementDeferred(bot, c) {
  if ((typeof bot.buildCells !== 'function' && process.env.BOT_BODY !== 'baritone') || clearing(c)) return false
  if (c.kind !== 'torch' && c.kind !== 'lamp' && !retry.tracked(bot, c)) return false
  const name = nameAt(bot, c)
  const item = c.kind === 'lamp' && name === 'water' ? findItem(bot, c.kind)?.name : c.kind
  return retry.deferred(bot, c, item, name)
}

function openForPlace(bot, c) {
  const name = nameAt(bot, c)
  return (AIR.has(name) || name === 'water') && !placementDeferred(bot, c) && !flat.cellOccupied(bot, c.x, c.y, c.z)
}

// A vertical slit in an otherwise finished wall has its own support
// on each course. A retired bottom cell must not strand the whole column.
function galleryPatch(bot, st, at, c) {
  if (!st?.fleetProject || st.blueprintVersion !== 200006 || c.kind !== 'stone' ||
      !st.progress?.total || st.progress.total - st.progress.done > BATCH) return false
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => {
    const side = at.get(`${c.x + dx},${c.y},${c.z + dz}`)
    return side?.kind === 'stone' && done(bot, side)
  }) && !!galleryStance(bot, st, c, 'place')
}

function missingPlanFloor(bot, at, c, st) {
  const below = at.get(`${c.x},${c.y - 1},${c.z}`)
  if (!below || !blueprint.isPlaceTarget(below.kind) || done(bot, below)) return null
  return galleryPatch(bot, st, at, c) ? null : below
}

// Fleet candidates are individual placements. Leave an open dependent out
// of the scan so its floor's own fetch, backoff or retirement drives work.
// Keep obstructions on the guarded dig path and unloaded sites walkable.
function waitsForFloor(bot, st, c) {
  if (!st.fleetProject || c.prep || !builderKind(c.kind)) return false
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  if (!missingPlanFloor(bot, at, c, st)) return false
  const name = nameAt(bot, c)
  return AIR.has(name) || name === 'water'
}

function fleetCanPlace(bot, ctx, st, c, ref, token, independent) {
  if (!activeFlight(bot, ctx, st, token) || accessRecord.protects(bot, st, c)) return false
  if (c.prep === 'fill' && flat.cellOccupiedByMob(bot, c.x, c.y, c.z)) return false
  if (independent && (c.kind === 'planks' || c.kind === 'fence') && !ITEM[c.kind](bot.heldItem?.name || '')) return false
  if (!(independent ? independent() : openForPlace(bot, c))) return false
  if (nameAt(bot, ref.position) !== ref.name) return false
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  return c.prep || !builderKind(c.kind) || !missingPlanFloor(bot, at, c, st)
}
function clearing(c) { return !blueprint.isPlaceTarget(c.kind) }
// Gauge cells (vmzq.55): place cells plus the moat 'dig' cells, so the
// task clock sees digging. Keep-clear 'air' cells stay out (they start
// done; counting them only inflates).
function gauged(c) { return !clearing(c) || c.kind === 'dig' }
function ver(st) { return blueprint.blueprintOf(st && st.blueprintVersion).version }
function bkey(st, idx) { return `${ver(st)}:${idx}` }
function backoffMs(tries) { return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (tries - 1)) }
// Bounded retry (vmzq.27 revmux 01): after this many blocks the hole
// retires — still listed by holesOf, never picked or waited on — so a
// permanent hole (protected log, kept chest) finishes as a reported gap
// instead of holding the moat and 'complete' forever. ~35 min of rare
// retries first (backoffs 30s..600s), covering a play session in which the
// owner might clear the cell. Rebuild (cancel + build) un-retires.
// Bounded retry (vmzq.27 revmux 01): after this many blocks the hole
// (see blockCell) retires.
const MAX_HOLE_TRIES = 8
// Protected cells (idkcraft-v0vy): a 'protected' deny (an owner's bed or
// build in the cell, a guarded block) never heals — no stance, tool or
// backfill changes it. Three consecutive protected blocks retire the cell
// permanently (RETIRED_PERMANENT_RE below, never re-armed), so the castle
// completes with a reported gap instead of re-striking the cell every
// tidy window. A transient fail between protected ones breaks the streak
// and the cell keeps the ordinary 8-try ladder.
const PROTECTED_MAX_TRIES = 3
// Builder refusals (idkcraft-synq, revmux 01 core-3): a 'build-miss' block
// means Baritone refused the cell in STRIKES consecutive batches with
// material on hand on the layer it was laying (strikeMisses). There is
// nothing a retry would heal that three refusals did not already test, so
// the cell retires on its first block — one build-miss line ever, still
// reported by holesOf/sayHoles; a rebuild (cancel + build) un-retires.
// 'build-miss-wide' is the batch-wide wedge fallback (revmux 03): not
// cell-specific, so it rides the ordinary 8-try ladder instead.
// Since 2026-11-16 a build-miss hands the cell to the per-cell path (other
// stand/face) and rides the ordinary ladder too.
const BUILD_MISS_TRIES = MAX_HOLE_TRIES
// Litter unreachable limit (idkcraft-qxql.16): scaffold clearing is best-effort.
// Three unreachable attempts retire the cell so the castle completes instead
// of looping on unreachable scaffold.
const LITTER_MAX_TRIES = 3
// A strike set bigger than this is a batch-wide wedge, not cell-specific
// evidence (revmux 03 core-1) — a wedged body refuses every cell alike.
const STRIKE_WIDE_CAP = 8

function bodyPos(bot) {
  const p = bot.entity && bot.entity.position
  return p && typeof p.x === 'number' ? p : null
}

// Kinds that burn (wood); stone/cobble/glass/stairs (cobble) do not.
const FLAMMABLE = new Set(['planks', 'fence', 'frame', 'door', 'gate', 'bookshelf', 'banner'])
function stripeKind(kind) { return kind === 'white_stripe' || kind === 'red_stripe' }
// The single-climber rule also applies when a sweep finds a stripe gap.
function leadStripeRepair(bot, st, c) {
  return st.phase === 'complete' && st.fleetProject && stripeKind(c.kind) &&
    blueprint.isLighthouse(st.blueprintVersion) && c.y >= st.site.y + 2 &&
    fleetCastle.memberIndex(bot) !== 0 && !inReach(bot, c)
}
function stripeBurns(name) { return /(?:_wool|_planks)$/.test(name) && !/^(?:warped|crimson)_/.test(name) }
// Lava within 3 blocks sideways, 3 below to 1 above a flammable cell: lava's
// random tick puts fire up to 2 sideways/2 up, and that fire lights its
// side neighbour, 3 sideways (vanilla LavaFluid.randomTick, b63u review).
function fireRiskNear(bot, c) {
  if (typeof bot.blockAt !== 'function') return false
  for (let dy = -3; dy <= 1; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        let b = null
        try { b = bot.blockAt(new Vec3(c.x + dx, c.y + dy, c.z + dz)) } catch (_) { b = null }
        if (b && (b.name === 'lava' || b.name === 'flowing_lava')) return true
      }
    }
  }
  return false
}
function lavaNear(bot, c) { return !!c && FLAMMABLE.has(c.kind) && fireRiskNear(bot, c) }

// The live access window (reach.js) was armed for this cell; litter reports its own outcome in upkeepLog.
function reachArmedFor(ctx, c) {
  const r = ctx.reachBuild
  return !!(r && c && r.x === c.x && r.y === c.y && r.z === c.z && upkeepKind(ctx.castle, c) !== 'litter')
}

function blockCell(ctx, st, c, why, now) {
  const k = bkey(st, c.idx)
  const e = st.blocked[k] || { tries: 0, until: 0 }
  e.tries++
  e.ever = (e.ever | 0) + 1 // lifetime strikes: requeue resets tries, never this
  e.until = now + backoffMs(e.tries)
  e.why = String(why)
  const goal = ctx.castleGoal
  if (why === 'unreachable' && ctx.lastPathStatus === 'noPath' && c.prep === 'obstruction' && goal && goal.obstructionIdx === c.idx) {
    e.failedLanding = [goal.x, goal.y, goal.z].join(',')
  }
  // Consecutive-protected streak (idkcraft-v0vy): only unbroken protected
  // evidence retires fast — a transient fail in between resets the streak.
  if (why === 'protected') e.prot = (e.prot | 0) + 1
  else delete e.prot
  // A batch-wide wedge hands the hole to the per-cell path for good: the
  // batch re-picked it after each backoff and the next wedge struck it
  // again (prod bot3 2026-11-13: 73 holes, 8 wedges -> retired unseen by
  // the per-cell stance logic). castleBuilderCells skips a wide hole.
  // A cell build-miss (place sent, no block) also goes per-cell: placeCell's
  // GoalPlaceBlock picks its own stand/face, on the ordinary ladder.
  if (why === 'build-miss-wide' || why === 'build-miss') e.wide = true
  // Bounded retry (revmux 01): the MAX_HOLE_TRIES-th block retires the
  // hole — still reported, never picked or waited on again. Builder
  // refusals retire faster (idkcraft-synq BUILD_MISS_TRIES above) and
  // protected cells faster still (PROTECTED_MAX_TRIES above), with a
  // permanent why the tidy return never re-arms. Litter unreachable
  // retires after LITTER_MAX_TRIES (idkcraft-qxql.16). Decor stays on the
  // standard retry ladder (revmux 01 core-2) so transient unreachability
  // never permanently drops decor. The tries>=MAX backstop
  // keeps the old invariant for mixed ladders that never streak.
  const isLitter = upkeepKind(st, c) === 'litter'
  const limit = why === 'build-miss'
    ? BUILD_MISS_TRIES
    : why === 'protected'
      ? PROTECTED_MAX_TRIES
      : (isLitter && (why === 'unreachable' || (st.fleetProject && why === 'in-reach-stall')))
        // h0lo.44 (prod bot5 on the deck: 46 litter fails, 50 s each): on the
        // shared site one unreachable retires it for this body only (per-bot
        // st.blocked); a bot on the open side still sweeps it.
        ? (st.fleetProject ? 1 : LITTER_MAX_TRIES)
        : MAX_HOLE_TRIES
  const n = why === 'protected' ? (e.prot | 0) : e.tries
  // Lava (owner 2026-11-12) is a world condition, not a failed lay: nothing is
  // placed while it waits, so it never retires — the capped backoff re-checks
  // and the cell lays once the lava is gone.
  if ((n >= limit || e.tries >= MAX_HOLE_TRIES) && !e.retired) { e.retired = true; e.retiredAt = now; if (!e.gapAt) e.gapAt = now } // gapAt survives requeue (h0lo.45)
  if (upkeepKind(st, c)) upkeepLog(ctx, st, c, `fail:${why}${e.retired ? ',retired' : ''}`)
  if (reachArmedFor(ctx, c)) access.done(ctx, c, `fail:${why}`, now) // h0lo.39: every cell kind closes its access window
  st.blocked[k] = e
  ctx.castleFails = null
  ctx.castleCell = null
  ctx.castleFar = null
  ctx.castleStance = null
  ctx.castleSelfOcc = null // each retry gets fresh stances (vmzq.53 revmux 01)
  ctx.castleGoalIdx = -1
  console.log(`castle blocked ${c.x} ${c.y} ${c.z} ${c.kind} (${why}) try ${e.tries}${e.retired ? ', retired' : `, retry in ${Math.round(backoffMs(e.tries) / 1000)}s`}`)
}

// Another player (never the bot itself: bot.players lists it, prod bot3
// litter fail:occupied riding its own scaffold down) in the cell.
function othersOnly(bot) {
  const out = {}
  for (const [k, p] of Object.entries((bot && bot.players) || {})) if (!(p && bot.entity && p.entity === bot.entity)) out[k] = p
  return { players: out }
}
// Someone stands in the cell: plan cells keep the strike ladder; an upkeep
// cell is best-effort, so it waits OCC_WAIT_MS without spending a try and
// the picker moves on to the next cell meanwhile.
const OCC_WAIT_MS = 15000
function occupied(ctx, st, c, now) {
  if (!upkeepKind(st, c)) { strike(ctx, st, c, 'occupied', now); return }
  pauseCell(ctx, st, c, now, 'occupied')
}

function pauseCell(ctx, st, c, now, why, delay = OCC_WAIT_MS) {
  const k = bkey(st, c.idx)
  const e = st.blocked[k] || (st.blocked[k] = { tries: 0, until: 0 })
  e.until = now + delay
  e.why = why
  ctx.castleUpkeep = null
  ctx.castleGoalIdx = -1
  ctx.castleFails = null
}

function strike(ctx, st, c, why, now) {
  const f = ctx.castleFails && ctx.castleFails.idx === c.idx ? ctx.castleFails : { idx: c.idx, n: 0 }
  f.n++
  ctx.castleFails = f
  if (f.n >= STRIKES) blockCell(ctx, st, c, why, now)
}

// Open holes (vmzq.27): on-plan cells with a blocked entry that haven't
// landed yet — active backoffs, expired ones awaiting their retry, and
// retired ones alike, so the set is stable across a retry gap and a
// retired hole stays reported after 'complete'. Off-plan entries (prep,
// litter) are best-effort and never listed. First-try no-ref stays
// unlisted (revmux 01): out-of-order attempts fail it transiently and heal
// on the first retry; a no-ref that survives to try 2 is listed.
function holesOf(bot, st, cells) {
  const out = []
  const bl = (st && st.blocked) || {}
  for (const k of Object.keys(bl)) {
    const [v, i] = k.split(':')
    if (Number(v) !== ver(st)) continue
    const c = cells[Number(i)]
    const e = bl[k]
    if (!c || !e || done(bot, c)) continue
    if (e.why === 'no-ref' && (e.tries || 0) < 2) continue
    out.push({ x: c.x, y: c.y, z: c.z, kind: c.kind, why: String(e.why || '?'), until: e.until, retired: !!e.retired })
  }
  return out.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z)
}

// Holes announcement (vmzq.27, g0z.23 core-1 shape): the status line (the
// 'castle' command shows it) and ONE chat line listing every hole. Called
// from castle() after every pick — while building past holes and while
// waiting on them — and from menuFact's waiting branch (decide() drops the
// castle step on the flip, so the executor's branch never runs in prod);
// the shared latch dedupes across both. Only a new cell (or a newly
// retired one) re-chats: a retry gap, a resolve and a why-change between
// retries all stay silent (revmux 01), the latch syncing either way.
// Owner 2026-11-14: status reads the build rate (cells/h over 30 min) from
// these samples; chat says each new 10% once (the first scan only baselines).
const RATE_WINDOW_MS = 30 * 60 * 1000
function castleMilestone(bot, ctx, done, total, now = Date.now()) {
  if (!(total > 0)) return
  const r = ctx.castleRate || (ctx.castleRate = [])
  if (!r.length || now - r[r.length - 1].at >= 60000) r.push({ at: now, done })
  while (r.length > 2 && now - r[1].at >= RATE_WINDOW_MS) r.shift()
  const tenth = Math.floor((done / total) * 10)
  if (typeof ctx.castleTenthSaid === 'number' && tenth > ctx.castleTenthSaid) {
    try { bot.chat(`${blueprint.nounOf(ctx.castle && ctx.castle.blueprintVersion)} ${tenth * 10}% built (${done}/${total})`) } catch (_) { /* chat best-effort */ }
  }
  if (typeof ctx.castleTenthSaid !== 'number' || tenth > ctx.castleTenthSaid) ctx.castleTenthSaid = tenth
}

// Cells per hour over the kept window, or null with under 5 min of samples.
function castleRate(ctx, now = Date.now()) {
  const r = ctx && ctx.castleRate
  if (!Array.isArray(r) || r.length < 2) return null
  const a = r[0]
  const b = r[r.length - 1]
  if (b.at - a.at < 5 * 60000) return null
  return Math.max(0, Math.round((b.done - a.done) * 3600000 / (b.at - a.at)))
}

// False when no open hole.
const HOLES_CHAT_MAX = 5
function sayHoles(bot, ctx, st, holes, now) {
  if (!holes.length) { ctx.castleBlockedSaid = null; return false }
  const toks = holes.map((h) => `${h.x},${h.y},${h.z}${h.retired ? 'R' : ''}`)
  const desc = (h) => `${h.x} ${h.y} ${h.z} (${h.kind}: ${h.why}${h.retired ? ', retired' : ''})`
  st.status = `holes: ${holes.map(desc).join(', ')}`
  const said = new Set(String(ctx.castleBlockedSaid || '').split('|').filter(Boolean))
  const fresh = toks.filter((t) => !said.has(t))
  ctx.castleBlockedSaid = toks.join('|')
  if (!fresh.length) return true
  const live = holes.filter((h) => !h.retired)
  const tail = live.length
    ? `, retry in ${Math.max(0, Math.round((Math.min(...live.map((h) => (typeof h.until === 'number' ? h.until : now))) - now) / 1000))}s`
    : ', no retries left'
  // qxql.26: chat names the first few (a 3087-char list got the bot kicked); st.status and the log keep them all.
  const tok = (h) => `${h.x},${h.y},${h.z}${h.retired ? 'R' : ''}`
  const fresh1 = new Set(fresh)
  const first = holes.length <= HOLES_CHAT_MAX ? holes : [...holes.filter((h) => fresh1.has(tok(h))), ...holes.filter((h) => !fresh1.has(tok(h)))] // cut: new holes first
  const shown = first.slice(0, HOLES_CHAT_MAX).map(desc).join(', ') + (holes.length > HOLES_CHAT_MAX ? ` and ${holes.length - HOLES_CHAT_MAX} more` : '')
  if (holes.length > HOLES_CHAT_MAX) console.log(`castle holes all ${holes.length}: ${holes.map(desc).join(', ')}`)
  let line = holes.length === 1 ? `castle: 1 hole at ${desc(holes[0])}${tail}` : `castle: ${holes.length} holes: ${shown}${tail}`
  const kept = [...new Set(holes.map((h) => /^kept-(.+)$/.exec(h.why)).filter(Boolean).map((m) => m[1]))]
  if (kept.length === 1 && holes.length === 1) line += ` — remove the ${kept[0]} there or say castle stop`
  else if (kept.length) line += ' — remove those blocks or say castle stop'
  console.log(line) // owner 2026-11-14: coordinate dumps go to the log, never chat
  return true
}

// Work order = plan order with the door deferred past every other place
// cell (revmux 01): the laid door is break-vetoed, so the doorway stays an
// open passage while the bot still needs the interior (A* opens wooden
// doors since idkcraft-6xno, but an unlaid doorway still beats a toggle per
// trip). Then the keep-clear cells, the moat digs (v2, g0z.6: the bridge
// deck is an ordinary place cell, so it exists before any dig) and the
// fence ring last. Indices stay plan indices (blocked keys).
// Torches (g0z.17) go after every other place cell, before the door: no
// cell leans on a torch, and a torch-none word (no coal for the craft)
// must never hold the stone and planks behind it.
const RANK = { torch: 0.5, lamp: 0.5, door: 1, air: 2, dig: 3, fence: 4, gate: 4 }
function rank(c) { return RANK[c.kind] || 0 }
// Interior work (g0z.6): an undone cell ranked before the moat. While one
// is left, no moat cell is dug, so the bot never has to cross a dug moat
// to finish the castle; later repairs cross the bridge, which is laid
// before any dig. Blocked holes never feed `inside` (revmux 01) — active
// or retired, the moat digs while they wait — and work order still
// sequences real interior work first.
function interior(c) { return rank(c) < RANK.dig }
let orderCache = null
function workOrder(cells, key) {
  if (orderCache && orderCache.key === key) return orderCache.order
  const order = cells.map((c) => c.idx).sort((a, b) => rank(cells[a]) - rank(cells[b]) || a - b)
  orderCache = { key, order }
  return order
}

// Torchless (g0z.17): with no torch on hand a torch cell steps aside —
// the moat and fence go on — and the door waits with it (A* never opens
// it, the torches still need the way in). Neither counts as interior work.
// Only when nothing else is workable does the torch cell come back, so the
// word reads torch-none and castlefetch retries.
function torchOwed(bot, c, owed) {
  if (c.kind === 'torch' || c.kind === 'lamp') return usable(bot, c.kind) <= 0
  return c.kind === 'door' && !!owed
}

// Nearest-first (neuc.57): the plan pairs opposite walls ([x,7],[x,19]),
// so plan order alone shuttles the bot across the castle per block. From
// the work-order cell at order[i], scan the rest of its run — same y, same
// rank, the next NEAR_WINDOW undone cells — and take the workable cell
// nearest the body. Workable = what pick() would take (no active/retired
// hole, torch on hand) plus, for a place cell, its material on hand (an
// unheld kind never pulls a fetch leg ahead of held work; none held keeps
// the plan cell, so the word is unchanged) and a laid neighbour to click
// (lay()'s support rule, read from the world). A run never crosses a y or
// rank change, so storey order (reach invariant), door deferral and the
// moat/fence ranks stand. Sticky: the last pick (keepIdx) keeps winning
// while it stays workable in the run, so the target never flaps mid-walk.
// Cells the body occupies never win (c0 stays the fallback).
// ponytail: up to ~7 blockAt per window cell per pick; shrink the window
// if it shows in the tick timer.
const NEAR_WINDOW = 64
const NEIGH6 = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
function supported(bot, c) {
  return NEIGH6.some(([a, b, d]) => {
    try {
      const k = bot.blockAt(new Vec3(c.x + a, c.y + b, c.z + d))
      return !!k && !AIR.has(k.name) && k.boundingBox !== 'empty'
    } catch (_) { return false }
  })
}
// h0lo.123: a local cache miss is pending work, including keep-clear cells.
// Far picks still drive the XZ site walk. Bound the executor's requests even
// on a large, entirely absent footprint. A new read always wins immediately.
const columnRequests = new WeakMap()
const COLUMN_BURST = 4
const COLUMN_RETRY_MS = 5000
function missingColumn(bot, st, now) {
  const distance = st.fleetProject ? siteDist(bot, st) : null
  if (distance == null || distance > SITE_WALK_DIST) return () => false
  let budget = COLUMN_BURST
  let requests
  if (now != null && typeof bot.prefetch === 'function') {
    requests = columnRequests.get(bot) || { pending: 0, retry: new Map() }
    columnRequests.set(bot, requests)
    for (const [key, until] of requests.retry) if (until <= now) requests.retry.delete(key)
  }
  return c => {
    if (nameAt(bot, c) != null) return false
    if (requests && budget && requests.pending < COLUMN_BURST) {
      const key = `${Math.floor(c.x / 16)},${Math.floor(c.z / 16)}`
      if (!requests.retry.has(key)) {
        budget--
        requests.retry.set(key, Infinity)
        requests.pending++
        const finish = () => {
          requests.pending--
          requests.retry.set(key, now + COLUMN_RETRY_MS)
        }
        try { Promise.resolve(bot.prefetch([c])).then(finish, finish) } catch (_) { finish() }
      }
    }
    return true
  }
}
function nearest(bot, ctx, st, cells, order, i, now, missing) {
  const c0 = cells[order[i]]
  const p = bodyPos(bot)
  const keepIdx = ctx && ctx.castleNearIdx
  if (!p || c0.idx === keepIdx) return c0
  const blocked = st.blocked || {}
  const held = (c) => clearing(c) || usable(bot, c.kind, ctx) > 0
  // A fresh prep peek after each sidestep otherwise selects the new floor
  // again. Prefer a nearby cut, retaining the lone floor for a guarded step.
  const d2 = (c) => (c.x + 0.5 - p.x) ** 2 + (c.y + 0.5 - p.y) ** 2 + (c.z + 0.5 - p.z) ** 2 +
    (c.kind === 'dig' && bot.supportsGuardedDig && flat.threatenedSelf(bot, c.x, c.y, c.z) ? 4 : 0)
  let best = held(c0) ? c0 : null
  let bd = best ? d2(c0) : Infinity
  for (let j = i + 1, seen = 0; j < order.length && seen < NEAR_WINDOW; j++) {
    const c = cells[order[j]]
    if (c.y !== c0.y || rank(c) !== rank(c0)) break
    if (done(bot, c)) continue
    seen++
    if (missing(c) || placementDeferred(bot, c) || leadStripeRepair(bot, st, c)) continue
    const b = blocked[bkey(st, c.idx)]
    if (b && (b.retired || b.until > now)) continue
    if (torchOwed(bot, c, null) || !held(c)) continue
    // The cell the body stands in is the nearest by construction, and
    // every lay into it starts with a sidestep (revmux 01).
    if (flat.cellOccupiedSelf(bot, c.x, c.y, c.z)) continue
    if (waitsForFloor(bot, st, c) || (!clearing(c) && !supported(bot, c))) continue
    if (c.idx === keepIdx) return c
    const d = d2(c)
    if (d < bd) { best = c; bd = d }
  }
  return best || c0
}

// Castle around a short kind (owner 2026-11-13: one missing material
// never stops the whole castle). A place cell whose kind is not on hand
// steps aside like a torchless torch; the scan lays every held cell past
// it. Once a short cell was skipped, a later cell must have a laid
// neighbour (lay()'s support rule), so nothing floats over the gap. Only
// with nothing layable does the short cell come back: the first whose
// kind no fetch holds (same-day park, dry leg, a fresh failed-kind hold),
// else the first, so the word and the no-<kind> fail name it as before.
function fetchHeld(ctx, kind, now) {
  try {
    if (park.isParked(ctx, kind) || dryKinds(ctx, now).has(kind)) return true
    const sf = ctx.stepFail && ctx.stepFail.castlefetch
    const e = sf && sf.kinds && sf.kinds[kind]
    const at = typeof e === 'number' ? e : (e && e.at)
    return typeof at === 'number' && now - at <= CASTLEFETCH_RETRY_MS
  } catch (_) { return false }
}
function shortOf(bot, ctx, c) { return !clearing(c) && usable(bot, c.kind, ctx) <= 0 }
// Flight gate (prod 2026-11-14: y81 slab cells 'unreachable' ~10 s each,
// Baritone exhausting 6M nodes on a #goto onto storey 2): an unlaid stair
// with none on hand leaves its flight a 2-high wall, so place cells
// STAIR_GATE+ above its lowest step are out of reach from the floor below.
// They wait like an unheld kind, so the short stair surfaces as the
// castlefetch word instead of the castle burning strikes on every cell.
const STAIR_GATE = 5
// A stairs fetch that failed in the last STAIR_RELEASE_MS opens the gate:
// the reachable cells lay meanwhile (prod 2026-11-14: 0 cells for 30 min).
const STAIR_RELEASE_MS = 10 * 60 * 1000
function stairGateY(bot, ctx, st, cells) {
  if (usable(bot, 'stairs', ctx) > 0) return Infinity
  if (fetchHeld(ctx, 'stairs', Date.now() - (STAIR_RELEASE_MS - CASTLEFETCH_RETRY_MS))) return Infinity
  let y = Infinity
  for (const c of cells) {
    if (c.kind !== 'stairs' || c.y >= y) continue
    const b = st.blocked && st.blocked[bkey(st, c.idx)]
    // A step struck STRIKES+ times stops gating (it may never lay; the rest goes on).
    if (b && (b.retired || b.tries >= STRIKES)) continue
    if (!done(bot, c)) y = c.y
  }
  return y + STAIR_GATE
}
function stairGated(c, gate) { return !clearing(c) && c.kind !== 'stairs' && c.y >= gate }
function keepShort(ctx, short, c, now) {
  return !short || (fetchHeld(ctx, short.kind, now) && !fetchHeld(ctx, c.kind, now)) ? c : short
}
function shortPick(ctx, short, owed, now) {
  return [short, owed].find((c) => c && !fetchHeld(ctx, c.kind, now)) || short || owed
}

// Next cell to work in work order, or why there is none.
function pick(bot, ctx, st, cells, key, now) {
  const order = workOrder(cells, key)
  const missing = missingColumn(bot, st, now)
  const complete = st.phase === 'complete'
  // Prune landed cells and stale-version entries. Blocked-active cells are
  // skipped below (vmzq.27 skip-and-continue) — no layer gate: the rest
  // lays while holes wait out their backoff.
  for (const k of Object.keys(st.blocked)) {
    const [v, i] = k.split(':')
    const c = cells[Number(i)] || decorOf(st, Number(i)) || bandOf(st, Number(i)) || boxOf(st, Number(i)) || fillOf(st, Number(i)) || darkOf(st, Number(i)) || (Number(i) === SILL_IDX ? sillOf(st) : null)
    // Off-plan entries (prep) live until they expire (g0z.14);
    // decor entries (g0z.31) live until laid, so a bad pane cell retires;
    // band and box litter entries and transit fills live until resolved, so
    // refusals escalate to retired instead of re-chasing every 30 s.
    if (Number(v) !== ver(st) || (c ? done(bot, c) : st.blocked[k].until <= now)) { delete st.blocked[k]; continue }
  }
  // Light the site first while it is dangerous: dark interior spawns mobs.
  // During Gothic repairs the dedicated roof-light pass already selects
  // a worker. Forcing every mason onto the same torch here disagrees
  // with peekPlan and turns a funded masonry job into scaffold cleanup.
  const roofCrew = complete && st.fleetProject && st.blueprintVersion === 200006
  if (!roofCrew && !manualActive(st, now) && typeof ctx.castleDangerAt === 'number' && now - ctx.castleDangerAt < DANGER_MS && usable(bot, 'torch', ctx) > 0) {
    for (const c of cells) {
      if (c.kind !== 'torch' || done(bot, c) || missing(c) || placementDeferred(bot, c)) continue
      const b = st.blocked[bkey(st, c.idx)]
      if (b && (b.retired || b.until > now)) continue
      if (!waitsForFloor(bot, st, c) && supported(bot, c)) return { idx: c.idx }
    }
  }
  let full = ctx.castleScanKey !== key || now - (ctx.castleScanAt || 0) >= FULL_RESCAN_MS
  for (;;) {
    if (full) { ctx.castleScanKey = key; ctx.castleScanAt = now }
    let first = -1
    let waiting = null
    let inside = false
    let owed = null
    let short = null
    let lighting = null
    const gate = stairGateY(bot, ctx, st, cells)
    for (let i = full ? 0 : (ctx.castleCursor | 0); i < order.length; i++) {
      const c = cells[order[i]]
      // The stairs relay (g0z.48) converts place cells only: a complete
      // castle's decor sits on plan air cells (glazed panes), and the moat
      // is dug — re-clearing them would strike 44 protected panes.
      if (clearing(c) && (complete || st.upgrade) && !(c.gateHead && blueprint.matches('fence', nameAt(bot, c)))) continue
      if (done(bot, c)) continue
      if (first < 0) first = i
      if (missing(c) || placementDeferred(bot, c) || leadStripeRepair(bot, st, c)) { waiting = waiting || c; continue }
      if (waitsForFloor(bot, st, c)) continue
      if (torchOwed(bot, c, owed)) {
        const bo = st.blocked[bkey(st, c.idx)]
        if (!bo || !bo.retired) owed = owed || c
        continue
      }
      // Holes never feed `inside` (revmux 01): retired cells pass through
      // silently, active ones wait — either way the moat digs past them.
      const b = st.blocked[bkey(st, c.idx)]
      if (b && b.retired) continue
      if (b && b.until > now) { waiting = waiting || c; continue }
      if (c.kind === 'dig' && inside) { waiting = waiting || c; continue }
      if (interior(c)) inside = true
      if (shortOf(bot, ctx, c)) { short = keepShort(ctx, short, c, now); continue }
      if (short && !clearing(c) && !supported(bot, c)) continue
      if (stairGated(c, gate)) continue
      if (stairWaits(bot, cells, c)) { waiting = waiting || c; continue }
      if (c.kind === 'torch' && manualActive(st, now)) { lighting ??= c; continue }
      ctx.castleCursor = first
      const n = nearest(bot, ctx, st, cells, order, i, now, missing)
      ctx.castleNearIdx = n.idx
      return { idx: n.idx }
    }
    ctx.castleCursor = first < 0 ? order.length : first
    if (first < 0 && !full) { full = true; continue } // confirm "all done" from 0
    const sp = lighting || shortPick(ctx, short, owed, now)
    if (sp) return { idx: sp.idx }
    return { idx: -1, waiting }
  }
}

const readUntimed = (_stage, read) => read()

// Read-only twin of pick() for the work arbiter (g0z.3): the next cell the
// executor would work now, or why there is none — same work order, skip
// and backoff, no cursor/scan/blocked-map writes. Full scan from 0.
// ponytail: O(plan) blockAt per decide; cache per tick if g0z.11's ~2000
// cells ever show in the tick timer.
function peek(bot, st, now, ctx, measure = readUntimed, missing = missingColumn(bot, st)) {
  const r = peekPlan(bot, st, now, ctx, measure, missing)
  const s = sillFirst(bot, ctx, st, r.cell, now)
  return s ? { cell: s, waiting: null, cells: r.cells } : r
}
function peekPlan(bot, st, now, ctx, measure, missing) {
  if (st.phase === 'prep') {
    const list = measure('prep_targets', () => prepTargets(bot, ctx, st, now))
    if (st.fleetProject) return measure('fleet_prep_choice', () => fleetPrepChoice(bot, ctx, st, list, now, measure))
    const bl = st.blocked || {}
    return { cell: list.find((c) => !done(bot, c) && !(bl[bkey(st, c.idx)] && bl[bkey(st, c.idx)].until > now)) || null, waiting: null, cells: list }
  }
  const { cells, key } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const blocked = st.blocked && typeof st.blocked === 'object' ? st.blocked : {}
  const complete = st.phase === 'complete'
  let waiting = null
  let inside = false
  let owed = null
  let short = null
  let lighting = null
  const order = workOrder(cells, key)
  const gate = stairGateY(bot, ctx, st, cells) // pick()'s flight gate: the word names the short stairs, not a gated planks cell
  for (let i = 0; i < order.length; i++) {
    const c = cells[order[i]]
    // Same relay skip as pick(): the arbiter's word never reads 'clear'
    // for a glazed window mid-upgrade.
    if (clearing(c) && (complete || st.upgrade) && !(c.gateHead && blueprint.matches('fence', nameAt(bot, c)))) continue
    if (done(bot, c)) continue
    if (missing(c) || placementDeferred(bot, c) || leadStripeRepair(bot, st, c)) { waiting = waiting || c; continue }
    if (waitsForFloor(bot, st, c)) continue
    if (torchOwed(bot, c, owed)) {
      const bo = blocked[bkey(st, c.idx)]
      if (!bo || !bo.retired) owed = owed || c
      continue
    }
    const b = blocked[bkey(st, c.idx)]
    if (b && b.retired) continue
    if (b && b.until > now) { waiting = waiting || c; continue }
    if (c.kind === 'dig' && inside) { waiting = waiting || c; continue }
    if (interior(c)) inside = true
    if (shortOf(bot, ctx, c)) { short = keepShort(ctx, short, c, now); continue }
    if (short && !clearing(c) && !supported(bot, c)) continue
    if (stairGated(c, gate)) continue
    if (stairWaits(bot, cells, c)) { waiting = waiting || c; continue }
    if (c.kind === 'torch' && manualActive(st, now)) { lighting ??= c; continue }
    return { cell: nearest(bot, ctx, st, cells, order, i, now, missing), waiting: null, cells }
  }
  const sp = lighting || shortPick(ctx, short, owed, now)
  return { cell: sp, waiting: sp ? null : waiting, cells }
}

// Site prep (g0z.5, phase 'prep'): the order-time check (siteCheck) vouches
// for the ground; before the plan starts the castle chops trees standing in
// the footprint volume, then levels the footprint to site.y-1 (g0z.16):
// cuts every solid block at or above site.y (top-down, spoil kept as castle
// material) and fills holes up to site.y-1 (bottom-up, stone, else dirt).
// Plan cells below site.y (the moat) are the plan's, never filled — except
// in a wet ring column (g0z.20), where the fill replaces the water and the
// moat digs it out again. A block that already matches its plan cell stays.
// Best effort: a target that refuses is blocked like any cell and the body
// phase starts without it — the body executor still clears what its own
// cells hit.
// Thresholds (owner 2026-10-03, g0z.20): the core (walls, towers, hall) may
// sit ±MAX_DIP off level, the ring around it (apron, moat, fence) anything
// the scan reads, all of it within EARTH_BUDGET blocks cut + filled; water
// in the core refuses, up to RING_WATER wet ring columns are filled.
const MAX_DIP = 8 // owner 2026-11-13: 4 refused most hilly land (one 9-up tree-hill column sank a site)
const SCAN_DOWN = 8 // holes are read this deep for the refusal's worst offset
const RING_DIP = SCAN_DOWN // ordinary sites refuse deeper holes
const LARGE_CUT = 24
// Only enlarged castles beyond the original +100% range get deep grading.
// Use the same scan depth when selecting a site and generating the work.
function largeCastle(version) {
  return !blueprint.isLighthouse(version) && blueprint.scaleOf(version) > 2
}
const EARTH_BUDGET = 400 // floor; the live budget scales with the footprint
const RING_WATER = 6
// Budgets grow with the footprint (a scaled castle kept the unscaled 400 and
// refused nearly everything): ~1.5 moved blocks and 2% wet ring per column.
function earthBudget(w, d) { return Math.max(EARTH_BUDGET, Math.round(1.5 * w * d)) }
function ringWater(w, d) { return Math.max(RING_WATER, Math.round(0.02 * w * d)) }
// Built things: someone's house, not terrain (the site check refuses them).
const FOREIGN = /(planks|_door$|_bed$|fence|glass|crafting_table|chest|furnace|brick|wool|stairs|_slab$|_sign$|barrel|ladder|torch|(?<!moss_)carpet|concrete|bookshelf|_wall$)/
// Owner 2026-12-10 (qxql.127.15): a required fleet prep cell is never held by
// a block-type veto. These verdicts clear the block (stowed back nearby);
// what cannot be cleared becomes a gap instead of an endless wait.
const PERMANENT_PREP = new Set(['protected', 'protected yard', 'foreign structure', 'outside validated grade'])
// Slots relocate() cannot carry (only chest/barrel contents move): a gap.
const HOLDS_ITEMS = /(furnace|smoker|shulker_box|hopper|dropper|dispenser|crafter|lectern|chiseled_bookshelf|decorated_pot|jukebox|brewing_stand|campfire|vault|spawner)$/
// A block that drops nothing (glass without silk touch) could not be restored.
// Beds drop themselves; minecraft-data lists their drops empty.
function prepClearable(c, b) {
  return c.prep !== 'fill' && !!b && b.diggable !== false && !HOLDS_ITEMS.test(b.name) &&
    !(Array.isArray(b.drops) && b.drops.length === 0 && !/_bed$/.test(b.name))
}

function isLogName(n) { return typeof n === 'string' && (n.endsWith('_log') || n.endsWith('_stem')) && !n.startsWith('stripped_') }
function isTreeBlock(n) { return isLogName(n) || (typeof n === 'string' && n.endsWith('_leaves')) }
// Pass-through for the ground scan: air, flora, trees (leaves stay, logs chop).
function passes(n) { return AIR.has(n) || build.isReplaceable(n) || isTreeBlock(n) }
function passesAt(bot, x, y, z) { const n = nameAt(bot, { x, y, z }); return n != null && passes(n) && !flat.isLiquidName(n) }

// Top-down column read over the site volume: first ground block, or what
// disqualifies the column. Unloaded reads are 'unknown'. Water below the
// level is read through to its bed (g0z.20: {top, water: y}, the fill's
// to replace); lava, bubble columns and water at or above site.y refuse.
function scanColumn(bot, x, z, sy, siteTop = SITE_TOP, laid = null, cover = null, surveyEquipment = false) {
  const logs = []
  const over = []
  const withOver = r => {
    if (portable) r.portable = portable
    if (over.length) r.over = over
    return r
  }
  let water = null
  let portable = 0
  for (let y = sy + siteTop; y >= sy - 1 - SCAN_DOWN; y--) {
    const b = typeof bot.blockDefinitionAt === 'function'
      ? bot.blockDefinitionAt(new Vec3(x, y, z))
      : blockAtXYZ(bot, x, y, z)
    const name = typeof b?.name === 'string' ? b.name : null
    if (name == null) return { unknown: true }
    // During fleet prep a built roof/beam can hide a lower obstruction.
    // Scan through accepted above-grade plan cells; keep their support below.
    if (laid && !AIR.has(name) && laid(x, y, z, name)) {
      if (y < sy) return water == null ? { top: y, logs } : { top: y, logs, water }
      continue
    }
    // Fleet prep already clears loose workstations and evacuates chests.
    // Survey the terrain underneath too. Actual prep must still see the box.
    if (surveyEquipment && ['torch', 'crafting_table', 'chest'].includes(name)) {
      portable++
      continue
    }
    if (FOREIGN.test(name)) return { foreign: name, y }
    if (flat.isLiquidName(name)) {
      if (name !== 'water' || y >= sy) return { liquid: name, y }
      if (water == null) water = y
      continue
    }
    // Collision-free blocks (any flora, double-tall flowers included) are
    // not ground; mineflayer reads water as empty too, hence liquid first.
    if (passes(name) || b.boundingBox === 'empty') {
      if (isLogName(name)) logs.unshift(y)
      continue
    }
    // Cover over a walkable gap above the hint level (an overhang, a cave roof) is
    // not ground (h0lo.16: the site levelled onto an unreachable roof over the speaker).
    // A gap of 3+ only: a 2-high tunnel through a hill stays under ground.
    // Natural rock 2+ thick only: a floating course or a lone block is a build or a cut, not cover.
    // cover: true, or the plan map — slab cells in planned cells come back as `over`, prep's cuts.
    if (y > sy + 2 && cover && NATURAL_SOLID.has(name)) {
      let b = y
      while (b - 1 > sy + 2 && NATURAL_SOLID.has(nameAt(bot, { x, y: b - 1, z }))) b--
      if (b < y && [1, 2, 3].every((d) => passesAt(bot, x, b - d, z))) {
        // cover: true (the site search, no plan yet): the whole slab counts as cuts (h0lo.19).
        for (let s = y; s >= b; s--) if (cover === true || cover.has?.(`${x},${s},${z}`)) over.push(s)
        y = b // the loop resumes under the slab
        continue
      }
    }
    return withOver(water == null ? { top: y, logs } : { top: y, logs, water })
  }
  const top = sy - 2 - SCAN_DOWN
  return withOver(water == null ? { top, logs } : { top, logs, water })
}

// Core columns (g0z.20): under a planned cell at or above the floor, the
// fence excepted — walls, towers, the hall. The rest is the ring.
const coreCache = new Map()
function coreOf(rot, version) {
  const bp = blueprint.blueprintOf(version)
  const key = `${rot | 0},${bp.version}`
  if (coreCache.has(key)) return coreCache.get(key)
  const set = new Set()
  for (const c of blueprint.rotatePlan(bp.PLAN, rot | 0, bp.version)) {
    if (c.dy >= 0 && !fenceDecor(c) && !c.gateHead) set.add(`${c.dx},${c.dz}`)
  }
  // Nearest-first candidates alternate facings. Keep all four orientations
  // without retaining a full plan for every scale requested over time.
  if (coreCache.size >= 4) coreCache.delete(coreCache.keys().next().value)
  const core = { set, offsets: [...set].map(k => k.split(',').map(Number)) }
  coreCache.set(key, core)
  return core
}

// Planned kind by site-relative offset (h0lo.19: the search's overhang cuts), per rot/version.
const kindsCache = new Map()
function kindsOf(rot, version) {
  const bp = blueprint.blueprintOf(version)
  const key = `${rot | 0},${bp.version}`
  let m = kindsCache.get(key)
  if (!m) {
    m = new Map()
    for (const c of blueprint.rotatePlan(bp.PLAN, rot | 0, bp.version)) m.set(`${c.dx},${c.dy},${c.dz}`, c.kind)
    kindsCache.set(key, m)
  }
  return m
}

// Order-time check (g0z.20): the level is the median ground top over the
// core (site.y is only the scan hint — the speaker's feet), then every
// column is judged at that level. Returns {y, bad: null} (y = the level
// to build on, median+1) or {y, bad: reason, why: water|built|uneven|
// unloaded}; {pause: true} when opts.scan ran out of budget (the search
// resumes it). opts.strict: an unloaded column refuses (the search);
// without it it passes (the speaker stands there, the walk loads it).
const BUILD_TOP = 319
function siteEval(bot, site, rot, version, opts = {}) {
  const { w, d } = blueprint.siteDimensions(rot | 0, version)
  const core = coreOf(rot, version)
  const large = largeCastle(version)
  const heavy = large && opts.strict && opts.share >= 2
  const limit = heavy ? LARGE_CUT : MAX_DIP
  const scan = opts.scan || ((x, z, sy) => scanColumn(bot, x, z, sy, blueprint.siteTop(version), null, true, large))
  const tops = []
  for (const [dx, dz] of core.offsets) {
    const r = scan(site.x + dx, site.z + dz, site.y)
    if (!r) return { pause: true }
    // A missing chunk cannot supply any build level. Skip thousands of
    // median samples on a large footprint until the bridge loads it.
    if (opts.strict && r.unknown) return { y: site.y, bad: `I can't see the ground at ${site.x + dx} ${site.z + dz} yet`, why: 'unloaded' }
    if (typeof r.top === 'number') tops.push(r.top)
  }
  tops.sort((a, b) => a - b)
  const sy = tops.length ? tops[tops.length >> 1] + 1 : site.y
  // h0lo.67: a tall structure must top out under the build limit (shortcut: overworld 319; read the dimension height if nether/end builds come).
  if (sy + blueprint.siteTop(version) - 2 > BUILD_TOP) return { y: sy, bad: `it would rise past the build limit (y ${BUILD_TOP})`, why: 'uneven' }
  const budget = Math.round(earthBudget(w, d) * (heavy ? 4 : opts.share || 1)) // share < 1: the search's near-level first pass
  let n = 0
  let moved = 0
  let worst = null
  let over = null
  let wet = 0
  let deep = 0
  let portable = 0
  let firstWet = null
  for (let dx = 0; dx < w; dx++) {
    for (let dz = 0; dz < d; dz++) {
      const x = site.x + dx
      const z = site.z + dz
      const r = scan(x, z, sy)
      if (!r) return { pause: true }
      if (r.unknown) {
        if (opts.strict) return { y: sy, bad: `I can't see the ground at ${x} ${z} yet`, why: 'unloaded' }
        continue
      }
      if (r.liquid) return { y: sy, bad: `there is ${r.liquid} at ${x} ${r.y} ${z}`, why: 'water' }
      portable += r.portable || 0
      if (r.portable && (!heavy || portable > 24)) return { y: sy, why: 'built', bad: 'there is equipment on the site' }
      if (r.foreign) return { y: sy, bad: `somebody built there (${r.foreign} at ${x} ${r.y} ${z})`, why: 'built' }
      const inCore = core.set.has(`${dx},${dz}`)
      if (r.water != null) {
        if (inCore && !heavy) return { y: sy, bad: `there is water at ${x} ${r.water} ${z}`, why: 'water' }
        wet++
        firstWet = firstWet || { x, y: r.water, z }
      }
      const off = r.top - (sy - 1)
      if (heavy && off < -SCAN_DOWN && ++deep > w * d * 0.1) return { y: sy, why: 'uneven', bad: 'too little ground for a foundation' }
      moved += Math.abs(off)
      // Overhang slab in planned cells = prep's cuts (h0lo.19), the same rule prep applies.
      for (const y of r.over || []) {
        const kind = kindsOf(rot, version).get(`${dx},${y - sy},${dz}`)
        if (kind && !blueprint.matches(kind, nameAt(bot, { x, y, z }))) moved++
      }
      if (!worst || Math.abs(off) > Math.abs(worst.off)) worst = { off, x, z }
      if (Math.abs(off) > (heavy || inCore ? limit : RING_DIP)) {
        n++
        if (!over || Math.abs(off) > Math.abs(over.off)) over = { off, x, z } // the refusal names an offender
      }
      // The search needs the verdict, not the tally: stop reading here.
      if (opts.strict && (n || moved > budget)) return { y: sy, bad: 'the ground is too uneven', why: 'uneven' }
    }
  }
  if (wet > ringWater(w, d)) {
    return { y: sy, bad: `there is water in ${wet} spots around it, first at ${firstWet.x} ${firstWet.y} ${firstWet.z} (I fill up to ${ringWater(w, d)})`, why: 'water' }
  }
  if (!n && moved <= budget) return { y: sy, bad: null }
  const p = n ? over : worst
  const by = p.off <= -(1 + SCAN_DOWN) ? `${1 + SCAN_DOWN}+` : String(Math.abs(p.off)) // the scan floor
  const at = `worst ${by} ${p.off > 0 ? 'up' : 'down'} at ${p.x} ${p.z}`
  if (n) return { y: sy, bad: `the ground is too uneven: ${n} spots are more than ${limit} blocks off level, ${at} (I level up to ${limit} under the castle)`, why: 'uneven' }
  return { y: sy, bad: `the ground is too uneven: levelling it moves ${moved} blocks, ${at} (I move up to ${budget})`, why: 'uneven' }
}

// Reason or null (tests, the legacy seam); an order builds on siteEval's y.
function siteCheck(bot, site, rot, version) {
  return siteEval(bot, site, rot, version).bad
}

// Gate toward the speaker (castleSite's mapping): rot for a castle lying
// along (lx, lz) from them — 0 gate north, 1 east, 2 south, 3 west.
function facing(lx, lz) {
  return Math.abs(lx) > Math.abs(lz) ? (lx > 0 ? 3 : 1) : (lz > 0 ? 0 : 2)
}

// Site search (g0z.19): candidates on a SEARCH_STEP grid within
// SEARCH_RADIUS of the speaker, nearest first, the gate toward them; the
// first that siteEval passes (strict: loaded chunks only) and `reject`
// (the house) lets through wins. A tick reads at most `budget` new
// columns; reads are cached per (x, z, level), so a candidate that ran out
// resumes for free next tick. ponytail: one rotation per spot; try all 4
// if prod shows castles refused between hills.
const SEARCH_RADIUS = 48
const SEARCH_STEP = 4
const SEARCH_SCANS = 300 // new columns per tick, ~25 blockAt each
const LEVEL_FIRST = 0.25 // first-pass share of the earth budget
function startSiteSearch(from, version, reject, step = SEARCH_STEP) {
  const cands = []
  const radius = Math.round(SEARCH_RADIUS * blueprint.scaleOf(version)) // a bigger castle looks farther
  for (let ox = -radius; ox <= radius; ox += step) {
    for (let oz = -radius; oz <= radius; oz += step) {
      if (Math.hypot(ox, oz) <= radius) cands.push([ox, oz])
    }
  }
  cands.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]))
  return {
    from: { x: Math.floor(from.x), y: Math.floor(from.y), z: Math.floor(from.z) },
    version, radius, reject, cands, i: 0, cache: new Map(), why: {}, lastScans: 0,
  }
}

// One tick of the search: {done: false}, {done: true, site, rot}, or
// {done: true, site: null, why, n, of} — the most common refusal.
function stepSiteSearch(bot, cur, budget = SEARCH_SCANS) {
  let left = budget
  // Bound cached passes too. Finish at least one candidate or scan slice.
  const deadline = performance.now() + 60
  const start = cur.i
  const large = largeCastle(cur.version)
  const top = blueprint.siteTop(cur.version)
  const scan = (x, z, sy) => {
    // The search and finer pass share one origin. Pack offsets in the
    // +/-512 neighbourhood without allocating a string per median sample.
    const dx = x - cur.from.x, dz = z - cur.from.z
    const k = Math.abs(dx) < 512 && Math.abs(dz) < 512
      ? (sy * 1024 + dx) * 1024 + dz : `${x},${z},${sy}`
    let r = cur.cache.get(k)
    if (r) return r
    if (left <= 0) return null
    left--
    r = scanColumn(bot, x, z, sy, top, null, true, large)
    cur.cache.set(k, r)
    if (r.unknown && cur.missingChunks) cur.missingChunks.set(`${x >> 4},${z >> 4}`, new Vec3(x, sy, z))
    return r
  }
  try {
    for (;;) {
      // Near-level ground first (h0lo.16: the nearest passing site on a slope owed
      // ~1300 cuts and placed nothing); none in range -> the full earth budget.
      if (cur.i >= cur.cands.length && !cur.loose) { cur.loose = true; cur.i = 0; cur.why = {} }
      if (cur.i >= cur.cands.length) break
      if (cur.i !== start && performance.now() >= deadline) return { done: false }
      const [ox, oz] = cur.cands[cur.i]
      const rot = facing(ox, oz)
      const { w, d } = blueprint.siteDimensions(rot, cur.version)
      const site = { x: cur.from.x + ox - (w >> 1), y: cur.from.y, z: cur.from.z + oz - (d >> 1) }
      const r = cur.reject && cur.reject(site, rot) ? { why: 'house' } : siteEval(bot, site, rot, cur.version, { scan, strict: true, share: cur.gradeShare || (cur.loose ? 1 : LEVEL_FIRST) })
      if (r.pause) return { done: false }
      cur.i++
      if (!r.why) return { done: true, site: { ...site, y: r.y }, rot }
      cur.why[r.why] = (cur.why[r.why] || 0) + 1
    }
  } finally {
    cur.lastScans = budget - left
  }
  let why = null
  for (const k of Object.keys(cur.why)) if (!why || cur.why[k] > cur.why[why]) why = k
  return { done: true, site: null, why, n: why ? cur.why[why] : 0, of: cur.cands.length }
}

function prepDone(bot, c) {
  const n = nameAt(bot, c)
  if (c.prep === 'obstruction') return n != null && n !== c.obstruction
  if (c.prep === 'log') return n != null && !isLogName(n)
  if (c.prep === 'cut') return n != null && (AIR.has(n) || build.isReplaceable(n))
  return n != null && !AIR.has(n) && !build.isReplaceable(n) && !flat.isLiquidName(n)
}

// Undone prep targets: logs bottom-up, cuts top-down (their spoil feeds the
// fills), then fills bottom-up; cached 30 s on ctx (a full-volume scan per
// decide is too much once the site grows).
// ponytail: full site volume; a tall tree's upper logs sit out of reach and
// block after three strikes — add a pillar-free skip if prod shows churn.
function prepIndex(site, depth, x, y, z) {
  return 1000000 + ((x - site.x) * depth + (z - site.z)) * 80 + (y - site.y + 12)
}

function displacedRugs(bot, st) {
  try {
    const file = fleetCastle.workFile(bot, st)
    if (!file) return []
    const doc = JSON.parse(require('node:fs').readFileSync(file + '.rugs.json', 'utf8'))
    if (st.fleetId && doc.fleetId === st.fleetId && Date.now() < doc.until && Array.isArray(doc.cells)) return doc.cells.filter(Boolean)
  } catch (_) { /* no survey for this project */ }
  return []
}

function looseRug(bot, st, { x, y, z }, w, d) {
  if (![x, y, z].every(Number.isSafeInteger) || y < st.site.y || y > st.site.y + 2) return false
  const dx = x - st.site.x, dz = z - st.site.z
  if (Math.max(-dx, -dz, dx - w + 1, dz - d + 1) !== 2 || onDoorPath(st, x, z)) return false
  if (nameAt(bot, { x, y, z }) !== 'white_carpet' || !AIR.has(nameAt(bot, { x, y: y + 1, z }))) return false
  let base = y - 1
  while (base >= st.site.y && nameAt(bot, { x, y: base, z }) === 'white_carpet') base--
  return ['grass_block', 'cobblestone'].includes(nameAt(bot, { x, y: base, z }))
}

function prepTargets(bot, ctx, st, now, refresh = false) {
  const key = `${st.site.x},${st.site.y},${st.site.z},${st.rot | 0},v${ver(st)},${st.fleetId || ''}`
  const c0 = ctx && ctx.castlePrep
  const seen = ctx && ctx.castlePrepRecur && ctx.castlePrepRecur.key === key ? ctx.castlePrepRecur : { key, done: new Set(), n: {} }
  const { at, cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  // A peer can furnish a pending cut during the scan cache window.
  let carpetCells
  const furnished = (x, y, z, name) => {
    if (!st.fleetProject || st.blueprintVersion !== 200006) return false
    if (name?.endsWith('_bed') && !at.has(`${x},${y},${z}`)) {
      return require('./bedfacts').isBedroomCell(require('../residence').castleHome(st), x, y, z)
    }
    if (!name?.endsWith('_carpet')) return false
    carpetCells ??= new Set(require('../carpet-floor').floorCells(require('../residence').castleHome(st)).map(c => `${c.x},${c.y},${c.z}`))
    return carpetCells.has(`${x},${y},${z}`)
  }
  const peerLaid = (c) => {
    if (!st.fleetProject) return false
    const p = at.get(`${c.x},${c.y},${c.z}`)
    return p ? blueprint.isPlaceTarget(p.kind) && done(bot, p) : furnished(c.x, c.y, c.z, nameAt(bot, c))
  }
  if (ctx) ctx.castlePrepRecur = seen
  if (!refresh && c0 && c0.key === key && now - c0.at < FULL_RESCAN_MS && !c0.unknown) {
    const live = c0.list.filter((c) => !((done(bot, c) || peerLaid(c)) && seen.done.add(c.idx)))
    if (live.length || c0.list.length === 0) return prepNote(bot, ctx, seen, live, now) // a list that filtered to empty is rescanned once
  }
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const { x: sx, y: sy, z: sz } = st.site
  const large = largeCastle(st.blueprintVersion)
  const idx = (x, y, z) => prepIndex(st.site, d, x, y, z)
  const core = coreOf(st.rot, st.blueprintVersion)
  const logs = []
  const cuts = []
  const fills = []
  // h0lo.107: late fleet members can still be grading while peers build
  // the tower. Once the lower courses are laid, scan through elevated
  // off-plan blocks to the ground. The body re-reads the plan and uses
  // its access ladder for actual holes, independent of shared progress.
  const towerBuiltUp = st.fleetProject && blueprint.isLighthouse(st.blueprintVersion) &&
    cells.every(c => c.dy > MAX_DIP ? nameAt(bot, c) != null : !gauged(c) || done(bot, c))
  // A protected yard contour may stay only outside every blueprint column
  // (including the below-grade moat/deck) and the entrance access lane.
  const ring = blueprint.blueprintOf(st.blueprintVersion).fence && blueprint.fenceBounds(st)
  const onPath = (x, z) => {
    if (!ring) return false
    const gap = Math.min(x - ring.x0, ring.x1 - x, z - ring.z0, ring.z1 - z)
    return gap === 1 || gap === 2
  }
  const vegetation = /^(short_grass|tall_grass|fern|large_fern|dead_bush|.+_leaves)$/
  const prior = st.remodelFrom && blueprint.isRemodel(st.remodelFrom, st.blueprintVersion) &&
    blueprint.absPlan(st.site, st.rot, st.remodelFrom).at
  const laid = st.fleetProject && ((x, y, z, name) => {
    const p = at.get(`${x},${y},${z}`)
    if (furnished(x, y, z, name)) return true
    // Keep lighting allowed by darkTargets. Otherwise prep carries each
    // torch outside and the lighting worker immediately replaces it.
    if (blueprint.matches('torch', name) && !p && y >= sy && st.blueprintVersion === 200006 &&
      !(x === door.x && y === door.y && z === door.z) &&
      !blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at.has(`${x},${y},${z}`)) return true
    // A storage chest above the new fence need not move to grade the ground.
    if (ring && !p && y > sy && name.endsWith('chest') && !blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at.has(`${x},${y},${z}`)) return true
    if (towerBuiltUp && !p && y > sy + MAX_DIP && !flat.isLiquidName(name) && !isLogName(name)) return true
    return p && blueprint.matches(p.kind, name) && done(bot, p)
  })
  const columns = st.fleetProject && new Set(cells.map(c => `${c.x},${c.z}`))
  const door = st.fleetProject && sillOf(st)
  const entry = st.fleetProject && entrance(st)
  let unknown = 0
  for (let dx = 0; dx < w; dx++) {
    for (let dz = 0; dz < d; dz++) {
      const x = sx + dx
      const z = sz + dz
      const r = scanColumn(bot, x, z, sy, blueprint.siteTop(st.blueprintVersion), laid, at)
      if (r.unknown) unknown++
      if (r.unknown) continue
      if (onPath(x, z)) {
        for (let y = sy; y <= sy + 2; y++) {
          const n = nameAt(bot, { x, y, z })
          if (vegetation.test(n)) {
            cuts.push({ x, y, z, kind: 'air', prep: 'obstruction', obstruction: n, idx: idx(x, y, z) })
          }
        }
      }
      if (r.foreign || r.liquid) {
        // A foreign structure or liquid can appear after site validation.
        if (st.fleetProject) cuts.push({ x, y: r.y, z, kind: 'air', prep: 'obstruction', obstruction: r.foreign || r.liquid, idx: idx(x, r.y, z) })
        continue
      }
      // A buried log with clear walking and head space is solid footing
      // in an unplanned entrance column. Preserve it and the ground below.
      if (st.fleetProject && !columns.has(`${x},${z}`) && r.logs.includes(sy - 1) &&
          onDoorPath(st, x, z) && AIR.has(nameAt(bot, { x, y: sy, z })) &&
          AIR.has(nameAt(bot, { x, y: sy + 1, z })) && blockAtXYZ(bot, x, sy - 1, z)?.boundingBox === 'block') {
        r.logs = r.logs.filter(y => y >= sy)
        r.top = sy - 1
      }
      for (const y of r.logs) logs.push({ x, y, z, kind: 'air', prep: 'log', idx: idx(x, y, z) })
      // Overhang rock in a planned cell (h0lo.16 cave roof): cut like any blocker.
      for (const y of r.over || []) {
        const c = { x, y, z, kind: 'air', prep: 'cut', idx: idx(x, y, z) }
        if (!prepDone(bot, c) && !blueprint.matches(at.get(`${x},${y},${z}`).kind, nameAt(bot, c))) cuts.push(c)
      }
      // Past its cap the order refused it: a later change is not ours to level.
      if (Math.abs(r.top - (sy - 1)) > (large ? LARGE_CUT : core.set.has(`${dx},${dz}`) ? MAX_DIP : RING_DIP)) {
        if (st.fleetProject) cuts.push({ x, y: r.top, z, kind: 'air', prep: 'obstruction', obstruction: nameAt(bot, { x, y: r.top, z }), changedGrade: true, idx: idx(x, r.top, z) })
        continue
      }
      for (let y = r.top; y >= sy; y--) {
        const c = { x, y, z, kind: 'air', prep: 'cut', idx: idx(x, y, z) }
        const p = at.get(`${x},${y},${z}`)
        if (prepDone(bot, c) || (p && blueprint.matches(p.kind, nameAt(bot, c)))) continue
        cuts.push(c)
      }
      // Bridge deep ravines at grade instead of trying to place on an
      // unseen bottom. Leave room below the surface for the planned moat.
      let firstFill = r.top + 1
      // Even a visible cave floor can be out of reach from grade. Cap
      // deep fleet gaps from the rim, keeping the planned moat depth.
      if (large && firstFill < sy - (st.fleetProject ? 2 : SCAN_DOWN)) {
        let cap = sy - 1
        for (let y = sy - 1; y >= sy - SCAN_DOWN; y--) {
          if (at.has(`${x},${y},${z}`)) cap = y - 1
        }
        firstFill = Math.max(firstFill, cap)
      }
      for (let y = firstFill; y <= sy - 1; y++) {
        const p = at.get(`${x},${y},${z}`)
        if (p && !(r.water != null && p.kind === 'dig')) continue
        // A worker on the rim cannot reach under a deep dry moat. The
        // lining pass approaches the floor once the channel is open.
        if (large && st.fleetProject && r.water == null && sy - y >= 5 &&
            at.get(`${x},${y + 1},${z}`)?.kind === 'dig') continue
        if (st.fleetProject) {
          // A log and its future backfill share an index. Queue only the
          // cut until the next scan, or a solid log looks like a completed
          // fill and causes false recurrence on every cache refresh.
          if (r.logs.includes(y)) continue
          const name = nameAt(bot, { x, y, z })
          if (name && !build.isReplaceable(name) && /_(leaves|sapling)$/.test(name)) {
            cuts.push({ x, y, z, kind: 'air', prep: 'cut', idx: idx(x, y, z) })
            continue
          }
        }
        fills.push({ x, y, z, kind: 'stone', prep: 'fill', idx: idx(x, y, z) })
      }
    }
  }
  // Recover only surveyed stow piles in this remodel, never every rug
  // outside the walls. The next survey pass exposes the next layer.
  if (st.fleetProject && st.remodelFrom && st.blueprintVersion === 200006) {
    for (const pos of displacedRugs(bot, st)) {
      if (!looseRug(bot, st, pos, w, d)) continue
      cuts.push({ ...litterCell(st, d, pos.x, pos.y, pos.z), prep: 'obstruction',
        obstruction: 'white_carpet', reclaim: 'white_carpet', rug: true })
    }
  }
  // A cell done once and back again is recreated by something (a cut<->fill
  // flip, own scaffold): its 2nd return skips it so prep converges.
  const list = logs.sort((a, b) => a.y - b.y)
    .concat(cuts.sort((a, b) => b.y - a.y), fills.sort((a, b) => a.y - b.y))
    .filter((c) => {
      if (peerLaid(c)) return false
      if (st.fleetProject) {
        const toDoor = c.x >= Math.min(entry.x, door.x) && c.x <= Math.max(entry.x, door.x) &&
          c.z >= Math.min(entry.z, door.z) && c.z <= Math.max(entry.z, door.z)
        const path = onPath(c.x, c.z) && (c.prep !== 'obstruction' || vegetation.test(c.obstruction))
        // A prep worker may reach a new portal before the repair crew.
        // Reuse the old rail instead of planting it outside the castle.
        const cellKey = `${c.x},${c.y},${c.z}`
        const target = at.get(cellKey)
        if ((target?.kind === 'gate' || target?.gateHead) && blueprint.matches('fence', c.obstruction)) c.reclaim = c.obstruction
        const old = prior && prior.get(cellKey)
        if (old && ['planks', 'stairs', 'frame', 'fence', 'stone'].includes(old.kind)) {
          const n = nameAt(bot, c)
          if (c.prep !== 'fill' && blueprint.matches(old.kind, n)) c.reclaim = n
        }
        c.optionalYard = !path && !c.reclaim && !columns.has(`${c.x},${c.z}`) && !toDoor && !onDoorPath(st, c.x, c.z)
      }
      if (seen.n[c.idx] >= 2) { c.recurrent = true; return !!st.fleetProject }
      if (!seen.done.has(c.idx)) return true
      seen.done.delete(c.idx)
      seen.n[c.idx] = (seen.n[c.idx] || 0) + 1
      if (seen.n[c.idx] < 2) return true
      console.log(`castle prep cell=${c.x},${c.y},${c.z} kind=${c.prep} result=skip reason=recur recur=${seen.n[c.idx]}`)
      c.recurrent = true
      return !!st.fleetProject
    })
  // unknown (g0z.15): unloaded columns — no cache, and prep stays open.
  if (ctx) ctx.castlePrep = { key, at: now, list, unknown, workLogAt: c0?.key === key ? c0.workLogAt : undefined }
  return prepNote(bot, ctx, seen, list, now)
}
// Diagnostic, once per 10 s: the prep cell in front and how often cells came back.
function prepNote(bot, ctx, seen, list, now) {
  if (ctx?.castlePrep) ctx.castlePrep.remaining = list.length
  if (!ctx || !list.length || now - (ctx.castlePrepLogAt || 0) < 10000) return list
  ctx.castlePrepLogAt = now
  const c = list[0]
  const p = bot.entity && bot.entity.position
  const recur = Object.values(seen.n).reduce((a, b) => a + b, 0)
  console.log(`castle prep cell=${c.x},${c.y},${c.z} kind=${c.prep} body=${p ? `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}` : '?'} goal=${ctx.lastGoalKey || '-'} left=${list.length} recur=${recur}`)
  return list
}

function prepWorkNote(ctx, c, now) {
  const prep = ctx.castlePrep
  if (!prep || now - (prep.workLogAt ?? -Infinity) < 10000) return
  prep.workLogAt = now
  console.log(`castle prep work=${c.x},${c.y},${c.z} kind=${c.prep}`)
}

// Nearest workable prep cell (owner 2026-11-13: prep walked the whole site
// per block): stay in the first group (logs, cuts, fills), take each column's
// first cell in list order (cuts top-down, fills bottom-up), then the nearest.
function nearestPrep(bot, live) {
  if (!live.length) return null
  const group = live[0].prep
  const seen = new Set()
  const pos = bot.entity && bot.entity.position
  let best = null
  let bd = Infinity
  for (const o of live) {
    if (o.prep !== group) continue
    const k = `${o.x},${o.z}`
    if (seen.has(k)) continue
    seen.add(k)
    const dd = pos ? (o.x + 0.5 - pos.x) ** 2 + (o.y - pos.y) ** 2 + (o.z + 0.5 - pos.z) ** 2 : 0
    if (dd < bd) { bd = dd; best = o }
  }
  return best
}

// Prep candidates share physical columns. A denied log or top cut must
// never expose the next block underneath it to the picker.
function accessHooks(bot, ctx, st, columns, policy, access) {
  const estates = policy || {}
  const stand = (c, p) => independentStoneStand(bot, st, c, p, columns)
  return {
    columns,
    safe: safeStoneStand,
    transit: access && constructionWalkStand(bot, ctx, access, policy, estates),
    gate: c => st.blocked?.[bkey(st, c.idx)]?.until > Date.now() || st.blocked?.[bkey(st, c.idx)]?.retired || independentStoneGate(bot, st, c),
    stand,
    landing: (c, p) => {
      const tried = buildOptions.current(ctx, st, Date.now())?.targets.get(c.idx)
      return stand(c, p) && (!tried || buildOptions.allowed(tried, undefined, p))
    },
    estate: (p, fresh) => savedEstateDeny(bot, ctx, p, fresh ? {} : estates),
    stone: () => usable(bot, 'stone', ctx),
    dirt: () => Math.max(0, dirtOnHand(bot) - SHELTER_RESERVE),
  }
}

// A short inventory craft can outlive the approach which first requested it.
// This witness permits crafting one recipe; placement always chooses a fresh stance.
function runningPrepCraft(bot, ctx, st, access, policy, columns, now) {
  const fetch = ctx.castleFetch, craft = fetch?.prepCraft
  if (!craft || fetch.rung !== 'inventory' || fetch.craftOut || ctx.step !== 'castlefetch' || ctx.stepStatus !== 'running' || ctx.castleCarry ||
      craft.project !== st || craft.gen !== stepGen(ctx) || craft.run !== ctx.craftany || now >= craft.until ||
      usable(bot, 'fence', ctx) || fetchHeld(ctx, 'fence', now)) return null
  const hold = st.blocked?.[bkey(st, craft.cell.idx)]
  if (hold?.retired || hold?.until > now || !craft.open(access, policy, columns) ||
      !craft.stocked()) return null
  return { cell: craft.cell, left: 1, funded: false, continuingCraft: true }
}

// Optional fills have no reason to force a movement leg when no loaded eye
// can reach a legal face. This is a local witness around the target, with no
// path search or terrain edit. The ordinary executor still checks the click.
function optionalFillWitness(bot, cell, reserved, now) {
  const target = new Vec3(cell.x, cell.y, cell.z)
  const refs = [[0, 1, 0], ...SIDESTEPS.map(([x, z]) => [x, 0, z]), [0, -1, 0]].map(([x, y, z]) => {
    const face = new Vec3(x, y, z), ref = target.minus(face)
    return { face, ref, block: blockAtXYZ(bot, ref.x, ref.y, ref.z) }
  }).filter(({ ref, block }) => stoneStance.fullBlock(block) && !isInteractRef(block.name) && !reserved.has(`${ref.x},${ref.y},${ref.z}`))
  if (refs.length && openForPlace(bot, cell) && !flat.cellOccupiedByMob(bot, cell.x, cell.y, cell.z)) {
    const visible = (p, feet) => !(p.x === target.x && p.z === target.z && (p.y === target.y || p.y === target.y - 1)) &&
      reachable(bot, cell, feet) && deckWalkOpen(reserved, p) && safeStoneStand(bot, p) &&
      stoneStance.fullBlock(blockAtXYZ(bot, p.x, p.y - 1, p.z)) && refs.some(({ face, ref }) => stoneStance.seesFace(bot, feet, ref, face))
    const feet = bodyPos(bot)
    if (bot.entity?.onGround === true && feet && visible(new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z)), feet)) return true
    const range = Math.ceil(flat.EYE_REACH + 0.5)
    for (let x = target.x - range; x <= target.x + range; x++) for (let z = target.z - range; z <= target.z + range; z++) {
      for (let y = target.y - range - 1; y <= target.y + range - 1; y++) {
        const p = new Vec3(x, y, z)
        if (visible(p, p.offset(0.5, 0, 0.5))) return true
      }
    }
  }
  cell.optionalFillRetryAt = now + OCC_WAIT_MS
  return false
}

function fleetPrepChoice(bot, ctx, st, list, now, measure = readUntimed) {
  const columns = new Set()
  const pos = bodyPos(bot)
  const distance = c => pos ? (c.x + 0.5 - pos.x) ** 2 + (c.y - pos.y) ** 2 + (c.z + 0.5 - pos.z) ** 2 : 0
  // Retry unreachable trunks and cuts after fresh logs and grading, before fills.
  // Keep the head of each column mandatory even when its retry is deferred.
  // A goal inside the flee radius shrinks the route guard to admit it.
  // Prefer other heads until the guard expires, without retiring any work.
  const threat = ctx.fleetCreeper?.until > now && ctx.fleetCreeper
  const exposed = c => threat && (c.x + 0.5 - threat.x) ** 2 + (c.z + 0.5 - threat.z) ** 2 <= threat.radius ** 2
  const priority = c => {
    // A failed roof walk from a lower deck must yield to fresh work.
    // Keep the column eligible when alternatives run out or the worker climbs.
    if (st.blueprintVersion === 200006 && c.prep === 'obstruction' && pos &&
        c.y + 0.5 > pos.y + 1.6 + flat.REACH_DIG) {
      const hold = st.blocked?.[bkey(st, c.idx)]
      if (hold?.why === 'unreachable' && hold.tries >= 2) return 2
    }
    if (c.reclaim || c.prep === 'log' || c.prep === 'cut') {
      const hold = st.blocked?.[bkey(st, c.idx)]
      // A passing worker may have only this stance to finish a retired column.
      if (hold?.why === 'unreachable') return hold.retired && !c.optionalYard && inReach(bot, c) ? -1 : 2
      // The old first ceiling and fence are reusable stock. Don't leave
      // them to chase the same suspended trunk across a large remodel.
      if (st.remodelFrom && pos) {
        if (c.y + 0.5 > Math.max(pos.y, st.site.y) + 1.6 + flat.REACH_DIG) return 2
        if (c.reclaim) return inReach(bot, c) ? -2 : -1
      }
    }
    return c.prep === 'log' ? 0 : c.prep === 'fill' ? 3 : 1
  }
  const rank = c => priority(c) + (exposed(c) ? 5 : 0)
  const access = accessRecord.snapshot(bot, st)
  const job = access.jobs.find(j => j.owner === bot.username)
  const reserved = access.reserved
  const policy = capPermit.read(bot, st)
  const walk = ctx.fleetCastleWalk
  const goal = bot.pathfinder?.goal
  // The pose this read's access facts hold for (h0lo.6 probe rows go unknown once it moves).
  if (ctx.castlePrep && pos) {
    ctx.castlePrep.readPose = { project: st, dimension: bot.game?.dimension, feet: feetKey(pos) }
    ctx.castlePrep.bedDeparture = null
    ctx.castlePrep.relocate = { why: 'work-here' }
    ctx.castlePrep.blockers = null // this read's loop below refills it; an early return leaves none
  }
  const wallDeparture = walk?.wallUse && walk.goal === goal && walk.project === st && walk.gen === stepGen(ctx) ? walk : null
  const centeredBed = !goal && job && pos?.floored && bot.entity.onGround === true && /_bed$/.test(nameAt(bot, pos.floored()) || '')
  const obsoleteWall = (wallDeparture || centeredBed) && wallAccess.obsoleteUse(bot, ctx, st, job, wallDeparture)
  if (wallDeparture || obsoleteWall) {
    // Verify the exact use job during a single bed exit. The wall executor
    // can choose cleanup only once the body is on ordinary footing.
    const sameJob = !wallDeparture || (job?.id === wallDeparture.wallUse.id && job.revision === wallDeparture.wallUse.revision)
    const wallUse = sameJob && obsoleteWall && job
    const landed = wallDeparture && pos?.floored?.().equals(goal)
    const departure = wallUse && !landed && bedDepartureAllowed(bot, ctx, st) && !(ctx.castlePrep?.departureRetryAt > now)
      ? projectDeparture(bot, ctx, access, policy, wallDeparture) : null
    if (ctx.castlePrep) ctx.castlePrep.bedDeparture = departure
    return { cell: null, bedEdge: true, departure, bedDeparture: !!departure, wallUse, cells: list }
  }
  const ownsBedEdge = walk?.bedSupport && walk.goal === goal && walk.project === st && walk.gen === stepGen(ctx)
  const bedEdge = pos?.floored && bot.entity.onGround === true && stoneStance.bedEdgeContact(bot, pos)
  if (bedEdge || ownsBedEdge) {
    // The fractional pose and its landing cannot root a construction
    // component. Let the dedicated step finish before selecting other work.
    if (ctx.castlePrep) ctx.castlePrep.departure = null
    const departure = bedEdge && !job && (!goal || ownsBedEdge) && bedDepartureAllowed(bot, ctx, st) &&
      !(ctx.castlePrep?.departureRetryAt > now) ? projectDeparture(bot, ctx, access, policy, ownsBedEdge ? walk : null, true) : null
    if (ctx.castlePrep) ctx.castlePrep.bedDeparture = departure
    return { cell: null, bedEdge: true, departure, bedDeparture: !!departure, cells: list }
  }
  const exit = animalExit(bot, st, list)
  if (exit?.cuts.length) {
    const { d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
    const cuts = exit.cuts.map(({ x, y, z }) => ({
      x, y, z, kind: 'air', prep: 'cut', animalExit: exit.animal,
      idx: prepIndex(st.site, d, x, y, z),
    }))
    list = cuts.concat(list)
  }
  if (exit) for (const q of exit.passage) columns.add(`${q.x},${q.z}`)
  const candidates = list.filter(c => {
    if (c.animalExit) return true
    const key = `${c.x},${c.z}`
    if (columns.has(key)) return false
    columns.add(key)
    return true
  }).sort((a, b) => rank(a) - rank(b) || distance(a) - distance(b))
  const guard = { ...ctx, castle: st, castleClear: false, castleSill: false, recovery: false }
  const pinned = ctx.fleetCastleWalk?.cap
  const keep = pinned?.project === st && pinned.gen === stepGen(ctx) ? pinned.cell.idx : ctx.castleCell?.idx
  const index = candidates.findIndex(c => c.idx === keep)
  if (index > 0 && (pinned?.cell.idx === keep || !exposed(candidates[index]) || exposed(candidates[0]))) candidates.unshift(...candidates.splice(index, 1))
  const member = fleetCastle.memberIndex(bot)
  const eligible = []
  let waiting = null
  let reason = null
  let distantCut = null
  let accessHold = null
  const optionals = []
  // Blocker facts for the clear-blocker probe row (h0lo.6); this read's counts only.
  const blockers = { clearable: 0, retired: 0, held: [] }
  if (ctx.castlePrep) ctx.castlePrep.blockers = blockers
  for (const c of candidates) {
    // Share equivalent nearby work without depending on peers being online.
    // A worker holding a live head keeps it even if its distance rank changes.
    if (eligible.length && rank(c) !== rank(eligible[0].cell)) break
    const optionalFill = c.optionalYard && c.prep === 'fill'
    const hold = st.blocked?.[bkey(st, c.idx)]
    if (c.optionalYard && hold?.retired) continue
    // A fresh worker (including after restart) cannot reach a suspended
    // yard log from grade. Leave its column pending for a local approach.
    if (c.optionalYard && c.prep === 'log' && pos) {
      const failed = hold?.why === 'unreachable' && hold.tries >= 2
      const approaching = c.idx === keep && ctx.castleCell?.ticks < 20
      if ((!approaching || failed) && c.y + 0.5 - (st.site.y + 1.6) > flat.REACH_DIG && distance(c) > (2 * flat.REACH_DIG) ** 2) continue
      if (failed && c.y + 0.5 - (pos.y + 1.6) > flat.REACH_DIG) continue
    }
    // A retired cut is still a gap after its retry clock expires. Keep
    // the column reserved, but only resume it from actual tool reach.
    // A ground approach to a suspended head cannot close the vertical
    // gap. Keep it pending while masonry brings workers up to its level.
    // A worker on a distant wall loses that elevation on the walk back.
    // Only actual tool reach below can override a failed ground approach.
    const aboveReach = !c.optionalYard && hold?.tries >= 2 &&
      c.y + 0.5 - (st.site.y + 1.6) > flat.REACH_DIG
    if ((hold?.retired || aboveReach) && hold.why === 'unreachable' &&
        (c.prep === 'log' || c.prep === 'cut') && !inReach(bot, c)) {
      distantCut ||= c
      continue
    }
    const b = blockAtXYZ(bot, c.x, c.y, c.z)
    const cap = c.prep !== 'fill' && capPermit.inspect(policy, c, b)
    if (!c.prepWait || now >= c.prepWait.until || c.prepWait.name !== b?.name || cap) {
      const why = cap?.reason || fleetPrepDeny(bot, guard, c, b, !cap, cap)
      c.prepWait = why ? { name: b?.name, why, until: now + OCC_WAIT_MS } : null
    }
    const rk = `${c.x},${c.y},${c.z}`
    // h0lo.25: a finished access job's conflict cell holds nothing live; owner rule
    // (no protected blocks): a block to clear there is dug, not held forever.
    if (reserved.has(rk) && (c.prep === 'fill' || !access.active || access.active.has(rk))) {
      if (!optionalFill) accessHold ||= c
      continue
    }
    if (reserved.has(rk) && c.reservedClear !== b?.name) {
      c.reservedClear = b?.name
      console.log(`castle restore ledger reserved-access ${c.prep} ${b?.name} at=${rk} why=finished-access-conflict`)
    }
    let why = c.prepWait?.why || (c.recurrent && 'terrain recurred') || (hold?.until > now && (hold.why || 'backoff'))
    // The bridge has a separate per-position retry clock. Keep this
    // column pending, but let other prep and independent masonry run.
    if (!why && c.prep === 'fill' && placementDeferred(bot, c)) why = 'cell cooling down'
    // A failed shaft approach must not keep pulling surface workers off
    // masonry. Keep the bottom cell pending and retry from a lower level.
    if (!why && c.prep === 'fill' && hold?.retired && hold.why === 'unreachable' &&
        pos && pos.y + 1.6 - (c.y + 0.5) > build.PLACE_REACH) why = 'deep fill below reach'
    c.clearance = false
    // Never wait forever, never re-clear forever (owner 2026-12-10): a required
    // cell that keeps coming back is a gap; prep moves on, re-read on a new block.
    if (c.recurrent && !c.optionalYard) {
      if (c.gapName !== b?.name) console.log(`castle prep gap ${c.prep} ${b?.name}: terrain recurred`)
      c.gapName = b?.name
      continue
    }
    // A struck clearance keeps its bounded backoff before the next try.
    if (why && !c.optionalYard && !cap && !(hold?.until > now) && c.prepWait?.why === why && (PERMANENT_PREP.has(why) || why.startsWith('protected '))) {
      // Owner 2026-12-10: required yard soil is cleared even outside a cap scope;
      // a retired clearance (e.g. a chest that never opens) becomes a gap.
      if (PERMANENT_PREP.has(why) && prepClearable(c, b) && !hold?.retired) { c.clearance = true; why = null; blockers.clearable++ } else {
        if (hold?.retired) blockers.retired++
        // A gap, re-read when the block changes (prepWait keys on the name).
        if (c.gapName !== b?.name) console.log(`castle prep gap ${c.prep} ${b?.name}: ${why}`)
        c.gapName = b?.name
        continue
      }
    }
    // h0lo.22: a required cell waiting only on its own hold (no live deny) is
    // lifted by the clear-blocker row (a clearable yard cell then takes the clearance
    // path, which stows foreign blocks nearby); item holders keep their deny.
    if (why && !c.optionalYard && !cap && hold?.until > now && !hold.retired &&
        (!c.prepWait?.why || (PERMANENT_PREP.has(c.prepWait.why) && prepClearable(c, b)))) blockers.held.push(bkey(st, c.idx))
    let stance
    if (!why && cap) {
      why = capSiteDeny(bot, guard, c, policy)
      if (!why) {
        stance = capChoice(bot, ctx, st, c, b, access, policy, cap, now)
        if (!stance) why = 'no clear stance for approved soil cap'
      }
    }
    if (!why) {
      if (c.optionalYard) optionals.push(c)
      else {
        const choice = stance ? { cell: c, ...stance, approvedCap: true, job, cells: list } : { cell: c, job, cells: list }
        if (c.idx === keep) return choice
        eligible.push(choice)
        if (eligible.length > member) return choice
      }
      continue
    }
    if (optionalFill || (c.optionalYard && (why.startsWith('protected') || why === 'foreign structure' || why === 'terrain recurred' || why === 'outside validated grade'))) continue
    if (!waiting) { waiting = c; reason = why }
  }
  if (eligible.length) return eligible[member % eligible.length]
  const optionalRank = optionals.length && rank(optionals[0])
  const preferred = optionals.filter(c => rank(c) === optionalRank)
  const optional = optionals[0]?.idx === keep || !preferred.length ? optionals[0] : preferred[member % preferred.length]
  if (!waiting && accessHold) { waiting = accessHold; reason = 'reserved wall access' }
  // Keep independent masonry available when only a retired column remains.
  if (!waiting && distantCut) { waiting = distantCut; reason = 'cut beyond reach' }
  const existingWait = waiting
  if (!waiting && optional) { waiting = optional; reason = 'optional yard grading' }
  if (ctx.castlePrep) ctx.castlePrep.departure = waiting && !job && !(ctx.castlePrep.departureRetryAt > now) ? projectDeparture(bot, ctx, access, policy) : null
  // The prep choice total includes structure and wall access. The structure
  // total includes side masonry when it runs.
  let independent = waiting && measure('independent_structure', () => independentStructure(bot, ctx, st, columns, now, access, policy, measure))
  const hooks = accessHooks(bot, ctx, st, columns, policy, access)
  const readWall = () => measure('wall_access', () => wallAccess.plan(bot, ctx, st, independent, columns, policy, hooks, access, now))
  let offer = !optional && waiting && readWall()
  if (waiting && !offer && !independent.funded) {
    independent = gradeFenceChoice(bot, ctx, st, columns, access, policy, now) || independent
  }
  if (waiting && !independent.funded) {
    independent = runningPrepCraft(bot, ctx, st, access, policy, columns, now) || independent
  }
  if (independent?.continuingCraft) offer = null
  // A change in masonry reach during a yard approach can send the worker
  // straight back to the wall. Give the current approach up to 20 ticks.
  if (!walk && !job && !access.error && independent?.funded && !independent.packCraft && !independent.continuingCraft &&
      ctx.castleCell?.ticks < 20) {
    const active = optionals.find(c => c.idx === keep)
    if (active?.prep === 'cut' || active?.prep === 'log') return { cell: active, job, cells: list }
    if (active?.prep === 'fill' && fillItem(bot, ctx) && !(active.optionalFillRetryAt > now) && optionalFillWitness(bot, active, reserved, now)) {
      return { cell: active, job, cells: list }
    }
  }
  // Don't mask a viable stone request with another walk under a suspended trunk.
  // During cooldown try a witnessed fill first, keeping the trunk pending.
  const distantLog = optional?.prep === 'log' &&
    (optional.y + 0.5 - (st.site.y + 1.6) > flat.REACH_DIG - 0.5 || st.blocked?.[bkey(st, optional.idx)]?.why === 'unreachable') &&
    !inReach(bot, optional)
  const restock = distantLog && independent?.cell?.kind === 'stone' && !fetchHeld(ctx, 'stone', now)
  if (optional && !restock && !independent.funded && !independent.packCraft && !independent.continuingCraft) {
    const gradeFirst = distantLog && fillItem(bot, ctx)
    if (optional.prep !== 'fill' && !gradeFirst) return { cell: optional, job, cells: list }
    if (!access.error) {
      // Rotate the local checks. An optional tail cannot block the phase
      // while a large set of candidates is still being inspected.
      const start = optional.idx === keep ? 0 : (ctx.castlePrep.optionalFillCursor ?? member)
      // When the alternative is a distant log, probe surface gaps first.
      // Rotate within each group and keep the original cursor indices.
      const indices = optionals.map((_, i) => (start + i) % optionals.length)
      if (gradeFirst) {
        const surface = i => optionals[i].prep === 'fill' && optionals[i].y === st.site.y - 1
        indices.sort((a, b) => Number(surface(b)) - Number(surface(a)))
      }
      let remaining = 4
      for (const index of indices) {
        if (!remaining) break
        const cell = optionals[index]
        ctx.castlePrep.optionalFillCursor = (index + 1) % optionals.length
        if (cell.prep !== 'fill' || cell.optionalFillRetryAt > now) continue
        remaining--
        if (optionalFillWitness(bot, cell, reserved, now)) {
          ctx.castlePrep.optionalFillCursor = index
          return { cell, job, cells: list }
        }
      }
    }
    if (gradeFirst) return { cell: optional, job, cells: list }
    offer ||= readWall()
    if (!existingWait && !independent.cell && !offer) { waiting = null; reason = null }
    else if (!existingWait) reason = 'no verified optional fill stance'
  }
  // relocate-stance (h0lo.8): this component has no stance; another side of the site may.
  let relocate = null
  if (ctx.castlePrep) {
    // h0lo.17: a (possibly flickering) candidate does not reset tried; relocateStance resets it when the site changes.
    ctx.castlePrep.relocate = waiting && !offer && !independent?.cell && !independent?.packCraft &&
      !independent?.continuingCraft && independent?.gate === NO_STANCE && !ctx.castlePrep.departure &&
      (!job || (!access.error && !ctx.fleetCastleWalk && cleanupWaiting(bot, ctx, st, job)))
      ? relocateStance(bot, ctx, st, access, policy, now) : { why: independent?.cell || !waiting ? 'work-here' : 'other-gate' }
    relocate = ctx.castlePrep.relocate.to ? ctx.castlePrep.relocate : null
  }
  const demand = offer ? 'stone' : independent?.cell?.kind
  const supportDeparture = ctx.castlePrep?.departure
  const bedDeparture = !demand && !!supportDeparture && bedDepartureAllowed(bot, ctx, st) &&
    (!goal || (walk?.bedDeparture && walk.goal === goal && walk.project === st && walk.gen === stepGen(ctx))) &&
    /_bed$/.test(nameAt(bot, pos.floored()) || '')
  const demandedDeparture = demand && !independent?.packCraft && !independent?.continuingCraft &&
    (offer?.funded || independent?.funded || !fetchHeld(ctx, demand, now))
  // Without a valid root the picker cannot see any demand, so a repair needs none.
  const departure = waiting && !job && (bedDeparture || demandedDeparture || supportDeparture?.repair) ? supportDeparture : null
  // Keep the cleanup journal live. While an unreachable stair backs off,
  // or a peer needs it, work outside reserved columns from grade.
  if (waiting && !offer && !departure && !relocate && !independent.cell && !access.error && !policy?.error &&
      bot.supportsGuardedDig && pos?.y <= st.site.y && job?.mode === 'clean' && !job.error) {
    const held = cleanupWaiting(bot, ctx, st, job)
    const repair = (held || (wallAccess.cooling(ctx, job, now) && !wallAccess.depends(bot, st, job))) &&
      usable(bot, 'planks', ctx) > 0
    if (repair || held) {
      const missing = missingColumn(bot, st, now)
      const protectedColumns = new Set([...reserved].map(k => k.replace(/,-?\d+,/, ',')))
      const unavailable = c => (!(repair && c.kind === 'planks' && nameAt(bot, c) === 'air') &&
        // From the moat bed the next planned dig can be at head height (0cac).
        !(held && c.kind === 'dig' && c.y <= Math.min(st.site.y, Math.floor(pos.y) + 1))) ||
        protectedColumns.has(`${c.x},${c.z}`) ||
        policy?.columns.has(`${c.x},${c.z}`) || missing(c)
      const body = peekPlan(bot, { ...st, phase: 'body' }, now, ctx, measure, unavailable)
      if (body.cell && !unavailable(body.cell)) return { cell: body.cell, job, cells: body.cells }
      if (held && st.blueprintVersion === 200006 && tidyMs() && pos.y === st.site.y && bot.entity.onGround) {
        const cell = prepVerge(bot, ctx, st, now, access, c => protectedColumns.has(`${c.x},${c.z}`) ||
          policy?.columns.has(`${c.x},${c.z}`) || exposed(c) || missing(c))
        if (cell) return { cell, job, cells: list }
      }
    }
  }
  return { cell: null, waiting, reason, independent, job, offer, hooks, departure, bedDeparture, relocate: departure ? null : relocate, access, policy, cells: list }
}

function plankSpaceAllowed(bot, ctx, p, policy, estates, reserved) {
  return !policy?.error && !policy?.columns.has(`${p.x},${p.z}`) &&
    !reserved?.has(`${p.x},${p.y},${p.z}`) && !savedEstateDeny(bot, ctx, p, estates)
}

// Use the lowest funded stone or plank course without clearing a face or stand.
function independentStructure(bot, ctx, st, prepColumns, now, access, policy, measure = readUntimed) {
  const { reserved } = access
  const attempts = buildOptions.current(ctx, st, now)
  if (attempts) for (const [idx, entry] of attempts.targets) {
    const target = blockAtXYZ(bot, entry.cell.x, entry.cell.y, entry.cell.z)
    if (!buildOptions.sameState(target, entry.after)) { attempts.targets.delete(idx); continue }
    entry.tried = entry.tried.filter(w => {
      const current = blockAtXYZ(bot, w.ref.x, w.ref.y, w.ref.z)
      return buildOptions.sameState(current, w)
    })
    if (!entry.tried.length) attempts.targets.delete(idx)
  }
  const fundedStone = usable(bot, 'stone', ctx) > 0
  const woodAllowed = !access.error && !policy?.error
  const stock = { stone: fundedStone, planks: woodAllowed && usable(bot, 'planks', ctx) > 0,
    frame: woodAllowed && usable(bot, 'frame', ctx) > 0 }
  const estates = {}
  const woodSpace = woodAllowed && (stock.stone || stock.planks || stock.frame) && (p => plankSpaceAllowed(bot, ctx, p, policy, estates, reserved))
  const walkable = placementWalkStand(bot, ctx, access, policy, estates)
  const transit = constructionWalkStand(bot, ctx, access, policy, estates, walkable)
  const slot = fleetCastle.placementSlot(bot)
  // Both the target and the approach endpoint have the same roster preference.
  // Coordinate membership does not change with a worker's distance or view.
  const prefer = slot && (p => {
    const offset = p.x - st.site.x + p.z - st.site.z
    return ((offset % slot.size) + slot.size) % slot.size === slot.index
  })
  const walk = ctx.fleetCastleWalk
  const pinnedSide = walk?.project === st && walk.gen === stepGen(ctx) && walk.goal === bot.pathfinder?.goal && walk.sideStone
  if (fundedStone && pinnedSide && !prepColumns.has(`${pinnedSide.cell.x},${pinnedSide.cell.z}`) &&
      stoneSideReady(bot, ctx, st, pinnedSide.cell, pinnedSide.side, access, policy, estates)) {
    return { ...pinnedSide, prepColumns, reserved }
  }
  let choice = independentCourse(bot, ctx, st, prepColumns, now, access, policy, stock, woodSpace, transit, prefer)
  const pos = bodyPos(bot)
  if (stock.planks && pos) {
    const feet = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
    const committed = choice.cell && (choice.stand.equals(feet) || ctx.fleetCastleWalk?.stone === choice.cell.idx)
    if (!committed) {
      const deck = sidePlankChoice(bot, ctx, st, prepColumns, reserved, woodSpace, now, walkable, prefer, choice.cell?.kind !== 'planks')
      if (deck && (!choice.cell || deck.stand.distanceTo(feet) < choice.stand.distanceTo(feet))) return deck
    }
  }
  // The existing stone fetch is useful when the supplied wood cannot be laid.
  if (woodSpace && !fundedStone && !choice.cell) choice = independentCourse(bot, ctx, st, prepColumns, now, access, policy, stock, null, transit, prefer)
  if (fundedStone && !choice.cell && !access.error && !policy?.error) {
    const side = measure('side_masonry', () => sideStoneChoice(bot, ctx, st, prepColumns, now, access, policy, estates, prefer))
    if (side) return side
  }
  if (!choice.cell && attempts?.targets.size) {
    const { cell, after, tried } = attempts.targets.values().next().value
    return { ...choice, attempt: `${cell.kind} at ${cell.x} ${cell.y} ${cell.z} still ${after.name} after ${tried.length} placement attempt${tried.length === 1 ? '' : 's'}` }
  }
  return choice
}

function independentCourse(bot, ctx, st, prepColumns, now, access, policy, stock, woodSpace, walkable, prefer) {
  const cache = ctx?.castlePrep
  const pos = bodyPos(bot)
  if (!cache || !pos) return { gate: 'position or local terrain unreadable' }
  const { reserved } = access
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const below = c => at.get(`${c.x},${c.y - 1},${c.z}`)?.kind
  if (!cache.structureCourses) {
    cache.structureCourses = []
    for (const c of cells) {
      if (c.dy < 0) continue
      if (FLEET_TOP_WOOD.has(c.kind) && (c.dy === 0 ||
          (below(c) !== 'stone' && (c.kind !== 'planks' || below(c) !== 'planks')))) continue
      if (c.kind === 'stone' || FLEET_TOP_WOOD.has(c.kind)) (cache.structureCourses[c.dy] ||= []).push(c)
    }
  }
  const distance = c => (c.x - pos.x) ** 2 + (c.y - pos.y) ** 2 + (c.z - pos.z) ** 2
  let area
  const feet = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const walk = ctx.fleetCastleWalk
  const pinned = walk?.goal && walk.project === st && walk.gen === stepGen(ctx) && walk.goal === bot.pathfinder?.goal &&
    !walk.cap && !walk.supply && !walk.departure ? walk.stone : null
  const pinnedStand = pinned != null ? new Vec3(walk.goal.x, walk.goal.y, walk.goal.z) : null
  let noStand = false
  let gate = null
  const rooted = { proofs: new Map(), parts: new Map() }
  const estates = {}
  const deckWalk = (b, p) => walkable(b, p) && deckWalkOpen(reserved, p)
  const footing = (c, p) => {
    if (c.kind === 'frame' && (!deckWalk(bot, p) || !woodSpace(p.offset(0, -1, 0)) || frameFloorState(bot, p) == null)) return null
    if (independentStoneStand(bot, st, c, p, prepColumns)) return true
    if (c.kind === 'stone' && naturalConstructionStand(bot, ctx, st, p, access, policy, estates)) return true
    if (!woodSpace || p.y < st.site.y || prepColumns.has(`${p.x},${p.z}`) ||
        !woodSpace(p) || !safeStoneStand(bot, p) || !deckWalk(bot, p)) return null
    return rootedPlankFooting(bot, st, p, prepColumns, woodSpace, reserved, rooted)
  }
  const standing = (result, stand, proof, approach) => {
    const choice = { ...result, stand, approach }
    if (proof !== true) choice.rootedFooting = proof
    else if (result.cell.kind === 'stone' && !independentStoneStand(bot, st, result.cell, stand, prepColumns)) choice.naturalStand = true
    if (result.cell.kind === 'frame') choice.frameFloor = frameFloorState(bot, stand)
    return choice
  }
  for (const course of cache.structureCourses) {
    if (!course) continue
    const options = []
    const counts = {}
    for (const cell of course) {
      if (cell.kind === 'stone' ? !stock.stone && woodSpace : !woodSpace || !stock[cell.kind]) continue
      if (prepColumns.has(`${cell.x},${cell.z}`) || reserved.has(`${cell.x},${cell.y},${cell.z}`)) continue
      // Reuse the target observation in this synchronous course scan. The
      // dispatcher and placement guard still read it afresh.
      const target = blockAtXYZ(bot, cell.x, cell.y, cell.z) ?? null
      if (blueprint.matches(cell.kind, target?.name)) continue
      options.push({ cell, target })
      counts[cell.kind] = (counts[cell.kind] || 0) + 1
    }
    if (!options.length) continue
    // Distribute admitted work on this course by fleet slot. Keep an existing
    // safe approach and fall back when fewer targets than workers are usable.
    const near = options.sort((a, b) => (b.cell.idx === pinned) - (a.cell.idx === pinned) ||
      distance(a.cell) - distance(b.cell) || a.cell.idx - b.cell.idx)
    const workable = []
    let fallback = null
    let spareStands = FLEET_CANDIDATES
    let spareRoutes = FLEET_CANDIDATES
    const matching = choice => !prefer || (prefer(choice.cell) && (!choice.approach || prefer(choice.stand)))
    const select = choice => {
      if (choice.cell.idx === pinned || !choice.funded || matching(choice)) return choice
      if (!fallback || (prefer(choice.cell) && !prefer(fallback.cell))) fallback = choice
      return null
    }
    for (const { cell: c, target } of near) {
      if (fallback) {
        if (spareStands-- <= 0) break
        if (!prefer(c)) continue
      }
      const hold = st.blocked?.[bkey(st, c.idx)]
      if (hold?.retired || hold?.until > now) { gate ??= hold.why || 'cell cooling down'; continue }
      const center = stoneStance.seesTop(bot, pos, c)
      // A terrace lip can hide the centre even after the side walk was released.
      const corner = !center && c.kind === 'stone' && feet.y === c.y + 2 &&
        Math.abs(feet.x - c.x) + Math.abs(feet.z - c.z) === 1 &&
        bot.entity.onGround && !bot.pathfinder.isMoving() &&
        stoneStance.fullBlock(blockAtXYZ(bot, c.x, c.y - 1, c.z)) && visibleTopCorner(bot, pos, c)
      const visible = center || corner
      const knownArea = cache.stoneWalkArea
      if (!visible && knownArea?.visited.has(`${feet.x},${feet.y},${feet.z}`) && knownArea.misses.get(c.idx) > now) {
        noStand = true
        continue
      }
      const wood = FLEET_TOP_WOOD.has(c.kind)
      if (wood && !woodSpace(c)) continue
      const supportStates = c.kind === 'frame' || (wood && below(c) === 'planks') ? new Map() : null
      const reason = independentStoneGate(bot, st, c, supportStates && ((support, state) => {
        if (!woodSpace(support)) return false
        supportStates.set(support.y, state)
        return true
      }), target)
      if (reason) { gate ??= reason; continue }
      const result = { cell: c, prepColumns, funded: stock[c.kind], left: counts[c.kind] }
      if (wood) result.woodSpace = woodSpace
      if (supportStates) result.supportStates = supportStates
      const entry = ctx.fleetBuildOptions?.targets.get(c.idx)
      if (entry) result.standAllowed = p => buildOptions.allowed(entry, undefined, p)
      const proof = visible && (!result.standAllowed || result.standAllowed(feet)) && (!wood || woodSpace(feet)) && footing(c, feet)
      if (proof) {
        const selected = select(standing(corner ? { ...result, topCursor: corner } : result, feet, proof))
        if (selected) {
          if (!selected.funded || workable[0]?.cell.idx !== pinned) return selected
          fallback = selected
          break
        }
        continue
      }
      workable.push(result)
    }
    // On a narrow beam the next same-slot stand can be four blocks
    // away. Its centre may see the target while the real eye at its
    // edge cannot. Use a visible frame before ordering another walk.
    if (fallback?.cell.kind === 'frame' && (!pinnedStand || pinnedStand.equals(feet))) return fallback
    // Keep slot priority for shared clicks and committed walks. A distant
    // slot should not pull us off a stone only we can place from here.
    if (fallback?.cell.kind === 'stone' && pinned == null && !fleetCastle.roster().some(name => {
      const peer = name !== bot.username && bot.players?.[name]?.entity?.position
      const c = fallback.cell
      return peer && Math.hypot(peer.x - c.x - 0.5, peer.z - c.z - 0.5) <= 5
    })) return fallback
    for (const result of workable) {
      const c = result.cell
      if (c.idx !== pinned && fallback) {
        if (matching(fallback) || spareRoutes-- <= 0) break
        if (!prefer?.(c)) continue
      }
      area ||= stoneStance.connected(bot, cache, pos, walkable, st.site, blueprint.siteDimensions(st.rot, st.blueprintVersion), cache.departure)
      if (!(area.misses.get(c.idx) > now)) {
        // The immediate pass above already tested this exact eye. Do not
        // ask Baritone to re-enter the block it is already standing on.
        const avoid = c.kind === 'stone' && ctx.hiddenStoneStands?.filter(h =>
          h.project === st && h.until > now && h.cell === c.idx && (h.failedWalk || h.support == null))
        const allowed = p => (c.kind !== 'frame' || !p.equals(feet)) &&
          (!avoid || !avoid.some(h => p.equals(h.stand))) &&
          (!result.standAllowed || result.standAllowed(p)) && (!result.woodSpace || result.woodSpace(p))
        const stancePreference = result.funded && prefer?.(c) ? prefer : null
        const nearest = (from, suitable) => stoneStance.nearest(bot, from, pos, c, p => allowed(p) && suitable(p), undefined, stancePreference)
        const keep = c.idx === pinned && area.visited.has(`${pinnedStand.x},${pinnedStand.y},${pinnedStand.z}`) &&
          stoneStance.seesTop(bot, pinnedStand.offset(0.5, 0, 0.5), c) && allowed(pinnedStand) && footing(c, pinnedStand)
        const stand = keep ? pinnedStand : nearest(area, p => footing(c, p))
        if (stand) {
          const proof = footing(c, stand)
          const natural = c.kind === 'stone' && !independentStoneStand(bot, st, c, stand, prepColumns)
          const ordinary = c.kind !== 'frame' && proof === true && !natural
          if (proof && stoneStance.routeClear(bot, area, pos, stand, ordinary ? walkable : deckWalk)) {
            const selected = select(standing(result, stand, proof, area))
            if (selected) return selected
            continue
          }
          if (ordinary) {
            // Re-flood on the next read. Never dispatch the stale walk.
            cache.stoneWalkArea = null
            if (fallback) return fallback
            return { gate: 'connected approach changed' }
          }
          if (c.kind !== 'frame') {
            const alternate = nearest(area, p => independentStoneStand(bot, st, c, p, prepColumns))
            if (alternate && stoneStance.routeClear(bot, area, pos, alternate, walkable)) {
              const selected = select(standing(result, alternate, true, area))
              if (selected) return selected
              continue
            }
          }
          // A lawful deck detour can go around a peer reservation that the
          // ordinary connectivity graph did not exclude.
          const scope = [...reserved].join('|')
          if (cache.rootedDeckWalk?.scope !== scope) cache.rootedDeckWalk = { scope }
          const strict = stoneStance.connected(bot, cache.rootedDeckWalk, pos, deckWalk, st.site, blueprint.siteDimensions(st.rot, st.blueprintVersion), cache.departure)
          const alternate = nearest(strict, p => footing(c, p))
          if (alternate) {
            const alternateProof = footing(c, alternate)
            if (alternateProof && stoneStance.routeClear(bot, strict, pos, alternate, deckWalk)) {
              const selected = select(standing(result, alternate, alternateProof, strict))
              if (selected) return selected
              continue
            }
            cache.rootedDeckWalk = null
          }
        }
        if (!result.standAllowed) area.misses.set(c.idx, now + OCC_WAIT_MS)
      }
      noStand = true
    }
    if (fallback) return fallback
  }
  return { gate: noStand ? NO_STANCE : gate || 'all stone course targets already laid or in pending prep columns' }
}

// Place first-course perimeter posts from the yard side. A fence is 1.5 blocks
// high: an exterior stance can lose its only exit when this one post appears.
// The witnessed way back to the entrance stays strictly inside the perimeter.
function gradeFenceChoice(bot, ctx, st, columns, access, policy, now) {
  const pos = bodyPos(bot), cache = ctx.castlePrep
  if (!pos || !cache || access.error || policy?.error || ctx.castleCarry || bot.entity?.onGround !== true) return null
  const funded = usable(bot, 'fence', ctx) > 0
  let inPack = false
  if (!funded) {
    // At most ten planks for a table, sticks and one recipe. Retain the
    // normal plank reserve even when no workbench or sticks are available.
    if (usable(bot, 'planks', ctx) < 10 || fetchHeld(ctx, 'fence', now)) return null
    const woods = new Map()
    for (const item of bot.inventory.items()) {
      if (ITEM.planks(item.name)) woods.set(item.name, (woods.get(item.name) || 0) + item.count)
    }
    const canCraft = [...woods].some(([name, count]) => {
      const fence = bot.registry?.itemsByName?.[name.replace(/_planks$/, '_fence')]
      return count >= 10 && fence && bot.recipesAll?.(fence.id, null, true)?.length
    })
    if (!canCraft) return null
    // The ten spare boards also fund the intermediates. Each must already
    // be carried or have a recipe in this body's registry.
    const items = bot.inventory.items()
    inPack = [['stick', 2], ['crafting_table', 1]].every(([name, count]) => {
      if (items.reduce((n, it) => n + (it.name === name ? it.count : 0), 0) >= count) return true
      const item = bot.registry.itemsByName[name]
      return item && bot.recipesAll(item.id, null, true)?.length > 0
    })
  }
  const size = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  const ring = blueprint.fenceBounds(st)
  const inside = p => p.x > ring.x0 && p.x < ring.x1 && p.z > ring.z0 && p.z < ring.z1
  const walkable = placementWalkStand(bot, ctx, access, policy, {})
  const walk = (b, p) => deckWalkOpen(access.reserved, p) && walkable(b, p)
  const yard = (b, p) => inside(p) && walk(b, p)
  const entry = entrance(st)
  const apron = new Vec3(entry.x, entry.y, entry.z)
  const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  cache.gradeFences ??= cells.filter(c => c.kind === 'fence' && c.dy === 0 && !inside(c) && !onDoorPath(st, c.x, c.z))
  const estates = {}
  function target(c, currentAccess, permit, sites, prepColumns = columns) {
    return !currentAccess.error && !prepColumns.has(`${c.x},${c.z}`) &&
      plankSpaceAllowed(bot, ctx, c, permit, sites, currentAccess.reserved) && deckWalkOpen(currentAccess.reserved, c) &&
      AIR.has(nameAt(bot, c)) && stoneStance.fullBlock(blockAtXYZ(bot, c.x, c.y - 1, c.z)) &&
      !flat.threatenedByPlayer(othersOnly(bot), c.x, c.y, c.z) && !flat.cellOccupiedByMob(bot, c.x, c.y + 1, c.z) &&
      !independentStoneGate(bot, st, c) && !lavaNear(bot, c)
  }
  const options = cache.gradeFences.filter(c => {
    const hold = st.blocked?.[bkey(st, c.idx)]
    return !hold?.retired && !(hold?.until > now) && !columns.has(`${c.x},${c.z}`) && AIR.has(nameAt(bot, c))
  })
  if (!options.length) return null
  const egress = stoneStance.connected(bot, cache.fenceYard ||= {}, apron, yard, st.site, size)
  if (!egress.visited.size) return null
  const area = stoneStance.connected(bot, cache.fenceApproach ||= {}, pos, walk, st.site, size, cache.departure)
  const distance = c => (c.x + 0.5 - pos.x) ** 2 + (c.z + 0.5 - pos.z) ** 2
  const pinned = ctx.fleetCastleWalk?.stone
  options.sort((a, b) => (b.idx === pinned) - (a.idx === pinned) || distance(a) - distance(b))
  for (const cell of options) {
    if (!target(cell, access, policy, estates)) continue
    const previous = ctx.fleetBuildOptions?.targets.get(cell.idx)
    const standAllowed = (p, currentAccess = access, permit = policy, sites = estates) =>
      !currentAccess.error && inside(p) && deckWalkOpen(currentAccess.reserved, p) &&
      (!previous || buildOptions.allowed(previous, undefined, p)) &&
      plankSpaceAllowed(bot, ctx, p, permit, sites, currentAccess.reserved) && independentStoneStand(bot, st, cell, p, columns) &&
      stoneStance.routeClear(bot, egress, apron, new Vec3(p.x, p.y, p.z),
        (b, q) => inside(q) && deckWalkOpen(currentAccess.reserved, q) && safeStoneStand(b, q))
    const stand = stoneStance.nearest(bot, area, pos, cell, standAllowed)
    if (!stand || !stoneStance.routeClear(bot, area, pos, stand, walk)) continue
    const checkFence = feet => {
      const current = accessRecord.snapshot(bot, st), permit = capPermit.read(bot, st), sites = {}
      return bot.entity?.onGround === true && target(cell, current, permit, sites) && standAllowed(feet, current, permit, sites)
    }
    // The existing fetch can hand back the first finished recipe as soon
    // as one post is usable. It need not acquire logs for the whole ring.
    const packCraft = inPack && {
      cell, open: (current, permit, prep) => target(cell, current, permit, {}, prep),
    }
    return { cell, stand, funded, left: 1, prepColumns: columns, standAllowed, checkFence, packCraft }
  }
  return null
}

// A side click needs a settled, matching path of permanent boards to planned stone.
function settledBoard(bot, st, at, board) {
  return done(bot, board) && !missingPlanFloor(bot, at, board) &&
    !stoneCourseColumnGate(bot, st, { ...board, y: st.site.y }, board)
}

const MAX_ROOTED_FOOTING_BOARDS = 128

function deckFootingPart(bot, st, at, cell) {
  if (!cell || (cell.kind !== 'stone' && cell.kind !== 'planks')) return null
  const block = blockAtXYZ(bot, cell.x, cell.y, cell.z)
  if (!Number.isSafeInteger(block?.stateId) || !stoneStance.fullBlock(block)) return null
  const solid = cell.kind === 'planks' ? settledBoard(bot, st, at, cell) : done(bot, cell) && !stoneCourseColumnGate(bot, st, cell)
  return solid ? { cell, state: block.stateId } : null
}

function deckFootingOpen(cell, columns, space, reserved) {
  return !columns.has(`${cell.x},${cell.z}`) && space(cell) &&
    deckWalkOpen(reserved, new Vec3(cell.x, cell.y + 1, cell.z))
}

function rootedPlankFooting(bot, st, feet, columns, space, reserved, memo) {
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const floor = at.get(`${feet.x},${feet.y - 1},${feet.z}`)
  if (floor?.kind !== 'planks') return null
  if (memo.proofs.has(floor.idx)) return memo.proofs.get(floor.idx)
  const part = cell => {
    if (!memo.parts.has(cell.idx)) {
      memo.parts.set(cell.idx, deckFootingOpen(cell, columns, space, reserved) ? deckFootingPart(bot, st, at, cell) : null)
    }
    return memo.parts.get(cell.idx)
  }
  const first = part(floor)
  if (!first) return null
  const queue = [first], seen = new Set([floor.idx])
  let limited = false
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i], { cell: p } = parent
    for (const [dx, dz] of SIDES4) {
      const cell = at.get(`${p.x + dx},${p.y},${p.z + dz}`)
      if (!cell || seen.has(cell.idx)) continue
      seen.add(cell.idx)
      const next = part(cell)
      if (!next) continue
      if (cell.kind === 'stone') {
        const proof = [next]
        for (let p = parent; p; p = p.parent) proof.push({ cell: p.cell, state: p.state })
        for (let j = 1; j < proof.length; j++) memo.proofs.set(proof[j].cell.idx, proof.slice(0, j + 1))
        return proof
      }
      if (queue.length < MAX_ROOTED_FOOTING_BOARDS) queue.push({ ...next, parent })
      else limited = true
    }
  }
  if (limited) memo.proofs.set(floor.idx, null)
  else for (const { cell } of queue) memo.proofs.set(cell.idx, null)
  return null
}

function rootedPlankReady(bot, ctx, st, local, policy, access, estates) {
  const floor = local.rootedFooting.at(-1)?.cell
  if (!floor || !local.stand.offset(0, -1, 0).equals(floor)) return false
  if (!ctx.work || ctx.paused || ctx.lead || ctx.body?.owner !== 'work' ||
      access.error || policy?.error || !safeStoneStand(bot, local.stand)) return false
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const space = p => plankSpaceAllowed(bot, ctx, p, policy, estates, access.reserved)
  return local.rootedFooting.every(({ cell, state }) => deckFootingOpen(cell, local.prepColumns, space, access.reserved) &&
    deckFootingPart(bot, st, at, cell)?.state === state)
}

function sidePlankReady(bot, st, cell, side, at) {
  const { support, root } = side
  if (root && (nameAt(bot, root) !== side.rootName || !done(bot, root))) return false
  for (let link = side.path; link; link = link.parent) {
    if (nameAt(bot, link.board) !== link.name || !settledBoard(bot, st, at, link.board)) return false
  }
  if ((!root && !done(bot, support)) || !AIR.has(nameAt(bot, cell)) || missingPlanFloor(bot, at, cell) ||
      flat.cellOccupied(bot, cell.x, cell.y, cell.z) || flat.cellOccupiedByMob(bot, cell.x, cell.y, cell.z) ||
      enclosed.trapsSelf(bot, cell) || lavaNear(bot, cell) || stoneCourseColumnGate(bot, st, root || support)) return false
  return !stoneCourseColumnGate(bot, st, { x: cell.x, y: st.site.y, z: cell.z })
}

function stoneSideReady(bot, ctx, st, cell, side, access, policy, estates) {
  const bottom = new Vec3(cell.x, cell.y - 1, cell.z)
  return !access.error && !policy?.error &&
    [cell, side.support, bottom].every(p => plankSpaceAllowed(bot, ctx, p, policy, estates, access.reserved)) &&
    buildOptions.sameState(blockAtXYZ(bot, cell.x, cell.y, cell.z), side.targetState) &&
    buildOptions.sameState(blockAtXYZ(bot, side.support.x, side.support.y, side.support.z), side.refState) &&
    buildOptions.sameState(bot.blockAt(bottom), side.floorState) &&
    !independentStoneGate(bot, st, cell)
}

function sideStoneTransit(bot, ctx, access, policy, estates) {
  return (b, p) => {
    if (access.error || policy?.error || !deckWalkOpen(access.reserved, p) ||
        !safeStoneStand(b, p, dryMasonryCover(b, p))) return false
    const below = p.offset(0, -1, 0), floor = b.blockAt(below)
    return stoneStance.fullBlock(floor) && !HAZARDOUS_FOOTING.has(floor.name) &&
      String(floor.getProperties?.()?.waterlogged) !== 'true' &&
      !flat.cellOccupiedByPlayer(othersOnly(b), p.x, p.y + 1, p.z) && !flat.cellOccupiedByMob(b, p.x, p.y + 1, p.z) &&
      plankSpaceAllowed(b, ctx, p, policy, estates, access.reserved) &&
      plankSpaceAllowed(b, ctx, below, policy, estates, access.reserved)
  }
}

function sideStoneChoice(bot, ctx, st, prepColumns, now, access, policy, estates, prefer) {
  const pos = bodyPos(bot), cache = ctx.castlePrep
  if (!pos || !cache || bot.entity?.onGround !== true || pos.y - Math.floor(pos.y) >= 0.02 ||
      cache.sideStoneRetryAt > now) return null
  const feet = pos.floored()
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  if (!cache.sideStoneTargets) {
    cache.sideStoneTargets = cache.structureCourses.flatMap(course => course.filter(c => c.kind === 'stone').map(cell => ({
      cell,
      faces: SIDESTEPS.flatMap(([dx, dz]) => {
        const support = at.get(`${cell.x - dx},${cell.y},${cell.z - dz}`)
        return support?.kind === 'stone' ? [{ support, face: new Vec3(dx, 0, dz) }] : []
      }),
    })).filter(entry => entry.faces.length))
  }
  const safe = sideStoneTransit(bot, ctx, access, policy, estates)
  const terrain = cache.sideStoneTerrain ||= {}
  const stateOf = ({ name, stateId }) => ({ name, stateId })
  let area = null
  let fallback = null
  let scanned = 0
  const targets = cache.sideStoneTargets
  const start = cache.sideStoneCursor || 0
  for (let i = 0; i < targets.length; i++) {
    const index = (start + i) % targets.length
    const { cell, faces } = targets[index]
    const hold = st.blocked?.[bkey(st, cell.idx)]
    if (prepColumns.has(`${cell.x},${cell.z}`) || hold?.retired || hold?.until > now || placementDeferred(bot, cell)) continue
    const targetState = blockAtXYZ(bot, cell.x, cell.y, cell.z)
    if (!AIR.has(targetState?.name) || !Number.isSafeInteger(targetState.stateId)) continue
    const floorState = blockAtXYZ(bot, cell.x, cell.y - 1, cell.z)
    if (!stoneStance.fullBlock(floorState) || !Number.isSafeInteger(floorState.stateId)) continue
    let admissible = false
    for (const { support, face } of faces) {
      const refState = blockAtXYZ(bot, support.x, support.y, support.z)
      if (!stoneStance.fullBlock(refState) || !Number.isSafeInteger(refState.stateId) || !blueprint.matches('stone', refState.name)) continue
      const side = { masonry: true, support, face, targetState: stateOf(targetState), refState: stateOf(refState), floorState: stateOf(floorState) }
      if (!stoneSideReady(bot, ctx, st, cell, side, access, policy, estates)) continue
      admissible = true
      const tried = buildOptions.current(ctx, st, now)?.targets.get(cell.idx)
      const standAllowed = tried && (p => buildOptions.allowed(tried, support.idx, p))
      const suitable = p => (!standAllowed || standAllowed(p)) && safe(bot, p) &&
        (independentStoneStand(bot, st, cell, p, prepColumns) || naturalConstructionStand(bot, ctx, st, p, access, policy, estates, true))
      const visible = (b, p) => reachable(b, cell, p) && stoneStance.seesFace(b, p, support, face)
      let stand = suitable(feet) && visible(bot, pos) ? feet : null
      // The terrace lip can hide both the floor and the centre of a side.
      if (!stand && feet.y === cell.y + 2 && Math.abs(feet.x - cell.x) + Math.abs(feet.z - cell.z) === 1 &&
          suitable(feet) && reachable(bot, cell, pos)) {
        const cursor = upperSideCursor(bot, pos, side)
        if (cursor) { side.cursor = cursor; stand = feet }
      }
      let approach = null
      if (!stand) {
        area ||= stoneStance.connected(bot, terrain, pos, safe, st.site, blueprint.siteDimensions(st.rot, st.blueprintVersion))
        // The actual eye already failed here. A voxel goal cannot recenter it.
        // Keep the failed approach across fetch trips, but allow a valid shot from here.
        const avoid = ctx.hiddenStoneStands?.filter(h => h.project === st && h.until > now &&
          h.cell === cell.idx && (h.failedWalk || h.support === support.idx))
        stand = stoneStance.nearest(bot, area, pos, cell,
          p => !p.equals(feet) && !avoid?.some(h => p.equals(h.stand)) && suitable(p), visible, prefer?.(cell) ? prefer : null)
        if (stand && stoneStance.routeClear(bot, area, pos, stand, safe)) approach = area
        else stand = null
      }
      if (stand) {
        const choice = { cell, side, stand, approach, prepColumns, reserved: access.reserved, standAllowed, funded: true, left: 1,
          naturalStand: !independentStoneStand(bot, st, cell, stand, prepColumns) }
        if (!prefer || (prefer(cell) && (!approach || prefer(stand)))) return choice
        if (!fallback || (prefer(cell) && !prefer(fallback.cell))) fallback = choice
      }
    }
    if (admissible && ++scanned >= FLEET_CANDIDATES) {
      cache.sideStoneCursor = (index + 1) % targets.length
      break
    }
  }
  if (!fallback) {
    terrain.stoneWalkArea = null
    cache.sideStoneRetryAt = now + OCC_WAIT_MS
  }
  return fallback
}

function upperSideCursor(bot, pos, { support, face }) {
  for (const inset of [0.125, 0.875]) {
    const cursor = { x: face.x ? (1 + face.x) / 2 : inset, y: 0.875, z: face.z ? (1 + face.z) / 2 : inset }
    if (stoneStance.seesFace(bot, pos, support, face, cursor)) return cursor
  }
}

function seesIndependent(bot, pos, local) {
  return local.side ? stoneStance.seesFace(bot, pos, local.side.support, local.side.face, local.side.cursor) : stoneStance.seesTop(bot, pos, local.cell, local.topCursor)
}

function deckWalkOpen(reserved, p) {
  return ![p.y - 1, p.y, p.y + 1].some(y => reserved.has(`${p.x},${y},${p.z}`))
}

function sidePlankChoice(bot, ctx, st, prepColumns, reserved, plankSpace, now, walkable, prefer, extend = true) {
  const cache = ctx.castlePrep, pos = bodyPos(bot)
  if (!cache || !pos) return null
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  if (!cache.sidePlanks) {
    cache.sidePlanks = []
    for (const cell of cells) {
      if (cell.kind !== 'planks' || cell.dy <= 0) continue
      for (const [dx, dz] of SIDES4) {
        const support = at.get(`${cell.x - dx},${cell.y},${cell.z - dz}`)
        if (support?.kind === 'stone') cache.sidePlanks.push({ cell, side: { support, face: new Vec3(dx, 0, dz) } })
      }
    }
  }
  const direct = [], anchors = []
  for (const candidate of cache.sidePlanks) {
    const { cell, side } = candidate
    const name = nameAt(bot, cell)
    if (AIR.has(name)) {
      if (done(bot, side.support)) direct.push(candidate)
    } else if (blueprint.matches('planks', name) && done(bot, side.support)) anchors.push(candidate)
  }
  const choose = options => chooseDeckStand(bot, ctx, st, prepColumns, reserved, plankSpace, now, at, options, walkable, prefer)
  const first = choose(direct)
  if (first || !anchors.length) return first
  // Multiple stone roots can reach the same deck. Keep one shortest verified
  // path per board; incomplete roots must not shadow a sound alternate.
  const clean = p => !prepColumns.has(`${p.x},${p.z}`) && plankSpace(p)
  const roots = new Map(), reached = new Set()
  let frontier = []
  function addBoard(queue, board, name, root, rootName, parent) {
    if (reached.has(board.idx) || !clean(board) || !settledBoard(bot, st, at, board)) return
    reached.add(board.idx)
    queue.push({ board, name, root, rootName, parent })
  }
  for (const { cell: support, side: { support: root } } of anchors) {
    if (!roots.has(root.idx)) roots.set(root.idx, clean(root) && !stoneCourseColumnGate(bot, st, root) ? nameAt(bot, root) : null)
    const rootName = roots.get(root.idx)
    if (rootName) addBoard(frontier, support, nameAt(bot, support), root, rootName, null)
  }
  while (frontier.length) {
    const extensions = [], next = []
    for (const path of frontier) {
      const { board: support, root, rootName } = path
      for (const [dx, dz] of SIDES4) {
        const cell = at.get(`${support.x + dx},${support.y},${support.z + dz}`)
        if (cell?.kind !== 'planks') continue
        const name = nameAt(bot, cell)
        if (AIR.has(name)) extensions.push({ cell, side: { support, root, rootName, path, face: new Vec3(dx, 0, dz) } })
        else if (extend && blueprint.matches('planks', name)) addBoard(next, cell, name, root, rootName, path)
      }
    }
    const choice = choose(extensions)
    if (choice) return choice
    frontier = next
  }
  return null
}

function chooseDeckStand(bot, ctx, st, prepColumns, reserved, plankSpace, now, at, options, walkable, prefer) {
  if (!options.length) return null
  const cache = ctx.castlePrep, pos = bodyPos(bot)
  const feet = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const safe = (b, p) => deckWalkOpen(reserved, p) && walkable(b, p)
  const clean = p => !prepColumns.has(`${p.x},${p.z}`) && plankSpace(p)
  const pinned = ctx.fleetCastleWalk?.stone
  // Nearby workers share a gallery edge. Favour their own boards within
  // one fleet width, without sending anyone across the hall for a slot.
  const penalty = prefer ? fleetCastle.roster().length : 0
  const distance = c => Math.hypot(c.x - pos.x, c.y - pos.y, c.z - pos.z) + (prefer && !prefer(c) ? penalty : 0)
  options.sort((a, b) => (b.cell.idx === pinned) - (a.cell.idx === pinned) || distance(a.cell) - distance(b.cell))
  const workable = []
  const standOk = (c, p) => deckWalkOpen(reserved, p) && clean(p) && independentStoneStand(bot, st, c, p, prepColumns)
  for (const { cell, side } of options) {
    const hold = st.blocked?.[bkey(st, cell.idx)]
    if (hold?.retired || hold?.until > now || placementDeferred(bot, cell) || !clean(cell) || !clean(side.support)) continue
    const local = { cell, side, woodSpace: plankSpace, prepColumns, reserved, funded: true, left: options.length }
    const entry = ctx.fleetBuildOptions?.targets.get(cell.idx)
    if (entry) local.standAllowed = p => buildOptions.allowed(entry, side.support.idx, p)
    if ((!local.standAllowed || local.standAllowed(feet)) && seesIndependent(bot, pos, local) && standOk(cell, feet) && sidePlankReady(bot, st, cell, side, at)) return { ...local, stand: feet }
    workable.push(local)
  }
  if (!workable.length || (!cache.departure && !safe(bot, feet))) return null
  const signature = [...reserved].join('|')
  if (cache.deckWalk?.signature !== signature) cache.deckWalk = { signature }
  const area = stoneStance.connected(bot, cache.deckWalk, pos, safe, st.site, blueprint.siteDimensions(st.rot, st.blueprintVersion), cache.departure)
  for (const local of workable) {
    const c = local.cell
    // The real eye already failed the direct click above. A walk to
    // this same voxel can complete without changing the view.
    const stand = stoneStance.nearest(bot, area, pos, c,
      p => !p.equals(feet) && (!local.standAllowed || local.standAllowed(p)) && standOk(c, p),
      (b, p) => seesIndependent(b, p, local), prefer)
    if (!stand || !sidePlankReady(bot, st, c, local.side, at)) continue
    if (stoneStance.routeClear(bot, area, pos, stand, safe)) return { ...local, stand }
    cache.deckWalk = null
    break
  }
  return null
}

// The ordinary walk can leave a grounded body's exact short-grass cell.
function placementWalkStand(bot, ctx, access, policy, estates) {
  const pos = bodyPos(bot)
  if (!pos || bot.entity.onGround !== true || pos.y - Math.floor(pos.y) > 0.01) return safeStoneStand
  const origin = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const grass = blockAtXYZ(bot, origin.x, origin.y, origin.z)
  if (grass?.name !== 'short_grass' || grass.boundingBox !== 'empty' || grass.shapes?.length !== 0 ||
      access.error || !deckWalkOpen(access.reserved, origin) || !plankSpaceAllowed(bot, ctx, origin, policy, estates, access.reserved)) return safeStoneStand
  if (!stoneStance.fullBlock(blockAtXYZ(bot, origin.x, origin.y - 1, origin.z)) ||
      flat.cellOccupiedByPlayer(othersOnly(bot), origin.x, origin.y + 1, origin.z) ||
      flat.cellOccupiedByMob(bot, origin.x, origin.y + 1, origin.z)) return safeStoneStand
  return (b, p) => safeStoneStand(b, p, origin.equals(p) ? 'short_grass' : undefined)
}

const HAZARDOUS_FOOTING = new Set(['magma_block', 'cactus', 'campfire', 'soul_campfire', 'powder_snow', 'sweet_berry_bush', 'fire', 'soul_fire', 'wither_rose', 'pointed_dripstone', 'cobweb'])

// Leaf litter can cover a dry corridor without changing its collision.
// Only the independent construction route uses this test; the destination
// and the dig, quarry, and support checks still require their own footing.
function constructionWalkStand(bot, ctx, access, policy, estates, ordinary = placementWalkStand(bot, ctx, access, policy, estates)) {
  if (access.error || policy?.error) return ordinary
  const nearby = othersOnly(bot)
  return (b, p) => {
    if (ordinary(b, p)) return true
    if (!stoneStance.dryLeafLitter(blockAtXYZ(b, p.x, p.y, p.z))) return false
    const floor = blockAtXYZ(b, p.x, p.y - 1, p.z)
    return stoneStance.fullBlock(floor) && !HAZARDOUS_FOOTING.has(floor.name) &&
      String(floor.getProperties?.()?.waterlogged) !== 'true' && safeStoneStand(b, p, 'leaf_litter') &&
      deckWalkOpen(access.reserved, p) && plankSpaceAllowed(b, ctx, p, policy, estates, access.reserved) &&
      !flat.cellOccupiedByPlayer(nearby, p.x, p.y + 1, p.z) && !flat.cellOccupiedByMob(b, p.x, p.y + 1, p.z)
  }
}

function projectDeparture(bot, ctx, access, policy, walk, bedEdge = false) {
  const pos = walk?.from || bodyPos(bot)
  if (!pos?.floored || (!walk && bot.entity.onGround !== true) || bot.isSleeping || access.error || policy?.error) return null
  const bed = bedEdge && stoneStance.bedEdgeContact(bot, pos)
  if ((bedEdge && !bed) || (walk?.bedSupport && (!bed || bed.state !== walk.bedSupport.state || !bed.p.equals(walk.bedSupport.p)))) return null
  // A valid flood root (connected's own test) needs no departure.
  if (!bed && stoneStance.fullFooting(bot, pos.floored(), safeStoneStand)) return null
  const nearby = othersOnly(bot), estates = {}, origin = pos.floored()
  const clear = (p, transit = false, occupiedSupport = false) => {
    const foot = blockAtXYZ(bot, p.x, p.y, p.z), below = blockAtXYZ(bot, p.x, p.y - 1, p.z)
    return [foot, below].every(b => b && !flat.isLiquidName(b.name) && !HAZARDOUS_FOOTING.has(b.name) &&
      String(b.getProperties?.()?.waterlogged) !== 'true') &&
      deckWalkOpen(access.reserved, p) && (transit
        ? (occupiedSupport || AIR.has(below.name) || policy?.caps?.get(`${p.x},${p.z}`)?.y !== p.y - 1) && !savedEstateDeny(bot, ctx, p, estates)
        : plankSpaceAllowed(bot, ctx, p, policy, estates, access.reserved)) &&
      // The body already stands in its origin; a co-occupant cannot veto leaving it.
      (p.equals(origin) || ![0, 1, 2].some(dy => flat.cellOccupiedByPlayer(nearby, p.x, p.y + dy, p.z) || flat.cellOccupiedByMob(bot, p.x, p.y + dy, p.z)))
  }
  if (bed) return stoneStance.bedEdgeDeparture(bot, pos, bed, safeStoneStand, clear, walk?.goal)
  const usual = stoneStance.departure(bot, pos, safeStoneStand, clear, walk?.goal, null, fleetCastle.memberIndex(bot))
  const pin = walk?.edgeSupport
  if (usual) return pin ? null : usual
  if (!bot.entity.onGround || (!walk && bot.pathfinder?.isMoving?.() && ctx.fleetCastleWalk?.goal !== bot.pathfinder.goal)) return null
  const transitClear = (p, contact) => clear(p, true, contact)
  const grass = stoneStance.grassSupport(bot, pos.floored())
  const to = grass && safeStoneStand(bot, grass.p, 'short_grass') ? stoneStance.departure(bot, pos, safeStoneStand, transitClear, walk?.goal, grass)
    : stoneStance.edgeDeparture(bot, pos, safeStoneStand, transitClear, walk?.goal)
  if (pin) {
    if (!to?.edgeSupport || !pin.p.equals(to.edgeSupport.p) || pin.grass !== to.edgeSupport.grass || pin.floor !== to.edgeSupport.floor) return null
    const feet = bodyPos(bot)
    if (Math.abs(feet.y - to.y) > 0.02 || ![pin.p, to].some(p => Math.abs(feet.x - p.x - 0.5) < 0.8 && Math.abs(feet.z - p.z - 0.5) < 0.8)) return null
  }
  return to
}

const NO_STANCE = 'no connected stance with a clear support face'
const RELOCATE_RING = 3 // blocks outside the footprint edge: stays inside the site radius
const RELOCATE_RECHECK_MS = 5000
const RELOCATE_WALK_MS = 60000

function cleanupWaiting(bot, ctx, st, job) {
  return job?.mode === 'clean' && !job.error && (wallAccess.suspendedStart(bot, st, job) ||
    (wallAccess.depends(bot, st, job) && !wallAccess.descentStand(bot, ctx, job)))
}

// relocate-stance (h0lo.8): a dry, no-edit standable cell in a ring around the
// footprint, outside the current walk component, on the side with the most
// unfinished structure cells that this episode has not tried. Castle read only.
function relocateStance(bot, ctx, st, access, policy, now) {
  const cache = ctx.castlePrep, area = cache.stoneWalkArea, pos = bodyPos(bot)
  if (!area || !pos || access.error || policy?.error || bot.entity.onGround !== true) return { why: 'unread' }
  if (!area.visited.size) return { why: 'invalid-root' } // the departure row repairs the root first
  const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  const s = st.site, cx = s.x + w / 2, cz = s.z + d / 2
  const sideOf = p => Math.abs(p.x + 0.5 - cx) / w > Math.abs(p.z + 0.5 - cz) / d ? (p.x + 0.5 > cx ? 'e' : 'w') : (p.z + 0.5 > cz ? 's' : 'n')
  const nearby = othersOnly(bot), estates = {}
  const dry = b => b && !flat.isLiquidName(b.name) && String(b.getProperties?.()?.waterlogged) !== 'true'
  const standable = p => !area.visited.has(`${p.x},${p.y},${p.z}`) && stoneStance.fullFooting(bot, p, safeStoneStand) &&
    [p, p.offset(0, -1, 0), p.offset(0, 1, 0)].every(q => dry(blockAtXYZ(bot, q.x, q.y, q.z))) &&
    !HAZARDOUS_FOOTING.has(blockAtXYZ(bot, p.x, p.y - 1, p.z)?.name) && deckWalkOpen(access.reserved, p) &&
    !savedEstateDeny(bot, ctx, p, estates) && ![0, 1].some(dy => flat.cellOccupiedByPlayer(nearby, p.x, p.y + dy, p.z))
  const unfinished = { n: [], e: [], s: [], w: [] }
  for (const c of (cache.structureCourses || []).flat()) if (!blueprint.matches(c.kind, nameAt(bot, c))) unfinished[sideOf(c)].push(c)
  // h0lo.17: tried lives for the episode; only a changed site (a cell placed or lost) reopens the sides.
  const left = Object.values(unfinished).reduce((n, l) => n + l.length, 0)
  if (ctx.castleRelocate?.project !== st || ctx.castleRelocate.left !== left) ctx.castleRelocate = { project: st, left, tried: new Set() }
  const tried = ctx.castleRelocate.tried
  // A recent verdict is reused only while its landing still checks out (a peer may have taken it).
  const last = cache.relocateScan
  if (last?.area === area && now - last.at < RELOCATE_RECHECK_MS && (last.verdict.to
    ? !tried.has(last.verdict.side) && standable(last.verdict.to) : true)) return last.verdict
  const feetY = Math.floor(pos.y)
  // h0lo.17: the landing's own component must hold a stance with a clear support face, or arriving proves nothing.
  const lands = [] // one flood per landing component, shared by the candidates in it
  const landingWorks = (to, cells) => {
    let land = lands.find(l => l.visited.has(`${to.x},${to.y},${to.z}`))
    if (land) return land.works
    land = stoneStance.connected(bot, {}, to, safeStoneStand, s, { w, d })
    lands.push(land)
    const none = new Set()
    const held = c => { const h = st.blocked?.[bkey(st, c.idx)]; return h?.retired || h?.until > now } // as the course picker
    return (land.works = cells.filter(c => !held(c)).sort((a, b) => to.distanceTo(a) - to.distanceTo(b)).slice(0, 64)
      .some(c => stoneStance.nearest(bot, land, to, c, p => independentStoneStand(bot, st, c, p, none))))
  }
  let best = null
  for (const side of ['n', 'e', 's', 'w']) {
    const gain = unfinished[side].length
    if (tried.has(side) || !gain || (best && gain < best.gain)) continue
    lands.length = 0 // works is per side's cells
    const found = []
    for (let r = 1; r <= RELOCATE_RING; r++) {
      const along = side === 'n' || side === 's'
      for (let i = -1; i <= (along ? w : d); i++) {
        const x = along ? s.x + i : side === 'w' ? s.x - r : s.x + w - 1 + r
        const z = along ? (side === 'n' ? s.z - r : s.z + d - 1 + r) : s.z + i
        // h0lo.17: the standable cell nearest the bot's level, not the highest (wall/scaffold tops a no-edit walk cannot reach).
        let pick = null
        for (let y = s.y + 4; y >= s.y - 3; y--) {
          const p = new Vec3(x, y, z)
          if ((!pick || Math.abs(y - feetY) < Math.abs(pick.y - feetY)) && standable(p)) pick = p
        }
        if (pick) found.push(pick)
      }
    }
    if (!found.length) continue
    // shortcut: straight-line distance (climb weighted x3) stands in for the route length; Baritone's noPath gives the side up.
    const cost = p => p.distanceTo(pos) + 3 * Math.max(0, p.y - feetY)
    found.sort((a, b) => cost(a) - cost(b))
    const usable = found.slice(0, 8).filter(p => landingWorks(p, unfinished[side])).slice(0, 4)
    if (!usable.length) continue // no stance there: not walked; rescanned after RELOCATE_RECHECK_MS
    const to = usable[fleetCastle.memberIndex(bot) % usable.length] // co-workers spread over near cells
    const c = Math.round(cost(to))
    if (!best || gain > best.gain || c < best.cost) best = { to, side, gain, cost: c, size: area.visited.size }
  }
  const verdict = best || { why: tried.size ? 'sides-tried' : 'no-candidate' }
  cache.relocateScan = { area, at: now, verdict }
  return verdict
}

function safeStoneStand(bot, p, extraFoot) {
  const floor = blockAtXYZ(bot, p.x, p.y - 1, p.z)
  const foot = nameAt(bot, p)
  return !!floor && floor.boundingBox === 'block' && !isInteractRef(floor.name) &&
    !['magma_block', 'cactus', 'campfire', 'soul_campfire', 'powder_snow'].includes(floor.name) &&
    !flat.isLiquidName(floor.name) && (AIR.has(foot) || (extraFoot && foot === extraFoot)) && AIR.has(nameAt(bot, { ...p, y: p.y + 1 })) &&
    !flat.cellOccupiedByPlayer(othersOnly(bot), p.x, p.y, p.z) && !flat.cellOccupiedByMob(bot, p.x, p.y, p.z)
}

// Side masonry may leave verified noncolliding ground cover in place.
function dryMasonryCover(bot, p) {
  const b = blockAtXYZ(bot, p.x, p.y, p.z)
  if (CLEAR_FLORA.has(b?.name) && b.boundingBox === 'empty' && b.shapes?.length === 0 &&
      String(b.getProperties?.()?.waterlogged) !== 'true') return b.name
}

// Every supporting stone must match the plan down to settled ground. A
// top-face board can also start with a run of individually verified boards.
function stoneCourseColumnGate(bot, st, p, board = null, verifySupport = null) {
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const fullSupport = support => {
    const b = blockAtXYZ(bot, support.x, support.y, support.z)
    return stoneStance.fullBlock(b) && Number.isSafeInteger(b.stateId) &&
      blueprint.matches(support.kind, b.name) && verifySupport(support, b.stateId)
  }
  const foundation = at.get(`${p.x},${st.site.y - 1},${p.z}`)
  if (foundation && (!blueprint.isPlaceTarget(foundation.kind) || !done(bot, foundation) ||
      (verifySupport && !fullSupport(foundation)))) return 'unfinished plan support'
  let lowestPlank = p.y
  let masonry = false
  for (let y = p.y - 1; y >= st.site.y; y--) {
    const support = at.get(`${p.x},${y},${p.z}`)
    if (verifySupport && p.kind === 'planks' && !masonry && support?.kind === 'planks') {
      if (!fullSupport(support)) return 'unfinished plan support'
      lowestPlank = y
      continue
    }
    if (support?.kind !== 'stone' || (verifySupport ? !fullSupport(support) : !done(bot, support))) return 'unfinished plan support'
    masonry = true
  }
  if (verifySupport && !masonry) return 'unfinished plan masonry'
  // A missing grade stone can have intact planned masonry above it.
  const gradeHole = p.kind === 'stone' && p.dy === 0 && AIR.has(nameAt(bot, p))
  const laid = board ? ((_x, y, _z, name) => y === board.y && blueprint.matches('planks', name)) :
    (p.y > st.site.y || gradeHole) && ((x, y, z, name) =>
      (at.get(`${x},${y},${z}`)?.kind === 'stone' && blueprint.isStone(name)) ||
      (y >= lowestPlank && y < p.y && blueprint.matches('planks', name)))
  const column = scanColumn(bot, p.x, p.z, st.site.y, blueprint.siteTop(st.blueprintVersion), laid, at)
  if (column.unknown || column.top !== st.site.y - 1 || column.logs?.length || column.water != null) return 'unsettled or unreadable column'
  return null
}

function independentStoneStand(bot, st, c, p, prepColumns) {
  if (prepColumns.has(`${p.x},${p.z}`) || !safeStoneStand(bot, p)) return false
  return c.dy === 0 || (p.y >= st.site.y && !stoneCourseColumnGate(bot, st, p))
}

// Pending grading in a different column cannot invalidate a stable ledge
// used solely to stand and click. The ledger, dig gates, and target support
// checks still own all mutations to that terrain.
function naturalConstructionStand(bot, ctx, st, p, access, policy, estates, masonry = false) {
  if (p.y < st.site.y || access.error || !safeStoneStand(bot, p, masonry && dryMasonryCover(bot, p))) return false
  const floor = new Vec3(p.x, p.y - 1, p.z)
  const support = blockAtXYZ(bot, floor.x, floor.y, floor.z)
  const planned = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${floor.x},${floor.y},${floor.z}`)
  return !planned && NATURAL_SOLID.has(support?.name) && !/^(?:red_)?sand$|^gravel$/.test(support.name) &&
    String(support.getProperties?.()?.waterlogged) !== 'true' && stoneStance.fullBlock(support) &&
    deckWalkOpen(access.reserved, p) && plankSpaceAllowed(bot, ctx, p, policy, estates, access.reserved) &&
    plankSpaceAllowed(bot, ctx, floor, policy, estates, access.reserved)
}

function independentStoneGate(bot, st, c, verifySupport = null, target = blockAtXYZ(bot, c.x, c.y, c.z)) {
  if (placementDeferred(bot, c)) return 'cell cooling down'
  // The direct top-face click can replace short grass at walking grade.
  const grass = c.dy === 0 && target?.name === 'short_grass' && target.boundingBox === 'empty'
  if ((!AIR.has(target?.name) && !grass) || flat.cellOccupied(bot, c.x, c.y, c.z) || flat.cellOccupiedByMob(bot, c.x, c.y, c.z)) return 'target unreadable or occupied'
  const floor = blockAtXYZ(bot, c.x, c.y - 1, c.z)
  if (!floor || floor.boundingBox !== 'block' || flat.isLiquidName(floor.name) || isInteractRef(floor.name)) return 'no solid direct support'
  const columnGate = stoneCourseColumnGate(bot, st, c, null, verifySupport)
  if (columnGate) return columnGate
  if (c.kind === 'frame' && lavaNear(bot, c)) return 'frame near lava'
  if (enclosed.trapsSelf(bot, c)) return 'would close current escape'
  return null
}

function fleetPrepDeny(bot, guard, c, b, canSidestep = false, cap = null) {
  if (!b) return 'unloaded'
  if (c.changedGrade) return 'outside validated grade'
  if (c.animalExit) {
    if (playerAbove(bot, c.x, c.y, c.z) || flat.cellOccupiedByMob(bot, c.x, c.y + 1, c.z)) return 'occupied'
    guard = { ...guard, castleAnimalExit: c }
  }
  // A wide animal in a pit can overlap several columns. Recheck after
  // the ordinary occupancy wait without spending a placement attempt.
  if (c.prep === 'fill' && flat.cellOccupiedByMob(bot, c.x, c.y, c.z)) return 'mob in fill'
  if (c.prep !== 'fill') {
    // A peer riding a lift needs the entire column for its return to grade.
    if (playerAbove(bot, c.x, c.y, c.z, true)) return 'occupied'
    if (flat.isLiquidName(b.name)) return 'liquid'
    const owner = structureOwner(guard, c, b.name)
    if (owner) return `protected ${owner}`
    if (FOREIGN.test(b.name)) return 'foreign structure'
    let why = denyReason(bot, b, guard, cap?.receipt && c)
    // A stance can change; a trap verdict must never mask an independent
    // structure/yard veto. Only a permitted target gets digCell's sidestep.
    if (canSidestep && (why === 'gravity' || why === 'below-feet')) why = protectedReason(bot, b, guard)
    if (why === 'protected' && yardDigBan(guard.castle, c, b.name)) return 'protected yard'
    if (why) return why
  }
  if (!canSidestep && flat.threatenedSelf(bot, c.x, c.y, c.z)) return 'occupied'
  return flat.threatenedByPlayer(othersOnly(bot), c.x, c.y, c.z) ? 'occupied' : null
}

// A listed coordinate is permission for one observed cap, not for the
// column beneath it. Re-read geometry and estates again before dispatch.
function capSiteDeny(bot, ctx, c, policy) {
  const st = ctx.castle
  if (bot.supportsGuardedDig !== true || st.phase !== 'prep' || !yardDigBan(st, c, 'dirt')) return 'guarded soil dig unavailable'
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  let needed = at.get(`${c.x},${st.site.y - 1},${c.z}`)?.kind === 'dig'
  for (let y = st.site.y; !needed && y < c.y; y++) needed = at.has(`${c.x},${y},${c.z}`)
  if (!needed || c.optionalYard) return 'outside required cap geometry'
  const top = scanColumn(bot, c.x, c.z, st.site.y, blueprint.siteTop(st.blueprintVersion))
  if (top.top !== c.y || top.logs?.length || top.water != null) return 'changed cap column'
  const below = blockAtXYZ(bot, c.x, c.y - 1, c.z)
  if (below?.boundingBox !== 'block' || !NATURAL_SOLID.has(below.name)) return 'unsupported cap'
  if (!AIR.has(nameAt(bot, { ...c, y: c.y + 1 }))) return 'occupied cap headroom'
  for (const [dx, dz] of SIDESTEPS) {
    const b = blockAtXYZ(bot, c.x + dx, c.y, c.z + dz)
    if (!b || flat.isLiquidName(b.name)) return 'wet or unreadable cap edge'
  }
  if (flat.cellOccupiedByMob(bot, c.x, c.y, c.z) || flat.cellOccupiedByMob(bot, c.x, c.y + 1, c.z)) return 'occupied'
  return savedEstateDeny(bot, ctx, c, policy)
}

function savedEstateDeny(bot, ctx, c, policy) {
  const st = ctx.castle
  try {
    const saved = policy.estates ||= memory.personalSites(bot, true)
    for (const home of [ctx.home, ...saved.homes]) {
      if (!home?.site) continue
      if (home.kind === 'castle' && home.castle && blueprint.apronOf(home.castle, c)) return 'protected castle home'
      if (home.kind === 'castle') continue
      const lo = home.interior?.min || home.site
      const hi = home.interior?.max || { x: home.site.x + 7, z: home.site.z + 6 }
      if (c.x >= lo.x - 3 && c.x <= hi.x + 3 && c.z >= Math.min(lo.z, home.site.z) - 3 && c.z <= hi.z + 3) return 'protected house or porch'
    }
    for (const farm of [ctx.farmBuild, ...saved.farms]) {
      const s = farm?.site || farm?.at
      if (s && c.x >= s.x - 1 && c.x <= s.x + farmPlan.W && c.z >= s.z - 1 && c.z <= s.z + farmPlan.D) return 'protected farm'
    }
    for (const other of [...saved.castles, ...(ctx.knownCastles || [])]) {
      if (other !== st && other.fleetId !== st.fleetId && blueprint.apronOf(other, c)) return 'protected peer estate'
    }
  } catch (_) { return 'unreadable estate' }
  return null
}

const CAP_FACES = [new Vec3(0, 1, 0), ...SIDESTEPS.map(([x, z]) => new Vec3(x, 0, z)), new Vec3(0, -1, 0)]
const CAP_WALK_STEPS = 96

function capFace(bot, feet, c, face = null) {
  const eye = feet.y + (bot.entity?.eyeHeight ?? 1.62)
  if (Math.hypot(feet.x - c.x - 0.5, eye - c.y - 0.5, feet.z - c.z - 0.5) > flat.REACH_DIG - 0.5) return null
  if (face) return stoneStance.seesFace(bot, feet, c, face) ? face : null
  return CAP_FACES.find(f => stoneStance.seesFace(bot, feet, c, f)) || null
}

function capWalkOpen(bot, ctx, p, access, policy, safe = safeStoneStand) {
  const floor = blockAtXYZ(bot, p.x, p.y - 1, p.z)
  return !access.error && !policy.error && safe(bot, p) &&
    stoneStance.fullBlock(floor) && Number.isSafeInteger(floor.stateId) &&
    !HAZARDOUS_FOOTING.has(floor.name) && String(floor.getProperties?.()?.waterlogged) !== 'true' &&
    policy.caps.get(`${p.x},${p.z}`)?.y !== p.y - 1 && deckWalkOpen(access.reserved, p) &&
    !savedEstateDeny(bot, ctx, p, policy) &&
    !flat.cellOccupiedByPlayer(othersOnly(bot), p.x, p.y + 1, p.z) && !flat.cellOccupiedByMob(bot, p.x, p.y + 1, p.z)
}

function capPathOpen(bot, ctx, path, start, access, policy, originSafe = safeStoneStand) {
  const nearby = othersOnly(bot)
  for (let i = start; i < path.length; i++) {
    const p = path[i], next = path[i + 1]
    const safe = i === start ? originSafe : safeStoneStand
    if (blockSignature(bot, p.offset(0, -1, 0)) !== p.floor || !capWalkOpen(bot, ctx, p, access, policy, safe)) return false
    if (!next || next.y === p.y) continue
    const head = (p.y < next.y ? p : next).offset(0, 2, 0)
    if (!stoneStance.stepClear(bot, p, next) || access.reserved.has(`${head.x},${head.y},${head.z}`) ||
        flat.cellOccupiedByPlayer(nearby, head.x, head.y, head.z) || flat.cellOccupiedByMob(bot, head.x, head.y, head.z)) return false
  }
  return true
}

function capChoice(bot, ctx, st, c, block, access, policy, cap, now) {
  const pos = bodyPos(bot)
  if (!pos || access.error) return null
  const cached = ctx.castlePrep
  const pinned = ctx.fleetCastleWalk?.cap
  if (pinned?.project === st && pinned.gen === stepGen(ctx) && pinned.cell.idx === c.idx &&
      pinned.receipt === cap.receipt && pinned.state === block.stateId && pinned.signature === policy.signature) return pinned
  if (cached.capRetry?.idx === c.idx && cached.capRetry.until > now) return null
  let best = null, dist = Infinity
  for (const dy of [0, -1, 1]) for (const [dx, dz] of SIDESTEPS) {
    const p = new Vec3(c.x + dx, c.y + dy, c.z + dz)
    const d = pos.distanceTo(p.offset(0.5, 0, 0.5))
    if (d < dist && capWalkOpen(bot, ctx, p, access, policy) && capFace(bot, p.offset(0.5, 0, 0.5), c)) { best = p; dist = d }
  }
  const identity = { project: st, gen: stepGen(ctx), receipt: cap.receipt, state: block.stateId, signature: policy.signature }
  if (best) return { stand: best, ...identity }
  if (bot.entity.onGround !== true || Math.abs(pos.y - Math.floor(pos.y)) > 0.02) return null
  const walkable = (b, p) => capWalkOpen(b, ctx, p, access, policy)
  const origin = pos.floored()
  const cache = cached.capRoute ||= {}
  // Root the bounded search here so the eventual waypoints retain their
  // exact order, even after the body enters the previously explored area.
  const pinnedDeparture = ctx.fleetCastleWalk?.departure && ctx.fleetCastleWalk.project === st ? ctx.fleetCastleWalk : null
  const departure = !walkable(bot, origin) && !(cached.departureRetryAt > now) && projectDeparture(bot, ctx, access, policy, pinnedDeparture)
  const previous = cache.stoneWalkArea
  if (previous && (previous.origin !== `${origin.x},${origin.y},${origin.z}` ||
      !!previous.entry !== !!departure || (previous.entry && !previous.entry.equals(departure)))) cache.stoneWalkArea = null
  const area = stoneStance.connected(bot, cache, pos, walkable, st.site, blueprint.siteDimensions(st.rot, st.blueprintVersion), departure || null)
  const stand = stoneStance.nearest(bot, area, pos, c, p => walkable(bot, p), capFace)
  if (!stand) return null
  const route = stoneStance.pathFromOrigin(area, stand)
  if (route.length > CAP_WALK_STEPS + 1) return null
  const path = route.map(p => Object.assign(p.clone(), { floor: blockSignature(bot, p.offset(0, -1, 0)) }))
  if (!capPathOpen(bot, ctx, path, 0, access, policy)) { cache.stoneWalkArea = null; return null }
  return { stand, path, departure: departure || null, ...identity }
}

function reportPrepWait(bot, st, c, reason, local) {
  const action = local.cell ? `${local.funded ? 'placement candidate' : 'need material'} ${local.cell.kind} at ${local.cell.x} ${local.cell.y} ${local.cell.z}` : local.gate
  const message = `prep blocked: ${nameAt(bot, c) || 'unloaded'} at ${c.x} ${c.y} ${c.z} (${reason}); structure: ${action}` +
    (local.attempt ? `; ${local.attempt}` : '')
  if (st.status !== message) console.log(`castle ${message}`)
  st.status = message
}

// Own litter (g0z.14): before 'complete', every off-plan block in the site
// box (dy 0..SITE_TOP) that is our scaffold — cobblestone by name (digCell's
// restart rule) or a placedByBot ground block — clears like a keep-clear
// cell, bottom-up. Best effort like prep: a refusing one blocks and the
// castle completes without it. Cached 30 s (a full-box scan).
// ponytail: a pillar top out of reach blocks after three strikes; the reach
// invariant keeps tall pillars off the site.
// Band sweep (g0z.44) grown to the apron (g0z.61): after 'complete' the
// scan covers the site box grown by blueprint.CASTLE_APRON in x/z, dy
// -NIGHT_BAND_BELOW..SITE_TOP — the box interior (towers to windows) and
// the pillars/bridges V2, swarm helpers and respawns left around it.
// Sliced (litterSlice): the fence band first, then one x-strip of the grown
// box per call, so no tick reads the whole ~78k cells. Litter (isLitter)
// carries a scaffold name AND is own-placed in the yard ring above the
// floor, or scaffold by shape whoever placed it (owner Q1 2026-10-18).
// Panes sit on plan air cells, so the plan skip covers them; laid decor
// skips by a decor match (own scaffold in an OPEN decor cell still clears —
// it is in the decor's way). The idx strides over the grown box, unique
// across it, on its own base: band blocked entries live until swept (pick,
// below), so refusals escalate to retired instead of re-chasing every 30 s
// — box-litter entries still prune on expiry, so the two modes must not
// share idx space. The base moved from g0z.44's 2100000 with the strides:
// a persisted old entry prunes instead of decoding to another cell.
const LITTER_BOX_BASE = 2000000
const LITTER_BAND_BASE = 2200000
const LITTER_BELOW = blueprint.NIGHT_BAND_BELOW
// Above double size the box crosses 2.2M and the band needs up to 1.78M
// slots. Put only that band past the dark cells (end 13,388,608), keeping
// every existing castle and lighthouse's persisted blocked keys intact.
const LARGE_BAND_BASE = 14000000
function bandBase(st) {
  return blueprint.scaleOf(st?.blueprintVersion) > 2 ? LARGE_BAND_BASE : LITTER_BAND_BASE
}
function bandId(st, idx) {
  const base = bandBase(st)
  return idx >= base && idx < (base === LARGE_BAND_BASE ? base + 2000000 : fillBase(st))
}
// Taller boxes need more than the original 40 slots per column.
function litterStride(st) { return Math.max(40, blueprint.siteTop(st && st.blueprintVersion) + LITTER_BELOW + 1) }
// Scaffold names (body.js scafoldingBlocks = dirt + castle.STONE_ITEMS;
// recover/flat pillars dirt/cobble): never grass, snow, beds, chests, doors.
const SCAFFOLD_MATS = new Set([...flat.PILLAR_MATS, ...blueprint.STONE_ITEMS])
const LITTER_PLAYER_R = 8
function blockAtXYZ(bot, x, y, z) {
  try { return bot.blockAt(new Vec3(x, y, z)) } catch (_) { return null }
}
// Bot scaffold by shape (g0z.61): a scaffold-name block that is a lone 1x1
// column cell (flat.lonePillar) or a 1-wide bridge cell (nothing solid
// below, at most one solid horizontal neighbour). Above the floor the
// castle's own plan/decor cells do not count as neighbours (a tower against
// a wall or window). Never a plan cell or laid decor. Natural ground has
// solid below and neighbours; a player's wall or path on the ground has
// solid below or 2+ neighbours. ponytail: shape decides — a player's lone
// dirt/cobble post or 1-wide sky bridge within the apron gets dug (owner
// Q1); upgrade = a persisted swarm-shared placedByBot.
function scaffoldShape(bot, ctx, b, st = ctx && ctx.castle) {
  try {
    if (!b || !b.position || !SCAFFOLD_MATS.has(b.name) || !st || !st.site) return false
    const x = Math.floor(b.position.x), y = Math.floor(b.position.y), z = Math.floor(b.position.z)
    const at = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at
    const dt = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
    const k = `${x},${y},${z}`
    if (at.has(k)) return false
    const dc = dt.get(k)
    if (dc && blueprint.matches(dc.kind, b.name)) return false
    const kk = (n) => `${Math.floor(n.position.x)},${Math.floor(n.position.y)},${Math.floor(n.position.z)}`
    const ignore = y >= st.site.y ? (n) => !!n.position && (at.has(kk(n)) || dt.has(kk(n))) : null
    if (flat.lonePillar(bot, ctx, x, y, z, ignore)) {
      // Free-standing: every cell above it in the column is lone scaffold
      // too (revmux 01: a doorway jamb is lone at its own height but
      // carries the lintel).
      for (let yy = y + 1; yy <= y + 24; yy++) {
        const a = blockAtXYZ(bot, x, yy, z)
        if (!a) return false
        if (!flat.isSolidCell(a)) return true
        if (!SCAFFOLD_MATS.has(a.name) || !flat.lonePillar(bot, ctx, x, yy, z, ignore)) return false
      }
      return false
    }
    const below = blockAtXYZ(bot, x, y - 1, z)
    if (!below || flat.isSolidCell(below)) return false
    // At most one solid neighbour (revmux 01: an "axis free" rule matched
    // the block over a doorway in a player's 1-thick wall and ate the wall
    // upward). A longer bridge erodes from its ends, one cell per pass.
    let solid = 0
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = blockAtXYZ(bot, x + dx, y, z + dz)
      if (!n || (flat.isSolidCell(n) && !isOwnPlaced(ctx, n) && !(ignore && ignore(n)))) solid++
    }
    return solid <= 1
  } catch (_) { return false }
}
// Leftover build scaffold of any material (owner 2026-11-17: dirt/cobble
// towers stuck to and around the walls survive repair; in-memory
// placedByBot dies on restart). Above grade, within the apron, off plan and
// decor, scaffold or natural non-grass material, in a 1x1 column from grade
// that touches nothing but the castle (free-standing or stuck to a wall).
// A hill has neighbours and grass on top, so it stays.
// Widened (owner 2026-11-17: 2-wide towers and block stairs against the
// walls survived): a side neighbour may itself be bot scaffold
// (flat.PILLAR_MATS: dirt/cobble) whose own column from grade holds only
// scaffold/natural non-grass and tops out in air. The joined stack at that
// height is at most 2 columns, or 4 when it touches the castle (a tower
// stuck to the wall), so a player's wall or path line never erodes.
function scaffoldColumn(bot, at, dt, x, y, z, sy, top) {
  const b0 = blockAtXYZ(bot, x, y, z)
  if (!b0 || !flat.PILLAR_MATS.has(b0.name)) return false
  for (let yy = sy; yy <= top; yy++) {
    const c = yy === y ? b0 : blockAtXYZ(bot, x, yy, z)
    if (!c) return false
    if (!flat.isSolidCell(c)) return yy > y
    if (c.name === 'grass_block' || !(SCAFFOLD_MATS.has(c.name) || NATURAL_SOLID.has(c.name))) return false
    if (at.has(`${x},${yy},${z}`) || dt.has(`${x},${yy},${z}`)) return false
  }
  return true
}
function scaffoldCluster(bot, at, dt, x, y, z) {
  const seen = new Set([`${x},${z}`])
  const q = [[x, z]]
  let touches = false
  while (q.length) {
    const [cx, cz] = q.pop()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, nz = cz + dz, kk = `${nx},${y},${nz}`
      if (at.has(kk) || dt.has(kk)) { touches = true; continue }
      if (seen.has(`${nx},${nz}`)) continue
      const nb = blockAtXYZ(bot, nx, y, nz)
      if (!nb || !flat.isSolidCell(nb) || !flat.PILLAR_MATS.has(nb.name)) continue
      seen.add(`${nx},${nz}`)
      if (seen.size > 4) return false
      q.push([nx, nz])
    }
  }
  return seen.size <= (touches ? 4 : 2)
}
function leftoverScaffold(bot, st, b, x, y, z, w, d) {
  const n = b && b.name
  if (!n || n === 'grass_block' || !(SCAFFOLD_MATS.has(n) || NATURAL_SOLID.has(n))) return false
  const R = blueprint.apronR(st.blueprintVersion)
  const { x: sx, y: sy, z: sz } = st.site
  if (y < sy || y > sy + blueprint.siteTop(st.blueprintVersion)) return false
  if (x < sx - R || x >= sx + w + R || z < sz - R || z >= sz + d + R) return false
  const at = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at
  const dt = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const k = `${x},${y},${z}`
  if (at.has(k) || dt.has(k)) return false
  // The whole column from grade up to its first air: allowed material,
  // no solid horizontal neighbour but plan/decor (a player's wall, post
  // pair or lintel has one, so it stays).
  const free = (yy) => {
    const c = yy === y ? b : blockAtXYZ(bot, x, yy, z)
    if (!c) return null
    if (!flat.isSolidCell(c)) return 'air'
    if (c.name === 'grass_block' || !(SCAFFOLD_MATS.has(c.name) || NATURAL_SOLID.has(c.name))) return false
    const kc = `${x},${yy},${z}`
    if (at.has(kc) || dt.has(kc)) return false
    let scaf = 0
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const kk = `${x + dx},${yy},${z + dz}`
      if (at.has(kk) || dt.has(kk)) continue
      const nb = blockAtXYZ(bot, x + dx, yy, z + dz)
      if (!nb) return false
      if (!flat.isSolidCell(nb)) continue
      if (!flat.PILLAR_MATS.has(c.name) || (!scaf++ && !scaffoldCluster(bot, at, dt, x, yy, z)) || !scaffoldColumn(bot, at, dt, x + dx, yy, z + dz, sy, sy + blueprint.siteTop(st.blueprintVersion))) return false
    }
    return true
  }
  for (let yy = y; yy >= sy; yy--) if (free(yy) !== true) return false
  for (let yy = y + 1; yy <= sy + blueprint.siteTop(st.blueprintVersion); yy++) {
    const f = free(yy)
    if (f === 'air') return true
    if (f !== true) return false
  }
  return true
}
// The castle's own workbench cell (its descriptor table) or the home's claim.
function homeTableCell(ctx, st, x, y, z) {
  try {
    const same = (t) => !!t && t.x === x && t.y === y && t.z === z
    return same(ctx && ctx.home && ctx.home.table) || same(require('../residence').CASTLE.table({ ...st, kind: 'castle', castle: st }))
  } catch (_) { return true }
}
// A detached scaffold high above the open moat (idkcraft-joyj). Planks
// never join the ordinary scaffold materials. Only an explicit tidy visit
// remembers a full isolated post long enough to finish its shorter remnant.
function moatPost(bot, st, x, y, z, name) {
  if (!manualActive(st, Date.now()) || repairSupply.has(st) || !name?.endsWith('_planks')) return false
  const base = st.site.y
  const at = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at
  for (const h of [base - 1, base - 2]) {
    if (at.get(`${x},${h},${z}`)?.kind !== 'dig' || !AIR.has(blockAtXYZ(bot, x, h, z)?.name)) return false
  }
  const visit = manualReport.get(st)
  const posts = visit.posts ||= new Map()
  const key = `${x},${z}`
  const prior = posts.get(key)
  const decor = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at
  const top = base + blueprint.siteTop(st.blueprintVersion)
  const ys = new Set()
  for (let h = base; h <= top + 1; h++) {
    const n = blockAtXYZ(bot, x, h, z)?.name
    if (AIR.has(n)) continue
    const k = `${x},${h},${z}`
    if (n !== name || h < base + 3 || h > top || at.has(k) || decor.has(k) ||
        (prior && (name !== prior.name || !prior.ys.has(h)))) return false
    ys.add(h)
  }
  if (!ys.has(y)) return false
  // A restart can leave one high plank over the dry moat. Require an
  // empty five-block cube around it, rechecked before every cut.
  const isolated = ys.size === 1 && y >= base + 7
  if (!prior && !isolated && (ys.size < 5 || Math.max(...ys) - Math.min(...ys) + 1 !== ys.size)) return false
  if (isolated) {
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
      if ((dx || dy || dz) && !AIR.has(blockAtXYZ(bot, x + dx, y + dy, z + dz)?.name)) return false
    }
  }
  const lo = Math.min(...ys), hi = Math.max(...ys)
  for (let h = lo - 1; h <= hi + 1; h++) {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if ((dx || dz) && !AIR.has(blockAtXYZ(bot, x + dx, h, z + dz)?.name)) return false
    }
  }
  const entities = [bot.entity, ...Object.values(bot.players || {}).map(p => p?.entity), ...Object.values(bot.entities || {})]
  if (entities.some(e => e?.position && e.name !== 'item' && e.position.y >= lo - 1 && e.position.y < hi + 2 &&
      Math.max(Math.abs(e.position.x - x - 0.5), Math.abs(e.position.z - z - 0.5)) < 0.5 + (e.width || 0.6) / 2)) return false
  posts.set(key, { name, ys })
  return true
}
// Water and cave air can make a buried block look like a free-standing
// pillar. Only an open cut outside the walls is part of the yard sweep.
// The planned moat and the under-floor repair window are inside the site.
function buriedExterior(bot, st, x, y, z, w, d) {
  const site = st.site
  if (y >= site.y || (x >= site.x && x < site.x + w && z >= site.z && z < site.z + d)) return false
  for (let h = y + 1; h <= site.y; h++) {
    const b = blockAtXYZ(bot, x, h, z)
    if (b && !AIR.has(b.name)) return true
  }
  return false
}

function savedScaffold(bot, ctx, x, y, z, name, tower) {
  return bot.game?.dimension && Array.isArray(ctx?.litter) &&
    ctx.litter.some(e => (!tower || e.reason === 'lighthouse-access') && e.dim === bot.game.dimension &&
      e.x === x && e.y === y && e.z === z && e.name === name)
}

function carpeted(bot, x, y, z) {
  return blockAtXYZ(bot, x, y + 1, z)?.name?.endsWith('_carpet')
}

// Keep the stair journal in prep. Only exposed soil connected to grade can be
// cleared here, using the same live litter guard as the completed hall.
function prepVerge(bot, ctx, st, now, access, excluded) {
  const ring = blueprint.fenceBounds(st)
  const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  const open = []
  for (const c of blueprint.fenceBandCells(st, true)) {
    const { x, y, z } = c
    if (y > st.site.y + 2) break
    if (fenceDistance(ring, x, z) < 1) continue
    const name = nameAt(bot, c)
    if (y > st.site.y) {
      if (name !== 'dirt' && name !== 'grass_block') continue
      if (blockAtXYZ(bot, x, st.site.y, z)?.name !== 'dirt' ||
          (y === st.site.y + 2 && blockAtXYZ(bot, x, y - 1, z)?.name !== 'dirt')) continue
    }
    if (!NATURAL_SOLID.has(name) || excluded(c) || !isLitter(bot, ctx, st, x, y, z, w, d)) continue
    open.push({ ...litterCell(st, d, x, y, z), verge: true, sweepName: name })
  }
  return nextLitter(st, open, now, bot, ctx, access)
}

function fenceDistance(r, x, z) {
  return Math.max(r.x0 - x, x - r.x1, r.z0 - z, z - r.z1)
}

function gothicGrounds(st) {
  return st.blueprintVersion === 200006 && st.phase === 'complete' && st.fleetProject
}

function treeVisit(ctx, st) {
  if (manualActive(st, Date.now())) return repairSupply.has(st) ? null : manualReport.get(st)
  return gothicGrounds(st) && tidyMs() ? ctx.castleLitter : null
}

// One cell's verdict on a complete castle. The scan and the read-time
// re-check share it (g0z.53: a block a player swapped inside the cache
// window is judged again, never dug on the old verdict).
function isLitter(bot, ctx, st, x, y, z, w, d) {
  const b = blockAtXYZ(bot, x, y, z)
  const n = b && b.name
  // A filled plan 'dig' cell (revmux 01: a walker's moat bridge lands at
  // dy -1, in the dug moat) is litter: the complete castle dug it, nothing
  // natural refills it, and the relay skips dig cells after complete.
  const pc = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${x},${y},${z}`)
  // Interior clutter (owner 2026-11-17: random blocks inside, stairs not
  // walkable): inside the footprint above grade, a keep-clear plan cell
  // (doorway, window, stairwell) or an off-plan cell holding a scaffold or
  // natural block (dirt, cobble, gravel...) clears. Owner furniture, leaves
  // and decor are neither, so they stay.
  if (n?.endsWith('_carpet') || ((SCAFFOLD_MATS.has(n) || NATURAL_SOLID.has(n)) && carpeted(bot, x, y, z))) return false
  // The worker itself can ride down one block at a time (checked before digging).
  if (n && !AIR.has(n) && playerAbove(bot, x, y, z, true)) return false
  const inside = y >= st.site.y && x >= st.site.x && x < st.site.x + w && z >= st.site.z && z < st.site.z + d
  if (inside && !pc && y >= st.site.y + 2 && isTreeBlock(n) && !blueprint.isLighthouse(st.blueprintVersion)) {
    // During routine upkeep inspect only logs. Wild leaves decay once their
    // last log is gone. Explicit tidy can also remove the surveyed leaves.
    const visit = treeVisit(ctx, st)
    return !!visit && (isLogName(n) || visit !== ctx.castleLitter) &&
      crown.member(bot, ctx, st, visit, new Vec3(x, y, z))
  }
  if (inside && !pc && gothicGrounds(st) && (CLEAR_FLORA.has(n) || NATURAL_SOLID.has(n) || SCAFFOLD_MATS.has(n))) {
    const distance = fenceDistance(blueprint.fenceBounds(st), x, z)
    if (distance === 1 || distance === 2) {
      // Keep pedestals under chests, workstations and lights intact.
      for (let h = y + 1; h <= st.site.y + 5; h++) {
        const above = blockAtXYZ(bot, x, h, z)?.name
        if (AIR.has(above)) break
        if (!CLEAR_FLORA.has(above) && !NATURAL_SOLID.has(above) && !SCAFFOLD_MATS.has(above)) return false
      }
      if (CLEAR_FLORA.has(n)) return true
    }
  }
  if (inside && !pc && n?.endsWith('_planks')) return moatPost(bot, st, x, y, z, n)
  if (inside && (SCAFFOLD_MATS.has(n) || NATURAL_SOLID.has(n)) && (!pc || pc.kind === 'air')) {
    const dc = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at.get(`${x},${y},${z}`)
    return !(dc && blueprint.matches(dc.kind, n))
  }
  if (pc) return pc.kind === 'dig' && (SCAFFOLD_MATS.has(n) || n === 'grass_block')
  // A lighthouse has no excavated moat. Lone blocks below the base
  // on the surrounding seabed are not evidence of scaffolding.
  if (y < st.site.y && blueprint.isLighthouse(st.blueprintVersion)) return false
  // The walkable-floor window is fillTargets' (prod bot4: one cell filled
  // and dug as litter 17x): a block there is never litter.
  if (inFillWindow(st, x, y, z, w, d)) return false
  // A stray off-plan crafting table (owner 2026-11-18: 24 around one
  // castle) is litter; the residence's own workbench is not.
  if (n === 'crafting_table') return !homeTableCell(ctx, st, x, y, z)
  // Logs/leaves (the tree itself) are never litter; dirt beside a tree may be.
  if (!(SCAFFOLD_MATS.has(n) || NATURAL_SOLID.has(n))) return false // chests, beds, doors, torches, leaves, logs
  if (leftoverScaffold(bot, st, b, x, y, z, w, d)) return true
  // Any block the bot itself placed off plan above grade anywhere in the
  // apron (access pillars/bridges of reach.js, build scaffold) is litter:
  // only the fence ring counted it, so access blocks stuck to other scaffold
  // stayed and the sweep ran net-flat (prod bot3: clutter 398 -> 361 / hour).
  if (y >= st.site.y && isOwnPlaced(ctx, b)) {
    const k = `${x},${y},${z}`
    if (blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.has(k)) return false
    const dc = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at.get(k)
    return !(dc && blueprint.matches(dc.kind, n))
  }
  // A scaffold against a wall can lose its distinctive shape. Recover
  // its saved placement after restart, retaining the tower-only rule.
  const tower = blueprint.isLighthouse(st.blueprintVersion)
  if (y >= st.site.y + (tower ? 1 : 0) && st.fleetProject && st.phase === 'complete' &&
      savedScaffold(bot, ctx, x, y, z, n, tower)) {
    const pos = { x, y, z }
    return !blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at.has(`${x},${y},${z}`) &&
      !require('../flat-surfaces').protectedFloor(bot, ctx, pos) &&
      !require('../litter').planned(ctx, pos, n, tower ? 'lighthouse-access' : undefined)
  }
  if (!SCAFFOLD_MATS.has(n) || buriedExterior(bot, st, x, y, z, w, d)) return false
  return scaffoldShape(bot, ctx, b, st)
}
// Scaffold scan tally (owner 2026-11-17: the rule never logged a hit):
// every off-plan solid block above grade in the apron, by material and
// verdict, logged once per complete pass to tune isLitter from prod data.
function scanNote(bot, ctx, st, x, y, z, hit) {
  const t = ctx.castleScan
  if (!t || y < st.site.y) return
  const k = `${x},${y},${z}`
  if (blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.has(k) || blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).at.has(k)) return
  const b = blockAtXYZ(bot, x, y, z)
  if (!b || !flat.isSolidCell(b)) return
  t.cand++
  t.mats[b.name] = (t.mats[b.name] || 0) + 1
  if (hit) {
    t.litter++
    ;(t.hits || (t.hits = {}))[b.name] = (t.hits[b.name] || 0) + 1
    // A sample of hits with neighbours (E W S N up down) to tell leftover scaffold from terrain.
    const sm = t.sample || (t.sample = [])
    if (sm.length < 8 && t.litter % 7 === 1) {
      const nb = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]].map(([dx, dy, dz]) => { const o = blockAtXYZ(bot, x + dx, y + dy, z + dz); return o ? o.name : '?' })
      sm.push(`${x},${y},${z}:${b.name}:dy${y - st.site.y}[${nb.join(',')}]`)
    }
    return
  }
  const n = b.name
  const why = n === 'grass_block' ? 'grass' : (flat.isLeavesName(n) || flat.isLogName(n)) ? 'tree' : !SCAFFOLD_MATS.has(n) ? (NATURAL_SOLID.has(n) ? 'natural' : 'other') : 'side-neighbour'
  t.rejected[why] = (t.rejected[why] || 0) + 1
}
const fmtCounts = (o) => `{${Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(',')}}`
function litterCell(st, d, x, y, z) {
  const R = blueprint.apronR(st.blueprintVersion)
  const dx = x - st.site.x, dy = y - st.site.y, dz = z - st.site.z
  return { x, y, z, kind: 'air', dy, idx: bandBase(st) + ((dx + R) * (d + 2 * R) + (dz + R)) * litterStride(st) + dy + LITTER_BELOW }
}
// Slice s: 0 = the fence band, s >= 1 = the x-strip site.x - R + s - 1 of
// the grown box, top-down (a pillar sweeps from its top, so its lower
// cells stay lone).
function litterSlice(bot, ctx, st, s, w, d) {
  const out = []
  const outer = gothicGrounds(st) ? 2 : 1
  if (s === 0) {
    for (const c of blueprint.fenceBandCells(st, outer === 2)) {
      const hit = isLitter(bot, ctx, st, c.x, c.y, c.z, w, d)
      scanNote(bot, ctx, st, c.x, c.y, c.z, hit)
      if (hit) out.push(litterCell(st, d, c.x, c.y, c.z))
    }
    return out
  }
  const R = blueprint.apronR(st.blueprintVersion)
  const x0 = st.site.x, z0 = st.site.z, z1 = z0 + d - 1
  const x = x0 - R + s - 1
  const ring = blueprint.fenceBounds(st)

  for (let z = z0 - R; z <= z1 + R; z++) {
    const distance = fenceDistance(ring, x, z)
    const inBand = distance >= -1 && distance <= outer
    for (let dy = blueprint.siteTop(st.blueprintVersion); dy >= -LITTER_BELOW; dy--) {
      if (inBand && dy >= 0 && dy <= 3) continue
      const y = st.site.y + dy
      // A tall lighthouse can scan 175k cells in one decision. Neither
      // litter nor the tally includes air or unloaded cells. Check their
      // live state before constructing blocks and looking up plan keys.
      if (typeof bot.blockDefinitionAt === 'function') {
        const def = bot.blockDefinitionAt(new Vec3(x, y, z))
        if (!def || AIR.has(def.name)) continue
      }
      const hit = isLitter(bot, ctx, st, x, y, z, w, d)
      scanNote(bot, ctx, st, x, y, z, hit)
      if (hit) {
        const c = litterCell(st, d, x, y, z)
        if (manualReport.get(st)?.posts?.get(`${x},${z}`)?.ys.has(y)) c.moatPost = true
        out.push(c)
      }
    }
  }
  return out
}
function litterTargets(bot, ctx, st, now, wholePass = false) {
  const complete = st.phase === 'complete'
  const key = `${st.site.x},${st.site.y},${st.site.z},${st.rot | 0},v${ver(st)},${complete ? 'apron' : 'box'}${manualActive(st, now) && !repairSupply.has(st) ? ':tidy' : ''}`
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  if (complete) {
    // One slice per call; the previous pass's list stands in for the
    // slices this pass has not reached yet. A finished pass waits
    // FULL_RESCAN_MS before the next one starts.
    const last = w + 2 * blueprint.apronR(st.blueprintVersion)
    let c = ctx.castleLitter
    if (!c || c.key !== key || !Array.isArray(c.acc)) c = ctx.castleLitter = { key, at: now, list: [], acc: [], next: 0 }
    // h0lo.95: an unchanged pass doubles the wait (up to 8x) — prod repeated an
    // identical 2200-cell scan every 30s while holding, heap near the cap.
    if (c.next > last && now - c.at >= (c.wait || FULL_RESCAN_MS)) { c.at = now; c.next = 0; c.acc = [] }
    // A settled castle can stay on the menu's scan path without calling
    // pick(). Drop stale skips here too, once per pass on loaded cells.
    if (st.fleetProject && !c.next) for (const k of Object.keys(st.blocked || {})) {
      const [version, idx] = k.split(':').map(Number)
      if (version !== ver(st) || !st.blocked[k]?.retired) continue
      const o = bandOf(st, idx)
      if (!o) continue
      const name = nameAt(bot, o)
      if (name && (AIR.has(name) || buriedExterior(bot, st, o.x, o.y, o.z, w, d))) delete st.blocked[k]
    }
    // Slices run until one workable cell is pending (or the pass ends): an
    // empty first strip must not word the menu past the sweep into a long
    // castlefetch leg (rig CASTLE_LITTER: 0/30 swept).
    // ponytail: worst case one whole pass (w + 2R strips) in a call, at most
    // once per FULL_RESCAN_MS; a time budget if that ever shows in tick time.
    const pendingOf = () => (c.next > last ? c.list : c.acc.concat(c.list.filter((o) => o.slice >= c.next)))
      .filter((o) => isLitter(bot, ctx, st, o.x, o.y, o.z, w, d))
    // Verdict cache (prod bot3: ~1200 isLitter column walks per call, several
    // calls a tick): the full verdict holds PEND_MS, a cleared cell drops at once.
    let pending = c.pend && c.pendNext === c.next && now - c.pendAt >= 0 && now - c.pendAt < PEND_MS
      ? c.pend.filter((o) => {
        const n = nameAt(bot, o)
        if (playerAbove(bot, o.x, o.y, o.z, true) || n?.endsWith('_carpet') || carpeted(bot, o.x, o.y, o.z)) return false
        return o.sweepName ? n === o.sweepName : n == null || !AIR.has(n)
      })
      : null
    if (!pending) { pending = pendingOf(); c.pendAt = now }
    while (c.next <= last) {
      if (c.next === 0) ctx.castleScan = { cand: 0, litter: 0, mats: {}, rejected: {} }
      const ring = gothicGrounds(st) && blueprint.fenceBounds(st)
      const yard = ring && grounds.yard(st)
      const wall = ring && blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at
      for (const o of litterSlice(bot, ctx, st, c.next, w, d)) {
        if (treeVisit(ctx, st)?.crowns?.has(`${o.x},${o.y},${o.z}`)) o.crown = true
        if (ring && o.y >= st.site.y && [1, 2].includes(fenceDistance(ring, o.x, o.z))) o.verge = true
        if (st.fleetProject) {
          const n = nameAt(bot, o)
          if (yard && o.dy >= 0 && yard.contains(o.x, o.z) && (NATURAL_SOLID.has(n) || n === 'cobblestone')) o.yard = true
          // A support beside a buttress sits outside the wall's plan column.
          if (wall && o.dy > 0 && (SCAFFOLD_MATS.has(n) || n === 'grass_block') &&
              SIDES4.some(([dx, dz]) => ['stone', 'planks', 'frame', 'stairs', 'pane'].includes(
                wall.get(`${o.x + dx},${o.y},${o.z + dz}`)?.kind))) o.facade = true
          if (o.yard || o.facade || o.verge || blueprint.isLighthouse(st.blueprintVersion) || savedScaffold(bot, ctx, o.x, o.y, o.z, n, false)) o.sweepName = n
        }
        o.slice = c.next
        c.acc.push(o)
      }
      c.next++
      if (c.next > last) { litterRate(c, c.acc, now)
        // The scan tally is in the key: a chunk loading in the apron changes it
        // (unreadable cells are skipped, so the list alone reads as clear).
        const t0 = ctx.castleScan
        const sig = (t0 ? `${t0.cand}:${fmtCounts(t0.mats)}|` : '') + c.acc.map((o) => `${o.x},${o.y},${o.z}`).join(';')
        c.wait = sig === c.sig ? Math.min((c.wait || FULL_RESCAN_MS) * 2, 8 * FULL_RESCAN_MS) : FULL_RESCAN_MS
        c.sig = sig
        c.list = c.acc; c.acc = []; if (c.list.length) console.log(`castle sweep scaffold=${c.list.length}`)
        const t = ctx.castleScan
        if (t) console.log(`castle scaffold scan cand=${t.cand} litter=${t.litter} hits=${fmtCounts(t.hits || {})} mats=${fmtCounts(t.mats)} rejected=${fmtCounts(t.rejected)} sample=${(t.sample || []).join(' ')}`)
        ctx.castleScan = null
      }
      pending = pendingOf()
      c.pendAt = now
      if (!wholePass && nextLitter(st, pending, now, bot)) break
    }
    c.pend = pending
    c.pendNext = c.next
    c.partial = c.next <= last
    return pending
  }
  const c0 = ctx.castleLitter
  if (c0 && c0.key === key && now - c0.at < FULL_RESCAN_MS) return c0.list.filter((c) => !done(bot, c))
  const at = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at
  const placed = ctx.placedByBot instanceof Set ? ctx.placedByBot : new Set()
  const list = []
  for (let dy = 0; dy <= blueprint.siteTop(st.blueprintVersion); dy++) {
    for (let dx = 0; dx < w; dx++) {
      for (let dz = 0; dz < d; dz++) {
        const x = st.site.x + dx
        const y = st.site.y + dy
        const z = st.site.z + dz
        const k = `${x},${y},${z}`
        if (at.has(k)) continue
        const n = nameAt(bot, { x, y, z })
        // The stairs relay (g0z.48, revmux 02): the box holds a lived-in
        // castle, not a construction site — cobblestone sweeps only when
        // the bot placed it this session (trackPlaced), never the owner's.
        const ownCobble = n === 'cobblestone' && (!st.upgrade || placed.has(k))
        if (ownCobble || (placed.has(k) && NATURAL_SOLID.has(n))) {
          list.push({ x, y, z, kind: 'air', dy, idx: LITTER_BOX_BASE + (dx * d + dz) * litterStride(st) + dy })
        }
      }
    }
  }
  ctx.castleLitter = { key, at: now, list }
  return list
}

// Net sweep progress per full pass, logged every LITTER_RATE_MS: removed =
// last pass's cells gone from this one, added = new ones (re-placed, fallen).
const LITTER_RATE_MS = 10 * 60 * 1000
function litterRate(c, list, now) {
  const k = (o) => `${o.x},${o.y},${o.z}`
  const cur = new Set(list.map(k))
  const r = c.rate || (c.rate = { at: now, removed: 0, added: 0, prev: null })
  if (r.prev) {
    for (const q of r.prev) if (!cur.has(q)) r.removed++
    for (const q of cur) if (!r.prev.has(q)) r.added++
  }
  r.prev = cur
  if (now - r.at >= LITTER_RATE_MS) {
    console.log(`litter rate removed=${r.removed} added=${r.added} left=${cur.size}`)
    r.at = now; r.removed = 0; r.added = 0
  }
}

// Spread only fresh maintenance walks. Nearby candidates share a stable
// order even if two workers approach from opposite directions. No cell is
// reserved: once its neighbors disappear every worker can take it.
function spreadUpkeep(st, bot, ctx, open, best, fill) {
  if (st?.phase !== 'complete' || !st.fleetProject || open.length < 2 || fleetCastle.role(bot) !== 'member') return best
  const latched = ctx.castleUpkeep && open.find(o => o.idx === ctx.castleUpkeep.idx)
  if (latched) return latched
  const nearby = open.filter(o => (o.x - best.x) ** 2 + (o.z - best.z) ** 2 <= 4 && (fill || Math.abs(o.y - best.y) <= 1))
  const columns = new Map()
  for (const o of nearby) {
    const key = o.x + ',' + o.z
    const prev = columns.get(key)
    if (!prev || (fill ? o.y < prev.y : o === best)) columns.set(key, o)
  }
  if (columns.size < 2) return best
  const choices = [...columns.values()].filter(o => !fill || Math.abs(o.y - best.y) <= 1)
  choices.sort((a, b) => a.idx - b.idx)
  return choices[fleetCastle.memberIndex(bot) % choices.length]
}

// buildLighthouse has a fixed 11x11 footprint with the shell at radius 3.
function aboveTowerFloor(st, p) {
  return p.y >= st.site.y + 2 && Math.max(Math.abs(p.x - st.site.x - 5), Math.abs(p.z - st.site.z - 5)) <= 3
}

// Next workable litter cell (not backing off, never retired, no player —
// worker.players, bots excluded — within LITTER_PLAYER_R: g0z.61, retried
// next call, no strike): the menu and the tail share it. Retired band cells
// stay listed by litterTargets (the status line reports them) but are never
// re-worded or re-worked.
function nextLitter(st, list, now, bot = null, ctx = null, access = bot && st.fleetId && list.length ? accessRecord.snapshot(bot, st) : null) {
  const bl = st.blocked || {}
  let near = []
  try {
    // bot2's peer (BOT_PEER_USERNAME = IdkBot) is a bot too; worker.js:98
    // drops it only on swarm helpers (revmux 01 minor).
    const peer = process.env.BOT_PEER_USERNAME
    near = Object.entries(worker.players(bot)).filter(([n]) => !peer || n !== peer)
      .map(([, p]) => p && p.entity && p.entity.position).filter(Boolean)
  } catch (_) { near = [] }
  const r2 = LITTER_PLAYER_R * LITTER_PLAYER_R
  const towerSweep = st.phase === 'complete' && st.fleetProject && blueprint.isLighthouse(st.blueprintVersion)
  // One body on the open spiral. Concurrent routes to the same stair
  // crowded bots over an unguarded shaft. Keep other work outside it.
  const outsideOnly = towerSweep && bot && fleetCastle.memberIndex(bot) !== 0
  // The dig guard rejects reserved stairs. Avoid walking there in the first place.
  if (access?.error) return null
  let open = list.filter((o) => {
    if (access?.reserved.has(`${o.x},${o.y},${o.z}`)) return false
    if (o.yard && bot && !grounds.exposed(bot, o)) return false
    // Strip the slope from the top without dropping gravel on the worker.
    if (o.verge && bot && !o.crown) {
      // Short grass has no collision shape for crownSight. Cutting the
      // already surveyed grass block clears its tuft in the same step.
      if (o.sweepName === 'short_grass' && list.some(b => b.verge && b.sweepName === 'grass_block' &&
        b.x === o.x && b.z === o.z && b.y === o.y - 1)) return false
      const above = blockAtXYZ(bot, o.x, o.y + 1, o.z)?.name
      if (!AIR.has(above) && !(above === 'short_grass' && o.sweepName === 'grass_block')) return false
    }
    // A broad GoalNear on an outside pillar can also terminate on
    // the spiral. Never route a helper to a high cell, even outside.
    if (outsideOnly && o.y >= st.site.y + 2 && (aboveTowerFloor(st, o) || !inReach(bot, o))) return false
    const b = bl[bkey(st, o.idx)]
    // h0lo.44: an unreachable-retired cell the body now reaches is fair game again.
    if (b && (b.until > now || (b.retired && !(b.why === 'unreachable' && bot && inReach(bot, o))))) return false
    return !near.some((p) => (p.x - o.x - 0.5) ** 2 + (p.y - o.y - 0.5) ** 2 + (p.z - o.z - 0.5) ** 2 < r2)
  })
  if (!open.length) return null
  const here = bot && ctx && reachFirst(bot, ctx, open, false)
  if (here) return here
  // A shoreline cell below grade sent the crew swimming while hundreds
  // of tower scaffolds were still standing. Finish the tower before
  // walking off to the outer band. Keep the in-reach batch above.
  if (towerSweep) {
    const tower = open.filter(o => o.y >= st.site.y && blueprint.inFootprint(st, o))
    if (tower.length) open = tower
    if (!outsideOnly && bot?.world?.raycast && ctx && bodyPos(bot) && !bot.entity.isInWater) {
      const walk = repairWalks.get(bot.pathfinder?.goal)
      const pending = walk?.project === st && open.find(o => o.idx === walk.idx)
      if (pending) return walk.spiral ? { ...pending, sweepStand: walk.to } : pending
      const stair = spiralSweep(bot, st, open, ctx, now)
      if (stair) return stair
    }
  }
  // Latch current target if it remains open and workable (revmux 01/02 core-1):
  // avoids ping-ponging between candidates during approach and across far() strikes.
  const latch = (ctx && ctx.castleGoalIdx != null && ctx.castleGoalIdx >= 0)
    ? ctx.castleGoalIdx
    : (ctx && ctx.castleFar && ctx.castleFar.idx)
  if (latch != null) {
    const cur = open.find((o) => o.idx === latch)
    if (cur) return cur
  }
  const bp = bot && bodyPos(bot)
  if (!bp || open.length === 1) return open[0]
  // Adjacent scaffold cells often share the same failed climb. Give
  // lower work one minute of priority without retiring the upper cells.
  const retry = ctx?.castleHighRetry
  if (retry?.project === st && now < retry.until) {
    const lower = open.filter(o => Math.abs(o.y - bp.y) <= 3)
    if (lower.length) open = lower
  }
  // A canopy can produce hundreds of nearby high targets. Prefer a
  // verified log that can be cut from grade over a leaf behind a wall.
  if (bot.world?.raycast && open.some(c => c.crown)) {
    const log = open.find(c => c.crown && c.y <= st.site.y + 5 && nameAt(bot, c)?.endsWith('_log') && repairStand(bot, st, c, bp))
    if (log) return log
  }
  // Prioritize closest workable litter cell to the body (qxql.17: vertical 2x
  // weight keeps the bot clearing local roof/floor scaffold before pathing
  // across sheer drops to the moat).
  let best = open[0]
  let bestD2 = (open[0].x + 0.5 - bp.x) ** 2 + (2 * (open[0].y + 0.5 - bp.y)) ** 2 + (open[0].z + 0.5 - bp.z) ** 2
  for (let i = 1; i < open.length; i++) {
    const o = open[i]
    const d2 = (o.x + 0.5 - bp.x) ** 2 + (2 * (o.y + 0.5 - bp.y)) ** 2 + (o.z + 0.5 - bp.z) ** 2
    if (d2 < bestD2) {
      best = o
      bestD2 = d2
    }
  }
  return ctx ? spreadUpkeep(st, bot, ctx, open, best, false) : best
}

// Spatial batch (prod bot3: 33 upkeep oks in 784 castle ticks): a cell
// already in reach of the stand goes before the latched far target, so one
// stand clears everything around it before the next walk. The latched cell
// first when it is in reach (no ping-pong between two reachable cells).
// Fill keeps bottom-up (lowest y first), litter top-down (a pillar from its top).
function reachFirst(bot, ctx, open, fill) {
  const u = fill ? ctx.castleUpkeep : (ctx.castleUpkeep || ctx.castleFar)
  const latch = u && open.find((o) => o.idx === u.idx)
  if (latch && inReach(bot, latch)) return latch
  // A fill over an open cell waits for it (bottom-up stays a floor under each placement).
  const keys = fill ? new Set(open.map((o) => `${o.x},${o.y},${o.z}`)) : null
  let best = null
  for (const o of open) {
    if (!inReach(bot, o) || (keys && keys.has(`${o.x},${o.y - 1},${o.z}`))) continue
    if (!best || (fill ? o.y < best.y : o.y > best.y)) best = o
  }
  return best
}

// A band idx back to its cell (the litterCell formula inverted), or null.
// Only the range checks can fail: dy + LITTER_BELOW = t mod stride and the strides divide by
// construction.
function bandOf(st, idx) {
  if (!bandId(st, idx)) return null
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const R = blueprint.apronR(st.blueprintVersion)
  const t = idx - bandBase(st)
  const S = litterStride(st)
  const dy = (t % S) - LITTER_BELOW
  const q = (t - (t % S)) / S
  const dz = (q % (d + 2 * R)) - R
  const dx = (q - (dz + R)) / (d + 2 * R) - R
  if (dy > blueprint.siteTop(st.blueprintVersion) || dx >= w + R || dz >= d + R) return null
  return { x: st.site.x + dx, y: st.site.y + dy, z: st.site.z + dz, kind: 'air', dy, idx }
}

// A box litter idx back to its cell (the boxLitter formula inverted), or null.
function boxOf(st, idx) {
  if (!(idx >= LITTER_BOX_BASE && idx < Math.min(bandBase(st), fillBase(st)))) return null
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const t = idx - LITTER_BOX_BASE
  const S = litterStride(st)
  const dy = t % S
  const q = (t - dy) / S
  const dz = q % d
  const dx = (q - dz) / d
  if (dx < 0 || dx >= w || dz < 0 || dz >= d || dy < 0 || dy > blueprint.siteTop(st.blueprintVersion)) return null
  return { x: st.site.x + dx, y: st.site.y + dy, z: st.site.z + dz, kind: 'air', dy, idx }
}

// Transit backfill (idkcraft-pjsl): an under-floor hole a transit dig left
// (an underpassage under the floor or the fence ring) is no plan cell, so
// pick() never surfaces it, and the litter sweep only removes placed
// blocks — the holes stayed open forever. Below grade the doorway can
// never stand in the way (it is at dy >= 0), so any below-grade air cell
// that is no plan cell is safe to refill with the prep-fill material
// (castle stone above the reserve, else dirt above the shelter reserve —
// fillItem). Any phase past prep (prep fills its own holes) whenever no
// plan cell is workable, a backing-off one included; one cell per castle tick, cached like the box litter. The door
// sill cell (sillOf) is excluded: it wants planks, not fill.
const FILL_BASE = 2600000 // band space ends near 2.35M, decor starts at 3M
// A scaled castle's band (box + scaled apron, up to (62+64)(54+64)*40 ~
// 595k at N=100) runs past 2.6M, so its fills start higher; unscaled
// castles keep 2.6M (stored blocked keys stay valid).
const FILL_BASE_SCALED = 2850000
function fillBase(st) {
  return blueprint.scaleOf(st && st.blueprintVersion) === 1 ? FILL_BASE : FILL_BASE_SCALED
}
// Walkable apron (owner 2026-11-16: creeper craters, own tunnels and
// stair shafts left the castle floor unwalkable): the grade under the
// footprint plus a FILL_RING ring outside the walls, FILL_DEPTH deep, is
// kept solid. A column is filled only above a solid bottom inside the
// window (a crater or shaft), never over open air (a hillside or ravine
// would grow a wall), bottom-up so every placement has a floor.
const FILL_RING = 5
const FILL_DEPTH = 6
// Invert the scan's ID, but only for cells that scan could actually emit.
// Prep IDs and invalid offsets must retain their temporary expiry semantics.
function fillOf(st, idx) {
  if (!Number.isSafeInteger(idx) || !st || !st.site || idx < fillBase(st) || idx >= blueprint.DECOR_BASE) return null
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const t = idx - fillBase(st)
  const R = FILL_RING
  const area = (w + 2 * R) * (d + 2 * R)
  const extra = t - area * FILL_DEPTH
  if (extra >= area) return null
  const dd = extra >= 0 ? FILL_DEPTH + 1 : t % FILL_DEPTH + 1
  const q = extra >= 0 ? extra : Math.floor(t / FILL_DEPTH)
  const dx = Math.floor(q / (d + 2 * R)) - R
  const dz = q % (d + 2 * R) - R
  const c = { x: st.site.x + dx, y: st.site.y - dd, z: st.site.z + dz, kind: 'stone', prep: 'fill', idx }
  if (extra >= 0 && !deepMoatFloor(st, c.x, c.y, c.z)) return null
  const k = `${c.x},${c.y},${c.z}`
  const sill = sillOf(st)
  if (k === `${sill.x},${sill.y},${sill.z}` || blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.has(k)) return null
  return c
}
function deepMoatFloor(st, x, y, z) {
  return st.site.y - y === FILL_DEPTH + 1 &&
    blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${x},${y + 1},${z}`)?.kind === 'dig'
}
function inFillWindow(st, x, y, z, w, d) {
  if (deepMoatFloor(st, x, y, z)) return true
  const dx = x - st.site.x, dz = z - st.site.z, dd = st.site.y - y
  return dd >= 1 && dd <= FILL_DEPTH && dx >= -FILL_RING && dx < w + FILL_RING && dz >= -FILL_RING && dz < d + FILL_RING
}
function fillIdx(st, d, dx, dz, dd) {
  const column = (dx + FILL_RING) * (d + 2 * FILL_RING) + (dz + FILL_RING)
  // Append the seventh layer below six-deep moats. Existing saved IDs stay valid.
  if (dd === FILL_DEPTH + 1) {
    const { w } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
    return fillBase(st) + (w + 2 * FILL_RING) * (d + 2 * FILL_RING) * FILL_DEPTH + column
  }
  return fillBase(st) + column * FILL_DEPTH + dd - 1
}
// The stand a placement needs (off-apron remedy): the lowest open cell of
// the column under p, FILL_DEPTH deep, as a fill cell; null when p already
// stands on solid ground, is unreadable or lies outside the fill ring.
function standFill(bot, st, p) {
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const dx = p.x - st.site.x, dz = p.z - st.site.z
  if (dx < -FILL_RING || dx >= w + FILL_RING || dz < -FILL_RING || dz >= d + FILL_RING) return null
  let open = 0
  for (let k = 1; k <= FILL_DEPTH; k++) {
    const n = nameAt(bot, { x: p.x, y: p.y - k, z: p.z })
    if (n == null) return null
    if (!AIR.has(n) && n !== 'water' && n !== 'lava' && !build.isReplaceable(n)) break
    open = k
  }
  if (!open) return null
  const y = p.y - open
  const dd = st.site.y - y
  if (dd < 1 || dd > FILL_DEPTH) return null
  return { x: p.x, y, z: p.z, kind: 'stone', prep: 'fill', idx: fillIdx(st, d, dx, dz, dd) }
}
// A grade scan stops on planned air. Trace the exposed faces of the dry
// moat itself, including the exit steps and the channel under the deck.
// Only add one skin of blocks, never backfill a cavern behind the wall.
const liningFaces = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
function addMoatLining(bot, st, list, d, sillKey) {
  if (blueprint.isLighthouse(st.blueprintVersion)) return
  const { site } = st
  const { cells, at } = blueprint.absPlan(site, st.rot, st.blueprintVersion)
  const existing = new Map(list.map(c => [c.idx, c]))
  for (const face of cells) {
    if (face.kind !== 'dig' || !AIR.has(nameAt(bot, face))) continue
    for (const [ox, oy, oz] of liningFaces) {
      const x = face.x + ox, y = face.y + oy, z = face.z + oz
      const k = `${x},${y},${z}`, dd = site.y - y
      if (dd < 1 || (dd > FILL_DEPTH && !deepMoatFloor(st, x, y, z)) || at.has(k) || k === sillKey) continue
      const idx = fillIdx(st, d, x - site.x, z - site.z, dd)
      let c = existing.get(idx)
      if (!c) {
        if (!AIR.has(nameAt(bot, { x, y, z }))) continue
        c = { x, y, z, kind: 'stone', prep: 'fill', idx }
        existing.set(idx, c)
        list.push(c)
      }
      if (!c.lining || oy) c.lining = oy ? 'floor' : 'wall'
    }
  }
}

function liningOpen(bot, c) {
  return AIR.has(nameAt(bot, c)) && !flat.cellOccupied(bot, c.x, c.y, c.z) &&
    !flat.cellOccupiedByMob(bot, c.x, c.y, c.z)
}

// The lighthouse well torch can sit above a shaft deeper than FILL_DEPTH.
// Bridge only its floor, leaving the space below untouched (n9aa).
function wellFloor(bot, st, c, now) {
  if (c.kind !== 'torch' || c.y !== st.site.y || !blueprint.isLighthouse(st.blueprintVersion)) return null
  const { d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const floor = fillOf(st, fillIdx(st, d, c.x - st.site.x, c.z - st.site.z, 1))
  if (!floor || !liningOpen(bot, floor) || !build.findRef(bot, new Vec3(c.x, c.y - 1, c.z), { excludeTop: true })) return null
  return nextFill(st, [floor], now)
}

function fillTargets(bot, ctx, st, now) {
  const site = st && st.site
  const key = site && typeof site.x === 'number' ? `${site.x},${site.y},${site.z},${st.rot | 0},v${ver(st)}` : null
  const lining = manualActive(st, now)
  const c0 = ctx && ctx.castleFill
  if (c0 && c0.key === key && !!c0.lining === lining && now - c0.at < FULL_RESCAN_MS) return c0.list.filter(c => c.lining ? AIR.has(nameAt(bot, c)) : !done(bot, c))
  const list = []
  if (key) {
    const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
    const at = blueprint.absPlan(site, st.rot, st.blueprintVersion).at
    const sill = sillOf(st)
    const sillKey = `${sill.x},${sill.y},${sill.z}`
    const R = FILL_RING
    for (let dx = -R; dx < w + R; dx++) {
      for (let dz = -R; dz < d + R; dz++) {
        // Top-down (prod bot3: 1455 holes flat, bot4 fail:unreachable): only
        // the air run open from the grade down is a hole; a pocket under a
        // solid or plan cell is sealed (the floor above it walks) and was
        // unreachable work. The run counts only over a solid bottom.
        const run = []
        let floored = false
        for (let dd = 1; dd <= FILL_DEPTH + 1; dd++) {
          const x = site.x + dx, y = site.y - dd, z = site.z + dz
          const k = `${x},${y},${z}`
          const n = nameAt(bot, { x, y, z })
          if (k === sillKey || at.has(k)) { floored = true; break }
          if (n == null) break // unloaded reads null: never fill blind
          if (!AIR.has(n)) { floored = n !== 'water' && n !== 'lava' && !build.isReplaceable(n); break }
          if (dd <= FILL_DEPTH) run.push({ x, y, z, kind: 'stone', prep: 'fill', idx: fillIdx(st, d, dx, dz, dd) })
        }
        if (floored) list.push(...run.reverse()) // bottom-up per column
      }
    }
    if (lining) addMoatLining(bot, st, list, d, sillKey)
  }
  if (ctx) ctx.castleFill = { key, lining, at: now, list }
  if (key) console.log(`castle floor scan holes=${list.length}`)
  return list
}
// Next workable fill cell (not backing off, never retired): the menu and
// the tail share it. No player guard — refilling ground below grade never
// buries anyone (placeCell still refuses its own stance cells itself).
// With a body: the latched upkeep target, else the nearest column
// (horizontal) and its lowest open cell — bottom-up keeps a floor under
// each placement; a backing-off bottom lets the cell above go next,
// hung on a side face (prod bot4: scan-order picks walked to far cells,
// 81x fail:unreachable).
function nextFill(st, list, now, bot = null, ctx = null) {
  const bl = (st && st.blocked) || {}
  let open = (list || []).filter((o) => {
    const b = bl[bkey(st, o.idx)]
    return !(b && (b.retired || b.until > now))
  })
  // Work inward from actual faces. An unsupported centre can become
  // placeable on the next tick without spending a no-ref strike.
  if (bot && open.some(c => c.lining)) {
    const ready = open.filter(c => c.lining && liningOpen(bot, c) && build.findRef(bot, new Vec3(c.x, c.y, c.z)))
    const ordinary = open.filter(c => !c.lining)
    if (ctx && !ready.some(c => inReach(bot, c))) {
      const here = reachFirst(bot, ctx, ordinary, true)
      if (here) return here
    }
    // work() records castleUpkeep only after arrival. Keep the actual walk
    // pinned en route, including the tick that must handle a failed path.
    const goal = bot.pathfinder?.goal
    const walk = goal && goal === ctx?.castleGoal && repairWalks.get(goal)
    if (walk && walk.project === st && walk.gen === stepGen(ctx)) {
      const current = ready.find(c => c.idx === walk.idx)
      if (current) {
        const feet = bodyPos(bot)
        const local = ready.filter(c => reachable(bot, c, feet) && liningReach(bot, c, feet))
        return reachFirst(bot, ctx, local, true) || local[0] || current
      }
    }
    open = ready.length ? ready : ordinary
  }
  if (!open.length) return null
  const here = bot && ctx && reachFirst(bot, ctx, open, true)
  if (here) return here
  const u = ctx && ctx.castleUpkeep
  if (u) { const cur = open.find((o) => o.idx === u.idx); if (cur) return cur }
  const bp = bot && bodyPos(bot)
  if (!bp) return open[0]
  let best = open[0]
  let bd = Infinity
  for (const o of open) {
    const d = (o.x + 0.5 - bp.x) ** 2 + (o.z + 0.5 - bp.z) ** 2
    if (d < bd || (d === bd && o.y < best.y)) { best = o; bd = d }
  }
  return ctx ? spreadUpkeep(st, bot, ctx, open, best, true) : best
}

// Dark cells (prod 2026-11-16 bot3: six hostiles by day at the site, a
// creeper and zombies killed it on castlefetch/craft): every spawnable dark
// cell (darkspots.scan) in the footprint + FILL_RING inside the band below, plus a DARK_HOT box around each
// mob-death mark near the site, gets a torch. Not plan cells (the castle
// would clear a torch from them). Off-plan torch cells like the fills,
// cached DARK_RESCAN_MS (a ~50k blockAt pass).
const DARK_BASE = 5000000 // past the sill (4M): ((dx+64)*256 + dz+64)*128 + dy+64
// Band (prod bot3 c0e44f79: a cave 20 under the site, dig-approach for hours,
// torch4->1 flat): only cells mobs reach the castle from count, the footprint
// from DARK_BELOW to DARK_ABOVE (storeys) and the FILL_RING ring DARK_BELOW..
// DARK_RING_UP; a cave mouth in the ring is the floor fill's hole, not a torch.
const DARK_BELOW = 2
const DARK_RING_UP = 3
const DARK_ABOVE = 24
const DARK_HOT = 8
const DARK_NEAR = 48 // a mob death this close to the site box lights its zone
const DARK_RESCAN_MS = 60000
// Leash (prod bot3 76c57f1b: torch-batch x87, castle<->gocastle, torches
// placed 0): a hot box reaches ~76 off the centre, past goal GOSITE_DIST
// (64), so the walk to it flipped to gocastle before any torch landed.
const DARK_LEASH = 56
const DARK_ASK_MS = 3 * 60 * 1000 // torch-fetch share cap: this long asking with no torch...
const DARK_REST_MS = 15 * 60 * 1000 // ...rests the ask this long
function darkIdx(st, x, y, z) {
  const dx = x - st.site.x, dy = y - st.site.y, dz = z - st.site.z
  if (dx < -64 || dx >= 192 || dz < -64 || dz >= 192 || dy < -64 || dy >= 64) return null
  return DARK_BASE + ((dx + 64) * 256 + (dz + 64)) * 128 + (dy + 64)
}
function darkOf(st, idx) {
  if (!Number.isSafeInteger(idx) || !st || !st.site || idx < DARK_BASE || idx >= DARK_BASE + 256 * 256 * 128) return null
  const t = idx - DARK_BASE
  return { x: st.site.x + Math.floor(t / (256 * 128)) - 64, y: st.site.y + (t % 128) - 64, z: st.site.z + Math.floor(t / 128) % 256 - 64, kind: 'torch', dark: true, idx }
}
function darkTargets(bot, ctx, st, now) {
  // One lighting worker during large builds. Otherwise the same danger
  // report diverts the whole crew from masonry, even with torches in hand.
  // A damaged Gothic roof still reports complete while repairs are owed.
  const repairing = st?.phase === 'complete' && st.blueprintVersion === 200006 &&
    st.progress && st.progress.done < st.progress.total
  if (st?.fleetProject && (st.phase === 'body' || repairing) && largeCastle(st.blueprintVersion) && fleetCastle.memberIndex(bot) !== 0) return []
  const site = st && st.site
  const key = site && typeof site.x === 'number' ? `${site.x},${site.y},${site.z},${st.rot | 0},v${ver(st)}` : null
  const c0 = ctx && ctx.castleDark
  if (c0 && c0.key === key && now - c0.at < DARK_RESCAN_MS) return c0.list.filter((c) => !done(bot, c) && !placementDeferred(bot, c))
  let list = []
  if (key) {
    const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
    const boxes = [{ x0: site.x - FILL_RING, x1: site.x + w - 1 + FILL_RING, z0: site.z - FILL_RING, z1: site.z + d - 1 + FILL_RING, y0: site.y - DARK_BELOW, y1: site.y + DARK_ABOVE }]
    for (const s of (ctx && ctx.danger && ctx.danger.spots) || []) {
      // Mob deaths only (danger.markMobDeath's wide mark), near the site box.
      if (!(s && s.r === danger.MOB_RADIUS)) continue
      if (s.x < site.x - DARK_NEAR || s.x > site.x + w + DARK_NEAR || s.z < site.z - DARK_NEAR || s.z > site.z + d + DARK_NEAR) continue
      const x = Math.floor(s.x), y = Math.floor(s.y), z = Math.floor(s.z)
      boxes.unshift({ x0: x - DARK_HOT, x1: x + DARK_HOT, z0: z - DARK_HOT, z1: z + DARK_HOT, y0: y - 4, y1: y + 4, hot: true })
    }
    const { at } = blueprint.absPlan(site, st.rot, st.blueprintVersion)
    const decor = blueprint.decorPlan(site, st.rot, st.blueprintVersion).at
    const sill = sillOf(st)
    const skip = (x, y, z) => {
      const k = `${x},${y},${z}`
      return at.has(k) || decor.has(k) || k === `${sill.x},${sill.y},${sill.z}`
    }
    const band = (x, y, z) => {
      const dx = x - site.x, dy = y - site.y, dz = z - site.z
      if (dx < -FILL_RING || dx >= w + FILL_RING || dz < -FILL_RING || dz >= d + FILL_RING || dy < -DARK_BELOW) return false
      return dy <= DARK_RING_UP || (dx >= 0 && dx < w && dz >= 0 && dz < d && dy <= DARK_ABOVE)
    }
    const scanned = require('../darkspots').scan(bot, boxes, (x, y, z) => skip(x, y, z) || !band(x, y, z))
    list = scanned.map((c) => ({ x: c.x, y: c.y, z: c.z, hot: c.hot, kind: 'torch', dark: true, idx: darkIdx(st, c.x, c.y, c.z) }))
      .filter((c) => c.idx != null && Math.hypot(c.x + 0.5 - (site.x + w / 2), c.z + 0.5 - (site.z + d / 2)) <= DARK_LEASH)
    if (list.length) console.log(`castle light floors=${scanned.floors} dark=${scanned.dark} placed=${list.length}`)
  }
  if (ctx) ctx.castleDark = { key, at: now, list }
  return list.filter(c => !placementDeferred(bot, c))
}
// Torch ask budget for dark cells: open unless DARK_ASK_MS of asking
// brought no torch, then shut DARK_REST_MS.
function darkAskOpen(ctx, held, now) {
  const ask = ctx.castleDarkAsk || (ctx.castleDarkAsk = { since: now, rest: 0, at: now })
  if (now - ask.at > 30000) ask.since = now // a fresh asking spell
  ask.at = now
  if (held || (ask.rest && now >= ask.rest)) { ask.since = now; ask.rest = 0 }
  else if (!ask.rest && now - ask.since > DARK_ASK_MS) ask.rest = now + DARK_REST_MS
  return !ask.rest
}
// Next workable dark cell (not backing off, never retired), fill shape.
function nextDark(st, list, now) { return nextFill(st, list, now) }

// Batch gate (build precedent): a castle leg starts with BATCH of the next
// kind on hand, or the whole remainder of that kind when less is left.
const BATCH = 16
// Per-kind batch (g0z.12): frame logs come from gather, which stops at
// goal.NEED_LOGS (14) — a 16 batch would read frame-some forever with the
// fetch already at its target. A test pins it to NEED_LOGS.
// torch (g0z.17, revmux 02): any torch is a batch — torches lay last, and a
// torch-some word with no coal would hold the moat, fence and door; the
// castle lays what it holds and the 0-torch cells step aside (torchOwed).
// pane (g0z.31, revmux 01): any pane is a batch, like torch — the source
// was the chest only, so a sub-batch remainder could never grow and would
// never be laid; castlefetch runs on pane-none only (chest, then the
// sand ladder, g0z.38). banner (g0z.32): same. bookshelf and
// enchanting_table (g0z.49): same — chest-supplied attic decor.
// blast_furnace (g0z.50): same — one kitchen cell.
const BATCH_OF = { gate: 1, frame: 14, torch: 1, lamp: 1, pane: 1, banner: 1, bookshelf: 1, enchanting_table: 1, blast_furnace: 1 }
function batchOf(kind) { return BATCH_OF[kind] || BATCH }

// The castle word for the goal facts text (g0z.3): 'none' | 'parked' |
// 'done' | 'finish' | 'blocked' | 'clear' (next cell is a keep-clear dig, no
// material) | '<kind>-<none|some|batch>' (the next cell's material on
// hand, above the reserve). Restock, stop/go, completion and a demand-kind
// change all move the word, so holds keyed on the text release on them.
// Capped by need: have >= left lays now, reserve included (usable's need),
// read with ctx so the word sees the same stock the castle step spends.
// On-site material (owner 2026-11-18, prod bot3: castlefetch stone 730 ticks
// beside ~950 cobble/dirt litter): an open litter cell whose block can feed
// `kind` (fill takes stone or dirt) — dig it before any fetch trip.
function siteSource(bot, ctx, st, kind, now) {
  if (kind !== 'stone' && kind !== 'fill') return null
  const ok = (n) => ITEM.stone(n) || (kind === 'fill' && n === 'dirt')
  try { return nextLitter(st, litterTargets(bot, ctx, st, now).filter((o) => ok(nameAt(bot, o) || '')), now, bot, ctx) } catch (_) { return null }
}
function stockWord(bot, kind, left, ctx) {
  const have = usable(bot, kind, ctx, left)
  if (have <= 0) return `${kind}-none`
  return have >= Math.min(batchOf(kind), left) ? `${kind}-batch` : `${kind}-some`
}

// 'finish' (revmux 01): every cell matches but the executor has not yet
// run its completion branch (phase, chat, keep-clear release) — one more
// castle tick does that, then the word reads 'done'.
// Unloaded site (revmux 01): null blocks read as undone, so a fresh peek
// would call a far complete castle unfinished and yank the bot back. Far
// away the word is the last one read on site (stock re-read for a material
// word); a complete castle reads done; never seen this session -> the
// first plan cell's kind (walk back and build).
// Loaded = all four footprint corners read (revmux 02): the v1 site
// spans at most 2x2 chunks; the v2 site (31x27) up to 3x3, whose middle
// chunks lie inside the corners' hull — the loaded area is convex.
function siteLoaded(bot, st) {
  try {
    const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
    return [[0, 0], [w - 1, 0], [0, d - 1], [w - 1, d - 1]].every(([dx, dz]) => !!bot.blockAt(new Vec3(st.site.x + dx, st.site.y, st.site.z + dz)))
  } catch (_) { return false }
}

// Castle tidy (g0z.62): a complete castle off the loaded map read 'done'
// forever, so nothing walked the owner back to see its damage (prod: 94
// cells missing, 1 castle step in 3 h). st.visitedAt stamps every tick
// the site is loaded with the bot within TIDY_VISIT_DIST of its centre;
// past CASTLE_TIDY_MS (default 1 h, 0 = off) the far word is 'tidy' and
// gocastle walks back. On site the real words (relay/sweep/decor/'done')
// take over, so the trip ends by itself. TIDY_VISIT_DIST = goal.js
// GOSITE_DIST (a require would cycle): the visit stamps exactly where the
// return walk's displacement ends — no band where the walk stops short of
// a visit and the bot ping-pongs at the load edge.
const TIDY_VISIT_DIST = 64
// ponytail: a flat 10-min cap on the walk back (230 blocks walk in ~2);
// make it distance-scaled if a castle ever sits a far-leg away.
const TIDY_TRIP_MS = 10 * 60 * 1000
// Manual tidy is a local scheduling preference for this visit only.
// Never persist the request or carry it over to another project.
const manualTidyUntil = new WeakMap()
const repairSupply = new WeakMap()
function manualTidy(st, active, repair = false, report = true, timeOfDay) {
  moatVisits.delete(st)
  if (active && !repair) require('./castle-grounds').reset(st)
  manualReport.get(st)?.cancelLift?.()
  // One allowance at order time, capped at half a Minecraft day. A
  // stopped clock cannot keep maintenance active indefinitely.
  const wait = active && timeOfDay >= 12000 && timeOfDay < 24000 ? (24000 - timeOfDay) * 50 : 0
  if (active && repair) repairSupply.set(st, null)
  else repairSupply.delete(st)
  if (active) manualTidyUntil.set(st, Date.now() + TIDY_TRIP_MS + wait)
  else manualTidyUntil.delete(st)
  if (active) manualReport.set(st, report ? { verified: new Set() } : { silent: true })
  else manualReport.delete(st)
  return wait > 0
}
const manualReport = new WeakMap()
function manualActive(st, now) {
  return st?.phase === 'complete' && !st.parked && now < manualTidyUntil.get(st)
}
function maintenanceProgress(ctx, st, now, c) {
  if (!manualActive(st, now)) return
  // Count observed resolutions once per position, even when both placement
  // and upkeep verify a fill. A peer can have finished the same target.
  manualReport.get(st)?.verified?.add(`${c.x},${c.y},${c.z}`)
  manualTidyUntil.set(st, now + TIDY_TRIP_MS)
  ctx.castleRepairIdle = null
}

// Keep automatic lining out of the ordinary floor demand. A sealed or
// unfunded cavity must never request terrain mining or a walk back home.
const moatVisits = new WeakMap()
// A few inaccessible facade cells can outlast the entire excavation.
// Let one worker line the open canal while the others finish the structure.
function moatFinisher(bot, st) {
  if (st.phase !== 'body' || !st.fleetProject || st.blueprintVersion !== 200006 ||
      !st.progress?.total || st.progress.total - st.progress.done > BATCH) return false
  const crew = fleetCastle.roster()
  return crew.length > 1 && crew[crew.length - 1] === bot.username
}
function moatEligible(bot, ctx, st) {
  return (st.phase === 'complete' || moatFinisher(bot, st)) && !st.parked && !blueprint.isLighthouse(st.blueprintVersion) &&
    bot.time?.timeOfDay < 12000 && ctx.castle === st && !ctx.castleCarry && !ctx.castlePickup &&
    require('./packroom').ordinaryStorageWork(ctx) && nearSite(bot, st) && siteLoaded(bot, st)
}

function moatStock(bot, ctx, now) {
  const supply = require('../supply-chests')
  const stock = [...(ctx.chests || []), ...(ctx.peerChests || [])]
  const dirt = SHELTER_RESERVE - dirtOnHand(bot)
  const stone = reserveOf('stone') - held(bot, 'stone')
  const available = k => {
    const items = stock.find(b => supply.chestKeyOf(b) === k)?.contents || {}
    return Object.keys(items).find(n => ITEM.stone(n) && items[n] > Math.max(0, stone)) ||
      (items.dirt > Math.max(0, dirt) && 'dirt')
  }
  const found = supply.nearest(bot, ctx, n => n === 'dirt' || ITEM.stone(n), 32, (p, k) =>
    !available(k) || !['chest', 'trapped_chest', 'barrel'].includes(nameAt(bot, p)))
  if (!found) return {}
  const name = available(found.k)
  return { at: found.c, until: now + 15000, name, reserve: name === 'dirt' ? dirt : stone }
}

function moatChoice(bot, ctx, st, cell, now) {
  const ms = tidyMs()
  if (!ms || !moatEligible(bot, ctx, st) || (st.phase === 'complete' && cell && cell.kind !== 'torch' && !shortOf(bot, ctx, cell)) ||
      (ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus))) return null
  let visit = moatVisits.get(st)
  if (!visit || now >= visit.retry) {
    const { d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
    const s = sillOf(st)
    visit = { list: [], until: now + 90000, retry: now + Math.max(ms, 120000) }
    if (st.phase === 'body' && blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells
      .some(c => c.kind === 'dig' && !done(bot, c))) {
      moatVisits.set(st, { list: [], until: now, retry: now + FULL_RESCAN_MS })
      return null
    }
    addMoatLining(bot, st, visit.list, d, [s.x, s.y, s.z].join())
    // Ordinary upkeep stays retired. A fresh canal scan can retry a route
    // after terrain changes, including restored entries without retiredAt.
    for (const gap of visit.list) {
      const e = st.blocked?.[bkey(st, gap.idx)]
      if (!e?.retired || e.why !== 'unreachable') continue
      const delay = RETIRE_MS * 2 ** Math.min(e.requeues || 0, 4)
      if (now < (e.retiredAt ?? e.until ?? now) + delay || now < e.until) continue
      e.retired = false
      e.tries = e.until = 0
      delete e.retiredAt
      e.requeues = (e.requeues || 0) + 1
      console.log(`castle moat retry ${gap.lining}=${gap.x},${gap.y},${gap.z} round=${e.requeues}`)
    }
    // A small breach used to get 90 seconds per hour, often entirely
    // consumed by optional chores. Give just the lead another daylight pass.
    if (visit.list.length && visit.list.length < BATCH && gothicGrounds(st) &&
        bot.username && fleetCastle.roster()[0] === bot.username) {
      visit.priority = true
      visit.retry = Math.min(visit.retry, now + 300000)
    }
    if (visit.list.length >= BATCH || (st.phase === 'body' && visit.list.length)) {
      visit.retry = now + 120000
      console.log(`castle moat lining gaps=${visit.list.length} floor=${visit.list.filter(c => c.lining === 'floor').length}`)
    }
    moatVisits.set(st, visit)
  }
  if (now >= visit.until) return null
  const c = nextFill(st, visit.list, now, bot, ctx)
  if (!c) return null
  if (!fillItem(bot, ctx)) {
    // At most one short walk to known local stock. A stale prediction
    // releases the body, even if the chest is gone or the pack is full.
    visit.trip ??= moatStock(bot, ctx, now)
    if (!visit.trip.at || now >= visit.trip.until) return null
  }
  return { ...c, moatUntil: visit.until, scaffoldSweep: !!visit.priority }
}

function liningActive(bot, ctx, st, c, now) {
  if (!c.moatUntil) return manualActive(st, now)
  return now < c.moatUntil && moatVisits.get(st)?.until === c.moatUntil && moatEligible(bot, ctx, st)
}

function moatSupply(bot, ctx, st, c) {
  const visit = moatVisits.get(st)
  const trip = visit.trip
  const p = trip.at
  if (require('../supply-chests').distance(bot.entity.position, p) > 4) {
    approach(bot, ctx, { idx: 'moat-stock-' + trip.until }, () => new goals.GoalNear(p.x, p.y, p.z, 2))
    return
  }
  if (ctx.castleGoalIdx === 'moat-stock-' + trip.until && !borrowedGoal(bot, ctx)) require('./util').clearGoal(bot, ctx)
  const gen = stepGen(ctx)
  const valid = () => ctx.step === 'castle' && stepGen(ctx) === gen && !ctx.retreat && !ctx.breath &&
    Date.now() < trip.until && liningActive(bot, ctx, st, c, Date.now())
  const n = Math.min(64, visit.list.length + trip.reserve)
  flight(ctx, 'placeInFlight', c, async token => {
    const current = () => activeFlight(bot, ctx, st, token) && valid()
    try {
      if (!current()) return
      const count = () => trip.name === 'dirt' ? dirtOnHand(bot) : held(bot, 'stone')
      const before = count()
      await require('./packroom').withdrawFromChest(bot, ctx, trip.name, n, p, current)
      console.log(`castle moat supply ${trip.name}=${count() - before} wanted=${n}`)
    } finally { trip.at = null }
  })
}

// Both the menu and executor use the ordinary guarded sweep and bottom-up
// fill selectors. A funded structural repair keeps its normal plan path.
// The normal dark scan stops below the Gothic attic. Light the roof
// before scaffold cleanup, without pulling the repair crew off masonry.
function roofLighting(bot, ctx, st, now) {
  if (st.blueprintVersion !== 200006 || st.phase !== 'complete' || !st.fleetProject ||
      (ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus) && !(ctx.castleWord?.lightingProject === st &&
        (!ctx.castleFetch || ctx.castleFetch.kind === 'torch')))) return null
  const p = bodyPos(bot)
  if (!p) return null
  const held = usable(bot, 'torch', ctx)
  const lead = fleetCastle.memberIndex(bot) === 0
  if (!held && (!lead || fetchHeld(ctx, 'torch', now))) return null
  if (!held) {
    const storage = require('./packroom')
    const wait = storage.acquireCapacity(ctx, 'torch')
    if (wait?.chest && !storage.acquireCanResume(bot, ctx, wait)) return null
  }
  const { roofLights } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  let best = null, distance = Infinity, left = 0
  for (const c of roofLights) {
    const b = st.blocked?.[bkey(st, c.idx)]
    if (b?.retired || b?.until > now || (!lead && !inReach(bot, c)) ||
        !openForPlace(bot, c) || blockAtXYZ(bot, c.x, c.y - 1, c.z)?.boundingBox !== 'block') continue
    left++
    const d = Math.hypot(c.x + 0.5 - p.x, c.z + 0.5 - p.z, 3 * (c.y - p.y))
    if (d < distance) { best = c; distance = d }
  }
  return best && darkAskOpen(ctx, held, now) ? { ...best, roofLighting: left } : null
}

// Ground-level glazing can start while other workers finish the spire.
// Keep one glazier on the nearest supported opening, bottom courses first.
function glazingChoice(bot, ctx, st, now) {
  if (!gothicGrounds(st) || !tidyMs() || manualActive(st, now) ||
      fleetCastle.roster()[1] !== bot.username || !bot.username ||
      (ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus) &&
        (ctx.castleWord?.glazing !== st || (ctx.castleFetch && ctx.castleFetch.kind !== 'pane')))) return null
  const p = bodyPos(bot)
  if (!p || (!usable(bot, 'pane', ctx) && fetchHeld(ctx, 'pane', now))) return null
  const panes = decorOpen(bot, st, now, true).filter(c => c.kind === 'pane')
  // A closer window over open air can consume the whole repair window.
  // Keep the ordinary approach as a fallback when no gallery is loaded.
  const distance = c => Math.hypot(c.x + 0.5 - p.x, c.z + 0.5 - p.z, 3 * (c.y - p.y))
  let best
  for (const c of panes.sort((a, b) => distance(a) - distance(b))) {
    if (!openForPlace(bot, c) || !build.findRef(bot, c)) continue
    best ??= c
    if (reachable(bot, c, p) || c.y <= st.site.y + build.PLACE_RANGE || paneDeck(bot, st, c)) {
      best = c
      break
    }
  }
  // One recipe per trip. paneNeed smelts for the full advertised remainder.
  return best && { ...best, glazing: Math.min(16, panes.length) }
}

const hallFloors = new WeakMap()

// Bridge the walking surface inward from the sill before distant cleanup.
// Keep helpers on the flanks while the lead opens the central path.
function entranceFloor(bot, ctx, st, now) {
  if (!gothicGrounds(st) || !fillItem(bot, ctx) || !tidyMs() ||
      (ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus))) return null
  const sill = sillOf(st), apron = entrance(st)
  const dx = Math.sign(sill.x - apron.x), dz = Math.sign(sill.z - apron.z)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const { d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  const y = sill.y
  function candidate(x, z) {
    if (!AIR.has(blockAtXYZ(bot, x, y, z)?.name) || at.has(`${x},${y},${z}`) ||
        !AIR.has(blockAtXYZ(bot, x, y + 1, z)?.name)) return null
    const idx = fillIdx(st, d, x - st.site.x, z - st.site.z, 1)
    const c = { x, y, z, idx, kind: 'stone', prep: 'fill', entranceFloor: true, scaffoldSweep: true }
    if (!liningOpen(bot, c) || placementDeferred(bot, c) || !build.findRef(bot, c)) return null
    const b = st.blocked?.[bkey(st, idx)]
    if (b?.retired || b?.until > now) return null
    return c
  }
  const edges = []
  let center = null
  for (let depth = 1; depth <= 10; depth++) {
    for (let side = -4; side <= 4; side++) {
      const x = sill.x + dx * depth - dz * side, z = sill.z + dz * depth + dx * side
      const c = candidate(x, z)
      if (!c) continue
      if (!side) {
        if (fleetCastle.memberIndex(bot) === 0) return c
        center ??= c
      } else edges.push(c)
    }
  }
  if (edges.length || center) return nextFill(st, edges, now, bot, ctx) || center
  // Leave the glazier on windows once the doorway is safe. Only bridge
  // ground-floor tiles, never the open space above the cathedral nave.
  if (fleetCastle.memberIndex(bot) === 1) return null
  let hall = hallFloors.get(at)
  if (!hall) {
    const home = require('../residence').castleHome(st)
    hall = require('../carpet-floor').floorCells(home).filter(p => p.y === y + 1)
    hallFloors.set(at, hall)
  }
  for (const p of hall) {
    const c = candidate(p.x, p.z)
    if (c) edges.push(c)
  }
  if (!edges.length && fleetCastle.memberIndex(bot) === 2) {
    for (const p of grounds.yard(st).tiles) {
      const c = candidate(p.x, p.z)
      if (c) edges.push(c)
    }
  }
  return nextFill(st, edges, now, bot, ctx)
}

function maintenanceChoice(bot, ctx, st, cell, now) {
  const floor = entranceFloor(bot, ctx, st, now)
  if (floor) return floor
  const lighting = roofLighting(bot, ctx, st, now)
  if (lighting) return lighting
  if (!cell || cell.kind === 'torch') {
    const window = glazingChoice(bot, ctx, st, now)
    if (window) return window
  }
  // One groundskeeper keeps leveling even when another worker is
  // fetching a missing structural part or trying a high facade route.
  if (gothicGrounds(st) && tidyMs() && fleetCastle.memberIndex(bot) === 2 &&
      !repairSupply.has(st) && siteLoaded(bot, st) && !(ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus))) {
    const cut = nextLitter(st, litterTargets(bot, ctx, st, now).filter(o => o.yard), now, bot, ctx)
    if (cut) return { ...cut, scaffoldSweep: true }
  }
  if (!manualActive(st, now)) {
    const moat = moatChoice(bot, ctx, st, cell, now)
    if ((ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus)) ||
        moat || !tidyMs() || !st.fleetProject || st.phase !== 'complete' || st.blueprintVersion !== 200006 ||
        (cell && cell.kind !== 'torch') || !siteLoaded(bot, st)) return moat
    // Finish raised construction debris before starting a torch supply trip.
    const pending = litterTargets(bot, ctx, st, now)
    const yard = pending.filter(o => o.yard)
    const raised = pending.filter(o => o.y >= st.site.y + 3 || o.crown)
    // The outer ring includes entire hills. Clear the hall, walls and
    // towers before routing across the moat to landscape those slopes.
    const core = coreOf(st.rot, st.blueprintVersion).set
    const building = raised.filter(o => core.has(`${o.x - st.site.x},${o.z - st.site.z}`))
    const border = pending.filter(o => o.verge)
    // Keep one worker on the outside path while the others finish the walls.
    const first = fleetCastle.memberIndex(bot) === 0 ? border : building
    const target = nextLitter(st, pending.filter(o => o.facade), now, bot, ctx) ||
      nextLitter(st, yard, now, bot, ctx) ||
      nextLitter(st, first, now, bot, ctx) ||
      nextLitter(st, first === border ? building : border, now, bot, ctx) ||
      nextLitter(st, raised, now, bot, ctx)
    return target && { ...target, scaffoldSweep: true }
  }
  if (!siteLoaded(bot, st)) return null
  const funded = cell && cell.kind !== 'torch' && !shortOf(bot, ctx, cell)
  if (funded && !fenceDecor(cell)) return cell
  const ring = funded ? cell : maintenanceFence(bot, ctx, st, now)
  if (ring && !shortOf(bot, ctx, ring)) {
    if (!repairSupply.has(st)) return localTidy(bot, ctx, st, ring, now) || ring
    return ring
  }
  const pending = litterTargets(bot, ctx, st, now)
  const border = gothicGrounds(st) && fleetCastle.memberIndex(bot) === 0 && !repairSupply.has(st) &&
    nextLitter(st, pending.filter(o => o.verge), now, bot, ctx)
  const lit = nextLitter(st, pending.filter(o => o.facade), now, bot, ctx) ||
    nextLitter(st, pending.filter(o => o.yard), now, bot, ctx) || border || nextLitter(st, pending, now, bot, ctx)
  const fill = fillItem(bot, ctx) && nextFill(st, fillTargets(bot, ctx, st, now), now, bot, ctx)
  const yard = pickUpkeep(bot, ctx, lit, fill)
  const supply = fenceDecor(cell) ? cell : ring
  if (!supply || fetchHeld(ctx, supply.kind, now)) return yard
  if (!yard) return supply
  // Tidy sweeps first. Repair can resume an interrupted supply leg
  // within the original minute. Only a verified lay rearms the window.
  if (!repairSupply.has(st) || bot.time?.timeOfDay >= 12000) return yard
  if (repairSupply.get(st) === null) repairSupply.set(st, now + 60000)
  const fetching = ctx.castleFetch?.kind === supply.kind && ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus)
  if (!fetching && now >= repairSupply.get(st)) return yard
  return supply
}

function reportMaintenance(bot, ctx, st, now, word) {
  const prior = manualReport.get(st)
  if (prior?.silent) return
  const paused = ctx.castleRepairYieldUntil > now
  if (prior && prior.paused === paused && now < prior.next) return
  if (!siteLoaded(bot, st)) return
  const by = progressByKind(bot, st)
  const missing = Object.entries(by).reduce((n, [k, e]) => k === 'moat' ? n : n + e.total - e.done, 0)
  const { detail } = fenceStatus(bot, st)
  const moat = by.moat ? by.moat.total - by.moat.done : 0
  const floors = fillTargets(bot, ctx, st, now)
  const lining = floors.filter(c => c.lining).length
  const holes = floors.length - lining
  const clutter = litterTargets(bot, ctx, st, now).length
  const blocked = Object.values(st.blocked || {}).filter(b => b && (b.retired || b.until > now))
  const reason = paused ? 'paused, no progress' : word === 'blocked' ? 'blocked' :
    word.endsWith('-none') ? 'need ' + word.slice(0, -5) : ''
  const line = `castle remaining: structural gaps ${missing}, ${holes} floor cells, ${clutter} clutter${lining ? `, ${lining} moat lining gaps` : ''}` +
    (ctx.castleLitter?.partial ? ' (partial)' : '') + ' on site (wider grounds excluded)' +
    (detail ? `, upper fence/gate ${detail}` : '') + (moat ? `, ${moat} moat cells` : '') + `, ${blocked.length} blocked` +
    (blocked[0]?.why ? ` (${blocked[0].why})` : '') + (reason ? '; ' + reason : '') +
    (prior?.verified?.size ? `; targets verified ${prior.verified.size}` : '')
  manualReport.set(st, { ...prior, line, paused, next: now + 120000 })
  if (line !== prior?.line) {
    try { bot.chat?.(line) } catch (_) { /* reporting cannot interrupt the order */ }
  }
}

function tidyMs() {
  const raw = process.env.CASTLE_TIDY_MS
  const v = raw ? Number(raw) : NaN
  return Number.isFinite(v) && v >= 0 ? v : 3600000
}
function tidyDue(st, now = Date.now()) {
  const ms = tidyMs()
  if (!st || !st.site || st.phase !== 'complete' || st.parked || !(ms > 0)) return false
  // Upkeep owed (owner 2026-11-17): a loaded read found sweep/fill work, so
  // the walk back is due now, not at the next hourly window.
  return !!st.upkeepOwed || now - (typeof st.visitedAt === 'number' ? st.visitedAt : 0) > ms
}
function nearSite(bot, st) {
  try {
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return false
    const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
    return Math.hypot(bp.x - (st.site.x + w / 2), bp.z - (st.site.z + d / 2)) <= TIDY_VISIT_DIST
  } catch (_) { return false }
}
function noteVisit(bot, ctx, st, now) {
  if (!nearSite(bot, st)) return
  const wasDue = tidyDue(st, now) // edge: back after a due window
  st.visitedAt = now
  ctx.tidyLegMs = 0
  if (wasDue) {
    reopenRepairs(bot, ctx, st, true)
    if (siteLoaded(bot, st)) tidyNote(bot, ctx, st, now)
  }
}
// One tidy line per change (prod bot3 2026-11-21: thousands of identical
// lines while upkeepOwed held wasDue true every tick). skipped = upkeep
// cells retired with a logged reason. Unresolved cells still count as damage.
function tidyNote(bot, ctx, st, now) {
  const u = upkeep(bot, ctx, st, now)
  const skipped = Object.keys(st.blocked || {}).filter((k) => {
    const [v, i] = k.split(':')
    return Number(v) === ver(st) && st.blocked[k] && st.blocked[k].retired && upkeepKind(st, { idx: Number(i) })
  }).length
  const line = u.holes || u.clutter || u.missing || skipped || fenceGaps(bot, st) || Object.values(st.blocked || {}).some(b => b?.retired || b?.until > now)
    ? `castle tidy holes=${u.holes} clutter=${u.clutter} missing=${u.missing} skipped=${skipped}`
    : `castle tidy done holes=0 skipped=${skipped} clutter=0 missing=${u.missing}`
  if (ctx.castleTidyLine !== line) console.log(line)
  ctx.castleTidyLine = line
}

// Repair re-try (idkcraft-fuja): a retired-but-open plan cell never reaches
// pick/peek again, so creeper damage that struck out (no stance over the
// crater, a mob in the way, an unloaded chunk) stayed missing forever
// while the word read done. A return after a due window reopens the
// transient ones — the pjsl backfill may have healed the stance since —
// for one fresh strike ladder; permanent ones (an owner's kept block, a
// refilled moat, liquid, an unharvestable occupant, a protected block)
// stay retired and are reported instead (sayHoles on the done path below).
// The 'castle repair' command reopens all but the protected ones: the
// owner just asked for a fresh attempt, but a protected deny would refuse
// it identically. Best-effort and bounded: at most one reopen per tidy
// window, plus the explicit command.
const RETIRED_PERMANENT_RE = /^(kept-|refilled|liquid|no-tool-|protected)/
function reopenRepairs(bot, ctx, st, transientOnly) {
  try {
    if (!st || !st.site || typeof st.site.x !== 'number' || !st.blocked) return 0
    const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
    let n = 0
    for (const k of Object.keys(st.blocked)) {
      const e = st.blocked[k]
      if (!e) continue
      // A protected retirement never re-arms (idkcraft-v0vy): the denying
      // block is the owner's choice and a fresh ladder would only burn
      // three more strikes to retire it again — neither on a tidy return
      // nor on the explicit repair order.
      if (/^protected/.test(String(e.why || ''))) continue
      if (transientOnly && RETIRED_PERMANENT_RE.test(String(e.why || ''))) continue
      const parts = String(k).split(':')
      if (Number(parts[0]) !== ver(st)) continue // stale version: pick's prune drops it
      const idx = Number(parts[1])
      // A repair order also retries fence decor in backoff. Only a
      // confirmed air gap can rearm; occupied posts remain untouched.
      const decor = decorOf(st, idx)
      const ring = fenceDecor(decor) && AIR.has(nameAt(bot, decor))
      if (!e.retired && (transientOnly || !ring)) continue
      const c = cells[idx] || (ring || e.why === 'lava' ? decor : null)
      // Off-plan entries are someone else's; the explicit repair also reopens skipped upkeep (litter/fill).
      if (!c) { if (!transientOnly && upkeepKind(st, { idx })) { delete st.blocked[k]; n++ } continue }
      if (done(bot, c)) continue // healed: pick's prune drops the entry
      if (e.why === 'lava') {
        if (lavaNear(bot, c)) continue
        if (stripeKind(c.kind)) {
          const item = findItem(bot, c.kind, ctx)
          if ((!item || stripeBurns(item.name)) && fireRiskNear(bot, c)) continue
        }
      }
      // Automatic tidy must not mint a fresh paid recovery budget every
      // hour. Keep history/counter; only an explicit owner repair resets it.
      if (transientOnly && e.requeues > 0) continue // h0lo.47: its escalating requeue rest stands
      if (transientOnly && e.recoveries > 0) {
        if (cellRecovery.spent(e, Date.now())) continue // refreshes a day after the last episode
        e.retired = false
        e.until = 0
      } else delete st.blocked[k]
      n++
    }
    if (n > 0) {
      try { console.log(`castle repairs reopened: ${n} cell(s)`) } catch (_) { /* log best-effort */ }
      if (ctx) ctx.castleScanAt = 0 // the next pick re-reads from 0
    }
    return n
  } catch (_) { return 0 }
}

// Bounded retirement: a retired plan cell left the todo (pick/peek skip it)
// and the demand (the word never names it), so a castle whose missing cells
// were all retired read clear/done/finish with progress < total and nothing
// ever worked them (prod 2026-11-16 bot3: 11401/11493 flat 900 s, every
// supply option "no castle demand"); reopenRepairs only ran on a tidy
// return, which a bot that never leaves the site never makes. Every
// retirement now lasts RETIRE_MS (permanent whys RETIRE_PERMANENT_MS), then
// the cell re-queues for one fresh strike ladder.
const RETIRE_MS = 10 * 60 * 1000
const RETIRE_PERMANENT_MS = 60 * 60 * 1000
const REQUEUE_SCAN_MS = 60 * 1000
function requeueRetired(bot, ctx, st, now) {
  if (!st || !st.blocked || now - (ctx.castleRequeueAt || 0) < REQUEUE_SCAN_MS) return 0
  ctx.castleRequeueAt = now
  const firstScan = !ctx.castleKeptScanned
  ctx.castleKeptScanned = true
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const why = {}
  let n = 0
  for (const k of Object.keys(st.blocked)) {
    const e = st.blocked[k]
    if (!e || !e.retired) continue
    if (!e.gapAt) e.gapAt = typeof e.retiredAt === 'number' ? e.retiredAt : now // h0lo.46: legacy/restored retirement starts the gap clock
    const [v, i] = String(k).split(':')
    const c = cells[Number(i)]
    // Skipped upkeep cells (litter/fill) stay skipped (prod bot3 2026-11-21:
    // 9 holes and the clutter re-queued every 10 min, the tidy never ended);
    // only 'castle repair' reopens them. Dark cells keep the bound.
    // h0lo.44: fleet litter retired on one unreachable fail comes back after RETIRE_MS (never forever).
    const fleetLitter = st.fleetProject && (e.why === 'unreachable' || e.why === 'in-reach-stall') && upkeepKind(st, { idx: Number(i) }) === 'litter'
    if (Number(v) !== ver(st) || (c && done(bot, c)) || (!c && upkeepKind(st, { idx: Number(i) }) && !fleetLitter)) continue
    // h0lo.47: each requeue of the same cell doubles its rest (10 min .. 160 min), never a 10-min churn forever.
    const retryGallery = c && (e.why === 'cell-budget' || e.why === 'unreachable') && galleryPatch(bot, st, at, c)
    const bound = retryGallery ? REQUEUE_SCAN_MS : (RETIRED_PERMANENT_RE.test(String(e.why || '')) ? RETIRE_PERMANENT_MS : RETIRE_MS) * 2 ** Math.min(e.requeues || 0, 4)
    // h0lo.46: a restored fleet kept-<block> retirement re-arms on the first scan after a restart (h0lo.45 fleet cells now clear it).
    if (firstScan && st.fleetProject && /^kept-/.test(String(e.why || ''))) { /* re-arm below */ } else if (typeof e.retiredAt !== 'number') { e.retiredAt = now; continue } // legacy/restored entry: the bound starts now
    else if (now - e.retiredAt < bound) continue
    e.retired = false
    e.until = 0
    e.tries = 0
    delete e.prot
    delete e.retiredAt
    e.requeues = (e.requeues || 0) + 1
    why[e.why] = (why[e.why] || 0) + 1
    n++
  }
  if (n > 0) {
    try { console.log(`castle requeue: ${n} retired cell(s) back in the todo (${Object.entries(why).map(([w, k]) => `${w}=${k}`).join(' ')})`) } catch (_) { /* log best-effort */ }
    ctx.castleScanAt = 0
  }
  return n
}

// Dry decor kinds (g0z.49): every castlefetch leg that comes up dry adds
// its kind (noteDry), so the decor word below skips every dry kind at
// once — with five decor kinds now, one mark per kind. A leg that got
// stock clears the set (castlefetch.finish); when every open kind is dry
// the word retries the first and restarts the cycle. A legacy
// single-kind string still reads as a one-kind set.
function dryKinds(ctx, now = Date.now()) {
  // h0lo.35: a noPath-driven dry mark carries a deadline (never infinite).
  if (ctx && ctx.castleFetchDryUntil && now > ctx.castleFetchDryUntil) { ctx.castleFetchDry = null; ctx.castleFetchDryUntil = 0 }
  const v = ctx && ctx.castleFetchDry
  if (v instanceof Set) return v
  return new Set(typeof v === 'string' && v ? [v] : [])
}
// Pane failures also arrive through the cobble and dead-restart paths.
function noteDry(ctx, kind, ttlMs = kind === 'pane' ? CASTLEFETCH_RETRY_MS : 0) {
  if (!ctx || typeof kind !== 'string' || !kind) return
  const s = dryKinds(ctx)
  s.add(kind)
  ctx.castleFetchDry = s
  if (ttlMs > 0 && !ctx.castleFetchDryUntil) ctx.castleFetchDryUntil = Date.now() + ttlMs
}

// Built (owner 2026-11-17, bot4 2040/2048 answered 'not complete' to
// repair): the phase flipped only once every plan cell was laid or retired
// out of the waiting set, so a castle whose last cells sat in backoff or
// a requeued retirement stayed 'body' forever while the counter read
// done. Built = no counted plan cell is open except holes (blocked
// entries). Flipped by menuFact (decide's read, the prod path). From then on
// the complete-castle maintenance (relay, sweep, fill, tidy) owns the rest.
// #891-#895 follow-ups (bot4): struck holes cycle through backoff and
// requeue; any struck one stays a remainder; a cell resting on an open
// plan cell waits on that hole. The moat (dig) is cosmetic, as in the counter.
// #896 follow-up (bot3 11493/11493 logged 'no hard hole' 94x/h): with no
// place cell open the castle is built — castle()'s own completion needs
// pick() to come up empty, and a waiting dig, a traps-self deferral or a
// fluid stance keeps it from ever doing so. A cell the executor touched
// (work(): deferred, fluid, mid-attempt — ctx.castleTouched) is a
// remainder like a struck one; only an untouched, ungated cell is work.
// Why the castle is not built yet (null = built): the first blocking cell.
// Same cells as the counter (gauged: place + moat, a moat cell dug once
// via ctx.castleDug counts); keep-clear cells hold decor panes once complete.
// h0lo.45: a fleet cell retired this long is a gap, not a hold (castle comes first).
const FLEET_GAP_MS = 10 * 60 * 1000
function builtWhy(bot, st, cells, touched, dug, now = Date.now()) {
  const bl = st.blocked || {}
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  let rest = 0
  for (const c of cells) {
    if (c.prep || !gauged(c) || done(bot, c)) continue
    // Another body can finish a held cell. A private strike, touch or past
    // moat dig cannot declare the shared structure complete — until the cell
    // was first retired FLEET_GAP_MS ago (h0lo.45, gapAt outlives the requeue
    // rearm, so the LAID_GRACE_MS clock keeps running): then it is a gap.
    const e = bl[bkey(st, c.idx)]
    if (e && e.retired && !e.gapAt) e.gapAt = typeof e.retiredAt === 'number' ? e.retiredAt : now // h0lo.46: restored retirement
    if (st.fleetProject &&!(e && e.gapAt && now - e.gapAt >= FLEET_GAP_MS)) return `${c.kind}@${c.x},${c.y},${c.z} missing`
    // The moat is cosmetic (refilled by water or walkers, #898 bot3
    // dig@-175,70,392): it never holds the flip back.
    if (c.kind === 'dig') continue
    rest++
    if (bl[bkey(st, c.idx)] || (touched && touched.has(c.idx))) continue
    const below = at.get(`${c.x},${c.y - 1},${c.z}`)
    if (below && blueprint.isPlaceTarget(below.kind) && !done(bot, below)) continue
    return `${c.kind}@${c.x},${c.y},${c.z} never struck`
  }
  return rest ? null : 'laid'
}
function builtOut(bot, st, cells, touched, dug) { const w = builtWhy(bot, st, cells, touched, dug); return w === null || w === 'laid' }
// Grace: castle()'s tail still owns an ordinary finish (keep-clear cells,
// own box litter, the moat past a fresh hole) — the check flips only once
// the castle has read built this long without finishing (bot3: hours in
// 'body' at 11493/11493; bot4: hours at 2037/2048).
const LAID_GRACE_MS = 10 * 60 * 1000
const NOT_BUILT_RESET_MS = 5 * 60 * 1000
// The flip, shared by menuFact and castle()'s scans; a miss names its cell.
// Any non-complete phase flips (#896 follow-up: a v2 site whose prep scan
// reads an unloaded column stays 'prep' while castle() builds the body —
// bot4 counted 2037/2048 in 'prep', where the check never ran). A fresh
// prep castle never gets here: castle() returns on its prep work first.
function checkBuilt(bot, st, cells, ctx) {
  if (st.phase === 'complete') return
  const why = builtWhy(bot, st, cells, ctx && ctx.castleTouched, ctx && ctx.castleDug && ctx.castleDug.idx)
  const now = Date.now()
  const built = why === null || why === 'laid'
  // A brief non-built read (a transient cell) does not restart the grace:
  // only NOT_BUILT_RESET_MS of continuous non-built reads do.
  if (ctx) {
    if (built) {
      ctx.castleNotBuiltSince = 0
      if (!ctx.castleLaidSince) ctx.castleLaidSince = now
    } else {
      if (!ctx.castleNotBuiltSince) ctx.castleNotBuiltSince = now
      if (now - ctx.castleNotBuiltSince >= NOT_BUILT_RESET_MS) ctx.castleLaidSince = 0
    }
  }
  if (built && (!ctx || now - ctx.castleLaidSince >= LAID_GRACE_MS)) markComplete(bot, st, ctx)
  else console.log(`castle built=${built ? `grace ${Math.round((now - ctx.castleLaidSince) / 1000)}s` : 'no'} phase=${st.phase} ${why === null ? 'remainders' : why}`)
}
function markComplete(bot, st, ctx) {
  if (st.phase === 'complete') return
  st.phase = 'complete'
  if (st.fleetProject && blueprint.isLighthouse(st.blueprintVersion)) st.upkeepOwed = true
  delete st.upgrade // the relay (g0z.48) ends where the build does
  try { bot.chat(blueprint.isLighthouse(st.blueprintVersion) ? `lighthouse done at ${st.site.x} ${st.site.y} ${st.site.z}` : `castle done at ${st.site.x} ${st.site.y} ${st.site.z}`) } catch (_) { /* chat best-effort */ }
  // h0lo.74: a finished lighthouse hands the slot back to the shelved castle.
  if (!st.fleetProject && ctx && ctx.castleShelf && ctx.castle === st && blueprint.isLighthouse(st.blueprintVersion)) ctx.castleHandBack = true // swapped on the next castle tick, after this one stops using st
}
// Maintenance counts (tidy log / repair reply): floor holes, interior
// clutter, missing plan cells.
function upkeep(bot, ctx, st, now = Date.now(), includeBlocked = false) {
  const cells = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells
  const missing = cells.filter((c) => blueprint.isPlaceTarget(c.kind) && !done(bot, c)).length
  let clutter = 0
  // The explicit repair command can reopen retired upkeep even when no active work remains.
  const live = (o) => { const b = st.blocked && st.blocked[bkey(st, o.idx)]; return includeBlocked || !(b && (b.retired || b.until > now)) }
  try { clutter = litterTargets(bot, ctx, st, now).filter(live).length } catch (_) { /* count best-effort */ }
  let holes = 0
  try { holes = fillTargets(bot, ctx, st, now).filter(live).length } catch (_) { /* count best-effort */ }
  return { holes, clutter, missing }
}

// Upkeep workability for the stall chooser's context (owner 2026-11-18,
// bot3 clutter=573 standing): listed vs workable now vs retired vs backing off.
function upkeepStats(bot, ctx, st, now = Date.now()) {
  const litter = litterTargets(bot, ctx, st, now)
  const list = litter.concat(fillTargets(bot, ctx, st, now))
  let retired = 0
  let backoff = 0
  for (const o of list) {
    const b = st.blocked && st.blocked[bkey(st, o.idx)]
    if (b && b.retired) retired++
    else if (b && b.until > now) backoff++
  }
  const access = st.fleetId && litter.length ? accessRecord.snapshot(bot, st) : null
  const workable = list.filter((o, i) => i < litter.length
    ? nextLitter(st, [o], now, bot, null, access)
    : nextFill(st, [o], now)).length
  return { clutter: list.length, workable, retired, backoff }
}

// A solo sweeper can leave home with plenty of stone but no lift dirt.
// Try one known, same-grade store on departure. Never quarry for a lift.
// The designated exterior worker can be away farming. The lead can
// also start a pass from grade without leaving the spiral mid-climb.
function liftSupplier(bot) {
  return [0, 2].includes(fleetCastle.memberIndex(bot))
}

// A scaffold directly above the one-block gate seals the whole residence.
// Walk to its inside face before asking Baritone for a route outside.
const gateTrips = new WeakMap()
function clearDeparture(bot, ctx, now) {
  const home = ctx.castleShelf, st = ctx.castle
  const p = bodyPos(bot)
  if (!bot.supportsGuardedDig || !require('../house-priority').towerCleanup(ctx) ||
      home?.phase !== 'complete' || !home.site || !p || Math.abs(p.y - home.site.y) > 1 ||
      !blueprint.inFootprint(home, p) || ctx.body?.owner !== 'work') return false
  const gate = blueprint.nearestGate(home, p)
  if (!gate?.face) return false
  const panel = new Vec3(gate.x, gate.y, gate.z)
  const head = panel.offset(0, 1, 0)
  const b = bot.blockAt(head)
  if (!['cobblestone', 'dirt', 'diorite'].includes(b?.name) || !blueprint.matches('gate', nameAt(bot, panel))) return false
  let trip = gateTrips.get(st)
  if (trip?.retry > now) return false
  if (!trip || trip.retry) {
    const goal = new goals.GoalBlock(gate.x + 2 * gate.face.dx, gate.y, gate.z + 2 * gate.face.dz)
    goal.tidyWalk = true
    trip = { goal, until: now + 20000 }
    gateTrips.set(st, trip)
  }
  const { goal } = trip
  const arrived = () => goal.isEnd(bodyPos(bot).floored()) && bot.entity.onGround
  if (now < trip.until && !arrived()) {
    if (bot.pathfinder.goal !== goal) bot.pathfinder.setGoal(goal)
    return true
  }
  if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null)
  trip.retry = now + 30000
  if (!arrived()) return false
  const gen = stepGen(ctx)
  flight(ctx, 'digInFlight', gate, async token => {
    const valid = () => activeFlight(bot, ctx, st, token) && gen === stepGen(ctx) && ctx.step === 'castle' &&
      arrived() && blueprint.matches('gate', nameAt(bot, panel)) && bot.blockAt(head)?.stateId === b.stateId
    const tool = bot.pathfinder.bestHarvestTool?.(b)
    if (tool && valid()) await bot.equip(tool, 'hand')
    if (!valid()) return
    const face = new Vec3(gate.face.dx, 0, gate.face.dz)
    await bot.dig(b, undefined, face, valid, { expectedStateId: b.stateId, dimension: bot.game.dimension, consume: valid })
    console.log(`castle departure gate=${head.x},${head.y},${head.z} result=${nameAt(bot, head)}`)
  })
  return true
}

function gothicCleaner(bot, st, now) {
  return gothicGrounds(st) && fleetCastle.roster().includes(bot.username) &&
    (!manualActive(st, now) || !repairSupply.has(st))
}

const liftSupply = new WeakMap()
function supplyTower(bot, ctx, now) {
  const st = ctx.castle
  if (!st?.fleetProject || ctx.stepPick?.source !== 'castle-rule' || !bot.supportsGuardedDig) return false
  const cleanup = st.phase === 'complete' && ctx.step === 'castle' && gothicCleaner(bot, st, now)
  if (!cleanup && !require('../house-priority').towerCleanup(ctx)) return false
  let trip = liftSupply.get(st)
  if (trip?.busy || trip?.retry > now) return !!trip.busy
  if (trip?.retry) trip = null
  const p = bot.entity.position
  const gen = stepGen(ctx)
  // A short kit cannot reach the remaining exterior bands around Y104.
  // Top up near the tower, keeping the smaller departure minimum at home.
  const tall = !cleanup && dirtOnHand(bot) >= SHELTER_RESERVE + 8
  let kit = tall ? 35 : 8
  if (cleanup) {
    kit = 0
    // Size from visible facade work, even before a worker has failed a walk.
    // Use the current scan, never start a second whole-site pass for supplies.
    for (const c of ctx.castleLitter?.pend || []) {
      if (c.facade && c.dy >= 6 && c.dy <= postLift.GOTHIC_LIFT + 4 && nameAt(bot, c) === c.sweepName) {
        kit = Math.max(kit, 17, c.dy - 4)
      }
    }
    // Only the lead stocks up for old failures unrelated to facade work.
    if (!kit && fleetCastle.roster()[0] !== bot.username) return false
    for (const [key, b] of Object.entries(st.blocked || {})) {
      if (!['stance', 'unreachable'].includes(b?.why) || !liftEligible(b, now)) continue
      const [version, idx] = key.split(':').map(Number)
      const c = version === ver(st) && bandOf(st, idx)
      if (c && c.dy >= 6 && c.dy <= postLift.GOTHIC_LIFT + 4 && blueprint.inFootprint(st, c)) {
        kit = Math.max(kit, 17, c.dy - 4)
      }
    }
  }
  const target = SHELTER_RESERVE + kit
  const valid = () => require('./packroom').ordinaryStorageWork(ctx) && ctx.body?.owner === 'work' && !ctx.retreat && !ctx.breath &&
    !ctx.castleCarry && !ctx.castlePickup && bot.health >= 16 && bot.food >= 14 &&
    bot.time?.timeOfDay < 9000 && !bot.entity.isInWater && stepGen(ctx) === gen && fleetWorking(bot, ctx, st) &&
    liftSupplier(bot)
  const release = () => {
    if (trip.goal && bot.pathfinder.goal === trip.goal) require('./util').clearGoal(bot, ctx)
    trip.retry = now + 300000
  }
  if (!kit || dirtOnHand(bot) >= target || Math.abs(p.y - st.site.y) > 1 ||
      (trip && (trip.gen !== gen || now >= trip.until || !valid()))) {
    if (trip) release()
    return false
  }
  if (!trip) {
    if (!bot.entity.onGround || !bot.inventory.emptySlotCount?.()) return false
    const stocked = (c, radius, minimum) => c?.contents?.dirt >= minimum - dirtOnHand(bot) + 2 &&
      (c.y === st.site.y || (cleanup && c.y === st.site.y + 1)) && Math.hypot(c.x - p.x, c.z - p.z) <= radius &&
      (!tall || blueprint.apronOf(st, c)) &&
      nameAt(bot, c) === 'chest'
    // Peer reads only nominate a destination. Recheck the open inventory
    // below and respect a newer local read, including an empty chest.
    const local = ctx.chests || []
    // Food and storage probes populate this cache. Keep storage out of
    // the castle dependency graph and ignore expired snapshots.
    const peers = Array.isArray(ctx.peerChests) && Date.now() - ctx.peerChestsAt < memory.SAVE_MIN_MS
      ? ctx.peerChests : []
    const same = (p, c) => p?.x === c.x && p.y === c.y && p.z === c.z
    const findStock = (radius, minimum) => local.find(c => stocked(c, radius, minimum) && !peers.some(p => same(p, c) && p.at > (c.at || 0))) ||
      peers.find(c => stocked(c, radius, minimum) && !local.some(p => same(p, c) && p.at >= c.at))
    // Only extend the search on departure from the residence. A short
    // stack isn't worth a detour to the outlying shared store.
    const home = ctx.castleShelf
    const distance = c => Math.hypot(c.x - p.x, c.z - p.z)
    const nearby = cleanup
      ? [...local, ...peers].filter(c => stocked(c, 48, target) &&
        !local.some(o => o !== c && same(o, c) && o.at >= c.at) &&
        !peers.some(o => same(o, c) && o.at > (c.at || 0))).sort((a, b) => distance(a) - distance(b))[0]
      : findStock(tall ? 20 : 14, target)
    const chest = nearby || (!cleanup && !tall && home?.phase === 'complete' && home.site &&
      blueprint.inFootprint(home, p) && findStock(32, SHELTER_RESERVE + 35))
    if (!chest || bot.currentWindow || bot.pathfinder.goal) return false
    // On leaving home the shelter lease can outlast the goal switch by
    // one tick. Starting the tower route now would bypass the chest.
    if (ctx.body?.owner === 'shelter' && !ctx.stepPick.liftDeferred) {
      ctx.stepPick.liftDeferred = true
      return true
    }
    if (!valid()) return false
    trip = { chest, gen, minimum: nearby ? target : SHELTER_RESERVE + 35, until: now + (nearby && !cleanup ? 15000 : 30000) }
    liftSupply.set(st, trip)
  }
  const c = trip.chest
  if (nameAt(bot, c) !== 'chest') { release(); return false }
  if (Math.hypot(c.x + 0.5 - p.x, c.y + 0.5 - p.y, c.z + 0.5 - p.z) > 4) {
    if (!trip.goal) {
      trip.goal = new goals.GoalNear(c.x, c.y, c.z, 2)
      require('./util').issueGoal(bot, ctx, trip.goal, 'castle-lift-supply', false)
      console.log(`castle lift supply walk=${c.x},${c.y},${c.z}`)
    }
    return true
  }
  release()
  trip.busy = true
  require('./packroom').withChest(bot, ctx, async win => {
    const stacks = win.containerItems().filter(i => i.name === 'dirt')
    const stack = stacks[0]
    const before = dirtOnHand(bot)
    const available = stacks.reduce((sum, i) => sum + i.count, 0)
    const n = Math.min(available - 2, (cleanup ? target : 64) - before)
    if (!stack || n < trip.minimum - before || n <= 0 || !valid()) return
    await win.withdraw(stack.type, stack.metadata, n)
    console.log(`castle lift supply dirt=${dirtOnHand(bot) - before} wanted=${n}`)
  }, c, valid, valid).finally(() => { trip.busy = false })
  return true
}

const exteriorVisits = new WeakMap()
const gradeRetry = new WeakSet()

// One worker handles mandatory overhead prep while the others lay courses.
// Use the existing receipt-tracked lift, including its guarded descent.
function startPrepLift(bot, ctx, st, choice, now) {
  // Keep a single owner across partial peer visibility. The second worker is stranded below grade.
  const size = fleetCastle.roster().length
  const slot = size === 4 ? 3 : size > 1 ? 1 : 0
  if (fleetCastle.memberIndex(bot) !== slot || !bot.supportsGuardedDig || !bot.entity.onGround ||
      bot.health < 16 || bot.time?.timeOfDay >= 9000 || blueprint.isLighthouse(st.blueprintVersion) ||
      exteriorVisits.get(st)?.retry > now || dirtOnHand(bot) < SHELTER_RESERVE + 2 ||
      ctx.fleetCastleWalk || choice.job || choice.offer || choice.access?.error) return false
  const visit = { retry: now + 30000 }
  exteriorVisits.set(st, visit)
  const { at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const post = (p, name) => {
    const cell = at.get(`${p.x},${p.y},${p.z}`)
    return (!cell || !blueprint.matches(cell.kind, name)) && nameAt(bot, p) === name &&
      !playerAbove(bot, p.x, p.y, p.z) && !flat.threatenedByPlayer(othersOnly(bot), p.x, p.y, p.z)
  }
  const candidates = []
  for (const c of choice.cells) {
    if (c.optionalYard || c.recurrent || c.y < st.site.y + 6 || (c.prep !== 'log' && c.prep !== 'cut')) continue
    const name = nameAt(bot, c)
    if (!(isTreeBlock(name || '') || name === 'cobblestone' || NATURAL_SOLID.has(name)) || !post(c, name)) continue
    candidates.push({ ...c, sweepName: name })
  }
  if (!candidates.length) return false
  return postLift.startTower(bot, ctx, st, visit, candidates, {
    prep: true, post,
    current: () => st.phase === 'prep' && fleetWorking(bot, ctx, st) && exteriorVisits.get(st) === visit,
    dirt: () => dirtOnHand(bot) - SHELTER_RESERVE,
    flight: (kind, run) => flight(ctx, kind, candidates[0], token => run(() => activeFlight(bot, ctx, st, token))),
    progress: p => {
      ctx.progressMarks = (ctx.progressMarks || 0) + 1
      console.log(`castle prep lift cleared=${p.x},${p.y},${p.z}`)
    },
  })
}

function liftEquipped(bot, st, now, cleanup = false) {
  return st?.phase === 'complete' && st.fleetProject && !st.parked && (cleanup || blueprint.isLighthouse(st.blueprintVersion)) &&
    bot.supportsGuardedDig && bot.health >= 16 &&
    bot.time?.timeOfDay < 9000 && !(exteriorVisits.get(st)?.retry > now) &&
    // A helper carrying a lift kit need not wait for the two suppliers.
    // Keep the spiral exclusive and the shelter reserve in every pack.
    (fleetCastle.roster().includes(bot.username) || (liftSupplier(bot) && !fleetCastle.roster().length)) &&
    fleetCastle.memberIndex(bot) >= 0 && dirtOnHand(bot) >= SHELTER_RESERVE + (liftSupplier(bot) ? 2 : 8)
}

function exteriorReady(bot, ctx, st, now, cleanup = false) {
  if (!liftEquipped(bot, st, now, cleanup) || !siteLoaded(bot, st) || !nearSite(bot, st)) return false
  const p = bodyPos(bot)
  if (!p) return false
  if (Math.abs(p.y - st.site.y) > 1) {
    // A worker who dismantled a short lift can start the next one from the roof.
    if (!cleanup || p.y < st.site.y + 26) return false
    const floor = new Vec3(p.x, p.y, p.z).floored().offset(0, -1, 0)
    if (blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${floor.x},${floor.y},${floor.z}`)?.kind !== 'planks' ||
        !blueprint.matches('planks', nameAt(bot, floor))) return false
  }
  if (cleanup || liftSupplier(bot)) return true
  const limit = Math.min(postLift.MAX_TOWER_LIFT, dirtOnHand(bot) - SHELTER_RESERVE)
  return litterTargets(bot, ctx, st, now, true).filter(c => c.sweepName && !aboveTowerFloor(st, c) &&
    c.y >= st.site.y + 6 && c.y <= st.site.y + limit + 4 && liftEligible(st.blocked?.[bkey(st, c.idx)], now)).length >= 2
}

// A failed walking stance says nothing about reach from a guarded lift.
// Keep the walking retirement intact and respect the original cooldown.
function liftEligible(b, now) {
  return !(b?.until > now) && (!b?.retired || b.why === 'stance' || b.why === 'unreachable')
}

function startExterior(bot, ctx, st, now) {
  // A stocked helper can clear an attached stack without a failed walk first.
  const cleanup = gothicCleaner(bot, st, now)
  if (!exteriorReady(bot, ctx, st, now, cleanup) || !bot.entity.onGround || bot.entity.isInWater) return false
  const visit = { retry: now + 30000 }
  exteriorVisits.set(st, visit)
  const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  const nearby = () => Object.values(worker.players(bot)).map(player => player?.entity?.position).filter(Boolean)
  const away = (p, players) => !players.some(q => Math.hypot(q.x - p.x - 0.5, q.y - p.y - 0.5, q.z - p.z - 0.5) < LITTER_PLAYER_R)
  const players = nearby()
  const post = (p, name) => (SCAFFOLD_MATS.has(name) || (cleanup && name === 'grass_block')) && nameAt(bot, p) === name &&
    (!gothicGrounds(st) || !grounds.yard(st).contains(p.x, p.z) || grounds.exposed(bot, p)) &&
    !aboveTowerFloor(st, p) && !flat.threatenedByPlayer(othersOnly(bot), p.x, p.y, p.z) &&
    isLitter(bot, ctx, st, p.x, p.y, p.z, w, d)
  const candidates = []
  for (const c of litterTargets(bot, ctx, st, now, !cleanup)) {
    const b = st.blocked?.[bkey(st, c.idx)]
    if (c.y < st.site.y + 6 || c.y > st.site.y + postLift.MAX_TOWER_LIFT + 4 || !liftEligible(b, now)) continue
    if (cleanup && (c.y > st.site.y + postLift.GOTHIC_LIFT + 4 || (!c.facade && !['stance', 'unreachable'].includes(b?.why)) ||
        !blueprint.inFootprint(st, c) || accessRecord.protects(bot, st, c))) continue
    const sweepName = cleanup ? nameAt(bot, c) : c.sweepName
    if (away(c, players) && post(c, sweepName)) candidates.push(cleanup ? { ...c, sweepName } : c)
  }
  const slot = fleetCastle.memberIndex(bot)
  // The planner keeps insertion order for equally productive bases.
  if (slot === 3) candidates.reverse()
  return postLift.startTower(bot, ctx, st, visit, candidates, {
    current: () => fleetWorking(bot, ctx, st) && exteriorVisits.get(st) === visit,
    cleanup,
    released: () => fleetCastle.memberIndex(bot) !== slot,
    dirt: () => dirtOnHand(bot) - SHELTER_RESERVE,
    post: (p, name) => away(p, nearby()) && post(p, name),
    flight: (kind, run) => flight(ctx, kind, candidates[0], token => run(() => activeFlight(bot, ctx, st, token))),
    progress: p => {
      maintenanceProgress(ctx, st, Date.now(), p)
      console.log(`castle exterior cleared=${p.x},${p.y},${p.z}`)
    },
  })
}

function menuFact(bot, ctx, now = Date.now(), measure = readUntimed) {
  const st = ctx && ctx.castle
  if (exteriorVisits.get(st)?.lift && !st.parked) return 'clear'
  if (manualActive(st, now) && manualReport.get(st)?.lift) return 'clear'
  if (manualActive(st, now)) upkeepDone(bot, ctx, st, now)
  const word = menuWord(bot, ctx, now, measure)
  // A complete castle's loaded read is the upkeep verdict: 'clear' (sweep,
  // fill) keeps the trip owed until a read finds nothing workable.
  if (st && st.phase === 'complete' && word !== 'tidy' && !(now < (ctx.castleRepairYieldUntil || 0)) && measure('menu_site', () => siteLoaded(bot, st))) {
    const was = st.upkeepOwed
    const tower = st.fleetProject && blueprint.isLighthouse(st.blueprintVersion)
    // The lead cannot start a relief lift from the spiral. Yield once to
    // let ordinary work bring it down before handing back the tower.
    if (tower && was && word === 'done' && ctx.castleShelf && !gradeRetry.has(st) &&
        bot.supportsGuardedDig && bodyPos(bot)?.y > st.site.y + 1 && memory.towerRelief(bot) &&
        litterTargets(bot, ctx, st, now).some(c => c.y >= st.site.y + 6 && c.y <= st.site.y + postLift.MAX_TOWER_LIFT + 4 &&
          liftEligible(st.blocked?.[bkey(st, c.idx)], now))) {
      gradeRetry.add(st)
      ctx.castleRepairYieldUntil = now + 90000
      console.log('castle exterior pending: retry from grade after yield')
      return word
    }
    st.upkeepOwed = word === 'clear' || !!(tower && was && word !== 'done')
    if (tower && word === 'done' && ctx.castleShelf) ctx.castleHandBack = true
    if (was && !st.upkeepOwed && nearSite(bot, st)) tidyNote(bot, ctx, st, now) // the owed upkeep just ended: say done
  }
  if (manualActive(st, now)) reportMaintenance(bot, ctx, st, now, word)
  return word
}
// h0lo.47: a complete castle's repair that lays nothing for REPAIR_IDLE_MS
// of castle-step time yields ('done') for REPAIR_YIELD_MS, so the bot moves
// on to house/farm/light instead of churning unreachable cells.
const REPAIR_IDLE_MS = 5 * 60 * 1000
const REPAIR_YIELD_MS = 15 * 60 * 1000
function repairYield(ctx, st, now) {
  if (st.phase !== 'complete') { ctx.castleRepairIdle = null; return false }
  if (now < (ctx.castleRepairYieldUntil || 0)) return true
  // h0lo.88 (prod bot5: complete castle step stood 31 s then failed:no-target,
  // castle-rule re-picked it -> light/gocastle/castle ping-pong): an upkeep
  // pass that ends standing yields at once, like a pass that laid nothing.
  if (ctx.step === 'castle' && failReason(ctx.stepStatus) === 'no-target') {
    ctx.castleRepairIdle = null
    ctx.castleRepairYieldUntil = now + REPAIR_YIELD_MS
    try { console.log(`castle repair yield: castle step stood idle (no-target), next goal for ${REPAIR_YIELD_MS / 60000} min`) } catch (_) { /* log best-effort */ }
    return true
  }
  // Any placement (counter or session total, panes/sweeps' places too) resets the clock.
  const done = (st.progress ? st.progress.done : 0) + (ctx.placedTotal || 0)
  const r = ctx.castleRepairIdle
  if (!r || r.done !== done) { ctx.castleRepairIdle = { ms: 0, at: now, done }; return false }
  // Castle-step time only, ticks capped at 5 s (a fight or another step in between never counts).
  if (ctx.step === 'castle') r.ms += Math.max(0, Math.min(now - r.at, 5000))
  r.at = now
  if (r.ms < REPAIR_IDLE_MS) return false
  ctx.castleRepairIdle = null
  ctx.castleRepairYieldUntil = now + REPAIR_YIELD_MS
  try { console.log(`castle repair yield: no placement in ${Math.round(r.ms / 1000)}s of castle work, next goal for ${REPAIR_YIELD_MS / 60000} min`) } catch (_) { /* log best-effort */ }
  return true
}
function clearRepairYield(ctx) {
  ctx.castleRepairYieldUntil = 0
  ctx.castleRepairIdle = null
  // A new order can resume an interrupted walk. Time spent away from
  // upkeep must not retire that cell on the first tick back.
  ctx.castleUpkeepWatch = null
}
function menuWord(bot, ctx, now, measure) {
  const st = ctx && ctx.castle
  if (!st || !st.site || typeof st.site.x !== 'number') return 'none'
  if (st.fleetProject && !measure('menu_site', () => fleetCastle.isCurrent(bot, st))) return 'none'
  if (!ctx.castlePhaseSaid) { // once per process: the restored phase (complete castles skip checkBuilt silently)
    ctx.castlePhaseSaid = true
    console.log(`castle phase=${st.phase} at ${st.site.x},${st.site.y},${st.site.z} progress=${(() => { const p = st.progress || blueprint.completeProgress(st); return p ? `${p.done}/${p.total}` : '?' })()}`)
  }
  if (st.parked) { ctx.tidyLegMs = 0; return 'parked' }
  if (st.phase !== 'complete') woodAhead(bot, ctx, st, now) // before any blocked/prep return
  // Tidy bound (g0z.62 revmux 01/02): the watchdog never watches a
  // complete castle, so a failed trip leg — or TIDY_TRIP_MS of leg time
  // without arriving (a walk that moves but never closes in) — counts as
  // the visit: one try per CASTLE_TIDY_MS, never a day of re-walks to an
  // unreachable site. Leg time only (ticks capped at 5 s), so a night
  // between legs does not eat the trip. Read here (decide's first facts
  // read), so this very tick already says 'done'.
  // The owed-repair trip (latched in the loaded branch below) rides the same bound, and an off-site
  // fetch leg for it gets one try: a failure drops the latch (the next tidy
  // visit re-reads the castle), never a fetch retried every hold.
  const owed = st.phase === 'complete' && !!(ctx.castleWord && ctx.castleWord.repair)
  if (tidyDue(st, now) || owed) {
    const leg = ctx.step === 'gocastle' || ctx.step === 'castle'
    const failed = failReason(ctx.stepStatus) !== null
    if (leg) ctx.tidyLegMs = (ctx.tidyLegMs || 0) + Math.max(0, Math.min(now - (ctx.tidyTickAt || now), 5000))
    if ((leg && failed) || ctx.tidyLegMs > TIDY_TRIP_MS) {
      st.visitedAt = now
      if (st.fleetProject && st.upkeepOwed && blueprint.isLighthouse(st.blueprintVersion)) {
        // A failed return is not a clean inspection. Cool down the trip
        // without losing the outstanding sweep for the next hour.
        ctx.castleRepairYieldUntil = Math.max(ctx.castleRepairYieldUntil || 0, now + BACKOFF_BASE_MS)
      } else st.upkeepOwed = false
      ctx.tidyLegMs = 0
      if (owed) ctx.castleWord = null
    } else if (owed && failed && ctx.step === 'castlefetch' && !nearSite(bot, st)) {
      ctx.castleWord = null
      ctx.tidyFetchSpent = st.visitedAt || 0 // this window's one off-site try
    }
  } else ctx.tidyLegMs = 0 // a fresh trip clock for every due window (stop/forget/new castle)
  ctx.tidyTickAt = now
  // Spent try: away from a complete castle the far word holds even while its
  // chunks stay loaded (a house in view range), so the loaded branch cannot
  // re-latch the same repair and re-run the failed fetch; a visit (a new
  // visitedAt) opens the next window.
  if (st.phase === 'complete' && ctx.tidyFetchSpent === (st.visitedAt || 0) && !nearSite(bot, st)) return tidyDue(st, now) ? 'tidy' : 'done'
  if (repairYield(ctx, st, now)) return 'done'
  try {
    if (!owed && st.upkeepOwed && ctx.step !== 'castlefetch' && tidyDue(st, now) && liftEquipped(bot, st, now) && !nearSite(bot, st)) return 'tidy'
    const loaded = measure('menu_site', () => {
      if (!siteLoaded(bot, st)) return false
      noteVisit(bot, ctx, st, now)
      return true
    })
    if (!loaded) {
      if (st.phase === 'complete') {
        const last = ctx.castleWord
        if (last && last.repair) return stockWord(bot, last.kind, last.left, ctx) // owed repair (g0z.62): fetch it here, carry it back
        return tidyDue(st, now) ? 'tidy' : 'done'
      }
      const last = ctx.castleWord
      if (last?.prepWait && last.kind === 'frame') {
        if (usable(bot, 'frame', ctx) > 0) return 'clear'
        ctx.castleWord = { word: 'blocked' }
        return 'blocked'
      }
      if (last && last.kind) return stockWord(bot, last.kind, last.left, ctx)
      if (last && last.word) return last.word
      const { cells, key } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
      return stockWord(bot, cells[workOrder(cells, key)[0]].kind, BATCH, ctx)
    }
    // A peer may finish the entire shared castle during a long prep wait.
    // Require every live placement and moat cut, never a retired-gap waiver.
    if (st.phase === 'prep' && st.fleetProject && st.blueprintVersion === 200006 &&
        !ctx.castleFlight && !ctx.castleCarry && !ctx.fleetCastleWalk &&
        !(ctx.castleRecheckAt > now)) {
      ctx.castleRecheckAt = now + 60000
      const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
      if (cells.every(c => !gauged(c) || done(bot, c))) {
        ctx.castlePrep = null
        ctx.castleWord = null
        markComplete(bot, st, ctx)
        console.log('castle prep caught up with completed Gothic project')
      }
    }
    // A blocked word prevents the executor from running. Request missing
    // interior columns during the live read, sharing one budget across rescans.
    const missing = missingColumn(bot, st, now)
    const livePeek = project => peek(bot, project, now, ctx, measure, missing)
    let r = livePeek(st)
    if (ctx.fleetCastleWalk?.departure && !ctx.fleetCastleWalk.supply && continuingDeparture(bot, ctx, st, r, now)) return 'clear'
    if (r.bedEdge) {
      ctx.castleWord = { word: r.departure ? 'clear' : 'blocked', prepWait: true }
      if (!r.departure) st.status = 'prep blocked: bed edge departure unavailable'
      return ctx.castleWord.word
    }
    if (st.fleetProject && st.phase === 'prep' && r.waiting) {
      const local = r.independent
      reportPrepWait(bot, st, r.waiting, r.reason, local)
      if (!st.progress || now - (ctx.castleMenuProgressAt || 0) >= FULL_RESCAN_MS) {
        ctx.castleMenuProgressAt = now
        measure('progress_read', () => progress(bot, st, blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells, ctx))
      }
      if (r.job?.owner === bot.username && r.job.mode !== 'finished' && !wallAccess.cooling(ctx, r.job, now) &&
          !cleanupWaiting(bot, ctx, st, r.job) &&
          !(r.job.mode === 'use' && local.cell && !local.funded)) return 'clear'
      if (r.departure) {
        ctx.castleWord = r.bedDeparture || (!r.offer && !local.cell) ? { word: 'clear', prepWait: true }
          : { kind: r.offer ? 'stone' : local.cell.kind, left: r.offer?.left || local.left, prepWait: true }
        return 'clear'
      }
      if (r.offer) {
        ctx.castleWord = { kind: 'stone', left: r.offer.left, prepWait: true }
        return r.offer.funded ? 'clear' : 'stone-none'
      }
      if (local.cell) {
        ctx.castleWord = { kind: local.cell.kind, left: local.left, prepWait: true }
        if (local.packCraft) ctx.castleWord.packCraft = local.packCraft
        if (local.continuingCraft) ctx.castleWord.continuingCraft = true
        return local.funded ? 'clear' : `${local.cell.kind}-none`
      }
      ctx.castleWord = { word: 'blocked', prepBlocker: {
        prep: r.reason?.startsWith('protected') ? 'protected' : 'unavailable',
        placement: local.gate === 'no connected stance with a clear support face' ? 'no-connected-stance' : 'unavailable',
        // The ledger class: letters only, so a reason naming a cell drops its coordinates.
        gate: (local.gate || 'none').replace(/[^a-z]+/gi, '-').replace(/^-|-$/g, '') || 'none',
      } }
      if (!r.job && ctx.castlePrep?.unknown === 0) {
        ctx.castleWord.prepSupply = true
        ctx.castleWord.departure = ctx.castlePrep.departure
      }
      return 'blocked'
    }
    // Prep with nothing left to prep (g0z.15): the next castle tick starts
    // the body, so the word is the body's — never 'finish' at 0/240.
    if (st.phase === 'prep' && !r.cell && !r.waiting) r = livePeek({ ...st, phase: 'body' })
    // Task progress (vmzq.2): refresh st.progress while loaded so the stall
    // clock sees growth even when the castle step never runs (fight/shelter
    // ticks never reach the work block). Throttled to FULL_RESCAN_MS — no
    // 1722-cell scan per tick; off-site the last value stands. Prep reads
    // 0/total (the body has not started); prep itself is tracked separately.
    try {
      if (st.phase === 'prep') {
        if (!st.progress) {
          const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
          let total = 0
          for (const c of cells) if (gauged(c)) total++
          st.progress = { done: 0, total }
        }
      } else if (now - (ctx.castleMenuProgressAt || 0) >= FULL_RESCAN_MS) {
        ctx.castleMenuProgressAt = now
        measure('progress_read', () => {
          progress(bot, st, r.cells, ctx)
          // Whatever the word: a hole off its backoff reads as a workable r.cell.
          checkBuilt(bot, st, r.cells, ctx)
        })
      }
    } catch (_) { /* progress best-effort */ }
    // Retired builder misses need an actual menu route back to castle.
    // Only loaded, funded, due geometry holes qualify; protected holes
    // and the normal progressing builder retain their existing words.
    // qxql.27: advertise only a recovery the castle step would start, and
    // never over a running fetch leg (prod: logs drawn for fences funded a
    // retired frame hole, 'clear' cut the leg before its fence craft, and
    // the castle then failed no-fence: a refetch loop).
    // Nothing workable in sight yet cells are missing: re-queue the stale
    // retired ones and re-read, so the word names them (todo or demand).
    if (!r.cell && !r.waiting && st.progress && st.progress.done < st.progress.total && requeueRetired(bot, ctx, st, now) > 0) r = livePeek(st)
    const fetching = ctx.step === 'castlefetch' && ctx.stepStatus === 'running'
    if (!st.fleetProject && !fetching && cellRecovery.startable(bot, ctx, st, r.cells, now, RECOVERY_HOOKS)) {
      ctx.castleWord = { word: 'clear' }
      return 'clear'
    }
    // A blocked stripe must not hide an owed exterior pass. The executor
    // starts that lift before selecting a placement, even on a waiting plan.
    if (!fetching && st.upkeepOwed && exteriorReady(bot, ctx, st, now)) {
      ctx.castleWord = { word: 'clear' }
      return 'clear'
    }
    const priority = maintenanceChoice(bot, ctx, st, r.cell, now)
    // A large dry canal can exhaust the fill stock while every planned
    // wall is intact. Request one ordinary supply run per manual visit.
    const refilling = fetching && ctx.castleFetch?.kind === 'stone' && now < manualReport.get(st)?.liningUntil
    if (manualActive(st, now) && siteLoaded(bot, st) &&
        (!r.cell || r.cell.kind === 'torch') && !fenceDecor(priority) && (refilling || !priority || !inReach(bot, priority)) &&
        !fillItem(bot, ctx) && bot.time?.timeOfDay < 12000 && !fetchHeld(ctx, 'stone', now)) {
      const visit = manualReport.get(st)
      const gaps = fillTargets(bot, ctx, st, now).filter(c => c.lining).length
      if (gaps >= 8 && visit) {
        visit.liningUntil ??= now + 60000
        if (now < visit.liningUntil) {
          ctx.castleWord = { kind: 'stone', left: Math.max(gaps, BATCH), repair: true, lining: gaps }
          return stockWord(bot, 'stone', ctx.castleWord.left, ctx)
        }
      }
    }
    if (priority?.glazing) {
      ctx.castleWord = { kind: 'pane', left: priority.glazing, glazing: st, repair: true }
      return stockWord(bot, 'pane', priority.glazing, ctx)
    }
    if (priority?.roofLighting) {
      ctx.castleWord = { kind: 'torch', left: priority.roofLighting, lightingProject: st, repair: true }
      return stockWord(bot, 'torch', priority.roofLighting, ctx)
    }
    if (fenceDecor(priority) && priority.idx >= blueprint.DECOR_BASE) {
      const kind = priority.kind
      const left = decorOpen(bot, st, now).filter(c => c.kind === kind).length
      ctx.castleWord = { kind, left, repair: true }
      const sw = stockWord(bot, kind, left, ctx)
      return sw.endsWith('-some') && !fetching ? 'clear' : sw
    }
    if (priority && priority !== r.cell) {
      ctx.castleWord = priority.scaffoldSweep ? { word: 'clear', scaffoldSweep: true, ...((priority.entranceFloor || priority.yard) && { groundWork: true }), ...(priority.entranceFloor && { entranceFloor: true }) } : { word: 'clear' }
      return 'clear'
    }
    // Dark cells (lighting): held torches word torch-batch so the castle
    // step runs and lays them first; none held asks castlefetch for torches
    // (coal, else charcoal from logs) unless the torch kind is dry or parked.
    // Only while the site is dangerous (fresh damage or a hostile in the
    // site box, a mob-death zone near): otherwise the build/tidy words run
    // and castle() still lays dark cells whenever a torch is on hand.
    const hot = (typeof ctx.castleDangerAt === 'number' && now - ctx.castleDangerAt < DANGER_MS) ||
      ((ctx.castleDark && ctx.castleDark.list) || []).some((c) => c.hot)
    // The executor reads the word again after the arbiter marks castlefetch
    // running. Keep this project's lighting request eligible through that
    // handoff and its torch leg without diverting an active material trip.
    const lightingFetch = ctx.castleWord?.lightingProject === st && (!ctx.castleFetch || ctx.castleFetch.kind === 'torch')
    // Not in prep (h0lo.30, prod: torch-none/torch-batch held prep bots in
    // castlefetch/gocastle loops): castle() runs prep before any dark cell.
    if (!priority && (!fetching || lightingFetch) && hot && st.phase !== 'prep') {
      const dark = darkTargets(bot, ctx, st, now).filter((c) => nextDark(st, [c], now))
      const torchOut = dryKinds(ctx).has('torch') || (() => { try { return park.isParked(ctx, 'torch') } catch (_) { return false } })()
      // Lighting never blocks the build (prod 2026-11-16 bot3: castle +606
      // -> +221/h on torch-none x13): an ask that brings no torch within
      // DARK_ASK_MS rests DARK_REST_MS while the build words run.
      const held = usable(bot, 'torch', ctx) > 0
      // Keep laying carried blocks while a lighting withdrawal waits for
      // inventory space (idkcraft-9vz5). Held torches still take priority.
      const storage = require('./packroom')
      const wait = storage.acquireCapacity(ctx, 'torch')
      const full = wait?.chest && !storage.acquireCanResume(bot, ctx, wait)
      if (dark.length && (held || (!torchOut && !full && darkAskOpen(ctx, held, now)))) {
        ctx.castleWord = { kind: 'torch', left: dark.length, lightingProject: st }
        return stockWord(bot, 'torch', dark.length, ctx)
      }
    }
    let word = null
    if (!r.cell) {
      // Floor upkeep before waiting/decor (owner 2026-11-16: a waiting hole
      // read 'blocked' forever and the fill never ran): a workable fill
      // words 'clear'; no filler on hand asks castlefetch for stone.
      if (st.phase !== 'prep') {
        const fills = fillTargets(bot, ctx, st, now).filter((c) => nextFill(st, [c], now))
        if ((fills.length && fillItem(bot, ctx)) || (r.waiting && nextLitter(st, litterTargets(bot, ctx, st, now), now, bot))) { // the sweep runs while plan cells back off
          ctx.castleWord = { word: 'clear' }
          return 'clear'
        }
        if (fills.length && siteSource(bot, ctx, st, 'fill', now)) {
          ctx.castleWord = { word: 'clear' }
          return 'clear'
        }
        if (fills.length) {
          ctx.castleWord = { kind: 'stone', left: fills.length }
          return stockWord(bot, 'stone', fills.length, ctx)
        }
      }
      // Blocked (g0z.23): the waiting kind and its remainder stay on the
      // word, so a far site reads stock (walk back) and castlefetch
      // quarries the waiting kind while the build stands. On site the word
      // stays 'blocked'. Announced here (core-1): decide() drops the
      // castle step on the flip, so castle()'s waiting branch never runs
      // in prod.
      // A complete castle with decor still to get or lay words the decor
      // below (glazing a big castle starved on its ever-waiting holes).
      // shortcut: once every open decor kind is dry/parked 'blocked' wins
      // until a leg finds stock again; add a dry-cycle timer if that starves.
      if (r.waiting && !(st.phase === 'complete' && decorDue(bot, ctx, st, now))) {
        // core-3: only a material kind latches — a blocked keep-clear
        // ('air') or moat ('dig') cell keeps { word: 'blocked' }, so a far
        // site reads 'blocked', never a meaningless 'air-none'.
        const kind = ITEM[r.waiting.kind] && !placementDeferred(bot, r.waiting) && !leadStripeRepair(bot, st, r.waiting) ? r.waiting.kind : null
        if (kind) {
          let left = 0
          // Infill run (g0z.15), like the material branch: planks up to the
          // next Fachwerk beam only, not the whole remainder.
          if (kind === 'planks') {
            // Same cells+key peek just used (absPlan key shape): a cache hit.
            const order = workOrder(r.cells, `${st.site.x},${st.site.y},${st.site.z},${st.rot | 0},v${ver(st)}`)
            for (let i = order.indexOf(r.waiting.idx); i >= 0 && i < order.length; i++) {
              const o = r.cells[order[i]]
              if (done(bot, o)) continue
              if (o.kind === 'frame') break
              if (o.kind === kind) left++
            }
          } else {
            for (const o of r.cells) {
              if (o.kind === kind && !done(bot, o)) left++
            }
          }
          ctx.castleWord = { word: 'blocked', kind, left }
        } else {
          ctx.castleWord = { word: 'blocked' }
        }
        sayHoles(bot, ctx, st, holesOf(bot, st, r.cells), now)
        return 'blocked'
      }
      if (st.phase === 'complete') {
        // Retired damage (idkcraft-fuja): retired-but-open plan cells never
        // reach peek, so without this the menu stays silent about missing
        // walls no matter which word wins below. Report them like holes
        // (status + one chat per new cell) — the transient ones reopen on
        // the next tidy return.
        sayHoles(bot, ctx, st, holesOf(bot, st, r.cells), now)
        // Decor (g0z.31): on site, open decor cells ask for their kind; the
        // castle stays 'complete' (off site it reads 'done', above). A held
        // kind words first (g0z.32), else the first open kind no leg found
        // dry (g0z.49: the whole dry set is skipped, so an empty pane
        // stock never locks the chest banners — or the attic shelves —
        // out, and dry legs never ping-pong past the fence row).
        // Held decor wins when its word can start or continue castle work.
        // A partial batch cannot start a castle leg, so first offer the
        // sweep that the executor would perform before decorating anyway.
        const open = decorOpen(bot, st, now)
        const heldCell = open.find((c) => usable(bot, c.kind, ctx) > 0)
        let heldWord = null
        if (heldCell) {
          const kind = heldCell.kind
          const left = open.filter((c) => c.kind === kind).length
          heldWord = { kind, left, word: stockWord(bot, kind, left, ctx) }
          if (!heldWord.word.endsWith('-some')) {
            ctx.castleWord = { kind, left }
            return heldWord.word
          }
        }
        // The sweep words before a partial held batch whatever step runs:
        // gating it on ctx.step flipped clear <-> <kind>-some on every step
        // change (prod 2026-11-11 V2d: castle <-> gather once a second).
        if (exteriorReady(bot, ctx, st, now) || nextLitter(st, litterTargets(bot, ctx, st, now), now, bot) ||
          (nextFill(st, fillTargets(bot, ctx, st, now), now) && fillItem(bot, ctx))) {
          ctx.castleWord = { word: 'clear' }
          return 'clear'
        }
        if (heldWord) {
          ctx.castleWord = { kind: heldWord.kind, left: heldWord.left }
          return heldWord.word
        }
        if (open.length > 0) {
          const dry = dryKinds(ctx)
          const kinds = [...new Set(open.map((c) => c.kind))]
          // dlpo: parked kinds are skipped like dry ones — a parked
          // kinds[0] would otherwise pin the word with null demand (the
          // hold parks it past the retry window) while noteDry never
          // fires without a leg, so the word never advances and every
          // obtainable kind starves for the date. Park state lives in the
          // castle-park leaf, so no require cycle back to castlefetch.
          const parked = (k) => { try { return !!(ctx && park.isParked(ctx, k)) } catch (_) { return false } }
          let kind = kinds.find((k) => !dry.has(k) && !parked(k))
          if (!kind) {
            const firstUnparked = kinds.find((k) => !parked(k))
            if (firstUnparked) {
              // All dry or parked, some kind unparked: restart the dry
              // cycle on the first unparked kind, so a parked kinds[0]
              // never pins the word.
              kind = firstUnparked
              if (ctx) ctx.castleFetchDry = null
            } else {
              // Every open kind parked: word the first parked one (demand
              // stays null, the rest line still names the park).
              kind = kinds[0]
            }
          }
          const left = open.filter((c) => c.kind === kind).length
          ctx.castleWord = { kind, left }
          return stockWord(bot, kind, left, ctx)
        }
      }
      // Retired-but-open material cells are still owed (prod 2026-11-16 bot3:
      // torch cells retired unreachable, 'no castle material owed'): latch
      // their kind like a waiting cell so castlefetch/acquire keep demand.
      if (st.phase !== 'complete') {
        const bl = st.blocked || {}
        const owe = r.cells.find((o) => ITEM[o.kind] && !done(bot, o) && !RETIRED_PERMANENT_RE.test(String((bl[bkey(st, o.idx)] || {}).why || '')))
        if (owe) {
          const left = r.cells.filter((o) => o.kind === owe.kind && !done(bot, o)).length
          ctx.castleWord = { word: 'blocked', kind: owe.kind, left }
          return 'blocked'
        }
      }
      word = st.phase === 'complete' ? 'done' : 'finish'
    }
    // A prep fill takes any filler on hand, no batch (g0z.16): works now.
    else if (clearing(r.cell) || (r.cell.prep === 'fill' && fillItem(bot))) word = 'clear'
    if (word) {
      ctx.castleWord = { word }
      return word
    }
    const kind = r.cell.kind
    let left = r.cell.sill ? 1 : 0 // the off-plan sill is in no work order (lqgo revmux 01)
    if (kind === 'planks') {
      // Infill run (g0z.15): planks up to the next Fachwerk beam only, so
      // the planks fetch never crafts the held frame logs away.
      const { cells, key } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
      const order = workOrder(cells, key)
      for (let i = order.indexOf(r.cell.idx); i >= 0 && i < order.length; i++) {
        const o = cells[order[i]]
        if (done(bot, o)) continue
        if (o.kind === 'frame') break
        if (o.kind === kind) left++
      }
    } else {
      for (const o of r.cells) {
        if (o.kind === kind && !done(bot, o)) left++
      }
    }
    // A complete castle's open plan cell is a repair (g0z.62): latched, so
    // off site the owed kind stays the word — castlefetch funds it at home
    // (the home furnace, a tidy visit's torches) and the castle step walks
    // it back. Decor and sweep words never latch.
    ctx.castleWord = st.phase === 'complete' ? { kind, left, repair: true } : { kind, left }
    const sw = stockWord(bot, kind, left, ctx)
    if (priority && sw.endsWith('-some')) return 'clear'
    if (sw.endsWith('-none') && siteSource(bot, ctx, st, kind, now)) { ctx.castleWord = { word: 'clear' }; return 'clear' }
    return sw
  } catch (_) {
    return 'none'
  }
}

// Owner-facing progress (chat 'castle'): laid/total per material kind
// (moat = dug/total of the 'dig' cells),
// read live from the world (blocked never counts as done).
function progressByKind(bot, st) {
  const out = {}
  for (const c of blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells) {
    if (!gauged(c)) continue
    const k = c.kind === 'dig' ? 'moat' : c.kind
    const e = out[k] || (out[k] = { done: 0, total: 0 })
    e.total++
    if (done(bot, c)) e.done++
  }
  return out
}

// Own-dug integrity (any phase): a laid plan cell that went missing — recover,
// the dig-approach window, Baritone's own break, anything — gets a fresh
// strike ladder now and every INTEGRITY_MS while missing, so a strike-out
// mid-cascade never leaves a hole in a tower until the castle is complete.
const INTEGRITY_MS = 10 * 60 * 1000
function ownDugRequeue(ctx, st, lost, esc, cells) {
  const ig = ctx.castleIntegrity || (ctx.castleIntegrity = { open: new Set(), dug: 0, restored: 0, at: Date.now() })
  const by = (c) => esc.has(`${c.x},${c.y},${c.z}`) ? 'recover' : ctx.ownBreakUntil > Date.now() ? 'ownbreak' : 'other'
  for (const c of lost) {
    ig.dug++
    ig.open.add(c.idx)
    if (st.blocked) delete st.blocked[bkey(st, c.idx)]
    console.log(`castle own-dug cell=${c.x},${c.y},${c.z} by=${by(c)} requeued`)
  }
  const now = Date.now()
  if (now - ig.at < INTEGRITY_MS) return
  ig.at = now
  for (const i of ig.open) {
    const c = cells[i]
    if (!c) { ig.open.delete(i); continue }
    if (ctx.castleDug.was.has(i)) { ig.restored++; ig.open.delete(i); continue } // laid again
    const e = st.blocked && st.blocked[bkey(st, i)]
    if (e && e.retired) delete st.blocked[bkey(st, i)] // struck out while dug: one more ladder
  }
  console.log(`castle integrity built=${st.progress ? st.progress.done : 0} dug=${ig.dug} restored=${ig.restored}`)
}

function progress(bot, st, cells, ctx) {
  let n = 0
  let total = 0
  // A dig cell counts once dug, refilled or not (revmux 01 minor): a
  // bridge-refill -> re-dig loop must not read as growth to the clock.
  // ponytail: per-session high-water, a restart re-reads the world.
  const sig = `${st.site.x},${st.site.y},${st.site.z}:${st.rot | 0}:${ver(st)}`
  if (!ctx.castleDug || ctx.castleDug.sig !== sig) ctx.castleDug = { sig, idx: new Set(), high: 0, was: new Set() }
  const lost = []
  const now = new Set()
  for (const c of cells) {
    if (!gauged(c)) continue
    total++
    if (c.kind === 'dig' && !st.fleetProject) {
      if (done(bot, c)) ctx.castleDug.idx.add(c.idx)
      if (ctx.castleDug.idx.has(c.idx)) n++
    } else if (done(bot, c)) {
      n++
      now.add(c.idx)
      if (typeof bot.buildCells === 'function' && !clearing(c)) {
        if (ctx.castleDug.was.has(c.idx)) {
          if (retry.tracked(bot, c)) retry.observe(bot, c, nameAt(bot, c))
        } else if (ctx.castleDug.lastScan != null) retry.landed(bot, c, nameAt(bot, c))
      }
    } else if (ctx.castleDug.was.has(c.idx)) lost.push(c)
  }
  st.progress = { done: n, total }
  castleMilestone(bot, ctx, n, total)
  // uh28: a drop below the high-water mark names the cells that were laid
  // last scan and are not now, once per drop.
  // idkcraft-akze: after an away gap (no scan for a while — the bot was off
  // site and unloaded) the high-water re-baselines instead of logging. The
  // repair seed knocks 22 original cells while the bot is at the start
  // house; the world took unlaid work, not damage under our watch. A drop
  // between consecutive loaded scans (the bot present, ~FULL_RESCAN_MS
  // apart) still names the lost cells.
  const cd = ctx.castleDug
  cd.was = now
  let gapAway = false
  try {
    const nowMs = Date.now()
    if (typeof cd.lastScan === 'number' && nowMs - cd.lastScan > CASTLE_AWAY_MS) {
      cd.high = n // re-baseline: no regress line for the away knock
      gapAway = true
    }
    cd.lastScan = nowMs
  } catch (_) { /* clock best-effort: the gap check stands down */ }
  // Cells our own enclosed escape opened are re-lays, not damage: no danger flag.
  const esc = new Set((ctx.enclosedEscapes || []).map((c) => `${c.x},${c.y},${c.z}`))
  // In the stuck window the pathfinder may break laid cells too (guardCastle): re-lay, not damage.
  const mine = ctx.ownBreakUntil > Date.now() ? lost : lost.filter((c) => esc.has(`${c.x},${c.y},${c.z}`))
  if (!gapAway && typeof bot.buildCells === 'function') {
    for (const c of lost) {
      if (retry.tracked(bot, c)) retry.observe(bot, c, nameAt(bot, c))
    }
  }
  ownDugRequeue(ctx, st, gapAway ? [] : lost, esc, cells)
  if (mine.length) {
    const k = new Set(mine.map((c) => `${c.x},${c.y},${c.z}`))
    ctx.enclosedEscapes = (ctx.enclosedEscapes || []).filter((c) => !k.has(`${c.x},${c.y},${c.z}`))
    console.log(`castle relay escape=${mine.length}`)
  }
  if (!gapAway && lost.length) {
    if (lost.length > mine.length) {
      console.log(`castle damage lost=${lost.length - mine.length}`)
      ctx.castleDangerAt = Date.now()
    }
    ctx.castleCursor = 0 // re-lay: the lost cells may sit below the cursor
    ctx.castleScanAt = 0
  }
  try {
    const { HOSTILE_NAMES } = require('../perception')
    for (const e of Object.values(bot.entities || {})) {
      if (e && e.position && HOSTILE_NAMES.has(e.name || '') &&
        Math.abs(e.position.x - st.site.x) <= DANGER_R && Math.abs(e.position.z - st.site.z) <= DANGER_R) { ctx.castleDangerAt = Date.now(); break }
    }
  } catch (_) { /* entity scan best-effort */ }
  if (n >= cd.high) cd.high = n
  else if (!gapAway && lost.length) console.log(`castle regress ${n} missing=${lost.slice(0, 10).map((c) => `${c.kind}@${c.x},${c.y},${c.z}`).join(' ')}`)
  if (ctx.castleProgressLog !== n) {
    ctx.castleProgressLog = n
    // prod-score reads the castle prefix; a lighthouse logs its own only (h0lo.74).
    console.log(blueprint.isLighthouse(st.blueprintVersion) ? `lighthouse ${n}/${total}` : `castle ${n}/${total}`)
  }
}

// Per-cell budget (build ipn.10 lesson): ticks on one cell without
// displacement past CELL_PROGRESS, or the hard cap, block it.
function overBudget(bot, ctx, idx) {
  const bp = bodyPos(bot)
  const cc = ctx.castleCell
  if (!cc || cc.idx !== idx) {
    ctx.castleCell = { idx, ticks: 0, stall: 0, anchor: bp ? { x: bp.x, y: bp.y, z: bp.z } : null }
    return null
  }
  cc.ticks++
  const a = cc.anchor
  if (bp && a && Math.hypot(bp.x - a.x, bp.y - a.y, bp.z - a.z) > build.CELL_PROGRESS) {
    cc.stall = 0
    cc.anchor = { x: bp.x, y: bp.y, z: bp.z }
  } else cc.stall++
  if (cc.ticks >= build.CELL_HARD_CAP) return 'cell-hard-cap'
  if (cc.stall >= build.CELL_TICK_BUDGET) return 'cell-budget'
  return null
}

// Standable stances off the cell's column (vmzq.53): feet + head air on a
// solid, dry floor, within 2 columns and 1 level of the body, nearest
// first. On a dug moat row the blind 4-way rotation only offered holes
// and walls, so the body never left the cell it stood on.
function sidestepStances(bot, c, bp) {
  const fx = Math.floor(bp.x), fy = Math.floor(bp.y), fz = Math.floor(bp.z)
  const out = []
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      const x = fx + dx, z = fz + dz
      if ((dx === 0 && dz === 0) || (x === c.x && z === c.z)) continue
      for (const dy of [0, -1, 1]) {
        const y = fy + dy
        if (!AIR.has(nameAt(bot, { x, y, z })) || !AIR.has(nameAt(bot, { x, y: y + 1, z }))) continue
        let below = null
        try { below = bot.blockAt(new Vec3(x, y - 1, z)) } catch (_) { below = null }
        if (!below || below.boundingBox !== 'block' || flat.isLiquidName(below.name)) continue
        out.push({ x, y, z, d: dx * dx + dz * dz + Math.abs(dy) * 0.5 })
      }
    }
  }
  return out.sort((a, b) => a.d - b.d)
}

// GoalNear can land on the last block of a wide moat. When no nearby
// footing remains, approach from a level bank still within dig reach.
function moatBank(bot, c) {
  if (c.kind !== 'dig' || c.dy !== -1) return null
  const y = c.y + 1
  if (sidestepStances(bot, c, { x: c.x, y, z: c.z }).length) return null
  for (const [dx, dz] of SIDESTEPS) {
    const x = c.x + 3 * dx, z = c.z + 3 * dz
    const floor = blockAtXYZ(bot, x, c.y, z)
    if (floor?.boundingBox === 'block' && !flat.isLiquidName(floor.name) &&
        AIR.has(nameAt(bot, { x, y, z })) && AIR.has(nameAt(bot, { x, y: y + 1, z }))) {
      return new goals.GoalBlock(x, y, z)
    }
  }
  return null
}

// Self-occupancy (flat SELF_OCC_LIMIT): standing in our own target steps
// aside; a body that cannot get out blocks the cell instead of orbiting,
// as 'self-stance' (vmzq.53: it logged as a player 'occupied').
// A Baritone bridge to the next cut or its drops can refill the moat.
// Apply before setGoal sends settings, then keep the guard on refresh.
function setCastleWalk(bot, ctx, moat) {
  if (moat && ctx.castle?.fleetProject && process.env.BOT_BODY === 'baritone') {
    ctx.castleGoal.moatWalk = true
    body.claimBody(bot, ctx, ctx.body?.owner || 'work', { moatWalk: true })
  }
  bot.pathfinder.setGoal(ctx.castleGoal)
}

function sidestep(bot, ctx, st, c, now, why = 'self-stance') {
  const so = ctx.castleSelfOcc && ctx.castleSelfOcc.idx === c.idx ? ctx.castleSelfOcc : { idx: c.idx, n: 0 }
  so.n++
  ctx.castleSelfOcc = so
  const bp = bodyPos(bot)
  if (so.n > flat.SELF_OCC_LIMIT) {
    if (bp) console.log(`castle ${why} at ${c.x} ${c.y} ${c.z}: body ${bp.x.toFixed(1)} ${bp.y.toFixed(1)} ${bp.z.toFixed(1)}`)
    blockCell(ctx, st, c, why, now)
    return
  }
  // GoalBlock, not GoalNear(.., 1): a range-1 goal one step away is already
  // satisfied where we stand, so the pathfinder never moves (rig).
  try {
    if (bp) {
      // Retries rotate through the stances; none readable keeps the blind step.
      const stands = sidestepStances(bot, c, bp)
      // Isolated prep posts have no level exit. Aim at the adjacent dry
      // grade, within a damage-free drop, only through a fully loaded shaft.
      if (!stands.length && st.fleetProject && st.blueprintVersion === 200006 && c.prep === 'cut' &&
          Math.floor(bp.x) === c.x && Math.floor(bp.z) === c.z && bp.y === c.y + 1 &&
          bp.y - st.site.y >= 2 && bp.y - st.site.y <= 3) {
        for (const [dx, dz] of SIDESTEPS) {
          const x = c.x + dx, z = c.z + dz, y = st.site.y
          const floor = blockAtXYZ(bot, x, y - 1, z)
          if (!['grass_block', 'dirt', 'stone', 'cobblestone'].includes(floor?.name)) continue
          let top = y
          while (top <= bp.y + 1 && blockAtXYZ(bot, x, top, z)?.name === 'air') top++
          if (top > bp.y + 1) stands.push({ x, y, z })
        }
      }
      // A higher leaf can satisfy GoalBlock but immediately force reapproach.
      // Keep the same half-block margin as inReach for off-centre arrivals.
      const close = why === 'below-feet' ? stands.filter(t =>
        Math.hypot(t.x - c.x, t.y + 1.1 - c.y, t.z - c.z) <= flat.REACH_DIG - 0.5) : []
      const ok = close.length ? close : stands
      const s = SIDESTEPS[so.n % SIDESTEPS.length]
      const t = ok.length ? ok[(so.n - 1) % ok.length] : { x: Math.floor(bp.x) + s[0], y: Math.floor(bp.y), z: Math.floor(bp.z) + s[1] }
      ctx.castleGoal = new goals.GoalBlock(t.x, t.y, t.z)
      setCastleWalk(bot, ctx, c.kind === 'dig')
    }
  } catch (_) { /* retry next tick */ }
}

// Out of reach after the approach ended: re-approach; only a stand that
// stops getting closer counts, on its own streak that proven reach resets
// (build buildFarFails: long walks cross idle ticks between A* segments,
// and preemptions with returns in between must never add up).
function far(bot, ctx, st, c, reach, now, hit = c) {
  const bp = bodyPos(bot)
  if (!bp) return false
  const dist = Math.hypot(bp.x - (hit.x + 0.5), (bp.y + 1.6) - (hit.y + 0.5), bp.z - (hit.z + 0.5))
  if (dist <= reach) {
    if (reachArmedFor(ctx, c)) {
      access.done(ctx, c, 'ok', now) // the access build put the cell in reach
      if (ctx.castleFar && ctx.castleFar.idx === c.idx) ctx.castleFar.build = false // losing reach again may rebuild access
    }
    if (ctx.castleFar && ctx.castleFar.idx === c.idx) {
      dropPillar(bot, ctx, ctx.castleFar)
      ctx.castleFar.n = 0
      ctx.castleFar.minDist = Infinity
    }
    return false
  }
  // A nearby hostile can veto the surface walk. Don't keep issuing repair
  // goals from below the floor while waiting for a safe opportunity.
  if (ctx.castleGoalIdx === c.idx && coveredRepair(bot, ctx, st)) {
    bot.pathfinder.setGoal(null)
    releaseRepairGoal(ctx, now + BACKOFF_BASE_MS)
    stepFailed(ctx, 'castle-surface-route')
    return true
  }
  if (ctx.castleFar && ctx.castleFar.idx !== c.idx) dropPillar(bot, ctx, ctx.castleFar) // cell replaced mid-climb
  const f = ctx.castleFar && ctx.castleFar.idx === c.idx
    ? ctx.castleFar
    : { idx: c.idx, dist, minDist: dist, n: 0 }
  if (f.step) {
    const r = stepMove(bot, ctx, c, f.step)
    if (r === 'running') { ctx.castleGoalIdx = c.idx; return true } // keep approach() off our leg goal
    try { console.log(`castle step-approach ${c.x} ${c.y} ${c.z} ${c.kind}: stop=${r} legs=${f.step.legs}`) } catch (_) { /* log best-effort */ }
    strikeNote(c, `step:${r}`, dist)
    blockCell(ctx, st, c, 'unreachable', now)
    return true
  }
  // Monotonic progress check (qxql.17): pacing/oscillating along a ledge or
  // obstacle fluctuates dist without reaching the cell — resetting n on each
  // oscillation trapped the bot in an endless loop. Only beating the minimum
  // distance achieved so far by CELL_PROGRESS resets strikes.
  const baseline = typeof f.minDist === 'number' ? f.minDist : f.dist
  if (dist < baseline - build.CELL_PROGRESS) {
    f.n = 0
    f.minDist = dist
  } else {
    f.n++
    if (dist < baseline) f.minDist = dist
  }
  f.dist = dist
  ctx.castleFar = f
  // The pathfinder's own noPath verdict on this upkeep cell's goal is the
  // strike (prod bot3: why=nopath 552/1496 ticks, STRIKES re-plans per
  // stage): fast-yield now, or advance the last cell's ladder one stage.
  // A young access window (reach.js) holds: no noPath/strike escalation, the goal re-issues.
  let hold = !!f.build && !f.holdSpent && (access.holding(ctx, c, now) || (!!f.pillar && access.live(ctx, now)))
  if (!hold) dropPillar(bot, ctx, f) // window expired mid-climb
  // h0lo.42 (prod: Baritone answered noPath to the wall-top cell for the whole
  // 45 s hold, 3/37 ok): HOLD_NOPATH noPath verdicts with no height gained ->
  // pillar up ourselves with carried scaffold; none / pillar fails -> end the hold.
  if (hold) {
    const y = Math.floor(bp.y)
    if (f.holdY == null || y > f.holdY) { f.holdY = y; f.holdNoPath = 0 }
    if (ctx.lastPathStatus === 'noPath') f.holdNoPath = (f.holdNoPath | 0) + 1
    // Two stalled Baritone routes can consume almost the entire access hold.
    // At that pace a third verdict arrives too late to climb to the stripe.
    const slowStripe = st.fleetProject && stripeKind(c.kind) && ctx.reachBuild.how === 'baritone' &&
      ctx.castleGoalIdx === c.idx && ctx.lastPathStatus === 'noPath' && f.holdNoPath >= 2 &&
      now - ctx.reachBuild.since >= 2 * access.REACH_HOLD_MS / 3 && bp.y + 1.6 < c.y &&
      Math.hypot(bp.x - c.x - 0.5, bp.z - c.z - 0.5) < reach &&
      columnClear(bot, Math.floor(bp.x), y, Math.floor(bp.z), c.y)
    if (f.pillar && bp.y + 1.6 >= c.y) { // at height: a fresh hold for Baritone from here
      dropPillar(bot, ctx, f)
      f.holdNoPath = 0
      ctx.reachBuild.since = now
    }
    else if (f.pillar || f.col || f.holdNoPath >= HOLD_NOPATH || slowStripe) {
      if (!f.pillar && !f.pillarFail && bp.y + 1.6 < c.y && toOpenColumn(bot, ctx, f, c, bp)) return true
      if (!f.pillar && !f.pillarFail && bp.y + 1.6 < c.y) {
        f.pillar = { st: null }
        // Before the first jump: a path reset clears every control state.
        try { if (bot.pathfinder.goal) bot.pathfinder.setGoal(null) } catch (_) { /* no goal to clear */ }
      }
      if (f.pillar) {
        ctx.recovery = f.pillar
        const r = require('./recover').pillarUpRun(bot, ctx) // late: recover pulls in much of the tree
        if (r === 'done') f.pillar = { st: null }
        else if (r === 'failed:head-blocked' && (f.badCols || []).length < COL_SWITCHES) {
          // h0lo.81: a roof over this column (own upper courses): mark it, the next tick walks to an open one
          dropPillar(bot, ctx, f)
          ;(f.badCols || (f.badCols = [])).push(`${Math.floor(bp.x)},${Math.floor(bp.z)}`)
          return true
        }
        else if (r !== 'running') { dropPillar(bot, ctx, f); f.pillarFail = r }
        if (f.pillar) {
          ctx.recovery = f.pillar
          ctx.castleGoalIdx = c.idx // keep approach() off while we climb
          try { console.log(`approach target=${c.x},${c.y},${c.z} stand=${bp.x.toFixed(1)},${bp.y.toFixed(1)},${bp.z.toFixed(1)} path=noPath inReach=false dist=${dist.toFixed(1)} -> action=access-pillar r=${r}`) } catch (_) { /* log best-effort */ }
          return true
        }
      }
      try { console.log(`castle access hold end ${c.x} ${c.y} ${c.z}: noPath x${f.holdNoPath} pillar=${f.pillarFail || 'n/a'}`) } catch (_) { /* log best-effort */ }
      hold = false
      f.holdSpent = true // the ladder's own progress-based retries from here
      f.n = Math.max(f.n, STRIKES)
    }
  }
  // h0lo.34: a fleet cell yields to another stance anyway (below); two
  // reapproach ticks after noPath only stood ~4 s per dead cell (prod diag5).
  if (!hold && (upkeepKind(st, c) || st.fleetProject) && ctx.castleGoalIdx === c.idx && ctx.lastPathStatus === 'noPath') f.n = Math.max(f.n, STRIKES)
  ctx.castleGoalIdx = -1
  // h0lo.36 (prod 2026-12-10: every bot yielded every upper-level cell from the
  // ground until the owner teleported them up): a fleet cell yields once; one
  // already yielded unreachable builds its own access (pillar/scaffold) first.
  // Maintenance retires unreachable approaches instead of creating
  // another scaffold or tunnelling through the structure being repaired.
  // Solo litter keeps its bounded last try, without opening laid cells.
  const yieldOnly = st.phase === 'complete' && (st.fleetProject || upkeepKind(st, c) !== 'litter')
  const fleetYield = yieldOnly || st.fleetProject && (f.build || c.prep || ((st.blocked || {})[bkey(st, c.idx)] || {}).why !== 'unreachable')
  try {
    const act = hold ? 'access-build' : f.n < STRIKES ? `reapproach#${f.n}` : fleetYield ? 'yield' : !f.build && !c.prep ? 'access-build' : !f.dig ? 'dig-approach' : !f.step ? 'step-approach' : 'strike'
    console.log(`approach target=${c.x},${c.y},${c.z} stand=${bp.x.toFixed(1)},${bp.y.toFixed(1)},${bp.z.toFixed(1)} path=${ctx.lastPathStatus || 'none'} inReach=false dist=${dist.toFixed(1)} -> action=${act}`)
  } catch (_) { /* log best-effort */ }
  if (hold) { ctx.lastPathStatus = null; return true }
  if (f.n < STRIKES) require('../wait').wait(ctx, 'castle-approach', 5_000, now)
  if (f.n >= STRIKES) {
    // The solo access ladder can tunnel through freshly laid plan cells.
    // On the shared site yield this target and let another stance try.
    if (fleetYield) {
      // The next prep choice can clear the goal before stranded.tick sees the failure.
      if (ctx.stranded && st.phase === 'prep' && st.fleetProject && ctx.lastPathStatus === 'noPath') {
        ctx.stranded.prepYields = (ctx.stranded.prepYields || 0) + 1
      }
      if (f.build) access.done(ctx, c, 'fail:unreachable', now) // close the scaffold window with the yield
      blockCell(ctx, st, c, 'unreachable', now)
      return true
    }
    // Unreachable plan cell (prod 2026-11-16 bot3: torches 15-40 below, 82x
    // 'unreachable'): before striking, one more ladder with the stuck window
    // open, so A* tunnels/stairs through laid cells (re-laid, #876) and
    // scaffolds inside the site band; only its own danger checks refuse.
    // Upkeep cells above the body take the ladder too (owner 2026-11-17: high
    // scaffold on a tall castle): the window lets A* scaffold inside the band
    // and climb the plan, stepMove pillars; litter retires after LITTER_MAX_TRIES.
    // Every cell takes it, upkeep at/below the feet too (prod bot4 after #908:
    // fill fail:unreachable 70x vs 16 ok struck with no dig-through try).
    // Owner 2026-11-18 (bot3 stood a minute per dead target, walk=90%): an
    // upkeep cell with another workable upkeep cell open strikes now and
    // the next one is picked; the slow ladder is for the last cell only.
    // ...but the cell's last try always takes the ladder (prod bot3: 1020 litter,
    // high scaffold retired on three fast strikes, no ladder ever ran).
    // Access build (reach.js): a block to break with no stand spot in reach
    // gets the body's own pillar/bridge before any strike.
    // Every cell (a high place cell too) tries an outside scaffold before the
    // dig-approach opens a path through own laid cells; only a break target opens own-break.
    if (!f.build && !c.prep) { // prep: own scaffold in the site is a new cut (ping-pong)
      f.build = true
      f.holdSpent = false
      f.pillarFail = null
      f.n = 0
      f.minDist = Infinity
      access.arm(ctx, c, now)
      ctx.lastPathStatus = null // the old no-place verdict is stale: the next goal plans with placing on
      if (st.phase !== 'complete' && clearing(c)) ctx.ownBreakUntil = Math.max(ctx.ownBreakUntil || 0, now + DIG_WINDOW_MS)
      return true
    }
    // Net progress (prod bot3 2026-11-19: litter removed=61 added=48, 35 plan
    // cells dug): a litter cell's dig/step ladder never opens laid plan cells.
    const ownOk = upkeepKind(st, c) !== 'litter'
    if (!f.dig && upkeepKind(st, c) && otherUpkeepOpen(ctx, st, c, now) && !lastTry(st, c)) { strikeNote(c, 'fast', dist); blockCell(ctx, st, c, 'unreachable', now); return true }
    if (!f.dig) {
      f.dig = true
      f.n = 0
      f.minDist = Infinity
      if (ownOk) ctx.ownBreakUntil = Math.max(ctx.ownBreakUntil || 0, now + DIG_WINDOW_MS)
      try { console.log(`castle dig-approach ${c.x} ${c.y} ${c.z} ${c.kind}: path through own cells for ${DIG_WINDOW_MS / 60000} min`) } catch (_) { /* log best-effort */ }
      return true
    }
    // A* still found nothing: walk the line ourselves (stepMove).
    if (!f.step) {
      f.step = { legs: 0, wait: 0, w: null, digging: false, err: false, ownOk }
      if (ownOk) ctx.ownBreakUntil = Math.max(ctx.ownBreakUntil || 0, now + DIG_WINDOW_MS)
      try { console.log(`castle step-approach ${c.x} ${c.y} ${c.z} ${c.kind}: stepping`) } catch (_) { /* log best-effort */ }
      return true
    }
    strikeNote(c, 'ladder-spent', dist)
    blockCell(ctx, st, c, 'unreachable', now)
  }
  return true
}
// Why an unreachable strike fired (task: log the reason per failure).
function strikeNote(c, stage, dist) {
  try { console.log(`castle unreachable ${c.x} ${c.y} ${c.z} ${c.kind} stage=${stage} dist=${Math.round(dist)}`) } catch (_) { /* log best-effort */ }
}
// The strike that would retire the cell: it gets the slow ladder, not a fast strike.
function lastTry(st, c) {
  const t = (((st.blocked || {})[bkey(st, c.idx)] || {}).tries | 0) + 1
  return t >= (upkeepKind(st, c) === 'litter' ? LITTER_MAX_TRIES : MAX_HOLE_TRIES)
}
const DIG_WINDOW_MS = 5 * 60 * 1000
const HOLD_NOPATH = 3 // noPath verdicts (~2 s apart) before the access hold climbs itself or ends
const COL_SWITCHES = 4 // bad columns per cell (head-blocked or not reached) before the old path
const COL_TICKS = 15 // ticks to walk onto a chosen open column before it is marked bad
// h0lo.81 (prod: lighthouse top course, 98 pillar=failed:head-blocked under the
// builder's own upper courses): a pillar column needs air from the feet up to
// the target's height (the head at the top). Column clear -> pillar here.
// Else walk to the nearest open column within reach of the target (outside
// face or open shaft); true while walking there.
function columnClear(bot, x, y0, z, top) {
  for (let y = y0; y <= top; y++) {
    let b = null
    try { b = bot.blockAt(new Vec3(x, y, z)) } catch (_) { /* unloaded */ }
    if (!b || b.boundingBox !== 'empty' || /lava/.test(b.name)) return false
  }
  return true
}
function solidAt(bot, x, y, z) {
  try { const b = bot.blockAt(new Vec3(x, y, z)); return !!b && b.boundingBox === 'block' } catch (_) { return false }
}
function openColumn(bot, bp, c, bad) {
  const fy = Math.floor(bp.y)
  const out = []
  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      if (!dx && !dz) continue // the target's own column: the head would take the target cell
      const x = c.x + dx, z = c.z + dz
      if (bad.includes(`${x},${z}`)) continue
      for (let y = fy + 2; y >= fy - 6; y--) {
        if (!solidAt(bot, x, y - 1, z) || !columnClear(bot, x, y, z, c.y)) continue
        out.push({ x, y, z, d: Math.abs(x - bp.x) + Math.abs(z - bp.z) + Math.abs(y - fy) })
        break
      }
    }
  }
  out.sort((a, b) => a.d - b.d)
  return out[0] || null
}
function toOpenColumn(bot, ctx, f, c, bp) {
  const F = { x: Math.floor(bp.x), y: Math.floor(bp.y), z: Math.floor(bp.z) }
  const bad = f.badCols || (f.badCols = [])
  if (!bad.includes(`${F.x},${F.z}`) && columnClear(bot, F.x, F.y, F.z, c.y)) { f.col = null; return false }
  if (f.col && ++f.col.ticks > COL_TICKS) { bad.push(`${f.col.x},${f.col.z}`); f.col = null }
  if (!f.col) {
    if (bad.length >= COL_SWITCHES) return false // total cap (<= COL_SWITCHES x COL_TICKS): the old path from here
    const o = openColumn(bot, bp, c, bad)
    if (!o) return false // none in reach: the old pillar try (and its hold end)
    f.col = { x: o.x, y: o.y, z: o.z, ticks: 0 }
    try { console.log(`castle access column ${c.x} ${c.y} ${c.z}: roof over ${F.x},${F.y},${F.z} -> open column ${o.x},${o.y},${o.z}`) } catch (_) { /* log best-effort */ }
  }
  ctx.castleGoalIdx = c.idx // keep approach() off while we walk
  const g = ctx.castleGoal
  if (f.col.ticks && g && g.x === f.col.x && g.y === f.col.y && g.z === f.col.z && bot.pathfinder && bot.pathfinder.goal === g) return true // already walking there
  try { if (bot.pathfinder) bot.pathfinder.setGoal(ctx.castleGoal = new goals.GoalBlock(f.col.x, f.col.y, f.col.z)) } catch (_) { /* retry next tick */ }
  return true
}
// Abandon the access hold's own pillar: free the recovery slot, release jump.
function dropPillar(bot, ctx, f) {
  if (!f || !f.pillar) return
  if (ctx.recovery === f.pillar) ctx.recovery = null
  f.pillar = null
  try { if (typeof bot.setControlState === 'function') bot.setControlState('jump', false) } catch (_) { /* release best-effort */ }
}
const UNBREAKABLE_HARD = (b) => typeof b.hardness === 'number' && b.hardness < 0

// Step mover (last resort after the dig-approach ladder): one block per leg
// along a straight/staircase line toward the cell. Each waypoint's body
// cells dig through the stuck ladder (stuckDeny: own cells re-lay), then a
// direct leg (prod 28e156b1: a GoalBlock leg hung 5 min, stop=stall legs=1):
// walk/jump at the waypoint, or recover's pillarUpRun for a straight rise,
// each with a short tick timeout. Water floors bridge with fill (else swim);
// refuses lava and falls.
const STEP_MAX = 96
const STEP_LEG_TICKS = 6
const STEP_FALL = 3
function stepDrive(bot, fwd, jump) {
  try {
    if (typeof bot.setControlState !== 'function') return
    bot.setControlState('forward', fwd)
    bot.setControlState('jump', jump)
  } catch (_) { /* drive best-effort */ }
}
function stepMove(bot, ctx, c, s) {
  if (s.digging) return 'running'
  if (s.err) return 'dig-error'
  const bp = bodyPos(bot)
  if (!bp) return 'no-pos'
  const F = { x: Math.floor(bp.x), y: Math.floor(bp.y), z: Math.floor(bp.z) }
  const at = (x, y, z) => { try { return bot.blockAt(new Vec3(x, y, z)) } catch (_) { return null } }
  const wet = (b) => !!b && /water|bubble_column/.test(b.name)
  const swimming = !!(bot.entity && bot.entity.isInWater) || wet(at(F.x, F.y, F.z))
  if (s.w) {
    const endLeg = () => { stepDrive(bot, false, false); if (s.rec && ctx.recovery === s.rec) ctx.recovery = null; s.rec = null }
    // Swimming floats the feet a block off the waypoint: x/z is arrival in water.
    if (s.w.x === F.x && s.w.z === F.z && (s.w.y === F.y || (swimming && Math.abs(s.w.y - F.y) <= 1))) { endLeg(); s.w = null }
    else if (++s.wait > STEP_LEG_TICKS) { endLeg(); return 'stall' }
    else if (s.rec) {
      ctx.recovery = s.rec
      const r = require('./recover').pillarUpRun(bot, ctx) // late: recover pulls in much of the tree
      if (String(r).startsWith('failed')) { endLeg(); return 'stall:' + r.slice(7) }
      return 'running'
    } else {
      try { if (typeof bot.lookAt === 'function') bot.lookAt(new Vec3(s.w.x + 0.5, s.w.y + 1.6, s.w.z + 0.5), true) } catch (_) { /* drive anyway */ }
      stepDrive(bot, true, s.w.y > F.y || swimming)
      return 'running'
    }
  }
  if (s.legs >= STEP_MAX) return 'budget'
  const dx = c.x - F.x
  const dz = c.z - F.z
  const dy = Math.sign(c.y - F.y)
  const flatStep = Math.abs(dx) + Math.abs(dz) > 1
  let ax = flatStep && Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) : 0
  let az = flatStep && !ax ? Math.sign(dz) : 0
  // Never dig the floor under the feet: straight down zig-zags a staircase.
  if (!flatStep && dy < 0) { if (dz) az = Math.sign(dz); else ax = dx >= 0 ? 1 : -1 }
  if (!ax && !az && !dy) return 'no-line'
  const W = { x: F.x + ax, y: F.y + dy, z: F.z + az }
  // Cells the leg's body passes: the waypoint's two, plus headroom for a rise (over the feet) or a drop (over the step).
  const cells = [[W.x, W.y, W.z], [W.x, W.y + 1, W.z]]
  if (dy > 0) cells.push([F.x, F.y + 2, F.z])
  if (dy < 0 && (ax || az)) cells.push([W.x, W.y + 2, W.z])
  for (const [x, y, z] of cells) {
    for (const [ox, oy, oz] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      // Water swims/bridges (moats, prod bot3 stop=fluid); only lava refuses.
      const b = at(x + ox, y + oy, z + oz)
      if (b && /lava/.test(b.name)) return 'lava'
    }
  }
  const block = cells.map(([x, y, z]) => at(x, y, z)).find((b) => b && b.boundingBox !== 'empty')
  if (block) {
    let deny = stuckDeny(bot, ctx, block, s.ownOk !== false)
    // The stair ahead-below is not a self-trap (the 'below-feet' rule is for
    // the own column); the floor scan below vets what lies under it.
    const q = block.position
    if (deny === 'below-feet' && q && (q.x !== F.x || q.z !== F.z)) {
      if (ctx.castle && castleProtects(ctx.castle, q, block.name)) { deny = s.ownOk === false ? 'own-litter' : null; if (!deny) relay(ctx, block) } else deny = protectedReason(bot, block, ctx)
      if (!deny && (UNBREAKABLE_HARD(block))) deny = 'unbreakable'
    }
    if (deny) { logDeny(block, deny); return 'refused:' + deny }
    s.digging = true
    void (async () => {
      try {
        const tool = bot.pathfinder && bot.pathfinder.bestHarvestTool && bot.pathfinder.bestHarvestTool(block)
        if (tool) await bot.equip(tool, 'hand')
        await bot.dig(block)
      } catch (_) { s.err = true } finally { s.digging = false }
    })()
    return 'running'
  }
  // Floor: a gap within STEP_FALL drops, a deeper one bridges with scaffold; lava or void below refuses.
  const floor = at(W.x, W.y - 1, W.z)
  // Water floor: bridge it with any throwaway fill block; none on hand, swim it.
  if (wet(floor) && !s.noBridge && !wet(at(W.x, W.y, W.z))) {
    const item = fillItem(bot, ctx)
    const ref = item && [[0, -1, 0], [-ax, 0, -az], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
      .map(([ox, oy, oz]) => at(W.x + ox, W.y - 1 + oy, W.z + oz)).find((b) => b && b.boundingBox === 'block')
    if (ref && typeof bot.placeBlock === 'function') {
      s.digging = true
      const face = new Vec3(W.x - ref.position.x, W.y - 1 - ref.position.y, W.z - ref.position.z)
      void (async () => {
        try { await bot.equip(item, 'hand'); await bot.placeBlock(ref, face) } catch (_) { s.noBridge = true /* swim the rest */ } finally { s.digging = false }
      })()
      try { console.log(`castle step-approach bridge ${W.x} ${W.y - 1} ${W.z} with ${item.name}`) } catch (_) { /* log best-effort */ }
      return 'running'
    }
  }
  if (!floor || floor.boundingBox === 'empty') {
    let fall = 0
    for (let y = W.y - 1; ; y--) {
      const b = at(W.x, y, W.z)
      if (!b) return 'void'
      if (/lava/.test(b.name)) return 'lava'
      if (b.boundingBox !== 'empty' || wet(b)) break
      if (++fall > 64) return 'void'
    }
    // shortcut: no bridging with direct legs, a deeper gap refuses; add a place-ahead leg if prod shows stop=fall.
    if (fall > STEP_FALL) return 'fall'
  }
  s.w = W
  s.wait = 0
  s.legs++
  try { if (ctx.castleGoal && bot.pathfinder.goal === ctx.castleGoal) bot.pathfinder.setGoal(null) } catch (_) { /* direct drive anyway */ }
  // A straight rise pillars (shared recover prim, scaffold from the pack).
  if (!ax && !az) s.rec = { st: null }
  return 'running'
}

// Exact-stance remedy (door/banner apron, blast stance): the body must end ON
// the stance block, so get it there in stages instead of striking while it
// stands elsewhere (prod bot3 daf5ce03: door off-apron try 6, 3 h at
// 11492/11493). clear: dig junk out of the stance feet/head (stuck ladder,
// own cells re-lay); support: build the missing stand (standFill); path: an
// exact GoalBlock with the own-break window open; step: stepMove onto it.
// Only a failed stage strikes, logged with the body and stance positions.
const STANCE_PATH_TICKS = 3
function stanceRemedy(bot, ctx, st, c, s, now) {
  if (st.fleetProject || st.phase === 'complete') {
    ctx.castleGoalIdx = -1
    strike(ctx, st, c, 'off-apron', now)
    return
  }
  let r = ctx.castleStance
  if (!r || r.idx !== c.idx) r = ctx.castleStance = { idx: c.idx, stage: 'clear', n: 0, digging: false, err: false, step: null }
  ctx.castleGoalIdx = c.idx // the remedy owns the goal; approach() must not re-issue
  const litter = upkeepKind(st, c) === 'litter' // a stray block never costs a laid plan cell
  const fail = (why) => {
    const bp = bodyPos(bot)
    const body = bp ? `${bp.x.toFixed(1)},${bp.y.toFixed(1)},${bp.z.toFixed(1)}` : 'none'
    try { console.log(`castle off-stance ${c.x} ${c.y} ${c.z} ${c.kind} stance=${r.stage} why=${why} body=${body} at=${s.x},${s.y},${s.z}`) } catch (_) { /* log best-effort */ }
    ctx.castleStance = null
    ctx.castleGoalIdx = -1
    strike(ctx, st, c, 'off-apron', now)
  }
  if (r.stage === 'clear') {
    if (r.digging) return
    if (r.err) return fail('dig-error')
    for (const y of [s.y, s.y + 1]) {
      let b = null
      try { b = bot.blockAt(new Vec3(s.x, y, s.z)) } catch (_) { b = null }
      if (!b || AIR.has(b.name)) continue
      if (/water|lava/.test(b.name)) return fail('fluid')
      const deny = stuckDeny(bot, ctx, b, !litter)
      if (deny) { logDeny(b, deny); return fail('refused:' + deny) }
      r.digging = true
      void (async () => {
        try {
          const tool = bot.pathfinder && bot.pathfinder.bestHarvestTool && bot.pathfinder.bestHarvestTool(b)
          if (tool) await bot.equip(tool, 'hand')
          await bot.dig(b)
        } catch (_) { r.err = true } finally { r.digging = false }
      })()
      return
    }
    r.stage = 'support'
  }
  if (r.stage === 'support') {
    // A missing stand is built first (any fill; none on hand fails no-stone so castlefetch fetches).
    const sup = standFill(bot, st, s)
    if (sup && !nextFill(st, [sup], now)) return fail('fill-backoff')
    if (sup) { ctx.castleGoalIdx = -1; work(bot, ctx, st, sup, now, 'building the apron'); return }
    r.stage = 'path'
  }
  if (r.stage === 'path') {
    if (r.n++ < STANCE_PATH_TICKS) {
      if (!litter) ctx.ownBreakUntil = Math.max(ctx.ownBreakUntil || 0, now + DIG_WINDOW_MS)
      try { bot.pathfinder.setGoal(ctx.castleGoal = new goals.GoalBlock(s.x, s.y, s.z)) } catch (_) { /* retry next tick */ }
      return
    }
    r.stage = 'step'
    r.step = { legs: 0, wait: 0, w: null, digging: false, err: false, ownOk: !litter }
    if (!litter) ctx.ownBreakUntil = Math.max(ctx.ownBreakUntil || 0, now + DIG_WINDOW_MS)
  }
  const res = stepMove(bot, ctx, s, r.step)
  if (res !== 'running') fail(res)
}

// A borrower (fight, lead, a reflex) replaced the castle step's goal while
// its cell stayed the same. Shared by approach() and the break guard;
// fails closed (borrowed) for the guard, open for the approach latch.
function borrowedGoal(bot, ctx) {
  try { return bot.pathfinder.goal != null && bot.pathfinder.goal !== ctx.castleGoal } catch (_) { return true }
}

// (Re)issue the approach for this cell: a new cell, or a borrower (fight,
// lead, a reflex) replaced our goal while the cell stayed the same.
function approach(bot, ctx, c, make) {
  // Gohome clears its goal on arrival. Its success must not become a
  // strike against the interrupted fence walk when repair resumes.
  const gen = ctx.castleGoal?.repairGen
  const foreign = borrowedGoal(bot, ctx) || (ctx.castleGoalIdx === c.idx && gen != null && gen !== stepGen(ctx))
  if (foreign && ctx.castleFar && ctx.castleFar.idx === c.idx) {
    ctx.castleFar.n = 0
    ctx.castleFar.minDist = Infinity
  }
  if (ctx.castleGoalIdx === c.idx && !foreign) return false
  ctx.castleGoalIdx = c.idx
  try {
    ctx.castleGoal = make()
    if (ctx.castle?.phase === 'complete' && fenceDecor(c)) ctx.castleGoal.repairGen = stepGen(ctx)
    setCastleWalk(bot, ctx, c.kind === 'dig')
  } catch (_) { /* retry next tick */ }
  return true
}

function flight(ctx, kind, c, run) {
  const token = {}
  ctx[kind] = true
  ctx.castleFlight = { token, kind, idx: c.idx, cell: c, since: Date.now() }
  ;(async () => {
    try { await run(token) } finally {
      if (ctx.castleFlight && ctx.castleFlight.token === token) {
        ctx[kind] = false
        ctx.castleFlight = null
      }
    }
  })().catch(() => { /* settled in finally */ })
}

function live(ctx, token) { return ctx.castleFlight && ctx.castleFlight.token === token }

// Faced placement (g0z.50: the kitchen blast furnace; the g0z.47 stairs
// reuse it): the server faces the block away from the placer's look, so
// look at the cell first and place with the look frozen (the beds
// look-then-_placeBlockWithOptions shape). Non-forced (revmux 01): a
// forced look returns with the rotation still unsent, and the frozen
// place would land on the stale yaw — the awaited look resolves once
// the physics tick has sent the rotation.
async function placeFaced(bot, ref, c, canPlace) {
  if (typeof bot.lookAt === 'function') await bot.lookAt(new Vec3(c.x + 0.5, c.y + 0.5, c.z + 0.5))
  if (canPlace && !canPlace()) return false
  if (typeof bot._placeBlockWithOptions === 'function') return bot._placeBlockWithOptions(ref.ref, ref.face, { forceLook: 'ignore', ...(canPlace && { canPlace }) })
  return bot.placeBlock(ref.ref, ref.face)
}

// The step-below stance of a faced stair (feet at the cell's level, one
// back along the face): air feet + head on a solid floor, else null.
// A corner step of a tower spiral faces its NEXT step, so back-along-face is
// the tower wall (prod 2026-11-14: -138 80 417 'unreachable'); then stand on
// the laid previous step beside it instead.
const SIDES4 = [[1, 0], [-1, 0], [0, 1], [0, -1]]
function stairStance(bot, c) {
  if (!c.face) return null
  for (const [dx, dz, back] of [[-c.face.dx, -c.face.dz, true], ...SIDES4]) {
    const s = { x: c.x + dx, y: c.y, z: c.z + dz }
    if (!AIR.has(nameAt(bot, s)) || !AIR.has(nameAt(bot, { x: s.x, y: s.y + 1, z: s.z }))) continue
    let below = null
    try { below = bot.blockAt(new Vec3(s.x, s.y - 1, s.z)) } catch (_) { below = null }
    if (!below || below.boundingBox !== 'block' || flat.isLiquidName(below.name)) continue
    if (back || String(below.name).endsWith('_stairs')) return s
  }
  return null
}
// Bottom-up flights: a step with no stance whose previous step (a plan
// stair one lower, beside it) is unlaid waits instead of striking out.
function stairWaits(bot, cells, c) {
  if (c.kind !== 'stairs' || stairStance(bot, c)) return false
  return cells.some((o) => o.kind === 'stairs' && o.y === c.y - 1 && Math.abs(o.x - c.x) + Math.abs(o.z - c.z) === 1 && !done(bot, o))
}

// Stair placement (g0z.47): the server faces the stair along the placer's
// horizontal look and halves it by the clicked face/cursor, so look along
// the plan face first (mineflayer yaw convention, non-forced like
// placeFaced) and place with the look frozen, the cursor low (half
// 'bottom'). findRef already excluded the top ref for stairs.
async function placeStairs(bot, ref, c, canPlace) {
  const yaw = Math.atan2(-c.face.dx, -c.face.dz)
  if (typeof bot.look === 'function') await bot.look(yaw, 0)
  if (canPlace && !canPlace()) return false
  if (typeof bot._placeBlockWithOptions === 'function') {
    return bot._placeBlockWithOptions(ref.ref, ref.face, { forceLook: 'ignore', half: 'bottom', swingArm: 'right', ...(canPlace && { canPlace }) })
  }
  return bot.placeBlock(ref.ref, ref.face)
}

// Never seal ourselves in: a placement that would close the bot's walkable
// pocket waits while the bot walks to the nearest stance outside it.
function deferTrap(bot, ctx, st, c, now) {
  const exit = c.kind !== 'door' && enclosed.trapsSelf(bot, c)
  if (!exit) return false
  console.log(`castle defer cell=${c.x},${c.y},${c.z} traps-self exit=${exit.x != null ? `${exit.x},${exit.y},${exit.z}` : 'none'}`)
  // Crossing the gap can just reverse the suggested exit. Leave the cell
  // outstanding while the worker tackles another cell, without a strike.
  if (st.fleetProject) {
    const last = ctx.castleTrapExit
    if (last?.site === st && last.idx === c.idx && last.until > now) {
      ctx.castleTrapExit = null
      pauseCell(ctx, st, c, now, 'traps-self')
      return true
    }
    ctx.castleTrapExit = { site: st, idx: c.idx, until: now + OCC_WAIT_MS }
  }
  // Owned as the castle goal so approach() does not read it as borrowed and walk back in.
  if (exit.x != null && bot.pathfinder) bot.pathfinder.setGoal(ctx.castleGoal = new goals.GoalBlock(exit.x, exit.y, exit.z))
  return true
}

// Reissue the placement approach after returning. Only failed routes yield.
function releaseRepairGoal(ctx, retryAt) {
  // Time spent on the exit route is not a stall at the fill cell.
  if (ctx.castleUpkeepWatch?.idx === ctx.castleGoalIdx) ctx.castleUpkeepWatch = null
  ctx.castleGoalIdx = -1
  if (retryAt != null) ctx.castleRepairYieldUntil = retryAt
}

// A noPath to a distant placement from a tunnel says nothing about the
// target. Only diagnose a private adopted repair under loaded natural cover.
function coveredRepair(bot, ctx, st) {
  const goal = ctx.castleGoal
  if (process.env.BOT_BODY !== 'baritone' || ctx.paused || !ctx.work || !st?.adopted || st.fleetProject ||
      st.phase !== 'complete' || st.parked || !st.site ||
      ctx.step !== 'castle' || ctx.stepStatus !== 'running' || ctx.lastPathStatus !== 'noPath' ||
      !(goal instanceof goals.GoalPlaceBlock) || bot.pathfinder?.goal !== goal ||
      reachable(bot, goal.pos) || !nearSite(bot, st)) return false
  const p = bodyPos(bot)
  if (Math.floor(p.y) > st.site.y - 5) return false
  // Yard fills sit below grade. Only diagnose a tunnel for the exact
  // fill goal from beneath the entire repair window, never within it.
  if (goal.pos.y < st.site.y) {
    const fill = fillOf(st, ctx.castleGoalIdx)
    if (!fill || !goal.pos.equals(fill) || Math.floor(p.y) >= st.site.y - FILL_DEPTH) return false
  }
  for (let dy = 2; dy <= 5; dy++) {
    const b = blockAtXYZ(bot, Math.floor(p.x), Math.floor(p.y) + dy, Math.floor(p.z))
    if (!b) return false
    if (b.boundingBox === 'block' && NATURAL_SOLID.has(b.name)) return true
  }
  return false
}

function reachable(bot, c, bp = bodyPos(bot)) {
  return !!bp && Math.hypot(bp.x - (c.x + 0.5), (bp.y + 1.6) - (c.y + 0.5), bp.z - (c.z + 0.5)) <= build.PLACE_REACH
}

// The entrance windows face an open stairwell. Aim at the gallery beside
// the void, including carpeted boards that the generic bridge skips.
function paneDeck(bot, st, c) {
  if (!gothicGrounds(st) || c.kind !== 'pane' || c.y <= st.site.y + build.PLACE_RANGE) return null
  // Match far()'s eye-to-cell reach. The west gallery ends five blocks
  // along the wall from the window, outside the pathfinder's search range.
  let edge, edgeDistance = build.PLACE_REACH + 0.5
  let stair, stairDistance = build.PLACE_REACH
  let best, distance = build.PLACE_REACH
  const radius = Math.floor(build.PLACE_REACH)
  // The tower roof at Y107 also serves the windows at Y104.
  // The closest roof boards can be two blocks above the connected gallery.
  // Try low then high after noPath. At Y95 the nearest deck is also
  // the lowest, so returning to nearest repeats the failed route.
  const blocked = st.blocked?.[bkey(st, c.idx)]
  const retry = blocked?.why === 'unreachable' ? blocked.tries : 0
  const tryEdge = retry > 0 && retry % 3 === 0
  // At Y95 the nearer face route ends at Y91. Alternate with the
  // upper roof on requeue after the lower approach has failed.
  const highEdge = retry === 3 && blocked.requeues > 0
  for (let i = 0; i < 8; i++) {
    const dy = highEdge || (retry > 0 && retry % 2 === 0) ? 3 - i : i - 4
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const d = Math.hypot(dx, dy + 1.1, dz)
        if (!dx && !dz) continue
        const beyond = d >= build.PLACE_REACH
        if (beyond ? d >= edgeDistance || (best && !tryEdge) : d >= distance) continue
        const p = new Vec3(c.x + dx, c.y + dy, c.z + dz)
        // The east gallery continues over carpeted masonry past the last boards.
        const floor = nameAt(bot, p.offset(0, -1, 0))
        // Match placeCell's face click when the window centre is just too far.
        if (beyond) {
          if (!/_(planks|stairs)$/.test(floor) || !safeStoneStand(bot, p, 'white_carpet')) continue
          const target = new Vec3(c.x, c.y, c.z)
          const feet = p.offset(0.5, 0, 0.5)
          const inReach = (_, face) => reachable(bot, target.minus(face.scaled(0.5)), feet)
          const ref = build.findRef(bot, target, { prefer: inReach })
          if (ref && inReach(ref.ref, ref.face)) {
            edge = p
            edgeDistance = d
          }
          continue
        }
        // Some tower windows only face the stair flight. Prefer a level deck.
        if (!best && d < stairDistance && /_stairs$/.test(floor) && safeStoneStand(bot, p)) {
          stair = p
          stairDistance = d
        }
        if (!/_planks$/.test(floor) && !(['tuff', 'andesite'].includes(floor) && nameAt(bot, p) === 'white_carpet')) continue
        if (!safeStoneStand(bot, p, 'white_carpet')) continue
        best = p
        distance = d
      }
    }
    if (highEdge && edge) return edge
    if (retry && best) {
      if (!tryEdge) break
      distance = 0 // Keep the first deck as fallback while looking for a new face.
    }
  }
  return (tryEdge && edge) || best || stair || edge
}

// A wall gap beside a gallery can be the exterior scaffold's only exit.
// Approach from the continuous deck before the gap closes (idkcraft-l6cc).
function galleryStance(bot, st, c, mode = 'walk') {
  const rising = mode === 'rise'
  if (!st.fleetProject || st.blueprintVersion !== 200006 || c.kind !== 'stone' ||
      c.prep || c.y <= st.site.y + build.PLACE_RANGE || (mode === 'walk' && reachable(bot, c))) return null
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    // Aim past the lip so the route finishes inside the gallery. The same
    // deck serves the stones above it through an open strip beside the wall.
    for (let drop = 0; drop <= (rising ? 0 : 4); drop++) {
      const p = new Vec3(c.x + dx, c.y + 1 - drop, c.z + dz)
      const floor = nameAt(bot, p.offset(0, -1, 0))
      if (AIR.has(floor)) continue
      if (!/_planks$/.test(floor) || ![1, -1].every(i => /_planks$/.test(nameAt(bot, p.offset(i * dz, -1, i * dx)))) ||
          !safeStoneStand(bot, p)) break
      const inner = p.offset(dx, 0, dz)
      if (!rising && /_planks$/.test(nameAt(bot, inner.offset(0, -1, 0))) && safeStoneStand(bot, inner)) return inner
      return p
    }
  }
  return null
}

function placeCell(bot, ctx, st, c, item, now, independent = null, choice = {}) {
  if (st.fleetProject && !c.prep && missingColumn(bot, st, now)(c)) {
    stepFailed(ctx, 'blocked')
    return
  }
  const { side, topCursor } = choice
  const p = new Vec3(c.x, c.y, c.z)
  // The door is placed from the entrance apron, so the bot ends OUTSIDE
  // the closed tower instead of sealing itself in. Gate banners (g0z.32)
  // hang on the gate's outer face: placed from the apron too. The blast
  // furnace (g0z.50) places from its stance north of the cell, looking
  // south-into-kitchen, so its front faces into the room.
  const ent = c.kind === 'door' ? doorStance(st, c) : c.kind === 'banner' ? entrance(st) : c.kind === 'blast_furnace' ? c.stance || null : null
  // Stairs (idkcraft-stairs): stand on the step below, facing up the
  // flight. GoalPlaceBlock on v2 picks the column beside the cell toward
  // the body — inside the tower that is the wall, and Baritone's #goto x z
  // ends on its top (y+14): far() struck every stair 'unreachable'.
  const stand = !ent && c.kind === 'stairs' ? stairStance(bot, c) : c.glazing && !reachable(bot, c) ? paneDeck(bot, st, c) : galleryStance(bot, st, c)
  // B5 repeatedly reversed its flee on the gallery. Leave the stone
  // pending until the same guard expires, without spending a path retry.
  const threat = ctx.fleetCreeper
  if (stand && c.kind === 'stone' && st.phase === 'body' && !independent && threat?.until > now &&
      Math.hypot(stand.x + 0.5 - threat.x, stand.z + 0.5 - threat.z) <= threat.radius) {
    if (ctx.castleFar?.idx === c.idx) ctx.castleFar = null
    pauseCell(ctx, st, c, now, 'creeper', threat.until - now)
    return
  }
  // A fresh GoalPlaceBlock can send a worker off the gallery even
  // when the recessed wall stone is already in reach (idkcraft-l6cc).
  if (ctx.castleGoalIdx !== c.idx && reachable(bot, c) &&
      (upkeepKind(st, c) || (!independent && galleryStance(bot, st, c, 'place'))) && build.findRef(bot, p)) {
    ctx.castleGoalIdx = c.idx
    try { bot.pathfinder.setGoal(null) } catch (_) { /* place anyway */ }
  }
  if (!independent && approach(bot, ctx, c, () => ent || stand
    ? new goals.GoalBlock((ent || stand).x, (ent || stand).y, (ent || stand).z)
    // Decor (g0z.31): 10 of 44 v2 windows hide every neighbour face from
    // the walkable stances behind a stair step; the server checks the click
    // distance only, so a pane approach drops LOS (far() still gates reach).
    // Dig-approach (f.dig): LOS raycasts the pre-dig world, so a stand A*
    // would tunnel to never ends the search (noPath/timeout); the server
    // checks the click distance only and far() still gates reach.
    : new goals.GoalPlaceBlock(p, bot.world, { range: build.PLACE_RANGE,
      fleetHigh: !!st.fleetProject && st.blueprintVersion === 200006 && c.kind === 'planks' && c.y > st.site.y + build.PLACE_RANGE,
      fleetFill: !!st.fleetProject && c.prep === 'fill', LOS: !(c.idx >= blueprint.DECOR_BASE) && !(ctx.castleFar && ctx.castleFar.idx === c.idx && ctx.castleFar.dig) }))) return
  // Already in reach with a face to click (prod 2026-11-15: cells 1 block
  // from the feet, goal 'calculating' forever, isMoving latched): place from
  // here, never wait on a path to a cell we can touch.
  if (independent && !independent()) return
  const here = !ent && !stand && !c.wall && c.kind !== 'door' && c.kind !== 'stairs' && reachable(bot, c) && !!build.findRef(bot, p)
  let moving = false
  try {
    moving = bot.pathfinder.isMoving()
    // A close but occluded pit wall is not a reason to interrupt the
    // approach to a visible face on the far rim.
    if (moving && here && (!ctx.castleGoal?.options?.fleetFill ||
        ctx.castleGoal.isEnd(bodyPos(bot).floored()))) moving = false
  } catch (_) { moving = !here && moving }
  if (moving) return
  if (ent) {
    // Door only from the apron itself (revmux 02): reach alone would let a
    // body inside the ground floor close the tower on itself. The blast
    // stance (g0z.50) is exact for the same reason: the facing comes from
    // the stance. y rounds, not floors: on a soul sand/mud/path apron the
    // feet sit ~0.1 low (revmux 03).
    const bp = bodyPos(bot)
    if (!bp || Math.floor(bp.x) !== ent.x || Math.floor(bp.z) !== ent.z || Math.round(bp.y) !== ent.y) {
      stanceRemedy(bot, ctx, st, c, ent, now)
      return
    }
  }
  if (flat.cellOccupiedSelf(bot, c.x, c.y, c.z)) {
    // A worker wedged one block below a gallery cannot always path up
    // onto it. Rise on the planned stone only with headroom and an exit.
    const rise = !independent && galleryStance(bot, st, c, 'rise') &&
      [1, 2, 3].every(dy => AIR.has(nameAt(bot, p.offset(0, dy, 0)))) &&
      !flat.cellOccupiedByMob(bot, c.x, c.y, c.z)
    if ((c.prep === 'fill' || rise) && jumpFill(bot, ctx, st, c, item)) return
    sidestep(bot, ctx, st, c, now)
    return
  }
  if (flat.cellOccupiedByPlayer(othersOnly(bot), c.x, c.y, c.z)) { occupied(ctx, st, c, now); return }
  // Baritone can stop short of the gallery centre. Measure the actual
  // clickable face and keep that same support through the placement.
  let paneRef, hit
  if (c.glazing && c.kind === 'pane' && !reachable(bot, c)) {
    paneRef = build.findRef(bot, p, {
      prefer: (_, face) => reachable(bot, p.minus(face.scaled(0.5))),
    })
    if (paneRef) hit = p.minus(paneRef.face.scaled(0.5))
  }
  if (far(bot, ctx, st, c, build.PLACE_REACH, now, hit)) return
  if (deferTrap(bot, ctx, st, c, now)) return // goal idx kept: no re-approach back into the pocket
  let ref = null
  if (side) {
    const support = blockAtXYZ(bot, side.support.x, side.support.y, side.support.z)
    if (support?.position) ref = { ref: support, face: side.face }
  } else if (independent || c.kind === 'door') {
    try {
      const below = bot.blockAt(new Vec3(c.x, c.y - 1, c.z))
      if (below && below.position && below.boundingBox !== 'empty') ref = { ref: below, face: new Vec3(0, 1, 0) }
    } catch (_) { ref = null }
  } else if (c.wall) {
    // Wall banner (g0z.32): click the wall block's outward face — findRef
    // could pick the window pane beside it and hang the banner sideways.
    try {
      const w = bot.blockAt(new Vec3(c.wall.x, c.wall.y, c.wall.z))
      if (w && w.position && w.boundingBox !== 'empty') ref = { ref: w, face: new Vec3(c.x - c.wall.x, c.y - c.wall.y, c.z - c.wall.z) }
    } catch (_) { ref = null }
  } else if (st.fleetProject && c.prep === 'fill') {
    // At a pit rim the first support can be hidden below the lip.
    const feet = bodyPos(bot)
    ref = build.findRef(bot, p, {
      prefer: (block, face) => feet && stoneStance.fullBlock(block) && stoneStance.seesFace(bot, feet, block.position, face),
    })
  } else {
    ref = paneRef || build.findRef(bot, p, c.kind === 'stairs' ? { excludeTop: true } : undefined)
  }
  if (!ref) {
    ctx.castleGoalIdx = -1
    // qxql.32 (hypothesis until the live diagnostic confirms it): a neighbour
    // that reads null is an unloaded column in the v2 bridge cache, not a
    // missing support (prod V2b: no-ref ring over grass at the x=320 chunk
    // edge). Log each no-ref with its unknown count, ask the body to load the
    // column, and strike 'unloaded' — the same bounded ladder; a retired
    // 'unloaded' cell re-enters via castlerecovery once its column reads.
    const nb = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].map(([dx, dy, dz]) => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz }))
    const unknown = nb.filter((q) => { try { return !bot.blockAt(new Vec3(q.x, q.y, q.z)) } catch (_) { return true } })
    if (unknown.length) {
      const cols = [...new Set(unknown.map((q) => `${Math.floor(q.x / 16)},${Math.floor(q.z / 16)}`))]
      const cached = cols.map((k) => (bot._chunkCols && bot._chunkCols.has(k) ? 'y' : 'n')).join('')
      console.log(`castle no-ref cell=${c.x},${c.y},${c.z} unknown=${unknown.length}/6 cols=${cols.join('|')} cached=${cached}`)
      try { if (typeof bot.prefetch === 'function') bot.prefetch(unknown).catch(() => {}) } catch (_) { /* best-effort */ }
      strike(ctx, st, c, 'unloaded', now)
      return
    }
    console.log(`castle no-ref cell=${c.x},${c.y},${c.z} unknown=0/6`)
    strike(ctx, st, c, 'no-ref', now)
    return
  }
  const liningGen = c.lining && stepGen(ctx)
  const optionGen = independent && (c.kind === 'stone' || c.kind === 'fence' || FLEET_TOP_WOOD.has(c.kind)) ? stepGen(ctx) : null
  const optionCurrent = () => optionGen === null || (ctx.castle === st && st.phase === 'prep' && ctx.step === 'castle' && stepGen(ctx) === optionGen)
  flight(ctx, 'placeInFlight', c, async (token) => {
    let attempt
    function observeResult() {
      const after = blockAtXYZ(bot, c.x, c.y, c.z)
      const matched = blueprint.matches(c.kind, after?.name)
      if (!matched && !buildOptions.sameState(after, attempt.before)) return 'changed'
      buildOptions.observe(ctx, st, c, side?.support.idx, attempt.ref, attempt.stand, after, matched, Date.now(), UPKEEP_STALL_MS)
      return matched ? 'confirmed' : 'unchanged'
    }
    try {
      await bot.equip(item, 'hand')
      if (placementDeferred(bot, c)) return
      // The adapter runs this again after slot selection, immediately before sending.
      const canPlace = (st.fleetProject || c.lining) && (() => {
        if (c.lining && (!liningActive(bot, ctx, st, c, Date.now()) || ctx.castle !== st || ctx.step !== 'castle' ||
            stepGen(ctx) !== liningGen || !ctx.work || ctx.paused || (st.dimension && st.dimension !== bot.game?.dimension) ||
            !liningOpen(bot, c) || bot.heldItem?.name !== item.name)) return false
        if (!optionCurrent() || ((topCursor || side?.masonry) && !ITEM[c.kind](bot.heldItem?.name || '')) ||
            (independent && c.kind === 'frame' && bot.heldItem?.name !== item.name) ||
            !fleetCanPlace(bot, ctx, st, c, ref.ref, token, independent)) return false
        if (optionGen !== null) {
          const pos = bodyPos(bot), before = blockAtXYZ(bot, c.x, c.y, c.z)
          const reference = blockAtXYZ(bot, ref.ref.position.x, ref.ref.position.y, ref.ref.position.z)
          if (!before || !reference) return false
          attempt = {
            stand: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
            before: { name: before.name, stateId: before.stateId },
            ref: { position: ref.ref.position, name: reference.name, stateId: reference.stateId },
          }
        }
        return true
      })
      if (canPlace && !canPlace()) return
      if (c.kind === 'blast_furnace' && c.stance) {
        if (await placeFaced(bot, ref, c, canPlace) === false) return
      } else if ((c.kind === 'stairs' || c.kind === 'gate') && c.face) {
        if (await placeStairs(bot, ref, c, canPlace) === false) return
      } else await bot.placeBlock(ref.ref, ref.face, canPlace ? { canPlace, topCursor, sideCursor: side?.cursor } : undefined)
      if (!optionCurrent()) return
      if (topCursor && done(bot, c)) console.log(`castle ${c.kind} top-face placement at ${c.x} ${c.y} ${c.z}`)
      if (activeFlight(bot, ctx, st, token)) {
        if (attempt && observeResult() !== 'confirmed') return // retain cell strikes until the plan matches
        // Confirmed local masonry ends the idle episode even between short walks.
        const bound = ctx.fleetPrepBound
        if (independent && c.kind === 'stone' && bound?.project === st && !bound.releaseUntil && done(bot, c)) ctx.fleetPrepBound = null
        if (manualActive(st, Date.now()) && c.kind !== 'torch' && done(bot, c)) {
          maintenanceProgress(ctx, st, Date.now(), c)
          if (fenceDecor(c) && repairSupply.has(st)) repairSupply.set(st, null)
        }
        if (side?.masonry) {
          if (ctx.castlePrep?.sideStoneTerrain) ctx.castlePrep.sideStoneTerrain.stoneWalkArea = null
          if (attempt) console.log('castle side masonry placement confirmed')
        }
        if (attempt && (c.kind === 'fence' || c.kind === 'frame')) console.log(`castle placement confirmed ${c.kind} at ${c.x} ${c.y} ${c.z}`)
        if (independent) ctx.castleMenuProgressAt = 0
        // A stair that lands facing wrong is not done: strike it now so a
        // placement bug blocks after STRIKES instead of digging/relaying
        // forever (the dig-then-place path relays it next tick).
        if (c.kind === 'stairs' && c.face && !done(bot, c)) strike(ctx, st, c, 'wrong-facing', Date.now())
        else ctx.castleFails = null
      }
    } catch (err) {
      if (err?.code === 'STALE_INTERACTION' || err?.code === 'PLACE_DEFERRED' || !optionCurrent() || !activeFlight(bot, ctx, st, token)) return
      if (attempt && err?.code === 'PLACE_UNCONFIRMED' && observeResult() === 'unchanged') return
      const occ = nameAt(bot, c)
      if (occ != null && done(bot, c)) { ctx.castleFails = null; return } // landed anyway (a prep fill: any filler)
      if (st.fleetProject && c.prep === 'fill') {
        console.log(`castle fill failed cell=${p} ref=${ref.ref.position} feet=${bodyPos(bot)} code=${err?.code || 'unknown'}`)
      }
      strike(ctx, st, c, occ || 'refused', Date.now()) // an occupant clears via digCell next tick
    }
  })
}

// Standing in a fill hole (a pit has no stance to step aside to): jump and
// place the filler under the feet, like a player pillaring out; bottom-up
// fill then climbs the column one cell per jump.
const JUMP_TICKS = 10
function jumpFill(bot, ctx, st, c, item) {
  const bp = bodyPos(bot)
  if (!bp || Math.floor(bp.x) !== c.x || Math.floor(bp.z) !== c.z || Math.floor(bp.y) !== c.y) return false
  const below = blockAtXYZ(bot, c.x, c.y - 1, c.z)
  if (!below || below.boundingBox !== 'block' || flat.isLiquidName(below.name) || typeof bot.placeBlock !== 'function') return false
  try { bot.pathfinder.setGoal(null) } catch (_) { /* place anyway */ }
  flight(ctx, 'placeInFlight', c, async (token) => {
    try {
      await bot.equip(item, 'hand')
      bot.setControlState('jump', true)
      for (let i = 0; i < JUMP_TICKS && bodyPos(bot) && bodyPos(bot).y < c.y + 1; i++) await new Promise((res) => setTimeout(res, 50))
      const canPlace = st.fleetProject && (() => fleetCanPlace(bot, ctx, st, c, below, token) &&
        (c.prep === 'fill' || (galleryStance(bot, st, c, 'rise') && !flat.cellOccupiedByMob(bot, c.x, c.y, c.z))))
      if (canPlace && !canPlace()) return
      await bot.placeBlock(below, new Vec3(0, 1, 0), canPlace ? { canPlace } : undefined)
      if (activeFlight(bot, ctx, st, token)) ctx.castleFails = null
    } catch (err) {
      if (err?.code !== 'STALE_INTERACTION' && activeFlight(bot, ctx, st, token) && !done(bot, c)) strike(ctx, st, c, 'refused', Date.now())
    } finally {
      try { bot.setControlState('jump', false) } catch (_) { /* best-effort */ }
    }
  })
  return true
}

// Air/dig cell holding something, or a place cell holding a wrong
// occupant (grass, dirt, our own scaffold — revmux 01): natural terrain,
// flora or our own placements only (flat allowlist + build REPLACEABLE +
// ctx.placedByBot), never under anyone's feet, and
// the shared denyReason gates (trap, gravity, submerged, protected).
// Re-dig guard (vmzq.54): a plan dig cell that keeps coming back (our
// scaffold, a player) blocks with the usual backoff instead of looping —
// each dig succeeds and the body moves, so no strike or budget fires.
// After REDIG_MAX digs every further refill blocks again (one dig per
// retry). pick() prunes the entry once the retry dig lands, so the try
// count lives here and is carried into the entry: the MAX_HOLE_TRIES-th
// refill retires the cell (revmux 01). Session-only; rebuild resets it.
const REDIG_MAX = 3
// h0lo.93: a silent digCell return for a fleet/upkeep cell logs its reason, once
// per cell+reason per DIG_WHY_MS (a stall-in-reach with no line named no blocker).
const DIG_WHY_MS = 30000
function digWhy(ctx, c, why) {
  const k = `${c.x},${c.y},${c.z}:${why}`, now = Date.now()
  const m = ctx.castleDigWhy || (ctx.castleDigWhy = new Map())
  if (now - (m.get(k) || 0) < DIG_WHY_MS) return
  if (m.size > 200) for (const [key, at] of m) if (now - at >= DIG_WHY_MS) m.delete(key)
  m.set(k, now)
  try { console.log(`castle dig skipped idx=${c.idx} kind=${c.kind} reason=${why}`) } catch (_) { /* log best-effort */ }
}
// The bridge digs the centre of the top face. From the dry bank a
// three-deep moat block can expose that face but not its centre.
function moatTop(bot, st, c) {
  const feet = bodyPos(bot)
  if (!st.fleetProject || st.phase !== 'complete' || process.env.BOT_BODY !== 'baritone' ||
      c.kind !== 'air' || upkeepKind(st, c) !== 'litter' || !feet || c.y !== st.site.y - 3 ||
      !bot.entity.onGround || bot.entity.isInWater || Math.floor(feet.y) !== st.site.y ||
      blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${c.x},${c.y},${c.z}`)?.kind !== 'dig') return false
  const p = new Vec3(c.x, c.y, c.z)
  const eye = feet.offset(0, bot.entity.eyeHeight ?? 1.62, 0)
  const ray = p.offset(0.5, 1, 0.5).minus(eye)
  if (ray.norm() > flat.EYE_REACH || !repairLanding(bot, feet.floored())) return false
  const b = bot.blockAt(p)
  if (b?.name !== 'dirt' || !stoneStance.fullBlock(b) || !AIR.has(bot.blockAt(p.offset(0, 1, 0))?.name)) return false
  try {
    const hit = bot.world?.raycast?.(eye, ray.normalize(), flat.EYE_REACH)
    return hit?.face === 1 && p.equals(hit.position)
  } catch (_) { return false }
}

// A sphere around suspended blocks may contain no walkable floor. For Gothic obstructions or on retry
// aim for loaded footing within sight, keeping the normal arrival and dig guards.
function obstructionLanding(bot, st, c) {
  if (!st.fleetProject) return null
  const deck = st.blueprintVersion === 200006 && (c.prep === 'obstruction' || (c.kind === 'planks' && nameAt(bot, c) === 'dirt'))
  const failure = st.blocked?.[bkey(st, c.idx)]
  if (!(deck && c.prep === 'obstruction') && failure?.why !== 'unreachable') return null
  if (!deck && c.prep !== 'obstruction') return null
  const feet = bodyPos(bot)
  // Across a roof gap the visible floor can be below a level target and outside GoalNear.
  const level = deck && c.prep === 'obstruction' && c.y === feet?.y
  if (!feet || (!level && c.y <= feet.y) || !bot.world?.raycast) return null
  // The closest visible roof tile can be directly overhead with no path up.
  const retry = deck && c.prep === 'obstruction' && failure?.why === 'unreachable' ? failure.tries || 0 : 0
  const stands = []
  for (let dy = 4; dy >= (deck ? -1 : 2); dy--) {
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        if (dx === 0 && dz === 0 && dy === -1) continue // never undermine the stand
        const p = new Vec3(c.x + dx, c.y - dy, c.z + dz)
        if (safeStoneStand(bot, p) && crownSight(bot, p.offset(0.5, 0, 0.5), c)) stands.push(p)
      }
    }
  }
  if (!stands.length) return null
  stands.sort((a, b) => feet.distanceTo(a) - feet.distanceTo(b))
  // Distance sorting changes after a detour. Rotation alone can repeat the failed tile.
  let best = stands[retry % stands.length]
  if (retry && failure.failedLanding === [best.x, best.y, best.z].join(',')) {
    best = stands[(retry + 1) % stands.length]
  }
  const goal = new goals.GoalBlock(best.x, best.y, best.z)
  if (deck && c.prep === 'obstruction') goal.obstructionIdx = c.idx
  return goal
}

function digCell(bot, ctx, st, c, now, approved = null) {
  const governed = st.fleetProject && capPermit.inspect(capPermit.read(bot, st), c, blockAtXYZ(bot, c.x, c.y, c.z))
  if (governed && !approved) { blockCell(ctx, st, c, governed.reason || 'guarded dispatch required', now); return }
  if (approved && !governed?.receipt) return
  const name = nameAt(bot, c)
  const tree = upkeepKind(st, c) === 'litter' && isTreeBlock(name)
  const treeSafe = () => !!treeVisit(ctx, st) &&
    crown.member(bot, ctx, st, treeVisit(ctx, st), new Vec3(c.x, c.y, c.z), true)
  if (tree && !treeSafe()) return
  const post = c.moatPost || (upkeepKind(st, c) === 'litter' && name?.endsWith('_planks'))
  if (post && !moatPost(bot, st, c.x, c.y, c.z, name)) return
  if (st.fleetProject && (name == null || done(bot, c))) { digWhy(ctx, c, name == null ? 'unreadable' : 'done'); return }
  const rk = c.kind === 'dig' ? bkey(st, c.idx) : null
  const r = rk && ctx.castleRedig ? ctx.castleRedig[rk] : null
  if (r && !AIR.has(name) && r.digs >= REDIG_MAX + r.blocks) {
    r.blocks++
    const e = st.blocked[rk] || (st.blocked[rk] = { tries: 0, until: 0 })
    e.tries = Math.max(e.tries, r.blocks - 1)
    blockCell(ctx, st, c, 'refilled', now)
    return
  }
  if (flat.isLiquidName(name)) { blockCell(ctx, st, c, 'liquid', now); return }
  // Our own placements count too: the executor's scaffolding (cobblestone
  // pillared into a landing cell on the rig) must clear like terrain.
  // placedByBot is session-only, so cobblestone (Movements' scaffold item)
  // in a castle cell clears by name too: after a restart the leftover
  // pillar's key is gone, and without the name rule it would read as a
  // foreign build and block its cell.
  // Apron litter (g0z.61) was judged ours by litterTargets (own or shape);
  // beds, castle cells and the trap rules still refuse in denyReason.
  let ours = ((c.kind === 'gate' || c.gateHead) && blueprint.matches('fence', name)) ||
    (c.kind === 'gate' && blueprint.matches('gate', name)) ||
    name === 'cobblestone' || bandId(st, c.idx) || upkeepKind(st, c) === 'fill'
  try { ours = ours || (ctx.placedByBot instanceof Set && ctx.placedByBot.has(`${c.x},${c.y},${c.z}`)) } catch (_) { /* name rule stands */ }
  // Air/dig cells (moat, keep-clear, prep logs) take any natural block —
  // ores and every NATURAL_SOLID (idkcraft-g0z.13: an ore in a moat cell
  // was kept forever and the castle never completed). flat's allowlist
  // stays narrow for its own shaving; place-cell occupants keep it (g0z.2).
  const natural = flat.isDiggable(name) || build.isReplaceable(name) || isTreeBlock(name) ||
    (clearing(c) && typeof name === 'string' && (NATURAL_SOLID.has(name) || name.endsWith('_ore')))
  // Unreadable (an unloaded chunk while far) is not a foreign build: it
  // falls through to the approach below, which loads the cell, and a cell
  // that never reads strikes 'unreadable' instead (g0z.22).
  // The footprint is ours (vmzq.40): a foreign blocker clears for the
  // castle step (util.castleClears), a box relocates with its contents.
  // The sill's natural ground is groundCell (castleProtects): only this dig
  // may swap it (lqgo).
  // h0lo.45: a fleet body cell clears a foreign footprint blocker too (prod: a
  // sweet_berry_bush retired the last moat cell kept-, castle stuck at N-1/N).
  // Fleet prep keeps its own clearance verdicts (fleetPrepChoice).
  const clear = { ...ctx, castleClear: c.clearance ? 'clearance' : !(st.fleetProject && c.prep), castleSill: !!c.sill, castleAnimalExit: c.animalExit && c }
  if ((!st.fleetProject || c.clearance) && name != null && RELOCATE.test(name) && castleClears({ ...ctx, castleClear: c.clearance ? 'clearance' : 'emptied' }, c, name)) { relocate(bot, ctx, st, c, name, now); return }
  // A cleared foreign block is carried and stowed nearby (stow); one at a time.
  // Ground soil/stone is spoil; anything else (a building log too) goes back.
  // h0lo.45: a fleet body cell's foreign blocker is restored the same way (best effort: a drop unlike the block is given up).
  if (c.reclaim && c.reclaim !== name) return
  const restore = !c.reclaim && (c.clearance || (st.fleetProject && !c.prep && !natural)) && name != null && !ours && !NATURAL_SOLID.has(name)
  if (restore && ctx.castleCarry) { blockCell(ctx, st, c, 'carrying', now); return }
  const dropName = restore && name === 'wall_torch' ? 'torch' : name
  // A slot for the drop, or it lies on the ground (same check as relocate).
  // A full pack is temporary. Do not retire a sound remodel tile while banking.
  if ((restore || c.reclaim) && require('./packroom').capacitySlots(bot) === 0 &&
      !bot.inventory.items().some(it => it.name === dropName && it.count < (it.stackSize || 64))) {
    if (restore) blockCell(ctx, st, c, `no-slot-${name}`, now)
    return
  }
  const footprintOnly = name != null && !ours && !natural
  if (footprintOnly && !castleClears(clear, c, name)) { blockCell(ctx, st, c, `kept-${name}`, now); return }
  // The doorway clears from the apron like the door places (rig: scaffold
  // in the doorway, dug from the inner stair step = walled below-feet).
  const ent = c.kind === 'door' ? doorStance(st, c) : null
  // Prep in reach (owner 2026-11-13): dig from where we stand, like a player
  // clearing the 3x3 around him, instead of a fresh walk per block.
  // Upkeep cells too (prod bot3: a fresh goal per in-reach litter cost a tick each).
  const bank = !approved && moatTop(bot, st, c)
  if (!approved && (c.prep || upkeepKind(st, c)) && (bank || inReach(bot, c)) && ctx.castleGoalIdx !== c.idx) {
    ctx.castleGoalIdx = c.idx
    try { bot.pathfinder.setGoal(null) } catch (_) { /* dig anyway */ }
  }
  // A route to the upper block can walk past a usable gallery stance.
  if (!approved && st.fleetProject && c.prep === 'obstruction' && ctx.castleGoalIdx === c.idx &&
      ctx.castleGoal && bot.pathfinder.goal === ctx.castleGoal && c.y > bodyPos(bot)?.y &&
      crownSight(bot, bodyPos(bot), c)) {
    bot.pathfinder.setGoal(null)
    return // wait for the body to stop before checking the dig guards
  }
  // A body pressed into a Gothic fence cannot start a distant dig route.
  // Use the repair walk's checked gate landings, one leg at a time.
  if (!approved && st.fleetProject && st.blueprintVersion === 200006 && c.prep &&
      !bot.entity.isInWater && !inReach(bot, c) && !(ctx.prepEntryRetry > now)) {
    const bp = bodyPos(bot)
    const to = bp && repairEntry(bot, ctx, st, bp, c, now)?.to
    if (to) {
      const idx = 'prep-entry:' + to
      if (approach(bot, ctx, { idx }, () => {
        const goal = new goals.GoalBlock(to.x, to.y, to.z)
        goal.tidyWalk = true
        goal.entryUntil = now + 12000
        body.claimBody(bot, ctx, ctx.body?.owner || 'work', { noEditWalk: true })
        return goal
      })) return
      if (bot.pathfinder.goal === ctx.castleGoal && now < ctx.castleGoal?.entryUntil && ctx.lastPathStatus !== 'noPath') return
      ctx.prepEntryRetry = now + 30000
    }
  }
  if (!approved && approach(bot, ctx, c, () => ent
    ? new goals.GoalBlock(ent.x, ent.y, ent.z)
    : moatBank(bot, c) || obstructionLanding(bot, st, c) || new goals.GoalNear(c.x, c.y, c.z, DIG_APPROACH))) return
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (moving) return
  // Self first: bot.players lists the bot too, so the player test alone
  // would strike our own stance on the cell (rig: standing on own scaffold).
  const ride = !approved && rideDown(bot, st, c, ctx)
  if (!ride && flat.threatenedSelf(bot, c.x, c.y, c.z)) { if (!approved) sidestep(bot, ctx, st, c, now); return }
  if (flat.threatenedByPlayer(othersOnly(bot), c.x, c.y, c.z)) { occupied(ctx, st, c, now); return }
  if (!approved && !bank && far(bot, ctx, st, c, flat.REACH_DIG, now)) return
  let b = null
  try { b = bot.blockAt(new Vec3(c.x, c.y, c.z)) } catch (_) { b = null }
  // Ours (above) passes the type rules like placedByBot does; the trap,
  // gravity, submerged and castle-block rules still apply.
  const k = `${c.x},${c.y},${c.z}`
  const dctx = ours ? { ...clear, placedByBot: new Set([k]) } : clear
  let deny = b ? denyReason(bot, b, dctx, approved && c) : 'unreadable'
  if (ride && deny === 'below-feet') deny = null
  if (deny) {
    if (b) logDeny(b, deny)
    // Stance rules (trap, gravity) change with the stance: step elsewhere,
    // since the approach goal is already satisfied where we stand (rig).
    if (!approved && (deny === 'below-feet' || deny === 'gravity')) sidestep(bot, ctx, st, c, now, deny)
    else strike(ctx, st, c, deny, now)
    return
  }
  // Harvest tool first (flat digFlight): stone by hand drops nothing,
  // and the spoil is kept — cobble counts for the castle (g0z.6).
  // Litter needs no drop: with no tool to be had it digs by hand (prod
  // bot3: fail:no-tool-cobblestone retired scaffold for want of a pick).
  // Prep cuts of natural terrain too (h0lo.16: a mountain site with no pick
  // to be had blocked every cut and placed nothing); the spoil is lost, the site clears.
  let bare = false
  const handOk = upkeepKind(st, c) === 'litter' || (c.prep && !footprintOnly && !restore)
  if (!toolPrep.ready(bot, ctx, st, b, () => { if (handOk) bare = true; else blockCell(ctx, st, c, `no-tool-${name}`, now) }) && !bare) { digWhy(ctx, c, 'tool-not-ready'); return }
  const tool = bare ? null : process.env.BOT_BODY === 'baritone' && toolPrep.requirement(b) ? bot.heldItem : harvestTool(bot, b)
  // Someone's block (vmzq.40) is never destroyed by hand: it waits for the tool.
  if (footprintOnly && !canHarvest(b, tool)) { blockCell(ctx, st, c, `no-tool-${name}`, now); return }
  const gen = stepGen(ctx)
  flight(ctx, 'digInFlight', c, async (token) => {
    try {
      if (tool) await bot.equip(tool, 'hand')
      const approvedReceipt = () => {
        if (!activeFlight(bot, ctx, st, token) || ctx.step !== 'castle' || !ctx.work || ctx.body?.owner !== 'work' ||
            ctx.lead || bot.isSleeping || bot.game.dimension !== st.dimension || stepGen(ctx) !== approved.gen || stepGen(ctx) !== gen) return null
        const bp = bodyPos(bot)
        const policy = capPermit.read(bot, st), access = accessRecord.snapshot(bot, st)
        if (!bp || policy?.signature !== approved.signature || access.error ||
            access.reserved.has(`${c.x},${c.y},${c.z}`) || !capFooting(bot, ctx, bp, access, policy) ||
            (approved.path && !approved.stand.equals(bp.floored())) || !capFace(bot, bp, c, approved.face)) return null
        const fresh = blockAtXYZ(bot, c.x, c.y, c.z)
        const cap = capPermit.inspect(policy, c, fresh)
        const guard = { ...ctx, castle: st, castleClear: false, castleSill: false, recovery: false }
        if (cap?.receipt !== approved.receipt || fresh?.stateId !== approved.state || fresh.stateId !== b.stateId ||
            fleetPrepDeny(bot, guard, c, fresh, false, cap) ||
            capSiteDeny(bot, guard, c, policy)) return null
        return cap.receipt
      }
      const sweeping = upkeepKind(st, c) === 'litter'
      const canDig = (st.fleetProject || post || tree || sweeping) && (() => {
        if (sweeping && playerAbove(bot, c.x, c.y, c.z, ride)) return false
        if ((post || tree) && (!activeFlight(bot, ctx, st, token) || ctx.castle !== st || stepGen(ctx) !== gen ||
            ctx.step !== 'castle' || !ctx.work || ctx.paused || (st.dimension && bot.game?.dimension !== st.dimension) ||
            nameAt(bot, c) !== name || (tree ? !treeSafe() : !moatPost(bot, st, c.x, c.y, c.z, name)))) return false
        if (!st.fleetProject) return true
        if (approved) return !!approvedReceipt() || (activeFlight(bot, ctx, st, token) && (digWhy(ctx, c, 'approved-rejected'), false))
        const no = (why) => { digWhy(ctx, c, why); return false }
        if (sweeping && carpeted(bot, c.x, c.y, c.z)) return no('carpeted')
        if (!activeFlight(bot, ctx, st, token)) return false // superseded, not a blocker
        if (accessRecord.protects(bot, st, c, !!c.prep && c.prep !== 'fill')) return no('access-protects')
        if (nameAt(bot, c) !== name) return no('changed')
        if (c.rug) {
          const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
          if (!looseRug(bot, st, c, w, d) || !displacedRugs(bot, st).some(p => p.x === c.x && p.y === c.y && p.z === c.z)) return no('rug-changed')
        }
        if (c.sweepName) {
          const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
          if (c.yard && !grounds.exposed(bot, c)) return no('yard-covered')
          if (name !== c.sweepName || (c.sweepStand && !inReach(bot, c)) || !isLitter(bot, ctx, st, c.x, c.y, c.z, w, d)) return no('scaffold-changed')
        }
        if (c.stair && (ctx.step !== 'castle' || stepGen(ctx) !== gen || !stairClear(bot, ctx, st, c))) return no('stair-changed')
        if (bank && !moatTop(bot, st, c)) return no('moat-face')
        if (done(bot, c)) return no('done')
        if (capPermit.inspect(capPermit.read(bot, st), c, blockAtXYZ(bot, c.x, c.y, c.z))) return no('cap-permit')
        if (ride && c.clearance && !rideDown(bot, st, c, ctx)) return no('landing-changed')
        if (c.clearance) return !flat.threatenedByPlayer(othersOnly(bot), c.x, c.y, c.z) || no('player-near')
        if (c.animalExit && (ctx.step !== 'castle' || !ctx.work || ctx.paused || stepGen(ctx) !== gen ||
            !animalExit(bot, st, ctx.castlePrep?.list || [])?.cuts.some(q => q.equals(c)))) return no('exit-changed')
        if (c.prep) return !fleetPrepDeny(bot, { ...clear, recovery: false }, c, blockAtXYZ(bot, c.x, c.y, c.z)) || no('prep-deny')
        return !flat.threatenedByPlayer(othersOnly(bot), c.x, c.y, c.z) || no('player-near')
      })
      if (canDig && !canDig()) return
      if (approved) {
        let dispatched = false
        const consume = () => {
          const receipt = approvedReceipt()
          if (!receipt || !capPermit.consume(receipt)) return false
          dispatched = true
          return true
        }
        await bot.dig(b, undefined, approved.face, canDig, { expectedStateId: b.stateId, dimension: st.dimension, consume })
        if (!dispatched || !AIR.has(nameAt(bot, c))) return
        console.log(`castle approved soil cap confirmed at ${c.x} ${c.y} ${c.z}`)
      } else await bot.dig(b, undefined, undefined, canDig)
      if (c.yard && activeFlight(bot, ctx, st, token)) {
        try {
          await grounds.plant(bot, st, c, () => activeFlight(bot, ctx, st, token) && stepGen(ctx) === gen)
        } catch (_) { /* optional planting cannot fail a completed cut */ }
      }
      if (activeFlight(bot, ctx, st, token)) {
        // Stairs relay (g0z.47): digging a mis-faced stair keeps the
        // wrong-facing strikes, so a placement bug blocks after STRIKES
        // instead of digging/relaying forever. Any other dig resets.
        const relay = (c.kind === 'stairs' || c.kind === 'gate') && c.face && blueprint.matches(c.kind, name)
        if (!relay) ctx.castleFails = null
        // A landed prep cut is progress for every stall clock (h0lo.16: a site that
        // levels for minutes read as standing idle, castle progress stays 0 in prep).
        if (c.prep && nameAt(bot, c) !== name) ctx.progressMarks = (ctx.progressMarks || 0) + 1
        // Peers can add supports faster than the prep worker clears them.
        // Count only confirmed, distinct cuts for this project's watchdog.
        if (st.fleetProject && st.phase === 'prep' && (c.prep === 'cut' || c.prep === 'log') &&
            !AIR.has(name) && AIR.has(nameAt(bot, c))) {
          if (ctx.castlePrepCuts?.project !== st) ctx.castlePrepCuts = { project: st, cells: new Set() }
          ctx.castlePrepCuts.cells.add(`${c.x},${c.y},${c.z}`)
        }
        if (c.animalExit && AIR.has(nameAt(bot, c))) {
          ctx.castlePrep.at = 0
          console.log(`castle opened step for ${c.animalExit} at ${c.x} ${c.y} ${c.z}`)
        }
        if (rk) {
          ctx.castleRedig = ctx.castleRedig || {}
          const n = ctx.castleRedig[rk] || (ctx.castleRedig[rk] = { digs: 0, blocks: 0 })
          n.digs++
        }
        if ((restore || c.reclaim) && name?.endsWith('_carpet')) {
          // Reuse loose carpet as furnishing stock. Restoring it like a
          // workstation creates a new outdoor carpet pile on every pass.
          ctx.castlePickup = { x: c.x, y: c.y, z: c.z, ticks: 0 }
          console.log(`castle reclaimed ${name} at ${c.x},${c.y},${c.z}`)
        } else if (restore && !ctx.castleCarry) {
          ctx.castleCarry = { name: dropName, items: [{ name: dropName, count: 1, box: true }], noBox: 0 }
          ctx.castlePickup = { x: c.x, y: c.y, z: c.z, ticks: 0 }
          console.log(`castle prep cleared ${name} at a required cell, restoring nearby`)
        } else if (!c.animalExit && spoilWalk(st, c) && !(c.prep && prepInReach(bot, ctx, c))) ctx.castlePickup = { x: c.x, y: c.y, z: c.z, ticks: 0 }
      }
    } catch (err) {
      if (approved) console.log(`castle soil cap unconfirmed at ${c.x} ${c.y} ${c.z}: ${err?.message || 'dig refused'}`)
      if (err?.code !== 'STALE_INTERACTION' && activeFlight(bot, ctx, st, token) && nameAt(bot, c) !== 'air' && (!st.fleetProject || !done(bot, c))) strike(ctx, st, c, 'dig-refused', Date.now())
    }
  })
}

// pathfinder.bestHarvestTool returns any pack item (lowest dig time), so
// the harvest check reads the block's own tool list (revmux 01).
function harvestTool(bot, b) {
  try { return typeof bot.pathfinder.bestHarvestTool === 'function' ? bot.pathfinder.bestHarvestTool(b) : null } catch (_) { return null }
}
function canHarvest(b, tool) {
  return !b.harvestTools || !!(tool && b.harvestTools[tool.type])
}

// Relocate (idkcraft-vmzq.40, owner rule: never lose items): a chest or
// barrel in a castle cell moves out. One flight empties it into
// the pack (all or nothing — what does not fit goes back and the cell stays
// a kept-<name> hole), digs it and walks onto the drop; stow() then places
// it outside the footprint and the door path and puts the contents back.
// ctx.castleCarry keeps the carried stacks out of castle material (usable).
// ponytail: carry is in-memory — a restart mid-move leaves the contents in
// the pack (kept, not lost, just no longer put back).
function relocate(bot, ctx, st, c, name, now) {
  if (ctx.castleCarry) { blockCell(ctx, st, c, 'carrying', now); return } // one box at a time
  if (approach(bot, ctx, c, () => new goals.GoalNear(c.x, c.y, c.z, DIG_APPROACH))) return
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (moving) return
  if (flat.threatenedSelf(bot, c.x, c.y, c.z)) { sidestep(bot, ctx, st, c, now); return }
  if (flat.threatenedByPlayer(othersOnly(bot), c.x, c.y, c.z)) { occupied(ctx, st, c, now); return }
  if (far(bot, ctx, st, c, flat.REACH_DIG, now)) return
  let b = null
  try { b = bot.blockAt(new Vec3(c.x, c.y, c.z)) } catch (_) { b = null }
  const deny = b ? denyReason(bot, b, { ...ctx, castleClear: c.clearance ? 'clearance' : 'emptied' }) : 'unreadable'
  if (deny) {
    if (b) logDeny(b, deny)
    if (deny === 'below-feet' || deny === 'gravity') sidestep(bot, ctx, st, c, now, deny)
    else strike(ctx, st, c, deny, now)
    return
  }
  if (!toolPrep.ready(bot, ctx, st, b, () => blockCell(ctx, st, c, `no-tool-${name}`, now))) return
  const tool = process.env.BOT_BODY === 'baritone' && toolPrep.requirement(b) ? bot.heldItem : harvestTool(bot, b)
  if (!canHarvest(b, tool)) { blockCell(ctx, st, c, `no-tool-${name}`, now); return }
  flight(ctx, 'digInFlight', c, async (token) => {
    let win = null
    let carry = null
    try {
      // A stop or a changed box during the awaits: put back, never dig (qxql.127.15 review).
      const current = () => { if (!activeFlight(bot, ctx, st, token) || nameAt(bot, c) !== name) throw new Error('superseded') }
      win = await bot.openContainer(b)
      current()
      carry = { name, items: [], noBox: 0, from: `${c.x},${c.y},${c.z}` }
      ctx.castleCarry = carry
      for (const it of win.containerItems()) {
        await win.withdraw(it.type, it.metadata, it.count)
        carry.items.push({ name: it.name, type: it.type, count: it.count })
      }
      if (win.containerItems().length) throw new Error('pack full')
      // A slot for the dug box itself, or it lies on the ground (revmux 01).
      const inv = bot.inventory
      if (typeof inv.emptySlotCount === 'function' && inv.emptySlotCount() < 1 &&
        !inv.items().some((it) => it.name === name && it.count < 64)) throw new Error('no slot for the box')
      win.close()
      win = null
      if (tool) await bot.equip(tool, 'hand')
      current()
      await bot.dig(b)
      carry.stacks = carry.items.length
      carry.items.push({ name, count: 1, box: true })
      console.log(`castle relocate ${c.x} ${c.y} ${c.z} ${name}: carrying ${carry.items.length - 1} stacks`)
      if (live(ctx, token)) {
        ctx.castleFails = null
        ctx.castlePickup = { x: c.x, y: c.y, z: c.z, ticks: 0 }
      }
    } catch (_) {
      // Not dug: everything goes back into the box it came from.
      try {
        if (carry && carry.items.length) {
          if (!win) win = await bot.openContainer(b)
          while (carry.items.length) {
            const it = carry.items[carry.items.length - 1]
            await win.deposit(it.type, null, it.count)
            carry.items.pop()
          }
        }
      } catch (_) { /* what did not go back stays carried, stow puts it down */ }
      if (carry && !carry.items.length && ctx.castleCarry === carry) ctx.castleCarry = null
      if (live(ctx, token)) blockCell(ctx, st, c, `kept-${name}`, Date.now())
    } finally {
      try { if (win) win.close() } catch (_) { /* closed */ }
    }
  })
}

// Door path (vmzq.40): the entrance's way out to the nearest site edge
// and 4 beyond, 2 to either side. Storage never sits on it (vmzq.39).
function onDoorPath(st, x, z) {
  try {
    const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
    const { x: sx, z: sz } = st.site
    const ent = entrance(st)
    const [reach, ox, oz] = [[ent.x - sx + 1, -1, 0], [sx + w - ent.x, 1, 0], [ent.z - sz + 1, 0, -1], [sz + d - ent.z, 0, 1]]
      .sort((a, b) => a[0] - b[0])[0]
    const along = (x - ent.x) * ox + (z - ent.z) * oz
    const lat = ox ? Math.abs(z - ent.z) : Math.abs(x - ent.x)
    return along >= 0 && along <= reach + 4 && lat <= 2
  } catch (_) {
    return false
  }
}
// Stow spot (vmzq.40): the nearest standable air cell 2..5 out of the site
// box, off the door path. Air above too: a chest lid needs it.
function stowSpot(bot, st, bad, name) {
  const bp = bodyPos(bot)
  if (!bp) return null
  const ok = (x, y, z) => {
    if (!AIR.has(nameAt(bot, { x, y, z })) || !AIR.has(nameAt(bot, { x, y: y + 1, z }))) return false
    let below = null
    try { below = bot.blockAt(new Vec3(x, y - 1, z)) } catch (_) { below = null }
    // An interactive support opens its GUI on the place click (vmzq.27).
    return !!below && below.boundingBox === 'block' && !flat.isLiquidName(below.name) && !isInteractRef(below.name)
  }
  // A bed takes two columns, its head toward the facing we cannot pick: all four sides free.
  const bed = /_bed$/.test(name || '')
  const room = (x, y, z) => ok(x, y, z) && (!bed || [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => ok(x + dx, y, z + dz)))
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const { x: sx, y: sy, z: sz } = st.site
  const onPath = (x, z) => onDoorPath(st, x, z)
  const y0 = Math.max(Math.floor(bp.y), sy)
  let best = null
  for (let r = 2; r <= 5; r++) {
    for (let x = sx - r; x <= sx + w - 1 + r; x++) {
      for (let z = sz - r; z <= sz + d - 1 + r; z++) {
        if (x > sx - r && x < sx + w - 1 + r && z > sz - r && z < sz + d - 1 + r) continue // ring r only
        if (onPath(x, z)) continue
        for (let y = y0 - 2; y <= y0 + 2; y++) {
          if (!room(x, y, z)) continue
          if (bad && bad.has(`${x},${y},${z}`)) continue
          const dist = Math.hypot(x + 0.5 - bp.x, y - bp.y, z + 0.5 - bp.z)
          if (!best || dist < best.dist) best = { x, y, z, dist }
        }
      }
    }
    if (best) return { x: best.x, y: best.y, z: best.z }
  }
  return null
}

// Put the carried box down (vmzq.40): owns the tick while it walks/places.
// When it cannot (the drop was never picked up, no spot, 9 failed puts)
// the carry ends: the contents stay in the pack — kept, not put back —
// and are ordinary pack items from then on (a stuck reserve would stall
// the castle on material it holds, revmux 01).
const STOW_FAILS = 3
function stow(bot, ctx, st, now) {
  const cr = ctx.castleCarry
  const giveUp = (why) => {
    if (ctx.castleCarry === cr) ctx.castleCarry = null
    ledger(cr.placedAt || '-', cr.short ? 'partial' : 'no', why)
    try { bot.chat(blueprint.say(bot._tickerCtx?.castle?.blueprintVersion, `castle: ${why} the ${cr.name}, keeping its contents in my pack`)) } catch (_) { /* chat best-effort */ }
  }
  // h0lo.23: every moved box ends in one auditable line (where from, where to, what went back).
  const ledger = (to, refilled, why = '') => {
    if (cr.from) console.log(`castle restore ledger ${cr.name} from=${cr.from} to=${to} stacks=${cr.stacks ?? '-'} refilled=${refilled}${why ? ` why=${why.replace(/\s+/g, '-')}` : ''}`)
  }
  let box = null
  // Not a box: a cleared fleet prep blocker (bed, planks, ...) put back nearby.
  const boxed = RELOCATE.test(cr.name)
  try {
    const inv = bot.inventory.items() || []
    box = inv.find((it) => it && it.name === cr.name) || (boxed && inv.find((it) => it && RELOCATE.test(it.name)))
  } catch (_) { box = null }
  // pickup() ran first and is over; the server's pickup may lag a tick or two.
  // A box already standing at the spot (placed, deposit failed) still counts.
  const standing = (n) => boxed ? RELOCATE.test(n || '') : n === cr.name
  const placed = cr.at && standing(nameAt(bot, cr.at))
  if (!box && !placed) { if (++cr.noBox > STOW_FAILS) giveUp('lost the drop of'); return false }
  if (!cr.bad) cr.bad = new Set()
  if (!cr.at) cr.at = stowSpot(bot, st, cr.bad, cr.name)
  if (!cr.at) { giveUp('no spot outside for'); return false }
  const c = { idx: 'stow', kind: 'stow', ...cr.at }
  const p = new Vec3(c.x, c.y, c.z)
  if (approach(bot, ctx, c, () => new goals.GoalPlaceBlock(p, bot.world, { range: build.PLACE_RANGE }))) return true
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (moving) return true
  const fail = () => {
    cr.fails = (cr.fails || 0) + 1
    ctx.castleGoalIdx = -1
    if (cr.fails % STOW_FAILS === 0 && cr.at) { cr.bad.add(`${cr.at.x},${cr.at.y},${cr.at.z}`); cr.at = null } // try another spot
    if (cr.fails >= STOW_FAILS * 3) giveUp('could not put down')
  }
  const bp = bodyPos(bot)
  if (!bp || Math.hypot(bp.x - (c.x + 0.5), (bp.y + 1.6) - (c.y + 0.5), bp.z - (c.z + 0.5)) > build.PLACE_REACH) { fail(); return true }
  flight(ctx, 'placeInFlight', c, async () => {
    let win = null
    try {
      if (!standing(nameAt(bot, c))) {
        const below = bot.blockAt(new Vec3(c.x, c.y - 1, c.z))
        await bot.equip(box, 'hand')
        await bot.placeBlock(below, new Vec3(0, 1, 0))
      }
      if (!boxed) {
        if (!standing(nameAt(bot, c))) throw new Error('not placed')
        if (ctx.castleCarry === cr) ctx.castleCarry = null
        console.log(`castle restored ${cr.name} outside the castle`)
        return
      }
      if (standing(nameAt(bot, c))) cr.placedAt = `${c.x},${c.y},${c.z}`
      win = await bot.openContainer(bot.blockAt(p))
      for (const it of cr.items.slice()) {
        if (it.box) continue
        // What the pack still holds of it: a stack spent meanwhile must not
        // block the rest on every retry.
        let have = 0
        for (const s of bot.inventory.items() || []) if (s && s.type === it.type) have += s.count
        if (Math.min(have, it.count) > 0) await win.deposit(it.type, null, Math.min(have, it.count))
        cr.short = (cr.short || 0) + Math.max(0, it.count - have)
        cr.items.splice(cr.items.indexOf(it), 1)
      }
      if (ctx.castleCarry === cr) ctx.castleCarry = null
      ledger(`${c.x},${c.y},${c.z}`, cr.short ? `partial short=${cr.short}` : 'yes')
      try { bot.chat(blueprint.say(bot._tickerCtx?.castle?.blueprintVersion, `castle: moved the ${cr.name} out of the castle to ${c.x} ${c.y} ${c.z}, contents kept`)) } catch (_) { /* chat best-effort */ }
    } catch (_) {
      fail()
    } finally {
      try { if (win) win.close() } catch (_) { /* closed */ }
    }
  })
  return true
}

// Spoil pickup (g0z.6, flat's shave-pickup pattern): after a moat dig, walk
// onto the drop so it lands in the inventory. A drop 2+ above the feet
// would need a tower, one out of dig reach is stale (the bot left between
// ticks) — both left. True while the walk owns the tick.
// ponytail: the drop is assumed at the dug cell (moat digs: it is); a drop
// that rolled away stays as litter after PICKUP_TICKS.
const PICKUP_TICKS = 6
// Moat digs only, and never a cell under a planned block (revmux 01 core-1):
// the dug cell itself is then the standable node GoalNear(.., 1) needs. A
// bridge column under the deck has none (A* would dig one), and a place
// cell's occupant dig would walk the body into the cell it lays next.
function crownSight(bot, feet, c) {
  try {
    const eye = feet.offset(0, 1.62, 0)
    const target = new Vec3(c.x, c.y, c.z)
    const ray = target.offset(0.5, 0.5, 0.5).minus(eye)
    return ray.norm() <= flat.REACH_DIG - 0.5 &&
      target.equals(bot.world.raycast(eye, ray.normalize(), flat.REACH_DIG)?.position || {})
  } catch (_) { return false }
}

function inReach(bot, c) {
  const bp = bodyPos(bot)
  if ((c.crown || c.sweepName) && bot.world?.raycast) return crownSight(bot, bp, c)
  return !!bp && Math.hypot(bp.x - c.x - 0.5, bp.y + 1.6 - c.y - 0.5, bp.z - c.z - 0.5) <= flat.REACH_DIG - 0.5
}
// shortcut: spoil left while more prep is in reach is picked up only when the
// bot walks over it or digs its last reachable cell; add a sweep if fills starve.
function prepInReach(bot, ctx, c) {
  const list = ctx.castlePrep && ctx.castlePrep.list
  return !!list && list.some((o) => o !== c && o.prep === 'cut' && inReach(bot, o) && !done(bot, o))
}
function spoilWalk(st, c) {
  if (c.kind !== 'dig' && c.prep !== 'cut') return false // prep cut spoil is castle stone/filler too (g0z.16)
  const above = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${c.x},${c.y + 1},${c.z}`)
  return !(above && blueprint.isPlaceTarget(above.kind))
}
function pickup(bot, ctx) {
  const p = ctx.castlePickup
  const bp = bodyPos(bot)
  const far = bp && Math.hypot(bp.x - p.x - 0.5, bp.z - p.z - 0.5) > flat.REACH_DIG
  if (!bp || far || p.y - Math.floor(bp.y) >= 2 || ++p.ticks > PICKUP_TICKS) { ctx.castlePickup = null; return false }
  if (p.ticks === 1) {
    try {
      ctx.castleGoal = new goals.GoalNear(p.x, p.y, p.z, 1)
      ctx.castleGoalIdx = -1
      setCastleWalk(bot, ctx, p.y < ctx.castle.site.y)
    } catch (_) { ctx.castlePickup = null; return false }
    return true
  }
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* treat as arrived */ }
  if (!moving) ctx.castlePickup = null
  return moving
}

// Castle guard for the pathfinder (every executor): laid castle blocks are
// never break candidates, and scaffolding anywhere on the site costs +100
// per block (rig: A* pillared in the interior and the doorway instead of
// taking the stairs — litter, and a scaffolded doorway sealed the tower;
// the epic's reach invariant exists so the bot never pillars). Reads
// ctx.castle live, so a site change or a cleared order needs no re-key;
// re-installed when Movements is replaced. ponytail: the place term is a
// cost (the lib has no place veto); a site whose stance needs a pillar
// still pillars, the reach invariant keeps that off the plan.
const STUCK_BREAK_COST = 40 // per laid cell a stuck path breaks: a long detour still wins
const SITE_TOP = 16 // crenellation dy 13 + headroom
// Far walk (vmzq.17): work() failed no-<kind> on the empty kit before
// approach(), so a step 500 blocks off never walked to the site. Past this
// range a material-short cell walks to itself (running, never failed); on
// site it fails and castlefetch fetches.
const SITE_WALK_DIST = 32
const FLEET_ROUTE_STILL_TICKS = 3
// XZ distance from the body to the site footprint (0 on it), null unknown.
// Also the task clock's far-walk progress signal (vmzq.35).
function siteDist(bot, st) {
  const bp = bodyPos(bot)
  if (!bp || !st || !st.site) return null
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  return Math.hypot(Math.max(st.site.x - bp.x, 0, bp.x - (st.site.x + w)), Math.max(st.site.z - bp.z, 0, bp.z - (st.site.z + d)))
}
function guardCastle(bot, ctx) {
  try {
    const mov = bot && bot.pathfinder && bot.pathfinder.movements
    // g0z.63: a castleless bot (swarm, V2) installs too — the apron of every
    // known castle (memory.refreshKnownCastles) vetoes its scaffolding.
    const known = ctx && (ctx.castle || (Array.isArray(ctx.knownCastles) && ctx.knownCastles.length))
    if (!known || !mov ||!Array.isArray(mov.exclusionAreasBreak) || !Array.isArray(mov.exclusionAreasPlace)) return
    if (ctx.castleGuardMov === mov && mov.exclusionAreasBreak.includes(ctx.castleGuardFn) &&
      mov.exclusionAreasPlace.includes(ctx.castlePlaceFn)) return
    for (const m of new Set([ctx.castleGuardMov, mov])) {
      if (m && Array.isArray(m.exclusionAreasBreak)) m.exclusionAreasBreak = m.exclusionAreasBreak.filter((f) => f !== ctx.castleGuardFn)
      if (m && Array.isArray(m.exclusionAreasPlace)) m.exclusionAreasPlace = m.exclusionAreasPlace.filter((f) => f !== ctx.castlePlaceFn)
    }
    // A peer's laid cells (idkcraft-pjsl): a castleless, swarm or visiting
    // bot's A* read a peer's floor/fence as empty ground and tunnelled it
    // for transit — the place side already guards every known apron
    // (g0z.63), the break side only knew the own project. castleProtects
    // and yardDigBan are pure in the state, so they read a peer state.
    const peerLaid = (block) => blueprint.anyCastle(ctx, (c, own) => {
      if (own || !c) return false
      try { return castleProtects(c, block.position, block.name) } catch (_) { return false }
    }) != null
    const peerYard = (block) => blueprint.anyCastle(ctx, (c, own) => {
      if (own || !c) return false
      try { return yardDigBan(c, block.position, block.name) } catch (_) { return false }
    }) != null
    const fn = (block) => {
      try {
        if (!block) return 0
        // Stuck window (enclosed.js stuckDeny, castlefetch noPath): laid cells
        // break (99 < the lib's 100 veto); guardStep below prices them high.
        const open = ctx.ownBreakUntil > Date.now()
        if (ctx.castle && castleProtects(ctx.castle, block.position, block.name)) return open ? 0 : 100
        if (peerLaid(block)) return open ? 0 : 100
        // The castle step's own walks (g0z.44 revmux 01 body-2, 02 core-1):
        // prep cuts and cell approaches dig as before — but not a borrower
        // (fight, lead, a reflex), whose A* stays out of the yard like
        // every other executor's.
        if (ctx.step === 'castle' && !borrowedGoal(bot, ctx)) return 0
        // Own scaffold/litter in the yard is not the owner's ground: a
        // pillar the bot climbed (dirt/stone) would otherwise wall its A* in.
        if (ctx.castle && yardDigBan(ctx.castle, block.position, block.name)) return isOwnPlaced(ctx, block) ? 0 : 100
        return peerYard(block) ? 100 : 0
      } catch (_) { return 0 }
    }
    const placeFn = (block) => {
      try {
        const st = ctx.castle
        const q = block && block.position
        if (!q) return 0
        if (access.nearTarget(ctx, q)) return 0 // access build (reach.js)
        if (blueprint.inCastleApron(ctx, q)) return 100 // g0z.63: any known castle's apron
        if (!st || !st.site) return 0
        const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
        const dx = q.x - st.site.x
        const dy = q.y - st.site.y
        const dz = q.z - st.site.z
        // Fence ring (g0z.44): the fence sits on the box edge, so the cell
        // just outside it took scaffolding at cost 0 — a foothold over the
        // fence. The yard ring (the box grown by 1) vetoes too.
        if (!(dx >= 0 && dx < w && dz >= 0 && dz < d)) return blueprint.yardRing(st, q) ? 100 : 0
        // Stuck window: scaffold inside the band may pillar/bridge to a cell (litter sweep clears it).
        if (dy >= 0 && dy <= blueprint.siteTop(st.blueprintVersion)) return ctx.ownBreakUntil > Date.now() ? 0 : 100
        // Moat pits (vmzq.54): dig cells sit below the site level, so the
        // band above missed them and A* towered dirt back into the pit it
        // climbed out of (prod livelock 1613/1722). 100 vetoes the tower
        // (getMoveUp drops cost > 100); a step place is a cost only.
        const c = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at.get(`${q.x},${q.y},${q.z}`)
        return c && c.kind === 'dig' ? 100 : 0
      } catch (_) { return 0 }
    }
    // Break is a gate only in the lib; the price of a laid cell rides the step term.
    const stepFn = (block) => {
      try {
        if (!(ctx.ownBreakUntil > Date.now()) || !block || block.boundingBox !== 'block') return 0
        return (ctx.castle && castleProtects(ctx.castle, block.position, block.name)) || peerLaid(block) ? STUCK_BREAK_COST : 0
      } catch (_) { return 0 }
    }
    if (Array.isArray(mov.exclusionAreasStep)) {
      for (const m of new Set([ctx.castleGuardMov, mov])) if (m && Array.isArray(m.exclusionAreasStep)) m.exclusionAreasStep = m.exclusionAreasStep.filter((f) => f !== ctx.castleStepFn)
      mov.exclusionAreasStep.push(stepFn)
      ctx.castleStepFn = stepFn
    }
    mov.exclusionAreasBreak.push(fn)
    mov.exclusionAreasPlace.push(placeFn)
    ctx.castleGuardFn = fn
    ctx.castlePlaceFn = placeFn
    ctx.castleGuardMov = mov
  } catch (_) { /* best-effort: util.protectedReason still guards digs */ }
}

// Builder batch (idkcraft-neuc.54): on the Baritone body (bot.buildCells
// present) the plain-cube place kinds (stone/planks/frame/fence/torch) go
// to BuilderProcess in one call per batch. Stairs and doors keep the faced
// per-cell path (placeStairs/placeFaced), dig/air/prep/decor cells keep
// theirs — they never enter the schematic. The complete-phase repair is
// this same re-issue: pick() still surfaces missing place cells one by one
// after 'complete', and the first eligible one re-issues the schematic for
// all of them, so sfmk's "repair on return" needs no cadence code.
const CASTLE_BUILDER_KINDS = new Set(['stone', 'planks', 'frame', 'torch'])
function builderKind(kind) {
  return CASTLE_BUILDER_KINDS.has(kind) || stripeKind(kind)
}
const CASTLE_BUILDER_BATCH = 256
const FLEET_CANDIDATES = 12
// Fences stay on the per-cell path (core-6): Baritone compares full block
// state, and a connected fence ring never matches the default schematic
// state — the builder would break/re-lay (or refuse) it forever. Plain
// cubes only here, like the bead's RISKS ask.
// Per-cell names (idkcraft-cu1a): the mod's starvation is exact-name, so
// one name for the whole batch (the FIRST stack — prod: andesite x3 ahead
// of the owner's cobble x512) starved after 3 cells with 500 on hand.
// Each name gets at most its count, biggest stack first, and the kind's
// total stops at usable() so the reserve is never batched.
function heldStacks(bot, kind, budget, ctx) {
  const want = ITEM[kind]
  const by = {}
  try {
    for (const it of bot.inventory.items() || []) {
      if (it && typeof it.name === 'string' && it.count > 0 && want && want(it.name)) by[it.name] = (by[it.name] | 0) + it.count
    }
    // The owner's relocated stacks (vmzq.40) never get names.
    for (const it of (ctx && ctx.castleCarry && ctx.castleCarry.items) || []) {
      if (by[it.name]) by[it.name] = Math.max(0, by[it.name] - it.count)
    }
  } catch (_) { /* no inventory: no item */ }
  // h0lo.74: a lighthouse lays its stripe colours (white stone, red planks) first.
  const tower = !!ctx?.castle && blueprint.isLighthouse(ctx.castle.blueprintVersion)
  const pref = (n) => tower ? materialPreference(kind, n) : 0
  const q = Object.entries(by).map(([name, left]) => ({ name, left })).sort((a, b) => pref(b.name) - pref(a.name) || b.left - a.left)
  return { q, budget }
}
function takeName(h, used, kind, permitted) {
  const spent = Object.entries(used).reduce((n, [name, count]) => n + (ITEM[kind](name) ? count : 0), 0)
  if (spent >= h.budget) return null
  while (h.q.length && h.q[0].left <= (used[h.q[0].name] || 0)) h.q.shift()
  if (!h.q.length) return null
  const name = h.q[0].name
  if (permitted && !permitted(name)) return null
  used[name] = (used[name] || 0) + 1
  return name
}
function castleBuilderCells(bot, ctx, st, fleetRank) {
  try {
    if (!st || !st.site || st.phase === 'prep') return null
    const { cells, at } = blueprint.absPlan(st.site, st.rot | 0, st.blueprintVersion)
    const blocked = st.blocked || {}
    const now = Date.now()
    const held = {}
    const used = {}
    const fleet = fleetRank !== undefined
    const batched = new Set()
    const out = []
    // Bottom-up (idkcraft-synq): plan order interleaves tower tops ahead
    // of their stand floors (dy14 stone idx~1039 before dy2 walls idx~1193
    // and dy8-11 planks floors idx~1460+), so a plan-ordered batch asks
    // Baritone for cells whose floor is still unlaid — and possibly unheld,
    // hence never in the same batch. The layers skip, the same cells miss
    // every pass (build-miss), and the 90 s watchdog stalls the whole
    // batch. Select lowest-first, like the tower's own lay order.
    // Sort before the candidate cap: opposite walls can alternate in plan
    // order, with the next block at our feet hundreds of indices later.
    const pos = fleet && st.blueprintVersion === 200006 && bodyPos(bot)
    const distance = c => {
      if (!pos) return 0
      if (c.idx === st.fleetCell) return -1
      return (c.x + 0.5 - pos.x) ** 2 + (c.z + 0.5 - pos.z) ** 2
    }
    const order = cells.map((c, i) => i)
      .filter(i => !fleet || (builderKind(cells[i].kind) && rank(cells[i]) === fleetRank))
      .sort((a, b) => cells[a].y - cells[b].y || distance(cells[a]) - distance(cells[b]) || a - b)
    const gate = stairGateY(bot, ctx, st, cells)
    for (const i of order) {
      const c = cells[i]
      if (out.length >= (fleet ? FLEET_CANDIDATES : CASTLE_BUILDER_BATCH)) break
      if (fleet && out.length && c.y !== out[0].y) break
      if (!builderKind(c.kind) || c.prep) continue
      if (placementDeferred(bot, c) || leadStripeRepair(bot, st, c)) continue
      if (fleet && (!openForPlace(bot, c) || !supported(bot, c))) continue
      if (done(bot, c)) continue
      const b = blocked[bkey(st, c.idx)]
      if (b && (b.retired || b.until > now || b.wide || b.why === 'build-miss-wide')) continue // a wide hole is per-cell only (why survives a restart)
      if (stairGated(c, gate)) continue // flight unlaid, no stairs: out of reach
      if (lavaNear(bot, c)) continue // the per-cell path holds it (why=lava); the batch never lays it into the fire
      // Stand-floor gate (idkcraft-synq): a cell whose plan cell below is
      // an unlaid place target that is NOT itself in this batch (unheld
      // kind, or blocked/backing off) stays out — batching it can only end
      // in a skipped layer and a strike. It falls through to the per-cell
      // path, which names the missing floor (failed:no-<kind> fetch word)
      // instead of wedging the builder; once the floor lays, the cell
      // batches. Below-supports are only ever stone/planks/frame (never
      // door/stairs), so no deferral deadlock.
      const below = missingPlanFloor(bot, at, c, st)
      if (below && !batched.has(below.idx)) continue
      if (fleet) {
        // These are alternatives for ONE placement: every candidate needs
        // real support and any available item above reserve can pay for it.
        if (usable(bot, c.kind, ctx) > 0) out.push(c)
        continue
      }
      // Held kinds only: an unheld kind falls through to work()'s material
      // path (failed:no-<kind>) so castlefetch fetches it as today.
      if (held[c.kind] === undefined) held[c.kind] = heldStacks(bot, c.kind, usable(bot, c.kind, ctx), ctx)
      const permitted = stripeKind(c.kind) ? (name) => !stripeBurns(name) || !fireRiskNear(bot, c) : null
      const block = takeName(held[c.kind], used, c.kind, permitted)
      if (!block) continue
      batched.add(c.idx)
      out.push({ x: c.x, y: c.y, z: c.z, kind: c.kind, idx: c.idx, block })
    }
    if (out.length === 0) return null
    return { origin: { x: st.site.x, y: st.site.y, z: st.site.z }, cells: out }
  } catch (_) {
    return null
  }
}
// Same-block rule for the schematic (core-8): the quarry yields granite /
// diorite / andesite as often as cobble, and usable(stone) counts them —
// a cobblestone cell with only deepslate on hand is starved, not wedged.
function castleSame(want, have) {
  if (want === have) return true
  if (typeof want !== 'string' || typeof have !== 'string') return false
  if (blueprint.isStone(want) && blueprint.isStone(have)) return true
  for (const suffix of ['_planks', '_fence', '_log']) {
    if (want.endsWith(suffix) && have.endsWith(suffix)) return true
  }
  return false
}
const BATCH_OFF_MS = 10 * 60 * 1000 // per-cell spell after a builder stall
// A competing step invalidates the batch generation and loses the bridge's
// stall verdict. Leave one poll after the last growth deadline, even when
// the bridge sends no path diagnostics. A stale flight cannot hold forever.
function batchPending(bot, ctx, now = Date.now()) {
  const build = bot._build
  if (ctx.step !== 'castle' || !ctx.castleBuildFlight || !build || build.preempted) return false
  const { STALL_MS, WATCH_MS } = require('../bridge/build')
  const age = now - build.grownAt
  return age >= 0 && age <= STALL_MS + WATCH_MS
}

function castleBuilderBatch(bot, ctx, st, c) {
  if (st.fleetProject) return false
  if (ctx.castleBuildFlight) return true
  if (typeof ctx.castleBatchOff === 'number' && Date.now() < ctx.castleBatchOff) return false
  if (!c || clearing(c) || c.prep || c.sill || !builderKind(c.kind)) return false
  const batch = castleBuilderCells(bot, ctx, st)
  if (!batch) return false
  ctx.castleBuildFlight = true
  const gen = stepGen(ctx) // stale batches must not fail a newer step (core-5)
  const forbid = [...new Set(batch.cells.map((o) => o.block))]
  const name = `castle@${st.site.x},${st.site.z}`
  const flightCells = batch.cells
  const observeBatch = () => {
    for (const o of flightCells) if (done(bot, o)) retry.landed(bot, o, nameAt(bot, o))
  }
  // Fire line (r185): batch composition the stall watchdog cannot see —
  // the next failed:build-stall reads back what this batch held.
  try {
    const kinds = {}
    for (const o of flightCells) kinds[o.kind] = (kinds[o.kind] | 0) + 1
    const first = flightCells[0]
    console.log(`castle builder ${name}: ${flightCells.length} cells (${Object.entries(kinds).map(([k, n]) => `${k}x${n}`).join(',')}) first=${first.x},${first.y},${first.z}`)
  } catch (_) { /* fire line best-effort */ }
  const settleFail = (reason) => {
    ctx.castleBuildFlight = false
    if (gen === stepGen(ctx)) st.status = reason
    stepFailed(ctx, reason, gen)
  }
  // Strike-back (core-3, round-2 core-1): still-missing cells with
  // material on hand were attempted and refused. Counted PER CELL in
  // st.batchStrikes — the shared strike() keeps one counter for the last
  // idx only, so two refused cells would reset each other forever. At
  // STRIKES the cell enters the usual backoff/retire machinery instead of
  // re-batching forever. Starved misses fetch, never strike.
  // Synq core-1 (revmux 02/03): strike only the layer Baritone was on.
  // The builder lays bottom-up inside the batch, so the lowest unfinished
  // batch layer is the one it attempted; higher layers — even with their
  // floors long laid — are collateral of the stall and must not burn the
  // one-shot build-miss ladder. On the build-stall path, the lowest unfinished
  // layer was attempted, so undone cells on lowY strike even if material
  // was spent to 0 during flight. On the final-with-named-held resolve path,
  // starved cells (usable <= 0) never strike. A batch-wide
  // wedge (more than a handful striking at once — a wedged body or a cold
  // cache refuses every cell alike) is not cell-specific evidence either:
  // it falls back to the ordinary backoff ladder under a distinct why, so
  // a transient cannot permanently retire a whole course, while a truly
  // dead layer still retires through it.
  let starvedKind = null // set by strikeMisses: a kind the pack ran out of
  const strikeMisses = (opts = {}) => {
    const starvedToo = opts.starvedToo !== false
    try {
      if (!st.batchStrikes || typeof st.batchStrikes !== 'object') st.batchStrikes = {}
      const now = Date.now()
      let lowY = Infinity
      for (const o of flightCells) {
        if (done(bot, o)) { delete st.batchStrikes[bkey(st, o.idx)]; continue }
        if (o.y < lowY) lowY = o.y
      }
      const set = []
      // Material budget per kind (prod 2026-11-15 bot3: planks=few, 4307
      // build-miss-wide on cells the pack could never fill): only as many
      // cells as the pack can fill (plus what flight spent, starvedToo) are
      // refusals; the rest is a material shortfall -> no-<kind>, never a hole.
      const budget = {}
      let short = null
      for (const o of flightCells) {
        if (done(bot, o)) continue
        if (o.y !== lowY) continue
        if (!(o.kind in budget)) budget[o.kind] = usable(bot, o.kind, ctx) + (starvedToo ? 1 : 0)
        if (budget[o.kind] <= 0) { short = short || o.kind; continue }
        budget[o.kind]--
        set.push(o)
      }
      if (short) starvedKind = short
      if (set.length > STRIKE_WIDE_CAP) {
        // A batch-wide wedge (owner 2026-11-13, prod bot3: 40/44 path calcs
        // failed on grass-topped plank cells) hands the castle to the
        // per-cell dig+place path for a while instead of re-batching.
        ctx.castleBatchOff = now + BATCH_OFF_MS
        try { console.log(`castle builder ${name}: wedged, per-cell for ${BATCH_OFF_MS / 60000} min`) } catch (_) { /* log best-effort */ }
        for (const o of set) {
          delete st.batchStrikes[bkey(st, o.idx)]
          blockCell(ctx, st, o, 'build-miss-wide', now)
        }
        return true
      }
      for (const o of set) {
        retry.failed(bot, o)
        const k = bkey(st, o.idx)
        const n = (st.batchStrikes[k] = (st.batchStrikes[k] | 0) + 1)
        if (n >= STRIKES) {
          delete st.batchStrikes[k]
          blockCell(ctx, st, o, 'build-miss', now)
        }
      }
    } catch (_) { /* strike-back best-effort */ }
  }
  try {
    bot.buildCells(name, batch.origin, flightCells.map((o) => ({
      dx: o.x - st.site.x, dy: o.y - st.site.y, dz: o.z - st.site.z, block: o.block,
    })), { forbid, isSame: castleSame }).then(
      (res) => {
        ctx.castleBuildFlight = false
        // Placed growth resets suspicion (revmux 03 core-1): strikes count
        // CONSECUTIVE no-progress refusals — a batch that laid anything
        // proves the builder is reaching its layer, so old strikes drop
        // and only this batch's misses strike below.
        if (res && typeof res.placed === 'number' && res.placed > 0 &&
          st.batchStrikes && typeof st.batchStrikes === 'object') {
          for (const k of Object.keys(st.batchStrikes)) delete st.batchStrikes[k]
        }
        // A starved resolve fetches more material and retries the whole
        // batch — it never strikes (round-2 core-2): the misses were not
        // attempted, and a stale preemption must not poison live cells.
        // Only a fresh-gen watchdog stall (attempted, refused) strikes.
        if (gen !== stepGen(ctx)) return
        observeBatch()
        // Missing kinds re-read from the world: whatever is still not
        // done names the fetch word, like work()'s material path.
        let miss = null
        try {
          miss = flightCells.find((o) => !done(bot, o))
        } catch (_) {
          miss = flightCells[0] || null
        }
        // Starved with the kind still usable (cu1a): the named stacks ran
        // out but other variants remain — re-batch next tick with fresh
        // names; only an empty kind is the fetch word. A final that left
        // cells missing with their exact name still held was refused, not
        // starved: strike them so they back off instead of re-firing.
        if (miss && usable(bot, miss.kind, ctx) > 0) {
          const named = new Set()
          try { for (const it of bot.inventory.items() || []) if (it && it.count > 0) named.add(it.name) } catch (_) { /* none */ }
          if (flightCells.some((o) => !done(bot, o) && named.has(o.block))) strikeMisses({ starvedToo: false })
          return
        }
        if (miss) settleFail(`no-${miss.kind}`)
      },
      (err) => {
        // Preempted (round-3 core-2): the step keeps running and re-batches;
        // never a strike nor a fetch word for material the pack holds.
        if (err && err.message === 'build-preempted') {
          ctx.castleBuildFlight = false
          return
        }
        if (err && err.message === 'build-stall' && gen === stepGen(ctx)) {
          observeBatch()
          // Growth reset (codex P2 on PR #631): the watchdog fires 90 s
          // after the LAST placement, so a rejected batch may still have
          // laid cells. Strikes count consecutive no-progress refusals —
          // any cell this batch placed clears the stale suspicion before
          // this batch's misses strike below.
          const grew = flightCells.some((o) => { try { return done(bot, o) } catch (_) { return false } })
          if (grew && st.batchStrikes && typeof st.batchStrikes === 'object') {
            for (const k of Object.keys(st.batchStrikes)) delete st.batchStrikes[k]
          }
          // Wedged -> per-cell spell: keep the castle step running on the
          // dig+place path instead of failing it to explore/fun.
          if (strikeMisses()) { ctx.castleBuildFlight = false; return }
          // Starved cells are the fetch word (castlefetch -> acquire), not holes.
          if (starvedKind) { console.log(`castle builder ${name}: short of ${starvedKind}, fetching`); settleFail(`no-${starvedKind}`); return }
          // A batch that laid cells then stalled on its unreachable rest
          // (prod 2026-11-14: 10 build-stalls/30 min on y78-79 wall-top planks
          // after a growing batch, each failing the castle into equip/gather):
          // the lowest stuck layer is struck above, so re-batch next tick; the
          // strike ladder backs the stuck cells off and the layers above lay.
          if (grew) { ctx.castleBuildFlight = false; return }
          // Torch-only stall (prod 2026-11-14: 2 unreachable torches held the
          // castle 6+ min and failed it into equip): torches defer, the rest lays.
          const left = flightCells.filter((o) => { try { return !done(bot, o) } catch (_) { return true } })
          if (left.length && left.every((o) => o.kind === 'torch')) {
            const now = Date.now()
            for (const o of left) blockCell(ctx, st, o, 'torch-stall', now)
            ctx.castleBuildFlight = false
            return
          }
          // Pathless stall (prod 2026-11-15 bot3: 1 plank 1 block from the
          // feet, builder nopath, failed:build-stall x9/h): the per-cell path
          // places from where it stands against any solid face (placeCell),
          // else approaches; its far()/no-ref strikes retire what never lays.
          if (err.nopath) {
            ctx.castleBatchOff = Date.now() + BATCH_OFF_MS
            try { console.log(`castle builder ${name}: nopath, per-cell for ${BATCH_OFF_MS / 60000} min`) } catch (_) { /* log best-effort */ }
            ctx.castleBuildFlight = false
            return
          }
        }
        settleFail(err && err.message === 'build-stall' ? 'build-stall' : 'build-failed')
      },
    )
  } catch (_) {
    ctx.castleBuildFlight = false
    return false
  }
  return true
}

// One tick on one cell (plan or prep): material check, budget, then place
// into an open cell or dig a wrong occupant.
// Litter or fill, whichever the latched upkeep target is, else the nearer.
function pickUpkeep(bot, ctx, lit, fill) {
  if (!lit || !fill) return lit || fill
  const u = ctx && ctx.castleUpkeep
  const rl = inReach(bot, lit), rf = inReach(bot, fill)
  if (rl !== rf) return rl ? lit : fill // the stand's batch before any walk
  if (u && u.idx === fill.idx) return fill
  if (u && u.idx === lit.idx) return lit
  const bp = bodyPos(bot)
  if (!bp) return lit
  const d = (o) => (o.x + 0.5 - bp.x) ** 2 + (o.y + 0.5 - bp.y) ** 2 + (o.z + 0.5 - bp.z) ** 2
  return d(fill) < d(lit) ? fill : lit
}
// Upkeep outcome log: litter/fill cells say ok when done, fail on a strike.
function upkeepKind(st, c) {
  if (!c || !Number.isInteger(c.idx) || c.idx < LITTER_BOX_BASE) return null
  if (c.idx < fillBase(st) || bandId(st, c.idx)) return 'litter'
  return c.idx < blueprint.DECOR_BASE ? 'fill' : null
}
const UPKEEP_OK_MAX = 3
// Throughput (prod bot3: action=castle most of the hour, 33 oks): every
// UPKEEP_RATE_MS one line says where the upkeep ticks went — work = ticks on
// a cell in reach, walk = ticks on one out of reach, stuck = nothing workable.
const UPKEEP_RATE_MS = 10 * 60 * 1000
// what=null only flushes (prod bot3: upkeep events came in one burst, then
// plan-cell ticks never called in again, so the 10-min line never printed).
function upkeepRate(ctx, what, now = Date.now()) {
  if (!what && !ctx.castleUpkeepRate) return
  const r = ctx.castleUpkeepRate || (ctx.castleUpkeepRate = { since: now, ok: 0, fail: 0, work: 0, walk: 0, stuck: 0 })
  if (what) r[what]++
  if (now - r.since < UPKEEP_RATE_MS) return
  console.log(`castle upkeep rate ok=${r.ok} fail=${r.fail} ticks=${r.work + r.walk + r.stuck} work=${r.work} walk=${r.walk} stuck=${r.stuck} min=${Math.round((now - r.since) / 60000)}`)
  ctx.castleUpkeepRate = null
}
function upkeepLog(ctx, st, c, result) {
  const kind = upkeepKind(st, c)
  if (kind) console.log(`castle upkeep kind=${kind} cell=${c.x},${c.y},${c.z} result=${result}${c.stair ? ' spiral' : ''}${c.lining ? ` moat=${c.lining}` : ''}`)
  if (kind) upkeepRate(ctx, result === 'ok' ? 'ok' : 'fail')
  if (kind === 'litter') access.done(ctx, c, result)
  if (kind === 'litter' && st.fleetProject && st.blueprintVersion === 200006 &&
      c.y > st.site.y + 5 && /^fail:(unreachable|stance)\b/.test(result)) {
    ctx.castleHighRetry = { project: st, until: Date.now() + 60000 }
  }
  if (kind && result === 'ok') ctx.progressMarks = (ctx.progressMarks || 0) + 1 // generic stall clock (task.js)
  // Flip-flop guard: a cell upkeep "fixes" UPKEEP_OK_MAX times is being
  // undone by something (its own other rule, a player, a mob): retire it.
  if (kind && result === 'ok') {
    if (st.fleetProject && (blueprint.isLighthouse(st.blueprintVersion) || (st.blueprintVersion === 200006 && kind === 'litter'))) ctx.castleRepairIdle = null
    maintenanceProgress(ctx, st, Date.now(), c)
    const oks = ctx.castleUpkeepOks || (ctx.castleUpkeepOks = {})
    const k = `${c.x},${c.y},${c.z}`
    if ((oks[k] = (oks[k] || 0) + 1) >= UPKEEP_OK_MAX) {
      const bk = bkey(st, c.idx)
      st.blocked = st.blocked || {}
      st.blocked[bk] = { ...(st.blocked[bk] || { tries: 0, until: 0 }), retired: true, retiredAt: Date.now(), why: 'flipflop' }
      console.log(`castle upkeep kind=${kind} cell=${k} retired flipflop`)
    }
  }
  if (ctx.castleUpkeep && ctx.castleUpkeep.idx === c.idx) ctx.castleUpkeep = null
}
// Upkeep stupor guard (owner 2026-11-17, prod bot3: nothing above y73 ever
// logged — the walk to a high target never ended, so far() never struck):
// a target the body got no block closer to in UPKEEP_STALL_MS strikes
// 'unreachable' (LITTER_MAX_TRIES retires it) and the next one is picked.
const UPKEEP_STALL_MS = 45000 // was 90 s (x3 on the ladder): a dead target held the tick for minutes
const UPKEEP_YIELD_MS = 15000
// Any other listed upkeep cell (litter or fill) neither backing off nor retired.
function otherUpkeepOpen(ctx, st, c, now) {
  const bl = st.blocked || {}
  const l = ctx.castleLitter, f = ctx.castleFill
  for (const list of [l && (l.pend || l.list), f && f.list]) {
    for (const o of Array.isArray(list) ? list : []) {
      if (!o || o.idx === c.idx) continue
      const b = bl[bkey(st, o.idx)]
      if (!b || (!b.retired && !(b.until > now))) return true
    }
  }
  return false
}
function upkeepDone(bot, ctx, st, now = Date.now(), c = null) {
  const u = ctx.castleUpkeep
  if (!u) return false
  const gone = upkeepKind(st, u) === 'litter' ? AIR.has(nameAt(bot, u) || '') : done(bot, u)
  if (gone) { upkeepLog(ctx, st, u, 'ok'); ctx.castleUpkeepWatch = null; return false }
  const bp = bodyPos(bot)
  if (!bp || !c || c.idx !== u.idx) return false // only the target being worked
  const d = Math.hypot(bp.x - (u.x + 0.5), bp.y + 1.6 - (u.y + 0.5), bp.z - (u.z + 0.5))
  const w = ctx.castleUpkeepWatch
  if (!w || w.idx !== u.idx || d < w.best - 1 || ctx.castleFlight) { ctx.castleUpkeepWatch = { idx: u.idx, best: Math.min(d, w && w.idx === u.idx ? w.best : Infinity), since: now }; return false }
  // The far() dig/step ladder is slow on purpose: give it room before the stall strike.
  const ladder = ctx.castleFar && ctx.castleFar.idx === u.idx && (ctx.castleFar.dig || ctx.castleFar.step || ctx.castleFar.build)
  // Another workable cell open: a dead target yields in UPKEEP_YIELD_MS, not 45 s+.
  // h0lo.92 (prod bot5: the access build reached its goal, the cell in reach, then
  // 30 s with no dig and no goal until the idle guard failed the step no-target):
  // in reach needs no ladder, so a cell that is not cut yields fast under its own why
  // ('unreachable' in reach re-opens at once, h0lo.44) and the sweep moves on.
  const near = inReach(bot, u)
  w.nearAt = near ? (w.nearAt ?? now) : null // the short clock starts on entering reach
  const stall = near || (otherUpkeepOpen(ctx, st, u, now) && !ladder && !lastTry(st, u)) ? UPKEEP_YIELD_MS : (ladder ? 3 : 1) * UPKEEP_STALL_MS
  if (now - (near ? w.nearAt : w.since) < stall) return false
  ctx.castleUpkeepWatch = null
  strikeNote(u, near ? 'stall-in-reach' : ladder ? 'stall-ladder' : 'stall', d)
  try { bot.pathfinder.setGoal(null) } catch (_) { /* goal best-effort */ }
  blockCell(ctx, st, u, near ? 'in-reach-stall' : 'unreachable', now)
  return true
}
// Top-down column (owner 2026-11-17): standing on a litter pillar, dig the
// block under the feet and drop one block onto the next — never a fall.
function rideDown(bot, st, c, ctx) {
  if (c.clearance && c.prep === 'obstruction' && st.fleetProject && st.phase === 'prep' && st.blueprintVersion === 200006 &&
      c.y === st.site.y + 3 && c.reclaim?.endsWith('_planks')) {
    // The last old ceiling tile can be isolated above grade. A four-block
    // descent costs one HP. Require a healthy, grounded worker over known floor.
    const p = bodyPos(bot)
    if (!p || !bot.entity.onGround || !(bot.health >= 16) || p.y !== c.y + 1 ||
        Math.abs(p.x - c.x - 0.5) > 0.3 || Math.abs(p.z - c.z - 0.5) > 0.3) return false
    for (const [dx, dz] of SIDESTEPS) {
      if (blockAtXYZ(bot, c.x + dx, c.y, c.z + dz)?.name !== 'air') return false
    }
    for (let y = st.site.y; y < c.y; y++) {
      if (blockAtXYZ(bot, c.x, y, c.z)?.name !== 'air') return false
    }
    return ['stone', 'dirt', 'grass_block', 'cobblestone'].includes(blockAtXYZ(bot, c.x, st.site.y - 1, c.z)?.name)
  }
  if (upkeepKind(st, c) !== 'litter') return false
  const bp = bodyPos(bot)
  if (!bp || Math.floor(bp.x) !== c.x || Math.floor(bp.z) !== c.z || Math.floor(bp.y) - 1 !== c.y) return false
  // B5 repeatedly rebuilt its escape column and rode it back into the pit.
  // Use the ordinary sidestep for a second cut from directly above.
  if (st.fleetProject && st.blueprintVersion === 200006 && ctx.castleUpkeepOks?.[`${c.x},${c.y},${c.z}`]) return false
  const b = blockAtXYZ(bot, c.x, c.y - 1, c.z)
  return !!b && b.boundingBox === 'block' && !flat.isLiquidName(b.name)
}

function startFleetSiteWalk(bot, ctx, st, dest, pos, gen, apron = false) {
  const goal = new goals.GoalNearXZ(dest.x, dest.z, 8)
  ctx.fleetCastleWalk = { project: st, gen, goal, pos: { ...pos }, still: 0, apron }
  body.claimBody(bot, ctx, ctx.body?.owner || 'work', { fleetSiteWalk: true })
  ctx.castleGoalIdx = -1
  approach(bot, ctx, { idx: 'far:fleet' }, () => goal)
}

// Keep the site's walk across local cell choices. A peer can complete
// the original cell while this body is still walking to the footprint.
function fleetSiteWalk(bot, ctx, st, c, sd) {
  const pf = bot.pathfinder
  const gen = stepGen(ctx)
  const walk = ctx.fleetCastleWalk
  const pos = bodyPos(bot)
  if (!walk || walk.project !== st || walk.gen !== gen || walk.goal !== pf.goal) {
    startFleetSiteWalk(bot, ctx, st, c, pos, gen)
    return
  }
  // Baritone keeps the Goal object after a terminal noPath. Its bridge
  // ignores old goal IDs, and a fresh setGoal clears the terminal status.
  if (pf.isMoving() || ctx.lastPathStatus !== 'noPath' ||
      Math.hypot(pos.x - walk.pos.x, pos.y - walk.pos.y, pos.z - walk.pos.z) > build.CELL_PROGRESS) {
    walk.still = 0
    walk.pos = { ...pos }
    return
  }
  if (++walk.still < FLEET_ROUTE_STILL_TICKS) return
  const where = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
  const detail = `castle site route noPath from=${where} goal=${walk.goal.x},${walk.goal.z} footprintDist=${sd.toFixed(1)}`
  if (!walk.apron) {
    const e = entrance(st)
    const below = blockAtXYZ(bot, e.x, e.y - 1, e.z)
    if ((walk.goal.x !== e.x || walk.goal.z !== e.z) &&
        below?.boundingBox === 'block' && !flat.isLiquidName(below.name) &&
        AIR.has(nameAt(bot, e)) && AIR.has(nameAt(bot, { ...e, y: e.y + 1 })) &&
        !flat.cellOccupied(bot, e.x, e.y, e.z)) {
      console.log(`${detail} action=apron`)
      startFleetSiteWalk(bot, ctx, st, e, pos, gen, true)
      return
    }
  }
  pf.setGoal(null)
  ctx.castleGoal = null
  ctx.castleGoalIdx = -1
  ctx.fleetCastleWalk = null
  st.status = 'site route blocked; waiting to retry'
  console.log(`${detail} action=backoff`)
  stepFailed(ctx, 'castle-site-route', gen)
}

function stopStoneWalk(bot, ctx, why = 'cleared') {
  const walk = ctx.fleetCastleWalk
  if (walk?.stone == null) return
  // h0lo.17: every relocate end is logged, including clears from other branches (the former silent ends).
  if (walk.relocate) console.log(`castle relocate-stance ${why === 'arrived' ? 'arrived' : `stopped reason=${why}`} side=${walk.relocate}`)
  walk.release?.()
  if (walk.goal === bot.pathfinder.goal) bot.pathfinder.setGoal(null)
  if (ctx.castleGoal === walk.goal) ctx.castleGoal = null
  ctx.fleetCastleWalk = null
  body.claimBody(bot, ctx, ctx.body?.owner || 'work')
}

function blockSignature(bot, p) {
  const b = bot.blockAt(p)
  return b?.stateId ?? b?.name
}

function bedDepartureAllowed(bot, ctx, st) {
  return require('./packroom').ordinaryStorageWork(ctx) && (!ctx.body || ctx.body.owner === 'work') &&
    !st.quarryEntrance && !ctx.temporaryEgressGoal && !ctx.retreat && !ctx.inShelter && !ctx.breath &&
    !(ctx.home?.ownerRequestedBuild && !ctx.home.built) && !bot.isSleeping && !ctx.sleepInFlight && !bot.currentWindow &&
    !bot.targetDigBlock && !ctx.digInFlight && !ctx.placeInFlight && !ctx.castleBuildFlight &&
    !ctx.castleFetchInFlight && !ctx.eatInFlight && !ctx.equipInFlight && !ctx.craftInFlight && !ctx.stockpileInFlight
}

function continuingDeparture(bot, ctx, st, choice, now) {
  const w = ctx.fleetCastleWalk
  const p = bodyPos(bot), to = w.goal
  if (w.project !== st || w.gen !== stepGen(ctx) || ctx.step !== (w.supply ? 'castlefetch' : 'castle') || !ctx.work || ctx.paused || ctx.lead ||
      ctx.body?.owner !== 'work' || bot.isSleeping || to !== bot.pathfinder.goal || now >= w.until ||
      (w.bedDeparture && !bedDepartureAllowed(bot, ctx, st)) ||
      (w.wallUse && !choice?.wallUse) ||
      (now - w.since > 1000 && !bot.pathfinder.isMoving() && ctx.lastPathStatus === 'noPath')) return false
  if (!p || (bot.entity.onGround === true && Math.abs(p.y - to.y) < 0.02 && p.floored().equals(to))) return false
  if (bot.entity.onGround === true && p.floored().equals(w.from.floored()) && !choice?.departure && !w.requested) return false
  if (p.y < to.y - 0.02 || p.y > w.from.y + 0.02 ||
      ['x', 'z'].some(k => p[k] < Math.min(w.from[k], to[k] + 0.5) - 0.3 || p[k] > Math.max(w.from[k], to[k] + 0.5) + 0.3)) return false
  const destination = new Vec3(to.x, to.y, to.z)
  return blockSignature(bot, w.from.floored()) === w.contact && blockSignature(bot, destination.offset(0, -1, 0)) === w.floor &&
    !!projectDeparture(bot, ctx, accessRecord.snapshot(bot, st), capPermit.read(bot, st), w, !!w.bedSupport)
}

function arrivedDeparture(bot, ctx, st, w) {
  const p = bodyPos(bot)
  return p && bot.entity.onGround === true && Math.abs(p.y - w.goal.y) < 0.02 && p.floored().equals(w.goal) &&
    w.goal === bot.pathfinder.goal && blockSignature(bot, p.floored().offset(0, -1, 0)) === w.floor &&
    !!projectDeparture(bot, ctx, accessRecord.snapshot(bot, st), capPermit.read(bot, st), w, !!w.bedSupport)
}

// A projected quarry entrance may fund this one no-edit move. Only the
// quarry executor at the actual grounded entrance can start a mining trip.
function supplyDeparture(bot, ctx, supply) {
  const st = ctx.castle, now = Date.now(), w = ctx.fleetCastleWalk
  const to = supply.offer.departure
  if (w) {
    if (w.supply !== supply || w.project !== st || w.gen !== stepGen(ctx)) return 'blocked'
    if (continuingDeparture(bot, ctx, st, { departure: to }, now)) return 'moving'
    const arrived = arrivedDeparture(bot, ctx, st, w)
    stopStoneWalk(bot, ctx)
    return arrived ? 'arrived' : 'blocked'
  }
  const fresh = projectDeparture(bot, ctx, accessRecord.snapshot(bot, st), capPermit.read(bot, st))
  if (!fresh?.equals(to) || fresh.edgeSupport?.grass !== to.edgeSupport?.grass ||
      fresh.edgeSupport?.floor !== to.edgeSupport?.floor || (to.edgeSupport && !to.edgeSupport.p.equals(fresh.edgeSupport.p))) return 'blocked'
  walkFromSupport(bot, ctx, st, fresh, now)
  if (!ctx.fleetCastleWalk) return 'blocked'
  ctx.fleetCastleWalk.supply = supply
  return 'moving'
}

function walkFromSupport(bot, ctx, st, to, now, bedDeparture = false, wallUse = null) {
  if (!ctx.work || ctx.paused || ctx.lead || ctx.body?.owner !== 'work' || bot.isSleeping || bot.entity.onGround !== true ||
      bot.currentWindow || bot.targetDigBlock || ctx.digInFlight || ctx.placeInFlight ||
      (bedDeparture && (bot.pathfinder.goal || !bedDepartureAllowed(bot, ctx, st))) ||
      (bot.pathfinder.goal && bot.pathfinder.goal !== ctx.castleGoal && bot.pathfinder.isMoving())) return
  const from = bodyPos(bot).clone(), goal = new goals.GoalBlock(to.x, to.y, to.z)
  ctx.fleetCastleWalk = { departure: true, bedDeparture, project: st, gen: stepGen(ctx), stone: -1, goal, from,
    contact: blockSignature(bot, from.floored()), edgeSupport: to.edgeSupport, bedSupport: to.bedSupport,
    floor: blockSignature(bot, to.offset(0, -1, 0)), since: now, until: now + 4000, wallUse }
  ctx.castleGoal = goal
  body.claimBody(bot, ctx, 'work', { fleetSiteWalk: true, egressWalk: true })
  bot.pathfinder.setGoal(goal)
  if (bedDeparture) console.log('castle: stepping off a grounded bed')
}

// relocate-stance (h0lo.8): one bounded no-edit walk to another side of the
// site. The side is spent on start, so a fruitless recheck offers the next one.
function relocateWalk(bot, ctx, st, r, now) {
  if (!ctx.work || ctx.paused || ctx.lead || ctx.body?.owner !== 'work' || bot.isSleeping || bot.entity.onGround !== true ||
      bot.currentWindow || bot.targetDigBlock || ctx.digInFlight || ctx.placeInFlight ||
      (bot.pathfinder.goal && bot.pathfinder.goal !== ctx.castleGoal && bot.pathfinder.isMoving())) return
  ctx.castleRelocate?.tried.add(r.side)
  const goal = new goals.GoalBlock(r.to.x, r.to.y, r.to.z)
  ctx.fleetCastleWalk = { relocate: r.side, project: st, gen: stepGen(ctx), stone: -1, goal, since: now, until: now + RELOCATE_WALK_MS }
  ctx.castleGoal = goal
  body.claimBody(bot, ctx, 'work', { fleetSiteWalk: true, egressWalk: true })
  bot.pathfinder.setGoal(goal)
  console.log(`castle relocate-stance start side=${r.side} component=${r.size} gain=${r.gain} cost=${r.cost}`)
}

// The reason the relocate walk ends now, or null while it continues (h0lo.17: every stop logs its cause).
function relocateEnd(bot, ctx, st, w, now) {
  const p = bodyPos(bot)
  if (w.project !== st || w.gen !== stepGen(ctx) || ctx.step !== 'castle') return 'gen'
  if (!ctx.work || ctx.paused || ctx.lead || ctx.body?.owner !== 'work' || bot.isSleeping || !p) return 'preempted'
  if (w.goal !== bot.pathfinder.goal) return 'goal-taken'
  if (now >= w.until) return 'timeout'
  if (now - w.since > 1000 && !bot.pathfinder.isMoving() && ctx.lastPathStatus === 'noPath') return 'noPath'
  return bot.entity.onGround === true && p.floored().equals(w.goal) ? 'arrived' : null
}

const CAP_WAYPOINT_MS = 12000
const CAP_APPROACH_MS = 150000

const capGrounded = (bot, pos) => bot.entity.onGround === true && Math.abs(pos.y - Math.floor(pos.y)) < 0.02

function capFooting(bot, ctx, pos, access, policy) {
  return capGrounded(bot, pos) && capWalkOpen(bot, ctx, pos.floored(), access, policy)
}

function capArrival(bot, ctx, st, local, now) {
  const pos = bodyPos(bot), pf = bot.pathfinder
  const walk = ctx.fleetCastleWalk
  if (!pos || !ctx.work || ctx.paused || ctx.lead || ctx.body?.owner !== 'work' || bot.isSleeping ||
      ctx.step !== 'castle' || bot.game.dimension !== st.dimension || local.gen !== stepGen(ctx)) return null
  if (walk?.stone != null && walk.goal !== pf.goal) { stopStoneWalk(bot, ctx); return null }
  if (pf.goal && pf.goal !== ctx.castleGoal && pf.isMoving()) return null
  const access = accessRecord.snapshot(bot, st), policy = capPermit.read(bot, st)
  if (access.error || policy?.signature !== local.signature || access.reserved.has(`${local.cell.x},${local.cell.y},${local.cell.z}`)) {
    stopStoneWalk(bot, ctx)
    return null
  }
  const pinned = walk?.cap
  const current = pinned?.cell.idx === local.cell.idx && pinned.signature === local.signature &&
    pinned.state === local.state && pinned.path === local.path && pinned.gen === local.gen ? walk : null
  const feet = pos.floored(), path = local.path
  const grounded = capFooting(bot, ctx, pos, access, policy)
  const fail = () => {
    stopStoneWalk(bot, ctx)
    ctx.castlePrep.capRetry = { idx: local.cell.idx, until: now + OCC_WAIT_MS }
    if (ctx.castlePrep.capRoute) ctx.castlePrep.capRoute.stoneWalkArea = null
    return null
  }
  const end = current?.end ?? now + CAP_APPROACH_MS
  if (now >= end) return fail()
  let index = current?.index ?? 0
  let rejoin = current?.rejoin
  let next = local.stand
  if (path) {
    const from = path[index], waypoint = path[index + 1]
    if (!capPathOpen(bot, ctx, path, index, access, policy)) return fail()
    if (grounded && waypoint?.equals(feet)) {
      index++
      rejoin = null
    } else if (current && capGrounded(bot, pos) && waypoint && from.y === waypoint.y + 1 && feet.y === waypoint.y &&
        feet.x === 2 * waypoint.x - from.x && feet.z === 2 * waypoint.z - from.z) {
      // Native pathing can coast one lower cell past a downhill waypoint.
      // Rejoin a verified dry route from the observed landing. The landing
      // can be collision-empty short grass, never a work stance or goal.
      if (grounded && path[index + 2]?.equals(feet)) index += 2
      else {
        const originSafe = placementWalkStand(bot, ctx, access, policy, policy)
        rejoin ||= Object.assign(feet, { floor: blockSignature(bot, feet.offset(0, -1, 0)) })
        if (!rejoin.equals(feet) || !capPathOpen(bot, ctx, [rejoin, waypoint], 0, access, policy, originSafe)) return fail()
      }
    } else if (!from.equals(feet)) {
      // A one-block ascent/descent can momentarily floor to the other Y.
      if (!current || !waypoint || now >= current.until ||
          ![from, waypoint].some(p => p.x === feet.x && p.z === feet.z && Math.abs(p.y - pos.y) <= 1.02)) return fail()
      return null
    }
    next = path[index + 1]
    if (!next && !grounded) return current && now >= current.until ? fail() : null
  }
  if (grounded && (!path || !next)) {
    const face = capFace(bot, pos, local.cell)
    if (face) {
      stopStoneWalk(bot, ctx)
      return face
    }
  }
  if (!next) return fail()
  if (current && index === current.index && rejoin === current.rejoin &&
      current.goal.x === next.x && current.goal.y === next.y && current.goal.z === next.z) {
    return now >= current.until || (!pf.isMoving() && ctx.lastPathStatus === 'noPath') ? fail() : null
  }
  if (path && !grounded && !rejoin) return null
  const goal = new goals.GoalBlock(next.x, next.y, next.z)
  ctx.fleetCastleWalk = { project: st, goal, gen: local.gen, stone: local.cell.idx, cap: local, index, rejoin, end, until: now + CAP_WAYPOINT_MS }
  body.claimBody(bot, ctx, 'work', { fleetSiteWalk: true })
  ctx.castleGoal = goal
  pf.setGoal(goal)
  return null
}

function rememberStoneStand(ctx, st, local, now, failedWalk = false) {
  const prior = (ctx.hiddenStoneStands || []).filter(h => h.project === st && h.until > now)
  ctx.hiddenStoneStands = [...prior.slice(-31), {
    failedWalk, project: st, cell: local.cell.idx, support: local.side?.support.idx, stand: local.stand, until: now + 180000
  }]
}

function safeFleetArrival(bot, ctx, st, local, now) {
  const c = local.cell
  const p = bodyPos(bot)
  const feet = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  const walk = ctx.fleetCastleWalk
  if (walk?.stone != null && walk.goal !== bot.pathfinder.goal) { stopStoneWalk(bot, ctx); return }
  if (bot.pathfinder.goal && bot.pathfinder.goal !== ctx.castleGoal && bot.pathfinder.isMoving()) return
  const rooted = local.rootedFooting
  const frame = c.kind === 'frame'
  const masonry = local.side?.masonry
  const guarded = rooted || frame || local.naturalStand || masonry
  const recheck = guarded || !!local.approach
  const access = recheck && accessRecord.snapshot(bot, st), permit = recheck && capPermit.read(bot, st), estates = {}
  if ((rooted && !rootedPlankReady(bot, ctx, st, local, permit, access, estates)) ||
      (frame && !frameStandReady(bot, ctx, local, permit, access, estates))) {
    if (walk?.stone === c.idx) stopStoneWalk(bot, ctx)
    return
  }
  const ready = (!local.standAllowed || local.standAllowed(feet)) && (!local.woodSpace || local.woodSpace(feet)) && (!local.side || deckWalkOpen(local.reserved, feet)) && seesIndependent(bot, p, local) &&
    (!(frame || masonry) || (bot.entity.onGround === true && local.stand.equals(feet))) &&
    (rooted ? bot.entity.onGround === true && local.stand.equals(feet) : local.naturalStand
      ? bot.entity.onGround === true && local.stand.equals(feet) && naturalConstructionStand(bot, ctx, st, feet, access, permit, estates, masonry)
      : independentStoneStand(bot, st, c, feet, local.prepColumns))
  if (!ready) {
    const stand = local.stand
    const continuing = walk?.stone === c.idx && walk.goal === bot.pathfinder.goal && walk.gen === stepGen(ctx) &&
      walk.goal.x === stand.x && walk.goal.y === stand.y && walk.goal.z === stand.z
    if (continuing && bot.entity.onGround === false && bot.pathfinder.isMoving() && now < walk.until) return
    if (recheck) {
      // The new route may start on non-air foliage only after physical
      // contact with a full floor. Keep the existing dry-air route policy
      // for an unsettled body and do not interrupt a native jump in flight.
      const grounded = bot.entity.onGround === true && p.y - feet.y < 0.01
      const walkable = grounded ? constructionWalkStand(bot, ctx, access, permit, estates)
        : placementWalkStand(bot, ctx, access, permit, estates)
      const safe = masonry ? sideStoneTransit(bot, ctx, access, permit, estates)
        : guarded ? (b, q) => walkable(b, q) && deckWalkOpen(access.reserved, q) : walkable
      if (!local.approach || (guarded && bot.entity.onGround !== true) || !stoneStance.routeClear(bot, local.approach, p, stand, safe)) {
        if (masonry && ctx.castlePrep?.sideStoneTerrain) ctx.castlePrep.sideStoneTerrain.stoneWalkArea = null
        if (walk?.stone === c.idx) stopStoneWalk(bot, ctx)
        return
      }
    }
    if (continuing) {
      if (masonry && stand.equals(feet) && !bot.pathfinder.isMoving() && !seesIndependent(bot, p, local)) {
        rememberStoneStand(ctx, st, local, now)
        stopStoneWalk(bot, ctx, 'side face hidden')
        return
      }
      if ((bot.pathfinder.isMoving() || ctx.lastPathStatus !== 'noPath') && now < walk.until) return
      stopStoneWalk(bot, ctx)
      blockCell(ctx, st, c, 'no safe route', now)
      return
    }
    // Native goals can finish at opposite edges of adjacent tiles without
    // ever exposing a usable face. Yield briefly without spending a strike.
    if (c.kind === 'stone') {
      const prev = ctx.stoneApproaches
      // A trip to the far fence split three failed walks across 185 seconds.
      const recent = prev?.project === st ? prev.moves.filter(m => now - m.at < 240000) : []
      const key = `${c.idx}@${stand.x},${stand.y},${stand.z}`
      if (recent.filter(m => m.key === key).length >= 2) {
        stopStoneWalk(bot, ctx)
        // A different click face cannot change the path to this voxel.
        rememberStoneStand(ctx, st, local, now, true)
        pauseCell(ctx, st, c, now, 'repeated stance', 60000)
        console.log(`castle stance retry cell=${c.x},${c.y},${c.z} goal=${key}`)
        ctx.stoneApproaches.moves = recent.filter(m => m.key !== key)
        return
      }
      ctx.stoneApproaches = { project: st, moves: [...recent.slice(-11), { key, at: now }] }
    }
    const goal = new goals.GoalBlock(stand.x, stand.y, stand.z)
    ctx.fleetCastleWalk = { project: st, goal, gen: stepGen(ctx), stone: c.idx, until: now + UPKEEP_STALL_MS }
    if (masonry) ctx.fleetCastleWalk.sideStone = local
    body.claimBody(bot, ctx, ctx.body?.owner || 'work', { fleetSiteWalk: true })
    ctx.castleGoal = goal
    bot.pathfinder.setGoal(goal)
    return
  }
  if (ctx.stoneApproaches?.project === st) {
    ctx.stoneApproaches.moves = ctx.stoneApproaches.moves.filter(m => !m.key.startsWith(`${c.idx}@`))
  }
  stopStoneWalk(bot, ctx)
  return true
}

// A native block goal ends anywhere inside the voxel. From that actual
// eye, a neighboring wall may hide only the center of the support face.
function topCursorAtArrival(bot, ctx, st, local) {
  const walk = ctx.fleetCastleWalk, c = local.cell
  if (local.side || (c.kind !== 'stone' && !FLEET_TOP_WOOD.has(c.kind))) return null
  if (walk?.project !== st || walk.stone !== c.idx || walk.gen !== stepGen(ctx) ||
      walk.goal !== bot.pathfinder.goal || ctx.lastPathStatus !== 'success' || bot.pathfinder.isMoving() || !bot.entity.onGround) return null
  const p = bodyPos(bot), g = walk.goal
  if (!p || g.x !== Math.floor(p.x) || g.y !== Math.floor(p.y) || g.z !== Math.floor(p.z) ||
      stoneStance.seesTop(bot, p, c) || !stoneStance.fullBlock(blockAtXYZ(bot, c.x, c.y - 1, c.z))) return null
  if ((local.rootedFooting || c.kind === 'frame') && !local.stand.equals(p.floored())) return null
  return visibleTopCorner(bot, p, c)
}

function visibleTopCorner(bot, p, c) {
  // An off-centre landing can hide all four quarter points behind the terrace lip.
  for (const points of [[0.25, 0.75], [0.125, 0.875]]) for (const x of points) for (const z of points) {
    const cursor = { x, y: 1, z }
    if (stoneStance.seesTop(bot, p, c, cursor)) return cursor
  }
  return null
}

function frameFloorState(bot, stand) {
  const b = blockAtXYZ(bot, stand.x, stand.y - 1, stand.z)
  return stoneStance.fullBlock(b) && Number.isSafeInteger(b.stateId) ? b.stateId : null
}

function frameStandReady(bot, ctx, local, policy, access, estates) {
  const stand = local.stand, floor = stand.offset(0, -1, 0)
  return ctx.work && !ctx.paused && !ctx.lead && ctx.body?.owner === 'work' && !access.error &&
    safeStoneStand(bot, stand) && deckWalkOpen(access.reserved, stand) &&
    plankSpaceAllowed(bot, ctx, stand, policy, estates, access.reserved) &&
    plankSpaceAllowed(bot, ctx, floor, policy, estates, access.reserved) &&
    local.frameFloor != null && frameFloorState(bot, stand) === local.frameFloor
}

function workIndependentStructure(bot, ctx, st, local, now) {
  const topCursor = local.topCursor || topCursorAtArrival(bot, ctx, st, local)
  if (topCursor) local = { ...local, topCursor, stand: bodyPos(bot).floored() }
  if (local.side?.masonry && !local.side.cursor) {
    const p = bodyPos(bot)
    if (p && local.stand.equals(p.floored()) && local.stand.y === local.cell.y + 2 && !seesIndependent(bot, p, local)) {
      local = { ...local, side: { ...local.side, cursor: upperSideCursor(bot, p, local.side) } }
    }
  }
  if (!safeFleetArrival(bot, ctx, st, local, now)) return
  const c = local.cell
  const item = findItem(bot, c.kind, ctx)
  if (!item) return
  const gen = stepGen(ctx)
  const allowed = () => {
    const pos = bodyPos(bot)
    if (!pos) return false
    const feet = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
    if (local.checkContinuation && !local.checkContinuation(feet)) return false
    if (!local.checkFence && local.standAllowed && !local.standAllowed(feet)) return false
    if (topCursor && (!bot.entity.onGround || !local.stand.equals(feet) || !stoneStance.fullBlock(blockAtXYZ(bot, c.x, c.y - 1, c.z)))) return false
    if (local.checkFence && !local.checkFence(feet)) return false
    if (local.side?.masonry) {
      const policy = capPermit.read(bot, st), access = accessRecord.snapshot(bot, st), estates = {}
      return require('./packroom').ordinaryStorageWork(ctx) && ctx.body?.owner === 'work' && !bot.currentWindow && !bot.isSleeping &&
        bot.entity.onGround === true && local.stand.equals(feet) && Math.abs(pos.y - feet.y) < 0.02 &&
        usable(bot, 'stone', ctx) > 0 &&
        (independentStoneStand(bot, st, c, feet, local.prepColumns) || local.naturalStand &&
          naturalConstructionStand(bot, ctx, st, feet, access, policy, estates, true)) &&
        sideStoneTransit(bot, ctx, access, policy, estates)(bot, local.stand) &&
        stoneSideReady(bot, ctx, st, c, local.side, access, policy, estates) && seesIndependent(bot, pos, local)
    }
    const naturalStand = local.naturalStand && bot.entity.onGround === true && local.stand.equals(feet) &&
      naturalConstructionStand(bot, ctx, st, feet, accessRecord.snapshot(bot, st), capPermit.read(bot, st), {})
    let verifySupport = null
    if (FLEET_TOP_WOOD.has(c.kind) || local.rootedFooting) {
      const policy = capPermit.read(bot, st), access = accessRecord.snapshot(bot, st), estates = {}
      const spaces = local.side ? [c, feet, local.side.support] : [c, feet]
      if (local.side?.root) spaces.push(local.side.root)
      for (let link = local.side?.path?.parent; link; link = link.parent) spaces.push(link.board)
      if (access.error || (local.side && !deckWalkOpen(access.reserved, feet))) return false
      if (!spaces.every(p => plankSpaceAllowed(bot, ctx, p, policy, estates, access.reserved))) return false
      if (local.rootedFooting && (bot.entity.onGround !== true || !local.stand.equals(feet) ||
          !rootedPlankReady(bot, ctx, st, local, policy, access, estates))) return false
      if (c.kind === 'frame' && (!local.stand.equals(feet) || !frameStandReady(bot, ctx, local, policy, access, estates))) return false
      if (local.supportStates) {
        if (bot.entity.onGround !== true) return false
        verifySupport = (support, state) => local.supportStates.get(support.y) === state &&
          plankSpaceAllowed(bot, ctx, support, policy, estates, access.reserved)
      }
    }
    return ctx.castle === st && st.phase === 'prep' && ctx.step === 'castle' && gen === stepGen(ctx) && bot.entity?.onGround !== false && seesIndependent(bot, pos, local) &&
      (local.rootedFooting || (local.naturalStand ? naturalStand : independentStoneStand(bot, st, c, feet, local.prepColumns))) &&
      usable(bot, c.kind, ctx) > 0 && (local.side
        ? sidePlankReady(bot, st, c, local.side, blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at)
        : !independentStoneGate(bot, st, c, verifySupport))
  }
  placeCell(bot, ctx, st, c, item, now, allowed, local)
}

// Keep short approaches local. A target already nearby yields only to
// work from this stance. Recheck cached cells before redirecting the walk.
const TIDY_LOCAL_RADIUS = 8
function localTidy(bot, ctx, st, target, now) {
  const bp = bodyPos(bot)
  if (!bp || inReach(bot, target) || !siteLoaded(bot, st)) return null
  const nearby = c => Math.hypot(bp.x - c.x - 0.5, bp.y + 1.6 - c.y - 0.5, bp.z - c.z - 0.5) <= TIDY_LOCAL_RADIUS
  const local = nearby(target) ? c => inReach(bot, c) : nearby
  const lit = nextLitter(st, litterTargets(bot, ctx, st, now).filter(local), now, bot, ctx)
  // Select bottom-up before applying the radius so a deep column stays intact.
  const fill = fillItem(bot, ctx) && nextFill(st, fillTargets(bot, ctx, st, now), now, bot, ctx)
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  return pickUpkeep(bot, ctx,
    lit && isLitter(bot, ctx, st, lit.x, lit.y, lit.z, w, d) ? lit : null,
    fill && local(fill) && AIR.has(nameAt(bot, fill)) ? fill : null)
}

// A noPath from the moat is evidence about the starting stance, not
// every missing block around the yard. Keep the route on the actual goal:
// a fight, stop or replacement goal immediately takes the walk away.
const repairWalks = new WeakMap()

const shoreAttempts = new WeakMap()
const failedBanks = new WeakMap()
const recentBanks = new WeakMap()

function repairLanding(bot, p, extraFoot) {
  if (!safeStoneStand(bot, p, extraFoot)) return false
  const floor = bot.blockAt(p.offset(0, -1, 0))
  return stoneStance.fullBlock(floor) && !HAZARDOUS_FOOTING.has(floor.name) &&
    !floor.isWaterlogged && String(floor.getProperties?.()?.waterlogged) !== 'true'
}

// Follow connected water to a walkable lip. The closest dry column can
// be four blocks overhead, or a recess with no way up to the yard.
function repairShore(bot, st, bp, failedWalk, now, target) {
  const banks = failedBanks.get(st) || new Map()
  failedBanks.set(st, banks)
  for (const [k, until] of banks) if (until <= now) banks.delete(k)
  if (failedWalk) {
    banks.set(failedWalk.to.toString(), now + 4 * BACKOFF_BASE_MS)
    if (failedWalk.second) return null
  }

  let start = new Vec3(Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z))
  const water = p => nameAt(bot, p) === 'water'
  if (!water(start) && water(start.offset(0, -1, 0))) start = start.offset(0, -1, 0)
  for (let i = 0; i < 4 && water(start.offset(0, 1, 0)); i++) start = start.offset(0, 1, 0)
  // Break equal-length swim ties toward the work without extending the crossing.
  const distance = ([dx, dz]) => Math.hypot(start.x + dx - target.x, start.z + dz - target.z)
  const directions = blueprint.isLighthouse(st.blueprintVersion)
    ? [...SIDESTEPS].sort((a, b) => distance(a) - distance(b)) : SIDESTEPS
  const queue = [start]
  const seen = new Set([start.toString()])
  let fallback = null, repeat = null
  // Keep the entire recent crossing history. Remembering only the last
  // landing made a swimmer alternate between two low banks indefinitely.
  const recent = recentBanks.get(st)
  // After re-entry, the nearest rising bank can keep leading around
  // the wrong shore. Look two swim steps farther for a closer exit.
  const reentry = blueprint.isLighthouse(st.blueprintVersion) && recent && [...recent.values()].some(until => until > now)
  const depths = [0]
  let best = null, stop = Infinity
  let oldest = Infinity
  for (let i = 0; i < queue.length && depths[i] <= stop; i++) {
    const p = queue[i]
    const head = p.offset(0, 1, 0)
    if (!AIR.has(nameAt(bot, head)) && !water(head)) continue
    for (const [dx, dz] of directions) {
      const q = p.offset(dx, 0, dz)
      if (Math.abs(q.x - start.x) + Math.abs(q.z - start.z) > 24 || seen.has(q.toString())) continue
      seen.add(q.toString())
      if (water(q)) { queue.push(q); depths.push(depths[i] + 1); continue }
      const above = nameAt(bot, p.offset(0, 2, 0))
      const landings = AIR.has(above) || above === 'water' ? [q, q.offset(0, 1, 0)] : [q]
      for (const landing of landings) {
        if (banks.has(landing.toString()) || !repairLanding(bot, landing)) continue
        const rises = AIR.has(nameAt(bot, landing.offset(0, 2, 0))) &&
          SIDESTEPS.some(([x, z]) => repairLanding(bot, landing.offset(x, 1, z)))
        const until = recent?.get(landing.toString())
        if (until > now) {
          // Still allow the oldest safe exit when all banks have been tried.
          if (until < oldest && (rises || SIDESTEPS.some(([x, z]) => repairLanding(bot, landing.offset(x, 0, z))))) {
            repeat = landing
            oldest = until
          }
        } else if (rises) {
          if (!reentry) return landing
          if (!best) stop = depths[i] + 2
          if (!best || Math.hypot(landing.x - target.x, landing.z - target.z) <
              Math.hypot(best.x - target.x, best.z - target.z)) best = landing
        } else if (!fallback && SIDESTEPS.some(([x, z]) => repairLanding(bot, landing.offset(x, 0, z)))) fallback = landing
      }
    }
  }
  return best || fallback || repeat
}

// A floating work platform can be the nearest full block and still
// have no path from grade. Approach visible litter from finished steps.
function spiralSweep(bot, st, open, ctx, now) {
  const feet = bodyPos(bot)
  const { cells } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const steps = cells.filter(s => s.kind === 'stairs' && open.some(o => o.y >= s.y - 1 && o.y <= s.y + 6))
  steps.sort((a, b) => Math.abs(a.y + 1 - feet.y) - Math.abs(b.y + 1 - feet.y))
  for (const step of steps) {
    const p = new Vec3(step.x, step.y + 1, step.z)
    if (heldLanding(ctx, st, p, now)) continue
    if (!done(bot, step) || !AIR.has(nameAt(bot, p)) || !AIR.has(nameAt(bot, p.offset(0, 1, 0)))) continue
    const stand = p.offset(0.5, 0, 0.5)
    for (const o of open) {
      if (o.y < p.y - 2 || o.y > p.y + 5 || o.y < st.site.y + 4) continue
      if (crownSight(bot, stand, o)) return { ...o, sweepStand: p }
    }
  }
  return null
}

function heldLanding(ctx, st, p, now) {
  return ctx?.castleLandingHolds?.some(h => h.project === st && h.until > now && h.to.equals(p))
}

// far() checks the target centre, but a sunken floor can require
// clicking another half block down on the support beneath it.
function liningReach(bot, c, feet, support = build.findRef(bot, new Vec3(c.x, c.y, c.z))) {
  if (!support || !reachable(bot, c, feet)) return false
  const hit = support.ref.position.offset(0.5, 0.5, 0.5).plus(support.face.scaled(0.5))
  return feet.offset(0, bot.entity.eyeHeight ?? 1.62, 0).distanceTo(hit) <= build.PLACE_REACH
}

function repairStand(bot, st, c, bp, ctx, now) {
  const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  const radius = 3
  const fence = c.kind === 'fence' || c.kind === 'gate'
  // From outside the ring a yard stance can require a long detour
  // through a guarded gate. Prefer an exposed face on the current side.
  const exterior = p => p.x < st.site.x || p.z < st.site.z || p.x >= st.site.x + w || p.z >= st.site.z + d
  const outside = fence && exterior(bp)
  const failed = ctx?.castleFailedClimbs?.filter(h => h.project === st && h.idx === c.idx && h.until > now)
  // Gothic cleanup also sees scaffolds absent from this worker's placement
  // history. Search visible lower landings without granting dig ownership.
  const towerLitter = bot.world?.raycast && (st.blueprintVersion === 200006
    ? c.sweepName || upkeepKind(st, c) === 'litter'
    : c.sweepName && blueprint.isLighthouse(st.blueprintVersion))
  const canal = c.lining === 'wall' && blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at
  const support = c.lining && build.findRef(bot, new Vec3(c.x, c.y, c.z))
  let best = null, cost = Infinity
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
    const overhead = !dx && !dz && !c.crown
    if (overhead && !(towerLitter && st.blueprintVersion === 200006)) continue
    // Include the dry bank for a sunken wall or floor, even when the
    // target is several levels below the yard.
    const grade = fence || c.crown
    // An adjacent roof lip two above the target can still see its top.
    const gothicSweep = towerLitter && st.blueprintVersion === 200006
    const high = grade ? 0 : c.lining ? st.site.y - c.y : gothicSweep ? 2 : 1
    // Look down to the next visible ledge before walking onto another scaffold.
    // Mid-height wall holes can be reached from the canal bed several
    // blocks below them, even when the lip is too high.
    for (let dy = grade ? 0 : towerLitter || c.lining === 'wall' ? -4 : -1; dy <= high; dy++) {
      // Only stand below the scaffold, never on it or in its head space.
      if (overhead && dy > -3) continue
      // Upper posts are clicked from the yard floor, one below the target.
      const p = new Vec3(c.x + dx, grade ? st.site.y : c.y + dy, c.z + dz)
      const feet = p.offset(0.5, 0, 0.5)
      const dist = feet.distanceTo(bp)
      // Prefer the lip, not the first tile barely in range from its
      // centre. GoalBlock can finish anywhere on the requested tile.
      if (c.lining && p.equals(bp.floored())) continue
      if (c.lining ? !liningReach(bot, c, feet, support) : !reachable(bot, c, feet)) continue
      // Under bridges a closer two-block cavity behind the wall can be sealed.
      // Prefer the excavated canal or bank while retaining other fallbacks.
      const pocket = canal && bp.y >= st.site.y && p.y < st.site.y && canal.get(`${p.x},${p.y},${p.z}`)?.kind !== 'dig'
      let score = dist + (pocket ? 16 : 0) + (exterior(p) !== outside ? 8 : 0) +
        (c.lining ? dx * dx + dz * dz + (p.y !== Math.min(st.site.y, Math.floor(bp.y)) ? 8 : 0) : 0)
      // A day shift can outlast the landing hold. Prefer another visible
      // ledge next dawn, but keep a lone approach available.
      if (p.y > bp.y + 1 && failed?.some(h => h.to.equals(p))) score += 16
      if (score >= cost || heldLanding(ctx, st, p, now) || !repairLanding(bot, p)) continue
      // A floating scaffold can be visible but unreachable from grade.
      // Prefer a bank within the same reach, keeping a lone ledge as fallback.
      if (gothicSweep) {
        if (nameAt(bot, p.offset(0, -2, 0)) === 'air') score += 8
        else if (nameAt(bot, p.offset(0, -3, 0)) === 'air') score += 4
        if (score >= cost) continue
      }
      if (fence && !stoneStance.seesTop(bot, feet, c)) continue
      if ((c.crown || towerLitter) && !crownSight(bot, feet, c)) continue
      best = p
      cost = score
    }
  }
  return best
}

// A body pressed against a fence can have its feet in the fence cell.
// Back out perpendicular to the panel, line up outside the real gate,
// then walk through it. Baritone and the door reflex own the toggle.
function repairEntry(bot, ctx, st, bp, c, now, leaving = false) {
  const { x, y, z } = st.site
  const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  if (Math.abs(bp.y - y) > 0.2 || (!leaving && (c.x <= x || c.x >= x + w - 1 || c.z <= z || c.z >= z + d - 1))) return null
  const gate = blueprint.nearestGate(st, bp)
  if (!gate?.face) return null
  // The footprint includes the outer verge. Crossing to work there loops back to the apron.
  if (!leaving && (c.x - gate.x) * gate.face.dx + (c.z - gate.z) * gate.face.dz < 0) return null
  const dx = leaving ? -gate.face.dx : gate.face.dx
  const dz = leaving ? -gate.face.dz : gate.face.dz
  const p = new Vec3(Math.floor(bp.x), y, Math.floor(bp.z))
  const depth = (p.x - gate.x) * dx + (p.z - gate.z) * dz
  const outside = (bp.x - gate.x - 0.5) * dx + (bp.z - gate.z - 0.5) * dz < 0
  if (!outside || depth < -1 || p.x < x - 1 || p.x > x + w || p.z < z - 1 || p.z > z + d) return null
  const panel = new Vec3(gate.x, y, gate.z)
  if (!blueprint.matches('gate', nameAt(bot, panel))) return null
  const apron = panel.offset(-dx, 0, -dz)
  const inside = panel.offset(dx, 0, dz)
  let to = apron
  if (p.equals(apron) || p.equals(panel)) to = inside
  else if (depth === 0) {
    if (!blueprint.matches('fence', nameAt(bot, p))) return null
    to = p.offset(-dx, 0, -dz)
  }
  for (const q of new Set([panel, inside, to])) {
    const b = bot.blockAt(q)
    if (!b || (q === panel && !blueprint.matches('gate', b.name))) return { blocked: true }
    const extra = q === panel || (b.name === 'torch' && b.boundingBox === 'empty') ? b.name : null
    if (danger.clusterAt(ctx, q, now) || !repairLanding(bot, q, extra)) return { blocked: true }
  }
  return { to }
}

function repairApproach(bot, ctx, st, c, now) {
  const pf = bot.pathfinder, bp = bodyPos(bot)
  if (!bp || !pf || ctx.paused || st.parked) return false
  const distant = siteDist(bot, st) > SITE_WALK_DIST
  const owns = pf.goal && pf.goal === ctx.castleGoal
  const walk = owns && repairWalks.get(pf.goal)
  const wet = bot.entity.isInWater || blockAtXYZ(bot, Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z))?.name === 'water'
  if ((!distant || wet) && now < ctx.castleRepairYieldUntil) return true
  const failed = owns && ctx.lastPathStatus === 'noPath' && !pf.isMoving()
  let exit = null
  // A failed XZ route can leave the crew swimming far below the site.
  // Keep normal crossings and dry apron retries, but try a local bank
  // before sending a stranded swimmer to another distant XZ goal.
  if (distant) {
    const site = ctx.fleetCastleWalk
    const siteWalk = owns && site?.goal === pf.goal && site.project === st && site.gen === stepGen(ctx) &&
      pf.goal instanceof goals.GoalNearXZ
    const stranded = failed && siteWalk
    // The XZ route can keep moving along the inside of a double fence
    // without reporting noPath. Reverse the checked entry waypoints.
    const shelf = ctx.castleShelf
    if (!wet && bot.entity.onGround && shelf?.phase === 'complete' && shelf.site &&
        blueprint.isLighthouse(st.blueprintVersion) && !(now < ctx.castleRepairYieldUntil) &&
        (siteWalk || (walk?.gateExit && walk.project === st && walk.gen === stepGen(ctx)))) {
      const leg = repairEntry(bot, ctx, shelf, bp, c, now, true)
      if (leg?.to) exit = { to: leg.to, crossed: true, gateExit: true }
    }
    // A dry lip under the residence can still be a dead end. The outside
    // landing is the same exact-height waypoint used by gohome.
    // The distant XZ path from just inside the door can leave on the
    // hostile side every time gohome returns. Use the same level crossing
    // as a recovered walk, without suppressing any survival checks.
    const leaving = !pf.goal && ctx.stepPick?.source === 'castle-rule' && bot.entity.onGround
    if (!exit && (stranded || leaving) && !wet && !(now < ctx.castleRepairYieldUntil)) {
      const residence = require('../residence')
      const home = residence.nightHome(ctx, bp)
      if (home?.kind === 'castle' && home.site) {
        const { outside, inside } = residence.CASTLE.entrance(home)
        const doorway = leaving && Math.abs(inside.y - bp.y) < 0.2 &&
          Math.hypot(inside.x + 0.5 - bp.x, inside.z + 0.5 - bp.z) <= 1.5
        const below = stranded && outside.y - bp.y >= 3 && Math.hypot(outside.x - bp.x, outside.z - bp.z) <= 16
        if ((doorway || below) && repairLanding(bot, outside) && !danger.clusterAt(ctx, outside, now)) exit = { to: outside }
      }
    }
    if (!exit && !(stranded && wet) && !((walk?.shore || walk?.exit) && walk.project === st && walk.gen === stepGen(ctx))) return false
  }
  const target = 'target=' + [c.x, c.y, c.z].join(',')
  let failedWalk = null
  if (walk && walk.project === st && walk.gen === stepGen(ctx) && (walk.shore || walk.entry || walk.idx === c.idx)) {
    // The lower half of a stair can already give a clear shot.
    const arrived = !wet && (walk.spiral ? inReach(bot, c) :
      Math.floor(bp.x) === walk.to.x && Math.floor(bp.z) === walk.to.z && Math.abs(bp.y - walk.to.y) < 0.2)
    if (!arrived && !failed && now < walk.until) return true
    pf.setGoal(null)
    ctx.castleGoalIdx = -1
    // A landing alone is not progress toward elevated litter. Let
    // upkeepDone refresh its clock on real distance gains instead.
    const short = arrived && c.lining && !walk.shore && !walk.entry && !liningReach(bot, c, bp)
    if (!short && (!walk.shore || upkeepKind(st, c) !== 'litter')) ctx.castleUpkeepWatch = null
    if (short) {
      ctx.castleLandingHolds = (ctx.castleLandingHolds || []).filter(h => h.until > now && h.project === st)
      ctx.castleLandingHolds.push({ project: st, to: walk.to, until: now + BACKOFF_BASE_MS })
      console.log(`castle repair route ${target} result=short shore=false`)
    } else if (arrived) {
      console.log(`castle repair route ${target} result=arrived shore=${walk.shore}`)
      // Reaching a bank is not a successful escape if the next step
      // returns to the water. Give a different exit a turn on re-entry.
      // A distant XZ goal directly from the residence apron sent B2 back
      // underground. Cross one verified, level stretch toward the work first.
      if (distant && walk.exit && !walk.crossed) {
        const dx = c.x - walk.to.x, dz = c.z - walk.to.z
        const alongX = Math.abs(dx) >= Math.abs(dz)
        for (let i = 1; i <= 8; i++) {
          const p = walk.to.offset(alongX ? i * Math.sign(dx) : 0, 0, alongX ? 0 : i * Math.sign(dz))
          if (!repairLanding(bot, p) || danger.clusterAt(ctx, p, now)) break
          if (i >= 3) exit = { to: p, crossed: true }
        }
      }
      if (walk.shore) {
        const recent = recentBanks.get(st) || new Map()
        for (const [k, until] of recent) if (until <= now) recent.delete(k)
        recent.set(walk.to.toString(), now + BACKOFF_BASE_MS)
        recentBanks.set(st, recent)
      }
      if (!walk.shore && !walk.entry) { ctx.castleGoalIdx = c.idx; return false }
    } else if (walk.entry) {
      ctx.castleRepairYieldUntil = now + BACKOFF_BASE_MS
      console.log(`castle repair route ${target} result=yield entry=true`)
      return true
    } else if (wet) {
      failedWalk = walk
    } else if (!walk.shore) {
      // A walk that never left its start cannot condemn a run of distant
      // targets. Cool down this route and let other work move the body.
      const stationary = walk.from.distanceTo(bp) < 1
      // Adjacent scaffold cells share a stance. Give another stair a turn
      // even when the next target has no strikes of its own.
      const litter = upkeepKind(st, c) === 'litter'
      const platform = walk.spiral || (litter && blueprint.isLighthouse(st.blueprintVersion))
      if (stationary && litter && !platform && st.blueprintVersion === 200006 && walk.to.y > bp.y + 1) {
        // Keep each failed ledge until expiry so a second failure cannot send us back to the first.
        ctx.castleFailedClimbs = (ctx.castleFailedClimbs || []).filter(h => h.project === st && h.until > now &&
          (h.idx !== c.idx || !h.to.equals(walk.to)))
        ctx.castleFailedClimbs.push({ project: st, idx: c.idx, to: walk.to, until: now + 30 * 60 * 1000 })
      }
      if (platform || (stationary && (litter || c.lining))) {
        ctx.castleLandingHolds = (ctx.castleLandingHolds || []).filter(h => h.until > now && h.project === st)
        // Residence upkeep can resume just after 90s. Keep the failed
        // landing out of that retry without skipping the normal yield.
        const hold = platform ? 3 : 6
        ctx.castleLandingHolds.push({ project: st, to: walk.to, until: now + hold * BACKOFF_BASE_MS })
      }
      // A rejected landing must not idle the rest of the canal.
      if (stationary && !platform && !c.lining) ctx.castleRepairYieldUntil = now + BACKOFF_BASE_MS
      blockCell(ctx, st, c, stationary ? 'stance' : 'unreachable', now)
      return true
    }
  }
  if (distant && !wet && !exit) return false
  if (c.lining ? liningReach(bot, c, bp) : inReach(bot, c) || moatTop(bot, st, c)) return false
  const fence = (c.kind === 'fence' || c.kind === 'gate') && openForPlace(bot, c) && findItem(bot, c.kind, ctx)
  const entry = exit || (!wet && repairEntry(bot, ctx, st, bp, c, now))
  if (!c.sweepStand && !entry && !wet && !fence && !c.lining && !c.crown && !(failed && ctx.castleGoalIdx === c.idx && upkeepKind(st, c))) return false
  // A dropped goal can be reissued every few seconds without ever reaching
  // its timeout. Keep the original deadline while still at the same spot.
  const prior = shoreAttempts.get(st)
  shoreAttempts.delete(st)
  const retry = wet && !failedWalk && prior && prior.gen === stepGen(ctx) &&
    prior.idx === c.idx && prior.from.distanceTo(bp) < 1 && now <= prior.until + 6000
  if (retry && now >= prior.until) failedWalk = prior
  const to = entry ? entry.to : wet ? repairShore(bot, st, bp, failedWalk, now, c) : c.sweepStand || repairStand(bot, st, c, bp, ctx, now)
  if (!to) {
    if ((!wet && !entry) || (distant && !failedWalk)) return false
    if (owns && pf.goal) pf.setGoal(null)
    ctx.castleGoalIdx = -1
    ctx.castleRepairYieldUntil = now + BACKOFF_BASE_MS
    console.log(`castle repair route ${target} result=yield shore=${!!wet} entry=${!!entry}`)
    return true
  }
  // A flee cancels the goal before the failed-landing hold can run.
  // A new roof target can send us straight back through the same gate.
  const threat = ctx.fleetCreeper
  if (entry && !exit && !wet && threat?.until > now &&
      Math.hypot(to.x + 0.5 - threat.x, to.z + 0.5 - threat.z) <= threat.radius) {
    ctx.castleRepairYieldUntil = threat.until
    console.log(`castle repair route ${target} result=yield entry=true reason=creeper`)
    return true
  }
  if (c.lining && !wet && !entry && threat?.until > now &&
      Math.hypot(to.x + 0.5 - threat.x, to.z + 0.5 - threat.z) <= threat.radius) {
    pauseCell(ctx, st, c, now, 'creeper', threat.until - now)
    return true
  }
  const goal = new goals.GoalBlock(to.x, to.y, to.z)
  goal.tidyWalk = true
  const attempt = retry && !failedWalk && prior.to.equals(to) ? prior : { project: st, gen: stepGen(ctx), idx: c.idx, to, spiral: !exit && !!c.sweepStand, entry: !!entry, exit: !!exit, gateExit: !!exit?.gateExit, crossed: !!exit?.crossed, shore: !!wet, second: !!failedWalk,
    from: new Vec3(bp.x, bp.y, bp.z), until: now + (exit ? 60000 : wet || entry ? 12000 : UPKEEP_STALL_MS) }
  repairWalks.set(goal, attempt)
  body.claimBody(bot, ctx, ctx.body?.owner || 'work', { noEditWalk: true })
  ctx.castleGoal = goal
  ctx.castleGoalIdx = c.idx
  ctx.lastPathStatus = 'none'
  pf.setGoal(goal)
  // The danger guard can decline a walk synchronously without a path
  // event. Leave the repair intact for a peer or a later safe attempt.
  if (pf.goal !== goal) {
    ctx.castleGoal = null
    ctx.castleGoalIdx = -1
    ctx.castleRepairYieldUntil = now + BACKOFF_BASE_MS
    console.log(`castle repair route ${target} result=refused shore=${!!wet} to=${to.x},${to.y},${to.z} cluster=${!!danger.clusterAt(ctx, to, now)}`)
    return true
  }
  if (wet) shoreAttempts.set(st, attempt)
  console.log(`castle repair route ${target} result=walk shore=${!!wet} to=${to.x},${to.y},${to.z} entry=${!!entry}`)
  return true
}

// A tall tower needs its spiral before the final litter sweep. Only clear
// visible scaffold in the two headroom cells over a finished step. Keep
// the normal fleet dig guards and recheck footing and sight after equip.
function stairClear(bot, ctx, st, c) {
  const feet = bodyPos(bot)
  if (st.phase !== 'body' || !feet || !crownSight(bot, feet, c) ||
      !done(bot, c.stair) || !SCAFFOLD_MATS.has(nameAt(bot, c)) ||
      !AIR.has(nameAt(bot, { ...c, y: c.y + 1 })) ||
      flat.threatenedSelf(bot, c.x, c.y, c.z) || flat.threatenedByPlayer(othersOnly(bot), c.x, c.y, c.z) ||
      flat.cellOccupiedByMob(bot, c.x, c.y + 1, c.z)) return false
  for (const [dx, dz] of SIDES4) {
    const n = blockAtXYZ(bot, c.x + dx, c.y, c.z + dz)?.name
    if (!n || /torch|button|sign|ladder|lever|tripwire|redstone|banner|vine|water|lava/.test(n)) return false
  }
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  return isLitter(bot, ctx, st, c.x, c.y, c.z, w, d) && !accessRecord.protects(bot, st, c)
}

function spiralObstruction(bot, ctx, st, target, now) {
  const feet = bodyPos(bot)
  if (!st.fleetProject || st.phase !== 'body' || !blueprint.isLighthouse(st.blueprintVersion) ||
      !feet || !target || target.y < feet.y + 6 || !bot.world?.raycast) return null
  const { cells, at } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const { d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  const open = []
  for (const stair of cells) {
    if (stair.kind !== 'stairs' || Math.abs(stair.y - feet.y) > 5) continue
    for (const y of [stair.y + 2, stair.y + 1]) {
      if (at.has(`${stair.x},${y},${stair.z}`)) continue
      const c = litterCell(st, d, stair.x, y, stair.z)
      c.stair = stair
      if (inReach(bot, c) && SCAFFOLD_MATS.has(nameAt(bot, c)) && stairClear(bot, ctx, st, c)) open.push(c)
    }
  }
  return nextLitter(st, open, now, bot, ctx)
}

function work(bot, ctx, st, c, now, status) {
  if (c.lining && !liningOpen(bot, c)) return
  if (c.moatPost && manualActive(st, now) && !repairSupply.has(st)) {
    const visit = manualReport.get(st)
    if (postLift.start(bot, ctx, st, visit, c, {
      current: () => ctx.castle === st && manualActive(st, Date.now()) && manualReport.get(st) === visit &&
        (!st.fleetProject || fleetWorking(bot, ctx, st)),
      dirt: () => dirtOnHand(bot) - SHELTER_RESERVE,
      post: (p, name) => moatPost(bot, st, p.x, p.y, p.z, name),
      flight: (kind, run) => flight(ctx, kind, c, token => run(() => activeFlight(bot, ctx, st, token))),
      progress: p => maintenanceProgress(ctx, st, Date.now(), p),
    })) return
  }
  if (c.kind === 'torch' && st.phase === 'complete' && now < manualTidyUntil.get(st)) {
    const local = localTidy(bot, ctx, st, c, now)
    if (local) {
      upkeepRate(ctx, inReach(bot, local) ? 'work' : 'walk', now)
      return work(bot, ctx, st, local, now, local.prep === 'fill' ? 'filling a floor hole' : 'clearing scaffold')
    }
  }
  if (placementDeferred(bot, c)) { stepFailed(ctx, 'blocked'); return }
  if (st.fleetProject && done(bot, c)) return
  if (st.fleetProject && st.phase === 'complete' && blueprint.isLighthouse(st.blueprintVersion) &&
      upkeepKind(st, c) === 'litter' && c.y >= st.site.y + 2 && fleetCastle.memberIndex(bot) !== 0 &&
      (aboveTowerFloor(st, c) || !inReach(bot, c))) return
  if ((st.fleetProject || c.crown) && (st.phase === 'complete' || c.moatUntil) && repairApproach(bot, ctx, st, c, now)) return
  if (upkeepDone(bot, ctx, st, now, c)) return
  if (upkeepKind(st, c)) ctx.castleUpkeep = c
  if (c && !c.prep && Number.isInteger(c.idx) && c.idx < LITTER_BOX_BASE) (ctx.castleTouched || (ctx.castleTouched = new Set())).add(c.idx)
  // Far walk (vmzq.17): material sourcing is g0z.4, but a far step walks
  // to the cell (running) instead of failing at once — prod run2 failed
  // 500 blocks off and never approached. On site a short kit fails and
  // castlefetch fetches. Unloaded goals ignore y: with stone in hand too
  // (vmzq.29) — a GoalPlaceBlock into unloaded chunks 500 blocks off
  // climbed toward castle height from y 36 and wedged.
  try {
    // Measured to the footprint, not the cell (revmux 01): on site a
    // cross-corner cell (~41 off on v2) never flips to the XZ walk.
    const sd = siteDist(bot, st)
    if (sd != null && sd > SITE_WALK_DIST) {
      st.status = 'walking to the site'
      if (st.fleetProject) {
        fleetSiteWalk(bot, ctx, st, c, sd)
        return
      }
      // Re-issue after a clear (revmux 01 core-1): approach() only
      // re-arms on a new idx or a foreign goal — a goal cleared to
      // null (recover, night break) would otherwise strand the step
      // running with the bot standing still.
      try { if (bot.pathfinder.goal == null && !bot.pathfinder.isMoving()) ctx.castleGoalIdx = -1 } catch (_) { /* latch best-effort */ }
      // Own latch key: inside the range placeCell/digCell re-arm their
      // own goal for the same cell instead of inheriting the XZ walk.
      approach(bot, ctx, { idx: `far:${c.idx}` }, () => new goals.GoalNearXZ(c.x, c.z, 8))
      return
    }
    if (ctx.fleetCastleWalk) {
      if (bot.pathfinder.goal === ctx.fleetCastleWalk.goal) bot.pathfinder.setGoal(null)
      ctx.fleetCastleWalk = null
      body.claimBody(bot, ctx, ctx.body?.owner || 'work')
    }
  } catch (_) { /* walk best-effort: fall through to the cell */ }
  // v2 builder (neuc.54): plain-cube place cells batch through
  // BuilderProcess; everything else keeps the per-cell path below.
  // Owner 2026-11-12 (prod bot2): lava beside the fence set it alight and the
  // bot re-laid it forever. A flammable cell near real lava waits on the
  // retry ladder (honest status, retires after MAX_HOLE_TRIES as a reported
  // gap so the castle can complete; 'lava' is transient, the tidy return re-arms it).
  if (!clearing(c) && lavaNear(bot, c)) { st.status = `${c.kind} near lava`; blockCell(ctx, st, c, 'lava', now); return }
  const floor = wellFloor(bot, st, c, now)
  if (floor && fillItem(bot, ctx)) return work(bot, ctx, st, floor, now, 'supporting lighthouse torch')
  if (typeof bot.buildCells === 'function' && castleBuilderBatch(bot, ctx, st, c)) return
  let item = null
  if (!clearing(c)) {
    item = c.prep === 'fill' ? fillItem(bot, ctx) : findItem(bot, c.kind, ctx)
    if (!item) {
      // Nothing to lay here: floor upkeep before handing to the fetch.
      const fill = c.prep !== 'fill' && st.phase !== 'prep' && fillItem(bot, ctx) ? nextFill(st, fillTargets(bot, ctx, st, now), now) : null
      if (fill) { work(bot, ctx, st, fill, now, 'filling a floor hole'); return }
      const src = siteSource(bot, ctx, st, c.prep === 'fill' ? 'fill' : c.kind, now)
      if (src) { work(bot, ctx, st, src, now, `clearing scaffold for ${c.kind}`); return }
      st.status = `need ${c.kind}`
      stepFailed(ctx, `no-${c.kind}`)
      return
    }
    if (stripeKind(c.kind) && stripeBurns(item.name) && fireRiskNear(bot, c)) { st.status = `${c.kind} near lava`; blockCell(ctx, st, c, 'lava', now); return }
  }
  st.status = status
  const over = overBudget(bot, ctx, c.idx)
  if (over) { blockCell(ctx, st, c, over, now); return }
  const occ = nameAt(bot, c)
  const open = occ == null || AIR.has(occ) || occ === 'water'
  if (st.fleetProject && item && open && !c.prep && builderKind(c.kind) &&
      missingPlanFloor(bot, blueprint.absPlan(st.site, st.rot, st.blueprintVersion).at, c, st)) {
    stepFailed(ctx, 'blocked')
    return
  }
  if (item && open) placeCell(bot, ctx, st, c, item, now)
  else digCell(bot, ctx, st, c, now)
}

// Decor cells (g0z.31) workable now: undone, open (air — an owner's block
// in a window is his choice, never dug), not backing off or retired.
function decorOf(st, idx) {
  if (!(idx >= blueprint.DECOR_BASE)) return null
  return blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).byIdx.get(idx) || null
}
function fenceDecor(c) { return c?.kind === 'fence' || c?.kind === 'gate' }

// The base course is already in plan progress. Count only the additional
// fence cells and the gate here, including blocked gaps, for honest status.
function fenceStatus(bot, st, by) {
  let posts = 0, laid = 0, gates = by?.gate?.total || 0, closed = by?.gate?.done || 0
  let unseenPosts = false, unseenGate = false, empty = 0, obstructed = 0, example
  for (const c of blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).cells) {
    if (!fenceDecor(c)) continue
    const name = nameAt(bot, c)
    const matches = blueprint.matches(c.kind, name)
    if (c.kind === 'fence') { posts++; if (matches) laid++; if (!name) unseenPosts = true }
    else { gates++; if (matches) closed++; if (!name) unseenGate = true }
    if (!name || matches) continue
    if (AIR.has(name)) empty++
    else { obstructed++; example ||= name }
  }
  // Keep the full blueprint deficit for scheduling. Only describe cells
  // actually seen, so an unloaded corner never becomes a reported hole.
  const detail = obstructed ? `${empty} empty, ${obstructed} obstructed (${example})` : empty ? `${empty} empty` : ''
  const base = by?.fence
  const upper = unseenPosts ? 'partial' : `${laid}/${posts}`
  const gate = unseenGate ? 'unseen' : `${closed}/${gates}`
  const line = base && posts ? `fence base ${base.done}/${base.total}, upper+posts ${upper}, gate ${gate}` + (obstructed ? ', ' + detail : '') : ''
  return { line, detail, missing: posts - laid + gates - closed }
}

function fenceGaps(bot, st) { return fenceStatus(bot, st).missing }

function maintenanceFence(bot, ctx, st, now = Date.now()) {
  const pos = bodyPos(bot)
  if (!pos) return null
  const held = new Set(['gate', 'fence'].filter(kind => fetchHeld(ctx, kind, now)))
  const open = []
  for (const c of blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).cells) {
    if (!fenceDecor(c) || danger.clusterAt(ctx, c, now)) continue
    const b = st.blocked?.[bkey(st, c.idx)]
    if (b?.retired || b?.until > now || !AIR.has(nameAt(bot, c))) continue
    const have = usable(bot, c.kind, ctx) > 0
    if (!have && held.has(c.kind)) continue
    // Do not hang an upper post from its neighbour across a broken base.
    if (c.dy > 0 && !blueprint.matches('fence', nameAt(bot, { ...c, y: c.y - 1 }))) continue
    const distance = Math.hypot(pos.x - c.x - 0.5, pos.y + 1.6 - c.y - 0.5, pos.z - c.z - 0.5)
    open.push({ c, have, distance, sector: false })
  }
  // Divide remaining posts around the perimeter, even if all gaps are on
  // one wall. Sectors are preferences only. Every usable cell is a fallback.
  if (open.length > 1 && st.fleetProject && fleetCastle.role(bot) === 'member') {
    const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
    const angle = ({ c }) => Math.atan2(c.z + 0.5 - st.site.z - d / 2, c.x + 0.5 - st.site.x - w / 2)
    const posts = open.filter(o => o.have).sort((a, b) => angle(a) - angle(b))
    const n = Math.min(fleetCastle.roster().length, posts.length)
    if (n > 1) {
      const sector = fleetCastle.memberIndex(bot) % n
      for (let i = 0; i < posts.length; i++) posts[i].sector = Math.floor(i * n / posts.length) === sector
    }
  }
  const walk = bot.pathfinder?.goal === ctx.castleGoal && repairWalks.get(ctx.castleGoal)
  const latch = walk && !walk.shore && walk.project === st && walk.gen === stepGen(ctx) && walk.idx
  // Walking to a table can change which post is closest. Keep the
  // running repair demand until supplied, held, or closed by a peer.
  const fetching = repairSupply.has(st) && ctx.step === 'castlefetch' && ctx.castleFetch?.kind
  const priority = o => {
    if (!o.have) return o.c.kind === fetching ? 4 : 5
    return o.distance <= flat.REACH_DIG - 0.5 ? 0 : o.c.idx === latch ? 1 : o.sector ? 2 : 3
  }
  open.sort((a, b) => priority(a) - priority(b) || a.distance - b.distance)
  for (const { c } of open) {
    if (openForPlace(bot, c) && build.findRef(bot, c) && !lavaNear(bot, c)) return c
  }
  return null
}

function decorOpen(bot, st, now, glazing = false) {
  const bl = st.blocked || {}
  return blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).cells.filter((c) => {
    const b = bl[bkey(st, c.idx)]
    if (!AIR.has(nameAt(bot, c)) || b?.until > now) return false
    if (!b?.retired) return true
    if (!glazing || b.why !== 'unreachable' ||
        now < (b.retiredAt ?? b.until ?? now) + RETIRE_MS * 2 ** Math.min(b.requeues || 0, 4) ||
        !paneDeck(bot, st, c)) return false
    b.retired = false
    b.tries = b.until = 0
    delete b.retiredAt
    b.requeues = (b.requeues || 0) + 1
    console.log(`castle gallery retry pane=${c.x},${c.y},${c.z} round=${b.requeues}`)
    return true
  })
}

// Lay the first open decor cell whose kind is held; logs the kind's tally
// and the deepest rung that supplied it (noteDecorSource) once a minute.
function decorTick(bot, ctx, st, now) {
  const open = decorOpen(bot, st, now)
  const dc = open.find((c) => usable(bot, c.kind, ctx) > 0)
  if (!dc) return false
  const at = ctx.castleDecorLogAt || (ctx.castleDecorLogAt = {})
  if (!(at[dc.kind] > now - 60000)) {
    at[dc.kind] = now
    const all = blueprint.decorPlan(st.site, st.rot, st.blueprintVersion).cells.filter((c) => c.kind === dc.kind).length
    const missing = open.filter((c) => c.kind === dc.kind).length
    const src = (ctx.castleDecorSource && ctx.castleDecorSource[dc.kind]) || 'chest'
    try { console.log(`castle decor kind=${dc.kind} placed=${all - missing} missing=${missing} source=${src}`) } catch (_) { /* log best-effort */ }
  }
  work(bot, ctx, st, dc, now, 'decorating')
  return true
}
// Open decor that is held, or a kind no leg found dry and not parked.
function decorDue(bot, ctx, st, now) {
  const dry = dryKinds(ctx)
  const parked = (k) => { try { return !!(ctx && park.isParked(ctx, k)) } catch (_) { return false } }
  return decorOpen(bot, st, now).some((c) => usable(bot, c.kind, ctx) > 0 || (!dry.has(c.kind) && !parked(c.kind)))
}
// The deepest rung a decor kind came from this fetch cycle (chest < craft <
// smelt < gather); a leg that finds stock in a chest starts the cycle over.
const SOURCE_RANK = { chest: 0, craft: 1, smelt: 2, gather: 3 }
function noteDecorSource(ctx, kind, src) {
  if (!ctx || !kind) return
  const m = ctx.castleDecorSource || (ctx.castleDecorSource = {})
  if (src === 'chest' || !(SOURCE_RANK[m[kind]] >= SOURCE_RANK[src])) m[kind] = src
}

// A searched site (g0z.19) is announced again once the body stands on it.
function arrive(bot, st) {
  const bp = bodyPos(bot)
  const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
  if (!bp || Math.hypot(bp.x - (st.site.x + w / 2), bp.z - (st.site.z + d / 2)) > Math.max(w, d) / 2) return
  st.announce = false
  const n = blueprint.blueprintOf(st.blueprintVersion).PLAN.filter((c) => blueprint.isPlaceTarget(c.kind)).length
  try { bot.chat(blueprint.say(st.blueprintVersion, `building the castle here at ${st.site.x} ${st.site.y} ${st.site.z} (~${n} blocks)`)) } catch (_) { /* chat best-effort */ }
}

const RECOVERY_HOOKS = {
  placeStairs,
  bkey, done, findItem, fillItem,
  own(ctx, p, name) {
    if (!(ctx.placedByBot instanceof Set)) ctx.placedByBot = new Set()
    ctx.placedByBot.add(`${p.x},${p.y},${p.z}`)
    if (ctx.placedNames instanceof Map) ctx.placedNames.set(`${p.x},${p.y},${p.z}`, name)
  },
  resume(ctx, st, c, outcome) {
    // Only the diagnosed cell reopens, and only after an observed effect.
    const k = bkey(st, c.idx)
    if (outcome === 'correct') delete st.blocked[k]
    else if (st.blocked[k]) { st.blocked[k].retired = false; st.blocked[k].until = 0 }
    if (st.batchStrikes) delete st.batchStrikes[bkey(st, c.idx)]
    ctx.castleGoalIdx = -1
    ctx.castleCell = null
    ctx.castleFails = null
    ctx.castleFar = null
    ctx.castleCursor = 0
    ctx.castleScanAt = 0
  },
}

function castle(bot, ctx, _target, _state, measure = readUntimed) {
  const st = ctx.castle
  if (ctx.fleetCastleWalk?.peerAid && (st?.phase !== 'prep' || ctx.placeInFlight || ctx.digInFlight ||
      ctx.castleBuildFlight || ctx.castleCarry || ctx.castlePickup)) stopStoneWalk(bot, ctx)
  if (!st || !st.site || typeof st.site.x !== 'number') return
  if (st.fleetProject && !fleetWorking(bot, ctx, st)) return
  if (toolPrep.hold(bot, ctx, st)) return
  if (!st.blocked || typeof st.blocked !== 'object') st.blocked = {}
  const now = Date.now()
  const fl = ctx.castleFlight
  if (fl && now - fl.since > build.FLIGHT_TIMEOUT_MS) {
    // Hung own flight: release the seam and strike the cell; a late
    // settlement is ignored through the token.
    ctx[fl.kind] = false
    ctx.castleFlight = null
    const c = fl.cell || blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells[fl.idx]
    if (c && (!st.fleetProject || !done(bot, c))) strike(ctx, st, c, 'flight-hang', now)
  }
  if (ctx.placeInFlight || ctx.digInFlight || ctx.castleBuildFlight) return
  guardCastle(bot, ctx)
  const exterior = exteriorVisits.get(st)
  if (exterior?.lift) return exterior.lift()
  const visit = manualReport.get(st)
  if (visit?.lift) {
    if (manualActive(st, now)) return visit.lift()
    visit.cancelLift()
  }
  const recoveryCells = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells
  if (!st.fleetProject && cellRecovery.tick(bot, ctx, st, recoveryCells, now, RECOVERY_HOOKS)) return
  if (st.announce) arrive(bot, st)
  if (ctx.castlePickup && pickup(bot, ctx)) return
  if (ctx.castleCarry && stow(bot, ctx, st, now)) return
  if (!ctx.castleWord?.groundWork && (supplyTower(bot, ctx, now) || clearDeparture(bot, ctx, now))) return
  // The missing stripe used to monopolise the climb even when the
  // exterior worker was standing beside a full column of scaffolds.
  if (!ctx.castleWord?.groundWork && ctx.castleWord?.glazing !== st && startExterior(bot, ctx, st, now)) return
  if (st.phase === 'prep') {
    let list = measure('prep_targets', () => prepTargets(bot, ctx, st, now))
    const readChoice = () => measure('fleet_prep_choice', () => fleetPrepChoice(bot, ctx, st, list, now, measure))
    let choice = st.fleetProject && readChoice()
    if (choice && !choice.bedEdge && !choice.cell && !choice.waiting && !ctx.castlePrep.unknown && ctx.castlePrep.at !== now) {
      // A site can change after the cached scan. Verify before claiming ready.
      list = measure('prep_targets', () => prepTargets(bot, ctx, st, now, true))
      choice = readChoice()
    }
    if (ctx.fleetCastleWalk?.cap && (!choice?.approvedCap || choice.cell.idx !== ctx.fleetCastleWalk.cap.cell.idx)) stopStoneWalk(bot, ctx)
    if (ctx.fleetCastleWalk?.peerAid && (!choice?.waiting || choice.cell || choice.job || choice.offer?.funded ||
        choice.departure || choice.independent?.funded)) stopStoneWalk(bot, ctx)
    const relocating = ctx.fleetCastleWalk
    if (relocating?.relocate) {
      // Work found on the way (or a peer freed a blocker) ends the walk; the dispatcher below takes it.
      const actionable = choice?.cell || choice?.offer || choice?.departure || choice?.independent?.cell ||
        (choice?.job && !cleanupWaiting(bot, ctx, st, choice.job))
      const end = relocateEnd(bot, ctx, st, relocating, now) || (actionable && 'work-found')
      if (!end) return
      // The ordinary castle recheck runs from here on this tick's read.
      stopStoneWalk(bot, ctx, end)
    }
    const departing = ctx.fleetCastleWalk
    if (departing?.departure) {
      if (continuingDeparture(bot, ctx, st, choice, now)) return
      const arrived = (!departing.wallUse || choice?.wallUse) && arrivedDeparture(bot, ctx, st, departing)
      stopStoneWalk(bot, ctx)
      if (!arrived) { ctx.castlePrep.departureRetryAt = now + OCC_WAIT_MS; return }
      if (departing.bedDeparture) console.log('castle: grounded off the bed')
      const needed = choice?.offer || choice?.independent
      if (needed && (choice.offer || needed.cell) && !needed.funded) { stepDone(ctx); return }
    }
    // One-shot registry request (h0lo.6). Only departure changes the order:
    // wall access and blocker clearance are already the default when offered.
    const request = ctx.castlePrepRequest
    if (request) {
      ctx.castlePrepRequest = null
      const live = request.project === st && request.gen === stepGen(ctx)
      const take = live && request.id === 'departure' && choice?.waiting && !choice.job && !choice.departure && ctx.castlePrep?.departure
      if (take) choice.departure = ctx.castlePrep.departure
      // h0lo.22: lift held cells once per request; the next read digs them under the usual guards and strike ladder.
      const held = live && request.id === 'clear-blocker' ? ctx.castlePrep?.blockers?.held || [] : []
      // Only the wait ends: tries stay, so a cell that keeps failing still retires.
      for (const k of held) if (st.blocked?.[k] && !st.blocked[k].retired) st.blocked[k].until = now
      if (held.length) console.log(`castle prep lifted ${held.length} held cell(s)`)
      console.log(`castle prep request ${request.id} ${!live ? 'stale' : take ? 'departure' : 'default-order'}`)
      if (take) {
        walkFromSupport(bot, ctx, st, choice.departure, now, false, choice.wallUse)
        // Keep the requested walk alive while still on the origin block; its own guards still apply.
        if (ctx.fleetCastleWalk?.departure) ctx.fleetCastleWalk.requested = true
        return
      }
    }
    if (choice?.departure) {
      walkFromSupport(bot, ctx, st, choice.departure, now, choice.bedDeparture, choice.wallUse)
      return
    }
    if (choice?.bedEdge) return
    if (choice?.relocate && !relocating?.relocate) {
      relocateWalk(bot, ctx, st, choice.relocate, now)
      if (ctx.fleetCastleWalk?.relocate) return
    }
    if (choice && bot.supportsGuardedDig === true) {
      const job = choice.job
      if (choice.offer || (job && !job.error && job.owner === bot.username && job.mode !== 'finished')) {
        const hooks = choice.hooks || accessHooks(bot, ctx, st, new Set(), {})
        if (wallAccess.tick(bot, ctx, st, choice, job, hooks)) return
      }
    }
    if (choice?.waiting || choice?.independent?.checkContinuation) {
      const local = choice.independent
      // A jump temporarily disconnects the route scan from the floor.
      // Let the current placement walk land before evaluating a missing stance.
      const walk = ctx.fleetCastleWalk
      if (choice.waiting && !local.cell && walk?.stone >= 0 && !walk.cap && walk.project === st &&
          walk.gen === stepGen(ctx) && walk.goal === bot.pathfinder.goal && now < walk.until &&
          bot.entity.onGround === false && bot.pathfinder.isMoving()) return
      if (choice.waiting && startPrepLift(bot, ctx, st, choice, now)) return
      if (choice.waiting) reportPrepWait(bot, st, choice.waiting, choice.reason, local)
      if (local.cell && local.funded) workIndependentStructure(bot, ctx, st, local, now)
      else if (choice.waiting && choice.hooks && wallAccess.yieldPeerAid(bot, ctx, st, choice.hooks, choice.access, choice.policy)) return
      else stopStoneWalk(bot, ctx)
      return
    }
    if (choice?.approvedCap) {
      const face = capArrival(bot, ctx, st, choice, now)
      if (face) {
        prepWorkNote(ctx, choice.cell, now)
        digCell(bot, ctx, st, choice.cell, now, { ...choice, face })
      }
      return
    }
    stopStoneWalk(bot, ctx)
    const c = choice ? choice.cell : nearestPrep(bot, list.filter((o) => !done(bot, o) && !(st.blocked[bkey(st, o.idx)] && st.blocked[bkey(st, o.idx)].until > now)))
    if (c) {
      if (!ctx.castlePrepSaid) {
        ctx.castlePrepSaid = true
        const n = (p) => list.filter((o) => o.prep === p).length
        try { bot.chat(blueprint.say(st.blueprintVersion, `preparing the castle site: ${n('log')} logs to chop, ${n('cut')} blocks to cut, ${n('fill')} holes to fill`)) } catch (_) { /* chat best-effort */ }
      }
      if (choice && c.prep) prepWorkNote(ctx, c, now)
      work(bot, ctx, st, c, now, 'preparing the site')
      return
    }
    // An unloaded column is not a prepared one (g0z.15): work the body this
    // tick (the walk loads the site) without skipping prep for good.
    if (!(ctx.castlePrep && ctx.castlePrep.unknown)) {
      st.phase = 'body'
      if (ctx.castlePrepSaid) {
        ctx.castlePrepSaid = false
        try { bot.chat(blueprint.say(st.blueprintVersion, 'castle site ready, starting to build')) } catch (_) { /* chat best-effort */ }
      }
    }
  }
  upkeepRate(ctx, null, now)
  const { cells, key } = blueprint.absPlan(st.site, st.rot, st.blueprintVersion)
  const fullBefore = ctx.castleScanAt
  const r = pick(bot, ctx, st, cells, key, now)
  // Holes ride along on every pick (vmzq.27): building past them or waiting
  // on them, one shared line (sayHoles) that re-chats only on a new hole.
  const holes = holesOf(bot, st, cells)
  sayHoles(bot, ctx, st, holes, now)
  // Unloaded site (vmzq.29): null blocks read as undone, so a far respawn
  // read 0/1722 and the walk back counted as fresh progress. Off-site the
  // last value stands (as in menuFact).
  if (ctx.castleScanAt !== fullBefore && siteLoaded(bot, st)) { progress(bot, st, cells, ctx); checkBuilt(bot, st, cells, ctx) }
  // Dark cells first while a torch is on hand (prod 2026-11-16: mobs spawn
  // in the dark site by day); none on hand, menuFact words torch-none.
  const priority = maintenanceChoice(bot, ctx, st, cells[r.idx], now)
  if (priority && priority !== cells[r.idx]) {
    if (priority.glazing) {
      if (!findItem(bot, 'pane', ctx)) return stepDone(ctx)
      return work(bot, ctx, st, priority, now, 'glazing Gothic windows')
    }
    if (priority.roofLighting) {
      if (!findItem(bot, 'torch', ctx)) return stepDone(ctx)
      return work(bot, ctx, st, priority, now, 'lighting the Gothic roof')
    }
    if (priority.moatUntil && !fillItem(bot, ctx)) return moatSupply(bot, ctx, st, priority)
    if (fenceDecor(priority)) {
      if (shortOf(bot, ctx, priority)) stepDone(ctx)
      else work(bot, ctx, st, priority, now, 'repairing the fence')
      return
    }
    upkeepRate(ctx, inReach(bot, priority) ? 'work' : 'walk', now)
    work(bot, ctx, st, priority, now, priority.lining ? 'lining the moat' : priority.prep === 'fill' ? 'filling a floor hole' : 'clearing scaffold')
    return
  }
  if (!priority && usable(bot, 'torch', ctx) > 0 && siteLoaded(bot, st)) {
    const dk = nextDark(st, darkTargets(bot, ctx, st, now), now)
    if (dk) { work(bot, ctx, st, dk, now, 'lighting a dark spot'); return }
  }
  const sill = sillFirst(bot, ctx, st, r.idx < 0 ? null : cells[r.idx], now)
  if (sill) { work(bot, ctx, st, sill, now, 'laying the door sill'); return }
  // Transit backfill (idkcraft-pjsl): a below-grade hole no plan covers,
  // one cell per tick once no plan cell is workable — before the waiting
  // branch, so a hole in backoff never starves the floor.
  let owedIdle = false // upkeep cells listed, none workable now
  if (r.idx < 0 && st.phase !== 'prep') {
    // Sweep before fill (prod bot4 2026-11-17: 500 holes kept the fill
    // first every tick and clutter never fell); failing litter retires on
    // the strike ladder, so it cannot starve the fill in turn.
    // Waiting plan cells sit in backoff: the sweep runs meanwhile.
    // Nearest-first across kinds (prod bot3: litter never ran out, fill
    // never ran): the latched target keeps the tick, else the closer cell.
    const lits = litterTargets(bot, ctx, st, now)
    const lit = nextLitter(st, lits, now, bot, ctx)
    const fills = fillTargets(bot, ctx, st, now)
    const fill = fillItem(bot, ctx) ? nextFill(st, fills, now, bot, ctx) : null
    const pick = pickUpkeep(bot, ctx, lit, fill)
    if (pick) {
      upkeepRate(ctx, inReach(bot, pick) ? 'work' : 'walk', now)
      work(bot, ctx, st, pick, now, pick === lit ? 'clearing scaffold' : 'filling a floor hole')
      return
    }
    if (lits.length) upkeepRate(ctx, 'stuck', now)
    owedIdle = lits.length > 0 || fills.length > 0
    if (owedIdle) requeueRetired(bot, ctx, st, now) // struck upkeep cells return after their bound
    const left = lits.filter((o) => !((st.blocked || {})[bkey(st, o.idx)] || {}).retired).length
    if (left && !(ctx.castleUpkeepStuckAt > now - 60000)) {
      ctx.castleUpkeepStuckAt = now
      console.log(`castle upkeep stuck reachable=0 left=${left}`)
    }
  }
  if (r.idx < 0) {
    // A big castle always has some hole in backoff: held decor is laid
    // meanwhile, else the waiting branch below starved glazing forever.
    if (r.waiting && st.phase === 'complete' && decorTick(bot, ctx, st, now)) return
    if (r.waiting) {
      // Every remaining cell is waiting out a backoff (or owed): the holes
      // line above says which; the step fails so the body does side work
      // until a retry comes due. A waiting dig with no hole is held by
      // interior work (never by a backoff), so it keeps its own status.
      if (!holes.length) st.status = `waiting on ${r.waiting.x} ${r.waiting.y} ${r.waiting.z} (${r.waiting.kind})`
      stepFailed(ctx, 'blocked')
      return
    }
    // Litter (g0z.14 box scan, g0z.44 band scan on a complete castle):
    // the sweep runs before decor.
    const lit = nextLitter(st, litterTargets(bot, ctx, st, now), now, bot, ctx)
    if (lit) { work(bot, ctx, st, lit, now, 'clearing scaffold'); return }
    // Decor (g0z.31): a complete castle lays its panes (g0z.32: and
    // banners) through the same placeCell; phase stays 'complete'
    // (residence/stockpile read it). First open cell whose kind is held.
    if (st.phase === 'complete') {
      if (decorTick(bot, ctx, st, now)) return
    }
    // Holes stay on the status past completion (sayHoles set it above),
    // so 'castle' keeps reporting the gaps, not just 'complete'.
    if (st.fleetProject && !builtOut(bot, st, cells)) {
      st.status = 'waiting for missing castle cells'
      stepFailed(ctx, 'blocked')
      return
    }
    if (!holes.length) st.status = 'complete'
    // Listed upkeep cells all retired/backing off: 'done' would re-pick the
    // castle every tick (prod bot4: stuck=397 of 397); idle yields the body.
    if (owedIdle) stepFailed(ctx, 'idle')
    else stepDone(ctx)
    markComplete(bot, st, ctx)
    return
  }
  let c = cells[r.idx]
  if (st.fleetProject && builderKind(c.kind)) {
    // The pinned approach stays first until the world or retry state changes.
    const batch = castleBuilderCells(bot, ctx, st, rank(c))
    if (batch && st.blueprintVersion !== 200006) {
      // Compact plans and lighthouse courses rely on the original spread.
      c = batch.cells.find(o => o.idx === st.fleetCell) || batch.cells[Math.floor(Math.random() * batch.cells.length)]
    } else if (batch) {
      c = batch.cells[0]
      const member = fleetCastle.memberIndex(bot)
      if (member && c.idx !== st.fleetCell) {
        // Peers may not see each other. Split ties locally without sending
        // anyone out of reach when a placement is available from here.
        const first = c
        const local = batch.cells.filter(o => reachable(bot, first) ? reachable(bot, o)
          : Math.hypot(o.x - first.x, o.z - first.z) <= 4)
        c = local[member % local.length]
      }
    }
    if (batch) st.fleetCell = c.idx
  }
  const obstruction = spiralObstruction(bot, ctx, st, c, now)
  if (obstruction) return work(bot, ctx, st, obstruction, now, 'clearing lighthouse stairs')
  work(bot, ctx, st, c, now, 'building')
}

// Access rows (h0lo.6): probes read only what the last castle read cached on
// ctx.castlePrep; a moved body (observedFleetPrep gone) reads unknown. start
// leaves a one-shot request the next castle tick honours (see castlePrepRequest).
// Tier 'access' keeps them out of goal.js startFirst('prep'): no decision change.
const optionProbes = require('../option-probes')
const feetKey = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
function accessRow(id, read) {
  optionProbes.register({ id, tier: 'access',
    probe(bot, ctx) {
      const prep = ctx.castlePrep, pose = prep?.readPose, p = bot.entity?.position
      if (!pose || !p || pose.project !== ctx.castle || pose.dimension !== bot.game?.dimension || pose.feet !== feetKey(p)) {
        return { feasible: false, why: 'unknown' }
      }
      return read(prep)
    },
    start(bot, ctx) {
      ctx.castlePrepRequest = { id, project: ctx.castle, gen: stepGen(ctx) }
      return { action: 'castle', sprint: false, source: 'goal-fsm' }
    } })
}
accessRow('wall-access', p => p.wallDenial === 'offer' ? { feasible: true, why: 'offer', cost: null, gain: null }
  : { feasible: false, why: p.wallDenial || 'unread' })
accessRow('departure', p => p.bedDeparture ? { feasible: true, why: 'bed-exit', cost: null, gain: null } : p.departure ?{ feasible: true, why: p.departure.repair ? 'root-repair' : 'support', cost: null, gain: null }
  : { feasible: false, why: p.departureRetryAt > Date.now() ? 'retry-hold' : 'none' })
accessRow('clear-blocker', p => p.blockers?.clearable ? { feasible: true, why: 'clearable', cost: null, gain: p.blockers.clearable }
  : p.blockers?.held?.length ? { feasible: true, why: 'held', cost: null, gain: p.blockers.held.length }
  : { feasible: false, why: !p.blockers ? 'unread' : p.blockers.retired ? 'retired' : 'none' })
// relocate-stance (h0lo.8): the castle default walks it; start only re-requests the castle tick.
accessRow('relocate-stance', p => p.relocate?.to ? { feasible: true, why: `side-${p.relocate.side}`, cost: p.relocate.cost, gain: p.relocate.gain }
  : { feasible: false, why: p.relocate?.why || 'unread' })

module.exports = castle
module.exports.holesOf = holesOf
module.exports.sayHoles = sayHoles
module.exports.MAX_HOLE_TRIES = MAX_HOLE_TRIES
module.exports.stairStance = stairStance
module.exports.PROTECTED_MAX_TRIES = PROTECTED_MAX_TRIES
module.exports.blockCell = blockCell
module.exports.BUILD_MISS_TRIES = BUILD_MISS_TRIES
module.exports.STRIKE_WIDE_CAP = STRIKE_WIDE_CAP
module.exports.guardCastle = guardCastle
module.exports.backoffMs = backoffMs
module.exports.STRIKES = STRIKES
module.exports.FULL_RESCAN_MS = FULL_RESCAN_MS
// Castle material for the stockpile reserve. With the castle state, only
// the kinds its plan uses (g0z.12: a v1 castle never hoards logs/chests).
module.exports.isMaterial = (name, st) => typeof name === 'string' && Object.entries(ITEM).some(([kind, want]) =>
  want(name) && (!st || kind in blueprint.billOfMaterials(blueprint.blueprintOf(st.blueprintVersion).PLAN) ||
    (blueprint.DECOR[blueprint.blueprintOf(st.blueprintVersion).version] || []).some((c) => c.kind === kind)))
module.exports.siteLoaded = siteLoaded
module.exports.menuFact = menuFact
module.exports.litterTargets = litterTargets
module.exports.wellFloor = wellFloor
module.exports.fillTargets = fillTargets
module.exports.moatChoice = moatChoice
module.exports.standFill = standFill
module.exports.nextFill = nextFill
module.exports.pickUpkeep = pickUpkeep
module.exports.darkTargets = darkTargets
module.exports.darkOf = darkOf
module.exports.darkAskOpen = darkAskOpen
module.exports.FILL_BASE = FILL_BASE
module.exports.FILL_RING = FILL_RING
module.exports.FILL_DEPTH = FILL_DEPTH
module.exports.fillBase = fillBase
module.exports.fillOf = fillOf
module.exports.scaffoldShape = scaffoldShape
module.exports.LITTER_BOX_BASE = LITTER_BOX_BASE
module.exports.LITTER_BAND_BASE = LITTER_BAND_BASE
module.exports.litterCell = litterCell
module.exports.bandOf = bandOf
module.exports.boxOf = boxOf
module.exports.LITTER_MAX_TRIES = LITTER_MAX_TRIES
module.exports.fenceGaps = fenceGaps
module.exports.fenceStatus = fenceStatus
module.exports.maintenanceFence = maintenanceFence
module.exports.decorOpen = decorOpen
module.exports.glazingChoice = glazingChoice
module.exports.reopenRepairs = reopenRepairs
module.exports.builtOut = builtOut
module.exports.checkBuilt = checkBuilt
module.exports.upkeep = upkeep
module.exports.rank = rank
module.exports.siteCheck = siteCheck
module.exports.siteEval = siteEval
module.exports.largeCastle = largeCastle
module.exports.facing = facing
module.exports.LEVEL_FIRST = LEVEL_FIRST
module.exports.startSiteSearch = startSiteSearch
module.exports.stepSiteSearch = stepSiteSearch
module.exports.SEARCH_RADIUS = SEARCH_RADIUS
module.exports.SEARCH_SCANS = SEARCH_SCANS
module.exports.EARTH_BUDGET = EARTH_BUDGET
module.exports.progressByKind = progressByKind
module.exports.progress = progress
module.exports.savedEstateDeny = savedEstateDeny
module.exports.castleMilestone = castleMilestone
module.exports.castleRate = castleRate
module.exports.usable = usable
module.exports.kindOf = kindOf
module.exports.noteDry = noteDry
module.exports.dryKinds = dryKinds
module.exports.noteDecorSource = noteDecorSource
module.exports.placeFaced = placeFaced // g0z.50: the g0z.47 stairs reuse the faced placement
module.exports.placeStairs = placeStairs
module.exports.done = done
module.exports.batchPending = batchPending
module.exports.castleBuilderCells = castleBuilderCells
module.exports.castleBuilderBatch = castleBuilderBatch
module.exports.CASTLE_BUILDER_KINDS = CASTLE_BUILDER_KINDS
module.exports.stateAt = stateAt
module.exports.findItem = findItem
module.exports.fillItem = fillItem
module.exports.dirtOnHand = dirtOnHand
module.exports.SHELTER_RESERVE = SHELTER_RESERVE
module.exports.held = held
module.exports.reserveOf = reserveOf
module.exports.BATCH = BATCH
module.exports.BATCH_OF = BATCH_OF
module.exports.batchOf = batchOf
module.exports.entrance = entrance
module.exports.SITE_WALK_DIST = SITE_WALK_DIST
module.exports.siteLoaded = siteLoaded
module.exports.manualTidy = manualTidy
module.exports.manualActive = manualActive
module.exports.manualGrounds = (st, now) => manualActive(st, now) && !repairSupply.has(st)
module.exports.tidyDue = tidyDue
module.exports.nearSite = nearSite
module.exports.coveredRepair = coveredRepair
module.exports.releaseRepairGoal = releaseRepairGoal
module.exports.tidyMs = tidyMs
module.exports.siteDist = siteDist
// Castle unreachable / strike tracking (qxql.17)
module.exports.far = far
module.exports.nextLitter = nextLitter
// Task executive (vmzq.2): prep remaining for the stall clock (cached 30 s).
module.exports.prepTargets = prepTargets
module.exports.stopStoneWalk = stopStoneWalk
module.exports.nearestPrep = nearestPrep
// Site storage (vmzq.39): stockpile reuses the stow ring and the door path.
module.exports.stowSpot = stowSpot
module.exports.onDoorPath = onDoorPath
module.exports.RECOVERY_HOOKS = RECOVERY_HOOKS
module.exports.requeueRetired = requeueRetired
module.exports.clearRepairYield = clearRepairYield
module.exports.upkeepStats = upkeepStats
module.exports.stepMove = stepMove
module.exports.repairApproach = repairApproach
module.exports.peek = peek // test seam: the arbiter's next cell (castle-scale resume)
module.exports.castleBuilderBatch = castleBuilderBatch
module.exports.pick = pick
module.exports.placeCell = placeCell
module.exports.digCell = digCell
module.exports.upkeepDone = upkeepDone
module.exports.spiralObstruction = spiralObstruction
module.exports.isLitter = isLitter
module.exports.litterRate = litterRate
module.exports.upkeepLog = upkeepLog
module.exports.rideDown = rideDown

module.exports.supplyDeparture = supplyDeparture

module.exports.retreatTower = ctx => ctx.step === 'castle' && !!exteriorVisits.get(ctx.castle)?.retreat?.()
module.exports.liftActive = st => !!exteriorVisits.get(st)?.lift || !!manualReport.get(st)?.lift
module.exports.towerAloft = st => !!exteriorVisits.get(st)?.aloft?.()
module.exports.clearDeparture = clearDeparture
module.exports.supplyTower = supplyTower
module.exports.liftEligible = liftEligible
module.exports.startPrepLift = startPrepLift

module.exports.prepVerge = prepVerge
module.exports.repairEntry = repairEntry
