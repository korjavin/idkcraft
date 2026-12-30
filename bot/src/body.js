'use strict'

// Body lease (idkcraft-6x7.3): one owner of the body per tick.
//
// WHY: the body had no single owner. Ownership was the runTick if-ladder
// plus ~30 side writers: setGoal in 25 files, control states in 6, two
// packet-tap monkeypatches over each other, pillar timers between ticks,
// and 12 sites writing the shared Movements (the p4s/68p/7gt bug class
// and the 3nt.24 sprint chain). This module does NOT migrate the 25
// setGoal files (out of budget, and re-routing every behaviour would
// change the algorithms the oracle measures). It owns the two things a
// central lease can own without touching behaviour code:
//
//   1. pickOwner(ctx): the runTick priority ladder as a pure function.
//      runTick evaluates it once per tick at tick start into a fresh
//      ctx.body = { owner }.
//   2. movementsFor(): the ONLY function that assigns Movements flags
//      (allowSprinting/canDig/allowParkour) anywhere in bot/src.
//      claimBody() applies it on every claim; per-tick staleness
//      (step/phase/keys) is corrected by same-owner refresh claims at
//      the dispatch points that learn fresh facts.
//
// The ownership wrapper is claimBody(): it checks prev-vs-next, logs the
// handover, and runs the single cleanup on a switch (setGoal(null) when a
// goal is live, clearControlStates, movementsFor). It also carries a
// tripwire: flags that moved without passing through movementsFor log
// once per flag per process. The wrapper observes, it never blocks —
// blocking a between-ticks writer would change behaviour.
//
// KNOWN SIDE WRITERS (out of the lease by bead scope, observe-only):
//   - recover.js pillar/jump timers: setControlState between ticks.
//   - deep.js RET_POP_SNEAK_MS timer: sneak release between ticks.
//   - unpin.js / decontact.js packet taps (wired in index.js main()):
//     cloned packets below the pathfinder, not goals or flags.
//   - greet.js arrival sneak: control states on the greet edge.
//   - fleeReflex (reflexes.js): a stateless reflex with a self-managed
//     goal key and default flags. It rides the tick's baseline owner on
//     purpose: claiming per flee tick would null+replan the away-goal
//     every tick for zero flag benefit.

// Baseline owners. Dynamic arms the ctx cannot see share 'idle': the
// brain's follow/fight/roam (the brain answer is unknowable at tick
// start), the homing walk (target visibility needs the bot), and the
// flee reflex (stateless, see above). They all drive default flags with
// self-managed goal keys, so sharing the baseline needs no lease edge —
// and per-action owners would switch+cleanup on every follow<->fight
// flap, nulling a live goal the same-key path never re-issues.
function pickOwner(ctx) {
  if (!ctx) return 'idle'
  if (ctx.paused) return 'stop'
  if (ctx.breath) return 'breath' // episode latch: the reflex owns while latched
  if (ctx.deforest) return 'deforest'
  if (ctx.stuck) return 'recover' // fact from the previous tick's stuck.update
  if (ctx.comehome) return 'comehome'
  if (ctx.gocastle) return 'gocastle'
  if (ctx.lead) return 'lead'
  if (ctx.bring) return 'bring'
  if (ctx.flat && !ctx.flat.parked) return 'flat'
  if (ctx.inShelter) return 'shelter'
  if (ctx.work) return 'work'
  return 'idle'
}

// Per-tick dispatch stashes, cleared by resetTick() at tick start:
//   ctx.followRan: follow() dispatched this tick (brain follow or the
//     fight given-up shadow). Proves a live follow key is fresh, so a
//     manual work step never sprints on a stale one.
//   ctx.shelterLeg: { x, y, z } anchor (the door-out or meet cell) when
//     a shelter leg (gohome walk, comehome walk/seat) dispatched.
//   ctx.intruderFight: g9cj, fighting a mob inside our own home box: no-dig,
//     the pursuit must never open a wall or partition. Sticky while
//     inShelter (index.js sets/clears it each fight/non-fight tick).
//   ctx.deepRan: deep() dispatched this tick. Deep runs inside
//     applyDecision (via gear), so an extra would die at the pre-claim
//     and the post-dispatch refresh would reopen the drill (revmux
//     6x7.3 core-1); the stash survives it like followRan.
function resetTick(ctx) {
  if (!ctx) return
  ctx.followRan = false
  ctx.shelterLeg = null
  ctx.deepRan = false
  if (!ctx.inShelter) ctx.intruderFight = false // sticky while sheltered: the tick-start claim must keep no-dig across the brain await
}

// No-dig borrows. The gohome walk and the comehome walk/seat never dig:
// with the house unbreakable A* prefers tunneling through dirt beside
// the walls over routing around (live 8kc). Both conditions are
// owner-independent on purpose: they mirror the old tick-start exemption
// exactly, including its stickiness — a preempted walk (flee/fight ticks
// that never dispatch the walk) keeps no-dig, same as before. Only an
// order/stop/fresh-work (which clears ctx.gohome) or a phase/step move
// re-opens the drill. Deep borrows differently (see movementsFor): the
// old tick start never exempted it, so it borrows only via its dispatch
// stash, never from ctx (a stale ctx.deep borrows nothing).
function gohomeWalk(ctx) {
  return !!(ctx && ctx.work && ctx.step === 'gohome' && ctx.gohome &&
    ctx.gohome.phase === 'walk' && ctx.home && ctx.home.site)
}

function meetDig(ctx) {
  const o = ctx && ctx.comehome
  return !!(o && !o.exiting && (o.phase === 'walk' || o.phase === 'seat'))
}

function castleWalk(ctx) {
  const o = ctx && ctx.gocastle
  if (o && o.phase === 'walk') return true
  // Return-to-site (idkcraft-vmzq.50): the work step walks the same
  // no-dig surface route as the order — a digging 400-block walk
  // tunnels hills and descends into caves (run8: drowned at y11).
  // R1: the climb leg digs (a sealed up-goal has no walkable path) —
  // the no-dig borrow lifts while its mode flag stands. The flag (not
  // the goal key): the behaviour sets it before the claim, so the
  // first climb plan already computes with digging movements.
  if (ctx && ctx.work && ctx.step === 'gocastle' && ctx.stepStatus === 'running') {
    try {
      if (ctx.gosite && ctx.gosite.climbing) return false
    } catch (_) { /* borrow stands */ }
    return true
  }
  return false
}

// Flat-gate inputs, verbatim from follow.js (5vv) and home.js (rw4.10):
// sprint only when far and every plan node within one sprint tick is
// level with the feet; a +1 anywhere in the window kills it before the
// sprint-jump can wedge against the step face (3nt.24). Planning rides
// the same movements object, so an open gate also holds parkour off — a
// maxD=4 plan would strand the next sprint-off tick.
const danger = require('./danger')
const swim = require('./swim')
const reach = require('./reach')
const castle = require('./castle') // pure blueprint data
const SOIL = new Set(['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'mud', 'clay']) // idkcraft-pjsl core-2: dirt-family ground only (bridge/mine.js mirrors the list — bridge/ cannot require outside bridge/)
const { STONE_ITEMS, isStone } = castle

const SPRINT_DIST = 8
const SPRINT_LOOKAHEAD = 6

function planFlat(nodes, bp) {
  if (!bp || !Array.isArray(nodes) || nodes.length === 0) return false
  return nodes.every((n) => {
    if (!n || typeof n.y !== 'number') return false
    if (typeof n.x === 'number' && typeof n.z === 'number' &&
      Math.hypot(n.x - bp.x, n.z - bp.z) > SPRINT_LOOKAHEAD) return true
    return Math.floor(n.y) === Math.floor(bp.y)
  })
}

function bodyPos(bot) {
  try {
    const p = bot && bot.entity && bot.entity.position
    if (p && typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number') return p
  } catch (_) { /* unknown body */ }
  return null
}

// movementsFor(): the single Movements write site. Computes the flag
// triple from (owner, step/phase, dispatch stashes, live geometry) and
// assigns it onto ctx.movements. No other function in bot/src assigns
// allowSprinting/canDig/allowParkour.
//
// extra selects the application mode:
//   - tick-start / pre-dispatch claims pass nothing (or { walk: true }
//     from the walk dispatch sites that borrow pre-issue): canDig
//     policy + forced sprint defaults.
//     Sprint gates need fresh keys, which only exist post-dispatch —
//     enabling sprint on a stale follow key would plan a fight goal at
//     maxD=4 and execute it sprint-off (the 5vv bug, injected).
//   - post-dispatch refreshes pass { sprint: true, target, dist } with
//     the dispatch's own target/state: full policy, current inputs.
// canDig is mode-independent: borrows are step/phase-scoped and must
// hold pre-issue (the walk plans no-dig) and across preempted ticks.
// Write targets: ctx.movements first, plus bot.pathfinder.movements when
// it is a distinct object. Production wires both to the same object
// (setMovements), but the old sites split shapes — home.js wrote the
// pathfinder's, follow.js the ctx's, deep.js ctx-first-fallback — and the
// e2e fake carries only the pathfinder's. The union preserves all three.
function movementTargets(bot, ctx) {
  const out = []
  try {
    if (ctx && ctx.movements) out.push(ctx.movements)
    const pm = bot && bot.pathfinder && bot.pathfinder.movements
    if (pm && pm !== (ctx && ctx.movements)) out.push(pm)
  } catch (_) { /* targets best-effort */ }
  return out
}

// Castle stone (g0z.18): the pathfinder scaffolds with any castle stone
// (scafoldingBlocks = dirt + castle.STONE_ITEMS — vmzq.38: the quarry's
// granite/diorite/andesite too; "cobble" below means that set), so the castle walk to its site
// pillared/bridged the quarried batch away. The castle climbs its own
// stairs (reach invariant).
// Walk-proof store (idkcraft-vmzq.31): g0z.18 put cobble back into the
// scaffold set at or below the SCAFFOLD_LOW reserve ("that is the
// reserve's job") — and the castle/castlefetch walks pillared the last 16
// away (prod run6: scaffold 16 -> 0, then the night shelter pillar failed
// with an empty kit). On the castle and castlefetch steps cobble is now
// walk-proof while any dirt is held: dirt walks (fetch-leg spoil refills
// it, below-16 equip too), cobble stays for laying and the night pillar
// (and the gocastle return walk, vmzq.50 — same walk-proof family).
// Past the shield (zero dirt) the walks spend the 24-stone buffer first
// (castle.js reserveOf). Cobble
// scaffolds only with no dirt held (the vmzq.29 rule — the set never reads
// effectively empty, so the run6 pit wedge cannot recur). Dirt is the
// shield: the castle prep gate (castle.js SHELTER_RESERVE) never spends
// the last dirt, so the shield holds between refills. Returns only the
// step match; the otherScaffold gate in movementsFor does the dirt check,
// so the strip never fires without dirt in hand.
function castleStone(bot, ctx) {
  try {
    if (!ctx || !ctx.work || (ctx.step !== 'castle' && ctx.step !== 'castlefetch' && ctx.step !== 'gocastle')) return false
    return true
  } catch (_) { return false }
}

// vmzq.29: dirt-only with no dirt is an EMPTY scaffold set — prod run6 sat
// 4 min wedged in a pit (no_scaffolding_blocks) 500 blocks off, then
// parked. Holding no other scaffold item, cobble scaffolds again: the walk
// spends at most its climb.
function otherScaffold(bot, mov) {
  try {
    const byName = bot.registry.itemsByName
    return (bot.inventory.items() || []).some((it) => it && !isStone(it.name) && (it.count | 0) > 0 &&
      byName[it.name] && mov.scafoldingBlocks.includes(byName[it.name].id))
  } catch (_) { return false }
}

function scaffoldCobble(bot, mov, on) {
  const list = mov.scafoldingBlocks
  const byName = bot && bot.registry && bot.registry.itemsByName
  if (!Array.isArray(list) || !byName) return
  for (const name of STONE_ITEMS) {
    const it = byName[name]
    if (!it) continue
    const i = list.indexOf(it.id)
    if (on && i < 0) list.push(it.id)
    if (!on && i >= 0) list.splice(i, 1)
  }
}

// Castle break guard, v2 (idkcraft-g0z.55): Baritone plans in the client,
// so the per-cell guard (behaviours/castle.js guardCastle, v1's pathfinder
// castle guard since g0z.2) never reaches it — the bridge only reads an
// exclusionAreasBreak fn's .guardNames into blocksToAvoidBreaking (neuc.27).
// IdkBotV2 also keeps no castle in memory, so this names-only fn rides on
// every Movements whenever BOT_BODY=baritone. Built-only kinds (cobble,
// planks, fences, doors, torches, stairs, panes, ...) ride .banNames into
// blocksToDisallowBreaking — a hard ban: the avoid list is only a ~10x dig
// cost, so a long door detour still lost to a straight tunnel (revmux 01
// core-1). Stone, deepslate (the quarry lays them cobbled) and logs always
// stay in .guardNames (avoid: a cost) so v2 can still tunnel and recover in
// rock. The rest of the natural stone family (granite/diorite/andesite/tuff/
// calcite/smooth_basalt) is laid as mined (vmzq.38), so it joins the ban
// only within CASTLE_ROCK_RANGE of the bot's OWN castle (ctx.castle; never
// the peer's, v1 phase-out): banned everywhere it walled v2 into a cave of
// andesite/granite blobs (stuck oracle CLUSTER-BARE, idkcraft-neuc.46).
// Trade-off: a peer (v1) castle's laid granite is only avoid-guarded from
// v2; its cobble/planks/fences keep the global ban.
// Transit soil (idkcraft-pjsl): natural ground is no castle kind, so the
// guard above never named it and Baritone tunnelled castle floors and fence
// underpassages for transit. Dirt-family ground joins the HARD ban in both
// lists — id-global again (bot2 keeps no ctx.castle, so a near-scope would
// never fire for the prod offender): explicit mine/fill/backfill/lay go
// through bot.dig/bot.placeBlock and the mine's own suspend list
// (bridge/mine.js sends the soil names, the mod drops them for the call;
// bridge/index.js skips break keys mid-mine), never through pathing
// breaks. Rock keeps its near/far treatment above; snow stays out
// (build clears).
// Narrowed (revmux 01 core-2) to dirt-family ground: the first cut banned
// every NATURAL_SOLID name (sand, gravel, sandstone, ice, nether/end
// terrain) — far more than a castle stands on. Stranding trade-off, kept
// deliberately: near a known castle allowPlace=false already holds, so a
// v2 body in a soil-walled pit has no Baritone exit — it can neither break
// nor tower until recover's direct bot.dig prims step in
// (behaviours/recover.js digs cells directly; prims do not path).
// ponytail: id-global — v2 never breaks cobble/planks/fences/dirt-family
// soil while pathing (explicit digs unaffected); a shared castle descriptor
// if v2 must tunnel dirt far from home. v1 never installs it (zero diff).
// ponytail: the rock ban is a radius around the site, not per cell (Baritone
// takes names only); a mod-side box hook if v2 must tunnel granite by a castle.
const BULK_ROCK = new Set(['stone', 'deepslate'])
const LAID_ROCK = new Set(['granite', 'diorite', 'andesite', 'tuff', 'calcite', 'smooth_basalt'])
const CASTLE_ROCK_RANGE = 48 // from the site centre: the castle plus a re-plan's lookahead
let castleNames = null
function castleNamesGuard(bot, near, stuck) {
  const byName = bot && bot.registry && bot.registry.blocksByName
  if (!byName) return null
  if (!castleNames || castleNames.byName !== byName) {
    const kinds = new Set()
    for (const v of Object.keys(castle.BLUEPRINTS)) for (const c of castle.BLUEPRINTS[v].PLAN) kinds.add(c.kind)
    for (const v of Object.keys(castle.DECOR)) for (const c of castle.DECOR[v]) kinds.add(c.kind)
    const live = [...kinds].filter(castle.isPlaceTarget)
    const names = Object.keys(byName).filter((n) => live.some((k) => castle.matches(k, n)))
    const bulk = (n) => BULK_ROCK.has(n) || n.endsWith('_log')
    const far = (n) => bulk(n) || LAID_ROCK.has(n)
    const soil = (n) => SOIL.has(n)
    const soilNames = Object.keys(byName).filter(soil)
    const lists = (avoid) => ({
      guardNames: names.filter(avoid),
      banNames: names.filter((n) => !avoid(n)).concat(soilNames.filter((n) => names.indexOf(n) < 0)),
    })
    // Near the own castle logs are banned too: Baritone paths dug the frame beams (prod frame regress); gather digs via bot.dig.
    // stuck (ctx.ownBreakUntil, owner 2026-11-16): every castle/soil name is avoid (a cost), none banned.
    castleNames = { byName, fn: () => 0, near: lists((n) => BULK_ROCK.has(n)), far: lists(far), stuck: { guardNames: [...new Set(names.concat(soilNames))], banNames: [] } } // fn: names only, no per-cell cost
  }
  // One fn object rides the Movements; the bridge reads its lists per sync.
  // A flip mid-goal re-pushes in movementsFor (one push with the place flip).
  const mode = stuck ? 'stuck' : near ? 'near' : 'far'
  castleNames.flipped = castleNames.mode !== undefined && castleNames.mode !== mode
  castleNames.mode = mode
  Object.assign(castleNames.fn, castleNames[mode])
  return castleNames.fn
}

function inRockRange(p, c) {
  if (!p || !c || !c.site || typeof c.site.x !== 'number') return false
  const { w, d } = castle.siteDimensions(c.rot | 0, c.blueprintVersion)
  return Math.hypot(p.x - (c.site.x + w / 2), p.z - (c.site.z + d / 2)) <= CASTLE_ROCK_RANGE
}

function nearCastle(bot, ctx) {
  try {
    return inRockRange(bodyPos(bot), ctx && ctx.castle) // own castle only: no peerCastle (v1 phase-out)
  } catch (_) { /* no castle read: far */ }
  return false
}

// Castle place guard, v2 (idkcraft-g0z.64): the v1 place guard is a
// per-cell exclusionAreasPlace fn the bridge cannot map (PROTOCOL.md
// "Unmapped ceilings"), and since the g0z.55 break ban Baritone's cheapest
// way into or over a castle is to PLACE — it towered to the windows and
// bridged the fence/moat with throwaway dirt/cobble. Within
// CASTLE_ROCK_RANGE of ANY known castle centre (own, in progress too, and
// every peer's: castle.anyCastle over ctx.knownCastles) allow1by1towers is
// false, except the own lay (a builder batch in flight, or a phase still
// being laid) and the house build (by the OWN castle, or a builder batch
// in flight) nearAnyCastle below, so the
// bridge sends allowPlace=false (bridge/index.js movementsToSettings).
// Explicit places go through bot.placeBlock, not Baritone. Pit recovery
// keeps allowBreak plus the recover prims.
// ponytail: a radius, not the apron (Baritone takes a boolean); a mod-side
// place-box hook if v2 must tower near a castle for anything.
let placeNear
// Farm box (farm-plan W x D from the site corner) plus a margin; only a farm
// builder batch in flight keeps allowPlace (like buildCellsInFlight below):
// crop-cycle and approach walks run under step farmbuild too.
const FARM_MARGIN = 8
function nearFarm(p, ctx) {
  const s = ctx && !ctx.farmBuilderFlight && ctx.farmBuild && ctx.farmBuild.site
  if (!s || !p) return false
  const { W, D, PEN } = require('./farm-plan')
  const width = ctx.farmBuild.pasture ? PEN.x1 - PEN.x0 + 1 : W
  return p.x >= s.x - FARM_MARGIN && p.x <= s.x + width + FARM_MARGIN &&
    p.z >= s.z - FARM_MARGIN && p.z <= s.z + D + FARM_MARGIN && Math.abs(p.y - s.y) <= FARM_MARGIN
}
// A large hall's corners extend past CASTLE_ROCK_RANGE. Guard the
// actual fence line during transit, including the approach from outside.
function nearHallFence(p, ctx, treeGoal) {
  if (!p || ctx?.castleBuildFlight || ctx?.buildCellsInFlight || ctx?.farmBuilderFlight) return false
  return !!castle.anyCastle(ctx, st => {
    if (st.blueprintVersion !== 200006 || Math.abs(p.y - st.site.y) > 3) return false
    const { x0, x1, z0, z1 } = castle.fenceBounds(st)
    const margin = Math.min(p.x - x0, x1 + 1 - p.x, p.z - z0, z1 + 1 - p.z)
    // An attributed tree pillar can rise outside the perimeter. Keep the
    // fence and its two adjacent lanes protected even during a climb.
    if (treeGoal && margin < -2 && treeGoal.y > p.y &&
        treeGoal.x === Math.floor(p.x) && treeGoal.z === Math.floor(p.z)) return false
    return Math.abs(margin) <= 6
  })
}
function nearAnyCastle(bot, ctx) {
  try {
    // Site prep levels the site: Baritone scaffold placed inside it is a new
    // cut, cut and re-placed forever (owner 2026-11-18 left/right loop).
    // Prep fills are explicit placeBlock, so prep never needs allowPlace.
    if (ctx && ctx.step === 'castle' && ctx.castle && ctx.castle.site && ctx.castle.phase === 'prep') return true
    if (reach.live(ctx)) return false // access build to a floating target (reach.js)
    const p = bodyPos(bot)
    // The own castle step always keeps allowPlace: the v2 lay is Baritone's
    // builder ("Starting layer 0"), which places the plan cells itself —
    // guarded by a castle in range it lays nothing (rig lay 76.4 -> 34.1
    // own-guarded; 8.0 with a peer castle in range, the rigs' shared memory
    // dir). The house build keeps its approaches by the OWN castle only
    // (v1's inCastleApron exemption; a peer castle keeps the guard).
    // Complete-phase own castle: only a builder batch in flight keeps it
    // (repair re-issues the schematic). Decor, dig/air cells and the litter
    // sweep walk guarded like v1's placeFn veto (5g43 core-1).
    // h0lo.63: an incomplete castle's approach stepped over the yard fence on
    // scaffold: outside the footprint it walks guarded (the gate); inside, the
    // lay keeps allowPlace.
    if (ctx && ctx.step === 'castle' && ctx.castle && ctx.castle.site &&
      (ctx.castleBuildFlight || (ctx.castle.phase !== 'complete' && castle.inFootprint(ctx.castle, p)))) return false
    // The house builder needs allowPlace for its batch whoever owns the
    // castle in range; approach walks between batches stay guarded (5g43
    // core-2: a peer-castle build ran the builder starved and stalled).
    if (ctx && (ctx.step === 'build' || ctx.step === 'heal') && ctx.buildCellsInFlight) return false
    // h0lo.62: by the farm Baritone stepped over the fence on throwaway blocks
    // and left them; with no place it walks the gate (it opens gates itself).
    if (nearFarm(p, ctx)) return true
    return !!castle.anyCastle(ctx, (c, own) => !(own && ctx.step === 'build') && inRockRange(p, c))
  } catch (_) { /* no castle read: far */ }
  return false
}

function movementsFor(owner, bot, ctx, extra) {
  const movs = movementTargets(bot, ctx)
  if (movs.length === 0) return
  const route = ctx?.fleetCastleWalk
  // A task switch may refresh movement flags before the new handler replaces
  // the goal. Keep the physical stone approach no-dig until it actually ends.
  const stoneWalk = route?.stone != null && route.goal === bot.pathfinder?.goal
  const fleetSiteWalk = stoneWalk || (route && owner === 'work' && ctx.step === 'castle' && route.project === ctx.castle &&
    (extra?.fleetSiteWalk || route.goal === bot.pathfinder?.goal))
  const pitWalk = ctx?.shelter?.dig?.walk
  const fleeWalk = ctx?.fleetFleeWalk && ctx.fleetFleeWalk === bot.pathfinder?.goal
  const pickup = ctx?.gather?.pickup?.goal
  const bankWalk = ctx?.capacityBank?.approachWalk?.goal
  // yurx: a demolition build approach places scaffold but never breaks.
  const demolishBuild = !!(extra?.demolishBuild || (ctx?.demolish?.goal?.build && ctx.demolish.goal === bot.pathfinder?.goal))
  // Completed-site walks must not inherit a recovery's own-break grace
  // or a reach window. Intentional builder batches still place their cells.
  const maintenance = ctx?.castle?.phase === 'complete' && !ctx.castleBuildFlight &&
    (ctx.step === 'castle' || ((ctx.step === 'castlefetch' || ctx.step === 'gocastle') && nearCastle(bot, ctx)))
  // Deforest may place only on its own attributed vertical climb. A normal
  // approach never inherits a reach or own-break window from another step.
  const forest = owner === 'deforest'
  const pillar = forest && ctx.deforest?.pillarGoal && !ctx.deforest.paused && reach.live(ctx) &&
    (extra?.pillarGoal === ctx.deforest.pillarGoal || bot.pathfinder?.goal === ctx.deforest.pillarGoal)
  // Shared grading cuts and fills are explicit. A path to a distant
  // fill must not excavate its own tunnel below the work site.
  const grading = process.env.BOT_BODY === 'baritone' && owner === 'work' && ctx?.step === 'castle' &&
    ctx.castle?.fleetProject && ctx.castle.phase === 'prep'
  // Keep Baritone transit from mining below a fence or building a stile.
  // Explicit builder batches still own their break/place operations.
  const farmWalk = process.env.BOT_BODY === 'baritone' && !ctx?.farmBuilderFlight && (bot.pathfinder?.goal?.penWalk || nearFarm(bodyPos(bot), ctx))
  const hallWalk = process.env.BOT_BODY === 'baritone' && nearHallFence(bodyPos(bot), ctx,
    pillar && ctx.deforest.tree && ctx.deforest.pillarGoal)
  const noEditWalk = hallWalk || farmWalk || grading || (forest && !pillar) || maintenance || extra?.noEditWalk || (ctx?.demolish?.goal && ctx.demolish.goal === bot.pathfinder?.goal && !demolishBuild) || (ctx?.patch?.goal && ctx.patch.goal === bot.pathfinder?.goal) ||
    (pickup && pickup === bot.pathfinder?.goal) ||
    bot.pathfinder?.goal?.shareRetreat || bot.pathfinder?.goal?.tidyWalk || // h0lo.64: tidy walks never edit the world
    bot.pathfinder?.goal?.hostileClusterExit ||
    (bankWalk && bankWalk === bot.pathfinder?.goal) || fleeWalk ||
    ((pitWalk?.dawnExit || pitWalk?.noEdit) && pitWalk.goal === bot.pathfinder?.goal) || stoneWalk ||
    (extra?.fleetSiteWalk && route?.stone != null) || extra?.egressWalk ||
    ctx?.unstickNoEdit || ctx?.temporaryEgressHeld || (ctx?.temporaryEgressGoal && ctx.temporaryEgressGoal === bot.pathfinder?.goal)
  let canDig = true
  let sprint = false
  let parkour = true
  try {
    // A settings sync mid-walk must keep an optional chest visit no-dig.
    const chestWalk = owner === 'work' && ctx.step === 'rest' &&
      ctx.restPeekWalk && bot.pathfinder.goal === ctx.restPeekWalk.goal
    if (owner === 'deforest' || (extra && extra.walk) || ctx.deepRan || ctx.intruderFight ||
      gohomeWalk(ctx) || meetDig(ctx) || castleWalk(ctx) || chestWalk || fleetSiteWalk || noEditWalk || demolishBuild) canDig = false
    if (extra && extra.sprint) {
      const bp = bodyPos(bot)
      const nodes = ctx.lastPathNodes
      const key = (ctx && ctx.lastGoalKey) || ''
      const flat = planFlat(nodes, bp)
      const followGate = ctx.followRan && key.startsWith('follow:') &&
        extra.target && typeof extra.dist === 'number' && extra.dist > SPRINT_DIST && flat
      const leg = ctx.shelterLeg
      const legFar = !!(bp && leg && typeof leg.x === 'number' &&
        Math.hypot(bp.x - (leg.x + 0.5), bp.y - leg.y, bp.z - (leg.z + 0.5)) > SPRINT_DIST)
      const shelterGate = !!leg && (key.startsWith('gohome-') || key.startsWith('comehome-') || key.startsWith('gocastle-')) &&
        legFar && flat
      if (followGate || shelterGate) { sprint = true; parkour = false }
    }
  } catch (_) { /* policy best-effort: defaults stand */ }
  if (forest || noEditWalk || demolishBuild) { sprint = false; parkour = false }
  const keepStone = castleStone(bot, ctx)
  const v2 = process.env.BOT_BODY === 'baritone'
  const v2Guard = v2 ? castleNamesGuard(bot, nearCastle(bot, ctx), !!(!maintenance && ctx && ctx.ownBreakUntil > Date.now())) : null
  const moatWalk = extra?.moatWalk || (bot.pathfinder?.goal?.moatWalk && !ctx?.castleBuildFlight)
  const noPlace = v2 && (moatWalk || noEditWalk || fleetSiteWalk || nearAnyCastle(bot, ctx))
  const strict = !!(forest || noEditWalk || demolishBuild)
  const strictFlip = movs.some((mov) => !!mov.strictNoBreak !== strict)
  const flip = v2 && (strictFlip || (placeNear !== undefined && placeNear !== noPlace) || !!(v2Guard && castleNames.flipped))
  if (v2) placeNear = noPlace
  for (const mov of movs) {
    try {
      if (v2Guard && Array.isArray(mov.exclusionAreasBreak) && !mov.exclusionAreasBreak.includes(v2Guard)) mov.exclusionAreasBreak.push(v2Guard)
      if (!ctx?.patch?.scaffolds?.has(mov) && !ctx?.demolish?.scaffolds?.has(mov)) scaffoldCobble(bot, mov, !(keepStone && otherScaffold(bot, mov)))
      if (typeof mov.canDig === 'boolean') mov.canDig = canDig
      if (v2) mov.strictNoBreak = strict
      if (typeof mov.allowSprinting === 'boolean') mov.allowSprinting = sprint
      if (typeof mov.allowParkour === 'boolean') mov.allowParkour = parkour
      if (v2) mov.allow1by1towers = !noPlace
      // Baritone places throwaway from the hotbar only (pwoi): the access build's
      // dirt in slots 9-35 left allowPlace with nothing to place (prod bot4: same
      // 1074-node search with allowPlace on). On, Baritone swaps it to the hotbar.
      if (v2) mov.allowInventory = reach.live(ctx)
      danger.addPathCost(mov, ctx, bot) // zj2p: once per Movements, reads ctx live
      swim.addNightWaterCost(mov, bot, ctx) // vmzq.44: once per Movements, reads the bot clock + live owner
    } catch (_) { /* apply best-effort */ }
  }
  // The bridge syncs settings on setGoal/setMovements only: a walk that
  // crosses either range mid-goal re-pushes now, once, after the flags are
  // set (diffed: just allowPlace / the two break lists).
  if (flip) {
    try { bot.pathfinder.setMovements(bot.pathfinder.movements) } catch (_) { /* next setGoal syncs */ }
  }
}

// Tripwire state: per-ctx flag snapshots (a WeakMap, so unit-test ctx
// objects never leak) plus the once-per-flag violation log set.
const flagSnap = new WeakMap()
const warnedFlags = new Set()

function snapOf(bot, ctx) {
  const out = []
  try {
    for (const mov of movementTargets(bot, ctx)) {
      out.push({
        mov,
        canDig: mov.canDig,
        allowSprinting: mov.allowSprinting,
        allowParkour: mov.allowParkour,
      })
    }
  } catch (_) { /* snapshot best-effort */ }
  return out
}

function checkTripwire(bot, ctx) {
  let prev = null
  try { prev = flagSnap.get(ctx) } catch (_) { prev = null }
  if (!prev) return
  const live = snapOf(bot, ctx)
  const names = ['canDig', 'allowSprinting', 'allowParkour']
  for (const cur of live) {
    const old = prev.find((e) => e.mov === cur.mov)
    if (!old) continue // reinstall re-baselines silently
    for (const n of names) {
      if (old[n] !== cur[n] && !warnedFlags.has(n)) {
        warnedFlags.add(n)
        try { console.warn(`body lease violation: ${n} flipped outside movementsFor (was ${old[n]}, now ${cur[n]})`) } catch (_) { /* log best-effort */ }
      }
    }
  }
}

// claimBody(): the ownership choke point. Replaces ctx.body with a fresh
// { owner } every call; on an owner switch runs the single cleanup
// (null an idle live goal, drop manual control states) and always applies
// movementsFor. Same-owner claims are refresh-only: idempotent flag
// sets for step/phase/geometry that moved within the lease. Only the
// tick-start baseline, the recover pre-decide claim and the breath
// trigger claim ever switch; every post-dispatch refresh passes the
// current owner so dispatch can never churn the lease. The first claim
// adopts without cleanup — no previous owner exists to clean up after.
function claimBody(bot, ctx, owner, extra) {
  if (!ctx) return owner
  let prev
  try { prev = ctx.body ? ctx.body.owner : undefined } catch (_) { prev = undefined }
  try { ctx.body = { owner } } catch (_) { /* frozen ctx: tick survives unleased */ }
  const peerWalk = ctx.fleetCastleWalk
  if (peerWalk?.peerAid && (owner !== 'work' || ctx.step !== 'castle' || ctx.castle !== peerWalk.project || ctx.castle?.phase !== 'prep' ||
      ctx.paused || ctx.retreat || ctx.breath || ctx.eatInFlight || ctx.placeInFlight || ctx.digInFlight || ctx.castleBuildFlight)) peerWalk.release?.()
  checkTripwire(bot, ctx)
  if (prev !== owner && prev !== undefined && prev !== null) {
    try { console.log(`body owner ${prev} -> ${owner}`) } catch (_) { /* log best-effort */ }
    // A moving executor belongs to stopOnce (its stop-vs-null rule owns
    // the stopPathing latch): the lease never nulls under it. The new
    // owner overwrites the stale goal on issue (keys always differ), or
    // stopOnce parks it on stop paths.
    let moving = false
    try { moving = !!(bot && bot.pathfinder && typeof bot.pathfinder.isMoving === 'function' && bot.pathfinder.isMoving()) } catch (_) { moving = false }
    if (!moving) {
      try {
        if (bot && bot.pathfinder && bot.pathfinder.goal != null &&
          typeof bot.pathfinder.setGoal === 'function') bot.pathfinder.setGoal(null)
      } catch (_) { /* cleanup best-effort */ }
    }
    try {
      if (bot && typeof bot.clearControlStates === 'function') bot.clearControlStates()
    } catch (_) { /* cleanup best-effort */ }
  }
  movementsFor(owner, bot, ctx, extra)
  try { flagSnap.set(ctx, snapOf(bot, ctx)) } catch (_) { /* snapshot best-effort */ }
  return owner
}

module.exports = { pickOwner, resetTick, movementsFor, claimBody, gohomeWalk, meetDig }
